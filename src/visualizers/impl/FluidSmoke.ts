/**
 * Fluid Smoke — Optical Wind-Tunnel & Theatrical Fresnel Studio (raw WebGL2 + GLSL).
 *
 * Physical medium: high-speed studio smoke photography & aerodynamic light-sheet imaging.
 * Real incompressible Navier-Stokes smoke (vorticity confinement, warm-started Jacobi pressure
 * projection, MacCormack error-corrected advection, no-slip solid obstacle boundary) is fired
 * from audio-steered nozzles into a pitch-black studio crossed by two visible theatrical Fresnel
 * light cones (warm key + cool rim slit). A dedicated Beer-Lambert volumetric transmittance pass
 * carves live dark shadow shafts through the visible light beams behind dense plumes, while
 * 16,384 backlit aerosol motes ride the exact Navier-Stokes streamlines.
 *
 * URL overrides:
 *   ?mode=vortex|tunnel|incense|jets
 *   ?palette=amber|ember|sodium|neon|silver
 *   ?shot=wide|macro|low|drift
 *   ?drop=1
 *
 * Passes per frame:
 *   curl → velocity (advect + vorticity + buoyancy + nozzles + snare shear + drop ring + obstacle)
 *   → divergence → pressure (14× warm-started Jacobi) → project
 *   → dye MacCormack (forward + error-corrected clamp + waveform-pleated injection)
 *   → volumetric Beer-Lambert transmittance + 5-tap smooth filter
 *   → mote GPU advection
 *   → full-res HDR lit smoke + shadowed Fresnel cones + obstacle silhouette
 *   → additive backlit aerosol motes/embers
 *   → 4-level HDR bloom pyramid → film finish (ACES, lateral CA, vignette, grain).
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget,
  deleteTarget,
  FS_IO,
  setSampling,
  startGL,
  type Program,
  type Target,
} from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Constants & quality ladder

const MAX_RENDER_PIXELS = 1920 * 1080;
const VEL_PIXELS = 320 * 180;
const DYE_PIXELS = 640 * 360;
const TR_PIXELS = 320 * 180;
const MOTE_SIDE = 128; // 16,384 backlit aerosol motes / embers
const MOTE_COUNT = MOTE_SIDE * MOTE_SIDE;
const AUDIO_TEX_W = 64;
const JACOBI_ITERS = 14;
const UNIFORM_FLOATS = 31 * 4;

/** Adaptive quality steps when frames arrive late: [renderScale, moteShare]. */
const QUALITY: readonly [number, number][] = [
  [1.0, 1.0],
  [0.86, 0.78],
  [0.74, 0.56],
  [0.62, 0.35],
];

type ModeName = 'vortex' | 'tunnel' | 'incense' | 'jets';
type PaletteName = 'amber' | 'ember' | 'sodium' | 'neon' | 'silver';
type ShotName = 'wide' | 'macro' | 'low' | 'drift';

const MODES: readonly ModeName[] = ['vortex', 'tunnel', 'incense', 'jets'];
const SHOTS: readonly ShotName[] = ['wide', 'macro', 'low', 'drift'];

interface PaletteSpec {
  name: PaletteName;
  key: [number, number, number];
  rim: [number, number, number];
  smokeA: [number, number, number];
  smokeB: [number, number, number];
  exposure: number;
  bloom: number;
}

const PALETTES: readonly PaletteSpec[] = [
  {
    name: 'amber', // Hero default: warm tungsten Fresnel + cool ice rim
    key: [1.0, 0.50, 0.14],
    rim: [0.14, 0.66, 1.0],
    smokeA: [1.0, 0.80, 0.62],
    smokeB: [0.64, 0.86, 1.0],
    exposure: 1.05,
    bloom: 0.30,
  },
  {
    name: 'ember', // Dark chiaroscuro homage to original orange / gold / green
    key: [1.0, 0.38, 0.05],
    rim: [0.24, 0.96, 0.22],
    smokeA: [1.0, 0.74, 0.46],
    smokeB: [0.58, 0.98, 0.56],
    exposure: 1.02,
    bloom: 0.30,
  },
  {
    name: 'sodium', // Nocturnal sodium gold & deep cobalt
    key: [1.0, 0.62, 0.10],
    rim: [0.30, 0.38, 1.0],
    smokeA: [1.0, 0.84, 0.58],
    smokeB: [0.68, 0.74, 1.0],
    exposure: 1.05,
    bloom: 0.28,
  },
  {
    name: 'neon', // Cinema coral-magenta & laser teal
    key: [1.0, 0.18, 0.48],
    rim: [0.06, 0.90, 0.84],
    smokeA: [1.0, 0.68, 0.82],
    smokeB: [0.62, 0.98, 0.96],
    exposure: 1.04,
    bloom: 0.30,
  },
  {
    name: 'silver', // High-speed monochrome studio photography
    key: [0.98, 0.96, 0.92],
    rim: [0.58, 0.74, 0.96],
    smokeA: [0.95, 0.95, 0.95],
    smokeB: [0.80, 0.88, 0.98],
    exposure: 1.06,
    bloom: 0.26,
  },
];

// ---------------------------------------------------------------------------------------------
// GLSL Shaders (WebGL2; vUv is y-down: (0,0) top-left, (1,1) bottom-right)

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;          // renderW, renderH, aspect, time
  vec4 world;        // worldW, worldH, invVelW, invVelH
  vec4 dyeRes;       // invDyeW, invDyeH, invTrW, invTrH
  vec4 sim;          // simDt, vortStrength, buoyancy, dissipation
  vec4 cam;          // panX, panY, zoom, tiltAngle
  vec4 obs;          // obsX, obsY, obsRadius, obsSpin
  vec4 keyLight;     // posX, posY, aimAngle, coneCos
  vec4 rimLight;     // posX, posY, aimAngle, coneCos
  vec4 keyCol;       // r, g, b, intensity
  vec4 rimCol;       // r, g, b, intensity
  vec4 smokeColA;    // r, g, b, exposure
  vec4 smokeColB;    // r, g, b, bloomAmt
  vec4 audio0;       // beatPulse, snarePulse, hatPulse, bass
  vec4 audio1;       // mid, treble, level, waveAmp
  vec4 fx;           // hueCos, hueSin, frameIdx, hazeAmt
  vec4 modeInfo;     // modeIdx, dropFlash, scaleFactor, moteSpeed
  vec4 shearPos;     // x, y, dirX, dirY
  vec4 shearPar;     // width, force, dyeAmt, pigment
  vec4 dropRing;     // cx, cy, radius, force
  vec4 emitPos[4];   // x, y, dirX, dirY
  vec4 emitPar[4];   // radius, velMag, dyeAmt, pigment
  vec4 emitExtra[4]; // temp, wispRatio, wavePhase, active
} u;
`;

const COMMON_GLSL = /* glsl */ `
vec2 uvToWorld(vec2 uv) { return (uv - 0.5) * u.world.xy; }
vec2 worldToUv(vec2 p) { return p / u.world.xy + 0.5; }
vec2 safeNorm(vec2 v) { float l = length(v); return l > 1e-4 ? v / l : vec2(1.0, 0.0); }

float obsSdf(vec2 p) {
  if (u.obs.z <= 0.001) return 10.0;
  return length(p - u.obs.xy) - u.obs.z;
}

/** Luminance-preserving RGB hue rotation around the (1,1,1) axis. */
vec3 hueRotate(vec3 c, float ca, float sa) {
  const vec3 k = vec3(0.57735027);
  return max(vec3(0.0), c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash23(vec3 p3) {
  p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

/** Theatrical Fresnel light cone intensity at world point p. */
float coneMask(vec2 p, vec4 lt, float sharpness) {
  vec2 d = p - lt.xy;
  float dist = length(d);
  vec2 dir = d / max(dist, 1e-4);
  vec2 aim = vec2(cos(lt.z), sin(lt.z));
  float cs = dot(dir, aim);
  float cone = smoothstep(lt.w, min(0.999, lt.w + sharpness), cs);
  // Crisp theatrical Fresnel hot-spot + barn-door edge roll-off
  float core = smoothstep(lt.w + sharpness * 0.35, 0.996, cs);
  float atten = 1.0 / (0.55 + dist * dist * 0.88);
  return (cone * 0.65 + core * 0.45) * atten;
}
`;

// --- Pass 1: Curl / Vorticity ----------------------------------------------------------------

const CURL_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D velT;
void main() {
  vec2 px = u.world.zw;
  float vR = textureLod(velT, vUv + vec2(px.x, 0.0), 0.0).y;
  float vL = textureLod(velT, vUv - vec2(px.x, 0.0), 0.0).y;
  float vD = textureLod(velT, vUv + vec2(0.0, px.y), 0.0).x;
  float vU = textureLod(velT, vUv - vec2(0.0, px.y), 0.0).x;
  float h = u.world.x * px.x;
  float curl = (vR - vL - (vD - vU)) / max(2.0 * h, 1e-4);
  fragColor = vec4(curl, 0.0, 0.0, 1.0);
}
`;

// --- Pass 2: Velocity Step (Advect + Vorticity + Buoyancy + Audio Forces + Obstacle) ---------

const VEL_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D velT;
uniform sampler2D curlT;
uniform sampler2D dyeT;
uniform sampler2D audioT;

void main() {
  vec2 p = uvToWorld(vUv);
  float sd = obsSdf(p);
  if (sd < 0.0) {
    // Solid obstacle interior: zero velocity (no-slip)
    fragColor = vec4(0.0);
    return;
  }

  float dt = u.sim.x;
  vec2 vel0 = textureLod(velT, vUv, 0.0).xy;
  // Midpoint semi-Lagrangian backtrace
  vec2 midUv = vUv - (vel0 * 0.5 * dt) / u.world.xy;
  vec2 velMid = textureLod(velT, clamp(midUv, 0.001, 0.999), 0.0).xy;
  vec2 backUv = vUv - (velMid * dt) / u.world.xy;
  vec2 v = textureLod(velT, clamp(backUv, 0.001, 0.999), 0.0).xy;

  // Mild viscous damping (keeps motion silky without stalling)
  v *= exp(-dt * 0.24);

  // Vorticity confinement (restores fine curling energy)
  vec2 px = u.world.zw;
  float cL = abs(textureLod(curlT, vUv - vec2(px.x, 0.0), 0.0).r);
  float cR = abs(textureLod(curlT, vUv + vec2(px.x, 0.0), 0.0).r);
  float cU = abs(textureLod(curlT, vUv - vec2(0.0, px.y), 0.0).r);
  float cD = abs(textureLod(curlT, vUv + vec2(0.0, px.y), 0.0).r);
  float cC = textureLod(curlT, vUv, 0.0).r;
  vec2 grad = vec2(cR - cL, cD - cU);
  float gLen = length(grad);
  if (gLen > 1e-4) {
    vec2 N = grad / gLen;
    float h = u.world.x * px.x;
    // Verified for y-down: (N.y * curl, -N.x * curl) amplifies vortex spin
    v += vec2(N.y * cC, -N.x * cC) * (u.sim.y * h * dt);
  }

  // Thermal buoyancy (y-down: hot smoke rises in -y, heavy cool fog settles faintly)
  vec4 dye = textureLod(dyeT, vUv, 0.0);
  float temp = dye.b;
  float dense = dye.r;
  v.y += (-u.sim.z * temp + 0.025 * dense) * dt;

  // Gentle ambient tunnel breeze in wind-tunnel mode
  if (abs(u.modeInfo.x - 1.0) < 0.25) {
    vec2 windDir = u.res.z >= 1.0 ? vec2(1.0, 0.0) : vec2(0.0, -1.0);
    float windTarget = (0.34 + 0.28 * u.audio0.w + 0.22 * u.audio0.x) * u.modeInfo.z;
    v += (windDir * windTarget - v * abs(windDir)) * (dt * 1.15);
  }

  // Subtle hat micro-vorticity ripples along active shear edges
  if (u.audio0.z > 0.02) {
    float edge = smoothstep(0.04, 0.45, dense + dye.g);
    float ang = sin(p.x * 29.0 + u.res.w * 4.7) * cos(p.y * 29.0 - u.res.w * 3.9);
    v += vec2(cos(ang * 6.283), sin(ang * 6.283)) * (edge * u.audio0.z * 0.55 * dt);
  }

  // Active audio nozzles (with vortex-ring dipole shear at edges + waveform deflection)
  for (int i = 0; i < 4; i++) {
    vec4 ex = u.emitExtra[i];
    if (ex.w < 0.01) continue;
    vec4 ep = u.emitPos[i];
    vec4 pr = u.emitPar[i];
    vec2 dir = safeNorm(ep.zw);
    vec2 perp = vec2(-dir.y, dir.x);
    vec2 rel = p - ep.xy;
    float along = dot(rel, dir);
    float across = dot(rel, perp);
    float rad = max(pr.x, 0.012);
    // Elongated nozzle throat along jet axis
    float d2 = (along * along) / (rad * rad * 2.2) + (across * across) / (rad * rad);
    if (d2 < 9.0) {
      float w = exp(-d2) * ex.w;
      // Waveform pleating perpendicular to nozzle axis
      float wfU = clamp(0.5 + across / (rad * 3.2) + ex.z, 0.02, 0.98);
      float wf = (textureLod(audioT, vec2(wfU, 0.5), 0.0).r - 0.5) * 2.0 * u.audio1.w;
      vec2 jetV = dir * pr.y + perp * (wf * pr.y * 0.38);
      // Add slight vortex-ring shear curl at flanks of the jet
      float flank = (across / rad) * exp(-d2 * 0.85);
      jetV += dir * (-0.18 * pr.y * flank * flank) + perp * (0.24 * pr.y * flank * smoothstep(-rad, rad, along));
      v += jetV * (w * dt * 7.5);
    }
  }

  // Snare cross-frame Kelvin-Helmholtz shear slice (organic wavy curl, never a straight bar)
  if (u.shearPar.y > 0.01) {
    vec2 sDir = safeNorm(u.shearPos.zw);
    vec2 sPerp = vec2(-sDir.y, sDir.x);
    vec2 rel = p - u.shearPos.xy;
    float along = dot(rel, sDir);
    float across = dot(rel, sPerp) - sin(along * 8.5 + u.res.w * 2.3) * 0.045;
    float sw = max(u.shearPar.x, 0.02);
    float band = exp(-(across * across) / (sw * sw)) * exp(-(along * along) / 0.16);
    float kRoll = sin(along * 16.0 + u.res.w * 2.5) * 0.65;
    v += (sDir * 0.85 + sPerp * kRoll) * (u.shearPar.y * band * dt * 7.5);
  }

  // Drop shock-ring (negative force = split-beat vacuum pull; positive = radial shock eruption)
  if (abs(u.dropRing.w) > 0.01) {
    vec2 rel = p - u.dropRing.xy;
    float r = length(rel);
    vec2 rDir = rel / max(r, 1e-4);
    float dr = (r - u.dropRing.z) / 0.085;
    float ring = exp(-dr * dr);
    vec2 swirl = vec2(-rDir.y, rDir.x) * 0.32;
    v += (rDir + swirl) * (u.dropRing.w * ring * dt * 10.0);
  }

  // Magnus boundary spin around cylinder in tunnel mode (driven by snare!)
  if (u.obs.z > 0.001 && sd < 0.055) {
    float rimW = exp(-sd * sd / (0.022 * 0.022));
    vec2 tang = safeNorm(p - u.obs.xy);
    tang = vec2(-tang.y, tang.x);
    v += tang * (u.obs.w * rimW * dt * 6.0);
  }

  // Hard speed clamp for unconditional stability (no viscous border braking so smoke exits cleanly)
  float spd = length(v);
  if (spd > 3.6) v *= 3.6 / spd;

  fragColor = vec4(v, 0.0, 1.0);
}
`;

// --- Pass 3: Divergence ----------------------------------------------------------------------

const DIV_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D velT;
void main() {
  vec2 p = uvToWorld(vUv);
  if (obsSdf(p) < 0.0) { fragColor = vec4(0.0); return; }

  vec2 px = u.world.zw;
  vec2 vC = textureLod(velT, vUv, 0.0).xy;
  vec2 vL = obsSdf(uvToWorld(vUv - vec2(px.x, 0.0))) < 0.0 ? -vC : textureLod(velT, vUv - vec2(px.x, 0.0), 0.0).xy;
  vec2 vR = obsSdf(uvToWorld(vUv + vec2(px.x, 0.0))) < 0.0 ? -vC : textureLod(velT, vUv + vec2(px.x, 0.0), 0.0).xy;
  vec2 vU = obsSdf(uvToWorld(vUv - vec2(0.0, px.y))) < 0.0 ? -vC : textureLod(velT, vUv - vec2(0.0, px.y), 0.0).xy;
  vec2 vD = obsSdf(uvToWorld(vUv + vec2(0.0, px.y))) < 0.0 ? -vC : textureLod(velT, vUv + vec2(0.0, px.y), 0.0).xy;

  // Open boundary outflow
  if (vUv.x < px.x * 1.5) vL.x = 0.0;
  if (vUv.x > 1.0 - px.x * 1.5) vR.x = 0.0;
  if (vUv.y < px.y * 1.5) vU.y = 0.0;
  if (vUv.y > 1.0 - px.y * 1.5) vD.y = 0.0;

  float h = u.world.x * px.x;
  float div = 0.5 * ((vR.x - vL.x) + (vD.y - vU.y)) / max(h, 1e-4);
  fragColor = vec4(div, 0.0, 0.0, 1.0);
}
`;

// --- Pass 4: Pressure Jacobi Iteration (Warm-started) ----------------------------------------

const PRESS_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D pressT;
uniform sampler2D divT;
void main() {
  vec2 p = uvToWorld(vUv);
  if (obsSdf(p) < 0.0) { fragColor = vec4(0.0); return; }

  vec2 px = u.world.zw;
  float pC = textureLod(pressT, vUv, 0.0).r;
  float pL = obsSdf(uvToWorld(vUv - vec2(px.x, 0.0))) < 0.0 ? pC : textureLod(pressT, vUv - vec2(px.x, 0.0), 0.0).r;
  float pR = obsSdf(uvToWorld(vUv + vec2(px.x, 0.0))) < 0.0 ? pC : textureLod(pressT, vUv + vec2(px.x, 0.0), 0.0).r;
  float pU = obsSdf(uvToWorld(vUv - vec2(0.0, px.y))) < 0.0 ? pC : textureLod(pressT, vUv - vec2(0.0, px.y), 0.0).r;
  float pD = obsSdf(uvToWorld(vUv + vec2(0.0, px.y))) < 0.0 ? pC : textureLod(pressT, vUv + vec2(0.0, px.y), 0.0).r;

  float div = textureLod(divT, vUv, 0.0).r;
  float h = u.world.x * px.x;
  float nextP = 0.25 * (pL + pR + pU + pD - div * h * h);
  // Subtle pressure damping keeps warm-start drift-free over hours
  fragColor = vec4(nextP * 0.996, 0.0, 0.0, 1.0);
}
`;

// --- Pass 5: Pressure Gradient Projection ----------------------------------------------------

const PROJ_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D velT;
uniform sampler2D pressT;
void main() {
  vec2 p = uvToWorld(vUv);
  if (obsSdf(p) < 0.0) { fragColor = vec4(0.0); return; }

  vec2 px = u.world.zw;
  float pC = textureLod(pressT, vUv, 0.0).r;
  float pL = obsSdf(uvToWorld(vUv - vec2(px.x, 0.0))) < 0.0 ? pC : textureLod(pressT, vUv - vec2(px.x, 0.0), 0.0).r;
  float pR = obsSdf(uvToWorld(vUv + vec2(px.x, 0.0))) < 0.0 ? pC : textureLod(pressT, vUv + vec2(px.x, 0.0), 0.0).r;
  float pU = obsSdf(uvToWorld(vUv - vec2(0.0, px.y))) < 0.0 ? pC : textureLod(pressT, vUv - vec2(0.0, px.y), 0.0).r;
  float pD = obsSdf(uvToWorld(vUv + vec2(0.0, px.y))) < 0.0 ? pC : textureLod(pressT, vUv + vec2(0.0, px.y), 0.0).r;

  float h = u.world.x * px.x;
  vec2 gradP = 0.5 * vec2(pR - pL, pD - pU) / max(h, 1e-4);
  vec2 v = textureLod(velT, vUv, 0.0).xy - gradP;
  fragColor = vec4(v, 0.0, 1.0);
}
`;

// --- Pass 6a: Dye MacCormack Forward Step ----------------------------------------------------

const DYE_FWD_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D dyeT;
uniform sampler2D velT;
void main() {
  float dt = u.sim.x;
  vec2 v = textureLod(velT, vUv, 0.0).xy;
  vec2 backUv = clamp(vUv - (v * dt) / u.world.xy, 0.0005, 0.9995);
  fragColor = textureLod(dyeT, backUv, 0.0);
}
`;

// --- Pass 6b: Dye MacCormack Error-Corrected Advect + Waveform-Pleated Injection -------------

const DYE_ADV_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D dyeT;
uniform sampler2D dyeHatT;
uniform sampler2D velT;
uniform sampler2D audioT;

void main() {
  vec2 p = uvToWorld(vUv);
  float sd = obsSdf(p);
  if (sd < -0.002) {
    fragColor = vec4(0.0);
    return;
  }

  float dt = u.sim.x;
  vec2 v = textureLod(velT, vUv, 0.0).xy;
  vec2 backUv = clamp(vUv - (v * dt) / u.world.xy, 0.0005, 0.9995);
  vec2 fwdUv  = clamp(vUv + (v * dt) / u.world.xy, 0.0005, 0.9995);

  vec4 phiHat  = textureLod(dyeHatT, vUv, 0.0);
  vec4 phiPrev = textureLod(dyeT, vUv, 0.0);
  vec4 phiBack = textureLod(dyeHatT, fwdUv, 0.0);

  // MacCormack error correction with strict local min/max clamp around backtrace cell
  vec2 dpx = u.dyeRes.xy;
  vec2 cell = floor(backUv / dpx - 0.5) * dpx + 0.5 * dpx;
  vec4 n00 = textureLod(dyeT, cell, 0.0);
  vec4 n10 = textureLod(dyeT, cell + vec2(dpx.x, 0.0), 0.0);
  vec4 n01 = textureLod(dyeT, cell + vec2(0.0, dpx.y), 0.0);
  vec4 n11 = textureLod(dyeT, cell + dpx, 0.0);
  vec4 mn = min(min(n00, n10), min(n01, n11));
  vec4 mx = max(max(n00, n10), max(n01, n11));

  vec4 dye = clamp(phiHat + 0.5 * (phiPrev - phiBack), mn, mx);

  // Disciplined mode-aware dissipation (vortex keeps crisp negative space; tunnel & incense travel full frame!)
  float diss = u.sim.w;
  dye.r *= exp(-dt * (0.28 + diss * 0.52)); // dense fog body
  dye.g *= exp(-dt * (0.38 + diss * 0.58)); // crisp paper-thin ribbons
  dye.b *= exp(-dt * 2.05);                 // thermal buoyancy + core heat

  // Smooth open border sink outside camera crop
  vec2 edge = min(vUv, 1.0 - vUv);
  float border = smoothstep(0.0, 0.055, min(edge.x, edge.y));
  dye.rgb *= mix(0.65, 1.0, border);

  // Inject audio-modulated, waveform-pleated smoke from nozzles
  for (int i = 0; i < 4; i++) {
    vec4 ex = u.emitExtra[i];
    if (ex.w < 0.01) continue;
    vec4 ep = u.emitPos[i];
    vec4 pr = u.emitPar[i];
    if (pr.z < 0.001) continue;

    vec2 dir = safeNorm(ep.zw);
    vec2 perp = vec2(-dir.y, dir.x);
    vec2 rel = p - ep.xy;
    float along = dot(rel, dir);
    float across = dot(rel, perp);
    float rad = max(pr.x, 0.008);

    // Waveform pleat + fine filamentation so injected smoke enters as crisp layered ribbons, not solid blobs!
    float wfU = clamp(0.5 + across / (rad * 2.8) + ex.z, 0.02, 0.98);
    vec2 aud = textureLod(audioT, vec2(wfU, 0.5), 0.0).rg;
    float pleat = (aud.x - 0.5) * 2.0 * u.audio1.w * rad * 0.52;
    float aShift = across - pleat;

    float dBody = exp(-((along * along) / (rad * rad * 1.15) + (aShift * aShift) / (rad * rad * 0.58)));
    // Fine internal ribbon striation (creates crisp multi-layer curls immediately on roll-up)
    float stria = 0.35 + 0.65 * pow(max(0.0, 0.5 + 0.5 * cos(aShift / (rad * 0.22) * 3.14159 + aud.y * 4.0)), 1.8);
    float dRibbon = exp(-((along * along) / (rad * rad * 0.72) + (aShift * aShift) / (rad * rad * 0.32))) * stria;

    float addAmt = pr.z * ex.w * dt * 6.0;
    float addBody = addAmt * dBody * (1.0 - ex.y * 0.48);
    float addWisp = addAmt * dRibbon * (0.85 + ex.y * 1.45);
    float addTemp = ex.x * dBody * ex.w * dt * 4.6;

    float prevSum = dye.r + dye.g + 1e-4;
    float newSum = addBody + addWisp;
    dye.r += addBody;
    dye.g += addWisp;
    dye.b += addTemp;
    // Density-weighted pigment advection (keeps warm and cool streams distinct!)
    dye.a = mix(dye.a, pr.w, clamp(newSum / (prevSum + newSum), 0.0, 1.0));
  }

  // Subtle wavy snare wisp accent (tears existing smoke rather than painting a straight line)
  if (u.shearPar.z > 0.01) {
    vec2 sDir = safeNorm(u.shearPos.zw);
    vec2 sPerp = vec2(-sDir.y, sDir.x);
    vec2 rel = p - u.shearPos.xy;
    float along = dot(rel, sDir);
    float across = dot(rel, sPerp) - sin(along * 8.5 + u.res.w * 2.3) * 0.045;
    float sw = max(u.shearPar.x * 0.34, 0.008);
    float breaks = 0.5 + 0.5 * sin(along * 22.0 + u.res.w * 4.0);
    float fil = exp(-(across * across) / (sw * sw)) * exp(-(along * along) / 0.11) * breaks;
    float addW = u.shearPar.z * fil * dt * 3.4;
    float prevSum = dye.r + dye.g + 1e-4;
    dye.g += addW;
    dye.b += addW * 0.45;
    dye.a = mix(dye.a, u.shearPar.w, clamp(addW / (prevSum + addW), 0.0, 1.0));
  }

  // Drop incandescent shock-ring smoke eruption
  if (u.dropRing.w > 0.05) {
    float r = length(p - u.dropRing.xy);
    float dr = (r - u.dropRing.z) / 0.042;
    float ring = exp(-dr * dr);
    float ang = atan(p.y - u.dropRing.y, p.x - u.dropRing.x);
    float petal = 0.65 + 0.35 * sin(ang * 7.0 + u.res.w * 3.0);
    float addR = ring * petal * u.dropRing.w * dt * 3.8;
    dye.r += addR * 0.7;
    dye.g += addR * 1.1;
    dye.b += addR * 1.9;
    dye.a = mix(dye.a, 0.5 + 0.5 * sin(ang * 3.0), clamp(addR, 0.0, 0.75));
  }

  // Softly taper density near obstacle edge
  if (u.obs.z > 0.001) {
    dye.rgb *= smoothstep(0.0, 0.008, sd);
  }

  // Clamp density so chamber never saturates into featureless soup
  dye.r = clamp(dye.r, 0.0, 2.2);
  dye.g = clamp(dye.g, 0.0, 2.4);
  dye.b = clamp(dye.b, 0.0, 2.6);
  dye.a = clamp(dye.a, 0.0, 1.0);

  fragColor = dye;
}
`;

// --- Pass 7a: Volumetric Beer-Lambert Transmittance (Key + Rim) ------------------------------

const TRANS_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D dyeT;

float ign(vec2 px) {
  return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))));
}

float marchLight(vec2 p, vec2 lightPos, float jitter, int steps) {
  vec2 toL = lightPos - p;
  float dist = length(toL);
  vec2 dir = toL / max(dist, 1e-4);
  // March across the studio chamber up to the light origin
  float marchLen = min(dist, max(u.world.x, u.world.y) * 1.05);
  float ds = marchLen / float(steps);
  float tau = 0.0;
  for (int i = 0; i < 12; i++) {
    if (i >= steps) break;
    float t = (float(i) + jitter) * ds;
    vec2 sp = p + dir * t;
    // Solid obstacle casts a sharp dramatic shadow shaft!
    if (u.obs.z > 0.001) {
      float osd = obsSdf(sp);
      if (osd < 0.015) {
        tau += smoothstep(0.015, -0.006, osd) * 5.2;
      }
    }
    vec2 suv = worldToUv(sp);
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) break;
    vec2 d = textureLod(dyeT, suv, 0.0).rg;
    tau += (d.r * 2.85 + d.g * 1.45) * ds;
  }
  return exp(-tau * 2.65);
}

void main() {
  vec2 p = uvToWorld(vUv);
  float j = ign(gl_FragCoord.xy + fract(u.fx.z * 0.618034) * 17.0);
  float tKey = marchLight(p, u.keyLight.xy, j, 12);
  float tRim = marchLight(p, u.rimLight.xy, fract(j + 0.5), 10);
  fragColor = vec4(tKey, tRim, 0.0, 1.0);
}
`;

// --- Pass 7b: 5-Tap Tent Smooth for Silky God-Ray Shadow Shafts ------------------------------

const TRANS_BLUR_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D trT;
void main() {
  vec2 px = u.dyeRes.zw * 1.35;
  vec2 c = textureLod(trT, vUv, 0.0).rg * 0.36;
  c += textureLod(trT, vUv + vec2( px.x,  px.y), 0.0).rg * 0.16;
  c += textureLod(trT, vUv + vec2(-px.x,  px.y), 0.0).rg * 0.16;
  c += textureLod(trT, vUv + vec2( px.x, -px.y), 0.0).rg * 0.16;
  c += textureLod(trT, vUv + vec2(-px.x, -px.y), 0.0).rg * 0.16;
  fragColor = vec4(c, 0.0, 1.0);
}
`;

// --- Pass 8: Backlit Aerosol Motes & Embers GPU Step -----------------------------------------

const MOTE_SIM_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D moteT;
uniform sampler2D velT;

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec4 m = texelFetch(moteT, ip, 0);
  vec2 p = m.xy;
  float life = m.z;
  float seed = m.w;

  float dt = u.sim.x;
  vec2 rnd = hash23(vec3(vec2(ip), u.fx.z * 0.37 + 1.17));

  bool respawn = (seed <= 0.0001) || (life <= 0.0) ||
                 (abs(p.x) > u.world.x * 0.54) || (abs(p.y) > u.world.y * 0.54);

  if (respawn) {
    seed = 0.05 + 0.95 * hash12(vec2(ip) + vec2(u.fx.z * 0.13, 7.1));
    life = 0.35 + 0.65 * rnd.y;
    // 85% spawn right inside active nozzles so motes ride the fresh smoke plumes;
    // 15% float organically throughout the studio Fresnel beams
    if (rnd.x < 0.85) {
      int idx = int(floor(fract(seed * 19.3 + u.fx.z * 0.03) * 4.0)) & 3;
      // Find an active nozzle
      vec4 ep = u.emitPos[idx];
      vec4 ex = u.emitExtra[idx];
      if (ex.w < 0.05) { ep = u.emitPos[0]; ex = u.emitExtra[0]; }
      vec2 jitter = (hash23(vec3(vec2(ip), u.fx.z + 41.3)) - 0.5) * 0.12;
      p = ep.xy + jitter;
    } else {
      vec2 sp = hash23(vec3(vec2(ip), u.fx.z + 93.7)) - 0.5;
      p = sp * u.world.xy * 0.96;
    }
  } else {
    vec2 uv = worldToUv(p);
    vec2 v = textureLod(velT, clamp(uv, 0.001, 0.999), 0.0).xy;
    // Gentle Brownian shimmer + fluid streamline advection
    float phase = seed * 62.83 + u.res.w * (1.2 + seed * 1.8);
    vec2 drift = vec2(cos(phase), sin(phase * 1.13)) * 0.012;
    p += (v * u.modeInfo.w + drift) * dt;
    // Push out of solid obstacle cleanly
    if (u.obs.z > 0.001) {
      vec2 rel = p - u.obs.xy;
      float r = length(rel);
      if (r < u.obs.z + 0.006) p = u.obs.xy + (rel / max(r, 1e-4)) * (u.obs.z + 0.008);
    }
    life -= dt * (0.14 + 0.24 * fract(seed * 7.31));
  }

  fragColor = vec4(p, life, seed);
}
`;

// --- Pass 9: Full-Res HDR Lit Smoke + Shadowed Studio Fresnel Cones + Obstacle ---------------

const SCENE_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D dyeT;
uniform sampler2D trT;
uniform sampler2D velT;

/** Camera transform: maps screen vUv (0..1) into chamber world coordinates. */
vec2 screenToChamber(vec2 uv) {
  vec2 c = (uv - 0.5) * u.world.xy;
  float ca = cos(u.cam.w), sa = sin(u.cam.w);
  c = vec2(c.x * ca - c.y * sa, c.x * sa + c.y * ca);
  c = c / max(u.cam.z, 0.5) + u.cam.xy;
  return c;
}

/** Fast 4-tap Catmull-Rom / bicubic-sharpened dye reconstruction for razor-sharp wisps at 4K. */
vec4 sampleDyeCrisp(vec2 uv) {
  vec2 px = u.dyeRes.xy;
  vec4 c = textureLod(dyeT, uv, 0.0);
  vec4 blur = 0.25 * (
    textureLod(dyeT, uv + vec2( px.x,  0.0), 0.0) +
    textureLod(dyeT, uv + vec2(-px.x,  0.0), 0.0) +
    textureLod(dyeT, uv + vec2( 0.0,  px.y), 0.0) +
    textureLod(dyeT, uv + vec2( 0.0, -px.y), 0.0)
  );
  // Unsharp mask constrained to non-negative prevents overshoot ringing while sharpening thin folds
  return max(vec4(0.0), c + (c - blur) * 0.55);
}

void main() {
  vec2 p = screenToChamber(vUv);
  vec2 uv = worldToUv(p);

  // Studio gel lights rotated by hueShift
  vec3 kCol = hueRotate(u.keyCol.rgb, u.fx.x, u.fx.y) * u.keyCol.a;
  vec3 rCol = hueRotate(u.rimCol.rgb, u.fx.x, u.fx.y) * u.rimCol.a;
  vec3 sColA = hueRotate(u.smokeColA.rgb, u.fx.x, u.fx.y);
  vec3 sColB = hueRotate(u.smokeColB.rgb, u.fx.x, u.fx.y);

  // Out-of-bounds dark studio backdrop
  float inBounds = smoothstep(0.0, 0.015, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));

  // Smooth volumetric transmittance (r = key light reaching p, g = rim light reaching p)
  vec2 tr = textureLod(trT, clamp(uv, 0.002, 0.998), 0.0).rg;

  // Theatrical Fresnel light cones shining through studio ambient haze (carved by real shadow shafts!)
  float kCone = coneMask(p, u.keyLight, 0.14);
  float rCone = coneMask(p, u.rimLight, 0.11);

  // Pitch-black velvet darkroom studio backdrop + disciplined volumetric light shafts
  vec3 bg = vec3(0.0005, 0.0007, 0.0012);
  float haze = u.fx.w;
  vec3 beamAir = kCol * (kCone * tr.r * haze * 1.15)
               + rCol * (rCone * tr.g * haze * 0.92);
  // Subtle tight glow right at the offscreen Fresnel fixture edge (no muddy corner wash!)
  float kGlow = exp(-length(p - u.keyLight.xy) * 4.4) * 0.045;
  float rGlow = exp(-length(p - u.rimLight.xy) * 4.8) * 0.035;
  vec3 col = bg + beamAir + kCol * kGlow + rCol * rGlow;

  // Sample crisp smoke density & relief gradient
  vec4 dye = sampleDyeCrisp(clamp(uv, 0.001, 0.999)) * inBounds;
  float dBody = dye.r;
  float dWisp = dye.g;
  float temp  = dye.b;
  float pig   = clamp(dye.a, 0.0, 1.0);

  float rho = dBody * 1.08 + dWisp * 0.92;
  if (rho > 0.0015) {
    // Sobel / central-difference sculptural relief normal on the smoke folds
    vec2 px = u.dyeRes.xy * 1.35;
    vec4 dR = textureLod(dyeT, clamp(uv + vec2(px.x, 0.0), 0.001, 0.999), 0.0);
    vec4 dL = textureLod(dyeT, clamp(uv - vec2(px.x, 0.0), 0.001, 0.999), 0.0);
    vec4 dD = textureLod(dyeT, clamp(uv + vec2(0.0, px.y), 0.001, 0.999), 0.0);
    vec4 dU = textureLod(dyeT, clamp(uv - vec2(0.0, px.y), 0.001, 0.999), 0.0);
    float gX = ((dR.r + dR.g * 1.35) - (dL.r + dL.g * 1.35));
    float gY = ((dD.r + dD.g * 1.35) - (dU.r + dU.g * 1.35));
    float gradMag = length(vec2(gX, gY));
    vec3 N = normalize(vec3(-gX * 3.4, -gY * 3.4, 0.36));

    // Light vectors in studio 2.5D space (lights sit slightly behind/beside smoke plane for silver-lining!)
    vec3 Lk = normalize(vec3(u.keyLight.xy - p, 0.45));
    vec3 Lr = normalize(vec3(u.rimLight.xy - p, 0.32));

    // High-contrast sculptural chiaroscuro diffuse shading (deep dark shadow undersides!)
    float diffK = smoothstep(-0.18, 0.95, dot(N, Lk));
    float diffR = smoothstep(-0.15, 0.95, dot(N, Lr));

    // Beer-powder self-shadowing: thick billow cores stay deeply shadowed while crests catch light
    float powder = 0.24 + 0.76 * (1.0 - exp(-rho * 2.4)) * exp(-rho * 0.38);

    // Photographic silver-lining forward scatter: paper-thin edges & sharp curl crests glow brightly!
    float thinEdge = rho * exp(-rho * 1.65) * 2.3 + smoothstep(0.035, 0.38, gradMag) * (0.38 + 0.72 * dWisp);
    float wispBoost = dWisp / max(rho, 0.02);

    // Saturated dual-gel albedo (keeps rich Amber/Ice/Ember colors without desaturating to white)
    vec3 albedo = mix(sColA, sColB, pig);

    // Key Fresnel illumination on smoke (deep cast shadows + luminous backlit silk curls!)
    float kLightAmt = (0.065 + 0.935 * kCone) * (0.065 + 0.935 * tr.r);
    vec3 keyLit = kCol * kLightAmt * (
      albedo * (0.20 + 0.95 * diffK) * powder +
      mix(albedo, vec3(1.0), 0.42) * thinEdge * (0.58 + 0.58 * wispBoost)
    );

    // Rim Slit illumination on smoke (crisp grazing backlight)
    float rLightAmt = (0.06 + 0.94 * rCone) * (0.065 + 0.935 * tr.g);
    vec3 rimLit = rCol * rLightAmt * (
      albedo * (0.18 + 0.92 * diffR) * powder +
      mix(albedo, vec3(1.0), 0.48) * thinEdge * (0.66 + 0.62 * wispBoost)
    );

    // Velvety dark charcoal ambient fill so unlit smoke reads as sculptural silhouette
    vec3 ambLit = albedo * vec3(0.005, 0.007, 0.011) * (0.25 + 0.75 * tr.r);

    // Thermal core incandescence (focused only on genuinely hot newly fired cores & drop shock-ring)
    float heat = smoothstep(0.75, 2.05, temp);
    vec3 heatCol = mix(kCol * 1.3, vec3(1.0, 0.88, 0.68), smoothstep(0.4, 1.0, heat));
    vec3 incand = heatCol * (heat * heat * (0.65 + 0.95 * u.modeInfo.y));

    vec3 smokeRadiance = keyLit + rimLit + ambLit + incand;

    // Beer-Lambert opacity over the pitch-black studio & shadowed light shafts
    float alpha = 1.0 - exp(-rho * 1.65);
    col = mix(col, smokeRadiance + beamAir * (0.22 * tr.r), clamp(alpha, 0.0, 0.985));
  }

  // Wind-tunnel solid aerodynamic cylinder silhouette (machined matte carbon rod end-on with crisp rim crescents!)
  if (u.obs.z > 0.001) {
    float sd = obsSdf(p);
    float pxWorld = (u.world.y / max(u.res.y, 1.0)) / max(u.cam.z, 0.5);
    if (sd < pxWorld * 3.0) {
      vec2 rel = (p - u.obs.xy) / u.obs.z;
      float r = length(rel);
      vec2 edgeDir = rel / max(r, 1e-4);
      vec2 toKey = normalize(u.keyLight.xy - u.obs.xy);
      vec2 toRim = normalize(u.rimLight.xy - u.obs.xy);

      // Matte anodized dark charcoal end-cap with subtle brushed radial lathe texture
      float lathe = 0.85 + 0.15 * sin(r * 46.0);
      vec3 cylCol = vec3(0.004, 0.005, 0.007) * lathe;

      // Crisp chamfered metallic rim crescent facing Key & Rim Fresnel fixtures
      float bevel = smoothstep(0.76, 0.96, r) * (1.0 - smoothstep(0.965, 1.0, r));
      float rimK = pow(max(0.0, dot(edgeDir, toKey)), 2.2);
      float rimR = pow(max(0.0, dot(edgeDir, toRim)), 2.4);
      cylCol += kCol * (rimK * bevel * 1.15 + pow(rimK, 6.0) * smoothstep(0.88, 0.97, r) * 0.9);
      cylCol += rCol * (rimR * bevel * 1.25 + pow(rimR, 6.0) * smoothstep(0.88, 0.97, r) * 0.95);
      // Faint recessed center bore detail
      float bore = smoothstep(0.28, 0.24, r);
      cylCol *= (1.0 - bore * 0.55);

      float mask = 1.0 - smoothstep(-pxWorld, pxWorld, sd);
      col = mix(col, cylCol, mask);
    }
  }

  fragColor = vec4(min(col, vec3(10.0)), 1.0);
}
`;

// --- Pass 10: Backlit Aerosol Motes & Embers (Instanced Velocity-Aligned Quads) --------------

const MOTE_VS = UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D moteT;
uniform sampler2D velT;
uniform sampler2D trT;
uniform sampler2D dyeT;

out vec2 vLocal;
out vec3 vCol;

const vec2 QUAD[6] = vec2[6](
  vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(-1.0, -1.0), vec2(1.0,  1.0), vec2(-1.0, 1.0)
);

void main() {
  int id = gl_InstanceID;
  ivec2 ip = ivec2(id % ${MOTE_SIDE}, id / ${MOTE_SIDE});
  vec4 m = texelFetch(moteT, ip, 0);
  vec2 p = m.xy;
  float life = m.z;
  float seed = m.w;

  if (life <= 0.005 || seed <= 0.001) {
    gl_Position = vec4(9.0, 9.0, 0.0, 1.0);
    vLocal = vec2(0.0);
    vCol = vec3(0.0);
    return;
  }

  vec2 uv = worldToUv(p);
  vec2 v = textureLod(velT, clamp(uv, 0.001, 0.999), 0.0).xy;
  vec2 tr = textureLod(trT, clamp(uv, 0.001, 0.999), 0.0).rg;
  vec4 dye = textureLod(dyeT, clamp(uv, 0.001, 0.999), 0.0);

  // Transform chamber point through virtual camera into screen NDC
  vec2 c = (p - u.cam.xy) * u.cam.z;
  float ca = cos(-u.cam.w), sa = sin(-u.cam.w);
  vec2 camP = vec2(c.x * ca - c.y * sa, c.x * sa + c.y * ca);
  vec2 ndc = camP / (0.5 * u.world.xy); // (-1..1, y-down)

  if (abs(ndc.x) > 1.08 || abs(ndc.y) > 1.08) {
    gl_Position = vec4(9.0, 9.0, 0.0, 1.0);
    vLocal = vec2(0.0);
    vCol = vec3(0.0);
    return;
  }

  // Rotate velocity into screen space for crisp streamline motion-blur streaks
  vec2 sv = vec2(v.x * ca - v.y * sa, v.x * sa + v.y * ca);
  float spd = length(sv);
  vec2 dir = spd > 0.02 ? (sv / spd) : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);

  // Size measured in device pixels so motes are pinpoint-sharp on 1080p and 4K!
  float basePx = mix(0.85, 2.0, fract(seed * 13.7)) * (0.85 + 0.35 * u.audio0.z);
  float stretchPx = basePx + min(spd * 5.2, 9.5) * (0.7 + 0.5 * u.audio0.z);

  vec2 q = QUAD[gl_VertexID];
  vec2 pxOffset = (dir * (q.x * stretchPx) + perp * (q.y * basePx));
  vec2 ndcOff = (pxOffset * 2.0) / max(u.res.xy, vec2(1.0));

  // Offscreen target uses FLIP_Y = -1 (y-down matches NDC y directly when multiplied by -FLIP_Y?
  // Wait: in FULLSCREEN_VS, p.y = +1 -> vUv.y = 0 (top), gl_Position.y = p.y * (-1) = -1 (bottom of GL tex).
  // Here ndc.y = -1 is TOP (vUv.y = 0), ndc.y = +1 is BOTTOM (vUv.y = 1).
  // So GL clip y for offscreen (FLIP_Y = -1) is simply ndc.y!
  // Let's verify: ndc.y = -1 (top) -> gl_Position.y = -1 -> texel row 0 = vUv.y = 0 (top)! Exact!
  gl_Position = vec4(ndc.x + ndcOff.x, (ndc.y + ndcOff.y) * (-FLIP_Y), 0.0, 1.0);
  vLocal = q;

  // Backlit illumination: motes sparkle inside the Fresnel cones and glint on hi-hats!
  float kCone = coneMask(p, u.keyLight, 0.14);
  float rCone = coneMask(p, u.rimLight, 0.11);
  vec3 kCol = hueRotate(u.keyCol.rgb, u.fx.x, u.fx.y) * u.keyCol.a;
  vec3 rCol = hueRotate(u.rimCol.rgb, u.fx.x, u.fx.y) * u.rimCol.a;

  float twinkle = 0.55 + 0.45 * sin(u.res.w * (5.5 + seed * 9.0) + seed * 120.0);
  float hatGlint = 1.0 + u.audio0.z * (1.8 + 2.4 * step(0.68, fract(seed * 29.1 + floor(u.res.w * 8.0) * 0.17)));
  float fade = smoothstep(0.0, 0.14, life) * smoothstep(1.0, 0.78, life);
  float isEmber = step(0.84, fract(seed * 5.71));

  // Warm embers glow even slightly outside beams; dust motes strictly need light beam + transmittance
  vec3 dustLit = kCol * (kCone * tr.r) + rCol * (rCone * tr.g);
  vec3 emberLit = mix(kCol, vec3(1.0, 0.84, 0.55), 0.45) * (0.45 + 0.9 * dye.b + 0.8 * u.audio0.x);
  vec3 cMote = mix(dustLit * 1.15, emberLit * 1.55, isEmber);

  // Subtle boost when riding through wisps; smoke stays the star, motes glint on hi-hats!
  float smokeRide = 0.25 + 1.05 * smoothstep(0.02, 0.42, dye.r + dye.g);
  vCol = cMote * (fade * twinkle * hatGlint * smokeRide * 0.34);
}
`;

const MOTE_FS = /* glsl */ `
in vec2 vLocal;
in vec3 vCol;
out vec4 fragColor;
void main() {
  float r2 = dot(vLocal, vLocal);
  if (r2 > 1.0) discard;
  float g = exp(-r2 * 4.2) * (1.0 - r2);
  fragColor = vec4(vCol * g, 0.0);
}
`;

// --- Pass 11: 4-Level Dual-Scale HDR Bloom Pyramid -------------------------------------------

const BLOOM_DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
uniform float uThreshold;
void main() {
  vec2 px = 1.0 / vec2(textureSize(srcT, 0));
  vec3 a = textureLod(srcT, vUv + px * vec2(-1.0, -1.0), 0.0).rgb;
  vec3 b = textureLod(srcT, vUv + px * vec2( 1.0, -1.0), 0.0).rgb;
  vec3 c = textureLod(srcT, vUv + px * vec2(-1.0,  1.0), 0.0).rgb;
  vec3 d = textureLod(srcT, vUv + px * vec2( 1.0,  1.0), 0.0).rgb;
  vec3 e = textureLod(srcT, vUv, 0.0).rgb;
  vec3 col = e * 0.5 + (a + b + c + d) * 0.125;
  if (uThreshold > 0.0) {
    float l = max(max(col.r, col.g), col.b);
    float knee = 0.45;
    float soft = clamp((l - uThreshold + knee) / (2.0 * knee), 0.0, 1.0);
    soft = soft * soft * knee;
    float contrib = max(l - uThreshold, soft) / max(l, 1e-4);
    col *= contrib;
  }
  fragColor = vec4(col, 1.0);
}
`;

const BLOOM_UP_FS = FS_IO + /* glsl */ `
uniform sampler2D loT;
uniform sampler2D hiT;
uniform float uWeight;
void main() {
  vec2 px = 1.0 / vec2(textureSize(loT, 0));
  vec3 lo = textureLod(loT, vUv, 0.0).rgb * 0.25;
  lo += (textureLod(loT, vUv + vec2( px.x,  0.0), 0.0).rgb +
         textureLod(loT, vUv + vec2(-px.x,  0.0), 0.0).rgb +
         textureLod(loT, vUv + vec2( 0.0,  px.y), 0.0).rgb +
         textureLod(loT, vUv + vec2( 0.0, -px.y), 0.0).rgb) * 0.125;
  lo += (textureLod(loT, vUv + vec2( px.x,  px.y), 0.0).rgb +
         textureLod(loT, vUv + vec2(-px.x,  px.y), 0.0).rgb +
         textureLod(loT, vUv + vec2( px.x, -px.y), 0.0).rgb +
         textureLod(loT, vUv + vec2(-px.x, -px.y), 0.0).rgb) * 0.0625;
  vec3 hi = textureLod(hiT, vUv, 0.0).rgb;
  fragColor = vec4(hi + lo * uWeight, 1.0);
}
`;

// --- Pass 12: Full-Res Film Finish (ACES, Subtle Lateral CA, Vignette, Grain) ----------------

const FINAL_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q, q);

  // Subtle radial lateral chromatic aberration (~1.1 px at corners)
  vec2 ca = q * (0.0022 * r2);
  vec3 col = vec3(
    textureLod(sceneT, clamp(vUv + ca, 0.001, 0.999), 0.0).r,
    textureLod(sceneT, vUv, 0.0).g,
    textureLod(sceneT, clamp(vUv - ca, 0.001, 0.999), 0.0).b
  );

  // Add dual-scale HDR bloom
  vec3 blm = textureLod(bloomT, vUv, 0.0).rgb;
  col += blm * u.smokeColB.a;

  // Exposure + subtle beat micro-lift
  col *= u.smokeColA.a * (1.0 + 0.12 * u.audio0.x + 0.18 * u.modeInfo.y);

  // ACES filmic tone curve + sRGB gamma
  col = aces(col);
  col = pow(col, vec3(1.0 / 2.2));

  // Theatrical darkroom optical vignette
  float vig = 1.0 - smoothstep(0.24, 0.92, r2 * 1.65) * 0.42;
  col *= vig;

  // Animated 35mm fine film grain (eliminates dark gradient banding in Fresnel cones)
  vec2 px = vUv * u.res.xy;
  float gr = hash12(px + vec2(fract(u.fx.z * 0.381966) * 251.0, fract(u.fx.z * 0.618034) * 197.0)) - 0.5;
  col += gr * 0.036;

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Helpers

const clamp = (x: number, lo = 0, hi = 1) => (x < lo ? lo : x > hi ? hi : x);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function readQueryParam(name: string): string | null {
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Visualizer Factory

const FluidSmoke: VisualizerFactory = async ({ container }) => {
  const app = await startGL(
    container,
    'fluidsmoke',
    {
      curl: { fs: CURL_FS, textures: ['velT'] },
      vel: { fs: VEL_FS, textures: ['velT', 'curlT', 'dyeT', 'audioT'] },
      div: { fs: DIV_FS, textures: ['velT'] },
      press: { fs: PRESS_FS, textures: ['pressT', 'divT'] },
      proj: { fs: PROJ_FS, textures: ['velT', 'pressT'] },
      dyeFwd: { fs: DYE_FWD_FS, textures: ['dyeT', 'velT'] },
      dyeAdv: { fs: DYE_ADV_FS, textures: ['dyeT', 'dyeHatT', 'velT', 'audioT'] },
      trans: { fs: TRANS_FS, textures: ['dyeT'] },
      transBlur: { fs: TRANS_BLUR_FS, textures: ['trT'] },
      moteSim: { fs: MOTE_SIM_FS, textures: ['moteT', 'velT'] },
      scene: { fs: SCENE_FS, textures: ['dyeT', 'trT', 'velT'] },
      moteDraw: { vs: MOTE_VS, fs: MOTE_FS, textures: ['moteT', 'velT', 'trT', 'dyeT'] },
      bloomDown: { fs: BLOOM_DOWN_FS, textures: ['srcT'] },
      bloomUp: { fs: BLOOM_UP_FS, textures: ['loT', 'hiT'] },
      final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT'] },
    },
    UNIFORM_FLOATS,
  );

  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // --- URL overrides -------------------------------------------------------------------------
  const qMode = readQueryParam('mode') as ModeName | null;
  const qPalette = readQueryParam('palette') as PaletteName | null;
  const qDrop = readQueryParam('drop') === '1';

  const modeLocked = qMode !== null && MODES.includes(qMode);
  const paletteIdxLock = PALETTES.findIndex(p => p.name === qPalette);
  const paletteLocked = paletteIdxLock >= 0;
  const views = createCamera(SHOTS, readQueryParam('shot'), () => shot, (_, name) => {
    if (name) shot = name;
  });

  // --- Audio 1D texture (64×1 RG8: R = waveform, G = log-spaced spectrum) --------------------
  const audioBytes = new Uint8Array(AUDIO_TEX_W * 2);
  audioBytes.fill(128);
  const audioTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, audioTex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG8, AUDIO_TEX_W, 1);
  setSampling(gl, 'linear');
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, AUDIO_TEX_W, 1, gl.RG, gl.UNSIGNED_BYTE, audioBytes);

  // --- Render targets (rebuilt on resize or quality change) ----------------------------------
  let W = 1, H = 1, cssW = 1, cssH = 1, lastDpr = 1;
  let worldW = 1.778, worldH = 1.0;
  let quality = 0;
  let slowFrames = 0, fastFrames = 0;

  let velA: Target | null = null, velB: Target | null = null;
  let curlT: Target | null = null, divT: Target | null = null;
  let pressA: Target | null = null, pressB: Target | null = null;
  let dyeA: Target | null = null, dyeB: Target | null = null, dyeHat: Target | null = null;
  let trRaw: Target | null = null, trSmooth: Target | null = null;
  let moteA: Target | null = null, moteB: Target | null = null;
  let sceneT: Target | null = null;
  let downs: Target[] = [];
  let ups: Target[] = [];

  const fixedMoteInit = () => {
    if (!moteA) moteA = createTarget(gl, MOTE_SIDE, MOTE_SIDE, 'rgba16f', 'nearest');
    if (!moteB) moteB = createTarget(gl, MOTE_SIDE, MOTE_SIDE, 'rgba16f', 'nearest');
  };
  fixedMoteInit();

  function freeScreenTargets() {
    if (sceneT) { deleteTarget(gl, sceneT); sceneT = null; }
    for (const t of downs) deleteTarget(gl, t);
    for (const t of ups) deleteTarget(gl, t);
    downs = [];
    ups = [];
  }

  function freeSimTargets() {
    for (const t of [velA, velB, curlT, divT, pressA, pressB, dyeA, dyeB, dyeHat, trRaw, trSmooth]) {
      if (t) deleteTarget(gl, t);
    }
    velA = velB = curlT = divT = pressA = pressB = dyeA = dyeB = dyeHat = trRaw = trSmooth = null;
  }

  let simAspectBuilt = 0;

  function buildTargets(w: number, h: number, dpr: number) {
    cssW = Math.max(1, w);
    cssH = Math.max(1, h);
    lastDpr = Math.min(dpr, 2);

    const rawW = Math.max(1, Math.round(cssW * lastDpr));
    const rawH = Math.max(1, Math.round(cssH * lastDpr));
    const cap = Math.min(1, Math.sqrt(MAX_RENDER_PIXELS / (rawW * rawH)));
    canvas.width = Math.max(1, Math.round(rawW * cap));
    canvas.height = Math.max(1, Math.round(rawH * cap));

    const qScale = QUALITY[quality][0];
    W = Math.max(64, Math.round(canvas.width * qScale));
    H = Math.max(64, Math.round(canvas.height * qScale));

    const aspect = W / H;
    worldW = aspect >= 1 ? aspect : 1.0;
    worldH = aspect >= 1 ? 1.0 : 1.0 / aspect;

    // Rebuild screen & bloom targets
    freeScreenTargets();
    sceneT = createTarget(gl, W, H, 'rgba16f', 'linear');
    let bw = W, bh = H;
    for (let i = 0; i < 4; i++) {
      bw = Math.max(8, bw >> 1);
      bh = Math.max(8, bh >> 1);
      downs.push(createTarget(gl, bw, bh, 'rgba16f', 'linear'));
    }
    for (let i = 0; i < 3; i++) {
      ups.push(createTarget(gl, downs[i].w, downs[i].h, 'rgba16f', 'linear'));
    }

    // Only rebuild fluid sim grids if aspect changed meaningfully (preserves live smoke on quality step!)
    if (!velA || Math.abs(aspect - simAspectBuilt) > 0.04) {
      freeSimTargets();
      simAspectBuilt = aspect;
      const vw = Math.max(64, Math.round(Math.sqrt(VEL_PIXELS * aspect)));
      const vh = Math.max(64, Math.round(Math.sqrt(VEL_PIXELS / aspect)));
      const dw = Math.max(128, Math.round(Math.sqrt(DYE_PIXELS * aspect)));
      const dh = Math.max(128, Math.round(Math.sqrt(DYE_PIXELS / aspect)));
      const tw = Math.max(64, Math.round(Math.sqrt(TR_PIXELS * aspect)));
      const th = Math.max(64, Math.round(Math.sqrt(TR_PIXELS / aspect)));

      velA = createTarget(gl, vw, vh, 'rg16f', 'linear');
      velB = createTarget(gl, vw, vh, 'rg16f', 'linear');
      curlT = createTarget(gl, vw, vh, 'r16f', 'linear');
      divT = createTarget(gl, vw, vh, 'r16f', 'nearest');
      pressA = createTarget(gl, vw, vh, 'r16f', 'linear');
      pressB = createTarget(gl, vw, vh, 'r16f', 'linear');
      dyeA = createTarget(gl, dw, dh, 'rgba16f', 'linear');
      dyeB = createTarget(gl, dw, dh, 'rgba16f', 'linear');
      dyeHat = createTarget(gl, dw, dh, 'rgba16f', 'linear');
      trRaw = createTarget(gl, tw, th, 'rg16f', 'linear');
      trSmooth = createTarget(gl, tw, th, 'rg16f', 'linear');
      // Seed initial sculptural curls on fresh tank
      seedTimer = 0.55;
    }
  }

  function adaptQuality(dt: number) {
    if (dt > 0.025) {
      slowFrames++;
      fastFrames = 0;
      if (slowFrames > 45 && quality < QUALITY.length - 1) {
        quality++;
        slowFrames = 0;
        buildTargets(cssW, cssH, lastDpr);
      }
    } else if (dt < 0.0155) {
      fastFrames++;
      slowFrames = 0;
      if (fastFrames > 180 && quality > 0) {
        quality--;
        fastFrames = 0;
        buildTargets(cssW, cssH, lastDpr);
      }
    } else {
      slowFrames = Math.max(0, slowFrames - 1);
    }
  }

  // --- Musical & Studio State ----------------------------------------------------------------
  let mode: ModeName = modeLocked ? qMode! : 'vortex';
  let paletteIdx = paletteLocked ? paletteIdxLock : 0;
  let prevPaletteIdx = paletteIdx;
  let paletteMix = 1.0;

  let shot: ShotName = views.held ?? 'wide';
  let camPanX = 0, camPanY = 0, camZoom = 1.0, camTilt = 0;

  let frameIdx = 0;
  let seedTimer = 0.55;
  let strongBeatCount = 0;
  let kickToggle = 0;
  let snareToggle = 0;

  // Smoothed audio envelopes (all frame-rate independent)
  let sBass = 0, sSub = 0, sMid = 0, sTreble = 0, sLevel = 0;
  let sCentroid = 0.5;
  let sStereoBal = 0; // -1 left .. +1 right
  let beatPulse = 0;
  let kickBurst = 0;
  let snarePulse = 0;
  let hatPulse = 0;
  let quietTimer = 0;

  // Phase accumulators (audio modulates rate, NEVER elapsed time × audio)
  let steerPhase = 0;
  let lightSweep = 0;
  let driftPhase = 0;

  // Snare shear jet state
  let shearX = 0, shearY = 0, shearDx = 1, shearDy = 0, shearEnv = 0, shearPig = 1;
  let obsSpin = 0;

  // Drop detector & shock-ring state
  let fastRms = 0, slowRms = 0.12;
  let dropCooldown = qDrop ? 0 : 4.0;
  let dropArmed = false;
  let dropStage = 0; // 0 = idle, 1 = vacuum dip, 2 = shock-ring eruption
  let dropTimer = 0;
  let dropTestTriggered = false;
  let dropFlash = 0;

  // Smoothly interpolated emitter states so mode transitions never pop
  const emPos = [
    [-0.5, 0.2, 1, -0.3],
    [0.5, -0.2, -1, 0.3],
    [-0.5, -0.2, 1, 0.2],
    [0.5, 0.2, -1, -0.2],
  ];
  const emPar = [
    [0.045, 0.8, 0.5, 0.0],
    [0.045, 0.8, 0.5, 1.0],
    [0.035, 0.4, 0.0, 0.3],
    [0.035, 0.4, 0.0, 0.7],
  ];
  const emExt = [
    [0.5, 0.5, 0.0, 1.0],
    [0.5, 0.5, 0.25, 1.0],
    [0.5, 0.5, 0.5, 0.0],
    [0.5, 0.5, 0.75, 0.0],
  ];
  let curObsRad = 0;

  function triggerDrop() {
    dropStage = 1;
    dropTimer = 0;
    dropArmed = false;
    dropCooldown = 8.5;
  }

  function pickNextLook(energy: number, brightness: number) {
    if (!modeLocked) {
      if (energy < 0.12) {
        mode = 'incense';
      } else if (energy > 0.55) {
        mode = mode === 'vortex' ? 'jets' : mode === 'jets' ? 'tunnel' : 'vortex';
      } else if (brightness > 0.52) {
        mode = mode === 'tunnel' ? 'vortex' : 'tunnel';
      } else {
        mode = mode === 'vortex' ? 'tunnel' : 'vortex';
      }
    }
    if (!paletteLocked) {
      prevPaletteIdx = paletteIdx;
      // Choose next gel palette guided by spectral brightness & energy
      const next = (paletteIdx + 1 + (brightness > 0.58 ? 1 : 0)) % PALETTES.length;
      paletteIdx = next;
      paletteMix = 0;
    }
  }

  function updateAudioAndChoreography(audio: AudioFrame, sens: number, speed: number, dt: number, time: number) {
    const s = clamp(sens, 0.1, 3.0);
    const sp = clamp(speed, 0.1, 3.0);

    const rawSub = clamp(audio.bands.sub * s, 0, 1.4);
    const rawBass = clamp(audio.bands.bass * s, 0, 1.4);
    const rawMid = clamp((audio.bands.lowMid * 0.4 + audio.bands.mid * 0.6) * s, 0, 1.4);
    const rawTreb = clamp((audio.bands.highMid * 0.5 + audio.bands.treble * 0.5) * s, 0, 1.4);
    const rawLevel = clamp(audio.level.rms * s * 1.6, 0, 1.4);

    const kSmooth = Math.min(1, dt * 11);
    sSub += (rawSub - sSub) * kSmooth;
    sBass += (rawBass - sBass) * kSmooth;
    sMid += (rawMid - sMid) * kSmooth;
    sTreble += (rawTreb - sTreble) * kSmooth;
    sLevel += (rawLevel - sLevel) * Math.min(1, dt * 8);

    // 2048-FFT spectral centroid in the vocal/melody band (~250 Hz – 4.5 kHz) + 1D audio texture upload
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.72 });
    const wf = audio.waveform({ fftSize: 512 });
    const nyq = audio.sampleRate * 0.5 || 22050;
    const bLo = Math.max(1, Math.round((250 / nyq) * spec.length));
    const bHi = Math.min(spec.length - 1, Math.round((4500 / nyq) * spec.length));
    let wSum = 0, iSum = 0;
    for (let i = bLo; i <= bHi; i++) {
      const v = spec[i];
      wSum += v;
      iSum += v * (i - bLo);
    }
    const targetCentroid = wSum > 30 ? clamp(iSum / (wSum * Math.max(1, bHi - bLo)), 0, 1) : 0.5;
    sCentroid += (targetCentroid - sCentroid) * Math.min(1, dt * 6);

    // Stereo balance for opposing nozzle asymmetry
    const st = audio.stereo();
    let lSum = 0, rSum = 0;
    const step = 32;
    for (let i = 0; i < st.left.length; i += step) {
      lSum += st.left[i] * st.left[i];
      rSum += st.right[i] * st.right[i];
    }
    const bal = (rSum - lSum) / Math.max(lSum + rSum, 1e-5);
    sStereoBal += (clamp(bal * 2.2, -1, 1) - sStereoBal) * Math.min(1, dt * 7);

    // Pack 64-sample waveform (R) & log-spaced spectrum (G) into audioTex
    for (let i = 0; i < AUDIO_TEX_W; i++) {
      const wi = Math.floor((i / AUDIO_TEX_W) * wf.length);
      const si = Math.min(spec.length - 1, Math.floor(Math.pow(spec.length, i / AUDIO_TEX_W) - 1));
      audioBytes[i * 2] = wf[wi];
      audioBytes[i * 2 + 1] = spec[si];
    }
    gl.bindTexture(gl.TEXTURE_2D, audioTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, AUDIO_TEX_W, 1, gl.RG, gl.UNSIGNED_BYTE, audioBytes);

    // Phase accumulators (frame-rate independent, never elapsedTime × audio)
    steerPhase += dt * sp * (0.28 + sMid * 1.15 + sCentroid * 0.45);
    lightSweep += dt * sp * (0.16 + sMid * 0.55 + sLevel * 0.25);
    driftPhase += dt * sp * (0.22 + sLevel * 0.35);

    // Beat, kick, snare, hat envelopes (decay in real seconds!)
    beatPulse *= Math.exp(-dt / 0.105);
    kickBurst *= Math.exp(-dt / 0.13);
    snarePulse *= Math.exp(-dt / 0.12);
    hatPulse *= Math.exp(-dt / 0.065);
    shearEnv *= Math.exp(-dt / 0.14);
    obsSpin *= Math.exp(-dt / 0.35);
    dropFlash *= Math.exp(-dt / 0.28);

    const hit = beatHit(audio);
    const bStr = beatStrength(audio);
    if (hit) {
      const scaled = clamp(bStr * (0.75 + 0.35 * s), 0, 1.3);
      beatPulse = Math.max(beatPulse, scaled);

      const isStrong = bStr >= STRONG_BEAT;
      const highBpm = audio.beat.bpm > 135;
      if (isStrong) {
        strongBeatCount++;
        // High-tempo discipline (adopted from Codex discussion): on fast tracks gate heavy plume launches
        // to alternating strong kicks while keeping every single beat flash + shove crisp!
        if (!highBpm || strongBeatCount % 2 === 0) {
          kickBurst = Math.max(kickBurst, scaled);
          kickToggle = 1 - kickToggle;
        } else {
          kickBurst = Math.max(kickBurst, scaled * 0.48);
        }

        if (dropArmed) {
          triggerDrop();
        } else {
          if (!views.held && strongBeatCount % 16 === 0) {
            const idx = SHOTS.indexOf(shot);
            shot = SHOTS[(idx + 1) % SHOTS.length];
          }
          if (strongBeatCount % 32 === 0) {
            pickNextLook(sLevel, sCentroid);
          }
        }
      } else {
        // Gentle accent pulse on soft/untracked music
        kickBurst = Math.max(kickBurst, scaled * 0.55);
      }
    }

    // Offbeat kick shove
    if (audio.onsets.kick.hit && !hit) {
      const kStr = clamp(audio.onsets.kick.strength * 0.35 * s, 0, 0.7);
      kickBurst = Math.max(kickBurst, kStr * 0.65);
      beatPulse = Math.max(beatPulse, kStr * 0.35);
    }

    // Snare: cross-frame Kelvin-Helmholtz shear slice + Rim Slit flash + tunnel Magnus spin
    if (audio.onsets.snare.hit) {
      const sn = clamp(audio.onsets.snare.strength * 0.45 * s, 0.2, 1.2);
      const gate = audio.beat.confidence < 0.3 ? 0.55 : 1.0;
      snarePulse = Math.max(snarePulse, sn * gate);
      snareToggle = 1 - snareToggle;
      const side = snareToggle === 0 ? -1 : 1;
      const ang = (side > 0 ? 0.28 : Math.PI - 0.28) + (sCentroid - 0.5) * 0.45;
      shearX = side * -0.18 * worldW;
      shearY = (snareToggle === 0 ? -0.1 : 0.1) * worldH;
      shearDx = Math.cos(ang);
      shearDy = Math.sin(ang);
      shearEnv = clamp(sn * gate, 0.3, 1.15);
      shearPig = snareToggle === 0 ? 0.92 : 0.08;
      obsSpin = side * (2.6 + sn * 1.4);
    }

    // Hi-hats: aerosol mote glint + micro-vorticity ripples
    if (audio.onsets.hat.hit) {
      const hStr = clamp(audio.onsets.hat.strength * 0.4 * s, 0.15, 1.0);
      hatPulse = Math.max(hatPulse, hStr);
    } else {
      hatPulse = Math.max(hatPulse, clamp(audio.onsets.hat.envelope * 0.45 * s, 0, 0.6));
    }

    // Quiet / Silence auto-settle into sculptural incense mode
    const isQuiet = audio.silent || (sLevel < 0.08 && audio.beat.confidence < 0.3);
    if (isQuiet) {
      quietTimer += dt;
      if (!modeLocked && quietTimer > 3.2 && mode !== 'incense') {
        mode = 'incense';
      }
    } else {
      if (!modeLocked && quietTimer > 3.2 && mode === 'incense' && sLevel > 0.22 && bStr >= STRONG_BEAT) {
        mode = sBass > 0.45 ? 'vortex' : 'tunnel';
      }
      quietTimer = Math.max(0, quietTimer - dt * 2.0);
    }

    // Drop detection (0.3 s fast RMS vs 6.0 s slow RMS, 8.5 s cooldown)
    fastRms += (audio.level.rms - fastRms) * Math.min(1, dt / 0.3);
    slowRms += (audio.level.rms - slowRms) * Math.min(1, dt / 6.0);
    dropCooldown = Math.max(0, dropCooldown - dt);

    if (qDrop && !dropTestTriggered && time > 1.8) {
      dropTestTriggered = true;
      triggerDrop();
    } else if (time > 5.0 && dropCooldown <= 0 && !dropArmed && dropStage === 0) {
      if (fastRms > slowRms * 1.48 + 0.06 && sBass > 0.38 && !audio.silent) {
        dropArmed = true;
      }
    }

    // Advance active drop event
    if (dropStage === 1) {
      dropTimer += dt;
      if (dropTimer >= 0.14) {
        dropStage = 2;
        dropTimer = 0;
        dropFlash = 1.0;
        if (!modeLocked) mode = mode === 'jets' ? 'vortex' : 'jets';
        if (!paletteLocked) {
          prevPaletteIdx = paletteIdx;
          paletteIdx = (paletteIdx + 1) % PALETTES.length;
          paletteMix = 0;
        }
      }
    } else if (dropStage === 2) {
      dropTimer += dt;
      if (dropTimer >= 0.65) {
        dropStage = 0;
        dropTimer = 0;
      }
    }

    // Smooth palette handover
    if (paletteMix < 1.0) {
      paletteMix = Math.min(1.0, paletteMix + dt * 1.4);
    }

    // Seed countdown (ensures immediate rich sculpture on mount)
    if (seedTimer > 0) seedTimer = Math.max(0, seedTimer - dt);
  }

  function updateNozzlesAndCamera(scale: number, dt: number, silent: boolean) {
    const sc = clamp(scale, 0.5, 3.0);
    const sz = Math.pow(sc, 0.45); // Gentle perceptual nozzle/obstacle scaling across 0.5..3
    const portrait = worldH > worldW;
    const minSpan = Math.min(worldW, worldH);
    const seedBoost = seedTimer > 0 ? 1.15 : 0;

    // Target nozzle configs per mode (4 emitters)
    const tPos = [
      [0, 0, 1, 0],
      [0, 0, -1, 0],
      [0, 0, 1, 0],
      [0, 0, -1, 0],
    ];
    const tPar = [
      [0.04, 0, 0, 0],
      [0.04, 0, 0, 1],
      [0.03, 0, 0, 0.3],
      [0.03, 0, 0, 0.7],
    ];
    const tExt = [
      [0.5, 0.5, 0.0, 0],
      [0.5, 0.5, 0.25, 0],
      [0.5, 0.5, 0.5, 0],
      [0.5, 0.5, 0.75, 0],
    ];

    const steer = Math.sin(steerPhase) * 0.28 + (sCentroid - 0.5) * 0.38;
    const stereoL = clamp(1.0 - sStereoBal * 0.35, 0.65, 1.35);
    const stereoR = clamp(1.0 + sStereoBal * 0.35, 0.65, 1.35);
    let targetObsRad = 0;

    if (mode === 'vortex') {
      // Two opposing vortex cannons aiming slightly off-axis so colliding rings roll into asymmetric spirals
      const sepX = portrait ? worldW * 0.26 : worldW * 0.36;
      const sepY = portrait ? worldH * 0.34 : worldH * 0.14;
      const a0 = (portrait ? -1.18 : -0.22) + steer * 0.45;
      const a1 = (portrait ? 1.96 : Math.PI - 0.22) - steer * 0.45;

      const baseVel = 0.74 + sBass * 0.78 + kickBurst * 1.28 + seedBoost * 0.9;
      const baseDye = (silent ? 0.36 : 0.42 + sLevel * 0.46 + kickBurst * 1.12) + seedBoost * 0.92;
      const rad = 0.038 * sz * (1.0 + 0.16 * sSub);

      // Cannon 0 (warm key side, lower-left)
      const k0 = kickToggle === 0 ? 1.18 : 0.85;
      tPos[0] = [-sepX, sepY, Math.cos(a0), Math.sin(a0)];
      tPar[0] = [rad, baseVel * k0 * stereoL, baseDye * k0 * stereoL, 0.08];
      tExt[0] = [0.65 + kickBurst * 0.9, 0.65, 0.0, 1.0];

      // Cannon 1 (cool rim side, upper-right)
      const k1 = kickToggle === 1 ? 1.18 : 0.85;
      tPos[1] = [sepX, -sepY, Math.cos(a1), Math.sin(a1)];
      tPar[1] = [rad, baseVel * k1 * stereoR, baseDye * k1 * stereoR, 0.92];
      tExt[1] = [0.55 + snarePulse * 0.7, 0.72, 0.33, 1.0];

      // Subtle rising center accent wisp on mids
      tPos[2] = [Math.sin(steerPhase * 0.7) * 0.16 * worldW, worldH * 0.38, Math.sin(steer) * 0.4, -1.0];
      tPar[2] = [0.022 * sz, 0.42 + sMid * 0.6, (0.28 + sMid * 0.55) * (silent ? 0.3 : 1.0), 0.5];
      tExt[2] = [0.85, 0.95, 0.6, 0.7];
    } else if (mode === 'tunnel') {
      // Aerodynamic wind tunnel: 4 stacked laminar smoke-rake ribbons flowing past a solid cylinder!
      targetObsRad = 0.108 * minSpan * clamp(sz, 0.65, 1.55);
      const vel = 0.98 + sBass * 0.68 + kickBurst * 0.98 + seedBoost * 0.85;
      const dye = (silent ? 0.48 : 0.58 + sLevel * 0.44 + kickBurst * 0.85) + seedBoost * 0.9;
      const rad = 0.021 * sz;
      const offsets = [-0.19, -0.065, 0.065, 0.19];
      for (let i = 0; i < 4; i++) {
        const off = offsets[i] * minSpan + Math.sin(steerPhase + i * 0.9) * 0.025;
        if (!portrait) {
          tPos[i] = [-worldW * 0.44, off, 1.0, Math.sin(steerPhase * 0.6 + i) * 0.06];
        } else {
          tPos[i] = [off, worldH * 0.44, Math.sin(steerPhase * 0.6 + i) * 0.06, -1.0];
        }
        tPar[i] = [rad, vel * (0.9 + 0.15 * (i % 2)), dye, i % 2 === 0 ? 0.12 : 0.88];
        tExt[i] = [0.35 + kickBurst * 0.4, 0.92, i * 0.22, 1.0];
      }
    } else if (mode === 'incense') {
      // Meditative high-speed photography: 2 slender hot laminar ribbons rising slowly through light
      const sway = Math.sin(driftPhase) * 0.08 * worldW;
      const vel = 0.48 + sMid * 0.32 + kickBurst * 0.45 + seedBoost * 0.55;
      const dye = 0.92 + sLevel * 0.45 + kickBurst * 0.55 + seedBoost * 0.85;
      const rad = 0.020 * sz;

      tPos[0] = [-0.15 * worldW + sway, worldH * 0.34, 0.12 + Math.sin(steerPhase) * 0.22, -1.0];
      tPar[0] = [rad, vel * 1.08, dye * 1.08, 0.12];
      tExt[0] = [1.35 + kickBurst * 0.65, 1.0, 0.0, 1.0];

      tPos[1] = [0.15 * worldW - sway * 0.7, worldH * 0.34, -0.12 - Math.sin(steerPhase * 0.85) * 0.22, -1.0];
      tPar[1] = [rad * 0.94, vel * 0.96, dye * 0.92, 0.88];
      tExt[1] = [1.15 + snarePulse * 0.5, 1.0, 0.45, 0.95];
    } else {
      // jets: 4-corner swirling tangential cross-jets feeding a luminous central vortex eye
      const rx = worldW * 0.34, ry = worldH * 0.30;
      const corners: [number, number][] = [
        [-rx, ry],
        [rx, -ry],
        [-rx, -ry],
        [rx, ry],
      ];
      const vel = 0.78 + sBass * 0.85 + kickBurst * 1.15 + seedBoost * 0.85;
      const dye = (silent ? 0.35 : 0.44 + sLevel * 0.48 + kickBurst * 0.92) + seedBoost * 0.85;
      const rad = 0.036 * sz;
      const twist = 0.34 + 0.22 * Math.sin(steerPhase);
      for (let i = 0; i < 4; i++) {
        const [cx, cy] = corners[i];
        const toC = Math.hypot(cx, cy) || 1;
        // Aim inward + tangential swirl so jets form a dramatic hollow swirling eye
        const dx = (-cx / toC) * Math.cos(twist) - (-cy / toC) * Math.sin(twist);
        const dy = (-cx / toC) * Math.sin(twist) + (-cy / toC) * Math.cos(twist);
        const active = (i < 2 || sLevel > 0.22 || kickBurst > 0.25 || seedTimer > 0) ? 1.0 : 0.45;
        tPos[i] = [cx, cy, dx, dy];
        tPar[i] = [rad, vel * (i % 2 === 0 ? stereoL : stereoR), dye * active, i % 2 === 0 ? 0.1 : 0.9];
        tExt[i] = [0.6 + kickBurst * 0.8, 0.78, i * 0.24, active];
      }
    }

    // Smooth nozzle & obstacle handover (preserves live smoke across mode changes!)
    const kEmit = Math.min(1, dt * 5.2);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        emPos[i][j] = lerp(emPos[i][j], tPos[i][j], kEmit);
        emPar[i][j] = lerp(emPar[i][j], tPar[i][j], kEmit);
        emExt[i][j] = lerp(emExt[i][j], tExt[i][j], kEmit);
      }
      const dLen = Math.hypot(emPos[i][2], emPos[i][3]);
      if (dLen > 1e-4) {
        emPos[i][2] /= dLen;
        emPos[i][3] /= dLen;
      } else {
        emPos[i][2] = 1;
        emPos[i][3] = 0;
      }
    }
    curObsRad = lerp(curObsRad, targetObsRad, Math.min(1, dt * 3.8));

    // Virtual studio camera framing (wide >= 1.07 cleanly crops the open outflow border!)
    let tgtPanX = 0, tgtPanY = 0, tgtZoom = 1.08, tgtTilt = 0;
    const scaleZoom = clamp(0.84 + 0.16 * sc, 0.84, 1.32);
    if (shot === 'wide') {
      tgtZoom = 1.08 * scaleZoom;
      tgtPanX = Math.sin(driftPhase * 0.4) * 0.022 * worldW;
      tgtPanY = Math.cos(driftPhase * 0.35) * 0.014 * worldH;
      tgtTilt = Math.sin(driftPhase * 0.25) * 0.022;
    } else if (shot === 'macro') {
      tgtZoom = 1.42 * scaleZoom;
      tgtPanX = Math.sin(driftPhase * 0.55) * 0.08 * worldW;
      tgtPanY = Math.cos(driftPhase * 0.48) * 0.05 * worldH;
      tgtTilt = Math.sin(driftPhase * 0.35) * 0.04;
    } else if (shot === 'low') {
      tgtZoom = 1.16 * scaleZoom;
      tgtPanX = -0.04 * worldW + Math.sin(driftPhase * 0.4) * 0.03 * worldW;
      tgtPanY = 0.07 * worldH;
      tgtTilt = -0.045;
    } else {
      // drift
      tgtZoom = (1.12 + 0.14 * Math.sin(driftPhase * 0.45)) * scaleZoom;
      tgtPanX = Math.sin(driftPhase * 0.65) * 0.09 * worldW;
      tgtPanY = Math.cos(driftPhase * 0.52) * 0.06 * worldH;
      tgtTilt = Math.sin(driftPhase * 0.4) * 0.055;
    }

    const kCam = Math.min(1, dt * 2.4);
    camPanX = lerp(camPanX, tgtPanX, kCam);
    camPanY = lerp(camPanY, tgtPanY, kCam);
    camZoom = lerp(camZoom, tgtZoom, kCam);
    camTilt = lerp(camTilt, tgtTilt, kCam);
  }

  function writeUniforms(time: number, simDt: number, scale: number, hueShift: number) {
    const aspect = W / H;
    const pA = PALETTES[prevPaletteIdx];
    const pB = PALETTES[paletteIdx];
    const pm = paletteMix * paletteMix * (3 - 2 * paletteMix);
    const mix3 = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
      lerp(a[0], b[0], pm),
      lerp(a[1], b[1], pm),
      lerp(a[2], b[2], pm),
    ];

    const keyRgb = mix3(pA.key, pB.key);
    const rimRgb = mix3(pA.rim, pB.rim);
    const smA = mix3(pA.smokeA, pB.smokeA);
    const smB = mix3(pA.smokeB, pB.smokeB);
    const baseExp = lerp(pA.exposure, pB.exposure, pm);
    const baseBloom = lerp(pA.bloom, pB.bloom, pm);

    // Motivated theatrical Fresnel light positions just outside frame + melodic beam sweep
    const keyX = -worldW * 0.56 + Math.sin(lightSweep * 0.7) * 0.10 * worldW;
    const keyY = -worldH * 0.56 + Math.cos(lightSweep * 0.5) * 0.06 * worldH;
    const keyTargetX = 0.06 * worldW + Math.sin(lightSweep * 0.9) * 0.12 * worldW;
    const keyTargetY = 0.04 * worldH + (sCentroid - 0.5) * 0.16 * worldH;
    const keyAim = Math.atan2(keyTargetY - keyY, keyTargetX - keyX);

    const rimX = worldW * 0.58 + Math.cos(lightSweep * 0.65) * 0.08 * worldW;
    const rimY = worldH * 0.54 + Math.sin(lightSweep * 0.55) * 0.08 * worldH;
    const rimTargetX = -0.04 * worldW - Math.sin(lightSweep * 0.8) * 0.10 * worldW;
    const rimTargetY = -0.04 * worldH - (sCentroid - 0.5) * 0.14 * worldH;
    const rimAim = Math.atan2(rimTargetY - rimY, rimTargetX - rimX);

    // Light intensities: pitch-black resting studio + crisp theatrical Fresnel flashes on beats/snares!
    const dip = dropStage === 1 ? 0.20 : 1.0;
    const keyIntensity = (0.68 + sBass * 0.34 + beatPulse * 1.45 + dropFlash * 1.15) * dip;
    const rimIntensity = (0.56 + sMid * 0.32 + snarePulse * 1.55 + hatPulse * 0.26 + dropFlash * 0.9) * dip;

    // Obstacle position (upwind of center in tunnel mode)
    const portrait = worldH > worldW;
    const obsX = portrait ? 0.0 : -worldW * 0.14;
    const obsY = portrait ? worldH * 0.14 : 0.0;

    // Drop ring parameters
    let dropRad = 0.05, dropForce = 0;
    if (dropStage === 1) {
      dropRad = 0.22;
      dropForce = -1.6; // Vacuum pull before shock eruption
    } else if (dropStage === 2) {
      dropRad = 0.05 + dropTimer * 0.92;
      dropForce = Math.max(0, 1.0 - dropTimer / 0.65) * 2.8;
    }

    const hueRad = ((hueShift % 360) * Math.PI) / 180;
    const modeIdx = MODES.indexOf(mode);
    const vort = (mode === 'incense' ? 11.0 : mode === 'tunnel' ? 18.0 : 21.0) + sMid * 10.0 + hatPulse * 7.0;
    const buoy = mode === 'incense' ? 0.56 : 0.22 + sBass * 0.14;
    const diss = mode === 'incense' ? 0.05 : mode === 'tunnel' ? 0.14 + sLevel * 0.10 : 0.40 + sLevel * 0.24;
    const zoomWithBreath = camZoom * (1.0 + beatPulse * 0.035 + dropFlash * 0.06);

    U.set([W, H, aspect, time % 1000], 0);
    U.set([worldW, worldH, 1 / velA!.w, 1 / velA!.h], 4);
    U.set([1 / dyeA!.w, 1 / dyeA!.h, 1 / trRaw!.w, 1 / trRaw!.h], 8);
    U.set([simDt, vort, buoy, diss], 12);
    U.set([camPanX, camPanY, zoomWithBreath, camTilt], 16);
    U.set([obsX, obsY, curObsRad, obsSpin], 20);
    U.set([keyX, keyY, keyAim, 0.81], 24);
    U.set([rimX, rimY, rimAim, 0.85], 28);
    U.set([keyRgb[0], keyRgb[1], keyRgb[2], keyIntensity], 32);
    U.set([rimRgb[0], rimRgb[1], rimRgb[2], rimIntensity], 36);
    U.set([smA[0], smA[1], smA[2], baseExp], 40);
    U.set([smB[0], smB[1], smB[2], baseBloom], 44);
    U.set([beatPulse, snarePulse, hatPulse, sBass], 48);
    U.set([sMid, sTreble, sLevel, clamp(0.45 + sLevel * 1.1, 0.25, 1.6)], 52);
    U.set([Math.cos(hueRad), Math.sin(hueRad), frameIdx, 0.013 + sBass * 0.011 + beatPulse * 0.022], 56);
    U.set([modeIdx, dropFlash, clamp(scale, 0.5, 3.0), 0.92 + sTreble * 0.35], 60);
    U.set([shearX, shearY, shearDx, shearDy], 64);
    U.set([0.055, shearEnv * 2.1, shearEnv * 0.36, shearPig], 68);
    U.set([0.0, 0.0, dropRad, dropForce], 72);

    for (let i = 0; i < 4; i++) {
      U.set(emPos[i], 76 + i * 4);
      U.set(emPar[i], 92 + i * 4);
      U.set(emExt[i], 108 + i * 4);
    }
  }

  /** Renders instanced velocity-aligned aerosol motes additively into target. */
  function drawMotes(target: Target, p: Program, textures: readonly WebGLTexture[], count: number) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    passes.use(p);
    for (let i = 0; i < textures.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textures[i]);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    gl.disable(gl.BLEND);
  }

  return app.instance({
    camera: views,
    resize: buildTargets,

    frame({ audio, settings, dt, time }) {
      if (time > 3.0) adaptQuality(dt);
      if (!sceneT || !velA || !velB || !dyeA || !dyeB || !dyeHat || !pressA || !pressB || !curlT || !divT || !trRaw || !trSmooth || !moteA || !moteB) {
        return;
      }

      frameIdx = (frameIdx + 1) % 65536;
      const safeDt = Math.min(dt, 1 / 30);
      const speedClamped = clamp(settings.speed, 0.1, 3.0);
      const simDt = safeDt * clamp(0.45 + 0.55 * speedClamped, 0.25, 1.9);

      updateAudioAndChoreography(audio, settings.sensitivity, speedClamped, safeDt, time);
      updateNozzlesAndCamera(settings.scale, safeDt, audio.silent);
      writeUniforms(time, simDt, settings.scale, settings.hueShift);
      ubo.upload();

      // 1. Curl / Vorticity
      passes.draw(curlT, prog.curl, [velA.tex]);

      // 2. Velocity Step (advect + vorticity confinement + buoyancy + audio nozzles/shear/drop + obstacle)
      passes.draw(velB, prog.vel, [velA.tex, curlT.tex, dyeA.tex, audioTex]);
      [velA, velB] = [velB, velA];

      // 3. Divergence
      passes.draw(divT, prog.div, [velA.tex]);

      // 4. Warm-started Jacobi Pressure Solve (14 iterations)
      for (let i = 0; i < JACOBI_ITERS; i++) {
        passes.draw(pressB, prog.press, [pressA.tex, divT.tex]);
        [pressA, pressB] = [pressB, pressA];
      }

      // 5. Pressure Projection (incompressible velocity field)
      passes.draw(velB, prog.proj, [velA.tex, pressA.tex]);
      [velA, velB] = [velB, velA];

      // 6. Smoke Advect — 2-pass MacCormack with strict min/max clamp + waveform-pleated injection
      passes.draw(dyeHat, prog.dyeFwd, [dyeA.tex, velA.tex]);
      passes.draw(dyeB, prog.dyeAdv, [dyeA.tex, dyeHat.tex, velA.tex, audioTex]);
      [dyeA, dyeB] = [dyeB, dyeA];

      // 7. Volumetric Beer-Lambert Transmittance + 5-tap Smooth Filter
      passes.draw(trRaw, prog.trans, [dyeA.tex]);
      passes.draw(trSmooth, prog.transBlur, [trRaw.tex]);

      // 8. Backlit Aerosol Motes / Embers GPU Step
      passes.draw(moteB, prog.moteSim, [moteA.tex, velA.tex]);
      [moteA, moteB] = [moteB, moteA];

      // 9. Full-Res HDR Lit Smoke + Shadowed Fresnel Cones + Solid Obstacle
      passes.draw(sceneT, prog.scene, [dyeA.tex, trSmooth.tex, velA.tex]);

      // 10. Backlit Aerosol Motes & Embers (additive velocity-aligned streaks)
      const activeMotes = Math.round(MOTE_COUNT * QUALITY[quality][1]);
      drawMotes(sceneT, prog.moteDraw, [moteA.tex, velA.tex, trSmooth.tex, dyeA.tex], activeMotes);

      // 11. 4-Level Dual-Scale HDR Bloom Pyramid
      passes.use(prog.bloomDown);
      gl.uniform1f(prog.bloomDown.loc('uThreshold'), 1.05);
      passes.draw(downs[0], prog.bloomDown, [sceneT.tex]);
      gl.uniform1f(prog.bloomDown.loc('uThreshold'), 0.0);
      for (let i = 1; i < downs.length; i++) {
        passes.draw(downs[i], prog.bloomDown, [downs[i - 1].tex]);
      }
      passes.use(prog.bloomUp);
      for (let i = ups.length - 1; i >= 0; i--) {
        gl.uniform1f(prog.bloomUp.loc('uWeight'), i === 0 ? 0.65 : 0.85);
        passes.draw(ups[i], prog.bloomUp, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      }

      // 12. Film Finish (ACES tone curve, subtle lateral CA, vignette, animated 35mm grain)
      passes.draw(null, prog.final, [sceneT.tex, ups[0].tex]);
    },

    dispose() {
      freeScreenTargets();
      freeSimTargets();
      if (moteA) { deleteTarget(gl, moteA); moteA = null; }
      if (moteB) { deleteTarget(gl, moteB); moteB = null; }
      gl.deleteTexture(audioTex);
    },
  });
};

export default FluidSmoke;

export const options = [
  choice('mode', 'Scene', MODES),
  choice('palette', 'Colors', PALETTES.map(x => x.name)),
];
