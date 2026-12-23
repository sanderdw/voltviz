/**
 * Murmuration: 65,536 starlings over a Dutch polder, filmed from the ground at dusk.
 *
 * The flock flies along a path that is written while the music plays, so its body is the last ten
 * seconds of the song: the tune bends it, loudness widens it, bass pulls it tight.
 *
 * - Birds live in two textures (position + how far it is in the air, velocity + bank). Each has a
 *   place in a thin sheet that curls and twists around the path (`GOAL`), and steers there with
 *   limited force, keeping its speed equal to that of its neighbours and its distance in a crowd
 *   (`gridT`: the mean velocity and the number of birds in every cell of the sky).
 * - A sheet seen along its surface is dark, one seen from the front is a veil: the dark folds of a
 *   real murmuration come for free. So do the waves: birds that bank show their wings.
 * - A kick is a falcon that strikes: a wave runs through the body (`waves`). The snare splits the
 *   sheet, a drop blows the flock up into a ball that swirls back into shape, silence sends
 *   everybody down into the reeds.
 * - Frame: birds (`flockT`: light, haze, coverage), sky (`skyT`, small), then one pass for the land
 *   and the water, which mirrors both; bloom and film.
 *
 * URL parameters for tuning and thumbnails: `?shot=wide|mirror|tele|inside|under|reeds`,
 * `?sky=gold|rose|ember|blue|moon|dawn` and `?form=ribbon|ball|ring|roost` hold a camera, a time of
 * day and a shape.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import type { VisualizerFactory } from '../runtime/types';
import { avg, beatHit, beatStrength } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, type GL, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import { choice } from '../lib/options';

const TAU = Math.PI * 2;
type V3 = [number, number, number];
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => { const x = clamp(t); return x * x * (3 - 2 * x); };
const add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
/** A small generator with a seed: the land looks the same every time. */
function seeded(seed: number) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
}

const SIDE = 256;             // birds: SIDE x SIDE
const PATH = 256, TICK = 1 / 20; // the path: samples, seconds between them
const BODY = 9.5, LEAD = 0.5; // seconds of path that the flock fills, and where it starts
const GRID = [64, 32, 48] as const, TILES = [8, 6] as const;
const SKY0 = [-210, 0, 40] as const, SKY1 = [210, 190, 400] as const; // the sky the grid covers
const ROOST: V3 = [-34, 0, 118];

// ---------------------------------------------------------------------------------------------
// The starling, seen from every side. x = forward, y = right, z = up; the wingspan is 1.

const CELL = 64, COLS = 32, VIEWS = [9, 16, 6] as const; // angle from the beak, around it, wing beat
const REACH = 0.6; // half a cell, in wingspans

function drawStarling(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = CELL * COLS;
  c.height = CELL * Math.ceil((VIEWS[0] * VIEWS[1] * VIEWS[2]) / COLS);
  const g = c.getContext('2d')!;
  const balls: [number, number, number][] = [[0.285, 0.004, -0.012], [0.235, 0.03, 0.002], [0.19, 0.046, 0.006], [0.1, 0.06, 0], [0, 0.064, -0.006], [-0.1, 0.05, -0.004], [-0.18, 0.026, 0]];
  let cell = 0;
  for (let i = 0; i < VIEWS[0]; i++) for (let j = 0; j < VIEWS[1]; j++) for (let k = 0; k < VIEWS[2]; k++, cell++) {
    const th = ((i + 0.5) / VIEWS[0]) * Math.PI, ph = ((j + 0.5) / VIEWS[1]) * TAU;
    const v: V3 = [Math.cos(th), Math.sin(th) * Math.cos(ph), Math.sin(th) * Math.sin(ph)];
    const X: V3 = [Math.sin(th), -Math.cos(th) * Math.cos(ph), -Math.cos(th) * Math.sin(ph)], Y: V3 = [0, -Math.sin(ph), Math.cos(ph)];
    const at = (p: V3) => [dot(p, X), dot(p, Y)] as const;
    // wing beat: 0 is a glide; the outer half follows the inner half, and folds on the way up
    const beat = ((k - 1) / (VIEWS[2] - 1)) * TAU, a = k ? Math.sin(beat) * 0.85 + 0.1 : 0.1, b = k ? a + Math.sin(beat - 1.2) * 0.6 : -0.06;
    const fold = k ? 1 - 0.22 * clamp(-Math.cos(beat) * -1) : 1;
    const wing = (side: 1 | -1) => {
      const inner = (x: number, r: number): V3 => [x, side * (0.04 + (r - 0.04) * Math.cos(a)), 0.02 + (r - 0.04) * Math.sin(a)];
      const W = 0.21 * fold, wrist = inner(0, W), outer = (x: number, r: number): V3 => [x, wrist[1] + side * r * fold * Math.cos(b), wrist[2] + r * fold * Math.sin(b)];
      return { in: [inner(0.13, 0.03), inner(0.165, W * 0.6), inner(0.15, W), inner(-0.075, W), inner(-0.1, W * 0.5), inner(-0.115, 0.03)],
        out: [inner(0.15, W), outer(0.1, 0.13), outer(-0.02, 0.28), outer(-0.055, 0.285), outer(-0.085, 0.14), inner(-0.075, W)] };
    };
    const shapes: { pts: V3[]; light: number }[] = [];
    for (const s of [1, -1] as const) {
      const w = wing(s);
      for (const [pts, q] of [[w.in, a], [w.out, b]] as const) {
        const n: V3 = [0, -s * Math.sin(q), Math.cos(q)], facing = dot(n, v);
        shapes.push({ pts, light: facing > 0 ? 0.35 + 0.65 * facing : 0.16 - 0.16 * facing });
      }
    }
    shapes.push({ pts: [[-0.12, 0.03, 0], [-0.33, 0.062, 0.004], [-0.315, 0, 0.004], [-0.33, -0.062, 0.004], [-0.12, -0.03, 0]], light: v[2] > 0 ? 0.6 : 0.2 });
    const deep = (s: { pts: V3[] }) => s.pts.reduce((t, p) => t + dot(p, v), 0) / s.pts.length;
    shapes.sort((p, q) => deep(p) - deep(q));
    g.save();
    g.beginPath();
    g.rect((cell % COLS) * CELL + 1, Math.floor(cell / COLS) * CELL + 1, CELL - 2, CELL - 2);
    g.clip();
    g.translate(((cell % COLS) + 0.5) * CELL, (Math.floor(cell / COLS) + 0.5) * CELL);
    g.scale(CELL / 2 / REACH, -CELL / 2 / REACH);
    const ink = (l: number) => `rgb(${Math.round(255 * clamp(l))},0,0)`;
    const body = () => {
      g.fillStyle = ink(0.3 + 0.25 * v[2]);
      for (let n = 0; n < balls.length; n++) {
        const [x, r, z] = balls[n], p = at([x, 0, z]);
        g.beginPath(); g.arc(p[0], p[1], r, 0, TAU); g.fill();
        if (!n) continue;
        const [x0, r0, z0] = balls[n - 1], o = at([x0, 0, z0]), l = Math.hypot(p[0] - o[0], p[1] - o[1]);
        if (l < 1e-3) continue;
        const nx = -(p[1] - o[1]) / l, ny = (p[0] - o[0]) / l;
        g.beginPath(); g.moveTo(o[0] + nx * r0, o[1] + ny * r0); g.lineTo(p[0] + nx * r, p[1] + ny * r); g.lineTo(p[0] - nx * r, p[1] - ny * r); g.lineTo(o[0] - nx * r0, o[1] - ny * r0); g.fill();
      }
    };
    let done = false;
    for (const s of shapes) {
      if (!done && deep(s) > 0.01) { body(); done = true; }
      g.fillStyle = g.strokeStyle = ink(s.light);
      g.lineWidth = 0.012;
      g.beginPath();
      s.pts.forEach((p, n) => { const q = at(p); if (n) g.lineTo(q[0], q[1]); else g.moveTo(q[0], q[1]); });
      g.closePath(); g.fill(); g.stroke();
    }
    if (!done) body();
    g.restore();
  }
  return c;
}

// ---------------------------------------------------------------------------------------------
// The far side of the polder: trees, farms and a village, 200 degrees wide. Red = haze.

const LINE_W = 8192, LINE_H = 256, LINE_AZ = 200, LINE_EL = 3.2; // pixels; degrees
const MILL = { az: 7.5, el: 1.28, r: 0.98 };

function drawSkyline(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = LINE_W; c.height = LINE_H;
  const g = c.getContext('2d')!, rnd = seeded(91);
  const kx = LINE_W / LINE_AZ, ky = LINE_H / LINE_EL;
  g.setTransform(kx, 0, 0, -ky, LINE_W / 2, LINE_H); // degrees: azimuth from the middle, elevation
  const tone = (haze: number) => { g.fillStyle = g.strokeStyle = `rgb(${Math.round(haze * 255)},0,0)`; };
  const blob = (x: number, y: number, r: number) => { g.beginPath(); g.ellipse(x, y, r, r, 0, 0, TAU); g.fill(); };
  const poly = (...p: number[]) => { g.beginPath(); for (let i = 0; i < p.length; i += 2) g.lineTo(p[i], p[i + 1]); g.closePath(); g.fill(); };
  // woods, far to near: crowns of many small blobs, so that the edge is leafy
  for (const [haze, h, gap] of [[0.78, 0.26, 0.2], [0.58, 0.36, 0.42], [0.36, 0.42, 0.62]] as const) {
    tone(haze);
    g.fillRect(-100, -0.1, 200, 0.16 + h * 0.12);
    for (let x = -100; x < 100; x += 0.10) {
      const w = Math.sin(x * 0.31 + haze * 40) * 0.5 + Math.sin(x * 0.83 + haze * 11) * 0.35 + Math.sin(x * 2.3 + haze * 7) * 0.25;
      if (w < gap - 0.5) continue;
      const top = h * (0.45 + 0.4 * (w - gap + 0.5)) * (0.7 + 0.5 * rnd());
      for (let i = 0; i < 5; i++) blob(x + (rnd() - 0.5) * 0.22, top * (0.35 + 0.65 * rnd()), 0.035 + 0.05 * rnd());
      g.fillRect(x - 0.06, 0, 0.16, top * 0.6);
    }
  }
  const branch = (x: number, y: number, a: number, l: number, w: number, n: number) => {
    const x1 = x + Math.cos(a) * l, y1 = y + Math.sin(a) * l;
    g.lineWidth = w; g.beginPath(); g.moveTo(x, y); g.lineTo(x1, y1); g.stroke();
    if (n > 0) for (let i = 0, m = n > 2 ? 3 : 2; i < m; i++) branch(x1, y1, a + (i - (m - 1) / 2) * 0.62 + (rnd() - 0.5) * 0.4, l * (0.66 + 0.18 * rnd()), w * 0.62, n - 1);
  };
  const bare = (x: number, h: number) => { g.lineCap = 'round'; branch(x, 0, Math.PI / 2 + (rnd() - 0.5) * 0.12, h * 0.34, h * 0.05, 5); };
  const poplars = (x: number, n: number, h: number) => { for (let i = 0; i < n; i++) { const X = x + i * 0.34, q = h * (0.85 + 0.25 * rnd()); for (let k = 0; k < 26; k++) { const t = k / 26; blob(X + (rnd() - 0.5) * 0.09, q * (0.16 + 0.84 * t), 0.075 * Math.sin(Math.PI * Math.min(0.94, 0.2 + 0.8 * t)) + 0.012); } g.fillRect(X - 0.012, 0, 0.024, q * 0.3); } };
  const farm = (x: number, s: number) => {
    poly(x - 0.75 * s, 0, x - 0.75 * s, 0.16 * s, x - 0.42 * s, 0.52 * s, x + 0.32 * s, 0.52 * s, x + 0.62 * s, 0.16 * s, x + 0.62 * s, 0);
    g.fillRect(x + 0.1 * s, 0.4 * s, 0.07 * s, 0.22 * s);
    poly(x + 0.75 * s, 0, x + 0.75 * s, 0.14 * s, x + 0.98 * s, 0.3 * s, x + 1.22 * s, 0.14 * s, x + 1.22 * s, 0);
  };
  tone(0.5);
  // a village around its church
  for (const X of [-27, 46]) {
    for (let i = 0; i < 15; i++) { const x = X + (rnd() - 0.5) * 5, w = 0.16 + 0.12 * rnd(), h = 0.12 + 0.1 * rnd(); poly(x - w, 0, x - w, h, x, h + 0.14, x + w, h, x + w, 0); }
    g.fillRect(X - 0.09, 0, 0.18, 0.78); poly(X - 0.11, 0.76, X, 1.42, X + 0.11, 0.76); g.fillRect(X - 0.006, 1.4, 0.012, 0.12);
    poly(X + 0.05, 0, X + 0.05, 0.3, X + 0.15, 0.5, X + 0.62, 0.5, X + 0.7, 0.3, X + 0.7, 0);
  }
  tone(0.22);
  farm(-13.5, 0.9); farm(24, 1.05); farm(-62, 1); farm(71, 0.9);
  poplars(-12.2, 5, 1.0); poplars(17.6, 9, 0.95); poplars(-46, 12, 1.05); poplars(58, 8, 1);
  for (const [x, h] of [[-19.4, 0.95], [-15.4, 0.75], [-5.8, 0.8], [13.2, 1.15], [26.2, 0.9], [33.5, 1.2], [-36, 1.2], [-39, 0.8], [52, 1.1], [-71, 1.2]] as const) bare(x, h);
  // the mill; its sails turn in the shader
  const M = MILL.az;
  poly(M - 0.36, 0, M - 0.3, 0.3, M + 0.3, 0.3, M + 0.36, 0);
  poly(M - 0.27, 0.28, M - 0.155, 1.16, M + 0.155, 1.16, M + 0.27, 0.28);
  poly(M - 0.48, 0.4, M - 0.48, 0.44, M + 0.48, 0.44, M + 0.48, 0.4);
  g.beginPath(); g.ellipse(M + 0.01, 1.16, 0.18, 0.22, 0, 0, Math.PI); g.fill();
  for (const s of [-1, 1]) { g.lineWidth = 0.02; g.beginPath(); g.moveTo(M + s * 0.46, 0.42); g.lineTo(M + s * 0.2, 0.2); g.stroke(); }
  for (let i = 0; i < 9; i++) blob(M + 0.75 + rnd() * 0.8, 0.1 + 0.2 * rnd(), 0.12);
  return c;
}

// ---------------------------------------------------------------------------------------------
// Reeds: a strip that repeats, with plumes that nod.

const REED_W = 2048, REED_H = 512;

function drawReeds(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = REED_W; c.height = REED_H;
  const g = c.getContext('2d')!, rnd = seeded(417);
  g.lineCap = 'round';
  for (let i = 0; i < 330; i++) {
    const depth = i / 330, x0 = rnd() * REED_W, h = REED_H * (0.42 + 0.5 * Math.pow(rnd(), 0.8)), lean = (rnd() - 0.35) * 70, plume = rnd() < 0.62;
    const leaves = Array.from({ length: 3 }, () => [0.25 + 0.5 * rnd(), rnd() < 0.5 ? -1 : 1, 40 + 60 * rnd()] as const), strands = Array.from({ length: 26 }, () => [rnd(), rnd(), rnd()] as const);
    g.fillStyle = g.strokeStyle = `rgb(${Math.round(90 * (1 - depth) + 20 * rnd())},0,0)`;
    for (const off of [-REED_W, 0, REED_W]) {
      const x = x0 + off;
      if (x < -160 || x > REED_W + 160) continue;
      const at = (t: number): [number, number] => [x + lean * t * t, REED_H - h * t];
      g.lineWidth = 2.6; g.beginPath(); g.moveTo(x, REED_H); g.quadraticCurveTo(x, REED_H - h * 0.55, ...at(1)); g.stroke();
      for (const [t, s, l] of leaves) {
        const [a, b] = at(t);
        g.beginPath(); g.moveTo(a, b + 5); g.quadraticCurveTo(a + s * l * 0.5, b - l * 0.55, a + s * l, b - l * 0.12); g.quadraticCurveTo(a + s * l * 0.5, b - l * 0.4, a, b - 4); g.fill();
      }
      if (!plume) continue;
      g.lineWidth = 1.5;
      for (const [p, q, r] of strands) {
        const t = 0.84 + 0.17 * p, [a, b] = at(t), l = 12 + 22 * q * (1.1 - p), s = lean >= 0 ? 1 : -1;
        g.beginPath(); g.moveTo(a, b); g.quadraticCurveTo(a + s * l * 0.3, b - l * 0.8, a + s * l * (0.5 + 0.5 * r), b - l * (0.2 + 0.5 * r)); g.stroke();
      }
    }
  }
  return c;
}

// ---------------------------------------------------------------------------------------------
// Shaders

const FIELDS = {
  res: 1,    // output w, h, aspect, time
  eye: 1,    // camera, focal length (1 / tan of half the field of view)
  right: 1,  // camera right, share of the birds that is in the air
  up: 1,     // camera up, time step
  fwd: 1,    // camera forward, wingspan in metres
  path: 1,   // fraction of a tick, tightness, split, where it splits (seconds along the body)
  wave: 4,   // origin (seconds along the body), age, strength, direction
  form: 1,   // ball, ring, flutter at the edges, pulse
  ctr: 1,    // middle of the flock, radius of the ball
  hawk: 1,   // falcon, how much the birds fear it
  zen: 1, mid: 1, low: 1, // sky colours from the top down, and haze, cloud cover, mist
  glow: 1,   // light around the sun, size
  cloud: 1,  // lit clouds, stars
  land: 1,   // grass, how wet the fields are
  sun: 1,    // direction, strength of the disc
  moon: 1,   // direction, strength
  lens: 1,   // focus distance, aperture, height of the reeds in front, the far reed bed
  wind: 1,   // angle of the sails, gust, course of the falcon (x, z)
  fx: 1,     // grain, fade, exposure, bloom
  h0: 1, h1: 1, h2: 1, // hue
} as const;
type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const k of Object.keys(FIELDS) as Field[]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += FIELDS[k] * 4;
  UBLOCK += `  vec4 ${k}${FIELDS[k] > 1 ? `[${FIELDS[k]}]` : ''};\n`;
}
UBLOCK += '} u;\n';

const f = (v: number) => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const vec = (v: readonly number[]) => `vec${v.length}(${v.map(f).join(', ')})`;

const COMMON = UBLOCK + /* glsl */ `
const float TAU = 6.2831853;
float sat(float x) { return clamp(x, 0.0, 1.0); }
float hash21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
/** Four numbers 0..1 that belong to a bird. */
vec4 dice(uint id, uint salt) {
  uvec4 v = uvec4(id, id ^ 0x9e3779b9u, salt, id * 7u + salt) * 1664525u + 1013904223u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> 16u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return vec4(v) / 4294967295.0;
}
`;

/** Smooth noise 0..1 from a table. */
const NOISE = /* glsl */ `
uniform sampler2D noiseT;
float vnoise(vec2 p) {
  vec2 i = floor(p), f = p - i;
  return textureLod(noiseT, (i + f * f * (3.0 - 2.0 * f) + 0.5) / 256.0, 0.0).r;
}
`;

/** Where a bird belongs, and the waves that pass it. Needs `pathT`. */
const GOAL = /* glsl */ `
uniform sampler2D pathT; // rows: position + width, side + curl, other side + thickness; newest first
struct Place { float s, tau, v; };
Place place(vec4 h) {
  Place p;
  p.s = h.x + 0.028 * sin(h.x * 23.0) + 0.02 * sin(h.x * 51.0 + 1.0); // the body has lumps
  p.v = h.y * 2.0 - 1.0;
  p.tau = ${f(LEAD)} + sat(p.s) * ${f(BODY)} + 0.75 * p.v * p.v + 0.3 * sin(p.v * 3.1 + p.s * 9.0);
  return p;
}
vec4 track(float tau, int row) {
  float x = clamp(tau / ${f(TICK)} - u.path.x, 0.0, ${f(PATH - 2)});
  int i = int(x);
  return mix(texelFetch(pathT, ivec2(i, row), 0), texelFetch(pathT, ivec2(i + 1, row), 0), x - float(i));
}
/** The front of a kick at a point of the body: 0..1. */
float front(float tau) {
  float g = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 w = u.wave[i];
    float q = max(abs(tau - w.x) - w.y * 60.0, 0.0) / 0.8; // everything behind the front is hit
    g += w.z * exp(-q * q) * exp(-max(w.y - abs(tau - w.x) / 60.0, 0.0) * 8.5);
  }
  return min(g, 1.4);
}
/** The place in the ribbon at time t, for a bird that is "ahead" seconds further along the path. */
vec3 ribbon(vec4 h, vec4 k, float t, float ahead) {
  Place p = place(h);
  float tau = max(p.tau - ahead, ${f(TICK)});
  vec4 a = track(tau, 0), b = track(tau, 1), c = track(tau, 2);
  float s = sat(p.s), ends = smoothstep(-0.03, 0.2, s) * (1.0 - 0.72 * smoothstep(0.62, 1.0, s));
  float w = a.w * (0.22 + 0.78 * ends) * u.path.y * (1.0 + 0.3 * sin(s * 11.0 + t * 0.31));
  // the sheet: an arc that opens and closes along the body, with a ripple, turned around the path
  float curl = b.w + 1.5 * sin(s * 7.3 - t * 0.37) + 0.8 * sin(s * 15.1 + t * 0.23);
  curl = abs(curl) < 0.05 ? 0.05 : curl;
  vec2 q = vec2(sin(curl * p.v) / curl, (1.0 - cos(curl * p.v)) / curl - 0.4 * (1.0 - cos(curl)) / curl);
  q.y += 0.20 * sin(p.v * 4.2 + s * 13.0 - t * 0.8);
  q.x += 0.10 * sin(p.v * 2.6 - s * 9.0 + t * 0.5);
  float tw = s * 2.7 + 0.8 * sin(t * 0.19 + s * 5.0);
  q = mat2(cos(tw), sin(tw), -sin(tw), cos(tw)) * q * w;
  // the snare opens a gap along the middle
  float near = exp(-pow((p.tau - u.path.w) / 2.6, 2.0));
  q += normalize(vec2(cos(tw), sin(tw))) * sign(p.v) * u.path.z * near * (5.0 + 0.42 * w);
  vec3 at = a.xyz + b.xyz * q.x + c.xyz * q.y;
  // nobody flies exactly in line; a few fly alone
  float loose = k.w < 0.05 ? 6.0 : k.w < 0.2 ? 2.0 : 0.8;
  vec3 r = vec3(h.zw, k.x) * 2.0 - 1.0;
  return at + r * abs(r) * c.w * loose + vec3(sin(t * 0.7 + k.y * 60.0), sin(t * 0.9 + k.z * 60.0), sin(t * 0.8 + k.x * 60.0)) * 0.5 * loose;
}
/** Where the bird belongs: in the ribbon, the ball or the ring, or on its way to the reeds. */
vec3 goal(vec4 h, vec4 k, float air, float t, float ahead) {
  vec3 p = ribbon(h, k, t, ahead);
  float ball = smoothstep(k.x * 0.5, k.x * 0.5 + 0.5, u.form.x), ring = smoothstep(k.y * 0.6, k.y * 0.6 + 0.4, u.form.y);
  if (ball > 0.0) {
    float y = h.x * 2.0 - 1.0, a = h.y * TAU + t * 0.55 * (1.0 + 0.5 * y), r = sqrt(1.0 - y * y);
    vec3 d = vec3(r * cos(a), y, r * sin(a));
    float bump = 1.0 + 0.13 * sin(d.x * 4.0 + t) * sin(d.y * 5.0 - t * 0.7) + 0.1 * sin(d.z * 5.0 + t * 1.3);
    p = mix(p, u.ctr.xyz + d * u.ctr.w * bump * (0.93 + 0.1 * h.z) * vec3(1.15, 0.8, 1.0), ball);
  }
  if (ring > 0.0) {
    float a = h.x * TAU + t * 0.42, e = h.y * 2.0 - 1.0, b = a * 2.0 + t * 0.5, w = 15.0 * (1.0 + 0.4 * sin(a * 3.0 - t * 0.6)) * u.path.y;
    float R = 52.0 * (1.0 + 0.1 * sin(a * 2.0 + t * 0.4)) + e * cos(b) * w, y = e * sin(b) * w + 7.0 * sin(a * 2.0 - t * 0.33);
    vec3 q = vec3(cos(a) * R, y + sin(a) * R * 0.62, sin(a) * R * 0.7);
    p = mix(p, u.ctr.xyz + q + (vec3(h.zw, k.z) - 0.5) * 3.0, ring);
  }
  if (air < 1.0) { // the funnel over the reeds: wide at the top, a drain at the bottom
    float r = 1.5 + 30.0 * pow(air, 1.9) * (0.5 + 0.5 * h.y), a = h.z * TAU + air * 7.0 + t * 0.9;
    vec3 q = ${vec(ROOST)} + vec3(cos(a) * r, 1.0 + 74.0 * pow(air, 0.8) + 5.0 * air * (h.w - 0.5), sin(a) * r);
    q.x += 16.0 * sin(air * 4.0 + t * 0.4) * air;
    q.xz += (k.xy - 0.5) * vec2(54.0, 14.0) * pow(1.0 - air, 6.0); // they spread over the reeds
    p = mix(q, p, smoothstep(0.7, 1.0, air));
  }
  return p;
}
`;

const GRID_GLSL = /* glsl */ `
const vec3 SKY0 = ${vec(SKY0)}, SKY1 = ${vec(SKY1)}, CELLS = ${vec(GRID)};
const vec2 TILES = ${vec(TILES)};
`;

// Counts the birds and adds up their velocities in every cell of the sky.
const CROWD_VS = COMMON + GRID_GLSL + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D velT;
out vec3 vVel;
void main() {
  ivec2 id = ivec2(gl_VertexID % ${SIDE}, gl_VertexID / ${SIDE});
  vec4 p = texelFetch(posT, id, 0);
  vVel = texelFetch(velT, id, 0).xyz;
  vec3 c = floor((p.xyz - SKY0) / (SKY1 - SKY0) * CELLS);
  bool here = p.w > 0.02 && all(greaterThanEqual(c, vec3(0.0))) && all(lessThan(c, CELLS));
  vec2 at = (vec2(mod(c.z, TILES.x), floor(c.z / TILES.x)) * CELLS.xy + c.xy + 0.5) / (TILES * CELLS.xy);
  gl_Position = here ? vec4(at * 2.0 - 1.0, 0.0, 1.0) : vec4(3.0, 3.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;
const CROWD_FS = /* glsl */ `
in vec3 vVel;
out vec4 fragColor;
void main() { fragColor = vec4(vVel, 1.0); }
`;

const FLY_FS = COMMON + GOAL + GRID_GLSL + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D velT;
uniform sampler2D gridT;
layout(location = 0) out vec4 oPos; // position, how far it is in the air (0 = in the reeds)
layout(location = 1) out vec4 oVel; // velocity, bank

vec4 crowd(vec3 p) {
  vec3 c = clamp((p - SKY0) / (SKY1 - SKY0) * CELLS - 0.5, vec3(0.0), CELLS - 1.001);
  float z = floor(c.z);
  vec2 q = clamp(c.xy + 0.5, vec2(0.5), CELLS.xy - 0.5), size = TILES * CELLS.xy;
  vec4 a = textureLod(gridT, (vec2(mod(z, TILES.x), floor(z / TILES.x)) * CELLS.xy + q) / size, 0.0);
  z = min(z + 1.0, CELLS.z - 1.0);
  return mix(a, textureLod(gridT, (vec2(mod(z, TILES.x), floor(z / TILES.x)) * CELLS.xy + q) / size, 0.0), c.z - floor(c.z));
}
void main() {
  ivec2 id = ivec2(gl_FragCoord.xy);
  uint n = uint(id.y * ${SIDE} + id.x);
  vec4 h = dice(n, 11u), k = dice(n, 29u);
  vec4 P = texelFetch(posT, id, 0), V = texelFetch(velT, id, 0);
  float dt = u.up.w, t = u.res.w;
  bool flies = float(n) / ${f(SIDE * SIDE)} < u.right.w;
  if (u.fx.y < 0.0) { // the first frame
    oPos = vec4(goal(h, k, flies ? 1.0 : 0.0, t, 0.0), flies ? 1.0 : 0.0);
    oVel = vec4((goal(h, k, oPos.w, t + 0.05, 0.05) - oPos.xyz) * 20.0, 0.0);
    return;
  }
  // up from the reeds in a stream, down again in a longer one
  float air = P.w;
  if (flies) air += air < 0.02 ? 0.03 * step(0.96, fract(h.z * 91.7 + t * (0.3 + 0.3 * h.x))) : dt / (2.2 + 3.5 * h.w);
  else air -= dt / (6.0 + 9.0 * h.w);
  air = sat(air);
  if (!flies && air <= 0.0) { oPos = vec4(goal(h, k, 0.0, t, 0.0), 0.0); oVel = vec4(0.0, 1.0, 4.0, 0.0); return; }

  vec3 here = goal(h, k, air, t, 0.0), next = goal(h, k, air, t + 0.06, 0.06);
  vec3 want = (next - here) / 0.06 + (here - P.xyz) * (1.5 + 1.2 * u.form.x);
  float top = 42.0 + 60.0 * u.form.x, l = length(want);
  want *= min(1.0, top / max(l, 1e-3));
  vec3 acc = (want - V.xyz) * (3.6 + 3.0 * u.form.x);

  // the neighbours: keep their speed, keep your distance
  vec4 g = crowd(P.xyz);
  if (g.w > 2.0) {
    acc += (g.xyz / g.w - V.xyz) * 1.1 * (1.0 - u.form.x);
    vec3 e = (SKY1 - SKY0) / CELLS;
    vec3 slope = vec3(crowd(P.xyz + vec3(e.x, 0, 0)).w - crowd(P.xyz - vec3(e.x, 0, 0)).w,
                      crowd(P.xyz + vec3(0, e.y, 0)).w - crowd(P.xyz - vec3(0, e.y, 0)).w,
                      crowd(P.xyz + vec3(0, 0, e.z)).w - crowd(P.xyz - vec3(0, 0, e.z)).w);
    acc -= slope / (g.w + 30.0) * smoothstep(60.0, 240.0, g.w) * 9.0;
  }
  // away from the falcon
  vec3 away = P.xyz - u.hawk.xyz;
  acc += normalize(away + 1e-3) * u.hawk.w * 420.0 * exp(-dot(away, away) / 130.0);
  acc += (vec3(hash21(vec2(id) + t), hash21(vec2(id) - t), hash21(vec2(id.yx) + t * 1.3)) - 0.5) * 14.0;
  l = length(acc);
  acc *= min(1.0, 170.0 / max(l, 1e-3));

  vec3 v = V.xyz + acc * dt;
  vec3 p = P.xyz + v * dt;
  if (p.y < 1.2 && air > 0.1) { p.y = 1.2; v.y = abs(v.y); }
  vec3 fw = normalize(v + vec3(0, 0, 1e-4)), rt = normalize(cross(vec3(0, 1, 0), fw) + 1e-5);
  float bank = clamp(atan(dot(acc, rt) / 13.0), -1.35, 1.35);
  oPos = vec4(p, air);
  oVel = vec4(v, mix(V.w, bank, 1.0 - exp(-dt * 7.0)));
}
`;

// Every bird is a small quad that shows the starling from the right side.
const BIRD_VS = COMMON + GOAL + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D velT;
out vec2 vUv;
flat out vec4 vLook; // level of detail, coverage, haze, how soft the edge is close by (0 = far away)
const vec2 CORNER[4] = vec2[4](vec2(-1, -1), vec2(1, -1), vec2(-1, 1), vec2(1, 1));
void main() {
  int which = gl_VertexID / 4;
  bool hawk = which == ${SIDE * SIDE};
  ivec2 id = ivec2(which % ${SIDE}, which / ${SIDE});
  uint n = uint(which);
  vec4 h = dice(n, 11u), k = dice(n, 29u);
  vec4 P = hawk ? vec4(u.hawk.xyz, 1.0) : texelFetch(posT, id, 0);
  vec4 V = hawk ? vec4(u.wind.zw, 0.0, 0.0).xzyw : texelFetch(velT, id, 0);
  Place pl = place(h);
  float g = hawk ? 0.0 : front(pl.tau) * (1.0 - u.form.x) * smoothstep(0.6, 1.0, P.w);
  vec3 fw = normalize(V.xyz + vec3(1e-4, 0, 0)), rt = normalize(cross(vec3(0, 1, 0), fw)), up = cross(fw, rt);
  // in the wave they all roll over, and show their wings
  float edge = smoothstep(0.72, 1.0, abs(pl.v)), bank = V.w + g * 1.5 * (k.x > 0.5 ? 1.0 : 0.8) + u.form.z * edge * sin(u.res.w * 31.0 + k.y * TAU) * 1.1;
  vec3 r2 = rt * cos(bank) - up * sin(bank), u2 = up * cos(bank) + rt * sin(bank);
  P.xyz += up * g * 8.0;

  vec3 d = P.xyz - u.eye.xyz;
  vec3 c = vec3(dot(d, u.right.xyz), dot(d, u.up.xyz), dot(d, u.fwd.xyz));
  vec2 at = vec2(c.x / u.res.z, c.y) * u.eye.w / max(c.z, 0.01);
  if (c.z < 1.5 || max(abs(at.x), abs(at.y)) > 1.0 + 1.2 / c.z || (!hawk && (P.w < 0.025 || k.x * k.x > c.z / 24.0 || c.z < 4.0))) { gl_Position = vec4(3.0, 3.0, 0.0, 1.0); vUv = vec2(0.0); vLook = vec4(0.0); return; }
  float px = u.eye.w * u.res.y * 0.5 / c.z;                   // pixels per metre here
  float size = u.fwd.w * (0.86 + 0.28 * k.z) * (1.0 + 0.75 * g) * (hawk ? 2.7 : 1.0);
  float span = size * px, blur = u.lens.y * abs(1.0 / u.lens.x - 1.0 / c.z) * u.res.y;
  float wide = sqrt(span * span + blur * blur * 1.6), cover = span * span / (wide * wide);
  if (wide < 2.4) { cover *= wide * wide / 5.76; wide = 2.4; }
  cover *= 1.0 + 0.5 * g;

  vec3 v = -d / length(d);
  float cs = clamp(dot(v, fw), -1.0, 1.0);
  float th = acos(cs), ph = atan(dot(v, u2), dot(v, r2));
  vec3 X = normalize(fw - v * cs), Y = -sin(ph) * r2 + cos(ph) * u2;
  vec2 x2 = vec2(dot(X, u.right.xyz), dot(X, u.up.xyz)), y2 = vec2(dot(Y, u.right.xyz), dot(Y, u.up.xyz));
  // starlings beat their wings in bursts, and more while they climb
  float rate = hawk ? 5.0 : 9.0 + 3.0 * k.x, beat = u.res.w * rate + k.y * 17.0;
  bool glide = (hawk ? 0.55 : 0.18) > 0.5 + 0.5 * sin(u.res.w * (1.1 + k.z) + k.w * 40.0) + 0.02 * V.y - 0.6 * g;
  float pose = glide ? 0.0 : 1.0 + mod(floor(fract(beat) * 5.0), 5.0);
  float i = clamp(floor(th / 3.14159265 * ${f(VIEWS[0])} + (k.z - 0.5) * 0.5), 0.0, ${f(VIEWS[0] - 1)});
  float j = mod(floor(ph / TAU * ${f(VIEWS[1])} + 0.5 * (k.w - 0.5) + 32.0), ${f(VIEWS[1])});
  float cell = (i * ${f(VIEWS[1])} + j) * ${f(VIEWS[2])} + pose;

  // only the part of the cell that can hold the bird: it is longer across its wings
  vec2 q = min(vec2(0.37, 0.53) + 1.0 / wide, ${f(REACH * 0.97)}) * CORNER[gl_VertexID % 4];
  vUv = (vec2(mod(cell, ${f(COLS)}), floor(cell / ${f(COLS)})) + vec2(q.x, -q.y) / ${f(REACH * 2)} + 0.5) / vec2(${f(COLS)}, ${f(Math.ceil((VIEWS[0] * VIEWS[1] * VIEWS[2]) / COLS))});
  float far = 1.0 - exp(-length(d) * u.zen.w);
  vLook = vec4(max(0.0, log2(${f(CELL / REACH / 2)} / wide) - 0.4), min(cover, 1.6), hawk ? far * 0.5 : far, 0.0);
  // larger than it was drawn: redraw the edge from the blurred drawing
  if (wide > 70.0) vLook = vec4(1.0 + min(blur / wide * 2.0, 1.5), 1.0, far, clamp(26.0 / wide + blur / wide * 1.6, 0.04, 0.5));
  at += (x2 * q.x + y2 * q.y) * wide * 2.0 / u.res.y * vec2(1.0 / u.res.z, 1.0);
  gl_Position = vec4(at.x, at.y * FLIP_Y, 0.0, 1.0);
}
`;
const BIRD_FS = COMMON + /* glsl */ `
uniform sampler2D birdT;
in vec2 vUv;
flat in vec4 vLook;
out vec4 fragColor;
void main() {
  vec4 c = textureLod(birdT, vUv, vLook.x);
  float a = min(c.a * vLook.y, 1.0);
  if (vLook.w > 0.0) a = smoothstep(0.45 - vLook.w, 0.45 + vLook.w, c.a);
  fragColor = vec4(c.r / max(c.a, 0.01) * a, vLook.z * a, 0.0, a);
}
`;
/** The sky in a direction: colour bands, the light around the sun, clouds. */
const SKY_FS = FS_IO + COMMON + NOISE + /* glsl */ `
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 3.1; a *= 0.5; } return s; }
void main() {
  vec2 n = vec2(vUv.x * 2.0 - 1.0, 1.0 - vUv.y * 2.0);
  vec3 d = normalize(u.fwd.xyz * u.eye.w + u.right.xyz * n.x * u.res.z + u.up.xyz * n.y);
  d.y = abs(d.y);
  float e = d.y;
  vec3 c = mix(u.low.xyz, u.mid.xyz, smoothstep(0.0, 0.26, e));
  c = mix(c, u.zen.xyz, smoothstep(0.16, 0.85, e));
  float a = max(dot(d, u.sun.xyz), 0.0);
  vec3 light = u.glow.xyz * (0.55 * pow(a, 5.0) * exp(-e * 3.0) + 0.8 * pow(a, 40.0 / u.glow.w) + 1.6 * pow(a, 700.0));
  float m = max(dot(d, u.moon.xyz), 0.0);
  light += vec3(0.75, 0.88, 1.0) * u.moon.w * (0.05 * pow(m, 12.0) + 0.20 * pow(m, 180.0) + 0.8 * pow(m, 2600.0));
  c += light;
  // high, thin cloud, stretched by the wind and seen at an angle
  vec2 q = d.xz / (e + 0.10);
  q = mat2(0.96, 0.28, -0.28, 0.96) * q * vec2(0.55, 1.5) + vec2(u.res.w * 0.006, 0.0);
  float w = fbm(q * 1.3 + 0.7 * fbm(q * 0.7)), veil = fbm(q * vec2(0.5, 3.3) + 9.0);
  float k = smoothstep(0.66 - 0.36 * u.mid.w, 1.02 - 0.2 * u.mid.w, w * 0.72 + veil * 0.45) * smoothstep(0.015, 0.14, e) * u.mid.w;
  vec3 lit = u.cloud.xyz * (0.55 + 0.7 * pow(a, 3.0)) + light * 0.7;
  c = mix(c, lit, k * 0.75);
  fragColor = vec4(c, k);
}
`;

const LAND_FS = FS_IO + COMMON + NOISE + /* glsl */ `
uniform sampler2D skyT;
uniform sampler2D flockT;
uniform sampler2D lineT;
uniform sampler2D reedT;

vec2 onScreen(vec3 d) {
  float z = max(dot(d, u.fwd.xyz), 0.05);
  return vec2(dot(d, u.right.xyz) / u.res.z, -dot(d, u.up.xyz)) * u.eye.w / z * 0.5 + 0.5;
}
float bar(vec2 p, vec2 a, vec2 b, float soft) { vec2 q = max(abs(p - a) - b, 0.0); return 1.0 - smoothstep(0.0, soft, length(q)); }

/** The birds: dark, with the air between us and them, and some light from where the sun went. */
vec3 birds(vec3 c, vec3 d, vec3 air, vec4 b) {
  if (b.a < 0.004) return c;
  vec2 t = b.xy / b.a;
  float back = pow(max(dot(d, u.sun.xyz), 0.0), 6.0);
  vec3 ink = u.zen.xyz * 0.05 * (0.3 + t.x) + air * 0.035 * t.x + u.glow.xyz * 0.05 * t.x * back;
  return mix(c, mix(ink, air, sat(t.y)), b.a);
}
/** Everything beyond the fields, in a direction above the horizon. */
vec3 beyond(vec3 d, float px, bool mirrored) {
  vec2 uv = onScreen(d);
  vec3 c = textureLod(skyT, clamp(uv, 0.002, 0.998), 0.0).rgb;
  vec3 low = c;
  float cloud = textureLod(skyT, clamp(uv, 0.002, 0.998), 0.0).a;
  // stars, the moon, the sun
  if (u.cloud.w > 0.01) {
    vec2 g = vec2(atan(d.x, d.z), asin(d.y)) * 190.0, i = floor(g);
    float r = hash21(i);
    vec2 o = fract(g) - 0.5 - 0.35 * (vec2(hash21(i + 7.0), hash21(i + 13.0)) * 2.0 - 1.0);
    float s = step(0.962, r) * exp(-dot(o, o) * 170.0) * (0.12 + 3.5 * pow(fract(r * 371.0), 9.0));
    c += s * u.cloud.w * (1.0 - cloud) * smoothstep(0.03, 0.35, d.y) * (0.75 + 0.25 * sin(u.res.w * 3.0 + r * 900.0));
  }
  float m = length(cross(d, u.moon.xyz));
  if (u.moon.w > 0.01 && m < 0.06 && dot(d, u.moon.xyz) > 0.0) {
    vec3 x = normalize(cross(vec3(0, 1, 0), u.moon.xyz)), y = cross(u.moon.xyz, x);
    vec2 q = vec2(dot(d, x), dot(d, y)) / 0.021;
    float r2 = dot(q, q), disc = 1.0 - smoothstep(1.0 - px * 60.0, 1.0 + px * 60.0, sqrt(r2));
    if (disc > 0.0) {
      float z = sqrt(max(1.0 - r2, 0.0)), seas = vnoise(q * 1.7 + 4.0) * 0.6 + vnoise(q * 4.1 + 1.0) * 0.3 + vnoise(q * 9.0) * 0.15;
      float lit = smoothstep(-0.05, 0.35, dot(vec3(q, z), normalize(vec3(-0.55, 0.15, 0.82))));
      c = mix(c, vec3(1.5, 1.42, 1.25) * (0.5 + 0.6 * smoothstep(0.62, 0.36, seas)) * lit + c * 0.6, disc * min(u.moon.w, 1.0) * (1.0 - 0.6 * cloud));
    }
  }
  float s = length(cross(d, u.sun.xyz));
  if (u.sun.w > 0.0 && dot(d, u.sun.xyz) > 0.0) c += u.glow.xyz * u.sun.w * (1.0 - smoothstep(0.0155, 0.0175, s)) * 9.0;

  // the far side of the polder
  float el = degrees(asin(clamp(d.y, 0.0, 1.0)));
  if (el < ${f(LINE_EL)}) {
    float az = degrees(atan(d.x, d.z));
    vec2 p = vec2(az / ${f(LINE_AZ)} + 0.5, 1.0 - el / ${f(LINE_EL)});
    float deg = degrees(px);
    vec4 l = textureLod(lineT, p, max(0.0, log2(deg * ${f(LINE_W / LINE_AZ)})));
    vec2 q = vec2(az, el) - ${vec([MILL.az, MILL.el])};
    if (dot(q, q) < ${f((MILL.r + 0.1) ** 2)}) { // four sails, each a spar with a frame on one side
      float cs = cos(u.wind.x), sn = sin(u.wind.x), sail = 0.0;
      q = mat2(cs, sn, -sn, cs) * q;
      for (int i = 0; i < 4; i++) {
        sail = max(sail, bar(q, vec2(0.0, ${f(MILL.r / 2)}), vec2(0.014, ${f(MILL.r / 2)}), deg));
        vec2 k = vec2(fract(q.x / 0.055) - 0.5, fract(q.y / 0.075) - 0.5);
        float mesh = max(smoothstep(0.30, 0.44, abs(k.x)), smoothstep(0.30, 0.44, abs(k.y)));
        sail = max(sail, bar(q, vec2(0.085, ${f(MILL.r * 0.58)}), vec2(0.075, ${f(MILL.r * 0.4)}), deg) * mix(mesh, 0.55, sat(deg * 25.0)));
        q = vec2(q.y, -q.x);
      }
      l = mix(l, vec4(0.2, 0.0, 0.0, 1.0), sail);
    }
    if (l.a > 0.0) {
      float haze = sat(l.r / l.a * 0.85 + 0.10 + u.low.w * 0.5 * exp(-el * 2.0));
      c = mix(c, mix(u.land.xyz * 0.25, low, haze), l.a);
    }
  }
  if (mirrored && uv.y > 0.0 && uv.x > 0.0 && uv.x < 1.0) {
    vec2 o = vec2(0.0, 1.5) / u.res.xy;
    c = birds(c, d, low, 0.4 * textureLod(flockT, uv, 0.0) + 0.3 * textureLod(flockT, uv + o, 0.0) + 0.3 * textureLod(flockT, uv - o, 0.0));
  }
  return c;
}
/** One row of reeds, z metres away and h high; returns coverage and tone. */
vec2 reeds(vec3 d, float z, float h, float px, float seed) {
  vec2 fl = normalize(u.fwd.xz);
  float ahead = dot(d.xz, fl);
  if (ahead < 0.05) return vec2(0.0);
  float k = z / ahead, y = (u.eye.y + d.y * k) / h;
  if (y > 1.02 || y < 0.0) return vec2(0.0);
  float x = dot(d.xz, vec2(fl.y, -fl.x)) * k + atan(fl.x, fl.y) * z + seed, t = u.res.w;
  float gust = sin(t * 0.7 + x * 0.35) * 0.5 + sin(t * 1.9 + x * 1.1) * 0.3 + sin(t * 5.1 + x * 2.7) * 0.07 + u.wind.y * 1.2 * sin(t * 9.0 + x * 1.7);
  x += (0.05 + 0.05 * gust) * h * y * y;
  float lod = max(0.0, log2(px * k / h * ${f(REED_H)}) - 0.3);
  vec4 c = textureLod(reedT, vec2(x / (h * ${f(REED_W / REED_H)}), 1.0 - clamp(y, 0.004, 0.996)), lod);
  return vec2(c.a, c.r / max(c.a, 0.01));
}
void main() {
  vec2 n = vec2(vUv.x * 2.0 - 1.0, 1.0 - vUv.y * 2.0);
  vec3 v = u.fwd.xyz * u.eye.w + u.right.xyz * n.x * u.res.z + u.up.xyz * n.y;
  float px = 2.0 / (u.res.y * length(v)); // the size of a pixel, in radians
  vec3 d = normalize(v), r = d;
  float water = 0.0, far = 1.0;
  vec3 field = vec3(0.0);
  bool ground = d.y < 0.0;
  if (ground) {
    float k = u.eye.y / max(-d.y, 1e-4);
    vec2 p = u.eye.xz + d.xz * k;
    float foot = px * k, deep = foot / max(-d.y, 1e-3); // a pixel on the ground, across and away
    far = 1.0 - exp(-k * 0.0012 * (1.0 + 1.6 * u.low.w) / (1.0 + u.eye.y * 0.02));
    float over = foot + deep * abs(d.x / max(d.z, 0.1)); // and sideways
    // the polder: long strips of grass between ditches, and one wide canal
    float lane = abs(fract(p.x / 38.0 + 0.27) - 0.5) * 38.0, wob = mix(vnoise(p * vec2(0.6, 0.11)), 0.5, sat(deep * 0.12)) * 0.5;
    float bank = 18.25 - wob * 0.8, ditch = smoothstep(bank - over, bank + over + 0.05, lane) * min(1.0, 1.4 / over);
    float mid = -9.0 + 14.0 * sin(p.y * 0.006 + 0.6) + p.y * 0.07, cd = abs(p.x - mid) - 6.5 - 1.6 * mix(vnoise(p * vec2(0.23, 0.12)), 0.5, sat(deep * 0.1));
    float canal = 1.0 - smoothstep(-over, over + 0.05, cd);
    float low = vnoise(p * vec2(0.055, 0.035) + 3.0) * 0.62 + vnoise(p * vec2(0.17, 0.11)) * 0.27 + vnoise(p * vec2(0.9, 0.5)) * 0.11;
    float wet = u.land.w, flood = smoothstep(0.80 - wet * 0.62 - 0.012, 0.80 - wet * 0.62 + 0.02 + min(deep * 0.02, 0.2), low) * step(0.01, wet);
    water = max(max(ditch, canal), flood);
    // grass: tufts close by, strips of mown and rough further off
    if (water < 0.996) {
    float fine = mix(vnoise(p * vec2(9.0, 4.0)), 0.5, sat(deep * 3.0)), rough = mix(vnoise(p * vec2(1.3, 0.5)), 0.5, sat(deep * 0.35));
    float strip = hash21(vec2(floor(p.x / 38.0 + 0.27), floor(p.y / 150.0)));
    field = u.land.xyz * (0.45 + 0.55 * fine) * (0.6 + 0.7 * rough) * (0.75 + 0.6 * strip);
    float edge = exp(-abs(cd) * 0.9) * (1.0 - canal) + exp(-abs(lane - bank) * 1.6) * 0.7;
    field *= 1.0 - 0.55 * sat(edge);
    }
    if (water > 0.004) {
    // ripples; less of them far away, where they would only make noise
    vec2 q = p * vec2(1.1, 2.2) + vec2(0.0, u.res.w * 0.6);
    float calm = 1.0 / (1.0 + deep * 1.2);
    vec2 rip = (vec2(vnoise(q * 1.7), vnoise(q * 1.7 + 19.0)) + 0.5 * vec2(vnoise(q * 4.3 + u.res.w * 0.5), vnoise(q * 4.3 - 9.0)) - 0.75) * (0.022 + 0.05 * u.wind.y) * calm;
    r = normalize(vec3(d.x + rip.x, abs(d.y) + abs(rip.y) * 0.8 + 0.0006, d.z));
    }
  }
  vec3 c = vec3(0.0);
  if (!ground || water > 0.004) c = beyond(r, px, ground);
  if (ground) {
    float f = 0.06 + 0.94 * pow(1.0 - sat(-d.y), 5.0);
    c = c * f * 0.94 + u.zen.xyz * 0.02;
    c = mix(field, c, water);
    vec3 haze = textureLod(skyT, clamp(onScreen(normalize(vec3(d.x, 0.004, d.z))), 0.002, 0.998), 0.0).rgb;
    c = mix(c, haze, far);
  }
  // mist over the fields
  float m = u.low.w / (1.0 + u.eye.y * 0.06) * exp(-abs(d.y) * 34.0);
  if (m > 0.004) {
  m *= (0.55 + 0.6 * vnoise(vec2(atan(d.x, d.z) * 9.0 + u.res.w * 0.02, d.y * 60.0)));
  c = mix(c, textureLod(skyT, clamp(onScreen(normalize(vec3(d.x, 0.02, d.z))), 0.002, 0.998), 0.0).rgb, sat(m) * 0.8);
  }
  vec4 b = textureLod(flockT, vUv, 0.0);
  if (b.a > 0.0) c = birds(c, d, textureLod(skyT, clamp(onScreen(vec3(d.x, max(d.y, 0.01), d.z)), 0.002, 0.998), 0.0).rgb, b);
  // reeds: the bed where the birds sleep, and the ones beside the camera
  vec3 dark = u.zen.xyz * 0.035 + u.low.xyz * 0.012;
  if (u.lens.w > 0.0 && abs(d.y) < 0.05) {
    vec2 a = reeds(d, ${f(ROOST[2])} - 4.0, 3.4 * u.lens.w, px, 0.0);
    float x = d.x / max(d.z, 0.05) * ${f(ROOST[2])} - (${f(ROOST[0])});
    a.x *= smoothstep(36.0, 26.0, abs(x) + 7.0 * vnoise(vec2(x * 0.2, 1.0)));
    c = mix(c, mix(dark + u.low.xyz * 0.10 * a.y, u.low.xyz, 0.09), a.x);
  }
  if (u.lens.z > 0.0) {
    vec2 a = reeds(d, 11.0, 2.9 * u.lens.z, px, 3.0), b = reeds(d, 6.5, 2.35 * u.lens.z, px, 41.0);
    float rim = pow(max(dot(d, u.sun.xyz), 0.0), 8.0);
    c = mix(c, dark + (u.low.xyz * 0.16 + u.glow.xyz * 0.22 * rim) * a.y, a.x);
    c = mix(c, dark * 0.7 + (u.low.xyz * 0.10 + u.glow.xyz * 0.16 * rim) * b.y, b.x);
  }
  fragColor = vec4(min(c, 24.0), 1.0);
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
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb * 0.4 + c / 12.0 * 0.7, 1.0);
}
`;
const FILM_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), min(1.0 / u.res.z, 1.8));
  vec3 c = textureLod(sceneT, vUv, 0.0).rgb;
  c = mix(c, textureLod(bloomT, vUv, 0.0).rgb, u.fx.w);
  c *= u.fx.z * (1.0 - 0.42 * smoothstep(0.12, 1.15, dot(q, q)));
  c = max(vec3(dot(u.h0.xyz, c), dot(u.h1.xyz, c), dot(u.h2.xyz, c)), 0.0);
  c = max(mix(vec3(dot(c, vec3(0.25, 0.65, 0.1))), c, 1.22), 0.0);
  c = film(c * abs(u.fx.y));
  vec2 g = vUv * u.res.xy + fract(u.res.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.x * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c, 1.0);
}
`;
// ---------------------------------------------------------------------------------------------
// The evening: six moments, from the last sun to the next morning

interface Look {
  zen: V3; mid: V3; low: V3; glow: V3; cloud: V3; land: V3;
  haze: number; cover: number; mist: number; spread: number; stars: number;
  sun: [number, number, number]; // azimuth, elevation, disc
  moon: number; exposure: number;
}
const LOOK_NAMES = ['gold', 'rose', 'ember', 'blue', 'moon', 'dawn'] as const;
const LOOKS: Record<(typeof LOOK_NAMES)[number], Look> = {
  gold: { zen: [0.085, 0.165, 0.26], mid: [0.33, 0.34, 0.31], low: [0.9, 0.42, 0.2], glow: [1.5, 0.52, 0.17], cloud: [0.95, 0.66, 0.44], land: [0.075, 0.07, 0.024], haze: 0.00055, cover: 0.6, mist: 0.25, spread: 1.3, stars: 0, sun: [-21, 4.6, 1], moon: 0, exposure: 0.62 },
  rose: { zen: [0.055, 0.115, 0.14], mid: [0.23, 0.235, 0.22], low: [0.52, 0.2, 0.145], glow: [0.85, 0.3, 0.14], cloud: [0.52, 0.29, 0.25], land: [0.03, 0.033, 0.015], haze: 0.00050, cover: 0.25, mist: 0.2, spread: 1, stars: 0, sun: [-21, -3, 0], moon: 0, exposure: 0.85 },
  ember: { zen: [0.028, 0.042, 0.095], mid: [0.18, 0.095, 0.13], low: [0.84, 0.2, 0.062], glow: [0.95, 0.22, 0.05], cloud: [0.72, 0.19, 0.095], land: [0.018, 0.016, 0.01], haze: 0.00046, cover: 0.85, mist: 0.15, spread: 1.2, stars: 0.1, sun: [-21, -2.2, 0], moon: 0, exposure: 0.74 },
  blue: { zen: [0.015, 0.032, 0.066], mid: [0.055, 0.105, 0.155], low: [0.27, 0.21, 0.225], glow: [0.4, 0.17, 0.11], cloud: [0.085, 0.105, 0.165], land: [0.010, 0.013, 0.013], haze: 0.00055, cover: 0.4, mist: 0.55, spread: 1, stars: 0.35, sun: [-21, -7, 0], moon: 0.25, exposure: 1.15 },
  moon: { zen: [0.007, 0.013, 0.032], mid: [0.02, 0.041, 0.078], low: [0.062, 0.1, 0.145], glow: [0, 0, 0], cloud: [0.055, 0.075, 0.105], land: [0.006, 0.008, 0.009], haze: 0.00059, cover: 0.5, mist: 0.7, spread: 1, stars: 1, sun: [-21, -12, 0], moon: 1, exposure: 1.5 },
  dawn: { zen: [0.1, 0.16, 0.23], mid: [0.35, 0.3, 0.315], low: [0.85, 0.5, 0.36], glow: [1.25, 0.65, 0.36], cloud: [0.9, 0.56, 0.46], land: [0.05, 0.055, 0.032], haze: 0.00080, cover: 0.4, mist: 1, spread: 1.6, stars: 0, sun: [19, 2.2, 0.7], moon: 0, exposure: 0.66 },
};
function mixLook(a: Look, b: Look, t: number): Look {
  const n = (k: 'haze' | 'cover' | 'mist' | 'spread' | 'stars' | 'moon' | 'exposure') => lerp(a[k], b[k], t);
  const v = (k: 'zen' | 'mid' | 'low' | 'glow' | 'cloud' | 'land'): V3 => [0, 1, 2].map(i => lerp(a[k][i], b[k][i], t)) as V3;
  return { zen: v('zen'), mid: v('mid'), low: v('low'), glow: v('glow'), cloud: v('cloud'), land: v('land'), haze: n('haze'), cover: n('cover'), mist: n('mist'), spread: n('spread'), stars: n('stars'), moon: n('moon'), exposure: n('exposure'),
    sun: [0, 1, 2].map(i => lerp(a.sun[i], b.sun[i], t)) as V3 };
}
const toward = (az: number, el: number): V3 => { const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180; return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)]; };

// ---------------------------------------------------------------------------------------------
// The cameras

type ShotName = 'wide' | 'mirror' | 'tele' | 'inside' | 'under' | 'reeds';
interface Shot {
  at: V3; fov: number;
  horizon: number;  // where the horizon is, -1 (bottom) .. 1, for a camera that stands still
  follow: number;   // how much it turns along with the flock
  reeds: number; wet: number; aperture: number;
  sink: number;     // how much lower the flock flies
  beats: number; weight: number; calm: boolean;
}
const SHOTS: Record<ShotName, Shot> = {
  wide: { at: [0, 2.6, 0], fov: 41, horizon: -0.8, follow: 0.22, reeds: 0, wet: 0.22, aperture: 0, sink: 0, beats: 24, weight: 3, calm: true },
  mirror: { at: [6, 1.5, 20], fov: 47, horizon: -0.26, follow: 0.15, reeds: 0, wet: 1, aperture: 0, sink: 6, beats: 20, weight: 2.4, calm: true },
  tele: { at: [0, 3, 0], fov: 20, horizon: -2, follow: 1, reeds: 0, wet: 0.2, aperture: 0, sink: 0, beats: 12, weight: 2, calm: true },
  inside: { at: [0, 0, 0], fov: 56, horizon: -9, follow: 0, reeds: 0, wet: 0.3, aperture: 0.05, sink: 0, beats: 8, weight: 1.8, calm: false },
  under: { at: [0, 1.7, 168], fov: 62, horizon: -9, follow: 1, reeds: 0, wet: 0, aperture: 0, sink: 12, beats: 8, weight: 1.2, calm: false },
  reeds: { at: [-12, 1.7, 0], fov: 30, horizon: -0.62, follow: 0.3, reeds: 1, wet: 0.5, aperture: 0, sink: 26, beats: 16, weight: 1.8, calm: true },
};
const SHOT_NAMES = Object.keys(SHOTS) as ShotName[];
const FORM_NAMES = ['ribbon', 'ball', 'ring', 'roost'] as const;

interface Music {
  beat: number;    // seconds
  steady: number;  // 0..1, how sure the beat is (smoothed); music without one only ripples
  kick: number;    // how hard this frame's hit is for the flock
  count: number;   // beats heard
  hit: number;     // strength of a beat in this frame, or 0
  bar: boolean;    // this beat starts a bar
  pulse: number; hat: number; bass: number; energy: number;
  snareHit: number;
  melody: number;  // 0..1, how high the tune is
}

const MAX_RENDER_PIXELS = 1920 * 1200;
const QUALITY = [1, 0.85, 0.72, 0.6];

/** Two textures that are written in one pass. */
interface State { pos: WebGLTexture; vel: WebGLTexture; target: Target }
function createState(gl: GL): State {
  const full = !!gl.getExtension('EXT_color_buffer_float');
  const tex = () => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, full ? gl.RGBA32F : gl.RGBA16F, SIDE, SIDE);
    setSampling(gl, 'nearest');
    return t;
  };
  const pos = tex(), vel = tex(), fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pos, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, vel, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { pos, vel, target: { tex: pos, fbo, w: SIDE, h: SIDE } };
}

const Murmuration: VisualizerFactory = async ({ container, metadata }) => {
  const params = new URLSearchParams(location.search);
  const views = createCamera(SHOT_NAMES, params.get('shot'), () => shot, (_, name) => {
    shotBeats = shotAge = 0;
    if (name && name !== shot) cut(name);
  });
  const lockSky = LOOK_NAMES.findIndex(a => a === params.get('sky'));
  const lockForm = FORM_NAMES.find(a => a === params.get('form'));

  const app = await startGL(container, 'murmuration', {
    crowd: { vs: CROWD_VS, fs: CROWD_FS, textures: ['posT', 'velT'] },
    fly: { fs: FLY_FS, textures: ['pathT', 'posT', 'velT', 'gridT'] },
    birds: { vs: BIRD_VS, fs: BIRD_FS, textures: ['posT', 'velT', 'birdT'] },
    sky: { fs: SKY_FS, textures: ['noiseT'] },
    land: { fs: LAND_FS, textures: ['noiseT', 'skyT', 'flockT', 'lineT', 'reedT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    film: { fs: FILM_FS, screen: true, textures: ['sceneT', 'bloomT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const set = (k: Field, v: readonly number[], at = 0) => ubo.data.set(v, AT[k] + at * 4);

  // --- drawings --------------------------------------------------------------------------------
  const drawing = async (draw: () => HTMLCanvasElement, repeat: boolean) => {
    const c = draw(), t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    setSampling(gl, 'trilinear');
    if (repeat) gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    await new Promise(r => setTimeout(r));
    return t;
  };
  const birdT = await drawing(drawStarling, false), lineT = await drawing(drawSkyline, true), reedT = await drawing(drawReeds, true);
  const noiseT = gl.createTexture()!;
  {
    const n = 256, rnd = seeded(5), px = new Uint8Array(n * n).map(() => rnd() * 256);
    gl.bindTexture(gl.TEXTURE_2D, noiseT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, n, n, 0, gl.RED, gl.UNSIGNED_BYTE, px);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    setSampling(gl, 'linear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  }

  // --- targets ---------------------------------------------------------------------------------
  const states = [createState(gl), createState(gl)];
  let now = 0;
  const gridT = createTarget(gl, GRID[0] * TILES[0], GRID[1] * TILES[1], 'rgba16f');
  const pathData = new Float32Array(PATH * 3 * 4);
  const pathT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, pathT);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, PATH, 3);
  setSampling(gl, 'nearest');
  let flockT!: Target, skyT!: Target, sceneT!: Target;
  let downs: Target[] = [], ups: Target[] = [], targets: Target[] = [];
  let size: [number, number, number] = [1, 1, 1], aspect = 1.78, W = 2, H = 2;
  let quality = 0, settled = false, slowT = 0, slowN = 0, before = 0;

  function build(w: number, h: number, dpr: number) {
    size = [w, h, dpr];
    const cssW = Math.max(1, w), cssH = Math.max(1, h), s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH)));
    W = canvas.width = Math.max(2, Math.round(cssW * s));
    H = canvas.height = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (d: number, f: TargetFormat) => { const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), f); targets.push(t); return t; };
    const q = QUALITY[quality];
    flockT = tex(q, 'rgba8');
    sceneT = tex(q, 'rgba16f');
    skyT = tex(0.25, 'rgba16f');
    downs = [4, 8, 16, 32, 64].map(k => tex(1 / k, 'rgba16f'));
    ups = [4, 8, 16, 32].map(k => tex(1 / k, 'rgba16f'));
  }
  /** Lowers the resolution while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < (quality ? 90 : 60)) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (ms < 20.5) { before = 0; return; }
    if (before && ms > before * 0.95) { quality--; settled = true; build(...size); return; }
    if (quality === QUALITY.length - 1) { settled = true; return; }
    before = ms;
    quality++;
    build(...size);
  }

  // --- listening -------------------------------------------------------------------------------
  const m: Music = { beat: 0.5, steady: 0, kick: 0, count: 0, hit: 0, bar: false, pulse: 0, hat: 0, bass: 0, energy: 0, snareHit: 0, melody: 0.4 };
  let eFast = -1, eMid = 0, drums = 0, eSlow = 0, eWarm = 0, ePeak = 0.05, drop = 0, wasDrop = 0, sinceDrop = 99, quiet = 0, full = 0.3, dropNow = false, pLo = 0.4, pHi = 0.6;
  function listen(audio: AudioFrame, sens: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const sm = (p: number, v: number, s: number) => p + (Math.min(1.3, v * sens) - p) * (1 - tau(s));
    const rms = audio.silent ? 0 : audio.level.rms;
    if (audio.beat.confidence > 0.3 && audio.beat.period > 0) m.beat = clamp(audio.beat.period, 0.3, 1.1);
    m.hit = beatHit(audio) ? clamp(beatStrength(audio) * Math.sqrt(sens), 0.06, 1) : 0;
    if (m.hit) m.count++;
    m.steady += (smooth((audio.silent ? 0 : audio.beat.confidence - 0.3) / 0.4) - m.steady) * (1 - tau(1.5));
    // an accent (no steady beat: a piano chord, a low note) is a ripple; a beat hits as hard as the drums are
    m.kick = !m.hit ? 0 : audio.beat.isBeat ? m.hit * (0.3 + 0.7 * m.steady) * (0.5 + 0.5 * clamp(audio.beat.strength * 1.4)) : m.hit * 0.3;
    m.bar = m.hit > 0 && (audio.beat.barKnown ? audio.beat.barBeat === 0 : m.count % 4 === 0);
    m.pulse = Math.max(m.pulse * tau(0.13), m.hit);
    m.hat = sm(m.hat, audio.silent ? 0 : audio.onsets.hat.envelope, 0.03);
    m.snareHit = audio.onsets.snare.hit ? clamp(0.4 + 0.5 * audio.onsets.snare.strength) * Math.min(1.2, Math.sqrt(sens)) * (0.25 + 0.75 * m.steady) : 0;
    m.bass = sm(m.bass, audio.silent ? 0 : (audio.bands.sub + audio.bands.bass) * 0.5, 0.2);
    m.energy = sm(m.energy, rms * 2.2, 0.45);
    // how high the tune lies: the weight of the spectrum between 250 Hz and 3 kHz, in its own range
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.8 }), hz = audio.sampleRate / 2048;
    let sum = 0, w = 0;
    for (let i = 0; i < 24; i++) {
      const at = 250 * Math.pow(12, i / 24), a = Math.floor(at / hz), v = avg(spec, a, Math.max(a + 1, Math.floor((at * 1.109) / hz))) / 255;
      sum += v * v * v * i; w += v * v * v;
    }
    if (w > 0.02 && !audio.silent) {
      const c = sum / w / 24;
      pLo = Math.min(c, pLo + (c - pLo) * (1 - tau(5))); pHi = Math.max(c, pHi + (c - pHi) * (1 - tau(5)));
      m.melody += (clamp((c - pLo) / Math.max(0.1, pHi - pLo)) - m.melody) * (1 - tau(0.25));
    } else m.melody += (0.4 - m.melody) * (1 - tau(1));
    // how full the arrangement is, against the loudest of the last minutes; and drops
    if (eFast < 0) { if (rms > 0) eFast = eSlow = eMid = rms; }
    else { eFast += (rms - eFast) * (1 - tau(0.3)); eSlow += (rms - eSlow) * (1 - tau(6)); eWarm += dt; }
    ePeak = Math.max(0.05, Math.max(ePeak * tau(150), eSlow));
    eMid += (rms - eMid) * (1 - tau(1.1));
    drums += ((audio.silent ? 0 : 0.5 * audio.beat.confidence + 0.5 * audio.beat.strength) - drums) * (1 - tau(2.5));
    full = smooth((eMid / ePeak - 0.3) / 0.45) * Math.pow(clamp(0.1 + 0.5 * clamp(eSlow / 0.28) + 0.42 * drums), 1.5);
    const jump = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3) * clamp((eWarm - 3) / 3) : 0;
    drop += (jump - drop) * (1 - tau(jump > drop ? 0.12 : 1.1));
    sinceDrop += dt;
    // (a real one: loud, and after a lull, not just the swell of a piano)
    dropNow = drop > 0.5 && wasDrop <= 0.5 && sinceDrop > 9 && eWarm > 8 && eFast > 0.2 && eSlow < ePeak * 0.8;
    if (dropNow) sinceDrop = 0;
    wasDrop = drop;
    quiet = audio.silent ? quiet + dt : 0;
  }

  // --- the path --------------------------------------------------------------------------------
  // it keeps to a part of the sky that the camera can see, and is written one sample per tick
  let time = Math.random() * 200, walk = Math.random() * 40, tick = 0, lift = 0, sink = 0, wide = 24, curl = 1, roll = 0;
  let at: V3 = [0, 70, 215], dir: V3 = [1, 0, 0], side: V3 = [0, 1, 0];
  const route = (w: number): V3 => {
    const x = clamp(aspect / 1.78, 0.4, 1.1), tall = aspect < 1 ? 1.35 : 1;
    return [x * (92 * Math.sin(w) + 34 * Math.sin(w * 2.31 + 1)), (70 - sink) * (tall > 1 ? 1.15 : 1) + tall * (20 * Math.sin(w * 1.7 + 0.5) + 15 * Math.sin(w * 0.73 + 2)) + lift, 215 + 52 * Math.sin(w * 1.31 + 4)];
  };
  function write(dt: number, speed: number) {
    const a = route(walk), b = route(walk + 0.01);
    walk += (dt * speed) / (Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.01 + 8);
    const p = route(walk), d = norm(add(p, at, -1));
    if (Math.hypot(...add(p, at, -1)) > 1e-4) dir = norm(add(dir, add(d, dir, -1), 0.5));
    at = p;
    side = norm(add(side, dir, -dot(side, dir)));
    const up = cross(dir, side), c = Math.cos(roll), s = Math.sin(roll);
    pathData.copyWithin(4, 0, pathData.length - 4);
    const row = (r: number, v: readonly number[]) => pathData.set(v, r * PATH * 4);
    row(0, [...at, wide]);
    row(1, [...add([side[0] * c, side[1] * c, side[2] * c], up, s), curl]);
    row(2, [...add([up[0] * c, up[1] * c, up[2] * c], side, -s), 2.4]);
  }
  const trace = (t: number): V3 => {
    const x = clamp(t / TICK - tick / TICK, 0, PATH - 2), i = Math.floor(x), q = x - i;
    return [0, 1, 2].map(k => lerp(pathData[i * 4 + k], pathData[i * 4 + 4 + k], q)) as V3;
  };
  for (let i = 0; i < PATH; i++) write(TICK, 22);

  // --- events ----------------------------------------------------------------------------------
  const waves = Array.from({ length: 4 }, () => ({ at: 0, age: 9, power: 0 }));
  let wave = 0, split = 0, splitAt = 4, ball = 0, ballT = 0, ring = 0, ringT = 0, formAge = 0, fill = 0.6, share = 0.6, tight = 1, gust = 0, sails = 0.3;
  let day = lockSky >= 0 ? lockSky : 1, hurry = 0;
  const hawk = { p: [40, 110, 190] as V3, v: [10, 0, 0] as V3, fear: 0, prey: 4, dive: 0 };
  let shot: ShotName = views.held ?? 'wide', shotBeats = 0, shotAge = 0, wetness = 0.2;
  const cam = { yaw: 0, pitch: 0.28, p: [0, 2.6, 0] as V3, focus: 200 };
  let centre: V3 = [0, 70, 215], born = 0, started = false, title = metadata?.title;

  function cut(to?: ShotName) {
    const calm = full < 0.45, ok = SHOT_NAMES.filter(n => n !== shot && (!calm || SHOTS[n].calm));
    let next = to;
    if (!next) {
      let r = Math.random() * ok.reduce((s, n) => s + SHOTS[n].weight, 0);
      next = ok.find(n => (r -= SHOTS[n].weight) < 0) ?? 'wide';
    }
    shot = views.held ?? next;
    shotBeats = shotAge = 0;
    aim(0);
  }
  /** Turns the camera; dt = 0 jumps. */
  function aim(dt: number) {
    const s = SHOTS[shot], f = dt ? 1 - Math.exp(-dt * 1.5) : 1;
    let yaw: number, pitch: number, p = s.at;
    if (shot === 'inside') { // along with the birds
      const a = trace(7.6), b = trace(4.6);
      p = add(a, [0, 3 + 1.5 * Math.sin(time * 0.6), 0]);
      const d = norm(add(b, p, -1));
      yaw = Math.atan2(d[0], d[2]); pitch = Math.asin(d[1]) + 0.02;
    } else {
      const d = norm(add(centre, p, -1)), half = Math.tan((fovOf(s) * Math.PI) / 360);
      yaw = Math.atan2(d[0], d[2]) * s.follow;
      pitch = s.follow === 1 ? Math.max(Math.asin(d[1]), Math.atan(half)) : Math.atan(-s.horizon * half) + 0.12 * s.follow * (Math.asin(d[1]) - 0.3);
    }
    const turn = Math.atan2(Math.sin(yaw - cam.yaw), Math.cos(yaw - cam.yaw));
    cam.yaw += turn * f;
    cam.pitch += (pitch - cam.pitch) * f;
    cam.p = p;
  }
  /** A narrow window gets a wider lens. */
  const fovOf = (s: Shot) => (aspect >= 1.5 ? s.fov : Math.min(aspect < 1 ? 66 : 80, (2 * Math.atan(Math.tan((s.fov * Math.PI) / 360) * Math.pow(1.5 / aspect, 0.6)) * 180) / Math.PI));

  function direct(dt: number) {
    const asleep = quiet > 2.5 || lockForm === 'roost';
    shotAge += dt; formAge += dt;
    if (dropNow && !asleep) {
      ballT = m.beat * 4; ringT = 0; formAge = 0;
      hurry = 1;
      waves.forEach(w => { w.power = 0; });
      cut(aspect < 1 || Math.random() < 0.6 ? 'wide' : 'mirror');
      gust = 1.5;
    }
    ballT -= dt; ringT -= dt;
    // now and then the whole flock turns in a ring
    if (m.bar && formAge > 45 && full > 0.5 && ballT <= 0 && ringT <= 0 && Math.random() < 0.3) { ringT = m.beat * 16; formAge = 0; }
    if (ballT < 0 && ballT + dt >= 0 && Math.random() < 0.6) ringT = m.beat * 12;
    const go = (v: number, on: boolean, up: number, down: number) => clamp(v + (on ? dt / up : -dt / down));
    ball = go(ball, ballT > 0 || lockForm === 'ball', 0.28, 1.6);
    ring = go(ring, ringT > 0 || lockForm === 'ring', 2.5, 2.5);

    if (m.hit) {
      shotBeats++;
      wave = (wave + 1) % waves.length;
      // the falcon strikes at the place it is closest to
      let best = 1e9;
      for (let t = 1.5; t < 8; t += 0.5) { const d = Math.hypot(...add(trace(t), hawk.p, -1)); if (d < best) { best = d; hawk.prey = t; } }
      waves[wave] = { at: hawk.prey, age: 0, power: m.kick };
      if (hawk.dive <= 0 && m.kick > 0.5) hawk.dive = Math.max(0.5, m.beat * 1.5);
      gust = Math.max(gust, 0.5 * m.kick);
    }
    for (const w of waves) w.age += dt;
    if (m.snareHit > 0.3) { split = Math.max(split, m.snareHit); splitAt = 2 + 5.5 * Math.random(); }
    split *= Math.exp(-dt / 0.32);
    gust *= Math.exp(-dt / 0.5);

    // the flock grows with the arrangement
    const want = clamp(0.42 + 0.62 * full, 0, 1);
    if (asleep) share = 0;
    else if (Math.abs(want - share) > 0.22 || (want > 0.97 && share < want)) share = want; // (not for every swell)
    fill += clamp(share - fill, -dt * (asleep ? 0.5 : 0.06), dt * 0.16);
    tight += (lerp(1.28, 0.62, clamp(m.bass * 1.15)) - tight) * (1 - Math.exp(-dt / 0.2));

    if (lockSky < 0) {
      hurry = Math.max(0, hurry - dt / 2.5);
      day = (day + dt / 62 + (hurry > 0 ? dt / 2.8 : 0)) % LOOK_NAMES.length;
    }
    const hold = SHOTS[shot].beats;
    if (!views.held && ((m.bar && shotBeats >= hold) || shotAge > 32)) cut();
  }

  function fly(dt: number, speed: number) {
    const calm = smooth((quiet - 1) / 3);
    lift += (clamp(m.melody - 0.42, -0.5, 0.6) * 46 - lift) * (1 - Math.exp(-dt / 0.7));
    sink += (SHOTS[shot].sink - sink) * (1 - Math.exp(-dt / 1.5));
    const loud = clamp(m.energy);
    wide += (lerp(30, 56, loud) - wide) * (1 - Math.exp(-dt / 0.4));
    curl = 1.1 * Math.sin(time * 0.23) + 1.2 * (m.melody - 0.4);
    roll += dt * (0.16 + 0.5 * loud) * speed;
    const pace = lerp(13, 27, loud) * lerp(1, speed, 0.8) * (1 - 0.4 * calm);
    tick += dt;
    while (tick >= TICK) { tick -= TICK; write(TICK, pace); }

    let c: V3 = [0, 0, 0];
    for (let i = 0; i < 8; i++) c = add(c, trace(LEAD + ((i + 0.5) / 8) * BODY * 0.85), 1 / 8);
    c[0] *= 1 - 0.75 * Math.max(ball, ring); // the big shapes belong in the middle
    centre = add(centre, add(c, centre, -1), 1 - Math.exp(-dt / 0.5));

    // the falcon circles above, and stoops on the beat
    hawk.dive -= dt;
    const diving = hawk.dive > 0 && ball < 0.1, a = time * 0.8;
    const goal = diving ? trace(Math.max(0.4, hawk.prey - 0.3)) : add(centre, [64 * Math.cos(a), 34 + 10 * Math.sin(a * 1.7), 46 * Math.sin(a)]);
    const top = diving ? 85 : 34, d = add(goal, hawk.p, -1), l = Math.hypot(...d) || 1;
    hawk.v = add(hawk.v, add([(d[0] / l) * top, (d[1] / l) * top, (d[2] / l) * top], hawk.v, -1), 1 - Math.exp(-dt * (diving ? 6 : 1.8)));
    hawk.p = add(hawk.p, hawk.v, dt);
    hawk.fear += ((diving ? 1 : 0.25) * (1 - calm) - hawk.fear) * (1 - Math.exp(-dt / 0.1));
  }

  function upload(dt: number, hue: number, scale: number) {
    const i = Math.floor(day) % LOOK_NAMES.length, look = mixLook(LOOKS[LOOK_NAMES[i]], LOOKS[LOOK_NAMES[(i + 1) % LOOK_NAMES.length]], lockSky >= 0 ? 0 : smooth((day % 1 - 0.35) / 0.65));
    const s = SHOTS[shot], foc = 1 / Math.tan((fovOf(s) * Math.PI) / 360);
    const sway = 0.0016, yaw = cam.yaw + sway * Math.sin(time * 0.83) + 0.0007 * Math.sin(time * 2.1), pitch = cam.pitch + sway * Math.sin(time * 0.67 + 2);
    const F: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)], R: V3 = [Math.cos(yaw), 0, -Math.sin(yaw)], Up = cross(F, R);
    wetness = s.wet;
    set('res', [canvas.width, canvas.height, aspect, time]);
    set('eye', [...cam.p, foc]);
    set('right', [...R, fill]);
    set('up', [...Up, dt]);
    set('fwd', [...F, 0.92 * lerp(1, scale, 0.8)]);
    set('path', [tick / TICK, tight, split, splitAt]);
    waves.forEach((w, n) => set('wave', [w.at, w.age, w.power, 0], n));
    set('form', [ball, ring, m.hat * 0.8, m.pulse]);
    set('ctr', [...centre, 46 + 5 * m.pulse]);
    set('hawk', [...hawk.p, hawk.fear]);
    set('zen', [...look.zen, look.haze]); set('mid', [...look.mid, look.cover]); set('low', [...look.low, look.mist]);
    set('glow', [...look.glow, look.spread]); set('cloud', [...look.cloud, look.stars]); set('land', [...look.land, wetness]);
    set('sun', [...toward(look.sun[0], look.sun[1]), look.sun[2]]);
    set('moon', [...toward(13, 12 + 8 * look.moon), look.moon]);
    set('lens', [shot === 'inside' ? 16 : 200, s.aperture, s.reeds, shot === 'under' || shot === 'inside' ? 0 : 1]);
    set('wind', [sails, gust, hawk.v[0], hawk.v[2]]);
    set('fx', [0.04, started ? smooth(born / 0.8) + 0.001 : -1, look.exposure, 0.07]);
    const h = (hue * Math.PI) / 180, c = Math.cos(h), sn = Math.sin(h), t = (1 - c) / 3, u = sn * 0.57735;
    set('h0', [c + t, t - u, t + u]); set('h1', [t + u, c + t, t - u]); set('h2', [t - u, t + u, c + t]);
    ubo.upload();
    gl.bindTexture(gl.TEXTURE_2D, pathT);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PATH, 3, gl.RGBA, gl.FLOAT, pathData);
  }

  // four corners per bird (and the falcon), shared by two triangles; no attributes
  const corners = gl.createBuffer()!;
  const quads = passes.vertexArray(() => {
    const idx = new Uint32Array((SIDE * SIDE + 1) * 6);
    for (let i = 0; i <= SIDE * SIDE; i++) idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 2, i * 4 + 1, i * 4 + 3], i * 6);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, corners);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  });
  /** Draws something for every bird into a cleared target. */
  function swarm(target: Target, p: typeof prog.birds, textures: WebGLTexture[], quad: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    passes.use(p);
    textures.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, quad ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
    gl.bindVertexArray(quads);
    if (quad) gl.drawElements(gl.TRIANGLES, (SIDE * SIDE + 1) * 6, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.POINTS, 0, SIDE * SIDE);
    gl.disable(gl.BLEND);
  }

  cut(views.held ?? 'wide');

  return app.instance({
    camera: views,
    resize: build,
    metadata(md) {
      if (md?.title && md.title !== title) { if (title) { hurry = 1; formAge = 99; } title = md.title; }
    },
    frame({ audio, settings, dt: rawDt }) {
      const dt = Math.min(rawDt, 1 / 24), speed = settings.speed, step = dt * lerp(1, speed, 0.6);
      time += step;
      born += dt;
      listen(audio, settings.sensitivity, dt);
      direct(dt);
      fly(dt, speed);
      sails += dt * (0.5 + 1.3 * m.energy) * lerp(1, speed, 0.7);
      aim(dt);
      upload(step, settings.hueShift, settings.scale);

      const from = states[now], to = states[1 - now];
      swarm(gridT, prog.crowd, [from.pos, from.vel], false);
      passes.draw(to.target, prog.fly, [pathT, from.pos, from.vel, gridT.tex]);
      now = 1 - now;
      started = true;
      swarm(flockT, prog.birds, [to.pos, to.vel, birdT], true);
      passes.draw(skyT, prog.sky, [noiseT]);
      passes.draw(sceneT, prog.land, [noiseT, skyT.tex, flockT.tex, lineT, reedT]);
      downs.forEach((d, i) => passes.draw(d, prog.down, [i ? downs[i - 1].tex : sceneT.tex]));
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [i === ups.length - 1 ? downs[i + 1].tex : ups[i + 1].tex, downs[i].tex]);
      passes.draw(null, prog.film, [sceneT.tex, ups[0].tex]);
      if (born > 1.5) adapt(rawDt);
    },
    dispose() {
      for (const t of [...targets, gridT]) deleteTarget(gl, t);
      for (const s of states) { gl.deleteFramebuffer(s.target.fbo); gl.deleteTexture(s.pos); gl.deleteTexture(s.vel); }
      gl.deleteBuffer(corners);
      for (const t of [birdT, lineT, reedT, noiseT, pathT]) gl.deleteTexture(t);
    },
  });
};
export default Murmuration;

export const options = [
  choice('sky', 'Sky', LOOK_NAMES),
  choice('form', 'Flock', FORM_NAMES),
];
