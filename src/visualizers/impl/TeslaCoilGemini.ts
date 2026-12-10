/**
 * Tesla Coil (Gemini): high-voltage electrical discharges rendered in raw WebGL2 + GLSL.
 *
 * A theatrical high-voltage laboratory with 3D-shaded spun-aluminum toroids, copper secondary
 * solenoids, conical primary coils, porcelain insulators, brass collectors, and reflective
 * dark slate floors — dynamically illuminated in real time by up to 8 live plasma light sources
 * emitted from the lightning arcs themselves.
 *
 * Six distinct cinematographic shots transition on musical phrasing (bars, drops, energy shifts):
 *   0 monolith — hero low-angle cathedral coil with flanking brass collector spheres & wet floor
 *   1 duel     — twin singing coils bridging a stereo-reactive catenary plasma arc between them
 *   2 crown    — overhead zenith view of the toroid ring discharging into an 8-post Faraday ring
 *   3 ladder   — Jacob's ladder: waveform-modulated plasma arcs climbing diverging horn electrodes
 *   4 closeup  — macro telephoto sweep of the toroid rim & breakout spike (St. Elmo's Fire / calm)
 *   5 cage     — wide Faraday chamber with foreground/background steel bars & full-room discharges
 *
 * Passes per frame (all HDR RGBA16F, 60 fps budget at 1080p):
 *   env (single-pass G-buffer + 8-light metallic shading + volumetric ozone mist) ->
 *   arcs (instanced analytic plasma segments, root flares, sparks & ionized specks, additive) ->
 *   persist (half-res rising ionized-air thermal afterglow) ->
 *   bloom (two Gaussian levels + restrained anamorphic horizontal lens streaks) ->
 *   final (glossy floor reflections, foreground cage occlusion, subtle dispersion, ACES tone map,
 *          hue shift, vignette, film grain).
 */
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget, deleteTarget, FS_IO, startGL, type Target,
} from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// GLSL (WebGL2). vUv is y-down: (0,0) = top-left, (1,1) = bottom-right (see lib/webgl2.ts).

const UNIFORM_FLOATS = 152; // 14 + 8 + 8 + 8 = 38 vec4s = 152 floats = 608 bytes

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;          // render W, H, aspect, worldPerPx (2 / H)
  vec4 cam;          // camX, camY, zoom, roll
  vec4 timing;       // animPhase, coronaPhase, camPhase, sceneTime
  vec4 audioA;       // energy, pulse, kick, snare
  vec4 audioB;       // hat, bass, mid, treble
  vec4 audioC;       // stereoPan (-1..1), drop, shockRadius, shockIntensity
  vec4 sceneInfo;    // sceneId (0..5), floorY, coilScale, seed
  vec4 fx;           // exposure, bloomGain, streakGain, grain
  vec4 fx2;          // chromaAberr, persistDecay, buoyancyUv, hueShiftRad
  vec4 colCore;      // incandescent core tint rgb, -
  vec4 colPlasma;    // primary plasma rgb, -
  vec4 colOzone;     // deep ionization halo rgb, -
  vec4 colSpark;     // copper / spark accent rgb, -
  vec4 colBg;        // chamber ambient rgb, vignette
  vec4 lights[8];    // world x, y, radius, intensity
  vec4 lightCols[8]; // light rgb, -
  vec4 spec[8];      // 32 spectrum bars 0..1
} u;
`;

const COMMON = /* glsl */ `
const float PI = 3.14159265;
const float TAU = 6.2831853;

mat2 rot2(float a) { float c = cos(a); float s = sin(a); return mat2(c, s, -s, c); }
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), w.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), w.x), w.y);
}
float fbm(vec2 p) {
  float v = 0.0; float a = 0.52;
  for (int i = 0; i < 3; i++) {
    v += a * vnoise(p);
    p = rot2(0.58) * p * 2.04 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}
vec2 worldPos(vec2 uv) {
  vec2 s = vec2((uv.x - 0.5) * 2.0 * u.res.z, (0.5 - uv.y) * 2.0);
  return rot2(u.cam.w) * (s / u.cam.z) + u.cam.xy;
}
vec2 worldToUv(vec2 p) {
  vec2 s = rot2(-u.cam.w) * ((p - u.cam.xy) * u.cam.z);
  return vec2(s.x / (2.0 * u.res.z) + 0.5, 0.5 - s.y * 0.5);
}
float sdSeg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}
`;

// --- Pass 1: Single-Pass Deferred Apparatus Geometry + 8-Light Metallic Shading ---
// Every shape writes into a Surf struct; shadeSurface() runs ONCE per pixel -> ultra-fast
// compilation (~30 ms) and crisp zero-overdraw metallic lighting at 60 fps!
const ENV_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
const vec3 VIEW_DIR = vec3(0.0, 0.0, 1.0);

struct Surf {
  vec3 albedo;
  vec3 N;
  float z;
  float metal;
  float rough;
  float ambBoost;
  vec3 emissive;
  float cov;
  float occ;
};

void blendSurf(inout Surf s, float m, vec3 albedo, vec3 N, float z, float metal, float rough, float ambBoost, vec3 emissive, float occ) {
  if (m <= 0.001) return;
  s.albedo = mix(s.albedo, albedo, m);
  s.N = mix(s.N, N, m);
  s.z = mix(s.z, z, m);
  s.metal = mix(s.metal, metal, m);
  s.rough = mix(s.rough, rough, m);
  s.ambBoost = mix(s.ambBoost, ambBoost, m);
  s.emissive = mix(s.emissive, emissive, m);
  s.cov = max(s.cov, m);
  s.occ = max(s.occ, occ * m);
}

// Single-evaluation metallic PBR-inspired shading from studio rim + 8 live plasma light sources.
vec3 shadeSurface(vec2 p, Surf s) {
  vec3 Nn = normalize(s.N);
  float NdotV = max(dot(Nn, VIEW_DIR), 0.0);
  float fresnel = pow(1.0 - NdotV, 3.4);
  float specExp = mix(110.0, 14.0, s.rough);
  float specScale = mix(1.85, 0.32, s.rough);

  // Dark studio environment reflection wrap so brushed aluminum & copper look genuinely metallic
  vec3 R = reflect(-VIEW_DIR, Nn);
  float envBand = smoothstep(-0.35, 0.55, R.y) * 0.55 + pow(max(0.0, 1.0 - abs(R.y - 0.22) * 3.8), 3.0) * 0.65;
  vec3 studioTint = mix(u.colBg.rgb * 4.5, u.colPlasma.rgb * 0.24 + vec3(0.11, 0.14, 0.22), 0.55);
  vec3 ambKey = u.colBg.rgb * (3.2 + s.ambBoost * 2.2) + u.colOzone.rgb * (0.04 + 0.035 * u.audioA.x);

  float topLight = 0.28 + 0.72 * max(Nn.y * 0.65 + Nn.z * 0.65, 0.0);
  vec3 col = s.albedo * ambKey * topLight * (1.0 - s.metal * 0.68);
  // Metallic studio reflection band (makes the spun toroid & copper gleam even during silence!)
  col += s.albedo * studioTint * envBand * s.metal * (0.55 + 0.45 * s.ambBoost);
  col += mix(vec3(0.20, 0.26, 0.42), u.colPlasma.rgb, 0.50) * fresnel * (0.16 + 0.15 * u.audioA.x) * (0.3 + 0.7 * s.metal);

  for (int i = 0; i < 8; i++) {
    vec4 L = u.lights[i];
    if (L.w <= 0.001) break;
    vec3 toL = vec3(L.xy - p, 0.36 - s.z);
    float d2 = dot(toL, toL);
    float rad2 = max(L.z * L.z, 0.03);
    float atten = L.w / (0.08 + d2 / rad2);
    vec3 ldir = toL * inversesqrt(max(d2, 1e-5));
    float NdotL = max(dot(Nn, ldir), 0.0);
    float wrapL = max((dot(Nn, ldir) + 0.25) / 1.25, 0.0);
    vec3 H = normalize(ldir + VIEW_DIR);
    float NdotH = max(dot(Nn, H), 0.0);
    float spec = pow(NdotH, specExp) * specScale + pow(NdotH, 14.0) * 0.14;
    vec3 lc = u.lightCols[i].rgb;
    vec3 diffCol = s.albedo * (1.0 - s.metal * 0.82);
    vec3 specCol = mix(vec3(0.95), s.albedo * 1.45, s.metal);
    col += lc * atten * (diffCol * wrapL * 0.58 + specCol * spec * (0.22 + 0.78 * NdotL));
    col += lc * atten * fresnel * (0.28 + 0.45 * s.metal) * (0.2 + 0.8 * wrapL);
  }
  return col + s.emissive;
}

// High-contrast dark vaulted high-voltage laboratory background + tight volumetric ozone mist.
vec3 chamberBg(vec2 p, float floorY, float px) {
  float t = u.timing.x * 0.055;
  float n1 = fbm(p * vec2(1.1, 1.4) + vec2(t * 0.65, -t * 1.05) + u.sceneInfo.w * 7.0);
  float n2 = vnoise(p * 3.1 - vec2(t * 1.0, t * 0.45) + n1 * 1.1);
  float mist = smoothstep(0.24, 0.90, n1 * 0.72 + n2 * 0.38);

  // Subtle dark vaulted industrial wall ribs in perspective
  float wallRib = 0.5 + 0.5 * cos(p.x * 9.0);
  float arch = smoothstep(1.75, 0.25, length(p * vec2(0.55, 0.72)));
  vec3 bg = u.colBg.rgb * (0.35 + 0.72 * arch + 0.22 * pow(wallRib, 5.0) * arch);

  // Tight volumetric ozone scattering from active plasma lights (keeps background dark & rich!)
  vec3 haze = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    vec4 L = u.lights[i];
    if (L.w <= 0.001) break;
    float d = length(p - L.xy);
    float fall = L.w * exp(-d / max(L.z * 0.92, 0.18)) / (0.38 + d * 2.4);
    haze += u.lightCols[i].rgb * fall;
  }
  bg += haze * (0.055 + 0.115 * mist) * mix(u.colOzone.rgb, vec3(0.85, 0.90, 1.0), 0.30);

  // Subtle ionized shockwave ring on downbeats & drops
  if (u.audioC.w > 0.005) {
    vec2 sc = (int(u.sceneInfo.x + 0.5) == 2) ? vec2(0.0) : vec2(0.0, 0.20);
    float r = length(p - sc);
    float dr = abs(r - u.audioC.z);
    float ringW = 0.018 + 0.032 * u.audioC.z;
    float ring = exp(-(dr * dr) / (ringW * ringW)) * (0.6 + 0.6 * n2);
    bg += mix(u.colPlasma.rgb, u.colOzone.rgb, 0.5) * ring * u.audioC.w * 0.65;
  }

  // Reflective dark slate laboratory floor with true linear-perspective slab joints
  if (floorY > -5.0 && p.y < floorY) {
    float depth = floorY - p.y;
    float invD = 1.0 / max(depth + 0.055, 0.03);
    float zFloor = 0.36 * invD;
    float slate = vnoise(vec2(p.x * zFloor * 1.4, zFloor * 1.8) + 4.1);
    // True straight linear perspective floor joints converging cleanly to the horizon vanishing point
    float pxGrid = p.x * zFloor * 0.42;
    float seamX = smoothstep(0.022 * (1.0 + 0.08 * zFloor), 0.0, abs(fract(pxGrid + 0.5) - 0.5));
    float seamZ = smoothstep(0.035, 0.0, abs(fract(zFloor * 0.48) - 0.5));
    float seam = max(seamX * 0.55, seamZ * 0.38) * exp(-depth * 3.0) * smoothstep(0.0, 0.03, depth);
    vec3 fl = u.colBg.rgb * (0.28 + 0.32 * slate) * exp(-depth * 1.15);
    fl += haze * (0.075 + 0.08 * slate) * exp(-depth * 1.9);
    fl += mix(u.colBg.rgb * 1.9, u.colOzone.rgb * 0.14, 0.30) * seam;
    float horiz = exp(-depth / max(px * 3.5, 0.006));
    fl += u.colBg.rgb * horiz * 0.65;
    bg = mix(bg, fl, smoothstep(px, -px, p.y - floorY));
  }
  return bg;
}

// Reusable upright Tesla coil geometry written into Surf (0 shader loop duplication!).
// pinMode: 0 = top vertical pin, -1 = left inward pin + short top stud, +1 = right inward pin + short top stud
void geomUprightCoil(vec2 p, float cx, float baseY, float sc, float px, float pinMode, inout Surf s) {
  vec2 q = (p - vec2(cx, baseY)) / sc;
  float spx = px / sc;

  // 1. Stepped dark machined base pedestal
  float dBase = sdRoundBox(q - vec2(0.0, 0.075), vec2(0.25, 0.078), 0.022);
  float mBase = smoothstep(spx, -spx, dBase);
  if (mBase > 0.001) {
    float nx = clamp(q.x / 0.25, -0.95, 0.95);
    float ny = clamp((q.y - 0.075) / 0.10, -0.35, 0.45);
    vec3 N = normalize(vec3(nx, ny, sqrt(max(0.04, 1.0 - nx * nx))));
    blendSurf(s, mBase, vec3(0.07, 0.08, 0.11), N, 0.0, 0.62, 0.34, 0.35, vec3(0.0), 0.0);
  }

  // 2. Tall precision-wound copper secondary solenoid (y = 0.15..0.80, hw = 0.108)
  float dSec = sdRoundBox(q - vec2(0.0, 0.48), vec2(0.108, 0.335), 0.012);
  float mSec = smoothstep(spx, -spx, dSec);
  if (mSec > 0.001) {
    float nx = clamp(q.x / 0.110, -0.97, 0.97);
    float nz = sqrt(max(0.03, 1.0 - nx * nx));
    float wire = sin(q.y * 360.0);
    float wireBump = cos(q.y * 360.0) * 0.26;
    vec3 N = normalize(vec3(nx, wireBump, nz));
    vec3 copper = mix(vec3(0.32, 0.11, 0.04), vec3(0.84, 0.38, 0.14), 0.5 + 0.5 * wire);
    float rfGlow = smoothstep(0.45, 0.82, q.y) * (0.025 + 0.07 * u.audioB.y + 0.09 * u.audioA.y);
    blendSurf(s, mSec, copper, N, 0.02, 0.92, 0.20, 0.72, u.colPlasma.rgb * rfGlow * (0.4 + 0.6 * nz), 0.0);
  }

  // 3. Ribbed ceramic neck collar (y = 0.80..0.86)
  float dNeck = sdRoundBox(q - vec2(0.0, 0.83), vec2(0.088, 0.040), 0.010);
  float mNeck = smoothstep(spx, -spx, dNeck);
  if (mNeck > 0.001) {
    float nx = clamp(q.x / 0.090, -0.95, 0.95);
    float rib = cos((q.y - 0.80) * 170.0) * 0.38;
    vec3 N = normalize(vec3(nx, rib, sqrt(max(0.04, 1.0 - nx * nx))));
    blendSurf(s, mNeck, vec3(0.16, 0.18, 0.23), N, 0.02, 0.28, 0.14, 0.45, vec3(0.0), 0.0);
  }

  // 4. Conical saucer-flared primary copper helical coil (4 gleaming turns + dark support brackets)
  for (int k = 0; k < 4; k++) {
    float fk = float(k);
    float ry = 0.162 + fk * 0.046;
    float rw = 0.265 - fk * 0.026;
    float yCurve = ry + q.x * 0.055 - 0.015 * (1.0 - (q.x * q.x) / (rw * rw + 1e-4));
    float dy = q.y - yCurve;
    float inX = smoothstep(rw + spx * 2.0, rw - 0.01, abs(q.x));
    float dTube = abs(dy) - 0.0125;
    float mTube = smoothstep(spx, -spx, dTube) * inX;
    if (mTube > 0.001) {
      float ny = clamp(dy / 0.013, -0.96, 0.96);
      float nx = clamp(q.x / (rw * 1.15), -0.85, 0.85);
      vec3 N = normalize(vec3(nx * 0.35, ny, sqrt(max(0.04, 1.0 - ny * ny))));
      blendSurf(s, mTube, vec3(0.88, 0.42, 0.17), N, 0.08, 0.94, 0.16, 0.78, vec3(0.0), 0.0);
    }
  }

  // 5. Monumental 3D spun-aluminum toroid top load (center y = 0.94, outer width = 0.34, tubeR = 0.104)
  vec2 qt = q - vec2(0.0, 0.94);
  float torW = 0.236;
  float torR = 0.104;
  float dxT = abs(qt.x) - torW;
  float dTor = length(vec2(max(dxT, 0.0), qt.y)) - torR;
  float mTor = smoothstep(spx * 1.2, -spx * 1.2, dTor);
  if (mTor > 0.001) {
    float localY = clamp(qt.y / torR, -0.98, 0.98);
    float outerCap = max(dxT, 0.0) / torR;
    float localX = sign(qt.x) * (clamp(abs(qt.x) / (torW + torR), 0.0, 1.0) * 0.40 + outerCap * 0.60);
    float nz = sqrt(max(0.03, 1.0 - clamp(localX * localX + localY * localY, 0.0, 0.97)));
    float brush = (vnoise(vec2(qt.x * 18.0, qt.y * 150.0)) - 0.5) * 0.055;
    float dimple = exp(-qt.x * qt.x / 0.022) * smoothstep(0.01, 0.085, qt.y);
    vec3 N = normalize(vec3(localX, localY - dimple * 0.32 + brush, nz));
    // Sleek gunmetal-silver spun aluminum (avoids matte white washout under bright arcs!)
    vec3 alu = vec3(0.46, 0.50, 0.58) * (0.86 + 0.14 * dimple);
    float rim = exp(-abs(dTor) / 0.018) * (0.14 + 0.35 * u.audioA.x + 0.48 * u.audioA.y + 0.35 * u.audioB.x);
    float rimNoise = 0.55 + 0.45 * vnoise(vec2(atan(qt.y, qt.x) * 9.0 + u.timing.y * 2.0, u.timing.y * 2.6));
    vec3 em = mix(u.colPlasma.rgb, u.colCore.rgb, 0.25) * rim * rimNoise * 0.42;
    blendSurf(s, mTor, alu, N, 0.10, 0.96, 0.13, 0.95, em, 0.15);
  }

  // 6. Machined brass breakout needle(s)
  if (abs(pinMode) < 0.5) {
    float dPin = sdSeg(q, vec2(0.0, 1.03), vec2(0.0, 1.155)) - mix(0.012, 0.0035, clamp((q.y - 1.03) / 0.125, 0.0, 1.0));
    float mPin = smoothstep(spx, -spx, dPin);
    if (mPin > 0.001) {
      vec3 N = normalize(vec3(clamp(q.x / 0.012, -0.9, 0.9), 0.15, 0.72));
      blendSurf(s, mPin, vec3(0.86, 0.66, 0.28), N, 0.10, 0.95, 0.14, 0.75, vec3(0.0), 0.0);
    }
  } else {
    // Inward-pointing horizontal brass electrode for the Twin Duel coils + subtle top finial
    vec2 pA = vec2(pinMode * 0.33, 0.94);
    vec2 pB = vec2(pinMode * 0.435, 0.94);
    float tP = clamp((q.x - pA.x) / (pB.x - pA.x), 0.0, 1.0);
    float dPin = sdSeg(q, pA, pB) - mix(0.013, 0.004, tP);
    float mPin = smoothstep(spx, -spx, dPin);
    if (mPin > 0.001) {
      vec3 N = normalize(vec3(pinMode * 0.15, clamp((q.y - 0.94) / 0.013, -0.9, 0.9), 0.72));
      blendSurf(s, mPin, vec3(0.86, 0.66, 0.28), N, 0.10, 0.95, 0.14, 0.75, vec3(0.0), 0.0);
    }
    float dStud = length(q - vec2(0.0, 1.045)) - 0.018;
    float mStud = smoothstep(spx, -spx, dStud);
    if (mStud > 0.001) {
      vec2 ns = (q - vec2(0.0, 1.045)) / 0.018;
      blendSurf(s, mStud, vec3(0.75, 0.60, 0.30), vec3(ns, sqrt(max(0.04, 1.0 - dot(ns, ns)))), 0.10, 0.94, 0.16, 0.7, vec3(0.0), 0.0);
    }
  }
}

void geomCollectorSphere(vec2 p, vec2 center, float radius, float floorY, float px, inout Surf s) {
  if (p.y < center.y && p.y > floorY) {
    float dStalk = abs(p.x - center.x) - 0.012;
    float mStalk = smoothstep(px, -px, dStalk);
    if (mStalk > 0.001) {
      float nx = clamp((p.x - center.x) / 0.013, -0.95, 0.95);
      float isCollar = smoothstep(0.18, 0.14, center.y - p.y);
      float rib = isCollar * cos(p.y * 145.0) * 0.4;
      vec3 N = normalize(vec3(nx, rib, sqrt(max(0.04, 1.0 - nx * nx))));
      vec3 alb = mix(vec3(0.09, 0.10, 0.14), vec3(0.19, 0.21, 0.26), isCollar);
      blendSurf(s, mStalk, alb, N, -0.02, 0.68, 0.26, 0.4, vec3(0.0), 0.0);
    }
  }
  vec2 qs = p - center;
  float r = length(qs);
  float mSph = smoothstep(px * 1.2, -px * 1.2, r - radius);
  if (mSph > 0.001) {
    vec2 nxy = qs / max(radius, 1e-4);
    vec3 N = vec3(nxy, sqrt(max(0.02, 1.0 - dot(nxy, nxy))));
    blendSurf(s, mSph, vec3(0.78, 0.56, 0.22), N, 0.05, 0.95, 0.14, 0.72, vec3(0.0), 0.0);
  }
}

void geomMonolith(vec2 p, float px, inout Surf s) {
  geomCollectorSphere(p, vec2(-0.98, 0.32), 0.068, -0.72, px, s);
  geomCollectorSphere(p, vec2( 0.98, 0.32), 0.068, -0.72, px, s);
  geomUprightCoil(p, 0.0, -0.72, 1.0, px, 0.0, s);
}

void geomDuel(vec2 p, float px, inout Surf s) {
  float dBar = abs(p.y - 0.90) - 0.020;
  float mBar = smoothstep(px, -px, dBar);
  if (mBar > 0.001) {
    float ny = clamp((p.y - 0.90) / 0.020, -0.95, 0.95);
    blendSurf(s, mBar, vec3(0.12, 0.14, 0.18), normalize(vec3(0.0, ny, sqrt(max(0.05, 1.0 - ny * ny)))), -0.1, 0.88, 0.24, 0.35, vec3(0.0), 0.0);
  }
  geomUprightCoil(p, -0.76, -0.72, 0.84, px,  1.0, s);
  geomUprightCoil(p,  0.76, -0.72, 0.84, px, -1.0, s);
}

void geomCrown(vec2 p, float px, inout vec3 bg, inout Surf s) {
  float r = length(p);
  float ang = atan(p.y, p.x);

  // Dark radial chamber floor deck lines
  float deck = smoothstep(0.012, 0.0, abs(fract(r * 3.5) - 0.5)) * 0.06 + smoothstep(0.014, 0.0, abs(sin(ang * 4.0))) * 0.04;
  bg += u.colBg.rgb * deck * 1.4 * smoothstep(1.6, 0.25, r);

  // Outer Faraday steel bus ring at R = 0.86
  float dRing = abs(r - 0.86) - 0.015;
  float mRing = smoothstep(px * 1.2, -px * 1.2, dRing);
  if (mRing > 0.001) {
    float rn = clamp((r - 0.86) / 0.016, -0.95, 0.95);
    vec2 rd = p / max(r, 1e-4);
    blendSurf(s, mRing, vec3(0.18, 0.20, 0.26), normalize(vec3(rd * rn, sqrt(max(0.04, 1.0 - rn * rn)))), 0.02, 0.90, 0.20, 0.5, vec3(0.0), 0.0);
  }

  // 8 brass collector posts spaced every 45 deg
  for (int k = 0; k < 8; k++) {
    float a = float(k) * (TAU / 8.0) + PI / 8.0;
    vec2 pc = vec2(cos(a), sin(a)) * 0.86;
    vec2 q = p - pc;
    float d = length(q) - 0.050;
    float m = smoothstep(px * 1.2, -px * 1.2, d);
    if (m > 0.001) {
      vec2 nxy = q / 0.050;
      blendSurf(s, m, vec3(0.80, 0.58, 0.24), vec3(nxy, sqrt(max(0.02, 1.0 - dot(nxy, nxy)))), 0.08, 0.95, 0.14, 0.7, vec3(0.0), 0.0);
    }
  }

  // Recessed copper spiral inside the center toroid bore
  float mBore = smoothstep(px, -px, r - 0.172);
  if (mBore > 0.001) {
    float turns = 0.5 + 0.5 * sin(r * 215.0);
    vec2 rd = p / max(r, 1e-4);
    vec3 N = normalize(vec3(rd * cos(r * 215.0) * 0.35, 0.92));
    vec3 copper = mix(vec3(0.24, 0.08, 0.03), vec3(0.76, 0.34, 0.12), turns) * smoothstep(0.035, 0.16, r);
    copper = mix(copper, vec3(0.03, 0.035, 0.05), smoothstep(0.050, 0.040, r));
    blendSurf(s, mBore, copper, N, -0.06, 0.90, 0.22, 0.55, vec3(0.0), 0.0);
  }

  // True 3D top-down spun-aluminum toroid ring (majorR = 0.25, minorR = 0.086)
  float dr = r - 0.25;
  float dTor = abs(dr) - 0.086;
  float mTor = smoothstep(px * 1.2, -px * 1.2, dTor);
  if (mTor > 0.001) {
    float uRad = clamp(dr / 0.086, -0.98, 0.98);
    float nz = sqrt(max(0.02, 1.0 - uRad * uRad));
    vec2 rd = p / max(r, 1e-4);
    float spun = (vnoise(vec2(ang * 14.0, r * 150.0)) - 0.5) * 0.05;
    vec3 N = normalize(vec3(rd * (uRad + spun), nz));
    float rim = exp(-abs(dTor) / 0.016) * (0.14 + 0.34 * u.audioA.x + 0.45 * u.audioA.y);
    blendSurf(s, mTor, vec3(0.46, 0.50, 0.58), N, 0.12, 0.96, 0.13, 0.95, mix(u.colPlasma.rgb, u.colCore.rgb, 0.2) * rim * 0.35, 0.0);
  }
}

float ladderRailX(float y) {
  float t = clamp((y + 0.72) / 1.62, 0.0, 1.0);
  return 0.115 + 0.52 * pow(t, 1.48);
}
void geomLadder(vec2 p, float px, inout vec3 bg, inout Surf s) {
  float baseGlow = exp(-length((p - vec2(0.0, -0.96)) * vec2(1.2, 1.8)) * 2.5);
  bg += u.colOzone.rgb * baseGlow * (0.10 + 0.20 * u.audioA.x + 0.16 * u.audioB.y);

  // Dark ceramic transformer block at bottom
  float dBlk = sdRoundBox(p - vec2(0.0, -0.88), vec2(0.38, 0.16), 0.028);
  float mBlk = smoothstep(px, -px, dBlk);
  if (mBlk > 0.001) {
    vec3 N = normalize(vec3(clamp(p.x / 0.42, -0.65, 0.65), 0.35, 0.85));
    blendSurf(s, mBlk, vec3(0.07, 0.08, 0.11), N, 0.0, 0.52, 0.36, 0.35, vec3(0.0), 0.0);
  }

  float ax = abs(p.x);
  if (p.y >= -0.74 && p.y <= 0.94) {
    float rx = ladderRailX(p.y);
    float t = clamp((p.y + 0.72) / 1.62, 0.0, 1.0);
    float slope = (0.52 * 1.48 / 1.62) * pow(max(t, 1e-4), 0.48);
    float invNorm = inversesqrt(1.0 + slope * slope);
    float dist = (ax - rx) * invNorm;
    float rRad = mix(0.024, 0.016, t);
    float dTop = length(vec2(ax - ladderRailX(0.90), p.y - 0.90)) - 0.026;
    float dRail = p.y > 0.90 ? dTop : min(abs(dist) - rRad, dTop);
    float mRail = smoothstep(px * 1.2, -px * 1.2, dRail);
    if (mRail > 0.001) {
      float uCyl = clamp(dist / rRad, -0.96, 0.96);
      vec2 n2 = vec2(sign(p.x), -slope) * invNorm;
      vec3 N = normalize(vec3(n2 * uCyl, sqrt(max(0.03, 1.0 - uCyl * uCyl))));
      // Burnished brass with heat-blued darkening near upper horn tips
      vec3 brass = mix(vec3(0.80, 0.58, 0.24), vec3(0.54, 0.48, 0.44), smoothstep(0.65, 1.0, t));
      blendSurf(s, mRail, brass, N, 0.08, 0.95, 0.15, 0.8, vec3(0.0), 0.0);
    }
    if (p.y < -0.52) {
      float dIns = sdRoundBox(vec2(ax - rx, p.y + 0.64), vec2(0.052, 0.095), 0.014);
      float mIns = smoothstep(px, -px, dIns);
      if (mIns > 0.001) {
        float nx = clamp((ax - rx) / 0.055, -0.94, 0.94) * sign(p.x);
        float rib = cos(p.y * 155.0) * 0.45;
        vec3 N = normalize(vec3(nx, rib, sqrt(max(0.04, 1.0 - nx * nx))));
        blendSurf(s, mIns, vec3(0.18, 0.20, 0.25), N, 0.05, 0.25, 0.14, 0.5, vec3(0.0), 0.0);
      }
    }
  }
}

void geomCloseup(vec2 p, float px, inout Surf s) {
  // Subtle out-of-focus copper coil windings peeking at lower-left
  vec2 qC = p - vec2(-0.85, -0.92);
  float dCoil = sdRoundBox(qC, vec2(0.36, 0.32), 0.04);
  float mCoil = smoothstep(px * 6.0, -px * 6.0, dCoil);
  if (mCoil > 0.001) {
    float wire = 0.5 + 0.5 * sin(p.y * 190.0);
    vec3 N = normalize(vec3(0.4, 0.2 + cos(p.y * 190.0) * 0.2, 0.85));
    blendSurf(s, mCoil * 0.85, mix(vec3(0.32, 0.11, 0.04), vec3(0.80, 0.36, 0.13), wire), N, -0.15, 0.90, 0.26, 0.55, vec3(0.0), 0.0);
  }

  // Machined brass breakout spike jutting upward-right
  vec2 sA = vec2(0.08, -0.22), sB = vec2(0.34, 0.04);
  vec2 sDir = normalize(sB - sA);
  float sProj = clamp(dot(p - sA, sDir) / length(sB - sA), 0.0, 1.0);
  float sRad = mix(0.030, 0.0055, sProj);
  float dSpike = sdSeg(p, sA, sB) - sRad;
  float mSpike = smoothstep(px * 1.2, -px * 1.2, dSpike);
  if (mSpike > 0.001) {
    vec2 perp = vec2(-sDir.y, sDir.x);
    float uS = clamp(dot(p - sA, perp) / max(sRad, 1e-4), -0.95, 0.95);
    vec3 N = normalize(vec3(perp * uS, sqrt(max(0.04, 1.0 - uS * uS))));
    float tipGlow = exp(-length(p - sB) / 0.036) * (0.35 + 0.60 * u.audioA.x + 0.65 * u.audioA.y);
    blendSurf(s, mSpike, vec3(0.84, 0.64, 0.28), N, 0.12, 0.95, 0.14, 0.85, mix(u.colPlasma.rgb, u.colCore.rgb, 0.35) * tipGlow, 0.0);
  }

  // Monumental curved spun-aluminum toroid horizon filling lower-left
  vec2 tc = vec2(-0.34, -1.24);
  float R = 1.08;
  vec2 qt = p - tc;
  float r = length(qt);
  float dTor = r - R;
  float mTor = smoothstep(px * 1.4, -px * 1.4, dTor);
  if (mTor > 0.001) {
    vec2 rd = qt / max(r, 1e-4);
    float edge = clamp(r / R, 0.0, 1.0);
    float ang = atan(qt.y, qt.x);
    float grain = (vnoise(vec2(ang * 26.0, r * 190.0)) - 0.5) * 0.08 + (vnoise(vec2(ang * 65.0, r * 430.0)) - 0.5) * 0.04;
    float curve = pow(edge, 1.8);
    vec3 N = normalize(vec3(rd * (curve * 0.82 + grain), sqrt(max(0.04, 1.0 - curve * curve * 0.72))));
    vec3 alu = vec3(0.46, 0.50, 0.58) * (0.90 + 0.10 * grain);
    float rim = exp(-abs(dTor) / 0.026) * (0.20 + 0.45 * u.audioA.x + 0.55 * u.audioA.y + 0.45 * u.audioB.x);
    float shimmer = 0.55 + 0.45 * vnoise(vec2(ang * 15.0 - u.timing.y * 2.2, u.timing.y * 1.7));
    blendSurf(s, mTor, alu, N, 0.14, 0.96, 0.13, 0.9, mix(u.colPlasma.rgb, u.colCore.rgb, 0.3) * rim * shimmer * 0.55, 0.45);
  }
}

void geomCage(vec2 p, float px, inout Surf s) {
  float bgSpacing = 0.34;
  float bx = abs(fract(p.x / bgSpacing + 0.5) - 0.5) * bgSpacing;
  float mBgBar = smoothstep(px * 1.5, -px * 1.5, bx - 0.008) * smoothstep(-0.74, -0.68, p.y);
  if (mBgBar > 0.001) {
    blendSurf(s, mBgBar * 0.72, vec3(0.09, 0.11, 0.15), vec3(0.0, 0.1, 0.995), -0.45, 0.85, 0.30, 0.25, vec3(0.0), 0.0);
  }
  float dTop = abs(p.y - 0.78) - 0.020;
  float mTop = smoothstep(px, -px, dTop);
  if (mTop > 0.001) {
    float ny = clamp((p.y - 0.78) / 0.021, -0.95, 0.95);
    blendSurf(s, mTop, vec3(0.20, 0.22, 0.28), normalize(vec3(0.0, ny, sqrt(max(0.05, 1.0 - ny * ny)))), 0.0, 0.92, 0.20, 0.5, vec3(0.0), 0.0);
  }
  for (int side = -1; side <= 1; side += 2) {
    float sx = float(side) * 1.12;
    float dP = abs(p.x - sx) - 0.022;
    float mP = smoothstep(px * 1.2, -px * 1.2, dP) * smoothstep(-0.76, -0.71, p.y) * smoothstep(0.84, 0.78, p.y);
    if (mP > 0.001) {
      float nx = clamp((p.x - sx) / 0.023, -0.95, 0.95);
      blendSurf(s, mP, vec3(0.28, 0.31, 0.38), normalize(vec3(nx, 0.0, sqrt(max(0.04, 1.0 - nx * nx)))), 0.04, 0.94, 0.18, 0.6, vec3(0.0), 0.0);
    }
  }
  geomUprightCoil(p, 0.0, -0.74, 0.86, px, 0.0, s);

  // Foreground framing steel Faraday bars (occlude arcs cleanly via alpha!)
  float fgX = max(1.36, u.res.z * 0.84);
  for (int side = -1; side <= 1; side += 2) {
    float fx = float(side) * fgX;
    float dFg = abs(p.x - fx) - 0.034;
    float mFg = smoothstep(px * 1.4, -px * 1.4, dFg);
    if (mFg > 0.001) {
      float nx = clamp((p.x - fx) / 0.036, -0.96, 0.96);
      blendSurf(s, mFg, vec3(0.08, 0.09, 0.13), normalize(vec3(nx, 0.0, sqrt(max(0.03, 1.0 - nx * nx)))), 0.35, 0.92, 0.20, 0.35, vec3(0.0), 0.92);
    }
  }
}

void main() {
  vec2 p = worldPos(vUv);
  float px = u.res.w / u.cam.z;
  int sid = int(u.sceneInfo.x + 0.5);
  vec3 bg = chamberBg(p, u.sceneInfo.y, px);

  Surf s;
  s.albedo = vec3(0.0); s.N = vec3(0.0, 0.0, 1.0); s.z = 0.0;
  s.metal = 0.0; s.rough = 0.5; s.ambBoost = 0.0;
  s.emissive = vec3(0.0); s.cov = 0.0; s.occ = 0.0;

  if (sid == 0) geomMonolith(p, px, s);
  else if (sid == 1) geomDuel(p, px, s);
  else if (sid == 2) geomCrown(p, px, bg, s);
  else if (sid == 3) geomLadder(p, px, bg, s);
  else if (sid == 4) geomCloseup(p, px, s);
  else geomCage(p, px, s);

  vec3 col = bg;
  if (s.cov > 0.001) {
    col = mix(bg, shadeSurface(p, s), s.cov);
  }
  fragColor = vec4(max(col, vec3(0.0)), s.occ);
}
`;

// --- Pass 2: Instanced Analytic High-Voltage Plasma Segments, Sparks & Root Flares ---
const ARC_VS = UBLOCK + COMMON + /* glsl */ `
layout(location = 0) in vec4 a0;
layout(location = 1) in vec4 a1;
layout(location = 2) in vec4 a2;

out vec2 vLocal;   // (along, across) in world units
out vec4 vParams;  // (segLen, coreW, pad, kind)
out vec4 vColor;   // (r, g, b, coreWhiteMix)
out vec2 vGain;    // (intensity, sheathScale)

const vec2 QUAD[6] = vec2[6](
  vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(0.0, -1.0), vec2(1.0,  1.0), vec2(0.0, 1.0)
);

void main() {
  vec2 A = a0.xy;
  vec2 B = a0.zw;
  vec2 d = B - A;
  float len = length(d);
  vec2 dir = len > 1e-5 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);

  float pxWorld = u.res.w / u.cam.z;
  float coreW = max(a1.x, pxWorld * 0.62);
  float kind = a1.w;
  float pad = kind > 1.5 ? coreW * 3.8 : (kind > 0.5 ? coreW * 3.2 : coreW * (2.6 + 2.2 * a1.z));

  vec2 c = QUAD[gl_VertexID];
  float along = mix(-pad, len + pad, c.x);
  float across = c.y * pad;
  vec2 worldP = A + dir * along + nrm * across;

  vec2 s = rot2(-u.cam.w) * ((worldP - u.cam.xy) * u.cam.z);
  gl_Position = vec4(s.x / u.res.z, s.y * FLIP_Y, 0.0, 1.0);

  vLocal = vec2(along, across);
  vParams = vec4(len, coreW, pad, kind);
  vColor = a2;
  vGain = vec2(a1.y, a1.z);
}
`;

const ARC_FS = /* glsl */ `
in vec2 vLocal;
in vec4 vParams;
in vec4 vColor;
in vec2 vGain;
out vec4 fragColor;

void main() {
  float len = vParams.x;
  float cw = vParams.y;
  float pad = vParams.z;
  float kind = vParams.w;

  float clampedAlong = clamp(vLocal.x, 0.0, len);
  vec2 diff = vec2(vLocal.x - clampedAlong, vLocal.y);
  float d = length(diff);

  float win = smoothstep(pad, pad * 0.22, d);
  if (win <= 0.0001) discard;

  vec3 baseCol = vColor.rgb;
  float intensity = vGain.x;
  vec3 col;

  if (kind < 0.5) {
    // Razor-sharp incandescent plasma core + saturated electric nitrogen ionization sheath
    float core = exp(-(d * d) / max(cw * cw * 0.85, 1e-7));
    float inner = exp(-d / max(cw * 1.95, 1e-4));
    float sheath = exp(-d / max(cw * (3.0 + 2.6 * vGain.y), 1e-4));
    vec3 hotCore = mix(baseCol, vec3(1.12, 1.18, 1.35), vColor.a);
    vec3 haloCol = baseCol * vec3(0.68, 0.44, 1.38);
    col = (hotCore * core * 2.15 + baseCol * inner * 0.48 + haloCol * sheath * 0.10) * intensity;
  } else if (kind < 1.5) {
    // Crisp incandescent metal spark / tiny charged speck
    float core = exp(-(d * d) / max(cw * cw * 1.15, 1e-7));
    float glow = exp(-d / max(cw * 2.3, 1e-4));
    vec3 hot = mix(baseCol, vec3(1.38, 1.24, 0.96), vColor.a);
    col = (hot * core * 2.0 + baseCol * glow * 0.38) * intensity;
  } else {
    // Tight arc root flare (keeps strike points readable instead of giant white snowballs)
    float r = d / max(cw, 1e-4);
    float core = exp(-r * r * 1.35);
    float halo = exp(-r * 1.05);
    float aniso = exp(-abs(vLocal.y) / max(cw * 0.45, 1e-4)) * exp(-abs(vLocal.x) / max(cw * 3.0, 1e-4));
    vec3 hot = mix(baseCol, vec3(1.15, 1.22, 1.42), vColor.a);
    col = (hot * core * 1.45 + baseCol * halo * 0.32 + hot * aniso * 0.28 * vGain.y) * intensity;
  }

  fragColor = vec4(col * win, 1.0);
}
`;

// --- Pass 3: Rising Ionized-Air Thermal Afterglow (Half-Res Ping-Pong) ---
const PERSIST_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D arcsT;
uniform sampler2D prevT;

void main() {
  float curl = (vnoise(vUv * 13.0 + vec2(0.0, u.timing.x * 1.4)) - 0.5) * u.fx2.z * 0.5;
  vec2 driftUv = clamp(vUv + vec2(curl, u.fx2.z), vec2(0.002), vec2(0.998));
  vec2 px = 1.0 / vec2(textureSize(prevT, 0));
  // Soft 3-tap diffusion melts discrete rising frames into silky ionized thermal plumes
  vec3 prev = textureLod(prevT, driftUv, 0.0).rgb * 0.50
            + (textureLod(prevT, driftUv + vec2(px.x, 0.0), 0.0).rgb
             + textureLod(prevT, driftUv - vec2(px.x, 0.0), 0.0).rgb) * 0.25;
  prev *= vec3(0.88, 0.84, 1.03) * u.fx2.y;
  vec3 cur = textureLod(arcsT, vUv, 0.0).rgb;
  vec3 outCol = min(prev + cur * 0.22, vec3(2.2));
  fragColor = vec4(outCol, 1.0);
}
`;

// --- Pass 4: Multi-Scale HDR Bloom + Restrained Anamorphic Lens Streaks ---
const BLOOM_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
vec3 tap(vec2 uv) { return textureLod(src, uv, 0.0).rgb; }
vec3 box4(vec2 uv) {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  return (tap(uv + px * vec2(-1.0, -1.0)) + tap(uv + px * vec2(1.0, -1.0))
        + tap(uv + px * vec2(-1.0,  1.0)) + tap(uv + px * vec2(1.0,  1.0))) * 0.25;
}
vec3 blur(vec2 uv, vec2 dir) {
  vec2 px = dir / vec2(textureSize(src, 0)) * 1.3;
  vec3 c = tap(uv) * 0.2270;
  c += (tap(uv + px * 1.3846) + tap(uv - px * 1.3846)) * 0.3162;
  c += (tap(uv + px * 3.2308) + tap(uv - px * 3.2308)) * 0.0703;
  return c;
}
vec3 hStreak(vec2 uv, float spread) {
  vec2 px = vec2(spread / float(textureSize(src, 0).x), 0.0);
  vec3 c = tap(uv);
  float ws = 1.0;
  for (int k = 1; k <= 7; k++) {
    float fk = float(k);
    float w = exp(-(fk * fk) / 16.0);
    c += (tap(uv + px * fk) + tap(uv - px * fk)) * w;
    ws += 2.0 * w;
  }
  return c / ws;
}
`;

const BLOOM_DOWN1_GLSL = BLOOM_COMMON + /* glsl */ `
uniform sampler2D arcsT;
uniform sampler2D persT;
void main() {
  vec3 c = box4(vUv) * 0.20 + textureLod(arcsT, vUv, 0.0).rgb + textureLod(persT, vUv, 0.0).rgb * 0.45;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  // High threshold soft knee: keeps fine lightning forks crisp instead of turning into white blobs
  fragColor = vec4(c * smoothstep(0.62, 2.35, l), 1.0);
}
`;
const BLOOM_DOWN_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(box4(vUv), 1.0); }\n`;
const BLOOM_H_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(blur(vUv, vec2(1.0, 0.0)), 1.0); }\n`;
const BLOOM_V_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(blur(vUv, vec2(0.0, 1.0)), 1.0); }\n`;
const STREAK1_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(hStreak(vUv, 2.5), 1.0); }\n`;
const STREAK2_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(hStreak(vUv, 9.0), 1.0); }\n`;

// --- Pass 5: Final Composite, Wet-Slate Floor Reflections, ACES Tone Mapping & Hue Shift ---
const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D envT;
uniform sampler2D arcsT;
uniform sampler2D persT;
uniform sampler2D bloom1;
uniform sampler2D bloom2;
uniform sampler2D streakT;

vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 rotateHue(vec3 col, float rad) {
  if (abs(rad) < 1e-4) return col;
  float cs = cos(rad), sn = sin(rad);
  vec3 k = vec3(0.57735027);
  return max(col * cs + cross(k, col) * sn + k * dot(k, col) * (1.0 - cs), vec3(0.0));
}

void main() {
  vec2 uv = vUv;
  vec2 dir = uv - 0.5;
  vec4 envSample = textureLod(envT, uv, 0.0);
  vec3 envCol = envSample.rgb;
  float fgOcc = envSample.a;

  // Subtle optical chromatic dispersion on the lightning layer
  float ca = u.fx2.x * (0.18 + dot(dir, dir) * 2.0);
  vec3 arcCol = vec3(
    textureLod(arcsT, uv + dir * ca, 0.0).r,
    textureLod(arcsT, uv, 0.0).g,
    textureLod(arcsT, uv - dir * ca, 0.0).b
  );
  vec3 persCol = textureLod(persT, uv, 0.0).rgb;

  vec3 hdr = envCol + (arcCol + persCol * 0.36) * (1.0 - fgOcc * 0.90);

  // Glossy wet-slate floor reflection of the live arcs, copper coil, sparks & bloom
  float floorY = u.sceneInfo.y;
  if (floorY > -5.0) {
    vec2 wp = worldPos(uv);
    if (wp.y < floorY) {
      float depth = floorY - wp.y;
      float ripple = (vnoise(vec2(wp.x * 9.5, depth * 30.0 + u.timing.x * 0.25)) - 0.5) * (0.008 + 0.024 * depth);
      vec2 reflP = vec2(wp.x + ripple, 2.0 * floorY - wp.y + ripple * 0.35);
      vec2 ruv = worldToUv(reflP);
      if (ruv.x > 0.0 && ruv.x < 1.0 && ruv.y > 0.0 && ruv.y < 1.0) {
        // Diffuse wet-slate reflection using half/quarter-res buffers (authentic softness + high 1080p FPS!)
        vec3 rArc = textureLod(persT, ruv, 0.0).rgb * 0.62
                  + textureLod(bloom1, ruv, 0.0).rgb * 0.55
                  + textureLod(envT, ruv, 0.0).rgb * 0.34;
        float fade = exp(-depth * 2.35) * smoothstep(0.0, 0.014, depth);
        hdr += rArc * fade * vec3(0.62, 0.72, 0.92);
      }
    }
  }

  vec3 bl1 = textureLod(bloom1, uv, 0.0).rgb;
  vec3 bl2 = textureLod(bloom2, uv, 0.0).rgb;
  vec3 str = textureLod(streakT, uv, 0.0).rgb;
  hdr += (bl1 * 0.44 + bl2 * 0.68) * u.fx.y;
  hdr += str * u.fx.z * mix(u.colPlasma.rgb, vec3(0.68, 0.80, 1.0), 0.45);

  vec3 col = aces(max(hdr * u.fx.x, vec3(0.0)));
  col = rotateHue(col, u.fx2.w);
  col = pow(col, vec3(0.96));

  vec2 sp = vec2((uv.x - 0.5) * 2.0 * u.res.z, (0.5 - uv.y) * 2.0);
  col *= 1.0 - u.colBg.w * smoothstep(0.68, 2.18, length(sp * vec2(0.68, 1.0)));

  vec2 fragPos = vec2(gl_FragCoord.x, u.res.y - gl_FragCoord.y);
  vec2 gs = floor(fragPos * 0.85) + vec2(floor(u.timing.w * 24.0) * 37.0, 11.0);
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col += (hash21(gs) - 0.5) * u.fx.w * (0.35 + 1.1 * lum * (1.0 - lum));
  col += (hash21(fragPos + 17.3) - 0.5) / 255.0;

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Palettes: deep high-contrast high-voltage laboratory looks

type V3 = [number, number, number];
interface Palette {
  name: string;
  weight: number;
  core: V3;
  plasma: V3;
  snare: V3;
  ozone: V3;
  spark: V3;
  bg: V3;
}

const PALETTES: Palette[] = [
  {
    name: 'nitrogen', weight: 4.5, // Signature Tesla coil: deep obsidian chamber, electric violet-blue arcs, warm copper sparks
    core: [0.94, 0.98, 1.15],
    plasma: [0.42, 0.56, 1.38],
    snare: [0.58, 0.88, 1.42],
    ozone: [0.46, 0.14, 1.18],
    spark: [1.38, 0.72, 0.22],
    bg: [0.007, 0.009, 0.024],
  },
  {
    name: 'argon', weight: 1.5, // Glacial electric cyan & midnight cobalt
    core: [0.95, 1.04, 1.15],
    plasma: [0.18, 0.86, 1.36],
    snare: [0.52, 1.14, 1.32],
    ozone: [0.08, 0.34, 1.06],
    spark: [1.18, 0.84, 0.38],
    bg: [0.005, 0.011, 0.022],
  },
  {
    name: 'xenon', weight: 1.5, // Wardenclyffe silver-azure photographic discharge
    core: [1.04, 1.03, 1.10],
    plasma: [0.48, 0.74, 1.26],
    snare: [0.76, 0.90, 1.28],
    ozone: [0.24, 0.32, 0.94],
    spark: [1.35, 0.78, 0.30],
    bg: [0.008, 0.010, 0.019],
  },
  {
    name: 'neon', weight: 1.2, // High-energy ultraviolet-magenta ionized chamber
    core: [1.12, 0.96, 1.10],
    plasma: [0.94, 0.28, 1.30],
    snare: [1.24, 0.44, 0.96],
    ozone: [0.68, 0.10, 0.88],
    spark: [1.40, 0.78, 0.24],
    bg: [0.014, 0.005, 0.022],
  },
];

function lerpV3(a: V3, b: V3, t: number): V3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function mixPalette(a: Palette, b: Palette, t: number): Palette {
  const s = t * t * (3 - 2 * t);
  return {
    name: b.name, weight: b.weight,
    core: lerpV3(a.core, b.core, s),
    plasma: lerpV3(a.plasma, b.plasma, s),
    snare: lerpV3(a.snare, b.snare, s),
    ozone: lerpV3(a.ozone, b.ozone, s),
    spark: lerpV3(a.spark, b.spark, s),
    bg: lerpV3(a.bg, b.bg, s),
  };
}
function pickPalette(not: string): Palette {
  const pool = PALETTES.filter(p => p.name !== not);
  let r = Math.random() * pool.reduce((sum, p) => sum + p.weight, 0);
  for (const p of pool) if ((r -= p.weight) <= 0) return p;
  return pool[0];
}

// ---------------------------------------------------------------------------------------------
// Scenes metadata

interface SceneSpec {
  id: number;
  name: string;
  calm: boolean;
  energetic: boolean;
  floorY: number;
  beats: number;
  baseZoom: number;
}

const SCENES: SceneSpec[] = [
  { id: 0, name: 'monolith', calm: true,  energetic: true,  floorY: -0.72, beats: 24, baseZoom: 1.00 },
  { id: 1, name: 'duel',     calm: false, energetic: true,  floorY: -0.72, beats: 24, baseZoom: 0.98 },
  { id: 2, name: 'crown',    calm: false, energetic: true,  floorY: -9.00, beats: 24, baseZoom: 0.96 },
  { id: 3, name: 'ladder',   calm: true,  energetic: true,  floorY: -9.00, beats: 20, baseZoom: 1.02 },
  { id: 4, name: 'closeup',  calm: true,  energetic: false, floorY: -9.00, beats: 16, baseZoom: 1.04 },
  { id: 5, name: 'cage',     calm: false, energetic: true,  floorY: -0.74, beats: 24, baseZoom: 0.94 },
];

function ladderRailX(y: number): number {
  const t = Math.max(0, Math.min(1, (y + 0.72) / 1.62));
  return 0.115 + 0.52 * Math.pow(t, 1.48);
}

// ---------------------------------------------------------------------------------------------
// Pre-allocated procedural branching lightning & spark simulation (zero GC in frame())

const MAX_INSTANCES = 4096;
const INSTANCE_FLOATS = 12;
const MAX_BOLTS = 44;
const MAX_VERTS_PER_BOLT = 64;
const MAX_SEG_PER_BOLT = 72;
const MAX_SPARKS = 320;
const MAX_MOTES = 36;
const MAX_LADDER_ARCS = 4;

const KIND_KICK = 0;
const KIND_SNARE = 1;
const KIND_HAT = 2;
const KIND_IDLE = 3;

interface Bolt {
  active: boolean;
  kind: number;
  age: number;
  life: number;
  intensity: number;
  width: number;
  sheath: number;
  anchoredEnd: boolean;
  colorType: number;
  segCount: number;
  ax: Float32Array;
  ay: Float32Array;
  bx: Float32Array;
  by: Float32Array;
  wMul: Float32Array;
  iMul: Float32Array;
  // Per-endpoint buoyancy so connected trunk & branch vertices ALWAYS drift identically (never detach!)
  buoyA: Float32Array;
  buoyB: Float32Array;
  tipX: number;
  tipY: number;
  rootX: number;
  rootY: number;
  hasImpact: boolean;
}

interface LadderArc {
  active: boolean;
  y: number;
  speedMul: number;
  intensity: number;
  width: number;
  seed: number;
  arch: number;
}

function createBolt(): Bolt {
  return {
    active: false, kind: 0, age: 0, life: 0.15, intensity: 1, width: 0.008, sheath: 1,
    anchoredEnd: false, colorType: 0, segCount: 0,
    ax: new Float32Array(MAX_SEG_PER_BOLT), ay: new Float32Array(MAX_SEG_PER_BOLT),
    bx: new Float32Array(MAX_SEG_PER_BOLT), by: new Float32Array(MAX_SEG_PER_BOLT),
    wMul: new Float32Array(MAX_SEG_PER_BOLT), iMul: new Float32Array(MAX_SEG_PER_BOLT),
    buoyA: new Float32Array(MAX_SEG_PER_BOLT), buoyB: new Float32Array(MAX_SEG_PER_BOLT),
    tipX: 0, tipY: 0, rootX: 0, rootY: 0, hasImpact: false,
  };
}

const tmpX = new Float32Array(MAX_VERTS_PER_BOLT);
const tmpY = new Float32Array(MAX_VERTS_PER_BOLT);
const tmpBuoy = new Float32Array(MAX_VERTS_PER_BOLT);

const MAX_RENDER_PIXELS = 2560 * 1440;
const ENV_SCALE = 0.70;
const MAX_ENV_PIXELS = 1366 * 768;
const ARC_SCALE = 0.78;
const MAX_ARC_PIXELS = 1536 * 864;

const TeslaCoilGemini: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'teslacoilgemini', {
    env:      { fs: ENV_GLSL },
    arcs:     { vs: ARC_VS, fs: ARC_FS },
    persist:  { fs: PERSIST_GLSL, textures: ['arcsT', 'prevT'] },
    down1:    { fs: BLOOM_DOWN1_GLSL, textures: ['src', 'arcsT', 'persT'] },
    down:     { fs: BLOOM_DOWN_GLSL, textures: ['src'] },
    blurH:    { fs: BLOOM_H_GLSL, textures: ['src'] },
    blurV:    { fs: BLOOM_V_GLSL, textures: ['src'] },
    streak1:  { fs: STREAK1_GLSL, textures: ['src'] },
    streak2:  { fs: STREAK2_GLSL, textures: ['src'] },
    final:    { fs: FINAL_GLSL, screen: true, textures: ['envT', 'arcsT', 'persT', 'bloom1', 'bloom2', 'streakT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;

  const { gl, canvas, prog, ubo, passes } = app;
  const uData = ubo.data;

  const instData = new Float32Array(MAX_INSTANCES * INSTANCE_FLOATS);
  const instBuf = gl.createBuffer()!;
  const instVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, instData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, INSTANCE_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  let W = 2, H = 2, EW = 2, EH = 2, AW = 2, AH = 2, aspect = 1;
  let targets: Target[] = [];
  let envT!: Target, arcsT!: Target, pers!: [Target, Target];
  let b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target, stA!: Target, stB!: Target;
  let persCur = 0;

  function buildTargets(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;

    let es = ENV_SCALE;
    if (W * H * es * es > MAX_ENV_PIXELS) es = Math.sqrt(MAX_ENV_PIXELS / (W * H));
    EW = Math.max(2, Math.round(W * es));
    EH = Math.max(2, Math.round(H * es));

    let as = ARC_SCALE;
    if (W * H * as * as > MAX_ARC_PIXELS) as = Math.sqrt(MAX_ARC_PIXELS / (W * H));
    AW = Math.max(2, Math.round(W * as));
    AH = Math.max(2, Math.round(H * as));

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const mk = (tw: number, th: number) => {
      const t = createTarget(gl, tw, th, 'rgba16f');
      targets.push(t);
      return t;
    };
    envT = mk(EW, EH);
    arcsT = mk(AW, AH);
    pers = [mk(Math.ceil(AW / 2), Math.ceil(AH / 2)), mk(Math.ceil(AW / 2), Math.ceil(AH / 2))];
    b1a = mk(Math.ceil(W / 4), Math.ceil(H / 4));
    b1b = mk(Math.ceil(W / 4), Math.ceil(H / 4));
    b2a = mk(Math.ceil(W / 16), Math.ceil(H / 16));
    b2b = mk(Math.ceil(W / 16), Math.ceil(H / 16));
    stA = mk(Math.ceil(W / 4), Math.ceil(H / 4));
    stB = mk(Math.ceil(W / 4), Math.ceil(H / 4));
    persCur = 0;
  }

  const params = new URLSearchParams(window.location.search);
  const lockedScene = SCENES.findIndex(s => s.name === params.get('scene'));
  const lockedPal = PALETTES.find(p => p.name === params.get('palette')) ?? null;

  let sceneIdx = lockedScene >= 0 ? lockedScene : 0;
  let sceneTime = 0, sceneSeed = Math.random() * 100;
  let beatsInScene = 0;
  let palFrom = lockedPal ?? PALETTES[0], palTo = palFrom, palMix = 1;

  // Phase accumulators (NEVER audio * elapsedTime)
  let animPhase = 0, coronaPhase = 0, camPhase = 0;
  let recoilX = 0, recoilY = 0, recoilZoom = 0;
  let shockRadius = 0, shockIntensity = 0;

  let pulse = 0, kickS = 0, snareS = 0, hatS = 0;
  let bassS = 0, midS = 0, trebleS = 0, energyS = 0;
  let stereoPan = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, dropCooldown = 0;
  let idleTimer = 0, hatCooldown = 0, bridgeFlicker = 0;
  let kickSideFlip = 1;

  const specBars = new Float32Array(32);
  const barLo = new Float32Array(32);
  const barHi = new Float32Array(32).fill(0.3);
  const waveSnap = new Float32Array(64);

  const bolts: Bolt[] = Array.from({ length: MAX_BOLTS }, createBolt);
  let boltCursor = 0;

  const ladderArcs: LadderArc[] = Array.from({ length: MAX_LADDER_ARCS }, () => ({
    active: false, y: -0.58, speedMul: 1, intensity: 1, width: 0.008, seed: 0, arch: 0.07,
  }));

  const sparks = {
    x: new Float32Array(MAX_SPARKS), y: new Float32Array(MAX_SPARKS),
    vx: new Float32Array(MAX_SPARKS), vy: new Float32Array(MAX_SPARKS),
    px: new Float32Array(MAX_SPARKS), py: new Float32Array(MAX_SPARKS),
    age: new Float32Array(MAX_SPARKS), life: new Float32Array(MAX_SPARKS),
    size: new Float32Array(MAX_SPARKS), hot: new Float32Array(MAX_SPARKS),
  };
  let sparkCount = 0;

  // Delicate ambient charged air specks (small, subtle, floating near the electric field)
  const motes = {
    x: new Float32Array(MAX_MOTES), y: new Float32Array(MAX_MOTES),
    vx: new Float32Array(MAX_MOTES), vy: new Float32Array(MAX_MOTES),
    ph: new Float32Array(MAX_MOTES), sz: new Float32Array(MAX_MOTES),
  };
  for (let i = 0; i < MAX_MOTES; i++) {
    motes.x[i] = (Math.random() - 0.5) * 2.4;
    motes.y[i] = -0.55 + Math.random() * 1.65;
    motes.vx[i] = (Math.random() - 0.5) * 0.03;
    motes.vy[i] = 0.012 + Math.random() * 0.035;
    motes.ph[i] = Math.random() * Math.PI * 2;
    motes.sz[i] = 0.0018 + Math.random() * 0.0022;
  }

  const lightPos = new Float32Array(8 * 4);
  const lightCol = new Float32Array(8 * 4);
  let lightCount = 0;

  function resetLights() {
    lightCount = 0;
    lightPos.fill(0);
    lightCol.fill(0);
  }
  function pushLight(x: number, y: number, radius: number, intensity: number, col: V3) {
    if (intensity <= 0.01) return;
    let slot = lightCount;
    if (slot >= 8) {
      let minIdx = 0, minVal = lightPos[3];
      for (let i = 1; i < 8; i++) {
        if (lightPos[i * 4 + 3] < minVal) { minVal = lightPos[i * 4 + 3]; minIdx = i; }
      }
      if (intensity <= minVal) return;
      slot = minIdx;
    } else {
      lightCount++;
    }
    const o = slot * 4;
    lightPos[o] = x; lightPos[o + 1] = y; lightPos[o + 2] = radius; lightPos[o + 3] = intensity;
    lightCol[o] = col[0]; lightCol[o + 1] = col[1]; lightCol[o + 2] = col[2]; lightCol[o + 3] = 1;
  }

  let instCount = 0;
  function emitInst(
    ax: number, ay: number, bx: number, by: number,
    coreW: number, intensity: number, sheath: number, kind: number,
    r: number, g: number, b: number, coreMix: number,
  ) {
    if (instCount >= MAX_INSTANCES || intensity <= 0.002) return;
    const o = instCount++ * INSTANCE_FLOATS;
    instData[o] = ax; instData[o + 1] = ay; instData[o + 2] = bx; instData[o + 3] = by;
    instData[o + 4] = coreW; instData[o + 5] = intensity; instData[o + 6] = sheath; instData[o + 7] = kind;
    instData[o + 8] = r; instData[o + 9] = g; instData[o + 10] = b; instData[o + 11] = coreMix;
  }

  function spawnSparks(x: number, y: number, count: number, speedScale: number, dirX = 0, dirY = 0.25) {
    for (let i = 0; i < count; i++) {
      if (sparkCount >= MAX_SPARKS) break;
      const k = sparkCount++;
      const a = Math.random() * Math.PI * 2;
      const sp = (0.35 + Math.random() * 1.15) * speedScale;
      sparks.x[k] = x; sparks.y[k] = y;
      sparks.px[k] = x; sparks.py[k] = y;
      sparks.vx[k] = Math.cos(a) * sp + dirX * (0.4 + Math.random() * 0.8);
      sparks.vy[k] = Math.sin(a) * sp + dirY * (0.4 + Math.random() * 0.8);
      sparks.age[k] = 0;
      sparks.life[k] = 0.28 + Math.random() * 0.48;
      sparks.size[k] = 0.0028 + Math.random() * 0.0036;
      sparks.hot[k] = 0.75 + Math.random() * 0.65;
    }
  }

  // Procedural branching lightning generator with welded buoyancy per vertex
  function spawnBolt(opts: {
    x0: number; y0: number; x1: number; y1: number;
    kind: number; life: number; intensity: number; width: number;
    jagged: number; archY: number; branches: number;
    anchoredEnd: boolean; colorType: number; sheath?: number; hasImpact?: boolean;
  }) {
    const b = bolts[boltCursor];
    boltCursor = (boltCursor + 1) % MAX_BOLTS;

    b.active = true;
    b.kind = opts.kind;
    b.age = 0;
    b.life = opts.life;
    b.intensity = opts.intensity;
    b.width = opts.width;
    b.sheath = opts.sheath ?? 0.9;
    b.anchoredEnd = opts.anchoredEnd;
    b.colorType = opts.colorType;
    b.segCount = 0;
    b.rootX = opts.x0; b.rootY = opts.y0;
    b.tipX = opts.x1; b.tipY = opts.y1;
    b.hasImpact = opts.hasImpact ?? false;

    const steps = opts.kind === KIND_HAT || opts.kind === KIND_IDLE ? 8 : 16;
    const dx = opts.x1 - opts.x0;
    const dy = opts.y1 - opts.y0;
    const len = Math.hypot(dx, dy) || 0.001;
    const nx = -dy / len, ny = dx / len;

    tmpX[0] = opts.x0; tmpY[0] = opts.y0;
    tmpX[steps] = opts.x1; tmpY[steps] = opts.y1;

    let stride = steps;
    let disp = len * opts.jagged;
    while (stride > 1) {
      const half = stride >> 1;
      for (let i = 0; i < steps; i += stride) {
        const mx = (tmpX[i] + tmpX[i + stride]) * 0.5;
        const my = (tmpY[i] + tmpY[i + stride]) * 0.5;
        const t = (i + half) / steps;
        const env = opts.anchoredEnd ? Math.sin(t * Math.PI) : Math.pow(t, 0.55);
        const jitter = (Math.random() - 0.5) * 2.0 * disp * (0.35 + 0.65 * env);
        tmpX[i + half] = mx + nx * jitter;
        tmpY[i + half] = my + ny * jitter;
      }
      stride = half;
      disp *= 0.54;
    }

    // Apply smooth parabolic/catenary thermal arch across ALL vertices (never a triangular peak!)
    // and compute exact per-vertex buoyancy so trunk & child branches NEVER separate.
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const archEnv = Math.sin(t * Math.PI);
      tmpY[i] += opts.archY * archEnv;
      tmpBuoy[i] = opts.anchoredEnd ? archEnv : t;
    }

    for (let i = 0; i < steps && b.segCount < MAX_SEG_PER_BOLT; i++) {
      const k = b.segCount++;
      const t = (i + 0.5) / steps;
      b.ax[k] = tmpX[i]; b.ay[k] = tmpY[i];
      b.bx[k] = tmpX[i + 1]; b.by[k] = tmpY[i + 1];
      b.wMul[k] = opts.anchoredEnd ? 1.0 - 0.14 * Math.sin(t * Math.PI) : 1.0 - 0.65 * t;
      b.iMul[k] = opts.anchoredEnd ? 1.0 : 1.0 - 0.30 * t;
      b.buoyA[k] = tmpBuoy[i];
      b.buoyB[k] = tmpBuoy[i + 1];
    }

    // 2nd-order and 3rd-order stepped-leader forks (welded seamlessly at parent vertex buoyancy)
    for (let br = 0; br < opts.branches && b.segCount < MAX_SEG_PER_BOLT - 4; br++) {
      const idx = 2 + Math.floor(Math.random() * Math.max(1, steps - 4));
      let px = tmpX[idx], py = tmpY[idx];
      let pBuoy = tmpBuoy[idx];
      const baseAng = Math.atan2(tmpY[Math.min(steps, idx + 1)] - py, tmpX[Math.min(steps, idx + 1)] - px);
      const side = (br % 2 === 0 ? 1 : -1) * (Math.random() < 0.8 ? 1 : -1);
      let ang = baseAng + side * (0.32 + Math.random() * 0.65);
      const bSteps = 3 + Math.floor(Math.random() * 4);
      const segLen = (len * (0.17 + Math.random() * 0.25)) / bSteps;
      let bw = 0.56;
      let bi = 0.72;

      for (let s = 0; s < bSteps && b.segCount < MAX_SEG_PER_BOLT; s++) {
        ang += (Math.random() - 0.5) * 0.65;
        const ex = px + Math.cos(ang) * segLen;
        const ey = py + Math.sin(ang) * segLen + 0.008;
        const eBuoy = pBuoy + 0.08;
        const k = b.segCount++;
        b.ax[k] = px; b.ay[k] = py; b.bx[k] = ex; b.by[k] = ey;
        b.wMul[k] = bw; b.iMul[k] = bi;
        b.buoyA[k] = pBuoy; b.buoyB[k] = eBuoy;

        if (s === 1 && opts.kind !== KIND_HAT && b.segCount < MAX_SEG_PER_BOLT - 2 && Math.random() < 0.68) {
          let tx = ex, ty = ey, tBuoy = eBuoy;
          let tang = ang - side * (0.45 + Math.random() * 0.55);
          for (let ts = 0; ts < 2 && b.segCount < MAX_SEG_PER_BOLT; ts++) {
            tang += (Math.random() - 0.5) * 0.6;
            const tx2 = tx + Math.cos(tang) * segLen * 0.65;
            const ty2 = ty + Math.sin(tang) * segLen * 0.65;
            const tBuoy2 = tBuoy + 0.06;
            const tk = b.segCount++;
            b.ax[tk] = tx; b.ay[tk] = ty; b.bx[tk] = tx2; b.by[tk] = ty2;
            b.wMul[tk] = bw * 0.52; b.iMul[tk] = bi * 0.58;
            b.buoyA[tk] = tBuoy; b.buoyB[tk] = tBuoy2;
            tx = tx2; ty = ty2; tBuoy = tBuoy2;
          }
        }
        px = ex; py = ey; pBuoy = eBuoy;
        bw *= 0.74;
        bi *= 0.78;
      }
    }
  }

  function enterScene(idx: number) {
    sceneIdx = idx;
    sceneTime = 0;
    beatsInScene = 0;
    sceneSeed = Math.random() * 100;
    for (const b of bolts) b.active = false;
    sparkCount = 0;
    if (idx === 3) {
      for (let i = 0; i < MAX_LADDER_ARCS; i++) ladderArcs[i].active = false;
      ladderArcs[0] = { active: true, y: -0.34, speedMul: 0.95, intensity: 0.95, width: 0.008, seed: Math.random() * 50, arch: 0.08 };
      ladderArcs[1] = { active: true, y: 0.24,  speedMul: 1.05, intensity: 0.85, width: 0.0075, seed: Math.random() * 50, arch: 0.13 };
    }
  }

  function pickNextScene(calm: boolean, energeticOnly: boolean): number {
    if (!calm && sceneIdx !== 0 && Math.random() < 0.24) return 0;
    const pool = SCENES.filter(s =>
      s.id !== sceneIdx &&
      (energeticOnly ? s.energetic : calm ? s.calm : true),
    );
    return pool[Math.floor(Math.random() * pool.length)].id;
  }

  // --- Scene-Specific Discharge Choreography (crisp, branched, high-contrast!) ---
  function triggerKickStrike(strength: number, sens: number) {
    const s = Math.min(1.6, strength * sens);
    const reach = 0.72 + 0.55 * energyS + 0.32 * s;
    const sid = sceneIdx;

    kickSideFlip = -kickSideFlip;
    const biasSide = Math.abs(stereoPan) > 0.08
      ? (Math.random() < 0.5 + 0.45 * stereoPan ? 1 : -1)
      : kickSideFlip;

    recoilZoom = Math.min(0.05, recoilZoom + 0.020 * s);
    recoilX += -biasSide * 0.011 * s;
    recoilY -= 0.009 * s;

    if (sid === 0) {
      // MONOLITH: Razor-sharp branched strike from toroid rim to flanking brass sphere
      const sx = biasSide * 0.98, sy = 0.32;
      const ox = biasSide * (0.31 + Math.random() * 0.03), oy = 0.22 + (Math.random() - 0.5) * 0.05;
      spawnBolt({
        x0: ox, y0: oy, x1: sx, y1: sy,
        kind: KIND_KICK, life: 0.22 + 0.08 * s, intensity: 1.05 + 0.75 * s, width: 0.0085 + 0.0038 * s,
        jagged: 0.21, archY: 0.11 + 0.08 * Math.random(), branches: 5 + Math.floor(s * 3),
        anchoredEnd: true, colorType: 0, sheath: 0.95, hasImpact: true,
      });
      spawnSparks(sx, sy, Math.floor(10 + 12 * s), 0.75 + 0.45 * s, -biasSide * 0.35, 0.38);
      // Secondary crown streamer upward from breakout pin
      const topAng = Math.PI * 0.5 + stereoPan * 0.45 + (Math.random() - 0.5) * 0.55;
      const topLen = (0.32 + 0.28 * reach) * (0.78 + 0.35 * Math.random());
      spawnBolt({
        x0: 0, y0: 0.43, x1: Math.cos(topAng) * topLen, y1: 0.43 + Math.sin(topAng) * topLen,
        kind: KIND_KICK, life: 0.18 + 0.06 * s, intensity: 0.85 + 0.65 * s, width: 0.0065 + 0.0028 * s,
        jagged: 0.24, archY: 0.03, branches: 4 + Math.floor(s * 2),
        anchoredEnd: false, colorType: 0, sheath: 0.85,
      });
    } else if (sid === 1) {
      // DUEL: Crisp branched high-voltage bridge jumping directly between the inward brass pins!
      const pinX = 0.76 - 0.435 * 0.84; // exact world X of inward breakout pin tip = 0.395
      const pinY = -0.72 + 0.94 * 0.84; // exact world Y = 0.07
      const arch = 0.14 + 0.22 * s + 0.10 * Math.random();
      spawnBolt({
        x0: -pinX, y0: pinY, x1: pinX, y1: pinY,
        kind: KIND_KICK, life: 0.22 + 0.08 * s, intensity: 1.1 + 0.78 * s, width: 0.0085 + 0.004 * s,
        jagged: 0.20, archY: arch, branches: 5 + Math.floor(s * 3),
        anchoredEnd: true, colorType: 0, sheath: 0.95, hasImpact: true,
      });
      spawnSparks(biasSide * pinX, pinY, Math.floor(12 + 12 * s), 0.75 + 0.45 * s, -biasSide * 0.3, 0.4);
    } else if (sid === 2) {
      // CROWN: 2–3 crisp radial lightning bolts striking the brass Faraday ring posts!
      const strikes = s > 0.78 ? 3 : 2;
      const basePost = Math.floor(Math.random() * 8);
      for (let i = 0; i < strikes; i++) {
        let postIdx = (basePost + i * 3) % 8;
        if (Math.abs(stereoPan) > 0.12 && i === 0) {
          const candidates = stereoPan > 0 ? [0, 7, 1, 6] : [3, 4, 2, 5];
          postIdx = candidates[Math.floor(Math.random() * candidates.length)];
        }
        const a = postIdx * (Math.PI / 4) + Math.PI / 8;
        const ox = Math.cos(a) * 0.335, oy = Math.sin(a) * 0.335;
        const tx = Math.cos(a) * 0.85, ty = Math.sin(a) * 0.85;
        spawnBolt({
          x0: ox, y0: oy, x1: tx, y1: ty,
          kind: KIND_KICK, life: 0.20 + 0.07 * s, intensity: 1.0 + 0.68 * s, width: 0.0075 + 0.0032 * s,
          jagged: 0.22, archY: 0, branches: 4 + Math.floor(s * 2),
          anchoredEnd: true, colorType: 0, sheath: 0.9, hasImpact: true,
        });
        spawnSparks(tx, ty, Math.floor(9 + 8 * s), 0.68 + 0.4 * s, Math.cos(a) * 0.3, Math.sin(a) * 0.3);
      }
    } else if (sid === 3) {
      // LADDER: Respect vertical spacing so arcs never pile up into a white blob at the bottom!
      let minActiveY = 9.0;
      for (let i = 0; i < MAX_LADDER_ARCS; i++) {
        if (ladderArcs[i].active && ladderArcs[i].y < minActiveY) minActiveY = ladderArcs[i].y;
      }
      if (minActiveY > -0.32) {
        let slot = ladderArcs.findIndex(a => !a.active);
        if (slot < 0) {
          slot = 0;
          for (let i = 1; i < MAX_LADDER_ARCS; i++) if (ladderArcs[i].y > ladderArcs[slot].y) slot = i;
        }
        ladderArcs[slot] = {
          active: true, y: -0.54, speedMul: 0.90 + Math.random() * 0.35,
          intensity: 0.95 + 0.65 * s, width: 0.0075 + 0.003 * s,
          seed: Math.random() * 100, arch: 0.055 + 0.05 * s,
        };
      }
      // Crisp forked kick strike higher up on the wide part of the rails
      const fy = 0.0 + Math.random() * 0.68;
      const rx = ladderRailX(fy);
      spawnBolt({
        x0: -rx, y0: fy, x1: rx, y1: fy + stereoPan * 0.08,
        kind: KIND_KICK, life: 0.18 + 0.07 * s, intensity: 0.95 + 0.68 * s, width: 0.008 + 0.0035 * s,
        jagged: 0.20, archY: 0.09 + 0.07 * s, branches: 5,
        anchoredEnd: true, colorType: 0, sheath: 0.9, hasImpact: true,
      });
      spawnSparks(biasSide * rx, fy, Math.floor(10 + 10 * s), 0.72, -biasSide * 0.4, 0.38);
    } else if (sid === 4) {
      // CLOSEUP: Monumental macro filigree discharge erupting from the brass spike!
      const ang = 0.58 + stereoPan * 0.35 + (Math.random() - 0.5) * 0.55;
      const len = 0.78 + 0.62 * reach;
      spawnBolt({
        x0: 0.34, y0: 0.04, x1: 0.34 + Math.cos(ang) * len, y1: 0.04 + Math.sin(ang) * len,
        kind: KIND_KICK, life: 0.22 + 0.09 * s, intensity: 1.05 + 0.75 * s, width: 0.0085 + 0.004 * s,
        jagged: 0.25, archY: 0.07, branches: 6 + Math.floor(s * 3),
        anchoredEnd: false, colorType: 0, sheath: 0.95,
      });
      spawnSparks(0.34, 0.04, Math.floor(10 + 10 * s), 0.8 + 0.4 * s, Math.cos(ang) * 0.6, Math.sin(ang) * 0.6);
    } else {
      // CAGE: Room-spanning forked bolts slamming left/right Faraday pillars or overhead bus
      const hitOverhead = Math.random() < 0.28;
      const ox = hitOverhead ? (Math.random() - 0.5) * 0.22 : biasSide * 0.27;
      const oy = hitOverhead ? 0.18 : 0.07 + (Math.random() - 0.5) * 0.05;
      const tx = hitOverhead ? stereoPan * 0.65 + (Math.random() - 0.5) * 0.75 : biasSide * 1.11;
      const ty = hitOverhead ? 0.77 : -0.10 + Math.random() * 0.72;
      spawnBolt({
        x0: ox, y0: oy, x1: tx, y1: ty,
        kind: KIND_KICK, life: 0.22 + 0.08 * s, intensity: 1.05 + 0.78 * s, width: 0.0085 + 0.0038 * s,
        jagged: 0.22, archY: 0.10, branches: 6 + Math.floor(s * 3),
        anchoredEnd: true, colorType: 0, sheath: 0.95, hasImpact: true,
      });
      spawnSparks(tx, ty, Math.floor(14 + 12 * s), 0.82 + 0.4 * s, hitOverhead ? 0 : -biasSide * 0.45, hitOverhead ? -0.4 : 0.35);
    }
  }

  function triggerSnareWhip(strength: number, sens: number) {
    const s = Math.min(1.5, strength * sens);
    const reach = 0.55 + 0.55 * energyS + 0.35 * s;
    const sid = sceneIdx;
    const dirSide = Math.abs(stereoPan) > 0.1 ? (Math.random() < 0.5 + 0.4 * stereoPan ? 1 : -1) : (Math.random() < 0.5 ? 1 : -1);

    if (sid === 0 || sid === 5) {
      const oy = sid === 0 ? 0.22 : 0.07;
      const ox = dirSide * (sid === 0 ? 0.33 : 0.28);
      const ang = (dirSide > 0 ? 0.32 : Math.PI - 0.32) + (Math.random() - 0.5) * 0.85;
      const len = (0.48 + 0.46 * reach) * (0.8 + 0.35 * Math.random());
      spawnBolt({
        x0: ox, y0: oy, x1: ox + Math.cos(ang) * len, y1: oy + Math.sin(ang) * len,
        kind: KIND_SNARE, life: 0.14 + 0.05 * s, intensity: 0.95 + 0.72 * s, width: 0.0052 + 0.002 * s,
        jagged: 0.29, archY: 0.03, branches: 5 + Math.floor(s * 2),
        anchoredEnd: false, colorType: 1, sheath: 0.8,
      });
      if (s > 0.5) {
        const a2 = (dirSide < 0 ? 0.38 : Math.PI - 0.38) + (Math.random() - 0.5) * 0.75;
        spawnBolt({
          x0: -ox, y0: oy, x1: -ox + Math.cos(a2) * len * 0.78, y1: oy + Math.sin(a2) * len * 0.78,
          kind: KIND_SNARE, life: 0.12 + 0.04 * s, intensity: 0.75 + 0.55 * s, width: 0.0046,
          jagged: 0.30, archY: 0.02, branches: 4, anchoredEnd: false, colorType: 1, sheath: 0.75,
        });
      }
    } else if (sid === 1) {
      for (const side of [-1, 1]) {
        const ox = side * 0.76;
        const ang = Math.PI * 0.5 + side * 0.34 + (Math.random() - 0.5) * 0.55;
        const len = 0.44 + 0.42 * reach;
        spawnBolt({
          x0: ox, y0: 0.16, x1: ox + Math.cos(ang) * len, y1: 0.16 + Math.sin(ang) * len,
          kind: KIND_SNARE, life: 0.14 + 0.05 * s, intensity: 0.90 + 0.65 * s, width: 0.0052,
          jagged: 0.29, archY: 0.04, branches: 4 + Math.floor(s * 2),
          anchoredEnd: false, colorType: 1, sheath: 0.8,
        });
      }
    } else if (sid === 2) {
      const p0 = Math.floor(Math.random() * 8);
      const p1 = (p0 + (Math.random() < 0.5 ? 1 : 7)) % 8;
      const a0 = p0 * (Math.PI / 4) + Math.PI / 8;
      const a1 = p1 * (Math.PI / 4) + Math.PI / 8;
      spawnBolt({
        x0: Math.cos(a0) * 0.85, y0: Math.sin(a0) * 0.85,
        x1: Math.cos(a1) * 0.85, y1: Math.sin(a1) * 0.85,
        kind: KIND_SNARE, life: 0.14 + 0.05 * s, intensity: 0.95 + 0.65 * s, width: 0.0056,
        jagged: 0.26, archY: 0, branches: 4, anchoredEnd: true, colorType: 1, sheath: 0.8, hasImpact: true,
      });
    } else if (sid === 3) {
      const rx = ladderRailX(0.88);
      const ang = (dirSide > 0 ? 0.55 : Math.PI - 0.55) + (Math.random() - 0.5) * 0.65;
      const len = 0.38 + 0.36 * reach;
      spawnBolt({
        x0: dirSide * rx, y0: 0.88, x1: dirSide * rx + Math.cos(ang) * len, y1: 0.88 + Math.sin(ang) * len,
        kind: KIND_SNARE, life: 0.14 + 0.05 * s, intensity: 0.92 + 0.65 * s, width: 0.005,
        jagged: 0.30, archY: 0.03, branches: 4, anchoredEnd: false, colorType: 1, sheath: 0.8,
      });
    } else {
      for (let i = 0; i < 2; i++) {
        const ang = 0.45 + (Math.random() - 0.5) * 1.1;
        const len = 0.44 + 0.42 * reach;
        spawnBolt({
          x0: 0.34, y0: 0.04, x1: 0.34 + Math.cos(ang) * len, y1: 0.04 + Math.sin(ang) * len,
          kind: KIND_SNARE, life: 0.13 + 0.05 * s, intensity: 0.90 + 0.62 * s, width: 0.0048,
          jagged: 0.30, archY: 0.03, branches: 4, anchoredEnd: false, colorType: 1, sheath: 0.8,
        });
      }
    }
  }

  function triggerHatStreamer(strength: number, sens: number, isIdle = false) {
    const s = isIdle ? 0.38 : Math.min(1.2, strength * sens);
    const sid = sceneIdx;
    const len = isIdle
      ? 0.16 + Math.random() * 0.22
      : (0.18 + 0.28 * energyS + 0.18 * s) * (0.72 + 0.48 * Math.random());

    let ox = 0, oy = 0.30, ang = Math.PI * 0.5;
    if (sid === 0 || sid === 5) {
      const sc = sid === 0 ? 1.0 : 0.86;
      const by = sid === 0 ? -0.72 : -0.74;
      if (isIdle && Math.random() < 0.55) {
        // Gentle St. Elmo's brush curling right off the breakout pin in silence!
        ox = 0; oy = by + 1.15 * sc;
        ang = Math.PI * 0.5 + (Math.random() - 0.5) * 0.95;
      } else {
        const rimT = (Math.random() - 0.5) * 2.0;
        ox = rimT * 0.33 * sc;
        oy = by + (0.94 + Math.sqrt(Math.max(0, 1 - rimT * rimT)) * 0.104) * sc;
        ang = Math.PI * 0.5 - rimT * 1.15 + stereoPan * 0.35 + (Math.random() - 0.5) * 0.4;
      }
    } else if (sid === 1) {
      const side = Math.random() < 0.5 + 0.35 * stereoPan ? 1 : -1;
      const t = (Math.random() - 0.5) * 2.0;
      ox = side * 0.76 + t * 0.27;
      oy = 0.07 + 0.085 * Math.sqrt(Math.max(0, 1 - t * t));
      ang = Math.PI * 0.5 - t * 1.0 + (Math.random() - 0.5) * 0.5;
    } else if (sid === 2) {
      ang = Math.random() * Math.PI * 2;
      ox = Math.cos(ang) * 0.335;
      oy = Math.sin(ang) * 0.335;
      ang += stereoPan * 0.25 + (Math.random() - 0.5) * 0.35;
    } else if (sid === 3) {
      const side = Math.random() < 0.5 ? 1 : -1;
      const y = -0.30 + Math.random() * 1.10;
      ox = side * ladderRailX(y); oy = y;
      ang = (side > 0 ? 0.35 : Math.PI - 0.35) + (Math.random() - 0.5) * 0.9;
    } else {
      if (Math.random() < 0.65) {
        ox = 0.34; oy = 0.04;
        ang = 0.72 + (Math.random() - 0.5) * 1.35;
      } else {
        const a = 0.65 + Math.random() * 1.05;
        ox = -0.34 + Math.cos(a) * 1.08;
        oy = -1.24 + Math.sin(a) * 1.08;
        ang = a + (Math.random() - 0.5) * 0.45;
      }
    }

    spawnBolt({
      x0: ox, y0: oy, x1: ox + Math.cos(ang) * len, y1: oy + Math.sin(ang) * len,
      kind: isIdle ? KIND_IDLE : KIND_HAT,
      life: isIdle ? 0.16 + Math.random() * 0.12 : 0.08 + Math.random() * 0.06,
      intensity: isIdle ? 0.62 + Math.random() * 0.28 : 0.62 + 0.52 * s,
      width: isIdle ? 0.0034 : 0.0036 + 0.0016 * s,
      jagged: 0.30, archY: 0.02, branches: isIdle ? 3 : 2 + Math.floor(Math.random() * 2),
      anchoredEnd: false, colorType: 2, sheath: 0.75,
    });
  }

  function triggerOverdriveCascade(sens: number, isDrop: boolean) {
    shockRadius = 0.08;
    shockIntensity = isDrop ? 0.95 : 0.58;
    recoilZoom = Math.min(0.065, recoilZoom + (isDrop ? 0.042 : 0.024));

    const s = Math.min(1.6, (isDrop ? 1.35 : 0.95) * sens);
    if (sceneIdx === 0) {
      for (const side of [-1, 1]) {
        spawnBolt({
          x0: side * 0.32, y0: 0.22, x1: side * 0.98, y1: 0.32,
          kind: KIND_KICK, life: 0.30, intensity: 1.35 * s, width: 0.011,
          jagged: 0.21, archY: 0.15, branches: 6, anchoredEnd: true, colorType: 0, sheath: 1.05, hasImpact: true,
        });
        spawnSparks(side * 0.98, 0.32, 20, 1.05, -side * 0.4, 0.45);
      }
      spawnBolt({
        x0: 0, y0: 0.43, x1: stereoPan * 0.45, y1: 0.98,
        kind: KIND_KICK, life: 0.28, intensity: 1.2 * s, width: 0.009,
        jagged: 0.24, archY: 0.0, branches: 6, anchoredEnd: false, colorType: 1, sheath: 0.95,
      });
    } else if (sceneIdx === 1) {
      const pinX = 0.76 - 0.435 * 0.84;
      const pinY = -0.72 + 0.94 * 0.84;
      for (let i = 0; i < 3; i++) {
        spawnBolt({
          x0: -pinX, y0: pinY, x1: pinX, y1: pinY,
          kind: KIND_KICK, life: 0.30, intensity: (1.2 - i * 0.18) * s, width: 0.010 - i * 0.002,
          jagged: 0.20 + i * 0.04, archY: 0.08 + i * 0.14, branches: 5,
          anchoredEnd: true, colorType: i === 2 ? 1 : 0, sheath: 1.0, hasImpact: i === 0,
        });
      }
      spawnSparks(-pinX, pinY, 16, 0.95, 0.4, 0.4);
      spawnSparks( pinX, pinY, 16, 0.95, -0.4, 0.4);
    } else if (sceneIdx === 2) {
      const step = isDrop ? 1 : 2;
      for (let k = 0; k < 8; k += step) {
        const a = k * (Math.PI / 4) + Math.PI / 8;
        const tx = Math.cos(a) * 0.85, ty = Math.sin(a) * 0.85;
        spawnBolt({
          x0: Math.cos(a) * 0.335, y0: Math.sin(a) * 0.335, x1: tx, y1: ty,
          kind: KIND_KICK, life: 0.26, intensity: 1.05 * s, width: 0.0085,
          jagged: 0.22, archY: 0, branches: 3, anchoredEnd: true, colorType: k % 2, sheath: 0.9, hasImpact: true,
        });
        spawnSparks(tx, ty, 7, 0.8, Math.cos(a) * 0.3, Math.sin(a) * 0.3);
      }
    } else if (sceneIdx === 5) {
      for (const side of [-1, 1]) {
        const ty = 0.05 + Math.random() * 0.45;
        spawnBolt({
          x0: side * 0.27, y0: 0.07, x1: side * 1.11, y1: ty,
          kind: KIND_KICK, life: 0.30, intensity: 1.35 * s, width: 0.0105,
          jagged: 0.22, archY: 0.13, branches: 6, anchoredEnd: true, colorType: 0, sheath: 1.0, hasImpact: true,
        });
        spawnSparks(side * 1.11, ty, 20, 1.05, -side * 0.45, 0.38);
      }
      spawnBolt({
        x0: 0, y0: 0.25, x1: stereoPan * 0.4, y1: 0.77,
        kind: KIND_KICK, life: 0.26, intensity: 1.15 * s, width: 0.009,
        jagged: 0.23, archY: 0, branches: 5, anchoredEnd: true, colorType: 1, sheath: 0.95, hasImpact: true,
      });
    } else {
      triggerKickStrike(1.3, sens);
      triggerSnareWhip(1.1, sens);
    }
  }

  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const sm = (prev: number, v: number, s: number) => prev + (Math.min(1.6, v * sens) - prev) * (1 - tau(s));

    kickS = sm(kickS, audio.onsets.kick.envelope, 0.045);
    snareS = sm(snareS, audio.onsets.snare.envelope, 0.045);
    hatS = sm(hatS, audio.onsets.hat.envelope, 0.038);
    bassS = sm(bassS, audio.bands.bass, 0.10);
    midS = sm(midS, audio.bands.mid, 0.12);
    trebleS = sm(trebleS, audio.bands.treble, 0.09);

    const targetEnergy = audio.silent ? 0 : Math.min(1.2, audio.level.rms * sens * 2.1);
    energyS += (targetEnergy - energyS) * (1 - tau(0.28));

    const st = audio.stereo();
    let eL = 0, eR = 0;
    for (let i = 0; i < st.left.length; i += 8) {
      eL += st.left[i] * st.left[i];
      eR += st.right[i] * st.right[i];
    }
    const rmsL = Math.sqrt(eL / (st.left.length / 8));
    const rmsR = Math.sqrt(eR / (st.right.length / 8));
    const panRaw = (rmsR - rmsL) / (rmsR + rmsL + 0.015);
    stereoPan += (Math.max(-1, Math.min(1, panRaw * 2.2)) - stereoPan) * (1 - tau(0.14));

    const wf = audio.waveformFloat({ fftSize: 512 });
    const step = Math.max(1, Math.floor(wf.length / waveSnap.length));
    for (let i = 0; i < waveSnap.length; i++) {
      const target = audio.silent ? 0 : wf[i * step] * sens;
      waveSnap[i] += (target - waveSnap[i]) * (1 - tau(0.035));
    }

    const spec = audio.spectrum({ fftSize: 1024, smoothing: 0.72 });
    const fall = 1 - tau(0.14), loRise = 1 - tau(1.4), hiFall = 1 - tau(2.4);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(200, i / 32));
      const b = Math.max(a + 1, Math.floor(2 * Math.pow(200, (i + 1) / 32)));
      const x = (avg(spec, a, b) / 255) * (0.9 + i / 58);
      barLo[i] = x < barLo[i] ? x : barLo[i] + (x - barLo[i]) * loRise;
      barHi[i] = x > barHi[i] ? x : barHi[i] + (x - barHi[i]) * hiFall;
      const rng = Math.max(0.12, barHi[i] - barLo[i]);
      const v = Math.min(1, Math.max(0, 0.06 + ((x - barLo[i]) / rng) * 0.94) * Math.min(1, x * 3) * sens);
      specBars[i] = v > specBars[i] ? v : specBars[i] + (v - specBars[i]) * fall;
    }

    const calm = audio.silent || audio.beat.confidence < 0.3 || energyS < 0.16;

    let firedPrimary = false;
    if (beatHit(audio)) {
      const bst = beatStrength(audio);
      const scaled = Math.min(1.4, bst * sens);
      pulse = Math.max(pulse, Math.min(1.2, scaled));

      if (bst >= STRONG_BEAT) {
        beatsInScene++;
        const isDownbeat = audio.beat.downbeat || (audio.beat.isBeat && audio.beat.barBeat === 0);

        const needBeats = energyS > 0.55 ? Math.max(12, SCENES[sceneIdx].beats - 8) : SCENES[sceneIdx].beats;
        if (lockedScene < 0 && beatsInScene >= needBeats && (isDownbeat || beatsInScene >= needBeats + 8)) {
          enterScene(pickNextScene(calm, false));
        }

        if (isDownbeat && energyS > 0.28) {
          triggerOverdriveCascade(sens, false);
          firedPrimary = true;
        } else {
          triggerKickStrike(bst, sens);
          firedPrimary = true;
        }
      } else if (bst > 0.14) {
        triggerHatStreamer(bst * 1.5, sens, false);
        if (bst > 0.28) triggerSnareWhip(bst * 0.85, sens);
      }
    }

    if (!firedPrimary && audio.onsets.kick.hit && !audio.silent && energyS > 0.12) {
      const ks = Math.min(1.1, audio.onsets.kick.strength * 0.55);
      if (ks > 0.30) {
        pulse = Math.max(pulse, Math.min(1.0, ks * sens * 0.85));
        triggerKickStrike(ks, sens);
      }
    }
    if (audio.onsets.snare.hit && !audio.silent && energyS > 0.10) {
      const ss = Math.min(1.2, audio.onsets.snare.strength * 0.65);
      if (ss > 0.22) triggerSnareWhip(ss, sens);
    }

    hatCooldown -= dt;
    if ((audio.onsets.hat.hit || hatS > 0.45) && !audio.silent && hatCooldown <= 0) {
      const cnt = hatS > 0.7 ? 2 : 1;
      for (let i = 0; i < cnt; i++) triggerHatStreamer(Math.max(0.45, audio.onsets.hat.strength * 0.5 + hatS * 0.5), sens, false);
      hatCooldown = 0.055;
    }

    const rms = audio.silent ? 0 : audio.level.rms;
    if (eFast < 0) {
      if (rms > 0) eFast = eSlow = rms;
    } else {
      eFast += (rms - eFast) * (1 - tau(0.32));
      eSlow += (rms - eSlow) * (1 - tau(6.5));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01
      ? Math.min(1, Math.max(0, (eFast / eSlow - 1.14) * 3.0)) * Math.min(1, Math.max(0, (eWarm - 3.0) / 3.0))
      : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.14 : 0.85));
    dropCooldown = Math.max(0, dropCooldown - dt);

    if (drop > 0.62 && dropArmed && !calm && dropCooldown <= 0) {
      dropArmed = false;
      dropCooldown = 4.0;
      if (!lockedPal) {
        palFrom = palMix >= 1 ? palTo : mixPalette(palFrom, palTo, palMix);
        palTo = Math.random() < 0.45 ? pickPalette(palTo.name) : PALETTES[0];
        palMix = palTo === palFrom ? 1 : 0;
      }
      if (lockedScene < 0) enterScene(pickNextScene(false, true));
      triggerOverdriveCascade(sens, true);
    }
    if (drop < 0.25) dropArmed = true;

    if (lockedScene < 0 && calm && sceneTime > 22 / Math.max(0.35, speed)) {
      enterScene(pickNextScene(true, false));
    }

    // Idle / Quiet St. Elmo's Fire brush corona (keeps silence & quiet music alive and atmospheric!)
    idleTimer -= dt * speed * (0.9 + 1.6 * energyS);
    if (idleTimer <= 0) {
      triggerHatStreamer(0.38 + 0.5 * energyS, sens, energyS < 0.14);
      if (audio.silent && Math.random() < 0.45) triggerHatStreamer(0.32, sens, true);
      else if (energyS > 0.25 && Math.random() < 0.55) triggerHatStreamer(0.5 + 0.4 * energyS, sens, false);
      idleTimer = audio.silent ? 0.16 + Math.random() * 0.20 : 0.08 + Math.random() * 0.14;
    }

    pulse *= tau(0.14);
    recoilX *= tau(0.16);
    recoilY *= tau(0.16);
    recoilZoom *= tau(0.18);
    if (shockIntensity > 0.002) {
      shockRadius += dt * speed * 1.85;
      shockIntensity *= tau(0.28);
    }
    palMix = Math.min(1, palMix + dt / 1.8);
    animPhase += dt * speed * (0.28 + 0.90 * energyS);
    coronaPhase += dt * speed * (0.85 + 2.1 * trebleS + 1.4 * hatS);
    camPhase += dt * speed * (0.20 + 0.24 * energyS);
    bridgeFlicker += dt * speed * (12.0 + 18.0 * energyS);
  }

  function buildInstances(pal: Palette, dt: number, speed: number, sens: number, silent: boolean) {
    instCount = 0;
    resetLights();
    const sid = sceneIdx;

    // Steady low-voltage idle illumination on toroids so silence looks sculptural & alive
    const idleHum = 0.88 + 0.12 * Math.sin(coronaPhase * 3.1);
    const torLightBase = (0.36 * idleHum) + 0.52 * energyS + 0.92 * pulse + 0.35 * kickS;

    if (sid === 0) {
      pushLight(0.0, 0.36, 0.68, torLightBase, pal.plasma);
      emitInst(0.0, 0.43, 0.0, 0.43, 0.015 + 0.011 * pulse, 0.55 * idleHum + 0.65 * energyS + 0.85 * pulse, 0.85, 2,
        pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.60);
    } else if (sid === 1) {
      const pinX = 0.76 - 0.435 * 0.84;
      const pinY = -0.72 + 0.94 * 0.84;
      const lGain = 1.0 - 0.42 * stereoPan;
      const rGain = 1.0 + 0.42 * stereoPan;
      pushLight(-0.68, 0.14, 0.58, torLightBase * lGain, pal.plasma);
      pushLight( 0.68, 0.14, 0.58, torLightBase * rGain, pal.plasma);

      // Continuous live waveform-modulated catenary bridge between the inward brass pins!
      const segs = 28;
      const archH = (silent ? 0.06 : 0.10) + 0.15 * energyS + 0.11 * bassS + 0.07 * pulse;
      const bridgeInt = (silent ? 0.34 : 0.52) + 0.78 * energyS + 0.68 * pulse;
      const bridgeW = (silent ? 0.0038 : 0.0048) + 0.0035 * energyS + 0.0025 * pulse;
      let px = -pinX, py = pinY;
      for (let i = 1; i <= segs; i++) {
        const t = i / segs;
        const env = Math.sin(t * Math.PI);
        const x = -pinX + 2 * pinX * t;
        const wf = waveSnap[Math.min(63, Math.floor(t * 63))] * (0.08 + 0.11 * energyS);
        const jit = Math.sin(t * 23.0 + bridgeFlicker) * 0.016 + Math.cos(t * 47.0 - bridgeFlicker * 1.4) * 0.010;
        const panTilt = stereoPan * (t - 0.5) * 0.14;
        const y = pinY + env * (archH + wf + jit) + panTilt;
        emitInst(px, py, x, y, bridgeW, bridgeInt, 0.9, 0, pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.72);
        px = x; py = y;
      }
      pushLight(stereoPan * 0.22, pinY + archH, 0.62, 0.35 + 0.85 * energyS + 0.75 * pulse, pal.plasma);
      emitInst(-pinX, pinY, -pinX, pinY, 0.014 + 0.009 * pulse, 0.5 + 0.65 * energyS, 0.85, 2, pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.55);
      emitInst( pinX, pinY,  pinX, pinY, 0.014 + 0.009 * pulse, 0.5 + 0.65 * energyS, 0.85, 2, pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.55);
    } else if (sid === 2) {
      // CROWN: Center toroid illumination + 16 radial forked spectrum corona tendrils!
      pushLight(0.0, 0.0, 0.72, torLightBase * 0.92, pal.plasma);
      const nRays = 16;
      for (let i = 0; i < nRays; i++) {
        const spv = specBars[i * 2];
        const a = (i / nRays) * Math.PI * 2 + animPhase * 0.14;
        const stereoBoost = 1.0 + stereoPan * Math.cos(a) * 0.45;
        const reach = 0.07 + (0.28 * spv + 0.15 * energyS + 0.12 * pulse) * stereoBoost;
        const segs = 7;
        let px = Math.cos(a) * 0.336, py = Math.sin(a) * 0.336;
        const nx = -Math.sin(a), ny = Math.cos(a);
        const intensity = (0.26 + 0.72 * spv + 0.42 * pulse) * (silent ? 0.5 : 1.0);
        for (let s = 1; s <= segs; s++) {
          const t = s / segs;
          const rr = 0.336 + reach * t;
          const wig = Math.sin(t * 17.0 + coronaPhase * 2.5 + i * 2.3) * 0.025 * t
                    + Math.cos(t * 31.0 - coronaPhase * 1.9 + i * 4.1) * 0.012 * t;
          const x = Math.cos(a) * rr + nx * wig;
          const y = Math.sin(a) * rr + ny * wig;
          emitInst(px, py, x, y, 0.0038 * (1.0 - 0.58 * t), intensity * (1.0 - 0.42 * t), 0.75, 0,
            pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.62);
          // Organic little side-twig halfway along active spectrum rays
          if (s === 4 && spv > 0.32) {
            const sideSign = i % 2 === 0 ? 1 : -1;
            const fa = a + sideSign * 0.52;
            const fl = reach * 0.24;
            emitInst(x, y, x + Math.cos(fa) * fl, y + Math.sin(fa) * fl, 0.0022, intensity * 0.48, 0.65, 0,
              pal.snare[0], pal.snare[1], pal.snare[2], 0.52);
          }
          px = x; py = y;
        }
      }
    } else if (sid === 3) {
      // LADDER: Climbing waveform-modulated arcs between diverging brass horn electrodes!
      let activeCount = 0;
      const climbRate = dt * speed * (0.42 + 0.75 * energyS + 0.42 * pulse);
      for (let i = 0; i < MAX_LADDER_ARCS; i++) {
        const la = ladderArcs[i];
        if (!la.active) continue;
        activeCount++;
        la.y += climbRate * la.speedMul;
        if (la.y > 0.91) {
          const topX = ladderRailX(0.90);
          spawnSparks(-topX, 0.90, 6, 0.58, 0.22, 0.38);
          spawnSparks( topX, 0.90, 6, 0.58, -0.22, 0.38);
          la.active = false;
          continue;
        }
        const tH = Math.max(0, Math.min(1, (la.y + 0.72) / 1.62));
        // Gentle ramp at the narrow bottom & clean fade at the top (no blown-out bottom fireball!)
        const fadeBot = Math.min(1, Math.max(0.45, (la.y + 0.66) / 0.36));
        const fadeTop = tH > 0.84 ? 1.0 - (tH - 0.84) / 0.16 : 1.0;
        const rx = ladderRailX(la.y);
        const segs = 22;
        const arch = la.arch + tH * (0.14 + 0.11 * energyS);
        const bright = la.intensity * fadeBot * fadeTop * (0.65 + 0.45 * energyS + 0.48 * pulse);
        let px = -rx, py = la.y;
        for (let s = 1; s <= segs; s++) {
          const u = s / segs;
          const env = Math.sin(u * Math.PI);
          const x = -rx + 2.0 * rx * u;
          const wf = waveSnap[Math.min(63, Math.floor(u * 63))] * (0.065 + 0.10 * energyS);
          const jit = Math.sin(u * 21.0 + bridgeFlicker * 1.2 + la.seed) * 0.020
                    + Math.cos(u * 39.0 - bridgeFlicker * 1.8 + la.seed * 2.1) * 0.011;
          const y = la.y + env * (arch + wf + jit) + stereoPan * (u - 0.5) * 0.10;
          emitInst(px, py, x, y, la.width * (0.78 + 0.28 * env), bright, 0.9, 0,
            pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.74);
          px = x; py = y;
        }
        // Tight, crisp contact roots clinging to the brass rails
        emitInst(-rx, la.y, -rx, la.y, 0.010, bright * 0.55, 0.75, 2, pal.core[0], pal.core[1], pal.core[2], 0.65);
        emitInst( rx, la.y,  rx, la.y, 0.010, bright * 0.55, 0.75, 2, pal.core[0], pal.core[1], pal.core[2], 0.65);
        pushLight(stereoPan * rx * 0.3, la.y + arch * 0.6, 0.52, bright * 0.65, pal.plasma);
      }
      if (activeCount === 0) {
        ladderArcs[0] = {
          active: true, y: -0.54, speedMul: 0.75,
          intensity: silent ? 0.58 : 0.85 + 0.42 * energyS,
          width: 0.0065 + 0.0025 * energyS, seed: Math.random() * 100, arch: 0.055,
        };
      }
    } else if (sid === 4) {
      pushLight(0.34, 0.06, 0.76, torLightBase * 1.05, pal.plasma);
      emitInst(0.34, 0.04, 0.34, 0.04, 0.018 + 0.014 * pulse, 0.65 * idleHum + 0.78 * energyS + 0.95 * pulse, 0.95, 2,
        pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.68);
    } else {
      pushLight(0.0, 0.16, 0.68, torLightBase, pal.plasma);
      emitInst(0.0, 0.25, 0.0, 0.25, 0.014 + 0.010 * pulse, 0.55 * idleHum + 0.62 * energyS + 0.82 * pulse, 0.85, 2,
        pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.60);
    }

    // 2. Update & Emit All Active Procedural Branching Bolts (coherent welded buoyancy!)
    const driftUp = dt * speed * 0.15;
    for (let i = 0; i < MAX_BOLTS; i++) {
      const b = bolts[i];
      if (!b.active) continue;
      b.age += dt;
      if (b.age >= b.life) { b.active = false; continue; }

      const prog = b.age / b.life;
      const strikeEnv = prog < 0.16 ? (0.85 + 0.35 * (prog / 0.16)) : Math.pow(1.0 - (prog - 0.16) / 0.84, 1.55);
      const shimmer = 0.88 + 0.12 * Math.sin(b.age * 115.0 + i * 3.7);
      const curInt = b.intensity * strikeEnv * shimmer;
      const curW = b.width * (1.08 - 0.40 * prog);
      const coreMix = Math.max(0.22, 0.82 - 0.52 * prog);

      const col = b.colorType === 1 ? pal.snare : b.colorType === 2 ? pal.ozone : pal.plasma;
      const r = col[0] * (1.0 - 0.15 * prog);
      const g = col[1] * (1.0 - 0.32 * prog);
      const bl = col[2] * (1.0 + 0.10 * prog);

      for (let s = 0; s < b.segCount; s++) {
        // Every connected vertex drifts smoothly with its exact welded buoyancy value
        b.ay[s] += driftUp * b.buoyA[s];
        b.by[s] += driftUp * b.buoyB[s];
        emitInst(
          b.ax[s], b.ay[s], b.bx[s], b.by[s],
          curW * b.wMul[s], curInt * b.iMul[s], b.sheath, 0,
          r, g, bl, coreMix,
        );
      }

      if (b.kind === KIND_KICK || b.kind === KIND_SNARE) {
        const midIdx = Math.min(b.segCount - 1, 7);
        const mx = (b.ax[midIdx] + b.bx[midIdx]) * 0.5;
        const my = (b.ay[midIdx] + b.by[midIdx]) * 0.5;
        pushLight(mx, my, 0.72, curInt * 0.55, col);
        if (b.hasImpact) {
          pushLight(b.tipX, b.tipY, 0.48, curInt * 0.72, pal.core);
          // Tight crisp impact arc root (never a giant white blob!)
          emitInst(b.tipX, b.tipY, b.tipX, b.tipY, curW * 1.45, curInt * 0.65, 1.0, 2,
            pal.core[0], pal.core[1], pal.core[2], 0.78);
        }
        emitInst(b.rootX, b.rootY, b.rootX, b.rootY, curW * 1.15, curInt * 0.48, 0.8, 2,
          col[0], col[1], col[2], 0.68);
      }
    }

    // 3. Update & Emit Incandescent Metal Sparks (gravity + drag + glossy floor bounce)
    const floorY = SCENES[sid].floorY;
    const drag = Math.exp(-dt * 2.5);
    let write = 0;
    for (let i = 0; i < sparkCount; i++) {
      const age = sparks.age[i] + dt;
      const life = sparks.life[i];
      if (age >= life) continue;

      let x = sparks.x[i], y = sparks.y[i];
      const px = x, py = y;
      let vx = sparks.vx[i] * drag;
      let vy = sparks.vy[i] * drag - 1.65 * dt;
      x += vx * dt * speed;
      y += vy * dt * speed;

      if (floorY > -5.0 && y < floorY) {
        y = floorY + (floorY - y) * 0.35;
        vy = Math.abs(vy) * 0.42;
        vx *= 0.72;
      }

      sparks.x[write] = x; sparks.y[write] = y;
      sparks.px[write] = px; sparks.py[write] = py;
      sparks.vx[write] = vx; sparks.vy[write] = vy;
      sparks.age[write] = age; sparks.life[write] = life;
      sparks.size[write] = sparks.size[i]; sparks.hot[write] = sparks.hot[i];
      write++;

      const t = age / life;
      const fade = (1.0 - t) * (1.0 - t);
      const sr = pal.spark[0] * (1.15 - 0.25 * t);
      const sg = pal.spark[1] * (1.05 - 0.58 * t);
      const sb = pal.spark[2] * (1.10 - 0.85 * t);
      emitInst(px, py, x, y, sparks.size[i] * (1.0 - 0.35 * t), sparks.hot[i] * fade * 1.85, 0.5, 1,
        sr, sg, sb, 0.62 * (1.0 - t));
    }
    sparkCount = write;

    // 4. Subtle Charged Air Dust Specks (fine, restrained, clipped above the floor!)
    const moteBoost = sid === 4 ? 1.35 : (0.55 + 0.45 * energyS);
    for (let i = 0; i < MAX_MOTES; i++) {
      let x = motes.x[i] + (motes.vx[i] + Math.sin(animPhase * 0.6 + motes.ph[i]) * 0.02 + stereoPan * 0.025) * dt * speed;
      let y = motes.y[i] + motes.vy[i] * dt * speed * (0.65 + 0.8 * energyS);
      const minY = floorY > -5.0 ? floorY + 0.06 : -0.98;
      if (y > 1.12 || y < minY) { y = minY + Math.random() * 0.25; x = (Math.random() - 0.5) * 2.4; }
      if (x > 1.65) x = -1.65;
      if (x < -1.65) x = 1.65;
      motes.x[i] = x; motes.y[i] = y;
      const tw = 0.40 + 0.60 * Math.sin(coronaPhase * 1.3 + motes.ph[i] * 3.0);
      const mInt = 0.065 * tw * moteBoost * Math.min(1.3, 0.7 + 0.4 * sens);
      emitInst(x, y, x, y, motes.sz[i] * (sid === 4 ? 1.35 : 1.0), mInt, 0.5, 1,
        pal.plasma[0], pal.plasma[1], pal.plasma[2], 0.25);
    }
  }

  function writeUniforms(pal: Palette, scale: number, hueDeg: number, dt: number, speed: number) {
    const sc = SCENES[sceneIdx];
    const fit = Math.min(1, 0.46 + 0.54 * (aspect / 1.55));
    const push = 1.0 + Math.min(0.11, sceneTime * 0.0055);
    const zoom = sc.baseZoom * fit * scale * push * (1.0 + recoilZoom);
    const camX = Math.sin(camPhase * 0.62 + sceneSeed) * 0.042 + stereoPan * 0.045 + recoilX;
    const camY = Math.cos(camPhase * 0.48 + sceneSeed * 1.7) * 0.024 + recoilY;
    const roll = Math.sin(camPhase * 0.37 + sceneSeed) * 0.016 + stereoPan * 0.014;

    uData.set([W, H, aspect, 2 / H], 0);
    uData.set([camX, camY, zoom, roll], 4);
    uData.set([animPhase, coronaPhase, camPhase, sceneTime], 8);
    uData.set([energyS, pulse, kickS, snareS], 12);
    uData.set([hatS, bassS, midS, trebleS], 16);
    uData.set([stereoPan, drop, shockRadius, shockIntensity], 20);
    uData.set([sceneIdx, sc.floorY, scale, sceneSeed], 24);

    // Restrained filmic exposure, crisp bloom & tasteful anamorphic streaks
    const exposure = 1.12 + 0.10 * energyS;
    const bloomGain = 0.46 + 0.16 * energyS + 0.14 * pulse;
    const streakGain = 0.14 + 0.22 * pulse + 0.26 * drop + 0.10 * kickS;
    uData.set([exposure, bloomGain, streakGain, 0.022], 28);

    const ca = 0.0014 + 0.0034 * pulse + 0.0022 * kickS;
    const persistDecay = Math.exp(-dt / (0.105 + 0.035 * energyS));
    const buoyancyUv = dt * speed * (0.042 + 0.048 * energyS);
    const hueRad = (hueDeg * Math.PI) / 180;
    uData.set([ca, persistDecay, buoyancyUv, hueRad], 32);

    uData.set([pal.core[0], pal.core[1], pal.core[2], 0], 36);
    uData.set([pal.plasma[0], pal.plasma[1], pal.plasma[2], 0], 40);
    uData.set([pal.ozone[0], pal.ozone[1], pal.ozone[2], 0], 44);
    uData.set([pal.spark[0], pal.spark[1], pal.spark[2], 0], 48);
    uData.set([pal.bg[0], pal.bg[1], pal.bg[2], 0.56], 52);

    uData.set(lightPos, 56);
    uData.set(lightCol, 88);
    uData.set(specBars, 120);
    ubo.upload();
  }

  enterScene(sceneIdx);

  return app.instance({
    resize(w, h, dpr) { buildTargets(w, h, dpr); },
    frame({ audio, settings, dt }) {
      const sens = Math.max(0.1, Math.min(3, settings.sensitivity));
      const speed = Math.max(0.1, Math.min(3, settings.speed));
      const scale = Math.max(0.5, Math.min(3, settings.scale));
      const hue = settings.hueShift % 360;

      sceneTime += dt;
      readAudio(audio, sens, speed, dt);

      const pal = palMix >= 1 ? palTo : mixPalette(palFrom, palTo, palMix);
      buildInstances(pal, dt, speed, sens, audio.silent);
      writeUniforms(pal, scale, hue, dt, speed);

      if (instCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, instData.subarray(0, instCount * INSTANCE_FLOATS));
      }

      // Pass 1: Single-pass 3D-shaded chamber & Tesla coil apparatus
      passes.draw(envT, prog.env);

      // Pass 2: Additive HDR instanced plasma arcs, sparks & flares
      passes.drawInstanced(arcsT, prog.arcs, instVao, 6, instCount, { clear: true, additive: true });

      // Pass 3: Rising ionized-air thermal persistence (ping-pong)
      const pSrc = pers[persCur];
      const pDst = pers[1 - persCur];
      passes.draw(pDst, prog.persist, [arcsT.tex, pSrc.tex]);
      persCur = 1 - persCur;

      // Pass 4: Two-level HDR bloom + anamorphic horizontal lens streaks
      passes.draw(b1a, prog.down1, [envT.tex, arcsT.tex, pDst.tex]);
      passes.draw(b1b, prog.blurH, [b1a.tex]);
      passes.draw(b1a, prog.blurV, [b1b.tex]);

      passes.draw(b2a, prog.down, [b1a.tex]);
      passes.draw(b2b, prog.blurH, [b2a.tex]);
      passes.draw(b2a, prog.blurV, [b2b.tex]);

      passes.draw(stA, prog.streak1, [b1a.tex]);
      passes.draw(stB, prog.streak2, [stA.tex]);

      // Pass 5: Final composite with perspective floor reflections, ACES tone map & hue shift
      passes.draw(null, prog.final, [envT.tex, arcsT.tex, pDst.tex, b1a.tex, b2a.tex, stB.tex]);
    },
    dispose() {
      for (const t of targets) deleteTarget(gl, t);
      targets = [];
      gl.deleteBuffer(instBuf);
    },
  });
};

export default TeslaCoilGemini;
