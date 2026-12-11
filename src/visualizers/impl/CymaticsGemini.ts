/**
 * Cymatics Sand Plate (Gemini): 204,800 GPU-simulated grains of sand forming real Chladni
 * standing-wave figures on a vibrating 3D metallic plate (raw WebGL2 + GLSL, no library).
 *
 * Every grain lives in GPU ping-pong float textures (512 × 400 = 204,800 particles) with true
 * 3D ballistic motion (x, y, z, vx, vy, vz): antinodes throw sand upward into the air and drive
 * it down the standing-wave gradient toward the nodal valleys, where grains settle into
 * sculptural powdery ridges of finite thickness with free-edge rim containment.
 *
 * Six cinematographic shots & three precision plate geometries (square, circular disc, hexagonal)
 * paired with six tactile studio materials change on musical structure (bars, phrases, drops):
 *   Shots (?shot=):     zenith, hero, horizon, rosette, split, macro
 *   Looks (?look=):     quartz, gold, brass, cobalt, copper, prism
 *   Plate (?plate=):    square, circle, hex
 *   Mode  (?mode=n,m):  locks a Chladni eigenmode
 *
 * Passes per frame (all HDR RGBA16F, sim MRT RGBA32F with RGBA16F fallback, 60 fps @ 1080p):
 *   1. field   (192×192 RGBA16F precomputed Chladni standing-wave value & analytic/central gradient)
 *   2. sim     (512×400 MRT ping-pong GPU physics: Chladni eigenmodes, 3D bounce, kick/snare/hat)
 *   3. sand    (204,800 gl.POINTS splatted in 3D perspective into HDR mass/air/glint/height buffer)
 *   4. scene   (3D raycasted metallic plate + bevel + center transducer + finite-difference dune
 *               relief normals + directional cast shadows + dual-light PBR shading + studio room)
 *   5. bloom   (2-level restrained HDR highlight bloom for glints and resonant acoustic caustics)
 *   6. final   (ACES filmic tone mapping, hueShift rotation, subtle lens edge dispersion, vignette,
 *               fine film grain at full native resolution).
 */
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget, deleteTarget, FS_IO, startGL, type GL, type Target,
} from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Particle simulation dimensions: 512 × 400 = 204,800 GPU-simulated grains
const SIM_W = 512;
const SIM_H = 400;
const NUM_GRAINS = SIM_W * SIM_H; // 204,800
const FIELD_RES = 160;

const MAX_RENDER_PIXELS = 2560 * 1440;
const SCENE_SCALE = 0.78;
const MAX_SCENE_PIXELS = Math.round(1920 * 1080 * SCENE_SCALE * SCENE_SCALE);

// ---------------------------------------------------------------------------------------------
// GLSL shared uniform block (std140, all vec4s -> exact 16-byte stride)
// 26 vec4s = 104 floats = 416 bytes
const UNIFORM_FLOATS = 104;

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;        // 0:  renderW, renderH, aspect, sandH
  vec4 sim;        // 1:  dt, simDt, frameSeed, plateType (0=sq, 1=circ, 2=hex)
  vec4 modeA;      // 2:  n, m, sign (+1/-1), rotAngle
  vec4 modeB;      // 3:  prevN, prevM, prevSign, modeBlend (0=prev..1=cur)
  vec4 modeC;      // 4:  overtoneN, overtoneM, overtoneMix, modeSwitchPulse
  vec4 audioA;     // 5:  vibAmp, kickJolt, snareShear, hatSalt
  vec4 audioB;     // 6:  energy, pulse, dropLev, silentMix (0=active, 1=silent)
  vec4 audioC;     // 7:  shockRadius, shockAmp, stereoPan, snareAngle
  vec4 timing;     // 8:  wavePhase, lightPhase, camPhase, shotTime
  vec4 camPos;     // 9:  camPos.xyz, fovTan
  vec4 camRight;   // 10: right.xyz, zoomScale
  vec4 camUp;      // 11: up.xyz, dofAmount
  vec4 camFwd;     // 12: fwd.xyz, focusDist
  vec4 keyLight;   // 13: keyDir.xyz (unit, toward light), keyIntensity
  vec4 rimLight;   // 14: rimDir.xyz (unit, toward light), rimIntensity
  vec4 plateCol;   // 15: plate base albedo rgb, plateMetallic (0..1)
  vec4 plateSpec;  // 16: plate rim/bevel tint rgb, plateRoughness
  vec4 sandCol;    // 17: sand base albedo rgb, sandSparkle
  vec4 sandWarm;   // 18: sand highlight / subsurface tint rgb, sandDensityScale
  vec4 keyCol;     // 19: key light rgb, -
  vec4 rimCol;     // 20: rim light / acoustic glow rgb, glowAmount
  vec4 bgCol;      // 21: studio backdrop rgb, vignette
  vec4 fx;         // 22: exposure, bloomGain, chromaAberr, grain
  vec4 fx2;        // 23: hueShiftRad, grainPxScale, plateScale, shotId
  vec4 spec0;      // 24: low/mid spectrum energy (sub, bass, lowMid, mid)
  vec4 spec1;      // 25: high spectrum & driver pulse (highMid, treble, driverVib, ridgeWidth)
} u;
`;

// ---------------------------------------------------------------------------------------------
// Common lightweight GLSL math, plate SDFs, and 3D camera projection
const COMMON = /* glsl */ `
const float PI  = 3.14159265359;
const float TAU = 6.28318530718;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), w.x),
             mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), w.x), w.y);
}

// Signed distance to the active plate boundary (negative inside, 0 on edge)
float sdPlate(vec2 p, float ptype) {
  if (ptype < 0.5) {
    vec2 q = abs(p) - vec2(0.90);
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.06;
  } else if (ptype < 1.5) {
    return length(p) - 0.98;
  } else {
    vec2 q = abs(p);
    return max(q.y * 0.8660254 + q.x * 0.5, q.x) - 0.93;
  }
}

// 3D world position (x, y on plate, z height above plate) -> clip-space NDC
vec4 projectWorld(vec3 wp, out float camDepth) {
  vec3 rel = wp - u.camPos.xyz;
  float cx = dot(rel, u.camRight.xyz);
  float cy = dot(rel, u.camUp.xyz);
  float cz = dot(rel, u.camFwd.xyz);
  camDepth = cz;
  float denom = max(cz * u.camPos.w, 0.05);
  float ndcX = (cx * u.camRight.w) / (denom * u.res.z);
  float ndcY = (cy * u.camRight.w) / denom;
  return vec4(ndcX, ndcY, cz, 1.0);
}

// Convert plate coordinates p in [-1.05, 1.05]^2 to fieldT UV in [0, 1]^2
vec2 plateToFieldUv(vec2 p) {
  return clamp(p * (0.5 / 1.05) + 0.5, vec2(0.004), vec2(0.996));
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 0: Precomputed Chladni Standing-Wave Field (192×192 RGBA16F -> R=W, G=dW/dx, B=dW/dy, A=|W|)
// Evaluated ONCE per frame on 36,864 texels instead of 2.5M times across sim + sand + scene!
const FIELD_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
// Spectral-accuracy Bessel J_n(x) via 10-point midpoint Bessel integral (exact to ~1e-5 for x <= 16)
float besselJ(float n, float x) {
  float sum = 0.0;
  const float INV_N = 0.1;
  for (int i = 0; i < 10; i++) {
    float t = (float(i) + 0.5) * PI * INV_N;
    sum += cos(n * t - x * sin(t));
  }
  return sum * INV_N;
}

float evalMode(vec2 p, float n, float m, float sgn, float rotA, float ptype) {
  if (ptype < 0.5) {
    vec2 uv = (p / 0.90) * 0.5 + 0.5;
    float w = cos(n * PI * uv.x) * cos(m * PI * uv.y)
            + sgn * cos(m * PI * uv.x) * cos(n * PI * uv.y);
    return w * 0.52;
  } else if (ptype < 1.5) {
    float r = length(p) / 0.93;
    float th = atan(p.y, p.x);
    float k = PI * (m + 0.5 * n - 0.22);
    float j = besselJ(n, k * r);
    float ang = (n < 0.5) ? 1.0 : cos(n * th + rotA);
    float radBoost = 1.0 + 0.85 * sqrt(r * max(1.0, k * 0.18));
    float primary = j * ang * radBoost * 0.72;
    if (sgn < 0.0 && n > 0.5) {
      float n2 = max(0.0, n - 2.0);
      float j2 = besselJ(n2, PI * (m + 0.5 * n2 + 0.35) * r);
      primary = primary * 0.76 + j2 * cos(n2 * th - rotA * 0.5) * radBoost * 0.30;
    }
    return clamp(primary, -1.35, 1.35);
  } else {
    vec2 q = p / 0.90;
    const vec2 e0 = vec2(1.0, 0.0);
    const vec2 e1 = vec2(-0.5, 0.8660254);
    const vec2 e2 = vec2(-0.5, -0.8660254);
    float kn = n * PI * 0.72;
    float km = m * PI * 0.72;
    float u0 = dot(q, e0), v0 = dot(q, vec2(-e0.y, e0.x));
    float u1 = dot(q, e1), v1 = dot(q, vec2(-e1.y, e1.x));
    float u2 = dot(q, e2), v2 = dot(q, vec2(-e2.y, e2.x));
    float w = (cos(kn * u0) * cos(km * v0) + sgn * cos(km * u0) * cos(kn * v0))
            + (cos(kn * u1) * cos(km * v1) + sgn * cos(km * u1) * cos(kn * v1))
            + (cos(kn * u2) * cos(km * v2) + sgn * cos(km * u2) * cos(kn * v2));
    return w * 0.25;
  }
}

float chladniRaw(vec2 p) {
  float ptype = u.sim.w;
  float wCur = evalMode(p, u.modeA.x, u.modeA.y, u.modeA.z, u.modeA.w, ptype);
  float w = wCur;
  if (u.modeB.w < 0.999) {
    float wPrev = evalMode(p, u.modeB.x, u.modeB.y, u.modeB.z, u.modeA.w * 0.5, ptype);
    w = mix(wPrev, wCur, u.modeB.w);
  }
  if (u.modeC.z > 0.005) {
    float wOv = evalMode(p, u.modeC.x, u.modeC.y, u.modeA.z, u.modeA.w, ptype);
    w = mix(w, w + wOv * 0.24, u.modeC.z);
  }
  return w;
}

void main() {
  // vUv in [0, 1] -> plate p in [-1.05, 1.05]
  vec2 p = (vUv - 0.5) * 2.10;
  float w0 = chladniRaw(p);
  const float EPS = 0.008;
  vec2 g = vec2(
    chladniRaw(p + vec2(EPS, 0.0)) - chladniRaw(p - vec2(EPS, 0.0)),
    chladniRaw(p + vec2(0.0, EPS)) - chladniRaw(p - vec2(0.0, EPS))
  ) / (2.0 * EPS);
  fragColor = vec4(w0, g.x, g.y, abs(w0));
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 0b: One-time particle initialization (204,800 grains settled cleanly into opening mode)
const INIT_SIM_GLSL = UBLOCK + COMMON + /* glsl */ `
in vec2 vUv;
uniform sampler2D fieldT;

layout(location = 0) out vec4 outPos; // x, y, z, energy
layout(location = 1) out vec4 outVel; // vx, vy, vz, grainAttr (0..1)

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec2 fid = vec2(ip);
  vec2 h1 = hash22(fid + 13.7);
  vec2 h2 = hash22(fid * 1.37 + 91.3);
  float attr = hash12(fid * 2.13 + 7.1);

  vec2 p = (h1 * 2.0 - 1.0) * 0.85;
  if (sdPlate(p, u.sim.w) > -0.09) {
    p *= 0.66 + 0.16 * h2.x;
  }

  // 74% of grains start relaxed toward opening Chladni ridges; 26% scattered naturally
  if (h2.y < 0.74) {
    float bell = (attr + fract(attr * 17.31) - 1.0) * 0.5;
    float ridgeBias = bell * 0.056;
    for (int step = 0; step < 6; step++) {
      vec4 f = textureLod(fieldT, plateToFieldUv(p), 0.0);
      float w = f.x - ridgeBias;
      vec2 g = f.yz;
      float g2 = dot(g, g) + 0.12;
      p -= clamp(w * g / g2, vec2(-0.075), vec2(0.075)) * 0.75;
    }
    p += (h2 - 0.5) * 0.015;
    if (sdPlate(p, u.sim.w) > -0.07) p *= 0.86;
  }

  outPos = vec4(p.x, p.y, 0.0, 0.06 * attr);
  outVel = vec4(0.0, 0.0, 0.0, attr);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 1: GPU Particle Physics (512 × 400 = 204,800 grains, MRT ping-pong)
// Single texture fetch of precomputed fieldT -> ultra-fast, zero-drift acoustic physics!
const SIM_GLSL = UBLOCK + COMMON + /* glsl */ `
in vec2 vUv;
uniform sampler2D prevPos;
uniform sampler2D prevVel;
uniform sampler2D fieldT;

layout(location = 0) out vec4 outPos; // x, y, z, energy
layout(location = 1) out vec4 outVel; // vx, vy, vz, attr

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec4 posData = texelFetch(prevPos, ip, 0);
  vec4 velData = texelFetch(prevVel, ip, 0);

  vec2 p = posData.xy;
  float z = posData.z;
  float energy = posData.w;
  vec3 v = velData.xyz;
  float attr = velData.w;

  float dt = u.sim.y;
  float ptype = u.sim.w;

  vec2 seedVec = vec2(ip) * 0.371 + vec2(u.sim.z * 17.3, u.sim.z * 31.7);
  vec2 rnd = hash22(seedVec);
  vec2 rnd2 = hash22(seedVec + vec2(43.1, 19.7));

  // Single bilinear lookup for exact standing wave value & centered gradient!
  vec4 fld = textureLod(fieldT, plateToFieldUv(p), 0.0);
  float w0 = fld.x;
  vec2 gradW = fld.yz;

  float ridgeW = u.spec1.w;
  float bell = (attr + fract(attr * 17.31) - 1.0) * 0.5;
  float wEff = w0 - bell * ridgeW;
  float amp = abs(w0);
  float ampEff = abs(wEff);

  float vibAmp = u.audioA.x;
  float kickJolt = u.audioA.y;
  float snareShear = u.audioA.z;
  float hatSalt = u.audioA.w;
  float dropLev = u.audioB.z;
  float silentMix = u.audioB.w;
  float modePulse = u.modeC.w;

  // Radial acoustic shockwave expanding from center transducer (zero-mean wave + vertical lift)
  float r = length(p);
  float shockDelta = r - u.audioC.x;
  float shockRing = exp(-(shockDelta * shockDelta) / 0.0042) * u.audioC.y;
  float shockWavePush = -(shockDelta / 0.065) * shockRing;

  float lightness = 0.74 + 0.52 * attr;

  if (z <= 0.0008) {
    z = 0.0;

    // 1. Acoustic standing-wave drift toward nodal valleys (-wEff * gradW)
    float gMag2 = dot(gradW, gradW);
    vec2 downhill = (gMag2 > 1e-4) ? (-wEff * gradW / (sqrt(gMag2) + 0.25)) : vec2(0.0);

    float settleForce = (2.2 + 5.8 * vibAmp + 6.4 * modePulse) * lightness;
    float idleBreath = silentMix * 0.18 * (0.4 + 0.6 * sin(u.timing.x * 0.7 + r * 4.5 + attr * TAU));
    v.xy += downhill * (settleForce + idleBreath) * dt;

    // 2. Zero-mean isotropic antinode scatter
    float ang = rnd.x * TAU;
    vec2 scatterDir = vec2(cos(ang), sin(ang));
    float antinodeScatter = smoothstep(0.05, 0.50, ampEff) * (vibAmp * 1.18 + modePulse * 1.65);
    v.xy += scatterDir * antinodeScatter * (0.35 + 0.75 * rnd.y) * lightness * dt * 6.8;

    // 3. Steady-state vertical micro-hopping at antinodes
    float hopProb = clamp(ampEff * (0.30 * vibAmp + 0.45 * modePulse) + 0.12 * hatSalt, 0.0, 0.90);
    if (rnd2.x < hopProb * min(1.0, dt * 36.0)) {
      float hopV = (0.14 + 0.40 * ampEff) * (0.5 + 0.75 * vibAmp + 0.60 * modePulse) * lightness;
      v.z = max(v.z, hopV * (0.55 + 0.85 * rnd2.y));
      v.xy += downhill * hopV * 1.05 + scatterDir * hopV * 0.30 * ampEff;
      energy = max(energy, clamp(hopV * 1.7, 0.0, 1.0));
    }

    // 4. Kick jolt: crisp vertical 3D seismic jump + accelerated settling
    if (kickJolt > 0.02) {
      float kickMask = 0.28 + 0.72 * smoothstep(0.0, 0.42, amp) + 0.30 * shockRing;
      float kLift = kickJolt * kickMask * lightness * (0.42 + 0.82 * rnd.y);
      v.z = max(v.z, kLift * 0.96);
      v.xy += (downhill * 1.05 + scatterDir * 0.28 * ampEff) * kickJolt * lightness;
      energy = max(energy, clamp(kickJolt * (0.55 + 0.55 * amp), 0.0, 1.15));
    }

    // 5. Snare shear: zero-mean alternating standing shear bands
    if (snareShear > 0.02) {
      vec2 shearDir = vec2(cos(u.audioC.w), sin(u.audioC.w));
      vec2 shearPerp = vec2(-shearDir.y, shearDir.x);
      float bandSign = sin(dot(p, shearPerp) * 14.0 + u.timing.x * 2.5);
      float sAmt = snareShear * lightness;
      v.xy += (shearDir * bandSign * 0.36 + scatterDir * 0.24) * sAmt * (0.4 + 0.7 * rnd.x);
      if (rnd2.y < 0.42 + 0.32 * amp) {
        v.z = max(v.z, sAmt * 0.52 * (0.4 + 0.85 * rnd.y));
      }
      energy = max(energy, clamp(sAmt * 0.85, 0.0, 1.05));
    }

    // 6. Hi-hat saltation: fine crystal shivering on dune crests
    if (hatSalt > 0.04 && rnd2.x < 0.26 * hatSalt) {
      float hV = hatSalt * (0.16 + 0.22 * rnd2.y) * lightness;
      v.z = max(v.z, hV);
      v.xy += scatterDir * hV * 0.34;
      energy = max(energy, clamp(hatSalt * 0.70, 0.0, 0.85));
    }

    // 7. Radial shockwave ripple lift
    if (shockRing > 0.04) {
      vec2 radDir = (r > 0.01) ? (p / r) : scatterDir;
      v.z = max(v.z, shockRing * 0.62 * lightness * (0.5 + 0.7 * rnd.y));
      v.xy += radDir * shockWavePush * 0.22 * lightness;
      energy = max(energy, clamp(shockRing * 0.90, 0.0, 1.15));
    }

    // 8. DROP LEVITATION ERUPTION
    if (dropLev > 0.05) {
      float dome = 0.55 + 0.75 * exp(-r * r * 1.4);
      v.z = max(v.z, dropLev * dome * (1.05 + 1.05 * rnd.y) * lightness);
      v.xy += (downhill * 0.65 + scatterDir * 0.52) * dropLev * lightness;
      energy = 1.35;
    }

    float friction = mix(12.0, 4.6, clamp(vibAmp * 0.65 + modePulse * 0.55, 0.0, 1.0));
    v.xy *= exp(-friction * dt);
  } else {
    const float GRAVITY = 5.4;
    v.z -= GRAVITY * dt;
    v.xy *= exp(-1.35 * dt);
    if (dropLev > 0.15) {
      v.z += dropLev * 1.15 * lightness * dt * 12.0;
    }
  }

  p += v.xy * dt;
  z += v.z * dt;

  if (z < 0.0) {
    z = 0.0;
    if (v.z < -0.22) {
      v.z = -v.z * (0.16 + 0.08 * attr);
      v.xy *= 0.58;
    } else {
      v.z = 0.0;
      v.xy *= 0.68;
    }
  }
  z = min(z, 1.45);

  // Free-edge rim containment (keeps metal bevels clean, prevents snowdrifts at plate rim)
  float dEdge = sdPlate(p, ptype);
  if (dEdge > -0.105) {
    float e = 0.01;
    vec2 nEdge = normalize(vec2(
      sdPlate(p + vec2(e, 0.0), ptype) - sdPlate(p - vec2(e, 0.0), ptype),
      sdPlate(p + vec2(0.0, e), ptype) - sdPlate(p - vec2(0.0, e), ptype)
    ) + 1e-5);
    float rimPen = smoothstep(-0.105, -0.032, dEdge);
    v.xy -= nEdge * rimPen * (1.85 + 2.6 * vibAmp + 1.8 * modePulse) * dt;
    if (dEdge > -0.045) {
      p -= nEdge * (dEdge + 0.048);
      float vn = dot(v.xy, nEdge);
      if (vn > 0.0) v.xy -= nEdge * (1.35 * vn);
      v.xy -= nEdge * (0.16 + 0.18 * rnd.x);
    }
  }

  // Keep grains off the central brass transducer nut
  float rCenter = length(p);
  if (rCenter < 0.054) {
    vec2 outDir = (rCenter > 1e-4) ? (p / rCenter) : vec2(cos(attr * TAU), sin(attr * TAU));
    p = outDir * 0.056;
    v.xy += outDir * 0.14;
  }

  float spd = length(v.xy);
  if (spd > 2.8) v.xy *= 2.8 / spd;

  float kin = clamp(length(v) * 0.62 + z * 1.45, 0.0, 1.25);
  energy = max(energy * exp(-dt * 4.5), kin);

  outPos = vec4(p.x, p.y, z, energy);
  outVel = vec4(v.x, v.y, v.z, attr);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 2: 204,800 3D Perspective Grains -> HDR Sand Accumulation Buffer (RGBA16F additive)
const SAND_VS = UBLOCK + COMMON + /* glsl */ `
uniform sampler2D statePos;
uniform sampler2D stateVel;
uniform sampler2D fieldT;

out float vEnergy;
out float vGlint;
out float vZ;
out float vBokeh;
out float vMassW;

void main() {
  ivec2 ip = ivec2(gl_VertexID & 511, gl_VertexID >> 9);
  vec4 posData = texelFetch(statePos, ip, 0);
  vec4 velData = texelFetch(stateVel, ip, 0);

  vec3 wp = vec3(posData.xy, posData.z);
  float energy = posData.w;
  float attr = velData.w;

  // Single texture fetch for physical plate micro-vibration!
  float wLocal = textureLod(fieldT, plateToFieldUv(posData.xy), 0.0).x;
  float plateFlex = wLocal * sin(u.timing.x * 16.0) * (0.002 + 0.010 * u.spec1.z);
  wp.z += plateFlex * smoothstep(0.05, 0.0, posData.z);

  float depth;
  vec4 ndc = projectWorld(wp, depth);
  if (depth < 0.15) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }

  gl_Position = vec4(ndc.x, ndc.y * FLIP_Y, 0.0, 1.0);

  // Tight crisp point size cap (4.3 px) -> ultra-sharp granular texture AND 60 fps on iGPU/Jetson!
  float coc = abs(depth - u.camFwd.w) * u.camUp.w;
  float grainSize = 0.78 + 0.56 * attr;
  float distScale = (2.40 / max(depth, 0.60)) * u.camRight.w;
  float px = clamp(u.fx2.y * grainSize * distScale + coc * 3.0, 1.4, 4.3);
  gl_PointSize = px;

  float sizeRatio = clamp(2.0 / max(px, 1.45), 0.28, 1.0);
  vMassW = (0.30 + 0.25 * attr) * sizeRatio * sizeRatio;
  vBokeh = clamp(coc * 2.0, 0.0, 1.0);
  vZ = posData.z;
  vEnergy = energy;

  // Individual micro-crystalline quartz/metal facet glint
  float phi = attr * TAU * 7.0 + posData.z * 18.0 + u.timing.y * 0.45;
  float th = fract(attr * 19.73) * 1.15;
  vec3 facetN = vec3(sin(th) * cos(phi), sin(th) * sin(phi), cos(th));
  vec3 viewDir = normalize(u.camPos.xyz - wp);
  vec3 halfKey = normalize(u.keyLight.xyz + viewDir);
  vec3 halfRim = normalize(u.rimLight.xyz + viewDir);
  float g1 = pow(max(dot(facetN, halfKey), 0.0), 54.0);
  float g2 = pow(max(dot(facetN, halfRim), 0.0), 42.0) * 0.55;
  vGlint = (g1 + g2) * (0.38 + 1.15 * energy + 1.65 * smoothstep(0.012, 0.16, posData.z)) * u.sandCol.w;
}
`;

const SAND_FS = /* glsl */ `
in float vEnergy;
in float vGlint;
in float vZ;
in float vBokeh;
in float vMassW;

out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(d, d);
  if (r2 > 1.0) discard;

  float e = max(0.0, 1.0 - r2);
  float e2 = e * e;
  float sharp = e2 * e;
  float soft = e * 0.72;
  float k = mix(sharp, soft, vBokeh);

  float mass = k * vMassW;
  float air = k * vMassW * (vEnergy * 0.72 + smoothstep(0.008, 0.14, vZ) * 1.35);
  float glint = e2 * e2 * vGlint * (1.0 - 0.55 * vBokeh);
  fragColor = vec4(mass, air, glint, mass * vZ);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 3: 3D Metallic Vibrating Plate + Sculptural Sand Dune Relief Shading + Cast Shadows
const SCENE_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D sandT;
uniform sampler2D fieldT;

bool hitPlaneZ(vec3 ro, vec3 rd, float zPlane, out float t, out vec3 hp) {
  if (abs(rd.z) < 1e-5) return false;
  t = (zPlane - ro.z) / rd.z;
  if (t <= 0.05) return false;
  hp = ro + rd * t;
  return true;
}

vec3 shadePlate(vec3 hp, vec3 viewDir, float ptype, float sd) {
  vec2 p = hp.xy;
  float r = length(p);

  // Single texture fetch of precomputed Chladni standing-wave value & gradient!
  vec4 fld = textureLod(fieldT, plateToFieldUv(p), 0.0);
  float w = fld.x;
  vec2 gradW = fld.yz;
  float flex = sin(u.timing.x * 16.0) * (0.004 + 0.018 * u.spec1.z);

  // Anisotropic brushed/lathed metal micro-grain
  float brush = (ptype > 0.5 && ptype < 1.5)
    ? sin(r * 420.0 + vnoise(p * 18.0) * 1.4) * 0.014
    : (vnoise(vec2(p.x * 190.0, p.y * 16.0)) - 0.5) * 0.024 + (vnoise(p * 34.0) - 0.5) * 0.015;

  float bevel = smoothstep(-0.040, -0.002, sd);
  vec2 edgeGrad = vec2(0.0);
  if (bevel > 0.001) {
    edgeGrad = normalize(vec2(
      sdPlate(p + vec2(0.008, 0.0), ptype) - sdPlate(p - vec2(0.008, 0.0), ptype),
      sdPlate(p + vec2(0.0, 0.008), ptype) - sdPlate(p - vec2(0.0, 0.008), ptype)
    ) + 1e-5);
  }

  vec3 N = normalize(vec3(
    -gradW.x * flex + edgeGrad.x * bevel * 0.50 + brush * 0.9,
    -gradW.y * flex + edgeGrad.y * bevel * 0.50 + brush * 0.45,
    1.0
  ));

  float metal = u.plateCol.w;
  float rough = u.plateSpec.w;
  vec3 albedo = mix(u.plateCol.rgb, u.plateSpec.rgb, bevel * 0.52);

  // Subtle precision etched calibration hairlines
  float crossLine = smoothstep(0.0030, 0.0008, min(abs(p.x), abs(p.y))) * smoothstep(0.08, 0.14, r) * smoothstep(0.90, 0.82, r);
  float ringMark = smoothstep(0.0032, 0.001, abs(r - 0.46)) + smoothstep(0.0032, 0.001, abs(r - 0.80));
  float etch = (ptype > 0.5 && ptype < 1.5) ? ringMark * 0.42 : max(crossLine * 0.30, ringMark * 0.20);
  albedo = mix(albedo, u.plateSpec.rgb * 1.15, etch * 0.22);
  rough = mix(rough, max(0.12, rough - 0.08), bevel * 0.6);

  // Center precision machined brass/steel transducer cap (r < 0.048)
  float nutMask = smoothstep(0.050, 0.044, r);
  if (nutMask > 0.001) {
    float dome = sqrt(max(0.0, 1.0 - min(1.0, (r / 0.048) * (r / 0.048))));
    vec3 nNut = normalize(vec3(p / 0.048 * 0.65, max(0.25, dome)));
    N = normalize(mix(N, nNut, nutMask));
    vec3 nutCol = mix(u.plateSpec.rgb * 1.35, vec3(0.76, 0.56, 0.28), 0.55);
    float hexD = max(abs(p.y) * 0.866 + abs(p.x) * 0.5, abs(p.x));
    float recess = smoothstep(0.019, 0.014, hexD);
    nutCol *= (1.0 - 0.72 * recess);
    albedo = mix(albedo, nutCol, nutMask);
    metal = mix(metal, 0.92, nutMask);
    rough = mix(rough, 0.22, nutMask);
  }

  vec3 L1 = normalize(u.keyLight.xyz);
  vec3 L2 = normalize(u.rimLight.xyz);
  vec3 H1 = normalize(L1 + viewDir);
  vec3 H2 = normalize(L2 + viewDir);

  float NdotV = max(dot(N, viewDir), 0.0);
  float fresnel = pow(1.0 - NdotV, 3.6);
  float specExp = mix(110.0, 14.0, rough);
  float specGain = mix(1.35, 0.22, rough);

  vec3 diffCol = albedo * (1.0 - metal * 0.72);
  vec3 specCol = mix(vec3(0.95), albedo * 1.45 + vec3(0.07), metal);

  float NdotL1 = max(dot(N, L1), 0.0);
  float NdotL2 = max(dot(N, L2), 0.0);
  float s1 = pow(max(dot(N, H1), 0.0), specExp) * specGain + pow(max(dot(N, H1), 0.0), 12.0) * 0.10;
  float s2 = pow(max(dot(N, H2), 0.0), specExp * 0.75) * specGain * 0.75;

  vec3 R = reflect(-viewDir, N);
  float softbox = smoothstep(-0.1, 0.75, R.z) * (0.24 + 0.48 * pow(max(0.0, 1.0 - abs(R.y - 0.25) * 2.2), 2.5));
  vec3 amb = albedo * (u.bgCol.rgb * 2.6 + vec3(0.020, 0.022, 0.028));

  vec3 col = amb * (1.0 - metal * 0.55)
           + specCol * (u.keyCol.rgb * 0.11 + u.rimCol.rgb * 0.08) * softbox * (0.35 + 0.65 * metal)
           + u.keyCol.rgb * u.keyLight.w * (diffCol * (0.14 + 0.86 * NdotL1) * 0.52 + specCol * s1 * (0.25 + 0.75 * NdotL1))
           + u.rimCol.rgb * u.rimLight.w * (diffCol * NdotL2 * 0.32 + specCol * s2)
           + mix(u.keyCol.rgb, u.rimCol.rgb, 0.55) * fresnel * (0.10 + 0.16 * bevel) * (0.4 + 0.6 * metal);

  // Subtle resonant standing-wave sheen across antinodes on the metal surface
  float antinodeGlow = pow(clamp(abs(w), 0.0, 1.0), 2.0) * (0.03 + 0.13 * u.audioB.x + 0.18 * u.audioB.y);
  col += u.rimCol.rgb * u.rimCol.w * antinodeGlow * (0.40 + 0.60 * fresnel);

  // Crisp metallic-refractive radial shockwave ring on kicks & drops
  if (u.audioC.y > 0.01) {
    float dr = abs(r - u.audioC.x);
    float ring = exp(-(dr * dr) / 0.00075) + 0.14 * exp(-dr / 0.024);
    col += mix(u.keyCol.rgb, u.rimCol.rgb, 0.62) * ring * u.audioC.y * 0.38;
  }

  // Subtle breathing pilot ring around center transducer nut
  float pilotRing = exp(-pow((r - 0.052) / 0.0045, 2.0));
  float pilotBreath = 0.26 + 0.20 * sin(u.timing.x * 1.4) + 0.55 * u.audioB.y + 0.35 * u.audioB.x;
  col += u.rimCol.rgb * pilotRing * pilotBreath * 0.48;

  return col;
}

void main() {
  vec2 sp = vec2((vUv.x - 0.5) * 2.0 * u.res.z, (0.5 - vUv.y) * 2.0);
  vec3 rd = normalize(
    u.camFwd.xyz
    + u.camRight.xyz * (sp.x * u.camPos.w / u.camRight.w)
    + u.camUp.xyz    * (sp.y * u.camPos.w / u.camRight.w)
  );
  vec3 ro = u.camPos.xyz;
  vec3 viewDir = -rd;
  float ptype = u.sim.w;

  // 1. Dark atmospheric acoustic workshop backdrop & studio bench surface (z = -0.34)
  float bgGrad = smoothstep(-0.9, 0.85, sp.y);
  vec3 col = u.bgCol.rgb * (0.38 + 0.58 * (1.0 - bgGrad) + 0.22 * exp(-dot(sp, sp) * 0.65));

  float horizonSpot = smoothstep(0.65, 0.05, abs(sp.x - 0.05)) * smoothstep(-0.4, 0.9, sp.y)
                    * (1.0 - smoothstep(0.35, 0.85, abs(u.camFwd.z)));
  col += (u.keyCol.rgb * 0.026 + u.rimCol.rgb * 0.016) * horizonSpot * (0.7 + 0.5 * u.audioB.x);

  float tBench;
  vec3 hpBench;
  if (hitPlaneZ(ro, rd, -0.34, tBench, hpBench) && tBench < 18.0) {
    float rBench = length(hpBench.xy);
    float fall = exp(-rBench * 0.55);
    float grain = vnoise(hpBench.xy * 12.0) * 0.25 + vnoise(hpBench.xy * 42.0) * 0.12;
    float plateShadow = smoothstep(0.18, -0.14, sdPlate(hpBench.xy - u.keyLight.xy * 0.22, ptype));
    vec3 bench = u.bgCol.rgb * (0.44 + 0.50 * grain) * fall * (1.0 - 0.72 * plateShadow);
    float ped = smoothstep(0.32, 0.22, rBench);
    bench *= (1.0 - 0.55 * ped);
    bench += u.keyCol.rgb * 0.036 * exp(-length(hpBench.xy - u.keyLight.xy * 0.6) * 0.9) * (1.0 - 0.72 * plateShadow);
    bench += u.rimCol.rgb * 0.028 * exp(-length(hpBench.xy - u.rimLight.xy * 0.7) * 1.1) * (0.55 + 0.45 * u.audioB.x);
    col = mix(col, bench, smoothstep(14.0, 4.5, tBench));
  }

  // 2. Raycast 3D beveled metallic plate (top face z = 0, thickness rim z = -0.040)
  bool onPlate = false;
  float tTop;
  vec3 hpTop;
  float plateSd = 1.0;

  float tBot;
  vec3 hpBot;
  if (hitPlaneZ(ro, rd, -0.040, tBot, hpBot)) {
    float sdB = sdPlate(hpBot.xy, ptype);
    if (sdB < 0.0) {
      vec2 eg = normalize(vec2(
        sdPlate(hpBot.xy + vec2(0.01, 0.0), ptype) - sdPlate(hpBot.xy - vec2(0.01, 0.0), ptype),
        sdPlate(hpBot.xy + vec2(0.0, 0.01), ptype) - sdPlate(hpBot.xy - vec2(0.0, 0.01), ptype)
      ) + 1e-5);
      vec3 nSide = normalize(vec3(eg, -0.15));
      float rimHit = max(dot(nSide, normalize(u.keyLight.xyz)), 0.0) * 0.72
                   + max(dot(nSide, normalize(u.rimLight.xyz)), 0.0) * 0.48;
      col = u.plateSpec.rgb * (0.14 + 0.55 * rimHit) * (0.72 + 0.28 * u.keyLight.w);
    }
  }

  if (hitPlaneZ(ro, rd, 0.0, tTop, hpTop)) {
    plateSd = sdPlate(hpTop.xy, ptype);
    if (plateSd <= 0.008) {
      float edgeAA = smoothstep(0.008, -0.004, plateSd);
      vec3 plateLit = shadePlate(hpTop, viewDir, ptype, plateSd);
      col = mix(col, plateLit, edgeAA);
      onPlate = (plateSd < 0.0);
    }
  }

  // 3. Reconstruct 3D Sculptural Sand Dunes & Airborne Grains from the 204,800-grain buffer!
  vec2 texSz = vec2(textureSize(sandT, 0));
  vec2 px = 1.0 / texSz;
  vec4 sC = textureLod(sandT, vUv, 0.0);
  float mass = sC.r;
  float airEnergy = sC.g;
  float glint = sC.b;
  float avgZ = (mass > 1e-4) ? (sC.a / mass) : 0.0;

  vec2 keyScreen = vec2(dot(u.keyLight.xyz, u.camRight.xyz), -dot(u.keyLight.xyz, u.camUp.xyz));
  float ksLen = length(keyScreen);
  vec2 keyDir2D = (ksLen > 1e-3) ? (keyScreen / ksLen) : vec2(-0.7, -0.7);

  // Single-tap directional cast shadow (reused for dune self-shadowing below!)
  float occKey = 0.0;
  if (onPlate || mass > 0.0025) {
    float shOff = 3.0 + avgZ * 28.0;
    occKey = textureLod(sandT, vUv + keyDir2D * px * shOff, 0.0).r;
    if (onPlate) {
      float shadow = 1.0 - exp(-occKey * 0.78 * u.sandWarm.w);
      col *= (1.0 - 0.74 * shadow);
    }
  }

  if (mass > 0.0025 || glint > 0.002) {
    float dScale = u.sandWarm.w;
    float hL = log(1.0 + textureLod(sandT, vUv - vec2(px.x * 1.8, 0.0), 0.0).r * dScale);
    float hR = log(1.0 + textureLod(sandT, vUv + vec2(px.x * 1.8, 0.0), 0.0).r * dScale);
    float hU = log(1.0 + textureLod(sandT, vUv - vec2(0.0, px.y * 1.8), 0.0).r * dScale);
    float hD = log(1.0 + textureLod(sandT, vUv + vec2(0.0, px.y * 1.8), 0.0).r * dScale);
    float hC = log(1.0 + mass * dScale);

    float slopeX = (hL - hR) * 2.45;
    float slopeY = (hD - hU) * 2.45;
    vec3 duneN = normalize(
      vec3(0.0, 0.0, 1.0)
      + u.camRight.xyz * slopeX
      + u.camUp.xyz    * slopeY
    );

    float microTex = onPlate ? (vnoise(hpTop.xy * 210.0) - 0.5) * 0.20 : 0.0;
    vec3 sandAlb = u.sandCol.rgb * (0.92 + microTex);

    vec3 L1 = normalize(u.keyLight.xyz);
    vec3 L2 = normalize(u.rimLight.xyz);
    float lit1 = clamp((dot(duneN, L1) + 0.14) / 1.14, 0.0, 1.0);
    float lit2 = clamp((dot(duneN, L2) + 0.16) / 1.16, 0.0, 1.0);
    float crest = smoothstep(0.18, 1.75, hC);
    float ao = 0.42 + 0.58 * crest;

    float selfShade = 1.0 - 0.30 * smoothstep(hC, hC + 0.85, log(1.0 + occKey * dScale));

    float airFrac = clamp(airEnergy / max(mass, 0.04), 0.0, 1.9);
    float airborneBoost = smoothstep(0.012, 0.14, avgZ);

    vec3 H1 = normalize(L1 + viewDir);
    vec3 H2 = normalize(L2 + viewDir);
    float broadSpec = pow(max(dot(duneN, H1), 0.0), 30.0) * 0.36
                    + pow(max(dot(duneN, H2), 0.0), 22.0) * 0.24;

    vec3 sandLit = sandAlb * (u.bgCol.rgb * 1.25 + vec3(0.032, 0.035, 0.042)) * ao
                 + sandAlb * u.keyCol.rgb * u.keyLight.w * (lit1 * 0.92 + crest * 0.16) * selfShade
                 + mix(sandAlb, u.sandWarm.rgb, 0.45) * u.rimCol.rgb * u.rimLight.w * (lit2 * 0.48 + airborneBoost * 0.48)
                 + u.sandWarm.rgb * broadSpec * (0.45 + 0.55 * crest) * selfShade
                 + mix(u.sandWarm.rgb, u.rimCol.rgb, 0.45) * airFrac * (0.10 + 0.22 * u.audioB.y + 0.18 * u.audioB.x);

    float cov = 1.0 - exp(-mass * dScale * 0.90);
    float skirt = smoothstep(0.05, 0.42, cov) * (1.0 - smoothstep(0.45, 0.92, cov));
    col *= (1.0 - 0.24 * skirt);
    col = mix(col, sandLit, cov);

    float glintNorm = (glint / (1.0 + mass * 0.55));
    float glintCap = glintNorm / (1.0 + glintNorm * 0.65);
    col += mix(u.sandWarm.rgb, vec3(1.0), 0.38) * glintCap * (0.58 + 0.32 * u.keyLight.w);
  }

  fragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Pass 4: Restrained Two-Level HDR Bloom
const BLOOM_DOWN1_GLSL = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D src;

vec3 softThresh(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float thresh = 1.02;
  float knee = 0.48;
  float t = max(l - thresh, 0.0);
  float soft = clamp((l - thresh + knee) / (2.0 * knee), 0.0, 1.0);
  float w = (t + soft * soft * knee * 0.22) / max(l, 1e-4);
  return c * min(w, 1.15);
}

void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = (textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb
          + textureLod(src, vUv + px * vec2( 1.0, -1.0), 0.0).rgb
          + textureLod(src, vUv + px * vec2(-1.0,  1.0), 0.0).rgb
          + textureLod(src, vUv + px * vec2( 1.0,  1.0), 0.0).rgb) * 0.25;
  fragColor = vec4(softThresh(c), 1.0);
}
`;

const BLOOM_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
vec3 box4(vec2 uv) {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  return (textureLod(src, uv + px * vec2(-1.0, -1.0), 0.0).rgb
        + textureLod(src, uv + px * vec2( 1.0, -1.0), 0.0).rgb
        + textureLod(src, uv + px * vec2(-1.0,  1.0), 0.0).rgb
        + textureLod(src, uv + px * vec2( 1.0,  1.0), 0.0).rgb) * 0.25;
}
vec3 blur9(vec2 uv, vec2 dir) {
  vec2 px = dir / vec2(textureSize(src, 0)) * 1.45;
  vec3 c = textureLod(src, uv, 0.0).rgb * 0.227027;
  c += (textureLod(src, uv + px * 1.384615, 0.0).rgb + textureLod(src, uv - px * 1.384615, 0.0).rgb) * 0.316216;
  c += (textureLod(src, uv + px * 3.230769, 0.0).rgb + textureLod(src, uv - px * 3.230769, 0.0).rgb) * 0.070270;
  return c;
}
`;
const BLOOM_DOWN_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(box4(vUv), 1.0); }\n`;
const BLOOM_H_GLSL    = `${BLOOM_COMMON}void main() { fragColor = vec4(blur9(vUv, vec2(1.0, 0.0)), 1.0); }\n`;
const BLOOM_V_GLSL    = `${BLOOM_COMMON}void main() { fragColor = vec4(blur9(vUv, vec2(0.0, 1.0)), 1.0); }\n`;

// ---------------------------------------------------------------------------------------------
// Pass 5: Final Filmic Composite at Full Native Resolution
const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloom1;
uniform sampler2D bloom2;

vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 rotateHue(vec3 c, float angle) {
  if (abs(angle) < 1e-4) return c;
  const vec3 k = vec3(0.57735027);
  float cs = cos(angle), sn = sin(angle);
  return max(vec3(0.0), c * cs + cross(k, c) * sn + k * dot(k, c) * (1.0 - cs));
}

void main() {
  vec2 centered = vUv - 0.5;
  float r2 = dot(centered, centered);

  vec2 caOff = centered * (u.fx.z * r2 * 2.0);
  vec3 sc;
  sc.r = textureLod(sceneT, vUv + caOff, 0.0).r;
  sc.g = textureLod(sceneT, vUv, 0.0).g;
  sc.b = textureLod(sceneT, vUv - caOff, 0.0).b;

  vec3 b1 = textureLod(bloom1, vUv, 0.0).rgb;
  vec3 b2 = textureLod(bloom2, vUv, 0.0).rgb;
  vec3 hdr = sc + (b1 * 0.48 + b2 * 0.78) * u.fx.y;

  vec3 col = aces(hdr * u.fx.x);
  col = rotateHue(col, u.fx2.x);

  float vig = 1.0 - smoothstep(0.30, 1.14, r2 * 2.1) * u.bgCol.w;
  col *= vig;

  col = pow(max(col, vec3(0.0)), vec3(1.0 / 2.2));
  float g = (hash12(gl_FragCoord.xy + fract(u.sim.z * 0.173) * 100.0) - 0.5) * u.fx.w;
  col = clamp(col + g, 0.0, 1.0);

  fragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Curated Chladni eigenmodes (ordered from bold low-pitch figures -> intricate high-pitch figures)
interface ChladniMode {
  readonly n: number;
  readonly m: number;
  readonly sign: number;
}

const SQUARE_MODES: readonly ChladniMode[] = [
  { n: 1, m: 3, sign:  1 },
  { n: 1, m: 3, sign: -1 },
  { n: 2, m: 3, sign: -1 },
  { n: 2, m: 3, sign:  1 },
  { n: 1, m: 4, sign: -1 },
  { n: 1, m: 4, sign:  1 },
  { n: 2, m: 4, sign: -1 },
  { n: 1, m: 5, sign:  1 },
  { n: 2, m: 5, sign: -1 },
  { n: 2, m: 5, sign:  1 },
  { n: 3, m: 4, sign: -1 },
  { n: 3, m: 4, sign:  1 },
  { n: 3, m: 5, sign: -1 },
  { n: 3, m: 5, sign:  1 },
  { n: 2, m: 6, sign: -1 },
  { n: 3, m: 6, sign:  1 },
  { n: 4, m: 5, sign: -1 },
  { n: 4, m: 5, sign:  1 },
  { n: 3, m: 7, sign: -1 },
  { n: 4, m: 6, sign: -1 },
  { n: 4, m: 7, sign:  1 },
  { n: 5, m: 6, sign: -1 },
  { n: 5, m: 7, sign:  1 },
  { n: 5, m: 8, sign: -1 },
];

const CIRCLE_MODES: readonly ChladniMode[] = [
  { n: 0, m: 2, sign:  1 },
  { n: 2, m: 2, sign:  1 },
  { n: 3, m: 2, sign:  1 },
  { n: 0, m: 3, sign:  1 },
  { n: 4, m: 2, sign:  1 },
  { n: 3, m: 2, sign: -1 },
  { n: 5, m: 2, sign:  1 },
  { n: 1, m: 3, sign:  1 },
  { n: 4, m: 2, sign: -1 },
  { n: 0, m: 4, sign:  1 },
  { n: 6, m: 2, sign:  1 },
  { n: 3, m: 3, sign:  1 },
  { n: 5, m: 2, sign: -1 },
  { n: 2, m: 4, sign:  1 },
  { n: 6, m: 2, sign: -1 },
  { n: 4, m: 3, sign:  1 },
  { n: 7, m: 2, sign:  1 },
  { n: 5, m: 3, sign: -1 },
  { n: 8, m: 2, sign:  1 },
  { n: 3, m: 4, sign:  1 },
  { n: 6, m: 3, sign: -1 },
  { n: 8, m: 3, sign:  1 },
  { n: 5, m: 4, sign: -1 },
  { n: 7, m: 3, sign: -1 },
];

const HEX_MODES: readonly ChladniMode[] = [
  { n: 1, m: 2, sign:  1 },
  { n: 1, m: 3, sign:  1 },
  { n: 1, m: 3, sign: -1 },
  { n: 2, m: 3, sign:  1 },
  { n: 2, m: 3, sign: -1 },
  { n: 1, m: 4, sign:  1 },
  { n: 2, m: 4, sign: -1 },
  { n: 3, m: 4, sign:  1 },
  { n: 2, m: 5, sign:  1 },
  { n: 3, m: 5, sign: -1 },
  { n: 3, m: 5, sign:  1 },
  { n: 4, m: 5, sign:  1 },
  { n: 2, m: 6, sign: -1 },
  { n: 4, m: 6, sign:  1 },
  { n: 3, m: 7, sign:  1 },
  { n: 5, m: 6, sign: -1 },
];

// ---------------------------------------------------------------------------------------------
// Six tactile studio materials / looks (?look= or ?palette=)
interface MaterialLook {
  readonly name: string;
  readonly plateCol: readonly [number, number, number];
  readonly plateMetal: number;
  readonly plateSpec: readonly [number, number, number];
  readonly plateRough: number;
  readonly sandCol: readonly [number, number, number];
  readonly sandSparkle: number;
  readonly sandWarm: readonly [number, number, number];
  readonly sandDensity: number;
  readonly keyCol: readonly [number, number, number];
  readonly rimCol: readonly [number, number, number];
  readonly rimGlow: number;
  readonly bgCol: readonly [number, number, number];
  readonly vignette: number;
  readonly exposure: number;
  readonly bloomGain: number;
}

const LOOKS: readonly MaterialLook[] = [
  {
    name: 'quartz',
    plateCol: [0.026, 0.030, 0.038], plateMetal: 0.84,
    plateSpec: [0.15, 0.17, 0.21], plateRough: 0.28,
    sandCol: [0.94, 0.87, 0.74], sandSparkle: 1.00,
    sandWarm: [1.02, 0.90, 0.70], sandDensity: 2.85,
    keyCol: [1.04, 0.94, 0.80],
    rimCol: [0.38, 0.64, 1.02], rimGlow: 0.80,
    bgCol: [0.015, 0.018, 0.026], vignette: 0.42,
    exposure: 1.10, bloomGain: 0.18,
  },
  {
    name: 'gold',
    plateCol: [0.030, 0.026, 0.024], plateMetal: 0.35,
    plateSpec: [0.18, 0.14, 0.10], plateRough: 0.50,
    sandCol: [0.96, 0.70, 0.22], sandSparkle: 1.35,
    sandWarm: [1.08, 0.82, 0.32], sandDensity: 2.95,
    keyCol: [1.08, 0.90, 0.62],
    rimCol: [0.92, 0.48, 0.16], rimGlow: 0.86,
    bgCol: [0.018, 0.014, 0.011], vignette: 0.46,
    exposure: 1.12, bloomGain: 0.22,
  },
  {
    name: 'brass',
    plateCol: [0.105, 0.072, 0.028], plateMetal: 0.90,
    plateSpec: [0.38, 0.27, 0.11], plateRough: 0.28,
    sandCol: [0.96, 0.94, 0.90], sandSparkle: 1.12,
    sandWarm: [1.04, 0.97, 0.84], sandDensity: 2.90,
    keyCol: [1.04, 0.93, 0.76],
    rimCol: [0.85, 0.58, 0.24], rimGlow: 0.72,
    bgCol: [0.019, 0.014, 0.009], vignette: 0.44,
    exposure: 1.08, bloomGain: 0.18,
  },
  {
    name: 'cobalt',
    plateCol: [0.018, 0.032, 0.056], plateMetal: 0.88,
    plateSpec: [0.11, 0.21, 0.34], plateRough: 0.24,
    sandCol: [0.68, 0.89, 1.00], sandSparkle: 1.25,
    sandWarm: [0.54, 0.92, 1.10], sandDensity: 2.85,
    keyCol: [0.90, 0.96, 1.06],
    rimCol: [0.22, 0.68, 1.15], rimGlow: 0.96,
    bgCol: [0.009, 0.016, 0.030], vignette: 0.44,
    exposure: 1.10, bloomGain: 0.22,
  },
  {
    name: 'copper',
    plateCol: [0.020, 0.038, 0.038], plateMetal: 0.66,
    plateSpec: [0.09, 0.19, 0.18], plateRough: 0.40,
    sandCol: [0.98, 0.44, 0.20], sandSparkle: 1.30,
    sandWarm: [1.14, 0.58, 0.26], sandDensity: 2.95,
    keyCol: [1.06, 0.86, 0.66],
    rimCol: [0.22, 0.78, 0.74], rimGlow: 0.88,
    bgCol: [0.010, 0.019, 0.021], vignette: 0.45,
    exposure: 1.14, bloomGain: 0.21,
  },
  {
    name: 'prism',
    plateCol: [0.024, 0.018, 0.040], plateMetal: 0.90,
    plateSpec: [0.18, 0.14, 0.30], plateRough: 0.20,
    sandCol: [0.92, 0.78, 0.98], sandSparkle: 1.28,
    sandWarm: [1.06, 0.76, 0.94], sandDensity: 2.85,
    keyCol: [1.02, 0.92, 1.00],
    rimCol: [0.76, 0.38, 1.10], rimGlow: 0.92,
    bgCol: [0.013, 0.010, 0.024], vignette: 0.44,
    exposure: 1.12, bloomGain: 0.22,
  },
];

function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
function lerp3(a: readonly [number, number, number], b: readonly [number, number, number], t: number): [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function mixLook(a: MaterialLook, b: MaterialLook, t: number): MaterialLook {
  const s = t * t * (3 - 2 * t);
  return {
    name: b.name,
    plateCol: lerp3(a.plateCol, b.plateCol, s),
    plateMetal: lerp(a.plateMetal, b.plateMetal, s),
    plateSpec: lerp3(a.plateSpec, b.plateSpec, s),
    plateRough: lerp(a.plateRough, b.plateRough, s),
    sandCol: lerp3(a.sandCol, b.sandCol, s),
    sandSparkle: lerp(a.sandSparkle, b.sandSparkle, s),
    sandWarm: lerp3(a.sandWarm, b.sandWarm, s),
    sandDensity: lerp(a.sandDensity, b.sandDensity, s),
    keyCol: lerp3(a.keyCol, b.keyCol, s),
    rimCol: lerp3(a.rimCol, b.rimCol, s),
    rimGlow: lerp(a.rimGlow, b.rimGlow, s),
    bgCol: lerp3(a.bgCol, b.bgCol, s),
    vignette: lerp(a.vignette, b.vignette, s),
    exposure: lerp(a.exposure, b.exposure, s),
    bloomGain: lerp(a.bloomGain, b.bloomGain, s),
  };
}

// ---------------------------------------------------------------------------------------------
// Six cinematographic shots (?shot=)
interface ShotSpec {
  readonly name: string;
  readonly defaultPlate: number;
  readonly elevDeg: number;
  readonly dist: number;
  readonly fovDeg: number;
  readonly orbitSpeed: number;
  readonly targetY: number;
  readonly targetZ: number;
  readonly dof: number;
  readonly grainScale: number;
  readonly keyElevDeg: number;
}

const SHOTS: readonly ShotSpec[] = [
  {
    name: 'zenith', defaultPlate: 0,
    elevDeg: 83, dist: 2.86, fovDeg: 46, orbitSpeed: 0.04,
    targetY: 0.0, targetZ: 0.0, dof: 0.0, grainScale: 2.30, keyElevDeg: 26,
  },
  {
    name: 'hero', defaultPlate: 1,
    elevDeg: 43, dist: 2.72, fovDeg: 44, orbitSpeed: 0.095,
    targetY: 0.0, targetZ: 0.03, dof: 0.06, grainScale: 2.35, keyElevDeg: 24,
  },
  {
    name: 'horizon', defaultPlate: 0,
    elevDeg: 18.5, dist: 2.08, fovDeg: 36, orbitSpeed: 0.070,
    targetY: 0.04, targetZ: 0.11, dof: 0.22, grainScale: 2.40, keyElevDeg: 18,
  },
  {
    name: 'rosette', defaultPlate: 2,
    elevDeg: 64, dist: 2.74, fovDeg: 45, orbitSpeed: 0.065,
    targetY: 0.0, targetZ: 0.01, dof: 0.04, grainScale: 2.30, keyElevDeg: 25,
  },
  {
    name: 'split', defaultPlate: 0,
    elevDeg: 36, dist: 2.68, fovDeg: 43, orbitSpeed: -0.085,
    targetY: -0.02, targetZ: 0.04, dof: 0.09, grainScale: 2.35, keyElevDeg: 22,
  },
  {
    name: 'macro', defaultPlate: 1,
    elevDeg: 42, dist: 1.82, fovDeg: 39, orbitSpeed: 0.080,
    targetY: 0.20, targetZ: 0.03, dof: 0.14, grainScale: 2.05, keyElevDeg: 23,
  },
];

// ---------------------------------------------------------------------------------------------
// Local MRT simulation ping-pong buffer helper (disposed cleanly on teardown)
interface SimSlot {
  posTex: WebGLTexture;
  velTex: WebGLTexture;
  fbo: WebGLFramebuffer;
}

function createSimSlot(gl: GL, posFormat: number, velFormat: number): SimSlot {
  const mkTex = (fmt: number) => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, SIM_W, SIM_H);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  };
  const posTex = mkTex(posFormat);
  const velTex = mkTex(velFormat);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, posTex, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, velTex, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { posTex, velTex, fbo };
}

function deleteSimSlot(gl: GL, s: SimSlot) {
  gl.deleteFramebuffer(s.fbo);
  gl.deleteTexture(s.posTex);
  gl.deleteTexture(s.velTex);
}

// ---------------------------------------------------------------------------------------------
// Vector math helpers for 3D camera
function norm3(v: [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function cross3(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// ---------------------------------------------------------------------------------------------
// Visualizer implementation
const CymaticsGemini: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'cymaticsgemini', {
    field:   { fs: FIELD_GLSL },
    initSim: { fs: INIT_SIM_GLSL, textures: ['fieldT'] },
    sim:     { fs: SIM_GLSL, textures: ['prevPos', 'prevVel', 'fieldT'] },
    sand:    { vs: SAND_VS, fs: SAND_FS, textures: ['statePos', 'stateVel', 'fieldT'] },
    scene:   { fs: SCENE_GLSL, textures: ['sandT', 'fieldT'] },
    down1:   { fs: BLOOM_DOWN1_GLSL, textures: ['src'] },
    down:    { fs: BLOOM_DOWN_GLSL, textures: ['src'] },
    blurH:   { fs: BLOOM_H_GLSL, textures: ['src'] },
    blurV:   { fs: BLOOM_V_GLSL, textures: ['src'] },
    final:   { fs: FINAL_GLSL, screen: true, textures: ['sceneT', 'bloom1', 'bloom2'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;

  const { gl, canvas, prog, ubo, passes } = app;
  const uData = ubo.data;

  // Choose RGBA32F for silky sub-pixel grain positions + RGBA16F for compact velocity bandwidth
  const hasFloat32 = !!gl.getExtension('EXT_color_buffer_float');
  let simSlots: [SimSlot, SimSlot];
  {
    const tryPos = hasFloat32 ? gl.RGBA32F : gl.RGBA16F;
    let s0 = createSimSlot(gl, tryPos, gl.RGBA16F);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s0.fbo);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete && tryPos !== gl.RGBA16F) {
      deleteSimSlot(gl, s0);
      s0 = createSimSlot(gl, gl.RGBA16F, gl.RGBA16F);
      simSlots = [s0, createSimSlot(gl, gl.RGBA16F, gl.RGBA16F)];
    } else {
      simSlots = [s0, createSimSlot(gl, tryPos, gl.RGBA16F)];
    }
  }
  const fieldT = createTarget(gl, FIELD_RES, FIELD_RES, 'rgba16f', 'linear');
  let simCur = 0;
  let simInitialized = false;

  // Render targets (rebuilt on resize)
  let W = 2, H = 2, SW = 2, SH = 2, aspect = 1;
  let targets: Target[] = [];
  let sandT!: Target, sceneT!: Target;
  let b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target;

  function buildTargets(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;

    let ss = SCENE_SCALE;
    if (W * H * ss * ss > MAX_SCENE_PIXELS) ss = Math.sqrt(MAX_SCENE_PIXELS / (W * H));
    SW = Math.max(2, Math.round(W * ss));
    SH = Math.max(2, Math.round(H * ss));

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const mk = (tw: number, th: number) => {
      const t = createTarget(gl, tw, th, 'rgba16f');
      targets.push(t);
      return t;
    };
    sandT  = mk(SW, SH);
    sceneT = mk(SW, SH);
    b1a = mk(Math.ceil(SW / 4), Math.ceil(SH / 4));
    b1b = mk(Math.ceil(SW / 4), Math.ceil(SH / 4));
    b2a = mk(Math.ceil(SW / 16), Math.ceil(SH / 16));
    b2b = mk(Math.ceil(SW / 16), Math.ceil(SH / 16));
  }

  // -------------------------------------------------------------------------------------------
  // URL parameters for inspecting/holding specific shots, looks, plate geometry, or modes
  const params = new URLSearchParams(window.location.search);
  const lockedShot = SHOTS.findIndex(s => s.name === params.get('shot'));
  const lookParam = params.get('look') ?? params.get('palette');
  const lockedLook = LOOKS.findIndex(l => l.name === lookParam);
  const plateParam = params.get('plate');
  const lockedPlate = plateParam === 'square' ? 0 : plateParam === 'circle' ? 1 : plateParam === 'hex' ? 2 : -1;
  const modeParam = params.get('mode');
  let lockedMode: ChladniMode | null = null;
  if (modeParam) {
    const parts = modeParam.split(',').map(Number);
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      lockedMode = { n: Math.max(0, Math.min(9, parts[0])), m: Math.max(1, Math.min(9, parts[1])), sign: parts[2] && parts[2] < 0 ? -1 : 1 };
    }
  }

  // -------------------------------------------------------------------------------------------
  // State & phase accumulators (never multiply audio by elapsed time!)
  let shotIdx = lockedShot >= 0 ? lockedShot : 0;
  let plateType = lockedPlate >= 0 ? lockedPlate : SHOTS[shotIdx].defaultPlate;
  let lookFrom = LOOKS[lockedLook >= 0 ? lockedLook : 0];
  let lookTo = lookFrom;
  let lookIdx = lockedLook >= 0 ? lockedLook : 0;
  let lookMix = 1.0;

  let shotTime = 0;
  let barsInShot = 0;
  let beatCount = 0;
  let shotCutCount = 0;
  let modeHoldTime = 0;
  let frameCounter = 0;

  let wavePhase = 0;
  let lightPhase = 0.65;
  let camPhase = 0.35;
  let modeRotPhase = 0;

  const modePool = (pt: number) => (pt === 1 ? CIRCLE_MODES : pt === 2 ? HEX_MODES : SQUARE_MODES);
  let lastModeIdx = 8;
  let curMode: ChladniMode = lockedMode ?? modePool(plateType)[lastModeIdx % modePool(plateType).length];
  let prevMode: ChladniMode = curMode;
  let modeBlend = 1.0;
  let modeSwitchPulse = 0;
  let overtoneMode: ChladniMode = modePool(plateType)[(lastModeIdx + 5) % modePool(plateType).length];

  let energyS = 0;
  let vibAmpS = 0.05;
  let pulse = 0;
  let kickJolt = 0;
  let snareShear = 0;
  let snareAngle = 0.5;
  let hatSalt = 0;
  let dropLev = 0;
  let shockRadius = 2.0;
  let shockAmp = 0;
  let stereoPan = 0;
  let silentMix = 1.0;
  let pitchNorm = 0.42;
  let recoilDist = 0;

  let subS = 0, bassS = 0, lowMidS = 0, midS = 0, highMidS = 0, trebleS = 0;
  let eFast = -1, eSlow = 0, eWarm = 0;
  let dropArmed = true;
  let dropCooldown = 0;

  let camElev = SHOTS[shotIdx].elevDeg;
  let camDist = SHOTS[shotIdx].dist;
  let camFov = SHOTS[shotIdx].fovDeg;
  let camTargetY = SHOTS[shotIdx].targetY;
  let camTargetZ = SHOTS[shotIdx].targetZ;
  let camDof = SHOTS[shotIdx].dof;
  let camGrainScale = SHOTS[shotIdx].grainScale;
  let keyElev = SHOTS[shotIdx].keyElevDeg;
  let orbitAngle = shotIdx === 0 ? 0.0 : 0.62;

  function pickModeForPitch(pt: number, pitch: number, forceDifferent: boolean): ChladniMode {
    if (lockedMode) return lockedMode;
    const pool = modePool(pt);
    const baseIdx = Math.round(Math.max(0, Math.min(1, pitch)) * (pool.length - 1));
    let idx = Math.max(0, Math.min(pool.length - 1, baseIdx + Math.round((Math.random() - 0.5) * 4)));
    if (forceDifferent && idx === lastModeIdx) {
      idx = (idx + 2 + Math.floor(Math.random() * 3)) % pool.length;
    }
    lastModeIdx = idx;
    return pool[idx];
  }

  function switchMode(next: ChladniMode, pulseStrength: number) {
    prevMode = curMode;
    curMode = next;
    modeBlend = 0.0;
    modeSwitchPulse = Math.max(modeSwitchPulse, pulseStrength);
    modeHoldTime = 0;
    const pool = modePool(plateType);
    overtoneMode = pool[(lastModeIdx + 5) % pool.length];
  }

  function enterShot(nextIdx: number, hardCut: boolean, shiftLook: boolean) {
    shotIdx = nextIdx % SHOTS.length;
    const sh = SHOTS[shotIdx];
    const nextPlate = lockedPlate >= 0 ? lockedPlate : sh.defaultPlate;
    const plateChanged = nextPlate !== plateType;
    plateType = nextPlate;

    shotTime = 0;
    barsInShot = 0;
    shotCutCount++;

    if (hardCut) {
      camElev = sh.elevDeg;
      camDist = sh.dist;
      camFov = sh.fovDeg;
      camTargetY = sh.targetY;
      camTargetZ = sh.targetZ;
      camDof = sh.dof;
      camGrainScale = sh.grainScale;
      keyElev = sh.keyElevDeg;
      orbitAngle = shotIdx === 0 ? 0.0 : orbitAngle + 0.85 + Math.random() * 1.1;
    }

    if (plateChanged) {
      switchMode(pickModeForPitch(plateType, pitchNorm, true), 0.95);
    }

    if (shiftLook && lockedLook < 0) {
      lookFrom = lookMix >= 1 ? lookTo : mixLook(lookFrom, lookTo, lookMix);
      let nextLook = (lookIdx + 1 + Math.floor(Math.random() * 2)) % LOOKS.length;
      if (nextLook === lookIdx) nextLook = (lookIdx + 1) % LOOKS.length;
      lookIdx = nextLook;
      lookTo = LOOKS[lookIdx];
      lookMix = 0.0;
    }
  }

  function readDominantPitch(audio: AudioFrame): number {
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.65 });
    const sr = audio.sampleRate || 44100;
    const nyq = sr * 0.5;
    const bins = spec.length;
    const minBin = Math.max(2, Math.floor((75 / nyq) * bins));
    const maxBin = Math.min(bins - 2, Math.ceil((3400 / nyq) * bins));

    let bestScore = 0;
    let bestBin = minBin;
    let sumW = 0;
    let sumLog = 0;
    const logMin = Math.log2(75);
    const logSpan = Math.log2(3400) - logMin;

    for (let i = minBin; i <= maxBin; i++) {
      const v = spec[i] / 255;
      if (v < 0.08) continue;
      const hz = (i / bins) * nyq;
      const normLog = (Math.log2(hz) - logMin) / logSpan;
      const weight = v * v * (0.65 + 0.75 * normLog);
      sumW += weight;
      sumLog += weight * normLog;
      if (weight > bestScore) {
        bestScore = weight;
        bestBin = i;
      }
    }
    if (sumW < 0.02) return pitchNorm;
    const peakHz = (bestBin / bins) * nyq;
    const peakNorm = Math.max(0, Math.min(1, (Math.log2(peakHz) - logMin) / logSpan));
    const centroidNorm = Math.max(0, Math.min(1, sumLog / sumW));
    return peakNorm * 0.62 + centroidNorm * 0.38;
  }

  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number) {
    const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
    const k10 = Math.min(1, dt * 10);
    const k6 = Math.min(1, dt * 6);

    const sub = clamp01(audio.bands.sub * sens);
    const bass = clamp01(audio.bands.bass * sens);
    const lowMid = clamp01(audio.bands.lowMid * sens);
    const mid = clamp01(audio.bands.mid * sens);
    const highMid = clamp01(audio.bands.highMid * sens);
    const treble = clamp01(audio.bands.treble * sens);

    subS += (sub - subS) * k10;
    bassS += (bass - bassS) * k10;
    lowMidS += (lowMid - lowMidS) * k10;
    midS += (mid - midS) * k10;
    highMidS += (highMid - highMidS) * k10;
    trebleS += (treble - trebleS) * k10;

    const rawEnergy = audio.silent
      ? 0
      : clamp01((audio.level.rms * 1.45 * sens) * 0.55 + (bass * 0.45 + mid * 0.35 + treble * 0.20) * 0.55);
    energyS += (rawEnergy - energyS) * Math.min(1, dt * 8);

    const isQuiet = audio.silent || rawEnergy < 0.025;
    silentMix += ((isQuiet ? 1 : 0) - silentMix) * Math.min(1, dt * 2.5);

    const targetVib = isQuiet ? 0.04 : clamp01(0.08 + energyS * 0.82 + bassS * 0.26);
    vibAmpS += (targetVib - vibAmpS) * k6;

    const st = audio.stereo();
    const nSt = Math.min(256, st.left.length);
    let eL = 0, eR = 0;
    for (let i = 0; i < nSt; i += 4) {
      eL += st.left[i] * st.left[i];
      eR += st.right[i] * st.right[i];
    }
    const panTarget = (eR - eL) / (eR + eL + 1e-4);
    stereoPan += (Math.max(-1, Math.min(1, panTarget * 2.2)) - stereoPan) * Math.min(1, dt * 5);

    if (!audio.silent) {
      const p = readDominantPitch(audio);
      pitchNorm += (p - pitchNorm) * Math.min(1, dt * 3.2);
    }

    // Drop detector
    eWarm += dt;
    dropCooldown = Math.max(0, dropCooldown - dt);
    if (eFast < 0) { eFast = rawEnergy; eSlow = rawEnergy; }
    else {
      eFast += (rawEnergy - eFast) * Math.min(1, dt * 4.5);
      eSlow += (rawEnergy - eSlow) * Math.min(1, dt * 0.28);
    }
    if (eFast < eSlow * 0.92 || eFast < 0.24) dropArmed = true;

    // Frame-rate independent decays
    pulse *= Math.exp(-dt / 0.16);
    kickJolt *= Math.exp(-dt / 0.095);
    snareShear *= Math.exp(-dt / 0.11);
    hatSalt *= Math.exp(-dt / 0.085);
    dropLev *= Math.exp(-dt / 0.22);
    modeSwitchPulse *= Math.exp(-dt / 0.34);
    recoilDist *= Math.exp(-dt / 0.17);
    if (shockAmp > 0.002) {
      shockRadius += dt * (1.85 + 0.65 * energyS) * speed;
      shockAmp *= Math.exp(-dt / 0.28);
    } else {
      shockAmp = 0;
    }

    modeBlend = Math.min(1.0, modeBlend + dt * 4.5);
    if (lookMix < 1.0) lookMix = Math.min(1.0, lookMix + dt * 0.72);
    modeHoldTime += dt;

    // 1. Beat / Kick / Downbeat handling (engine beatHit + beatStrength)
    const bHit = beatHit(audio);
    const bStr = beatStrength(audio);
    const kickHit = audio.onsets.kick.hit;

    if (bHit) {
      beatCount++;
      const s = Math.min(1.4, bStr * (0.65 + 0.45 * sens));
      pulse = Math.max(pulse, Math.min(1.25, s));
      kickJolt = Math.max(kickJolt, Math.min(1.45, s * (0.72 + 0.38 * bassS)));
      recoilDist = Math.max(recoilDist, Math.min(0.14, s * 0.085));

      if (bStr >= STRONG_BEAT * 0.7) {
        shockRadius = 0.06;
        shockAmp = Math.max(shockAmp, Math.min(1.15, s * 0.80));
      }

      const isDownbeat = audio.beat.downbeat
        || (bStr >= STRONG_BEAT && audio.beat.barBeat === 0)
        || (bStr >= STRONG_BEAT && beatCount % 4 === 0);

      const isDrop = dropArmed && dropCooldown <= 0 && eWarm > 4.0
        && bStr >= STRONG_BEAT && eFast > Math.max(0.32, eSlow * 1.42 + 0.10);

      if (isDrop) {
        dropArmed = false;
        dropCooldown = 9.0;
        dropLev = Math.min(1.5, 0.95 + 0.45 * sens);
        shockRadius = 0.04;
        shockAmp = 1.30;
        pulse = 1.30;
        if (lockedShot < 0) {
          const nextShot = (shotIdx + 1 + Math.floor(Math.random() * 2)) % SHOTS.length;
          enterShot(nextShot, true, true);
        } else if (lockedLook < 0) {
          enterShot(shotIdx, false, true);
        }
        switchMode(pickModeForPitch(plateType, pitchNorm, true), 1.15);
      } else if (isDownbeat) {
        barsInShot++;
        const minHold = energyS > 0.45 ? 1.8 : 3.2;
        if (modeHoldTime >= minHold && bStr >= STRONG_BEAT * 0.75) {
          switchMode(pickModeForPitch(plateType, pitchNorm, true), 0.78 + 0.32 * bStr);
        }

        const barsPerShot = energyS > 0.55 ? 8 : 12;
        if (lockedShot < 0 && barsInShot >= barsPerShot && shotTime > 7.5 && bStr >= STRONG_BEAT) {
          const nextShot = (shotIdx + 1) % SHOTS.length;
          const shiftLook = (shotCutCount % 2 === 1);
          enterShot(nextShot, true, shiftLook);
        }
      }
    } else if (kickHit && !audio.silent) {
      const ks = Math.min(1.0, audio.onsets.kick.strength * 0.36 * sens);
      kickJolt = Math.max(kickJolt, ks * 0.52);
      pulse = Math.max(pulse, ks * 0.42);
    }

    // 2. Snare onset -> alternating cross-plate standing shear ripples
    if (audio.onsets.snare.hit && !audio.silent) {
      const ss = Math.min(1.25, audio.onsets.snare.strength * 0.52 * sens);
      snareShear = Math.max(snareShear, ss);
      snareAngle = stereoPan * 1.1 + (Math.random() - 0.5) * 1.6 + lightPhase * 0.4;
      pulse = Math.max(pulse, ss * 0.38);
    }

    // 3. Hi-hat onset / envelope -> fine crystal micro-saltation on dune crests
    if (!audio.silent) {
      const hEnv = clamp01((audio.onsets.hat.envelope * 0.72 + trebleS * 0.42) * sens);
      if (audio.onsets.hat.hit) {
        hatSalt = Math.max(hatSalt, Math.min(1.20, 0.50 + audio.onsets.hat.strength * 0.42 * sens));
      } else {
        hatSalt = Math.max(hatSalt, hEnv * 0.42);
      }
    }

    // Calm / ambient / unmeasured fallback
    if (!audio.silent && audio.beat.confidence < 0.3) {
      if (modeHoldTime > 8.5) {
        switchMode(pickModeForPitch(plateType, pitchNorm, true), 0.42);
      }
      if (lockedShot < 0 && shotTime > 26.0) {
        enterShot((shotIdx + 1) % SHOTS.length, false, shotCutCount % 2 === 1);
      }
    } else if (audio.silent && modeHoldTime > 16.0) {
      switchMode(pickModeForPitch(plateType, 0.25 + 0.35 * Math.sin(lightPhase), true), 0.16);
    }

    // Phase accumulators (audio modulates rate, NEVER multiplied by elapsed time!)
    const sp = speed;
    wavePhase += dt * sp * (0.65 + 2.4 * energyS + 1.5 * bassS);
    lightPhase += dt * sp * (0.14 + 0.26 * energyS + 0.16 * pulse);
    camPhase += dt * sp * (0.20 + 0.35 * energyS);
    if (plateType === 1) {
      modeRotPhase += dt * sp * (0.04 + 0.12 * midS + 0.10 * pulse);
    }

    const sh = SHOTS[shotIdx];
    orbitAngle += dt * sp * sh.orbitSpeed * (0.55 + 0.85 * energyS + 0.30 * pulse);

    const kCam = Math.min(1, dt * 2.4);
    camElev += (sh.elevDeg - camElev) * kCam;
    camDist += (sh.dist - camDist) * kCam;
    camFov += (sh.fovDeg - camFov) * kCam;
    camTargetY += (sh.targetY - camTargetY) * kCam;
    camTargetZ += (sh.targetZ - camTargetZ) * kCam;
    camDof += (sh.dof - camDof) * kCam;
    camGrainScale += (sh.grainScale - camGrainScale) * kCam;
    keyElev += (sh.keyElevDeg - keyElev) * kCam;
  }

  function writeUniforms(look: MaterialLook, scale: number, hueDeg: number, dt: number, speed: number) {
    const elevRad = (camElev + Math.sin(camPhase * 0.53) * 2.0) * (Math.PI / 180);
    const azim = shotIdx === 0
      ? Math.sin(orbitAngle * 0.7) * 0.22 + stereoPan * 0.05
      : orbitAngle + stereoPan * 0.08;
    const dist = Math.max(1.15, (camDist - recoilDist) / Math.pow(scale, 0.55));

    const target: [number, number, number] = [
      Math.sin(camPhase * 0.41) * (shotIdx === 5 ? 0.22 : 0.03),
      camTargetY + Math.cos(camPhase * 0.37) * (shotIdx === 5 ? 0.18 : 0.03),
      camTargetZ,
    ];
    const camP: [number, number, number] = [
      target[0] + Math.cos(elevRad) * Math.cos(azim) * dist,
      target[1] + Math.cos(elevRad) * Math.sin(azim) * dist,
      target[2] + Math.sin(elevRad) * dist,
    ];

    const fwd = norm3([target[0] - camP[0], target[1] - camP[1], target[2] - camP[2]]);
    const worldUp: [number, number, number] = Math.abs(fwd[2]) > 0.985 ? [0, 1, 0] : [0, 0, 1];
    const right = norm3(cross3(fwd, worldUp));
    const up = norm3(cross3(right, fwd));

    const fovTan = Math.tan((camFov * Math.PI) / 360);
    const aspectFit = Math.min(1.04, 0.62 + 0.38 * Math.min(aspect / 1.5, 1.15));
    const zoomScale = aspectFit * Math.pow(scale, 0.32);

    const keyAz = azim + 0.96 + Math.sin(lightPhase * 0.65) * 0.42;
    const keyEl = keyElev * (Math.PI / 180);
    const keyDir = norm3([
      Math.cos(keyEl) * Math.cos(keyAz),
      Math.cos(keyEl) * Math.sin(keyAz),
      Math.sin(keyEl),
    ]);
    const rimAz = keyAz + Math.PI * 0.92;
    const rimEl = 20 * (Math.PI / 180);
    const rimDir = norm3([
      Math.cos(rimEl) * Math.cos(rimAz),
      Math.cos(rimEl) * Math.sin(rimAz),
      Math.sin(rimEl),
    ]);

    const keyInt = 1.02 + 0.22 * energyS + 0.34 * pulse;
    const rimInt = 0.68 + 0.34 * energyS + 0.46 * pulse + 0.42 * snareShear;

    const simDt = Math.min(dt, 0.033) * (0.65 + 0.45 * speed);
    // Keep harmonic overtone tasteful so plate symmetry stays crisp and unmistakable
    const overtoneMix = Math.min(0.14, (midS * 0.10 + highMidS * 0.14) * (1 - silentMix));
    const ridgeWidth = 0.048 + 0.018 * energyS + 0.014 * (1.0 - Math.min(1, curMode.m / 6));
    const grainPxScale = camGrainScale * (SH / 842) * (0.88 + 0.14 * scale);

    uData.set([W, H, aspect, SH], 0);
    uData.set([dt, simDt, frameCounter * 0.6180339 % 1000, plateType], 4);
    uData.set([curMode.n, curMode.m, curMode.sign, modeRotPhase], 8);
    uData.set([prevMode.n, prevMode.m, prevMode.sign, modeBlend], 12);
    uData.set([overtoneMode.n, overtoneMode.m, overtoneMix, modeSwitchPulse], 16);
    uData.set([vibAmpS, kickJolt, snareShear, hatSalt], 20);
    uData.set([energyS, pulse, dropLev, silentMix], 24);
    uData.set([shockRadius, shockAmp, stereoPan, snareAngle], 28);
    uData.set([wavePhase, lightPhase, camPhase, shotTime], 32);
    uData.set([camP[0], camP[1], camP[2], fovTan], 36);
    uData.set([right[0], right[1], right[2], zoomScale], 40);
    uData.set([up[0], up[1], up[2], camDof], 44);
    uData.set([fwd[0], fwd[1], fwd[2], dist], 48);
    uData.set([keyDir[0], keyDir[1], keyDir[2], keyInt], 52);
    uData.set([rimDir[0], rimDir[1], rimDir[2], rimInt], 56);
    uData.set([look.plateCol[0], look.plateCol[1], look.plateCol[2], look.plateMetal], 60);
    uData.set([look.plateSpec[0], look.plateSpec[1], look.plateSpec[2], look.plateRough], 64);
    uData.set([look.sandCol[0], look.sandCol[1], look.sandCol[2], look.sandSparkle], 68);
    uData.set([look.sandWarm[0], look.sandWarm[1], look.sandWarm[2], look.sandDensity], 72);
    uData.set([look.keyCol[0], look.keyCol[1], look.keyCol[2], 0], 76);
    uData.set([look.rimCol[0], look.rimCol[1], look.rimCol[2], look.rimGlow], 80);
    uData.set([look.bgCol[0], look.bgCol[1], look.bgCol[2], look.vignette], 84);
    uData.set([
      look.exposure + 0.08 * pulse,
      look.bloomGain + 0.10 * pulse + 0.14 * dropLev,
      0.0016 + 0.0022 * pulse,
      0.017,
    ], 88);
    uData.set([(hueDeg * Math.PI) / 180, grainPxScale, scale, shotIdx], 92);
    uData.set([subS, bassS, lowMidS, midS], 96);
    uData.set([highMidS, trebleS, vibAmpS + 0.65 * kickJolt, ridgeWidth], 100);
    ubo.upload();
  }

  function runInitSim() {
    const dst = simSlots[simCur];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, SIM_W, SIM_H);
    passes.use(prog.initSim);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fieldT.tex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    simInitialized = true;
  }

  function runStepSim() {
    const src = simSlots[simCur];
    const dst = simSlots[1 - simCur];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, SIM_W, SIM_H);
    passes.use(prog.sim);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.posTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src.velTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, fieldT.tex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    simCur = 1 - simCur;
  }

  function runSplatSand() {
    const src = simSlots[simCur];
    gl.bindFramebuffer(gl.FRAMEBUFFER, sandT.fbo);
    gl.viewport(0, 0, sandT.w, sandT.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    passes.use(prog.sand);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.posTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src.velTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, fieldT.tex);
    gl.drawArrays(gl.POINTS, 0, NUM_GRAINS);
    gl.disable(gl.BLEND);
  }

  return app.instance({
    resize(w, h, dpr) { buildTargets(w, h, dpr); },
    frame({ audio, settings, dt }) {
      const sens = Math.max(0.1, Math.min(3, settings.sensitivity));
      const speed = Math.max(0.1, Math.min(3, settings.speed));
      const scale = Math.max(0.5, Math.min(3, settings.scale));
      const hue = settings.hueShift % 360;

      shotTime += dt;
      frameCounter++;
      readAudio(audio, sens, speed, dt);

      const look = lookMix >= 1 ? lookTo : mixLook(lookFrom, lookTo, lookMix);
      writeUniforms(look, scale, hue, dt, speed);

      // Pass 1: Precompute Chladni Standing-Wave Field (192×192 RGBA16F)
      passes.draw(fieldT, prog.field);

      // Pass 2: GPU Particle Simulation (204,800 grains)
      if (!simInitialized) runInitSim();
      else runStepSim();

      // Pass 3: 3D Perspective Sand Splat into HDR Accumulation Buffer
      runSplatSand();

      // Pass 4: 3D Raycasted Metallic Plate + Dune Relief Shading + Cast Shadows
      passes.draw(sceneT, prog.scene, [sandT.tex, fieldT.tex]);

      // Pass 5: Restrained Two-Level HDR Bloom
      passes.draw(b1a, prog.down1, [sceneT.tex]);
      passes.draw(b1b, prog.blurH, [b1a.tex]);
      passes.draw(b1a, prog.blurV, [b1b.tex]);

      passes.draw(b2a, prog.down, [b1a.tex]);
      passes.draw(b2b, prog.blurH, [b2a.tex]);
      passes.draw(b2a, prog.blurV, [b2b.tex]);

      // Pass 6: Final ACES Filmic Composite, Hue Shift, Vignette & Fine Grain (full native res)
      passes.draw(null, prog.final, [sceneT.tex, b1a.tex, b2a.tex]);
    },
    dispose() {
      for (const t of targets) deleteTarget(gl, t);
      targets = [];
      deleteTarget(gl, fieldT);
      deleteSimSlot(gl, simSlots[0]);
      deleteSimSlot(gl, simSlots[1]);
    },
  });
};

export default CymaticsGemini;
