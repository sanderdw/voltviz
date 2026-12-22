/**
 * Nixie Clock. Six neon tubes on a black block tell the time of day, and show the music.
 *
 * One pass follows a ray through everything a tube is made of: the glass, which bends and mirrors
 * it, the honeycomb of the anode, ten numerals cut from sheet metal and stacked behind each other,
 * the ceramic discs and the rods that carry them. One numeral glows: the neon hugs its metal in a
 * thin sheath, lights the nine others from behind and shines on the wood, the brass and the table.
 * The numerals are distance fields made once from strokes. The picture is drawn small and refined
 * over time (the temporal pass of lib/film.ts), so a clock that stands still gets very sharp.
 *
 * Between two looks at the time the tubes show other designs (lib/nixie.ts): bars, a wave, magic
 * eyes, lightning, the name of the song and more. The tubes go dark one after another and come back
 * with the next one. A drop brings a loud design, a new song its title.
 *
 * Music: every tube burns on the current of its own band, bass at the left. A kick is a surge on
 * the supply, a snare lights the mercury vapour blue and flashes the colons, hats make a tube
 * flicker. When the time returns, the tubes run through all their numerals first.
 * URL parameters: shot=front|slant|low|along|macro|high|pair, look=midnight|walnut|ivory,
 * figure=clock|bars|scope|eye|plasma|letters|coil (stay on one design),
 * time=123456 (hold these digits), drop=1 (a drop every eight seconds).
 */
import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createCuts, noiseTexture, sceneBlock, setCamera } from '../lib/cinema';
import { createFilm, filmPrograms, FilmQuality, halton, hueRotate } from '../lib/film';
import { mix, Score, smooth } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { announcement, CELL, DATA_H, DATA_W, DESIGN_READ, designShader, DESIGNS, GASES, gasOf, isDesign, isRead, lineOf, needsRow, Program, segments, Shapes, type Design } from '../lib/nixie';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target } from '../lib/webgl2';
import type { OverlayProps, VisualizerFactory } from '../runtime/types';

/** Size of the output, and of the picture in it that the temporal pass refines. The output stays large: the fine lines need it. */
const QUALITY = [[1, 1], [1, 0.75], [1, 0.54], [1, 0.46], [0.84, 0.48], [0.75, 0.46]] as const;
/** Without a graphics card every ray counts: seconds per frame at the sizes above. */
const SOFTWARE = [0.4, 0.4] as const;

// --- the clock, in centimetres. The top of the wood is y = 0 and the tubes stand in a row at z = 0.
const DIGIT_Y = 3.55, WIRE = 0.027;
/** The numerals from the front to the back, the first one at Z0. No tube has them in order. */
const STACK = [1, 2, 6, 7, 5, 0, 4, 9, 8, 3] as const;
const Z0 = 0.54, DZ = 0.115;
const BASE_H = 1.75, BASE_D = 2.75, FOOT = 0.32;
interface Tube { x: number; colon: boolean }
const tubes = (...x: number[]): Tube[] => x.map(v => ({ x: v, colon: Math.abs(v) === 4.3 || v === 0 }));
const WIDE = { tubes: tubes(-10.45, -7, -4.3, -1.72, 1.72, 4.3, 7, 10.45), half: 13.1 };
/** A tall screen has room for hours and minutes only. */
const TALL = { tubes: tubes(-6.02, -2.58, 0, 2.58, 6.02), half: 8.6 };
const MAX = WIDE.tubes.length;

// --- the numerals ---------------------------------------------------------------------------------

type P = readonly [number, number];
const arc = (x: number, y: number, rx: number, ry: number, from: number, to: number): P[] => {
  const n = Math.max(6, Math.round(Math.abs(to - from) / 9));
  return Array.from({ length: n + 1 }, (_, i) => {
    const a = (from + ((to - from) * i) / n) * Math.PI / 180;
    return [x + rx * Math.cos(a), y + ry * Math.sin(a)];
  });
};
const curve = (a: P, b: P, c: P, d: P): P[] => Array.from({ length: 13 }, (_, i) => {
  const t = i / 12, s = 1 - t, k = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
  return [0, 1].map(j => a[j] * k[0] + b[j] * k[1] + c[j] * k[2] + d[j] * k[3]) as [number, number];
});
const SIX: P[][] = [arc(0, -0.86, 1, 1.02, 0, 360), curve([-1, -0.86], [-1, 0.55], [-0.45, 1.45], [0.62, 1.88])];
/** The thin, tall numerals of a tube: strokes around the middle, y up. */
const NUMERALS: readonly P[][][] = [
  [arc(0, 0, 1, 1.88, 0, 360)],
  [[[0, -1.88], [0, 1.88]]],
  [[...arc(0, 0.93, 0.95, 0.95, 165, -20), ...curve([0.893, 0.605], [0.6, -0.25], [-0.75, -1], [-0.98, -1.88]), [0.98, -1.88]]],
  [[...arc(0, 0.98, 0.88, 0.9, 155, -90), ...arc(0, -0.9, 1, 0.98, 90, -155)]],
  [[[0.98, -0.72], [-1, -0.72], [0.42, 1.88], [0.42, -1.88]]],
  [[[0.82, 1.88], [-0.72, 1.88], [-0.86, 0.02], ...arc(-0.02, -0.84, 1.02, 1.04, 126, -150)]],
  SIX,
  [[[-0.98, 1.88], [0.98, 1.88], ...curve([0.98, 1.88], [0.3, 0.7], [-0.2, -0.5], [-0.26, -1.88])]],
  [arc(0, 0.98, 0.86, 0.9, 0, 360), arc(0, -0.9, 1, 0.98, 0, 360)],
  SIX.map(s => s.map(([x, y]): P => [-x, -y])),
];
const CELL_W = 208, CELL_H = 302, FIELD_W = 1.7, FIELD_H = 2.465;

/** Distances to the strokes: a row of cells in the order of the stack. */
function numeralFields(): Float32Array {
  const out = new Float32Array(CELL_W * 10 * CELL_H);
  STACK.forEach((digit, n) => {
    const parts: number[] = [];
    for (const s of NUMERALS[digit]) for (let i = 1; i < s.length; i++) {
      const [ax, ay] = s[i - 1], dx = s[i][0] - ax, dy = s[i][1] - ay, l2 = dx * dx + dy * dy;
      if (l2 > 1e-9) parts.push(ax, ay, dx, dy, 1 / l2);
    }
    for (let j = 0; j < CELL_H; j++) for (let i = 0; i < CELL_W; i++) {
      const x = ((i + 0.5) / CELL_W * 2 - 1) * FIELD_W, y = ((j + 0.5) / CELL_H * 2 - 1) * FIELD_H;
      let best = 1e9;
      for (let k = 0; k < parts.length; k += 5) {
        const px = x - parts[k], py = y - parts[k + 1], dx = parts[k + 2], dy = parts[k + 3];
        const t = Math.min(1, Math.max(0, (px * dx + py * dy) * parts[k + 4])), ex = px - dx * t, ey = py - dy * t;
        best = Math.min(best, ex * ex + ey * ey);
      }
      out[(j * 10 + n) * CELL_W + i] = Math.sqrt(best);
    }
  });
  return out;
}

// --- the wood -------------------------------------------------------------------------------------

/** Walnut, 28 by 14 cm, drawn once: the root of its colour, and how much the lacquer shines. */
const WOOD_FS = FS_IO + /* glsl */ `
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
void main() {
  vec2 p = vUv * vec2(28.0, 14.0);
  // the board is cut through the rings of the tree at a low angle: long arches and tight lines
  float lean = fbm(p * vec2(0.045, 0.13) + 3.0), wobble = fbm(p * vec2(0.22, 1.1) + 21.0);
  float rings = p.y * 1.5 + 9.0 * lean + 0.55 * wobble, ring = fract(rings), year = hash(vec2(floor(rings), 5.0));
  float late = smoothstep(0.15, 0.93, ring) * smoothstep(1.0, 0.95, ring);
  // fibres: very long, very thin, never quite straight
  float y = p.y + 0.12 * wobble;
  float fibre = 0.55 * vnoise(vec2(p.x * 0.55, y * 52.0)) + 0.3 * vnoise(vec2(p.x * 1.3 + 9.0, y * 105.0)) + 0.15 * vnoise(vec2(p.x * 3.1, y * 190.0));
  float broad = fbm(vec2(p.x * 0.07, y * 0.55) + 40.0);
  vec3 c = mix(vec3(0.120, 0.050, 0.022), vec3(0.270, 0.132, 0.062), smoothstep(0.25, 0.72, broad * 0.75 + 0.25 * year));
  c = mix(c, vec3(0.036, 0.015, 0.008), (0.35 + 0.45 * year) * late);
  c *= 0.40 + 1.20 * fibre;
  // chatoyance: soft bands across the grain where the fibres lean
  c *= 0.86 + 0.28 * fbm(p * vec2(0.8, 0.16) + 9.0);
  // open pores: hair-thin dashes along the fibres
  float pore = smoothstep(0.74, 0.86, vnoise(vec2(p.x * 2.6 + 50.0 * hash(vec2(floor(y * 70.0), 1.0)), y * 70.0)));
  c *= 1.0 - 0.72 * pore * (1.0 - 0.6 * late);
  fragColor = vec4(sqrt(c), (0.70 + 0.30 * fibre) * (1.0 - 0.5 * pore));
}
`;

// --- the picture ----------------------------------------------------------------------------------

const { glsl, offset, floats, film } = sceneBlock({
  rres: 1, old: 1, oldR: 1, oldU: 1, oldF: 1, // the size of the picture and the last camera, for the temporal pass
  clock: 1,  // number of tubes, half width of the wood, light of the room, light of the far lamps
  tube: MAX, // x, a colon?, the numeral, the one before it
  lamp: MAX, // light of both numerals, mercury vapour, the lamp below the tube
  state: MAX, // design, how far its metal is there, filling, cell in the picture of designs
  neon: 3 * GASES.length, // for every filling: the metal, its sheath, the vapour
  cells: 6,  // for every design tube: x, design, segments of the letter, free
  play: 1,   // clock of the lightning, number of tubes, free, free
  led: 1,    // colour of the lamp below a tube, free
  wood: 2,   // tint of the block and how much of its grain shows; the same for the table
});
const f = (x: number) => x.toFixed(4);

const CLOCK_FS = FS_IO + glsl + /* glsl */ `
uniform sampler2D fieldT, woodT, noiseT, designT;
const float R = 1.5, WALL = 0.10, NECK = 5.95, DOME = 1.0;  // the glass
const float CAGE = 1.27, CY = ${f(DIGIT_Y)}, WIRE = ${f(WIRE)}, Z0 = ${f(Z0)}, DZ = ${f(DZ)};
const float LOW = 1.30, HIGH = 5.72, BAND = 0.10;                         // the ceramic discs
const float BH = ${f(BASE_H)}, BD = ${f(BASE_D)}, TABLE = ${f(-BASE_H - FOOT)}, ROUND = 0.22;
const float NONE = 1e5;

float box2(vec2 p, vec2 h) { vec2 q = abs(p) - h; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }

// the tube that a ray is in: its filling, and the design in it
vec3 HOT, GLOW, VAPOUR;
float cell = 0.0, there = 1.0;
bool drawn = false;
void enter(int i) {
  int g = int(u.state[i].z) * 3;
  HOT = u.neon[g].rgb; GLOW = u.neon[g + 1].rgb; VAPOUR = u.neon[g + 2].rgb;
  drawn = u.state[i].x > 0.5; there = u.state[i].y; cell = u.state[i].w;
}
${DESIGN_READ}
/** Distance to the line of the n-th numeral of the stack; q is measured from its middle. */
float numeral(float n, vec2 q) {
  const vec2 H = vec2(${f(FIELD_W)}, ${f(FIELD_H)});
  vec2 c = clamp(q, -H + 0.012, H - 0.012);
  return textureLod(fieldT, vec2((c.x / H.x * 0.5 + 0.5 + n) * 0.1, c.y / H.y * 0.5 + 0.5), 0.0).r + length(q - c);
}

/** What burns in this tube, the n-th numeral or a design: the distance to it and its strength. */
vec2 burning(float n, vec2 q) { return drawn ? design(cell, q).rb : vec2(numeral(n, q), 1.0); }
float metal(float n, vec2 q) { return drawn ? design(cell, q).g : numeral(n, q); }

// --- the room: a tall window at the left, a warm lamp behind at the right, lights far away -------

vec3 room(vec3 r, float soft) {
  const vec3 W = vec3(-0.9263, 0.3208, 0.1969), X = vec3(0.2079, 0.0, 0.9781), Y = vec3(0.3138, 0.9471, -0.0667);
  float w = dot(r, W);
  vec2 q = vec2(dot(r, X), dot(r, Y)) / max(w, 0.02);
  float pane = max(abs(q.x) - 0.25, abs(q.y - 0.05) - 0.62);
  float bars = min(abs(q.x), min(abs(q.y - 0.24), abs(q.y + 0.16))) - 0.012;
  float window = smoothstep(0.02, 0.30, w) * smoothstep(soft, -soft, pane) * mix(smoothstep(-soft, soft, bars), 0.92, sat(soft * 9.0));
  // a tall paper lamp, outside the picture
  vec2 l = vec2(atan(r.x, r.z) - 1.72, r.y - 0.25);
  float lamp = smoothstep(soft, -soft, max(abs(l.x) - 0.07, abs(l.y) - 0.42));
  vec3 c = vec3(0.60, 0.80, 1.0) * window * (0.8 + 0.5 * q.y) * 1.9 + vec3(1.0, 0.60, 0.30) * lamp * 0.95;
  c += mix(vec3(0.0042, 0.0032, 0.0030), vec3(0.030, 0.029, 0.032), sat(0.35 + 0.75 * r.y));
  c += vec3(0.105, 0.072, 0.046) * pow(sat(dot(r, vec3(0.42, 0.86, 0.29))), 7.0) + vec3(0.040, 0.050, 0.064) * pow(sat(dot(r, vec3(-0.58, 0.80, 0.12))), 10.0);
  return c * u.clock.z;
}

/** Lamps out of focus on the far side of the room, 80 cm behind the clock: x, y, size, phase. */
const vec4 LAMPS[14] = vec4[14](
  vec4(-74.0, 14.0, 3.4, 0.0), vec4(-58.0, 31.0, 2.6, 1.7), vec4(-46.0, 9.0, 2.2, 3.4), vec4(-37.0, 22.0, 3.8, 5.1), vec4(-27.0, 38.0, 2.4, 6.8), vec4(-15.0, 17.0, 2.9, 8.5), vec4(-6.0, 28.0, 3.5, 10.2),
  vec4(8.0, 12.0, 2.3, 11.9), vec4(19.0, 33.0, 2.8, 13.6), vec4(27.0, 20.0, 3.9, 15.3), vec4(38.0, 41.0, 2.5, 17.0), vec4(49.0, 15.0, 3.3, 18.7), vec4(60.0, 29.0, 2.7, 20.4), vec4(76.0, 10.0, 3.1, 22.1));
const vec3 TONES[14] = vec3[14](
  vec3(0.0450, 0.0162, 0.0036), vec3(0.0300, 0.0150, 0.0060), vec3(0.0700, 0.0210, 0.0035), vec3(0.0350, 0.0147, 0.0042), vec3(0.0084, 0.0168, 0.0238), vec3(0.0600, 0.0204, 0.0042), vec3(0.0300, 0.0150, 0.0066),
  vec3(0.0500, 0.0190, 0.0050), vec3(0.0380, 0.0120, 0.0024), vec3(0.0500, 0.0225, 0.0080), vec3(0.0300, 0.0102, 0.0024), vec3(0.0098, 0.0193, 0.0280), vec3(0.0500, 0.0240, 0.0100), vec3(0.0500, 0.0160, 0.0030));
vec3 beyond(vec3 o, vec3 d) {
  float t = (-80.0 - o.z) / min(d.z, -1e-3);
  vec2 p = o.xy + d.xy * t, w = (p - vec2(26.0, 20.0)) * vec2(0.016, 0.022);
  // a wall with the glow of a lamp on it
  vec3 c = (vec3(0.0030, 0.0028, 0.0032) + vec3(0.030, 0.0125, 0.0050) * exp(-dot(w, w))) * u.clock.z;
  for (int i = 0; i < 14; i++) {
    vec4 l = LAMPS[i];
    vec2 q = p - l.xy;
    float r2 = dot(q, q);
    if (r2 > sq(l.z + 0.6)) continue;
    float r = sqrt(r2);
    c += TONES[i] * smoothstep(l.z + 0.4, l.z - 0.4, r) * (0.70 + 0.30 * smoothstep(0.5 * l.z, l.z, r)) * u.clock.w * (0.85 + 0.25 * sin(u.res.w * 0.7 + l.w));
  }
  return c;
}

// --- the light of the tubes on everything around them ---------------------------------------------

vec3 warm(vec3 p, vec3 n) {
  vec3 sum = vec3(0.0);
  float led = 0.0;
  for (int i = 0; i < int(u.clock.x); i++) {
    float power = u.lamp[i].x + u.lamp[i].y;
    // a column of light: from the nearest part of it as well as from its middle
    vec3 l = vec3(u.tube[i].x, clamp(p.y + 0.6, 2.2, 5.0), 0.0) - p;
    float d2 = dot(l, l), big = u.tube[i].y > 0.5 ? 0.12 : 1.0;
    int gas = int(u.state[i].z) * 3;
    sum += mix(u.neon[gas + 1].rgb, u.neon[gas].rgb, 0.55) * power * big * sat(0.22 + 0.78 * dot(n, l) * inversesqrt(d2)) / (d2 + 2.0);
    vec2 g = p.xz - vec2(u.tube[i].x, 0.0);
    led += u.lamp[i].w * big * exp(-1.1 * max(length(g) - 1.6, 0.0)) * sat(0.3 + n.y);
  }
  return sum + u.led.rgb * led * 0.12;
}

/** The tubes as a surface mirrors them; the numerals blur with the roughness and the distance. */
vec3 mirrored(vec3 p, vec3 r, float rough) {
  vec3 c = vec3(0.0);
  if (r.z > -0.02) return c;
  float t = -p.z / r.z;
  if (t < 0.0) return c;
  vec3 q = p + r * t;
  float w = 0.09 + rough * t;
  for (int i = 0; i < int(u.clock.x); i++) {
    if (u.tube[i].y > 0.5 || abs(q.x - u.tube[i].x) > 1.8 + 3.0 * w) continue;
    enter(i);
    vec2 b = burning(u.tube[i].z, q.xy - vec2(u.tube[i].x, CY));
    float d = b.x;
    c += GLOW * b.y * u.lamp[i].x * exp(-sq(max(d - 0.05, 0.0) / w)) * 0.16 / w * 0.9;
  }
  return min(c, vec3(3.0));
}

// --- the wood, the brass and the table -------------------------------------------------------------

float block(vec3 p) {
  vec3 q = abs(p + vec3(0.0, 0.5 * BH, 0.0)) - vec3(u.clock.y, 0.5 * BH, BD) + ROUND;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - ROUND;
}
/** A turned brass collar: a flange on the wood and a ring around the glass. */
float collar(vec2 q) {
  float flange = box2(q - vec2(1.76, 0.0), vec2(0.20, 0.075)) - 0.035;
  float ring = box2(q - vec2(1.635, 0.2), vec2(0.035, 0.22)) - 0.045;
  float k = sat(0.5 + 0.5 * (ring - flange) / 0.10);
  return mix(ring, flange, k) - 0.10 * k * (1.0 - k);
}
float small(int i) { return u.tube[i].y > 0.5 ? 0.36 : 1.0; }

/** What a ray meets apart from the tubes: x the distance, y 0 nothing, 1 block, 2 collar, 3 foot, 4 table. */
vec2 solid(vec3 o, vec3 d, out int which) {
  vec2 hit = vec2(NONE, 0.0);
  which = 0;
  if (d.y < -1e-4) {
    float t = (TABLE - o.y) / d.y;
    if (t > 1e-3 && o.z + d.z * t > -60.0) hit = vec2(t, 4.0);
  }
  vec3 inv = 1.0 / d, mid = vec3(0.0, -0.5 * BH, 0.0), h = vec3(u.clock.y, 0.5 * BH, BD);
  vec3 a = (mid - o) * inv, b = abs(inv) * h, near = a - b, far = a + b;
  float tn = max(near.x, max(near.y, near.z)), tf = min(far.x, min(far.y, far.z));
  if (tn < tf && tn > 0.0 && tn < hit.x) {
    float t = tn;
    for (int i = 0; i < 9 && t < tf; i++) {
      float s = block(o + d * t);
      if (s < 0.0015) { hit = vec2(t, 1.0); break; }
      t += s;
    }
  }
  // the row of collars: only those between the points where the ray enters and leaves it
  vec2 row = (vec2(2.0, -2.0) - o.z) * inv.z, lid = (vec2(0.48, 0.0) - o.y) * inv.y;
  row = vec2(max(min(row.x, row.y), min(lid.x, lid.y)), min(max(row.x, row.y), max(lid.x, lid.y)));
  vec2 span = o.x + d.x * row;
  if (row.x < row.y && row.y > 0.0 && row.x < hit.x) for (int i = 0; i < int(u.clock.x); i++) {
    if (u.tube[i].x < min(span.x, span.y) - 2.0 || u.tube[i].x > max(span.x, span.y) + 2.0) continue;
    float s = small(i), r = 2.0 * s, top = 0.48 * s;
    vec3 q = o - vec3(u.tube[i].x, 0.0, 0.0);
    float A = dot(d.xz, d.xz), B = dot(q.xz, d.xz), C = dot(q.xz, q.xz) - r * r, D = B * B - A * C;
    if (D < 0.0) continue;
    D = sqrt(D);
    float t0 = (-B - D) / A, t1 = (-B + D) / A, ta = (top - q.y) * inv.y, tb = -q.y * inv.y;
    t0 = max(t0, min(ta, tb)); t1 = min(t1, max(ta, tb));
    if (t0 > t1 || t0 < 0.0 || t0 > hit.x) continue;
    for (int k = 0; k < 14 && t0 < t1; k++) {
      vec3 p = (q + d * t0) / s;
      float e = collar(vec2(length(p.xz), p.y)) * s;
      if (e < 0.002) { if (t0 < hit.x) { hit = vec2(t0, 2.0); which = i; } break; }
      t0 += e;
    }
  }
  for (int i = 0; i < 2; i++) {
    vec2 q = o.xz - vec2((i == 0 ? -1.0 : 1.0) * (u.clock.y - 1.6), BD - 1.0);
    float A = dot(d.xz, d.xz), B = dot(q, d.xz), D = B * B - A * (dot(q, q) - 0.3);
    if (D < 0.0) continue;
    float t = (-B - sqrt(D)) / A, y = o.y + d.y * t;
    if (t > 0.0 && t < hit.x && y < -BH && y > TABLE) { hit = vec2(t, 3.0); which = i; }
  }
  return hit;
}

vec3 brass(vec3 p, vec3 n, vec3 v, float brushed) {
  // a thin patina where nobody polishes it
  vec4 age = texture(noiseT, p.xz * 0.19 + p.y * 0.31);
  float dull = smoothstep(0.45, 0.95, age.r * 0.7 + age.g * 0.3);
  vec3 r = reflect(v, n), f0 = mix(vec3(0.92, 0.66, 0.31), vec3(0.50, 0.29, 0.13), 0.55 * dull);
  vec3 c = room(r, 0.05 + 0.16 * dull) * 1.25 + warm(p, r) * 0.42 + mirrored(p, r, 0.12) * 0.5;
  // what it mirrors of the dark wood and of the rows of tubes
  c *= 0.45 + 0.55 * smoothstep(-0.35, 0.15, r.y);
  return f0 * c * (0.65 + 0.7 * brushed);
}

vec3 grain(vec2 at, vec4 tint, vec2 dx, vec2 dy, out float shine) {
  vec4 w = textureGrad(woodT, at, dx, dy);
  vec3 c = w.rgb * w.rgb;
  shine = w.a;
  return tint.rgb * mix(vec3(dot(c, vec3(0.4, 0.4, 0.2))) * 3.2 + 0.25, c * 4.0, tint.w);
}

vec3 lacquer(vec3 p, vec3 n, vec3 v, vec3 body, float shine, float open, float px) {
  vec3 r = reflect(v, n);
  float fresnel = 0.035 + 0.75 * pow(1.0 - sat(-dot(v, n)), 5.0);
  // the window is large and close: it lights what faces it, a little also what does not
  float key = sat(0.25 + 0.75 * dot(n, vec3(-0.72, 0.42, 0.55)));
  vec3 light = (vec3(0.86, 0.80, 0.78) * 0.20 * key + vec3(0.02, 0.016, 0.013) * (0.6 + 0.4 * n.y)) * u.clock.z;
  return body * (light + warm(p, n) * 1.5) * open + (room(r, 0.16) + mirrored(p, r, 0.10)) * fresnel * shine * mix(open, 1.0, 0.3);
}

vec3 shade(vec2 hit, int which, vec3 p, vec3 v, float px) {
  float cosv = 1.0;
  if (hit.y < 1.5) {
    vec3 q = p + vec3(0.0, 0.5 * BH, 0.0), h = vec3(u.clock.y, 0.5 * BH, BD) - ROUND;
    vec3 n = normalize(sign(q) * max(abs(q) - h, 0.0) + 1e-5 * q);
    bool end = abs(n.x) > 0.8;
    // the grain runs over the front edge
    vec2 at = end ? vec2(p.z * 0.16 + 3.0, p.y + BD) : vec2(p.x, p.y + BD - p.z);
    vec2 k = 1.0 / vec2(28.0, 14.0);
    float stretch = px / max(-dot(n, v), 0.12), shine;
    vec3 body = grain((at + vec2(14.0, 4.0)) * k, u.wood[0], vec2(px, 0.0) * k, vec2(0.0, n.y > 0.7 ? stretch : px) * k, shine);
    // shadows: where the collars stand, and low on the block
    float open = 1.0;
    if (n.y > 0.5) for (int i = 0; i < int(u.clock.x); i++) {
      float s = small(i);
      open *= 1.0 - 0.75 * exp(-max(length(p.xz - vec2(u.tube[i].x, 0.0)) - 1.99 * s, 0.0) / (0.28 * s));
    }
    open *= mix(0.45, 1.0, smoothstep(-BH, -0.4 * BH, p.y));
    return lacquer(p, n, v, body, shine, open, px);
  }
  if (hit.y < 2.5) {
    float s = small(which);
    vec3 q = (p - vec3(u.tube[which].x, 0.0, 0.0)) / s;
    vec2 m = vec2(length(q.xz), q.y), e = vec2(0.006, 0.0);
    vec2 g = normalize(vec2(collar(m + e.xy) - collar(m - e.xy), collar(m + e.yx) - collar(m - e.yx)));
    vec3 n = normalize(vec3(q.x / m.x * g.x, g.y, q.z / m.x * g.x));
    // turned on a lathe: fine grooves around the axis
    float groove = texture(noiseT, vec2(atan(q.x, q.z) * 0.12, (q.y + m.x) * 2.3)).r;
    n = normalize(n + vec3(0.0, (groove - 0.5) * 0.10, 0.0));
    float open = mix(0.35, 1.0, smoothstep(0.0, 0.16, q.y)) * (g.x < 0.0 ? 0.45 : 1.0);
    return brass(p, n, v, groove) * open + u.led.rgb * u.lamp[which].w * 0.25 * smoothstep(1.68, 1.58, m.x);
  }
  if (hit.y < 3.5) {
    vec2 c = vec2((which == 0 ? -1.0 : 1.0) * (u.clock.y - 1.6), BD - 1.0);
    vec3 n = vec3(p.x - c.x, 0.0, p.z - c.y) / 0.5477;
    return brass(p, n, v, 0.5) * 0.35;
  }
  return vec3(0.0);
}

/** The top of the table without its mirror image: rgb, and how strongly it mirrors. */
vec4 table(vec3 p, vec3 v, float px, float t) {
  vec2 k = 1.0 / vec2(36.0, 18.0);
  float stretch = px / max(-v.y, 0.05), shine;
  vec3 body = grain((p.xz + vec2(7.0, 3.0)) * k, u.wood[1], vec2(px, 0.0) * k, vec2(0.0, stretch) * k, shine);
  float gap = box2(p.xz, vec2(u.clock.y, BD));
  float open = mix(0.05, 1.0, sat(gap / 4.5)) * (gap < 0.0 ? 0.2 : 1.0);
  // the block stands between the tubes and the wood right in front of it
  float seen = smoothstep(BD + 0.6, BD + 5.0, max(abs(p.z), (abs(p.x) - u.clock.y) + BD));
  vec3 light = vec3(0.80, 0.78, 0.80) * 0.17 * u.clock.z * open + warm(p, vec3(0.0, 1.0, 0.0)) * 2.4 * seen;
  float fresnel = 0.05 + 0.80 * pow(1.0 - sat(-v.y), 4.0);
  return vec4(body * light * exp(-0.0006 * p.z * p.z), fresnel * (0.55 + 0.45 * shine));
}

// --- the tubes -------------------------------------------------------------------------------------

/** Enters and leaves a round-topped glass; o is relative to the foot of its axis. */
bool shell(vec3 o, vec3 d, vec3 g, out float t0, out float t1) { // g: radius, height of the shoulder, height of the dome
  float A = dot(d.xz, d.xz), B = dot(o.xz, d.xz), D = B * B - A * (dot(o.xz, o.xz) - g.x * g.x);
  if (D <= 0.0) return false;
  D = sqrt(D);
  t0 = (-B - D) / A; t1 = (-B + D) / A;
  bool a = o.y + d.y * t0 > g.y, b = o.y + d.y * t1 > g.y;
  if (a || b) {
    float k = g.x / g.z;
    vec3 p = vec3(o.x, (o.y - g.y) * k, o.z), e = vec3(d.x, d.y * k, d.z);
    A = dot(e, e); B = dot(p, e); D = B * B - A * (dot(p, p) - g.x * g.x);
    if (D <= 0.0) return false;
    D = sqrt(D);
    if (a) t0 = (-B - D) / A;
    if (b) t1 = (-B + D) / A;
    if (t1 <= t0) return false;
  }
  return true;
}
vec3 bend(vec3 p, vec3 g) {
  return p.y <= g.y ? vec3(p.x, 0.0, p.z) / length(p.xz) : normalize(vec3(p.x, (p.y - g.y) * sq(g.x / g.z), p.z));
}

/** Coverage of the honeycomb of the anode at a point of the cage. */
float comb(vec3 p, float px) {
  const float SIZE = 0.168, WIDE = 0.0065;
  const vec2 S = vec2(1.0, 1.7320508);
  vec2 q = vec2(atan(p.x, p.z) * 47.0 / 6.2831853, p.y / SIZE);
  vec2 a = mod(q, S) - 0.5 * S, b = mod(q - 0.5 * S, S) - 0.5 * S, g = abs(dot(a, a) < dot(b, b) ? a : b);
  float edge = (0.5 - max(g.x, dot(g, 0.5 * S))) * SIZE, w = max(px, 0.003);
  float line = smoothstep(WIDE + w, WIDE - w * 0.5, edge) * min(1.0, (WIDE * 2.0 + w * 0.4) / (WIDE * 2.0));
  return mix(line, 0.19, smoothstep(0.05, 0.11, px));
}

/** Light of the burning numerals at a point in the tube. */
float near(vec3 p, vec4 tube, vec4 lamp) {
  vec2 q = p.xy - vec2(0.0, CY);
  vec2 b = burning(tube.z, q);
  float s = b.x, e = b.y * lamp.x * 0.085 / (s * s + sq(p.z - Z0 + DZ * tube.z) + 0.035);
  if (lamp.y > 0.01) { s = numeral(tube.w, q); e += lamp.y * 0.085 / (s * s + sq(p.z - Z0 + DZ * tube.w) + 0.035); }
  return e;
}

/** The sheath of neon around a numeral, in five slices through it. */
vec3 discharge(vec3 o, vec3 d, float n, float power, float vapour, float tEnd, bool fine) {
  float z = Z0 - DZ * n, w = 0.082 + 0.030 * power + (fine ? 0.0 : 0.09), core = 0.0, wide = 0.0;
  for (int k = -2; k <= 2; k++) {
    float dz = float(k) * 0.058, t = (z + dz - o.z) / d.z;
    if (t > tEnd) continue;
    vec2 b = burning(n, o.xy + d.xy * t - vec2(0.0, CY));
    float s = max(b.x - 0.03, 0.0), r2 = s * s + dz * dz;
    core += b.y * exp(-r2 / (w * w));
    wide += b.y * exp(-sqrt(r2) * 4.4);
  }
  if (!fine) core *= 0.62;
  return power * (GLOW * (core * 0.40 + wide * 0.036) + HOT * core * core * 0.075)
    + VAPOUR * vapour * wide * 0.011;
}

/** Bare nickel: only what it mirrors, and the glow. */
vec3 nickel(vec3 d, vec3 n, float soft) { return vec3(0.66, 0.63, 0.59) * room(reflect(d, n), soft) + vec3(0.0035, 0.0036, 0.004) * u.clock.z; }

/**
 * A disc of white ceramic: glazed a little, with a ground edge, stained by the metal that the
 * discharge knocks loose. The rods pass through eyelets, the tabs of the ten numerals through
 * slots, and light from the far side comes through.
 */
vec3 ceramic(vec3 p, float side, vec3 d, vec4 tube, vec4 lamp, float px) { // side: 1 the top, -1 the bottom, 0 the edge
  bool upper = p.y > CY;
  float mid = upper ? HIGH : LOW, r = length(p.xz), w = px / max(abs(d.y), 0.12);
  vec3 out1 = vec3(p.x, 0.0, p.z) / r, n;
  if (side == 0.0) n = normalize(out1 + vec3(0.0, 1.0, 0.0) * smoothstep(0.022, 0.055, abs(p.y - mid)) * sign(p.y - mid));
  else n = normalize(vec3(0.0, side, 0.0) + out1 * (0.9 * smoothstep(1.265, 1.31, r) + 0.22 * (smoothstep(0.93, 0.95, r) - smoothstep(0.95, 0.97, r))));
  vec4 a = texture(noiseT, p.xz * 0.33 + mid * 0.17 + tube.x * 0.07), b = texture(noiseT, p.xz * 2.1 + tube.x * 0.13);
  n = normalize(n + (b.xyz - 0.5) * vec3(0.05, 0.0, 0.05));
  bool inner = upper == (side < 0.0) && side != 0.0;

  vec3 clay = mix(vec3(0.70, 0.63, 0.53), vec3(0.56, 0.48, 0.38), smoothstep(0.35, 0.85, a.r)) * (0.90 + 0.16 * b.g);
  clay *= 1.0 - 0.55 * smoothstep(0.80, 0.93, b.a * (0.75 + 0.25 * a.g)); // pits and specks
  float open = 1.0, metal = 0.0, glaze = 0.45 + 0.55 * a.b;
  vec3 mn = n;
  if (side != 0.0) {
    if (inner) clay *= mix(vec3(0.36, 0.31, 0.29), vec3(1.0), smoothstep(0.25, 1.15, r + 0.25 * (a.a - 0.5)));
    // eyelets around the four rods
    vec2 e1 = vec2(abs(p.x) - 1.17, p.z + 0.05), e2 = vec2(abs(p.x) - 0.62, p.z + 1.02), e = dot(e1, e1) < dot(e2, e2) ? e1 : e2;
    float re = length(e);
    metal = smoothstep(0.105 + w, 0.105 - w, re);
    mn = normalize(vec3(0.0, side, 0.0) + vec3(e.x * sign(p.x), 0.0, e.y) / max(re, 0.01) * (re - 0.078) * 34.0);
    open *= 1.0 - 0.6 * exp(-max(re - 0.10, 0.0) / 0.035);
    // a slot for the tab of every numeral, left and right in turn
    float k = clamp(floor((Z0 - p.z) / DZ + 0.5), 0.0, 9.0), left = mod(k, 2.0) * 2.0 - 1.0;
    float slot = box2(p.xz - vec2(left * 0.34, Z0 - k * DZ), vec2(0.105, 0.014)), hole = smoothstep(0.018 + w, 0.018 - w, slot);
    open *= (1.0 - 0.45 * exp(-max(slot - 0.018, 0.0) / 0.03)) * (1.0 - 0.92 * hole);
    float tab = smoothstep(w, -w, box2(p.xz - vec2(left * 0.34, Z0 - k * DZ), vec2(0.075, 0.007)));
    // the rivet in the middle
    float rc = length(p.xz - vec2(0.0, 0.02)), rivet = smoothstep(0.10 + w, 0.10 - w, rc);
    open *= 1.0 - 0.5 * exp(-max(rc - 0.10, 0.0) / 0.03);
    if (rivet > 0.5) mn = normalize(vec3(p.x, side * 0.13, p.z - 0.02));
    metal = max(max(metal, tab), rivet);
    // the mesh stands on the inner side
    if (inner) open *= 1.0 - 0.45 * exp(-abs(r - CAGE) / 0.05);
  }
  float light = near(p + vec3(0.0, side * 0.1, 0.0), tube, lamp), through = near(vec3(p.x, mid + (upper ? -0.12 : 0.12), p.z), tube, lamp);
  float key = sat(0.12 + 0.88 * dot(n, vec3(-0.80, 0.50, 0.33)));
  vec3 day = (vec3(0.62, 0.72, 0.92) * 0.20 * key + vec3(0.95, 0.62, 0.38) * 0.055 * sat(0.3 + 0.7 * dot(n, vec3(0.75, 0.62, 0.2)))) * u.clock.z;
  vec3 col = clay * (day * (inner ? 0.55 : 1.0) * open + HOT * light * (inner ? 0.95 * open : side == 0.0 ? 0.16 : 0.0));
  // the glow of the other side, red after its way through the ceramic
  col += clay * GLOW * vec3(1.0, 0.75, 0.6) * through * (side == 0.0 ? 0.26 : inner ? 0.0 : 0.13) * (0.4 + 0.6 * open);
  if (!upper && side <= 0.0) col += clay * u.led.rgb * lamp.w * 0.6 * open;
  float fresnel = 0.045 + 0.75 * pow(1.0 - sat(-dot(d, n)), 5.0);
  col += room(reflect(d, n), 0.10) * fresnel * glaze * open;
  return mix(col, (nickel(d, mn, 0.08) + vec3(0.9, 0.8, 0.7) * GLOW * light * (inner ? 0.30 : 0.02)) * mix(open, 1.0, 0.5), metal);
}

/** Everything inside the glass of a large tube. Returns its light; seen: what is left of the ray. */
vec3 works(vec3 o, vec3 d, vec4 tube, vec4 lamp, float tEnd, float px, bool fine, inout float seen) {
  vec3 col = vec3(0.0);
  // the ceramic discs are solid: they end the ray
  float disc = 0.0, td = tEnd, side = 0.0;
  for (int i = 0; i < 2; i++) {
    float y = i == 0 ? LOW : HIGH, r = 1.31, face = y + (d.y < 0.0 ? 0.055 : -0.055), t = (face - o.y) / d.y;
    vec2 q = o.xz + d.xz * t;
    if (t > 0.0 && t < td && dot(q, q) < r * r) { td = t; disc = 1.0; side = -sign(d.y); }
    float A = dot(d.xz, d.xz), B = dot(o.xz, d.xz), D = B * B - A * (dot(o.xz, o.xz) - r * r);
    if (D > 0.0) {
      t = (-B - sqrt(D)) / A;
      if (t > 0.0 && t < td && abs(o.y + d.y * t - y) < 0.055) { td = t; disc = 1.0; side = 0.0; }
    }
  }
  tEnd = td;

  // the cage: the near half in front of everything, the far half behind it
  float A = dot(d.xz, d.xz), B = dot(o.xz, d.xz), D = B * B - A * (dot(o.xz, o.xz) - CAGE * CAGE);
  bool caged = D > 0.0;
  float c0 = caged ? (-B - sqrt(D)) / A : 0.0, c1 = caged ? (-B + sqrt(D)) / A : 0.0;
  vec3 steel = vec3(0.034, 0.036, 0.042) * u.clock.z;
  if (caged && fine && c0 < tEnd) {
    vec3 p = o + d * c0;
    if (p.y > LOW && p.y < HIGH) {
      float turn = -dot(vec2(p.x, p.z), normalize(d.xz)) / CAGE, c = comb(p, px / max(turn, 0.25)) ;
      c = mix(c, 0.75, smoothstep(0.30, 0.04, turn));
      // seen against the light: dark, with a thread of light around every wire
      vec3 cn = vec3(p.x, 0.0, p.z) / CAGE, side = room(reflect(d, cn), 0.35);
      // a band of sheet metal holds the mesh at both ends, spot-welded
      float rim = min(p.y - LOW - 0.055, HIGH - 0.055 - p.y), band = smoothstep(BAND + px, BAND - px, rim);
      if (band > 0.0) {
        float weld = length(vec2((fract(atan(p.x, p.z) * 9.0 / 6.2831853) - 0.5) * 6.2831853 * CAGE / 9.0, rim - 0.5 * BAND));
        vec3 bn = normalize(cn + vec3(0.0, 0.8 * (smoothstep(BAND - 0.025, BAND, rim) - smoothstep(0.02, 0.0, rim)) * (p.y < CY ? 1.0 : -1.0) + 0.5 * smoothstep(0.034, 0.018, weld) * sin(weld * 160.0), 0.0));
        float streak = texture(noiseT, vec2(atan(p.x, p.z) * 0.2, p.y * 3.7)).r;
        vec3 m = nickel(d, bn, 0.09) * (0.7 + 0.6 * streak) + GLOW * near(p, tube, lamp) * 0.035;
        col += seen * band * m;
        seen *= 1.0 - band;
      }
      col += seen * c * (side * 0.12 + steel * 0.40 + GLOW * near(p, tube, lamp) * 0.10);
      seen *= 1.0 - c * 0.86;
    }
  }

  float from = lamp.x >= lamp.y ? tube.z : tube.w;
  for (float n = drawn ? tube.z : 0.0; n < (drawn ? tube.z + 0.5 : 9.5); n++) {
    float z = Z0 - n * DZ, t = (z - o.z) / d.z;
    if (t > tEnd) break;
    vec2 q = o.xy + d.xy * t - vec2(0.0, CY);
    if (n == tube.z) col += seen * discharge(o, d, n, lamp.x, lamp.z, tEnd, fine);
    if (n == tube.w && lamp.y > 0.01) col += seen * discharge(o, d, n, lamp.y, lamp.z, tEnd, fine);
    if (abs(q.x) > 1.16 || abs(q.y) > 2.04) continue;
    float s = metal(n, q), c = there * smoothstep(px * 0.75, -px * 0.75, s - WIRE * (n == tube.z || n == tube.w ? 1.4 : 1.0));
    if (c <= 0.0) continue;
    float edge = smoothstep(0.25, 1.0, s / WIRE);
    vec3 p = vec3(q.x, q.y + CY, z);
    // flat in the middle, round at both edges
    vec2 g = vec2(metal(n, q + vec2(0.03, 0.0)) - metal(n, q - vec2(0.03, 0.0)), metal(n, q + vec2(0.0, 0.03)) - metal(n, q - vec2(0.0, 0.03))) / 0.06;
    vec3 m = steel * 0.25 + nickel(d, normalize(vec3(g * 0.9 + vec2(0.12, 0.06), 1.0)), 0.30) * 0.8;
    // metal behind the glow is lit from the front, metal before it only on the edge that faces it
    float e = near(p, tube, lamp), a = burning(from, q).x;
    vec2 to = vec2(a - burning(from, q + vec2(0.05, 0.0)).x, a - burning(from, q + vec2(0.0, 0.05)).x) / 0.05;
    float facing = sat(0.35 + 0.65 * dot(g, to));
    m += mix(GLOW, HOT, 0.4) * e * (n > from ? 0.20 + 0.34 * edge * facing : 0.02 + 0.62 * edge * edge * facing);
    float own = n == tube.z ? lamp.x : n == tube.w ? lamp.y : 0.0;
    // only a part of the metal of a design burns
    if (drawn) { vec2 b = burning(n, q); own *= smoothstep(0.07, 0.02, b.x) * b.y; }
    m = mix(m, HOT * own * 1.9, sat(own * 3.0));
    col += seen * c * m;
    // the glow is wider than the metal and shows around it
    seen *= 1.0 - c * (n < from ? 0.78 : 1.0);
  }

  // the rods, thin and round
  vec2 dir = normalize(d.xz);
  for (int i = 0; i < 4; i++) {
    vec2 at = i < 2 ? vec2(i == 0 ? -1.17 : 1.17, -0.05) : vec2(i == 2 ? -0.62 : 0.62, -1.02), g = o.xz - at;
    float x = g.x * dir.y - g.y * dir.x, r = 0.045, c = smoothstep(r + px * 0.7, r - px * 0.7, abs(x));
    float t = -dot(g, dir) / length(d.xz), y = o.y + d.y * t;
    if (c <= 0.0 || t > tEnd || y > HIGH + 0.17) continue;
    vec3 n = vec3(dir.y * x / r, 0.0, -dir.x * x / r) - vec3(dir.x, 0.0, dir.y) * sqrt(max(1.0 - sq(x / r), 0.0));
    vec3 p = vec3(at.x, y, at.y), m = nickel(d, n, 0.07) + steel * 0.12 + GLOW * near(p, tube, lamp) * 0.40 * sat(0.5 - 0.5 * n.x * sign(at.x));
    col += seen * c * m;
    seen *= 1.0 - c;
  }
  // the ring that the getter was fired from, on a post
  if (fine && d.y < -0.01 || d.y > 0.01) {
    float t = (HIGH + 0.46 - o.y) / d.y, w = px / max(abs(d.y), 0.15);
    vec2 q = o.xz + d.xz * t;
    float r = length(q), c = smoothstep(0.052 + w, 0.052 - w, abs(r - 0.36));
    if (t > 0.0 && t < tEnd && c > 0.0) {
      vec3 n = normalize(vec3(q.x / r * (r - 0.36) * 22.0, 1.0, q.y / r * (r - 0.36) * 22.0));
      col += seen * c * nickel(d, n, 0.08) * 0.9;
      seen *= 1.0 - c;
    }
  }
  // the far half of the cage, lit by the numerals
  if (caged && c1 < tEnd) {
    vec3 p = o + d * c1;
    if (p.y > LOW && p.y < HIGH) {
      float turn = dot(vec2(p.x, p.z), dir) / CAGE, c = fine ? comb(p, px / max(turn, 0.25)) : 0.2;
      c = mix(c, 0.75, smoothstep(0.30, 0.04, turn));
      float band = smoothstep(BAND + px, BAND - px, min(p.y - LOW - 0.055, HIGH - 0.055 - p.y));
      vec3 lit = GLOW * near(p, tube, lamp);
      col += seen * mix(c * (steel * 0.55 + lit * 0.62), nickel(d, -vec3(p.x, 0.0, p.z) / CAGE, 0.12) + mix(lit, HOT * dot(lit, vec3(0.8)), 0.5) * 0.8, band);
      seen *= 1.0 - mix(c * 0.9, 1.0, band);
    }
  }
  // below the lower disc: the leads, in a ring
  if (o.y + d.y * (-B / A) < LOW) {
    D = B * B - A * (dot(o.xz, o.xz) - 0.81);
    if (D > 0.0) for (int i = 0; i < 2; i++) {
      float t = (-B + (i == 0 ? -1.0 : 1.0) * sqrt(D)) / A;
      vec3 p = o + d * t;
      if (t > tEnd || p.y > LOW) continue;
      float turn = abs(dot(p.xz, dir)) / 0.9, a = atan(p.x, p.z) * 13.0 / 6.2831853, x = (fract(a) - 0.5) * 6.2831853 * 0.9 / 13.0;
      float w = px / max(turn, 0.2), c = smoothstep(0.03 + w, 0.03 - w, abs(x));
      float h = clamp(x / 0.03, -1.0, 1.0) * (i == 0 ? 1.0 : -1.0);
      vec3 n = vec3(dir.y * h, 0.0, -dir.x * h) - vec3(dir.x, 0.0, dir.y) * sqrt(1.0 - h * h);
      col += seen * c * (nickel(d, n, 0.10) + steel * 0.10 + GLOW * lamp.x * 0.015 + u.led.rgb * lamp.w * exp(-1.6 * max(p.y - 0.4, 0.0)));
      seen *= 1.0 - c;
    }
  }
  if (disc > 0.0) {
    vec3 p = o + d * tEnd;
    col += seen * (fine ? ceramic(p, side, d, tube, lamp, px) : vec3(0.5, 0.44, 0.36) * (vec3(0.05) * u.clock.z + GLOW * near(p, tube, lamp) * 0.5));
    seen = 0.0;
  }
  return col;
}

/** The two dots between hours, minutes and seconds: small lamps in a glass of their own. */
vec3 dots(vec3 o, vec3 d, vec4 lamp, float tEnd, float px, inout float seen) {
  vec3 col = vec3(0.0);
  vec2 dir = normalize(d.xz);
  float x = o.x * dir.y - o.z * dir.x, t = -dot(o.xz, dir) / length(d.xz), y = o.y + d.y * t;
  if (t > tEnd) return col;
  for (int i = 0; i < 2; i++) {
    vec2 q = vec2(x, y - (i == 0 ? 2.55 : 4.05));
    float r = length(q), plate = exp(-sq(r / 0.062));
    col += GLOW * lamp.x * (1.3 * exp(-sq(r / 0.17)) + 0.12 * exp(-4.0 * r)) + VAPOUR * lamp.z * 0.12 * exp(-5.0 * r);
    col += plate * HOT * lamp.x * 1.8;
    seen *= 1.0 - plate;
  }
  float stem = smoothstep(0.022 + px, 0.022 - px, abs(abs(x) - 0.15)) * step(y, 4.2);
  col += seen * stem * (vec3(0.02, 0.022, 0.026) * u.clock.z + GLOW * lamp.x * 0.10 * (exp(-3.0 * abs(y - 2.55)) + exp(-3.0 * abs(y - 4.05))));
  seen *= 1.0 - stem;
  return col;
}

/** Light that a ray gathers in one tube, and what the glass lets through. */
vec3 glass(vec3 ro, vec3 rd, int i, float tMax, float unit, bool fine, inout float seen, inout float at) {
  vec4 tube = u.tube[i], lamp = u.lamp[i];
  bool colon = tube.y > 0.5;
  vec3 g = colon ? vec3(0.44, 4.75, 0.40) : vec3(R, NECK, DOME), o = ro - vec3(tube.x, 0.0, 0.0);
  float t0, t1, wall = colon ? 0.045 : WALL;
  if (!shell(o, rd, g, t0, t1) || t0 > tMax || t0 < 0.0 || o.y + rd.y * t0 < 0.0) return vec3(0.0);
  vec3 p = o + rd * t0, n = bend(p, g), r = reflect(rd, n);
  float px = unit * t0, facing = sat(-dot(rd, n)), fresnel = 0.04 + 0.96 * pow(1.0 - facing, 5.0);
  // blown glass is never quite even
  vec4 wave = texture(noiseT, vec2(atan(p.x, p.z) * 0.11, p.y * 0.035) + float(i) * 0.37);
  vec3 rn = normalize(n + (wave.xyz - 0.5) * vec3(0.05, 0.06, 0.05));
  vec3 shine = room(reflect(rd, rn), fine ? 0.018 : 0.09);
  // the neighbours show in the sides
  vec3 far = mirrored(p + vec3(tube.x, 0.0, 0.0) + r * 0.02, r, 0.03);
  shine += far * 0.8;
  enter(i);

  // --- into the glass, and out of it on the inside
  vec3 col = vec3(0.0), e = refract(rd, n, 1.0 / 1.5), gi = g - vec3(wall, 0.0, wall);
  float a0, a1, left = 1.0;
  float power = lamp.x + lamp.y, wash = exp(-sq((p.y - (colon ? 3.3 : CY)) / 2.6));
  vec3 pipe = GLOW * power * wash + u.led.rgb * lamp.w * exp(-0.9 * max(p.y - 0.4, 0.0)) * 3.0;
  if (shell(p, e, gi, a0, a1)) {
    vec3 pi = p + e * a0, ni = bend(pi, gi), di = refract(e, ni, 1.5);
    if (dot(di, di) < 0.5) di = rd;
    float b0, b1;
    vec3 oi = pi - di * 0.0;
    shell(oi - di * 0.5, di, gi, b0, b1);
    oi -= di * 0.5;
    float tEnd = min(b1, tMax - t0 + 0.5);
    col = colon ? dots(oi, di, lamp, tEnd, px, left) : works(oi, di, tube, lamp, tEnd, px, fine, left);
    // the far wall is a weak, hollow mirror: ghosts of the numeral around it
    if (b1 <= tMax - t0 + 0.5) {
      vec3 pb = oi + di * b1, nb = -bend(pb, gi), rb = reflect(di, nb);
      float fb = 0.05 + 0.75 * pow(1.0 - sat(-dot(di, nb)), 4.0);
      vec3 ghost = room(rb, 0.05) * 0.5;
      if (!colon && rb.z > 0.05) {
        vec3 q = pb + rb * ((Z0 - DZ * tube.z - pb.z) / rb.z);
        vec2 b = burning(tube.z, q.xy - vec2(0.0, CY));
        ghost += GLOW * lamp.x * b.y * exp(-sq(max(b.x - 0.03, 0.0) / 0.11)) * 1.5;
      }
      col += left * fb * ghost;
      left *= 1.0 - fb;
    }
    // the inside of the near wall: dust and a film of sputtered metal catch the light
    float film1 = smoothstep(0.45, 1.0, wave.b);
    col += pipe * (0.006 + 0.012 * film1 + 0.05 * pow(1.0 - facing, 3.0));
  } else {
    // solid glass at the rim: it carries the light of the tube and bends the room
    vec3 x = refract(rd, n, 0.72);
    col = pipe * 0.10 + room(normalize(x + n * 0.5), 0.2) * 0.35;
    left = 0.35;
  }
  // the getter: a mirror of barium inside the dome, brown and thin at its edge
  if (!colon) {
    float thick = smoothstep(NECK + 0.38, NECK + 0.86, p.y + 0.30 * (wave.r - 0.5) + 0.10 * (texture(noiseT, p.xz * 0.45 + tube.x).g - 0.5));
    vec3 mirror = room(reflect(rd, normalize(n + (wave.xyz - 0.5) * 0.07)), 0.05) * mix(vec3(0.62, 0.36, 0.18), vec3(0.82, 0.78, 0.74), smoothstep(0.4, 1.0, thick));
    float cover = smoothstep(0.0, 0.75, thick) * 0.97;
    col = mix(col * mix(vec3(1.0), vec3(0.75, 0.48, 0.28), smoothstep(0.0, 0.4, thick)), mirror + pipe * 0.004, cover);
    left *= 1.0 - cover;
  }
  // fingers have touched it, and there is some dust
  if (fine) {
    vec4 touch = texture(noiseT, vec2(atan(p.x, p.z) * 0.42, p.y * 0.23) + float(i) * 0.29), dust = texture(noiseT, vec2(atan(p.x, p.z) * 3.1, p.y * 2.1) + float(i) * 0.53);
    float grease = smoothstep(0.45, 0.95, touch.r) * (0.35 + 0.65 * touch.g), speck = smoothstep(0.90, 0.99, dust.r * (0.80 + 0.20 * touch.b));
    vec3 sky = vec3(0.20, 0.25, 0.32) * sat(-n.x * 0.9 + 0.1) + vec3(0.20, 0.12, 0.06) * sat(n.x);
    col += (sky * u.clock.z + pipe * 0.9) * (0.018 * grease + 0.16 * speck);
  }
  col = col * (1.0 - fresnel) + shine * fresnel;
  left *= (1.0 - fresnel) * 0.96;
  if (at > NONE * 0.5) at = t0 + 0.8 * g.x;
  col *= seen;
  seen *= left;
  return col;
}

void main() {
  vec2 s = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 o = u.cam.xyz, ray = viewRay(s), d = normalize(ray), sum = vec3(0.0);
  float slope = length(ray), unit = 1.5 / (u.cam.w * u.rres.y), weight = 1.0, depth = NONE;
  for (int bounce = 0; bounce < 2; bounce++) {
    int which;
    vec2 hit = solid(o, d, which);
    float seen = 1.0, at = NONE;
    bool fine = bounce == 0;
    vec3 col = vec3(0.0);
    int count = int(u.clock.x);
    float foot = unit * (fine ? 1.0 : 1.5);
    // the box around the row of tubes, and the part of it that this ray crosses
    vec2 row = (vec2(R, -R) - o.z) / d.z, lid = (vec2(NECK + DOME, 0.0) - o.y) / d.y;
    row = vec2(max(min(row.x, row.y), min(lid.x, lid.y)), min(max(row.x, row.y), min(max(lid.x, lid.y), hit.x)));
    vec2 span = o.x + d.x * row;
    if (row.x < row.y && row.y > 0.0) for (int k = 0; k < count && seen > 0.01; k++) {
      int i = d.x > 0.0 ? k : count - 1 - k;
      if (u.tube[i].x < min(span.x, span.y) - R || u.tube[i].x > max(span.x, span.y) + R) continue;
      col += glass(o, d, i, hit.x, foot, fine, seen, at);
    }
    if (depth > NONE * 0.5) depth = min(at, hit.y > 0.5 && hit.y < 3.5 ? hit.x : NONE);
    vec3 p = o + d * hit.x;
    float px = unit * hit.x;
    if (hit.y > 3.5) {
      vec4 top = bounce == 0 ? table(p, d, px, hit.x) : vec4(0.0);
      sum += weight * (col + seen * top.rgb);
      if (bounce > 0) break;
      weight *= seen * top.w;
      if (depth > NONE * 0.5) depth = hit.x;
      if (weight < 0.004) break;
      // a waxed top: the image gets rougher the farther it is from the table
      vec4 n = texture(noiseT, p.xz * vec2(0.05, 0.31));
      vec3 up = normalize(vec3((n.r - 0.5) * 0.010, 1.0, (n.g - 0.5) * 0.011));
      o = p + vec3(0.0, 0.002, 0.0);
      d = reflect(d, up);
      d.y = abs(d.y);
      unit *= 2.0;
      continue;
    }
    if (hit.y > 0.5) col += seen * shade(hit, which, p, d, px);
    else if (seen > 0.0) col += seen * beyond(o, d);
    sum += weight * col;
    break;
  }
  fragColor = vec4(min(sum, vec3(24.0)), min(depth, 200.0) / slope);
}
`;

interface Look { led: V3; under: number; wood: V3; grain: number; table: V3; room: number }
/** The first one is the standard. */
const LOOKS: Record<string, Look> = {
  midnight: { led: [0.03, 0.18, 1], under: 1, wood: [0.035, 0.037, 0.042], grain: 0, table: [0.05, 0.052, 0.06], room: 0.8 },
  walnut: { led: [1, 0.3, 0.08], under: 0, wood: [0.62, 0.54, 0.47], grain: 1, table: [0.19, 0.145, 0.12], room: 1 },
  ivory: { led: [1, 0.3, 0.08], under: 0, wood: [1.1, 1.03, 0.92], grain: 0.12, table: [0.30, 0.22, 0.16], room: 1.25 },
};

interface Shot {
  name: string;
  eye: V3; aim: V3;
  /** Width that stays in the picture. */
  span: number;
  /** The point that is sharp; the aim when omitted. */
  focus?: V3;
  aperture?: number; roll?: number; sway?: number;
  /** Eye, aim and width for the four tubes on a tall screen. */
  tall?: { eye: V3; aim: V3; span: number };
}
const SHOTS: readonly Shot[] = [
  { name: 'front', eye: [0, 6.6, 44], aim: [0, 1.5, 0], span: 30.5, aperture: 0.02, sway: 1.6, tall: { eye: [0, 6.6, 40], aim: [0, 1.2, 0], span: 19 } },
  { name: 'slant', eye: [-23, 7.6, 29], aim: [-0.8, 2.2, 0], span: 28.5, focus: [-5, 3.4, 0.6], aperture: 0.05, roll: -0.01, sway: 1.4, tall: { eye: [-15, 7.6, 25], aim: [-0.3, 2.2, 0], span: 18.6 } },
  { name: 'low', eye: [11, -1.0, 34], aim: [0.6, 2.4, 0], span: 28, focus: [2, 3.4, 0.6], aperture: 0.03, sway: 1.2, tall: { eye: [8, -1, 26], aim: [0.2, 2.4, 0], span: 18.6 } },
  { name: 'along', eye: [25, 5.2, 15.5], aim: [6.2, 3.0, 0], span: 13.5, focus: [10.4, 3.5, 0.6], aperture: 0.06, sway: 0.7, tall: { eye: [18, 5.2, 14], aim: [3.4, 3.0, 0], span: 10 } },
  { name: 'macro', eye: [-3.5, 4.3, 19], aim: [0, 3.35, 0], span: 9.8, focus: [0, 3.5, 0.5], aperture: 0.05, sway: 0.8, tall: { eye: [-2.5, 4.3, 19], aim: [2.58, 3.3, 0], span: 5.2 } },
  { name: 'high', eye: [9, 19, 30], aim: [0, 1.6, 0], span: 30, focus: [1, 3.4, 0.6], aperture: 0.045, roll: 0.012, sway: 1.5, tall: { eye: [6, 15, 24], aim: [0, 1.6, 0], span: 18 } },
  { name: 'pair', eye: [-14, 3.4, 20], aim: [-8.7, 3.2, 0], span: 10, focus: [-8.7, 3.5, 0.5], aperture: 0.06, sway: 0.7, tall: { eye: [-8, 3.4, 19], aim: [-4.3, 3.2, 0], span: 7.6 } },
];

/** The time of day in six digits, in the clock of the reader's country; a leading zero stays dark. */
function timeDigits(now: Date, twelve: boolean): number[] {
  const h = twelve ? (now.getHours() + 11) % 12 + 1 : now.getHours();
  const digits = [h, now.getMinutes(), now.getSeconds()].flatMap(v => [Math.floor(v / 10), v % 10]);
  if (twelve && !digits[0]) digits[0] = -1;
  return digits;
}

/** One tube: a numeral fades in while the last one dies, or all of them run by. */
class Cathodes {
  digit = 0;
  last = 0;
  fade = 1;
  /** Seconds until the run ends, and where it is in the stack. */
  run = 0;
  private place = 0;
  private hold = 0;

  update(target: number, step: number) {
    this.fade = Math.min(1, this.fade + step / 0.11);
    this.hold -= step;
    if (this.run > 0) {
      this.run -= step;
      // it slows down before it stops, like a wheel
      this.place += step * mix(7, 26, smooth(this.run / 0.9));
      this.show(this.run > 0 ? STACK[Math.floor(this.place) % 10] : target);
    } else if (this.hold <= 0) this.show(target);
  }
  private show(digit: number) {
    if (digit === this.digit) return;
    this.last = this.digit;
    this.digit = digit;
    this.fade = 0;
    this.hold = 0.07;
  }
}

type ClockApi = { setLook(name: string): void; hold(design: Design | null): void };
const LOOK_NAMES = Object.keys(LOOKS);

const query = (name: string) => new URLSearchParams(window.location.search).get(name);
/** The choice stays in the address. */
function remember(name: string, value: string | null) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(name, value); else url.searchParams.delete(name);
  window.history.replaceState(null, '', url);
}

/** What the tubes show, and the material of the clock. */
export function Overlay({ api }: OverlayProps) {
  const [look, setLook] = useState(() => { const name = query('look') ?? ''; return LOOK_NAMES.includes(name) ? name : LOOK_NAMES[0]; });
  const [design, setDesign] = useState<Design | null>(() => { const name = query('figure'); return isDesign(name) ? name : null; });
  const clock = api as ClockApi | null;
  useEffect(() => { clock?.setLook(look); }, [clock, look]);
  useEffect(() => { clock?.hold(design); }, [clock, design]);
  const option = 'bg-gray-900 text-white';
  return (
    // at the top: the player covers the bottom
    <div className="absolute top-4 right-4 left-4 z-20 flex flex-wrap justify-end gap-2 pointer-events-none">
      <div className="relative pointer-events-auto">
        <select
          aria-label="What the tubes show"
          value={design ?? ''}
          onChange={e => { const next = isDesign(e.target.value) ? e.target.value : null; setDesign(next); remember('figure', next); }}
          style={{ colorScheme: 'dark' }}
          className="h-full min-h-11 appearance-none pl-4 pr-9 bg-black/50 backdrop-blur-sm border border-white/20 rounded-full text-sm text-white capitalize cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <option value="" className={option}>Tubes: Auto</option>
          {DESIGNS.map(name => <option key={name} value={name} className={option}>{name[0].toUpperCase() + name.slice(1)}</option>)}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-white/70" />
      </div>
      <div role="group" aria-label="Look of the clock" className="pointer-events-auto flex gap-1 p-1 bg-black/50 backdrop-blur-sm border border-white/20 rounded-full">
        {LOOK_NAMES.map(name => (
          <button
            key={name}
            type="button"
            aria-pressed={look === name}
            onClick={() => { setLook(name); remember('look', name); }}
            className={`px-4 py-2 rounded-full text-sm capitalize cursor-pointer transition-colors ${look === name ? 'bg-white/25 text-white' : 'text-white/70 hover:bg-white/10 hover:text-white'}`}
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}

/** What stands in one tube; it goes dark before the next design comes. */
class Filling {
  mode = 0;
  /** How far the design is there: 0 in the dark between two of them. */
  there = 1;
  private wait = 0;
  update(mode: number, delay: number, dt: number) {
    if (mode === this.mode) { this.wait = 0; this.there = Math.min(1, this.there + dt / 0.22); return; }
    this.wait += dt;
    if (this.wait > delay && (this.there -= dt / 0.12) <= 0) { this.mode = mode; this.there = 0; }
  }
}

const NixieClock: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'nixieclock', {
    ...film,
    taa: filmPrograms(`const float NEAR = 1.0, FAR = 200.0;\n${glsl}`).taa,
    wood: { fs: WOOD_FS },
    clock: { fs: CLOCK_FS, textures: ['fieldT', 'woodT', 'noiseT', 'designT'] },
    design: { fs: designShader(glsl), textures: ['dataT'] },
  }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl);

  const fieldT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, fieldT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, CELL_W * 10, CELL_H, 0, gl.RED, gl.FLOAT, numeralFields());
  setSampling(gl, 'linear');

  // the wood is drawn once and then read with mipmaps
  const woodT = gl.createTexture()!, woodF = gl.createFramebuffer()!;
  gl.bindTexture(gl.TEXTURE_2D, woodT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2048, 1024, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, woodF);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, woodT, 0);
  passes.draw({ tex: woodT, fbo: woodF, w: 2048, h: 1024 }, prog.wood);
  gl.deleteFramebuffer(woodF);
  gl.bindTexture(gl.TEXTURE_2D, woodT);
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);

  // --- the designs
  const designs = createTarget(gl, 6 * CELL.w, CELL.h, 'rgba16f');
  const shapes = new Shapes(), dataT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, dataT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, DATA_W, DATA_H, 0, gl.RED, gl.FLOAT, shapes.data);
  setSampling(gl, 'linear');

  // --- targets
  const quality = new FilmQuality(QUALITY.length);
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const software = /swiftshader|llvmpipe|basic render/i.test(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
  let size: [number, number, number] = [1, 1, 1];
  let lens: ReturnType<typeof createFilm> | undefined;
  let main!: Target, history: Target[] = [];
  let frame = 0, valid = false;
  function release() {
    lens?.dispose();
    for (const t of [main, ...history]) if (t) deleteTarget(gl, t);
  }
  function build() {
    release();
    const [output, render] = software ? SOFTWARE : QUALITY[quality.index], [width, height, dpr] = size;
    const s = Math.min(dpr, Math.sqrt(1920 * 1080 / Math.max(1, width * height))) * output;
    const w = canvas.width = Math.max(2, Math.round(width * s)), h = canvas.height = Math.max(2, Math.round(height * s));
    main = createTarget(gl, Math.ceil(w * render), Math.ceil(h * render), 'rgba16f');
    history = [0, 1].map(() => createTarget(gl, w, h, 'rgba16f'));
    lens = createFilm(gl, passes, prog, w, h);
    valid = false;
  }

  // --- the show
  const params = new URLSearchParams(window.location.search);
  const cuts = createCuts(SHOTS, params, { beats: 32, seconds: 18, drop: ['front', 'slant', 'macro'] });
  let look = LOOKS[params.get('look') ?? ''] ?? LOOKS[LOOK_NAMES[0]];
  const figure = params.get('figure'), repeatDrop = params.get('drop') === '1';
  const program = new Program(), fillings = Array.from({ length: 6 }, () => new Filling());
  program.held = isDesign(figure) ? figure : null;
  const held = /^\d{6}$/.test(params.get('time') ?? '') ? [...params.get('time')!].map(Number) : null;
  const twelve = !!new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12;
  const score = new Score();
  const cathodes = Array.from({ length: 6 }, () => new Cathodes());
  const current = new Float32Array(6), flicker = new Float32Array(6);
  let sweep = Math.random() * 100, vapour = 0, minute = -1, shown: Shot | null = null;
  /** All tubes run through their numerals and stop one after another. */
  const run = (seconds: number, apart: number) => cathodes.forEach((c, i) => { c.run = seconds + i * apart; });
  run(0.7, 0.16);

  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number, at = 0) => { U.set([a, b, c, d], offset[name] + at * 4); };

  return app.instance({
    camera: cuts.views,
    api: {
      setLook(name: string) { look = LOOKS[name] ?? look; },
      hold(design: Design | null) { program.held = design; },
    },
    resize(w, h, dpr) { size = [w, h, dpr]; build(); },

    frame({ audio, settings, metadata, dt, time }) {
      const s = score;
      if (time > 1.5 && quality.update(dt)) build();
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      const aspect = canvas.width / canvas.height, tall = aspect < 0.95, clock = tall ? TALL : WIDE;
      const row = clock.tubes.filter(t => !t.colon), count = row.length;

      // --- what the tubes show
      shapes.update(audio, s, count, dt);
      const text = announcement(metadata, audio.beat.confidence >= 0.3 ? audio.beat.tempo : 0);
      if (program.update(s, text, metadata?.title ?? '', isRead(text, count, shapes.steps))) {
        shapes.rewind();
        if (program.design === 'clock') run(0.7, 0.12);
      }
      const mode = DESIGNS.indexOf(program.design);
      fillings.forEach((x, i) => x.update(mode, i * (s.dropAge < 1 ? 0.03 : 0.085), dt));
      const now = new Date();
      // once a minute all numerals burn for a moment, which keeps the metal clean
      if (now.getMinutes() !== minute) { if (minute >= 0 && !held) run(0.35, 0.09); minute = now.getMinutes(); }
      const digits = held ?? timeDigits(now, twelve);
      const after = (seconds: number) => Math.exp(-dt / seconds);
      cathodes.forEach((c, i) => {
        // six bands of about an octave and a half
        let band = 0;
        for (let k = 0; k < 5; k++) band = Math.max(band, s.at(0.02 + (i + k / 5) * 0.145));
        c.update(digits[i], s.step);
        if (s.tick > 0.1 && Math.random() < 0.4) flicker[i] = s.tick;
        flicker[i] *= after(0.05);
        const target = 0.46 + 0.56 * band + 0.24 * s.level;
        current[i] += (target - current[i]) * (1 - after(target > current[i] ? 0.03 : 0.16));
      });

      // --- the shot; a wave and a line of text need the whole row
      cuts.advance(s);
      const narrow = cuts.shot.span < 20 && !cuts.views.held && needsRow(program.design);
      const shot = narrow ? SHOTS[0] : cuts.shot, cut = shot !== shown;
      shown = shot;
      vapour = Math.max(s.snap * 1.6, vapour * after(0.2));
      const surge = 0.95 * s.kick + 0.35 * s.pulse;

      // --- the tubes that fit on the screen
      const line = lineOf(text, count, shapes.steps);
      let at = 0;
      clock.tubes.forEach((t, i) => {
        if (t.colon) {
          const beat = 0.34 + 0.35 * (now.getMilliseconds() < 500 ? 1 : 0) + 0.8 * Math.max(vapour * 0.6, s.kick * 0.7);
          set('tube', t.x, 1, 0, 0, i);
          // it follows the tube before it
          const x = fillings[at - 1];
          set('state', 0, 1, gasOf(x.mode), 0, i);
          set('lamp', beat * (0.25 + 0.75 * x.there), 0, vapour * 0.6, look.under * 0.35 * (0.4 + s.pulse), i);
          return;
        }
        const x = fillings[at], c = cathodes[at], k = smooth(c.fade), under = look.under * (0.30 + 0.5 * current[at] * s.level + 0.9 * s.kick);
        set('state', x.mode, x.there, gasOf(x.mode), at, i);
        set('cells', t.x, x.mode, segments(line[at]), 0, at);
        if (x.mode) {
          const power = DESIGNS[x.mode] === 'letters' ? current[at] + surge : 0.70 + 0.25 * s.level + 0.55 * surge;
          // one layer, a little behind the front of the cage
          set('tube', t.x, 0, 2, 2, i);
          set('lamp', power * x.there * x.there, 0, (0.12 + vapour) * x.there, under, i);
          at++;
          return;
        }
        const light = (current[at] + surge) * (1 - 0.6 * flicker[at]) * x.there * x.there;
        const layer = (d: number) => Math.max(0, STACK.indexOf(d as 0)), on = (d: number) => (d < 0 ? 0 : 1);
        set('tube', t.x, 0, layer(c.digit), layer(c.last), i);
        set('lamp', light * k * on(c.digit), c.last === c.digit ? 0 : light * (1 - k) * on(c.last), 0.12 + vapour, under, i);
        at++;
      });
      set('clock', clock.tubes.length, clock.half, look.room, 0.75 + 0.5 * s.high + 0.7 * s.pulse);

      // --- the camera
      sweep += s.step * (0.17 + 0.1 * s.level);
      const view = tall && shot.tall ? shot.tall : shot, sway = shot.sway ?? 0;
      const eye: V3 = [view.eye[0] + sway * Math.sin(sweep), view.eye[1] + 0.3 * sway * Math.sin(sweep * 0.71 + 1), view.eye[2]];
      eye[1] = Math.max(eye[1], -1.6);
      const aim = view.aim, far = Math.hypot(eye[0] - aim[0], eye[1] - aim[1], eye[2] - aim[2]);
      const zoom = settings.scale < 1 ? settings.scale : 1 + (settings.scale - 1) * 0.6;
      const focal = 2 * far * Math.min(aspect / view.span, 1 / Math.min(view.span * 0.62, 13)) * zoom;
      U.copyWithin(offset.old, offset.cam, offset.cam + 16);
      setCamera(U, offset, { eye, aim, focal, roll: (shot.roll ?? 0) + 0.004 * Math.sin(sweep * 0.6) });
      const sharp = tall ? aim : shot.focus ?? aim, F = offset.camF;
      const focus = (sharp[0] - eye[0]) * U[F] + (sharp[1] - eye[1]) * U[F + 1] + (sharp[2] - eye[2]) * U[F + 2];

      // --- colours and film
      const tone = (c: V3) => hueRotate(c, settings.hueShift), j = frame % 16 + 1;
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      set('rres', main.w, main.h, 1 / main.w, 1 / main.h);
      set('jit', (2 * halton(j, 2) - 1) / main.w, (2 * halton(j, 3) - 1) / main.h, valid && !cut ? 1 : 0, time % 61);
      set('colA', 1, 1, 1, 1.5);
      set('colB', 1, 1, 1, 0.045);
      set('lens', focus, shot.aperture ?? 0, 0.012, 0.03);
      set('fx', 0, 0, 1, 0);
      GASES.flat().forEach((c, i) => U.set([...tone(c), 1], offset.neon + i * 4));
      set('play', shapes.churn, count, 0, 0);
      U.set([...tone(look.led), 1], offset.led);
      U.set([...look.wood, look.grain], offset.wood);
      U.set([...look.table, 0.8], offset.wood + 4);
      ubo.upload();
      if (fillings.some(x => x.mode)) {
        gl.bindTexture(gl.TEXTURE_2D, dataT);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, DATA_W, DATA_H, gl.RED, gl.FLOAT, shapes.data);
        passes.draw(designs, prog.design, [dataT]);
      }
      passes.draw(main, prog.clock, [fieldT, woodT, noise, designs.tex]);
      const image = history[frame & 1];
      passes.draw(image, prog.taa, [main.tex, history[1 - (frame & 1)].tex]);
      lens!.render(image, !!shot.aperture);
      frame++;
      valid = true;
    },

    dispose() {
      release();
      deleteTarget(gl, designs);
      gl.deleteTexture(dataT);
      gl.deleteTexture(fieldT);
      gl.deleteTexture(woodT);
      gl.deleteTexture(noise);
    },
  });
};

export default NixieClock;
