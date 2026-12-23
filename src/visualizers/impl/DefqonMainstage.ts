/**
 * Defqon Mainstage. A sun of LEDs suspended in a steel vault, seen across a wet field.
 * WebGL2: LED content → planar reflection + G-buffer → deferred light & drifting haze →
 * temporal resolve → depth of field → full-size beams, plumes and sparks → bloom & film.
 *
 * ?shot=wide|crane|pit|aerial|deck|anthem   &palette=cobalt|crimson|violet|emerald|amber
 * &look=canopy|crown|tunnel|crossfire|sky|anthem   &state=build|drop|calm   &pyro=1
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { buildStage, BLADES, BLADE_WIDTH, FLAME_X, RADIUS, SUN_Y, type Part } from '../lib/defqonmainstage-stage';
import type { V3 } from '../lib/mesh';
import { createTarget, deleteTarget, FS_IO, type GL, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import { choice, toggle } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
/** [canvasScale, gbufferScale, taaScale]: adaptive ladder for smooth 60 fps on integrated GPUs. */
const QUALITY = [
  [1.0, 0.72, 1.0],
  [1.0, 0.60, 0.88],
  [1.0, 0.50, 0.78],
  [0.86, 0.52, 0.80],
  [0.75, 0.48, 0.75],
] as const;

const NEAR = 0.4;
const FAR = 260.0;
const LIGHTS = FLAME_X.length + 2; // One light per tower, plus two aerial bursts.
const BEAMS = 12; // volumetric moving-head beam cones
const MAX_STREAKS = 5200;
const STREAK_FLOATS = 16;
const MAX_PLUMES = 28;
const PLUME_FLOATS = 12;

// Fixed extra texture units (above `passes.draw` unit range)
const NOISE_UNIT = 6;
const DEPTH_UNIT = 7;

// ---------------------------------------------------------------------------------------------
// Uniform block: generated from one descriptor so JS offsets and GLSL layout always match.

const FIELDS = {
  res: 1,      // output W, H, aspect, frameTick
  rres: 1,     // render rw, rh, 1/rw, 1/rh
  jit: 1,      // jitter x, y, histValid, timeMod
  cam: 1,      // cam xyz, focalLength
  camR: 1, camU: 1, camF: 1,
  old: 1,      // previous frame camera for TAA
  oldR: 1, oldU: 1, oldF: 1,
  colA: 1,     // palette primary rgb, exposure
  colB: 1,     // palette secondary rgb, bloomStrength
  dawn: 1,     // sunrise colour
  colL: 1,     // laser rgb, flareStrength
  fx: 1,       // flash, grain, hazeDensity, cutFade
  mood: 1,     // energy, kickPulse, snarePulse, hatPulse
  show: 1,     // calmFactor, buildFactor, dropPulse, blinderLevel
  phase: 1,    // ledPhase, hazePhase, sinceKick, sheet
  lens: 1,     // focusDist, aperture, ledMode, subGlow
  ledIrr: 3,   // 3-zone LED area irradiance (left, center, right)
  lp: LIGHTS,  // dynamic point lights: xyz, power
  lcol: LIGHTS,// dynamic point light color rgb, radius
  bPos: BEAMS, // moving-head origin xyz, intensity
  bDir: BEAMS, // moving-head unit dir xyz, cone slope
  spec: 8,     // 32 spectrum bands (0..1)
  wave: 16,    // 64 live waveform samples (-1..+1)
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
// Shared GLSL helpers

const COMMON = UBLOCK + /* glsl */ `
#define NEAR ${NEAR.toFixed(2)}
#define FAR ${FAR.toFixed(1)}
const float PI = 3.14159265;
float fall(float hi, float lo, float x) { return 1.0 - smoothstep(lo, hi, x); }
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float linearZ(float d) { return 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR)); }
float bar(float i) { int k = int(clamp(i, 0.0, 31.0)); return u.spec[k >> 2][k & 3]; }
float barSmooth(float x) {
  float b = clamp(x, 0.0, 30.99);
  return mix(bar(floor(b)), bar(floor(b) + 1.0), fract(b));
}
float waveAt(float t) {
  float i = clamp(t * 63.0, 0.0, 62.99);
  int a = int(floor(i));
  int b = min(63, a + 1);
  return mix(u.wave[a >> 2][a & 3], u.wave[b >> 2][b & 3], fract(i));
}
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715))));
}
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }
`;

// ---------------------------------------------------------------------------------------------
// 1. LED Wall Generative VJ Pass (512x256 rgba16f + mipmaps)

const LED_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D noiseT;

void main() {
  // vUv.x: 0..1 across 26m monolith, vUv.y: 0 top .. 1 bottom
  vec2 p = vec2((vUv.x - 0.5) * 2.0, (0.5 - vUv.y) * 2.0);
  float ax = abs(p.x);
  float t = u.phase.x;
  float kick = u.mood.y;
  float snare = u.mood.z;
  float hat = u.mood.w;
  float energy = u.mood.x;
  float calm = u.show.x;
  float build = u.show.y;
  float drop = u.show.z;
  float mode = u.lens.z;

  vec3 cA = u.colA.rgb;
  vec3 cB = u.colB.rgb;
  vec3 cW = vec3(1.0, 0.96, 0.92);

  // Base deep obsidian panel backdrop with subtle smoky texture
  vec2 nUv = vec2(vUv.x * 1.4, vUv.y * 0.9 - t * 0.08);
  float n0 = texture(noiseT, nUv).r;
  float n1 = texture(noiseT, nUv * 2.3 + vec2(t * 0.05, -t * 0.14)).g;
  float mist = n0 * 0.6 + n1 * 0.4;
  vec3 col = mix(cA, cB, mist) * (0.012 + 0.032 * energy) * mist;

  // Mirrored spectrum columns
  float sb = barSmooth(ax * 28.0);
  float barH = 0.03 + sb * (0.70 + 0.25 * kick) * (1.0 - 0.65 * calm);
  float yFromBot = 1.0 - vUv.y;
  float colMask = fall(barH + 0.02, barH - 0.01, yFromBot);
  float cellX = smoothstep(0.14, 0.24, abs(fract(ax * 16.0) - 0.5));
  float cellY = smoothstep(0.16, 0.28, abs(fract(yFromBot * 22.0) - 0.5));
  vec3 eqCol = mix(cA, cB, smoothstep(0.15, 0.95, yFromBot));
  col += eqCol * colMask * cellX * cellY * (0.32 + 1.15 * kick + 0.35 * energy);

  // Cathedral geometric diamond/chevron gates radiating from center
  float dDiam = ax * 0.95 + abs(p.y * 0.85);
  float ringPhase = fract(dDiam * 2.6 - t * 0.52);
  float chevron = fall(0.055, 0.01, abs(ringPhase - 0.5)) * fall(1.42, 0.18, dDiam);
  float shockRing = fall(0.075, 0.0, abs(dDiam - (0.14 + (1.0 - kick) * 1.18))) * kick;

  if (mode < 0.5) {
    // Cathedral Monolith Gates + pointed Gothic architectural crest
    float crest1 = fall(0.042, 0.008, abs(ax * 0.88 + max(0.0, p.y + 0.25) * 0.74 - 0.62));
    float crest2 = fall(0.032, 0.006, abs(ax * 0.88 + max(0.0, p.y + 0.25) * 0.74 - 0.42));
    col += cA * chevron * (0.45 + 1.55 * kick + 0.45 * drop);
    col += mix(cA, cB, 0.65) * (crest1 * 1.2 + crest2 * 0.85) * (0.45 + 1.35 * kick);
    col += mix(cB, cW, 0.42) * shockRing * 2.0;
  } else if (mode < 1.5) {
    // Twin Gothic Arches + Center Sun Core
    float archD = abs(length(vec2(ax * 0.82, max(0.0, p.y + 0.45) * 0.92)) - (0.55 + 0.22 * kick));
    float archGlow = exp(-archD * 20.0);
    float innerCore = exp(-length(p * vec2(0.85, 1.0)) * (4.6 - 1.4 * kick));
    col += mix(cA, cB, 0.6) * archGlow * (0.65 + 1.65 * kick);
    col += mix(cB, cW, 0.35) * innerCore * (0.45 + 1.45 * kick + 0.65 * drop);
  } else {
    // Crossfire Radial Beams & Kinetic Strobe Grid
    float ang = atan(p.y, p.x);
    float spokes = pow(0.5 + 0.5 * cos(ang * 12.0 + t * 2.4), 9.0);
    col += mix(cA, cB, 0.5 + 0.5 * sin(ang * 4.0)) * spokes * (0.35 + 1.45 * kick) * fall(1.25, 0.1, length(p));
    col += mix(cB, cW, 0.45) * shockRing * 1.85;
  }

  // Live audio waveform plasma horizon across center of the monolith
  float wv = waveAt(vUv.x) * (0.34 + 0.22 * kick) * (1.0 - 0.55 * calm);
  float wDist = abs(p.y - wv);
  float wLine = exp(-wDist * 38.0) + 0.28 * exp(-wDist * 10.0);
  col += mix(cB, cW, 0.45) * wLine * (0.35 + 0.85 * energy + 0.75 * kick);

  // Snare horizontal strobe bars & hi-hat sparkle pixels
  float strobeBand = fall(0.09, 0.0, abs(abs(p.y) - 0.72)) * snare;
  col += mix(cB, cW, 0.75) * strobeBand * 1.5;
  float spark = smoothstep(0.88, 0.99, texture(noiseT, vec2(floor(vUv.x * 48.0) * 0.13 + floor(t * 8.0) * 0.07, floor(vUv.y * 24.0) * 0.19)).b);
  col += mix(cB, cW, 0.55) * spark * hat * 1.2;

  // Build-up rising scanlines & pre-drop anticlimax slit
  if (build > 0.05) {
    float riser = fall(0.05, 0.0, abs(yFromBot - fract(t * 0.85))) * build;
    float tension = smoothstep(1.0 - build, 1.02 - build, yFromBot) * 0.22 * build;
    col = mix(col, col * 0.35 + cW * (riser * 2.1 + tension), build * 0.65);
  }

  // Calm / Anthem Breakdown: deep nocturnal aurora ribbons that breathe gently with musical swells
  if (calm > 0.01) {
    float aur1 = exp(-abs(p.y - 0.25 * sin(p.x * 2.4 + t * 0.45) - 0.15 * cos(p.x * 4.2 - t * 0.3)) * 5.0);
    float aur2 = exp(-abs(p.y + 0.18 - 0.22 * cos(p.x * 1.9 - t * 0.35)) * 4.2);
    float swell = 0.26 + 1.45 * energy + 0.55 * kick;
    vec3 aurCol = (cA * aur1 * 0.72 + cB * aur2 * 0.62 + mix(cA, cW, 0.25) * mist * 0.10) * swell;
    col = mix(col, aurCol, calm);
  }

  // Strong kick contrast in active tracks; graceful loudness swell in calm passages
  float beatGate = mix(0.28 + 1.05 * kick + 0.24 * energy + 0.35 * drop, 0.55 + 0.95 * energy + 0.35 * kick, calm);
  col *= beatGate;

  // Feather the perimeter of the recessed panel
  float archClip = fall(1.02, 0.86, ax) * fall(1.02, 0.86, abs(p.y));
  col *= 0.18 + 0.82 * archClip;

  fragColor = vec4(min(col, vec3(6.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// 2. Stage Geometry G-Buffer Pass

const GEOM_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 aPos; // xyz, mat
layout(location = 1) in vec4 aNrm; // normal xyz, extra
uniform float mirrorY;
out vec3 wp;
out vec3 wn;
flat out float vMat;
out float vExtra;

void main() {
  wp = aPos.xyz;
  wn = aNrm.xyz;
  vMat = aPos.w;
  vExtra = aNrm.w;
  vec3 p = wp * vec3(1, mirrorY, 1) - u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w + u.jit.xy * z;
  gl_Position = vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;

const GEOM_FS = COMMON + /* glsl */ `
in vec3 wp;
in vec3 wn;
flat in float vMat;
in float vExtra;
uniform sampler2D noiseT;
layout(location = 0) out vec4 g0; // sqrt(albedo/f0), mat/255
layout(location = 1) out vec4 g1; // normal.xyz, roughness (or extra for LEDs)

float seen(float w, float px) { return fall(0.75, 0.22, px / max(w, 1e-4)); }

void main() {
  vec3 n = normalize(wn);
  float mat = vMat;
  float px = length(fwidth(wp));
  vec3 col = vec3(0.02);
  float rough = 0.45;
  vec4 big = texture(noiseT, wp.xz * 0.08 + wp.y * 0.05);

  if (mat < 0.5) {
    // MAT.ground: wet trampled festival tarmac & puddles
    float water = texture(noiseT, wp.xz * 0.013).b + texture(noiseT, wp.xz * 0.09).g * 0.26;
    float puddle = smoothstep(0.44, 0.69, water);
    float grit = texture(noiseT, wp.xz * 0.45).r;
    col = mix(vec3(0.024, 0.022, 0.025), vec3(0.010, 0.011, 0.014), puddle) * (0.75 + 0.5 * grit);
    vec2 rip = (texture(noiseT, wp.xz * 0.22).rg - 0.5) * 0.018;
    n = normalize(vec3(rip.x * mix(1.0, 0.15, puddle), 1.0, rip.y * mix(1.0, 0.15, puddle)));
    rough = mix(0.42 + 0.18 * grit, 0.055, puddle);
  } else if (mat < 1.5) {
    // MAT.steelDark: dark structural cathedral steel with brushed metallic bevels
    float brush = texture(noiseT, vec2(wp.x * 0.6 + wp.z * 0.6, wp.y * 0.25)).r;
    col = vec3(0.045, 0.048, 0.056) * (0.75 + 0.5 * brush);
    rough = 0.26 + 0.18 * big.r;
  } else if (mat < 2.5) {
    // MAT.steelBright: raw galvanized box-truss steel & flanges (catches fiery glints)
    float brush = texture(noiseT, vec2(wp.y * 0.9, (wp.x + wp.z) * 0.5)).g;
    col = vec3(0.62, 0.65, 0.70) * (0.82 + 0.35 * brush);
    rough = 0.22 + 0.14 * big.g;
  } else if (mat < 3.5) {
    // MAT.speaker: acoustic cabinet + subtle woven grille mesh
    float mesh = smoothstep(0.3, 0.7, sin(wp.x * 28.0) * sin(wp.y * 28.0)) * seen(0.12, px);
    col = vec3(0.018, 0.018, 0.022) * (0.8 + 0.35 * mesh);
    rough = 0.52 + 0.15 * big.b;
  } else if (mat < 4.5) {
    // MAT.ledMain: recessed curved monolith LED wall (pass cabinet seam info in roughness/extra)
    col = vec3(0.04);
    rough = clamp(px, 0.001, 2.0);
  } else if (mat < 5.5) {
    // MAT.ledWing: vertical EQ totems & fascia (store totem index in g1.w)
    col = vec3(0.04);
    rough = vExtra;
  } else if (mat < 6.5) {
    // MAT.ledTrim: glowing architectural arch ribs & wing trim strips
    col = vec3(0.1);
    rough = vExtra;
  } else if (mat > 7.5) {
    rough = vExtra;
  } else {
    // MAT.fixture: moving-head housings, blinder pods, flame manifolds
    col = vec3(0.05, 0.052, 0.058);
    rough = 0.24 + 0.12 * vExtra;
  }

  // Widen specular lobe on sub-pixel bevel edges to prevent glittering
  if (mat < 3.5 || (mat > 6.5 && mat < 7.5)) {
    vec3 dn = fwidth(n);
    rough = sqrt(sqrt(min(1.0, pow(max(rough, 0.04), 4.0) + min(0.35 * dot(dn, dn), 0.22))));
  }

  g0 = vec4(sqrt(max(col, vec3(0.0))), mat / 255.0);
  g1 = vec4(n, rough);
}
`;

// ---------------------------------------------------------------------------------------------
/** Shared by the camera and its reflection. Blade coordinates are in each cabinet's frame. */
const PANELS = /* glsl */ `
uniform sampler2D ledT;
const vec4 BL[13] = vec4[13](${BLADES.map(b => `vec4(${b.x.toFixed(3)},${Math.cos(b.tilt).toFixed(6)},${Math.sin(b.tilt).toFixed(6)},${b.hl.toFixed(2)})`).join(',')});
vec3 shadeLed(vec3 p, float mat, float extra) {
  float kick = u.mood.y, snare = u.mood.z, hat = u.mood.w, calm = u.show.x;
  vec3 A = u.colA.rgb, B = u.colB.rgb;
  float px = extra;
  if (mat > 8.5) {
    int i = int(extra + 0.5);
    vec4 b = BL[i];
    vec2 d = p.xy - vec2(b.x, 0.0);
    float x = dot(d, vec2(b.y, -b.z)) / ${BLADE_WIDTH};
    float top = b.w + sign(b.x) * 3.8 * (x + 0.5);
    if (i == 6) top += 4.8 * (1.0 - abs(x) * 2.0);
    float y = dot(d, b.zy) / top;
    float band = abs(float(i) - 6.0);
    float lvl = 0.24 + 0.75 * barSmooth(band * 4.1);
    float fill = 1.0 - smoothstep(lvl, lvl + 0.014, y);
    float chevron = y * 6.0 + abs(x) * 0.8 - u.phase.x * 0.55 + band * 0.18;
    float strip = pow(0.5 + 0.5 * cos(chevron * PI * 2.0), 8.0);
    vec3 col = mix(A, B, y * y) * (0.024 + 0.22 * fill + strip * (0.12 + u.mood.x * 0.55));
    float sweep = abs(y - u.phase.z * 3.85 + 0.02 * band);
    col += mix(B, vec3(1), 0.42) * (exp(-abs(lvl - y) * 83.0) * 0.65 + exp(-sweep * 13.0) * 3.0 * sqrt(kick));
    col += B * u.show.y * step(y, u.show.y) * step(0.58, fract(y * 20.0));
    col += vec3(1) * hat * smoothstep(0.39, 0.46, abs(x)) * step(0.83, fract(chevron * 5.0));
    vec3 dawn = mix(B, A, y) * (0.1 + 0.12 * sin(y * 9.0 - u.phase.x * 0.6 + band));
    return mix(col * (0.7 + 1.6 * kick), dawn * (0.3 + 2.2 * u.mood.x), calm);
  }
  if (mat > 7.5) {
    vec2 d = (p.xy - vec2(0, ${SUN_Y})) / ${RADIUS};
    float r = length(d), a = atan(d.y, d.x);
    float w = waveAt(abs(a) / PI);
    float rays = 0.5 + 0.5 * cos(a * (u.lens.z < 1.5 ? 12.0 : 18.0) + u.phase.x + sin(5.0 * r - u.phase.x));
    float ring = abs(r - 0.62 - w * 0.22);
    float shock = (r - 3.1 * u.phase.z) / 0.065;
    vec3 hot = mix(B, vec3(1), 0.72);
    vec3 col = mix(A, B, exp(-5.0 * r * r)) * (0.08 + 0.42 * (1.0 - r));
    col += mix(A, B, 0.3) * pow(rays, 5.0) * (0.24 + u.mood.x * 0.95) * smoothstep(0.12, 0.8, r);
    col += hot * (exp(-r * r * 42.0) * (1.8 + 4.2 * kick) + 3.6 * exp(-ring * 96.0));
    col += B * 0.32 * exp(-ring * 14.0) + vec3(1.0) * exp(-shock * shock) * sqrt(kick) * 5.0;
    col *= 0.68 + 1.45 * kick;
    // The waveform recedes into a banded sunrise on quiet passages.
    float h = d.y + 0.08 * sin(u.phase.x * 0.2);
    float stripe = h > 0.0 ? 1.0 : smoothstep(0.0, 0.06, fract(h * 8.0) + h * 0.82);
    vec3 dawn = mix(u.dawn.rgb, B, sat(0.47 - h)) * (0.13 + 3.2 * u.mood.x + kick * 0.55);
    col = mix(col, dawn * stripe + A * 0.035, calm);
    float pitch = 2.0 * distance(p, u.cam.xyz) / (u.cam.w * u.rres.y);
    float diode = 1.0 - smoothstep(0.22, 0.48, length(fract(p.xy * 9.0) - 0.5));
    float seam = min(abs(fract(p.x) - 0.5), abs(fract(p.y) - 0.5));
    col *= mix(1.0, (0.4 + diode * 1.42) * (0.58 + 0.42 * smoothstep(0.0, 0.025, seam)), 1.0 - smoothstep(0.02, 0.09, pitch));
    return col * (1.0 - smoothstep(0.978, 1.0, r));
  }

  if (mat < 4.5) {
    // MAT.ledMain: recessed 26m x 15.2m curved monolith LED wall (x=-13..13, y=6.4..21.6)
    vec2 luv = vec2(clamp((p.x + 13.0) / 26.0, 0.0, 1.0), clamp((21.6 - p.y) / 15.2, 0.0, 1.0));
    vec3 c = texture(ledT, luv).rgb;

    // Physical LED cabinet seams (1.0 m tiles) & mip-faded subpixel diode grid for crisp close-ups
    float cabX = smoothstep(0.025, 0.06, abs(fract(p.x * 0.5) - 0.5));
    float cabY = smoothstep(0.025, 0.06, abs(fract(p.y * 0.5) - 0.5));
    float seam = mix(1.0, 0.52 + 0.48 * cabX * cabY, fall(0.45, 0.08, px));

    float diodeFade = fall(0.11, 0.025, px);
    if (diodeFade > 0.01) {
      vec2 cell = fract(p.xy * 12.0) - 0.5;
      float dotMask = fall(0.48, 0.18, length(cell));
      c *= mix(1.0, 0.35 + 1.05 * dotMask, diodeFade);
    }
    return c * seam * 0.48;
  }

  if (mat < 5.5) {
    // MAT.ledWing: fascia waveform (extra < -0.5) or vertical wing LED EQ totems (extra = 1..6)
    if (extra < -0.5) {
      // Booth front fascia live plasma waveform + sub-bass glow
      vec2 fuv = vec2(clamp((p.x + 3.8) / 7.6, 0.0, 1.0), clamp((p.y - 5.15) / 1.3, 0.0, 1.0));
      float wv = waveAt(fuv.x) * 0.42 * (1.0 - 0.5 * calm);
      float line = exp(-abs(fuv.y - 0.5 - wv) * 14.0);
      float grid = 0.72 + 0.28 * smoothstep(0.08, 0.22, abs(fract(fuv.x * 24.0) - 0.5));
      vec3 bg = mix(u.colA.rgb, u.colB.rgb, fuv.y) * (0.12 + 0.45 * u.lens.w + 0.55 * kick);
      vec3 fg = mix(u.colB.rgb, vec3(1.0), 0.75) * line * (1.1 + 1.8 * kick);
      return (bg + fg) * grid * 1.35;
    }

    // Vertical Wing LED EQ Totem (extra = 1..6, where 1,2 inner, 3,4 mid, 5,6 outer)
    float tier = floor((extra - 1.0) * 0.5); // 0 inner, 1 mid, 2 outer
    float y0 = tier < 0.5 ? 5.2 : tier < 1.5 ? 4.8 : 3.4;
    float y1 = tier < 0.5 ? 20.2 : tier < 1.5 ? 16.8 : 12.4;
    float ty = sat((p.y - y0) / max(y1 - y0, 1.0));
    float bandIdx = 3.0 + tier * 8.0 + ty * 7.0;
    float eqVal = barSmooth(bandIdx);
    // Crisp dark obsidian unlit screen + segmented glowing LED EQ bars + kinetic diamond chevrons
    float fill = fall(eqVal + 0.04, eqVal - 0.03, ty * (0.98 - 0.26 * kick));
    float segY = smoothstep(0.16, 0.30, abs(fract(ty * 16.0) - 0.5));
    float segX = smoothstep(0.08, 0.18, abs(fract(p.x * 0.65) - 0.5));
    float chase = exp(-abs(ty - fract(u.phase.x * 0.65 + tier * 0.28)) * 18.0) * (0.28 + 0.95 * hat);
    vec3 baseCol = mix(u.colA.rgb, u.colB.rgb, smoothstep(0.25, 0.95, ty));
    vec3 c = u.colA.rgb * 0.015 + baseCol * fill * segY * (0.55 + 0.45 * segX) * (0.28 + 1.25 * kick + 0.45 * u.mood.x);
    c += mix(u.colA.rgb, u.colB.rgb, 0.7) * chase * (1.0 - 0.75 * calm);
    // Crisp snare top cap flash (pure saturated tint instead of grey speckle)
    c += mix(u.colB.rgb, vec3(1.0, 0.96, 0.9), 0.65) * snare * smoothstep(0.84, 0.96, ty) * segY * 1.1;
    if (calm > 0.01) {
      float soft = (0.04 + 0.22 * exp(-abs(ty - 0.45 - 0.22 * sin(u.phase.x * 0.5 + tier)) * 4.8)) * (0.35 + 1.45 * u.mood.x);
      c = mix(c, baseCol * soft, calm);
    }
    return c * 1.15;
  }

  // MAT.ledTrim: glowing architectural arch ribs & wing pixel strips
  float ribH = sat((p.y - 2.6) / 26.0);
  float waveUp = exp(-abs(ribH - fract(u.phase.x * 0.9 + extra * 0.2)) * 9.0);
  float pulseStrip = 0.16 + 1.65 * kick + 1.15 * snare * smoothstep(0.3, 0.95, ribH) + 0.85 * waveUp * (0.3 + hat);
  vec3 trimCol = mix(u.colA.rgb, mix(u.colB.rgb, vec3(1.0), 0.55), sat(kick * 0.65 + snare * 0.5));
  if (calm > 0.01) {
    trimCol = mix(trimCol, mix(u.colA.rgb, vec3(1.0, 0.72, 0.42), 0.5) * (0.18 + 0.32 * waveUp), calm);
    pulseStrip = mix(pulseStrip, 0.18 + 1.15 * u.mood.x + 0.35 * kick, calm);
  }
  return trimCol * pulseStrip;
}

`;

const MIRROR_FS = COMMON + PANELS + /* glsl */ `
in vec3 wp;
flat in float vMat;
in float vExtra;
out vec4 fragColor;
void main() {
  vec3 c = vec3(0);
  if ((vMat > 3.5 && vMat < 6.5) || vMat > 7.5) {
    c = shadeLed(wp, vMat, vMat == 4.0 ? 1.0 : vExtra);
  }
  fragColor = vec4(c, 1.0);
}
`;

const LIGHT_FS = FS_IO + COMMON + PANELS + /* glsl */ `
uniform sampler2D g0T;
uniform sampler2D g1T;
uniform sampler2D depthT;
uniform sampler2D mirrorT;
uniform sampler2D noiseT;

float ggx(float nh, float nl, float nv, float a) {
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  return a2 / (PI * d * d) * 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
}

/** Evaluates night sky gradient, twinkling stars in calm passages, and subtly stage-underlit low clouds. */
vec3 nightSky(vec3 rd) {
  float h = max(rd.y, 0.0);
  // Deep velvety midnight blue-black sky
  vec3 sky = mix(vec3(0.006, 0.008, 0.018), vec3(0.001, 0.002, 0.006), pow(h, 0.52));

  // Subtle ambient stage horizon glow hugging the stage behind the arch
  vec3 stageGlow = (u.ledIrr[0].rgb + u.ledIrr[1].rgb + u.ledIrr[2].rgb) * 0.33;
  float horiz = exp(-abs(rd.y) * 7.5) * smoothstep(0.15, 0.92, -rd.z);
  sky += stageGlow * horiz * (0.028 + 0.025 * u.mood.x + 0.035 * u.mood.y);

  // Crisp stars high in the night sky (brighter during calm anthem breakdowns)
  if (rd.y > 0.05) {
    vec2 su = rd.xz / (rd.y + 0.22);
    vec2 cell = floor(su * 72.0);
    float rnd = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
    if (rnd > 0.984) {
      vec2 f = fract(su * 72.0) - 0.5;
      float st = fall(0.15, 0.0, length(f)) * smoothstep(0.05, 0.25, rd.y);
      float tw = 0.65 + 0.35 * sin(u.jit.w * 2.5 + rnd * 90.0);
      sky += vec3(0.75, 0.85, 1.0) * st * tw * (0.16 + 0.72 * u.show.x);
    }
  }

  // Subtle nocturnal low cloud wisps underlit ONLY gently by stage glow and fireworks
  if (rd.y > 0.035) {
    vec2 cuv = (u.cam.xz + rd.xz * (95.0 / (rd.y + 0.08))) * 0.0030;
    float drift = u.phase.y * 0.012;
    float c1 = texture(noiseT, cuv + vec2(drift, drift * 0.4)).r;
    float c2 = texture(noiseT, cuv * 2.15 - vec2(drift * 0.7, -drift * 0.5)).g;
    float cloud = smoothstep(0.42, 0.80, c1 * 0.62 + c2 * 0.38) * smoothstep(0.035, 0.18, rd.y) * fall(0.75, 0.18, rd.y);

    vec3 underLit = stageGlow * (0.022 + 0.028 * u.mood.y) * smoothstep(0.0, 0.92, -rd.z);
    for (int i = 0; i < ${LIGHTS}; i++) {
      float pw = u.lp[i].w;
      if (pw < 0.05) continue;
      vec3 cp = u.cam.xyz + rd * min(160.0, 68.0 / (rd.y + 0.10));
      vec3 d = cp - u.lp[i].xyz;
      float att = pw / (dot(d, d) * 0.0028 + 3.5);
      // Aerial fireworks glow strongly on overhead clouds; ground flames only tint faintly
      underLit += u.lcol[i].rgb * att * (i >= ${FLAME_X.length} ? 0.12 : 0.016);
    }
    sky += cloud * (vec3(0.005, 0.007, 0.015) + underLit);
  }
  return sky;
}

/** Volumetric haze + crisp narrow moving-head beam cones scattered along camera ray up to scene depth. */
vec3 scatterHaze(vec3 ro, vec3 rd, float maxT) {
  float tEnd = min(maxT, 120.0);
  const int N = 6;
  float j = ign(gl_FragCoord.xy);
  float dt = tEnd / float(N);
  vec3 acc = vec3(0.0);
  float hazeBase = u.fx.z;
  vec3 stageGlow = (u.ledIrr[0].rgb + u.ledIrr[1].rgb + u.ledIrr[2].rgb) * 0.33;

  for (int i = 0; i < N; i++) {
    float s = (float(i) + j) * dt;
    vec3 p = ro + rd * s;

    // Drifting outdoor festival haze concentrated near stage & ground, thin high in the night sky
    float heightFalloff = exp(-max(p.y - 2.0, 0.0) * 0.068);
    float stageProx = exp(-length((p - vec3(0.0, 8.0, -2.0)) * vec3(0.020, 0.034, 0.020)));
    vec2 hUv = p.xz * 0.020 + vec2(u.phase.y * 0.022, -u.phase.y * 0.012) + vec2(p.y * 0.016, -p.y * 0.01);
    float n = texture(noiseT, hUv).r * 0.65 + texture(noiseT, hUv * 2.1 - u.phase.y * 0.018).g * 0.35;
    float dens = hazeBase * (0.14 + 1.15 * n * n) * (0.18 + 0.82 * heightFalloff);

    // Subtle localized LED stage haze & sub-bass low fog glow
    vec3 local = stageGlow * stageProx * (0.0014 + 0.0016 * u.mood.y + 0.0012 * u.lens.w);

    float bank = exp(-abs(p.z - 3.0) * 0.16 - abs(p.y - 1.8) * 0.85 - abs(p.x) * 0.018);
    local += u.colB.rgb * bank * n * (0.008 + 0.016 * u.lens.w);

    // Warm tungsten blinder atmospheric halo near upper arch
    if (u.show.w > 0.02) {
      float bd = length(p - vec3(0.0, 22.0, -2.0)) + 9.0;
      local += vec3(1.0, 0.66, 0.32) * u.show.w * 0.42 / (bd * bd + 80.0);
    }

    // Dynamic flame & firework localized smoke illumination
    for (int k = 0; k < ${LIGHTS}; k++) {
      float pw = u.lp[k].w;
      if (pw < 0.05) continue;
      vec3 d = p - u.lp[k].xyz;
      float d2 = dot(d, d);
      local += u.lcol[k].rgb * pw * (k >= ${FLAME_X.length} ? 0.055 : 0.085) / (d2 + 22.0);
    }

    acc += local * dens * dt;
  }

  // The six fog samples can miss a whole narrow cone. Integrate its Gaussian cross
  // section at the closest approach to the light axis, clipped to the scene surface.
  vec3 beamColor = mix(u.colB.rgb, vec3(0.94, 0.96, 1.0), 0.28 + 0.44 * u.mood.z + 0.22 * u.show.x);
  for (int i = 0; i < ${BEAMS}; i++) {
    if (u.bPos[i].w <= 0.01) continue;
    vec3 axis = u.bDir[i].xyz, delta = ro - u.bPos[i].xyz;
    float cosA = dot(rd, axis);
    float sin2 = max(0.0001, 1.0 - cosA * cosA);
    float t = clamp((cosA * dot(axis, delta) - dot(rd, delta)) / sin2, 0.0, tEnd);
    vec3 q = delta + t * rd;
    float along = dot(q, axis);
    if (along < 0.0 || along > 98.0) continue;
    vec3 off = q - along * axis;
    float width = 0.13 + along * u.bDir[i].w;
    float d2 = dot(off, off) / (width * width);
    if (d2 > 6.0) continue;
    vec3 p = ro + t * rd;
    vec2 uv = p.xz * 0.021 + p.y * vec2(0.014, -0.01) + u.phase.y * vec2(0.023, -0.012);
    float n = textureLod(noiseT, uv, 0.0).r * 0.7 + textureLod(noiseT, uv * 2.4, 0.0).g * 0.3;
    float scatter = (0.32 + 1.5 * n * n) * inversesqrt(0.32 + sin2);
    float power = u.bPos[i].w * (1.0 - smoothstep(44.0, 98.0, along)) / (1.0 + along * 0.12);
    acc += beamColor * power * scatter * (exp(-1.9 * d2) + 0.11 * exp(-0.65 * d2)) * 0.26;
  }
  // A shallow scanned laser sheet. Intersect the actual sloping fan through the fog.
  float slope = 0.025 + 0.015 * u.lens.w;
  float denom = rd.y - slope * rd.z;
  if (u.phase.w > 0.005 && abs(denom) > 0.003) {
    float t = (6.65 + slope * (ro.z + 0.95) - ro.y) / denom;
    if (t > 0.0 && t < maxT) {
      vec3 p = ro + rd * t;
      float inside = smoothstep(0.0, 5.0, p.z) * (1.0 - smoothstep(65.0, 115.0, p.z));
      inside *= 1.0 - smoothstep(2.0, 5.0, abs(p.x) - p.z * 0.92);
      float ripple = 0.5 + 0.5 * sin(length(p.xz) * 0.53 - u.phase.y * 3.0 + 1.8 * sin(p.x * 0.07 + u.phase.y));
      float fog = textureLod(noiseT, p.xz * 0.025 + u.phase.y * 0.013, 0.0).b;
      acc += u.colL.rgb * u.phase.w * inside * (0.04 + pow(ripple, 10.0)) * fog * 0.085 / max(0.08, abs(denom));
    }
  }
  return acc;
}

void main() {
  vec2 q = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 ray = viewRay(q);
  float rl = length(ray);
  vec3 rd = ray / rl;
  vec3 ro = u.cam.xyz;

  float d = textureLod(depthT, vUv, 0.0).r;
  float z = linearZ(d);
  vec3 c = vec3(0.0);

  if (d >= 0.9999) {
    c = nightSky(rd);
    z = FAR;
  } else {
    vec4 g0 = textureLod(g0T, vUv, 0.0);
    vec4 g1 = textureLod(g1T, vUv, 0.0);
    float mat = floor(g0.a * 255.0 + 0.5);
    vec3 p = ro + ray * z;
    vec3 v = -rd;
    vec3 n = normalize(g1.xyz);
    float rough = g1.w;

    if ((mat > 3.5 && mat < 6.5) || mat > 7.5) {
      // Self-illuminated LED walls & architectural trim strips
      c = shadeLed(p, mat, rough);
    } else {
      // Physically based dark steel, speakers, fixtures, and wet festival ground
      vec3 col = g0.rgb * g0.rgb;
      bool isGround = mat < 0.5;
      bool isMetal = (mat > 0.5 && mat < 2.5);
      vec3 f0 = isMetal ? mix(vec3(0.58, 0.62, 0.68), col, mat > 1.5 ? 0.92 : 0.25) : vec3(0.04);
      vec3 alb = isMetal ? col * 0.32 : col;
      float a = max(rough * rough, 0.004);
      float nv = max(dot(n, v), 1e-3);
      vec3 r = reflect(-v, n);

      // Subtle nocturnal sky fill so dark steel silhouettes remain readable even between beats
      float skyUp = 0.5 + 0.5 * n.y;
      c += (alb * 0.45 + f0 * 0.06) * vec3(0.032, 0.042, 0.072) * skyUp;

      // 3-Zone LED Wall Area Lighting on stage steel, trusses, and altar
      for (int zIdx = 0; zIdx < 3; zIdx++) {
        vec3 lp = vec3(float(zIdx - 1) * 11.0, 14.0, -7.5);
        vec3 l = lp - p;
        float d2 = dot(l, l) + 28.0;
        vec3 ld = normalize(l);
        float nl = max(dot(n, ld), 0.0);
        if (nl > 0.0) {
          vec3 h = normalize(ld + v);
          vec3 spec = (f0 + (1.0 - f0) * p5(1.0 - max(dot(h, v), 0.0))) * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.06));
          c += (alb / PI + spec) * nl * u.ledIrr[zIdx].rgb * (185.0 / d2);
        }
      }

      // Warm tungsten blinder wash across cathedral ribs & deck
      if (u.show.w > 0.01) {
        vec3 l = vec3(0.0, 24.0, -1.5) - p;
        float d2 = dot(l, l) + 40.0;
        vec3 ld = normalize(l);
        float nl = max(dot(n, ld), 0.0);
        vec3 h = normalize(ld + v);
        vec3 spec = f0 * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.08));
        c += (alb / PI + spec) * nl * vec3(1.0, 0.72, 0.38) * u.show.w * (320.0 / d2);
      }

      // Dynamic point lights: roaring propane flame towers + aerial mortar fireworks
      for (int i = 0; i < ${LIGHTS}; i++) {
        float pw = u.lp[i].w;
        if (pw < 0.04) continue;
        vec3 l = u.lp[i].xyz - p;
        float d2 = dot(l, l) + u.lcol[i].w;
        vec3 ld = normalize(l);
        float nl = max(dot(n, ld), 0.0);
        if (nl > 0.0) {
          vec3 h = normalize(ld + v);
          vec3 spec = (f0 + (1.0 - f0) * p5(1.0 - max(dot(h, v), 0.0))) * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.04));
          c += (alb / PI + spec) * nl * u.lcol[i].rgb * pw * (92.0 / d2);
        }
      }

      // Project the whole mirrored rig into the wet surface. Long vertical glints on rough
      // aggregate give way to a readable image in smoother pools.
      if (isGround) {
        float wet = 1.0 - smoothstep(0.06, 0.53, rough);
        float fres = 0.065 + 0.935 * p5(1.0 - nv);
        vec2 st = p.xz * vec2(0.24, 0.66);
        vec3 grit = texture(noiseT, st).rgb - 0.5;
        vec2 warp = (grit.rg + 0.52 * (texture(noiseT, st * 3.2).gb - 0.5)) * (1.1 - wet * 0.94);
        vec2 uv = vUv + warp * vec2(0.037 / u.res.z, 0.18) * u.cam.w;
        vec3 image = vec3(0);
        float blur = (0.0016 + rough * 0.035) * u.cam.w;
        for (int j = -3; j <= 3; j++) {
          vec2 at = uv + vec2(float(j % 2) * 0.0013 / u.res.z, float(j) * blur);
          image += textureLod(mirrorT, at, 0.0).rgb * (4.0 - abs(float(j)));
        }
        float gloss = (0.14 + 0.86 * wet) * (0.36 + 0.65 * fres) * (1.0 + 0.68 * grit.b);
        c += (image / 16.0 + nightSky(r) * 0.45) * gloss;
        // Flames are drawn after the opaque passes. Reflect their moving light centres here.
        for (int i = 0; i < ${LIGHTS}; i++) {
          if (u.lp[i].w < 0.05) continue;
          vec3 l = normalize(u.lp[i].xyz - p);
          vec3 delta = (l - r) * vec3(1.0, 0.24, 1.0);
          float width = 0.034 + 0.06 * rough;
          c += u.lcol[i].rgb * u.lp[i].w * exp(-dot(delta, delta) / (width * width)) * gloss * 0.11;
        }
        c *= smoothstep(0.25, 3.2, p.z) * (1.0 - smoothstep(72.0, 120.0, p.z));
      }

      // Metallic sky/stage environment glint on chamfered bevels
      if (isMetal) {
        vec3 env = nightSky(r) * 0.6 + (u.ledIrr[1].rgb * 0.08) * smoothstep(-0.3, 0.7, -r.z);
        c += env * (f0 + (1.0 - f0) * p5(1.0 - nv) * (1.0 - rough)) * 0.85;
      }
    }

    // Distance atmospheric fog blending smoothly into night horizon
    float fog = 1.0 - exp(-z * 0.0048 * u.fx.z);
    c = mix(c, nightSky(rd) * 0.85, fog * 0.55);
  }

  // Volumetric moving-head beams & illuminated stage haze (cut off cleanly at scene depth)
  c += scatterHaze(ro, rd, z * rl);

  fragColor = vec4(min(c, vec3(90.0)), z);
}
`;

// ---------------------------------------------------------------------------------------------
// 4. Temporal Antialiasing (Halton jitter + depth reprojection + YCoCg variance clamp)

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
  vec3 sd = sqrt(max(m2 / 5.0 - m1 * m1, 0.0)) * 1.25 + 0.0015;
  float coc = min(u.lens.y * abs(1.0 - u.lens.x / max(zn, 1.0)), 0.022);

  vec3 p = u.cam.xyz + viewRay(plane(vUv)) * zn - u.old.xyz;
  float z = dot(p, u.oldF.xyz);
  vec2 q = vec2(dot(p, u.oldR.xyz) / u.res.z, -dot(p, u.oldU.xyz)) * u.old.w / max(z, 0.01);
  vec2 uv = q * 0.5 + 0.5;
  if (u.jit.z < 0.5 || z < NEAR || any(greaterThan(abs(q), vec2(1.0)))) {
    fragColor = vec4(unpack(rgb(cur)), coc);
    return;
  }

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
  float blend = mix(0.06, 0.16, best);
  fragColor = vec4(unpack(rgb(mix(old, cur, blend))), coc);
}
`;

// ---------------------------------------------------------------------------------------------
// 5. Optional Close-Up Depth of Field (half-res 16-tap bokeh disc)

const HALF_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
void main() { fragColor = textureLod(srcT, vUv, 0.0); }
`;

const DOF_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D srcT;
void main() {
  vec4 m = textureLod(srcT, vUv, 0.0);
  float own = m.a, w = 1.0, a = 0.7, r = max(own, 0.005);
  vec3 c = m.rgb;
  for (int i = 0; i < 16; i++) {
    float s = sqrt((float(i) + 0.5) / 16.0) * r;
    vec4 t = textureLod(srcT, vUv + vec2(cos(a) / u.res.z, sin(a)) * s * 0.42, 0.0);
    a += 2.39996;
    float k = smoothstep(s - 0.004, s + 0.002, t.a);
    c += t.rgb * k;
    w += k;
  }
  fragColor = vec4(c / w, smoothstep(0.003, 0.008, own));
}
`;

// ---------------------------------------------------------------------------------------------
// 6. Full-Res Depth-Tested HDR Emissives:
//    A) Streaks (haze-modulated lasers, firework trails, sparks, blinder flares)

const STREAK_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 a0; // start xyz, widthA (world metres)
layout(location = 1) in vec4 a1; // end xyz, widthB (world metres)
layout(location = 2) in vec4 a2; // color rgb, intensity
layout(location = 3) in vec4 a3; // hazeMod, depthSoft, coreWhite, endFade

out vec2 vLc;
out float vLen;
out vec4 vCol;
out vec4 vMeta; // depth, hazeMod, coreWhite, endFade
out vec3 vWorld;

const vec2 CS[6] = vec2[6](
  vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);

void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vLc = vec2(0.0); vLen = 0.0; vCol = vec4(0.0); vMeta = vec4(0.0); vWorld = vec3(0.0);

  vec3 wa = a0.xyz, wb = a1.xyz;
  vec3 pa = wa - u.cam.xyz, pb = wb - u.cam.xyz;
  float za = dot(pa, u.camF.xyz), zb = dot(pb, u.camF.xyz);
  if (za < NEAR && zb < NEAR) return;
  if (za < NEAR) { float f = (NEAR - za) / (zb - za); pa = mix(pa, pb, f); wa = mix(wa, wb, f); za = NEAR; }
  if (zb < NEAR) { float f = (NEAR - zb) / (za - zb); pb = mix(pb, pa, f); wb = mix(wb, wa, f); zb = NEAR; }

  float foc = u.cam.w;
  vec2 sa = vec2(dot(pa, u.camR.xyz), dot(pa, u.camU.xyz)) * foc / za;
  vec2 sb = vec2(dot(pb, u.camR.xyz), dot(pb, u.camU.xyz)) * foc / zb;
  float sigA = a0.w * foc / za;
  float sigB = a1.w * foc / zb;
  float sig = a3.x > 0.1 ? sigA : 0.5 * (sigA + sigB);
  float px = (a3.x > 0.1 ? 1.85 : 1.05) / u.res.y;
  float thin = min(1.0, sig / px);
  // Keep laser beams razor-sharp needles (max 0.0032) while allowing vivid firework/blinder glints
  float maxSig = a3.x > 0.1 ? 0.0032 : 0.032;
  sig = clamp(sig, px, maxSig);

  vec2 d = sb - sa;
  float L = length(d);
  vec2 dir = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.1;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = sa + dir * along + nrm * across;

  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  vLc = vec2(along, across) / sig;
  vLen = L / sig;
  float energy = a2.w * mix(0.64, 1.0, thin);
  vCol = vec4(a2.rgb, energy);
  vMeta = vec4(mix(1.0 / za, 1.0 / zb, c.x), a3.x, a3.z, a3.w);
  vWorld = mix(wa / za, wb / zb, c.x);
}
`;

const STREAK_FS = COMMON + /* glsl */ `
in vec2 vLc;
in float vLen;
in vec4 vCol;
in vec4 vMeta;
in vec3 vWorld;
out vec4 fragColor;

uniform sampler2D depthT;
uniform sampler2D noiseT;
uniform vec2 uInvSize;

float erfApprox(float x) {
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}

void main() {
  // Analytic Gaussian beam profile (white-hot center core + smooth halo)
  float core = exp(-0.55 * vLc.y * vLc.y);
  float cap = 0.5 * (erfApprox(vLc.x * 0.70711) - erfApprox((vLc.x - vLen) * 0.70711));
  float tAlong = clamp(vLc.x / max(vLen, 1e-3), 0.0, 1.0);
  float fade = mix(1.0, 1.0 - tAlong * 0.88, vMeta.w);
  float I = core * cap * fade * vCol.w;
  if (I < 0.002) discard;

  // Depth test cleanly against stage trusses
  float d = textureLod(depthT, gl_FragCoord.xy * uInvSize, 0.0).r;
  float zScene = linearZ(d);
  float occ = smoothstep(-0.65, 0.15, zScene - 1.0 / vMeta.x);
  if (occ < 0.005) discard;
  I *= occ;

  // Scrolling 3D haze modulation along laser beams so clouds of smoke visibly roll through the light
  if (vMeta.y > 0.05) {
    vec3 world = vWorld / vMeta.x;
    vec2 hUv1 = world.xz * 0.028 + vec2(u.phase.y * 0.036, -u.phase.y * 0.020) + world.y * 0.018;
    vec2 hUv2 = world.xy * 0.044 - vec2(u.phase.y * 0.025, u.phase.y * 0.032) + world.z * 0.015;
    float h = texture(noiseT, hUv1).r * 0.6 + texture(noiseT, hUv2).g * 0.4;
    float smoke = mix(1.0, 0.14 + 1.85 * h * h, vMeta.y);
    I *= smoke;
  }

  // HDR vivid saturated beam halo + pinpoint white-hot core
  vec3 c = vCol.rgb * I + mix(vCol.rgb, vec3(1.0), 0.92) * pow(sat(core), 14.0) * I * vMeta.z;
  fragColor = vec4(c, 1.0);
}
`;

//    B) Procedural FBM-Advected Blackbody Propane Flame Columns & CO2 Cryo Jets

const PLUME_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 p0; // base xyz, height
layout(location = 1) in vec4 p1; // radius, intensity, seed, type (0=flame, 1=co2)
layout(location = 2) in vec4 p2; // dir xyz (up/tilt), age (0..1)

out vec2 vUvP;
out vec4 vInfo; // intensity, seed, type, age
out float vDepth;

const vec2 Q[6] = vec2[6](
  vec2(-1.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
  vec2(-1.0, 0.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
);

void main() {
  vec2 q = Q[gl_VertexID];
  vec3 upDir = normalize(p2.xyz);
  vec3 toCam = normalize(u.cam.xyz - p0.xyz);
  vec3 side = normalize(cross(upDir, toCam));

  // Taper width slightly wider in the billowing upper half
  float widen = mix(0.62, 1.38, pow(q.y, 0.72));
  vec3 wp = p0.xyz + upDir * (q.y * p0.w) + side * (q.x * p1.x * widen);
  vec3 p = wp - u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  if (z < NEAR) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUvP = vec2(0.0); vInfo = vec4(0.0); vDepth = 0.0;
    return;
  }
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w;
  gl_Position = vec4(c.x, c.y * FLIP_Y, 0.0, z);
  vUvP = vec2(q.x * 0.5 + 0.5, q.y);
  vInfo = vec4(p1.y, p1.z, p1.w, p2.w);
  vDepth = z;
}
`;

const PLUME_FS = COMMON + /* glsl */ `
in vec2 vUvP;
in vec4 vInfo; // intensity, seed, type, age
in float vDepth;
out vec4 fragColor;

uniform sampler2D depthT;
uniform sampler2D noiseT;
uniform vec2 uInvSize;

/** Physical blackbody ramp for propane flames (never hue-shifted). */
vec3 blackbody(float temp) {
  vec3 c1 = vec3(0.75, 0.05, 0.005); // deep crimson flame tip
  vec3 c2 = vec3(1.0, 0.28, 0.02);   // incandescent propane orange
  vec3 c3 = vec3(1.0, 0.74, 0.22);   // bright golden-yellow body
  vec3 c4 = vec3(1.0, 0.96, 0.85);   // white-hot nozzle core
  vec3 c = mix(c1, c2, smoothstep(0.0, 0.35, temp));
  c = mix(c, c3, smoothstep(0.32, 0.72, temp));
  c = mix(c, c4, smoothstep(0.70, 1.0, temp));
  return c;
}

void main() {
  float inten = vInfo.x;
  float seed = vInfo.y;
  float kind = vInfo.z;
  float age = vInfo.w;
  if (inten < 0.01) discard;

  // Soft depth test against stage steel
  float d = textureLod(depthT, gl_FragCoord.xy * uInvSize, 0.0).r;
  float zScene = linearZ(d);
  float occ = smoothstep(-0.85, 0.55, zScene - vDepth);
  if (occ < 0.005) discard;

  float x = (vUvP.x - 0.5) * 2.0;
  float y = vUvP.y;
  float t = u.jit.w;

  if (kind < 0.5) {
    // PROPANE FLAME COLUMN: towering roaring incandescent fireball + licking blackbody tongues
    vec2 uv1 = vec2(vUvP.x * 1.1 + seed, y * 0.62 - t * 2.4 - seed * 0.5);
    vec2 uv2 = vec2(vUvP.x * 2.3 - seed * 0.7, y * 1.35 - t * 3.8);
    float n1 = texture(noiseT, uv1).r;
    float n2 = texture(noiseT, uv2).g;
    float n3 = texture(noiseT, uv2 * 1.8 + vec2(0.0, -t * 2.2)).b;
    float turb = n1 * 0.50 + n2 * 0.34 + n3 * 0.16;

    // Realistic pressurized propane plume: narrow roaring jet at nozzle, billowing fireball crown
    float xWarp = x + (turb - 0.5) * (0.28 + 0.72 * y);
    float profile = mix(0.38, 0.96, sin(pow(y, 0.7) * PI * 0.82)) * (1.0 - 0.22 * y * y);
    float radial = 1.0 - sat(abs(xWarp) / max(profile, 0.12));
    float vEnv = smoothstep(0.0, 0.07, y) * fall(1.0, 0.32 + 0.32 * turb, y);
    float density = pow(radial, 1.15) * vEnv * (0.72 + 0.85 * turb);
    if (density < 0.015) discard;

    // Incandescent yellow-white nozzle & billowing orange-red tongues (always physical blackbody)
    float temp = sat(density * 1.45 * (1.12 - y * 0.58) * (1.0 - age * 0.28));
    vec3 col = blackbody(temp) * pow(density, 0.85) * inten * (5.2 + 7.5 * temp) * occ;
    fragColor = vec4(col, 1.0);
  } else {
    // CO2 CRYO JET: pressurized billowing white-cyan mist cone tinted softly by the active palette
    vec2 uv1 = vec2(vUvP.x * 1.5 + seed, y * 0.9 - t * 3.4);
    vec2 uv2 = vec2(vUvP.x * 3.1 - seed, y * 2.0 - t * 5.1);
    float n = texture(noiseT, uv1).r * 0.6 + texture(noiseT, uv2).g * 0.4;
    float xWarp = x + (n - 0.5) * (0.25 + 0.85 * y);
    float coneW = mix(0.28, 0.98, pow(y, 0.65));
    float radial = fall(coneW, coneW * 0.15, abs(xWarp));
    float vFade = smoothstep(0.0, 0.09, y) * fall(1.0, 0.22, y);
    float mist = radial * vFade * (0.45 + 0.9 * n) * inten * occ;
    if (mist < 0.01) discard;
    vec3 cryoCol = mix(vec3(0.75, 0.92, 1.0), mix(u.colB.rgb, vec3(1.0), 0.65), 0.45);
    fragColor = vec4(cryoCol * mist * 1.45, 1.0);
  }
}
`;

// ---------------------------------------------------------------------------------------------
// 7. Bloom Pyramid, Anamorphic Horizontal Streak & Final Film Finish

const FIRST_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D emitT;
void main() {
  vec2 px = 1.0 / vec2(textureSize(emitT, 0));
  vec3 e = 0.25 * (
    textureLod(emitT, vUv + px * vec2(-1.0, -1.0), 0.0).rgb +
    textureLod(emitT, vUv + px * vec2( 1.0, -1.0), 0.0).rgb +
    textureLod(emitT, vUv + px * vec2(-1.0,  1.0), 0.0).rgb +
    textureLod(emitT, vUv + px, 0.0).rgb
  );
  vec3 s = textureLod(sceneT, vUv, 0.0).rgb;
  // Bright emissives feed bloom directly; scene only above threshold
  vec3 outC = min(e * 0.88, vec3(16.0)) + min(max(s - 0.65, 0.0) * 0.75, vec3(14.0));
  fragColor = vec4(outC, 1.0);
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
  c += 2.0 * (
    textureLod(lower, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(1.0, -1.0), 0.0).rgb +
    textureLod(lower, vUv + px * vec2(-1.0,  1.0), 0.0).rgb + textureLod(lower, vUv + px, 0.0).rgb
  );
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb + c / 12.0 * 0.84, 1.0);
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
    float w = exp(-0.11 * float(i * i));
    vec3 s = textureLod(src, vUv + vec2(float(i) * px, 0.0), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 1.35, 0.0) : s) * w;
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

/** Hejl & Burgess-Dawson filmic curve (display gamma included). */
vec3 film(vec3 x) {
  x = max(x - 0.002, 0.0);
  return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06);
}

void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q * vec2(min(u.res.z, 1.8), 1.0), q * vec2(min(u.res.z, 1.8), 1.0));
  vec2 ca = q * r2 * 0.0018;

  vec3 c = textureLod(sceneT, vUv, 0.0).rgb;
  if (r2 > 0.08) {
    c.r = textureLod(sceneT, vUv + ca, 0.0).r;
    c.b = textureLod(sceneT, vUv - ca, 0.0).b;
  }
  if (u.lens.y > 0.001) {
    vec4 s = textureLod(softT, vUv, 0.0);
    c = mix(c, s.rgb, s.a);
  }

  // Full-resolution HDR emissives (lasers, flames, CO2, fireworks)
  c += textureLod(emitT, vUv, 0.0).rgb;
  // Soft bloom & horizontal anamorphic lens flare streaks
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w;
  c += textureLod(flareT, vUv, 0.0).rgb * mix(u.colB.rgb, vec3(1.0, 0.85, 0.65), 0.55) * u.colL.w;

  // Dynamic aftermovie auto-exposure + gentle cinema lens vignette
  c *= u.colA.w * (1.0 - 0.48 * smoothstep(0.14, 1.05, r2));
  // Subtle transient drop/strobe lens wash
  c += mix(u.colB.rgb, vec3(1.0), 0.65) * u.fx.x;

  c = film(c);

  // Fine cinema film grain (eliminates banding in dark night skies)
  vec2 g = vUv * u.res.xy + fract(u.jit.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.y * (0.45 + 1.55 * y * (1.0 - y));

  fragColor = vec4(c * u.fx.w, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Math, colour, noise, helpers

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mad = (a: V3, b: V3, s: number): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const mix3 = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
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

/** Deterministic seeded PRNG for repeatable noise generation. */
function makeRng(seed: number) {
  let s = seed | 0;
  return (a = 0, b = 1) => {
    s = (s * 1664525 + 1013904223) | 0;
    return a + ((s >>> 0) / 4294967296) * (b - a);
  };
}

/** Four independent channels of seamless tiling multi-octave value noise. */
function noisePixels(size: number): Uint8Array {
  const rng = makeRng(4242);
  const out = new Uint8Array(size * size * 4);
  const v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.55) {
      const g = Float32Array.from({ length: cells * cells }, () => rng());
      const k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k, y0 = Math.floor(gy), fy = gy - y0, wy = fy * fy * (3 - 2 * fy);
        const r0 = y0 * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k, x0 = Math.floor(gx), fx = gx - x0, wx = fx * fx * (3 - 2 * fx);
          const x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const sorted = v.slice().sort();
    const lo = sorted[Math.floor(sorted.length * 0.01)];
    const hi = sorted[Math.floor(sorted.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = 255 * clamp((v[i] - lo) / (hi - lo));
  }
  return out;
}

interface Palette {
  name: string;
  primary: V3;
  secondary: V3;
  laser: V3;
}

const PALETTES: Palette[] = [
  { name: 'cobalt', primary: [0.026, 0.13, 1], secondary: [0.02, 0.88, 1], laser: [0.52, 0.15, 1] },
  { name: 'crimson', primary: [1, 0.012, 0.07], secondary: [1, 0.43, 0.08], laser: [0.04, 1, 0.63] },
  { name: 'violet', primary: [0.41, 0.025, 1], secondary: [1, 0.035, 0.37], laser: [0.05, 0.78, 1] },
  { name: 'emerald', primary: [0.015, 0.75, 0.43], secondary: [0.59, 1, 0.075], laser: [0.07, 0.67, 1] },
  { name: 'amber', primary: [1, 0.21, 0.045], secondary: [1, 0.79, 0.35], laser: [1, 0.035, 0.16] },
];

const LASER_LOOKS = ['canopy', 'crown', 'tunnel', 'crossfire', 'sky', 'anthem'] as const;
type LaserLook = typeof LASER_LOOKS[number];
type ShotName = 'wide' | 'pit' | 'crane' | 'deck' | 'aerial' | 'anthem';

interface View { pos: V3; look: V3; foc: number }
interface Shot {
  name: ShotName;
  calm: boolean;
  onlyCalm?: boolean;
  beats: number;
  exposure: number;
  focus: V3;
  aperture: number;
  width: number; // minimum half-width (metres) to keep visible on narrow/portrait screens
  parts: readonly Part[];
  view(s: number, m: number): View;
}

const ALL_PARTS: readonly Part[] = ['ground', 'stage', 'wings', 'field'];

const SHOTS: Shot[] = [
  {
    name: 'wide', calm: true, beats: 16, exposure: 1.05, focus: [0, 15, -5], aperture: 0, width: 30, parts: ALL_PARTS,
    view: (s, m) => ({
      pos: [m * lerp(4, -3, s), lerp(6.6, 9.2, s), lerp(61, 52, s)],
      look: [0, lerp(12, 12.8, s), -5], foc: 2.0,
    }),
  },
  {
    name: 'crane', calm: true, beats: 12, exposure: 1.03, focus: [0, 14, -4], aperture: 0, width: 23, parts: ALL_PARTS,
    view: (s, m) => ({
      pos: [m * lerp(39, 27, s), lerp(10, 17, s), lerp(34, 29, s)],
      look: [m * 3, 13, -4.5], foc: 1.88,
    }),
  },
  {
    name: 'pit', calm: false, beats: 8, exposure: 0.96, focus: [0, 14, -4], aperture: 0.009, width: 16, parts: ALL_PARTS,
    view: (s, m) => ({
      pos: [m * lerp(8, 2, s), lerp(1.45, 2.35, s), lerp(20, 17, s)],
      look: [0, lerp(11, 13, s), -5], foc: 1.35,
    }),
  },
  {
    name: 'aerial', calm: true, beats: 16, exposure: 1.06, focus: [0, 15, -6], aperture: 0, width: 34, parts: ALL_PARTS,
    view: (s, m) => ({
      pos: [m * lerp(23, 8, s), lerp(37, 26, s), lerp(79, 63, s)],
      look: [0, lerp(13.5, 12.5, s), -7], foc: 2.16,
    }),
  },
  {
    name: 'deck', calm: false, beats: 8, exposure: 0.95, focus: [0, 10, -2.5], aperture: 0.012, width: 13, parts: ['ground', 'stage', 'wings'],
    view: (s, m) => ({
      pos: [m * lerp(20.8, 15.5, s), lerp(5.1, 7.3, s), lerp(10.2, 8.5, s)],
      look: [m * 2.5, lerp(9.5, 12.5, s), -4], foc: 1.52,
    }),
  },
  {
    name: 'anthem', calm: true, onlyCalm: true, beats: 24, exposure: 1.16, focus: [0, 14, -5], aperture: 0, width: 21, parts: ALL_PARTS,
    view: (s, m) => ({
      pos: [m * lerp(4.5, -2.5, s), lerp(3, 5, s), lerp(43, 35, s)],
      look: [0, lerp(9, 10.5, s), -5], foc: 1.86,
    }),
  },
];

// ---------------------------------------------------------------------------------------------
// Ballistic firework sparks & ember particle state

interface Spark {
  p: V3;
  v: V3;
  col: V3;
  age: number;
  life: number;
  width: number;
  drag: number;
  grav: number;
  bright: number;
}

interface FireworkLight {
  pos: V3;
  col: V3;
  power: number;
  age: number;
  life: number;
}

// ---------------------------------------------------------------------------------------------
// G-Buffer helper

interface GBuffer {
  fbo: WebGLFramebuffer;
  g0: WebGLTexture;
  g1: WebGLTexture;
  depth: WebGLTexture;
  w: number;
  h: number;
}

function createGBuffer(gl: GL, w: number, h: number): GBuffer {
  w = Math.max(1, w);
  h = Math.max(1, h);
  const makeTex = (fmt: number, filter: 'nearest' | 'linear') => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
    setSampling(gl, filter);
    return t;
  };
  const g0 = makeTex(gl.RGBA8, 'nearest');
  const g1 = makeTex(gl.RGBA16F, 'nearest');
  const depth = makeTex(gl.DEPTH_COMPONENT24, 'nearest');
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, g0, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, g1, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, g0, g1, depth, w, h };
}

function deleteGBuffer(gl: GL, g: GBuffer) {
  gl.deleteFramebuffer(g.fbo);
  gl.deleteTexture(g.g0);
  gl.deleteTexture(g.g1);
  gl.deleteTexture(g.depth);
}

// ---------------------------------------------------------------------------------------------
// Factory

const DefqonMainstage: VisualizerFactory = async ({ container }) => {
  const params = new URLSearchParams(window.location.search);
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    beatsInShot = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });
  const holdPalette = PALETTES.find(p => p.name === params.get('palette'))?.name;
  const holdLook = LASER_LOOKS.find(l => l === params.get('look'));
  const holdState = ['build', 'drop', 'calm'].find(x => x === params.get('state'));
  const holdPyro = params.get('pyro') === '1';

  const app = await startGL(container, 'defqonmainstage', {
    led: { fs: LED_FS, textures: ['noiseT'] },
    mirror: { vs: GEOM_VS, fs: MIRROR_FS },
    geom: { vs: GEOM_VS, fs: GEOM_FS },
    light: { fs: LIGHT_FS, textures: ['g0T', 'g1T', 'depthT', 'ledT', 'noiseT', 'mirrorT'] },
    taa: { fs: TAA_FS, textures: ['litT', 'histT'] },
    half: { fs: HALF_FS, textures: ['srcT'] },
    dof: { fs: DOF_FS, textures: ['srcT'] },
    streak: { vs: STREAK_VS, fs: STREAK_FS },
    plume: { vs: PLUME_VS, fs: PLUME_FS },
    first: { fs: FIRST_FS, textures: ['sceneT', 'emitT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'softT', 'emitT', 'bloomT', 'flareT'] },
  }, UNIFORM_FLOATS);

  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // Bind fixed sampler units for custom-drawn programs
  const bindUnit = (p: typeof prog.geom, name: string, unit: number) => {
    passes.use(p);
    const l = p.loc(name);
    if (l) gl.uniform1i(l, unit);
  };
  bindUnit(prog.mirror, 'ledT', 0);
  bindUnit(prog.geom, 'noiseT', NOISE_UNIT);
  bindUnit(prog.streak, 'depthT', DEPTH_UNIT);
  bindUnit(prog.streak, 'noiseT', NOISE_UNIT);
  bindUnit(prog.plume, 'depthT', DEPTH_UNIT);
  bindUnit(prog.plume, 'noiseT', NOISE_UNIT);

  // --- Build procedural stage geometry --------------------------------------------------------
  const stage = buildStage();
  const stagePosBuf = gl.createBuffer()!;
  const stageNrmBuf = gl.createBuffer()!;
  const stageIdxBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, stagePosBuf);
  gl.bufferData(gl.ARRAY_BUFFER, stage.pos, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, stageNrmBuf);
  gl.bufferData(gl.ARRAY_BUFFER, stage.nrm, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, stageIdxBuf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, stage.idx, gl.STATIC_DRAW);

  const stageVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, stagePosBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, stageNrmBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, stageIdxBuf);
  });

  // --- Build tiling noise texture (4 channels, mipmapped) -------------------------------------
  const noiseSize = 256;
  const noiseT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, noiseSize, noiseSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(noiseSize));
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

  // --- Dynamic instanced buffers for Streaks & Plumes -----------------------------------------
  const streakData = new Float32Array(MAX_STREAKS * STREAK_FLOATS);
  const streakBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, streakBuf);
  gl.bufferData(gl.ARRAY_BUFFER, streakData.byteLength, gl.DYNAMIC_DRAW);
  const streakVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, streakBuf);
    for (let k = 0; k < 4; k++) {
      gl.enableVertexAttribArray(k);
      gl.vertexAttribPointer(k, 4, gl.FLOAT, false, STREAK_FLOATS * 4, k * 16);
      gl.vertexAttribDivisor(k, 1);
    }
  });

  const plumeData = new Float32Array(MAX_PLUMES * PLUME_FLOATS);
  const plumeBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, plumeBuf);
  gl.bufferData(gl.ARRAY_BUFFER, plumeData.byteLength, gl.DYNAMIC_DRAW);
  const plumeVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, plumeBuf);
    for (let k = 0; k < 3; k++) {
      gl.enableVertexAttribArray(k);
      gl.vertexAttribPointer(k, 4, gl.FLOAT, false, PLUME_FLOATS * 4, k * 16);
      gl.vertexAttribDivisor(k, 1);
    }
  });

  // --- Persistent LED Wall target (512x256 rgba16f with full mipmap chain for irradiance) ----
  const ledW = 512, ledH = 256;
  const ledT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, ledT);
  const ledLevels = Math.floor(Math.log2(ledW)) + 1;
  gl.texStorage2D(gl.TEXTURE_2D, ledLevels, gl.RGBA16F, ledW, ledH);
  setSampling(gl, 'trilinear');
  const ledFbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, ledFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, ledT, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  const ledTarget: Target = { tex: ledT, fbo: ledFbo, w: ledW, h: ledH };

  // --- Resolution-dependent render targets & adaptive quality ladder --------------------------
  let cssW = 1280, cssH = 720, dpr = 1;
  let W = 1280, H = 720, aspect = 16 / 9;
  let rw = 900, rh = 500;
  let qIdx = 0;
  let slowFrames = 0, fastFrames = 0, lastAdapt = 0;
  let histOk = false;
  let curHist = 0;

  let gbuf: GBuffer | null = null;
  let mirrorT: Target;
  let mirrorDepth: WebGLRenderbuffer | null = null;
  let litT: Target;
  let hist: [Target, Target];
  let halfT: Target;
  let softT: Target;
  let emitT: Target;
  let downs: Target[] = [];
  let ups: Target[] = [];
  let flares: [Target, Target];
  let targets: Target[] = [];

  const mkTarget = (w: number, h: number, fmt: TargetFormat = 'rgba16f') => {
    const t = createTarget(gl, w, h, fmt, 'linear');
    targets.push(t);
    return t;
  };

  function freeTargets() {
    if (mirrorDepth) { gl.deleteRenderbuffer(mirrorDepth); mirrorDepth = null; }
    if (gbuf) { deleteGBuffer(gl, gbuf); gbuf = null; }
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    downs = [];
    ups = [];
  }

  function rebuildTargets() {
    freeTargets();
    const [cScale, gScale, tScale] = QUALITY[qIdx];
    const rawW = Math.round(cssW * dpr * cScale);
    const rawH = Math.round(cssH * dpr * cScale);
    const cap = Math.sqrt(Math.min(1, MAX_RENDER_PIXELS / Math.max(1, rawW * rawH)));
    W = Math.max(320, Math.round(rawW * cap));
    H = Math.max(180, Math.round(rawH * cap));
    canvas.width = W;
    canvas.height = H;
    aspect = W / H;

    rw = Math.max(240, Math.round(W * gScale));
    rh = Math.max(135, Math.round(H * gScale));
    const tw = Math.max(280, Math.round(W * tScale));
    const th = Math.max(160, Math.round(H * tScale));

    mirrorT = mkTarget(Math.ceil(rw / 2), Math.ceil(rh / 2));
    mirrorDepth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, mirrorDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, mirrorT.w, mirrorT.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, mirrorT.fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, mirrorDepth);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gbuf = createGBuffer(gl, rw, rh);
    litT = mkTarget(rw, rh, 'rgba16f');
    hist = [mkTarget(tw, th, 'rgba16f'), mkTarget(tw, th, 'rgba16f')];
    halfT = mkTarget(Math.round(tw * 0.5), Math.round(th * 0.5), 'rgba16f');
    softT = mkTarget(Math.round(tw * 0.5), Math.round(th * 0.5), 'rgba16f');
    emitT = mkTarget(W, H, 'rgba16f');

    let bw = Math.max(16, Math.round(W * 0.5));
    let bh = Math.max(16, Math.round(H * 0.5));
    for (let i = 0; i < 5; i++) {
      downs.push(mkTarget(bw, bh, 'rgba16f'));
      if (i < 4) ups.push(mkTarget(bw, bh, 'rgba16f'));
      bw = Math.max(8, bw >> 1);
      bh = Math.max(8, bh >> 1);
    }
    const fw = Math.max(32, downs[2].w);
    const fh = Math.max(18, downs[2].h);
    flares = [mkTarget(fw, fh, 'rgba16f'), mkTarget(fw, fh, 'rgba16f')];
    histOk = false;
  }

  function resize(w: number, h: number, pr: number) {
    cssW = w; cssH = h; dpr = pr;
    rebuildTargets();
  }

  function adaptQuality(dt: number, now: number) {
    if (now - lastAdapt < 1.5) return;
    if (dt > 1 / 42) {
      slowFrames++;
      fastFrames = 0;
      if (slowFrames > 18 && qIdx < QUALITY.length - 1) {
        qIdx++;
        slowFrames = 0;
        lastAdapt = now;
        rebuildTargets();
      }
    } else if (dt < 1 / 56) {
      fastFrames++;
      slowFrames = 0;
      if (fastFrames > 120 && qIdx > 0) {
        qIdx--;
        fastFrames = 0;
        lastAdapt = now;
        rebuildTargets();
      }
    }
  }

  // --- Show state & musical accumulators ------------------------------------------------------
  const spec = new Float32Array(32);
  const wave = new Float32Array(64);

  let energy = 0.25;
  let subLevel = 0;
  let midLevel = 0;
  let trebleLevel = 0;
  let midCentroid = 0.5;
  let rmsFast = 0.1;
  let rmsSlow = 0.1;
  let calmFactor = holdState === 'calm' ? 1 : 0;
  let buildFactor = holdState === 'build' ? 1 : 0;
  let anticlimax = 0;

  let kickPulse = 0;
  let snarePulse = 0;
  let hatPulse = 0;
  let dropPulse = 0;
  let dropCooldown = 0;
  let dropDue = 0;
  let blinderLevel = 0;
  let flash = 0;
  let camJolt = 0;
  let eyeExposure = 1.0;

  // Phase accumulators (audio modulates rate, never time * audio)
  let ledPhase = 0;
  let hazePhase = 0;
  let beamPhase = 0;
  let laserPhase = 0;
  let laserSnap = 0;
  let sinceKick = 1, sheet = 0;
  let shotMove = 0;
  let cutFade = 0;
  let tick = 0;

  // Show choreography indices
  let palIdx = Math.max(0, PALETTES.findIndex(p => p.name === holdPalette));
  let palFrom = palIdx;
  let palMix = 1;
  let lookIdx = Math.max(0, LASER_LOOKS.findIndex(l => l === holdLook));
  let ledMode = 0;
  let shotIdx = Math.max(0, SHOTS.findIndex(s => s.name === (views.held ?? (holdState === 'calm' ? 'anthem' : 'wide'))));
  let mirror = 1;
  let beatsInShot = 0;
  let barCount = 0;
  let pyroPattern = 0; // 0=wall, 1=chaseLR, 2=outsideIn, 3=alternate
  let pyroChaseStep = 0;
  let dropModeTimer = 0;
  let snareDensity = 0;

  // Flame tower & CO2 jet active envelopes (0..1)
  const flameEnv = new Float32Array(stage.flames.length);
  const flameAge = new Float32Array(stage.flames.length);
  const co2Env = new Float32Array(stage.co2.length);
  let holdPyroTimer = 0;

  // Aerial mortar fireworks & sparks
  let sparks: Spark[] = [];
  let fwLights: FireworkLight[] = [];

  function currentPalette(hueShift: number): { primary: V3; secondary: V3; laser: V3 } {
    const m = palMix * palMix * (3 - 2 * palMix);
    const a = PALETTES[palFrom], b = PALETTES[palIdx];
    return {
      primary: hueRotate(mix3(a.primary, b.primary, m), hueShift),
      secondary: hueRotate(mix3(a.secondary, b.secondary, m), hueShift),
      laser: hueRotate(mix3(a.laser, b.laser, m), hueShift),
    };
  }

  function currentLook(): LaserLook {
    if (calmFactor > 0.65) return 'anthem';
    return holdLook ?? (buildFactor > 0.55 ? 'tunnel' : LASER_LOOKS[lookIdx]);
  }

  function advancePalette() {
    if (holdPalette) return;
    palFrom = palIdx;
    palIdx = (palIdx + 1) % PALETTES.length;
    palMix = 0;
  }

  function cutShot(isCalm: boolean, prefer?: ShotName) {
    if (views.held) return;
    let next = shotIdx;
    if (prefer && SHOTS[shotIdx].name !== prefer) {
      const idx = SHOTS.findIndex(s => s.name === prefer);
      if (idx >= 0) next = idx;
    } else {
      const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) =>
        i !== shotIdx && (isCalm ? s.calm : !s.onlyCalm)
      );
      const following = pool.find(p => p.i > shotIdx) ?? pool[0];
      if (following) next = following.i;
    }
    enterShot(next);
  }

  function enterShot(next: number) {
    shotIdx = next;
    mirror = Math.random() > 0.5 ? 1 : -1;
    shotMove = 0;
    beatsInShot = 0;
    histOk = false;
    cutFade = 0.08;
  }

  function fireFlame(idx: number, power: number) {
    if (idx < 0 || idx >= flameEnv.length) return;
    flameEnv[idx] = Math.max(flameEnv[idx], clamp(power, 0.35, 1.25));
    flameAge[idx] = 0;
    // Emit hot rising embers from the firing propane nozzle
    const origin = stage.flames[idx].pos;
    for (let k = 0; k < 14 && sparks.length < 2800; k++) {
      sparks.push({
        p: [origin[0] + rnd(-0.6, 0.6), origin[1] + rnd(0.5, 2.2), origin[2] + rnd(-0.5, 0.5)],
        v: [rnd(-3.5, 3.5), rnd(11, 23), rnd(-2.5, 3.5)],
        col: [1.0, rnd(0.35, 0.72), 0.08],
        age: 0,
        life: rnd(0.55, 1.15),
        width: rnd(0.06, 0.11),
        drag: 1.4,
        grav: 9.8,
        bright: 2.2,
      });
    }
  }

  function spawnAerialFirework(pal: { primary: V3; secondary: V3; laser: V3 }, willow: boolean) {
    // Place bursting shells in the iconic sky arcs flanking & crowning the cathedral arch
    const side = Math.random() > 0.5 ? 1 : -1;
    const bx = side * rnd(23, 45);
    const by = rnd(39, 49);
    const bz = rnd(-42, -22);
    const col: V3 = willow
      ? [1.0, 0.66, 0.14] // classic golden willow endshow mortar
      : Math.random() > 0.45 ? pal.primary : pal.secondary;

    fwLights.push({ pos: [bx, by, bz], col, power: 15.0, age: 0, life: willow ? 1.65 : 1.15 });
    const count = willow ? 160 : 140;
    for (let i = 0; i < count && sparks.length < 3800; i++) {
      // Uniform spherical shell burst with crisp glowing star heads
      const u = rnd(-1, 1);
      const phi = rnd(0, TAU);
      const s = Math.sqrt(Math.max(0, 1 - u * u));
      const spd = (willow ? rnd(17, 29) : rnd(20, 34)) * rnd(0.88, 1.08);
      const tint: V3 = willow
        ? [1.0, rnd(0.54, 0.80), rnd(0.08, 0.24)]
        : [
            clamp(col[0] + rnd(-0.05, 0.14)),
            clamp(col[1] + rnd(-0.05, 0.14)),
            clamp(col[2] + rnd(-0.05, 0.14)),
          ];
      sparks.push({
        p: [bx, by, bz],
        v: [s * Math.cos(phi) * spd, u * spd + (willow ? 4.5 : 2.0), s * Math.sin(phi) * spd],
        col: tint,
        age: 0,
        life: willow ? rnd(1.8, 2.8) : rnd(1.2, 1.9),
        width: willow ? rnd(0.16, 0.24) : rnd(0.18, 0.26),
        drag: willow ? 1.18 : 1.65,
        grav: willow ? 8.6 : 5.5,
        bright: willow ? 6.8 : 7.5,
      });
    }
  }

  function triggerDropExplosion(pal: { primary: V3; secondary: V3; laser: V3 }) {
    dropPulse = 1.0;
    dropCooldown = 7.5;
    dropDue = 0;
    anticlimax = 0;
    dropModeTimer = 14.0;
    blinderLevel = 1.25;
    flash = 0.22;
    camJolt = 1.0;

    // All 8 propane flame towers roar simultaneously
    for (let i = 0; i < stage.flames.length; i++) fireFlame(i, 1.2);
    // All 6 front-apron CO2 cryo jets blast
    for (let i = 0; i < stage.co2.length; i++) co2Env[i] = 1.0;
    // Launch 4 aerial mortar fireworks (mix of golden willows & palette peonies)
    for (let k = 0; k < 4; k++) spawnAerialFirework(pal, k % 2 === 0);

    advancePalette();
    if (!holdLook) lookIdx = (lookIdx + 1) % 5;
    ledMode = (ledMode + 1) % 3;
    cutShot(false, SHOTS[shotIdx].name === 'wide' ? 'aerial' : 'wide');
  }

  // --- Audio processing -----------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number, hueShift: number) {
    const rawSpec = audio.spectrum({ fftSize: 512, smoothing: 0.48 });


    // Downsample 32 logarithmic-weighted spectrum bars & compute mid spectral centroid
    let cNum = 0, cDen = 1e-4;
    for (let i = 0; i < 32; i++) {
      const f0 = Math.floor(Math.pow(i / 32, 1.55) * (rawSpec.length * 0.72));
      const f1 = Math.max(f0 + 1, Math.floor(Math.pow((i + 1) / 32, 1.55) * (rawSpec.length * 0.72)));
      const v = clamp((avg(rawSpec, f0, f1) / 255) * sens);
      spec[i] += (v - spec[i]) * Math.min(1, dt * 18);
      if (i >= 5 && i <= 22) {
        cNum += ((i - 5) / 17) * v;
        cDen += v;
      }
    }
    midCentroid += (cNum / cDen - midCentroid) * Math.min(1, dt * 6);

    // Anchor the circular trace at a rising zero crossing and low-pass each bin.
    const samples = audio.waveformFloat({ fftSize: 2048 });
    let z = 1;
    while (z < 900 && !(samples[z - 1] < 0 && samples[z] >= 0)) z++;
    const smooth = 1 - Math.exp(-dt * 72);
    for (let i = 0; i < wave.length; i++) {
      let sum = 0;
      for (let j = 0; j < 8; j++) sum += samples[z + i * 14 + j];
      const v = audio.silent ? 0 : clamp(sum * sens * 0.225, -1, 1);
      wave[i] += (v - wave[i]) * smooth;
    }

    const bSub = clamp(audio.bands.sub * sens);
    const bBass = clamp(audio.bands.bass * sens);
    const bMid = clamp((audio.bands.lowMid * 0.35 + audio.bands.mid * 0.45 + audio.bands.highMid * 0.2) * sens);
    const bTreb = clamp(audio.bands.treble * sens);
    const rms = clamp(audio.level.rms * sens * 1.4);

    subLevel += (Math.max(bSub, bBass * 0.85) - subLevel) * Math.min(1, dt * 12);
    midLevel += (bMid - midLevel) * Math.min(1, dt * 10);
    trebleLevel += (bTreb - trebleLevel) * Math.min(1, dt * 16);

    const targetEnergy = clamp(rms * 0.55 + bBass * 0.3 + bMid * 0.25);
    energy += (targetEnergy - energy) * Math.min(1, dt * 6);
    rmsFast += (rms - rmsFast) * Math.min(1, dt / 0.28);
    rmsSlow += (rms - rmsSlow) * Math.min(1, dt / 5.5);

    // Detect calm/anthem breakdown vs active hardstyle energy
    const isQuiet = holdState === 'calm'
      || (!holdState && (audio.silent || (audio.beat.confidence < 0.28 && rmsFast < 0.26)));
    calmFactor += ((isQuiet ? 1 : 0) - calmFactor) * Math.min(1, dt * 1.8);

    // Snare & hi-hat onsets
    if (audio.onsets.snare.hit && !isQuiet) {
      const st = clamp(audio.onsets.snare.strength * sens);
      snarePulse = Math.max(snarePulse, st);
      snareDensity = Math.min(1.5, snareDensity + 0.35 * st);
      laserSnap += (Math.random() > 0.5 ? 1 : -1) * (0.45 + 0.55 * st);
      if (st > 0.55 && (buildFactor > 0.25 || snareDensity < 0.86)) {
        // Puff 2 front CO2 jets on crisp claps/snares
        const pair = Math.floor(Math.random() * 3);
        co2Env[pair] = Math.max(co2Env[pair], 0.72 * st);
        co2Env[5 - pair] = Math.max(co2Env[5 - pair], 0.72 * st);
      }
    }
    if (audio.onsets.hat.hit) {
      hatPulse = Math.max(hatPulse, clamp(audio.onsets.hat.strength * sens));
    }

    // Build-up & drop detection (level rising well above 5.5s slow average; waits for next strong kick)
    snareDensity *= Math.exp(-dt / 1.1);
    dropCooldown = Math.max(0, dropCooldown - dt);
    dropModeTimer = holdState === 'drop' ? 10 : Math.max(0, dropModeTimer - dt);

    const targetBuild = holdState === 'build'
      ? 1.0
      : (!holdState && !isQuiet && snareDensity > 0.55 && kickPulse < 0.25) ? clamp((snareDensity - 0.45) * 1.1) : 0;
    buildFactor += (targetBuild - buildFactor) * Math.min(1, dt * 3.5);

    dropDue = isQuiet ? 0 : Math.max(0, dropDue - dt);
    if (!dropDue && !holdState && dropCooldown <= 0 && !isQuiet && rmsFast > rmsSlow * 1.48 + 0.08 && rmsFast > 0.28) {
      dropDue = 2.5;
      anticlimax = 0.22; // brief anticlimax tightening right before the drop kick
    }
    anticlimax = Math.max(0, anticlimax - dt);

    const pal = currentPalette(hueShift);

    // Beat & Kick handling: fast decisive pulse (τ = 110 ms) so kicks visibly punch and lock cleanly
    if (beatHit(audio)) {
      const strength = beatStrength(audio);
      const bs = clamp(strength * sens);
      kickPulse = Math.max(kickPulse, bs);
      sinceKick = 0;

      if (strength >= STRONG_BEAT && !isQuiet) {
        beatsInShot++;
        camJolt = Math.max(camJolt, bs * (0.35 + 0.45 * subLevel));

        if (dropDue && (audio.onsets.kick.hit || audio.onsets.kick.envelope > 0.25)) {
          triggerDropExplosion(pal);
        } else {
          // Choreographed bar downbeat events
          if (audio.beat.barBeat === 0) {
            barCount++;
            blinderLevel = Math.max(blinderLevel, 0.52 + 0.38 * energy);
            pyroPattern = (pyroPattern + 1) % 4;
            if (!holdLook && barCount % 3 === 0 && calmFactor < 0.5) {
              lookIdx = (lookIdx + 1) % 5;
            }
            if (barCount % 4 === 0 && calmFactor < 0.5) {
              ledMode = (ledMode + 1) % 3;
              if (barCount % 8 === 0) advancePalette();
            }
            // Launch high-altitude endshow firework shells on climactic bar downbeats
            if ((dropModeTimer > 0 || (holdState !== 'build' && energy > 0.24)) && barCount % 2 === 0 && calmFactor < 0.3) {
              spawnAerialFirework(pal, true);
              if (barCount % 4 === 0) spawnAerialFirework(pal, false);
            }
            // Cut shot cleanly on bar 1 once the current shot has held its beats
            if (beatsInShot >= SHOTS[shotIdx].beats) {
              cutShot(calmFactor > 0.55);
            }
          } else if (beatsInShot >= SHOTS[shotIdx].beats + 4) {
            // Fallback cut if bar phase wasn't aligned on beat 0
            cutShot(calmFactor > 0.55);
          }

          // Disciplined show-operator flame choreography on drop kicks & energetic strong beats
          const flamesAllowed = holdPyro || dropModeTimer > 0 || (energy > 0.22 && calmFactor < 0.35);
          if (flamesAllowed && holdState !== 'build' && (dropModeTimer > 0 || audio.beat.barBeat % 2 === 0)) {
            const pwr = 0.72 + 0.42 * bs;
            if (pyroPattern === 0) {
              // Synchronized center wall on beat 0 & 2, wings on 1 & 3
              if (audio.beat.barBeat % 2 === 0) {
                fireFlame(2, pwr); fireFlame(3, pwr); fireFlame(4, pwr); fireFlame(5, pwr);
              } else {
                fireFlame(0, pwr * 0.9); fireFlame(1, pwr); fireFlame(6, pwr); fireFlame(7, pwr * 0.9);
              }
            } else if (pyroPattern === 1) {
              // Sweeping Left -> Right chase
              const k = pyroChaseStep % 8;
              fireFlame(k, pwr);
              fireFlame((k + 1) % 8, pwr * 0.85);
              pyroChaseStep += 2;
            } else if (pyroPattern === 2) {
              // Outside-In symmetric convergence
              const pair = audio.beat.barBeat % 4;
              fireFlame(pair, pwr);
              fireFlame(7 - pair, pwr);
            } else {
              // Alternating odd/even towers
              const off = audio.beat.barBeat & 1;
              for (let i = off; i < 8; i += 2) fireFlame(i, pwr * 0.95);
            }
          }
        }
      }
    }

    // Hold pyro active periodically when `?pyro=1` is passed (for thumbnails & visual inspection)
    if (holdPyro && holdState !== 'calm') {
      holdPyroTimer -= dt;
      if (holdPyroTimer <= 0) {
        holdPyroTimer = 0.48;
        for (let i = 1; i <= 6; i++) fireFlame(i, 1.05);
        co2Env[1] = 0.85; co2Env[4] = 0.85;
        if (fwLights.length < 2) {
          spawnAerialFirework(pal, true);
          spawnAerialFirework(pal, false);
        }
      }
    }

    // Decays (short & punchy so beats leave dark contrast room before the next 150 BPM kick)
    kickPulse *= Math.exp(-dt / 0.115);
    snarePulse *= Math.exp(-dt / 0.085);
    hatPulse *= Math.exp(-dt / 0.075);
    dropPulse *= Math.exp(-dt / 0.85);
    blinderLevel *= Math.exp(-dt / 0.24);
    flash *= Math.exp(-dt / 0.09);
    camJolt *= Math.exp(-dt / 0.10);
    cutFade *= Math.exp(-dt / 0.12);
    palMix = Math.min(1, palMix + dt * 0.65);

    // Integrate rates separately to avoid phase jumps as the music changes.
    ledPhase += dt * speed * (0.45 + 1.15 * energy + 0.65 * midLevel);
    hazePhase += dt * speed * (0.55 + 0.45 * energy);
    beamPhase += dt * speed * (0.42 + 0.85 * midLevel + 0.45 * energy);
    laserPhase += dt * speed * (0.55 + 1.25 * midLevel + 0.55 * trebleLevel);
    sinceKick = Math.min(1, sinceKick + dt);
    sheet += ((currentLook() === 'sky' ? 1 - calmFactor : 0) - sheet) * (1 - Math.exp(-dt * 4));
    shotMove += dt * speed * (0.075 + 0.06 * energy);
    if (isQuiet && calmFactor > 0.85 && !views.held && (!SHOTS[shotIdx].calm || shotMove > 1)) cutShot(true);

    // Decay propane flames (punchy ~0.28s roaring blast) & CO2 cryo jets
    for (let i = 0; i < flameEnv.length; i++) {
      if (flameEnv[i] > 0.005) {
        flameAge[i] = Math.min(1, flameAge[i] + dt * 2.4);
        // The tall jet gives way to embers before the next kick.
        flameEnv[i] *= Math.exp(-dt / (flameAge[i] < 0.53 ? 0.28 : 0.07));
      } else {
        flameEnv[i] = 0;
      }
    }
    for (let i = 0; i < co2Env.length; i++) {
      co2Env[i] *= Math.exp(-dt / 0.34);
    }

    // Update aerial firework lights & ballistic spark particles
    for (const f of fwLights) {
      f.age += dt;
      f.power *= Math.exp(-dt / (f.life * 0.45));
    }
    fwLights = fwLights.filter(f => f.age < f.life && f.power > 0.15);

    const step = Math.min(dt, 1 / 30);
    for (const s of sparks) {
      s.age += step;
      s.v[1] -= s.grav * step;
      const d = Math.exp(-s.drag * step);
      s.v[0] *= d; s.v[1] *= d; s.v[2] *= d;
      s.p[0] += s.v[0] * step;
      s.p[1] += s.v[1] * step;
      s.p[2] += s.v[2] * step;
      if (s.p[1] < 0.15 && s.v[1] < 0) {
        s.p[1] = 0.15;
        s.v[1] = -s.v[1] * 0.3;
        s.v[0] *= 0.6; s.v[2] *= 0.6;
      }
    }
    sparks = sparks.filter(s => s.age < s.life);
  }

  // --- Build per-frame emissive streaks (lasers, fireworks, fixture flares) ------
  let streakCount = 0;
  function pushStreak(
    a: V3, b: V3, wa: number, wb: number, col: V3, intensity: number,
    hazeMod = 0, coreWhite = 0.75, endFade = 0,
  ) {
    if (streakCount >= MAX_STREAKS || intensity <= 0.005) return;
    const o = streakCount * STREAK_FLOATS;
    streakData[o] = a[0]; streakData[o + 1] = a[1]; streakData[o + 2] = a[2]; streakData[o + 3] = wa;
    streakData[o + 4] = b[0]; streakData[o + 5] = b[1]; streakData[o + 6] = b[2]; streakData[o + 7] = wb;
    streakData[o + 8] = col[0]; streakData[o + 9] = col[1]; streakData[o + 10] = col[2]; streakData[o + 11] = intensity;
    streakData[o + 12] = hazeMod; streakData[o + 13] = 0; streakData[o + 14] = coreWhite; streakData[o + 15] = endFade;
    streakCount++;
  }

  function buildEmissives(pal: { primary: V3; secondary: V3; laser: V3 }, flameTotal: number) {
    streakCount = 0;
    const activeLook = currentLook();
    // Dim lasers slightly when huge flame walls roar so the frame never washes out on hardcore
    const pyroDim = 1.0 / (1.0 + flameTotal * 0.22);
    const anticlimaxDim = anticlimax > 0 ? 0.2 : 1.0;

    // 1. 3D Haze-Modulated Laser Formations (originating from real physical stage projectors)
    const laserActive = (1.0 - calmFactor * 0.92) * (0.28 + 0.95 * energy + 0.75 * kickPulse + 0.5 * midLevel) * pyroDim * anticlimaxDim;
    const melPitch = (midCentroid - 0.5) * 0.42; // melodic screech/lead steers beam elevation

    if (laserActive > 0.04 && activeLook !== 'anthem') {
      const beamsPerProj = activeLook === 'sky' ? 7 : 3;
      for (let i = 0; i < stage.lasers.length; i++) {
        const em = stage.lasers[i];
        if (activeLook === 'sky' && Math.abs(em.pos[0]) > 4) continue;
        for (let k = 0; k < beamsPerProj; k++) {
          const frac = (k / (beamsPerProj - 1)) * 2 - 1; // -1..1 across fan
          // Hi-hat per-beam twinkle
          const twink = hatPulse > 0.25 && ((i * 7 + k * 3 + Math.floor(laserPhase * 12)) % 5 === 0) ? 1.55 : 1.0;
          let dir: V3;
          const reach = 120;

          if (activeLook === 'sky') {
            dir = norm([em.side * (0.46 + frac * 0.54), 0.025 + 0.015 * subLevel, 1]);
          } else if (activeLook === 'canopy') {
            // Sweeping overhead cathedral laser canopy fanning cleanly into the night sky above the field
            const yaw = em.side * (0.28 + frac * 0.34) + Math.sin(laserPhase * 0.85 + em.bank * 1.1 + laserSnap) * 0.22 * em.side;
            const pitch = 0.16 + melPitch * 0.38 + Math.cos(laserPhase * 0.62 + k * 0.4) * 0.10;
            dir = norm([Math.sin(yaw), Math.sin(pitch), Math.cos(yaw)]);
          } else if (activeLook === 'crown') {
            // Soaring upward cathedral crown rays framing the arch into the night sky
            const yaw = em.side * (0.22 + frac * 0.40) + Math.sin(laserPhase * 0.7 + laserSnap) * 0.20;
            const pitch = 0.32 + melPitch * 0.35 + Math.abs(frac) * 0.18 + Math.sin(laserPhase * 1.1 + i) * 0.08;
            dir = norm([Math.sin(yaw), Math.sin(pitch), Math.cos(yaw) * 0.78]);
          } else if (activeLook === 'tunnel') {
            // Converging vortex tunnel high over the field toward FOH (intensifies during build-ups)
            const ang = (k / beamsPerProj) * TAU + laserPhase * 0.75 * em.side + laserSnap * 0.5;
            const spread = lerp(0.32, 0.12, buildFactor);
            dir = norm([Math.cos(ang) * spread - em.pos[0] * 0.008, Math.abs(Math.sin(ang)) * spread * 0.7 + 0.14 + melPitch * 0.24, 1.0]);
          } else {
            // Crossfire: crisp scissoring sheets crossing high above the cathedral arch & photo pit
            const crossYaw = -em.side * (0.48 + frac * 0.22) + Math.sin(laserPhase * 1.15 + laserSnap) * 0.28 * em.side;
            const pitch = 0.22 + melPitch * 0.35 + frac * 0.14;
            dir = norm([Math.sin(crossYaw), Math.sin(pitch), Math.cos(crossYaw)]);
          }

          const end = mad(em.pos, dir, reach);
          const col = k % 2 === 0 ? pal.laser : pal.primary;
          const beamW = 0.011 + 0.008 * subLevel;
          pushStreak(em.pos, end, beamW * 0.7, beamW * 2.2, col, laserActive * 0.83 * twink, 0.94, 0.49, 0.88);
        }
      }
    }

    // 2. Pinpoint Fixture Glints: Tungsten Blinders, Atomic Arch Strobes & Moving-Head Lenses
    if (blinderLevel > 0.03) {
      const bCol: V3 = [1.0, 0.76, 0.42];
      for (const b of stage.blinders) {
        const a: V3 = [b.pos[0] - b.size * 0.45, b.pos[1], b.pos[2]];
        const c: V3 = [b.pos[0] + b.size * 0.45, b.pos[1], b.pos[2]];
        pushStreak(a, c, b.size * 0.55, b.size * 0.55, bCol, blinderLevel * 4.2, 0, 1.3, 0);
      }
    }
    if (snarePulse > 0.08 || kickPulse > 0.45) {
      const sPower = Math.max(snarePulse * 4.5, (kickPulse - 0.45) * 2.8) * (1.0 - calmFactor * 0.85);
      const sCol = mix3(pal.secondary, [1, 1, 1], 0.75);
      for (let i = 0; i < stage.strobes.length; i++) {
        const p = stage.strobes[i];
        const a: V3 = [p[0] - 0.55, p[1], p[2]];
        const b: V3 = [p[0] + 0.55, p[1], p[2]];
        pushStreak(a, b, 0.24, 0.24, sCol, sPower, 0, 1.35, 0);
      }
    }
    for (let i = 0; i < Math.min(BEAMS, stage.heads.length); i++) {
      const h = stage.heads[i];
      const glint = 0.9 + 1.4 * kickPulse + 1.8 * snarePulse;
      pushStreak(h.pos, [h.pos[0] + 0.01, h.pos[1] - 0.01, h.pos[2]], 0.22, 0.22, [1.0, 0.96, 0.9], glint, 0, 1.2, 0);
    }

    // 3. Ballistic Aerial Mortar Fireworks & Flame Embers (long velocity-stretched HDR streaks)
    for (const s of sparks) {
      const k = 1 - s.age / s.life;
      if (k <= 0) continue;
      const tail = mad(s.p, s.v, -0.092);
      const e = s.bright * k * k;
      pushStreak(s.p, tail, s.width * (0.45 + 0.55 * k), s.width * 0.28, s.col, e, 0, 1.15, 0.88);
    }

    // 4. Build Plume instances: 8 Propane Flame Towers + 6 Front-Apron CO2 Cryo Jets
    let plumeCount = 0;
    const pushPlume = (base: V3, height: number, rad: number, inten: number, seed: number, kind: number, dir: V3, age: number) => {
      if (plumeCount >= MAX_PLUMES || inten < 0.015) return;
      const o = plumeCount * PLUME_FLOATS;
      plumeData[o] = base[0]; plumeData[o + 1] = base[1]; plumeData[o + 2] = base[2]; plumeData[o + 3] = height;
      plumeData[o + 4] = rad; plumeData[o + 5] = inten; plumeData[o + 6] = seed; plumeData[o + 7] = kind;
      plumeData[o + 8] = dir[0]; plumeData[o + 9] = dir[1]; plumeData[o + 10] = dir[2]; plumeData[o + 11] = age;
      plumeCount++;
    };

    for (let i = 0; i < stage.flames.length; i++) {
      const env = flameEnv[i];
      if (env < 0.02) continue;
      const f = stage.flames[i];
      const h = f.height * (0.48 + 0.88 * env) * (0.45 + 0.55 * clamp(flameAge[i] * 8));
      pushPlume(f.pos, h, f.radius * (1.25 + 0.52 * env), env, i * 1.37, 0, [0, 1, 0], flameAge[i]);
    }
    for (let i = 0; i < stage.co2.length; i++) {
      const env = co2Env[i];
      if (env < 0.02) continue;
      const cPos = stage.co2[i];
      const dir = norm([cPos[0] * 0.012, 0.88, 0.45]);
      pushPlume(cPos, 6.8 * (0.45 + 0.65 * env), 1.35, env * 0.95, i * 2.13, 1, dir, 1 - env);
    }

    return plumeCount;
  }

  // --- Write UBO for the frame ----------------------------------------------------------------
  function writeUniforms(time: number, dt: number, scaleSetting: number, hueShift: number) {
    const s = SHOTS[shotIdx];
    const v = s.view(0.5 - 0.5 * Math.cos(shotMove * Math.PI), mirror);

    // Subtle handheld camera breath + crisp damped kick jolt
    const jx = camJolt * 0.14 * Math.sin(time * 47.0);
    const jy = camJolt * 0.12 * Math.cos(time * 41.0);
    const pos: V3 = [
      v.pos[0] + 0.14 * Math.sin(time * 0.38) + jx,
      Math.max(1.2, v.pos[1] + 0.11 * Math.sin(time * 0.51) + jy),
      v.pos[2],
    ];
    const F = norm(sub(v.look, pos));
    const R = norm(cross(F, [0, 1, 0]));
    const Up = cross(R, F);

    // Portrait/narrow screen adaptation + user `scale` setting (0.5..3)
    const fits = (aspect * len(sub(v.look, pos))) / s.width;
    const baseFoc = Math.min(v.foc, Math.max(fits, v.foc * 0.36));
    const scaleFactor = Math.pow(clamp(scaleSetting, 0.5, 3), 0.38);
    const foc = baseFoc * scaleFactor * (1 + 0.015 * kickPulse + 0.055 * buildFactor);

    const pal = currentPalette(hueShift);

    let flameTotal = 0;
    for (const env of flameEnv) flameTotal += env;

    // Dynamic aftermovie camera auto-exposure (dips briefly on huge pyro/blinder blasts)
    const peakBright = flameTotal * 0.25 + blinderLevel * 0.85 + dropPulse * 0.6;
    const wantExp = 1.0 / (1.0 + 0.18 * Math.min(4.5, peakBright));
    eyeExposure += (wantExp - eyeExposure) * (1 - Math.exp(-dt / (wantExp < eyeExposure ? 0.06 : 0.42)));

    const set = (f: Field, values: ArrayLike<number>, i = 0) => U.set(values, AT[f] + i * 4);
    for (let i = 0; i < 4; i++) U.copyWithin(AT.old + i * 4, AT.cam + i * 4, AT.cam + i * 4 + 4);
    tick = (tick + 1) % 4096;

    set('res', [W, H, aspect, tick]);
    set('rres', [rw, rh, 1 / rw, 1 / rh]);
    const j = (tick % 12) + 1;
    set('jit', [((halton(j, 2) - 0.5) * 2) / rw, ((halton(j, 3) - 0.5) * 2) / rh, histOk ? 1 : 0, time % 1000]);
    set('cam', [...pos, foc]);
    set('camR', [...R, 0]);
    set('camU', [...Up, 0]);
    set('camF', [...F, 0]);
    set('colA', [...pal.primary, s.exposure * eyeExposure * (anticlimax > 0 ? 0.52 : 1.0)]);
    set('colB', [...pal.secondary, 0.12 + 0.06 * kickPulse + 0.06 * dropPulse]);
    set('dawn', [...hueRotate([1, 0.36, 0.11], hueShift), 0]);
    set('colL', [...pal.laser, 0.14 + 0.28 * blinderLevel + 0.22 * dropPulse]);
    set('fx', [flash, 0.035, 0.58 + 0.25 * subLevel + 0.20 * calmFactor, 1 - clamp(cutFade)]);
    set('mood', [energy, kickPulse, snarePulse, hatPulse]);
    set('show', [calmFactor, buildFactor, dropPulse, blinderLevel]);
    set('phase', [ledPhase, hazePhase, sinceKick, sheet]);
    set('lens', [dot(sub(s.focus, pos), F), s.aperture, ledMode, subLevel]);

    // 3-Zone LED Wall irradiance (drives PBR steel, stage haze)
    const irrBase = (0.35 + 1.15 * kickPulse + 0.45 * energy) * (1.0 - 0.45 * calmFactor);
    const lIrr = mix3(pal.primary, pal.secondary, clamp(spec[4] * 0.8));
    const cIrr = mix3(pal.primary, [1, 0.96, 0.92], clamp(kickPulse * 0.55 + dropPulse * 0.3));
    const rIrr = mix3(pal.secondary, pal.primary, clamp(spec[18] * 0.8));
    set('ledIrr', [lIrr[0] * irrBase, lIrr[1] * irrBase, lIrr[2] * irrBase, 1], 0);
    set('ledIrr', [cIrr[0] * irrBase * 1.25, cIrr[1] * irrBase * 1.25, cIrr[2] * irrBase * 1.25, 1], 1);
    set('ledIrr', [rIrr[0] * irrBase, rIrr[1] * irrBase, rIrr[2] * irrBase, 1], 2);

    // A tower keeps its own light throughout the chase, even when every tower fires.
    for (let i = 0; i < FLAME_X.length; i++) {
      const f = stage.flames[i], env = flameEnv[i];
      const flick = 0.85 + 0.3 * Math.sin(time * 38 + i * 7.3);
      const ly = f.pos[1] + f.height * 0.42 * env;
      set('lp', [f.pos[0], ly, f.pos[2] + 0.6, env * 11.5 * flick], i);
      set('lcol', [1.0, 0.36, 0.05, 10.0], i);
    }
    for (let i = 0; i < 2; i++) {
      const fw = fwLights[i];
      if (fw) {
        set('lp', [...fw.pos, fw.power], FLAME_X.length + i);
        set('lcol', [...fw.col, 32.0], FLAME_X.length + i);
      } else {
        set('lp', [0, 0, 0, 0], FLAME_X.length + i);
        set('lcol', [0, 0, 0, 32], FLAME_X.length + i);
      }
    }

    // 12 Volumetric Moving-Head Beam Cones
    for (let i = 0; i < BEAMS; i++) {
      const h = stage.heads[i];
      if (!h) {
        set('bPos', [0, 0, 0, 0], i);
        set('bDir', [0, 1, 0, 0.99], i);
        continue;
      }
      // During calm breakdowns, outer sky-trackers sweep gently and breathe with the melody
      const isCalmTracker = h.group === 0 || h.group === 3 || h.group === 4;
      const beamInt = calmFactor > 0.5
        ? (isCalmTracker ? (0.85 + 2.8 * energy + 0.65 * kickPulse) : 0.0)
        : (0.48 + 0.85 * energy + 0.65 * kickPulse + 1.1 * snarePulse) * (anticlimax > 0 ? 0.25 : 1.0);

      let dir: V3;
      if (calmFactor > 0.5) {
        const sw = Math.sin(beamPhase * 0.28 + h.group * 1.7) * 0.38;
        dir = norm([h.side * (0.18 + sw), 0.88, 0.25]);
      } else if (buildFactor > 0.25) {
        // Build-up converges all beams toward the cathedral zenith
        const target: V3 = [0, 42, 16];
        dir = norm(sub(target, h.pos));
      } else {
        const yaw = h.side * (0.28 + 0.45 * Math.sin(beamPhase * 0.65 + h.group * 0.85));
        const pitch = 0.28 + 0.49 * Math.cos(beamPhase * 0.48 + h.group * 1.1) + (midCentroid - 0.5) * 0.25;
        dir = norm([Math.sin(yaw), Math.sin(pitch), Math.cos(yaw)]);
      }
      set('bPos', [...h.pos, beamInt], i);
      set('bDir', [...dir, calmFactor > 0.5 ? 0.027 : 0.037], i);
    }

    set('spec', spec);
    set('wave', wave);

    return { pal, flameTotal };
  }

  // --- Main render frame ----------------------------------------------------------------------
  return app.instance({
    camera: views,
    resize,

    frame({ audio, settings, dt, time }) {
      if (time > 1.2) adaptQuality(dt, time);
      if (!gbuf) return;

      const sens = clamp(settings.sensitivity, 0.1, 3);
      const speed = clamp(settings.speed, 0.1, 3);
      readAudio(audio, sens, speed, dt, settings.hueShift);
      const { pal, flameTotal } = writeUniforms(time, dt, settings.scale, settings.hueShift);
      const plumeCount = buildEmissives(pal, flameTotal);
      ubo.upload();

      // Upload per-frame dynamic instanced streak & plume buffers
      if (streakCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, streakBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, streakData, 0, streakCount * STREAK_FLOATS);
      }
      if (plumeCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, plumeBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, plumeData, 0, plumeCount * PLUME_FLOATS);
      }

      // 1. LED Wall Generative VJ Pass + Mipmap Generation
      passes.draw(ledTarget, prog.led, [noiseT]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, ledT);
      gl.generateMipmap(gl.TEXTURE_2D);

      // Mirroring the stage about y=0 reverses the winding in the offscreen buffer.
      gl.clearColor(0, 0, 0, 0);
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.CULL_FACE);
      gl.bindVertexArray(stageVao);
      gl.activeTexture(gl.TEXTURE0 + NOISE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, noiseT);
      for (const reflected of [true, false]) {
        const target = reflected ? mirrorT : gbuf;
        const program = reflected ? prog.mirror : prog.geom;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        gl.viewport(0, 0, target.w, target.h);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.frontFace(reflected ? gl.CCW : gl.CW);
        passes.use(program);
        gl.uniform1f(program.loc('mirrorY'), reflected ? -1 : 1);
        for (const part of SHOTS[shotIdx].parts) {
          if (reflected && part === 'ground') continue;
          const r = stage.ranges[part];
          gl.drawElements(gl.TRIANGLES, r.count, gl.UNSIGNED_INT, r.offset * 4);
        }
      }
      gl.disable(gl.CULL_FACE);

      gl.bindVertexArray(null);
      gl.disable(gl.DEPTH_TEST);

      // 3. Deferred PBR Lighting + Night Sky/Clouds + Wet Reflections + Volumetric Beams
      passes.draw(litT, prog.light, [gbuf.g0, gbuf.g1, gbuf.depth, ledT, noiseT, mirrorT.tex]);

      // 4. Temporal Antialiasing (Halton jitter + depth reprojection)
      curHist = 1 - curHist;
      const pic = hist[curHist];
      passes.draw(pic, prog.taa, [litT.tex, hist[1 - curHist].tex]);
      histOk = true;

      // 5. Optional Shallow DOF on Close-Up Shots (`deck`, `pit`)
      if (SHOTS[shotIdx].aperture > 0) {
        passes.draw(halfT, prog.half, [pic.tex]);
        passes.draw(softT, prog.dof, [halfT.tex]);
      }

      // 6. Full-Res Depth-Tested HDR Emissives (Lasers, Fireworks, Blinders, Flames, CO2)
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, gbuf.depth);
      gl.activeTexture(gl.TEXTURE0 + NOISE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, noiseT);

      passes.use(prog.streak);
      gl.uniform2f(prog.streak.loc('uInvSize'), 1 / emitT.w, 1 / emitT.h);
      passes.drawInstanced(emitT, prog.streak, streakVao, 6, streakCount, { clear: true, additive: true });

      if (plumeCount > 0) {
        passes.use(prog.plume);
        gl.uniform2f(prog.plume.loc('uInvSize'), 1 / emitT.w, 1 / emitT.h);
        passes.drawInstanced(emitT, prog.plume, plumeVao, 6, plumeCount, { clear: false, additive: true });
      }
      // Unbind gbuf.depth from DEPTH_UNIT so next frame's G-buffer pass has zero feedback hazard
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);

      // 7. 5-Level Bloom Pyramid + 2-Pass Anamorphic Horizontal Lens Flare
      passes.draw(downs[0], prog.first, [pic.tex, emitT.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) {
        passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      }
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[2].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);

      // 8. Final Film Finish to Canvas
      passes.draw(null, prog.final, [pic.tex, softT.tex, emitT.tex, ups[0].tex, flares[1].tex]);
    },

    dispose() {
      freeTargets();
      gl.deleteFramebuffer(ledFbo);
      gl.deleteTexture(ledT);
      gl.deleteTexture(noiseT);
      gl.deleteBuffer(stagePosBuf);
      gl.deleteBuffer(stageNrmBuf);
      gl.deleteBuffer(stageIdxBuf);
      gl.deleteBuffer(streakBuf);
      gl.deleteBuffer(plumeBuf);
    },
  });
};

export default DefqonMainstage;

export const options = [
  choice('look', 'Lasers', LASER_LOOKS),
  choice('palette', 'Colors', PALETTES.map(x => x.name)),
  choice('state', 'Moment', [['calm', 'Calm'], ['build', 'Build-up'], ['drop', 'Drop']], { help: 'Auto follows the music.' }),
  toggle('pyro', 'Always fire'),
];
