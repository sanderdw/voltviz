/**
 * Code Rain. Code falls through a dark hall onto black water. The glyphs hang still in a
 * lattice and only the light falls through them, one cell at a time, as on an old phosphor
 * screen. That makes the rain a place: the camera walks its aisles, circles it and looks up into it.
 *
 * Kicks push the rain down and send a shock wave through the glyphs and the water. Snares corrupt
 * a layer of the lattice in red, hats rewrite single cells, and every column listens to its own
 * band. A drop stops time: the code bursts, hangs in the air while the camera swings around it,
 * and falls back into place.
 *
 * Passes: mirror (the same lattice upside down, half size) → floor (water that reflects it) →
 * code (added on top) → the shared film chain (bloom, flare, grade).
 *
 * URL parameters: shot=aisle|hall|orbit|rise|skim|crane|macro, figure=rain|core|crown,
 * look=code|cyber|amber|ice, drop=1 (a drop every eight seconds).
 */
import { createFilm, filmPrograms, FilmQuality, hueRotate } from '../lib/film';
import { Score, smooth, TAU } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { createCamera } from '../lib/shots';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, uploadCanvas, type Target } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

const ROWS = 30;
/** The water only needs the lower part of the rain. */
const MIRROR_ROWS = 17;
/** Column spacing and row height: the endless hall you walk through, and the island you circle. */
const WALK = [0.56, 0.43] as const, ISLAND = [0.36, 0.345] as const;
const ISLAND_RADIUS = 7.2;
const WAVES = 5;
const MAX_PIXELS = 2560 * 1440;
/** Render scale and columns along each side of the hall, from best to fastest. */
const QUALITY = [[1, 60], [0.85, 54], [0.7, 48], [0.55, 42]] as const;

const FIELDS = [
  'res',  // canvas W, H, aspect, time
  'cam',  // position, tan(half fov)
  'camR', // right, aperture
  'camU', // up, sideways drift of the water
  'camF', // forward, focus distance
  'lens', // 1: aisles, 2: island; depth of field in the film (unused), flare, grain
  'colA', // code colour, exposure
  'colB', // intruder colour, bloom
  'colH', // head colour, haze
  'jit',  // column spacing, row height, -, grain seed
  'fx',   // split between the two colours, burst, fade, level
  'lat',  // first column x, z, columns per side, scale
  'rain', // phase, mutation phase, density, brightness
  'fig',  // core, crown, hall, core shape
  'core', // cos, sin (yaw), cos, sin (pitch)
  'snr',  // row, half height, strength, seed
  'hat',  // seed, share of the cells, strength, core radius
] as const;
const S_WAVE = FIELDS.length, S_EQ = S_WAVE + WAVES, SLOTS = S_EQ + 16;
const slot = Object.fromEntries(FIELDS.map((name, i) => [name, i])) as Record<(typeof FIELDS)[number], number>;

const COMMON = /* glsl */ `
layout(std140) uniform U {
  vec4 ${FIELDS.join(', ')};
  vec4 wave[${WAVES}]; // x, z, radius, strength
  vec4 eq[16];
} u;
const float ROWS = ${ROWS}.0;
uint hash(int x, int y, int z) {
  uint h = uint(x) * 0x8da6b343u ^ uint(y) * 0xd8163841u ^ uint(z) * 0xcb1ab31fu;
  h ^= h >> 15; h *= 0x2c1b3c6du; h ^= h >> 12; h *= 0x297a2d39u; h ^= h >> 15;
  return h;
}
float unit(uint h) { return float(h >> 8) / 16777216.0; }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float band(float t) { int i = int(clamp(t, 0.0, 0.999) * 64.0); return u.eq[i >> 2][i & 3]; }
// The lit row of one falling drop, and in y the length of its trail
vec2 drop(ivec2 w, int n) {
  uint h = hash(w.x, w.y, 11 + n);
  float len = mix(6.0, 23.0, unit(h));
  float cycle = ROWS + len + 24.0 * unit(h * 0x9e3779b1u);
  float at = u.rain.x * mix(0.6, 1.4, unit(h * 0x85ebca6bu)) + 977.0 * unit(h * 0xc2b2ae35u);
  return vec2(floor(ROWS - mod(at, cycle)), len);
}
`;

const CODE_VS = COMMON + /* glsl */ `
uniform float uMirror; // 1: upside down, below the water
uniform float uHeight; // target height in pixels
out vec2 vQ;
flat out vec3 vC;
flat out vec3 vG; // atlas cell, mip level
flat out float vSoft;

float box(vec3 p, float r) { vec3 d = abs(p) - r; return length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0); }

void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // a dark cell draws nothing
  vQ = vec2(0.0); vC = vec3(0.0); vG = vec3(0.0); vSoft = 0.0;

  int n = int(u.lat.z), cell = gl_VertexID / 6, r = gl_InstanceID;
  ivec2 w = ivec2(u.lat.xy) + ivec2(cell % n, cell / n);
  // walking: four columns out of nine are left open as an aisle
  if (u.lens.x == 1.0 && ((w.x + 2) % 9 + 9) % 9 < 4) return;
  float S = u.jit.x, H = u.jit.y, row = float(r);
  vec3 p = vec3((float(w.x) + 0.5) * S, (row + 0.75) * H, (float(w.y) + 0.5) * S);
  vec3 away = p - u.cam.xyz;
  if (dot(away, u.camF.xyz) < 0.3 && uMirror < 0.5) return;

  uint hc = hash(w.x, w.y, 0), hr = hash(w.x, w.y, r + 100);
  float own = unit(hc), id = unit(hr);
  bool island = u.lens.x > 1.5;
  if (island && length(p.xz) > ${ISLAND_RADIUS.toFixed(1)} * u.lat.w * (0.72 + 0.28 * own)) return;
  float level = band(own);

  // the rain: light that falls through the column
  float L = 0.0, W = 0.0, red = 0.0;
  if (unit(hc * 0x9e3779b1u) < u.rain.z) {
    for (int k = 0; k < 2; k++) {
      vec2 d = drop(w, k);
      float up = row - d.x;
      if (up < 0.0) continue;
      L += exp(-up * 3.8 / d.y) * (0.12 + 0.88 * id * id);
      if (up < 0.5) W += 1.0;
    }
  }
  L *= 0.5 + 1.1 * level;
  W *= 0.42 + 1.03 * level;

  // a solid hidden in the rain: the cells on its skin keep their light
  if (u.fig.x > 0.001) {
    vec3 q = p - vec3(0.0, 4.7 * u.lat.w, 0.0);
    float R = u.hat.w * u.lat.w;
    vec3 out3 = normalize(q);
    q.xz = mat2(u.core.x, -u.core.y, u.core.y, u.core.x) * q.xz;
    q.yz = mat2(u.core.z, -u.core.w, u.core.w, u.core.z) * q.yz;
    float ball = length(q) - R, cube = box(q, R * 0.78);
    float ring = length(vec2(length(q.xz) - R, q.y)) - R * 0.3;
    float s = u.fig.w < 1.0 ? mix(ball, cube, u.fig.w) : mix(cube, ring, u.fig.w - 1.0);
    s /= u.lat.w;
    float skin = exp(-s * s * 16.0) * (0.45 + 0.55 * smoothstep(-0.5, 0.6, -dot(out3, normalize(away))));
    // the solid is opaque: what stands behind it is dark
    vec3 c = vec3(0.0, 4.7 * u.lat.w, 0.0) - u.cam.xyz, dir = normalize(away);
    float along = dot(c, dir), miss = length(c - dir * along);
    float hidden = uMirror < 0.5 ? smoothstep(R * 1.02, R * 0.85, miss) * smoothstep(-0.3, 0.6, length(away) - along) : 0.0;
    skin *= 1.0 - hidden;
    float still = mix(1.0, s < 0.0 ? 0.0 : 0.34 * (1.0 - 0.94 * hidden), u.fig.x);
    L = L * still + skin * u.fig.x * (0.4 + 1.1 * id) * (0.7 + 1.2 * level);
    W = W * still + skin * u.fig.x * step(0.9, id) * 0.9;
  }

  // the crown: a round wall of code, as high as the spectrum (bass in front, treble behind)
  if (u.fig.y > 0.001) {
    float x = (length(p.xz) / u.lat.w - 4.9) / 0.27;
    float skin = exp(-x * x), top = 1.5 + 21.0 * band(abs(atan(p.x, p.z)) / 3.1416 * 0.92);
    float filled = smoothstep(top + 0.5, top - 0.5, row), edge = exp(-(row - top) * (row - top) * 1.6);
    // the near half stands in front of the far half
    float facing = 0.35 + 0.65 * smoothstep(0.4, -0.6, dot(normalize(p.xz), normalize(away.xz)));
    L = L * mix(1.0, 0.2, u.fig.y) + u.fig.y * skin * filled * facing * (0.22 + 1.1 * id) * (0.55 + 0.6 * row / top);
    W = W * mix(1.0, 0.25, u.fig.y) + u.fig.y * skin * edge * facing * 1.5;
  }

  // a corridor: only its two walls, with a pillar of light every seventh column
  bool wall = false;
  if (u.fig.z > 0.5) {
    wall = w.x == -4 || w.x == 3;
    bool roof = r == 9 && w.x > -4 && w.x < 3;
    if (!(wall && r < 10) && !roof) return;
    float pillar = (w.y % 7 + 7) % 7 == 0 ? 1.0 : 0.0;
    L = L * 1.25 + 0.09 + pillar * (0.35 + 0.8 * level);
    if (roof) { L *= 0.5; W *= 0.4; }
  }

  // kicks: a sphere of pressure that lights and moves every glyph it passes
  vec3 push = vec3(0.0);
  float air = 1.0 - 0.75 * max(u.fig.x, u.fig.y); // a figure keeps the space around it dark
  for (int k = 0; k < ${WAVES}; k++) {
    vec4 q = u.wave[k];
    if (q.w < 0.004) continue;
    vec3 d = p - vec3(q.x, 1.6, q.y);
    float dist = length(d), x = (dist - q.z) / (island ? 0.34 : 0.62);
    float front = q.w * exp(-x * x);
    // seen from outside, the whole shell adds up along the line of sight: light fewer cells
    if (island) { L += front * 1.2 * air * step(0.72, id); W += front * front * 0.6 * air * step(0.9, id); }
    else { L += front * 1.7 * (0.35 + 0.65 * id); W += front * front * 0.75 * step(0.35, id); }
    push += d / max(dist, 0.3) * front * 0.55;
  }

  // snares: a corrupted layer, torn sideways
  float layer = u.snr.z * smoothstep(1.0, 0.7, abs(row - u.snr.x) / max(u.snr.y, 0.5));
  if (layer > 0.01) {
    float tear = unit(hash(r, int(u.snr.w), 5)) - 0.5;
    push += u.camR.xyz * tear * layer * 1.5;
    // the cells are repaired one by one: a cross-fade from red to green would turn brown
    if (unit(hr * 0x9e3779b1u) < layer * 2.6) {
      red = 1.0;
      L = max(L * 0.3, (0.25 + layer) * 1.2 * mix(0.35, 1.0, air) * step(island ? 0.74 : 0.45, id));
      W *= 0.2;
    }
  }

  // hats: single cells are overwritten
  if (u.hat.z > 0.01 && unit(hash(w.x + int(u.hat.x), r, w.y)) < u.hat.y) W += 1.6 * u.hat.z;

  L *= u.rain.w; W *= u.rain.w;
  // the far side of the island recedes, or its glyphs would drown the near ones
  float fog = island ? exp(-max(dot(away, u.camF.xyz) + dot(u.cam.xyz, u.camF.xyz) + 5.0, 0.0) * 0.15)
                     : exp(-length(away) * 0.07 / max(u.lat.w, 0.6));
  // the lattice ends in the dark, never at an edge
  float rim = float(n) * S * 0.5;
  vec2 mid = (vec2(u.lat.xy) + float(n) * 0.5) * S;
  vec2 e = abs(p.xz - mid) / rim;
  fog *= (island ? 1.0 : smoothstep(1.0, 0.78, max(e.x, e.y))) * smoothstep(ROWS, ROWS - 9.0, row);
  if ((L + W) * fog < 0.006) return;

  // the drop: everything flies apart, tumbling, and hangs there
  float burst = u.fx.y, turn = 0.0;
  if (burst > 0.001) {
    vec3 rnd = vec3(unit(hr * 0x9e3779b1u), unit(hr * 0x85ebca6bu), unit(hr * 0xc2b2ae35u)) - 0.5;
    vec3 c = p - vec3(0.0, 4.2, 0.0);
    p += (normalize(c + 0.01) * 1.25 + rnd * 2.6) * burst;
    p.y = max(p.y, 0.12);
    turn = rnd.x * 9.0 * burst;
  }
  p += push;

  away = p - u.cam.xyz;
  vec3 view = away;
  if (uMirror > 0.5) view.y = -p.y - u.cam.y;
  float z = dot(view, u.camF.xyz);
  if (z < 0.3) return;

  // Each glyph turns towards the camera around its own column. On a wall it lies flat.
  vec2 a = normalize(away.xz + 1e-4);
  vec3 right = wall ? vec3(0.0, 0.0, w.x < 0 ? -1.0 : 1.0) : vec3(-a.y, 0.0, a.x);
  vec3 up = vec3(0.0, 1.0, 0.0);
  float ct = cos(turn), st = sin(turn);
  vec3 r2 = right * ct + up * st;
  up = up * ct - right * st;

  // Smaller than a pixel: keep the size and lose light. Out of focus: grow and lose light.
  float half0 = H * 0.5, perM = uHeight * 0.5 / (u.cam.w * z), px = 2.0 * half0 * perM;
  float coc = u.camR.w * abs(1.0 - u.camF.w / z) * uHeight;
  float grow = max(1.0, 1.7 / px) + min(coc, uHeight * 0.05) / px;
  float gain = fog * smoothstep(0.3, 1.1, z) / (grow * grow);
  vSoft = smoothstep(0.25, 1.1, grow - 1.0);

  const vec2 Q[6] = vec2[6](vec2(-1, -1), vec2(1, -1), vec2(-1, 1), vec2(-1, 1), vec2(1, -1), vec2(1, 1));
  vec2 corner = Q[gl_VertexID % 6];
  vQ = vec2(corner.x, -corner.y) * grow;
  vec3 at = view;
  vec3 off = (r2 * corner.x + up * corner.y) * half0 * grow;
  if (uMirror > 0.5) off.y = -off.y;
  at += off;

  int glyph = int(hash(w.x, r, w.y + 57 * int(u.rain.y * (0.25 + 1.5 * id * id) + own * 60.0)) % 64u);
  vG = vec3(float(glyph & 7), float(glyph >> 3), clamp(log2(64.0 / max(px, 1.0)) + 1.4 * vSoft, 0.0, 3.0));

  float side = smoothstep(-0.75, 0.75, ((p.x - mid.x) * u.camR.x + (p.z - mid.y) * u.camR.z - (p.y - 4.0)) / 9.0);
  vec3 tint = mix(u.colA.rgb, u.colB.rgb, clamp(max(red, side * u.fx.x), 0.0, 1.0));
  vec3 head = mix(u.colH.rgb, u.colB.rgb, clamp(red * 0.7 + side * u.fx.x * 0.45, 0.0, 1.0));
  // dim code is deeper in colour than bright code, as phosphor is
  vC = (tint * L * mix(0.45, 1.0, min(L, 1.0)) * 1.5 + head * W * 3.4) * gain;

  float cx = dot(at, u.camR.xyz), cy = dot(at, u.camU.xyz), cz = max(dot(at, u.camF.xyz), 0.05);
  gl_Position = vec4(cx / u.res.z, cy * FLIP_Y, 0.0, cz * u.cam.w);
}
`;

const CODE_FS = /* glsl */ `
uniform sampler2D atlasT;
in vec2 vQ;
flat in vec3 vC;
flat in vec3 vG;
flat in float vSoft;
out vec4 fragColor;
void main() {
  vec2 q = vQ * 0.5 + 0.5;
  float ink = 0.0;
  if (q == clamp(q, 0.0, 1.0)) ink = textureLod(atlasT, (vG.xy + clamp(q, 0.02, 0.98)) / 8.0, vG.z).r;
  // far out of focus a glyph is only a soft disc
  if (vSoft > 0.0) {
    float grow = 1.0 + vSoft * 2.0;
    float disc = 0.42 * smoothstep(1.0, 0.55, length(vQ) / grow);
    ink = mix(ink, disc * grow * 0.7, vSoft);
  }
  fragColor = vec4(vC * ink, 0.0);
}
`;

const FLOOR_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D mirrorT;
vec3 look(vec2 uv) { return textureLod(mirrorT, clamp(uv, 0.001, 0.999), 0.0).rgb; }
void main() {
  vec2 sc = vec2((vUv.x * 2.0 - 1.0) * u.res.z, 1.0 - vUv.y * 2.0) * u.cam.w;
  vec3 ray = normalize(u.camF.xyz + sc.x * u.camR.xyz + sc.y * u.camU.xyz);
  // haze: the light of the rain in the air, thickest at the horizon
  vec3 haze = u.colA.rgb * u.colH.w * (0.25 + 0.75 * exp(-abs(ray.y) * 5.0));
  vec3 c = haze;
  if (ray.y < -0.002) {
    float t = -u.cam.y / ray.y;
    vec2 p = u.cam.xz + ray.xz * t;
    float near = exp(-t * 0.055), S = u.jit.x;
    vec2 slope = vec2(0.0);
    vec3 lit = vec3(0.0);
    // a slow swell, so that the reflection is never a perfect copy
    slope += 0.007 * vec2(sin(p.x * 1.7 + p.y * 0.6 + u.camU.w), cos(p.y * 1.9 - p.x * 0.5 - u.camU.w * 0.8));
    // the shock wave runs over the water too
    for (int k = 0; k < ${WAVES}; k++) {
      vec4 q = u.wave[k];
      if (q.w < 0.004) continue;
      vec2 d = p - q.xy;
      float dist = max(length(d), 0.05), r = sqrt(max(q.z * q.z - 2.56, 0.0)), x = dist - r;
      float env = q.w * exp(-x * x * 1.6);
      slope += d / dist * env * 0.045 * sin(x * 6.0);
      lit += u.colA.rgb * env * 0.10;
    }
    // every drop that lands leaves a ring
    if (t < 16.0 && u.fig.z < 0.5 && (u.lens.x < 1.5 || length(p) < ${ISLAND_RADIUS.toFixed(1)} * u.lat.w)) {
      ivec2 w = ivec2(floor(p / S));
      for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
        ivec2 a = w + ivec2(i, j);
        if (unit(hash(a.x, a.y, 0) * 0x9e3779b1u) >= u.rain.z) continue;
        vec2 d = p - (vec2(a) + 0.5) * S;
        float past = -drop(a, 0).x; // rows since it hit the water
        if (past < 0.0 || past > 9.0) continue;
        float age = past / 9.0, dist = max(length(d), 0.01), x = (dist - age * S * 1.3) / (0.05 + 0.0025 * t);
        float ring = exp(-x * x) * (1.0 - age) * (1.0 - age);
        slope += d / dist * ring * 0.03;
        lit += u.colA.rgb * ring * 0.55 * u.rain.w;
      }
    }
    // the reflection, smeared towards the viewer as on any wet floor
    vec2 bend = vec2(dot(slope, u.camR.xz) / u.res.z, dot(slope, u.camF.xz)) * (0.35 + 0.9 * near);
    float smear = 0.004 + 0.017 * near;
    vec3 m = vec3(0.0);
    for (int k = 0; k < 7; k++) {
      float s = (float(k) - 2.0) / 4.0;
      m += look(vUv + bend + vec2(0.0, s * smear * 1.6));
    }
    float fresnel = 0.26 + 0.74 * pow(1.0 + ray.y, 4.0);
    c = haze * 0.55 + m / 7.0 * fresnel * 0.95 + lit * near;
  }
  fragColor = vec4(c, 0.0);
}
`;

/**
 * The alphabet: strokes through points on a 5 × 7 grid (xyxy…), several strokes per glyph. Drawn
 * here and not with a font, because a device without Japanese fonts would show empty boxes.
 */
const GLYPHS = [
  '0040 403122 212516', '4003 2126', '2021 030141 41431526', '0141 2125 0545', '0242 3036 3205', '014145 4536 202306',
  '0241 0544 1036', '1002 1141 412516', '1003 0242 322516', '014145 0545', '0242 1013 30331526', '0011 0213 064441',
  '0141 412206 2446', '0342 4233 101546', '0012 402516', '1003 104132 322506 1234', '0012 2022 412516', '1030 0242 222516',
  '1016 1344', '0242 20231506', '1131 0545', '0141 412306 1245', '2021 0141 412305 2326 3445', '1106 3146',
  '1015 1545 1342', '0141 412516', '031245', '0141 2026 1304 3344', '0141 4123 1235', '1031 1233 0546',
  '200546 3446', '400516 1135', '1040 0343 2025 2545', '0241 4133 1126', '014146 0343 0646', '1030 0242 422516',
  '1013 40431526', '101306 3035 3544', '1016 1643', '01414505 0501', '0301 0141 41431526', '0112 064542',
  '0110304145361605 0501', '112026 1636', '011030414206 0646', '004022 224345361605', '300444 3036',
  '4000 0003 03334445361605', '004016', '0343 2125', '0242 0444', '2122 2425', '400346', '004306', '0145 4105 2026', '2026 0646',
].map(g => g.split(' ').map(stroke => stroke.match(/../g)!.map(([x, y]) => [Number(x), Number(y)])));

function drawAtlas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  ctx.fillRect(0, 0, 512, 512);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 5.6;
  ctx.lineCap = ctx.lineJoin = 'round';
  for (let i = 0; i < 64; i++) {
    // the last eight are the first ones in mirror writing
    const mirrored = i >= GLYPHS.length || i % 3 === 1;
    const x0 = (i & 7) * 64 + 16, y0 = (i >> 3) * 64 + 11;
    ctx.beginPath();
    for (const stroke of GLYPHS[i % GLYPHS.length]) {
      stroke.forEach(([x, y], k) => {
        const px = x0 + (mirrored ? 4 - x : x) * 8, py = y0 + y * 7;
        if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py);
      });
    }
    ctx.stroke();
  }
  return canvas;
}

interface Look { code: V3; intruder: V3; head: V3; split: number }
const LOOKS: Record<string, Look> = {
  code: { code: [0.05, 1, 0.27], intruder: [1, 0.06, 0.09], head: [0.72, 1, 0.82], split: 0 },
  // the colours of Cyber Matrix: cyan at the top left, red at the bottom right
  cyber: { code: [0.02, 0.72, 1], intruder: [1, 0.05, 0.14], head: [0.8, 0.95, 1], split: 1 },
  amber: { code: [1, 0.42, 0.04], intruder: [0.2, 0.55, 1], head: [1, 0.9, 0.7], split: 0 },
  ice: { code: [0.32, 0.55, 1], intruder: [1, 0.2, 0.75], head: [0.9, 0.95, 1], split: 0 },
};

const FIGURES = ['rain', 'core', 'crown'] as const;
type Figure = (typeof FIGURES)[number];

interface Shot {
  name: string;
  /** What this view shows well. */
  figures: readonly Figure[];
  /** tan(half fov), focus in meters, aperture. */
  lens: number;
  focus: number;
  aperture: number;
  /** The camera walks through an endless lattice instead of circling the middle. */
  walk?: boolean;
  hall?: boolean;
  /** Eye and target; `a` is the slow angle of the camera, `s` a drift between -1 and 1. */
  place(a: number, s: number): [V3, V3];
}

const around = (a: number, r: number, y: number): V3 => [Math.sin(a) * r, y, Math.cos(a) * r];
const SHOTS: readonly Shot[] = [
  { name: 'aisle', figures: ['rain'], lens: 0.6, focus: 6.5, aperture: 0.007, walk: true,
    place: (_, s) => [[0.12 * s, 1.75 + 0.25 * s, 0], [0.5 * s, 2.5, -8]] },
  { name: 'hall', figures: ['rain'], lens: 0.64, focus: 5, aperture: 0.004, walk: true, hall: true,
    place: (_, s) => [[0.35 * s, 1.55, 0], [-0.25 * s, 1.75, -8]] },
  { name: 'orbit', figures: ['rain', 'core', 'crown'], lens: 0.5, focus: 11, aperture: 0.006,
    place: (a, s) => [around(a, 13.2, 2.7 + 0.7 * s), [0, 4.2, 0]] },
  { name: 'rise', figures: ['rain', 'core'], lens: 0.72, focus: 6, aperture: 0.006,
    place: (a, s) => [around(a, 9.6 + 0.5 * s, 0.42), [0, 5.4, 0]] },
  { name: 'skim', figures: ['rain', 'crown'], lens: 0.42, focus: 13, aperture: 0.012,
    place: (a, s) => [around(a, 15, 0.62 + 0.14 * s), [0, 3.5, 0]] },
  { name: 'crane', figures: ['crown', 'core', 'rain'], lens: 0.5, focus: 14, aperture: 0.006,
    place: (a, s) => [around(a, 14.2, 10.6 + 0.9 * s), [0, 3.1, 0]] },
  { name: 'macro', figures: ['rain'], lens: 0.3, focus: 2.6, aperture: 0.022,
    place: (a, s) => [around(a, 3.4, 2.4 + 0.3 * s), around(a + 2.7, 3, 2.2)] },
];

const pickFrom = <T,>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];

// thousands of glyphs change on every step, so there is no history worth keeping
const { taa: _taa, ...film } = filmPrograms(COMMON);

const CodeRain: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'coderain', {
    ...film,
    code: { vs: CODE_VS, fs: CODE_FS },
    floor: { fs: FLOOR_FS, textures: ['mirrorT'] },
  }, SLOTS * 4);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  const atlas = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, atlas);
  gl.texStorage2D(gl.TEXTURE_2D, 7, gl.RGBA8, 512, 512);
  uploadCanvas(gl, atlas, drawAtlas());
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  // the vertices come from gl_VertexID alone
  const lattice = passes.vertexArray(() => {});

  // --- URL parameters and the camera
  const params = new URLSearchParams(window.location.search);
  const look = LOOKS[params.get('look') ?? ''] ?? LOOKS.code;
  const heldFigure = FIGURES.find(f => f === params.get('figure'));
  const repeatDrop = params.get('drop') === '1';
  let shot = 0, shotTime = 0, beats = 0, angle = Math.random() * TAU, travel = 0, drift = Math.random() * 100, sway = 0;
  let figure: Figure = heldFigure ?? 'rain';
  const cut = (index: number) => {
    shot = index;
    shotTime = beats = 0;
    angle = Math.random() * TAU;
    travel = Math.floor(Math.random() * 400) * -7 * WALK[0];
    if (!heldFigure && !SHOTS[shot].figures.includes(figure)) figure = pickFrom(SHOTS[shot].figures);
  };
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shot].name, index => { if (index >= 0) cut(index); });
  cut(Math.max(0, views.index));

  /** A new view, and most of the time a new figure with it. */
  function next(names?: readonly string[]) {
    if (!heldFigure) figure = pickFrom(FIGURES.filter(f => f !== figure));
    if (views.held) {
      shotTime = beats = 0;
      const { figures } = SHOTS[shot];
      if (!heldFigure && !figures.includes(figure)) figure = pickFrom(figures);
      return;
    }
    const fits = SHOTS.map((s, i) => ({ s, i }))
      .filter(({ s, i }) => i !== shot && s.figures.includes(figure) && (!names || names.includes(s.name)));
    if (fits.length) cut(pickFrom(fits).i);
    else shotTime = beats = 0;
  }

  // --- targets
  const quality = new FilmQuality(QUALITY.length);
  let lens: ReturnType<typeof createFilm> | null = null;
  let picT!: Target, mirrorT!: Target;
  let size: [number, number, number] = [1, 1, 1];
  const free = () => {
    if (!lens) return;
    lens.dispose();
    deleteTarget(gl, picT);
    deleteTarget(gl, mirrorT);
  };
  function build(width: number, height: number, dpr: number) {
    size = [width, height, dpr];
    free();
    const w = Math.max(1, width), h = Math.max(1, height);
    const s = Math.min(dpr, Math.sqrt(MAX_PIXELS / (w * h)));
    canvas.width = Math.max(2, Math.round(w * s));
    canvas.height = Math.max(2, Math.round(h * s));
    const k = QUALITY[quality.index][0], W = Math.ceil(canvas.width * k), H = Math.ceil(canvas.height * k);
    picT = createTarget(gl, W, H, 'rgba16f');
    mirrorT = createTarget(gl, Math.ceil(W / 2), Math.ceil(H / 2), 'rgba16f');
    lens = createFilm(gl, passes, prog, W, H);
  }

  function drawCode(target: Target, columns: number, mirror: boolean) {
    passes.use(prog.code);
    gl.uniform1f(prog.code.loc('uMirror'), mirror ? 1 : 0);
    gl.uniform1f(prog.code.loc('uHeight'), target.h);
    gl.uniform1i(prog.code.loc('atlasT'), 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlas);
    passes.drawInstanced(target, prog.code, lattice, columns * columns * 6, mirror ? MIRROR_ROWS : ROWS, { clear: mirror, additive: true });
  }

  // --- state
  const score = new Score();
  const waves = Array.from({ length: WAVES }, () => ({ x: 0, z: 0, r: 0, s: 0, age: 9 }));
  let waveAt = 0, phase = Math.random() * 500, mutation = 0, density = 0.5, bright = 0.5, spin = 0, tilt = 0;
  let core = 0, crown = 0, shape = 0, shapeTo = 0, radius = 3, swell = 0;
  let layerRow = 6, layerHalf = 1.5, layer = 0, layerSeed = 0, hatSeed = 0, burst = 0;

  const set = (name: keyof typeof slot, a: number, b: number, c: number, d: number) => { U.set([a, b, c, d], slot[name] * 4); };

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      if (quality.update(dt)) build(...size);
      const s = score;
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      const ease = (seconds: number) => 1 - Math.exp(-dt / seconds);

      // --- the director: a new view after 24 strong beats, or on time when there are none
      shotTime += dt;
      if (s.strong) beats++;
      if (s.dropped) next(['orbit', 'rise', 'crane']);
      else if (s.dropAge > 4 && ((beats >= 24 && s.strong) || shotTime > (s.calm ? 24 : 32))) next();
      const view = SHOTS[shot];
      // the island may not grow past the camera that circles it
      const scale = view.walk || settings.scale < 1 ? settings.scale : 1 + (settings.scale - 1) * 0.28;

      // --- the drop: time stops for two and a half seconds
      const stop = smooth(s.dropAge / 0.08) * (1 - smooth((s.dropAge - 2.1) / 0.7));
      const frozen = s.dropAge < 2.8 ? stop : 0;
      burst = s.dropAge < 3.2 ? (1 - Math.exp(-s.dropAge * 7)) * (1 + 0.12 * s.dropAge) * (1 - smooth((s.dropAge - 2.1) / 0.8)) : 0;

      // --- the rain falls in steps, with the kick
      phase += s.step * (s.calm ? 2.6 + 40 * s.kick : 5 + 5 * s.level + 34 * s.kick) * (1 - 0.97 * frozen);
      mutation += s.step * (0.8 + 5 * s.mid + 9 * s.hat);
      density += ((view.walk ? 0.55 : 0.3) * (s.calm ? 0.7 : 0.8 + 0.4 * s.level) - density) * ease(1.2);
      bright += ((s.calm ? 0.5 : 0.5 + 0.38 * s.level) - bright) * ease(0.12);
      drift += s.step;
      sway += s.step * (0.4 + s.bass);

      if (s.strike > 0) {
        const w = waves[waveAt = (waveAt + 1) % WAVES];
        const a = Math.random() * TAU, far = Math.random() * 2.6;
        w.x = view.walk ? (Math.random() - 0.5) * 2 : Math.sin(a) * far;
        w.z = view.walk ? travel - 3.5 - Math.random() * 3 : Math.cos(a) * far;
        w.r = 0.2;
        w.s = 0.35 + 0.85 * s.strike;
        w.age = 0;
        if (s.strong && s.count % 8 === 0) shapeTo = (shapeTo + 1) % 3;
      }
      if (s.dropped) for (const w of waves) w.s *= 1.4;
      for (const w of waves) {
        w.age += s.step;
        w.r += s.step * (15 - 7 * smooth(w.age));
        w.s *= Math.exp(-s.step / 0.42);
      }
      if (s.snap > 0) {
        layer = Math.max(layer, 0.4 + 0.6 * s.snap);
        layerRow = view.hall ? 1 + Math.random() * 7 : 2 + Math.random() * 12;
        layerHalf = (view.walk ? 1 : 0.6) + Math.random() * (view.walk ? 1.6 : 0.7);
        layerSeed = Math.floor(Math.random() * 1000);
      }
      layer *= Math.exp(-dt / 0.13);
      if (s.tick > 0) hatSeed = Math.floor(Math.random() * 1000);

      core += ((figure === 'core' && !view.hall ? 1 : 0) - core) * ease(0.5);
      crown += ((figure === 'crown' && !view.hall ? 1 : 0) - crown) * ease(0.5);
      shape += (shapeTo - shape) * ease(0.35);
      swell += (s.bass - swell) * ease(0.09);
      radius = 2.75 + 0.55 * swell + 0.45 * s.kick;
      spin += s.step * (0.25 + 0.6 * s.mid);
      tilt += s.step * 0.17;

      // --- the camera
      angle += s.step * (0.045 + 0.05 * s.level) + dt * 0.62 * frozen;
      travel -= s.step * (0.9 + 1.7 * s.level) * (1 - 0.8 * frozen);
      if (travel < -4000) travel += 3500 * WALK[0]; // whole pillars
      const [eye, aim] = view.place(angle, Math.sin(drift * 0.23));
      if (view.walk) { eye[2] += travel; aim[2] += travel; } else aim[1] *= scale;
      const back = 1 - 0.018 * s.kick;
      let fx = aim[0] - eye[0], fy = aim[1] - eye[1], fz = aim[2] - eye[2];
      const fl = Math.hypot(fx, fy, fz);
      fx /= fl; fy /= fl; fz /= fl;
      const rl = Math.hypot(fx, fz), rx = -fz / rl, rz = fx / rl;
      const aspect = canvas.width / canvas.height;
      const fov = view.lens * (aspect < 1 ? Math.pow(1 / aspect, 0.6) : 1) * back;

      // --- uniforms
      const [spacing, row] = view.walk ? WALK : ISLAND, cell = spacing * scale;
      const columns = view.walk ? QUALITY[quality.index][1] : Math.ceil(2 * ISLAND_RADIUS / spacing);
      const midZ = view.walk ? travel - columns * cell * 0.4 : 0;
      const firstX = Math.round(-columns / 2), firstZ = Math.round(midZ / cell - columns / 2);
      const code = hueRotate(look.code, settings.hueShift), intruder = hueRotate(look.intruder, settings.hueShift);
      const head = hueRotate(look.head, settings.hueShift);
      set('res', canvas.width, canvas.height, aspect, time);
      set('cam', eye[0], eye[1], eye[2], fov);
      set('camR', rx, 0, rz, view.aperture);
      set('camU', -rz * fy, rz * fx - rx * fz, rx * fy, sway); // right × forward
      set('camF', fx, fy, fz, view.focus);
      set('lens', view.hall ? 0 : view.walk ? 1 : 2, 0, 0.12 + 0.2 * s.pulse, 0.035);
      set('colA', code[0], code[1], code[2], 1.05 + 0.3 * s.kick);
      set('colB', intruder[0], intruder[1], intruder[2], 0.13 + 0.05 * s.pulse);
      set('colH', head[0], head[1], head[2], 0.006 + 0.012 * s.level + 0.02 * s.kick);
      set('jit', cell, row * scale, 0, time % 61);
      set('fx', look.split, burst, 1, s.level);
      set('lat', firstX, firstZ, columns, scale);
      set('rain', phase, mutation, density, bright + (s.calm ? 0.9 : 0.32) * s.kick);
      set('fig', core, crown, view.hall ? 1 : 0, shape);
      set('core', Math.cos(spin), Math.sin(spin), Math.cos(tilt), Math.sin(tilt));
      set('snr', layerRow, layerHalf, layer, layerSeed);
      set('hat', hatSeed, 0.004 + 0.012 * s.high, s.hat, radius);
      waves.forEach((w, i) => U.set([w.x, w.z, w.r, w.s], (S_WAVE + i) * 4));
      U.set(s.spectrum, S_EQ * 4);
      ubo.upload();

      // --- passes
      drawCode(mirrorT, columns, true);
      passes.draw(picT, prog.floor, [mirrorT.tex]);
      drawCode(picT, columns, false);
      lens!.render(picT, false);
    },

    dispose() {
      free();
      gl.deleteTexture(atlas);
    },
  });
};

export default CodeRain;

export const options = [
  choice('look', 'Look', Object.keys(LOOKS), { standard: 'code' }),
  choice('figure', 'Figure', FIGURES),
];
