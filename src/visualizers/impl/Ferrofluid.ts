/**
 * Ferrofluid. A black liquid full of iron in a brass dish, over a magnet that plays the music.
 *
 * The liquid stands up in spikes along the field. Each of them is drawn out by its own part of the
 * spectrum (lib/ferrofluid.ts) and added to a small map of heights on the mound; the logarithm of
 * the sum melts them together like a liquid. One pass follows a ray to that surface, on to the next
 * spike it mirrors, and into the room. What one sees of a black liquid is only what it mirrors:
 * a window, a lamp and the lit wave in the wall of walnut slats (lib/slatwall.ts), which stands out
 * of focus behind it and has a twin behind the camera. The picture is refined over time (lib/refine.ts).
 *
 * Music: loud bands grow long spikes, a kick makes them jump, a snare runs through them and over
 * the liquid as a ring, hats pull at the edge. On a drop the magnet lets go: the liquid lies flat
 * like a mirror in the dark, then it shoots up and throws drops.
 * URL parameters: shot=front|slant|low|macro|high|rim, look=ink|mercury|gold|petrol,
 * figure=crown|spiral|ring|star|tide (stay with one), drop=1 (a drop every eight seconds).
 */
import { createCuts, noiseTexture, sceneBlock } from '../lib/cinema';
import { DROPS, FIGURES, Magnet, SPIKES } from '../lib/ferrofluid';
import { hueRotate } from '../lib/film';
import { Score } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { choice } from '../lib/options';
import { createRefiner, REFINE_FIELDS, refinePrograms, type StillShot } from '../lib/refine';
import { slatWall, WALL_FIELDS, WallLight } from '../lib/slatwall';
import { walnutTexture, WALNUT_FS } from '../lib/walnut';
import { createTarget, deleteTarget, FS_IO, startGL } from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

const MAP = 448, RIPPLES = 5;
/** Height of the liquid in the dish, and of the table under it. */
const POOL = -1.15, TABLE = -2.1;

const { glsl, offset, floats, film } = sceneBlock({
  ...REFINE_FIELDS,
  mound: 1,          // height of its centre, highest spike, number of drops, swell of the pool
  goo: 1,            // what it mirrors of the light, colours of oil on water
  body: 1,           // own colour
  table: 1,          // tint
  ripple: RIPPLES,   // x, z, age, strength
  drops: DROPS,      // place, radius
  spike: SPIKES,     // place on the map, height, width
  ...WALL_FIELDS,
});

const CHART = /* glsl */ `
/** The mound is part of a ball; its map keeps areas equal. K: how sharp two spikes meet. */
const float BALL = 5.2, REACH = 1.12, K = 5.0, FLOORW = ${Math.exp(-7).toFixed(8)};
`;

const SPIKE_VS = glsl + CHART + /* glsl */ `
out vec2 vAt;
flat out vec2 vSize;
void main() {
  vec4 s = u.spike[gl_InstanceID];
  vec2 corner = vec2(gl_VertexID == 1 || gl_VertexID == 2 || gl_VertexID == 4, gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5) * 2.0 - 1.0;
  float reach = s.w * log(1.0 + 40.0 * s.z);
  vAt = corner * reach;
  vSize = s.zw;
  gl_Position = vec4((s.xy + vAt / BALL) / REACH, 0.0, 1.0);
}
`;
const SPIKE_FS = CHART + /* glsl */ `
in vec2 vAt;
flat in vec2 vSize;
out vec4 fragColor;
void main() {
  // a tip as round as the surface tension allows, and flanks that run out into the mound
  float d = length(vAt), e = 0.075, s = sqrt(d * d + e * e), g = exp(-(s - e) / vSize.y), h = vSize.x * g;
  float w = exp(K * h - 7.0);
  fragColor = vec4(-h / vSize.y * vAt / s * w, 0.0, w - FLOORW);
}
`;

const SCENE_FS = FS_IO + glsl + CHART + /* glsl */ `
uniform sampler2D mapT, woodT, noiseT;
const float POOL = ${POOL.toFixed(3)}, TABLE = ${TABLE.toFixed(3)}, INNER = 6.15, OUTER = 6.75;
const float NONE = 1e5;
const vec3 BRASS = vec3(0.90, 0.62, 0.28);

${slatWall('wave')}
// --- the room as the liquid mirrors it --------------------------------------------------------------

float pane(vec3 r, vec3 w, vec3 x, vec2 half1, float soft) {
  float k = dot(r, w);
  vec3 y = cross(w, x);
  vec2 q = abs(vec2(dot(r, x), dot(r, y)) / max(k, 0.02)) - half1;
  return smoothstep(0.02, 0.25, k) * smoothstep(soft, -soft, q.x) * smoothstep(soft, -soft, q.y);
}

/** The wave in the wall, seen in a curved mirror; its twin behind the camera is a little weaker. */
vec3 wave(vec3 o, vec3 r, float soft) {
  float z = r.z < 0.0 ? SLATZ : 40.0, t = (z - o.z) / (abs(r.z) < 1e-3 ? 1e-3 : r.z);
  vec2 p = o.xy + r.xy * t;
  float far = smoothstep(150.0, 60.0, t), w = 0.16 + soft * t, a = crest(p.x), b = trough(p.x);
  if (far <= 0.0) return vec3(0.0);
  float lines = exp(-sq((p.y - a) / w)) + exp(-sq((p.y - b) / w));
  float inside = smoothstep(-w, w, a - p.y) * smoothstep(-w, w, p.y - b);
  float slats = 0.5 + 0.5 * smoothstep(0.30, 0.10, abs(fract(p.x / PITCH) - 0.5)) , reach = exp(-max(max(p.y - a, b - p.y), 0.0) / 1.6);
  return u.strip.rgb * strip(p.x) * far * (r.z < 0.0 ? 1.8 : 2.4) * (lines * 0.62 / (w + 0.12) + inside * 0.11 + (1.0 - inside) * reach * slats * 0.05);
}

vec3 room(vec3 o, vec3 r, float soft) {
  vec3 c = mix(vec3(0.0030, 0.0024, 0.0022), vec3(0.045, 0.048, 0.060), sq(sat(0.25 + 0.75 * r.y)));
  // a tall window at the left, a long lamp over the table, a warm one at the right
  c += vec3(0.60, 0.80, 1.0) * 1.5 * pane(r, vec3(-0.846, 0.350, 0.402), vec3(0.429, 0.0, 0.903), vec2(0.20, 0.62), soft + 0.015);
  c += vec3(0.92, 0.95, 1.0) * 1.1 * pane(r, vec3(0.10, 0.95, 0.296), vec3(0.995, -0.105, 0.0), vec2(0.60, 0.07), soft + 0.03);
  c += vec3(1.0, 0.56, 0.26) * 0.8 * pane(r, vec3(0.93, 0.26, 0.26), vec3(0.269, 0.0, -0.963), vec2(0.10, 0.45), soft + 0.03);
  return c * u.wall.x + wave(o, r, soft);
}

// --- the liquid ----------------------------------------------------------------------------------------

/** Place on the map of a direction from the centre of the ball, and height and slope (per cm) there. */
vec2 chart(vec3 dir) { return dir.xz * sqrt(2.0 / (1.0 + dir.y)); }
vec3 height(vec2 q) {
  vec4 s = textureLod(mapT, q / (2.0 * REACH) + 0.5, 0.0);
  float w = s.w + FLOORW;
  return vec3((log(w) + 7.0) / K, s.xy / w);
}
float pond(vec2 p) {
  float h = 0.0;
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 r = u.ripple[i];
    if (r.w < 0.002) continue;
    float d = length(p - r.xy) - 5.5 * r.z;
    h += r.w * sin(d * 5.0) * exp(-sq(d / 0.9)) / (1.0 + 1.2 * r.z);
  }
  return h + u.mound.w * sin(length(p) * 7.0 - u.res.w * 26.0);
}
/** Distance along the field to the surface, and how much of it is mound (0 the flat liquid). */
float surface(vec3 p, out float mound) {
  vec3 c = p - vec3(0.0, u.mound.x, 0.0);
  float rho = length(c), a = p.y - POOL, b = 9.0;
  vec3 dir = c / rho;
  if (dir.y > 0.1) b = rho - BALL - height(chart(dir)).x;
  float k = 0.7, h = sat(0.5 + 0.5 * (a - b) / k);
  mound = h;
  return mix(a, b, h) - k * h * (1.0 - h);
}
vec3 normalAt(vec3 p, float mound) {
  vec2 e = vec2(0.03, 0.0);
  float w = pond(p.xz);
  vec3 flat1 = normalize(vec3(w - pond(p.xz + e.xy), 0.03, w - pond(p.xz + e.yx)));
  if (mound < 0.01) return flat1;
  vec3 c = p - vec3(0.0, u.mound.x, 0.0), dir = normalize(c);
  vec2 g = height(chart(dir)).yz * BALL;
  float s = sqrt(2.0 / (1.0 + dir.y));
  vec3 G = vec3(s * g.x, -s / (2.0 * (1.0 + dir.y)) * dot(g, dir.xz), s * g.y);
  return normalize(mix(flat1, normalize(dir - (G - dir * dot(G, dir)) / length(c)), mound));
}
/** Follows a ray to the liquid. steps: how carefully. */
float liquid(vec3 o, vec3 d, int steps, out float mound) {
  mound = 0.0;
  float level = (POOL - o.y) / (abs(d.y) < 1e-4 ? -1e-4 : d.y), pool = d.y < 0.0 ? level : NONE;
  if (pool < 0.0 || dot(o.xz + d.xz * pool, o.xz + d.xz * pool) > INNER * INNER) pool = NONE;
  vec3 c = o - vec3(0.0, u.mound.x, 0.0);
  float R = BALL + u.mound.y + 0.12, B = dot(c, d), D = B * B - dot(c, c) + R * R;
  if (D <= 0.0) return pool;
  D = sqrt(D);
  // only above the level of the pool: the ball reaches under the table
  float t = max(-B - D, o.y < POOL ? max(level + 0.02 / max(d.y, 0.02), 0.0) : 0.0), end = min(-B + D, d.y < 0.0 ? level : NONE), last = t, coarse = 72.0 / float(steps);
  for (int i = 0; i < steps && t < end; i++) {
    float f = surface(o + d * t, mound);
    if (f < 0.0) {
      for (int k = 0; k < 6; k++) {
        float m = 0.5 * (last + t);
        if (surface(o + d * m, mound) < 0.0) t = m; else last = m;
      }
      vec2 p = o.xz + d.xz * t;
      if (dot(p, p) > INNER * INNER) break; // over the table
      return t;
    }
    last = t;
    t += clamp(f * 0.17, 0.028, 0.34) * coarse;
  }
  mound = 0.0;
  return pool;
}

vec3 mirror(vec3 n, vec3 v) {
  float k = pow(1.0 - sat(-dot(n, v)), 5.0), c = sat(-dot(n, v));
  // a skin of oil: its colours turn with the angle
  vec3 skin = 0.5 + 0.5 * cos(6.2832 * (vec3(0.0, 0.33, 0.67) + 1.35 * c + 0.15));
  vec3 f = u.goo.rgb * mix(vec3(1.0), skin * 2.0, u.goo.w);
  return f + (max(vec3(0.85), f) - f) * k;
}
vec3 drop(vec3 p, vec3 n, vec3 v) { return room(p, reflect(v, n), 0.12) * mirror(n, v) + u.body.rgb * u.wall.x; }

vec3 wet(vec3 p, vec3 v, float mound, float px) {
  vec3 n = normalAt(p, mound), r = reflect(v, n), c;
  float soft = 0.014 + 1.8 * px * mound, m2;
  // what it mirrors: the next spike, the liquid below, the wall or the room
  vec3 o = p + n * 0.05;
  float t = mound > 0.02 || r.y < 0.35 ? liquid(o, r, 26, m2) : NONE;
  if (t < NONE * 0.5) {
    vec3 q = o + r * t, n2 = normalAt(q, m2), r2 = reflect(r, n2);
    r2.y = abs(r2.y);
    c = room(q, r2, soft + 0.05) * mirror(n2, r) + u.body.rgb * u.wall.x;
  } else if (mound < 0.3 && r.z < -0.05) {
    vec2 hit = p.xy + r.xy * wallAt(p, r);
    c = beyond(p, r, 0.02 + px * 2.0) + room(p, r, soft) * 0.25 * vec3(step(0.0, hit.y));
  } else c = room(p, r, soft);
  // the brass rim closes the view over the liquid at its edge
  float rim = smoothstep(INNER, INNER - 0.5, length(p.xz));
  return c * mirror(n, v) * mix(0.25, 1.0, rim) + u.body.rgb * (0.4 + 0.6 * sat(n.y)) * u.wall.x;
}

// --- the dish and the table ------------------------------------------------------------------------------

float dish(vec2 q) {
  vec2 a = abs(q - vec2(0.5 * (INNER + OUTER), 0.5 * (POOL + 0.32 + TABLE))) - vec2(0.5 * (OUTER - INNER), 0.5 * (POOL + 0.32 - TABLE)) + 0.13;
  float body = length(max(a, 0.0)) + min(max(a.x, a.y), 0.0) - 0.13;
  // a groove, turned on the lathe
  return max(body, 0.10 - length(q - vec2(OUTER + 0.03, POOL - 0.22)));
}
float ringOf(vec3 o, vec3 d) {
  float A = dot(d.xz, d.xz), B = dot(o.xz, d.xz), D = B * B - A * (dot(o.xz, o.xz) - OUTER * OUTER);
  if (D <= 0.0) return NONE;
  D = sqrt(D);
  float a = (POOL + 0.33 - o.y) / d.y, b = (TABLE - o.y) / d.y, t = max(max((-B - D) / A, min(a, b)), 0.0), end = min((-B + D) / A, max(a, b));
  for (int i = 0; i < 40 && t < end; i++) {
    vec3 p = o + d * t;
    float f = dish(vec2(length(p.xz), p.y));
    if (f < 0.003) return t;
    t += max(f, 0.004);
  }
  return NONE;
}
vec3 brass(vec3 p, vec3 v, float px) {
  vec2 q = vec2(length(p.xz), p.y), e = vec2(0.004 + px, 0.0);
  vec2 g = normalize(vec2(dish(q + e.xy) - dish(q - e.xy), dish(q + e.yx) - dish(q - e.yx)) + 1e-6);
  float turn = texture(noiseT, vec2(atan(p.x, p.z) * 0.10, (p.y - q.x) * 2.1)).r;
  vec4 age = texture(noiseT, p.xz * 0.17 + p.y * 0.3);
  float dull = smoothstep(0.45, 0.95, age.r * 0.7 + age.g * 0.3);
  vec3 n = normalize(vec3(p.x / q.x * g.x, g.y + (turn - 0.5) * 0.09, p.z / q.x * g.x)), r = reflect(v, n);
  vec3 c = room(p, r, 0.06 + 0.12 * dull) * 1.15;
  c *= 0.35 + 0.65 * smoothstep(-0.3, 0.1, r.y);
  float inside = g.x < -0.3 ? 0.35 : 1.0;
  return mix(BRASS, vec3(0.42, 0.24, 0.11), 0.6 * dull) * c * inside * mix(0.3, 1.0, smoothstep(TABLE, TABLE + 0.5, p.y));
}
/** The top of the table without its mirror image: rgb, and how strongly it mirrors. */
vec4 tableTop(vec3 p, vec3 v, float px) {
  vec2 k = 1.0 / vec2(36.0, 18.0);
  float stretch = px / max(-v.y, 0.05);
  vec4 w = textureGrad(woodT, (p.xz + vec2(7.0, 3.0)) * k, vec2(px, 0.0) * k, vec2(0.0, stretch) * k);
  float gap = length(p.xz) - OUTER, open = mix(0.06, 1.0, sat(gap / 3.5)) * smoothstep(-0.2, 0.1, gap);
  vec3 light = vec3(0.80, 0.78, 0.80) * 0.15 * u.wall.x * open + u.strip.rgb * strip(p.x) * 0.20 * exp((SLATZ - p.z) / 7.0);
  float fresnel = 0.05 + 0.80 * pow(1.0 - sat(-v.y), 4.0);
  return vec4(u.table.rgb * w.rgb * w.rgb * 4.0 * light * exp(-0.0003 * p.z * p.z), fresnel * (0.55 + 0.45 * w.a));
}

void main() {
  vec2 s = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 o = u.cam.xyz, ray = viewRay(s), d = normalize(ray), sum = vec3(0.0);
  float slope = length(ray), unit = 1.5 / (u.cam.w * u.rres.y), weight = 1.0, depth = NONE, away = 0.0;
  for (int bounce = 0; bounce < 2; bounce++) {
    float mound, t = liquid(o, d, bounce == 0 ? 72 : 30, mound), best = t;
    int what = t < NONE * 0.5 ? 1 : 0;
    float ringT = ringOf(o, d);
    if (ringT < best) { best = ringT; what = 2; }
    if (d.y < 0.0) {
      float down = (TABLE - o.y) / d.y;
      if (down < best && down < wallAt(o, d)) { best = down; what = 3; }
    }
    int ball = -1;
    for (int i = 0; i < int(u.mound.z); i++) {
      vec3 c = o - u.drops[i].xyz;
      float B = dot(c, d), D = B * B - dot(c, c) + sq(u.drops[i].w);
      if (D > 0.0 && -B - sqrt(D) > 0.0 && -B - sqrt(D) < best) { best = -B - sqrt(D); what = 4; ball = i; }
    }
    vec3 p = o + d * best, col;
    float px = unit * (best + away);
    if (depth > NONE * 0.5) depth = what == 0 ? wallAt(o, d) : best;
    if (what == 3) {
      vec4 top = tableTop(p, d, px);
      sum += weight * top.rgb;
      weight *= top.w;
      if (weight < 0.004) break;
      // a waxed top: the image gets rougher the farther it is from the table
      vec4 n = texture(noiseT, p.xz * vec2(0.05, 0.31));
      o = p + vec3(0.0, 0.002, 0.0);
      d = reflect(d, normalize(vec3((n.r - 0.5) * 0.010, 1.0, (n.g - 0.5) * 0.011)));
      d.y = abs(d.y);
      unit *= 2.0;
      away = best;
      continue;
    }
    if (what == 1) col = wet(p, d, mound, px);
    else if (what == 2) col = brass(p, d, px);
    else if (what == 4) col = drop(p, normalize(p - u.drops[ball].xyz), d);
    else col = beyond(o, d, unit * (wallAt(o, d) + away)) * 0.5; // the liquid leads
    sum += weight * col;
    break;
  }
  fragColor = vec4(min(sum, vec3(24.0)), min(depth, 200.0) / slope);
}
`;

interface Look { mirror: V3; oil: number; body: V3; table: V3; room: number }
const LOOKS = {
  ink: { mirror: [0.115, 0.118, 0.125], oil: 0, body: [0.0012, 0.0012, 0.0015], table: [0.19, 0.145, 0.12], room: 1 },
  mercury: { mirror: [0.70, 0.72, 0.75], oil: 0, body: [0, 0, 0], table: [0.09, 0.085, 0.085], room: 0.85 },
  gold: { mirror: [0.95, 0.62, 0.22], oil: 0, body: [0.004, 0.0015, 0], table: [0.13, 0.095, 0.08], room: 0.8 },
  petrol: { mirror: [0.17, 0.17, 0.18], oil: 0.85, body: [0.0008, 0.0010, 0.0020], table: [0.12, 0.10, 0.10], room: 1 },
} satisfies Record<string, Look>;
const LOOK_NAMES = Object.keys(LOOKS) as (keyof typeof LOOKS)[];

const SHOTS: readonly StillShot[] = [
  { name: 'front', eye: [0, 5.0, 36], aim: [0, 1.75, 0], span: 20.5, focus: [0, 1, 3.6], aperture: 0.048, sway: 1.8, tall: { eye: [0, 6, 36], aim: [0, 1.2, 0], span: 15 } },
  { name: 'slant', eye: [-17, 8.0, 25], aim: [0, 0.9, 0], span: 17, focus: [-1.6, 1, 2.6], aperture: 0.055, roll: -0.012, sway: 1.6, tall: { eye: [-13, 9, 26], aim: [0, 0.8, 0], span: 14.5 } },
  { name: 'low', eye: [6, 0.6, 27], aim: [0.2, 1.7, 0], span: 16.5, focus: [0.8, 1, 3.4], aperture: 0.055, sway: 1.4, tall: { eye: [5, 0.8, 28], aim: [0, 1.6, 0], span: 14 } },
  { name: 'macro', eye: [-3.0, 3.6, 15], aim: [-0.2, 1.5, 0.6], span: 7.6, focus: [-0.4, 1.8, 2.4], aperture: 0.06, sway: 0.9, tall: { eye: [-2, 3.6, 15], aim: [0, 1.6, 0.6], span: 5.6 } },
  { name: 'high', eye: [8, 15, 17], aim: [0, 0.1, 0.2], span: 16, focus: [0.6, 1.4, 1.2], aperture: 0.05, roll: 0.02, sway: 1.6, tall: { eye: [5, 21, 17], aim: [0, -0.2, 0], span: 14.5 } },
  { name: 'rim', eye: [12.5, 1.7, 14], aim: [1.6, 0.7, 0], span: 9.5, focus: [2.6, 0.8, 2.2], aperture: 0.07, roll: 0.01, sway: 0.8, tall: { eye: [11, 2.2, 16], aim: [0.8, 0.8, 0], span: 8 } },
];

const Ferrofluid: VisualizerFactory = async ({ container }) => {
  const params = new URLSearchParams(window.location.search);
  const app = await startGL(container, 'ferrofluid', {
    ...film,
    ...refinePrograms(glsl),
    wood: { fs: WALNUT_FS },
    spikes: { vs: SPIKE_VS, fs: SPIKE_FS },
    scene: { fs: SCENE_FS, textures: ['mapT', 'woodT', 'noiseT'] },
  }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl), woodT = walnutTexture(gl, passes, prog.wood);
  const map = createTarget(gl, MAP, MAP, 'rgba16f');
  // the corners come from gl_VertexID, the spikes from the uniforms
  const quads = passes.vertexArray(() => {});
  const refiner = createRefiner(gl, canvas, passes, prog, U, offset);

  // --- the show
  const wall = new WallLight('wave'), score = new Score(), magnet = new Magnet();
  const cuts = createCuts(SHOTS, params, { beats: 24, seconds: 15, drop: ['front', 'low', 'slant'] });
  const heldLook = LOOK_NAMES.find(x => x === params.get('look')), repeatDrop = params.get('drop') === '1';
  magnet.held = FIGURES.find(x => x === params.get('figure')) ?? null;
  const look: Look = LOOKS[heldLook ?? 'ink'];
  const ripples = Array.from({ length: RIPPLES }, () => ({ x: 0, z: 0, age: 9, force: 0 }));
  let last = 0;
  const ripple = (x: number, z: number, force: number) => { ripples[last = (last + 1) % RIPPLES] = { x, z, age: 0, force }; };
  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number, at = 0) => { U.set([a, b, c, d], offset[name] + at * 4); };

  return app.instance({
    camera: cuts.views,
    resize: refiner.resize,

    frame({ audio, settings, dt, time }) {
      const s = score;
      refiner.adapt(dt, time);
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      magnet.update(s, dt, POOL, (x, z, size) => ripple(x, z, size * 0.35));
      if (s.strike > 0.2) ripple(0, 0, 0.05 * s.strike);
      if (s.snap > 0.2) ripple(0, 0, 0.035 * s.snap);

      const cut = cuts.advance(s);
      refiner.shoot(cuts.shot, cut, { step: s.step * (0.16 + 0.10 * s.level), time, scale: settings.scale, tallest: 14, lowest: 0.2 });
      const tone = (c: V3) => hueRotate(c, settings.hueShift);
      set('colA', 1, 1, 1, 1.85);
      set('colB', 1, 1, 1, 0.05);
      set('fx', 0, 0, 1, 0);
      wall.update(s, dt, U, offset, { room: look.room, tint: look.table.map(x => x * 6) as V3, tone });
      set('mound', POOL - 3.55 - 2.2 * (1 - magnet.pull), magnet.top, magnet.drops.length, 0.004 * s.bass * s.level);
      U.set([...tone(look.mirror), look.oil], offset.goo);
      U.set([...tone(look.body), 1], offset.body);
      U.set([...look.table, 1], offset.table);
      ripples.forEach((r, i) => {
        r.age += s.step;
        set('ripple', r.x, r.z, r.age, r.force * Math.min(1, r.age * 12) * Math.exp(-r.age * 1.6), i);
      });
      magnet.drops.forEach((d, i) => set('drops', d.x, d.y, d.z, d.r, i));
      U.set(magnet.spikes, offset.spike);
      ubo.upload();
      passes.drawInstanced(map, prog.spikes, quads, 6, SPIKES, { clear: true, additive: true });
      refiner.draw(prog.scene, [map.tex, woodT, noise]);
    },

    dispose() {
      refiner.dispose();
      deleteTarget(gl, map);
      gl.deleteTexture(woodT);
      gl.deleteTexture(noise);
    },
  });
};

export default Ferrofluid;

export const options = [
  choice('look', 'Liquid', LOOK_NAMES, { standard: 'ink' }),
  choice('figure', 'Figure', FIGURES, { help: 'Auto changes the figure with the music.' }),
];
