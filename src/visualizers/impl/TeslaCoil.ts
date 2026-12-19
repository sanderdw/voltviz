/**
 * Tesla Coil: a concert for two coils in a hall with an organ (raw WebGL2 + GLSL, no library).
 *
 * Two coils play the left and right channel, the string of plasma between them is the waveform,
 * and the beat strikes to earth with a burst of sparks.
 *
 * The hall is a real model (lib/concertHall.ts): organ, wood and gold, balconies, rows of seats.
 * The lightning is its light. Materials are physically based, polished metal reflects the actual
 * course of the bolts, coils throw shadows over the organ and through the haze, and the wet stage
 * mirrors all of it.
 *
 * Shots (they change on the bar, `?shot=` holds one): stage, low, front, solo, crown, ladder,
 * rim, impact and, in quiet music, globe. `?gas=` holds the colour of the discharge.
 *
 * Passes per frame: mirrored geometry → its light + mirrored arcs (the floor's reflection) →
 * geometry (colour, normal, depth) → occlusion and shadows → haze → light → temporal antialiasing
 * up to the screen's resolution → depth of field → arcs → afterglow → bloom and flare → final.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { BAKE_RANGE, buildHall, EARTH, EARTH_R, GLOBE, MAT, type Part, rail, ROD_RADIUS, ROD_TOP, TORUS } from '../lib/concertHall';
import type { V3 } from '../lib/mesh';
import { createTarget, deleteTarget, FS_IO, type Program, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
/**
 * What a frame costs: the size of the canvas, of the hall when it is drawn, and of the hall when
 * it has been refined over time (both relative to the canvas). A GPU that cannot keep up steps
 * down this list. The lightning is always drawn at the full size of the canvas.
 */
const QUALITY = [[1, 0.7, 1], [1, 0.56, 0.85], [1, 0.47, 0.75], [0.85, 0.5, 0.8], [0.76, 0.5, 0.8]];
const MAX_SEGS = 6000;
const SEG_FLOATS = 16;
const LIGHTS = 4;
/** Pieces of lightning that polished surfaces reflect. */
const MIRROR_SEGS = 20;
const NEAR = 0.12, FAR = 48;
const ENV_SIZE = 128;

// ---------------------------------------------------------------------------------------------
// The uniform block: one list gives both the GLSL and the offsets.

const FIELDS = {
  res: 1,      // output w, h, aspect, frame
  rres: 1,     // render w, h, 1 / w, 1 / h
  jit: 1,      // jitter in clip space x, y (y down), history valid, time
  cam: 1,      // camera, focal length
  camR: 1, camU: 1, camF: 1,
  old: 1,      // the camera of the previous frame
  oldR: 1, oldU: 1, oldF: 1,
  colA: 1,     // gas colour, exposure
  colB: 1,     // lamp colour, bloom
  fx: 1,       // flash, grain, afterglow, fade
  mood: 1,     // energy, pulse, lamp level, light of all arcs
  lens: 1,     // focus distance, aperture, flare, spots
  aux: 1,      // afterglow decay, turbulence phase, haze, afterglow rise
  prop: 1,     // coil x (99: none), coil z, globe, ring in the floor
  column: 8,   // shadow casters: x, z, radius, top
  disc: 3,     // shadow casters: x, y, z, radius
  lp: LIGHTS,  // lights: position, power (strongest first)
  segA: MIRROR_SEGS, // position, energy
  segB: MIRROR_SEGS, // position, width
  spec: 8,     // 32 spectrum bars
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
// GLSL. vUv is y-down; q is the picture plane: x * aspect, y up, half the height = 1.

const COMMON = UBLOCK + /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
const float PI = 3.14159265;
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float linearZ(float d) { return 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR)); }
float bar(float i) { int k = int(clamp(i, 0.0, 31.0)); return u.spec[k >> 2][k & 3]; }
/** The band of the organ pipe at x, smooth between two bands. */
float pipeBar(float x) { float b = abs(x) * 2.9, f = fract(b); return mix(bar(b), bar(b + 1.0), f); }
/** Interleaved gradient noise: well spread over a pixel's neighbours and over time. */
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
/** A view ray with length 1 along the view axis: ro + ray * z is the point at depth z. */
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }
`;

// --- geometry ----------------------------------------------------------------------------------

const GEOM_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 aPos; // position, material
layout(location = 1) in vec4 aNrm; // normal, free value
uniform vec3 uOffset;
uniform float uMirror;
out vec3 wp;
out vec3 lp;
out vec3 wn;
flat out float vMat;
out float extra;
void main() {
  lp = aPos.xyz;
  wp = aPos.xyz + uOffset;
  wn = aNrm.xyz;
  vMat = aPos.w;
  extra = aNrm.w;
  vec3 p = wp;
  if (uMirror > 0.5) p.y = -p.y;
  p -= u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w + u.jit.xy * z;
  gl_Position = vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;

// What a surface is made of: f0 (metals) or albedo, roughness, the normal with its fine structure.
const MATERIAL = /* glsl */ `
uniform sampler2D noiseT; // tiling, four independent channels
#define BIG texture(noiseT, w.xz * 0.11 + w.y * 0.07)
#define M(x) (mat > float(x) - 0.5 && mat < float(x) + 0.5)
/** How much of a structure with this width (metres) survives at this distance. */
float seen(float w, float px) { return smoothstep(0.7, 0.25, px / w); }
void material(vec3 w, vec3 p, float extra, float px, inout float mat, inout vec3 n, out vec3 col, out float rough) {
  col = vec3(0.02); rough = 0.4;
  if (M(${MAT.lacquer})) {
    col = vec3(0.012, 0.011, 0.012);
    rough = 0.09 + 0.1 * texture(noiseT, p.xy * 1.3 + p.z).r;
  } else if (M(${MAT.aluminium})) {
    // spun on a lathe: fine grooves around the axis
    float r = length(p.xz);
    float across = atan(p.y - ${TORUS.y.toFixed(2)}, r - ${TORUS.R.toFixed(2)});
    float g = texture(noiseT, vec2(across * 4.5, 0.31 + atan(p.z, p.x) * 0.02)).g - 0.5;
    vec3 rad = normalize(vec3(p.x, 0.0, p.z) + 1e-5);
    vec3 t = normalize(vec3(0.0, 1.0, 0.0) * dot(n, rad) - rad * n.y); // across the grooves
    n = normalize(n + t * g * 0.045 * seen(0.01, px));
    col = vec3(0.86, 0.87, 0.89);
    rough = 0.15 + 0.08 * BIG.r;
  } else if (M(${MAT.winding})) {
    // enamelled wire, turn on turn, under varnish
    float f = fract(p.y * 48.0) * 2.0 - 1.0;
    float s = seen(0.021, px);
    n = normalize(n * sqrt(max(1.0 - f * f * 0.75 * s, 0.05)) + vec3(0.0, f * 0.8 * s, 0.0));
    col = vec3(0.95, 0.45, 0.2) * mix(0.75, 0.25 + 0.75 * (1.0 - f * f), s) * (0.8 + 0.4 * texture(noiseT, vec2(p.y * 0.8, 0.2)).b);
    rough = mix(0.5, 0.36, s);
  } else if (M(${MAT.copper})) {
    col = vec3(0.93, 0.5, 0.31); rough = 0.17 + 0.14 * BIG.g;
  } else if (M(${MAT.porcelain})) {
    col = vec3(0.5, 0.45, 0.38); rough = 0.12;
  } else if (M(${MAT.brass})) {
    col = vec3(0.9, 0.67, 0.31);
    rough = 0.07 + 0.1 * texture(noiseT, w.xy * 0.9 + w.z * 0.7).r;
  } else if (M(${MAT.tin})) {
    // hammered pipe metal, every pipe with a tone of its own
    vec4 h = texture(noiseT, vec2(atan(n.z, n.x) * 0.4 + extra * 7.0, p.y * 0.45 + extra * 3.0));
    n = normalize(n + vec3(h.r - 0.5, (h.g - 0.5) * 0.5, h.b - 0.5) * 0.07);
    col = vec3(0.66, 0.62, 0.55) * (0.82 + 0.3 * fract(extra * 91.7));
    rough = 0.27 + 0.1 * h.a;
  } else if (M(${MAT.wood})) {
    vec2 g = abs(n.y) > 0.7 ? w.zx : vec2(w.x + w.z, w.y);
    float grain = texture(noiseT, g * vec2(1.9, 0.11)).r * 0.65 + texture(noiseT, g * vec2(7.0, 0.3)).g * 0.35;
    col = mix(vec3(0.03, 0.011, 0.004), vec3(0.15, 0.06, 0.022), grain);
    rough = 0.3 + 0.2 * grain;
  } else if (M(${MAT.gold})) {
    col = vec3(1.0, 0.72, 0.3); rough = 0.24 + 0.2 * BIG.b;
  } else if (M(${MAT.velvet})) {
    col = vec3(0.16, 0.008, 0.012) * (0.7 + 0.6 * BIG.r); rough = 0.95;
  } else if (M(${MAT.plaster})) {
    col = vec3(0.42, 0.34, 0.25) * (0.8 + 0.4 * BIG.g); rough = 0.7;
  } else if (M(${MAT.floor})) {
    // black boards, varnished long ago, wet in patches
    float id = floor(w.x / 0.19), f = abs(fract(w.x / 0.19) - 0.5) * 2.0;
    vec4 b = texture(noiseT, vec2(id * 0.137, id * 0.071) + 0.5 / 256.0);
    float grain = texture(noiseT, vec2(w.x * 5.0, w.z * 0.16) + b.xy).r;
    float seam = smoothstep(0.955, 0.985, f) * seen(0.012, px) + smoothstep(0.995, 0.999, abs(fract(w.z / 3.1 + b.z) - 0.5) * 2.0) * seen(0.012, px);
    float wet = smoothstep(0.38, 0.62, texture(noiseT, w.xz * 0.055).b);
    col = mix(vec3(0.022, 0.018, 0.016), vec3(0.055, 0.042, 0.034), grain * 0.7 + b.a * 0.3) * mix(1.0, 0.45, wet);
    vec2 r1 = texture(noiseT, w.xz * 0.16).rg * 2.0 - 1.0;
    n = vec3(0.0, 1.0, 0.0);
    n.xz += mix((b.xy - 0.5) * 0.01 + (vec2(grain, 0.5) - 0.5) * 0.008, r1 * 0.0035, wet);
    n = normalize(n);
    rough = mix(0.16 + 0.12 * grain, 0.04, wet);
    col *= 1.0 - 0.85 * sat(seam);
    rough = mix(rough, 0.8, sat(seam));
    if (u.prop.w > 0.5) { // a ring of brass around the single coil
      float d = length(w.xz), k = smoothstep(0.012 + px, 0.012, min(abs(d - 3.46), abs(d - 3.54)));
      float a = atan(w.z, w.x) / (2.0 * PI) * 48.0, ray = abs(fract(a) - 0.5) * 2.0 * d * PI / 48.0;
      k = max(k, smoothstep(0.012 + px, 0.012, ray) * step(3.46, d) * step(d, 3.54));
      if (k > 0.5) { mat = float(${MAT.brass}); col = vec3(0.85, 0.62, 0.28); rough = 0.2; }
    }
  } else if (M(${MAT.rubber})) {
    col = vec3(0.015); rough = 0.45;
  } else if (M(${MAT.dark})) {
    col = vec3(0.006); rough = 0.8;
  }
}
`;

const BAKED = /* glsl */ `
bool baked(float mat, float z) { return z > 5.6 && (mat > 7.5 && mat < 10.5); }
`;

const GEOM_FS = COMMON + BAKED + /* glsl */ `
in vec3 wp;
in vec3 lp;
in vec3 wn;
flat in float vMat;
in float extra;
uniform float uMirror;
layout(location = 0) out vec4 g0; // colour (square root), material
layout(location = 1) out vec4 g1; // normal, roughness
${MATERIAL}
void main() {
  if (uMirror > 0.5 && wp.y < 0.0) discard;
  vec3 n = normalize(wn), col;
  float rough, mat = vMat;
  float px = length(fwidth(wp));
  material(wp, lp, extra, px, mat, n, col, rough);
  // corners that are smaller than a pixel glitter: widen their highlight instead
  vec3 dn = fwidth(n);
  rough = sqrt(sqrt(min(1.0, pow(rough, 4.0) + min(0.35 * dot(dn, dn), 0.2))));
  g0 = vec4(sqrt(col), mat / 255.0);
  g1 = vec4(n, rough);
  if (M(${MAT.lamp})) g0.rgb = vec3(extra);
  else if (baked(mat, wp.z)) g1.w = extra; // these know their roughness, so the baked light takes its place
}
`;

// --- light -------------------------------------------------------------------------------------

// How light meets a surface; shared by the light pass and the environment map.
const BRDF = /* glsl */ `
bool metal(float mat) { return mat > 0.5 && mat < 3.5 || mat > 4.5 && mat < 6.5 || mat > 7.5 && mat < 8.5; }
float ggx(float nh, float nl, float nv, float a) {
  float a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0, k = a * 0.5;
  return a2 / (PI * d * d) * 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
}
// Karis' fit of the environment term
vec3 envTerm(vec3 f0, float rough, float nv) {
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a + r.zw;
  return f0 * ab.x + ab.y;
}
/** The footlights of the organ: a row of lamps on its sill, each as bright as its band. */
vec4 footlight(vec3 p) { vec3 l = vec3(0.0, 1.72 - p.y, -7.0 - p.z); float d = length(l) + 0.12; return vec4(l / d, 1.0 / d); }
`;

// The hall seen from between the coils, for reflections: r = lit by its lamps, g = by lightning.
const ENV_VS = /* glsl */ `
layout(location = 0) in vec4 aPos;
layout(location = 1) in vec4 aNrm;
uniform vec3 uOffset, uS, uT, uF;
out vec3 wp;
out vec3 lp;
out vec3 wn;
flat out float vMat;
out float extra;
void main() {
  lp = aPos.xyz; wp = aPos.xyz + uOffset; wn = aNrm.xyz; vMat = aPos.w; extra = aNrm.w;
  vec3 p = wp - vec3(0.0, 2.4, 0.0);
  float z = dot(p, uF);
  gl_Position = vec4(dot(p, uS), dot(p, uT), (z * 48.1 - 9.6) / 47.9, z);
}
`;
const ENV_FS = COMMON + /* glsl */ `
in vec3 wp;
in vec3 lp;
in vec3 wn;
flat in float vMat;
in float extra;
out vec4 fragColor;
${MATERIAL}
${BRDF}
void main() {
  vec3 n = normalize(wn), col;
  float rough, mat = vMat;
  material(wp, lp, extra, 0.2, mat, n, col, rough);
  float y = dot(col, vec3(0.35, 0.5, 0.15)) * (metal(mat) ? 0.45 : 1.0);
  vec3 l = vec3(0.0, 3.6, 0.0) - wp;
  float arc = y * max(dot(n, normalize(l)), 0.0) * 1.0 / (dot(l, l) + 1.0) + 0.002 * y;
  float lamp = M(${MAT.lamp}) ? 26.0 : y * extra * float(${BAKE_RANGE}) * 0.3;
  if (wp.z < -6.0) { vec4 f = footlight(wp); lamp = y * max(dot(n, f.xyz), 0.0) * f.w * 1.6; }
  fragColor = vec4(lamp, arc, 0.0, 1.0);
}
`;

const SHADOW = /* glsl */ `
// Soft shadows of the round things on the stage. l: from the point to the light, not normalised.
// COLS and DISCS say how many of them count: the tall ones of the coils come first.
float shadow(vec3 p, vec3 l, float size) {
  float s = 1.0, a = dot(l.xz, l.xz) + 1e-5, len = length(l);
  for (int i = 0; i < COLS; i++) {
    vec4 c = u.column[i];
    if (c.z <= 0.0) continue;
    vec2 o = c.xy - p.xz;
    float t = clamp(dot(o, l.xz) / a, 0.0, 1.0);
    float d = length(o - l.xz * t), y = p.y + l.y * t;
    float pen = 0.015 + size * t / max(1.0 - t, 0.15);
    float k = smoothstep(pen, -pen, d - c.z) * smoothstep(pen, -pen, y - c.w);
    s *= 1.0 - k * smoothstep(0.15, 0.5, t * len) * smoothstep(1.0, 0.93, t);
  }
  for (int i = 0; i < DISCS; i++) {
    vec4 c = u.disc[i];
    if (c.w <= 0.0) continue;
    float t = (c.y - p.y) / (abs(l.y) < 1e-4 ? 1e-4 : l.y);
    if (t <= 0.0 || t >= 1.0) continue;
    float pen = 0.03 + size * t / max(1.0 - t, 0.15);
    s *= 1.0 - smoothstep(pen, -pen, length(p.xz + l.xz * t - c.xz) - c.w) * smoothstep(0.15, 0.4, t * len);
  }
  return s;
}
// Two spotlights over the organ, aimed at the coils from behind: they draw the outlines.
const vec3 SPOT = vec3(5.2, 9.5, -5.6);
vec4 spot(vec3 p, float s) { // direction to the light, strength
  vec3 at = vec3(SPOT.x * s, SPOT.yz), l = at - p;
  float d = length(l);
  l /= d;
  vec3 ax = normalize(at - vec3(u.prop.x > 50.0 ? 0.0 : u.prop.x * s, 1.9, u.prop.y));
  return vec4(l, smoothstep(0.955, 0.992, dot(l, ax)) * smoothstep(0.4, 3.0, d) * 40.0 / (d * d));
}
`;

// What stands in the way of the light, at half size: r = ambient occlusion within half a metre,
// g, b = the shadows of the two strongest arcs, a = those of the spots.
const OCC_FS = FS_IO + COMMON + '#define COLS 8\n#define DISCS 3\n' + SHADOW + /* glsl */ `
uniform sampler2D depthT;
uniform sampler2D g1T;
vec3 at(vec2 uv) { return viewRay(plane(uv)) * linearZ(textureLod(depthT, uv, 0.0).r); }
void main() {
  float d = textureLod(depthT, vUv, 0.0).r, z = linearZ(d);
  if (d >= 1.0) { fragColor = vec4(1.0); return; }
  vec3 p = viewRay(plane(vUv)) * z, n = textureLod(g1T, vUv, 0.0).xyz;
  float r = min(0.55 * u.cam.w / z * 0.5, 0.16);
  float a = ign(gl_FragCoord.xy) * 6.2832, o = 0.0;
  for (int i = 0; i < 7; i++) {
    float s = (float(i) + 0.5) / 7.0;
    vec2 q = vec2(cos(a), sin(a)) * r * s;
    a += 2.39996;
    vec3 v = at(vUv + q * vec2(1.0 / u.res.z, 1.0)) - p;
    float d2 = dot(v, v);
    o += max(dot(v, n) - 0.003 * z, 0.0) / (d2 + 0.02) * smoothstep(0.5, 0.1, d2);
  }
  p += u.cam.xyz;
  vec4 c = vec4(max(0.0, 1.0 - o * 0.34), 1.0, 1.0, 1.0);
  vec3 l = u.lp[0].xyz - p;
  if (u.lp[0].w > 0.05 && dot(n, l) > -0.4 * length(l)) c.g = shadow(p, l, 0.12);
  l = u.lp[1].xyz - p;
  if (u.lp[1].w > 0.05 && dot(n, l) > -0.4 * length(l)) c.b = shadow(p, l, 0.12);
  if (u.lens.w > 0.01) {
    vec4 s0 = spot(p, -1.0), s1 = spot(p, 1.0), s = s0.w > s1.w ? s0 : s1;
    if (s.w > 0.001) c.a = shadow(p, s.xyz * 12.0, 0.01);
  }
  fragColor = c;
}
`;

// Haze: what the light of the arcs and of the spots leaves in the air on its way to the camera.
const HAZE_FS = FS_IO + COMMON + '#define COLS 2\n#define DISCS 2\n' + SHADOW + /* glsl */ `
uniform sampler2D depthT;
uniform sampler2D noiseT;
void main() {
  vec3 ro = u.cam.xyz, ray = viewRay(plane(vUv));
  float rl = length(ray);
  vec3 rd = ray / rl;
  float t = min(linearZ(textureLod(depthT, vUv, 0.0).r) * rl, 26.0);
  const int N = 7;
  float j = ign(gl_FragCoord.xy), dt = t / float(N);
  vec2 w = vec2(0.0), v = vec2(0.0);
  float beam = 0.0, dens = 0.0;
  for (int i = 0; i < N; i++) {
    float s = (float(i) + j) * dt;
    vec3 p = ro + rd * s;
    float d = texture(noiseT, p.xz * 0.06 + vec2(p.y * 0.07, -p.y * 0.05) + u.jit.w * vec2(0.005, 0.003)).r;
    d = 0.35 + 2.2 * d * d;
    dens += d;
    vec3 l0 = u.lp[0].xyz - p, l1 = u.lp[1].xyz - p;
    vec2 g = 1.0 / (vec2(dot(l0, l0), dot(l1, l1)) + 0.3);
    w += g;
    v += g * d * vec2(shadow(p, l0, 0.05), shadow(p, l1, 0.05));
    if (u.lens.w > 0.01) for (float q = -1.0; q < 2.0; q += 2.0) {
      vec4 sp = spot(p, q);
      if (sp.w > 0.001) beam += sp.w * d * shadow(p, sp.xyz * 12.0, 0.01);
    }
  }
  dens /= float(N);
  // the light of a point on the whole way, in closed form; the steps above only shade it
  vec3 c = vec3(0.0);
  float s = 0.0;
  for (int i = 0; i < ${LIGHTS}; i++) {
    float pw = u.lp[i].w;
    if (pw < 0.004) continue;
    vec3 l = u.lp[i].xyz - ro;
    float b = dot(l, rd), h = sqrt(max(dot(l, l) - b * b, 0.0) + 0.06);
    s += pw * (atan((t - b) / h) + atan(b / h)) / h * (i == 0 ? v.x / w.x : i == 1 ? v.y / w.y : dens);
  }
  c += mix(u.colA.rgb, vec3(1.0), 0.06) * s * 0.0028;
  c += mix(u.colB.rgb, vec3(1.0), 0.55) * beam * dt * 0.0016 * u.lens.w;
  fragColor = vec4(c * u.aux.z, 1.0);
}
`;

const LIGHT_FS = FS_IO + COMMON + BAKED + BRDF + '#define COLS 0\n#define DISCS 0\n' + SHADOW + /* glsl */ `
uniform sampler2D g0T;
uniform sampler2D g1T;
uniform sampler2D depthT;
uniform sampler2D occT;
uniform sampler2D hazeT;
uniform sampler2D reflT;
uniform samplerCube envT;
uniform float uMirror;

/** The hall in a mirror: the box of the hall corrects for where the mirror stands. */
vec3 hallLight(vec3 p, vec3 r, float rough) {
  vec3 t = max((vec3(10.3, 12.5, 18.5) - p) / r, (vec3(-10.3, -1.0, -8.0) - p) / r);
  vec3 d = p + r * min(t.x, min(t.y, t.z)) - vec3(0.0, 2.4, 0.0);
  vec2 e = textureLod(envT, d, rough * 6.5).rg;
  return e.r * u.colB.rgb * u.mood.z + e.g * mix(u.colA.rgb, vec3(1.0), 0.2) * u.mood.w;
}

/**
 * What a photographer hangs around polished metal: two long soft boxes over the stage and a low
 * glow from the stalls. Only mirrors see them.
 */
vec3 studio(vec3 r, float rough) {
  float s = 0.06 + rough * 0.5;
  float box = 0.0;
  for (float q = -1.0; q < 2.0; q += 2.0) {
    vec3 d = normalize(vec3(0.62 * q, 0.72, 0.3));
    vec3 x = normalize(vec3(0.25, 0.1 * q, -1.0));
    x = normalize(x - d * dot(x, d));
    vec3 y = cross(d, x);
    float z = dot(r, d);
    if (z <= 0.0) continue;
    vec2 k = abs(vec2(dot(r, x), dot(r, y)) / z);
    box += smoothstep(0.95 + s, 0.95 - s, k.x) * smoothstep(0.15 + s, 0.15 - s, k.y);
  }
  float low = smoothstep(-0.25, 0.25, r.y) * smoothstep(0.75, 0.2, r.y) * smoothstep(-0.2, 0.9, r.z);
  vec3 cold = mix(u.colA.rgb, vec3(1.0), 0.55);
  return cold * box * (0.5 + 0.2 * u.mood.w) / (1.0 + rough * 2.0) + mix(cold, u.colB.rgb, 0.5) * low * 0.1;
}

vec3 arcLight(float power) { return mix(u.colA.rgb, vec3(1.0), 0.1 + 0.3 * sat(power * 0.15)); }

vec3 shade(vec3 p, vec3 v, vec3 n, vec3 col, float rough, float mat, float extra, vec4 occ) {
  float ao = occ.r;
  if (mat > float(${MAT.lamp}) - 0.5 && mat < float(${MAT.lamp}) + 0.5)
    return mix(u.colB.rgb, vec3(1.0), 0.35) * (7.0 + 22.0 * bar(col.r * 31.0)) * u.mood.z;
  bool met = metal(mat), cloth = mat > 8.5 && mat < 9.5;
  vec3 f0 = met ? col : vec3(0.04), alb = met ? vec3(0.0) : col;
  float a = max(rough * rough, 0.002), nv = max(dot(n, v), 1e-3);
  // (the floor has its own mirror; pipes, wood and gold leaf are too rough to show a bolt's course)
  bool glossy = rough < 0.3 && uMirror < 0.5 && mat < 5.5;
  vec3 r = reflect(-v, n), c = vec3(0.0);
  vec3 fr = f0 + (1.0 - f0) * p5(1.0 - nv) * (1.0 - rough);

  for (int i = 0; i < ${LIGHTS}; i++) {
    float w = u.lp[i].w;
    vec3 l = u.lp[i].xyz - p;
    float d2 = dot(l, l) + 0.06;
    float s = i == 0 ? occ.g : i == 1 ? occ.b : 1.0;
    l /= sqrt(d2);
    float nl = cloth ? sat(dot(n, l) * 0.6 + 0.4) : max(dot(n, l), 0.0);
    vec3 e = alb / PI;
    if (!glossy && i < 2 && mat != float(${MAT.floor})) { vec3 h = normalize(l + v); e += (f0 + (1.0 - f0) * p5(1.0 - max(dot(h, v), 0.0))) * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.05)); }
    c += e * s * nl * w / d2 * 5.0 * arcLight(w);
  }
  if (glossy) {
    // polished: the bolts themselves, piece by piece, where the mirrored ray passes them
    vec3 s = vec3(0.0);
    for (int i = 0; i < ${MIRROR_SEGS}; i++) {
      if (u.segA[i].w <= 0.0) break;
      vec3 A = u.segA[i].xyz - p, ab = u.segB[i].xyz - u.segA[i].xyz;
      float rb = dot(r, ab), ra = dot(r, A), bb = dot(ab, ab);
      float k = clamp((rb * ra - dot(ab, A)) / max(bb - rb * rb, 1e-5), 0.0, 1.0);
      vec3 q = A + ab * k;
      float t = dot(r, q);
      if (t < 0.01) continue;
      float g = length(q - r * t) / t, sg = a * 0.75 + u.segB[i].w / t + 0.0025;
      float e = u.segA[i].w / (max(t, 0.05) * sg) * exp(-g * g / (sg * sg));
      s += e * mix(u.colA.rgb, vec3(1.0), sat(e * 0.12));
    }
    c += min(s * 0.3, vec3(40.0)) * fr;
  }
  // the spots
  vec4 sp = spot(p, -1.0), sq = spot(p, 1.0);
  if (sq.w > sp.w) sp = sq;
  if (sp.w * u.lens.w > 0.001) {
    float nl = max(dot(n, sp.xyz), 0.0);
    vec3 h = normalize(sp.xyz + v);
    vec3 e = alb / PI + (f0 + (1.0 - f0) * p5(1.0 - max(dot(h, v), 0.0))) * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.03));
    c += e * nl * sp.w * occ.a * mix(u.colB.rgb, vec3(1.0), 0.55) * u.lens.w;
  }
  // the lamps
  if (p.z < -3.5) {
    vec4 f = footlight(p);
    f.w *= smoothstep(-3.5, -6.0, p.z);
    float nl = max(dot(n, f.xyz), 0.0), b = pipeBar(p.x);
    vec3 h = normalize(f.xyz + v);
    vec3 e = alb / PI + f0 * ggx(max(dot(n, h), 0.0), nl, nv, max(a, 0.12)) + f0 * 0.16;
    c += e * nl * f.w * (0.16 + 3.4 * b * b) * u.colB.rgb * u.mood.z;
  }
  c += (alb / PI + f0 * 0.1) * extra * float(${BAKE_RANGE}) * 0.75 * u.colB.rgb * u.mood.z;
  // what the hall sends back
  float open = mix(ao, 1.0, 0.5 * ao);
  if (mat < float(${MAT.floor}) - 0.5 || mat > float(${MAT.floor}) + 0.5) c += envTerm(f0, rough, nv) * (hallLight(p, r, mat == float(${MAT.winding}) ? 0.8 : rough) + (rough < 0.3 && mat < 5.5 ? studio(r, rough) : vec3(0.0))) * open;
  if (!met) c += col * hallLight(p, n, 1.0) * (ao + (cloth ? 6.0 * pow(1.0 - nv, 3.0) : 0.0));
  return c * (0.35 + 0.65 * ao);
}

void main() {
  vec2 q = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 ray = viewRay(q), ro = u.cam.xyz;
  if (uMirror > 0.5) { ray.y = -ray.y; ro.y = -ro.y; }
  float d = textureLod(depthT, vUv, 0.0).r;
  vec3 c = vec3(0.0);
  float z = linearZ(d);
  if (d < 1.0) {
    vec4 g0 = textureLod(g0T, vUv, 0.0), g1 = textureLod(g1T, vUv, 0.0);
    float mat = floor(g0.a * 255.0 + 0.5);
    vec3 p = ro + ray * z, v = -normalize(ray), n = normalize(g1.xyz);
    float extra = 0.0, rough = g1.w;
    if (baked(mat, p.z)) { extra = g1.w; rough = mat < 8.5 ? 0.32 : mat < 9.5 ? 0.95 : 0.7; }
    vec4 occ = uMirror > 0.5 ? vec4(1.0) : textureLod(occT, vUv, 0.0);
    bool lamp = mat > float(${MAT.lamp}) - 0.5 && mat < float(${MAT.lamp}) + 0.5;
    c = shade(p, v, n, lamp ? g0.rgb : g0.rgb * g0.rgb, rough, mat, extra, occ);
    if (mat > float(${MAT.floor}) - 0.5 && mat < float(${MAT.floor}) + 0.5) {
      // the reflection was drawn for a flat floor; its ripples shift and blur it
      float nv = max(dot(n, v), 1e-3);
      vec2 o = vec2(dot(n, u.camR.xyz), -dot(n, u.camU.xyz) + dot(vec3(0.0, 1.0, 0.0), u.camU.xyz)) * vec2(0.5 / u.res.z, 0.8) * u.cam.w;
      float lod = rough * 9.0;
      vec3 m = textureLod(reflT, vUv + o, lod).rgb;
      c += m * envTerm(vec3(0.04), rough, nv) * 1.15 * occ.r;
    }
  }
  if (uMirror < 0.5) {
    // (its noise is another one next frame: the antialiasing averages it)
    vec2 o = vec2(ign(gl_FragCoord.xy + 17.0), ign(gl_FragCoord.yx + 43.0)) - 0.5;
    c += textureLod(hazeT, vUv + o * 2.0 / vec2(textureSize(hazeT, 0)), 0.0).rgb;
    if (u.prop.z > 0.5) {
      // the glass of the plasma globe
      vec3 o = ro - vec3(0.0, 1.75, 0.0), rd = normalize(ray);
      float b = dot(o, rd), h = b * b - dot(o, o) + 1.0;
      if (h > 0.0) {
        vec3 n = o + rd * (-b - sqrt(h)), back = -(o + rd * (-b + sqrt(h)));
        float f = 0.04 + 0.96 * p5(1.0 - abs(dot(n, rd)));
        vec3 p = n + vec3(0.0, 1.75, 0.0);
        c = c * (1.0 - f) + hallLight(p, reflect(rd, n), 0.03) * f * 1.6 + hallLight(p, reflect(rd, back), 0.05) * f * 0.35;
        c += u.colA.rgb * pow(1.0 - abs(dot(n, rd)), 3.0) * (0.04 + 0.3 * u.mood.y + 0.2 * u.mood.x);
      }
    }
  }
  fragColor = vec4(min(c, vec3(120.0)), z);
}
`;

// --- temporal antialiasing -----------------------------------------------------------------------

// Every frame looks past the hall half a pixel further; the history adds them up to a picture that
// is sharper than any of them. It is held within the range of the pixel's present neighbours.
const TAA_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D litT; // light, depth
uniform sampler2D histT;
vec3 pack(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 unpack(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 0.004); }
vec3 ycc(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), 0.5 * (c.r - c.b), dot(c, vec3(-0.25, 0.5, -0.25))); }
vec3 rgb(vec3 c) { float t = c.x - c.z; return vec3(t + c.y, c.x + c.z, t - c.y); }
void main() {
  vec2 at = (vUv + u.jit.xy * vec2(0.5, -0.5)) * u.rres.xy; // where this point was drawn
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
  float coc = min(u.lens.y * abs(1.0 - u.lens.x / zn), 0.045);
  vec3 p = u.cam.xyz + viewRay(plane(vUv)) * zn - u.old.xyz;
  float z = dot(p, u.oldF.xyz);
  vec2 q = vec2(dot(p, u.oldR.xyz) / u.res.z, -dot(p, u.oldU.xyz)) * u.old.w / z;
  vec2 uv = q * 0.5 + 0.5;
  if (u.jit.z < 0.5 || z < NEAR || any(greaterThan(abs(q), vec2(1.0)))) { fragColor = vec4(unpack(rgb(cur)), coc); return; }
  // Catmull-Rom in five reads: a moving picture stays sharp
  vec2 size = vec2(textureSize(histT, 0)), s = uv * size, tc = floor(s - 0.5) + 0.5, f = s - tc;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f), w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f);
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
  float blend = mix(0.03, 0.11, best);
  fragColor = vec4(unpack(rgb(mix(old, cur, blend))), coc);
}
`;

// Depth of field, from a copy at half size: a disc of 16 points, as large as the blur of what it
// meets (the blur is in the alpha of the picture).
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
  fragColor = vec4(c / w, smoothstep(0.0025, 0.007, own));
}
`;

// --- arcs --------------------------------------------------------------------------------------

// One instanced quad per segment: a (xyz, width), b (xyz, width), (energy a, energy b, space, heat),
// (turbulence, -, -, -). space 0: world, 1: the glass of the lens (x * aspect, y, up).
const ARC_VS = COMMON + /* glsl */ `
layout(location = 0) in vec4 s0;
layout(location = 1) in vec4 s1;
layout(location = 2) in vec4 s2;
layout(location = 3) in vec4 s3;
uniform float uMirror;
out vec2 lc;
out vec2 k;
out vec2 e;
out vec2 hd; // heat, depth

const vec2 CS[6] = vec2[6](vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0), vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0));

vec3 turb(vec3 p, float a) {
  float t = u.aux.y;
  return p + a * vec3(sin(p.y * 5.1 + t * 7.0) + 0.6 * sin(p.x * 11.0 - t * 11.0 + p.z * 3.0),
                      sin(p.x * 4.3 - t * 6.0) + 0.6 * sin(p.z * 9.0 + t * 9.0 + p.y * 4.0),
                      sin(p.x * 6.2 + t * 8.0 + p.y * 5.0));
}

void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  lc = vec2(0.0); k = vec2(1.0); e = vec2(0.0); hd = vec2(0.0);
  vec2 a, b;
  float sa = s0.w, sb = s1.w, za = 0.0, zb = 0.0, foc = u.cam.w;
  if (s2.z > 0.5) {
    if (uMirror > 0.5) return;
    a = s0.xy; b = s1.xy;
  } else {
    vec3 pa = turb(s0.xyz, s3.x), pb = turb(s1.xyz, s3.x);
    if (uMirror > 0.5) { pa.y = -pa.y; pb.y = -pb.y; }
    pa -= u.cam.xyz; pb -= u.cam.xyz;
    za = dot(pa, u.camF.xyz); zb = dot(pb, u.camF.xyz);
    if (za < NEAR && zb < NEAR) return;
    if (za < NEAR) { pa = mix(pa, pb, (NEAR - za) / (zb - za)); za = NEAR; }
    if (zb < NEAR) { pb = mix(pb, pa, (NEAR - zb) / (za - zb)); zb = NEAR; }
    a = vec2(dot(pa, u.camR.xyz), dot(pa, u.camU.xyz)) * foc / za;
    b = vec2(dot(pb, u.camR.xyz), dot(pb, u.camU.xyz)) * foc / zb;
    sa *= foc / za; sb *= foc / zb;
  }
  float sig = 0.5 * (sa + sb);
  float px = (uMirror > 0.5 ? 2.4 : 1.05) / u.res.y;
  float thin = min(1.0, sig / px);   // below a pixel: keep the width, lose the light
  sig = clamp(sig, px, s2.z > 0.5 ? 0.02 : 0.0085);
  // out of focus: the same light over a wider line
  float coc = s2.z > 0.5 || uMirror > 0.5 ? 0.0 : min(u.lens.y * abs(1.0 - u.lens.x / mix(za, zb, 0.5)), 0.03) * 0.45;
  float wide = sqrt(sig * sig + coc * coc);
  thin *= sig / wide;
  sig = wide;
  vec2 d = b - a;
  float L = length(d);
  vec2 dir = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.2;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = a + dir * along + nrm * across;
  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  lc = vec2(along, across) / sig;
  k = vec2(L / sig, 0.0);
  e = s2.xy * mix(0.3, 1.0, thin) * (thin < 1.0 ? sqrt(thin) : 1.0);
  hd = vec2(s2.w, mix(za, zb, c.x));
}
`;

const ARC_FS = /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
in vec2 lc;
in vec2 k;
in vec2 e;
in vec2 hd;
out vec4 fragColor;
uniform sampler2D depthT;
uniform vec3 uDepth; // 1 / target size, 1 with a depth test

float erf(float x) { // Abramowitz-Stegun 7.1.26
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}
// The Gaussian spot integrated along the segment, so joints neither gap nor glow.
float line(vec2 p, float L) { return exp(-0.5 * p.y * p.y) * 0.5 * (erf(p.x * 0.70711) - erf((p.x - L) * 0.70711)); }

void main() {
  float I = line(lc, k.x);
  I *= mix(e.x, e.y, clamp(lc.x / max(k.x, 1e-3), 0.0, 1.0));
  if (uDepth.z > 0.5 && hd.y > 0.0) {
    float d = textureLod(depthT, gl_FragCoord.xy * uDepth.xy, 0.0).r;
    float z = 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR));
    I *= smoothstep(-0.3, -0.1, z - hd.y);
  }
  fragColor = vec4(I, I * hd.x, 0.0, 1.0);
}
`;

const ARC_COLOUR = /* glsl */ `
// The colour of an arc: the gas at the edges, white where it is hot; cooling metal when heat > 0.
vec3 arcColour(vec2 a) {
  float h = clamp(a.y / max(a.x, 1e-4), 0.0, 1.0), x = a.x;
  vec3 gas = u.colA.rgb * x * 1.25 + mix(u.colA.rgb, vec3(1.0), 0.85) * x * x * smoothstep(0.2, 1.6, x) * 1.5;
  vec3 ember = vec3(1.0, 0.3, 0.06) * x + vec3(1.0, 0.75, 0.4) * x * x * 0.6;
  return mix(gas, ember, h);
}
`;

// The mirrored arcs on top of the mirrored hall.
const REFL_FS = FS_IO + COMMON + ARC_COLOUR + /* glsl */ `
uniform sampler2D litT;
uniform sampler2D arcT;
void main() {
  fragColor = vec4(textureLod(litT, vUv, 0.0).rgb + arcColour(min(textureLod(arcT, vUv, 0.0).rg, vec2(9.0))), 1.0);
}
`;

// The afterglow of the arcs: r = light, g = heat. Hot air rises and swirls.
const GLOW_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D arcT;
uniform sampler2D prevT;
uniform sampler2D noiseT;
void main() {
  vec2 px = 0.5 / vec2(textureSize(arcT, 0));
  vec2 a = 0.25 * (textureLod(arcT, vUv + px * vec2(-1.0, -1.0), 0.0).rg + textureLod(arcT, vUv + px * vec2(1.0, -1.0), 0.0).rg
                 + textureLod(arcT, vUv + px * vec2(-1.0, 1.0), 0.0).rg + textureLod(arcT, vUv + px, 0.0).rg);
  vec2 n = texture(noiseT, vUv * vec2(0.9 * u.res.z, 0.9) + vec2(0.0, u.jit.w * 0.05)).rg - 0.5;
  vec2 o = vUv + (vec2(0.0, 1.0) + n * vec2(2.6, 1.4)) * u.aux.w;
  vec2 p = (textureLod(prevT, o + px * vec2(-2.4, -2.6), 0.0).rg + textureLod(prevT, o + px * vec2(1.8, -3.2), 0.0).rg
          + textureLod(prevT, o + px * vec2(-1.8, 3.2), 0.0).rg + textureLod(prevT, o + px * vec2(2.4, 2.6), 0.0).rg) * 0.25 * u.aux.x;
  fragColor = vec4(max(min(a, vec2(8.0)), p - 0.0005), 0.0, 1.0);
}
`;

// --- bloom, flare, final -----------------------------------------------------------------------

const FIRST_FS = FS_IO + COMMON + ARC_COLOUR + /* glsl */ `
uniform sampler2D hallT;
uniform sampler2D arcT;
void main() {
  vec2 px = 1.0 / vec2(textureSize(arcT, 0));
  vec2 a = 0.25 * (textureLod(arcT, vUv + px * vec2(-1.0, -1.0), 0.0).rg + textureLod(arcT, vUv + px * vec2(1.0, -1.0), 0.0).rg
                 + textureLod(arcT, vUv + px * vec2(-1.0, 1.0), 0.0).rg + textureLod(arcT, vUv + px, 0.0).rg);
  vec3 s = textureLod(hallT, vUv, 0.0).rgb;
  fragColor = vec4(arcColour(min(a, vec2(6.0))) + min(max(s - 0.4, 0.0) * 0.8, vec3(30.0)), 1.0);
}
`;

const DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv, 0.0).rgb * 4.0;
  c += textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(src, vUv + px * vec2(1.0, -1.0), 0.0).rgb;
  c += textureLod(src, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(src, vUv + px, 0.0).rgb;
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
            + textureLod(lower, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(lower, vUv + px, 0.0).rgb);
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb + c / 12.0 * 0.85, 1.0);
}
`;

// The flare of an anamorphic lens: light drawn out sideways, in two passes.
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
    c += (uStep < 2.0 ? max(s - 1.2, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;

// Everything that is soft, in one picture: bloom, flare and afterglow.
const VEIL_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D glowT;
uniform sampler2D bloomT;
uniform sampler2D flareT;
void main() {
  vec2 g = min(textureLod(glowT, vUv, 0.0).rg, vec2(0.9));
  vec3 c = mix(u.colA.rgb * (0.5 + g.x), vec3(1.0, 0.35, 0.1), g.y / max(g.x, 1e-3)) * g.x * u.fx.z;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w;
  c += textureLod(flareT, vUv, 0.0).rgb * mix(u.colA.rgb, vec3(0.6), 0.2) * u.lens.z;
  fragColor = vec4(c, 1.0);
}
`;

const FINAL_FS = FS_IO + COMMON + ARC_COLOUR + /* glsl */ `
uniform sampler2D hallT;
uniform sampler2D softT;
uniform sampler2D arcT;
uniform sampler2D veilT;

/** The film: Hejl and Burgess-Dawson's curve, display gamma included. */
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q * vec2(min(u.res.z, 1.8), 1.0), q * vec2(min(u.res.z, 1.8), 1.0));
  // a little lateral colour at the edges of the lens
  vec2 ca = q * r2 * 0.002;
  vec3 c = textureLod(hallT, vUv, 0.0).rgb;
  if (r2 > 0.09) { c.r = textureLod(hallT, vUv + ca, 0.0).r; c.b = textureLod(hallT, vUv - ca, 0.0).b; }
  if (u.lens.y > 0.0) { vec4 s = textureLod(softT, vUv, 0.0); c = mix(c, s.rgb, s.a); }
  c += arcColour(textureLod(arcT, vUv, 0.0).rg) * 1.5;
  c += textureLod(veilT, vUv, 0.0).rgb;
  c *= u.colA.w * (1.0 - 0.55 * smoothstep(0.12, 1.0, r2));
  c += mix(u.colA.rgb, vec3(1.0), 0.5) * u.fx.x;
  c = film(c);
  vec2 g = vUv * u.res.xy + fract(u.jit.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.y * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c * u.fx.w, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Small vector and random helpers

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
const dirRnd = (): V3 => norm([rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)]);

/** Smooth 1D value noise, -1..1. */
function noise1(x: number, seed: number): number {
  const h = (n: number) => { const s = Math.sin((n + seed * 57.3) * 127.1) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
  const i = Math.floor(x), f = x - i, w = f * f * (3 - 2 * f);
  return h(i) + (h(i + 1) - h(i)) * w;
}

/** The radical inverse of i: well spread jitter. */
function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
}

/** Four channels of tiling noise, each a sum of octaves stretched to the whole range. */
function noisePixels(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4), v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.55) {
      const g = Float32Array.from({ length: cells * cells }, () => Math.random());
      const k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k, y0 = Math.floor(gy), fy = gy - y0, wy = fy * fy * (3 - 2 * fy), r0 = y0 * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k, x0 = Math.floor(gx), fx = gx - x0, wx = fx * fx * (3 - 2 * fx), x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const s = v.slice().sort(), lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = 255 * clamp((v[i] - lo) / (hi - lo));
  }
  return out;
}

/** Rotates a colour around the grey axis. */
function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), k = (1 - cs) / 3, s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    clamp(c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    clamp(c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    clamp(c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Gases: the colour of the discharge, and of the lamps that answer it (linear light)

interface Gas { name: string; arc: V3; lamp: V3 }
const GASES: Gas[] = [
  { name: 'nitrogen', arc: [0.22, 0.24, 1], lamp: [1, 0.46, 0.13] },
  { name: 'argon', arc: [0.6, 0.16, 1], lamp: [1, 0.5, 0.18] },
  { name: 'xenon', arc: [0.1, 0.5, 1], lamp: [1, 0.36, 0.12] },
  { name: 'neon', arc: [1, 0.2, 0.06], lamp: [0.95, 0.62, 0.34] },
  { name: 'mercury', arc: [0.08, 0.9, 0.62], lamp: [1, 0.44, 0.18] },
];

// ---------------------------------------------------------------------------------------------
// Arcs

/** A segment of an arc: both ends (position, width), their energy, and when growth reaches them. */
interface Seg { a: V3; b: V3; wa: number; wb: number; ea: number; eb: number; ta: number; tb: number }

/** A jagged path from a to b: midpoint displacement in 3D, 2^levels + 1 points. */
function bolt(a: V3, b: V3, rough: number, levels: number): V3[] {
  let pts: V3[] = [a, b];
  let amp = len(sub(b, a)) * rough;
  for (let l = 0; l < levels; l++) {
    const out: V3[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const d = norm(sub(pts[i], pts[i - 1]));
      const n = norm(cross(d, dirRnd()));
      out.push(mad(mix3(pts[i - 1], pts[i], rnd(0.38, 0.62)), n, amp * rnd(0.2, 1)), pts[i]);
    }
    pts = out;
    amp *= 0.55;
  }
  return pts;
}

/** Adds a path and its forks to segs. t0..t1: when the growing arc passes along it. */
function branchOut(segs: Seg[], pts: V3[], width: number, energy: number, t0: number, t1: number, forks: number, depth: number, free: boolean) {
  const n = pts.length - 1;
  // a free end thins out and fades; an end that hits something stays bright
  const taper = (s: number) => (free ? 1 - 0.85 * s : 1);
  for (let i = 0; i < n; i++) {
    const s = i / n, q = (i + 1) / n;
    segs.push({
      a: pts[i], b: pts[i + 1], wa: width * taper(s), wb: width * taper(q),
      ea: energy * taper(s), eb: energy * (q === 1 && free ? 0 : taper(q)), ta: lerp(t0, t1, s), tb: lerp(t0, t1, q),
    });
  }
  if (depth <= 0) return;
  const total = len(sub(pts[n], pts[0]));
  for (let f = 0; f < forks; f++) {
    const i = 1 + Math.floor(rnd(0.08, 0.85) * (n - 1));
    const s = i / n;
    const along = norm(sub(pts[Math.min(n, i + 3)], pts[Math.max(0, i - 3)]));
    const dir = norm(mad(along, dirRnd(), rnd(0.6, 1.1)));
    const l = total * (1 - s * 0.6) * rnd(0.16, 0.42);
    const twig = bolt(pts[i], mad(pts[i], dir, l), 0.16, depth > 1 ? 4 : 3);
    branchOut(segs, twig, width * 0.5, energy * taper(s) * rnd(0.3, 0.55), lerp(t0, t1, s), lerp(t0, t1, s) + (t1 - t0) * 0.5, Math.ceil(forks * 0.4), depth - 1, true);
  }
}

interface Arc {
  segs: Seg[];
  age: number; grow: number; life: number; power: number;
  /** Restrikes: a discharge flickers a few times along the same channel. */
  flicker: number; seed: number;
  rise: number; turb: number;
  /** Where its light comes from, and how much of it the hall gets. */
  light: V3[]; glow: number;
  /** Its course in a few straight pieces, for the reflections in polished metal. */
  course: V3[]; shine: number;
  heat: boolean; screen: boolean;
}

/** Every k-th point of a path, with its end. */
const courseOf = (pts: V3[], k: number): V3[] => pts.filter((_, i) => i % k === 0 || i === pts.length - 1);

interface Spark { p: V3; v: V3; age: number; life: number; e: number }

// ---------------------------------------------------------------------------------------------
// Shots

type ShotName = 'stage' | 'low' | 'front' | 'solo' | 'crown' | 'ladder' | 'rim' | 'impact' | 'globe';
interface View { pos: V3; look: V3; foc: number }
interface Shot {
  name: ShotName;
  /** Also for calm passages. */
  calm: boolean;
  /** Only for calm passages. */
  onlyCalm?: boolean;
  weight: number;
  coils: 0 | 1 | 2;
  /** The earthed sphere at the centre of the stage. */
  sphere: boolean;
  exposure: number;
  /** What is sharp, and how quickly the rest is not (0: everything is sharp). */
  focus: V3; aperture: number;
  /** The spots from behind. */
  spots: number;
  parts: readonly Part[];
  /** Narrow screens step back until this much (metres to the side) fits. */
  width: number;
  /** The camera at s (grows slowly while the shot is held), m = ±1 mirrors the move. */
  view(s: number, m: number): View;
}

const COIL_X = 3.3, COIL_Z = -1.4, TOP = TORUS.y, RING = TORUS.R + TORUS.r;
const STAGE: readonly Part[] = ['floor', 'organ', 'sides'];

const SHOTS: Shot[] = [
  { name: 'stage', calm: true, weight: 3, coils: 2, sphere: true, exposure: 1, focus: [0, 2, 0], aperture: 0, spots: 1, parts: STAGE, width: 4.6,
    view: (s, m) => ({ pos: [m * (1.5 - 1 * s), 1.55 + 0.3 * s, 10 - 2 * s], look: [0, 2.5, -1], foc: 2.75 }) },
  { name: 'low', calm: true, weight: 2, coils: 2, sphere: true, exposure: 1, focus: [0, 1.6, 0], aperture: 0, spots: 1, parts: STAGE, width: 5,
    view: (s, m) => ({ pos: [m * (2.7 - 0.9 * s), 0.34 + 0.12 * s, 5.4 - 0.6 * s], look: [-m * 0.15, 2, -1], foc: 1.75 }) },
  { name: 'front', calm: true, weight: 2, coils: 2, sphere: true, exposure: 1.1, focus: [0, 2.6, -1.4], aperture: 0.017, spots: 0, parts: ['floor', 'auditorium'], width: 5.5,
    view: (s, m) => ({ pos: [m * (1.3 - 0.9 * s), 1.5 + 0.2 * s, -6.9 + 0.5 * s], look: [0, 2.85, 0], foc: 1.75 }) },
  { name: 'solo', calm: false, weight: 2, coils: 1, sphere: false, exposure: 1, focus: [0, 2.7, 0.5], aperture: 0, spots: 1, parts: [...STAGE, 'rods'], width: 2.9,
    view: (s, m) => { const a = m * (0.5 - 0.6 * s); return { pos: [Math.sin(a) * 6.3, 0.75 + 0.5 * s, Math.cos(a) * 6.3], look: [0, 2.45, 0], foc: 1.95 }; } },
  { name: 'crown', calm: false, weight: 1.6, coils: 1, sphere: false, exposure: 1.05, focus: [0, 3.1, 0], aperture: 0, spots: 0.7, parts: ['floor', 'rods'], width: 3.4,
    view: (s, m) => { const a = m * (0.4 + 0.8 * s); return { pos: [Math.sin(a) * 2.2, 9.4 - 0.8 * s, Math.cos(a) * 2.2], look: [0, 2.2, 0], foc: 1.95 }; } },
  { name: 'ladder', calm: false, weight: 1.8, coils: 2, sphere: false, exposure: 1, focus: [0, 2.3, 0], aperture: 0.014, spots: 0.8, parts: [...STAGE, 'ladder'], width: 1.7,
    view: (s, m) => ({ pos: [m * (1.9 - 0.9 * s), 1.1 + 0.25 * s, 5.6 - 0.6 * s], look: [0, 2.25, 0], foc: 2.05 }) },
  { name: 'rim', calm: true, weight: 1.6, coils: 1, sphere: false, exposure: 1, focus: [0.35, 3.1, 0.75], aperture: 0.03, spots: 0.8, parts: [...STAGE, 'rods'], width: 0.9,
    view: (s, m) => { const a = 0.5 + m * (0.35 - 0.5 * s); return { pos: [Math.sin(a) * 2.35, 3.42 + 0.12 * s, Math.cos(a) * 2.35], look: [0.1, 3.12, 0], foc: 1.95 }; } },
  { name: 'impact', calm: false, weight: 1.6, coils: 2, sphere: true, exposure: 0.95, focus: [0, 1.65, 0.75], aperture: 0.026, spots: 0.8, parts: STAGE, width: 0.95,
    view: (s, m) => ({ pos: [m * (1.15 - 0.5 * s), 1.32 + 0.12 * s, 2.75 - 0.25 * s], look: [0, 1.78, 0.4], foc: 1.9 }) },
  { name: 'globe', calm: true, onlyCalm: true, weight: 2, coils: 0, sphere: false, exposure: 1.1, focus: [0, 1.75, 0.6], aperture: 0.022, spots: 0.5, parts: [...STAGE, 'globe'], width: 1.25,
    view: (s, m) => { const a = m * (0.3 - 0.5 * s); return { pos: [Math.sin(a) * 4.4, 1.5 + 0.1 * s, Math.cos(a) * 4.4], look: [0, 1.62, 0], foc: 2.6 }; } },
];

// ---------------------------------------------------------------------------------------------

/** Geometry targets: colour, normal and depth. */
interface GBuffer { fbo: WebGLFramebuffer; g0: WebGLTexture; g1: WebGLTexture; depth: WebGLTexture; w: number; h: number }

const TeslaCoil: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'teslacoil', {
    geom: { vs: GEOM_VS, fs: GEOM_FS },
    env: { vs: ENV_VS, fs: ENV_FS },
    occ: { fs: OCC_FS, textures: ['depthT', 'g1T'] },
    haze: { fs: HAZE_FS, textures: ['depthT', 'noiseT'] },
    light: { fs: LIGHT_FS, textures: ['g0T', 'g1T', 'depthT', 'occT', 'hazeT', 'reflT'] },
    refl: { fs: REFL_FS, textures: ['litT', 'arcT'] },
    taa: { fs: TAA_FS, textures: ['litT', 'histT'] },
    half: { fs: HALF_FS, textures: ['srcT'] },
    dof: { fs: DOF_FS, textures: ['srcT'] },
    arc: { vs: ARC_VS, fs: ARC_FS },
    glow: { fs: GLOW_FS, textures: ['arcT', 'prevT', 'noiseT'] },
    first: { fs: FIRST_FS, textures: ['hallT', 'arcT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    veil: { fs: VEIL_FS, textures: ['glowT', 'bloomT', 'flareT'] },
    final: { fs: FINAL_FS, screen: true, textures: ['hallT', 'softT', 'arcT', 'veilT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // Samplers that the shared passes do not bind keep a unit of their own.
  const DEPTH_UNIT = 8, ENV_UNIT = 9, NOISE_UNIT = 10;
  const sampler = (p: Program, name: string, unit: number) => { passes.use(p); gl.uniform1i(p.loc(name), unit); };
  sampler(prog.arc, 'depthT', DEPTH_UNIT);
  sampler(prog.light, 'envT', ENV_UNIT);
  sampler(prog.geom, 'noiseT', NOISE_UNIT);
  sampler(prog.env, 'noiseT', NOISE_UNIT);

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

  // --- the hall --------------------------------------------------------------------------------
  const { mesh, ranges } = buildHall();
  const meshBufs = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
  const meshVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBufs[0]);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.pos), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBufs[1]);
    gl.bufferData(gl.ARRAY_BUFFER, Int16Array.from(mesh.nrm, v => Math.round(clamp(v, -1, 1) * 32767)), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.SHORT, true, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, meshBufs[2]);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(mesh.idx), gl.STATIC_DRAW);
  });

  /** Draws parts of the hall into the bound framebuffer, with depth. */
  function drawParts(p: Program, parts: readonly (readonly [Part, number, number])[]) {
    passes.use(p);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindVertexArray(meshVao);
    for (const [part, x, z] of parts) {
      gl.uniform3f(p.loc('uOffset'), x, 0, z);
      gl.drawElements(gl.TRIANGLES, ranges[part][1], gl.UNSIGNED_INT, ranges[part][0] * 4);
    }
    gl.disable(gl.DEPTH_TEST);
  }

  // The hall as polished metal sees it, once: the colours of the light are mixed in later.
  const envT = gl.createTexture()!;
  {
    gl.activeTexture(gl.TEXTURE0 + ENV_UNIT);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, envT);
    gl.texStorage2D(gl.TEXTURE_CUBE_MAP, Math.log2(ENV_SIZE) + 1, gl.RGBA16F, ENV_SIZE, ENV_SIZE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.activeTexture(gl.TEXTURE0);
    const fbo = gl.createFramebuffer(), db = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, db);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, ENV_SIZE, ENV_SIZE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, db);
    gl.viewport(0, 0, ENV_SIZE, ENV_SIZE);
    gl.clearColor(0, 0, 0, 0);
    // the axes of each face: s, t, forward
    const faces: [V3, V3, V3][] = [
      [[0, 0, -1], [0, -1, 0], [1, 0, 0]], [[0, 0, 1], [0, -1, 0], [-1, 0, 0]],
      [[1, 0, 0], [0, 0, 1], [0, 1, 0]], [[1, 0, 0], [0, 0, -1], [0, -1, 0]],
      [[1, 0, 0], [0, -1, 0], [0, 0, 1]], [[-1, 0, 0], [0, -1, 0], [0, 0, -1]],
    ];
    faces.forEach(([s, t, f], i) => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, envT, 0);
      passes.use(prog.env);
      gl.uniform3f(prog.env.loc('uS'), ...s);
      gl.uniform3f(prog.env.loc('uT'), ...t);
      gl.uniform3f(prog.env.loc('uF'), ...f);
      drawParts(prog.env, [['floor', 0, 0], ['organ', 0, 0], ['sides', 0, 0], ['auditorium', 0, 0]]);
    });
    gl.deleteFramebuffer(fbo);
    gl.deleteRenderbuffer(db);
    gl.activeTexture(gl.TEXTURE0 + ENV_UNIT);
    gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
    gl.activeTexture(gl.TEXTURE0);
  }

  const segData = new Float32Array(MAX_SEGS * SEG_FLOATS);
  const segBuf = gl.createBuffer();
  const segVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
    gl.bufferData(gl.ARRAY_BUFFER, segData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, SEG_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  // --- render targets --------------------------------------------------------------------------
  let W = 2, H = 2, aspect = 1, rw = 1, rh = 1, ow = 1, oh = 1;
  /** What depends on the size of the screen, and what on the quality. */
  let outputs: Target[] = [], inner: Target[] = [], buffers: GBuffer[] = [];
  let arcT!: Target, glow!: Target[], downs!: Target[], ups!: Target[], hist!: Target[], halfT!: Target, softT!: Target, veilT!: Target, flares!: Target[];
  let gbuf!: GBuffer, mbuf!: GBuffer, occT!: Target, hazeT!: Target, litT!: Target, mlitT!: Target, marcT!: Target, reflT!: Target;
  let cur = 0, tick = 0, histOk = false;
  let quality = 0, slowT = 0, slowN = 0, before = 0, steps = 0, settled = false;

  function gBuffer(w: number, h: number): GBuffer {
    const fbo = gl.createFramebuffer()!;
    const tex = (format: number, at: number) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
      setSampling(gl, 'nearest');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, at, gl.TEXTURE_2D, t, 0);
      return t;
    };
    const g = { fbo, g0: tex(gl.RGBA8, gl.COLOR_ATTACHMENT0), g1: tex(gl.RGBA16F, gl.COLOR_ATTACHMENT1), depth: tex(gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT), w, h };
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    buffers.push(g);
    return g;
  }

  function freeInner() {
    for (const t of inner) deleteTarget(gl, t);
    for (const b of buffers) { gl.deleteFramebuffer(b.fbo); gl.deleteTexture(b.g0); gl.deleteTexture(b.g1); gl.deleteTexture(b.depth); }
    inner = [];
    buffers = [];
  }

  function buildInner() {
    freeInner();
    const [, s, o] = QUALITY[quality];
    rw = Math.max(2, Math.ceil(W * s));
    rh = Math.max(2, Math.ceil(H * s));
    const tex = (d: number, fmt: TargetFormat, filter: 'linear' | 'nearest' = 'linear') => {
      const t = createTarget(gl, Math.ceil(rw * d), Math.ceil(rh * d), fmt, filter);
      inner.push(t);
      return t;
    };
    ow = Math.ceil(W * o);
    oh = Math.ceil(H * o);
    hist = [0, 1].map(() => { const t = createTarget(gl, ow, oh, 'rgba16f'); inner.push(t); return t; });
    gbuf = gBuffer(rw, rh);
    mbuf = gBuffer(Math.ceil(rw / 2), Math.ceil(rh / 2));
    occT = tex(0.5, 'rgba8');
    hazeT = tex(0.27, 'rgba16f');
    litT = tex(1, 'rgba16f', 'nearest');
    mlitT = tex(0.5, 'rgba16f');
    marcT = tex(0.5, 'rg16f');
    // the floor's reflection, with smaller copies for where it is rough
    reflT = tex(0.5, 'rgba16f');
    gl.deleteTexture(reflT.tex);
    reflT.tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, reflT.tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1 + Math.floor(Math.log2(Math.max(reflT.w, reflT.h))), gl.RGBA16F, reflT.w, reflT.h);
    setSampling(gl, 'trilinear');
    gl.bindFramebuffer(gl.FRAMEBUFFER, reflT.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, reflT.tex, 0);
    histOk = false;
  }

  /** Lowers the hall's resolution while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < (quality ? 90 : 40)) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (ms < 20.5) { before = 0; return; }
    if (before && ms > before * 0.95) { quality -= steps; settled = true; build(...size); return; }
    if (quality === QUALITY.length - 1) { settled = true; return; }
    before = ms;
    steps = Math.min(ms > 27 ? 2 : 1, QUALITY.length - 1 - quality);
    quality += steps;
    build(...size);
  }

  let size: [number, number, number] = [1, 1, 1];
  function build(w: number, h: number, dpr: number) {
    size = [w, h, dpr];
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
      const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), fmt);
      outputs.push(t);
      return t;
    };
    arcT = tex(1, 'rg16f');
    halfT = tex(0.5, 'rgba16f');
    softT = tex(0.5, 'rgba16f');
    veilT = tex(0.5, 'rgba16f');
    glow = [tex(0.5, 'rg16f'), tex(0.5, 'rg16f')];
    downs = [2, 4, 8, 16, 32, 64].map(k => tex(1 / k, 'rgba16f'));
    ups = [2, 4, 8, 16, 32].map(k => tex(1 / k, 'rgba16f'));
    flares = [tex(1 / 8, 'rgba16f'), tex(1 / 8, 'rgba16f')];
    buildInner();
  }

  // --- arcs ------------------------------------------------------------------------------------
  let arcs: Arc[] = [];
  let sparks: Spark[] = [];
  let segCount = 0;
  const lights: { p: V3; w: number }[] = [];
  const light = (p: V3, w: number) => { if (w > 0.004) lights.push({ p, w }); };
  const shines: { a: V3; b: V3; e: number; w: number }[] = [];
  const shine = (a: V3, b: V3, e: number, w: number) => { if (e > 0.01) shines.push({ a, b, e, w }); };

  function put(a: V3, b: V3, wa: number, wb: number, ea: number, eb: number, turb = 0, screen = 0, heat = 0) {
    if (segCount >= MAX_SEGS || (ea < 0.004 && eb < 0.004)) return;
    const o = segCount++ * SEG_FLOATS;
    segData[o] = a[0]; segData[o + 1] = a[1]; segData[o + 2] = a[2]; segData[o + 3] = wa;
    segData[o + 4] = b[0]; segData[o + 5] = b[1]; segData[o + 6] = b[2]; segData[o + 7] = wb;
    segData[o + 8] = ea; segData[o + 9] = eb; segData[o + 10] = screen; segData[o + 11] = heat;
    segData[o + 12] = turb;
  }

  function addArc(segs: Seg[], o: Partial<Arc>) {
    if (arcs.length > 90) arcs.splice(0, 1);
    arcs.push({
      segs, age: 0, grow: 0.03, life: 0.2, power: 1, flicker: 0.5, seed: rnd(0, 100), rise: 0, turb: 0.012,
      light: [], glow: 0, course: [], shine: 0, heat: false, screen: false, ...o,
    });
  }

  /** Copper that the arc tears off where it lands: n: the direction away from the metal. */
  function burst(p: V3, n: V3, count: number, power: number) {
    for (let i = 0; i < count && sparks.length < 420; i++) {
      const v = norm(mad(n, dirRnd(), rnd(0.5, 1.3)));
      const s = rnd(1, 4.6) * (0.6 + 0.5 * power);
      sparks.push({ p: [...p], v: [v[0] * s, v[1] * s + rnd(0, 1.2), v[2] * s], age: 0, life: rnd(0.35, 1.25), e: rnd(0.7, 2.2) });
    }
  }

  /** A full strike between two points. */
  function strike(a: V3, b: V3, power: number, width = 0.02, from: V3 | null = null) {
    const segs: Seg[] = [];
    const main = bolt(a, b, 0.13, 6);
    branchOut(segs, main, width, 4.6, 0, 1, 7, 2, false);
    // thinner channels beside it
    branchOut(segs, bolt(a, b, 0.17, 5), width * 0.4, 1, 0, 1, 2, 1, false);
    if (power > 0.8) branchOut(segs, bolt(a, b, 0.22, 5), width * 0.28, 0.7, 0, 1, 1, 1, false);
    addArc(segs, {
      power, life: 0.15 + 0.11 * power, grow: 0.02, flicker: 0.75, rise: 0.2,
      light: [mix3(a, b, 0.25), mix3(a, b, 0.8)], glow: 9 * power, course: courseOf(main, 8), shine: width * 90 * power,
    });
    burst(b, from ? norm(sub(b, from)) : [0, 1, 0], Math.round(26 * power), power);
  }

  /** A streamer that reaches into the air and finds nothing. */
  function streamer(a: V3, dir: V3, length: number, power: number, width = 0.011) {
    const segs: Seg[] = [], main = bolt(a, mad(a, dir, length), 0.15, 5);
    branchOut(segs, main, width, 1.5, 0, 1, 4, length > 0.9 ? 2 : 1, true);
    addArc(segs, {
      power, life: rnd(0.07, 0.16), rise: 0.4, grow: 0.05, light: [mad(a, dir, length * 0.35)], glow: 1 * power * Math.min(1.5, length),
      course: courseOf(main.slice(0, 21), 10), shine: 0.5 * power,
    });
  }

  /** The lens is struck: a Lichtenberg figure that grows over the glass, glows and cools. */
  function lichtenberg(power: number) {
    const segs: Seg[] = [];
    const reach = Math.hypot(aspect, 1);
    let budget = 0; // every limb gets its share
    const c: V3 = [rnd(-0.35, 0.35) * aspect, rnd(-0.3, 0.3), 0];
    const limb = (p: V3, ang: number, l: number, w: number, e: number, t: number, depth: number) => {
      const steps = [5, 9, 16, 34][depth];
      let bend = 0;
      for (let i = 0; i < steps && segs.length < budget; i++) {
        // it wanders, with a kink in every step
        bend = bend * 0.8 + rnd(-0.22, 0.22);
        ang += bend * 0.5;
        const kink = ang + rnd(-0.55, 0.55), d = (l / steps) * rnd(0.5, 1.5);
        const q: V3 = [p[0] + Math.cos(kink) * d, p[1] + Math.sin(kink) * d, 0];
        const s = i / steps, t2 = t + d / reach, w2 = w * (1 - 1.1 / steps), e2 = e * (1 - 0.9 / steps);
        segs.push({ a: p, b: q, wa: w, wb: w2, ea: e, eb: e2, ta: t, tb: t2 });
        if (depth > 0 && Math.random() < 0.42) {
          const side = Math.random() < 0.5 ? 1 : -1;
          limb(q, ang + side * rnd(0.4, 0.9), l * (1 - s * 0.7) * rnd(0.2, 0.5), w2 * 0.6, e2 * 0.62, t2, depth - 1);
        }
        p = q; t = t2; w = w2; e = e2;
      }
    };
    const n = 7, a0 = rnd(0, TAU);
    for (let i = 0; i < n; i++) {
      budget += 430;
      limb(c, a0 + ((i + rnd(-0.3, 0.3)) / n) * TAU, reach * rnd(0.6, 1.05), 0.0034, 2, 0, 3);
    }
    addArc(segs, { power, life: 0.75, grow: 0.3, flicker: 0.12, heat: true, screen: true, turb: 0 });
  }

  // --- animation state -------------------------------------------------------------------------
  // `?shot=<name>` holds one shot, `?gas=<name>` one gas (tuning, preview capture).
  const params = new URLSearchParams(window.location.search);
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    beatsInShot = shotTime = 0;
    pendingCut = -1;
    cutFade = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });
  const lockedGas = GASES.findIndex(g => g.name === params.get('gas'));

  let shotIdx = Math.max(0, views.index), shotTime = 0, beatsInShot = 0, mirror = 1, move = 0, cutFade = 0, pendingCut = -1;
  let quick = 0;
  let gas = Math.max(0, lockedGas), gasFrom = gas, gasMix = 1;
  let energy = 0, levelS = 0, pulse = 0, flash = 0, shake = 0, surge = 0, eye = 1, lamps = 1, arcPower = 0;
  let lev: [number, number] = [0, 0];
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, sinceDrop = 99;
  let turbPhase = 0, crawl = 0, side = 1, spin = 0, calmMix = 1;
  const spec = new Float32Array(32), lo = new Float32Array(32), hi = new Float32Array(32).fill(0.3);
  const owed = [0, 0];
  const ladder: { h: number; seed: number; e: number }[] = [];
  const WAVE = 112;
  const waves = [0, 1, 2].map(() => new Float32Array(WAVE));
  let waveTick = 0;

  const shot = () => SHOTS[shotIdx];
  const coilX = (s: number) => (shot().coils === 2 ? s * COIL_X : 0);
  const coilZ = () => (shot().coils === 2 ? COIL_Z : 0);
  /** A point on the toroid of the coil on side s, at angle a. */
  const onRing = (s: number, a: number, y = 0): V3 => {
    const r = TORUS.R + Math.sqrt(Math.max(0, TORUS.r ** 2 - y * y));
    return [coilX(s) + Math.cos(a) * r, TOP + y, coilZ() + Math.sin(a) * r];
  };
  /** Where a strike from side s lands on the earthed sphere: its upper half, facing the coil. */
  const onEarth = (s: number): V3 => mad(EARTH, norm([s * rnd(0.5, 1), rnd(0.3, 1), rnd(-0.5, shot().name === 'impact' ? 0.8 : 0.4)]), EARTH_R);

  function enterShot(i: number) {
    shotIdx = i;
    shotTime = 0;
    beatsInShot = 0;
    move = 0;
    mirror = Math.random() < 0.5 ? -1 : 1;
    ladder.length = 0;
    arcs = arcs.filter(a => a.screen);
    sparks = [];
    histOk = false;
    gl.clearColor(0, 0, 0, 0);
    for (const t of glow ?? []) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.clear(gl.COLOR_BUFFER_BIT); }
  }

  /** The next shot: never the same twice; calm passages get the calm ones. */
  function nextShot(calm: boolean, not?: ShotName): number {
    const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== shotIdx && s.name !== not && (calm ? s.calm : !s.onlyCalm));
    let r = Math.random() * pool.reduce((a, x) => a + x.s.weight, 0);
    for (const x of pool) if ((r -= x.s.weight) <= 0) return x.i;
    return pool[0].i;
  }

  /** A hit of the drums: what it strikes depends on the shot. */
  function hit(kind: 'kick' | 'snare', power: number, big: boolean) {
    const name = shot().name;
    const s = (side = -side);
    if (kind === 'kick') surge = Math.max(surge, power);
    if (shot().sphere) {
      const from = (d: number): V3 => onRing(d, d > 0 ? Math.PI - rnd(-0.5, 0.9) : rnd(-0.5, 0.9), 0.1);
      if (kind === 'kick') {
        strike(from(big ? 1 : s), onEarth(big ? 1 : s), power * 1.35, 0.028, EARTH);
        if (big) strike(from(-1), onEarth(-1), power * 1.35, 0.028, EARTH);
      } else if (name === 'impact' || Math.random() < 0.6) {
        strike(onRing(-1, rnd(-0.4, 0.4), 0.15), onRing(1, Math.PI + rnd(-0.4, 0.4), 0.15), power * 0.9, 0.016, [coilX(1), TOP, coilZ()]);
      } else {
        const a = rnd(0.3, 1.2);
        strike(onRing(s, s > 0 ? a : Math.PI - a), [coilX(s) + s * rnd(0.6, 2.2), 0.02, rnd(0.2, 1.8)], power * 0.9, 0.016);
      }
    } else if (name === 'solo' || name === 'crown' || name === 'rim') {
      const n = big ? 3 : kind === 'kick' ? 1 : 2;
      const first = Math.floor(rnd(0, 6));
      for (let i = 0; i < n; i++) {
        const a = (first + i * 2) * (TAU / 6) + Math.PI / 6;
        if (kind === 'kick') {
          const ball: V3 = [Math.cos(a) * ROD_RADIUS, ROD_TOP, Math.sin(a) * ROD_RADIUS];
          const on = mad(ball, norm([-Math.cos(a), 0.9, -Math.sin(a)]), 0.1);
          strike(onRing(1, a + rnd(-0.2, 0.2), rnd(-0.05, 0.12)), on, power * 1.15, 0.022, ball);
        } else strike(onRing(1, a + 0.5), [Math.cos(a + 0.5) * rnd(1.8, 3), 0.02, Math.sin(a + 0.5) * rnd(1.8, 3)], power * 0.8, 0.014);
      }
    } else if (name === 'ladder') {
      const [x, y] = rail(1);
      if (kind === 'kick') {
        for (const l of ladder) l.e = Math.max(l.e, 1.2 + 1.4 * power);
        for (const l of ladder) if (l.h < 1) { const [rx, ry] = rail(l.h); for (const q of [-1, 1]) burst([q * rx, ry, 0], [-q * 0.3, 0.6, 0.4], 7, power * 0.7); }
      } else strike([-x, y + 0.08, 0], [x, y + 0.08, 0], power, 0.016, [x + 0.1, y, 0]);
      if (big) strike(onRing(s, s > 0 ? Math.PI : 0), [s * x, y + 0.08, 0], power * 1.1, 0.022, [s * x, y, 0]);
    }
    shake = Math.max(shake, power * (big ? 1 : 0.4));
  }

  function dropHit() {
    sinceDrop = 0;
    flash = 0.03;
    shake = 1.6;
    quick = 16;
    lichtenberg(1);
    if (lockedGas < 0) { gasFrom = gas; gas = (gas + 1 + Math.floor(rnd(0, GASES.length - 1))) % GASES.length; gasMix = 0; }
    if (!views.held) enterShot(nextShot(false, 'crown')); // the crown and the burnt figure are too much at once
    hit('kick', 1, true);
  }

  // --- audio -----------------------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.13;
    calmMix += ((calm ? 1 : 0) - calmMix) * (1 - tau(0.8));

    const st = audio.stereo();
    let l = 0, r = 0;
    for (let i = 0; i < st.left.length; i += 4) { l += st.left[i] * st.left[i]; r += st.right[i] * st.right[i]; }
    const n = st.left.length / 4;
    // each coil plays its own channel; the difference is drawn a little larger than it is
    l = Math.sqrt(l / n); r = Math.sqrt(r / n);
    const mid = (l + r) / 2;
    const want = [mid + (l - mid) * 2, mid + (r - mid) * 2].map(v => (audio.silent ? 0 : clamp(v * 2.4 * sens, 0, 1.2)));
    lev = [0, 1].map(i => lev[i] + (want[i] - lev[i]) * (1 - tau(want[i] > lev[i] ? 0.03 : 0.14))) as [number, number];
    const rms = audio.silent ? 0 : audio.level.rms;
    energy += (Math.min(1, rms * sens * 2.2) - energy) * (1 - tau(0.5));
    levelS += (Math.min(1, rms * sens * 2.2) - levelS) * (1 - tau(0.07));

    // a drop: the level well above its slow baseline, with a beat
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3) * clamp((eWarm - 3) / 3) : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.15 : 0.8));
    sinceDrop += dt;
    if (drop > 0.6 && dropArmed && !calm && energy > 0.28 && sinceDrop > 8) { dropArmed = false; dropHit(); }
    if (drop < 0.25) dropArmed = true;
    // a drop blows the fuses: the hall is dark for a moment, then the lamps come back
    lamps += ((sinceDrop < 1.1 ? 0.03 : 1) - lamps) * (1 - tau(sinceDrop < 1.1 ? 0.03 : 1));

    if (beatHit(audio)) {
      const raw = beatStrength(audio), p = Math.min(1, raw * sens);
      pulse = Math.max(pulse, p);
      const one = audio.beat.barBeat === 0;
      const back = audio.beat.divisor === 2 ? audio.beat.barBeat === 2 : audio.beat.barBeat % 2 === 1;
      if (raw >= STRONG_BEAT) {
        beatsInShot++;
        hit('kick', 0.55 + 0.45 * p, one && beatsInShot > 1 && energy > 0.3);
        if (back && audio.onsets.snare.since < 0.06) hit('snare', 0.7 * p, false);
        if (!views.held) {
          const hold = quick > 0 ? 4 : shot().name === 'rim' || shot().name === 'impact' ? 8 : energy > 0.45 ? 16 : 24;
          if (beatsInShot >= (one ? hold : hold + 4)) enterShot(nextShot(false)); // on the bar, or a bar late
        }
        if (quick > 0) quick--;
      } else if (p > 0.08 && shot().coils && shot().name !== 'crown') {
        // an accent in calm music: one quiet streamer towards the middle
        const s = (side = -side);
        streamer(onRing(s, s > 0 ? Math.PI + rnd(-0.4, 0.4) : rnd(-0.4, 0.4)), norm([-s, rnd(-0.1, 0.5), rnd(0, 0.5)]), 0.5 + 1.6 * p, 0.4 + p);
      }
      if (shot().name === 'ladder' && ladder.length < 5) ladder.push({ h: 0, seed: rnd(0, 100), e: 0.5 + p });
    } else if (audio.onsets.snare.hit && strong(audio.onsets.snare.strength) > 0.5 && !calm) {
      hit('snare', 0.45 + 0.25 * strong(audio.onsets.snare.strength), false);
    }
    pulse *= tau(0.18);
    flash *= tau(0.1);
    shake *= tau(0.16);
    surge *= tau(0.13);
    gasMix = Math.min(1, gasMix + dt / 0.8);
    turbPhase = (turbPhase + dt * speed) % 1000;
    crawl += dt * speed * (0.8 + 2.2 * levelS);
    spin += dt * speed * (0.04 + 0.12 * energy);

    // corona: streamers from both coils, as many and as long as their channel is loud
    if (shot().coils && shot().name !== 'crown') {
      const close = shot().name === 'rim';
      for (let c = 0; c < shot().coils; c++) {
        const v = shot().coils === 2 ? lev[c] : levelS, s = c ? 1 : -1;
        owed[c] += dt * (1.6 + 34 * v * v + 8 * v);
        const hat = audio.onsets.hat.hit ? 2 + Math.round((close ? 5 : 2) * Math.min(1, sens * audio.onsets.hat.strength)) : 0;
        owed[c] = Math.min(owed[c], 4);
        while (owed[c] >= 1) {
          owed[c]--;
          corona(s, 0.22 + (shot().name === 'solo' ? 3 : 1.75) * v * rnd(0.35, 1), 0.35 + 0.75 * v, close ? 0.006 : undefined);
        }
        for (let i = 0; i < hat; i++) corona(s, rnd(0.2, 0.45), 0.8, close ? 0.004 : 0.007);
      }
    }

    if (!views.held) {
      // calm passages: a dissolve through black now and then
      if (calm) quick = 0;
      if (pendingCut < 0 && calm && shotTime > 16 / Math.max(0.3, speed)) pendingCut = nextShot(true);
      if (pendingCut < 0 && !calm && shot().onlyCalm && pulse > 0.5) enterShot(0);
      if (pendingCut >= 0) {
        cutFade += dt / 0.7;
        if (cutFade >= 1) { enterShot(pendingCut); pendingCut = -1; }
      } else cutFade = Math.max(0, cutFade - dt / 0.9);
    }
  }
  const strong = (s: number) => clamp(s / 1.5);

  function corona(s: number, length: number, power: number, width?: number) {
    // close up, most of them leave from the side that the camera sees
    const a = shot().name === 'rim' && Math.random() < 0.7 ? Math.PI / 2 - 0.4 + rnd(-1.2, 1.2) : rnd(0, TAU);
    const up = rnd(-0.35, 0.8);
    const dir = norm([Math.cos(a) + (lev[1] - lev[0]) * 0.6, up, Math.sin(a)]);
    streamer(onRing(s, a, 0.16 * Math.sign(up) * Math.min(1, Math.abs(up) * 2)), dir, length, power, width);
  }

  /** 32 log-spaced spectrum bars, each in its own auto range. */
  function readSpectrum(audio: AudioFrame, sens: number, dt: number) {
    const s = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
    const fall = 1 - Math.exp(-dt / 0.16), up = 1 - Math.exp(-dt / 1.5), down = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(260, i / 32)), b = Math.max(a + 1, Math.floor(2 * Math.pow(260, (i + 1) / 32)));
      const x = audio.silent ? 0 : avg(s, a, b) / 255;
      lo[i] = x < lo[i] ? x : lo[i] + (x - lo[i]) * up;
      hi[i] = x > hi[i] ? x : hi[i] + (x - hi[i]) * down;
      const v = clamp(((x - lo[i]) / Math.max(0.14, hi[i] - lo[i])) * Math.min(1, x * 2.5) * sens);
      spec[i] = v > spec[i] ? v : spec[i] + (v - spec[i]) * fall;
    }
  }

  /** The waveform on the plasma string: from a rising zero crossing, so it stands still. */
  function readWave(audio: AudioFrame, sens: number, dt: number) {
    const x = audio.waveformFloat({ fftSize: 2048 });
    waveTick += dt;
    if (waveTick > 0.028) { // the older strands trail behind
      waveTick = 0;
      waves[2].set(waves[1]);
      waves[1].set(waves[0]);
    }
    let z = 1;
    while (z < 1200 && !(x[z - 1] < 0 && x[z] >= 0)) z++;
    const step = 5, w = waves[0];
    for (let i = 0; i < WAVE; i++) {
      let m = 0;
      for (let j = 0; j < 14; j++) m += x[z + i * step + j] ?? 0;
      w[i] = audio.silent ? 0 : clamp((m / 14) * sens * 1.6, -1, 1);
    }
  }

  // --- continuous discharges -------------------------------------------------------------------
  /** The string between the coils: an arch of plasma that carries the waveform. */
  function plasmaString(A: V3, B: V3, arch: number, gain: number, e: number, width: number) {
    waves.forEach((w, k) => {
      let prev: V3 | null = null, piece = A;
      for (let i = 0; i < WAVE; i++) {
        const s = i / (WAVE - 1), win = Math.sin(Math.PI * s);
        const wob = 0.05 * noise1(s * 9 + crawl * 1.3, k + 1) + 0.028 * noise1(s * 31 - crawl * 3, k + 4) + 0.016 * noise1(s * 90 + crawl * 8, k + 6);
        const p: V3 = [lerp(A[0], B[0], s), lerp(A[1], B[1], s) + arch * 4 * s * (1 - s) * (1 + 0.05 * k) + win * (w[i] * gain * (1 - 0.18 * k) + wob),
          lerp(A[2], B[2], s) + win * (0.08 * k + 0.1 * noise1(s * 7 - crawl, k + 8))];
        if (prev) put(prev, p, width / (1 + k), width / (1 + k), e / (1 + k * 1.2), e / (1 + k * 1.2));
        if (!k && i % 14 === 13) { shine(piece, p, e * 0.7, 0.02); piece = p; }
        prev = p;
      }
    });
    light(mix3(A, B, 0.3), e * 0.5);
    light([(A[0] + B[0]) / 2, (A[1] + B[1]) / 2 + arch, (A[2] + B[2]) / 2], e * 0.7);
  }

  /** A crawling, restless path: noise that moves instead of a new shape every frame. */
  function crawlPath(A: V3, B: V3, bow: V3, n: number, seed: number, rough: number, width: number, ea: number, eb: number) {
    const d = norm(sub(B, A)), s1 = norm(cross(d, Math.abs(d[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), s2 = cross(d, s1);
    const l = len(sub(B, A));
    let prev = A;
    for (let i = 1; i <= n; i++) {
      const s = i / n, win = Math.min(1, 3 * s) * Math.min(1, 3 * (1 - s) + (eb < 0.02 ? 1 : 0)) * l * rough;
      const f = (o: number) => noise1(s * 4 + crawl * 1.6, seed + o) + 0.5 * noise1(s * 10 - crawl * 3.1, seed + o + 3) + 0.28 * noise1(s * 25 + crawl * 6, seed + o + 5);
      const q = mad(mad(mad(mix3(A, B, s), bow, 4 * s * (1 - s)), s1, f(0) * win), s2, f(11) * win);
      const e0 = lerp(ea, eb, (i - 1) / n), e1 = lerp(ea, eb, s);
      put(prev, q, width * (0.5 + e0 * 0.5), width * (0.5 + e1 * 0.5), e0, e1);
      prev = q;
    }
  }

  function continuous(audio: AudioFrame, dt: number, speed: number) {
    const name = shot().name;
    const flick = 0.85 + 0.15 * noise1(crawl * 14, 3);
    if (shot().coils === 2 && name !== 'ladder') {
      const e = flick * (0.34 + 0.75 * calmMix * Math.min(1, levelS * 2 + 0.15) + 0.5 * levelS);
      // a strike to earth takes the current: the string collapses and recovers
      plasmaString(onRing(-1, 0, 0.1), onRing(1, Math.PI, 0.1), 1.05, 0.8, e * (1 - 0.78 * Math.min(1, surge)), 0.015);
    }
    if (name === 'ladder') {
      // an arc climbs the two rails in two beats, stretches, and tears off at the top
      const rate = audio.beat.period > 0 && audio.beat.confidence >= 0.3 ? 1 / (2 * audio.beat.period) : 0.45;
      if (!ladder.length) ladder.push({ h: 0, seed: rnd(0, 100), e: 0.5 });
      for (const a of ladder) {
        a.h += dt * rate * Math.min(2, Math.max(0.5, speed));
        a.e += (0.55 + 0.6 * levelS - a.e) * (1 - Math.exp(-dt / 0.2));
        const h = Math.min(1, a.h), [x, y] = rail(h);
        const fade = a.h > 1 ? clamp(1 - (a.h - 1) * 5) : Math.min(1, a.h * 12);
        const lift = 0.06 + 0.3 * h * h + Math.max(0, a.h - 1) * 4;
        const e = a.e * fade * 2 * flick;
        crawlPath([-x, y, 0], [x, y, 0], [0, lift, 0], 34, a.seed, 0.06 + 0.05 * h, 0.018, e, e);
        crawlPath([-x, y, 0], [x, y, 0], [0, lift * 1.5, 0.05], 24, a.seed + 40, 0.1, 0.008, e * 0.4, e * 0.4);
        shine([-x, y, 0], [0, y + lift, 0], e, 0.03);
        shine([0, y + lift, 0], [x, y, 0], e, 0.03);
        light([0, y + lift, 0.1], e * 1.5);
      }
      for (let i = ladder.length - 1; i >= 0; i--) if (ladder[i].h > 1.2) ladder.splice(i, 1);
    } else if (name === 'crown') {
      // the spectrum as a crown: bass at the front, mirrored, every band its own streamer
      const N = 44;
      for (let i = 0; i < N; i++) {
        const f = Math.abs(i - N / 2) / (N / 2);
        const v = spec[Math.min(31, Math.floor(f * 31))];
        const a = (i / N) * TAU + spin + 0.05 * noise1(crawl * 0.7, i);
        const A = onRing(1, a), R = RING + 0.16 + v * v * 2.6 * (0.9 + 0.1 * flick) + 0.1 * pulse;
        const B: V3 = [Math.cos(a) * R, TOP - 0.25 * v + 0.1 * noise1(crawl, i + 60), Math.sin(a) * R];
        const e = 0.3 + 1.4 * v;
        crawlPath(A, B, [0, 0.1 * v, 0], 14, i, 0.13, 0.017, e, 0.02);
        if (i % 2 === 0) shine(A, mix3(A, B, 0.6), e * 0.6, 0.02);
        if (v > 0.35) {
          const M = mix3(A, B, 0.5), da = (i % 2 ? 1 : -1) * 0.22;
          crawlPath(M, [Math.cos(a + da) * R * 0.92, TOP, Math.sin(a + da) * R * 0.92], [0, 0, 0], 8, i + 90, 0.14, 0.01, e * 0.5, 0);
        }
      }
      for (let i = 0; i < 3; i++) light([Math.cos(spin + i * 2.1) * 1.4, TOP + 0.3, Math.sin(spin + i * 2.1) * 1.4], 0.8 + 3.2 * levelS);
    } else if (name === 'globe') {
      const N = 13, t = crawl * 0.22;
      for (let i = 0; i < N; i++) {
        const v = spec[Math.min(31, 2 + i * 2)];
        // the filaments wander over the glass; an accent pulls them to the front, like a hand
        let d = norm([noise1(t + i * 7.1, 1) * 1.4 + Math.cos(i * 2.4), noise1(t + i * 3.3, 2) * 1.2 + (i / N) * 2 - 1, noise1(t + i * 5.7, 3) * 1.4 + Math.sin(i * 2.4)]);
        d = norm(mix3(d, norm([0.25 + 0.2 * Math.sin(t * 2), 0.2, 0.9]), clamp(pulse * 1.3) * 0.75));
        const A = mad(GLOBE, d, 0.17), B = mad(GLOBE, d, 0.985);
        const e = flick * (0.35 + 1.05 * v + 0.6 * pulse);
        crawlPath(A, B, [0, 0.13, 0], 26, i + 20, 0.085, 0.01, e, e * 0.75);
        shine(A, mix3(A, B, 0.7), e * 0.5, 0.012);
        const turn = norm(cross(d, [0.3, 1, 0.1]));
        for (let k = -1; k <= 1; k += 2) crawlPath(mad(GLOBE, d, 0.72), mad(GLOBE, norm(mad(d, turn, 0.16 * k)), 0.985), [0, 0.03, 0], 7, i + 50 + k, 0.12, 0.006, e * 0.45, e * 0.4);
        if (i % 5 === 0) light(mad(GLOBE, d, 0.6), e * 0.6);
      }
      light(GLOBE, 0.5 + 1.2 * levelS + pulse);
    }
  }

  function drawArcs(dt: number) {
    for (const a of arcs) {
      a.age += dt;
      const g = a.age / a.grow;
      const since = Math.max(0, a.age - a.grow);
      const fl = 1 - a.flicker * (0.5 + 0.5 * noise1(a.age * 34, a.seed)) * Math.min(1, since * 30);
      const I = a.power * fl * Math.exp(-since / a.life);
      const rise = a.rise * a.age, cooling = a.heat ? clamp(since / 0.9) : 0;
      const growing = g < 1.6;
      for (const s of a.segs) {
        if (g < s.ta) continue;
        // the tip of a growing arc is its brightest point
        const head = growing ? 1 + 1.2 * Math.max(0, 1 - Math.abs(g - s.tb) * 7) : 1;
        // thin twigs of the burnt figure cool first
        const e = I * head * (a.heat ? Math.exp(-since * 0.5 * Math.max(0, 2 - s.ea)) : 1);
        if (a.screen) put(s.a, s.b, s.wa, s.wb, s.ea * e, s.eb * e, 0, 1, cooling);
        else {
          // hot air rises: the middle of the channel bows up, its ends stay put
          const ka = Math.min(1, s.ta), kb = Math.min(1, s.tb);
          const ra = rise * 4 * ka * (1 - ka * 0.75), rb = rise * 4 * kb * (1 - kb * 0.75);
          put([s.a[0], s.a[1] + ra, s.a[2]], [s.b[0], s.b[1] + rb, s.b[2]],
            s.wa, s.wb, s.ea * e, s.eb * e, a.turb * Math.min(1, a.age * 8));
        }
      }
      for (const p of a.light) light(p, (a.glow * I) / a.light.length);
      for (let i = 1; i < a.course.length; i++) if (g > i / a.course.length) shine(a.course[i - 1], a.course[i], a.shine * I, 0.02);
    }
    arcs = arcs.filter(a => a.age < a.grow + a.life * (a.heat ? 4.5 : 5));
  }

  /** Sparks fall, bounce off the stage and cool from white to red. */
  function drawSparks(dt: number) {
    const step = Math.min(dt, 0.04);
    for (const s of sparks) {
      s.age += step;
      s.v[1] -= 9.8 * step;
      const drag = Math.exp(-step * 1.1);
      s.v = [s.v[0] * drag, s.v[1] * drag, s.v[2] * drag];
      s.p = mad(s.p, s.v, step);
      if (s.p[1] < 0.015 && s.v[1] < 0) { s.p[1] = 0.015; s.v = [s.v[0] * 0.6, -s.v[1] * rnd(0.25, 0.5), s.v[2] * 0.6]; }
      const k = 1 - s.age / s.life;
      if (k > 0) put(s.p, mad(s.p, s.v, -1 / 45), 0.0055, 0.003, s.e * k * k * 2.2, s.e * k * k * 0.5, 0, 0, 1);
    }
    sparks = sparks.filter(s => s.age < s.life);
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, dt: number, scale: number, hue: number) {
    const s = shot();
    const v = s.view(Math.min(1.6, move), mirror);
    // a breath of handheld camera, a jolt on the big strikes
    const pos: V3 = [v.pos[0] + 0.02 * Math.sin(time * 0.43) + shake * 0.02 * Math.sin(time * 47),
      Math.max(0.2, v.pos[1] + 0.015 * Math.sin(time * 0.57) + shake * 0.018 * Math.cos(time * 41)), v.pos[2]];
    const F = norm(sub(v.look, pos));
    const R = norm(cross(F, [0, 1, 0]));
    const Up = cross(R, F);
    // a narrow screen takes a wider lens, so that what matters still fits
    const fits = (aspect * len(sub(v.look, pos))) / s.width;
    const foc = Math.min(v.foc, Math.max(fits, v.foc * 0.3)) * clamp(scale, 0.5, 3) * (1 + 0.012 * pulse);
    const mixG = gasMix * gasMix * (3 - 2 * gasMix);
    const arc = hueRotate(mix3(GASES[gasFrom].arc, GASES[gas].arc, mixG), hue);
    const lamp = hueRotate(mix3(GASES[gasFrom].lamp, GASES[gas].lamp, mixG), hue);

    // the strongest arcs are the lights; the eye narrows a little when they flash
    lights.sort((a, b) => b.w - a.w);
    const sum = lights.reduce((a, l) => a + l.w, 0);
    arcPower += (Math.min(16, sum) - arcPower) * (1 - Math.exp(-dt / 0.02));
    const want = 1 / (1 + 0.028 * Math.min(20, sum));
    eye += (want - eye) * (1 - Math.exp(-dt / (want < eye ? 0.06 : 0.45)));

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
    set('colA', [...arc, s.exposure * eye * (1 + 0.12 * drop) * 1.45]);
    set('colB', [...lamp, 0.11 + 0.03 * pulse]);
    set('fx', [flash, 0.035, s.name === 'ladder' ? 0.12 : 0.3, 1 - clamp(cutFade)]);
    set('mood', [energy, pulse, lamps * (0.6 + 0.3 * energy + 0.25 * pulse), arcPower]);
    set('lens', [dot(sub(s.focus, pos), F), s.aperture, 0.25 + 0.3 * pulse, s.spots * (0.5 + 0.35 * energy + 0.3 * pulse) * (0.3 + 0.7 * lamps)]);
    set('aux', [Math.exp(-dt / 0.15), turbPhase, 0.8, dt * 0.09]);
    set('prop', [s.coils === 2 ? COIL_X : s.coils === 1 ? 0 : 99, coilZ(), s.name === 'globe' ? 1 : 0, s.coils === 1 ? 1 : 0]);

    const cols: number[][] = [], discs: number[][] = [];
    for (const q of s.coils === 2 ? [-1, 1] : s.coils === 1 ? [1] : []) {
      cols.push([coilX(q), coilZ(), 0.25, 2.85]);
      discs.push([coilX(q), TOP, coilZ(), RING]);
    }
    while (cols.length < 2) { cols.push([0, 0, 0, 0]); discs.push([0, 0, 0, 0]); }
    for (const q of s.coils === 2 ? [-1, 1] : s.coils === 1 ? [1] : []) cols.push([coilX(q), coilZ(), 0.95, 0.47]);
    if (s.sphere) { cols.push([EARTH[0], EARTH[2], 0.14, 0.96], [EARTH[0], EARTH[2], 0.5, 0.2]); discs.push([...EARTH, EARTH_R]); }
    if (s.parts.includes('rods')) for (let i = 0; i < 6; i++) { const a = ((i + 0.5) / 6) * TAU; cols.push([Math.cos(a) * ROD_RADIUS, Math.sin(a) * ROD_RADIUS, 0.045, ROD_TOP]); }
    if (s.name === 'globe') cols.push([0, 0, 0.5, 0.45], [0, 0, 0.32, 0.8]);
    if (s.name === 'ladder') cols.push([0, 0, 0.45, 0.28]);
    for (let i = 0; i < FIELDS.column; i++) set('column', cols[i] ?? [0, 0, 0, 0], i);
    for (let i = 0; i < FIELDS.disc; i++) set('disc', discs[i] ?? [0, 0, 0, 0], i);
    for (let i = 0; i < LIGHTS; i++) {
      const l = lights[i];
      set('lp', l ? [...l.p, Math.min(9, l.w)] : [0, 0, 0, 0], i);
    }
    shines.sort((a, b) => b.e - a.e);
    const n = Math.min(MIRROR_SEGS, shines.length);
    for (let i = 0; i < n; i++) { set('segA', [...shines[i].a, shines[i].e], i); set('segB', [...shines[i].b, shines[i].w], i); }
    if (n < MIRROR_SEGS) set('segA', [0, 0, 0, 0], n);
    set('spec', spec);
  }

  // --- drawing ---------------------------------------------------------------------------------
  function geometry(g: GBuffer, mirrored: boolean) {
    const s = shot();
    const parts: [Part, number, number][] = s.parts.filter(p => !(mirrored && p === 'floor')).map(p => [p, 0, 0]);
    if (s.coils === 2) parts.unshift(['coil', -COIL_X, COIL_Z], ['coil', COIL_X, COIL_Z]);
    else if (s.coils === 1) parts.unshift(['coil', 0, 0]);
    if (s.sphere) parts.unshift(['earth', 0, 0]);
    passes.use(prog.geom);
    gl.uniform1f(prog.geom.loc('uMirror'), mirrored ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.fbo);
    gl.viewport(0, 0, g.w, g.h);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(mirrored ? gl.CCW : gl.CW); // offscreen passes are upside down
    drawParts(prog.geom, parts);
    gl.disable(gl.CULL_FACE);
  }

  function arcPass(target: Target, mirrored: boolean) {
    passes.use(prog.arc);
    gl.uniform1f(prog.arc.loc('uMirror'), mirrored ? 1 : 0);
    gl.uniform3f(prog.arc.loc('uDepth'), 1 / target.w, 1 / target.h, 1);
    gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, (mirrored ? mbuf : gbuf).depth);
    passes.drawInstanced(target, prog.arc, segVao, 6, segCount, { clear: true, additive: true });
  }

  function lightPass(target: Target, g: GBuffer, mirrored: boolean) {
    passes.use(prog.light);
    gl.uniform1f(prog.light.loc('uMirror'), mirrored ? 1 : 0);
    passes.draw(target, prog.light, [g.g0, g.g1, g.depth, ...(mirrored ? [noiseT, noiseT, noiseT] : [occT.tex, hazeT.tex, reflT.tex])]);
  }

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      if (time > 1.2) adapt(dt);
      if (!outputs.length) return;
      const sens = settings.sensitivity, speed = settings.speed;
      segCount = 0;
      lights.length = 0;
      shines.length = 0;
      readSpectrum(audio, sens, dt);
      readWave(audio, sens, dt);
      readAudio(audio, sens, dt, speed);
      shotTime += dt;
      move += dt * speed * (0.035 + 0.04 * energy);
      continuous(audio, dt, speed);
      drawArcs(dt);
      drawSparks(dt);
      writeUniforms(time, dt, settings.scale, settings.hueShift);
      ubo.upload();
      gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, segData, 0, segCount * SEG_FLOATS);

      // what the wet floor mirrors
      geometry(mbuf, true);
      lightPass(mlitT, mbuf, true);
      arcPass(marcT, true);
      passes.draw(reflT, prog.refl, [mlitT.tex, marcT.tex]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, reflT.tex);
      gl.generateMipmap(gl.TEXTURE_2D);
      // the hall
      geometry(gbuf, false);
      passes.draw(occT, prog.occ, [gbuf.depth, gbuf.g1]);
      passes.draw(hazeT, prog.haze, [gbuf.depth, noiseT]);
      lightPass(litT, gbuf, false);
      cur = 1 - cur;
      const pic = hist[cur];
      passes.draw(pic, prog.taa, [litT.tex, hist[1 - cur].tex]);
      histOk = true;
      if (shot().aperture) {
        passes.draw(halfT, prog.half, [pic.tex]);
        passes.draw(softT, prog.dof, [halfT.tex]);
      }
      // the lightning
      arcPass(arcT, false);
      passes.draw(glow[cur], prog.glow, [arcT.tex, glow[1 - cur].tex, noiseT]);
      passes.draw(downs[0], prog.first, [pic.tex, arcT.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[2].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);
      passes.draw(veilT, prog.veil, [glow[cur].tex, ups[0].tex, flares[1].tex]);
      passes.draw(null, prog.final, [pic.tex, softT.tex, arcT.tex, veilT.tex]);
    },

    dispose() {
      for (const t of outputs) deleteTarget(gl, t);
      freeInner();
      for (const b of [...meshBufs, segBuf]) gl.deleteBuffer(b);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(envT);
    },
  });
};

export default TeslaCoil;
