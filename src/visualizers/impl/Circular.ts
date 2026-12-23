/**
 * Circular — Circular Optical Spectrometer (raw WebGL2 + GLSL).
 *
 * A filmed 3D precision studio instrument resting on an obsidian-lacquered plinth:
 * 128 chamfered optical quartz light-guide rods arranged radially in a machined
 * dark-anodized titanium & brushed brass ring with floating gravity peak-hold caps,
 * surrounding a recessed concave phosphor oscilloscope well with an etched polar
 * graticule.
 *
 * Passes per frame:
 *   1. Center well analytic erf beam (512x512 R16F, additive)
 *   2. Center well two-component phosphor persistence (512x512 RG16F ping-pong) + glow blur
 *   3. Stage plinth & recessed glass well (HDR RGBA16F + depth, O(1) polar reflections of all 128 rods)
 *   4. Machined titanium/brass 3D chassis mesh (HDR + depth, GGX studio lighting + rod bleed)
 *   5. 128 instanced chamfered quartz rods + 128 floating peak-hold caps (HDR + depth)
 *   6. 3D ballistic bokeh sparks launched from true rod tips (additive HDR, depth-tested)
 *   7. Optional half-res CoC bokeh DoF (low/macro) + 5-level Kawase bloom + ACES filmic finish
 *
 * URL parameters:
 *   ?shot=hero|top|low|macro|orbit
 *   ?palette=prism|argon|neon|calm
 *   ?mode=stereo|crown|lissajous
 *   ?drop=1
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { Mesh, type P2, type V3 } from '../lib/mesh';
import {
  createTarget, deleteTarget, FS_IO, startGL, type GL, type Target,
} from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Constants & quality ladder

const MAX_RENDER_PIXELS = 1920 * 1080;
const BARS = 128;
const WELL_SIZE = 512;
const WELL_GLOW_SIZE = 128;
const MAX_WAVE_SEGS = 512;
const MAX_SPARKS = 512;
const WAVES = 4;
const NEAR = 0.08;
const FAR = 32.0;

// Instrument physical dimensions (metres, resting on plinth y = 0)
const R_WELL = 0.86;
const R_RING_IN = 1.04;
const R_RING_OUT = 1.36;
const R_BAR_BASE = 1.24;
const BAR_Y = 0.092;
const BAR_MIN_LEN = 0.10;
const BAR_MAX_LEN = 1.32;

const MAT_TITANIUM = 0;
const MAT_BRASS = 1;
const MAT_COLLAR_EMIT = 2;

/** Adaptive render-scale ladder (steps down automatically on slow integrated GPUs). */
const QUALITY = [1.0, 0.86, 0.74, 0.62];

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const f = (x: number) => x.toFixed(4);

// ---------------------------------------------------------------------------------------------
// Uniform block (single source of truth for GLSL layout + Float32Array offsets)

const FIELDS = {
  res: 1,     // scene w, h, aspect, frame
  outRes: 1,  // canvas w, h, time, dpr
  cam: 1,     // cam pos xyz, focal length
  camR: 1,    // cam right xyz, focus distance
  camU: 1,    // cam up xyz, aperture (0 = deep focus)
  camF: 1,    // cam forward xyz, ringAngle
  colLow: 1,  // palette low rgb, exposure
  colMid: 1,  // palette mid rgb, bloomGain
  colHigh: 1, // palette high rgb, hueCos
  colCap: 1,  // peak-cap / accent rgb, hueSin
  colWell: 1, // phosphor fast rgb, flareAmount
  colAft: 1,  // phosphor afterglow rgb, wellScatter
  mus: 1,     // beatPulse, kickRecoil, snareFlash, hatSparkle
  mus2: 1,    // subBass, midEnergy, trebleEnergy, level
  fx: 1,      // snareAngle, dropCharge, dropFlash, quietMix
  ph: 1,      // fastDecay, slowDecay, afterglowWeight, grainAmount
  waves: WAVES, // [i]: radius, age, strength, hueBias
} as const;

type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(FIELDS) as [Field, number][]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += n * 4;
  UBLOCK += n === 1 ? `  vec4 ${k};\n` : `  vec4 ${k}[${n}];\n`;
}
UBLOCK += '} u;\n';

// ---------------------------------------------------------------------------------------------
// Shared GLSL helpers

const COMMON_GLSL = UBLOCK + /* glsl */ `
#define NEAR ${f(NEAR)}
#define FAR ${f(FAR)}
const float PI = 3.14159265;
const float TAU = 6.28318530;
const float R_WELL = ${f(R_WELL)};
const float R_RING_IN = ${f(R_RING_IN)};
const float R_RING_OUT = ${f(R_RING_OUT)};
const float R_BAR_BASE = ${f(R_BAR_BASE)};
const float BAR_Y = ${f(BAR_Y)};

float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }

vec2 screenPlane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return normalize((q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz); }

float depthFromZ(float z) {
  float ndc = ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / max((FAR - NEAR) * z, 1e-4);
  return clamp(ndc * 0.5 + 0.5, 0.0, 1.0);
}

float cocFromZ(float z) {
  if (u.camU.w < 0.001) return 0.0;
  return clamp(u.camU.w * abs(z - u.camR.w) / max(z, 0.12), 0.0, 1.0);
}

/** Smooth 3-stop physical lamp palette colour for normalized frequency band t in [0, 1]. */
vec3 bandColor(float t) {
  float a = sat(t * 2.0);
  float b = sat((t - 0.5) * 2.0);
  vec3 c = mix(u.colLow.rgb, u.colMid.rgb, smoothstep(0.0, 1.0, a));
  return mix(c, u.colHigh.rgb, smoothstep(0.0, 1.0, b));
}

/** Analytical photographic studio environment: crisp softbox strips over a deep dark studio. */
vec3 studioEnv(vec3 R, float rough) {
  float y = R.y;
  float spread = 0.04 + rough * 0.55;
  // Main raking warm-white studio softbox (catches bevels & chamfers without washing out flat titanium)
  vec3 d1 = normalize(vec3(-0.56, 0.68, -0.47));
  float s1 = smoothstep(0.962 - spread * 0.36, 0.996 - spread * 0.05, dot(R, d1));
  // Cool right-front strip softbox for crisp bevel glints
  vec3 d2 = normalize(vec3(0.74, 0.50, 0.44));
  float s2 = smoothstep(0.92 - spread * 0.42, 0.992 - spread * 0.06, dot(R, d2));
  // Rim strip behind the ring
  vec3 d3 = normalize(vec3(0.06, 0.44, -0.89));
  float s3 = smoothstep(0.90 - spread * 0.45, 0.990 - spread * 0.06, dot(R, d3));
  vec3 env = mix(vec3(0.005, 0.007, 0.011), vec3(0.020, 0.024, 0.034), smoothstep(-0.1, 0.85, y));
  env += vec3(1.10, 1.03, 0.94) * s1 * (0.78 / (1.0 + rough * 4.0));
  env += vec3(0.62, 0.82, 1.15) * s2 * (0.58 / (1.0 + rough * 3.5));
  env += vec3(0.76, 0.86, 1.05) * s3 * (0.38 / (1.0 + rough * 3.6));
  return env;
}

float ggxD(float ndh, float a) {
  float a2 = a * a;
  float d = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d + 1e-5);
}
`;

const VS_PROJ_GLSL = /* glsl */ `
vec4 projectWorld(vec3 wp, out float z) {
  vec3 p = wp - u.cam.xyz;
  z = dot(p, u.camF.xyz);
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w;
  return vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 1 & 2: Center Well Phosphor Beam (analytic erf) + Two-Component Persistence

const BEAM_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 s0; // a.xy, b.xy in [-1, 1] well space
layout(location = 1) in vec4 s1; // energy, sigma, -, -
out vec2 lc;
out vec2 k;
const vec2 CS[6] = vec2[6](
  vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);
void main() {
  vec2 a = s0.xy;
  vec2 d = s0.zw - a;
  float sig = max(s1.y, 1.6 / ${WELL_SIZE}.0);
  float L = length(d);
  vec2 dir = L > 1e-5 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.5;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = a + dir * along + nrm * across;
  gl_Position = vec4(p.x, p.y * FLIP_Y, 0.0, 1.0);
  lc = vec2(along, across) / sig;
  k = vec2(L / sig, s1.x / sig);
}
`;

const BEAM_FS = /* glsl */ `
in vec2 lc;
in vec2 k;
out vec4 fragColor;
float erfApprox(float x) {
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}
void main() {
  float x = lc.x, y = lc.y, len = k.x;
  float I = len < 0.02
    ? 0.39894 * exp(-0.5 * (x * x + y * y))
    : exp(-0.5 * y * y) * 0.5 * (erfApprox(x * 0.70711) - erfApprox((x - len) * 0.70711)) / len;
  fragColor = vec4(I * k.y, 0.0, 0.0, 1.0);
}
`;

const PHOSPHOR_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D beamT;
uniform sampler2D prevT;
void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  float b = texelFetch(beamT, ip, 0).r;
  vec2 p = texelFetch(prevT, ip, 0).rg;
  float f = min(p.x * u.ph.x + b * (1.0 - u.ph.x), 30.0);
  float s = min(p.y * u.ph.y + b * (1.0 - u.ph.y), 40.0);
  fragColor = vec4(f, s, 0.0, 1.0);
}
`;

const WELL_BLUR_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
uniform vec2 uDir;
void main() {
  vec2 px = uDir / vec2(textureSize(srcT, 0)) * 1.65;
  vec2 c = textureLod(srcT, vUv, 0.0).rg * 0.2270;
  c += (textureLod(srcT, vUv + px * 1.3846, 0.0).rg + textureLod(srcT, vUv - px * 1.3846, 0.0).rg) * 0.3162;
  c += (textureLod(srcT, vUv + px * 3.2308, 0.0).rg + textureLod(srcT, vUv - px * 3.2308, 0.0).rg) * 0.0703;
  fragColor = vec4(c, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 3: Obsidian Plinth + O(1) Polar Rod Reflections + Recessed Concave Phosphor Well

const STAGE_FS = FS_IO + COMMON_GLSL + /* glsl */ `
uniform sampler2D barT;      // 128 x 2 RGBA16F (REPEAT in S, CLAMP in T)
uniform sampler2D wellAccT;  // 512 x 512 RG16F
uniform sampler2D wellGlowT; // 128 x 128 RG16F
uniform sampler2D noiseT;    // 256 x 256 RGBA8 tiling

vec4 sampleBarRow0(float uAngle) { return textureLod(barT, vec2(uAngle, 0.25), 0.0); }
vec4 sampleBarRow1(float uAngle) { return textureLod(barT, vec2(uAngle, 0.75), 0.0); }

/** Crisp etched polar graticule in well coordinates p in [-1, 1]. */
float polarGraticule(vec2 p, float px) {
  float r = length(p);
  if (r > 0.96) return 0.0;
  float hw = max(px * 0.6, 0.0022);
  float aa = max(px * 0.9, 0.0018);
  // Concentric rings at 0.28, 0.56, 0.84
  float dRing = min(abs(r - 0.28), min(abs(r - 0.56), abs(r - 0.84)));
  float g = (1.0 - smoothstep(hw, hw + aa, dRing)) * 0.62;
  // Crosshair axes
  float dAx = min(abs(p.x), abs(p.y));
  g = max(g, (1.0 - smoothstep(hw * 0.85, hw * 0.85 + aa, dAx)) * 0.52 * smoothstep(0.92, 0.84, r));
  // Fine radial ticks along the 0.84 outer well ring (every 15 degrees, 24 ticks)
  float ang = atan(p.y, p.x);
  float seg = abs(fract(ang / (TAU / 24.0) + 0.5) - 0.5) * (TAU / 24.0) * max(r, 0.1);
  float tickBand = smoothstep(0.78, 0.80, r) * smoothstep(0.90, 0.88, r);
  float ticks = (1.0 - smoothstep(hw, hw + aa, seg)) * tickBand * (0.45 + 0.85 * u.mus.w);
  // Subtle micro ticks along X/Y axes
  float axTick = abs(fract(max(abs(p.x), abs(p.y)) / 0.14 + 0.5) - 0.5) * 0.14;
  float axBand = step(min(abs(p.x), abs(p.y)), 0.022) * smoothstep(0.86, 0.80, r);
  ticks = max(ticks, (1.0 - smoothstep(hw, hw + aa, axTick)) * axBand * 0.45);
  return max(g, ticks);
}

/** Evaluate O(1) light reflection of all 128 optical rods & peak caps at hit point (r, theta). */
vec3 evalPolarRods(vec2 xz, float angSpread, float sharpness) {
  float r = length(xz);
  if (r < R_BAR_BASE - 0.14 || r > R_BAR_BASE + 2.2) return vec3(0.0);
  float th = atan(xz.y, xz.x);
  float uA = fract((th - u.camF.w) / TAU);

  // Sample exact bar + subtle neighbours for glossy width
  vec4 b0 = sampleBarRow0(uA);
  vec4 bL = sampleBarRow0(uA - angSpread);
  vec4 bR = sampleBarRow0(uA + angSpread);
  vec4 p0 = sampleBarRow1(uA);

  float barLen = b0.x;
  float barE = b0.y;
  float bandT = b0.z;
  float tipR = R_BAR_BASE + barLen;

  // Individual spoke modulation so crisp reflections show separated bars
  float spokePhase = abs(fract(uA * float(${BARS}) + 0.5) - 0.5) * 2.0; // 0 at bar center, 1 between
  float spokeMask = mix(1.0, smoothstep(0.72, 0.18, spokePhase), sharpness);

  // Radial span of the rod
  float along = (r - R_BAR_BASE) / max(barLen, 0.02);
  float inRod = smoothstep(-0.03, 0.03, r - R_BAR_BASE) * smoothstep(0.06 + (1.0 - sharpness) * 0.12, -0.02, r - tipR);
  vec3 c0 = bandColor(bandT);
  // Deep saturated body with bright tip highlight
  vec3 rodCol = mix(c0 * 0.42, mix(c0 * 1.15, vec3(1.0, 0.96, 0.90), 0.35 * sat(barE)), smoothstep(0.35, 1.0, sat(along)));
  vec3 col = rodCol * inRod * spokeMask * (0.14 + 0.95 * barE) * (1.0 + 0.35 * b0.w);

  // Broad blurred neighbour spill on rougher lacquer
  float avgLen = 0.5 * (bL.x + bR.x);
  float avgE = 0.5 * (bL.y + bR.y);
  vec3 cAvg = 0.5 * (bandColor(bL.z) + bandColor(bR.z));
  float broadSpan = smoothstep(-0.15, 0.08, r - R_BAR_BASE) * smoothstep(0.28, -0.05, r - (R_BAR_BASE + avgLen));
  col += cAvg * broadSpan * (0.06 + 0.38 * avgE) * (1.0 - 0.58 * sharpness);

  // Floating peak-hold cap reflection
  float peakR = R_BAR_BASE + p0.x;
  float capMask = exp(-pow((r - peakR) / (0.036 + (1.0 - sharpness) * 0.045), 2.0)) * spokeMask;
  col += mix(u.colCap.rgb, vec3(1.0), 0.25) * capMask * p0.y * 0.95;

  return col;
}

void main() {
  vec2 q = screenPlane(vUv);
  vec3 ro = u.cam.xyz;
  vec3 rd = viewRay(q);

  // Studio dark cyclorama backdrop (subtle tight horizon haze over deep obsidian studio void)
  float hor = smoothstep(-0.02, 0.36, rd.y);
  vec3 bg = mix(vec3(0.006, 0.008, 0.013), vec3(0.002, 0.003, 0.005), hor);
  float backGlow = exp(-pow((rd.y - 0.015) * 11.5, 2.0)) * exp(-rd.x * rd.x * 1.8);
  bg += u.colLow.rgb * backGlow * (0.014 + 0.036 * u.mus2.x + 0.075 * u.fx.z);

  if (rd.y >= -0.0015) {
    gl_FragDepth = 0.99999;
    fragColor = vec4(bg, cocFromZ(FAR));
    return;
  }

  // Intersect main plinth plane y = 0
  float tPlinth = -ro.y / rd.y;
  vec3 hit = ro + rd * tPlinth;
  float r = length(hit.xz);

  // Fade distant table smoothly into dark studio void
  float distFade = exp(-r * r * 0.026);
  float zHit = dot(hit - ro, u.camF.xyz);

  // Check recessed center phosphor well (r < R_WELL + 0.03)
  if (r < R_WELL + 0.02) {
    // Slightly concave optical glass surface at y = 0.068 - 0.026*(1 - r^2/R_WELL^2)
    // Approximate intersection on y = 0.062 plane for crisp parallax
    float tGlass = (0.062 - ro.y) / rd.y;
    vec3 gHit = ro + rd * tGlass;
    float gr = length(gHit.xz);
    if (gr < R_WELL) {
      float rn = gr / R_WELL;
      // Concave optical dome normal
      vec3 N = normalize(vec3(-gHit.x * 0.22, 1.0, -gHit.z * 0.22));
      vec3 R = reflect(rd, N);
      float fres = 0.04 + 0.96 * p5(1.0 - max(0.0, dot(-rd, N)));

      // Refract slightly down to phosphor coating (depth ~0.042m)
      vec3 refr = refract(rd, N, 1.0 / 1.48);
      vec2 bed = gHit.xz + refr.xz * (-0.042 / min(refr.y, -0.25));
      // Rotate well coordinates with subtle drift (keep stereo upright relative to ring orientation)
      vec2 wPos = bed / (R_WELL * 0.96);
      // Flip Z so +Z is down on screen in top/hero views, +X is right
      vec2 wUv = vec2(wPos.x * 0.5 + 0.5, 0.5 - wPos.y * 0.5);

      vec2 acc = textureLod(wellAccT, wUv, 0.0).rg;
      vec2 glw = textureLod(wellGlowT, wUv, 0.0).rg;

      // Subtle phosphor micro-grain
      float grain = 0.92 + 0.16 * textureLod(noiseT, wUv * 7.0, 0.0).r;
      float fast = (acc.x + glw.x * 0.22) * grain;
      float slow = (acc.y * grain + glw.y * 0.38) * u.ph.z;

      // Deep dark concave CRT phosphor bed albedo + radial aperture vignette
      vec3 wellCol = vec3(0.0025, 0.0045, 0.0065) * (1.0 - 0.55 * rn * rn);
      // Crisp phosphor emission: saturated trace with white-hot core ONLY at beam centerline
      vec3 fastC = mix(u.colWell.rgb, vec3(1.0, 0.98, 0.95), sat(fast * 0.32));
      wellCol += fastC * fast * (0.85 + 0.22 * u.mus.x) + u.colAft.rgb * slow * 0.48;
      // Subtle internal glass scatter
      wellCol += u.colAft.rgb * u.colAft.w * 0.45 * (1.0 - 0.60 * rn * rn);

      // Edge-lit etched polar graticule
      float pxWell = max(length(fwidth(wPos)), 0.0025);
      float grat = polarGraticule(wPos, pxWell);
      float gratLit = 0.085 + 0.36 * (glw.x + glw.y) + 0.14 * u.mus.x;
      wellCol += mix(u.colWell.rgb, vec3(0.85, 0.95, 1.0), 0.35) * grat * gratLit;

      // Studio softbox reflection on concave glass + inner bezel rim bounce
      wellCol += studioEnv(R, 0.08) * fres * 0.45;
      // Inner recessed bevel shadow near rim
      float rimAO = smoothstep(1.0, 0.80, rn);
      wellCol *= 0.30 + 0.70 * rimAO;
      // Subtle rim glow bleeding from the inner collar
      wellCol += u.colMid.rgb * smoothstep(0.78, 1.0, rn) * (0.02 + 0.10 * u.mus.x + 0.28 * u.fx.y);

      float zG = dot(gHit - ro, u.camF.xyz);
      gl_FragDepth = depthFromZ(zG);
      fragColor = vec4(wellCol, cocFromZ(zG));
      return;
    }
  }

  // Obsidian-lacquered studio plinth shading
  vec4 n1 = textureLod(noiseT, hit.xz * 0.38, 0.0);
  vec4 n2 = textureLod(noiseT, hit.xz * 2.9, 0.0);
  // Subtle micro-brushed radial lacquer texture
  float ang = atan(hit.z, hit.x);
  float micro = (n1.r * 0.6 + n2.g * 0.4) - 0.5;
  float rough = clamp(0.11 + 0.07 * n1.b + 0.04 * n2.r, 0.06, 0.28);
  vec3 N = normalize(vec3(micro * 0.018, 1.0, ((n2.b - 0.5) * 0.018)));
  vec3 R = reflect(rd, N);
  float ndv = max(0.0, dot(-rd, N));
  float fres = 0.045 + 0.955 * p5(1.0 - ndv);

  // Base dark obsidian lacquer + overhead studio reflection
  vec3 col = vec3(0.005, 0.006, 0.009) + studioEnv(R, rough) * fres * (0.34 * distFade);

  // Mirror view ray to rod plane y = BAR_Y for crisp specular reflection of all 128 optical rods
  float tRefl = (BAR_Y - 0.0) / max(R.y, 0.04);
  vec2 reflXZ = hit.xz + R.xz * min(tRefl, 6.0);
  float reflFade = smoothstep(5.5, 0.4, tRefl) * distFade;
  vec3 specRod = evalPolarRods(reflXZ, 0.006 + rough * 0.03, 0.86 - rough * 1.4);
  // Soft diffuse/glossy light pool directly underneath each rod on the table
  vec3 poolRod = evalPolarRods(hit.xz, 0.022, 0.24);
  col += specRod * fres * 1.05 * reflFade + poolRod * 0.24 * distFade;

  // Contact AO shadow directly under the machined ring housing and under extended bars
  float ringAO = 1.0 - 0.85 * smoothstep(R_RING_OUT + 0.12, R_RING_OUT - 0.04, r) * smoothstep(R_WELL - 0.05, R_RING_IN, r);
  float uA = fract((ang - u.camF.w) / TAU);
  vec4 localBar = sampleBarRow0(uA);
  float spoke = abs(fract(uA * float(${BARS}) + 0.5) - 0.5) * 2.0;
  float underBar = smoothstep(0.55, 0.15, spoke) * smoothstep(R_BAR_BASE, R_BAR_BASE + 0.06, r) * smoothstep(R_BAR_BASE + localBar.x + 0.03, R_BAR_BASE + localBar.x - 0.04, r);
  float ao = ringAO * (1.0 - 0.42 * underBar);
  col *= ao;

  // Warm under-chassis sub/bass corona spilling out onto the dark obsidian plinth
  float coronaDist = max(0.0, r - R_RING_OUT);
  float corona = exp(-coronaDist * 2.6) * smoothstep(R_RING_IN, R_RING_OUT + 0.02, r);
  vec3 coronaCol = mix(u.colLow.rgb, u.colCap.rgb, 0.35 * u.fx.y);
  col += coronaCol * corona * (0.06 + 0.48 * u.mus2.x + 0.42 * u.mus.x + 0.95 * u.fx.y) * distFade;

  // Etched metallic calibration hairlines & degree ticks on the dark plinth
  float pxW = max(length(fwidth(hit.xz)), 0.002);
  float dMark = min(abs(r - 1.52), min(abs(r - 2.12), abs(r - 2.74)));
  float ringLine = 1.0 - smoothstep(pxW * 0.65, pxW * 1.45, dMark);
  float degTick = abs(fract(ang / (TAU / 72.0) + 0.5) - 0.5) * (TAU / 72.0) * max(r, 0.2);
  float tickM = (1.0 - smoothstep(pxW * 0.6, pxW * 1.35, degTick)) * smoothstep(2.68, 2.71, r) * smoothstep(2.86, 2.83, r);
  float etch = max(ringLine * 0.55, tickM * 0.75) * smoothstep(0.06, 0.01, pxW);

  // Expanding kick shockwave rings racing across the plinth (crisp specular lacquer ripple)
  vec3 waveGlow = vec3(0.0);
  for (int i = 0; i < ${WAVES}; i++) {
    vec4 w = u.waves[i];
    if (w.z < 0.005) continue;
    float d = r - w.x;
    float width = 0.0045 + w.y * 0.016;
    float band = exp(-d * d / width);
    float tail = exp(-max(0.0, -d) * 5.2) * step(d, 0.03) * 0.18;
    vec3 wCol = mix(u.colMid.rgb, u.colCap.rgb, w.w);
    waveGlow += wCol * (band + tail) * w.z * exp(-w.y * 0.85);
  }
  col += waveGlow * (0.20 + 0.95 * fres) * distFade;
  // Calibration hairlines catch rod light, shockwaves, and hi-hats
  vec3 etchLit = vec3(0.025, 0.032, 0.044) + poolRod * 0.55 + waveGlow * 1.4 + u.colCap.rgb * u.mus.w * 0.22;
  col += etchLit * etch * distFade;

  // Blend smoothly into studio backdrop at far table edge
  col = mix(bg, col, smoothstep(0.02, 0.25, distFade));

  gl_FragDepth = depthFromZ(zHit);
  fragColor = vec4(min(col, vec3(18.0)), cocFromZ(zHit));
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 4: 3D Machined Titanium & Brushed Brass Chassis Mesh

const CHASSIS_VS = COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aPos; // xyz, material
layout(location = 1) in vec4 aNrm; // nrm xyz, extra
out vec3 vPos;
out vec3 vNrm;
flat out float vMat;
out float vZ;

void main() {
  // Rotate chassis slowly with ringAngle and apply subtle kick spring recoil
  float ca = cos(u.camF.w), sa = sin(u.camF.w);
  vec3 p = aPos.xyz;
  vec3 n = aNrm.xyz;
  vec3 wp = vec3(p.x * ca - p.z * sa, p.y + u.mus.y * 0.028, p.x * sa + p.z * ca);
  vec3 wn = vec3(n.x * ca - n.z * sa, n.y, n.x * sa + n.z * ca);
  vPos = wp;
  vNrm = wn;
  vMat = aPos.w;
  float z;
  gl_Position = projectWorld(wp, z);
  vZ = z;
}
`;

const CHASSIS_FS = COMMON_GLSL + /* glsl */ `
uniform sampler2D barT;
uniform sampler2D noiseT;
in vec3 vPos;
in vec3 vNrm;
flat in float vMat;
in float vZ;
out vec4 fragColor;

void main() {
  vec3 V = normalize(u.cam.xyz - vPos);
  vec3 N = normalize(vNrm);
  // Subtle lathe-turned radial micro-brushing normal modulation
  float r = length(vPos.xz);
  float ang = atan(vPos.z, vPos.x);
  float brush = textureLod(noiseT, vec2(r * 26.0, ang * 2.0), 0.0).r - 0.5;
  float fine = textureLod(noiseT, vPos.xz * 12.0, 0.0).g - 0.5;
  vec3 radDir = vec3(cos(ang), 0.0, sin(ang));
  vec3 tanDir = vec3(-sin(ang), 0.0, cos(ang));
  N = normalize(N + radDir * brush * 0.055 + tanDir * fine * 0.025);

  float ndv = max(0.001, dot(N, V));
  vec3 R = reflect(-V, N);

  // Sample local optical rod light spilling back onto the titanium & brass housing
  float uA = fract((ang - u.camF.w) / TAU);
  vec4 b = textureLod(barT, vec2(uA, 0.25), 0.0);
  vec3 rodCol = bandColor(b.z) * (0.18 + 1.35 * b.y);
  // Direction from housing point outward toward the glowing rod
  vec3 Lrod = normalize(vec3(radDir.x, 0.22, radDir.z));
  float ndlRod = max(0.0, dot(N, Lrod));
  vec3 Hrod = normalize(Lrod + V);

  // Key overhead studio softbox directional component
  vec3 Lkey = normalize(vec3(-0.38, 0.86, -0.34));
  float ndlKey = max(0.0, dot(N, Lkey));
  vec3 Hkey = normalize(Lkey + V);

  vec3 col = vec3(0.0);

  if (vMat < 0.5) {
    // Dark obsidian-anodized titanium chassis
    vec3 f0 = vec3(0.10, 0.115, 0.145) * (0.86 + 0.28 * brush);
    float rough = clamp(0.28 + 0.10 * fine, 0.20, 0.48);
    // Keep narrow specular highlights anti-aliased on curved chamfers
    vec3 dn = fwidth(N);
    rough = clamp(rough + sqrt(dot(dn, dn)) * 0.35, 0.20, 0.65);
    vec3 F = f0 + (1.0 - f0) * p5(1.0 - ndv);
    vec3 env = studioEnv(R, rough);
    float specKey = ggxD(max(0.0, dot(N, Hkey)), rough) * 0.16 * ndlKey;
    float specRod = ggxD(max(0.0, dot(N, Hrod)), rough + 0.08) * 0.24 * ndlRod;
    col = vec3(0.010, 0.012, 0.017) * (0.25 + 0.75 * ndlKey) + env * F * 0.68 + F * specKey * vec3(1.05, 1.0, 0.94);
    col += rodCol * (vec3(0.03) * ndlRod + F * specRod * 1.15);
  } else if (vMat < 1.5) {
    // Precision brushed warm brass trim ring
    vec3 f0 = vec3(0.88, 0.66, 0.32) * (0.85 + 0.28 * brush);
    float rough = clamp(0.20 + 0.08 * fine, 0.14, 0.38);
    vec3 dn = fwidth(N);
    rough = clamp(rough + sqrt(dot(dn, dn)) * 0.32, 0.14, 0.55);
    vec3 F = f0 + (1.0 - f0) * p5(1.0 - ndv);
    vec3 env = studioEnv(R, rough);
    float specKey = ggxD(max(0.0, dot(N, Hkey)), rough) * 0.24 * ndlKey;
    float specRod = ggxD(max(0.0, dot(N, Hrod)), rough + 0.06) * 0.32 * ndlRod;
    col = env * F * 0.95 + F * specKey * vec3(1.05, 1.0, 0.92) + rodCol * F * specRod * 1.1;
  } else {
    // Under-chassis glowing collar slot (sub/bass + beat surge + drop build-up charge)
    float pulse = 0.22 + 1.4 * u.mus2.x + 1.2 * u.mus.x + 2.8 * u.fx.y + 3.5 * u.fx.z;
    vec3 cSlot = mix(u.colLow.rgb, vec3(1.0, 0.94, 0.84), sat(0.25 * u.mus.x + 0.65 * u.fx.y + 0.8 * u.fx.z));
    col = cSlot * pulse;
  }

  // Snare tangential white-gold arc racing around the outer bezel chamfer
  if (u.mus.z > 0.01 && r > R_RING_IN) {
    float dAng = atan(sin(ang - u.fx.x), cos(ang - u.fx.x));
    float arc = exp(-dAng * dAng * 4.5) * smoothstep(R_RING_IN, R_RING_OUT, r);
    float rim = smoothstep(0.06, 0.14, vPos.y);
    col += mix(u.colCap.rgb, vec3(1.0, 0.97, 0.90), 0.6) * arc * rim * u.mus.z * 2.8;
  }

  // Subtle drop build-up inner rim glow
  if (u.fx.y > 0.01 && r < R_RING_IN + 0.08) {
    col += mix(u.colMid.rgb, vec3(1.0), 0.5) * u.fx.y * 1.4;
  }

  fragColor = vec4(min(col, vec3(16.0)), cocFromZ(vZ));
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 5: 128 Instanced Bevelled Optical Quartz Rods + 128 Floating Peak-Hold Caps

const ROD_VS = COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aPos; // local x in [0,1] along rod, y height, z width, part(0=rod, 1=cap)
layout(location = 1) in vec4 aNrm; // local normal xyz, extra
uniform sampler2D barT;
uniform float uMode; // 0 = quartz rods, 1 = floating peak-hold caps

out vec3 vPos;
out vec3 vNrm;
out vec2 vLocal;    // x: 0..1 along rod, y: local height
flat out vec4 vBar; // length, energy, bandT, flash
flat out vec4 vPeak;// peakPos, peakEnergy, vel, twinkle
out float vZ;

void main() {
  int id = gl_InstanceID;
  vec4 b = texelFetch(barT, ivec2(id, 0), 0);
  vec4 p = texelFetch(barT, ivec2(id, 1), 0);

  float ang = u.camF.w + (float(id) + 0.5) / float(${BARS}) * TAU;
  float ca = cos(ang), sa = sin(ang);
  vec3 rad = vec3(ca, 0.0, sa);
  vec3 tanV = vec3(-sa, 0.0, ca);

  float rBase = R_BAR_BASE + u.mus.y * 0.055; // crisp radial kick pop!
  float len = b.x;
  float locX = aPos.x;

  // Preserve crisp chamfer proportions at the rod base and tip regardless of stretched length
  float distAlong;
  if (uMode < 0.5) {
    float tipZone = 0.024;
    if (locX < 0.08) distAlong = (locX / 0.08) * min(tipZone, len * 0.25);
    else if (locX > 0.92) distAlong = len - ((1.0 - locX) / 0.08) * min(tipZone, len * 0.25);
    else distAlong = mix(min(tipZone, len * 0.25), len - min(tipZone, len * 0.25), (locX - 0.08) / 0.84);
  } else {
    // Floating peak-hold cap: compact 0.052m bevelled jewel sitting just past peakPos
    float capLen = 0.052;
    distAlong = p.x + locX * capLen;
  }

  // Slight width taper outward for optical elegance
  float wScale = uMode < 0.5 ? (1.0 - 0.14 * locX) : 1.06;
  float hScale = uMode < 0.5 ? (1.0 + 0.18 * b.y) : 1.08;
  float yOff = BAR_Y + u.mus.y * 0.032 + (uMode > 0.5 ? 0.004 : 0.0);

  vec3 wp = rad * (rBase + distAlong) + tanV * (aPos.z * wScale) + vec3(0.0, yOff + aPos.y * hScale, 0.0);
  vec3 wn = normalize(rad * aNrm.x + tanV * aNrm.z + vec3(0.0, aNrm.y, 0.0));

  vPos = wp;
  vNrm = wn;
  vLocal = vec2(locX, aPos.y);
  vBar = b;
  vPeak = p;
  float z;
  gl_Position = projectWorld(wp, z);
  vZ = z;
}
`;

const ROD_FS = COMMON_GLSL + /* glsl */ `
uniform sampler2D barT;
uniform float uMode; // 0 = quartz rod, 1 = peak cap

in vec3 vPos;
in vec3 vNrm;
in vec2 vLocal;
flat in vec4 vBar;
flat in vec4 vPeak;
in float vZ;
out vec4 fragColor;

void main() {
  vec3 V = normalize(u.cam.xyz - vPos);
  vec3 N = normalize(vNrm);
  float ndv = max(0.001, dot(N, V));
  vec3 R = reflect(-V, N);
  float fres = 0.05 + 0.95 * p5(1.0 - ndv);

  // Studio softbox reflection on bevelled quartz facets
  vec3 dn = fwidth(N);
  float rough = clamp(0.08 + sqrt(dot(dn, dn)) * 0.35, 0.06, 0.45);
  vec3 glassSpec = studioEnv(R, rough) * fres;

  vec3 baseCol = bandColor(vBar.z);

  if (uMode > 0.5) {
    // Floating jewelled peak-hold cap: crisp white-gold incandescent filament inside quartz prism
    float peakE = vPeak.y;
    vec3 capCore = mix(baseCol, u.colCap.rgb, 0.58);
    capCore = mix(capCore, vec3(1.0, 0.98, 0.94), sat(peakE * 0.42));
    float bodyGlow = (0.22 + 1.55 * peakE) * (1.0 + 0.45 * u.mus.x);
    vec3 col = capCore * bodyGlow * (0.68 + 0.42 * (1.0 - fres)) + glassSpec * 1.05;
    fragColor = vec4(min(col, vec3(14.0)), cocFromZ(vZ));
    return;
  }

  // Optical quartz light-guide rod
  float t = sat(vLocal.x);
  float energy = vBar.y;
  float flash = vBar.w;

  // Precision optical micro-graduations along the quartz rod (visible in macro/hero, cleanly filtered at distance)
  float worldLen = t * vBar.x;
  float fw = max(fwidth(worldLen), 0.001);
  float gradPhase = abs(fract(worldLen / 0.075 + 0.5) - 0.5) * 0.075;
  float gradLine = (1.0 - smoothstep(0.0022, 0.0022 + fw * 1.4, gradPhase)) * smoothstep(0.025, 0.006, fw);

  // Neighbour rod light bleed (sample adjacent bars via angle)
  float ang = atan(vPos.z, vPos.x);
  float uA = fract((ang - u.camF.w) / TAU);
  vec4 bL = textureLod(barT, vec2(uA - 1.0 / float(${BARS}), 0.25), 0.0);
  vec4 bR = textureLod(barT, vec2(uA + 1.0 / float(${BARS}), 0.25), 0.0);
  vec3 bleed = 0.5 * (bandColor(bL.z) * bL.y + bandColor(bR.z) * bR.y);

  // Smoked-quartz edge-lit optical profile:
  // Deeply saturated jewel body from socket to mid-rod, climbing to incandescent white-hot ONLY at active tips!
  float tipHot = smoothstep(0.58, 1.0, t);
  float sideFacet = abs(N.y); // top facet vs darker chamfered sides for unmistakable 3D bar relief
  float coreMask = smoothstep(0.88, 0.18, abs(vLocal.y / 0.040)) * (0.45 + 0.55 * ndv);
  vec3 ionCol = mix(baseCol * 0.58, baseCol * 1.22, smoothstep(0.15, 0.95, t));
  // Reserve white-hot ionization for the hottest tips, peak hits, and drops
  float hotness = sat((energy - 0.32) * 1.15 + flash * 0.65 + u.fx.z * 0.95) * tipHot;
  ionCol = mix(ionCol, vec3(1.0, 0.96, 0.90), hotness * 0.72 * coreMask);

  // Restrained pilot-lamp glow when quiet, rich saturated HDR glow on music, crisp surge on beat
  float pilot = 0.08 + 0.08 * (1.0 - u.fx.w);
  float lum = pilot + energy * (0.72 + 1.05 * tipHot) + flash * 0.85 + u.mus.x * 0.55 * energy + u.fx.z * 1.6;

  // Etched graduation bands catch internal light like real frosted quartz markings
  float etchBoost = 1.0 + gradLine * (0.34 + 0.42 * energy);

  // Hi-hat high-frequency specular twinkle along bevel edges
  float bevel = smoothstep(0.45, 0.92, fres);
  float twinkle = vPeak.w * bevel * (0.75 + 2.2 * u.mus.w);

  // Faceted 3D relief: side chamfers read deeper & richer than the bright top/core
  float facetShade = mix(0.62, 1.0, sideFacet * 0.6 + 0.4 * coreMask);
  vec3 col = ionCol * lum * etchBoost * facetShade;
  col += glassSpec * (0.72 + 0.45 * (1.0 - sat(energy * 0.6)));
  col += bleed * bevel * 0.28;
  col += vec3(1.0, 0.97, 0.90) * twinkle;

  // Dark machined socket recess shadow right at the base (t < 0.08)
  col *= 0.35 + 0.65 * smoothstep(0.0, 0.11, t);

  fragColor = vec4(min(col, vec3(18.0)), cocFromZ(vZ));
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 6: 3D Ballistic Bokeh Sparks (instanced velocity-stretched HDR quads, depth-tested)

const SPARK_VS = COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aP; // world pos xyz, size
layout(location = 1) in vec4 aV; // velocity xyz, life (1 -> 0)
layout(location = 2) in vec4 aC; // color rgb, energy

out vec2 vUv;
flat out vec3 vCol;
flat out float vCoc;

const vec2 Q[6] = vec2[6](
  vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
);

void main() {
  float life = aV.w;
  if (life <= 0.005) {
    gl_Position = vec4(9.0, 9.0, 9.0, 1.0);
    vUv = vec2(0.0); vCol = vec3(0.0); vCoc = 0.0;
    return;
  }
  vec3 wp = aP.xyz;
  float z;
  vec4 clip = projectWorld(wp, z);
  if (z < NEAR + 0.02) {
    gl_Position = vec4(9.0, 9.0, 9.0, 1.0);
    vUv = vec2(0.0); vCol = vec3(0.0); vCoc = 0.0;
    return;
  }

  float coc = cocFromZ(z);
  float baseR = aP.w * (0.42 + 0.58 * life);
  // Subtle photographic bokeh expansion clamped so near-camera sparks stay delicate round orbs
  float bokehAdd = min(coc * 0.022 * clamp(z * 0.45, 0.25, 1.4), 0.032);
  float radius = baseR + bokehAdd;

  // Stretch along 3D velocity vector when in focus; fade cleanly to circular bokeh when defocused
  vec3 vel = aV.xyz;
  float spd = length(vel);
  vec3 dirW = spd > 0.05 ? vel / spd : u.camR.xyz;
  vec3 viewDir = normalize(u.cam.xyz - wp);
  vec3 sideW = normalize(cross(viewDir, dirW) + vec3(1e-4, 0.0, 0.0));
  vec3 stretchW = normalize(cross(sideW, viewDir));
  float stretchAmt = 1.0 - smoothstep(0.08, 0.42, coc);
  float stretchLen = radius + spd * 0.020 * stretchAmt;

  vec2 c = Q[gl_VertexID];
  vec3 cornerW = wp + stretchW * (c.x * stretchLen) + sideW * (c.y * radius);
  float cz;
  gl_Position = projectWorld(cornerW, cz);
  vUv = c;
  // Energy conservation: soft bokeh orbs spread energy cleanly without blowing out
  float areaScale = (baseR * baseR) / max(radius * radius, baseR * baseR);
  float brightness = aC.w * life * life * (0.14 + 0.86 * areaScale);
  vCol = mix(aC.rgb, vec3(1.0, 0.97, 0.92), 0.40 * life * stretchAmt) * brightness;
  vCoc = coc;
}
`;

const SPARK_FS = /* glsl */ `
in vec2 vUv;
flat in vec3 vCol;
flat in float vCoc;
out vec4 fragColor;
void main() {
  float d = length(vUv);
  if (d > 1.0) discard;
  // Sharp hot core in focus, smooth photographic bokeh disc when defocused
  float sharp = exp(-d * d * 5.2) * (1.0 - d * d);
  float bokeh = smoothstep(1.0, 0.76, d) * (0.72 + 0.38 * smoothstep(0.45, 0.92, d));
  float m = mix(sharp, bokeh, vCoc);
  fragColor = vec4(vCol * m, 0.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 7: Half-Res CoC Depth of Field + 5-Level Dual-Filter Kawase Bloom + ACES Filmic Finish

const DOF_FS = FS_IO + COMMON_GLSL + /* glsl */ `
uniform sampler2D sceneT;
// 12-tap Poisson-like disc for photographic bokeh
const vec2 TAPS[12] = vec2[12](
  vec2(-0.326, -0.406), vec2(-0.840, -0.074), vec2(-0.696,  0.457),
  vec2(-0.203,  0.621), vec2( 0.962, -0.195), vec2( 0.473, -0.480),
  vec2( 0.519,  0.767), vec2( 0.185, -0.893), vec2( 0.507,  0.064),
  vec2( 0.896,  0.412), vec2(-0.322, -0.933), vec2(-0.792, -0.598)
);
void main() {
  vec4 center = textureLod(sceneT, vUv, 0.0);
  float coc = center.a;
  vec2 px = vec2(1.0 / u.res.z, 1.0) * (0.019 * (0.25 + 0.75 * coc));
  vec3 acc = center.rgb * 0.5;
  float wSum = 0.5;
  for (int i = 0; i < 12; i++) {
    vec4 s = textureLod(sceneT, clamp(vUv + TAPS[i] * px, vec2(0.002), vec2(0.998)), 0.0);
    // Weight samples that are actually blurred so sharp foreground stays crisp
    float w = 0.25 + 0.75 * max(coc, s.a);
    acc += s.rgb * w;
    wSum += w;
  }
  fragColor = vec4(acc / wSum, coc);
}
`;

const DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
uniform float uThreshold;
void main() {
  vec2 px = 1.0 / vec2(textureSize(srcT, 0));
  vec3 c = textureLod(srcT, vUv, 0.0).rgb * 4.0;
  c += textureLod(srcT, vUv + px * vec2(-1.0, -1.0), 0.0).rgb
     + textureLod(srcT, vUv + px * vec2( 1.0, -1.0), 0.0).rgb
     + textureLod(srcT, vUv + px * vec2(-1.0,  1.0), 0.0).rgb
     + textureLod(srcT, vUv + px * vec2( 1.0,  1.0), 0.0).rgb;
  c *= 0.125;
  float y = max(c.r, max(c.g, c.b));
  fragColor = vec4(c * max(0.0, y - uThreshold) / max(y, 1e-3), 1.0);
}
`;

const UP_FS = FS_IO + /* glsl */ `
uniform sampler2D lowerT;
uniform sampler2D sameT;
void main() {
  vec2 px = 0.5 / vec2(textureSize(lowerT, 0));
  vec3 c = textureLod(lowerT, vUv + px * vec2(-2.0,  0.0), 0.0).rgb
         + textureLod(lowerT, vUv + px * vec2( 2.0,  0.0), 0.0).rgb
         + textureLod(lowerT, vUv + px * vec2( 0.0, -2.0), 0.0).rgb
         + textureLod(lowerT, vUv + px * vec2( 0.0,  2.0), 0.0).rgb;
  c += 2.0 * (textureLod(lowerT, vUv + px * vec2(-1.0, -1.0), 0.0).rgb
            + textureLod(lowerT, vUv + px * vec2( 1.0, -1.0), 0.0).rgb
            + textureLod(lowerT, vUv + px * vec2(-1.0,  1.0), 0.0).rgb
            + textureLod(lowerT, vUv + px * vec2( 1.0,  1.0), 0.0).rgb);
  fragColor = vec4(textureLod(sameT, vUv, 0.0).rgb + c * (0.85 / 12.0), 1.0);
}
`;

const FINAL_FS = FS_IO + COMMON_GLSL + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D dofT;
uniform sampler2D bloomT;
uniform sampler2D noiseT;
uniform float uUseDof;

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 d = vUv - 0.5;
  float r2 = dot(d, d);

  // Subtle lateral chromatic aberration toward corners (photographic lens character)
  vec2 ca = d * (0.0022 * r2);
  vec4 sc = textureLod(sceneT, vUv, 0.0);
  vec3 c = vec3(
    textureLod(sceneT, vUv + ca, 0.0).r,
    sc.g,
    textureLod(sceneT, vUv - ca, 0.0).b
  );

  // Blend half-res photographic CoC DoF smoothly on macro/low shots
  if (uUseDof > 0.5) {
    vec4 df = textureLod(dofT, vUv, 0.0);
    float blurAmt = smoothstep(0.08, 0.72, max(sc.a, df.a * 0.65));
    c = mix(c, df.rgb, blurAmt);
  }

  // Dual-filter HDR bloom
  vec3 blm = textureLod(bloomT, vUv, 0.0).rgb;
  c += blm * u.colMid.w;

  // Brief anamorphic horizontal lens flare streak on drops / massive hits
  if (u.colWell.w > 0.005) {
    vec3 streak = vec3(0.0);
    for (int i = -3; i <= 3; i++) {
      float off = float(i) * 0.042;
      streak += textureLod(bloomT, clamp(vec2(vUv.x + off, vUv.y), vec2(0.005), vec2(0.995)), 0.0).rgb * exp(-abs(float(i)) * 0.55);
    }
    c += streak * u.colWell.w * mix(u.colMid.rgb, vec3(0.85, 0.94, 1.0), 0.5) * 0.22;
  }

  // Hue shift via exact Rodrigues rotation around (1,1,1)/sqrt(3) in linear HDR space
  vec2 hue = vec2(u.colHigh.w, u.colCap.w);
  c = max(c * hue.x + cross(vec3(0.57735027), c) * hue.y + vec3(dot(c, vec3(0.33333333))) * (1.0 - hue.x), 0.0);

  // Exposure + gentle studio vignette
  vec2 qv = d * vec2(min(u.res.z, 1.75), 1.0);
  c *= u.colLow.w * (1.0 - 0.42 * smoothstep(0.14, 0.96, dot(qv, qv)));

  // ACES filmic tone curve + gamma
  c = pow(acesFilm(c), vec3(1.0 / 2.2));

  // Fine photographic film grain (eliminates dark gradient banding)
  float n = textureLod(noiseT, vUv * u.outRes.xy * 0.75 / 256.0 + fract(u.res.w * vec2(0.754877, 0.569840)), 0.0).r - 0.5;
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  c += n * u.ph.w * (0.55 + 1.45 * y * (1.0 - y));

  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Procedural 3D geometry builders (via lib/mesh.ts)

function buildChassisMesh(): Mesh {
  const m = new Mesh();

  // 1. Main machined dark-anodized titanium stepped ring housing (CCW profile: outward normals!)
  const ringProfile: P2[] = ([
    [R_WELL - 0.01, 0.015],
    [R_WELL - 0.01, 0.095],
    [R_WELL + 0.025, 0.138], // dark recessed well separation collar top inner bevel
    [R_RING_IN - 0.012, 0.144],
    [R_RING_IN, 0.132],      // step down into brass trim groove
    [R_RING_IN + 0.055, 0.132],
    [R_RING_IN + 0.070, 0.150], // main upper bevel shoulder
    [R_RING_OUT - 0.055, 0.150],
    [R_RING_OUT - 0.015, 0.125], // crisp outer 45-deg chamfer
    [R_RING_OUT, 0.095],
    [R_RING_OUT, 0.052],
    [R_RING_OUT - 0.042, 0.044], // recessed under-glow overhang
    [R_RING_OUT - 0.042, 0.010],
    [R_RING_IN - 0.06, 0.010],
    [R_WELL - 0.01, 0.015],
  ] as P2[]).reverse();
  m.lathe([0, 0, 0], ringProfile, 128, MAT_TITANIUM);

  // 2. Precision brushed brass inner bezel trim ring & outer accent fillet (CCW)
  const innerBrass: P2[] = ([
    [R_RING_IN - 0.002, 0.134],
    [R_RING_IN + 0.008, 0.156],
    [R_RING_IN + 0.042, 0.156],
    [R_RING_IN + 0.052, 0.134],
    [R_RING_IN - 0.002, 0.134],
  ] as P2[]).reverse();
  m.lathe([0, 0, 0], innerBrass, 128, MAT_BRASS);

  const outerBrass: P2[] = ([
    [R_RING_OUT - 0.022, 0.118],
    [R_RING_OUT - 0.006, 0.124],
    [R_RING_OUT + 0.006, 0.112],
    [R_RING_OUT + 0.004, 0.094],
    [R_RING_OUT - 0.014, 0.092],
    [R_RING_OUT - 0.022, 0.118],
  ] as P2[]).reverse();
  m.lathe([0, 0, 0], outerBrass, 128, MAT_BRASS);

  // 3. Recessed slotted under-glow collar (emits warm sub/bass corona onto plinth, CCW)
  const collarSlot: P2[] = ([
    [R_RING_OUT - 0.036, 0.014],
    [R_RING_OUT - 0.012, 0.018],
    [R_RING_OUT - 0.012, 0.044],
    [R_RING_OUT - 0.036, 0.048],
    [R_RING_OUT - 0.036, 0.014],
  ] as P2[]).reverse();
  m.lathe([0, 0, 0], collarSlot, 96, MAT_COLLAR_EMIT);

  // 4. 64 machined radial socket bridges + 4 cardinal brass index lugs
  const socketProfile: P2[] = [
    [-0.016, 0.0], [0.016, 0.0], [0.020, 0.012], [0.015, 0.046], [-0.015, 0.046], [-0.020, 0.012], [-0.016, 0.0],
  ];
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * TAU;
    const ca = Math.cos(a), sa = Math.sin(a);
    const out: V3 = [-sa, 0, ca];
    const up: V3 = [0, 1, 0];
    const r0 = R_RING_OUT - 0.075;
    const r1 = R_RING_OUT + 0.045;
    const isCardinal = i % 16 === 0;
    const mat = isCardinal ? MAT_BRASS : MAT_TITANIUM;
    const yBase = isCardinal ? 0.125 : 0.112;
    m.sweep(
      [
        { p: [ca * r0, yBase, sa * r0], out, up },
        { p: [ca * r1, yBase - 0.014, sa * r1], out, up },
      ],
      socketProfile,
      mat,
      i / 64,
    );
  }

  return m;
}

/** One chamfered 3D optical quartz bar spanning local x in [0, 1], y in [-0.036, 0.036], z in [-0.015, 0.015]. */
function buildRodMesh(): Mesh {
  const m = new Mesh();
  // Slender chamfered optical quartz bar with crisp dark separation between all 128 rods
  m.box([0.5, 0, 0], [1.0, 0.072, 0.029], 0.007, 0, 0);
  return m;
}

// ---------------------------------------------------------------------------------------------
// Curated palettes, camera shots, and display modes

type PaletteName = 'prism' | 'argon' | 'neon' | 'calm';
type ShotName = 'hero' | 'top' | 'low' | 'macro' | 'orbit';
type ModeName = 'stereo' | 'crown' | 'lissajous';

interface PaletteSpec {
  name: PaletteName;
  low: V3;
  mid: V3;
  high: V3;
  cap: V3;
  well: V3;
  afterglow: V3;
  exposure: number;
  bloom: number;
}

const PALETTES: Record<PaletteName, PaletteSpec> = {
  prism: {
    name: 'prism',
    low: [0.10, 0.30, 1.0],
    mid: [0.02, 0.88, 0.86],
    high: [1.0, 0.34, 0.08],
    cap: [1.0, 0.84, 0.44],
    well: [0.18, 0.95, 1.0],
    afterglow: [0.06, 0.42, 0.92],
    exposure: 1.02,
    bloom: 0.26,
  },
  argon: {
    name: 'argon',
    low: [0.06, 0.38, 1.0],
    mid: [0.28, 0.82, 1.0],
    high: [1.0, 0.56, 0.08],
    cap: [1.0, 0.88, 0.56],
    well: [0.46, 0.88, 1.0],
    afterglow: [0.14, 0.48, 0.98],
    exposure: 1.02,
    bloom: 0.25,
  },
  neon: {
    name: 'neon',
    low: [0.96, 0.06, 0.14],
    mid: [1.0, 0.36, 0.03],
    high: [0.74, 0.14, 1.0],
    cap: [1.0, 0.86, 0.46],
    well: [1.0, 0.66, 0.24],
    afterglow: [0.92, 0.16, 0.08],
    exposure: 1.00,
    bloom: 0.28,
  },
  calm: {
    name: 'calm',
    low: [0.04, 0.48, 0.64],
    mid: [0.14, 0.84, 0.68],
    high: [0.94, 0.74, 0.36],
    cap: [0.96, 0.88, 0.64],
    well: [0.30, 0.92, 0.78],
    afterglow: [0.06, 0.46, 0.56],
    exposure: 1.00,
    bloom: 0.22,
  },
};
const PALETTE_ORDER: PaletteName[] = ['prism', 'argon', 'neon', 'calm'];

interface ShotSpec {
  name: ShotName;
  pos: V3;
  look: V3;
  focal: number;
  aperture: number;
  focusDist: number;
  orbitRate: number;
  holdBeats: number;
  fitWidth: number;
  quietOk: boolean;
}

const SHOTS: Record<ShotName, ShotSpec> = {
  hero: {
    name: 'hero',
    pos: [0.0, 3.80, 4.25],
    look: [0.0, 0.0, 0.05],
    focal: 1.92,
    aperture: 0.0,
    focusDist: 5.7,
    orbitRate: 0.048,
    holdBeats: 12,
    fitWidth: 5.5,
    quietOk: true,
  },
  top: {
    name: 'top',
    pos: [0.0, 5.25, 0.62],
    look: [0.0, 0.0, 0.0],
    focal: 1.88,
    aperture: 0.0,
    focusDist: 5.3,
    orbitRate: 0.022,
    holdBeats: 12,
    fitWidth: 5.5,
    quietOk: true,
  },
  low: {
    name: 'low',
    pos: [0.0, 0.96, 4.45],
    look: [0.0, 0.12, 0.0],
    focal: 2.08,
    aperture: 0.36,
    focusDist: 3.35,
    orbitRate: 0.06,
    holdBeats: 10,
    fitWidth: 5.3,
    quietOk: false,
  },
  macro: {
    name: 'macro',
    pos: [1.50, 0.64, 2.38],
    look: [0.42, 0.10, 1.12],
    focal: 2.32,
    aperture: 0.56,
    focusDist: 1.72,
    orbitRate: 0.045,
    holdBeats: 8,
    fitWidth: 3.0,
    quietOk: false,
  },
  orbit: {
    name: 'orbit',
    pos: [2.65, 2.45, 3.60],
    look: [0.0, 0.04, 0.04],
    focal: 1.92,
    aperture: 0.16,
    focusDist: 4.6,
    orbitRate: 0.16,
    holdBeats: 12,
    fitWidth: 5.5,
    quietOk: true,
  },
};
const SHOT_ORDER: ShotName[] = ['hero', 'top', 'low', 'macro', 'orbit'];
const MODE_ORDER: ModeName[] = ['stereo', 'crown', 'lissajous'];

// ---------------------------------------------------------------------------------------------
// Small vector helpers

function v3Sub(a: V3, b: V3): V3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function v3Cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function v3Norm(a: V3): V3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
function v3Lerp(a: V3, b: V3, t: number): V3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function rotY(p: V3, a: number): V3 {
  const c = Math.cos(a), s = Math.sin(a);
  return [p[0] * c - p[2] * s, p[1], p[0] * s + p[2] * c];
}

// ---------------------------------------------------------------------------------------------
// Procedural tiling 256x256 RGBA8 noise texture (one-time upload)

function createNoiseTexture(gl: GL): WebGLTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  let s = 0x13579bdf;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 24) & 255;
  };
  for (let i = 0; i < data.length; i++) data[i] = next();
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, size, size);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return tex;
}

// ---------------------------------------------------------------------------------------------
// Main Visualizer Factory

const Circular: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'circular', {
    beam: { vs: BEAM_VS, fs: BEAM_FS },
    phosphor: { fs: PHOSPHOR_FS, textures: ['beamT', 'prevT'] },
    wellBlur: { fs: WELL_BLUR_FS, textures: ['srcT'] },
    stage: { fs: STAGE_FS, textures: ['barT', 'wellAccT', 'wellGlowT', 'noiseT'] },
    chassis: { vs: CHASSIS_VS, fs: CHASSIS_FS, textures: ['barT', 'noiseT'] },
    rod: { vs: ROD_VS, fs: ROD_FS, textures: ['barT'] },
    spark: { vs: SPARK_VS, fs: SPARK_FS },
    dof: { fs: DOF_FS, textures: ['sceneT'] },
    down: { fs: DOWN_FS, textures: ['srcT'] },
    up: { fs: UP_FS, textures: ['lowerT', 'sameT'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'dofT', 'bloomT', 'noiseT'] },
  }, UNIFORM_FLOATS);

  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // Parse URL overrides (?shot=, ?palette=, ?mode=, ?drop=1)
  const qp = new URLSearchParams(window.location.search);
  const views = createCamera(SHOT_ORDER, qp.get('shot'), () => shotName, (_, name) => {
    beatsInShot = 0;
    if (name && name !== shotName) {
      shotName = name;
      camOrbit = 0;
    }
  });
  const lockedPalette = (PALETTE_ORDER.includes(qp.get('palette') as PaletteName) ? qp.get('palette') as PaletteName : null);
  const lockedMode = (MODE_ORDER.includes(qp.get('mode') as ModeName) ? qp.get('mode') as ModeName : null);
  const forceDrop = qp.get('drop') === '1';

  // --- Static GPU resources ---
  const noiseTex = createNoiseTexture(gl);

  // Bar state data texture: 128 x 2 RGBA16F (REPEAT in S, CLAMP in T)
  // Row 0: length, energy, bandT, flash
  // Row 1: peakPos, peakEnergy, vel, twinkle
  const barData = new Float32Array(BARS * 2 * 4);
  const barTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, barTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, BARS, 2, 0, gl.RGBA, gl.FLOAT, barData);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // Upload procedural 3D meshes (chassis & single bevelled quartz rod)
  function uploadMesh(mesh: Mesh) {
    const posBuf = gl.createBuffer()!;
    const nrmBuf = gl.createBuffer()!;
    const idxBuf = gl.createBuffer()!;
    const vao = passes.vertexArray(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.pos), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.nrm), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(mesh.idx), gl.STATIC_DRAW);
    });
    return {
      vao,
      count: mesh.idx.length,
      dispose() {
        gl.deleteBuffer(posBuf);
        gl.deleteBuffer(nrmBuf);
        gl.deleteBuffer(idxBuf);
      },
    };
  }

  const chassisGpu = uploadMesh(buildChassisMesh());
  const rodGpu = uploadMesh(buildRodMesh());

  // Dynamic instanced buffer for center well waveform beam segments
  const beamSegData = new Float32Array(MAX_WAVE_SEGS * 8);
  const beamBuf = gl.createBuffer()!;
  const beamVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, beamBuf);
    gl.bufferData(gl.ARRAY_BUFFER, beamSegData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(1, 1);
  });

  // Dynamic instanced buffer for 3D bokeh sparks (12 floats per spark)
  const sparkData = new Float32Array(MAX_SPARKS * 12);
  const sparkBuf = gl.createBuffer()!;
  const sparkVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
    gl.bufferData(gl.ARRAY_BUFFER, sparkData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 48, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 48, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 48, 32);
    gl.vertexAttribDivisor(2, 1);
  });

  // Fixed-size center well phosphor targets
  const wellBeamT = createTarget(gl, WELL_SIZE, WELL_SIZE, 'r16f');
  let wellAccA = createTarget(gl, WELL_SIZE, WELL_SIZE, 'rg16f');
  let wellAccB = createTarget(gl, WELL_SIZE, WELL_SIZE, 'rg16f');
  const wellGlowTmp = createTarget(gl, WELL_GLOW_SIZE, WELL_GLOW_SIZE, 'rg16f');
  const wellGlowT = createTarget(gl, WELL_GLOW_SIZE, WELL_GLOW_SIZE, 'rg16f');

  // Dynamic screen-sized targets (rebuilt on resize or quality step)
  interface ScreenTargets {
    sceneT: Target;
    depthRb: WebGLRenderbuffer;
    dofT: Target;
    bloomDown: Target[];
    bloomUp: Target[];
  }
  let targets: ScreenTargets | null = null;
  let olderFrame: WebGLSync | null = null;
  let latestFrame: WebGLSync | null = null;
  let drawInterval = 0;
  let qualityIdx = 0;
  let slowFrames = 0;
  let cssW = 1280, cssH = 720, curDpr = 1;

  function freeScreenTargets() {
    if (!targets) return;
    deleteTarget(gl, targets.sceneT);
    gl.deleteRenderbuffer(targets.depthRb);
    deleteTarget(gl, targets.dofT);
    for (const t of targets.bloomDown) deleteTarget(gl, t);
    for (const t of targets.bloomUp) deleteTarget(gl, t);
    targets = null;
  }

  function buildScreenTargets() {
    freeScreenTargets();
    const rawW = Math.max(2, Math.round(cssW * curDpr));
    const rawH = Math.max(2, Math.round(cssH * curDpr));
    const cap = Math.min(1, Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, rawW * rawH)));
    const outW = Math.max(2, Math.round(rawW * cap));
    const outH = Math.max(2, Math.round(rawH * cap));
    canvas.width = outW;
    canvas.height = outH;

    const q = QUALITY[qualityIdx];
    const sw = Math.max(2, Math.round(outW * q));
    const sh = Math.max(2, Math.round(outH * q));

    const sceneT = createTarget(gl, sw, sh, 'rgba16f');
    const depthRb = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, sw, sh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneT.fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const dofT = createTarget(gl, Math.max(2, sw >> 1), Math.max(2, sh >> 1), 'rgba16f');

    const bloomDown: Target[] = [];
    const bloomUp: Target[] = [];
    let bw = Math.max(2, sw >> 1);
    let bh = Math.max(2, sh >> 1);
    for (let i = 0; i < 5; i++) {
      bloomDown.push(createTarget(gl, bw, bh, 'rgba16f'));
      if (i < 4) bloomUp.push(createTarget(gl, bw, bh, 'rgba16f'));
      bw = Math.max(2, bw >> 1);
      bh = Math.max(2, bh >> 1);
    }

    targets = { sceneT, depthRb, dofT, bloomDown, bloomUp };
  }

  // --- Simulation & music state ---
  const barSmooth = new Float32Array(BARS);
  const barPeak = new Float32Array(BARS);
  const barPeakHold = new Float32Array(BARS);
  const barPeakVel = new Float32Array(BARS);
  const barFlash = new Float32Array(BARS);
  const barTwinkle = new Float32Array(BARS);
  const bands64 = new Float32Array(64);
  const bands64Temp = new Float32Array(64);

  // Precompute log-spaced FFT bin boundaries for 64 bands (45 Hz .. 14 kHz, fftSize 2048)
  const LOG_BINS = 64;
  const binLo = new Int32Array(LOG_BINS);
  const binHi = new Int32Array(LOG_BINS);
  const binTilt = new Float32Array(LOG_BINS);
  const nyquist = 24000; // typical 48 kHz; gracefully covers 44.1 kHz too
  for (let i = 0; i < LOG_BINS; i++) {
    const f0 = 45 * Math.pow(14000 / 45, i / LOG_BINS);
    const f1 = 45 * Math.pow(14000 / 45, (i + 1) / LOG_BINS);
    const b0 = Math.max(1, Math.floor((f0 / nyquist) * 1024));
    const b1 = Math.max(b0 + 1, Math.min(1023, Math.ceil((f1 / nyquist) * 1024)));
    binLo[i] = b0;
    binHi[i] = b1;
    // Subtle pink-noise tilt compensation so mids/highs balance naturally with sub-bass
    binTilt[i] = 0.84 + 0.34 * Math.pow(i / (LOG_BINS - 1), 0.75);
  }

  // 3D ballistic sparks pool
  interface Spark {
    x: number; y: number; z: number;
    vx: number; vy: number; vz: number;
    life: number; maxLife: number;
    size: number;
    r: number; g: number; b: number; energy: number;
  }
  const sparks: Spark[] = Array.from({ length: MAX_SPARKS }, () => ({
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, size: 0.02, r: 1, g: 1, b: 1, energy: 0,
  }));
  let sparkCursor = 0;

  // Kick shockwave rings on the plinth
  interface Shockwave { r: number; age: number; strength: number; hueBias: number; }
  const shockwaves: Shockwave[] = Array.from({ length: WAVES }, () => ({ r: 1.2, age: 10, strength: 0, hueBias: 0 }));
  let waveCursor = 0;

  // Musical envelopes & phase accumulators (NEVER time * audio!)
  let frameNum = 0;
  let ringAngle = 0;
  let camOrbit = 0;
  let swayPhase = 0;
  let idleWavePhase = 0;

  let beatPulse = 0;
  let kickRecoil = 0;
  let kickVel = 0;
  let snareFlash = 0;
  let snareAngle = 0;
  let hatSparkle = 0;

  let smoothSub = 0;
  let smoothMid = 0;
  let smoothHigh = 0;
  let smoothLevel = 0;
  let quietMix = 0;
  let quietTimer = 0;

  // Drop detector (fast 0.3s vs slow 6.0s RMS rise + recovery + 8s cooldown)
  let fastRms = 0;
  let slowRms = 0;
  let dropArmed = false;
  let dropCharge = 0;
  let dropFlash = 0;
  let dropCooldown = 0;
  let dropDemoTimer = forceDrop ? 0.5 : -1;

  // Camera shot, palette, and mode state
  let shotName: ShotName = views.held ?? 'hero';
  let paletteName: PaletteName = lockedPalette ?? 'prism';
  let modeName: ModeName = lockedMode ?? 'stereo';
  let beatsInShot = 0;
  let totalStrongBeats = 0;

  // Smoothly interpolated palette values
  const curPal = {
    low: [...PALETTES[paletteName].low] as V3,
    mid: [...PALETTES[paletteName].mid] as V3,
    high: [...PALETTES[paletteName].high] as V3,
    cap: [...PALETTES[paletteName].cap] as V3,
    well: [...PALETTES[paletteName].well] as V3,
    afterglow: [...PALETTES[paletteName].afterglow] as V3,
    exposure: PALETTES[paletteName].exposure,
    bloom: PALETTES[paletteName].bloom,
  };

  function samplePaletteColor(t: number): V3 {
    const a = smooth(clamp(t * 2));
    const b = smooth(clamp((t - 0.5) * 2));
    const c = v3Lerp(curPal.low, curPal.mid, a);
    return v3Lerp(c, curPal.high, b);
  }

  function spawnSpark(barIdx: number, barLen: number, bandT: number, boost: number) {
    const sp = sparks[sparkCursor];
    sparkCursor = (sparkCursor + 1) % MAX_SPARKS;
    const ang = ringAngle + ((barIdx + 0.5) / BARS) * TAU + rnd(-0.015, 0.015);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const rSpawn = R_BAR_BASE + barLen + 0.03;
    const spd = rnd(0.85, 2.35) * (0.7 + 0.65 * boost);
    sp.x = ca * rSpawn;
    sp.y = BAR_Y + rnd(-0.01, 0.03);
    sp.z = sa * rSpawn;
    sp.vx = ca * spd + rnd(-0.18, 0.18);
    sp.vy = rnd(0.35, 1.35) * (0.65 + 0.5 * boost);
    sp.vz = sa * spd + rnd(-0.18, 0.18);
    sp.maxLife = rnd(0.45, 1.15);
    sp.life = sp.maxLife;
    sp.size = rnd(0.014, 0.032) * (0.85 + 0.35 * boost);
    const col = samplePaletteColor(bandT);
    sp.r = lerp(col[0], curPal.cap[0], 0.35);
    sp.g = lerp(col[1], curPal.cap[1], 0.35);
    sp.b = lerp(col[2], curPal.cap[2], 0.35);
    sp.energy = rnd(2.2, 4.8) * (0.7 + 0.7 * boost);
  }

  function launchShockwave(strength: number, hueBias = 0) {
    const w = shockwaves[waveCursor];
    waveCursor = (waveCursor + 1) % WAVES;
    w.r = R_RING_OUT - 0.05;
    w.age = 0;
    w.strength = strength;
    w.hueBias = hueBias;
  }

  function triggerDropEvent(sens: number) {
    dropFlash = 1.0;
    dropCharge = 0;
    dropArmed = false;
    dropCooldown = 8.5;
    beatPulse = 1.0;
    kickVel += 7.5;
    launchShockwave(1.55, 0.75);
    // Big radial spark eruption around the whole instrument
    for (let k = 0; k < 56; k++) {
      const idx = Math.floor((k / 56) * BARS);
      const len = BAR_MIN_LEN + barSmooth[idx] * BAR_MAX_LEN;
      spawnSpark(idx, len, barData[idx * 4 + 2], 1.35 * clamp(sens, 0.5, 1.5));
    }
    if (!views.held) {
      shotName = shotName === 'low' ? 'hero' : 'low';
      beatsInShot = 0;
      camOrbit = rnd(-0.25, 0.25);
    }
    if (!lockedPalette) {
      paletteName = paletteName === 'neon' ? 'prism' : 'neon';
    }
  }

  function chooseNextShot() {
    if (views.held) return;
    const candidates = SHOT_ORDER.filter(s => s !== shotName && (quietMix < 0.5 || SHOTS[s].quietOk));
    const pick = candidates[Math.floor(Math.random() * candidates.length)] ?? 'hero';
    shotName = pick;
    beatsInShot = 0;
    camOrbit = rnd(-0.35, 0.35);
  }

  function chooseNextLook() {
    if (!lockedMode) {
      const idx = (MODE_ORDER.indexOf(modeName) + 1) % MODE_ORDER.length;
      modeName = MODE_ORDER[idx];
    }
    if (!lockedPalette) {
      if (quietMix > 0.55) paletteName = 'calm';
      else if (smoothHigh > 0.42 && smoothSub > 0.45) paletteName = 'neon';
      else if (smoothMid > smoothSub * 0.95) paletteName = 'argon';
      else paletteName = 'prism';
    }
  }

  function buildWaveformSegments(audio: AudioFrame, sens: number): number {
    const wave = audio.waveformFloat({ fftSize: 1024 });
    const n = wave.length;
    const stereo = audio.stereo();
    const isQuiet = audio.silent || smoothLevel < 0.03;

    let segCount = 0;
    const writeSeg = (ax: number, ay: number, bx: number, by: number, energy: number, sigma: number) => {
      if (segCount >= MAX_WAVE_SEGS) return;
      const o = segCount * 8;
      beamSegData[o] = ax;
      beamSegData[o + 1] = ay;
      beamSegData[o + 2] = bx;
      beamSegData[o + 3] = by;
      beamSegData[o + 4] = energy;
      beamSegData[o + 5] = sigma;
      beamSegData[o + 6] = 0;
      beamSegData[o + 7] = 0;
      segCount++;
    };

    const gain = clamp(sens, 0.2, 2.2) * (0.82 + 0.22 * snareFlash + 0.16 * beatPulse);
    const sigBase = 0.0085 + 0.003 * beatPulse;
    const energyBase = (0.011 + 0.014 * smoothLevel + 0.012 * beatPulse) * (isQuiet ? 0.65 : 1.0);

    if (isQuiet) {
      // Serene breathing calibration halo in silence
      const pts = 96;
      const r0 = 0.46 + 0.025 * Math.sin(idleWavePhase * 1.4);
      for (let i = 0; i < pts; i++) {
        const a0 = (i / pts) * TAU + idleWavePhase * 0.2;
        const a1 = ((i + 1) / pts) * TAU + idleWavePhase * 0.2;
        const m0 = r0 + 0.018 * Math.sin(a0 * 3 + idleWavePhase);
        const m1 = r0 + 0.018 * Math.sin(a1 * 3 + idleWavePhase);
        writeSeg(Math.cos(a0) * m0, Math.sin(a0) * m0, Math.cos(a1) * m1, Math.sin(a1) * m1, 0.009, 0.008);
      }
      return segCount;
    }

    if (modeName === 'stereo') {
      // Zero-crossing triggered horizontal Tektronix trace inside circular aperture
      let trig = 0;
      const searchEnd = Math.min(n - 260, 512);
      for (let i = 1; i < searchEnd; i++) {
        if (wave[i - 1] <= 0 && wave[i] > 0 && wave[i + 2] > wave[i - 1]) {
          trig = i;
          break;
        }
      }
      const steps = 220;
      let px = 0, py = 0;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const x = (u * 2 - 1) * 0.80;
        const win = Math.sin(u * Math.PI); // taper neatly at circular bezel edges
        const sample = wave[trig + i] ?? 0;
        const y = clamp(sample * 1.05 * gain * Math.pow(win, 0.45), -0.72, 0.72);
        if (i > 0) writeSeg(px, py, x, y, energyBase * (0.65 + 0.55 * win), sigBase);
        px = x; py = y;
      }
      // Crisp subtle polar reference ring pulsing gently with beat
      const haloPts = 64;
      const hr = 0.66 + 0.04 * beatPulse;
      for (let i = 0; i < haloPts; i++) {
        const a0 = (i / haloPts) * TAU;
        const a1 = ((i + 1) / haloPts) * TAU;
        writeSeg(Math.cos(a0) * hr, Math.sin(a0) * hr, Math.cos(a1) * hr, Math.sin(a1) * hr, 0.0045 + 0.006 * beatPulse, 0.0075);
      }
    } else if (modeName === 'crown') {
      // Seamless closed polar ring waveform (ends crossfaded)
      const steps = 256;
      const baseR = 0.50 + 0.07 * smoothSub + 0.06 * beatPulse;
      let px = 0, py = 0;
      const overlap = 32;
      for (let i = 0; i <= steps; i++) {
        const idx = i % steps;
        let s = wave[idx] ?? 0;
        if (idx < overlap) {
          const wBlend = idx / overlap;
          s = lerp(wave[steps + idx] ?? s, s, wBlend);
        }
        const a = (idx / steps) * TAU + idleWavePhase * 0.18;
        const r = clamp(baseR + s * 0.42 * gain, 0.14, 0.84);
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        if (i > 0) writeSeg(px, py, x, y, energyBase * 0.95, sigBase);
        px = x; py = y;
      }
    } else {
      // True stereo X-Y Lissajous / goniometer (falls back to quadrature phase shift if mono)
      const L = stereo.left;
      const R = stereo.right;
      const len = Math.min(L.length, R.length);
      let diffSum = 0;
      for (let i = 0; i < Math.min(64, len); i++) diffSum += Math.abs(L[i] - R[i]);
      const isMono = diffSum < 1e-3;
      const steps = 320;
      const quadShift = 18;
      let px = 0, py = 0;
      for (let i = 0; i <= steps; i++) {
        const sx = (L[i % len] ?? 0) * 1.15 * gain;
        const sy = (isMono ? (L[(i + quadShift) % len] ?? 0) : (R[i % len] ?? 0)) * 1.15 * gain;
        // Rotate 45 deg like a real studio goniometer (mono = vertical center line)
        const gx = isMono ? sx : (sx - sy) * 0.7071;
        const gy = isMono ? sy : (sx + sy) * 0.7071;
        const rad = Math.hypot(gx, gy);
        const lim = rad > 0.80 ? 0.80 / rad : 1.0;
        const x = gx * lim;
        const y = gy * lim;
        if (i > 0) writeSeg(px, py, x, y, energyBase * 0.85, sigBase * 0.92);
        px = x; py = y;
      }
    }

    return segCount;
  }

  return app.instance({
    camera: views,
    resize(w, h, dpr) {
      cssW = Math.max(1, w);
      cssH = Math.max(1, h);
      curDpr = Math.min(2, Math.max(1, dpr));
      buildScreenTargets();
    },

    frame({ audio, settings, dt, time }) {
      const stepDt = Math.min(dt, 1 / 24);

      const sens = clamp(settings.sensitivity, 0.1, 3.0);
      const speed = clamp(settings.speed, 0.1, 3.0);
      const scale = clamp(settings.scale, 0.5, 3.0);

      // --- 1. Audio analysis & musical physics ---
      const rawSub = clamp((audio.bands.sub * 0.65 + audio.bands.bass * 0.55) * sens, 0, 1.4);
      const rawMid = clamp((audio.bands.lowMid * 0.45 + audio.bands.mid * 0.65) * sens, 0, 1.4);
      const rawHigh = clamp((audio.bands.highMid * 0.55 + audio.bands.treble * 0.65) * sens, 0, 1.4);
      const rawLevel = clamp(audio.level.rms * 2.1 * sens, 0, 1.3);

      const kFast = 1 - Math.exp(-stepDt * 12);
      const kSlow = 1 - Math.exp(-stepDt * 3.5);
      smoothSub += (rawSub - smoothSub) * kFast;
      smoothMid += (rawMid - smoothMid) * kFast;
      smoothHigh += (rawHigh - smoothHigh) * kFast;
      smoothLevel += (rawLevel - smoothLevel) * kSlow;

      // Quiet / calm passage detection
      const isCalmNow = audio.silent || (audio.beat.confidence < 0.28 && smoothLevel < 0.22);
      quietTimer = isCalmNow ? Math.min(12, quietTimer + stepDt) : Math.max(0, quietTimer - stepDt * 2.5);
      const quietTarget = audio.silent ? 1.0 : quietTimer > 4.0 ? 0.72 : 0.0;
      quietMix += (quietTarget - quietMix) * (1 - Math.exp(-stepDt * 1.4));

      // Drop detector (fast 0.3s vs slow 6s RMS ratio + confident rhythm + recovery + 8.5s cooldown)
      fastRms += (audio.level.rms - fastRms) * (1 - Math.exp(-stepDt / 0.3));
      slowRms += (audio.level.rms - slowRms) * (1 - Math.exp(-stepDt / 6.0));
      dropCooldown = Math.max(0, dropCooldown - stepDt);
      if (time > 4.0 && dropCooldown <= 0 && slowRms > 0.02 && audio.beat.confidence >= 0.42) {
        const ratio = fastRms / Math.max(slowRms, 0.01);
        if (ratio > 1.65 && fastRms > 0.14) {
          dropArmed = true;
          dropCharge = Math.min(1, dropCharge + stepDt * 1.8);
        } else {
          dropCharge *= Math.exp(-stepDt * 2.5);
        }
      } else {
        dropCharge *= Math.exp(-stepDt * 3.0);
      }

      if (forceDrop) {
        dropDemoTimer -= stepDt;
        if (dropDemoTimer <= 0) {
          triggerDropEvent(sens);
          dropDemoTimer = 4.2;
        }
      }

      // Beat, kick, snare, hi-hat triggers
      const hit = beatHit(audio);
      const str = beatStrength(audio);
      if (hit) {
        const p = clamp(str * (0.75 + 0.35 * sens), 0, 1.35);
        beatPulse = Math.max(beatPulse, p);
        kickVel += p * 5.2;
        launchShockwave(0.55 + 0.85 * p, p > STRONG_BEAT ? 0.45 : 0.0);

        if (str >= STRONG_BEAT) {
          beatsInShot++;
          totalStrongBeats++;
          if (dropArmed) {
            triggerDropEvent(sens);
          } else {
            if (beatsInShot >= SHOTS[shotName].holdBeats) chooseNextShot();
            if (totalStrongBeats > 0 && totalStrongBeats % 32 === 0) chooseNextLook();
          }
        }
      }
      if (audio.onsets.kick.hit && !hit) {
        const k = clamp(audio.onsets.kick.strength * 0.65 * sens, 0, 0.9);
        kickVel += k * 2.4;
        beatPulse = Math.max(beatPulse, k * 0.55);
      }
      if (audio.onsets.snare.hit) {
        const s = clamp(audio.onsets.snare.strength * (0.7 + 0.35 * sens), 0, 1.25);
        snareFlash = Math.max(snareFlash, s);
        snareAngle = ringAngle + rnd(0, TAU);
      }
      if (audio.onsets.hat.hit) {
        const h = clamp(audio.onsets.hat.strength * (0.65 + 0.35 * sens), 0, 1.2);
        hatSparkle = Math.max(hatSparkle, h);
        // Light up random high-frequency rod bevel twinkles
        for (let k = 0; k < 10; k++) {
          const idx = Math.floor(Math.random() * BARS);
          barTwinkle[idx] = Math.max(barTwinkle[idx], h * rnd(0.6, 1.0));
        }
      }

      // Frame-rate independent decays & damped spring for mechanical chassis recoil
      beatPulse *= Math.exp(-stepDt / 0.135);
      snareFlash *= Math.exp(-stepDt / 0.17);
      hatSparkle *= Math.exp(-stepDt / 0.085);
      dropFlash *= Math.exp(-stepDt / 0.42);

      // Damped harmonic spring (natural freq ~28 rad/s, critically-ish damped)
      const springAcc = -420 * kickRecoil - 24 * kickVel;
      kickVel += springAcc * stepDt;
      kickRecoil = clamp(kickRecoil + kickVel * stepDt, -0.35, 1.0);

      // Phase accumulators (audio modulates rate only!)
      ringAngle = (ringAngle + stepDt * speed * (0.08 + 0.16 * smoothMid + 0.10 * beatPulse)) % TAU;
      camOrbit = (camOrbit + stepDt * speed * SHOTS[shotName].orbitRate * (0.75 + 0.45 * smoothLevel)) % TAU;
      swayPhase = (swayPhase + stepDt * speed * (0.45 + 0.25 * smoothLevel)) % TAU;
      idleWavePhase = (idleWavePhase + stepDt * speed * (0.7 + 0.5 * smoothMid)) % TAU;

      // Update expanding plinth shockwaves
      for (const w of shockwaves) {
        if (w.strength > 0.004) {
          w.age += stepDt;
          w.r += stepDt * (3.4 + 2.2 * speed);
          w.strength *= Math.exp(-stepDt / 0.58);
        }
      }

      // Smooth palette transition (and shift to Biolum Calm in sustained quiet passages)
      const targetPalKey: PaletteName = lockedPalette ?? (quietMix > 0.65 ? 'calm' : paletteName);
      const targetPal = PALETTES[targetPalKey];
      const kPal = 1 - Math.exp(-stepDt * 2.2);
      curPal.low = v3Lerp(curPal.low, targetPal.low, kPal);
      curPal.mid = v3Lerp(curPal.mid, targetPal.mid, kPal);
      curPal.high = v3Lerp(curPal.high, targetPal.high, kPal);
      curPal.cap = v3Lerp(curPal.cap, targetPal.cap, kPal);
      curPal.well = v3Lerp(curPal.well, targetPal.well, kPal);
      curPal.afterglow = v3Lerp(curPal.afterglow, targetPal.afterglow, kPal);
      curPal.exposure = lerp(curPal.exposure, targetPal.exposure, kPal);
      curPal.bloom = lerp(curPal.bloom, targetPal.bloom, kPal);

      // --- 2. Log-spaced 64-band spectrum -> 128 radial optical rods + gravity peak caps ---
      const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.68 });
      let meanAll = 0;
      for (let i = 0; i < LOG_BINS; i++) {
        let sum = 0;
        let peakV = 0;
        const lo = binLo[i], hi = binHi[i];
        for (let b = lo; b < hi; b++) {
          const v = spec[b];
          sum += v;
          if (v > peakV) peakV = v;
        }
        const mean = sum / Math.max(1, hi - lo);
        const mixed = (mean * 0.62 + peakV * 0.38) / 255;
        // Subtract quiet noise floor and apply strong dynamic contrast so peaks leap out over valleys
        const floored = clamp((mixed * binTilt[i] * sens - 0.14) / 0.86, 0, 1.3);
        const shaped = Math.pow(floored, 2.05);
        bands64Temp[i] = clamp(shaped, 0, 1.1);
        meanAll += bands64Temp[i];
      }
      meanAll /= LOG_BINS;
      // Local spectral contrast + gentle 3-tap coherence so loud tracks carve sculpted crests & valleys
      for (let i = 0; i < LOG_BINS; i++) {
        const l = bands64Temp[Math.max(0, i - 1)];
        const c = bands64Temp[i];
        const r = bands64Temp[Math.min(LOG_BINS - 1, i + 1)];
        const smoothV = l * 0.18 + c * 0.64 + r * 0.18;
        const contrast = Math.max(0, smoothV - meanAll * 0.32) * 1.28;
        bands64[i] = clamp(lerp(smoothV, contrast, 0.65), 0, 1.12);
      }

      // Map 64 log bands onto 128 rods according to display mode:
      // - stereo: bilateral mirror, bass anchored at 6 o'clock (bottom = +Z, angle PI/2), highs at 12 o'clock (-Z)
      // - crown: 4-fold radial crown symmetry
      // - lissajous: smooth bilateral wrap with subtle mid-frequency wave undulation
      const attackK = 1 - Math.exp(-stepDt * 28);
      const decayK = 1 - Math.exp(-stepDt * 8.5);
      let topBarIdx = 0;
      let topBarVal = 0;

      for (let i = 0; i < BARS; i++) {
        // Offset index so i=32 sits at +PI/2 (foreground bottom on hero/top shots!)
        const shifted = (i - 32 + BARS) % BARS;
        let bandIdx: number;
        if (modeName === 'crown') {
          const q = shifted % 32;
          const tri = q < 16 ? q : 31 - q;
          bandIdx = Math.min(LOG_BINS - 1, Math.floor((tri / 15) * (LOG_BINS - 1)));
        } else {
          // Bilateral semicircle: 0 (bottom) -> 63 (top) on both left & right halves
          const half = shifted < 64 ? shifted : 127 - shifted;
          bandIdx = half;
        }

        const bandT = bandIdx / (LOG_BINS - 1);
        // Tight inward pull during drop build-up, explosive expansion on beat/drop
        const targetE = clamp(bands64[bandIdx] * (1.0 - 0.35 * dropCharge) + (audio.silent ? 0 : 0.025 * beatPulse), 0, 1.15);
        const prev = barSmooth[i];
        barSmooth[i] = prev + (targetE - prev) * (targetE > prev ? attackK : decayK);
        const e = barSmooth[i];

        if (e > topBarVal) { topBarVal = e; topBarIdx = i; }

        // Physical rod length
        const rodLen = BAR_MIN_LEN + e * BAR_MAX_LEN * (1.0 + 0.14 * beatPulse + 0.28 * dropFlash);

        // Gravity-falling jewelled peak-hold cap
        const minCap = rodLen + 0.042;
        if (minCap >= barPeak[i]) {
          barPeak[i] = minCap;
          barPeakHold[i] = 0.24; // brief optical hold at apex
          barPeakVel[i] = 0;
        } else if (barPeakHold[i] > 0) {
          barPeakHold[i] -= stepDt;
        } else {
          barPeakVel[i] += 2.35 * stepDt; // gravity acceleration
          barPeak[i] = Math.max(minCap, barPeak[i] - barPeakVel[i] * stepDt);
        }

        // Flash on sudden local transient rise or beat
        const rise = Math.max(0, targetE - prev);
        barFlash[i] = Math.max(barFlash[i] * Math.exp(-stepDt / 0.11), clamp(rise * 3.2 + (hit ? str * 0.45 * e : 0), 0, 1.2));
        barTwinkle[i] *= Math.exp(-stepDt / 0.09);

        // Pack row 0: length, energy, bandT, flash
        const o0 = i * 4;
        barData[o0] = rodLen;
        barData[o0 + 1] = e;
        barData[o0 + 2] = bandT;
        barData[o0 + 3] = barFlash[i];

        // Pack row 1: peakPos, peakEnergy, vel, twinkle
        const o1 = (BARS + i) * 4;
        barData[o1] = barPeak[i];
        barData[o1 + 1] = clamp(0.14 + (barPeak[i] - BAR_MIN_LEN) / BAR_MAX_LEN * 0.95 + barFlash[i] * 0.35, 0.12, 1.35);
        barData[o1 + 2] = barPeakVel[i];
        barData[o1 + 3] = barTwinkle[i];
      }

      // --- 3. Spawn & integrate 3D ballistic sparks from true rod tips ---
      if (hit && str > 0.22 && !audio.silent) {
        const count = Math.floor(6 + str * 14 * clamp(sens, 0.5, 1.5));
        for (let k = 0; k < count; k++) {
          const idx = (topBarIdx + Math.floor(rnd(-18, 18)) + BARS) % BARS;
          if (barSmooth[idx] > 0.18) {
            spawnSpark(idx, barData[idx * 4], barData[idx * 4 + 2], str);
          }
        }
      }
      if (audio.onsets.snare.hit && !audio.silent) {
        for (let k = 0; k < 8; k++) {
          const idx = Math.floor(rnd(0, BARS));
          if (barData[idx * 4 + 2] > 0.35 && barSmooth[idx] > 0.16) {
            spawnSpark(idx, barData[idx * 4], barData[idx * 4 + 2], audio.onsets.snare.strength);
          }
        }
      }

      let activeSparks = 0;
      for (let i = 0; i < MAX_SPARKS; i++) {
        const sp = sparks[i];
        if (sp.life <= 0) continue;
        sp.life -= stepDt * speed;
        if (sp.life <= 0) continue;
        sp.vy -= 2.4 * stepDt; // subtle gravity arc over the plinth
        const drag = Math.exp(-stepDt * 1.15);
        sp.vx *= drag;
        sp.vz *= drag;
        sp.x += sp.vx * stepDt * speed;
        sp.y += sp.vy * stepDt * speed;
        sp.z += sp.vz * stepDt * speed;
        if (sp.y < 0.012) {
          sp.y = 0.012;
          sp.vy = Math.abs(sp.vy) * 0.35;
        }
        const o = activeSparks * 12;
        sparkData[o] = sp.x;
        sparkData[o + 1] = sp.y;
        sparkData[o + 2] = sp.z;
        sparkData[o + 3] = sp.size;
        sparkData[o + 4] = sp.vx;
        sparkData[o + 5] = sp.vy;
        sparkData[o + 6] = sp.vz;
        sparkData[o + 7] = clamp(sp.life / sp.maxLife, 0, 1);
        sparkData[o + 8] = sp.r;
        sparkData[o + 9] = sp.g;
        sparkData[o + 10] = sp.b;
        sparkData[o + 11] = sp.energy;
        activeSparks++;
      }

      // Allow two frames in flight so CPU and GPU can overlap. Poll without blocking
      // after the music updates: a deeper queue can stall the outgoing layer for seconds.
      drawInterval += dt;
      if (olderFrame) {
        if (gl.clientWaitSync(olderFrame, 0, 0) === gl.TIMEOUT_EXPIRED) return;
        gl.deleteSync(olderFrame);
        olderFrame = null;
      }

      // Measure time between actual draws, including ticks skipped while the GPU was busy.
      if (drawInterval > 0.036 && qualityIdx < QUALITY.length - 1) {
        if (++slowFrames > 28) {
          qualityIdx++;
          slowFrames = 0;
          buildScreenTargets();
        }
      } else if (drawInterval < 0.022 && slowFrames > 0) {
        slowFrames--;
      }
      const phosphorDt = drawInterval;
      drawInterval = 0;
      frameNum++;
      if (!targets) buildScreenTargets();
      const T = targets!;
      gl.bindTexture(gl.TEXTURE_2D, barTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, BARS, 2, gl.RGBA, gl.FLOAT, barData);

      // --- 4. Camera framing (portrait fitWidth + safe scale 0.5..3.0 + gentle handheld sway) ---
      const shot = SHOTS[shotName];
      const aspect = T.sceneT.w / T.sceneT.h;
      const basePos = rotY(shot.pos, camOrbit);
      const baseLook = shotName === 'macro' ? rotY(shot.look, camOrbit) : shot.look;

      // Safe scale mapping: <1 pulls back smoothly, >1 compresses gently so core stays framed at scale=3
      const zoom = scale >= 1 ? Math.pow(scale, 0.58) : Math.pow(scale, 0.85);
      // Portrait orientation widens lens cleanly so the circular silhouette never clips horizontally
      const portraitFit = aspect < 1 ? Math.max(aspect, 0.52) : 1.0;
      const focal = shot.focal * portraitFit * zoom;

      // Subtle cinematic breathing & kick micro-jolt
      const swayX = Math.sin(swayPhase) * 0.06;
      const swayY = Math.cos(swayPhase * 0.73) * 0.035 + kickRecoil * 0.025;
      const camPos: V3 = [basePos[0] + swayX, Math.max(0.28, basePos[1] + swayY), basePos[2]];
      const camF = v3Norm(v3Sub(baseLook, camPos));
      const worldUp: V3 = Math.abs(camF[1]) > 0.96 ? [0, 0, -1] : [0, 1, 0];
      const camR = v3Norm(v3Cross(camF, worldUp));
      const camU = v3Cross(camR, camF);

      // --- 5. Populate uniform buffer ---
      const hueRad = (settings.hueShift * Math.PI) / 180;
      const hueCos = Math.cos(hueRad);
      const hueSin = Math.sin(hueRad);

      U[AT.res] = T.sceneT.w; U[AT.res + 1] = T.sceneT.h; U[AT.res + 2] = aspect; U[AT.res + 3] = frameNum;
      U[AT.outRes] = canvas.width; U[AT.outRes + 1] = canvas.height; U[AT.outRes + 2] = time; U[AT.outRes + 3] = curDpr;

      U[AT.cam] = camPos[0]; U[AT.cam + 1] = camPos[1]; U[AT.cam + 2] = camPos[2]; U[AT.cam + 3] = focal;
      U[AT.camR] = camR[0]; U[AT.camR + 1] = camR[1]; U[AT.camR + 2] = camR[2]; U[AT.camR + 3] = shot.focusDist;
      U[AT.camU] = camU[0]; U[AT.camU + 1] = camU[1]; U[AT.camU + 2] = camU[2]; U[AT.camU + 3] = shot.aperture;
      U[AT.camF] = camF[0]; U[AT.camF + 1] = camF[1]; U[AT.camF + 2] = camF[2]; U[AT.camF + 3] = ringAngle;

      U[AT.colLow] = curPal.low[0]; U[AT.colLow + 1] = curPal.low[1]; U[AT.colLow + 2] = curPal.low[2]; U[AT.colLow + 3] = curPal.exposure;
      U[AT.colMid] = curPal.mid[0]; U[AT.colMid + 1] = curPal.mid[1]; U[AT.colMid + 2] = curPal.mid[2]; U[AT.colMid + 3] = curPal.bloom + 0.16 * dropFlash;
      U[AT.colHigh] = curPal.high[0]; U[AT.colHigh + 1] = curPal.high[1]; U[AT.colHigh + 2] = curPal.high[2]; U[AT.colHigh + 3] = hueCos;
      U[AT.colCap] = curPal.cap[0]; U[AT.colCap + 1] = curPal.cap[1]; U[AT.colCap + 2] = curPal.cap[2]; U[AT.colCap + 3] = hueSin;
      U[AT.colWell] = curPal.well[0]; U[AT.colWell + 1] = curPal.well[1]; U[AT.colWell + 2] = curPal.well[2]; U[AT.colWell + 3] = dropFlash;
      U[AT.colAft] = curPal.afterglow[0]; U[AT.colAft + 1] = curPal.afterglow[1]; U[AT.colAft + 2] = curPal.afterglow[2]; U[AT.colAft + 3] = 0.025 + 0.06 * smoothLevel;

      U[AT.mus] = beatPulse; U[AT.mus + 1] = kickRecoil; U[AT.mus + 2] = snareFlash; U[AT.mus + 3] = hatSparkle;
      U[AT.mus2] = smoothSub; U[AT.mus2 + 1] = smoothMid; U[AT.mus2 + 2] = smoothHigh; U[AT.mus2 + 3] = smoothLevel;
      U[AT.fx] = snareAngle; U[AT.fx + 1] = dropCharge; U[AT.fx + 2] = dropFlash; U[AT.fx + 3] = quietMix;

      U[AT.ph] = Math.exp(-phosphorDt / 0.022); // crisp fast phosphor fluorescence
      U[AT.ph + 1] = Math.exp(-phosphorDt / 0.095); // tight warm phosphor afterglow
      U[AT.ph + 2] = 0.32; // afterglow weight (keeps trace razor-sharp)
      U[AT.ph + 3] = 0.036; // film grain

      for (let i = 0; i < WAVES; i++) {
        const o = AT.waves + i * 4;
        U[o] = shockwaves[i].r;
        U[o + 1] = shockwaves[i].age;
        U[o + 2] = shockwaves[i].strength;
        U[o + 3] = shockwaves[i].hueBias;
      }
      ubo.upload();

      // --- 6. Render Pass 1 & 2: Center Well Phosphor Beam + Persistence + Glow ---
      const segs = buildWaveformSegments(audio, sens);
      if (segs > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, beamBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, beamSegData.subarray(0, segs * 8));
      }
      passes.drawInstanced(wellBeamT, prog.beam, beamVao, 6, segs, { clear: true, additive: true });
      passes.draw(wellAccB, prog.phosphor, [wellBeamT.tex, wellAccA.tex]);
      [wellAccA, wellAccB] = [wellAccB, wellAccA];

      passes.use(prog.wellBlur);
      gl.uniform2f(prog.wellBlur.loc('uDir'), 1, 0);
      passes.draw(wellGlowTmp, prog.wellBlur, [wellAccA.tex]);
      gl.uniform2f(prog.wellBlur.loc('uDir'), 0, 1);
      passes.draw(wellGlowT, prog.wellBlur, [wellGlowTmp.tex]);

      // --- 7. Render Pass 3: Obsidian Plinth & Recessed Phosphor Well (writes HDR + depth) ---
      gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneT.fbo);
      gl.viewport(0, 0, T.sceneT.w, T.sceneT.h);
      gl.clearDepth(1.0);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.ALWAYS);
      gl.depthMask(true);
      passes.draw(T.sceneT, prog.stage, [barTex, wellAccA.tex, wellGlowT.tex, noiseTex]);

      // --- 8. Render Pass 4: Machined Titanium & Brass 3D Chassis ---
      gl.depthFunc(gl.LESS);
      gl.enable(gl.CULL_FACE);
      gl.frontFace(gl.CW); // offscreen pass has FLIP_Y = -1
      gl.cullFace(gl.BACK);

      passes.use(prog.chassis);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, barTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, noiseTex);
      gl.bindVertexArray(chassisGpu.vao);
      gl.drawElements(gl.TRIANGLES, chassisGpu.count, gl.UNSIGNED_INT, 0);

      // --- 9. Render Pass 5: 128 Chamfered Optical Quartz Rods + 128 Floating Peak-Hold Caps ---
      passes.use(prog.rod);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, barTex);
      gl.bindVertexArray(rodGpu.vao);
      gl.uniform1f(prog.rod.loc('uMode'), 0.0);
      gl.drawElementsInstanced(gl.TRIANGLES, rodGpu.count, gl.UNSIGNED_INT, 0, BARS);

      gl.uniform1f(prog.rod.loc('uMode'), 1.0);
      gl.drawElementsInstanced(gl.TRIANGLES, rodGpu.count, gl.UNSIGNED_INT, 0, BARS);

      gl.disable(gl.CULL_FACE);

      // --- 10. Render Pass 6: 3D Incandescent Bokeh Sparks (additive, depth-tested) ---
      if (activeSparks > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, sparkData.subarray(0, activeSparks * 12));
        gl.depthMask(false);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        passes.use(prog.spark);
        gl.bindVertexArray(sparkVao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, activeSparks);
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      }
      gl.disable(gl.DEPTH_TEST);

      // --- 11. Render Pass 7: Optional Half-Res DoF + 5-Level Bloom Pyramid + ACES Finish ---
      const useDof = shot.aperture > 0.01;
      if (useDof) {
        passes.draw(T.dofT, prog.dof, [T.sceneT.tex]);
      }

      // Bloom down pyramid (only true HDR peaks > 1.15 bloom into halation)
      passes.use(prog.down);
      let srcTex = T.sceneT.tex;
      for (let i = 0; i < T.bloomDown.length; i++) {
        gl.uniform1f(prog.down.loc('uThreshold'), i === 0 ? 1.12 : 0.0);
        passes.draw(T.bloomDown[i], prog.down, [srcTex]);
        srcTex = T.bloomDown[i].tex;
      }

      // Bloom up pyramid
      let lowerTex = T.bloomDown[T.bloomDown.length - 1].tex;
      for (let i = T.bloomUp.length - 1; i >= 0; i--) {
        passes.draw(T.bloomUp[i], prog.up, [lowerTex, T.bloomDown[i].tex]);
        lowerTex = T.bloomUp[i].tex;
      }

      // Final ACES filmic composite to screen
      passes.use(prog.final);
      gl.uniform1f(prog.final.loc('uUseDof'), useDof ? 1.0 : 0.0);
      passes.draw(null, prog.final, [T.sceneT.tex, T.dofT.tex, T.bloomUp[0].tex, noiseTex]);
      olderFrame = latestFrame;
      latestFrame = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    },

    dispose() {
      if (olderFrame) gl.deleteSync(olderFrame);
      if (latestFrame) gl.deleteSync(latestFrame);
      freeScreenTargets();
      deleteTarget(gl, wellBeamT);
      deleteTarget(gl, wellAccA);
      deleteTarget(gl, wellAccB);
      deleteTarget(gl, wellGlowTmp);
      deleteTarget(gl, wellGlowT);
      gl.deleteTexture(noiseTex);
      gl.deleteTexture(barTex);
      chassisGpu.dispose();
      rodGpu.dispose();
      gl.deleteBuffer(beamBuf);
      gl.deleteBuffer(sparkBuf);
    },
  });
};

export default Circular;

export const options = [
  choice('mode', 'Figure', MODE_ORDER),
  choice('palette', 'Colors', PALETTE_ORDER),
];
