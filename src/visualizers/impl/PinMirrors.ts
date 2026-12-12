/**
 * Kinetic Pin-Mirrors: a wall of 5,152 mirrors draws with light in the dark (raw WebGL2 + GLSL).
 *
 * Every mirror sits on a pin with a spring and throws its own patch of light, at the angle it
 * really has. The music decides where it goes. The wall draws on a floor of black glass: a ring,
 * a star, the live spectrum, the waveform. In the shots that face the wall the mirrors aim at the
 * lens instead: loud ones blaze, quiet ones keep a faint sheen. Two colours flow across the wall.
 * The kick strikes it from behind and a wave runs through mirrors and drawing alike, the snare
 * snaps the rows like a venetian blind, hi-hats let single mirrors flutter. On a drop all light
 * meets in one point for a bar, and then runs out as a ring.
 *
 * The mirrors are simulated on the CPU: a wave runs through a membrane, every mirror is a damped
 * spring that follows it. There is nothing around them: the only light is what they throw.
 *
 * `?shot=`, `?figure=`, `?look=` and `?focus=1` hold a camera, a drawing, a look and the point.
 *
 * Passes per frame: patches of light (a map of the floor and what is around it) → mirrors (normal,
 * depth) → haze and beams → light → temporal antialiasing → depth of field → bloom and flare → final.
 */
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { Mesh, type P2, type V3 } from '../lib/mesh';
import { pickDropShot } from '../lib/shots';
import { createTarget, deleteTarget, FS_IO, type Program, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
/** Canvas, picture when it is drawn, picture when it is refined over time; slow GPUs step down. */
const QUALITY = [[1, 0.67, 0.8], [1, 0.57, 0.7], [1, 0.48, 0.62], [0.85, 0.5, 0.67], [0.75, 0.5, 0.67]];

// The space in metres: x -10.5..10.5, y 0..11, z 0..20, black on all sides; the mirrors are at z = 0.
const ROOM: V3 = [10.5, 11, 20];
const COLS = 112, ROWS = 46, TILES = COLS * ROWS, PITCH = 0.125;
const HALF_W = (COLS * PITCH) / 2, HALF_H = (ROWS * PITCH) / 2, MID_Y = 3.25;
/** Where all light meets on a drop. */
const SPOT: V3 = [0, 0, 8];
const NEAR = 0.08, FAR = 30;
/** The map of the light: floor, ceiling, left, right and back wall, [x, y, w, h] in texels. */
const MAP_W = 864, MAP_H = 704;
const FACES = [[0, 0, 576, 576], [576, 0, 288, 288], [576, 288, 288, 144], [576, 432, 288, 144], [0, 576, 288, 128]];
const MAT = { mirror: 0, steel: 1 } as const;

// ---------------------------------------------------------------------------------------------
// The uniform block: one list gives both the GLSL and the offsets.

const FIELDS = {
  res: 1,    // output w, h, aspect, frame
  rres: 1,   // render w, h, 1 / w, 1 / h
  jit: 1,    // jitter in clip space x, y (y down), history valid, time
  cam: 1,    // camera, focal length
  camR: 1, camU: 1, camF: 1,
  old: 1, oldR: 1, oldU: 1, oldF: 1,
  sun: 1,    // direction to the light, strength
  colA: 1,   // the two colours that the mirrors give it; exposure
  colB: 1,   // bloom
  lens: 1,   // focus distance, aperture, flare, grain
  fx: 1,     // haze, phase of the dichroic colours, fade, beat
  sweep: 1,  // how the two colours lie across the wall: direction, phase, spread
  floor: 1,  // albedo of the floor, roughness
  tile: 1,   // round, dichroic, brushed, roughness
  hot: 1,    // the light that meets in one point, how much of it
} as const;
type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(FIELDS) as [Field, number][]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += n * 4;
  UBLOCK += `  vec4 ${k};\n`;
}
UBLOCK += '} u;\n';

const f = (x: number) => x.toFixed(4);

// ---------------------------------------------------------------------------------------------
// GLSL. vUv is y-down; q is the picture plane: x * aspect, y up, half the height = 1.

const COMMON = UBLOCK + /* glsl */ `
#define NEAR ${f(NEAR)}
#define FAR ${f(FAR)}
const float PI = 3.14159265;
const vec3 ROOM = vec3(${ROOM.map(f).join(', ')});
const vec2 HALF = vec2(${f(HALF_W)}, ${f(HALF_H)});
const float MID = ${f(MID_Y)};
const float PITCH = ${f(PITCH)};
const ivec2 GRID = ivec2(${COLS}, ${ROWS});
const vec3 SPOT = vec3(${SPOT.map(f).join(', ')});
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float linearZ(float d) { return 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR)); }
/** Interleaved gradient noise: well spread over a pixel's neighbours and over time. */
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }

/** Dichroic glass: its colour depends on the angle. */
vec3 film3(float c) { return 0.5 + 0.5 * cos(6.2832 * (vec3(0.0, 0.33, 0.67) + 1.9 * sqrt(max(1.0 - 0.6 * (1.0 - c * c), 0.0)) + u.fx.y)); }
/** The colour of the mirror at p: two colours that flow across the wall, whiter at a glancing angle. */
vec3 tint(float c, vec2 p) {
  float k = sin(dot((p - vec2(0.0, MID)) / HALF, u.sweep.xy) * u.sweep.w + u.sweep.z);
  vec3 m = mix(u.colA.rgb, u.colB.rgb, smoothstep(-0.75, 0.75, k));
  return mix(m, film3(c), u.tile.y) + 0.3 * p5(1.0 - c);
}
`;

// The state of the mirrors: tilt x, y (the normal is (x, y, 1)), how far it stands out, its number.
const STATE = /* glsl */ `
uniform highp sampler2D stateT;
vec3 place(ivec2 c, float z) { return vec3((vec2(c) + 0.5) * PITCH - HALF + vec2(0.0, MID), z); }
ivec2 cellAt(vec2 p) { return ivec2(floor((p - vec2(0.0, MID) + HALF) / PITCH)); }
bool onGrid(ivec2 c) { return all(greaterThanEqual(c, ivec2(0))) && all(lessThan(c, GRID)); }
/** Mirrors that stand further out throw their shadow on those below. */
float shaded(vec3 p) {
  float s = 1.0;
  for (int i = 1; i <= 3; i++) {
    float dz = 0.055 * float(i);
    ivec2 c = cellAt(p.xy + u.sun.xy / u.sun.z * dz);
    if (onGrid(c)) s = min(s, smoothstep(0.02, -0.02, texelFetch(stateT, c, 0).z - p.z - dz));
  }
  return s;
}
/** Where light that leaves o towards d arrives: distance; the face (0 floor ... 4 back wall). */
float arrive(vec3 o, vec3 d, out int face) {
  vec3 t = vec3((d.x < 0.0 ? -ROOM.x - o.x : ROOM.x - o.x) / d.x, (d.y < 0.0 ? -o.y : ROOM.y - o.y) / d.y, d.z > 0.0 ? (ROOM.z - o.z) / d.z : 1e6);
  if (t.y < t.x && t.y < t.z) { face = d.y < 0.0 ? 0 : 1; return t.y; }
  if (t.x < t.z) { face = d.x < 0.0 ? 2 : 3; return t.x; }
  face = 4;
  return t.z;
}
`;

// The map of the light: where a point of a face is in it.
const MAP = /* glsl */ `
const vec4 FACE[5] = vec4[5](${FACES.map(r => `vec4(${f(r[0] / MAP_W)}, ${f(r[1] / MAP_H)}, ${f(r[2] / MAP_W)}, ${f(r[3] / MAP_H)})`).join(', ')});
vec2 onFace(vec3 p, int face) {
  return face < 2 ? vec2(p.x / ROOM.x * 0.5 + 0.5, p.z / ROOM.z) : face < 4 ? vec2(p.z / ROOM.z, p.y / ROOM.y) : vec2(p.x / ROOM.x * 0.5 + 0.5, p.y / ROOM.y);
}
`;

// --- patches of light ----------------------------------------------------------------------------

const PATCH_VS = COMMON + STATE + MAP + /* glsl */ `
out vec2 q;
out vec2 at;
flat out vec4 col; // colour, softness of the edge
const vec2 CS[6] = vec2[6](vec2(-1.0), vec2(1.0, -1.0), vec2(1.0), vec2(-1.0), vec2(1.0), vec2(-1.0, 1.0));
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  q = at = vec2(0.0); col = vec4(0.0);
  ivec2 c = ivec2(gl_InstanceID % GRID.x, gl_InstanceID / GRID.x);
  vec4 s = texelFetch(stateT, c, 0);
  vec3 p = place(c, s.z), n = normalize(vec3(s.xy, 1.0)), L = u.sun.xyz;
  float nl = dot(n, L);
  vec3 d = 2.0 * nl * n - L;
  if (nl < 0.05 || d.z < 0.03) return;
  float lit = shaded(p + vec3(0.0, 0.0, 0.02));
  if (lit < 0.01) return;
  int face;
  float t = arrive(p, d, face);
  // the edge softens with the distance: the light is not a point, the mirror not quite flat
  float half0 = PITCH * 0.43, pen = t * (0.0069 + u.tile.w * 0.12);
  vec3 x = normalize(cross(vec3(0.0, 1.0, 0.0), n)), y = cross(n, x);
  q = CS[gl_VertexID] * (1.0 + pen / half0);
  vec3 o = p + (x * q.x + y * q.y) * half0;
  vec3 N = face < 2 ? vec3(0.0, 1.0, 0.0) : face < 4 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 0.0, 1.0);
  float off = face == 0 ? 0.0 : face == 1 ? ROOM.y : face == 2 ? -ROOM.x : face == 3 ? ROOM.x : ROOM.z;
  vec3 hit = o + d * ((off - dot(o, N)) / dot(d, N));
  at = onFace(hit, face);
  gl_Position = vec4((FACE[face].xy + at * FACE[face].zw) * 2.0 - 1.0, 0.0, 1.0);
  col = vec4(tint(nl, p.xy) * u.sun.w * lit * abs(dot(d, N)), pen / half0);
}
`;
const PATCH_FS = /* glsl */ `
in vec2 q;
in vec2 at;
flat in vec4 col;
out vec4 fragColor;
${UBLOCK}
void main() {
  if (any(lessThan(at, vec2(0.0))) || any(greaterThan(at, vec2(1.0)))) discard;
  float w = col.w;
  vec2 e = smoothstep(vec2(1.0 + w), vec2(1.0 - w), abs(q));
  float k = mix(e.x * e.y, smoothstep(1.0 + w, 1.0 - w, length(q)), max(u.tile.x, sat1(w - 0.6)));
  // the same light on a larger spot (what the soft edge adds outside, it takes away inside)
  fragColor = vec4(col.rgb * k / max(1.0, w * w), 1.0);
}
`.replace('void main', 'float sat1(float x) { return clamp(x, 0.0, 1.0); }\nvoid main');

// --- mirrors -----------------------------------------------------------------------------------

const GEOM_VS = COMMON + STATE + /* glsl */ `
layout(location = 0) in vec4 aPos; // position, material
layout(location = 1) in vec4 aNrm; // normal, 1: stands on the pin and does not tilt
out vec3 wp;
out vec3 wn;
out vec2 loc;
flat out vec2 vMat; // material, number
void main() {
  wp = aPos.xyz; wn = aNrm.xyz; vMat = vec2(aPos.w, 0.5);
  loc = aPos.xy / (PITCH * 0.43);
  ivec2 cell = ivec2(gl_InstanceID % GRID.x, gl_InstanceID / GRID.x);
  vec4 s = texelFetch(stateT, cell, 0);
  if (aNrm.w < 0.5) {
    vec3 n = normalize(vec3(s.xy, 1.0)), x = normalize(cross(vec3(0.0, 1.0, 0.0), n)), y = cross(n, x);
    mat3 m = mat3(x, y, n);
    wp = m * wp; wn = m * wn;
  }
  wp += place(cell, s.z);
  vMat.y = s.w;
  vec3 p = wp - u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w + u.jit.xy * z;
  gl_Position = vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;
const GEOM_FS = COMMON + /* glsl */ `
in vec3 wp;
in vec3 wn;
in vec2 loc;
flat in vec2 vMat;
layout(location = 0) out vec4 g0; // place on the mirror, number, material
layout(location = 1) out vec4 g1; // normal, how much it varies within the pixel
void main() {
  vec3 n = normalize(wn), dn = fwidth(n);
  g0 = vec4(loc * 0.5 + 0.5, vMat.y, vMat.x / 255.0);
  g1 = vec4(n, min(dot(dn, dn), 1.0));
}
`;

// --- the light -----------------------------------------------------------------------------------

// What a ray meets: black on all sides, but for the light that the mirrors throw there.
const SPACE = MAP + /* glsl */ `
uniform sampler2D mapT;
uniform sampler2D noiseT; // tiling, four independent channels

/** The light itself, as a mirror shows it; nothing else does. rough: how far it is smeared. */
vec3 lamp(vec3 d, float rough) {
  float a2 = max(2.0 - 2.0 * dot(d, u.sun.xyz), 0.0), s = 0.011 + rough * 0.55;
  return vec3(u.sun.w * (0.02 * exp(-a2 * 5.0) + 0.03 * exp(-a2 * 24.0) + 0.14 * exp(-a2 * 260.0) + min(0.0030 / (s * s), 24.0) * exp(-a2 / (s * s))));
}

/** The face that a ray meets. t: how far away. */
vec3 space(vec3 o, vec3 d, float rough, float spread, out float t, out vec3 p, out int face) {
  d += vec3(equal(d, vec3(0.0))) * 1e-5;
  vec3 k = max((ROOM - o) / d, (vec3(-ROOM.x, 0.0, 0.0) - o) / d);
  t = min(k.x, min(k.y, k.z));
  p = o + d * t;
  face = t == k.y ? (d.y < 0.0 ? 0 : 1) : t == k.x ? (d.x < 0.0 ? 2 : 3) : d.z > 0.0 ? 4 : 5;
  if (face == 5) return vec3(0.0);
  float lod = clamp(log2(max(t * spread / 0.036, 1.0)) + rough * 8.0, 0.0, 5.0);
  vec3 e = textureLod(mapT, FACE[face].xy + clamp(onFace(p, face), 0.003, 0.997) * FACE[face].zw, lod).rgb;
  // the point where all light meets lights up its surroundings
  vec3 v = SPOT + vec3(0.0, 0.5, 0.0) - p;
  if (face == 0) e += u.hot.rgb * 0.5 / ((dot(v, v) + 0.4) * sqrt(dot(v, v) + 0.01));
  return e * (face == 0 ? u.floor.x * (0.8 + 0.4 * texture(noiseT, p.xz * 0.05).g) : 0.2) / PI;
}
vec3 seen(vec3 o, vec3 d, float rough, float spread) {
  float t; vec3 p; int face;
  return space(o, d, rough, spread, t, p, face);
}
`;

// Haze: a glow around the wall. The beams of the mirrors are drawn on top of it.
const HAZE_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D depthT;
/** What a point light at p (h: kept from getting too bright) leaves in the air along the ray. */
float glow(vec3 p, vec3 rd, float far, float h) {
  float m = dot(p, rd);
  h = sqrt(max(dot(p, p) - m * m, 0.0) + h * h);
  return (atan((far - m) / h) + atan(m / h)) / h;
}
void main() {
  vec3 ro = u.cam.xyz, ray = viewRay(plane(vUv));
  float rl = length(ray), raw = textureLod(depthT, vUv, 0.0).r;
  vec3 rd = ray / rl, k = max((ROOM - ro) / rd, (vec3(-ROOM.x, 0.0, 0.0) - ro) / rd);
  float room = min(k.x, min(k.y, k.z)), far = raw < 1.0 ? min(room, linearZ(raw) * rl) : room;
  vec3 e = (u.colA.rgb * glow(vec3(-HALF.x * 0.6, MID, 0.8) - ro, rd, far, 1.6) + u.colB.rgb * glow(vec3(HALF.x * 0.6, MID, 0.8) - ro, rd, far, 1.6)) * (0.006 + 0.012 * u.fx.w);
  float g = glow(SPOT + vec3(0.0, 0.2, 0.0) - ro, rd, far, 0.22);
  e += u.hot.rgb * g * g / (g + 1.6) * 0.0013; // falls off faster than plain haze, so that the dark stays dark
  fragColor = vec4(e * u.fx.x, far / rl);
}
`;

// One mirror in four shows its beam, four times as bright.
const BEAM_VS = COMMON + STATE + /* glsl */ `
out vec2 lc;
out vec2 zs;
flat out vec3 col;
const vec2 CS[6] = vec2[6](vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0), vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0));
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  lc = zs = vec2(0.0); col = vec3(0.0);
  int w = GRID.x / 2, i = gl_InstanceID % w, j = gl_InstanceID / w;
  ivec2 c = ivec2(i * 2 + (j * 7 + i * 3) % 2, j * 2 + (i * 5 + j) % 2);
  vec4 s = texelFetch(stateT, c, 0);
  vec3 p = place(c, s.z + 0.02), n = normalize(vec3(s.xy, 1.0)), L = u.sun.xyz;
  float nl = dot(n, L);
  vec3 d = 2.0 * nl * n - L;
  if (nl < 0.05 || d.z < 0.03) return;
  int face;
  float t = arrive(p, d, face);
  vec3 A = p - u.cam.xyz, B = p + d * t - u.cam.xyz;
  float za = dot(A, u.camF.xyz), zb = dot(B, u.camF.xyz);
  const float N = 0.5;
  if (za < N && zb < N) return;
  if (za < N) { A = mix(A, B, (N - za) / (zb - za)); za = N; }
  if (zb < N) { B = mix(B, A, (N - zb) / (za - zb)); zb = N; }
  vec2 a = vec2(dot(A, u.camR.xyz), dot(A, u.camU.xyz)) * u.cam.w / za, e = vec2(dot(B, u.camR.xyz), dot(B, u.camU.xyz)) * u.cam.w / zb;
  vec2 q = CS[gl_VertexID], dir = e - a;
  float l = length(dir);
  dir = l > 1e-5 ? dir / l : vec2(1.0, 0.0);
  float px = 4.0 / (u.rres.y * 0.4), r = mix(0.075 / za, (0.075 + t * 0.006) / zb, q.x) * u.cam.w, wide = max(r, px);
  vec2 at = mix(a, e, q.x) + vec2(-dir.y, dir.x) * q.y * wide;
  gl_Position = vec4(at.x / u.res.z, at.y * FLIP_Y, 0.0, 1.0);
  // depth is linear in 1 / z along the line on the screen
  zs = vec2(mix(1.0 / za, 1.0 / zb, q.x), q.x);
  lc = q;
  vec3 v = normalize(mix(A, B, 0.5));
  float cs = -dot(v, d), g = 0.42, hg = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * cs, 1.5) / (4.0 * PI);
  float through = min(0.13 / max(sqrt(max(1.0 - cs * cs, 0.0)), 0.06), 1.5);
  col = tint(nl, p.xy) * u.sun.w * hg * through * 4.0 * 0.0024 * min(r / wide, 1.0) * u.fx.x;
}
`;
const BEAM_FS = COMMON + /* glsl */ `
in vec2 lc;
in vec2 zs;
flat in vec3 col;
out vec4 fragColor;
uniform sampler2D depthT;
uniform vec2 uSize;
void main() {
  float z = 1.0 / zs.x, d = linearZ(textureLod(depthT, gl_FragCoord.xy / uSize, 0.0).r);
  float k = exp(-3.0 * lc.y * lc.y) - 0.05;
  fragColor = vec4(col * max(k, 0.0) * step(z, d + 0.05) * smoothstep(0.5, 2.5, z), 0.0);
}
`;

const LIGHT_FS = FS_IO + COMMON + STATE + SPACE + /* glsl */ `
uniform sampler2D g0T;
uniform sampler2D g1T;
uniform sampler2D depthT;
uniform sampler2D hazeT;

float ggx(float nh, float a) { float a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (PI * d * d); }

/** The mirrors as the floor sees them: without edges, but each with its own angle; the glass loses them with height. */
vec3 wallInFloor(vec3 p, vec3 d) {
  ivec2 c = cellAt(p.xy);
  if (!onGrid(c)) return vec3(-1.0);
  vec4 s = texelFetch(stateT, c, 0);
  vec3 n = normalize(vec3(s.xy, 1.0)), r = reflect(d, n);
  r.z = abs(r.z);
  return (seen(vec3(p.xy, 0.05), r, 0.05, 0.004) + lamp(r, 0.11)) * tint(max(dot(n, -d), 0.0), p.xy) * 0.75 * exp(-0.4 * p.y);
}

void main() {
  vec2 q = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 ray = viewRay(q), ro = u.cam.xyz, d = normalize(ray), c;
  float rl = length(ray), dz = textureLod(depthT, vUv, 0.0).r, spread = 1.3 / (u.cam.w * u.rres.y);
  float z;
  if (dz < 1.0) {
    z = linearZ(dz);
    vec4 g0 = textureLod(g0T, vUv, 0.0), g1 = textureLod(g1T, vUv, 0.0);
    int mat = int(g0.a * 255.0 + 0.5);
    vec3 p = ro + ray * z, n = normalize(g1.xyz), L = u.sun.xyz;
    ivec2 cell = clamp(cellAt(p.xy), ivec2(0), GRID - 1);
    if (mat == ${MAT.mirror}) {
      vec2 loc = g0.xy * 2.0 - 1.0;
      float id = g0.z;
      bool front = max(abs(loc.x), abs(loc.y)) < 0.93 && dot(n, normalize(vec3(texelFetch(stateT, cell, 0).xy, 1.0))) > 0.98;
      vec3 x = normalize(cross(vec3(0.0, 1.0, 0.0), n)), y = cross(n, x);
      float rough = u.tile.w;
      if (front) {
        // never quite flat, never quite clean, and no two hang exactly alike: a wall of mirrors, not a window
        vec2 own = fract(id * vec2(91.7, 37.3)) - 0.5;
        vec4 w = textureLod(noiseT, loc * 0.08 + id * vec2(17.3, 9.1), max(log2(z * spread * 180.0), 0.0));
        n = normalize(n + (x * (loc.x * 0.045 + own.x * 0.07) + y * (loc.y * 0.045 + own.y * 0.07)) * u.camR.w + (x * (w.r - 0.5) + y * (w.g - 0.5)) * 0.012);
        rough += 0.05 * smoothstep(0.55, 0.95, w.b);
        float br = textureLod(noiseT, vec2(loc.x * 0.02 + id * 3.1, loc.y * 0.9 + id * 7.7), max(log2(z * spread * 900.0), 0.0)).g - 0.5;
        n = normalize(n + y * br * 0.16 * u.tile.z);
      }
      rough = sqrt(min(rough * rough + g1.w * 0.12, 0.25));
      float nv = max(dot(n, -d), 0.02), sh = shaded(p + vec3(0.0, 0.0, 0.004));
      vec3 r = reflect(d, n), f0 = tint(nv, p.xy);
      r.z = max(r.z, 0.02);
      r = normalize(r);
      c = (seen(p, r, rough, 0.004) + lamp(r, rough)) * f0;
      // a wider, weaker lobe: the mirror glows before it blazes
      c += f0 * u.sun.w * ggx(max(dot(n, normalize(L - d)), 0.0), 0.16 + rough) * 0.014 * max(dot(n, L), 0.0) * sh;
      // the further a mirror stands out, the brighter it is
      if (u.camR.w > 0.5) c *= 0.22 + 3.2 * smoothstep(0.045, 0.2, texelFetch(stateT, cell, 0).z);
      if (!front) c *= 0.6;
    } else c = 0.05 * u.sun.w * tint(1.0, p.xy) * max(dot(n, L), 0.0) * shaded(p) / PI; // the pins
    // deep between the mirrors it is dark
    c *= exp(-max(texelFetch(stateT, cell, 0).z - 0.012 - p.z, 0.0) * 13.0);
  } else {
    float t; vec3 p; int face;
    c = space(ro, d, 0.0, spread, t, p, face);
    z = t / rl;
    if (face == 0) {
      // the floor is black glass
      vec4 w = texture(noiseT, p.xz * 0.21), w2 = texture(noiseT, p.xz * 0.035);
      float a = ign(gl_FragCoord.xy) * 6.2832, rr = u.floor.w * (0.35 + 1.2 * w2.g) * sqrt(ign(gl_FragCoord.yx + 31.0));
      vec3 n = normalize(vec3((w.r - 0.5) * 0.010 + cos(a) * rr, 1.0, (w.g - 0.5) * 0.010 + sin(a) * rr));
      vec3 r = reflect(d, n), m = vec3(-1.0);
      r.y = abs(r.y);
      if (r.z < 0.0) { vec3 k = p - r * (p.z / r.z); m = wallInFloor(k, r); }
      if (m.x < 0.0) m = seen(p, r, 0.03, 0.004);
      c += m * (0.09 + 0.91 * p5(1.0 - max(-d.y, 0.0))) * (0.55 + 0.6 * w2.r);
    }
  }
  // the haze is coarse: take it from the texels that lie as far away as this point
  vec2 o = vec2(ign(gl_FragCoord.xy + 17.0), ign(gl_FragCoord.yx + 43.0)) - 0.5;
  ivec2 hs = textureSize(hazeT, 0);
  vec2 hp = vUv * vec2(hs) - 0.5 + o * 0.9, hf = fract(hp);
  ivec2 h0 = ivec2(floor(hp));
  vec4 air = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    ivec2 k = ivec2(i & 1, i >> 1);
    vec4 h = texelFetch(hazeT, clamp(h0 + k, ivec2(0), hs - 1), 0);
    float w = (k.x == 1 ? hf.x : 1.0 - hf.x) * (k.y == 1 ? hf.y : 1.0 - hf.y) + 0.001;
    air += vec4(h.rgb * clamp(z / h.a, 0.0, 2.0), 1.0) * w / (0.02 + abs(h.a - z) / z);
  }
  c += air.rgb / air.a;
  fragColor = vec4(min(c, vec3(90.0)), z);
}
`;

// --- temporal antialiasing -----------------------------------------------------------------------

const TAA_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D litT; // light, depth
uniform sampler2D histT;
vec3 pack(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 unpack(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 0.004); }
vec3 ycc(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), 0.5 * (c.r - c.b), dot(c, vec3(-0.25, 0.5, -0.25))); }
vec3 rgb(vec3 c) { float t = c.x - c.z; return vec3(t + c.y, c.x + c.z, t - c.y); }
void main() {
  vec2 at = (vUv + u.jit.xy * vec2(0.5, -0.5)) * u.rres.xy;
  ivec2 c0 = ivec2(floor(at)), hi = ivec2(u.rres.xy) - 1;
  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0);
  float ws = 0.0, best = 0.0, zn = FAR, z0 = FAR;
  const ivec2 O[5] = ivec2[5](ivec2(0), ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int k = 0; k < 5; k++) {
    ivec2 i = clamp(c0 + O[k], ivec2(0), hi);
    vec2 d = vec2(c0 + O[k]) + 0.5 - at;
    vec4 t = texelFetch(litT, i, 0);
    zn = min(zn, t.a);
    if (k == 0) z0 = t.a;
    vec3 c = ycc(pack(t.rgb));
    float w = exp(-2.4 * dot(d, d));
    sum += c * w; ws += w; best = max(best, w);
    m1 += c; m2 += c * c;
  }
  vec3 cur = sum / ws;
  m1 /= 5.0;
  vec3 sd = sqrt(max(m2 / 5.0 - m1 * m1, 0.0)) * 1.25 + 0.0015;
  float coc = min(u.lens.y * abs(1.0 - u.lens.x / z0), 0.045);
  vec3 p = u.cam.xyz + viewRay(plane(vUv)) * zn - u.old.xyz;
  float z = dot(p, u.oldF.xyz);
  vec2 q = vec2(dot(p, u.oldR.xyz) / u.res.z, -dot(p, u.oldU.xyz)) * u.old.w / z;
  vec2 uv = q * 0.5 + 0.5;
  if (u.jit.z < 0.5 || z < NEAR || any(greaterThan(abs(q), vec2(1.0)))) { fragColor = vec4(unpack(rgb(cur)), coc); return; }
  // Catmull-Rom in five reads: a moving picture stays sharp
  vec2 size = vec2(textureSize(histT, 0)), s = uv * size, tc = floor(s - 0.5) + 0.5, f = s - tc;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f), w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2, a0 = (tc - 1.0) / size, a3 = (tc + 2.0) / size, a12 = (tc + w2 / w12) / size;
  vec4 mid = textureLod(histT, a12, 0.0);
  vec4 h = vec4(textureLod(histT, vec2(a12.x, a0.y), 0.0).rgb, 1.0) * (w12.x * w0.y)
         + vec4(textureLod(histT, vec2(a0.x, a12.y), 0.0).rgb, 1.0) * (w0.x * w12.y)
         + vec4(mid.rgb, 1.0) * (w12.x * w12.y)
         + vec4(textureLod(histT, vec2(a3.x, a12.y), 0.0).rgb, 1.0) * (w3.x * w12.y)
         + vec4(textureLod(histT, vec2(a12.x, a3.y), 0.0).rgb, 1.0) * (w12.x * w3.y);
  vec3 old = ycc(pack(max(h.rgb / h.a, 0.0)));
  vec3 dv = old - m1, k = abs(dv) / sd;
  float far = max(k.x, max(k.y, k.z));
  if (far > 1.0) old = m1 + dv / far;
  // the size of the blur settles in the same way, or the edges would be ragged
  fragColor = vec4(unpack(rgb(mix(old, cur, mix(0.05, 0.16, best)))), mix(mid.a, coc, 0.12));
}
`;

// --- lens and film -------------------------------------------------------------------------------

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
  fragColor = vec4(c / w, 1.0);
}
`;
const FIRST_FS = FS_IO + /* glsl */ `
uniform sampler2D sceneT;
uniform vec2 uPx;
void main() {
  vec3 c = vec3(0.0);
  for (int i = 0; i < 4; i++) c += min(max(textureLod(sceneT, vUv + (vec2(i & 1, i >> 1) - 0.5) * uPx, 0.0).rgb - 0.7, 0.0), vec3(24.0));
  fragColor = vec4(c * 0.25, 1.0);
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
const FLARE_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uStep;
void main() {
  float px = uStep / float(textureSize(src, 0).x), ws = 0.0;
  vec3 c = vec3(0.0);
  for (int i = -7; i <= 7; i++) {
    float w = exp(-0.11 * float(i * i));
    vec3 s = textureLod(src, vUv + vec2(float(i) * px, 0.0), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 1.0, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;
const FINAL_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D softT;
uniform sampler2D bloomT;
uniform sampler2D flareT;
/** The film: Hejl and Burgess-Dawson's curve, display gamma included. */
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), 1.0);
  float r2 = dot(q, q);
  vec4 t = textureLod(sceneT, vUv, 0.0);
  vec3 c = t.rgb;
  // decided at full size: the edge of what is sharp stays sharp
  if (u.lens.y > 0.0) c = mix(c, textureLod(softT, vUv, 0.0).rgb, smoothstep(0.003, 0.012, t.a));
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w + textureLod(flareT, vUv, 0.0).rgb * u.lens.z;
  c *= u.colA.w * (1.0 - 0.5 * smoothstep(0.12, 1.0, r2));
  c = film(c);
  vec2 g = vUv * u.res.xy + fract(u.jit.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.lens.w * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c * u.fx.z, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Small helpers

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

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
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.6) {
      const g = Float32Array.from({ length: cells * cells }, () => Math.random()), k = cells / size;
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
    Math.max(0, c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    Math.max(0, c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    Math.max(0, c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Geometry: one mirror on its pin, square and round

function buildMeshes() {
  const mesh = new Mesh(), range = (add: () => void): [number, number] => { const a = mesh.idx.length; add(); return [a, mesh.idx.length - a]; };
  const w = PITCH * 0.86;
  const pin = () => mesh.sweep([0, 1, 2, 3, 4, 5].map(i => {
    const a = (i / 5) * TAU;
    return { p: [0, 0, 0] as V3, out: [Math.cos(a), Math.sin(a), 0] as V3, up: [0, 0, 1] as V3 };
  }), [[0.0065, -0.3], [0.0065, -0.012]], MAT.steel, 1);
  const disc = (n: number, edge: P2[]) => {
    mesh.sweep(Array.from({ length: n + 1 }, (_, i) => {
      const a = (i / n) * TAU;
      return { p: [0, 0, 0] as V3, out: [Math.cos(a), Math.sin(a), 0] as V3, up: [0, 0, 1] as V3 };
    }), edge, MAT.mirror);
  };
  const r = w / 2;
  /** [square, round], each from close by and from afar. */
  const near = [range(() => { mesh.box([0, 0, 0], [w, w, 0.01], 0.0022, MAT.mirror); pin(); }),
    range(() => { disc(16, [[r, -0.005], [r, 0.0026], [r - 0.0024, 0.005], [0, 0.005]]); pin(); })];
  const far = [range(() => mesh.box([0, 0, 0], [w, w, 0.01], 0, MAT.mirror)), range(() => disc(12, [[r, -0.005], [r, 0.005], [0, 0.005]]))];
  return { mesh, near, far };
}

// ---------------------------------------------------------------------------------------------
// Looks: two colours of light and the mirrors that make them (linear light)

interface Look {
  name: string;
  a: V3; b: V3;
  power: number;
  /** Albedo and roughness of the floor. */
  floor: number; polish: number;
  round: 0 | 1; dichroic: number; brushed: number; rough: number;
  haze: number; exposure: number;
}
const LOOKS: Look[] = [
  { name: 'neon', a: [1, 0.06, 0.42], b: [0.04, 0.42, 1], power: 17, floor: 0.2, polish: 0.03, round: 1, dichroic: 0, brushed: 0, rough: 0.012, haze: 1, exposure: 1 },
  { name: 'gold', a: [1, 0.56, 0.16], b: [1, 0.2, 0.035], power: 17, floor: 0.2, polish: 0.04, round: 0, dichroic: 0, brushed: 1, rough: 0.03, haze: 1, exposure: 1 },
  { name: 'prism', a: [0.5, 0.15, 1], b: [0.08, 0.8, 0.65], power: 15, floor: 0.2, polish: 0.03, round: 1, dichroic: 0.95, brushed: 0, rough: 0.01, haze: 1, exposure: 1 },
  { name: 'ice', a: [0.02, 0.2, 1], b: [0.1, 0.62, 1], power: 17, floor: 0.2, polish: 0.025, round: 1, dichroic: 0, brushed: 0, rough: 0.012, haze: 1, exposure: 1 },
  { name: 'acid', a: [0.12, 1, 0.36], b: [0.02, 0.36, 0.9], power: 14, floor: 0.2, polish: 0.03, round: 1, dichroic: 0, brushed: 0.4, rough: 0.015, haze: 1, exposure: 1 },
  { name: 'ember', a: [1, 0.05, 0.03], b: [0.5, 0.06, 1], power: 19, floor: 0.2, polish: 0.03, round: 1, dichroic: 0, brushed: 0, rough: 0.015, haze: 1, exposure: 1 },
];

// ---------------------------------------------------------------------------------------------
// Shots

type ShotName = 'stage' | 'plan' | 'wall' | 'macro' | 'skim' | 'under' | 'low' | 'side' | 'reverse';
/** Where a drawing lands: on the floor, on the back wall, or straight in the lens. */
type Screen = 'floor' | 'back' | 'lens';
interface Shot {
  name: ShotName;
  calm: boolean;
  weight: number;
  exposure: number;
  focus: V3; aperture: number;
  /** How much of the haze this shot wants (1 when left out). */
  haze?: number;
  /** Narrow screens step back until this much (metres to the side) fits. */
  width: number;
  /** Close enough to see the pins and the bevels. */
  close?: boolean;
  /** What the mirrors aim at in this shot (the floor when left out). */
  on?: Screen;
  view(s: number, m: number): { pos: V3; look: V3; foc: number };
}
const SHOTS: Shot[] = [
  { name: 'stage', calm: true, weight: 3, exposure: 1, focus: [0, 2, 4], aperture: 0, width: 7.6,
    view: (s, m) => ({ pos: [m * (4 - 2.4 * s), 6 - 0.6 * s, 17.6 - 1.2 * s], look: [0, 1.7, 4.6], foc: 2.1 }) },
  { name: 'plan', calm: true, weight: 2.4, exposure: 1, focus: [0, 0, 8], aperture: 0, width: 5,
    view: (s, m) => ({ pos: [m * (2.2 - 1.6 * s), 9 - 0.3 * s, 16 - 0.8 * s], look: [0, 0.4, 6.6], foc: 1.6 }) },
  { name: 'wall', on: 'lens', haze: 0.5, calm: true, weight: 2, exposure: 0.8, focus: [0, 3.25, 0], aperture: 0, width: 5,
    view: (s, m) => ({ pos: [m * (2.6 - 1.4 * s), 1.9 + 0.5 * s, 8.8 - 1 * s], look: [m * 0.2, 3.2, 0], foc: 2.1 }) },
  { name: 'macro', on: 'lens', close: true, haze: 0.35, calm: true, weight: 1.6, exposure: 1, focus: [0, 3, 0.08], aperture: 0.03, width: 0.75,
    view: (s, m) => ({ pos: [m * (2.75 - 0.8 * s), 2.55 + 0.15 * s, 1.55 - 0.1 * s], look: [m * 1.45, 3.05, 0], foc: 2.1 }) },
  { name: 'skim', on: 'lens', haze: 0.7, calm: false, weight: 1.6, exposure: 1, focus: [0, 3.6, 0.1], aperture: 0.014, width: 2,
    view: (s, m) => ({ pos: [m * (5 - 0.7 * s), 2.1 + 0.5 * s, 1.9 + 0.2 * s], look: [-m * 0.6, 3.2, 0], foc: 1.7 }) },
  { name: 'under', haze: 0.7, calm: false, weight: 1.8, exposure: 0.7, focus: [0, 3, 2], aperture: 0, width: 3.4,
    view: (s, m) => ({ pos: [m * (5.6 - 0.8 * s), 0.9 + 0.5 * s, 8.2 - 0.6 * s], look: [-m * 1.2, 3, 0], foc: 1.45 }) },
  { name: 'low', calm: true, weight: 2, exposure: 1, focus: [0, 1.4, 4], aperture: 0, width: 5,
    view: (s, m) => ({ pos: [m * (2.6 - 1.6 * s), 1.9 + 0.4 * s, 14.8 - 1 * s], look: [0, 2, 2.4], foc: 1.85 }) },
  { name: 'side', calm: false, weight: 1.8, exposure: 1, focus: [0, 2, 5], aperture: 0, width: 4,
    view: (s, m) => ({ pos: [m * 8.6, 3.6 + 0.7 * s, 12.6 - 1.6 * s], look: [-m * 0.8, 1.6, 3.8], foc: 1.6 }) },
  { name: 'reverse', on: 'back', calm: false, weight: 1.4, exposure: 1.1, focus: [0, 3, 14], aperture: 0, width: 6,
    view: (s, m) => ({ pos: [m * (4.2 - 1.4 * s), 1.5 + 0.3 * s, 5.8 + 0.8 * s], look: [0, 3.8, 20], foc: 1.5 }) },
];

// ---------------------------------------------------------------------------------------------
// Drawings: where the mirror at (x, y), -1..1, sends its patch of sunlight

interface Draw {
  /** The camera, for drawings that are made in the lens. */
  eye: V3;
  /** Rings that run outwards from the middle of the wall: how far each one is (0..1.3), how bright. */
  rings: { at: number; e: number }[];
  /** Counts how many mirrors have the light in the lens. */
  glare: number;
  /** Grows with the music: turns and drifts. */
  turn: number;
  drift: number;
  pulse: number;
  level: number;
  spec: Float32Array;
  wave: Float32Array;
  left: Float32Array;
  right: Float32Array;
}
interface Figure {
  weight?: number;
  name: string;
  calm: boolean;
  /** Too shapeless for loud music. */
  onlyCalm?: boolean;
  on?: Screen;
  /** Writes the place in space to `o`, and how far the mirror stands out to o[3]. */
  aim(x: number, y: number, i: number, j: number, d: Draw, o: Float64Array): void;
}
const CZ = 8; // the middle of the drawings on the floor
const WAVE = 128;
const BANDS = COLS / 4, MIDDLE = BANDS / 2;
/** Four columns a band: low notes at the left, or (folded) in the middle. */
const band = (d: Draw, i: number) => d.spec[Math.min(31, Math.floor(((Math.floor(i / 4) + 0.5) / BANDS) * 32))];
const folded = (d: Draw, i: number) => d.spec[Math.min(31, Math.floor((Math.abs(Math.floor(i / 4) + 0.5 - MIDDLE) / MIDDLE) * 32))];
/** Where its light lands, -1..1: each band a bar with a gap beside it. */
const column = (i: number) => (Math.floor(i / 4) + 0.5) / MIDDLE - 1 + ((i % 4) - 1.5) * 0.0125;
/** Where each mirror hangs: its angle around the middle, and how far out (0..1). */
const ANGLE = new Float32Array(TILES), RADIUS = new Float32Array(TILES);
for (let k = 0; k < TILES; k++) {
  const x = (((k % COLS) + 0.5) / COLS) * 2 - 1, y = ((Math.floor(k / COLS) + 0.5) / ROWS) * 2 - 1;
  ANGLE[k] = Math.atan2(y, x);
  RADIUS[k] = Math.hypot(x, y) / Math.SQRT2;
}
const at = (a: Float32Array, s: number) => { const x = clamp(s) * (a.length - 1), i = Math.floor(x); return lerp(a[i], a[Math.min(a.length - 1, i + 1)], x - i); };
const FIGURES: Figure[] = [
  { name: 'sea', calm: true, onlyCalm: true, aim: (x, y, _i, _j, d, o) => {
    // a sheet of light that folds like the light at the bottom of a pool
    const t = d.drift;
    const a = Math.sin(x * 4.1 + t * 0.9 + 1.7 * Math.sin(y * 2.3 + t * 0.6)), b = Math.sin(y * 5.3 - t * 0.7 + 1.9 * Math.sin(x * 2.9 - t * 0.5)), c = Math.sin((x + y) * 6.1 + t * 1.3);
    const k = 0.75 + 0.5 * d.level;
    o[0] = x * 6.6 + k * (a + 0.5 * c); o[1] = 0; o[2] = CZ + y * 4.6 + k * (b - 0.5 * c); o[3] = 0.05 * (a * b + 1);
  } },
  { name: 'ring', calm: true, aim: (_x, _y, i, j, d, o) => {
    const a = ANGLE[j * COLS + i], r = RADIUS[j * COLS + i], v = at(d.spec, Math.abs(a) / Math.PI);
    const R = 2.3 + 1.25 * d.pulse + (r - 0.5) * 0.5 + v * v * 1.2 * r, b = a + 0.25 * Math.sin(d.turn * 0.7);
    o[0] = Math.cos(b) * R * 1.25; o[1] = 0; o[2] = CZ + Math.sin(b) * R; o[3] = 0.04 + 0.16 * v * r;
  } },
  { name: 'star', calm: false, aim: (_x, _y, i, j, d, o) => {
    const a = ANGLE[j * COLS + i], r = RADIUS[j * COLS + i], n = 5;
    const s = Math.abs((((a * n) / TAU + 0.25 * n) % 1 + 1) % 1 - 0.5) * 2; // 1 at the points
    const R = (1.5 + (2.4 + 1.5 * d.pulse) * Math.pow(s, 1.4)) * (0.9 + 0.2 * r), b = a + d.turn * 0.5;
    o[0] = Math.cos(b) * R * 1.15; o[1] = 0; o[2] = CZ + Math.sin(b) * R; o[3] = 0.03 + 0.16 * s * r;
  } },
  { name: 'spectrum', calm: false, aim: (_x, _y, i, j, d, o) => {
    const v = band(d, i);
    o[0] = column(i) * 7.4; o[1] = 0; o[2] = 13.2 - ((j + 0.5) / ROWS) * (0.35 + 8.8 * v); o[3] = 0.02 + 0.22 * v;
  } },
  { name: 'wave', calm: true, aim: (x, y, _i, _j, d, o) => {
    const w = at(d.wave, x * 0.5 + 0.5);
    const k = y - w * 0.8;
    o[0] = x * 7.2; o[1] = 0; o[2] = CZ - w * 3.6 + y * 0.2; o[3] = 0.02 + 0.22 * Math.exp(-k * k * 28);
  } },
  { name: 'spiral', calm: false, aim: (_x, _y, i, j, d, o) => {
    const a = ANGLE[j * COLS + i], r = RADIUS[j * COLS + i], n = 3;
    const arm = (Math.round((a / TAU) * n) / n) * TAU, off = a - arm;
    const R = 0.5 + r * (3.7 + 1.5 * d.pulse), b = arm + off * 0.16 + r * 3.4 - d.turn;
    o[0] = Math.cos(b) * R * 1.2; o[1] = 0; o[2] = CZ + Math.sin(b) * R; o[3] = 0.02 + 0.12 * (1 - r);
  } },
  { name: 'scope', calm: false, aim: (_x, _y, i, j, d, o) => {
    // left against right, as on an old vectorscope
    const k = (j * COLS + i) % d.left.length, l = d.left[k], r = d.right[k];
    o[0] = clamp((l - r) * 9, -8, 8); o[1] = 0; o[2] = CZ - clamp((l + r) * 4.2, -5, 5); o[3] = 0.05;
  } },
  { name: 'lights', calm: true, aim: (x, y, i, j, d, o) => {
    // fifteen lights, a band each: the louder, the smaller and the brighter
    const a = Math.min(4, Math.floor((i / COLS) * 5)), b = Math.min(2, Math.floor((j / ROWS) * 3)), v = d.spec[Math.min(31, (b * 5 + a) * 2 + 1)];
    const u = (x * 0.5 + 0.5) * 5 - a - 0.5, w = (y * 0.5 + 0.5) * 3 - b - 0.5, r = 0.3 + 1.1 * (1 - v);
    o[0] = (a - 2) * 3 + u * 2 * Math.sqrt(1 - 2 * w * w) * r; o[1] = 0; o[2] = 4.7 + b * 3.5 + w * 2 * Math.sqrt(1 - 2 * u * u) * r; o[3] = 0.02 + 0.16 * v;
  } },
  { name: 'organ', calm: false, on: 'back', aim: (_x, _y, i, j, d, o) => {
    const v = folded(d, i);
    o[0] = column(i) * 8; o[1] = 0.6 + ((j + 0.5) / ROWS) * (0.3 + 7 * v); o[2] = ROOM[2]; o[3] = 0.02 + 0.2 * v;
  } },
  { name: 'halo', calm: true, on: 'back', aim: (_x, _y, i, j, d, o) => {
    const a = ANGLE[j * COLS + i], r = RADIUS[j * COLS + i], v = at(d.spec, Math.abs(Math.abs(a) / Math.PI - 0.5) * 2);
    const R = 2.6 + 0.7 * d.pulse + (r - 0.5) * 0.3 + v * v * 1.8 * r;
    o[0] = Math.cos(a) * R * 1.3; o[1] = 4.6 + Math.sin(a) * R; o[2] = ROOM[2]; o[3] = 0.04 + 0.16 * v * r;
  } },
  // in the lens: g = 1 is the light itself, at 0 the mirror shows the dark
  { name: 'bars', calm: false, on: 'lens', aim: (_x, y, i, _j, d, o) => {
    const v = folded(d, i);
    glint(clamp((v * 1.75 - 1 - y) * 9 + 0.5), d, o);
  } },
  { name: 'ripple', calm: true, on: 'lens', aim: (x, y, i, j, d, o) => {
    const r = RADIUS[j * COLS + i];
    let g = clamp(1.4 - Math.abs(r - 0.3 - 0.07 * Math.sin(d.drift * 0.9 + 3 * ANGLE[j * COLS + i])) * 34);
    // a band that wanders over the wall
    const w = (x * 0.85 + y * 0.35 - 1.15 * Math.sin(d.drift * 0.45)) * 9;
    g = Math.max(g, Math.min(1, 1.5 * Math.exp(-w * w)));
    for (const q of d.rings) { const k = (r - q.at) / (0.02 + 0.09 * q.e); g = Math.max(g, Math.min(1, 1.8 * Math.exp(-k * k))); }
    glint(g, d, o);
  } },
  { name: 'trace', calm: true, on: 'lens', aim: (x, y, _i, _j, d, o) => {
    const k = (y - at(d.wave, x * 0.5 + 0.5) * 0.9) * 6.5;
    glint(Math.min(1, 1.5 * Math.exp(-k * k)), d, o);
  } },
  { name: 'bloom', calm: false, on: 'lens', aim: (_x, _y, i, j, d, o) => {
    const k = j * COLS + i, v = at(d.spec, Math.abs(ANGLE[k]) / Math.PI);
    glint(clamp((0.12 + 0.66 * v * (1 + 0.5 * d.pulse) - RADIUS[k]) * 14 + 0.5) * clamp(RADIUS[k] * 12 - 0.8), d, o);
  } },
];
/** Aims at the lens for as far as g says; the rest of the way the mirror turns aside. */
function glint(g: number, d: Draw, o: Float64Array) {
  const off = 1 - g;
  o[0] = d.eye[0]; o[1] = d.eye[1] + 5.5 * off; o[2] = d.eye[2] + 0.5 * off; o[3] = 0.02 + 0.2 * g;
  d.glare += g;
}

// ---------------------------------------------------------------------------------------------

interface GBuffer { fbo: WebGLFramebuffer; g0: WebGLTexture; g1: WebGLTexture; depth: WebGLTexture; w: number; h: number }

const PinMirrors: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'pinmirrors', {
    patch: { vs: PATCH_VS, fs: PATCH_FS },
    geom: { vs: GEOM_VS, fs: GEOM_FS },
    haze: { fs: HAZE_FS, textures: ['depthT', 'noiseT'] },
    beam: { vs: BEAM_VS, fs: BEAM_FS },
    light: { fs: LIGHT_FS, textures: ['g0T', 'g1T', 'depthT', 'hazeT'] },
    taa: { fs: TAA_FS, textures: ['litT', 'histT'] },
    half: { fs: HALF_FS, textures: ['srcT'] },
    dof: { fs: DOF_FS, textures: ['srcT'] },
    first: { fs: FIRST_FS, textures: ['sceneT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'softT', 'bloomT', 'flareT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // What most passes read keeps a texture unit of its own.
  const STATE_UNIT = 8, MAP_UNIT = 9, NOISE_UNIT = 10, DEPTH_UNIT = 11;
  const sampler = (p: Program, name: string, unit: number) => { passes.use(p); gl.uniform1i(p.loc(name), unit); };
  for (const p of [prog.patch, prog.geom, prog.beam, prog.light]) sampler(p, 'stateT', STATE_UNIT);
  sampler(prog.light, 'mapT', MAP_UNIT);
  sampler(prog.light, 'noiseT', NOISE_UNIT);
  sampler(prog.beam, 'depthT', DEPTH_UNIT);
  const onUnit = (unit: number, tex: WebGLTexture) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.activeTexture(gl.TEXTURE0);
  };

  const noiseT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(256));
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  onUnit(NOISE_UNIT, noiseT);

  const stateT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, stateT);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, COLS, ROWS);
  setSampling(gl, 'nearest');
  onUnit(STATE_UNIT, stateT);

  // The map of the light, with smaller copies for rough reflections and the light it sends back.
  const mapT: Target = { tex: gl.createTexture()!, fbo: gl.createFramebuffer()!, w: MAP_W, h: MAP_H };
  gl.bindTexture(gl.TEXTURE_2D, mapT.tex);
  gl.texStorage2D(gl.TEXTURE_2D, 8, gl.getExtension('EXT_color_buffer_float') ? gl.R11F_G11F_B10F : gl.RGBA16F, MAP_W, MAP_H);
  setSampling(gl, 'trilinear');
  gl.bindFramebuffer(gl.FRAMEBUFFER, mapT.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, mapT.tex, 0);
  onUnit(MAP_UNIT, mapT.tex);

  const { mesh, near, far } = buildMeshes();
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
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mesh.idx), gl.STATIC_DRAW);
  });
  const emptyVao = passes.vertexArray(() => {});

  // --- render targets --------------------------------------------------------------------------
  let W = 2, H = 2, aspect = 1, rw = 1, rh = 1;
  let outputs: Target[] = [], inner: Target[] = [], gbuf: GBuffer | null = null;
  let downs!: Target[], ups!: Target[], hist!: Target[], halfT!: Target, softT!: Target, flares!: Target[], hazeT!: Target, litT!: Target;
  let cur = 0, tick = 0, histOk = false;
  let quality = 0, slowT = 0, slowN = 0, before = 0, steps = 0, settled = false;

  function gBuffer(w: number, h: number): GBuffer {
    const fbo = gl.createFramebuffer()!;
    const tex = (format: number, where: number) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
      setSampling(gl, 'nearest');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, where, gl.TEXTURE_2D, t, 0);
      return t;
    };
    const g = { fbo, g0: tex(gl.RGBA8, gl.COLOR_ATTACHMENT0), g1: tex(gl.RGBA16F, gl.COLOR_ATTACHMENT1), depth: tex(gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT), w, h };
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    return g;
  }

  function freeInner() {
    for (const t of inner) deleteTarget(gl, t);
    inner = [];
    if (!gbuf) return;
    gl.deleteFramebuffer(gbuf.fbo);
    for (const t of [gbuf.g0, gbuf.g1, gbuf.depth]) gl.deleteTexture(t);
    gbuf = null;
  }

  function buildInner() {
    freeInner();
    const [, s, o] = QUALITY[quality];
    rw = Math.max(2, Math.ceil(W * s));
    rh = Math.max(2, Math.ceil(H * s));
    const tex = (w: number, h: number, filter: 'linear' | 'nearest' = 'linear') => {
      const t = createTarget(gl, Math.ceil(w), Math.ceil(h), 'rgba16f', filter);
      inner.push(t);
      return t;
    };
    hist = [tex(W * o, H * o), tex(W * o, H * o)];
    gbuf = gBuffer(rw, rh);
    hazeT = tex(rw * 0.4, rh * 0.4);
    litT = tex(rw, rh, 'nearest');
    histOk = false;
  }

  /** Lowers the resolution while frames come too late, as long as that helps. */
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
    const tex = (d: number, fmt: TargetFormat = 'rgba16f') => {
      const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), fmt);
      outputs.push(t);
      return t;
    };
    halfT = tex(0.5);
    softT = tex(0.5);
    downs = [4, 8, 16, 32, 64].map(k => tex(1 / k));
    ups = [4, 8, 16, 32].map(k => tex(1 / k));
    flares = [tex(1 / 8), tex(1 / 8)];
    buildInner();
  }

  // --- the mirrors -----------------------------------------------------------------------------
  const tiltX = new Float32Array(TILES), tiltY = new Float32Array(TILES), out = new Float32Array(TILES);
  const velX = new Float32Array(TILES), velY = new Float32Array(TILES), velO = new Float32Array(TILES);
  const aimX = new Float32Array(TILES), aimY = new Float32Array(TILES), aimO = new Float32Array(TILES);
  /** The membrane behind the pins: its height and speed. */
  const skin = new Float32Array(TILES), skinV = new Float32Array(TILES);
  const state = new Float32Array(TILES * 4);
  for (let i = 0; i < TILES; i++) state[i * 4 + 3] = Math.random();
  let sun: V3 = [0, 0.8, 0.6];
  /** Rows that snap one after another: how long ago, upwards or downwards, how hard. */
  const snaps: { age: number; up: boolean; power: number }[] = [];
  let met = 0, glare = 0;

  /** Where every mirror should point: the normal halfway between the light and its target. */
  const o = new Float64Array(4);
  function aim(fig: Figure, d: Draw, focus: number, burst: number, first: number, every: number) {
    const [lx, ly, lz] = sun;
    let hits = 0;
    const ring = burst > 0 ? 1 - (1 - burst) ** 2 : 0, fade = burst > 0 ? clamp((1 - burst) * 2.5) : 0;
    d.glare = 0;
    for (let j = first; j < ROWS; j += every) {
      const y = ((j + 0.5) / ROWS) * 2 - 1, py = MID_Y + y * HALF_H;
      for (let i = 0, k = j * COLS; i < COLS; i++, k++) {
        const x = ((i + 0.5) / COLS) * 2 - 1, px = x * HALF_W;
        fig.aim(x, y, i, j, d, o);
        // after a drop: a ring of light that runs out across the floor and up the sides
        if (fade > 0) {
          const id = state[k * 4 + 3], a = id * TAU, q = 0.3 + 13 * ring * (0.82 + 0.18 * ((id * 53) % 1));
          o[0] = lerp(o[0], SPOT[0] + Math.cos(a) * q, fade);
          o[1] = lerp(o[1], 0, fade);
          o[2] = lerp(o[2], Math.max(0.6, SPOT[2] + Math.sin(a) * q), fade);
          o[3] = lerp(o[3], 0.28 * (1 - ring), fade);
        }
        // a drop: all light to one point, from the middle outwards
        const f = focus > 0 ? clamp(focus * 2.2 - RADIUS[k] * 1.13) : 0;
        if (f > 0) {
          const s = f * f * (3 - 2 * f), id = state[k * 4 + 3];
          o[0] = lerp(o[0], SPOT[0] + (id - 0.5) * 0.24, s);
          o[1] = lerp(o[1], SPOT[1], s);
          o[2] = lerp(o[2], SPOT[2] + (((id * 37) % 1) - 0.5) * 0.24, s);
          o[3] = lerp(o[3], 0.1 * (x * x + y * y), s);
        }
        let dx = o[0] - px, dy = o[1] - py, dz = o[2];
        const l = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        dx = dx * l + lx; dy = dy * l + ly; dz = dz * l + lz;
        aimX[k] = dx / dz;
        aimY[k] = dy / dz;
        aimO[k] = 0.05 + o[3];
        if (focus > 0.01) {
          // does its light arrive?
          const nx = tiltX[k], ny = tiltY[k], n2 = 2 * (nx * lx + ny * ly + lz) / (nx * nx + ny * ny + 1);
          const rx = n2 * nx - lx, ry = n2 * ny - ly, rz = n2 - lz;
          const bx = SPOT[0] - px, by = SPOT[1] - py, bz = SPOT[2], m = bx * rx + by * ry + bz * rz;
          if (bx * bx + by * by + bz * bz - m * m < 0.16) hits++;
        }
      }
    }
    met = (hits * every) / TILES;
    glare = (d.glare * every) / TILES;
  }

  /** One step of the membrane and of every spring; stable up to h = 1 / 56. */
  function step(h: number, reach: number) {
    const c2 = 39 * 39 * h, drag = Math.exp(-h * 1.7), hold = 26 * h;
    for (let j = 0, k = 0; j < ROWS; j++) {
      for (let i = 0; i < COLS; i++, k++) {
        const s = skin[k];
        const l = i ? skin[k - 1] : s, r = i < COLS - 1 ? skin[k + 1] : s, d = j ? skin[k - COLS] : s, u = j < ROWS - 1 ? skin[k + COLS] : s;
        skinV[k] = (skinV[k] + (l + r + d + u - 4 * s) * c2 - s * hold) * drag;
      }
    }
    for (const s of snaps) {
      const from = s.age * 130, to = (s.age + h) * 130;
      s.age += h;
      for (let n = Math.ceil(from); n < to && n < ROWS; n++) {
        const j = s.up ? n : ROWS - 1 - n, v = (Math.floor(j / 3) % 2 ? 1 : -1) * 4.2 * s.power * reach;
        for (let i = 0; i < COLS; i++) { velY[j * COLS + i] += v; velO[j * COLS + i] += Math.abs(v) * 0.12; }
      }
    }
    // 2.6 turns a second when let go, and it settles in about three
    const gain = 2.4 * reach, stiff = 270 * h, damp = Math.exp(-h * 13), stiffO = 190 * h, dampO = Math.exp(-h * 9);
    for (let j = 0, k = 0; j < ROWS; j++) {
      for (let i = 0; i < COLS; i++, k++) {
        skin[k] += skinV[k] * h;
        const gx = (i < COLS - 1 ? skin[k + 1] : skin[k]) - (i ? skin[k - 1] : skin[k]), gy = (j < ROWS - 1 ? skin[k + COLS] : skin[k]) - (j ? skin[k - COLS] : skin[k]);
        velX[k] = (velX[k] + (aimX[k] - gx * gain - tiltX[k]) * stiff) * damp;
        velY[k] = (velY[k] + (aimY[k] - gy * gain - tiltY[k]) * stiff) * damp;
        velO[k] = (velO[k] + (aimO[k] + skin[k] - out[k]) * stiffO) * dampO;
        tiltX[k] = clamp(tiltX[k] + velX[k] * h, -1.3, 1.3);
        tiltY[k] = clamp(tiltY[k] + velY[k] * h, -1.3, 1.3);
        out[k] = clamp(out[k] + velO[k] * h, 0.03, 0.42);
      }
    }
  }

  /** The further away the drawing, the further a blow throws its light. */
  const reach = () => (shot().on === 'lens' ? 1 : shot().on === 'back' ? 0.28 : 0.4);

  /** A blow from behind at (x, y), -1..1, r mirrors wide. */
  function blow(x: number, y: number, r: number, power: number) {
    const cx = (x * 0.5 + 0.5) * COLS, cy = (y * 0.5 + 0.5) * ROWS;
    for (let j = 0, k = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++, k++) {
      const d2 = ((i - cx) ** 2 + (j - cy) ** 2) / (r * r);
      if (d2 > 9) continue;
      const v = power * Math.exp(-d2);
      skinV[k] += 2.6 * v;
      // the mirrors feel it at once; the membrane needs a moment
      velX[k] += ((i - cx) / r) * 3.4 * v * reach();
      velY[k] += ((j - cy) / r) * 3.4 * v * reach();
    }
  }
  /** A blow along the left (-1) or right edge. */
  function edge(side: number, power: number) {
    for (let j = 0, k = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++, k++) {
      const d = side < 0 ? i : COLS - 1 - i;
      if (d > 9) continue;
      const v = power * Math.exp((-d * d) / 10);
      skinV[k] += 2.2 * v;
      velX[k] -= side * 2.6 * v * reach();
    }
  }
  function flutter(count: number, power: number) {
    for (let n = 0; n < count; n++) {
      const k = Math.floor(Math.random() * TILES);
      velX[k] += rnd(-9, 9) * power * reach();
      velY[k] += rnd(-9, 9) * power * reach();
    }
  }

  // --- animation state -------------------------------------------------------------------------
  // `?shot=`, `?figure=`, `?look=` hold one of them, `?focus=1` the point of light (tuning, preview capture).
  const params = new URLSearchParams(window.location.search);
  const index = (list: readonly { name: string }[], key: string) => list.findIndex(s => s.name === params.get(key));
  const lockedShot = index(SHOTS, 'shot'), lockedFig = index(FIGURES, 'figure'), lockedLook = index(LOOKS, 'look'), lockedFocus = params.get('focus') === '1';
  let shotIdx = Math.max(0, lockedShot), figIdx = lockedFig >= 0 ? lockedFig : FIGURES.findIndex(g => g.on === SHOTS[shotIdx].on && g.name !== 'sea'), look = lockedLook >= 0 ? lockedLook : Math.floor(rnd(0, LOOKS.length));
  let shotTime = 0, move = 0, mirror = 1, beatsInShot = 0, figTime = 0, lookTime = 0;
  let pendingCut = -1, cutFade = 0, quick = 0;
  let energy = 0, level = 0, pulse = 0, shake = 0, calmMix = 1, eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, sinceDrop = 99;
  let lev: [number, number] = [0, 0], blowSide = 1;
  /** A drop: how far the mirrors have turned to one point, how long still, how bright it is; then how far the ring has run. */
  let focus = 0, focusLeft = 0, heat = 0, burst = 0, eye = 1;
  const draw: Draw = {
    turn: rnd(0, TAU), drift: rnd(0, 100), eye: [0, 3, 9], rings: [], glare: 0, pulse: 0, level: 0, spec: new Float32Array(32), wave: new Float32Array(WAVE),
    left: new Float32Array(1728), right: new Float32Array(1728),
  };
  const lo = new Float32Array(32).fill(0.1), hi = new Float32Array(32).fill(0.5);
  const shot = () => SHOTS[shotIdx];

  function pick<T extends { weight?: number }>(list: readonly T[], now: number, ok: (x: T) => boolean): number {
    const pool = list.map((x, i) => ({ x, i })).filter(({ x, i }) => i !== now && ok(x));
    let r = Math.random() * pool.reduce((a, p) => a + (p.x.weight ?? 1), 0);
    for (const p of pool) if ((r -= p.x.weight ?? 1) <= 0) return p.i;
    return pool[0]?.i ?? now;
  }
  /** The light on the floor and the wall itself take turns, mostly. */
  function nextShot(calm: boolean) {
    const turn = Math.random() < 0.75;
    return pick(SHOTS, shotIdx, s => (!calm || s.calm) && (!turn || (s.on === 'lens') !== (shot().on === 'lens')));
  }

  function nextFigure(calm: boolean) {
    if (lockedFig >= 0) return;
    figIdx = pick(FIGURES, figIdx, g => g.on === shot().on && (calm ? g.calm : !g.onlyCalm));
    figTime = 0;
  }

  function enterShot(i: number, calm: boolean) {
    const was = shot().on;
    shotIdx = i;
    shotTime = 0;
    beatsInShot = 0;
    move = 0;
    mirror = Math.random() < 0.5 ? -1 : 1;
    histOk = false;
    // the drawing changes with the shot when it is made elsewhere, or has been there for a while
    if (shot().on !== was || figTime > 4) nextFigure(calm);
  }

  function nextLook() {
    lookTime = 0;
    if (lockedLook >= 0) return;
    look = (look + 1 + Math.floor(rnd(0, LOOKS.length - 1))) % LOOKS.length;
    histOk = false;
  }

  function dropHit(audio: AudioFrame) {
    sinceDrop = 0;
    shake = 1;
    // one bar: all light to one point
    const beat = audio.beat.confidence >= 0.3 && audio.beat.period > 0 ? audio.beat.period : 0.5;
    focusLeft = clamp(beat * (audio.beat.divisor === 2 ? 2 : 4), 1.5, 2.6);
    blow(0, 0, 14, 1.6);
    if (lockedShot < 0) enterShot(pickDropShot(SHOTS, ['stage', 'plan'], shotIdx), false);
  }

  /** It lets go: a ring of light runs out from the point. */
  function release() {
    quick = 16;
    burst = 0.001;
    shake = 1;
    blow(0, 0, 10, 1.8);
    flutter(500, 0.8);
    nextLook();
    nextFigure(false);
  }

  // --- audio -----------------------------------------------------------------------------------
  /** 32 log-spaced spectrum bars, each in its own auto range; the waveform from a rising zero. */
  function readSound(audio: AudioFrame, sens: number, dt: number) {
    const s = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
    const fall = 1 - Math.exp(-dt / 0.14), up = 1 - Math.exp(-dt / 1.5), down = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(260, i / 32)), b = Math.max(a + 1, Math.floor(2 * Math.pow(260, (i + 1) / 32)));
      const x = audio.silent ? 0 : avg(s, a, b) / 255;
      lo[i] = x < lo[i] ? x : lo[i] + (x - lo[i]) * up;
      hi[i] = x > hi[i] ? x : hi[i] + (x - hi[i]) * down;
      const v = clamp(((x - lo[i]) / Math.max(0.14, hi[i] - lo[i])) * Math.min(1, x * 2.5) * sens);
      draw.spec[i] = v > draw.spec[i] ? v : draw.spec[i] + (v - draw.spec[i]) * fall;
    }
    const x = audio.waveformFloat({ fftSize: 2048 });
    let z = 1;
    while (z < 700 && !(x[z - 1] < 0 && x[z] >= 0)) z++;
    const soft = 1 - Math.exp(-dt / 0.055);
    for (let i = 0; i < WAVE; i++) {
      let m = 0;
      for (let j = 0; j < 20; j++) m += x[z + i * 10 + j] ?? 0;
      const want = audio.silent ? 0.12 * Math.sin(i * 0.09 + draw.drift) : clamp((m / 20) * sens * 1.7, -1, 1);
      draw.wave[i] += (want - draw.wave[i]) * soft;
    }
    const st = audio.stereo();
    for (let i = 0; i < draw.left.length; i++) {
      const a = i * 0.00364 * 2; // in silence: a slow figure of eight
      const l = audio.silent ? 0.35 * Math.sin(a + draw.drift * 0.2) : st.left[i] * sens, r = audio.silent ? 0.35 * Math.sin(a * 2) : st.right[i] * sens;
      draw.left[i] += (l - draw.left[i]) * 0.6;
      draw.right[i] += (r - draw.right[i]) * 0.6;
    }
    let l = 0, r = 0;
    for (let i = 0; i < st.left.length; i += 4) { l += st.left[i] * st.left[i]; r += st.right[i] * st.right[i]; }
    const n = st.left.length / 4;
    l = Math.sqrt(l / n); r = Math.sqrt(r / n);
    const mid = (l + r) / 2, k = 1 - Math.exp(-dt / 0.08);
    lev = [l, r].map((v, i) => lev[i] + ((audio.silent ? 0 : clamp((mid + (v - mid) * 2.5) * 3 * sens, 0, 1.2)) - lev[i]) * k) as [number, number];
  }

  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.13;
    calmMix += ((calm ? 1 : 0) - calmMix) * (1 - tau(0.8));
    const rms = audio.silent ? 0 : audio.level.rms;
    energy += (Math.min(1, rms * sens * 2.2) - energy) * (1 - tau(0.5));
    level += (Math.min(1, rms * sens * 2.2) - level) * (1 - tau(0.09));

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
    if (drop > 0.6 && dropArmed && !calm && energy > 0.28 && sinceDrop > 12) { dropArmed = false; dropHit(audio); }
    if (drop < 0.25) dropArmed = true;

    const burning = focusLeft > 0 || lockedFocus;
    if (beatHit(audio)) {
      const raw = beatStrength(audio), p = Math.min(1, raw * sens), one = audio.beat.barBeat === 0;
      const back = audio.beat.divisor === 2 ? audio.beat.barBeat === 2 : audio.beat.barBeat % 2 === 1;
      pulse = Math.max(pulse, p);
      if (draw.rings.length < 6) draw.rings.push({ at: 0, e: clamp(0.35 + p) });
      if (raw >= STRONG_BEAT) {
        beatsInShot++;
        shake = Math.max(shake, 0.35 * p);
        if (!burning) {
          if (back) { // both edges, each as hard as its channel: the waves meet
            const m = Math.max(0.15, (lev[0] + lev[1]) / 2);
            edge(-1, p * clamp(lev[0] / m, 0.2, 1.6));
            edge(1, p * clamp(lev[1] / m, 0.2, 1.6));
          } else blow((blowSide = -blowSide) * (one ? 0 : rnd(0.25, 0.65)), one ? 0 : rnd(-0.5, 0.5), one ? 8 : 5, p * (one ? 1.15 : 1));
          // on the bar, or on the next beat when no bar is heard
          const hold = (quick > 0 ? 2.6 : energy > 0.45 ? 6.5 : 9) / clamp(speed, 0.4, 2);
          if (lockedShot < 0 && beatsInShot >= 3 && shotTime > (one ? hold : hold + 2)) {
            if (lookTime > 32) nextLook();
            enterShot(nextShot(false), false);
          } else if (figTime > (one ? 5 : 7) || (FIGURES[figIdx].onlyCalm && pulse > 0.5)) nextFigure(false);
        } else blow(0, 0, 12, 0.5 * p);
        if (quick > 0) quick--;
      } else if (p > 0.06) blow(rnd(-0.6, 0.6), rnd(-0.6, 0.6), 7, 0.5 * p);
    }
    const snare = audio.onsets.snare, hat = audio.onsets.hat;
    if (snare.hit && !burning) {
      const p = clamp(snare.strength / 1.5) * Math.min(1, sens) * (calm ? 0.35 : 1);
      if (p > 0.3 && snaps.length < 3) snaps.push({ age: 0, up: Math.random() < 0.5, power: p * (shot().on ? 1 : 0.55) });
    }
    for (let i = snaps.length - 1; i >= 0; i--) if (snaps[i].age > 0.5) snaps.splice(i, 1);
    if (hat.hit) flutter(Math.round(48 * clamp(hat.strength / 1.5) * Math.min(1.5, sens)), burning ? 0.4 : 1);

    pulse *= tau(0.18);
    shake *= tau(0.16);

    // the point of light, and the ring after it
    if (focusLeft > 0) { focusLeft -= dt; if (focusLeft <= 0) release(); }
    focus += ((burning ? 1 : 0) - focus) * (1 - tau(burning ? 0.22 : 0.06));
    if (!burning && focus < 0.005) focus = 0;
    if (burst > 0 && (burst += dt / 1.1) >= 1) burst = 0;
    if (focus === 0) met = 0;
    heat += (met * met - heat) * (1 - tau(focus > 0.5 ? 0.25 : 0.12));

    // the drawings turn and drift with the music
    draw.pulse = pulse;
    draw.level = level;
    for (const q of draw.rings) { q.at += dt * 0.95; q.e *= tau(1.1); }
    if (draw.rings.length && draw.rings[0].at > 1.3) draw.rings.shift();
    draw.turn += dt * speed * (0.1 + 0.4 * level) * (1 - 0.6 * calmMix);
    draw.drift += dt * speed * (0.3 + 0.45 * level);
    figTime += dt;
    lookTime += dt;

    if (calm && !burning) {
      quick = 0;
      if (figTime > 14 / Math.max(0.3, speed)) nextFigure(true);
      if (lockedShot < 0 && pendingCut < 0 && shotTime > 18 / Math.max(0.3, speed)) pendingCut = nextShot(true);
    }
    if (pendingCut >= 0) {
      cutFade += dt / 0.7;
      if (cutFade >= 1) { enterShot(pendingCut, calm); pendingCut = -1; }
    } else cutFade = Math.max(0, cutFade - dt / 0.9);
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, dt: number, scale: number, hue: number) {
    const s = shot(), k = LOOKS[look];
    const v = s.view(Math.min(1.6, move), mirror);
    draw.eye = v.pos;
    const pos: V3 = [v.pos[0] + 0.02 * Math.sin(time * 0.43) + shake * 0.014 * Math.sin(time * 47),
      v.pos[1] + 0.015 * Math.sin(time * 0.57) + shake * 0.014 * Math.cos(time * 41), v.pos[2]];
    const F = norm(sub(v.look, pos)), R = norm(cross(F, [0, 1, 0])), Up = cross(R, F);
    // a narrow screen takes a wider lens, so that what matters still fits
    const fits = (aspect * len(sub(v.look, pos))) / s.width;
    const foc = Math.min(v.foc, Math.max(fits, v.foc * 0.34)) * clamp(scale, 0.5, 3) * (1 + 0.01 * pulse);

    const h = heat, colA = hueRotate(k.a, hue), colB = hueRotate(k.b, hue);
    const want = (s.on === 'lens' ? 1.5 / (1 + 10 * glare) : 1) / (1 + 0.6 * h);
    eye += (want - eye) * (1 - Math.exp(-dt / (want < eye ? 0.1 : 0.5)));

    const set = (n: Field, values: ArrayLike<number>) => U.set(values, AT[n]);
    for (let i = 0; i < 4; i++) U.copyWithin(AT.old + i * 4, AT.cam + i * 4, AT.cam + i * 4 + 4);
    tick = (tick + 1) % 4096;
    set('res', [W, H, aspect, tick]);
    set('rres', [rw, rh, 1 / rw, 1 / rh]);
    const j = (tick % 12) + 1;
    set('jit', [((halton(j, 2) - 0.5) * 2) / rw, ((halton(j, 3) - 0.5) * 2) / rh, histOk ? 1 : 0, time % 1000]);
    set('cam', [...pos, foc]);
    set('camR', [...R, s.on === 'lens' ? 0.16 : 1]); // w: how far each mirror is off
    set('camU', [...Up, 0]);
    set('camF', [...F, 0]);
    set('sun', [...sun, k.power * (s.on === 'lens' ? 1 : 0.86 + 0.42 * pulse)]);
    set('colA', [...colA, k.exposure * s.exposure * eye * 1.15]);
    set('colB', [...colB, 0.12 + 0.03 * pulse]);
    set('lens', [dot(sub(s.focus, pos), F), s.aperture, 0.16 + 0.1 * pulse, 0.035]);
    set('fx', [k.haze * (s.haze ?? 1) * (1 + 2 * focus), draw.drift * 0.025 + 0.35, 1 - clamp(cutFade), pulse]);
    const a = draw.turn * 0.35;
    set('sweep', [Math.cos(a), Math.sin(a), draw.drift * 0.3, 1.5]);
    set('floor', [k.floor, 0, 0, k.polish]);
    set('tile', [k.round, k.dichroic, k.brushed, k.rough]);
    set('hot', [...colA.map((c, i) => (0.5 + 0.5 * Math.max(c, colB[i])) * 26 * h) as V3, h]);
  }

  // --- drawing ---------------------------------------------------------------------------------
  function geometry(g: GBuffer) {
    const tile = (shot().close ? near : far)[LOOKS[look].round];
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.fbo);
    gl.viewport(0, 0, g.w, g.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(gl.CW); // offscreen passes are upside down
    passes.use(prog.geom);
    gl.bindVertexArray(meshVao);
    if (shot().on !== 'back') {
      gl.drawElementsInstanced(gl.TRIANGLES, tile[1], gl.UNSIGNED_SHORT, tile[0] * 2, TILES);
    }
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
  }

  // the mirrors start where they point
  aim(FIGURES[figIdx], draw, 0, 0, 0, 1);
  tiltX.set(aimX); tiltY.set(aimY); out.set(aimO);

  return app.instance({
    resize: build,

    frame({ audio, settings, dt, time }) {
      if (time > 1.2) adapt(dt);
      if (!outputs.length || !gbuf) return;
      const sens = settings.sensitivity, speed = settings.speed;
      readSound(audio, sens, dt);
      readAudio(audio, sens, dt, speed);
      shotTime += dt;
      move += dt * speed * (0.03 + 0.035 * energy);
      sun = norm([0.16 * Math.sin(draw.drift * 0.05), 0.8, 0.6]);
      aim(FIGURES[figIdx], draw, focus, burst, tick & 1, 2);
      const n = Math.max(1, Math.ceil(dt / 0.0175));
      for (let i = 0; i < n; i++) step(dt / n, reach());
      for (let k = 0; k < TILES; k++) { state[k * 4] = tiltX[k]; state[k * 4 + 1] = tiltY[k]; state[k * 4 + 2] = out[k]; }
      gl.activeTexture(gl.TEXTURE0 + STATE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, stateT);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, COLS, ROWS, gl.RGBA, gl.FLOAT, state);
      gl.activeTexture(gl.TEXTURE0);
      writeUniforms(time, dt, settings.scale, settings.hueShift);
      ubo.upload();

      passes.drawInstanced(mapT, prog.patch, emptyVao, 6, TILES, { clear: true, additive: true });
      gl.activeTexture(gl.TEXTURE0 + MAP_UNIT);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.activeTexture(gl.TEXTURE0);
      geometry(gbuf);
      passes.draw(hazeT, prog.haze, [gbuf.depth, noiseT]);
      onUnit(DEPTH_UNIT, gbuf.depth);
      passes.use(prog.beam);
      gl.uniform2f(prog.beam.loc('uSize'), hazeT.w, hazeT.h);
      passes.drawInstanced(hazeT, prog.beam, emptyVao, 6, TILES / 4, { additive: true });
      passes.draw(litT, prog.light, [gbuf.g0, gbuf.g1, gbuf.depth, hazeT.tex]);
      cur = 1 - cur;
      const pic = hist[cur];
      passes.draw(pic, prog.taa, [litT.tex, hist[1 - cur].tex]);
      histOk = true;
      if (shot().aperture) {
        passes.draw(halfT, prog.half, [pic.tex]);
        passes.draw(softT, prog.dof, [halfT.tex]);
      }
      passes.use(prog.first);
      gl.uniform2f(prog.first.loc('uPx'), 0.5 / downs[0].w, 0.5 / downs[0].h);
      passes.draw(downs[0], prog.first, [pic.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[1].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);
      passes.draw(null, prog.final, [pic.tex, softT.tex, ups[0].tex, flares[1].tex]);
    },

    dispose() {
      for (const t of outputs) deleteTarget(gl, t);
      freeInner();
      deleteTarget(gl, mapT);
      for (const b of meshBufs) gl.deleteBuffer(b);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(stateT);
    },
  });
};

export default PinMirrors;
