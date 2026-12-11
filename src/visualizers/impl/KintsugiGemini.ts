/**
 * Kintsugi (Gemini): a glazed ceramic stoneware plate fractured by rhythm and healed with molten gold.
 *
 * Raw WebGL2 multi-pass PBR + 3D procedural fracture simulation:
 * - At startup, a single procedural GPU pass bakes a seamless mipmapped 512x512 ceramic relief &
 *   exact-distance organic crazing map (zero external assets, minimal per-frame texture bandwidth).
 * - A concave hand-thrown ceramic plate fills the viewport (landscape or portrait) with a raised
 *   glazed outer rim catching low raking studio light and an angled cool studio softbox reflection.
 * - Kick / beat hits fracture the ceramic from new off-centre impact sites via jagged radial spokes
 *   and staggered concentric ring splits, animating crack propagation outward in proportion to hit
 *   strength.
 * - Shards are real 3D extruded ceramic slabs (glazed top face, 45° chipped bevel lip, rough dark
 *   stoneware wall) with per-shard spring-damper lift, tilt, and radial spread driven by impacts
 *   and bass. Each shard carries mitered kintsugi gold lacquer lips anchored to its exact 3D edge.
 * - Early-Z ordering renders 3D shards first and the molten kiln crevice underlayer second only
 *   where cracks open (depth == 1.0), avoiding wasted full-screen shading behind opaque ceramic.
 * - Fresh cracks reveal deep shadowed crevices glowing with saturated fiery molten gold and casting
 *   warm rim reflections onto chipped ceramic bevels; snare hits send molten gold flash waves racing
 *   through open seams; hi-hats creep ultra-fine dark hairline crazing through the clearcoat glaze;
 *   melody/spectrum shifts the stoneware glaze between dark celadon, sumi ink, and kiln oxblood.
 * - Over a song, damage accumulates into lustrous brushed 24k gold seams and gilded lacquer inlays
 *   so late in a song gold visually outweighs glaze while crisp dark ceramic islands stay distinct
 *   and active kicks re-melt and re-lift seams. Track changes or extended silence gracefully turn
 *   the potter's wheel to bring in a fresh uncracked ceramic plate.
 *
 * URL parameters (optional, for inspection/capture):
 * - ?glaze=celadon|ink|oxblood   lock ceramic glaze tone
 * - ?damage=0..1                 seed initial fracture & gilding amount
 * - ?seed=<number>               deterministic fracture seed
 */
import type { AudioFrame } from '../../audio/types';
import type { TrackMetadata } from '../../types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target,
} from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Geometry & simulation constants

const PLATE_RADIUS = 1.58;
const MAX_SHARDS = 132;
const MAX_SEAMS = 640;
const MAX_SPARKS = 56;
const MIN_SHARD_AREA = 0.0075;
const MIN_SHARD_WIDTH = 0.040;
const SUBDIV_STEP = 0.036;
const BEVEL_WIDTH = 0.0075;
const WALL_DEPTH = 0.064;

const CERAMIC_TEX_SIZE = 512;
const SHARD_TEX_W = 256;
const SEAM_TEX_W = 1024;
const UNIFORM_FLOATS = 56; // 14 * vec4
const MAX_RENDER_PIXELS = 2560 * 1440;
const SCENE_SCALE = 0.78;
const MAX_SCENE_PIXELS = 1600 * 900;

// ---------------------------------------------------------------------------------------------
// GLSL shaders (WebGL2)

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;        // 0: W, H, aspect, baseExtent
  vec4 fres;       // 4: FW, FH, 1/FW, 1/FH
  vec4 time;       // 8: flowPhase, lightPhase, crazingExtent, songDamage
  vec4 audio1;     // 12: kickPulse, snareFlash, hatShimmer, bassHeave
  vec4 audio2;     // 16: energy, dropLevel, moltenGlobal, plateAlpha
  vec4 glaze;      // 20: celadonMix, inkMix, oxbloodMix, hueShiftRad
  vec4 cam;        // 24: camX, camY, zoom, plateAngle
  vec4 light;      // 28: keyDirX, keyDirY, keyDirZ, rakingGain
  vec4 fx;         // 32: exposure, bloomGain, vignette, grainSeed
  vec4 impacts[5]; // 36..55: (x, y, moltenStrength, radius)
} u;
`;

const COMMON_GLSL = /* glsl */ `
const float PI = 3.14159265;
const float CAM_Z = 3.15;

mat2 rot2(float a) { float c = cos(a); float s = sin(a); return mat2(c, s, -s, c); }

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

// Fast smooth concave ceramic plate dish height + raised lip (no expensive pow()!)
float dishHeight(vec2 p) {
  float r2 = dot(p, p);
  float r = sqrt(r2);
  float t = clamp((r - 0.34) * 1.12, 0.0, 1.0);
  float bowl = 0.155 * t * t;
  float dr = (r - 1.09) * 10.5;
  float lip = 0.044 * exp(-dr * dr);
  return bowl + lip;
}

// Analytical dish normal (zero finite-difference extra dishHeight calls!)
vec3 dishNormal(vec2 p) {
  float r = max(length(p), 1e-4);
  float t = clamp((r - 0.34) * 1.12, 0.0, 1.0);
  float dBowl = 0.347 * t;
  float dr = (r - 1.09) * 10.5;
  float dLip = -0.924 * dr * exp(-dr * dr);
  float dh = dBowl + dLip;
  return normalize(vec3(-(p / r) * dh, 1.0));
}

vec2 uvToPlate(vec2 uv) {
  vec2 ndc = vec2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  float ext = u.res.w / max(0.25, u.cam.z);
  vec2 p = vec2(ndc.x * ext * u.res.z, ndc.y * ext) + u.cam.xy;
  return rot2(-u.cam.w) * p;
}

// Studio environment map: dark moody studio + angled cool overhead softbox + warm raking strip.
vec3 studioEnv(vec3 R) {
  float sb = dot(R, vec3(-0.460, 0.500, 0.734));
  float softbox = smoothstep(0.81, 0.94, sb);
  float softboxCore = smoothstep(0.91, 0.985, sb);

  float sb2 = smoothstep(0.87, 0.975, dot(R, vec3(0.541, 0.401, 0.740)));

  vec3 rakeDir = normalize(vec3(u.light.x, u.light.y, max(0.22, u.light.z)));
  float rd = max(dot(R, rakeDir), 0.0);
  float rd2 = rd * rd;
  float rd4 = rd2 * rd2;
  float rake = rd4 * rd4 * rd4;

  float sky = smoothstep(0.0, 0.95, R.z);

  vec3 col = vec3(0.010, 0.016, 0.018) * sky;
  col += vec3(0.56, 0.66, 0.74) * (softbox * 0.74 + softboxCore * 0.78);
  col += vec3(0.36, 0.45, 0.52) * sb2 * 0.45;
  col += vec3(1.00, 0.86, 0.62) * (rake * 0.68 + rd4 * 0.14) * u.light.w;
  return col;
}

// Fast microfacet GGX-like specular lobe (half the ALU of full Smith-GGX, identical crisp highlight)
float fastSpec(vec3 N, vec3 V, vec3 L, float rough) {
  vec3 H = normalize(V + L);
  float NdotH = max(dot(N, H), 0.0);
  float a = max(0.05, rough * rough);
  float a2 = a * a;
  float d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d + 1e-4) * 0.25;
}

// Rich saturated fiery molten gold ramp
vec3 moltenRamp(float t) {
  t = clamp(t, 0.0, 2.0);
  vec3 dark  = vec3(0.022, 0.005, 0.001);
  vec3 forge = vec3(1.18, 0.17, 0.006);
  vec3 amber = vec3(2.45, 0.72, 0.032);
  vec3 gold  = vec3(3.35, 1.52, 0.14);
  vec3 core  = vec3(4.35, 2.95, 0.82);
  vec3 c = mix(dark, forge, smoothstep(0.0, 0.36, t));
  c = mix(c, amber, smoothstep(0.30, 0.84, t));
  c = mix(c, gold, smoothstep(0.78, 1.42, t));
  c = mix(c, core, smoothstep(1.38, 1.98, t));
  return c;
}

vec3 hueRotate(vec3 col, float rad) {
  if (abs(rad) < 1e-4) return col;
  vec3 k = vec3(0.57735);
  float c = cos(rad);
  float s = sin(rad);
  return max(vec3(0.0), col * c + cross(k, col) * s + k * dot(k, col) * (1.0 - c));
}
`;

// --- Startup Bake Pass: seamless tileable 512x512 stoneware relief + exact 2-pass Voronoi crazing ---

const BAKE_CERAMIC_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
float pnoise(vec2 p, float period) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  vec2 i00 = mod(i, period);
  vec2 i10 = mod(i + vec2(1.0, 0.0), period);
  vec2 i01 = mod(i + vec2(0.0, 1.0), period);
  vec2 i11 = mod(i + vec2(1.0, 1.0), period);
  return mix(
    mix(hash21(i00), hash21(i10), w.x),
    mix(hash21(i01), hash21(i11), w.x),
    w.y
  );
}

float pfbm(vec2 uv) {
  float v = 0.0;
  v += 0.50 * pnoise(uv * 6.0, 6.0);
  v += 0.25 * pnoise(uv * 12.0 + 3.1, 12.0);
  v += 0.14 * pnoise(uv * 24.0 + 7.4, 24.0);
  v += 0.08 * pnoise(uv * 48.0 + 11.2, 48.0);
  return v;
}

void main() {
  vec2 uv = vUv;
  float per = 10.0;
  vec2 warp = vec2(
    pnoise(uv * 5.0 + 1.7, 5.0) - 0.5,
    pnoise(uv * 5.0 + 8.3, 5.0) - 0.5
  ) * 0.45 + vec2(
    pnoise(uv * 10.0 + 4.1, 10.0) - 0.5,
    pnoise(uv * 10.0 + 13.7, 10.0) - 0.5
  ) * 0.16;

  vec2 p = uv * per + warp;
  vec2 n = floor(p);
  vec2 f = fract(p);

  float md = 8.0;
  vec2 mr = vec2(0.0);
  vec2 mg = vec2(0.0);
  float cellH = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 cid = mod(n + g, per);
      vec2 o = 0.08 + 0.84 * hash22(cid);
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < md) {
        md = d;
        mr = r;
        mg = g;
        cellH = hash21(cid + 19.3);
      }
    }
  }
  float edge = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = mg + vec2(float(i), float(j));
      vec2 cid = mod(n + g, per);
      vec2 o = 0.08 + 0.84 * hash22(cid);
      vec2 r = g + o - f;
      if (dot(mr - r, mr - r) > 1e-5) {
        edge = min(edge, dot(0.5 * (mr + r), normalize(r - mr)));
      }
    }
  }

  float macroH = pfbm(uv);
  float grain = pnoise(uv * 64.0 + 5.2, 64.0) * 0.65 + pnoise(uv * 128.0 + 2.7, 128.0) * 0.35;

  vec2 pitP = uv * 20.0;
  vec2 pitC = mod(floor(pitP), 20.0);
  vec2 pitF = fract(pitP) - (0.24 + 0.52 * hash22(pitC + 4.1));
  float pitPick = step(0.935, hash21(pitC + 11.7));
  float pit = pitPick * smoothstep(0.11, 0.02, length(pitF));

  float packedEdge = clamp(edge * 2.2, 0.0, 1.0);
  float packedRelief = clamp(macroH * 0.82 + grain * 0.18 - pit * 0.20, 0.0, 1.0);
  float packedPitGrain = clamp(grain * 0.72 + pit * 0.28, 0.0, 1.0);
  fragColor = vec4(packedEdge, cellH, packedRelief, packedPitGrain);
}
`;

const VS_PROJ_GLSL = /* glsl */ `
vec4 projectPlate(vec3 worldPos) {
  vec2 p = rot2(u.cam.w) * worldPos.xy - u.cam.xy;
  float dz = max(0.35, CAM_Z - worldPos.z);
  float persp = CAM_Z / dz;
  float ext = u.res.w / max(0.25, u.cam.z);
  vec2 ndc = vec2(p.x / (ext * u.res.z), p.y / ext) * persp;
  float depth = clamp(0.55 - worldPos.z * 0.95, -0.98, 0.98);
  return vec4(ndc.x, ndc.y * FLIP_Y, depth, 1.0);
}
`;

// --- Early-Z Molten Crevice Underlayer (draws ONLY at depth == 1.0 where shards parted!) -------

const UNDERLAYER_VS = /* glsl */ `
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  // Placed at far plane z = 1.0 so hardware Early-Z skips 95% of pixels already covered by shards!
  gl_Position = vec4(p.x, p.y * FLIP_Y, 1.0, 1.0);
}
`;

const UNDERLAYER_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D uCeramicTex;
void main() {
  vec2 p = uvToPlate(vUv);
  float r = length(p);
  vec3 col = vec3(0.004, 0.003, 0.002);

  float flow = texture(uCeramicTex, p * 0.65 - vec2(u.time.x * 0.04, u.time.x * 0.025)).b;
  float molten = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 imp = u.impacts[i];
    if (imp.z <= 0.01) continue;
    float d = length(p - imp.xy);
    float rad = max(0.055, imp.w);
    float heart = exp(-d * d / (rad * rad * 0.16)) * 1.55;
    float halo = exp(-d / (rad * 0.38)) * 0.44;
    molten += imp.z * (heart + halo);
  }
  molten *= (0.74 + 0.50 * flow) * (1.0 + 0.45 * u.audio1.y);
  float insidePlate = smoothstep(1.56, 1.32, r);
  col += moltenRamp(molten * 1.15) * smoothstep(0.04, 0.85, molten) * insidePlate;
  fragColor = vec4(col, 1.0);
}
`;

// --- Pass 1: 3D Ceramic Shards (single-fetch pre-baked relief & crazing + fast PBR!) -----------

const SHARD_VS = UBLOCK + COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aPosEdge;   // wx, wy, localZ, edgeFlag (0=top, 0.5=bevel, 1=wall)
layout(location = 1) in vec4 aNormBevel; // nx, ny, nz, bevelFactor (0=center, 1=edge)
layout(location = 2) in vec4 aIds;       // shardId, seamId, glazeVar, edgeSeed

uniform sampler2D uShardTex;
uniform sampler2D uSeamTex;

out vec3 vWorldPos;
out vec3 vWorldNorm;
out vec2 vPlatePos;
out vec4 vShade; // edgeFlag, bevelFactor, gilded, moltenRim
out vec4 vSeam;  // seamHeat, seamHealed, seamProgress, glazeVar

void main() {
  int sid = int(aIds.x + 0.5);
  int seamId = int(aIds.y + 0.5);

  vec4 s0 = texelFetch(uShardTex, ivec2(sid, 0), 0); // centroidX, centroidY, lift, spread
  vec4 s1 = texelFetch(uShardTex, ivec2(sid, 1), 0); // tiltX, tiltY, gilded, moltenRim

  vec2 c = s0.xy;
  float lift = s0.z;
  float spread = s0.w;
  vec2 tilt = s1.xy;
  float gilded = s1.z;
  float moltenRim = s1.w;

  vec2 platePos = aPosEdge.xy;
  vec2 rel = platePos - c;
  float baseZ = dishHeight(platePos) + aPosEdge.z;

  float tiltZ = dot(rel, tilt);
  vec2 spreadDir = length(c) > 0.001 ? normalize(c) : vec2(1.0, 0.0);
  vec2 openOffset = -tilt * (0.030 + 0.052 * spread) + spreadDir * (spread * 0.005);
  vec3 worldPos = vec3(platePos + openOffset, baseZ + lift + tiltZ);

  vec3 nBase = aNormBevel.xyz;
  if (aPosEdge.w < 0.25) {
    nBase = dishNormal(platePos);
  } else if (aPosEdge.w < 0.75) {
    nBase = normalize(mix(dishNormal(platePos), aNormBevel.xyz, 0.78));
  }
  vec3 nTilted = normalize(vec3(
    nBase.x - tilt.x * nBase.z,
    nBase.y - tilt.y * nBase.z,
    nBase.z + tilt.x * nBase.x + tilt.y * nBase.y
  ));

  float seamHeat = 0.0;
  float seamHealed = 0.0;
  float seamProgress = 0.0;
  if (seamId >= 0) {
    vec4 e0 = texelFetch(uSeamTex, ivec2(seamId, 0), 0);
    seamProgress = e0.x;
    seamHeat = (e0.y + e0.w * 0.85) * seamProgress;
    seamHealed = e0.z * seamProgress;
  }

  vWorldPos = worldPos;
  vWorldNorm = nTilted;
  vPlatePos = platePos;
  vShade = vec4(aPosEdge.w, aNormBevel.w, gilded, moltenRim);
  vSeam = vec4(seamHeat, seamHealed, seamProgress, aIds.z);

  gl_Position = projectPlate(worldPos);
}
`;

const SHARD_FS = UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D uCeramicTex;

in vec3 vWorldPos;
in vec3 vWorldNorm;
in vec2 vPlatePos;
in vec4 vShade; // edgeFlag, bevelFactor, gilded, moltenRim
in vec4 vSeam;  // seamHeat, seamHealed, seamProgress, glazeVar

out vec4 fragColor;

void main() {
  vec2 p = vPlatePos;
  float edgeFlag = vShade.x;
  float bevelFactor = vShade.y;
  float gilded = vShade.z;
  float moltenRim = vShade.w;
  float seamHeat = vSeam.x;
  float seamHealed = vSeam.y;
  float seamProg = vSeam.z;
  float glazeVar = vSeam.w;

  vec3 V = normalize(vec3(0.0, 0.0, CAM_Z) - vWorldPos);
  vec3 N = normalize(vWorldNorm);
  vec3 L = normalize(u.light.xyz);
  float rPlate = length(p);

  // Single hardware trilinear fetch per fragment for stoneware relief, crazing, grain & pinholes!
  vec4 cer = texture(uCeramicTex, p * 0.44);
  float crazingDist = cer.r;
  float crazingCell = cer.g;
  float macroH = cer.b;
  float microGrain = cer.a;
  float pitDark = smoothstep(0.76, 0.96, microGrain);

  float wheelGroove = sin(rPlate * 135.0 + macroH * 2.5) * 0.5 + 0.5;
  float bumpH = macroH * 0.78 + microGrain * 0.14 + wheelGroove * 0.035;
  vec2 dBump = vec2(dFdx(bumpH), dFdy(bumpH));
  float bumpStrength = edgeFlag < 0.7 ? 1.20 : 2.4;
  N = normalize(N - vec3(dBump.x * bumpStrength, -dBump.y * bumpStrength, 0.0));

  // Ultra-fine dark hairline crazing creeping through glaze on hi-hat hits
  float crazingMask = 0.0;
  float crazingGlint = 0.0;
  if (edgeFlag < 0.50 && gilded < 0.85) {
    float creepWave = clamp(u.time.z * 1.22 - crazingCell * 0.90 + 0.10 * (1.0 - smoothstep(0.0, 1.15, rPlate)), 0.0, 1.0);
    float crazingOn = smoothstep(0.05, 0.36, creepWave);
    float fw = max(fwidth(crazingDist), 0.006);
    crazingMask = (1.0 - smoothstep(0.004, 0.022 + fw * 1.5, crazingDist)) * crazingOn * (1.0 - gilded);
    float freshTip = smoothstep(0.03, 0.22, creepWave) * (1.0 - smoothstep(0.28, 0.62, creepWave));
    crazingGlint = crazingMask * (0.04 + 0.42 * u.audio1.z * (0.35 + freshTip));
  }

  // Authentic deep Japanese stoneware glazes (Celadon <-> Sumi Ink <-> Kiln Oxblood)
  vec3 celadonDark  = vec3(0.010, 0.048, 0.032);
  vec3 celadonLight = vec3(0.030, 0.106, 0.068);
  vec3 inkDark      = vec3(0.009, 0.021, 0.034);
  vec3 inkLight     = vec3(0.024, 0.050, 0.078);
  vec3 oxDark       = vec3(0.064, 0.008, 0.012);
  vec3 oxLight      = vec3(0.160, 0.022, 0.022);

  vec3 baseDark = celadonDark * u.glaze.x + inkDark * u.glaze.y + oxDark * u.glaze.z;
  vec3 baseLight = celadonLight * u.glaze.x + inkLight * u.glaze.y + oxLight * u.glaze.z;

  float glazePool = clamp(0.28 + 0.62 * macroH + 0.16 * (glazeVar - 0.5) - 0.22 * smoothstep(0.76, 1.24, rPlate), 0.0, 1.0);
  vec3 glazeAlbedo = mix(baseDark, baseLight, glazePool);
  glazeAlbedo = mix(glazeAlbedo, celadonLight * 0.62, u.glaze.z * smoothstep(0.84, 1.20, rPlate) * 0.32);
  glazeAlbedo *= (1.0 - pitDark * 0.62) * (1.0 - crazingMask * 0.34);

  vec3 clayAlbedo = vec3(0.018, 0.016, 0.014) * (0.76 + 0.48 * microGrain);
  float isWall = smoothstep(0.55, 0.92, edgeFlag);
  float isBevel = smoothstep(0.18, 0.48, edgeFlag) * (1.0 - isWall);

  // Fast PBR Ceramic Clearcoat & Tilted-Shard Cool Studio Softbox Reflection
  vec3 R = reflect(-V, N);
  float NdotV = max(dot(N, V), 0.001);
  float NdotL = max(dot(N, L), 0.0);

  float ceramicRough = clamp(0.15 + 0.14 * microGrain + 0.08 * (1.0 - macroH) + isBevel * 0.10 + isWall * 0.72, 0.10, 0.92);
  float omv = 1.0 - NdotV;
  float omv4 = omv * omv * omv * omv;
  float F0 = mix(0.055, 0.020, isWall);
  float fresnel = F0 + (1.0 - F0) * omv4;

  vec3 envRefl = studioEnv(R);
  float specKey = fastSpec(N, V, L, ceramicRough) * NdotL * u.light.w;
  vec3 Lsoft = vec3(-0.460, 0.500, 0.734);
  float NdotSoft = max(dot(N, Lsoft), 0.0);
  float specSoft = fastSpec(N, V, Lsoft, ceramicRough * 1.1) * NdotSoft * 0.30;

  vec3 diffColor = mix(glazeAlbedo, clayAlbedo, isWall);
  vec3 ceramicCol = diffColor * (0.28 + 1.05 * NdotL * u.light.w + 0.36 * NdotSoft);
  ceramicCol += envRefl * (0.12 + 1.25 * fresnel) * (1.0 - isWall * 0.88);
  ceramicCol += vec3(0.95, 0.90, 0.82) * specKey * (1.0 - isWall * 0.85) * 0.34;
  ceramicCol += vec3(0.60, 0.74, 0.84) * specSoft * (1.0 - isWall * 0.85) * 0.46;
  ceramicCol += mix(baseLight * 1.8, vec3(0.58, 0.68, 0.62), 0.45) * crazingGlint * (0.22 + 0.52 * fresnel);

  float drRim = (rPlate - 1.07) * 13.3;
  ceramicCol += envRefl * exp(-drRim * drRim) * 0.16 * (1.0 - isWall);

  float edgeAO = 1.0 - smoothstep(0.84, 1.0, bevelFactor) * seamProg * (0.36 + 0.28 * seamHealed) * (1.0 - clamp(seamHeat, 0.0, 1.0));
  ceramicCol *= edgeAO;
  ceramicCol *= mix(1.0, 0.34, isWall * 0.76);

  // Late-song Gilded Gold-Leaf Inlay Shards (lustrous brushed 24k kinpaku)
  vec3 finalCol = ceramicCol;
  if (gilded > 0.01 && isWall < 0.5) {
    float gBrush = 0.5 + 0.5 * sin(p.x * 95.0 + macroH * 8.0) * 0.35 + (microGrain - 0.5) * 0.65;
    float goldRough = 0.24 + 0.18 * gBrush;
    vec3 goldF0 = vec3(1.00, 0.76, 0.28);
    vec3 goldDeep = vec3(0.32, 0.18, 0.032);
    vec3 Fg = goldF0 + (1.0 - goldF0) * omv4;
    float gSpec = fastSpec(N, V, L, goldRough) * NdotL * u.light.w;
    float gSoft = fastSpec(N, V, Lsoft, goldRough * 1.15) * NdotSoft * 0.34;
    vec3 goldCol = goldDeep * (0.30 + 0.68 * NdotL * u.light.w);
    goldCol += Fg * studioEnv(R) * 0.90;
    goldCol += goldF0 * (gSpec * 0.98 + gSoft * 0.45);
    goldCol *= (0.86 + 0.26 * gBrush);
    goldCol = min(goldCol, vec3(1.04));
    finalCol = mix(ceramicCol, goldCol, smoothstep(0.0, 1.0, gilded) * (1.0 - isBevel * 0.35));
  }

  // Fiery amber-gold rim light on chipped bevels & adjacent glaze
  float bf2 = bevelFactor * bevelFactor;
  float edgeProx = bf2 * bf2 * bf2 * bf2; // pow(bevelFactor, 8) without pow()!
  float bevelBoost = 0.24 + isBevel * 2.55 + isWall * 1.95;
  float localHeat = seamHeat * edgeProx * bevelBoost;
  if (localHeat > 0.004) {
    vec3 warmBounce = moltenRamp(0.22 + localHeat * 0.65) * clamp(localHeat, 0.0, 1.35) * (0.88 + 0.24 * microGrain);
    finalCol += warmBounce * mix(0.20, 0.84, clamp(isBevel + isWall * 0.82, 0.0, 1.0));
  }

  // Warm point-light reflection from the 2 hottest active impact hubs
  vec3 impactGlow = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    vec4 imp = u.impacts[i];
    if (imp.z <= 0.02) continue;
    vec3 toImp = vec3(imp.xy, -0.02) - vWorldPos;
    float d2 = dot(toImp, toImp);
    float rad = max(0.085, imp.w * 0.72);
    float atten = imp.z / (1.0 + d2 / (rad * rad * 0.12));
    vec3 Li = toImp * inversesqrt(max(d2, 1e-5));
    float ndli = max(dot(N, Li), 0.0);
    vec3 H = normalize(V + Li);
    float nh = max(dot(N, H), 0.0);
    float nh2 = nh * nh;
    float nh8 = nh2 * nh2 * nh2 * nh2;
    float blinn = nh8 * nh8 * ndli;
    impactGlow += vec3(1.0, 0.42, 0.05) * atten * (ndli * 0.12 + blinn * 0.44 * (1.0 - isWall * 0.7));
  }
  finalCol += impactGlow * (0.65 + 0.45 * moltenRim);

  finalCol *= (1.0 - 0.45 * smoothstep(1.12, 1.48, rPlate));
  fragColor = vec4(finalCol, 1.0);
}
`;

// --- Pass 2: Per-Shard Mitered Kintsugi Gold Seam Lips (fast metallic + fiery molten) ----------

const SEAM_VS = UBLOCK + COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aPosOut;    // wx, wy, outNormX, outNormY
layout(location = 1) in vec4 aRibbon;    // uEdge (0..1), alongT (0..1), widthMul, juncBoost
layout(location = 2) in vec4 aSeamRefs;  // seamId, shardId, seed, coreBoost

uniform sampler2D uShardTex;
uniform sampler2D uSeamTex;

out vec2 vPlatePos;
out vec3 vWorldPos;
out vec4 vSeamInfo; // uEdge, alongT, progress, moltenHeat
out vec4 vSeamMat;  // healed, snareFlash, seed, coreBoost
out vec2 vOutNorm;

void main() {
  int seamId = int(aSeamRefs.x + 0.5);
  int sid = int(aSeamRefs.y + 0.5);

  vec4 e0 = texelFetch(uSeamTex, ivec2(seamId, 0), 0);
  vec4 e1 = texelFetch(uSeamTex, ivec2(seamId, 1), 0);

  float prog = e0.x;
  float heat = e0.y;
  float healed = e0.z;
  float snare = e0.w;
  float baseW = e1.x;

  if (prog <= 0.001) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vPlatePos = vec2(0.0);
    vWorldPos = vec3(0.0);
    vSeamInfo = vec4(0.0);
    vSeamMat = vec4(0.0);
    vOutNorm = vec2(1.0, 0.0);
    return;
  }

  vec4 s0 = texelFetch(uShardTex, ivec2(sid, 0), 0);
  vec4 s1 = texelFetch(uShardTex, ivec2(sid, 1), 0);

  vec2 p = aPosOut.xy;
  vec2 outN = aPosOut.zw;
  float uEdge = aRibbon.x;
  float alongT = aRibbon.y;

  float tipMask = smoothstep(prog + 0.03, max(0.0, prog - 0.12), alongT);
  float organic = 0.70 + 0.44 * sin(alongT * 9.0 + aSeamRefs.z * 29.0) * sin(alongT * 4.2 + aSeamRefs.z * 13.0);
  float halfW = baseW * aRibbon.z * (organic + aRibbon.w * 0.65 * healed) * tipMask;
  halfW *= (1.0 + 0.14 * clamp(heat + snare * 0.6, 0.0, 1.1));

  vec2 c = s0.xy;
  float lift = s0.z;
  float spread = s0.w;
  vec2 tilt = s1.xy;
  vec2 rel = p - c;
  vec2 spreadDir = length(c) > 0.001 ? normalize(c) : vec2(1.0, 0.0);
  vec2 openOffset = -tilt * (0.030 + 0.052 * spread) + spreadDir * (spread * 0.005);
  vec3 edgePos = vec3(p + openOffset, dishHeight(p) + lift + dot(rel, tilt));

  float outerReach = mix(0.55, 0.80, healed);
  float offsetAcross = mix(-0.82, outerReach, uEdge) * halfW;
  float archZ = 0.0038 + 0.0016 * sin(uEdge * PI);
  vec3 worldPos = vec3(edgePos.xy + outN * offsetAcross, edgePos.z + archZ);

  vPlatePos = p;
  vWorldPos = worldPos;
  vSeamInfo = vec4(uEdge, alongT, prog, heat);
  vSeamMat = vec4(healed, snare, aSeamRefs.z, aSeamRefs.w);
  vOutNorm = outN;

  gl_Position = projectPlate(worldPos);
}
`;

const SEAM_FS = UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D uCeramicTex;

in vec2 vPlatePos;
in vec3 vWorldPos;
in vec4 vSeamInfo;
in vec4 vSeamMat;
in vec2 vOutNorm;

out vec4 fragColor;

void main() {
  float uEdge = vSeamInfo.x;
  float alongT = vSeamInfo.y;
  float prog = vSeamInfo.z;
  float heat = vSeamInfo.w;
  float healed = vSeamMat.x;
  float snare = vSeamMat.y;
  float seed = vSeamMat.z;
  float coreBoost = vSeamMat.w;

  float frontFade = smoothstep(prog + 0.015, max(0.0, prog - 0.06), alongT);
  if (frontFade <= 0.01) discard;

  vec4 tex = texture(uCeramicTex, vPlatePos * 2.1 + seed * 0.37);
  float edgeJit = (tex.b - 0.5) * 0.24;
  float innerMask = smoothstep(0.02, 0.26, uEdge + edgeJit);
  float outerMask = 1.0 - smoothstep(0.86, 1.02, uEdge);
  float bodyMask = innerMask * outerMask;
  if (bodyMask <= 0.01) discard;

  vec3 V = normalize(vec3(0.0, 0.0, CAM_Z) - vWorldPos);
  vec3 L = normalize(u.light.xyz);
  vec3 Lsoft = vec3(-0.460, 0.500, 0.734);

  vec3 baseN = dishNormal(vPlatePos);
  float slope = (1.0 - uEdge) * -0.68;
  float goldDust = tex.a;
  vec3 N = normalize(baseN + vec3(vOutNorm * (slope + (goldDust - 0.5) * 0.16), 0.16));

  vec3 R = reflect(-V, N);
  float NdotV = max(dot(N, V), 0.001);
  float NdotL = max(dot(N, L), 0.0);
  float NdotSoft = max(dot(N, Lsoft), 0.0);

  // Calm satin-matte 24k gold dust lacquer (healed kintsugi)
  float rough = 0.25 + 0.16 * goldDust;
  vec3 goldF0 = vec3(1.00, 0.76, 0.28);
  vec3 goldShadow = vec3(0.25, 0.14, 0.024);
  float omv = 1.0 - NdotV;
  vec3 Fg = goldF0 + (1.0 - goldF0) * (omv * omv * omv * omv);
  float specKey = fastSpec(N, V, L, rough) * NdotL * u.light.w;
  float specSoft = fastSpec(N, V, Lsoft, rough * 1.15) * NdotSoft * 0.34;

  vec3 matteGold = goldShadow * (0.28 + 0.74 * NdotL * u.light.w + 0.20 * NdotSoft);
  matteGold += Fg * studioEnv(R) * 0.86;
  matteGold += goldF0 * (specKey * 0.96 + specSoft * 0.42);
  matteGold *= (0.86 + 0.28 * goldDust);
  matteGold *= mix(0.22, 1.0, smoothstep(0.05, 0.38, uEdge + edgeJit));
  matteGold = min(matteGold, vec3(1.04));

  // Saturated fiery molten gold inside fresh cracks + snare flash surge
  float snareWave = snare * (0.55 + 0.65 * sin(alongT * 10.0 - u.time.x * 15.0 + seed * 6.0));
  float flowAnim = 0.5 + 0.5 * sin(alongT * 14.0 - u.time.x * 3.2 + tex.b * 5.0);
  float temp = (heat * 1.12 + snareWave * 0.90) * (0.76 + 0.44 * flowAnim);
  float centerBias = uEdge * sqrt(max(0.0, uEdge));
  float moltenTemp = temp * (0.14 + 1.18 * centerBias) * (0.78 + 0.44 * coreBoost);
  vec3 moltenCol = moltenRamp(moltenTemp);
  moltenCol = mix(vec3(0.015, 0.008, 0.004), moltenCol, smoothstep(0.08, 0.44, uEdge));

  float moltenMix = clamp(smoothstep(0.06, 0.65, heat + snare * 0.72), 0.0, 1.0);
  vec3 col = mix(matteGold, moltenCol, moltenMix);
  col += vec3(0.55, 0.16, 0.015) * heat * (1.0 - moltenMix) * centerBias;
  col *= (1.0 - 0.36 * smoothstep(1.12, 1.48, length(vPlatePos)));

  float alpha = bodyMask * frontFade * clamp(healed + moltenMix * 1.3 + 0.3, 0.0, 1.0);
  fragColor = vec4(col, alpha);
}
`;

// --- Pass 3: Instanced Molten Gold Sparks ------------------------------------------------------

const SPARK_VS = UBLOCK + COMMON_GLSL + VS_PROJ_GLSL + /* glsl */ `
layout(location = 0) in vec4 aSparkPos;
layout(location = 1) in vec4 aSparkCol;

out vec2 vLocal;
out vec2 vMeta;

void main() {
  if (aSparkCol.y <= 0.005) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vLocal = vec2(0.0);
    vMeta = vec2(0.0);
    return;
  }
  vec2 corners[6] = vec2[6](
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
    vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
  );
  vec2 q = corners[gl_VertexID];
  vec2 vel = aSparkCol.zw;
  float spd = length(vel);
  vec2 dir = spd > 0.001 ? vel / spd : vec2(0.0, 1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float sz = aSparkPos.w;
  vec2 offset = (dir * q.y * (1.0 + min(2.0, spd * 3.0)) + perp * q.x) * sz;

  vec3 wp = vec3(aSparkPos.xy + offset, aSparkPos.z);
  vLocal = q;
  vMeta = aSparkCol.xy;
  gl_Position = projectPlate(wp);
}
`;

const SPARK_FS = UBLOCK + COMMON_GLSL + /* glsl */ `
in vec2 vLocal;
in vec2 vMeta;
out vec4 fragColor;

void main() {
  float r2 = dot(vLocal, vLocal);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 6.5);
  float halo = exp(-r2 * 2.0) * 0.24;
  vec3 col = moltenRamp(0.55 + vMeta.x * 0.95) * (core * 1.4 + halo) * vMeta.y;
  fragColor = vec4(col, 1.0);
}
`;

// --- Pass 4–8: Restrained Two-Level HDR Bloom --------------------------------------------------

const BLOOM_DOWN1_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 d = u.fres.zw * 1.5;
  vec3 c = 0.25 * (
    texture(src, vUv + vec2(-d.x, -d.y)).rgb +
    texture(src, vUv + vec2( d.x, -d.y)).rgb +
    texture(src, vUv + vec2(-d.x,  d.y)).rgb +
    texture(src, vUv + vec2( d.x,  d.y)).rgb
  );
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float knee = smoothstep(1.22, 2.25, lum);
  vec3 bright = c * knee * min(1.0, (lum - 1.15) / max(lum, 1e-4));
  bright = min(bright, vec3(2.2, 1.15, 0.28));
  fragColor = vec4(max(vec3(0.0), bright), 1.0);
}
`;

const BLOOM_DOWN2_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 d = 1.5 / vec2(textureSize(src, 0));
  vec3 c = 0.25 * (
    texture(src, vUv + vec2(-d.x, -d.y)).rgb +
    texture(src, vUv + vec2( d.x, -d.y)).rgb +
    texture(src, vUv + vec2(-d.x,  d.y)).rgb +
    texture(src, vUv + vec2( d.x,  d.y)).rgb
  );
  fragColor = vec4(c, 1.0);
}
`;

const BLUR_H_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  float dx = 1.0 / float(textureSize(src, 0).x);
  vec3 s = texture(src, vUv).rgb * 0.227027;
  s += (texture(src, vUv + vec2(dx * 1.3846, 0.0)).rgb + texture(src, vUv - vec2(dx * 1.3846, 0.0)).rgb) * 0.316216;
  s += (texture(src, vUv + vec2(dx * 3.2308, 0.0)).rgb + texture(src, vUv - vec2(dx * 3.2308, 0.0)).rgb) * 0.070270;
  fragColor = vec4(s, 1.0);
}
`;

const BLUR_V_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  float dy = 1.0 / float(textureSize(src, 0).y);
  vec3 s = texture(src, vUv).rgb * 0.227027;
  s += (texture(src, vUv + vec2(0.0, dy * 1.3846)).rgb + texture(src, vUv - vec2(0.0, dy * 1.3846)).rgb) * 0.316216;
  s += (texture(src, vUv + vec2(0.0, dy * 3.2308)).rgb + texture(src, vUv - vec2(0.0, dy * 3.2308)).rgb) * 0.070270;
  fragColor = vec4(s, 1.0);
}
`;

// --- Pass 9: Final Filmic ACES Composite -------------------------------------------------------

const FINAL_FS = FS_IO + UBLOCK + COMMON_GLSL + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloom1;
uniform sampler2D bloom2;

vec3 acesFilm(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  vec3 scene = texture(sceneT, vUv).rgb;
  vec3 b1 = texture(bloom1, vUv).rgb;
  vec3 b2 = texture(bloom2, vUv).rgb;

  vec3 hdr = scene + (b1 * 0.65 + b2 * 0.35) * u.fx.y;
  hdr *= u.fx.x;

  hdr = hueRotate(hdr, u.glaze.w);

  vec3 ldr = acesFilm(hdr);
  ldr = pow(ldr, vec3(1.0 / 2.2));

  vec2 q = vUv - 0.5;
  float vig = 1.0 - dot(q, q) * u.fx.z;
  ldr *= clamp(vig, 0.32, 1.0);

  ldr *= u.audio2.w;

  float grain = (hash21(vUv * u.res.xy + u.fx.w) - 0.5) * 0.015;
  ldr = clamp(ldr + grain, 0.0, 1.0);

  fragColor = vec4(ldr, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Deterministic RNG & Jagged Bijective Ceramic Fracture Warp

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Vec2 { x: number; y: number; }

function triWave(x: number): number {
  const s = Math.sin(x);
  return s + 0.24 * Math.sin(3 * x) + 0.07 * Math.sin(5 * x);
}

function createWarpField(rng: () => number) {
  const phases = Array.from({ length: 14 }, () => rng() * Math.PI * 2);
  const dirs = Array.from({ length: 7 }, (_, i) => {
    const a = (i * 0.8976) + (rng() - 0.5) * 0.4;
    return { x: Math.cos(a), y: Math.sin(a) };
  });

  return function warp(x: number, y: number): Vec2 {
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < 2; i++) {
      const p1 = (x * dirs[i].x + y * dirs[i].y) * 2.5 + phases[i];
      const p2 = (-x * dirs[i].y + y * dirs[i].x) * 2.5 + phases[i + 7];
      dx += Math.sin(p1) * 0.044 + Math.cos(p2) * 0.024;
      dy += Math.cos(p1) * 0.024 - Math.sin(p2) * 0.044;
    }
    for (let i = 2; i < 5; i++) {
      const p1 = (x * dirs[i].x + y * dirs[i].y) * 6.6 + phases[i];
      const p2 = (-x * dirs[i].y + y * dirs[i].x) * 6.6 + phases[i + 7];
      dx += triWave(p1) * 0.016;
      dy += triWave(p2) * 0.016;
    }
    for (let i = 5; i < 7; i++) {
      const p1 = (x * dirs[i].x + y * dirs[i].y) * 16.0 + phases[i];
      const p2 = (-x * dirs[i].y + y * dirs[i].x) * 16.0 + phases[i + 7];
      dx += Math.sin(p1) * 0.0052;
      dy += Math.cos(p2) * 0.0052;
    }
    const r = Math.hypot(x, y);
    const fade = Math.max(0, 1 - Math.max(0, (r - 1.12) / 0.38));
    return { x: x + dx * fade, y: y + dy * fade };
  };
}

// ---------------------------------------------------------------------------------------------
// 2D Convex Polygon Fracture Graph & Physics Simulation

interface Shard {
  id: number;
  poly: Vec2[];
  edgeSeams: number[];
  cx: number;
  cy: number;
  rawCx: number;
  rawCy: number;
  area: number;
  glazeVar: number;
  lift: number;
  liftVel: number;
  tiltX: number;
  tiltY: number;
  tiltVelX: number;
  tiltVelY: number;
  spread: number;
  spreadVel: number;
  looseness: number;
  gilded: number;
  gildedTarget: number;
  moltenRim: number;
  bassPhase: number;
  restTiltX: number;
  restTiltY: number;
}

interface Seam {
  id: number;
  a: Vec2;
  b: Vec2;
  len: number;
  impactX: number;
  impactY: number;
  baseWidth: number;
  width: number;
  generation: number;
  delay: number;
  propagateRate: number;
  progress: number;
  moltenHeat: number;
  healed: number;
  snareFlash: number;
  impactDist: number;
  age: number;
  seed: number;
}

interface ImpactHub {
  x: number;
  y: number;
  molten: number;
  radius: number;
}

interface Spark {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  heat: number;
  alpha: number;
  life: number;
  maxLife: number;
}

function polyAreaAndCentroid(poly: Vec2[]): { area: number; cx: number; cy: number } {
  let a2 = 0;
  let cx = 0;
  let cy = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const p0 = poly[i];
    const p1 = poly[(i + 1) % n];
    const cross = p0.x * p1.y - p1.x * p0.y;
    a2 += cross;
    cx += (p0.x + p1.x) * cross;
    cy += (p0.y + p1.y) * cross;
  }
  const area = Math.abs(a2) * 0.5;
  if (Math.abs(a2) < 1e-7) return { area: 0, cx: poly[0]?.x ?? 0, cy: poly[0]?.y ?? 0 };
  return { area, cx: cx / (3 * a2), cy: cy / (3 * a2) };
}

function polyMinWidth(poly: Vec2[]): number {
  let perim = 0;
  for (let i = 0; i < poly.length; i++) {
    const p0 = poly[i];
    const p1 = poly[(i + 1) % poly.length];
    perim += Math.hypot(p1.x - p0.x, p1.y - p0.y);
  }
  const { area } = polyAreaAndCentroid(poly);
  return perim > 1e-5 ? (4 * area) / perim : 0;
}

function splitConvexPolygon(
  poly: Vec2[],
  edgeSeams: number[],
  ox: number,
  oy: number,
  dx: number,
  dy: number,
): {
  polyL: Vec2[];
  edgesL: number[];
  polyR: Vec2[];
  edgesR: number[];
  cutA: Vec2;
  cutB: Vec2;
} | null {
  const n = poly.length;
  const sd: number[] = new Array(n);
  let hasPos = false;
  let hasNeg = false;
  for (let i = 0; i < n; i++) {
    const d = dx * (poly[i].y - oy) - dy * (poly[i].x - ox);
    sd[i] = d;
    if (d > 1e-5) hasPos = true;
    if (d < -1e-5) hasNeg = true;
  }
  if (!hasPos || !hasNeg) return null;

  const polyL: Vec2[] = [];
  const edgesL: number[] = [];
  const polyR: Vec2[] = [];
  const edgesR: number[] = [];
  let cutA: Vec2 | null = null;
  let cutB: Vec2 | null = null;

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const p0 = poly[i];
    const p1 = poly[j];
    const d0 = sd[i];
    const d1 = sd[j];
    const sId = edgeSeams[i];

    const inL0 = d0 >= -1e-5;
    const inL1 = d1 >= -1e-5;
    const inR0 = d0 <= 1e-5;
    const inR1 = d1 <= 1e-5;

    if (inL0) {
      polyL.push(p0);
      if (inL1) {
        edgesL.push(sId);
      } else {
        const t = d0 / (d0 - d1);
        const pt = { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t };
        edgesL.push(sId);
        polyL.push(pt);
        edgesL.push(-2);
        cutA = pt;
      }
    } else if (inL1) {
      const t = d0 / (d0 - d1);
      const pt = { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t };
      polyL.push(pt);
      edgesL.push(sId);
      cutB = pt;
    }

    if (inR0) {
      polyR.push(p0);
      if (inR1) {
        edgesR.push(sId);
      } else {
        const t = d0 / (d0 - d1);
        const pt = { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t };
        edgesR.push(sId);
        polyR.push(pt);
        edgesR.push(-2);
        if (!cutB) cutB = pt;
      }
    } else if (inR1) {
      const t = d0 / (d0 - d1);
      const pt = { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t };
      polyR.push(pt);
      edgesR.push(sId);
      if (!cutA) cutA = pt;
    }
  }

  if (polyL.length < 3 || polyR.length < 3 || !cutA || !cutB) return null;
  if (Math.hypot(cutB.x - cutA.x, cutB.y - cutA.y) < 0.022) return null;

  const clean = (pts: Vec2[], edges: number[]) => {
    const outP: Vec2[] = [];
    const outE: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const next = pts[(i + 1) % pts.length];
      if (Math.hypot(next.x - pts[i].x, next.y - pts[i].y) > 1e-4) {
        outP.push(pts[i]);
        outE.push(edges[i]);
      }
    }
    return { p: outP, e: outE };
  };
  const cL = clean(polyL, edgesL);
  const cR = clean(polyR, edgesR);
  if (cL.p.length < 3 || cR.p.length < 3) return null;

  return { polyL: cL.p, edgesL: cL.e, polyR: cR.p, edgesR: cR.e, cutA, cutB };
}

// ---------------------------------------------------------------------------------------------
// Plate simulation state & dynamic mesh builder

class KintsugiPlate {
  shards: Shard[] = [];
  seams: Seam[] = [];
  impacts: ImpactHub[] = [];
  sparks: Spark[] = [];
  rng: () => number;
  warp: (x: number, y: number) => Vec2;

  songDamage = 0;
  crazingExtent = 0.08;
  impactCount = 0;
  gildedArea = 0;
  totalPlateArea = Math.PI * PLATE_RADIUS * PLATE_RADIUS;
  lastImpactX = 0.24;
  lastImpactY = 0.04;
  geometryDirty = true;

  constructor(seed: number) {
    this.rng = mulberry32(seed);
    this.warp = createWarpField(this.rng);
    this.initIntactPlate();
  }

  private initIntactPlate() {
    this.shards = [];
    this.seams = [];
    this.impacts = [];
    this.sparks = [];
    this.songDamage = 0;
    this.crazingExtent = 0.14;
    this.impactCount = 0;
    this.gildedArea = 0;

    const sides = 36;
    const poly: Vec2[] = [];
    const edges: number[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      poly.push({ x: Math.cos(a) * PLATE_RADIUS, y: Math.sin(a) * PLATE_RADIUS });
      edges.push(-1);
    }
    const { area, cx, cy } = polyAreaAndCentroid(poly);
    const wc = this.warp(cx, cy);
    this.totalPlateArea = area;
    this.shards.push({
      id: 0,
      poly,
      edgeSeams: edges,
      cx: wc.x,
      cy: wc.y,
      rawCx: cx,
      rawCy: cy,
      area,
      glazeVar: this.rng(),
      lift: 0,
      liftVel: 0,
      tiltX: 0,
      tiltY: 0,
      tiltVelX: 0,
      tiltVelY: 0,
      spread: 0,
      spreadVel: 0,
      looseness: 0.12,
      gilded: 0,
      gildedTarget: 0,
      moltenRim: 0,
      bassPhase: this.rng() * Math.PI * 2,
      restTiltX: 0,
      restTiltY: 0,
    });

    const x0 = -(0.52 + this.rng() * 0.14);
    const y0 = (this.rng() - 0.5) * 0.22;
    const a0 = 1.52 + (this.rng() - 0.5) * 0.28;
    const s1 = this.trySplitShard(0, x0, y0, Math.cos(a0), Math.sin(a0), x0, y0, 0.0056, true);
    if (s1) {
      const a1 = a0 + 1.15 + (this.rng() - 0.5) * 0.3;
      this.trySplitShard(s1.leftIdx, x0, y0 + 0.16, Math.cos(a1), Math.sin(a1), x0, y0, 0.0046, true);
    }
    this.geometryDirty = true;
  }

  private trySplitShard(
    shardIdx: number,
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    impactX: number,
    impactY: number,
    seamWidth: number,
    preHealed = false,
  ): { leftIdx: number; rightIdx: number; seamId: number } | null {
    if (this.shards.length >= MAX_SHARDS || this.seams.length >= MAX_SEAMS) return null;
    const s = this.shards[shardIdx];
    const res = splitConvexPolygon(s.poly, s.edgeSeams, ox, oy, dx, dy);
    if (!res) return null;

    const mL = polyAreaAndCentroid(res.polyL);
    const mR = polyAreaAndCentroid(res.polyR);
    if (mL.area < MIN_SHARD_AREA || mR.area < MIN_SHARD_AREA) return null;
    if (polyMinWidth(res.polyL) < MIN_SHARD_WIDTH || polyMinWidth(res.polyR) < MIN_SHARD_WIDTH) return null;

    const newShardId = this.shards.length;
    const seamId = this.seams.length;

    const dA = Math.hypot(res.cutA.x - impactX, res.cutA.y - impactY);
    const dB = Math.hypot(res.cutB.x - impactX, res.cutB.y - impactY);
    const ptA = dA <= dB ? res.cutA : res.cutB;
    const ptB = dA <= dB ? res.cutB : res.cutA;
    const minDist = Math.min(dA, dB);
    const segLen = Math.max(0.02, Math.hypot(ptB.x - ptA.x, ptB.y - ptA.y));

    const edgesL = res.edgesL.map(e => (e === -2 ? seamId : e));
    const edgesR = res.edgesR.map(e => (e === -2 ? seamId : e));

    const wcL = this.warp(mL.cx, mL.cy);
    const wcR = this.warp(mR.cx, mR.cy);

    s.poly = res.polyL;
    s.edgeSeams = edgesL;
    s.rawCx = mL.cx;
    s.rawCy = mL.cy;
    s.cx = wcL.x;
    s.cy = wcL.y;
    s.area = mL.area;

    const distR = Math.hypot(mR.cx - impactX, mR.cy - impactY);
    const cantAmp = preHealed ? 0.03 : (distR < 0.38 ? 0.28 : 0.11);
    const cantA = (this.rng() - 0.5) * cantAmp;
    const cantB = (this.rng() - 0.5) * cantAmp;

    const newShard: Shard = {
      id: newShardId,
      poly: res.polyR,
      edgeSeams: edgesR,
      rawCx: mR.cx,
      rawCy: mR.cy,
      cx: wcR.x,
      cy: wcR.y,
      area: mR.area,
      glazeVar: Math.min(1, Math.max(0, s.glazeVar + (this.rng() - 0.5) * 0.28)),
      lift: s.lift,
      liftVel: s.liftVel,
      tiltX: s.tiltX,
      tiltY: s.tiltY,
      tiltVelX: s.tiltVelX,
      tiltVelY: s.tiltVelY,
      spread: s.spread,
      spreadVel: s.spreadVel,
      looseness: preHealed ? 0.14 : Math.max(s.looseness, 0.92),
      gilded: s.gilded,
      gildedTarget: s.gildedTarget,
      moltenRim: preHealed ? 0 : 0.95,
      bassPhase: this.rng() * Math.PI * 2,
      restTiltX: cantA,
      restTiltY: cantB,
    };
    this.shards.push(newShard);
    if (!preHealed) {
      s.looseness = Math.max(s.looseness, 0.92);
      s.moltenRim = Math.max(s.moltenRim, 0.95);
      const distL = Math.hypot(mL.cx - impactX, mL.cy - impactY);
      const cantAmpL = distL < 0.38 ? 0.28 : 0.11;
      s.restTiltX = (this.rng() - 0.5) * cantAmpL;
      s.restTiltY = (this.rng() - 0.5) * cantAmpL;
    }

    this.seams.push({
      id: seamId,
      a: ptA,
      b: ptB,
      len: segLen,
      impactX,
      impactY,
      baseWidth: seamWidth,
      width: seamWidth,
      generation: 1,
      delay: preHealed ? 0 : Math.min(0.18, minDist * 0.15),
      propagateRate: 6.4 + this.rng() * 3.5,
      progress: preHealed ? 1 : 0.01,
      moltenHeat: preHealed ? 0 : 1.15,
      healed: preHealed ? 1 : 0,
      snareFlash: 0,
      impactDist: minDist,
      age: preHealed ? 25 : 0,
      seed: this.rng(),
    });

    this.geometryDirty = true;
    return { leftIdx: shardIdx, rightIdx: newShardId, seamId };
  }

  private pickImpactPoint(isDrop: boolean): Vec2 {
    if (this.impactCount === 0 || isDrop) {
      const side = this.impactCount === 0 ? 1 : (this.lastImpactX > 0 ? -1 : 1);
      const x = side * (0.20 + this.rng() * 0.22);
      const y = (this.rng() - 0.5) * 0.22;
      this.lastImpactX = x;
      this.lastImpactY = y;
      return { x, y };
    }

    const candidates = this.shards.filter(s => Math.hypot(s.rawCx, s.rawCy) < 0.80);
    if (candidates.length > 0 && this.shards.length < MAX_SHARDS * 0.88) {
      let totalW = 0;
      const weights = candidates.map(s => {
        const distPrev = Math.hypot(s.rawCx - this.lastImpactX, s.rawCy - this.lastImpactY);
        const w = Math.pow(s.area, 1.55) * (0.18 + Math.min(1.0, distPrev * 1.5));
        totalW += w;
        return w;
      });
      let pick = this.rng() * totalW;
      for (let i = 0; i < candidates.length; i++) {
        pick -= weights[i];
        if (pick <= 0) {
          const s = candidates[i];
          const x = s.rawCx + (this.rng() - 0.5) * 0.06;
          const y = s.rawCy + (this.rng() - 0.5) * 0.06;
          this.lastImpactX = x;
          this.lastImpactY = y;
          return { x, y };
        }
      }
    }

    for (let tries = 0; tries < 8; tries++) {
      const a = this.rng() * Math.PI * 2;
      const r = 0.14 + this.rng() * 0.62;
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (Math.hypot(x - this.lastImpactX, y - this.lastImpactY) > 0.36 || tries === 7) {
        this.lastImpactX = x;
        this.lastImpactY = y;
        return { x, y };
      }
    }
    return { x: 0.24, y: 0.04 };
  }

  triggerImpact(strength: number, isDrop: boolean, majorShatter: boolean, preHealMode = false) {
    const str = Math.min(1.4, Math.max(0.18, strength));
    const impact = majorShatter || this.impactCount === 0
      ? this.pickImpactPoint(isDrop)
      : { x: this.lastImpactX + (this.rng() - 0.5) * 0.12, y: this.lastImpactY + (this.rng() - 0.5) * 0.12 };

    const ix = impact.x;
    const iy = impact.y;
    const reach = (isDrop ? 0.96 : majorShatter ? 0.44 + str * 0.50 : 0.26 + str * 0.36) * (0.9 + this.rng() * 0.2);
    const baseAngle = this.rng() * Math.PI * 2;
    const isHero = this.impactCount === 0 || isDrop;
    if (majorShatter || this.impactCount === 0) this.impactCount++;

    const dmgStep = isDrop ? 0.045 : majorShatter ? (0.019 + 0.018 * str) : (0.0045 + 0.0045 * str);
    this.songDamage = Math.min(1, this.songDamage + dmgStep);

    const spokeCount = isHero ? 8 : majorShatter ? Math.max(3, Math.min(6, Math.round(3.0 + str * 2.4))) : 1;
    const maxSplitsPerSpoke = isHero ? 3 : majorShatter ? 2 : 1;

    for (let k = 0; k < spokeCount; k++) {
      const angle = baseAngle + (k / spokeCount) * Math.PI * 2 + (this.rng() - 0.5) * (Math.PI / spokeCount) * 0.55;
      const dx = Math.cos(angle);
      const dy = Math.sin(angle);
      const spokeReach = reach * (0.58 + 0.60 * this.rng());
      const seamW = (0.0044 + 0.0036 * str + 0.0048 * this.songDamage) * (k < 2 ? 1.25 : 0.86);

      const hitCandidates: { idx: number; dist: number }[] = [];
      for (let si = 0; si < this.shards.length; si++) {
        const sh = this.shards[si];
        const rx = sh.rawCx - ix;
        const ry = sh.rawCy - iy;
        const along = rx * dx + ry * dy;
        const perp = Math.abs(-rx * dy + ry * dx);
        const approxRad = Math.sqrt(sh.area / Math.PI) * 1.55;
        if (along > -approxRad && along < spokeReach && perp < approxRad) {
          hitCandidates.push({ idx: si, dist: Math.max(0, along) });
        }
      }
      hitCandidates.sort((a, b) => a.dist - b.dist);

      let splits = 0;
      for (const cand of hitCandidates) {
        if (splits >= maxSplitsPerSpoke || this.shards.length >= MAX_SHARDS) break;
        const defl = splits * (this.rng() - 0.5) * 0.24;
        const sdx = Math.cos(angle + defl);
        const sdy = Math.sin(angle + defl);
        const jit = splits === 0 ? (this.rng() - 0.5) * 0.036 : 0;
        const ox = (splits === 0 ? ix : ix + dx * cand.dist) - sdy * jit;
        const oy = (splits === 0 ? iy : iy + dy * cand.dist) + sdx * jit;
        const res = this.trySplitShard(cand.idx, ox, oy, sdx, sdy, ix, iy, seamW * Math.max(0.55, 1 - cand.dist * 0.34), preHealMode);
        if (res) splits++;
      }
    }

    if (majorShatter || isHero) {
      const ringRadii = isHero
        ? [0.105 + this.rng() * 0.025, 0.215 + this.rng() * 0.035, 0.345 + this.rng() * 0.045]
        : [0.115 + this.rng() * 0.03, 0.245 + this.rng() * 0.045];

      for (const rRing of ringRadii) {
        if (rRing > reach * 0.90) continue;
        const ringTargets: { idx: number; ang: number }[] = [];
        for (let si = 0; si < this.shards.length; si++) {
          const sh = this.shards[si];
          let minD = 99;
          let maxD = 0;
          for (const v of sh.poly) {
            const d = Math.hypot(v.x - ix, v.y - iy);
            if (d < minD) minD = d;
            if (d > maxD) maxD = d;
          }
          if (minD < rRing * 0.95 && maxD > rRing * 1.05) {
            ringTargets.push({ idx: si, ang: Math.atan2(sh.rawCy - iy, sh.rawCx - ix) });
          }
        }
        let splitCount = 0;
        const maxRingSplits = isHero ? 10 : 6;
        for (const t of ringTargets) {
          if (splitCount >= maxRingSplits || this.shards.length >= MAX_SHARDS) break;
          if (this.rng() > 0.85 && !isHero) continue;
          const ang = t.ang + (this.rng() - 0.5) * 0.20;
          const rr = rRing * (0.88 + this.rng() * 0.24);
          const ox = ix + Math.cos(ang) * rr;
          const oy = iy + Math.sin(ang) * rr;
          const seamW = 0.0040 + 0.0030 * str + 0.0038 * this.songDamage;
          const res = this.trySplitShard(t.idx, ox, oy, -Math.sin(ang), Math.cos(ang), ix, iy, seamW, preHealMode);
          if (res) splitCount++;
        }
      }
    }

    const reMeltRadius = (isHero ? 0.52 : majorShatter ? 0.42 : 0.32) * (0.7 + 0.42 * str);
    for (const seam of this.seams) {
      const mx = (seam.a.x + seam.b.x) * 0.5;
      const my = (seam.a.y + seam.b.y) * 0.5;
      const d = Math.hypot(mx - ix, my - iy);
      if (d < reMeltRadius) {
        const falloff = Math.pow(1 - d / reMeltRadius, 1.45);
        if (!preHealMode) {
          const addHeat = (0.58 + 0.62 * str + (isHero ? 0.28 : 0)) * (0.25 + 0.75 * falloff);
          seam.moltenHeat = Math.min(1.5, Math.max(seam.moltenHeat, addHeat));
          seam.impactDist = d;
          if (seam.progress >= 0.99 && falloff > 0.35 && majorShatter) {
            seam.generation = Math.min(5.0, seam.generation + 0.40);
            seam.width = Math.min(0.022, seam.baseWidth * (1 + (seam.generation - 1) * 0.36 + this.songDamage * 0.85));
          }
        } else {
          seam.width = Math.min(0.022, seam.baseWidth * (1 + this.songDamage * 1.15));
        }
      }
    }

    // Late-song brushed gold-leaf inlay on small shattered core shards (caps at ~42% plate area so
    // late in a song gold visually outweighs glaze while bold dark glossy ceramic islands remain!)
    if (this.songDamage > 0.28 && this.gildedArea < this.totalPlateArea * 0.42 && (majorShatter || isHero || preHealMode)) {
      const smallNear = this.shards
        .filter(s => s.gildedTarget < 0.5 && s.area < 0.088 && Math.hypot(s.rawCx - ix, s.rawCy - iy) < 0.58)
        .sort((a, b) => a.area - b.area);
      const toGild = this.songDamage > 0.65 ? 3 : isHero ? 2 : (this.rng() < this.songDamage * 0.9 ? 1 : 0);
      for (let i = 0; i < Math.min(toGild, smallNear.length); i++) {
        const sh = smallNear[i];
        if (this.gildedArea + sh.area < this.totalPlateArea * 0.42) {
          sh.gildedTarget = 1;
          if (preHealMode) sh.gilded = 1;
          this.gildedArea += sh.area;
        }
      }
    }

    if (preHealMode) return;

    const impulseRad = Math.max(0.55, reach * 1.15);
    for (const sh of this.shards) {
      const dx = sh.rawCx - ix;
      const dy = sh.rawCy - iy;
      const d = Math.hypot(dx, dy);
      if (d < impulseRad) {
        const f = Math.pow(1 - d / impulseRad, 1.3);
        const invD = d > 0.005 ? 1 / d : 0;
        const dirX = d > 0.005 ? dx * invD : Math.cos(this.rng() * 6.28);
        const dirY = d > 0.005 ? dy * invD : Math.sin(this.rng() * 6.28);

        const massFactor = Math.min(1.85, 0.55 + 0.048 / Math.max(0.015, sh.area));
        const power = (isHero ? 1.55 : 0.74 + 0.72 * str) * f * massFactor;

        sh.liftVel += power * 0.42;
        const jitterA = (this.rng() - 0.5) * 0.85;
        const ca = Math.cos(jitterA);
        const sa = Math.sin(jitterA);
        sh.tiltVelX += (dirX * ca - dirY * sa) * power * 1.95;
        sh.tiltVelY += (dirX * sa + dirY * ca) * power * 1.95;
        sh.spreadVel += power * 0.54;
        sh.looseness = Math.min(1, sh.looseness + f * (0.45 + 0.35 * str));
        sh.moltenRim = Math.min(1.3, sh.moltenRim + f * (0.78 + 0.45 * str));
      }
    }

    const wImp = this.warp(ix, iy);
    if (majorShatter || this.impacts.length === 0) {
      this.impacts.unshift({
        x: wImp.x,
        y: wImp.y,
        molten: Math.min(1.45, (isHero ? 1.42 : 0.80 + 0.54 * str)),
        radius: 0.13 + 0.15 * str + (isHero ? 0.08 : 0),
      });
      if (this.impacts.length > 5) this.impacts.pop();
    } else {
      this.impacts[0].molten = Math.min(1.45, Math.max(this.impacts[0].molten, 0.72 + 0.55 * str));
    }

    const sparkCount = isHero ? 16 : majorShatter ? Math.round(4 + str * 6) : Math.round(2 + str * 3);
    for (let i = 0; i < sparkCount; i++) {
      if (this.sparks.length >= MAX_SPARKS) this.sparks.shift();
      const ang = this.rng() * Math.PI * 2;
      const r0 = this.rng() * 0.08;
      const spd = 0.07 + this.rng() * (0.24 + 0.20 * str);
      this.sparks.push({
        x: wImp.x + Math.cos(ang) * r0,
        y: wImp.y + Math.sin(ang) * r0,
        z: 0.03 + this.rng() * 0.03,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        vz: 0.16 + this.rng() * 0.24,
        size: 0.0038 + this.rng() * 0.0055,
        heat: 0.85 + this.rng() * 0.6,
        alpha: 0.78 + this.rng() * 0.2,
        life: 0,
        maxLife: 0.40 + this.rng() * 0.55,
      });
    }
  }

  triggerSnare(strength: number) {
    const str = Math.min(1.35, Math.max(0.2, strength));
    for (const seam of this.seams) {
      if (seam.progress < 0.05) continue;
      const openness = 0.09 + 0.91 * Math.min(1, seam.moltenHeat * 1.45 + (1 - seam.healed));
      seam.snareFlash = Math.min(1.25, seam.snareFlash + str * openness * 0.98);
      if (seam.moltenHeat > 0.08) {
        seam.moltenHeat = Math.min(1.45, seam.moltenHeat + str * 0.20);
      }
    }
    if (this.impacts.length > 0) {
      this.impacts[0].molten = Math.min(1.45, this.impacts[0].molten + str * 0.20);
    }
  }

  triggerHat(strength: number) {
    const step = (0.011 + 0.016 * Math.min(1.5, strength)) * (1 - this.crazingExtent * 0.65);
    this.crazingExtent = Math.min(1.0, this.crazingExtent + step);
  }

  step(dt: number, speed: number, bassHeave: number, subBass: number, energy: number, phaseAccum: number) {
    const sdt = dt * Math.max(0.25, Math.min(2.5, speed));
    const tau = (s: number) => Math.exp(-dt / s);

    const bassLiftTarget = (bassHeave * 0.65 + subBass * 0.55);
    for (const sh of this.shards) {
      const loose = sh.looseness;
      const wave = Math.sin(phaseAccum * 1.4 + sh.bassPhase);
      const wave2 = Math.cos(phaseAccum * 1.1 + sh.bassPhase * 1.37);
      const restLift = (0.004 + 0.054 * bassLiftTarget * (0.25 + 0.95 * loose)) * (0.65 + 0.35 * wave);
      const restTiltX = sh.restTiltX * (0.65 + 0.45 * loose) + 0.22 * bassLiftTarget * (0.2 + 0.95 * loose) * wave;
      const restTiltY = sh.restTiltY * (0.65 + 0.45 * loose) + 0.22 * bassLiftTarget * (0.2 + 0.95 * loose) * wave2;
      const restSpread = 0.003 + 0.11 * bassLiftTarget * loose;

      sh.liftVel += ((restLift - sh.lift) * 36.0 - sh.liftVel * 8.0) * dt;
      sh.lift = Math.max(-0.015, Math.min(0.17, sh.lift + sh.liftVel * dt));

      sh.tiltVelX += ((restTiltX - sh.tiltX) * 28.0 - sh.tiltVelX * 6.4) * dt;
      sh.tiltVelY += ((restTiltY - sh.tiltY) * 28.0 - sh.tiltVelY * 6.4) * dt;
      sh.tiltX = Math.max(-0.44, Math.min(0.44, sh.tiltX + sh.tiltVelX * dt));
      sh.tiltY = Math.max(-0.44, Math.min(0.44, sh.tiltY + sh.tiltVelY * dt));

      sh.spreadVel += ((restSpread - sh.spread) * 24.0 - sh.spreadVel * 6.8) * dt;
      sh.spread = Math.max(0, Math.min(0.38, sh.spread + sh.spreadVel * dt));

      sh.looseness += (0.22 - sh.looseness) * (1 - Math.exp(-sdt / 8.0));
      sh.moltenRim *= Math.exp(-sdt / 2.5);

      if (sh.gilded < sh.gildedTarget) {
        sh.gilded = Math.min(sh.gildedTarget, sh.gilded + sdt * 0.24);
      }
    }

    const coolTau = energy < 0.14 ? 1.5 : 2.4;
    for (const seam of this.seams) {
      seam.age += sdt;
      if (seam.delay > 0) {
        seam.delay = Math.max(0, seam.delay - sdt);
      } else if (seam.progress < 1) {
        seam.progress = Math.min(1, seam.progress + sdt * seam.propagateRate);
      }
      seam.moltenHeat *= Math.exp(-sdt / coolTau);
      if (seam.moltenHeat < 0.004) seam.moltenHeat = 0;

      seam.snareFlash *= tau(0.13);
      if (seam.snareFlash < 0.004) seam.snareFlash = 0;

      if (seam.progress > 0.3) {
        const healRate = seam.moltenHeat < 0.36 ? 0.45 : 0.12;
        seam.healed = Math.min(1, seam.healed + sdt * healRate);
      }
    }

    for (const imp of this.impacts) {
      imp.molten *= Math.exp(-sdt / (energy < 0.14 ? 1.5 : 2.3));
    }

    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const sp = this.sparks[i];
      sp.life += sdt;
      if (sp.life >= sp.maxLife) {
        this.sparks.splice(i, 1);
        continue;
      }
      const drag = Math.exp(-sdt * 2.4);
      sp.vx *= drag;
      sp.vy *= drag;
      sp.vz = sp.vz * drag - 0.16 * sdt;
      sp.x += sp.vx * sdt;
      sp.y += sp.vy * sdt;
      sp.z = Math.max(0.01, sp.z + sp.vz * sdt);
      const t = sp.life / sp.maxLife;
      sp.heat = Math.max(0.1, (1 - t) * 1.25);
      sp.alpha = (1 - t * t) * Math.min(1, t * 12);
    }
  }

  seedDamage(targetDamage: number) {
    const clamped = Math.max(0, Math.min(1, targetDamage));
    if (clamped <= 0.01) return;
    const steps = Math.max(1, Math.round(clamped * 24));
    for (let i = 0; i < steps; i++) {
      const isLast = i === steps - 1;
      this.triggerImpact(0.65 + this.rng() * 0.45, i === 0 || isLast, true, !isLast);
    }
    this.songDamage = clamped;
    this.crazingExtent = Math.min(1, 0.18 + clamped * 0.72);
    for (const s of this.seams) {
      if (s.moltenHeat > 0.1) {
        s.progress = 1;
        s.delay = 0;
      }
    }
    this.step(0.08, 1, 0.35, 0.25, 0.5, 1.0);
  }

  buildGeometry(): { shardData: Float32Array; shardVerts: number; seamData: Float32Array; seamVerts: number } {
    const sBuf: number[] = [];
    const eBuf: number[] = [];

    const pushShardVert = (
      wx: number, wy: number, lz: number, edgeFlag: number,
      nx: number, ny: number, nz: number, bevelF: number,
      shardId: number, seamId: number, glazeVar: number, seed: number,
    ) => {
      sBuf.push(wx, wy, lz, edgeFlag, nx, ny, nz, bevelF, shardId, seamId, glazeVar, seed);
    };

    const pushSeamVert = (
      wx: number, wy: number, ox: number, oy: number,
      uEdge: number, alongT: number, widthMul: number, juncBoost: number,
      seamId: number, shardId: number, seed: number, coreBoost: number,
    ) => {
      eBuf.push(wx, wy, ox, oy, uEdge, alongT, widthMul, juncBoost, seamId, shardId, seed, coreBoost);
    };

    for (const sh of this.shards) {
      const n = sh.poly.length;
      const perim: { x: number; y: number; rx: number; ry: number; seamId: number; isCorner: boolean }[] = [];

      for (let i = 0; i < n; i++) {
        const p0 = sh.poly[i];
        const p1 = sh.poly[(i + 1) % n];
        const seamId = sh.edgeSeams[i];
        const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        // Subdivide internal fracture edges finely; outer off-screen rim needs minimal segments
        const step = seamId >= 0 ? SUBDIV_STEP : SUBDIV_STEP * 3.0;
        const sub = Math.max(1, Math.min(18, Math.ceil(len / step)));
        for (let k = 0; k < sub; k++) {
          const t = k / sub;
          const rx = p0.x + (p1.x - p0.x) * t;
          const ry = p0.y + (p1.y - p0.y) * t;
          const wp = this.warp(rx, ry);
          perim.push({ x: wp.x, y: wp.y, rx, ry, seamId, isCorner: k === 0 });
        }
      }

      const m = perim.length;
      if (m < 3) continue;

      const bevelPts: Vec2[] = new Array(m);
      const outNorms: Vec2[] = new Array(m);
      for (let i = 0; i < m; i++) {
        const prev = perim[(i + m - 1) % m];
        const cur = perim[i];
        const next = perim[(i + 1) % m];
        const tx = next.x - prev.x;
        const ty = next.y - prev.y;
        const tl = Math.hypot(tx, ty) || 1;
        outNorms[i] = { x: ty / tl, y: -tx / tl };

        const toCx = sh.cx - cur.x;
        const toCy = sh.cy - cur.y;
        const distC = Math.hypot(toCx, toCy);
        const bw = cur.seamId >= 0 ? Math.min(BEVEL_WIDTH, distC * 0.36) : 0;
        const invC = distC > 1e-5 ? 1 / distC : 0;
        bevelPts[i] = { x: cur.x + toCx * invC * bw, y: cur.y + toCy * invC * bw };
      }

      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        const p0 = perim[i];
        const p1 = perim[j];
        const b0 = bevelPts[i];
        const b1 = bevelPts[j];
        const n0 = outNorms[i];
        const n1 = outNorms[j];
        const seamId = p0.seamId;
        const gv = sh.glazeVar;

        // Top glazed inner triangle
        pushShardVert(sh.cx, sh.cy, 0, 0, 0, 0, 1, 0.0, sh.id, seamId, gv, 0);
        pushShardVert(b0.x, b0.y, 0, 0, 0, 0, 1, 0.92, sh.id, seamId, gv, 0);
        pushShardVert(b1.x, b1.y, 0, 0, 0, 0, 1, 0.92, sh.id, seamId, gv, 0);

        // Only emit chipped bevel, rough clay side wall, and gold seam lip on actual fracture edges!
        if (seamId >= 0) {
          const bn0x = n0.x * 0.72, bn0y = n0.y * 0.72, bn0z = 0.69;
          const bn1x = n1.x * 0.72, bn1y = n1.y * 0.72, bn1z = 0.69;
          pushShardVert(b0.x, b0.y, 0, 0.45, bn0x, bn0y, bn0z, 0.96, sh.id, seamId, gv, 0);
          pushShardVert(p0.x, p0.y, -0.005, 0.5, bn0x, bn0y, bn0z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(p1.x, p1.y, -0.005, 0.5, bn1x, bn1y, bn1z, 1.0, sh.id, seamId, gv, 0);

          pushShardVert(b0.x, b0.y, 0, 0.45, bn0x, bn0y, bn0z, 0.96, sh.id, seamId, gv, 0);
          pushShardVert(p1.x, p1.y, -0.005, 0.5, bn1x, bn1y, bn1z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(b1.x, b1.y, 0, 0.45, bn1x, bn1y, bn1z, 0.96, sh.id, seamId, gv, 0);

          const wn0x = n0.x * 0.98, wn0y = n0.y * 0.98, wn0z = -0.18;
          const wn1x = n1.x * 0.98, wn1y = n1.y * 0.98, wn1z = -0.18;
          pushShardVert(p0.x, p0.y, -0.005, 1.0, wn0x, wn0y, wn0z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(p0.x, p0.y, -WALL_DEPTH, 1.0, wn0x, wn0y, wn0z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(p1.x, p1.y, -WALL_DEPTH, 1.0, wn1x, wn1y, wn1z, 1.0, sh.id, seamId, gv, 0);

          pushShardVert(p0.x, p0.y, -0.005, 1.0, wn0x, wn0y, wn0z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(p1.x, p1.y, -WALL_DEPTH, 1.0, wn1x, wn1y, wn1z, 1.0, sh.id, seamId, gv, 0);
          pushShardVert(p1.x, p1.y, -0.005, 1.0, wn1x, wn1y, wn1z, 1.0, sh.id, seamId, gv, 0);

          const seam = this.seams[seamId];
          if (seam) {
            const along0 = Math.min(1, Math.hypot(p0.rx - seam.a.x, p0.ry - seam.a.y) / seam.len);
            const along1 = Math.min(1, Math.hypot(p1.rx - seam.a.x, p1.ry - seam.a.y) / seam.len);
            const j0 = p0.isCorner ? 0.85 : 0.0;
            const j1 = p1.isCorner ? 0.85 : 0.0;
            const w0 = 1.12 - 0.22 * along0;
            const w1 = 1.12 - 0.22 * along1;
            const dImp0 = Math.hypot(p0.rx - seam.impactX, p0.ry - seam.impactY);
            const dImp1 = Math.hypot(p1.rx - seam.impactX, p1.ry - seam.impactY);
            const c0 = Math.exp(-dImp0 * 3.2);
            const c1 = Math.exp(-dImp1 * 3.2);

            pushSeamVert(p0.x, p0.y, n0.x, n0.y, 0.0, along0, w0, j0, seamId, sh.id, seam.seed, c0);
            pushSeamVert(p0.x, p0.y, n0.x, n0.y, 1.0, along0, w0, j0, seamId, sh.id, seam.seed, c0);
            pushSeamVert(p1.x, p1.y, n1.x, n1.y, 1.0, along1, w1, j1, seamId, sh.id, seam.seed, c1);

            pushSeamVert(p0.x, p0.y, n0.x, n0.y, 0.0, along0, w0, j0, seamId, sh.id, seam.seed, c0);
            pushSeamVert(p1.x, p1.y, n1.x, n1.y, 1.0, along1, w1, j1, seamId, sh.id, seam.seed, c1);
            pushSeamVert(p1.x, p1.y, n1.x, n1.y, 0.0, along1, w1, j1, seamId, sh.id, seam.seed, c1);
          }
        }
      }
    }

    this.geometryDirty = false;
    return {
      shardData: new Float32Array(sBuf),
      shardVerts: sBuf.length / 12,
      seamData: new Float32Array(eBuf),
      seamVerts: eBuf.length / 12,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Visualizer Factory

const KintsugiGemini: VisualizerFactory = async ({ container, metadata: initialMeta }) => {
  const app = await startGL(container, 'kintsugigemini', {
    bakeCeramic: { fs: BAKE_CERAMIC_FS },
    underlayer: { vs: UNDERLAYER_VS, fs: UNDERLAYER_FS, textures: ['uCeramicTex'] },
    shards: { vs: SHARD_VS, fs: SHARD_FS, textures: ['uShardTex', 'uSeamTex', 'uCeramicTex'] },
    seams: { vs: SEAM_VS, fs: SEAM_FS, textures: ['uShardTex', 'uSeamTex', 'uCeramicTex'] },
    sparks: { vs: SPARK_VS, fs: SPARK_FS },
    down1: { fs: BLOOM_DOWN1_FS, textures: ['src'] },
    down2: { fs: BLOOM_DOWN2_FS, textures: ['src'] },
    blurH: { fs: BLUR_H_FS, textures: ['src'] },
    blurV: { fs: BLUR_V_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloom1', 'bloom2'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;

  const { gl, canvas, prog, ubo, passes } = app;
  const uniformData = ubo.data;
  const sharedVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;

  const params = new URLSearchParams(window.location.search);
  const glazeParam = params.get('glaze');
  const lockedGlaze = glazeParam === 'celadon' || glazeParam === 'ink' || glazeParam === 'oxblood' ? glazeParam : null;
  const damageParam = params.get('damage');
  const seedParam = params.get('seed');
  let plateSeed = seedParam && Number.isFinite(Number(seedParam))
    ? Math.floor(Number(seedParam))
    : Math.floor(Math.random() * 0x7fffffff);

  // One-time startup bake: seamless mipmapped 512x512 procedural stoneware relief + exact crazing
  const ceramicTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, ceramicTex);
  gl.texStorage2D(gl.TEXTURE_2D, 10, gl.RGBA8, CERAMIC_TEX_SIZE, CERAMIC_TEX_SIZE);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  const bakeFbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, bakeFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, ceramicTex, 0);
  gl.viewport(0, 0, CERAMIC_TEX_SIZE, CERAMIC_TEX_SIZE);
  passes.use(prog.bakeCeramic);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(bakeFbo);
  gl.bindTexture(gl.TEXTURE_2D, ceramicTex);
  gl.generateMipmap(gl.TEXTURE_2D);

  let W = 2, H = 2, FW = 2, FH = 2, aspect = 1;
  let targets: Target[] = [];
  let depthRb: WebGLRenderbuffer | null = null;
  let sceneT!: Target, b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target;

  function buildTargets(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w);
    const cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) {
      s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    }
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;

    let fs = SCENE_SCALE;
    if (W * H * fs * fs > MAX_SCENE_PIXELS) {
      fs = Math.sqrt(MAX_SCENE_PIXELS / (W * H));
    }
    FW = Math.max(2, Math.round(W * fs));
    FH = Math.max(2, Math.round(H * fs));

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    if (depthRb) { gl.deleteRenderbuffer(depthRb); depthRb = null; }

    const make = (tw: number, th: number) => {
      const t = createTarget(gl, tw, th, 'rgba16f');
      targets.push(t);
      return t;
    };
    sceneT = make(FW, FH);
    depthRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, FW, FH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneT.fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);

    b1a = make(Math.max(2, Math.ceil(FW / 4)), Math.max(2, Math.ceil(FH / 4)));
    b1b = make(Math.max(2, Math.ceil(FW / 4)), Math.max(2, Math.ceil(FH / 4)));
    b2a = make(Math.max(2, Math.ceil(FW / 16)), Math.max(2, Math.ceil(FH / 16)));
    b2b = make(Math.max(2, Math.ceil(FW / 16)), Math.max(2, Math.ceil(FH / 16)));
  }

  // Double-buffered RGBA32F state textures prevent GPU read/write stalls on integrated GPUs!
  function createDataTex(w: number, h: number): WebGLTexture {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  const shardTexPair = [createDataTex(SHARD_TEX_W, 2), createDataTex(SHARD_TEX_W, 2)];
  const seamTexPair = [createDataTex(SEAM_TEX_W, 2), createDataTex(SEAM_TEX_W, 2)];
  let texFlip = 0;
  const shardTexData = new Float32Array(SHARD_TEX_W * 2 * 4);
  const seamTexData = new Float32Array(SEAM_TEX_W * 2 * 4);

  const shardVbo = gl.createBuffer()!;
  const shardVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, shardVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 48, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 48, 16);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 48, 32);
  });

  const seamVbo = gl.createBuffer()!;
  const seamVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, seamVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 48, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 48, 16);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 48, 32);
  });

  const sparkVbo = gl.createBuffer()!;
  const sparkData = new Float32Array(MAX_SPARKS * 8);
  const sparkVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, sparkVbo);
    gl.bufferData(gl.ARRAY_BUFFER, sparkData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(1, 1);
  });

  let plate = new KintsugiPlate(plateSeed);
  if (damageParam !== null && Number.isFinite(Number(damageParam))) {
    plate.seedDamage(Number(damageParam));
  }

  let shardVerts = 0;
  let seamVerts = 0;

  function syncGeometryIfDirty() {
    if (!plate.geometryDirty) return;
    const g = plate.buildGeometry();
    shardVerts = g.shardVerts;
    seamVerts = g.seamVerts;
    gl.bindBuffer(gl.ARRAY_BUFFER, shardVbo);
    gl.bufferData(gl.ARRAY_BUFFER, g.shardData, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, seamVbo);
    gl.bufferData(gl.ARRAY_BUFFER, g.seamData, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  function uploadDynamicState(): { curShardTex: WebGLTexture; curSeamTex: WebGLTexture } {
    texFlip ^= 1;
    const curShardTex = shardTexPair[texFlip];
    const curSeamTex = seamTexPair[texFlip];

    const nShards = Math.min(plate.shards.length, SHARD_TEX_W);
    for (let i = 0; i < nShards; i++) {
      const s = plate.shards[i];
      const o0 = i * 4;
      const o1 = (SHARD_TEX_W + i) * 4;
      shardTexData[o0] = s.cx;
      shardTexData[o0 + 1] = s.cy;
      shardTexData[o0 + 2] = s.lift;
      shardTexData[o0 + 3] = s.spread;
      shardTexData[o1] = s.tiltX;
      shardTexData[o1 + 1] = s.tiltY;
      shardTexData[o1 + 2] = s.gilded;
      shardTexData[o1 + 3] = s.moltenRim;
    }
    gl.bindTexture(gl.TEXTURE_2D, curShardTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SHARD_TEX_W, 2, gl.RGBA, gl.FLOAT, shardTexData);

    const nSeams = Math.min(plate.seams.length, SEAM_TEX_W);
    for (let i = 0; i < nSeams; i++) {
      const e = plate.seams[i];
      const o0 = i * 4;
      const o1 = (SEAM_TEX_W + i) * 4;
      seamTexData[o0] = e.progress;
      seamTexData[o0 + 1] = e.moltenHeat;
      seamTexData[o0 + 2] = e.healed;
      seamTexData[o0 + 3] = e.snareFlash;
      seamTexData[o1] = e.width;
      seamTexData[o1 + 1] = 0;
      seamTexData[o1 + 2] = e.impactDist;
      seamTexData[o1 + 3] = e.age;
    }
    gl.bindTexture(gl.TEXTURE_2D, curSeamTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SEAM_TEX_W, 2, gl.RGBA, gl.FLOAT, seamTexData);

    const nSparks = Math.min(MAX_SPARKS, plate.sparks.length);
    for (let i = 0; i < nSparks; i++) {
      const sp = plate.sparks[i];
      const o = i * 8;
      sparkData[o] = sp.x;
      sparkData[o + 1] = sp.y;
      sparkData[o + 2] = sp.z;
      sparkData[o + 3] = sp.size;
      sparkData[o + 4] = sp.heat;
      sparkData[o + 5] = sp.alpha;
      sparkData[o + 6] = sp.vx;
      sparkData[o + 7] = sp.vy;
    }
    if (nSparks > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, sparkVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, sparkData.subarray(0, nSparks * 8));
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }

    return { curShardTex, curSeamTex };
  }

  let flowPhase = 0;
  let lightPhase = 0;
  let bassPhase = 0;
  let kickPulse = 0;
  let snarePulse = 0;
  let hatShimmer = 0;
  let bassS = 0;
  let subS = 0;
  let midS = 0;
  let highMidS = 0;
  let trebleS = 0;
  let energyS = 0;
  let camShake = 0;
  let shakePhase = 0;
  let eFast = -1;
  let eSlow = 0;
  let eWarm = 0;
  let dropLevel = 0;
  let dropArmed = true;
  let sinceKickImpact = 1;
  let sinceMajorShatter = 10;
  let sinceSnare = 1;
  let sinceHat = 1;

  let celadonMix = lockedGlaze === 'ink' || lockedGlaze === 'oxblood' ? 0 : 1;
  let inkMix = lockedGlaze === 'ink' ? 1 : 0;
  let oxbloodMix = lockedGlaze === 'oxblood' ? 1 : 0;

  let trackKey = initialMeta ? `${initialMeta.artist ?? ''}|${initialMeta.title ?? ''}` : '';
  let silentTimer = 0;
  let calmTimer = 0;
  let plateAge = 0;
  let transitionState: 'idle' | 'out' | 'in' = 'idle';
  let transitionT = 0;
  let plateAlpha = 1;
  let plateAngle = 0;

  function beginFreshPlate() {
    if (transitionState !== 'idle') return;
    transitionState = 'out';
    transitionT = 0;
  }

  function handleMetadata(m: TrackMetadata | null) {
    if (!m) return;
    const key = `${m.artist ?? ''}|${m.title ?? ''}`;
    if (key && key !== '|' && trackKey && key !== trackKey && plate.songDamage > 0.12) {
      beginFreshPlate();
    }
    if (key && key !== '|') trackKey = key;
  }

  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const sm = (prev: number, v: number, s: number) => prev + (Math.min(1.5, v * sens) - prev) * (1 - tau(s));

    sinceKickImpact += dt;
    sinceMajorShatter += dt;
    sinceSnare += dt;
    sinceHat += dt;
    plateAge += dt;

    subS = sm(subS, audio.bands.sub, 0.10);
    bassS = sm(bassS, audio.bands.bass, 0.11);
    midS = sm(midS, audio.bands.mid, 0.18);
    highMidS = sm(highMidS, audio.bands.highMid, 0.18);
    trebleS = sm(trebleS, audio.bands.treble, 0.14);
    const targetEnergy = audio.silent ? 0 : Math.min(1, audio.level.rms * sens * 2.1);
    energyS += (targetEnergy - energyS) * (1 - tau(0.35));

    const calm = audio.silent || audio.beat.confidence < 0.3 || energyS < 0.14;

    const rms = audio.silent ? 0 : audio.level.rms;
    if (eFast < 0) {
      if (rms > 0) eFast = eSlow = rms;
    } else {
      eFast += (rms - eFast) * (1 - tau(0.28));
      eSlow += (rms - eSlow) * (1 - tau(6.0));
      eWarm += dt;
    }
    const dropT = eSlow > 0.012
      ? Math.min(1, Math.max(0, (eFast / eSlow - 1.14) * 2.8)) * Math.min(1, Math.max(0, (eWarm - 3.0) / 3.0))
      : 0;
    dropLevel += (dropT - dropLevel) * (1 - tau(dropT > dropLevel ? 0.14 : 0.85));

    let triggeredDrop = false;
    if (dropLevel > 0.62 && dropArmed && !calm && transitionState === 'idle') {
      dropArmed = false;
      triggeredDrop = true;
      plate.triggerImpact(Math.min(1.4, (1.05 + 0.3 * energyS) * sens), true, true);
      kickPulse = Math.min(1.35, 1.25 * sens);
      camShake = Math.min(1.0, 0.78 * sens);
      sinceKickImpact = 0;
      sinceMajorShatter = 0;
    }
    if (dropLevel < 0.24) dropArmed = true;

    if (!triggeredDrop && transitionState === 'idle') {
      if (beatHit(audio)) {
        const bStr = beatStrength(audio);
        const kBoost = 0.72 + 0.36 * Math.min(1.4, audio.onsets.kick.strength);
        const effStr = Math.min(1.35, bStr * kBoost * sens);
        const isMajor = (bStr >= STRONG_BEAT && sinceMajorShatter > (plate.shards.length < 30 ? 1.1 : 2.2))
          || (plate.impactCount === 0 && bStr >= 0.22);
        if (bStr >= 0.22 || sinceKickImpact > 0.28) {
          plate.triggerImpact(effStr, false, isMajor);
          kickPulse = Math.max(kickPulse, Math.min(1.25, effStr));
          camShake = Math.max(camShake, Math.min(0.65, effStr * 0.36));
          sinceKickImpact = 0;
          if (isMajor) sinceMajorShatter = 0;
        }
      } else if (
        audio.onsets.kick.hit &&
        audio.onsets.kick.strength > 1.35 &&
        !calm &&
        sinceKickImpact > 0.26
      ) {
        const effStr = Math.min(1.0, 0.45 * audio.onsets.kick.strength * sens);
        plate.triggerImpact(effStr, false, false);
        kickPulse = Math.max(kickPulse, effStr * 0.75);
        sinceKickImpact = 0;
      }
    }

    if (audio.onsets.snare.hit && !audio.silent && sinceSnare > 0.12 && transitionState === 'idle') {
      const sStr = Math.min(1.3, (0.42 + 0.55 * Math.min(1.5, audio.onsets.snare.strength)) * sens);
      plate.triggerSnare(sStr);
      snarePulse = Math.max(snarePulse, Math.min(1.2, sStr));
      sinceSnare = 0;
    }

    if (audio.onsets.hat.hit && !audio.silent && sinceHat > 0.09 && transitionState === 'idle') {
      const hStr = Math.min(1.3, (0.38 + 0.58 * Math.min(1.5, audio.onsets.hat.strength)) * sens);
      plate.triggerHat(hStr);
      hatShimmer = Math.max(hatShimmer, Math.min(1.15, hStr));
      sinceHat = 0;
    }

    kickPulse *= tau(0.15);
    snarePulse *= tau(0.14);
    hatShimmer *= tau(0.11);
    camShake *= tau(0.10);

    if (!lockedGlaze) {
      const spec = audio.spectrum({ fftSize: 1024, smoothing: 0.82 });
      const lowM = avg(spec, 8, 28) / 255;
      const hiM = avg(spec, 28, 120) / 255;
      const air = avg(spec, 120, 260) / 255;
      const melodyEnergy = lowM + hiM + air + 1e-4;
      const brightness = (hiM * 1.1 + air * 1.5) / melodyEnergy;

      let tInk = Math.max(0, Math.min(1, (subS * 0.72 + bassS * 0.30) - brightness * 0.65));
      let tOx = Math.max(0, Math.min(1, (brightness - 0.50) * 2.5 * Math.min(1, (midS + highMidS + trebleS) * 1.15)));
      let tCel = Math.max(0.52, 1.58 - tInk * 0.60 - tOx * 0.72);
      const sum = tCel + tInk + tOx;
      tCel /= sum;
      tInk /= sum;
      tOx /= sum;

      const glazeRate = 1 - tau(2.6);
      celadonMix += (tCel - celadonMix) * glazeRate;
      inkMix += (tInk - inkMix) * glazeRate;
      oxbloodMix += (tOx - oxbloodMix) * glazeRate;
    }

    flowPhase += dt * speed * (0.45 + 1.05 * energyS + 0.75 * snarePulse);
    lightPhase += dt * speed * (0.12 + 0.14 * energyS + 0.14 * midS);
    bassPhase += dt * speed * (0.65 + 1.50 * bassS);
    shakePhase += dt * (28.0 + 16.0 * dropLevel);

    if (audio.silent) silentTimer += dt;
    else silentTimer = 0;

    if (calm && !audio.silent) calmTimer += dt;
    else calmTimer = Math.max(0, calmTimer - dt * 2);

    if (transitionState === 'idle') {
      const silenceReset = silentTimer > 6.5 && plate.songDamage > 0.14;
      const longSessionReset = plate.songDamage > 0.92 && plateAge > 210 && calmTimer > 6.0;
      if (silenceReset || longSessionReset) beginFreshPlate();
    }
  }

  function stepPlateTransition(dt: number, speed: number) {
    if (transitionState === 'idle') {
      plateAlpha = 1;
      plateAngle += dt * speed * (0.007 + 0.011 * energyS);
      return;
    }
    const dur = 1.15;
    transitionT += dt;
    const t = Math.min(1, transitionT / dur);
    const ease = t * t * (3 - 2 * t);
    if (transitionState === 'out') {
      plateAlpha = 1 - ease;
      plateAngle += dt * (0.28 * ease);
      if (t >= 1) {
        plateSeed = (plateSeed + 0x9e3779b9) >>> 0;
        plate = new KintsugiPlate(plateSeed);
        plateAngle = (plateSeed % 628) / 100;
        plateAge = 0;
        silentTimer = 0;
        calmTimer = 0;
        syncGeometryIfDirty();
        transitionState = 'in';
        transitionT = 0;
      }
    } else {
      plateAlpha = ease;
      plateAngle += dt * (0.28 * (1 - ease));
      if (t >= 1) {
        plateAlpha = 1;
        transitionState = 'idle';
      }
    }
  }

  function writeUniforms(scale: number, hueShiftDeg: number, time: number) {
    const f = uniformData;
    const baseExtent = 1.21 / Math.hypot(aspect, 1.0);
    f.set([W, H, aspect, baseExtent], 0);
    f.set([FW, FH, 1 / FW, 1 / FH], 4);
    f.set([flowPhase, lightPhase, plate.crazingExtent, plate.songDamage], 8);
    f.set([kickPulse, snarePulse, hatShimmer, bassS], 12);
    f.set([energyS, dropLevel, Math.min(1.3, kickPulse + snarePulse * 0.6), plateAlpha], 16);
    f.set([celadonMix, inkMix, oxbloodMix, (hueShiftDeg * Math.PI) / 180], 20);

    const zoom = Math.max(0.45, Math.min(3.2, scale)) * (1 + 0.024 * kickPulse + 0.015 * dropLevel);
    const shakeAmp = 0.0055 * camShake;
    const cx = shakeAmp * Math.sin(shakePhase) + 0.010 * Math.sin(lightPhase * 0.7);
    const cy = shakeAmp * Math.cos(shakePhase * 1.13) + 0.008 * Math.cos(lightPhase * 0.55);
    f.set([cx, cy, zoom, plateAngle], 24);

    const lAng = 2.34 + 0.24 * Math.sin(lightPhase);
    const lElev = 0.28 + 0.05 * Math.cos(lightPhase * 0.8);
    f.set([Math.cos(lAng) * Math.cos(lElev), Math.sin(lAng) * Math.cos(lElev), Math.sin(lElev), 1.10 + 0.16 * kickPulse + 0.08 * midS], 28);

    f.set([1.10, 0.36 + 0.14 * dropLevel + 0.14 * snarePulse, 0.78, (time * 13.7) % 100], 32);

    for (let i = 0; i < 5; i++) {
      const imp = plate.impacts[i];
      if (imp && imp.molten > 0.01) {
        f.set([imp.x, imp.y, imp.molten, imp.radius], 36 + i * 4);
      } else {
        f.set([0, 0, 0, 0.1], 36 + i * 4);
      }
    }
  }

  syncGeometryIfDirty();

  return app.instance({
    resize: buildTargets,
    metadata: handleMetadata,

    frame({ audio, settings, dt, time, metadata }) {
      handleMetadata(metadata);
      readAudio(audio, settings.sensitivity, dt, settings.speed);
      stepPlateTransition(dt, settings.speed);
      plate.step(dt, settings.speed, bassS, subS, energyS, bassPhase);

      syncGeometryIfDirty();
      const { curShardTex, curSeamTex } = uploadDynamicState();
      writeUniforms(settings.scale, settings.hueShift, time);
      ubo.upload();

      const P = passes;
      const G = prog;

      // 1) 3D Ceramic Shards FIRST with hardware depth buffer (Early-Z rejects ~95% of underlayer!)
      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneT.fbo);
      gl.viewport(0, 0, sceneT.w, sceneT.h);
      gl.clearDepth(1.0);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);

      if (shardVerts > 0) {
        P.use(G.shards);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, curShardTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, curSeamTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, ceramicTex);
        gl.bindVertexArray(shardVao);
        gl.drawArrays(gl.TRIANGLES, 0, shardVerts);
      }

      // 2) Molten Kiln Crevice Underlayer ONLY where depth == 1.0 (open cracks & plate edge)
      gl.depthMask(false);
      gl.depthFunc(gl.EQUAL);
      gl.bindVertexArray(sharedVao);
      P.draw(sceneT, G.underlayer, [ceramicTex]);
      gl.depthFunc(gl.LEQUAL);

      // 3) Per-shard mitered Kintsugi gold seam lips
      if (seamVerts > 0) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        P.use(G.seams);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, curShardTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, curSeamTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, ceramicTex);
        gl.bindVertexArray(seamVao);
        gl.drawArrays(gl.TRIANGLES, 0, seamVerts);
      }

      // 4) Molten Gold Sparks
      const nSparks = Math.min(MAX_SPARKS, plate.sparks.length);
      if (nSparks > 0) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        P.use(G.sparks);
        gl.bindVertexArray(sparkVao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nSparks);
      }

      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.bindVertexArray(sharedVao);

      // 5) Two-level restrained HDR bloom
      P.draw(b1a, G.down1, [sceneT.tex]);
      P.draw(b1b, G.blurH, [b1a.tex]);
      P.draw(b1a, G.blurV, [b1b.tex]);
      P.draw(b2a, G.down2, [b1a.tex]);
      P.draw(b2b, G.blurH, [b2a.tex]);
      P.draw(b2a, G.blurV, [b2b.tex]);

      // 6) Final ACES filmic composite
      P.draw(null, G.final, [sceneT.tex, b1a.tex, b2a.tex]);
    },

    dispose() {
      for (const t of targets) deleteTarget(gl, t);
      if (depthRb) gl.deleteRenderbuffer(depthRb);
      gl.deleteTexture(ceramicTex);
      for (const t of shardTexPair) gl.deleteTexture(t);
      for (const t of seamTexPair) gl.deleteTexture(t);
      gl.deleteBuffer(shardVbo);
      gl.deleteBuffer(seamVbo);
      gl.deleteBuffer(sparkVbo);
    },
  });
};

export default KintsugiGemini;
