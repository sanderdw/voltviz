/**
 * Tunnel — a curving, flooded TBM-bored concrete transit tunnel rigged with addressable
 * architectural light arches, shoulder xenon strobes, kerb bollards, stereo fiber-optic conduits,
 * and overhead spinning jet-ventilation fans (raw WebGL2 + procedural 3D meshes, no library).
 *
 * Music drives the bore's real electrical and physical systems:
 * - Tempo-locked rail dolly travel (one bay per beat, smooth fallback without confident tempo).
 * - Kick (`beatHit`): brief sidechain voltage sag followed by a white-hot shockwave racing down
 *   the 36 light arches + forward surge and damped rail jolt.
 * - Snare (`onsets.snare`): alternating left/right shoulder xenon strobe banks slashing the vault.
 * - Hi-hats (`onsets.hat`): fast LED chases along the walkway kerb bollards + airborne mist motes.
 * - Bass/sub: concentric capillary ripples across the flooded concrete invert reflections.
 * - Mids/melody: controls angular arc elevation around each 210° arch and steers upcoming curves.
 * - Stereo L/R waveform: glowing longitudinal fiber-optic ribbons along both wall cable trays.
 * - Drop (`dropDue` armed on loudness surge, fired on first kick): 1-beat near-blackout, then
 *   horizon-to-lens arch ignition cascade, jet-fan spin-up, palette shift, and anamorphic flare.
 * - Quiet / silence: night-maintenance drift with warm low-voltage sodium kerb markers and mist.
 *
 * URL params: `?shot=rail|walkway|crown|skim|rear|tele`, `?look=sodium|arctic|crimson|violet`,
 * `?pattern=rings|spectrum|stereo|chase`, `?bend=0..1`, `?quality=0..4`.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { circle, type Frame, Mesh, type P2, type V3 } from '../lib/mesh';
import { createTarget, deleteTarget, FS_IO, type Program, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Dimensions & budget

const MAX_RENDER_PIXELS = 1920 * 1080;
/** Adaptive quality ladder: [canvas scale, G-buf scale, TAA scale, haze steps, doReflection]. */
const QUALITY: readonly [number, number, number, number, number][] = [
  [1.0, 0.72, 1.0, 8, 1],
  [1.0, 0.58, 0.88, 6, 1],
  [0.92, 0.50, 0.80, 6, 1],
  [0.82, 0.46, 0.75, 5, 1],
  [0.75, 0.44, 0.72, 4, 0],
];

const BAY_LEN = 3.0;
const NUM_BAYS = 36;
const LIGHT_TEX_W = 64;
const BORE_R = 4.25;
const BORE_CY = 1.95;
const ARCH_R = 4.02;
const WALK_X = 2.25;
const WALK_Y = 0.64;
const RAIL_X = 0.74;
const FAN_Y = 5.28;
const FAN_STRIDE = 5;
const MAX_FANS = 8;

const NEAR = 0.14;
const FAR = 108.0;

const MAX_EMIT_SEGS = 2200;
const EMIT_FLOATS = 16; // 4 vec4s per instanced capsule

const MAT = {
  concrete: 0,
  invert: 1,
  walkway: 2,
  steel: 3,
  aluminium: 4,
  darkMetal: 5,
  concreteLight: 6,
} as const;

// ---------------------------------------------------------------------------------------------
// Uniform block (single source of truth for GLSL layout and JS Float32Array offsets)

const FIELDS = {
  res: 1,      // canvas W, H, aspect, frameTick
  rres: 1,     // gbuf rw, rh, 1/rw, 1/rh
  jit: 1,      // jitter clip x, y, histOk, time
  cam: 1,      // pos xyz, foc
  camR: 1,     // right xyz, 0
  camU: 1,     // up xyz, 0
  camF: 1,     // forward xyz, 0
  old: 1,      // prev pos xyz, prev foc
  oldR: 1,
  oldU: 1,
  oldF: 1,
  bend: 1,     // cur k1, cur k2, old k1, old k2
  travel: 1,   // travelS, deltaS, bayStartS (s_rel of inst 0), fanAngle
  colA: 1,     // primary arch RGB, exposure
  colB: 1,     // secondary/xenon RGB, bloomGain
  colC: 1,     // bollard RGB, flareGain
  mistCol: 1,  // mist tint RGB, mistDensity
  audio: 1,    // bassRipple, energy, kickPulse, snareFlash
  fx: 1,       // dropFlash, grain, cutFade, mirrorEnabled
  lens: 1,     // focusDist, aperture, hazeSteps, quietMix
  fans: 2,     // up to 8 fan s_rel positions (9999 if unused)
} as const;

type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(FIELDS) as [Field, number][]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += n * 4;
  UBLOCK += `  vec4 ${k}${n > 1 ? `[${n}]` : ''};\n`;
}
UBLOCK += '} u;\n';

// ---------------------------------------------------------------------------------------------
// Shared GLSL helpers (spline math, depth, BRDF, sampling)

const COMMON = UBLOCK + /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
#define BAY_LEN ${BAY_LEN.toFixed(2)}
#define NUM_BAYS ${NUM_BAYS}
#define LIGHT_W ${LIGHT_TEX_W}.0
#define BORE_R ${BORE_R.toFixed(2)}
#define BORE_CY ${BORE_CY.toFixed(2)}
#define ARCH_R ${ARCH_R.toFixed(2)}
#define FAN_Y ${FAN_Y.toFixed(2)}

const float PI = 3.14159265;
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float linearZ(float d) { return 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR)); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }

// Horizontal X-Z centerline curve: x(u) = u^2 * (k1 + k2 * u), flat in Y so floor stays planar at y = 0.
float cx(float u, vec2 k) { return u * u * (k.x + k.y * u); }
float cxD(float u, vec2 k) { return u * (2.0 * k.x + 3.0 * k.y * u); }

vec3 boreToWorld(vec3 loc, vec2 k) {
  float u = loc.z;
  float sl = cxD(u, k);
  float invL = inversesqrt(1.0 + sl * sl);
  float c = invL, s = sl * invL;
  return vec3(cx(u, k) + loc.x * c, loc.y, u - loc.x * s);
}

vec3 boreNormToWorld(vec3 n, float u, vec2 k) {
  float sl = cxD(u, k);
  float invL = inversesqrt(1.0 + sl * sl);
  float c = invL, s = sl * invL;
  return normalize(vec3(n.x * c + n.z * s, n.y, -n.x * s + n.z * c));
}

// Exact 2-step inverse from world (x, y, z) -> bore-local (xL, yL, u_rel)
vec3 worldToBore(vec3 p, vec2 k) {
  float u = p.z;
  for (int i = 0; i < 2; i++) {
    float sl = cxD(u, k);
    float invL = inversesqrt(1.0 + sl * sl);
    float c = invL, s = sl * invL;
    float dx = p.x - cx(u, k), dz = p.z - u;
    u += dx * s + dz * c;
  }
  float sl = cxD(u, k);
  float invL = inversesqrt(1.0 + sl * sl);
  float c = invL, s = sl * invL;
  float dx = p.x - cx(u, k), dz = p.z - u;
  return vec3(dx * c - dz * s, p.y, u);
}

float fanPos(int idx) {
  return idx < 4 ? u.fans[0][idx] : u.fans[1][idx - 4];
}
`;

// ---------------------------------------------------------------------------------------------
// Geometry Pass (instanced bays, fan shrouds, spinning fan rotors bent along the X-Z spline)

const GEOM_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 aPos; // bore-local x, y, z (0..BAY_LEN), material
layout(location = 1) in vec4 aNrm; // bore-local normal xyz, baked ao / extra

uniform int uMode;      // 0 = tunnel bay, 1 = jet-fan shroud, 2 = spinning jet-fan rotor
uniform float uMirror;  // 1.0 = planar floor reflection pass

out vec3 vBore;         // bore-local (xL, yL, s_world)
out vec3 vWorld;        // world position
out vec3 vNorm;         // world normal
flat out float vMat;
out float vExtra;

void main() {
  vec3 loc = aPos.xyz;
  vec3 nrm = aNrm.xyz;
  float baseU = 0.0;

  if (uMode == 0) {
    baseU = u.travel.z + float(gl_InstanceID) * BAY_LEN;
  } else {
    baseU = fanPos(gl_InstanceID);
    if (baseU > 5000.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    if (uMode == 2) {
      // Spin rotor blades around the fan axis (0, FAN_Y)
      float ang = u.travel.w + float(gl_InstanceID) * 1.37;
      float ca = cos(ang), sa = sin(ang);
      vec2 rel = vec2(loc.x, loc.y - FAN_Y);
      loc.x = rel.x * ca - rel.y * sa;
      loc.y = FAN_Y + rel.x * sa + rel.y * ca;
      vec2 rn = nrm.xy;
      nrm.x = rn.x * ca - rn.y * sa;
      nrm.y = rn.x * sa + rn.y * ca;
    }
  }

  float uRel = baseU + loc.z;
  vec3 boreP = vec3(loc.x, loc.y, uRel);
  vec3 wp = boreToWorld(boreP, u.bend.xy);
  vec3 wn = boreNormToWorld(nrm, uRel, u.bend.xy);

  vBore = vec3(loc.x, loc.y, uRel + u.travel.x);
  vWorld = wp;
  vNorm = wn;
  vMat = aPos.w;
  vExtra = aNrm.w;

  vec3 p = wp;
  if (uMirror > 0.5) p.y = -p.y;
  p -= u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w + u.jit.xy * z;
  gl_Position = vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;

const GEOM_FS = COMMON + /* glsl */ `
in vec3 vBore;
in vec3 vWorld;
in vec3 vNorm;
flat in float vMat;
in float vExtra;

uniform float uMirror;
uniform sampler2D noiseT;

layout(location = 0) out vec4 g0; // sqrt(albedo/f0), material/255
layout(location = 1) out vec4 g1; // world normal xyz, roughness

#define M(x) (mat > float(x) - 0.5 && mat < float(x) + 0.5)
float seen(float w, float px) { return smoothstep(0.75, 0.25, px / max(w, 1e-4)); }

void main() {
  if (uMirror > 0.5 && vWorld.y < 0.002) discard;

  vec3 n = normalize(vNorm);
  float mat = vMat;
  float px = length(fwidth(vWorld));
  vec3 col = vec3(0.04);
  float rough = 0.65;

  float sW = vBore.z;
  float xL = vBore.x;
  float yL = vBore.y;
  float th = atan(xL, yL - BORE_CY); // 0 at crown, ±PI/2 at springline

  if (M(${MAT.concrete})) {
    // Precast bolted TBM tunnel lining rings: 1.5m rings, 6 segments around arch, groundwater seepage
    vec2 uv = vec2(th * 1.1, sW * 0.48);
    vec4 ns = texture(noiseT, uv);
    vec4 drip = texture(noiseT, vec2(th * 0.65, sW * 1.35));
    vec4 fine = texture(noiseT, vec2(th * 14.0, sW * 1.8));
    float ringSeam = abs(fract(sW / 1.5) - 0.5) * 2.0;
    float segSeam = abs(fract(th / 0.58 + floor(sW / 1.5) * 0.35) - 0.5) * 2.0;
    float seam = max(smoothstep(0.945, 0.99, ringSeam), smoothstep(0.96, 0.992, segSeam)) * seen(0.04, px);

    // Circular bolt pockets near segmental seams
    vec2 bCell = vec2(fract(th / 0.58 + floor(sW / 1.5) * 0.35) - 0.5, fract(sW / 1.5) - 0.5);
    float bDist = length((abs(bCell) - vec2(0.36, 0.36)) * vec2(2.4, 1.5));
    float bolt = smoothstep(0.095, 0.03, bDist) * seen(0.08, px);

    // Realistic vertical groundwater seepage streaks running down the lining rings
    float wet = smoothstep(0.48, 0.78, ns.r * 0.45 + drip.b * 0.55) * smoothstep(0.15, 1.15, abs(th));

    col = mix(vec3(0.044, 0.048, 0.055), vec3(0.086, 0.090, 0.098), ns.g * 0.55 + fine.r * 0.45);
    col *= mix(1.0, 0.52, wet);
    col *= 1.0 - 0.72 * seam - 0.50 * bolt;
    rough = mix(0.74 + 0.16 * fine.g, 0.16 + 0.10 * fine.r, wet);
    rough = mix(rough, 0.94, sat(seam + bolt));

    // Formwork grain micro-normal
    vec3 tang = boreNormToWorld(vec3(cos(th), -sin(th), 0.0), vBore.z - u.travel.x, u.bend.xy);
    vec3 bitg = boreNormToWorld(vec3(0.0, 0.0, 1.0), vBore.z - u.travel.x, u.bend.xy);
    float bump = seen(0.035, px);
    n = normalize(n + (tang * (fine.r - 0.5) + bitg * (fine.b - 0.5)) * 0.16 * bump);
  } else if (M(${MAT.invert})) {
    // Flooded flat concrete invert slab (y = 0) with standing water channels & bass ripples
    vec2 pUv = vec2(xL * 0.18, sW * 0.07);
    vec4 ns = texture(noiseT, pUv);
    vec4 fine = texture(noiseT, vec2(xL * 1.4, sW * 0.8));

    // Standing water pools heaviest in central trough and outer drainage channels
    float channel = smoothstep(0.65, 0.15, abs(xL)) * 0.50 + smoothstep(2.05, 1.15, abs(xL)) * 0.30;
    float wet = smoothstep(0.24, 0.50, ns.b * 0.70 + channel + 0.16);

    // Expansion joints across invert every 3m + sleek narrow center cast-iron drain slot
    float joint = smoothstep(0.978, 0.996, abs(fract(sW / 3.0) - 0.5) * 2.0) * seen(0.025, px);
    float inSlot = step(abs(xL), 0.13);
    float grateBar = inSlot * smoothstep(0.65, 0.86, abs(fract(sW * 6.0) - 0.5) * 2.0) * seen(0.03, px);

    col = mix(vec3(0.018, 0.021, 0.025), vec3(0.042, 0.045, 0.050), fine.r * 0.6 + ns.g * 0.4);
    col *= mix(1.0, 0.38, wet);
    col *= 1.0 - 0.72 * joint;
    col = mix(col, vec3(0.010, 0.011, 0.013), inSlot * (1.0 - grateBar) * 0.75);
    rough = mix(0.42 + 0.20 * fine.g, 0.018 + 0.024 * fine.r, wet);
    rough = mix(rough, 0.85, sat(joint));
    rough = mix(rough, 0.32, grateBar);

    // Bass-driven capillary ripples on standing water + dry concrete grit
    float ripAmp = (0.003 + 0.032 * u.audio.x + 0.024 * u.audio.z) * wet * seen(0.05, px);
    float t = u.jit.w;
    vec2 r1 = texture(noiseT, vec2(xL * 0.45, sW * 0.35 - t * 0.16)).rg - 0.5;
    vec2 r2 = texture(noiseT, vec2(xL * 0.95 + t * 0.08, sW * 0.75 + t * 0.11)).ba - 0.5;
    float ringPh = sin(length(vec2(xL * 1.4, fract(sW * 0.25) * 4.0 - 2.0)) * 18.0 - t * 9.5);
    vec2 dryGrit = (fine.rg - 0.5) * 0.045 * (1.0 - wet) * seen(0.03, px);
    vec2 slopeXZ = dryGrit + (r1 * 0.7 + r2 * 0.5 + vec2(ringPh, ringPh * 0.7) * 0.32) * ripAmp;
    n = normalize(vec3(slopeXZ.x, 1.0, slopeXZ.y));
  } else if (M(${MAT.walkway})) {
    // Raised chamfered concrete walkways: formwork joints, damp base wicking & worn safety stripe
    vec4 ns = texture(noiseT, vec2(xL * 0.45 + yL * 1.2, sW * 0.22));
    vec4 fine = texture(noiseT, vec2(xL * 2.4 + yL * 3.0, sW * 1.4));
    float seam = smoothstep(0.96, 0.992, abs(fract(sW / 1.5) - 0.5) * 2.0) * seen(0.03, px);
    float wick = smoothstep(0.32, 0.04, yL) * (0.65 + 0.35 * ns.b); // moisture wicking up from flooded floor
    float wet = sat(smoothstep(0.50, 0.76, ns.r) + wick * 0.75);
    col = mix(vec3(0.036, 0.040, 0.046), vec3(0.072, 0.076, 0.082), ns.g * 0.55 + fine.r * 0.45);
    float onTop = step(0.5, n.y);
    float stripe = onTop * smoothstep(0.08, 0.06, abs(abs(xL) - (float(${WALK_X}) + 0.16))) * (0.45 + 0.55 * ns.b);
    col = mix(col, vec3(0.24, 0.16, 0.03), stripe * 0.65);
    col *= mix(1.0, 0.44, wet);
    col *= 1.0 - 0.65 * seam;
    rough = mix(0.66 + 0.16 * fine.g, 0.14 + 0.08 * fine.r, wet);
    rough = mix(rough, 0.92, seam);
    // Subtle formwork vertical bump on kerb wall
    vec3 bitg = boreNormToWorld(vec3(0.0, 0.0, 1.0), vBore.z - u.travel.x, u.bend.xy);
    n = normalize(n + (vec3(0.0, fine.r - 0.5, 0.0) + bitg * (fine.b - 0.5)) * 0.12 * seen(0.03, px));
  } else if (M(${MAT.steel})) {
    // Brushed steel rails, handrails, fan hanger struts
    vec4 fine = texture(noiseT, vec2(xL * 3.0 + yL * 3.0, sW * 0.5));
    col = vec3(0.74, 0.76, 0.80);
    // Top of rail head is burnished smooth by wheels -> bright specular ribbons
    float railHead = step(0.85, n.y) * step(yL, 0.25);
    rough = mix(0.28 + 0.12 * fine.r, 0.11 + 0.06 * fine.g, railHead);
  } else if (M(${MAT.aluminium})) {
    // Anodized dark brushed aluminium luminaire arches & cable trays
    vec4 fine = texture(noiseT, vec2(th * 6.0, sW * 1.8));
    col = vec3(0.46, 0.49, 0.54);
    rough = 0.26 + 0.14 * fine.r;
  } else if (M(${MAT.darkMetal})) {
    // Matte gunmetal steel jet-fan shrouds, xenon casings, bollard hoods, rail clips
    vec4 fine = texture(noiseT, vec2(xL * 1.6 + yL * 1.6, sW * 1.2));
    col = vec3(0.17, 0.18, 0.20);
    rough = 0.40 + 0.16 * fine.g;
  } else {
    // MAT.concreteLight: sleeper plinths and structural flanges
    vec4 fine = texture(noiseT, vec2(xL * 1.5, sW * 1.0));
    col = mix(vec3(0.055, 0.058, 0.064), vec3(0.095, 0.098, 0.105), fine.r);
    rough = 0.68 + 0.14 * fine.g;
  }

  // Geometric specular antialiasing: widen roughness on thin sub-pixel bevels
  vec3 dn = fwidth(n);
  rough = sqrt(sqrt(min(1.0, pow(rough, 4.0) + min(0.38 * dot(dn, dn), 0.22))));

  g0 = vec4(sqrt(max(col, 0.0)), mat / 255.0);
  g1 = vec4(n, rough);
}
`;

// ---------------------------------------------------------------------------------------------
// Deferred PBR Light Pass (analytical 4-bay curved arch + xenon cones + bollards + wet reflection)

const LIGHT_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D g0T;
uniform sampler2D g1T;
uniform sampler2D depthT;
uniform sampler2D hazeT;
uniform sampler2D reflT;
uniform sampler2D lightT; // 64 x 4 RGBA16F per-bay lighting state

uniform float uMirror;

bool isMetal(float mat) { return mat > 2.5 && mat < 5.5; }

float ggx(float nh, float nl, float nv, float a) {
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  return a2 / (PI * d * d) * 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
}

vec3 envTerm(vec3 f0, float rough, float nv) {
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a + r.zw;
  return f0 * ab.x + ab.y;
}

vec4 bayRow(int idx, int row) {
  if (idx < 0 || idx >= NUM_BAYS) return vec4(0.0);
  return texelFetch(lightT, ivec2(idx, row), 0);
}

void main() {
  vec2 q = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 ray = viewRay(q);
  vec3 ro = u.cam.xyz;
  if (uMirror > 0.5) { ray.y = -ray.y; ro.y = -ro.y; }

  float d = textureLod(depthT, vUv, 0.0).r;
  float z = linearZ(d);
  vec3 c = vec3(0.0);

  if (d < 0.9999) {
    vec4 g0 = textureLod(g0T, vUv, 0.0);
    vec4 g1 = textureLod(g1T, vUv, 0.0);
    float mat = floor(g0.a * 255.0 + 0.5);
    vec3 col = g0.rgb * g0.rgb;
    vec3 n = normalize(g1.xyz);
    float rough = g1.w;
    vec3 p = ro + ray * z;
    vec3 v = -normalize(ray);
    float nv = max(dot(n, v), 1e-3);

    bool met = isMetal(mat);
    vec3 f0 = met ? col : vec3(0.04);
    vec3 alb = met ? vec3(0.0) : col;
    float a = max(rough * rough, 0.0025);

    // Transform world hit back to bore-local (xL, yL, uRel)
    vec3 bore = worldToBore(p, u.bend.xy);
    float xL = bore.x, yL = bore.y, uRel = bore.z;
    float th = atan(xL, yL - BORE_CY);

    // Structural analytical ambient occlusion (kerb undercuts, rail bed, wall-walkway crease)
    float ao = 1.0;
    float kerbCorner = smoothstep(0.0, 0.55, abs(abs(xL) - float(${WALK_X})) + yL * 1.1);
    ao *= 0.42 + 0.58 * kerbCorner;
    float railBed = smoothstep(0.0, 0.28, abs(abs(xL) - float(${RAIL_X})) + yL * 1.6);
    ao *= 0.62 + 0.38 * railBed;
    // Slight shadow tucked under arch luminaire housing ribs
    float bayF = fract((uRel - u.travel.z) / BAY_LEN);
    float archSeam = smoothstep(0.0, 0.09, abs(bayF - 0.15));
    ao *= 0.72 + 0.28 * archSeam;

    // Nearest 4 bays around uRel
    int bCenter = int(floor((uRel - u.travel.z) / BAY_LEN));
    vec3 bounceCol = vec3(0.0);

    for (int k = -1; k <= 2; k++) {
      int bi = bCenter + k;
      if (bi < 0 || bi >= NUM_BAYS) continue;

      vec4 r0 = bayRow(bi, 0); // arch RGB, power
      vec4 r1 = bayRow(bi, 1); // thetaCenter, thetaHalfSpan, leftWeight, rightWeight
      vec4 r2 = bayRow(bi, 2); // xenonL, xenonR, bollardL, bollardR
      vec4 r3 = bayRow(bi, 3); // conduitL, conduitR, archGlow, dropFlash

      float uBay = u.travel.z + float(bi) * BAY_LEN;
      float uArch = uBay + 0.45;

      // 1. Curved 210° architectural luminaire arch (representative closest point on lit arc!)
      if (r0.w > 0.003) {
        float tLo = max(-1.78, r1.x - r1.y);
        float tHi = min(1.78, r1.x + r1.y);
        float tNear = clamp(th, tLo, tHi);
        // For flat invert floor, shift representative point slightly higher toward the specular angle
        if (mat > 0.5 && mat < 1.5) {
          tNear = clamp(th * 0.65, tLo, tHi);
        }
        vec3 archLoc = vec3(sin(tNear) * (ARCH_R - 0.08), BORE_CY + cos(tNear) * (ARCH_R - 0.08), uArch);
        vec3 archW = boreToWorld(archLoc, u.bend.xy);
        vec3 L = archW - p;
        float d2 = dot(L, L) + 0.55;
        vec3 lDir = L * inversesqrt(d2);
        // Stereo L/R weight smoothly across arch angle
        float sideW = mix(r1.z, r1.w, smoothstep(-0.9, 0.9, tNear));
        float nl = max(dot(n, lDir), 0.0);
        // Soft wrap diffuse because the arch is a wide curved area light
        float wrap = sat((dot(n, lDir) + 0.22) / 1.22);
        vec3 h = normalize(lDir + v);
        float nh = max(dot(n, h), 0.0);
        float hv = max(dot(h, v), 0.0);
        vec3 F = f0 + (1.0 - f0) * p5(1.0 - hv);
        vec3 spec = F * ggx(nh, max(nl, 0.04), nv, max(a, 0.035));
        // Reduce diffuse slightly on pure floor reflection pass to avoid double-lighting
        float atten = r0.w * sideW / (d2 + 0.8);
        vec3 lCol = mix(r0.rgb, vec3(1.0), 0.14 * sat(r0.w * 0.08));
        c += (alb / PI * wrap + spec * nl) * lCol * atten * 8.5;
        bounceCol += r0.rgb * (r0.w * sideW / (abs(uRel - uArch) * 0.35 + 1.8));
      }

      // 2. Shoulder xenon directional strobe banks (10 & 2 o'clock)
      if (r2.x > 0.01 || r2.y > 0.01) {
        float uXen = uBay + 1.95;
        for (int side = 0; side < 2; side++) {
          float xp = side == 0 ? r2.x : r2.y;
          if (xp <= 0.01) continue;
          float sx = side == 0 ? -1.0 : 1.0;
          vec3 xLoc = vec3(sx * 2.86, 4.74, uXen);
          vec3 xW = boreToWorld(xLoc, u.bend.xy);
          vec3 L = xW - p;
          float d2 = dot(L, L) + 0.35;
          vec3 lDir = L * inversesqrt(d2);
          // Aimed diagonally down & across bore
          vec3 aim = boreNormToWorld(normalize(vec3(-sx * 0.62, -0.78, 0.18)), uXen, u.bend.xy);
          float cone = smoothstep(0.32, 0.82, dot(-lDir, aim));
          float nl = max(dot(n, lDir), 0.0);
          if (nl > 0.0 && cone > 0.0) {
            vec3 h = normalize(lDir + v);
            vec3 F = f0 + (1.0 - f0) * p5(1.0 - max(dot(h, v), 0.0));
            vec3 spec = F * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.025));
            vec3 xCol = mix(u.colB.rgb, vec3(1.0), 0.62);
            c += (alb / PI + spec) * nl * cone * xp / d2 * 18.0 * xCol;
          }
        }
      }

      // 3. Walkway kerb marker bollards (left & right at z = 1.5m)
      if (r2.z > 0.01 || r2.w > 0.01) {
        float uBol = uBay + 1.50;
        for (int side = 0; side < 2; side++) {
          float bp = side == 0 ? r2.z : r2.w;
          if (bp <= 0.01) continue;
          float sx = side == 0 ? -1.0 : 1.0;
          vec3 bW = boreToWorld(vec3(sx * (float(${WALK_X}) - 0.05), 0.36, uBol), u.bend.xy);
          vec3 L = bW - p;
          float d2 = dot(L, L) + 0.18;
          if (d2 < 24.0) {
            vec3 lDir = L * inversesqrt(d2);
            float nl = max(dot(n, lDir), 0.0);
            vec3 h = normalize(lDir + v);
            vec3 spec = f0 * ggx(max(dot(n, h), 0.0), max(nl, 0.05), nv, max(a, 0.06));
            c += (alb / PI + spec) * nl * bp / d2 * 2.2 * u.colC.rgb;
          }
        }
      }

      // 4. Stereo wall fiber-optic conduit glow
      if (r3.x > 0.02 || r3.y > 0.02) {
        float sx = xL < 0.0 ? -1.0 : 1.0;
        float cp = xL < 0.0 ? r3.x : r3.y;
        if (cp > 0.02) {
          vec3 cW = boreToWorld(vec3(sx * 3.92, 2.95, clamp(uRel, uBay, uBay + BAY_LEN)), u.bend.xy);
          vec3 L = cW - p;
          float d2 = dot(L, L) + 0.25;
          if (d2 < 16.0) {
            vec3 lDir = L * inversesqrt(d2);
            float nl = sat((dot(n, lDir) + 0.3) / 1.3);
            vec3 cCol = xL < 0.0 ? u.colA.rgb : u.colB.rgb;
            c += (alb / PI + f0 * 0.25) * nl * cp / d2 * 1.4 * cCol;
          }
        }
      }
    }

    // Subtle local inter-reflection ambient bounce inside the concrete tube (keeps ribs readable)
    vec3 ambLight = bounceCol * 0.065 + u.mistCol.rgb * (0.045 + 0.08 * u.audio.y);
    c += (alb * 0.7 + envTerm(f0, rough, nv) * 0.55) * ambLight * ao;

    // Exact mipmapped planar floor reflection on wet concrete invert (mat == 1)
    if (uMirror < 0.5 && u.fx.w > 0.5 && mat > 0.5 && mat < 1.5) {
      vec2 reflOff = vec2(dot(n, u.camR.xyz), -dot(n, u.camU.xyz) + dot(vec3(0.0, 1.0, 0.0), u.camU.xyz))
                   * vec2(0.55 / u.res.z, 0.85) * u.cam.w;
      float lod = rough * 7.5;
      vec3 refl = textureLod(reflT, clamp(vUv + reflOff, vec2(0.002), vec2(0.998)), lod).rgb;
      c += refl * envTerm(vec3(0.045), rough, nv) * 1.35 * ao;
    }

    // Distance atmospheric extinction toward luminous mist around the bend
    float fogExt = exp(-z * u.mistCol.w * 0.45);
    c *= mix(0.25, 1.0, fogExt);
    c *= 0.45 + 0.55 * ao;
  }

  // Add jittered volumetric mist scattering (averaged smoothly by TAA)
  if (uMirror < 0.5) {
    vec2 hOff = (vec2(ign(gl_FragCoord.xy + 19.0), ign(gl_FragCoord.yx + 47.0)) - 0.5) * 1.7 / vec2(textureSize(hazeT, 0));
    c += textureLod(hazeT, clamp(vUv + hOff, vec2(0.0), vec2(1.0)), 0.0).rgb;
  }

  fragColor = vec4(min(c, vec3(90.0)), z);
}
`;

// ---------------------------------------------------------------------------------------------
// Volumetric Mist Pass (0.28x res, jittered steps, arch/xenon scatter + fan silhouette shadowing)

const HAZE_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D depthT;
uniform sampler2D noiseT;
uniform sampler2D lightT;

vec4 bayRow(int idx, int row) {
  if (idx < 0 || idx >= NUM_BAYS) return vec4(0.0);
  return texelFetch(lightT, ivec2(idx, row), 0);
}

void main() {
  float d = textureLod(depthT, vUv, 0.0).r;
  float zMax = min(linearZ(d), 96.0);
  vec2 q = plane(vUv);
  vec3 ray = viewRay(q);
  vec3 rd = normalize(ray);
  float rayLen = length(ray);
  vec3 ro = u.cam.xyz;

  int steps = int(u.lens.z + 0.5);
  float jitter = ign(gl_FragCoord.xy);
  float dens = u.mistCol.w;

  vec3 acc = vec3(0.0);
  float trans = 1.0;

  // Exponentially spaced steps so near shafts and distant curved mist both resolve cleanly
  float zPrev = 0.6;
  for (int i = 0; i < 8; i++) {
    if (i >= steps) break;
    float t0 = float(i) / float(steps);
    float t1 = float(i + 1) / float(steps);
    float zA = mix(0.6, zMax, t0 * t0);
    float zB = mix(0.6, zMax, t1 * t1);
    float zS = mix(zA, zB, jitter);
    float ds = (zB - zA) * rayLen;

    vec3 p = ro + ray * zS;
    vec3 bore = worldToBore(p, u.bend.xy);
    float xL = bore.x, yL = bore.y, uRel = bore.z;

    // Slowly drifting humid tunnel fog noise
    float nFog = texture(noiseT, vec2(xL * 0.07 + u.jit.w * 0.012, (uRel + u.travel.x) * 0.028)).r;
    float locDens = dens * (0.65 + 0.70 * nFog) * (1.0 + 0.55 * u.audio.x);

    int bi = int(floor((uRel - u.travel.z) / BAY_LEN));
    vec3 scatter = u.mistCol.rgb * (0.014 + 0.018 * u.audio.y);

    // Accumulate light from nearest 2 arches + xenons
    for (int k = 0; k <= 1; k++) {
      int idx = bi + k;
      if (idx < 0 || idx >= NUM_BAYS) continue;
      vec4 r0 = bayRow(idx, 0);
      vec4 r2 = bayRow(idx, 2);
      float uArch = u.travel.z + float(idx) * BAY_LEN + 0.45;
      float du = uRel - uArch;
      // Radial distance from bore ring (mist glows softly near perimeter and fills the crown)
      float rCyl = length(vec2(xL, yL - BORE_CY));
      float dArch = abs(rCyl - ARCH_R) * 0.65 + abs(du) * 0.95;
      float fall = 1.0 / (dArch * dArch + 2.2);

      // Analytical overhead jet-fan shroud silhouette shadowing!
      float fanShad = 1.0;
      if (yL > 3.6 && abs(xL) < 0.95) {
        for (int f = 0; f < ${MAX_FANS}; f++) {
          float fs = fanPos(f);
          if (fs > 5000.0) break;
          float df = uRel - (fs + 1.5);
          if (abs(df) < 2.2 && abs(uArch - (fs + 1.5)) < 4.5) {
            float radF = length(vec2(xL, yL - FAN_Y));
            fanShad *= smoothstep(0.45, 0.85, radF);
          }
        }
      }

      scatter += r0.rgb * r0.w * fall * 0.34 * fanShad;
      if (r2.x + r2.y > 0.02) {
        float xFall = 1.0 / (abs(uRel - (uArch + 1.5)) * 1.1 + 1.4);
        scatter += mix(u.colB.rgb, vec3(1.0), 0.55) * (r2.x + r2.y) * xFall * 0.24 * fanShad;
      }
    }

    // Subtle forward glow around the distant misty bend so the far tunnel never hits a black void
    float farGlow = smoothstep(28.0, 92.0, zS);
    scatter += mix(u.mistCol.rgb, u.colA.rgb, 0.48) * (0.04 + 0.18 * u.audio.y + 0.48 * u.audio.z) * farGlow;

    float stepExt = exp(-locDens * ds * 0.32);
    acc += scatter * (1.0 - stepExt) * trans;
    trans *= stepExt;
    zPrev = zB;
  }

  // Seamless atmospheric horizon mist at the open far end of the tube (matches wall fog density)
  if (d >= 0.999) {
    vec3 endMist = mix(u.mistCol.rgb, u.colA.rgb, 0.42) * (0.06 + 0.24 * u.audio.y + 0.55 * u.audio.z);
    acc += endMist * trans;
  }

  // Beat-reactive volumetric haze bloom (keeps deep concrete shadows contrasty even on huge drops)
  acc *= 1.0 + 0.90 * u.audio.z + 0.50 * u.audio.w;

  fragColor = vec4(min(acc, vec3(20.0)), 1.0 - trans);
}
`;

// ---------------------------------------------------------------------------------------------
// Emissive Subject Pass (1.0x full-res anti-aliased HDR capsules: arches, xenons, bollards,
// stereo fiber-optic conduit waveforms, mist motes)

const EMIT_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 s0; // pA.xyz, widthA
layout(location = 1) in vec4 s1; // pB.xyz, widthB
layout(location = 2) in vec4 s2; // col.rgb, energyA
layout(location = 3) in vec4 s3; // energyB, flags (0=world, 1=flare), pad, pad

uniform float uMirror;

out vec2 vLc;
out float vLen;
out vec3 vCol;
out vec2 vE;
out float vZ;

const vec2 CS[6] = vec2[6](
  vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);

void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vLc = vec2(0.0); vLen = 1.0; vCol = vec3(0.0); vE = vec2(0.0); vZ = 0.0;

  vec3 pa = s0.xyz, pb = s1.xyz;
  if (uMirror > 0.5) {
    if (pa.y < 0.0 && pb.y < 0.0) return;
    pa.y = -pa.y;
    pb.y = -pb.y;
  }
  pa -= u.cam.xyz;
  pb -= u.cam.xyz;
  float za = dot(pa, u.camF.xyz);
  float zb = dot(pb, u.camF.xyz);
  if (za < NEAR && zb < NEAR) return;
  if (za > FAR && zb > FAR) return;
  if (za < NEAR) { pa = mix(pa, pb, (NEAR - za) / max(zb - za, 1e-4)); za = NEAR; }
  if (zb < NEAR) { pb = mix(pb, pa, (NEAR - zb) / max(za - zb, 1e-4)); zb = NEAR; }

  float foc = u.cam.w;
  vec2 a = vec2(dot(pa, u.camR.xyz), dot(pa, u.camU.xyz)) * foc / za;
  vec2 b = vec2(dot(pb, u.camR.xyz), dot(pb, u.camU.xyz)) * foc / zb;
  float sa = s0.w * foc / za;
  float sb = s1.w * foc / zb;

  float sig = 0.5 * (sa + sb);
  float px = (uMirror > 0.5 ? 2.6 : 1.15) / u.res.y;
  float thin = min(1.0, sig / px);
  sig = clamp(sig, px, 0.045);

  // Subtle out-of-focus widening on shallow-DOF shots
  float zMid = 0.5 * (za + zb);
  float coc = uMirror > 0.5 ? 0.0 : min(u.lens.y * abs(1.0 - u.lens.x / max(zMid, 0.2)), 0.032) * 0.45;
  float wide = sqrt(sig * sig + coc * coc);
  thin *= sig / wide;
  sig = wide;

  vec2 d = b - a;
  float L = length(d);
  vec2 dir = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.0;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = a + dir * along + nrm * across;

  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  vLc = vec2(along, across) / sig;
  vLen = L / sig;
  vCol = s2.rgb;
  float att = mix(0.32, 1.0, thin) * (thin < 1.0 ? sqrt(thin) : 1.0);
  // Distance fog softly attenuates far emissives into the misty bend
  float fog = exp(-zMid * u.mistCol.w * 0.34);
  vE = vec2(s2.w, s3.x) * att * mix(0.22, 1.0, fog);
  vZ = mix(za, zb, c.x);
}
`;

const EMIT_FS = /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
in vec2 vLc;
in float vLen;
in vec3 vCol;
in vec2 vE;
in float vZ;

out vec4 fragColor;

uniform sampler2D depthT;
uniform vec3 uDepth; // 1/targetW, 1/targetH, 1=test

float erfA(float x) {
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}
float capsule(vec2 p, float L) {
  return exp(-0.5 * p.y * p.y) * 0.5 * (erfA(p.x * 0.70711) - erfA((p.x - L) * 0.70711));
}

void main() {
  float I = capsule(vLc, vLen);
  float t = clamp(vLc.x / max(vLen, 1e-3), 0.0, 1.0);
  float e = I * mix(vE.x, vE.y, t);
  if (uDepth.z > 0.5 && vZ > 0.0) {
    float d = textureLod(depthT, gl_FragCoord.xy * uDepth.xy, 0.0).r;
    float z = 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR));
    // Soft tolerance so tubes nested inside aluminium housings never self-occlude harshly
    e *= smoothstep(-0.32, 0.05, z - vZ);
  }
  // White-hot HDR core + saturated palette halo at edges
  vec3 col = vCol * e * 1.15 + mix(vCol, vec3(1.0), 0.88) * e * e * smoothstep(0.18, 1.5, e) * 1.25;
  fragColor = vec4(min(col, vec3(32.0)), 1.0);
}
`;

// Composite mirrored lit scene + mirrored emissives into reflT
const REFL_COMP_FS = FS_IO + /* glsl */ `
uniform sampler2D litT;
uniform sampler2D emitT;
void main() {
  fragColor = vec4(textureLod(litT, vUv, 0.0).rgb + textureLod(emitT, vUv, 0.0).rgb * 1.15, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// TAA + Exact Spline-Travel Motion Reprojection

const TAA_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D litT;
uniform sampler2D histT;

vec3 pack(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 unpack(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 0.004); }
vec3 ycc(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), 0.5 * (c.r - c.b), dot(c, vec3(-0.25, 0.5, -0.25))); }
vec3 rgb(vec3 c) { float t = c.x - c.z; return vec3(t + c.y, c.x + c.z, t - c.y); }

void main() {
  vec2 at = (vUv + u.jit.xy * vec2(0.5, -0.5)) * u.rres.xy;
  ivec2 c0 = ivec2(floor(at)), hi = ivec2(u.rres.xy) - 1;
  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0);
  float ws = 0.0, best = 0.0, zn = FAR;

  const ivec2 O[5] = ivec2[5](ivec2(0), ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int k = 0; k < 5; k++) {
    ivec2 i = clamp(c0 + O[k], ivec2(0), hi);
    vec2 d = vec2(c0 + O[k]) + 0.5 - at;
    vec4 t = texelFetch(litT, i, 0);
    zn = min(zn, t.a);
    vec3 c = ycc(pack(t.rgb));
    float w = exp(-2.4 * dot(d, d));
    sum += c * w; ws += w; best = max(best, w);
    m1 += c; m2 += c * c;
  }

  vec3 cur = sum / ws;
  m1 /= 5.0;
  vec3 sd = sqrt(max(m2 / 5.0 - m1 * m1, 0.0)) * 1.2 + 0.002;
  float coc = min(u.lens.y * abs(1.0 - u.lens.x / max(zn, 0.2)), 0.026);

  // Exact world + spline-travel reprojection: wall point at u_now was at u_old = u_now + deltaS
  vec3 pNow = u.cam.xyz + viewRay(plane(vUv)) * zn;
  vec3 boreNow = worldToBore(pNow, u.bend.xy);
  vec3 boreOld = vec3(boreNow.x, boreNow.y, boreNow.z + u.travel.y);
  vec3 pOld = boreToWorld(boreOld, u.bend.zw) - u.old.xyz;

  float z = dot(pOld, u.oldF.xyz);
  vec2 q = vec2(dot(pOld, u.oldR.xyz) / u.res.z, -dot(pOld, u.oldU.xyz)) * u.old.w / max(z, 0.001);
  vec2 uv = q * 0.5 + 0.5;

  if (u.jit.z < 0.5 || z < NEAR || any(greaterThan(abs(q), vec2(1.0)))) {
    fragColor = vec4(unpack(rgb(cur)), coc);
    return;
  }

  // 5-tap Catmull-Rom keeps fast-moving concrete ribs sharp
  vec2 size = vec2(textureSize(histT, 0)), s = uv * size, tc = floor(s - 0.5) + 0.5, f = s - tc;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2, a0 = (tc - 1.0) / size, a3 = (tc + 2.0) / size, a12 = (tc + w2 / w12) / size;

  vec4 h = vec4(textureLod(histT, vec2(a12.x, a0.y), 0.0).rgb, 1.0) * (w12.x * w0.y)
         + vec4(textureLod(histT, vec2(a0.x, a12.y), 0.0).rgb, 1.0) * (w0.x * w12.y)
         + vec4(textureLod(histT, a12, 0.0).rgb, 1.0) * (w12.x * w12.y)
         + vec4(textureLod(histT, vec2(a3.x, a12.y), 0.0).rgb, 1.0) * (w3.x * w12.y)
         + vec4(textureLod(histT, vec2(a12.x, a3.y), 0.0).rgb, 1.0) * (w12.x * w3.y);

  vec3 old = ycc(pack(max(h.rgb / h.a, 0.0)));
  vec3 dv = old - m1, k = abs(dv) / sd;
  float far = max(k.x, max(k.y, k.z));
  if (far > 1.0) old = m1 + dv / far;

  // Responsive blend so fast beat luminance swings stay razor-punchy without ghosting
  float blend = sat(mix(0.16, 0.34, best) + 0.42 * sat(u.audio.z + u.audio.w));
  fragColor = vec4(unpack(rgb(mix(old, cur, blend))), coc);
}
`;

// ---------------------------------------------------------------------------------------------
// Optional Shallow DOF, 5-Level Bloom Pyramid, Anamorphic Flare & Film Finish

const HALF_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
void main() { fragColor = textureLod(srcT, vUv, 0.0); }
`;

const DOF_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D srcT;
void main() {
  vec4 m = textureLod(srcT, vUv, 0.0);
  float own = m.a, w = 1.0, a = ign(gl_FragCoord.xy) * 6.2832, r = max(own, 0.01);
  vec3 c = m.rgb;
  for (int i = 0; i < 16; i++) {
    float s = sqrt((float(i) + 0.5) / 16.0) * r;
    vec4 t = textureLod(srcT, vUv + vec2(cos(a) / u.res.z, sin(a)) * s * 0.5, 0.0);
    a += 2.39996;
    float k = smoothstep(s - 0.004, s + 0.002, t.a);
    c += t.rgb * k;
    w += k;
  }
  fragColor = vec4(c / w, smoothstep(0.0025, 0.008, own));
}
`;

const FIRST_FS = FS_IO + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D emitT;
void main() {
  vec2 px = 1.0 / vec2(textureSize(emitT, 0));
  vec3 e = 0.25 * (
    textureLod(emitT, vUv + px * vec2(-1.0, -1.0), 0.0).rgb +
    textureLod(emitT, vUv + px * vec2( 1.0, -1.0), 0.0).rgb +
    textureLod(emitT, vUv + px * vec2(-1.0,  1.0), 0.0).rgb +
    textureLod(emitT, vUv + px * vec2( 1.0,  1.0), 0.0).rgb
  );
  vec3 s = textureLod(sceneT, vUv, 0.0).rgb;
  fragColor = vec4(min(e * 0.95 + max(s - 0.55, 0.0) * 0.72, vec3(24.0)), 1.0);
}
`;

const DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv, 0.0).rgb * 4.0;
  c += textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(src, vUv + px * vec2(1.0, -1.0), 0.0).rgb;
  c += textureLod(src, vUv + px * vec2(-1.0,  1.0), 0.0).rgb + textureLod(src, vUv + px, 0.0).rgb;
  fragColor = vec4(c / 8.0, 1.0);
}
`;

const UP_FS = FS_IO + /* glsl */ `
uniform sampler2D lower;
uniform sampler2D same;
void main() {
  vec2 px = 0.5 / vec2(textureSize(lower, 0));
  vec3 c = textureLod(lower, vUv + px * vec2(-2.0, 0.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(2.0, 0.0), 0.0).rgb
         + textureLod(lower, vUv + px * vec2(0.0, -2.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(0.0, 2.0), 0.0).rgb;
  c += 2.0 * (textureLod(lower, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(1.0, -1.0), 0.0).rgb
            + textureLod(lower, vUv + px * vec2(-1.0,  1.0), 0.0).rgb + textureLod(lower, vUv + px, 0.0).rgb);
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb + c / 12.0 * 0.85, 1.0);
}
`;

const FLARE_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uStep;
void main() {
  float px = uStep / float(textureSize(src, 0).x);
  vec3 c = vec3(0.0);
  float ws = 0.0;
  for (int i = -7; i <= 7; i++) {
    float w = exp(-0.10 * float(i * i));
    vec3 s = textureLod(src, vUv + vec2(float(i) * px, 0.0), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 0.9, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;

const FINAL_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D softT;
uniform sampler2D emitT;
uniform sampler2D bloomT;
uniform sampler2D flareT;

vec3 film(vec3 x) {
  x = max(x - 0.002, 0.0);
  return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06);
}

void main() {
  vec2 q = vUv - 0.5;
  vec2 qa = q * vec2(min(u.res.z, 1.8), 1.0);
  float r2 = dot(qa, qa);
  vec2 ca = q * r2 * 0.0022;

  vec3 c = textureLod(sceneT, vUv, 0.0).rgb;
  if (r2 > 0.09) {
    c.r = textureLod(sceneT, vUv + ca, 0.0).r;
    c.b = textureLod(sceneT, vUv - ca, 0.0).b;
  }
  if (u.lens.y > 0.001) {
    vec4 s = textureLod(softT, vUv, 0.0);
    c = mix(c, s.rgb, s.a);
  }

  c += textureLod(emitT, vUv, 0.0).rgb * 1.15;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w;
  c += textureLod(flareT, vUv, 0.0).rgb * mix(u.colA.rgb, u.colB.rgb, 0.45) * u.colC.w;

  // Exposure + natural anamorphic vignette
  c *= u.colA.w * (1.0 - 0.48 * smoothstep(0.14, 1.05, r2));
  // Subtle drop flash highlight glow without washing out dark concrete shadows
  c += mix(u.colA.rgb, vec3(1.0), 0.55) * u.fx.x * (0.28 + 0.72 * sat(dot(c, vec3(0.3, 0.6, 0.1))));

  c = film(c);

  // Subtle 35mm film grain (prevents dark concrete gradient banding)
  vec2 g = vUv * u.res.xy + fract(u.jit.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float luma = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.y * (0.45 + 1.55 * luma * (1.0 - luma));

  fragColor = vec4(c * u.fx.z, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Small math, noise & colour helpers

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstepCPU = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mix3 = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
}

function noisePixels(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.55) {
      const g = Float32Array.from({ length: cells * cells }, () => Math.random());
      const k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k, y0 = Math.floor(gy), fy = gy - y0, wy = fy * fy * (3 - 2 * fy);
        const r0 = y0 * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k, x0 = Math.floor(gx), fx = gx - x0, wx = fx * fx * (3 - 2 * fx), x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const s = v.slice().sort();
    const lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = 255 * clamp((v[i] - lo) / (hi - lo));
  }
  return out;
}

function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), k = (1 - cs) / 3, s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    clamp(c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    clamp(c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    clamp(c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

function boreToWorldCPU(xL: number, yL: number, u: number, k1: number, k2: number): V3 {
  const cxv = u * u * (k1 + k2 * u);
  const sl = u * (2 * k1 + 3 * k2 * u);
  const invL = 1 / Math.hypot(1, sl);
  return [cxv + xL * invL, yL, u - xL * sl * invL];
}

// ---------------------------------------------------------------------------------------------
// Procedural 3D TBM Tunnel Geometry (built once at startup via Mesh)

function buildTunnelMeshes() {
  const bay = new Mesh();
  const zFrames = (zs: readonly number[]): Frame[] =>
    zs.map(z => ({ p: [0, 0, z], out: [1, 0, 0], up: [0, 1, 0] }));

  // 1. Precast bolted TBM concrete vault (2 segmental rings of 1.5m with real recessed ring joints)
  const archProfile = (r: number, segs: number): P2[] => {
    const pts: P2[] = [];
    for (let i = 0; i <= segs; i++) {
      const th = lerp(-1.90, 1.90, i / segs);
      pts.push([Math.sin(th) * r, BORE_CY + Math.cos(th) * r]);
    }
    return pts;
  };
  const vaultMain = archProfile(BORE_R, 28);
  const vaultJoint = archProfile(BORE_R + 0.055, 28);
  // Ring 1 (0.04..1.46) and Ring 2 (1.54..2.96) + recessed segmental ring joint bevels
  bay.sweep(zFrames([0.0, 0.03]), vaultJoint, MAT.concrete);
  bay.sweep(zFrames([0.03, 0.07, 0.75, 1.43, 1.47]), vaultMain, MAT.concrete);
  bay.sweep(zFrames([1.47, 1.53]), vaultJoint, MAT.concrete);
  bay.sweep(zFrames([1.53, 1.57, 2.25, 2.93, 2.97]), vaultMain, MAT.concrete);
  bay.sweep(zFrames([2.97, 3.00]), vaultJoint, MAT.concrete);

  // 2. Flat wet concrete invert slab (y = 0, subdivided in X and Z for smooth spline bending)
  const invertProf: P2[] = [];
  for (let i = 0; i <= 8; i++) invertProf.push([lerp(WALK_X + 0.15, -(WALK_X + 0.15), i / 8), 0]);
  bay.sweep(zFrames([0, 0.6, 1.2, 1.8, 2.4, 3.0]), invertProf, MAT.invert);

  // 3. Raised chamfered concrete walkways (left & right, with dark undercut toe-kick reveal)
  for (const s of [-1, 1]) {
    const raw: P2[] = [
      [s * (WALK_X + 0.08), 0.0],
      [s * (WALK_X + 0.08), 0.10],
      [s * WALK_X, 0.12],
      [s * WALK_X, WALK_Y - 0.05],
      [s * (WALK_X + 0.05), WALK_Y],
      [s * 4.14, WALK_Y],
    ];
    // Ensure right-hand normal faces inward/upward into the bore (s < 0 runs up-then-left; s > 0 reversed)
    const prof = s < 0 ? raw : [...raw].reverse();
    bay.sweep(zFrames([0, 0.75, 1.5, 2.25, 3.0]), prof, MAT.walkway);

    // Kerb marker bollard hood (dark bevelled protective housing at z = 1.5)
    bay.box([s * (WALK_X - 0.01), 0.36, 1.5], [0.09, 0.14, 0.36], 0.015, MAT.darkMetal);
  }

  // 4. Twin profiled brushed-steel rails + concrete sleepers + steel rail clips
  const railProf = (cx: number): P2[] => [
    [cx - 0.068, 0.002], [cx + 0.068, 0.002], [cx + 0.068, 0.025],
    [cx + 0.018, 0.036], [cx + 0.018, 0.108],
    [cx + 0.038, 0.118], [cx + 0.036, 0.145], [cx - 0.036, 0.145], [cx - 0.038, 0.118],
    [cx - 0.018, 0.108], [cx - 0.018, 0.036], [cx - 0.068, 0.025], [cx - 0.068, 0.002],
  ];
  for (const s of [-1, 1]) {
    bay.sweep(zFrames([0, 0.6, 1.2, 1.8, 2.4, 3.0]), railProf(s * RAIL_X), MAT.steel);
    // 4 concrete sleeper blocks & rail fasteners per bay
    for (let k = 0; k < 4; k++) {
      const zs = 0.375 + k * 0.75;
      bay.box([s * RAIL_X, 0.022, zs], [0.34, 0.044, 0.22], 0.008, MAT.concreteLight);
      bay.box([s * (RAIL_X - 0.08), 0.048, zs], [0.05, 0.03, 0.08], 0.006, MAT.darkMetal);
      bay.box([s * (RAIL_X + 0.08), 0.048, zs], [0.05, 0.03, 0.08], 0.006, MAT.darkMetal);
    }
  }

  // 5. Wall cable trays, stereo conduit housings, mounting brackets & safety handrails
  for (const s of [-1, 1]) {
    // Upper galvanized steel cable tray + optical conduit channel (y = 2.95, x = ±3.96)
    const tx = s * 3.96, ty = 2.95;
    bay.sweep(zFrames([0, 1.0, 2.0, 3.0]), circle(tx, ty + 0.12, 0.045, 8), MAT.aluminium);
    bay.sweep(zFrames([0, 1.0, 2.0, 3.0]), circle(tx, ty - 0.12, 0.045, 8), MAT.aluminium);
    // Dark recessed conduit channel carrying the glowing stereo waveform ribbon
    bay.box([s * 3.98, ty, 1.5], [0.10, 0.10, BAY_LEN], 0.012, MAT.darkMetal);
    // Wall brackets every 1.5m
    for (const zb of [0.75, 2.25]) {
      bay.box([s * 4.05, ty, zb], [0.24, 0.32, 0.07], 0.01, MAT.darkMetal);
    }
    // Brushed-steel safety handrail along walkway wall (y = 1.54)
    bay.sweep(zFrames([0, 1.0, 2.0, 3.0]), circle(s * 3.84, 1.54, 0.028, 8), MAT.steel);
    for (const zb of [0.75, 2.25]) {
      bay.box([s * 3.96, 1.54, zb], [0.24, 0.05, 0.05], 0.008, MAT.darkMetal);
    }
  }

  // 6. Curved extruded-aluminium architectural luminaire arch housing (at z = 0.45m, seated to walkway)
  const archFrames: Frame[] = [];
  const archSegs = 28;
  for (let i = 0; i <= archSegs; i++) {
    const th = lerp(-1.88, 1.88, i / archSegs);
    const sx = Math.sin(th), cy = Math.cos(th);
    archFrames.push({
      p: [sx * ARCH_R, BORE_CY + cy * ARCH_R, 0.45],
      out: [sx, cy, 0], // outward toward concrete wall
      up: [0, 0, 1],    // along tunnel Z
    });
  }
  // Chamfered architectural U-housing profile (solid back + side fins framing the glowing tube)
  const housingProf: P2[] = [
    [0.01, -0.095], [0.14, -0.095], [0.16, -0.075], [0.16, 0.075],
    [0.14, 0.095], [0.01, 0.095], [-0.01, 0.075], [-0.01, 0.052],
    [0.045, 0.045], [0.045, -0.045], [-0.01, -0.052], [-0.01, -0.075], [0.01, -0.095],
  ];
  bay.sweep(archFrames, housingProf, MAT.aluminium);
  // Structural mounting cleats connecting luminaire arch to precast concrete vault
  for (let i = 0; i <= 6; i++) {
    const th = lerp(-1.60, 1.60, i / 6);
    const r = ARCH_R + 0.16;
    bay.box([Math.sin(th) * r, BORE_CY + Math.cos(th) * r, 0.45], [0.14, 0.14, 0.24], 0.015, MAT.darkMetal);
  }

  // 7. Shoulder xenon strobe heads (10 & 2 o'clock at z = 1.95m)
  for (const s of [-1, 1]) {
    const th = s * 0.80; // ~46 deg from crown
    const rx = Math.sin(th), ry = Math.cos(th);
    const cx = rx * (BORE_R - 0.30), cy = BORE_CY + ry * (BORE_R - 0.30);
    bay.box([cx, cy, 1.95], [0.28, 0.20, 0.26], 0.022, MAT.darkMetal);
    bay.box([rx * (BORE_R - 0.10), BORE_CY + ry * (BORE_R - 0.10), 1.95], [0.14, 0.14, 0.12], 0.015, MAT.aluminium);
  }

  // 8. Overhead Jet-Ventilation Fan Shroud Assembly (separate instanced mesh, every 5th bay)
  const fan = new Mesh();
  const fanRingFrames = (segs: number): Frame[] => {
    const fs: Frame[] = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * TAU;
      fs.push({ p: [0, FAN_Y, 1.5], out: [Math.cos(a), Math.sin(a), 0], up: [0, 0, 1] });
    }
    return fs;
  };
  // Heavy cylindrical steel shroud with bell-mouth intakes (length 2.2m, radius 0.50..0.56m)
  const shroudProf: P2[] = [
    [0.48, -1.06], [0.52, -1.12], [0.56, -1.08], [0.55, -0.92],
    [0.54, 0.92], [0.55, 1.08], [0.52, 1.12], [0.48, 1.06],
    [0.47, 0.86], [0.47, -0.86], [0.48, -1.06],
  ];
  fan.sweep(fanRingFrames(24), shroudProf, MAT.darkMetal);
  // Exterior structural stiffening rings around shroud
  for (const zr of [-0.65, 0.0, 0.65]) {
    const stProf: P2[] = [[0.54, zr - 0.04], [0.59, zr - 0.03], [0.59, zr + 0.03], [0.54, zr + 0.04], [0.54, zr - 0.04]];
    fan.sweep(fanRingFrames(24), stProf, MAT.aluminium);
  }
  // Central motor nacelle bullet
  const nacProf: P2[] = [
    [0.01, -0.58], [0.10, -0.50], [0.16, -0.34], [0.18, -0.10],
    [0.18, 0.34], [0.13, 0.52], [0.01, 0.60],
  ];
  fan.sweep(fanRingFrames(14), nacProf, MAT.darkMetal);
  // Twin V-braced steel hanger struts from shroud to crown (y = 6.22)
  for (const s of [-1, 1]) {
    for (const zs of [0.85, 2.15]) {
      fan.tube([[s * 0.44, FAN_Y + 0.36, zs], [s * 0.62, 6.26, zs]], 0.036, 8, MAT.steel);
    }
  }
  // 4 internal stator vanes holding nacelle
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    fan.tube(
      [[Math.cos(a) * 0.16, FAN_Y + Math.sin(a) * 0.16, 1.85], [Math.cos(a) * 0.47, FAN_Y + Math.sin(a) * 0.47, 1.85]],
      0.022, 6, MAT.aluminium,
    );
  }

  // 9. Spinning 7-Blade Jet-Fan Rotor (separate tiny instanced mesh rotated in vertex shader)
  const rotor = new Mesh();
  const blades = 7;
  for (let i = 0; i < blades; i++) {
    const a = (i / blades) * TAU;
    const ca = Math.cos(a), sa = Math.sin(a);
    // Pitched aerodynamic blade swept from hub to shroud tip
    const root: V3 = [ca * 0.16, FAN_Y + sa * 0.16, 1.38];
    const mid: V3 = [ca * 0.31, FAN_Y + sa * 0.31, 1.36];
    const tip: V3 = [ca * 0.455, FAN_Y + sa * 0.455, 1.35];
    const tx = -sa, ty = ca; // tangential chord direction
    const frames: Frame[] = [root, mid, tip].map((p, idx) => {
      const pitch = 0.55 - idx * 0.12;
      return {
        p,
        out: [tx * Math.cos(pitch), ty * Math.cos(pitch), Math.sin(pitch)],
        up: [-tx * Math.sin(pitch), -ty * Math.sin(pitch), Math.cos(pitch)],
      };
    });
    const bladeProf: P2[] = [[-0.065, -0.012], [0.065, -0.010], [0.068, 0.010], [-0.065, 0.012], [-0.065, -0.012]];
    rotor.sweep(frames, bladeProf, MAT.aluminium);
  }

  return { bay, fan, rotor };
}

// ---------------------------------------------------------------------------------------------
// Palettes, Patterns & Filmed Camera Shots

interface Look {
  name: string;
  primary: V3;
  secondary: V3;
  bollard: V3;
  mist: V3;
}

const LOOKS: readonly Look[] = [
  { name: 'sodium',  primary: [1.00, 0.48, 0.12], secondary: [0.20, 0.64, 1.00], bollard: [1.00, 0.36, 0.06], mist: [0.16, 0.24, 0.36] },
  { name: 'arctic',  primary: [0.14, 0.78, 1.00], secondary: [0.30, 0.32, 1.00], bollard: [0.95, 0.76, 0.46], mist: [0.10, 0.22, 0.34] },
  { name: 'crimson', primary: [1.00, 0.15, 0.08], secondary: [0.70, 0.86, 1.00], bollard: [1.00, 0.44, 0.07], mist: [0.28, 0.12, 0.10] },
  { name: 'violet',  primary: [0.60, 0.16, 1.00], secondary: [0.10, 0.92, 0.82], bollard: [1.00, 0.40, 0.24], mist: [0.18, 0.13, 0.34] },
];

const PATTERNS = ['rings', 'spectrum', 'stereo', 'chase'] as const;
type PatternName = typeof PATTERNS[number];

type ShotName = 'rail' | 'walkway' | 'crown' | 'skim' | 'rear' | 'tele';
interface Shot {
  name: ShotName;
  weight: number;
  hold: number;
  calm: boolean;
  rear: boolean;
  foc: number;
  aperture: number;
  focusDist: number;
  exposure: number;
  width: number; // horizontal clearance factor for portrait adaptation
  view: (move: number, mirror: number, k1: number, k2: number) => { pos: V3; look: V3 };
}

const SHOTS: readonly Shot[] = [
  {
    name: 'rail', weight: 1.5, hold: 16, calm: true, rear: false,
    foc: 1.25, aperture: 0, focusDist: 18, exposure: 1.25, width: 8.5,
    view: (m, s, k1, k2) => ({
      pos: [s * 0.22 * Math.sin(m * 1.1), 0.58 + 0.06 * Math.cos(m * 0.9), 0],
      look: boreToWorldCPU(s * 0.15, 2.05, 28, k1, k2),
    }),
  },
  {
    name: 'walkway', weight: 1.1, hold: 12, calm: false, rear: false,
    foc: 1.60, aperture: 0.013, focusDist: 11, exposure: 1.24, width: 7.5,
    view: (m, s, k1, k2) => ({
      pos: [s * (2.82 + 0.12 * Math.sin(m * 1.3)), 1.62 + 0.10 * Math.cos(m * 0.8), 0],
      look: boreToWorldCPU(-s * 0.55, 2.15, 24, k1, k2),
    }),
  },
  {
    name: 'crown', weight: 0.9, hold: 8, calm: false, rear: false,
    foc: 1.08, aperture: 0, focusDist: 16, exposure: 1.30, width: 8.0,
    view: (m, s, k1, k2) => ({
      pos: [s * (0.62 + 0.18 * Math.sin(m * 1.4)), 4.48 + 0.12 * Math.cos(m * 1.1), 0],
      look: boreToWorldCPU(0, 3.05, 26, k1, k2),
    }),
  },
  {
    name: 'skim', weight: 1.2, hold: 12, calm: true, rear: false,
    foc: 2.05, aperture: 0.018, focusDist: 9.5, exposure: 1.34, width: 7.5,
    view: (m, s, k1, k2) => ({
      pos: [s * (0.34 + 0.16 * Math.sin(m * 0.9)), 0.19 + 0.02 * Math.cos(m * 1.2), 0],
      look: boreToWorldCPU(s * 0.08, 0.88, 22, k1, k2),
    }),
  },
  {
    name: 'rear', weight: 0.95, hold: 12, calm: false, rear: true,
    foc: 1.25, aperture: 0, focusDist: 18, exposure: 1.28, width: 8.5,
    view: (m, s, k1, k2) => ({
      pos: [s * 0.28 * Math.sin(m * 1.0), 0.86 + 0.08 * Math.cos(m * 0.9), 0],
      look: boreToWorldCPU(0, 2.05, -28, k1, k2),
    }),
  },
  {
    name: 'tele', weight: 1.15, hold: 16, calm: true, rear: false,
    foc: 2.85, aperture: 0.010, focusDist: 32, exposure: 1.20, width: 7.0,
    view: (m, s, k1, k2) => ({
      pos: [s * (0.48 * Math.sin(m * 0.7)), 1.78 + 0.14 * Math.cos(m * 0.6), 0],
      look: boreToWorldCPU(0, 2.18, 44, k1, k2),
    }),
  },
];

// ---------------------------------------------------------------------------------------------
// Factory

interface GBuffer {
  fbo: WebGLFramebuffer;
  g0: WebGLTexture;
  g1: WebGLTexture;
  depth: WebGLTexture;
  w: number;
  h: number;
}

interface KickWave {
  dist: number;   // metres travelled from camera along bore
  power: number;
  age: number;
  reverse: boolean;
}

interface DustMote {
  x: number;
  y: number;
  sWorld: number;
  vx: number;
  vy: number;
  size: number;
  phase: number;
}

const Tunnel: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'tunnel', {
    geom: { vs: GEOM_VS, fs: GEOM_FS },
    haze: { fs: HAZE_FS, textures: ['depthT', 'noiseT', 'lightT'] },
    light: { fs: LIGHT_FS, textures: ['g0T', 'g1T', 'depthT', 'hazeT', 'reflT', 'lightT'] },
    emit: { vs: EMIT_VS, fs: EMIT_FS },
    reflComp: { fs: REFL_COMP_FS, textures: ['litT', 'emitT'] },
    taa: { fs: TAA_FS, textures: ['litT', 'histT'] },
    half: { fs: HALF_FS, textures: ['srcT'] },
    dof: { fs: DOF_FS, textures: ['srcT'] },
    first: { fs: FIRST_FS, textures: ['sceneT', 'emitT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'softT', 'emitT', 'bloomT', 'flareT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;

  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // Dedicated texture units for samplers not bound via passes.draw
  const NOISE_UNIT = 8;
  const DEPTH_UNIT = 9;
  const bindUnit = (p: Program, name: string, unit: number) => {
    passes.use(p);
    gl.uniform1i(p.loc(name), unit);
  };
  bindUnit(prog.geom, 'noiseT', NOISE_UNIT);
  bindUnit(prog.emit, 'depthT', DEPTH_UNIT);

  // Tiling 4-channel mipmapped noise texture
  const noiseT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(256));
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.activeTexture(gl.TEXTURE0 + NOISE_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.activeTexture(gl.TEXTURE0);

  // Per-bay HDR lighting state texture (64 x 4 RGBA16F, uploaded every frame)
  const lightData = new Float32Array(LIGHT_TEX_W * 4 * 4);
  const lightT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, lightT);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, LIGHT_TEX_W, 4);
  setSampling(gl, 'nearest');

  // Build modular 3D meshes once
  const meshes = buildTunnelMeshes();
  const ownedBufs: WebGLBuffer[] = [];

  const uploadMesh = (m: Mesh) => {
    const pb = gl.createBuffer()!;
    const nb = gl.createBuffer()!;
    const ib = gl.createBuffer()!;
    ownedBufs.push(pb, nb, ib);
    const vao = passes.vertexArray(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, pb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(m.pos), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, nb);
      gl.bufferData(gl.ARRAY_BUFFER, Int16Array.from(m.nrm, v => Math.round(clamp(v, -1, 1) * 32767)), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.SHORT, true, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(m.idx), gl.STATIC_DRAW);
    });
    return { vao, count: m.idx.length };
  };

  const bayGeo = uploadMesh(meshes.bay);
  const fanGeo = uploadMesh(meshes.fan);
  const rotorGeo = uploadMesh(meshes.rotor);
  const emptyVao = passes.vertexArray(() => {});

  // Instanced emissive capsule buffer (arches, xenon flares, bollards, stereo waveforms, dust motes)
  const emitData = new Float32Array(MAX_EMIT_SEGS * EMIT_FLOATS);
  const emitBuf = gl.createBuffer()!;
  ownedBufs.push(emitBuf);
  const emitVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, emitBuf);
    gl.bufferData(gl.ARRAY_BUFFER, emitData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, EMIT_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Render targets & adaptive quality ladder

  const params = new URLSearchParams(window.location.search);
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    beatsInShot = shotTime = 0;
    pendingCut = -1;
    cutFade = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });
  const lockedLook = LOOKS.findIndex(l => l.name === params.get('look'));
  const lockedPattern = PATTERNS.indexOf(params.get('pattern') as PatternName);
  const bendParam = params.get('bend') !== null ? clamp(Number(params.get('bend')), 0, 1) : null;
  const qualParam = params.get('quality') !== null ? clamp(Math.round(Number(params.get('quality'))), 0, QUALITY.length - 1) : null;

  let quality = qualParam ?? 0;
  let slowT = 0, slowN = 0, beforeMs = 0, lastStep = 0, settled = qualParam !== null;

  let W = 2, H = 2, aspect = 1, rw = 1, rh = 1;
  let outputs: Target[] = [];
  let inner: Target[] = [];
  let gbuffers: GBuffer[] = [];

  let emitT!: Target, halfT!: Target, softT!: Target;
  let downs!: Target[], ups!: Target[], flares!: Target[];
  let gbuf!: GBuffer, mbuf!: GBuffer;
  let hazeT!: Target, litT!: Target, mlitT!: Target, memitT!: Target, reflT!: Target;
  let hist!: Target[];
  let cur = 0, tick = 0, histOk = false;

  function makeGBuffer(w: number, h: number): GBuffer {
    const fbo = gl.createFramebuffer()!;
    const mk = (fmt: number, attach: number) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
      setSampling(gl, 'nearest');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attach, gl.TEXTURE_2D, t, 0);
      return t;
    };
    const g: GBuffer = {
      fbo,
      g0: mk(gl.RGBA8, gl.COLOR_ATTACHMENT0),
      g1: mk(gl.RGBA16F, gl.COLOR_ATTACHMENT1),
      depth: mk(gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT),
      w, h,
    };
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gbuffers.push(g);
    return g;
  }

  function freeInner() {
    for (const t of inner) deleteTarget(gl, t);
    for (const b of gbuffers) {
      gl.deleteFramebuffer(b.fbo);
      gl.deleteTexture(b.g0);
      gl.deleteTexture(b.g1);
      gl.deleteTexture(b.depth);
    }
    inner = [];
    gbuffers = [];
  }

  function buildInner() {
    freeInner();
    const [, gScale, taaScale] = QUALITY[quality];
    rw = Math.max(2, Math.ceil(W * gScale));
    rh = Math.max(2, Math.ceil(H * gScale));
    const tw = Math.max(2, Math.ceil(W * taaScale));
    const th = Math.max(2, Math.ceil(H * taaScale));

    const tex = (w: number, h: number, fmt: TargetFormat, filter: 'linear' | 'nearest' = 'linear') => {
      const t = createTarget(gl, w, h, fmt, filter);
      inner.push(t);
      return t;
    };

    gbuf = makeGBuffer(rw, rh);
    mbuf = makeGBuffer(Math.max(2, Math.ceil(rw * 0.5)), Math.max(2, Math.ceil(rh * 0.5)));
    hazeT = tex(Math.max(2, Math.ceil(W * 0.28)), Math.max(2, Math.ceil(H * 0.28)), 'rgba16f');
    litT = tex(rw, rh, 'rgba16f', 'nearest');
    mlitT = tex(mbuf.w, mbuf.h, 'rgba16f');
    memitT = tex(mbuf.w, mbuf.h, 'rgba16f');
    hist = [tex(tw, th, 'rgba16f'), tex(tw, th, 'rgba16f')];

    // Mipmapped planar floor reflection target (for wetness roughness blur)
    reflT = tex(mbuf.w, mbuf.h, 'rgba16f');
    gl.deleteTexture(reflT.tex);
    reflT.tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, reflT.tex);
    const mips = 1 + Math.floor(Math.log2(Math.max(reflT.w, reflT.h)));
    gl.texStorage2D(gl.TEXTURE_2D, mips, gl.RGBA16F, reflT.w, reflT.h);
    setSampling(gl, 'trilinear');
    gl.bindFramebuffer(gl.FRAMEBUFFER, reflT.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, reflT.tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    histOk = false;
  }

  let lastSize: [number, number, number] = [1, 1, 1];
  function build(w: number, h: number, dpr: number) {
    lastSize = [w, h, dpr];
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    const s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH))) * QUALITY[quality][0];
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;

    for (const t of outputs) deleteTarget(gl, t);
    outputs = [];
    const tex = (d: number, fmt: TargetFormat) => {
      const t = createTarget(gl, Math.max(2, Math.ceil(W * d)), Math.max(2, Math.ceil(H * d)), fmt);
      outputs.push(t);
      return t;
    };
    emitT = tex(1, 'rgba16f');
    halfT = tex(0.5, 'rgba16f');
    softT = tex(0.5, 'rgba16f');
    downs = [2, 4, 8, 16, 32].map(k => tex(1 / k, 'rgba16f'));
    ups = [2, 4, 8, 16].map(k => tex(1 / k, 'rgba16f'));
    flares = [tex(1 / 8, 'rgba16f'), tex(1 / 8, 'rgba16f')];
    buildInner();
  }

  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < (quality ? 85 : 42)) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (ms < 20.5) { beforeMs = 0; return; }
    if (beforeMs && ms > beforeMs * 0.95) { quality -= lastStep; settled = true; build(...lastSize); return; }
    if (quality === QUALITY.length - 1) { settled = true; return; }
    beforeMs = ms;
    lastStep = Math.min(ms > 27 ? 2 : 1, QUALITY.length - 1 - quality);
    quality += lastStep;
    build(...lastSize);
  }

  // ---------------------------------------------------------------------------------------------
  // Simulation & musical state

  let shotIdx = Math.max(0, views.index);
  let lookIdx = Math.max(0, lockedLook);
  let lookFrom = lookIdx, lookMix = 1;
  let patIdx = Math.max(0, lockedPattern);

  let shotTime = 0, beatsInShot = 0, patternBeats = 0, mirror = 1;
  let cutFade = 0, pendingCut = -1;
  let movePhase = 0;

  // Longitudinal travel & bend (all phase accumulators!)
  let travelS = 0, oldTravelS = 0;
  let curVel = 6.0, kickSurge = 0;
  let bendPhase = 0.6;
  let curK1 = 0.0022, curK2 = 0.0;
  let oldK1 = curK1, oldK2 = curK2;
  let fanAngle = 0, fanSpeed = 1.6;

  // Audio envelopes & drops
  let energy = 0, levelS = 0, calmMix = 0;
  let bassS = 0, midS = 0, highMidS = 0, trebleS = 0;
  let stereoL = 0, stereoR = 0;
  let kickPulse = 0, sidechainDuck = 0, shake = 0;
  let snareFlash = 0, snareSide = 1;
  let hatChase = 0, hatPulse = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, dropEnv = 0;
  let dropArmed = true, dropDue = false, sinceDrop = 99;
  let dropBlackout = 0, dropFlash = 0, dropRushBeats = 0;
  let eyeAdapt = 1;

  // Active travelling arch shockwaves & per-bay transient snare/bollard state
  const waves: KickWave[] = [];
  const spec = new Float32Array(32);
  const specLo = new Float32Array(32);
  const specHi = new Float32Array(32).fill(0.3);
  const WAVE_PTS = 96;
  const waveL = new Float32Array(WAVE_PTS);
  const waveR = new Float32Array(WAVE_PTS);

  // Sparse airborne dust motes drifting through the bore
  const motes: DustMote[] = Array.from({ length: 72 }, () => ({
    x: rnd(-3.4, 3.4),
    y: rnd(0.4, 5.2),
    sWorld: rnd(-10, 75),
    vx: rnd(-0.18, 0.18),
    vy: rnd(-0.12, 0.14),
    size: rnd(0.012, 0.024),
    phase: rnd(0, TAU),
  }));

  const shot = () => SHOTS[shotIdx];

  function enterShot(i: number) {
    shotIdx = i;
    shotTime = 0;
    beatsInShot = 0;
    movePhase = 0;
    mirror = Math.random() < 0.5 ? -1 : 1;
    histOk = false;
  }

  function pickNextShot(calm: boolean): number {
    const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== shotIdx && (!calm || s.calm));
    let r = Math.random() * pool.reduce((a, x) => a + x.s.weight, 0);
    for (const x of pool) if ((r -= x.s.weight) <= 0) return x.i;
    return pool[0].i;
  }

  function triggerDrop() {
    dropDue = false;
    dropArmed = false;
    sinceDrop = 0;
    dropBlackout = 0.24; // ~1-beat near blackout before ignition cascade
    dropRushBeats = 8;
    fanSpeed = 14.0;
    if (lockedLook < 0) {
      lookFrom = lookIdx;
      lookIdx = (lookIdx + 1 + Math.floor(Math.random() * (LOOKS.length - 1))) % LOOKS.length;
      lookMix = 0;
    }
    if (lockedPattern < 0) patIdx = (patIdx + 1) % PATTERNS.length;
  }

  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const silent = audio.silent;
    const rms = silent ? 0 : audio.level.rms;

    const eTarget = clamp(rms * sens * 2.4);
    energy += (eTarget - energy) * (1 - tau(0.45));
    levelS += (eTarget - levelS) * (1 - tau(0.06));

    const calm = silent || audio.beat.confidence < 0.3 || energy < 0.12;
    calmMix += ((calm ? 1 : 0) - calmMix) * (1 - tau(0.75));

    const bSub = silent ? 0 : clamp((audio.bands.sub * 0.65 + audio.bands.bass * 0.55) * sens);
    const bMid = silent ? 0 : clamp((audio.bands.lowMid * 0.45 + audio.bands.mid * 0.65) * sens);
    const bHiM = silent ? 0 : clamp(audio.bands.highMid * sens);
    const bTrb = silent ? 0 : clamp(audio.bands.treble * sens);

    bassS += (bSub - bassS) * (1 - tau(0.07));
    midS += (bMid - midS) * (1 - tau(0.08));
    highMidS += (bHiM - highMidS) * (1 - tau(0.08));
    trebleS += (bTrb - trebleS) * (1 - tau(0.05));

    // Stereo L/R RMS & waveform capture for left/right wall fiber-optic conduits
    const st = audio.stereo();
    let lSum = 0, rSum = 0;
    const nSt = st.left.length;
    for (let i = 0; i < nSt; i += 4) {
      lSum += st.left[i] * st.left[i];
      rSum += st.right[i] * st.right[i];
    }
    const rmsL = Math.sqrt(lSum / Math.max(1, nSt / 4));
    const rmsR = Math.sqrt(rSum / Math.max(1, nSt / 4));
    const meanLR = 0.5 * (rmsL + rmsR);
    // Slightly exaggerate stereo separation so L/R walls visibly converse
    const wantL = silent ? 0 : clamp((meanLR + (rmsL - meanLR) * 2.2) * 2.5 * sens, 0, 1.3);
    const wantR = silent ? 0 : clamp((meanLR + (rmsR - meanLR) * 2.2) * 2.5 * sens, 0, 1.3);
    stereoL += (wantL - stereoL) * (1 - tau(wantL > stereoL ? 0.025 : 0.14));
    stereoR += (wantR - stereoR) * (1 - tau(wantR > stereoR ? 0.025 : 0.14));

    // Zero-crossing-stabilized, gently smoothed stereo waveforms for sleek fiber-optic conduits
    let zc = 1;
    while (zc < nSt * 0.5 && !(st.left[zc - 1] < 0 && st.left[zc] >= 0)) zc++;
    const step = Math.max(1, Math.floor((nSt - zc - 12) / WAVE_PTS));
    for (let i = 0; i < WAVE_PTS; i++) {
      const idx = Math.min(nSt - 4, zc + i * step);
      const vL = (st.left[idx] + st.left[idx + 1] + st.left[idx + 2] + st.left[idx + 3]) * 0.25;
      const vR = (st.right[idx] + st.right[idx + 1] + st.right[idx + 2] + st.right[idx + 3]) * 0.25;
      const tL = silent ? 0 : clamp(vL * sens * 1.45, -1, 1);
      const tR = silent ? 0 : clamp(vR * sens * 1.45, -1, 1);
      waveL[i] += (tL - waveL[i]) * 0.55;
      waveR[i] += (tR - waveR[i]) * 0.55;
    }

    // 32 log-spaced spectrum bands with adaptive local range
    const rawSpec = audio.spectrum({ fftSize: 2048, smoothing: 0.72 });
    const sFall = 1 - tau(0.14), sUp = 1 - tau(1.4), sDown = 1 - tau(2.4);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(240, i / 32));
      const b = Math.max(a + 1, Math.floor(2 * Math.pow(240, (i + 1) / 32)));
      const x = silent ? 0 : avg(rawSpec, a, b) / 255;
      specLo[i] = x < specLo[i] ? x : specLo[i] + (x - specLo[i]) * sUp;
      specHi[i] = x > specHi[i] ? x : specHi[i] + (x - specHi[i]) * sDown;
      const v = clamp(((x - specLo[i]) / Math.max(0.14, specHi[i] - specLo[i])) * Math.min(1, x * 2.4) * sens);
      spec[i] = v > spec[i] ? v : spec[i] + (v - spec[i]) * sFall;
    }

    // Drop detector: fast 0.3s vs slow 6s RMS, armed once per rise, waits for first strong kick (`dropDue`)
    if (eFast < 0) {
      if (rms > 0) eFast = eSlow = rms;
    } else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6.0));
      eWarm += dt;
    }
    const dTarget = eSlow > 0.01 ? clamp((eFast / eSlow - 1.12) * 3.0) * clamp((eWarm - 3.0) / 3.0) : 0;
    dropEnv += (dTarget - dropEnv) * (1 - tau(dTarget > dropEnv ? 0.14 : 0.85));
    sinceDrop += dt;
    if (dropEnv > 0.58 && dropArmed && !calm && energy > 0.25 && sinceDrop > 9.0) {
      dropDue = true;
    }
    if (dropEnv < 0.24) dropArmed = true;

    // Drop blackout countdown -> explosive horizon-to-lens ignition cascade
    if (dropBlackout > 0) {
      dropBlackout -= dt;
      if (dropBlackout <= 0) {
        dropBlackout = 0;
        dropFlash = 0.16;
        shake = Math.max(shake, 1.35);
        waves.push({ dist: 86, power: 2.2, age: 0, reverse: true });
        waves.push({ dist: 0, power: 1.9, age: 0, reverse: false });
      }
    }

    // Kick / Beat hit (`beatHit` + `beatStrength`)
    if (beatHit(audio)) {
      const raw = beatStrength(audio);
      const p = clamp(raw * sens, 0, 1.25);

      if (dropDue && raw >= STRONG_BEAT) {
        triggerDrop();
      } else {
        kickPulse = Math.max(kickPulse, p);
        // Brief voltage sag on far arches AFTER foreground ignites, so beat luminance peaks sharply ON the beat
        sidechainDuck = Math.max(sidechainDuck, Math.min(0.65, p * 0.6));
        kickSurge = Math.max(kickSurge, p * (raw >= STRONG_BEAT ? 1.25 : 0.4));
        if (raw >= STRONG_BEAT) {
          shake = Math.max(shake, 0.45 + 0.65 * p);
        }
        // Spawn white-hot shockwave directly in visible foreground (dist = 3.5m) racing down all 36 arches
        waves.push({ dist: 3.5, power: (0.95 + 1.55 * p) * (raw >= STRONG_BEAT ? 1.35 : 0.75), age: 0, reverse: false });
        if (waves.length > 10) waves.shift();
      }

      if (raw >= STRONG_BEAT) {
        beatsInShot++;
        patternBeats++;
        if (dropRushBeats > 0) dropRushBeats--;

        const isBarOne = audio.beat.barBeat === 0;
        if (lockedPattern < 0 && isBarOne && patternBeats >= 24) {
          patIdx = (patIdx + 1) % PATTERNS.length;
          patternBeats = 0;
        }
        if (!views.held) {
          const hold = dropRushBeats > 0 ? 8 : shot().hold;
          if (beatsInShot >= (isBarOne ? hold : hold + 4)) {
            enterShot(pickNextShot(false));
          }
        }
      }
    }

    // Snare hits -> alternating left/right shoulder xenon strobe banks
    if (audio.onsets.snare.hit && !calm) {
      const sp = clamp(audio.onsets.snare.strength * 0.75 * sens, 0, 1.2);
      if (sp > 0.25) {
        snareSide = -snareSide;
        snareFlash = Math.max(snareFlash, sp);
        shake = Math.max(shake, sp * 0.22);
      }
    }

    // Hi-hat hits -> fast kerb bollard chases & airborne mote sparkle
    if (audio.onsets.hat.hit && !silent) {
      const hp = clamp(audio.onsets.hat.strength * 0.7 * sens, 0, 1.0);
      hatPulse = Math.max(hatPulse, hp);
      hatChase = (hatChase + 1.6 + hp * 2.2) % 1000;
    }
    hatChase = (hatChase + dt * speed * (1.5 + 8.0 * trebleS)) % 1000;

    // Quiet cuts (soft fade between calm shots: rail, skim, tele)
    if (!views.held) {
      if (pendingCut < 0 && calm && shotTime > 15 / Math.max(0.35, speed)) {
        pendingCut = pickNextShot(true);
      }
      if (pendingCut >= 0) {
        cutFade += dt / 0.65;
        if (cutFade >= 1) { enterShot(pendingCut); pendingCut = -1; }
      } else {
        cutFade = Math.max(0, cutFade - dt / 0.85);
      }
    }

    // Tempo-locked forward rail velocity (1 bay per beat, 2x during post-drop rush, slow glide in quiet)
    let targetVel = 3.2; // calm night-maintenance drift (m/s)
    if (!calm && audio.beat.bpm > 45 && audio.beat.confidence >= 0.3) {
      const bps = clamp(audio.beat.bpm, 60, 200) / 60;
      targetVel = BAY_LEN * bps * (dropRushBeats > 0 ? 1.65 : 1.0);
    } else if (!calm) {
      targetVel = 6.5 + 7.5 * energy;
    }
    targetVel *= clamp(speed, 0.1, 3.0);
    curVel += (targetVel - curVel) * (1 - tau(0.28));

    // Advance longitudinal travel & bend spline (all pure phase accumulators!)
    oldTravelS = travelS;
    const frameVel = curVel + kickSurge * 4.5 * clamp(speed, 0.2, 2.5);
    travelS += dt * frameVel;

    oldK1 = curK1;
    oldK2 = curK2;
    bendPhase += dt * clamp(speed, 0.15, 2.5) * (0.14 + 0.18 * midS + 0.10 * energy);
    const bendScale = bendParam !== null ? bendParam : 0.90;
    // Smooth sweeping curves that always keep an S-bend or arc so the far end disappears into mist
    const s1 = Math.sin(bendPhase);
    const c1 = Math.cos(bendPhase);
    const wantK1 = (s1 * 0.0029 + Math.sign(s1 || 1) * 0.00055 * (1 - Math.abs(s1))) * bendScale;
    const wantK2 = c1 * 0.000022 * bendScale;
    curK1 += (wantK1 - curK1) * (1 - tau(0.9));
    curK2 += (wantK2 - curK2) * (1 - tau(0.9));

    // Overhead jet-fan blade rotation (speeds up on drops and loud sections)
    const wantFan = (1.6 + 6.5 * energy + (dropRushBeats > 0 ? 8.0 : 0)) * clamp(speed, 0.2, 3.0);
    fanSpeed += (wantFan - fanSpeed) * (1 - tau(0.55));
    fanAngle = (fanAngle + dt * fanSpeed) % TAU;

    // Advance active arch shockwaves
    const waveSpeed = 68.0 * clamp(speed, 0.35, 2.4);
    for (const w of waves) {
      w.age += dt;
      w.dist += (w.reverse ? -1.45 : 1.0) * dt * waveSpeed;
    }
    for (let i = waves.length - 1; i >= 0; i--) {
      if (waves[i].age > 2.2 || waves[i].dist > 118 || waves[i].dist < -18) waves.splice(i, 1);
    }

    // Exponential decays (crisp beat pulse decays cleanly before next kick at 150-180 BPM)
    kickPulse *= tau(0.095);
    sidechainDuck *= tau(0.045);
    kickSurge *= tau(0.11);
    snareFlash *= tau(0.105);
    hatPulse *= tau(0.085);
    shake *= tau(0.13);
    dropFlash *= tau(0.18);
    lookMix = Math.min(1, lookMix + dt / 0.85);
    shotTime += dt;
    movePhase += dt * clamp(speed, 0.2, 2.5) * (0.35 + 0.45 * energy);

    // Drift dust motes in tunnel space and wrap around camera
    for (const m of motes) {
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (m.x < -3.5 || m.x > 3.5) m.vx = -m.vx;
      if (m.y < 0.35 || m.y > 5.3) m.vy = -m.vy;
      const rel = m.sWorld - travelS;
      if (shot().rear) {
        if (rel > 4) m.sWorld -= 78;
        else if (rel < -76) m.sWorld += 78;
      } else {
        if (rel < -4) m.sWorld += 78;
        else if (rel > 76) m.sWorld -= 78;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Build per-bay light state texture + full-res emissive capsules

  let emitCount = 0;
  function putEmit(a: V3, b: V3, wa: number, wb: number, col: V3, ea: number, eb: number) {
    if (emitCount >= MAX_EMIT_SEGS || (ea < 0.01 && eb < 0.01)) return;
    const o = emitCount++ * EMIT_FLOATS;
    emitData[o] = a[0]; emitData[o + 1] = a[1]; emitData[o + 2] = a[2]; emitData[o + 3] = wa;
    emitData[o + 4] = b[0]; emitData[o + 5] = b[1]; emitData[o + 6] = b[2]; emitData[o + 7] = wb;
    emitData[o + 8] = col[0]; emitData[o + 9] = col[1]; emitData[o + 10] = col[2]; emitData[o + 11] = ea;
    emitData[o + 12] = eb; emitData[o + 13] = 0; emitData[o + 14] = 0; emitData[o + 15] = 0;
  }

  function updateLightsAndEmissives(
    bayStart: number,
    colA: V3,
    colB: V3,
    colC: V3,
    scale: number,
  ) {
    emitCount = 0;
    lightData.fill(0);

    const pat = PATTERNS[patIdx];
    const thickScale = clamp(Math.sqrt(scale), 0.72, 1.55);
    const blackout = dropBlackout > 0 ? 0.04 : 1.0;
    const isRear = shot().rear;

    // Helper to write a row into the 64x4 RGBA16F texture
    const setBayRow = (bi: number, row: number, x: number, y: number, z: number, w: number) => {
      const idx = (row * LIGHT_TEX_W + bi) * 4;
      lightData[idx] = x; lightData[idx + 1] = y; lightData[idx + 2] = z; lightData[idx + 3] = w;
    };

    let totalArchPower = 0;

    for (let bi = 0; bi < NUM_BAYS; bi++) {
      const worldBay = bayStart + bi;
      const uBay = worldBay * BAY_LEN - travelS;
      const uArch = uBay + 0.45;
      const distAhead = isRear ? -uArch : uArch;

      // 1. Travelling kick shockwave contribution at this bay
      let waveE = 0;
      for (const w of waves) {
        const d = distAhead - w.dist;
        // Sharp front edge, crisp exponential trailing decay -> clean distinct bright/dark rings
        const shape = d >= 0 ? Math.exp(-d * d / 6.5) : Math.exp(d / 4.2);
        const ageFade = Math.exp(-w.age * 0.95);
        waveE += w.power * shape * ageFade;
      }

      // 2. Pattern-specific baseline arch power, colour & angular arc span
      const absBay = ((worldBay % 32) + 32) % 32;
      const specIdx = clamp(Math.floor(Math.max(0, distAhead) / 3.0), 0, 31);
      const spVal = spec[specIdx];

      let basePower = 0.09 + 0.24 * energy;
      let archCol: V3 = colA;
      let thCenter = 0.0;
      // Mids/melody elevate and open the 210° arch span around the crown
      let thHalf = 0.65 + 1.13 * clamp(0.35 + midS * 0.45 + highMidS * 0.55);
      let leftW = 0.72 + 0.45 * stereoL;
      let rightW = 0.72 + 0.45 * stereoR;

      if (pat === 'rings') {
        // Dark moody baseline arches; every 4th bay gently lit so kick waves carve high-contrast bands
        basePower = (absBay % 4 === 0 ? 0.24 : 0.045) * (0.45 + 0.55 * energy);
        archCol = absBay % 4 === 0 ? mix3(colA, colB, 0.28) : colA;
      } else if (pat === 'spectrum') {
        basePower = 0.045 + spVal * 1.15;
        archCol = mix3(colA, colB, clamp(specIdx / 26, 0, 1));
        thHalf = 0.65 + 1.18 * clamp(spVal * 0.85 + highMidS * 0.35);
      } else if (pat === 'stereo') {
        const alt = absBay % 2 === 0;
        basePower = 0.09 + (alt ? stereoL : stereoR) * 0.82;
        archCol = alt ? colA : colB;
        thCenter = (alt ? -0.48 : 0.48) * (1.0 - 0.5 * kickPulse);
        thHalf = 1.05 + 0.58 * midS;
        leftW = alt ? 1.38 : 0.22;
        rightW = alt ? 0.22 : 1.38;
      } else {
        // 'chase': spiral architectural arch runner
        const spiral = Math.sin(worldBay * 0.55 - hatChase * 0.45);
        basePower = 0.055 + Math.max(0, spiral) * (0.42 + 0.65 * energy);
        thCenter = Math.sin(worldBay * 0.42 + movePhase * 1.4) * 0.75;
        thHalf = 0.75 + 0.82 * clamp(midS + kickPulse * 0.55);
        archCol = mix3(colA, colB, 0.5 + 0.5 * Math.cos(worldBay * 0.35));
      }

      // Quiet / night-maintenance mode: dim to every 4th warm crown lamp
      const quietArch = (absBay % 4 === 0 ? 0.48 : 0.02) * (1.0 + 0.45 * kickPulse);
      const quietCol = mix3(colC, colA, 0.35);

      // Immediate foreground beat ignition + travelling arch shockwave -> crisp bright-on-beat / dark-between-beats swing
      const nearBeat = kickPulse * Math.exp(-Math.max(0, distAhead) * 0.055) * 3.1;
      const farDuck = 1.0 - 0.55 * sidechainDuck * smoothstepCPU(14, 34, distAhead);
      let archPower = lerp(basePower * farDuck + nearBeat + waveE * 3.8, quietArch + waveE * 1.35, calmMix);
      archPower *= blackout;
      archCol = mix3(archCol, quietCol, calmMix);
      const hotMix = waveE + nearBeat * 0.35;
      if (hotMix > 0.3) {
        // White-hot energy shift at kick shockwave crests
        archCol = mix3(archCol, [1, 1, 1], clamp((hotMix - 0.3) * 0.25, 0, 0.62));
      }
      if (calmMix > 0.5) {
        thCenter = lerp(thCenter, 0, calmMix);
        thHalf = lerp(thHalf, 0.72, calmMix);
      } else {
        // Open arches wider down toward the walkways during loud beats
        thHalf = clamp(thHalf + 0.35 + 0.42 * clamp(waveE), 0.75, 1.82);
      }

      // 3. Snare shoulder xenon strobe banks (alternating L/R, staggered over nearest 10 bays)
      let xenL = 0, xenR = 0;
      if (snareFlash > 0.02 && distAhead > -1 && distAhead < 38 && absBay % 2 === 0) {
        const stag = Math.exp(-Math.max(0, distAhead) * 0.065);
        const xp = snareFlash * stag * 2.6 * blackout;
        if (snareSide < 0) xenL = xp; else xenR = xp;
      }

      // 4. Hi-hat kerb marker bollards (always glowing softly in quiet sodium mode; fast chase on hats)
      const chaseWave = Math.pow(0.5 + 0.5 * Math.sin(worldBay * 0.85 - hatChase * 1.1), 5.0);
      const bolBase = lerp(0.14 + 0.22 * energy, 0.58, calmMix);
      const bolL = bolBase + (chaseWave * (0.65 + 2.1 * hatPulse) * (0.6 + 0.6 * stereoL)) * (1 - calmMix * 0.6);
      const bolR = bolBase + (Math.pow(0.5 + 0.5 * Math.sin(worldBay * 0.85 - hatChase * 1.1 + 1.4), 5.0) * (0.65 + 2.1 * hatPulse) * (0.6 + 0.6 * stereoR)) * (1 - calmMix * 0.6);

      // 5. Stereo wall conduit illumination
      const condL = (0.14 + 1.15 * stereoL) * (1 - calmMix * 0.72) * blackout;
      const condR = (0.14 + 1.15 * stereoR) * (1 - calmMix * 0.72) * blackout;

      setBayRow(bi, 0, archCol[0], archCol[1], archCol[2], archPower);
      setBayRow(bi, 1, thCenter, thHalf, leftW, rightW);
      setBayRow(bi, 2, xenL, xenR, bolL, bolR);
      setBayRow(bi, 3, condL, condR, waveE, dropFlash);

      if (distAhead > 0 && distAhead < 45) totalArchPower += archPower / (1 + distAhead * 0.08);

      // --- Emit crisp full-res HDR geometric light fixtures for this bay ---
      if (distAhead > -3.5 && distAhead < 98) {
        // A. Curved luminaire arch tube segments (nested inside the aluminium U-housing!)
        if (archPower > 0.025) {
          const segs = distAhead < 28 ? 16 : 10;
          const tLo = Math.max(-1.76, thCenter - thHalf);
          const tHi = Math.min(1.76, thCenter + thHalf);
          const rTube = ARCH_R - 0.03;
          const wTube = (0.046 + 0.018 * clamp(waveE)) * thickScale;
          let prev: V3 | null = null;
          let prevE = 0;
          for (let s = 0; s <= segs; s++) {
            const th = lerp(tLo, tHi, s / segs);
            const pt = boreToWorldCPU(Math.sin(th) * rTube, BORE_CY + Math.cos(th) * rTube, uArch, curK1, curK2);
            const sideW = lerp(leftW, rightW, clamp((th + 1.0) * 0.5));
            // Taper ends cleanly at arc window edges
            const edgeFade = Math.sin((s / segs) * Math.PI);
            const eSeg = archPower * sideW * (0.38 + 0.62 * Math.pow(edgeFade, 0.35)) * 1.45;
            if (prev) putEmit(prev, pt, wTube, wTube, archCol, prevE, eSeg);
            prev = pt;
            prevE = eSeg;
          }
        }

        // B. Shoulder xenon strobe heads (tight white-hot lamp face + horizontal flare glint)
        if (xenL > 0.06 || xenR > 0.06) {
          const uXen = uBay + 1.95;
          const xCol = mix3(colB, [1, 1, 1], 0.72);
          for (let side = 0; side < 2; side++) {
            const xp = side === 0 ? xenL : xenR;
            if (xp <= 0.06) continue;
            const sx = side === 0 ? -1 : 1;
            const th = sx * 0.80;
            const r = BORE_R - 0.42;
            const pA = boreToWorldCPU(Math.sin(th) * r, BORE_CY + Math.cos(th) * r, uXen - 0.09, curK1, curK2);
            const pB = boreToWorldCPU(Math.sin(th) * r, BORE_CY + Math.cos(th) * r, uXen + 0.09, curK1, curK2);
            putEmit(pA, pB, 0.085 * thickScale, 0.085 * thickScale, xCol, xp * 3.8, xp * 3.8);
          }
        }

        // C. Walkway kerb marker bollard LED bars (left & right)
        if (distAhead < 68) {
          const uBol = uBay + 1.50;
          for (let side = 0; side < 2; side++) {
            const bp = side === 0 ? bolL : bolR;
            if (bp <= 0.03) continue;
            const sx = side === 0 ? -1 : 1;
            const pA = boreToWorldCPU(sx * (WALK_X - 0.055), 0.36, uBol - 0.14, curK1, curK2);
            const pB = boreToWorldCPU(sx * (WALK_X - 0.055), 0.36, uBol + 0.14, curK1, curK2);
            putEmit(pA, pB, 0.024 * thickScale, 0.024 * thickScale, colC, bp * 2.2, bp * 2.2);
          }
        }
      }
    }

    // D. Continuous twin stereo fiber-optic waveform conduits nestled along both wall cable trays
    const condGain = (1 - calmMix * 0.78) * blackout;
    if (condGain > 0.03) {
      const span = 56;
      const dirSign = isRear ? -1 : 1;
      for (let side = 0; side < 2; side++) {
        const sx = side === 0 ? -1 : 1;
        const wArr = side === 0 ? waveL : waveR;
        const lev = side === 0 ? stereoL : stereoR;
        const cCol = side === 0 ? colA : colB;
        let prev: V3 | null = null;
        for (let i = 0; i < WAVE_PTS; i++) {
          const t = i / (WAVE_PTS - 1);
          // Denser sampling near camera (t^1.38) so curves stay buttery smooth up close!
          const u = dirSign * (0.4 + span * Math.pow(t, 1.38));
          const win = Math.sin(Math.min(1, t * 7) * Math.PI * 0.5);
          const amp = wArr[i] * (0.065 + 0.145 * lev) * win;
          const pt = boreToWorldCPU(sx * (3.91 - Math.abs(amp) * 0.28), 2.95 + amp, u, curK1, curK2);
          const e = (0.28 + 1.45 * lev + 0.85 * Math.abs(wArr[i])) * condGain * (1 - 0.72 * t);
          if (prev) putEmit(prev, pt, 0.017 * thickScale, 0.017 * thickScale, cCol, e, e);
          prev = pt;
        }
      }
    }

    // E. Sparse airborne mist motes catching light near active arches & hi-hat bursts
    const moteBoost = (0.28 + 0.9 * hatPulse + 0.65 * kickPulse) * blackout;
    for (const m of motes) {
      const u = m.sWorld - travelS;
      const dist = isRear ? -u : u;
      if (dist < 1.2 || dist > 48) continue;
      const pA = boreToWorldCPU(m.x, m.y, u, curK1, curK2);
      const pB = boreToWorldCPU(m.x, m.y, u + (isRear ? -0.07 : 0.07), curK1, curK2);
      const glint = 0.4 + 0.6 * Math.sin(m.phase + hatChase * 0.7);
      const e = moteBoost * glint * (1 - dist / 50) * 1.1;
      if (e > 0.06) putEmit(pA, pB, m.size, m.size, mix3(colA, [1, 1, 1], 0.55), e, e);
    }

    // Very slow gentle exposure adaptation so it never fights single-beat luminance punches
    const wantEye = 1 / (1 + 0.012 * Math.min(24, totalArchPower));
    eyeAdapt += (wantEye - eyeAdapt) * 0.015;

    // Upload per-bay light texture (64 x 4 RGBA16F)
    gl.bindTexture(gl.TEXTURE_2D, lightT);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LIGHT_TEX_W, 4, gl.RGBA, gl.FLOAT, lightData);

    // Upload instanced emissive capsules
    gl.bindBuffer(gl.ARRAY_BUFFER, emitBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, emitData, 0, emitCount * EMIT_FLOATS);
  }

  // ---------------------------------------------------------------------------------------------
  // Uniform packing & geometry draw helpers

  const fanRel = new Float32Array(MAX_FANS);
  let fanCount = 0;

  function writeUniforms(time: number, scale: number, hueShift: number, bayStart: number) {
    const s = shot();
    const v = s.view(movePhase, mirror, curK1, curK2);

    // Subtle rail dolly micro-vibration + kick jolt (clamped safely inside bore clearance)
    const joltX = shake * 0.032 * Math.sin(time * 53);
    const joltY = shake * 0.026 * Math.cos(time * 47);
    const swayX = 0.022 * Math.sin(time * 0.47);
    const swayY = 0.015 * Math.cos(time * 0.63);
    const pos: V3 = [
      clamp(v.pos[0] + swayX + joltX, -3.35, 3.35),
      clamp(v.pos[1] + swayY + joltY, 0.14, 5.15),
      v.pos[2],
    ];
    const F = norm(sub(v.look, pos));
    const R = norm(cross(F, [0, 1, 0]));
    const Up = cross(R, F);

    // Adapt FOV for portrait screens + map `settings.scale` safely
    const portraitFoc = (aspect * 12) / s.width;
    const baseFoc = Math.min(s.foc, Math.max(portraitFoc, s.foc * 0.42));
    const foc = clamp(baseFoc * (0.68 + 0.32 * clamp(scale, 0.5, 3.0)), 0.55, 4.2) * (1 + 0.016 * kickPulse);

    // Smooth look palette interpolation + `hueShift`
    const m = lookMix * lookMix * (3 - 2 * lookMix);
    const colA = hueRotate(mix3(LOOKS[lookFrom].primary, LOOKS[lookIdx].primary, m), hueShift);
    const colB = hueRotate(mix3(LOOKS[lookFrom].secondary, LOOKS[lookIdx].secondary, m), hueShift);
    const colC = hueRotate(mix3(LOOKS[lookFrom].bollard, LOOKS[lookIdx].bollard, m), hueShift);
    const mist = hueRotate(mix3(LOOKS[lookFrom].mist, LOOKS[lookIdx].mist, m), hueShift);

    // Populate visible overhead jet-fan bay positions (every FAN_STRIDE world bays)
    fanCount = 0;
    fanRel.fill(9999);
    for (let bi = 0; bi < NUM_BAYS && fanCount < MAX_FANS; bi++) {
      const wb = bayStart + bi;
      if (((wb % FAN_STRIDE) + FAN_STRIDE) % FAN_STRIDE === 2) {
        fanRel[fanCount++] = wb * BAY_LEN - travelS;
      }
    }

    // Build light texture & emissives using exact same palette
    updateLightsAndEmissives(bayStart, colA, colB, colC, scale);

    // Copy previous camera basis for TAA motion reprojection
    for (let i = 0; i < 4; i++) {
      U.copyWithin(AT.old + i * 4, AT.cam + i * 4, AT.cam + i * 4 + 4);
    }

    const set = (f: Field, vals: ArrayLike<number>, i = 0) => U.set(vals, AT[f] + i * 4);
    tick = (tick + 1) % 4096;
    const jIdx = (tick % 12) + 1;
    const [, , , hazeSteps, doRefl] = QUALITY[quality];

    set('res', [W, H, aspect, tick]);
    set('rres', [rw, rh, 1 / rw, 1 / rh]);
    set('jit', [((halton(jIdx, 2) - 0.5) * 2) / rw, ((halton(jIdx, 3) - 0.5) * 2) / rh, histOk ? 1 : 0, time % 1000]);
    set('cam', [...pos, foc]);
    set('camR', [...R, 0]);
    set('camU', [...Up, 0]);
    set('camF', [...F, 0]);
    set('bend', [curK1, curK2, oldK1, oldK2]);
    set('travel', [travelS, travelS - oldTravelS, bayStart * BAY_LEN - travelS, fanAngle]);
    set('colA', [...colA, s.exposure * eyeAdapt * (1.0 + 0.45 * kickPulse + 0.16 * snareFlash)]);
    set('colB', [...colB, 0.14 + 0.14 * kickPulse + 0.10 * snareFlash]);
    set('colC', [...colC, 0.20 + 0.48 * kickPulse + 0.65 * snareFlash + 0.75 * dropFlash]);
    set('mistCol', [...mist, lerp(0.052 + 0.024 * bassS, 0.036, calmMix)]);
    set('audio', [bassS, energy, kickPulse, snareFlash]);
    set('fx', [dropFlash, 0.038, 1 - clamp(cutFade), doRefl]);
    set('lens', [s.focusDist, s.aperture, hazeSteps, calmMix]);
    set('fans', fanRel.subarray(0, 4), 0);
    set('fans', fanRel.subarray(4, 8), 1);
  }

  function drawGeometry(g: GBuffer, mirrored: boolean) {
    passes.use(prog.geom);
    gl.uniform1f(prog.geom.loc('uMirror'), mirrored ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.fbo);
    gl.viewport(0, 0, g.w, g.h);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(mirrored ? gl.CCW : gl.CW); // offscreen passes are flipped vertically

    // 1. All 36 modular tunnel bays in one instanced draw
    gl.uniform1i(prog.geom.loc('uMode'), 0);
    gl.bindVertexArray(bayGeo.vao);
    gl.drawElementsInstanced(gl.TRIANGLES, bayGeo.count, gl.UNSIGNED_INT, 0, NUM_BAYS);

    // 2. Overhead jet-ventilation fan shrouds & spinning rotors
    if (fanCount > 0) {
      gl.uniform1i(prog.geom.loc('uMode'), 1);
      gl.bindVertexArray(fanGeo.vao);
      gl.drawElementsInstanced(gl.TRIANGLES, fanGeo.count, gl.UNSIGNED_INT, 0, fanCount);

      gl.uniform1i(prog.geom.loc('uMode'), 2);
      gl.bindVertexArray(rotorGeo.vao);
      gl.drawElementsInstanced(gl.TRIANGLES, rotorGeo.count, gl.UNSIGNED_INT, 0, fanCount);
    }

    gl.bindVertexArray(emptyVao);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
  }

  function drawEmit(target: Target, depthTex: WebGLTexture, mirrored: boolean) {
    passes.use(prog.emit);
    gl.uniform1f(prog.emit.loc('uMirror'), mirrored ? 1 : 0);
    gl.uniform3f(prog.emit.loc('uDepth'), 1 / target.w, 1 / target.h, 1);
    gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    passes.drawInstanced(target, prog.emit, emitVao, 6, emitCount, { clear: true, additive: true });
  }

  // ---------------------------------------------------------------------------------------------
  // Main frame loop

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      const clampedDt = Math.min(dt, 1 / 20);
      if (time > 1.2) adapt(clampedDt);
      if (!outputs.length) return;

      readAudio(audio, settings.sensitivity, clampedDt, settings.speed);

      const baseBay = Math.floor(travelS / BAY_LEN);
      const bayStart = shot().rear ? baseBay - NUM_BAYS + 3 : baseBay - 2;

      writeUniforms(time, settings.scale, settings.hueShift, bayStart);
      ubo.upload();

      const doRefl = QUALITY[quality][4] > 0;

      // 1. Planar floor reflection (mirrored bore + mirrored emissives -> mipmapped reflT)
      if (doRefl) {
        drawGeometry(mbuf, true);
        passes.use(prog.light);
        gl.uniform1f(prog.light.loc('uMirror'), 1);
        passes.draw(mlitT, prog.light, [mbuf.g0, mbuf.g1, mbuf.depth, hazeT.tex, noiseT, lightT]);
        drawEmit(memitT, mbuf.depth, true);
        passes.draw(reflT, prog.reflComp, [mlitT.tex, memitT.tex]);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, reflT.tex);
        gl.generateMipmap(gl.TEXTURE_2D);
      }

      // 2. Main G-buffer
      drawGeometry(gbuf, false);

      // 3. Volumetric mist with arch scattering & fan silhouette shadowing
      passes.draw(hazeT, prog.haze, [gbuf.depth, noiseT, lightT]);

      // 4. Analytical multi-arch PBR lighting + rippled planar floor reflection + mist
      passes.use(prog.light);
      gl.uniform1f(prog.light.loc('uMirror'), 0);
      passes.draw(litT, prog.light, [gbuf.g0, gbuf.g1, gbuf.depth, hazeT.tex, reflT.tex, lightT]);

      // 5. TAA + Upscale with exact spline-travel motion reprojection
      cur = 1 - cur;
      const pic = hist[cur];
      passes.draw(pic, prog.taa, [litT.tex, hist[1 - cur].tex]);
      histOk = true;

      // 6. Optional shallow DOF on close-up shots (`skim`, `walkway`, `tele`)
      if (shot().aperture > 0) {
        passes.draw(halfT, prog.half, [pic.tex]);
        passes.draw(softT, prog.dof, [halfT.tex]);
      }

      // 7. Full-res emissive subject (curved arches, xenon flares, bollards, stereo waveform conduits)
      drawEmit(emitT, gbuf.depth, false);

      // 8. 5-level HDR bloom pyramid + horizontal anamorphic streak
      passes.draw(downs[0], prog.first, [pic.tex, emitT.tex]);
      for (let i = 1; i < downs.length; i++) {
        passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      }
      for (let i = ups.length - 1; i >= 0; i--) {
        passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      }
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[2].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 4.5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);

      // 9. Film finish (tonemap, CA, vignette, 35mm grain)
      passes.draw(null, prog.final, [pic.tex, softT.tex, emitT.tex, ups[0].tex, flares[1].tex]);
    },

    dispose() {
      for (const t of outputs) deleteTarget(gl, t);
      freeInner();
      for (const b of ownedBufs) gl.deleteBuffer(b);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(lightT);
    },
  });
};

export default Tunnel;

export const options = [
  choice('look', 'Look', LOOKS.map(x => x.name)),
  choice('pattern', 'Lights', PATTERNS),
  choice('bend', 'Bends', [['0', 'Straight'], ['0.5', 'Gentle'], ['0.9', 'Normal']], { standard: '0.9' }),
];
