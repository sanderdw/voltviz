/**
 * Split Flap. A departure board of six hundred modules. Each one has a wheel of printed flaps:
 * the upper half falls over the middle and shows its back, the lower half of the next card.
 * Nothing ever fades, the whole picture has to be flipped into place.
 *
 * The board is one fullscreen pass. A ray meets the plane of the board in one module and passes
 * over at most a few others before that; in each of them the falling flap is a rectangle on a
 * hinge, so the hit, its edge and its shadow have exact solutions. A small texture tells the
 * shader which two cards a module shows and how far the flap has fallen.
 *
 * Music: a kick sends a ring of flips and of light behind the cards over the board, a snare runs
 * colour along a row, hats let single modules flutter. On a drop the board goes blank, every
 * wheel spins and the word comes up.
 * URL parameters: shot=wide|left|low|macro|high|skim, figure=spectrum|rings|departures|words,
 * look=neon|solari|mint|candy, drop=1 (a drop every eight seconds).
 */
import { createCinema, createCuts, createLooks, noiseTexture, sceneBlock, setCamera } from '../lib/cinema';
import { hueRotate } from '../lib/film';
import { clamp, mix, Score, smooth } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { FS_IO, setSampling, startGL } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { FrameContext, VisualizerFactory } from '../runtime/types';

/** Modules of the board on a wide and on a tall screen. A module is 1 wide and PITCH high. */
const WIDE = [40, 15] as const, TALL = [22, 26] as const;
const MAX_COLS = 40, MAX_ROWS = 26, PITCH = 1.5;
const SCALES = [1, 0.85, 0.72, 0.6, 0.5] as const;

// --- the cards: number of the print + 128 * ink
const SLOTS_X = 10, SLOTS_Y = 10, SLOT_W = 128, SLOT_H = 192;
const BLANK = 0, FULL = 1, FIRST = 5; // 2, 3, 4: filled for a quarter, a half, three quarters
const WHEEL = `ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:-+/&'!?#`;
const INKS = 6, HOT = 5; // 0 paper white, 1..4 from the second colour to the first, 5 the accent
const card = (slot: number, ink = 0) => slot + 128 * ink;

const { glsl, offset, floats, film } = sceneBlock({
  grid: 1,      // columns, rows, light behind the cards, light of the prints
  lamp: 3,      // position, power
  ink: INKS,
});

const BOARD_FS = FS_IO + glsl + /* glsl */ `
uniform sampler2D cardT, atlasT, noiseT;
const float FW = 0.462, FH = 0.705, PITCH = ${PITCH.toFixed(1)}, PI = 3.14159265;
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
vec2 gradX, gradY; // of the point on the board, for the prints

ivec2 cellAt(vec2 p) { return ivec2(floor(vec2(p.x + 0.5 * u.grid.x, 0.5 * u.grid.y - p.y / PITCH))); }
vec2 centre(ivec2 c) { return vec2(float(c.x) + 0.5 - 0.5 * u.grid.x, (0.5 * u.grid.y - float(c.y) - 0.5) * PITCH); }
bool inside(ivec2 c) { return all(greaterThanEqual(c, ivec2(0))) && all(lessThan(c, ivec2(u.grid.xy))); }

/** Where a ray meets the flap on the hinge at c: distance, x, distance from the hinge. */
vec3 meet(vec3 o, vec3 d, vec2 c, float angle, out float facing) {
  vec3 e = vec3(0.0, cos(angle), sin(angle)), n = vec3(0.0, -e.z, e.y), h = vec3(c, 0.0);
  facing = dot(d, n);
  float k = dot(h - o, n) / (abs(facing) < 1e-4 ? 1e-4 : facing);
  vec3 p = o + d * k - h;
  return vec3(k, p.x, dot(p, e));
}

/** How much of the print covers q, a point on the card around its middle. */
float print(int slot, vec2 q) {
  if (slot == ${BLANK}) return 0.0;
  if (slot == ${FULL}) return 1.0;
  if (slot < ${FIRST}) {
    float top = (float(slot - 1) * 0.5 - 1.0) * FH;
    return smoothstep(0.01, -0.01, q.y - top);
  }
  vec2 at = vec2(slot % ${SLOTS_X}, slot / ${SLOTS_X}), size = vec2(${SLOTS_X}.0, ${SLOTS_Y}.0);
  vec2 k = vec2(0.5 / FW, -0.5 / FH);
  return textureGrad(atlasT, (at + clamp(q * k + 0.5, 0.004, 0.996)) / size, gradX * k / size, gradY * k / size).r;
}

vec3 lit(vec3 p, vec3 n, vec3 v, vec2 q, float code, float id, float glow, float open) {
  int c = int(code + 0.5);
  vec3 ink = u.ink[c >> 7].rgb;
  float cover = print(c & 127, q);
  vec4 grain = texture(noiseT, q * 0.9 + id * 7.31);
  n = normalize(n + vec3((fract(id * 13.7) - 0.5) * 0.05, (fract(id * 57.3) - 0.5) * 0.07, 0.0) + (grain.xyz - 0.5) * 0.018);
  vec3 body = mix(vec3(0.0125, 0.0125, 0.014) * (0.7 + 0.6 * grain.a), ink * (0.46 + 0.16 * grain.r), cover);
  float shine = mix(0.65, 1.0, grain.b);
  vec3 col = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    vec3 l = u.lamp[i].xyz - p;
    float d2 = dot(l, l), power = u.lamp[i].w * 260.0 / (120.0 + d2);
    l *= inversesqrt(d2);
    float nh = sat(dot(n, normalize(l + v)));
    vec3 tone = i == 0 ? vec3(1.0, 0.93, 0.84) : i == 1 ? u.colA.rgb : u.colB.rgb;
    col += tone * power * sat(dot(n, l)) * (body + (0.030 * pow(nh, 14.0) + 0.24 * pow(nh, 160.0)) * shine);
  }
  return col * open + ink * cover * (u.grid.w * (0.55 + 0.45 * open) + 1.5 * abs(glow));
}

void main() {
  vec2 s = plane(vUv);
  vec3 o = u.cam.xyz, d = viewRay(s);
  float k = d.z < -1e-3 ? -o.z / d.z : 1e4;
  vec3 p = o + d * k, v = -normalize(d);
  gradX = dFdx(p.xy); gradY = dFdy(p.xy);
  float unit = 2.0 / (u.cam.w * u.res.y), px = max(unit * k, 1e-4), slope = max(-normalize(d).z, 0.08);
  vec2 edge = abs(p.xy) - 0.5 * u.grid.xy * vec2(1.0, PITCH);
  float out1 = max(edge.x, edge.y);
  vec3 col;
  ivec2 c = cellAt(p.xy);
  vec3 toLamp = normalize(vec3(0.12, 0.75, 1.0));

  if (out1 > 0.0) {
    // the case, and the light of the board on the wall behind it
    float rim = length(max(edge, 0.0));

    vec3 spill = mix(u.colB.rgb, u.colA.rgb, sat(p.x / u.grid.x + 0.5));
    float face = smoothstep(0.75 + px, 0.75, rim);
    vec4 brushed = texture(noiseT, p.xy * vec2(0.02, 0.6));
    vec3 metal = vec3(0.010 + 0.012 * brushed.r) + spill * 0.02 * exp(-6.0 * rim);
    metal += vec3(0.16) * exp(-sq((rim - 0.68) / 0.03)) * (0.4 + 0.6 * sat(p.y / u.grid.y + 0.5));
    vec3 wall = (spill * u.grid.z * 0.05 + 0.004) * exp(-0.16 * rim) * (0.8 + 0.4 * brushed.g);
    col = mix(wall, metal, face);
  } else {
    vec4 card = texelFetch(cardT, c, 0);
    vec2 q = p.xy - centre(c);
    float id = hash(vec2(c)), falling = step(0.0, card.b);
    // what the flap that falls here, or the one above, keeps from the light
    float open = 1.0;
    for (int j = 0; j < 2; j++) {
      ivec2 at = c - ivec2(0, j);
      float angle = at.y < 0 ? -1.0 : texelFetch(cardT, at, 0).b;
      if (angle < 0.0) continue;
      float facing;
      vec3 m = meet(p, toLamp, centre(at), angle, facing);
      float soft = 0.015 + 0.16 * max(m.x, 0.0);
      open -= 0.85 * step(0.0, m.x) * smoothstep(-soft, soft, m.z) * smoothstep(-soft, soft, FH - m.z) * smoothstep(-soft, soft, FW - abs(m.y));
    }
    open = max(open, 0.08);
    // two halves with round corners, a slit between them and the axle at both ends
    vec2 w = vec2(FW, FH) - abs(q), r = max(0.055 - w, 0.0);
    float pq = px / slope, inner = min(min(w.x, w.y), 0.055 - length(r));
    float slit = abs(q.y) - 0.0075;
    float face = smoothstep(-0.5 * pq, 0.5 * pq, inner);
    float fine = min(1.0, 0.015 / pq);
    float cut = max(smoothstep(0.5 * pq, -0.5 * pq, slit) * max(fine, 0.35), 0.0);
    float pin = smoothstep(-0.5 * pq, 0.5 * pq, min(w.x, 0.075 - abs(q.y))) * smoothstep(0.034 + pq, 0.034, w.x);
    float code = q.y > 0.0 && falling > 0.5 ? card.g : card.r;
    vec3 front = lit(p, vec3(0.0, 0.0, 1.0), v, q, code, id + (q.y > 0.0 ? 0.0 : 0.37), card.a, open);
    // the lower half is a little convex, the upper one falls back into shade below the frame
    front *= (1.0 - 0.5 * smoothstep(0.16, 0.0, FH - q.y)) * (q.y > 0.0 ? 0.8 + 0.22 * q.y / FH : 1.06 + 0.32 * q.y / FH);
    front += 0.05 * u.lamp[0].w * smoothstep(0.02 + pq, 0.0, abs(q.y + 0.016)) * fine;
    // the light in the box shines through between the cards
    vec3 back = mix(u.colA.rgb, u.colB.rgb, card.a < 0.0 ? 1.0 : 0.0) * (abs(card.a) * 1.5 + 0.015 * u.grid.z);
    float pile = q.y < -FH + 0.01 ? 0.03 * (0.5 + 0.5 * sin((q.y + FH) * 420.0)) * fine : 0.0;
    back = back * (0.35 + 0.65 * exp(-14.0 * max(-inner, 0.0))) + pile;
    col = mix(back, front, face);
    col = mix(col, back * 0.35, max(cut, pin * 0.8) * face);

  }

  // flaps on their way down stand out from the board: from the wall towards the eye
  if (out1 < 1.0 && k < 9e3) {
    ivec2 last = ivec2(-9);
    for (int j = 0; j < 4; j++) {
      ivec2 i = cellAt(p.xy + d.xy / d.z * FH * float(j) / 3.0);
      if (i == last || !inside(i)) continue;
      last = i;
      vec4 card = texelFetch(cardT, i, 0);
      if (card.b < 0.0) continue;
      float facing;
      vec3 m = meet(o, d, centre(i), card.b, facing);
      if (m.x > k + 0.01 || m.x < 0.05) continue;
      float pw = unit * m.x, ps = pw / max(abs(facing) / length(d), 0.05);
      vec2 w = vec2(FW - abs(m.y), FH - m.z), r = max(0.055 - w, 0.0);
      float cover = smoothstep(-0.5 * pw, 0.5 * pw, w.x) * smoothstep(-0.5 * ps, 0.5 * ps, min(w.y, 0.055 - length(r))) * smoothstep(-0.5 * ps, 0.5 * ps, m.z - 0.008);
      if (cover <= 0.0) continue;
      vec3 n = vec3(0.0, -sin(card.b), cos(card.b));
      bool front = facing < 0.0;
      vec2 q = vec2(m.y, front ? m.z : -m.z);
      vec3 c1 = lit(o + d * m.x, front ? n : -n, v, q, front ? card.r : card.g, hash(vec2(i)) + 0.21, card.a, 1.0);
      c1 += 0.05 * smoothstep(0.03 + ps, 0.0, w.y) * u.lamp[0].w;
      col = mix(col, c1, cover);
    }
  }
  float blur = u.lens.y > 0.0 ? min(u.lens.y * abs(1.0 - u.lens.x / k), 0.03) : 0.0;
  fragColor = vec4(min(col, vec3(40.0)), blur);
}
`;

interface Look { a: V3; b: V3; hot: V3; paper: V3 }
const LOOKS: Record<string, Look> = {
  neon: { a: [1, 0.035, 0.3], b: [0.02, 0.27, 1], hot: [1, 0.6, 0.05], paper: [1, 0.93, 0.82] },
  solari: { a: [1, 0.46, 0.03], b: [0.85, 0.07, 0.02], hot: [1, 0.86, 0.5], paper: [1, 0.9, 0.72] },
  mint: { a: [0.06, 0.9, 0.42], b: [0.01, 0.24, 0.85], hot: [0.9, 1, 0.16], paper: [0.88, 1, 0.94] },
  candy: { a: [0.62, 0.07, 1], b: [0, 0.6, 0.78], hot: [1, 0.24, 0.36], paper: [1, 0.92, 0.95] },
};

interface Shot {
  name: string;
  /** The eye and what it looks at, in halves of the board, and the distance from the board. */
  eye: V3; aim: [number, number];
  /** Modules side by side in the middle of the picture; 0 shows the whole board. */
  span: number;
  aperture?: number; roll?: number; pan?: number;
}
const SHOTS: readonly Shot[] = [
  { name: 'wide', eye: [0.14, -0.2, 32], aim: [0, 0], span: 0, pan: 0.15 },
  { name: 'left', eye: [-1.0, -0.45, 17], aim: [-0.18, -0.02], span: 25, pan: 0.12 },
  { name: 'low', eye: [0.45, -2.0, 13], aim: [0.12, -0.02], span: 24, pan: 0.2 },
  { name: 'macro', eye: [0.0, -0.35, 9], aim: [0.06, -0.08], span: 9.5, aperture: 0.03, pan: 0.45 },
  { name: 'high', eye: [0.42, 1.55, 17], aim: [0.03, 0.0], span: 32, roll: -0.05, pan: 0.15 },
  { name: 'skim', eye: [-1.05, 0.05, 8], aim: [-0.42, -0.05], span: 13, aperture: 0.022, pan: 0.12 },
];

const FIGURES = ['spectrum', 'words', 'rings', 'departures'] as const;
type Figure = (typeof FIGURES)[number];
const WORDS = ['VOLT', 'BASS', 'KICK', 'LOUD', 'MOVE', 'BEAT', 'JUMP', 'WAVE', 'DANCE', 'FLIP', 'NOISE', 'TEMPO', 'VIZ', 'GO'];
const PLACES = ['SUB BASS', 'KICK DRUM', 'SNARE ROLL', 'HIGH HATS', 'THE DROP', 'BREAKDOWN', 'AFTERPARTY', 'MAIN STAGE',
  'BASEMENT', 'SUNRISE SET', 'ENCORE', 'LOOP CITY', 'REVERB HALL', 'TREBLE BAY', 'TAPE DELAY', 'SIDECHAIN', 'BUILD UP', 'B SIDE'];
const STATES: [string, number][] = [['ON TIME', 0], ['BOARDING', 4], ['LAST CALL', HOT], ['GATE OPEN', 2], ['DELAYED', HOT], ['DEPARTED', 1]];

/** Letters five modules wide and seven high: a byte per column, the lowest bit on top. */
const BIG: Record<string, string> = {
  A: '7E1111117E', B: '7F49494936', C: '3E41414122', D: '7F4141413E', E: '7F49494941', F: '7F09090901', G: '3E4149497A',
  H: '7F0808087F', I: '00417F4100', J: '2040413F01', K: '7F08142241', L: '7F40404040', M: '7F020C027F', N: '7F0408107F',
  O: '3E4141413E', P: '7F09090906', Q: '3E4151215E', R: '7F09192946', S: '4649494931', T: '01017F0101', U: '3F4040403F',
  V: '1F2040201F', W: '3F4038403F', X: '6314081463', Y: '0708700807', Z: '6151494543',
};

const SplitFlap: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'splitflap', { ...film, board: { fs: BOARD_FS, textures: ['cardT', 'atlasT', 'noiseT'] } }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl);
  const cinema = createCinema(gl, canvas, passes, prog, { scales: SCALES });

  // --- the prints
  const sheet = document.createElement('canvas');
  sheet.width = SLOTS_X * SLOT_W;
  sheet.height = SLOTS_Y * SLOT_H;
  const pen = sheet.getContext('2d')!;
  const slots = new Map<string, number>([[' ', BLANK]]);
  const foreign: string[] = [];
  let stale = true;
  function engrave(ch: string, slot: number) {
    const x = (slot % SLOTS_X) * SLOT_W, y = Math.floor(slot / SLOTS_X) * SLOT_H;
    pen.save();
    pen.beginPath();
    pen.rect(x, y, SLOT_W, SLOT_H);
    pen.clip();
    pen.fillStyle = '#000';
    pen.fillRect(x, y, SLOT_W, SLOT_H);
    pen.fillStyle = '#fff';
    pen.font = `600 ${SLOT_H * 0.94}px "Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif`;
    pen.textAlign = 'center';
    pen.textBaseline = 'alphabetic';
    const width = pen.measureText(ch).width;
    pen.translate(x + SLOT_W / 2, y + SLOT_H * 0.835);
    pen.scale(Math.min(0.84, (SLOT_W * 0.8) / Math.max(1, width)), 1);
    pen.fillText(ch, 0, 0);
    pen.restore();
    stale = true;
  }
  pen.fillStyle = '#000';
  pen.fillRect(0, 0, sheet.width, sheet.height);
  [...WHEEL].forEach((ch, i) => { slots.set(ch, FIRST + i); engrave(ch, FIRST + i); });
  const room = SLOTS_X * SLOTS_Y - FIRST - WHEEL.length;
  /** The print for a character. Titles in other scripts get theirs when they first turn up. */
  function slotOf(ch: string): number {
    const known = slots.get(ch);
    if (known !== undefined) return known;
    if (foreign.length < room) foreign.push(ch);
    else { const old = foreign.shift()!; slots.set(ch, slots.get(old)!); slots.delete(old); foreign.push(ch); }
    const slot = slots.get(ch) ?? FIRST + WHEEL.length + foreign.length - 1;
    slots.set(ch, slot);
    engrave(ch, slot);
    return slot;
  }
  const atlasT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, atlasT);
  setSampling(gl, 'trilinear');
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  function uploadPrints() {
    stale = false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, sheet);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  // --- the modules
  const N = MAX_COLS * MAX_ROWS;
  const cards = new Float32Array(N * 4);
  const cardT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, cardT);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, MAX_COLS, MAX_ROWS);
  setSampling(gl, 'nearest');
  const shown = new Uint16Array(N), coming = new Uint16Array(N), want = new Uint16Array(N), plan = new Uint16Array(N);
  /** A card to show in passing (0: none), blind flips to go, seconds to wait, fall of the flap (-1: none). */
  const via = new Uint16Array(N), spins = new Uint8Array(N), wait = new Float32Array(N), fall = new Float32Array(N).fill(-1);
  const glow = new Float32Array(N), pace = Float32Array.from({ length: N }, () => 0.9 + 0.25 * Math.random());
  let cols: number = WIDE[0], rows: number = WIDE[1];
  const any = (n: number) => Math.floor(Math.random() * n);

  /** Turns the wheels until the board shows the plan; `delay` in seconds per module. */
  function turn(spin: number, delay: (col: number, row: number) => number = () => 0) {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const i = r * MAX_COLS + c;
      if (plan[i] === want[i]) continue;
      want[i] = plan[i];
      if (spin) spins[i] = 1 + any(spin);
      wait[i] = delay(c, r);
    }
  }
  function write(row: number, col: number, text: string, ink = 0) {
    if (row < 0 || row >= rows) return;
    [...text].forEach((ch, k) => { if (col + k >= 0 && col + k < cols) plan[row * MAX_COLS + col + k] = ch === ' ' ? 0 : card(slotOf(ch), ink); });
  }
  const tidy = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[‘’`´]/g, "'").replace(/[–—_]/g, '-').replace(/\s+/g, ' ').trim();

  // --- what the board shows
  const params = new URLSearchParams(window.location.search);
  const repeatDrop = params.get('drop') === '1';
  const held = FIGURES.find(x => x === params.get('figure'));
  const cuts = createCuts(SHOTS, params, { beats: 24, seconds: 15, drop: ['wide', 'wide', 'low'] });
  const looks = createLooks(LOOKS, params);
  const score = new Score();
  let figure: Figure = held ?? 'spectrum', figureAge = 0, figureBeats = 0, fresh = true, since = 0;
  let ringPhase = 0, ringShape = any(4), ringCount = 0, word = '', wordBeats = 0, wordAt = any(WORDS.length), dropStage = 0;
  let list: { time: string; place: string; track: string; state: number }[] = [];
  const peaks = new Float32Array(MAX_COLS);
  const waves: { x: number; y: number; r: number; power: number; ink: number; flips: number; side: number }[] = [];
  let look = looks.look, lookTo = look, blend = 1, light = 0.5, beats = 0, quiet = 0, sweep = Math.random() * 100;

  let placeAt = any(PLACES.length);
  const flight = (ahead: number) => {
    const at = new Date(Date.now() + ahead * 60000);
    return {
      time: `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`,
      place: PLACES[placeAt = (placeAt + 1) % PLACES.length], track: String(1 + any(24)).padStart(2, '0'), state: any(STATES.length),
    };
  };

  function bigWord(text: string, ink: (x: number, y: number) => number) {
    // as few lines as possible, all about as long
    const letters = [...text], perLine = Math.ceil(letters.length / Math.ceil(letters.length / Math.max(1, Math.floor((cols + 1) / 6))));
    const lines: string[][] = [];
    for (let i = 0; i < letters.length; i += perLine) lines.push(letters.slice(i, i + perLine));
    // letters twice as wide when they fit: the modules are higher than wide
    const wide = lines.every(l => l.length * 11 - 1 <= cols) ? 2 : 1;
    const top = Math.floor((rows - lines.length * 8 + 1) / 2);
    lines.forEach((line, n) => {
      const width = line.length * (5 * wide + 1) - 1, left = Math.floor((cols - width) / 2);
      line.forEach((ch, k) => {
        const bits = BIG[ch] ?? '0000000000';
        for (let x = 0; x < 5; x++) {
          const column = parseInt(bits.slice(x * 2, x * 2 + 2), 16);
          for (let y = 0; y < 7; y++) if (column >> y & 1) for (let z = 0; z < wide; z++) {
            const c = left + k * (5 * wide + 1) + x * wide + z, r = top + n * 8 + y;
            if (c >= 0 && c < cols && r >= 0 && r < rows) plan[r * MAX_COLS + c] = card(FULL, ink(c, y));
          }
        }
      });
    });
  }

  const compose: Record<Figure, (f: FrameContext) => void> = {
    spectrum() {
      since += score.step;
      if (since < (score.strike > 0 ? 0.03 : 0.1) && !fresh) return;
      const late = since;
      since = 0;
      plan.fill(0);
      for (let c = 0; c < cols; c++) {
        const h = Math.pow(score.at((c + 0.5) / cols), 1.6) * rows * 1.06;
        peaks[c] = Math.max(h, peaks[c] - late * rows * 0.35);
        for (let r = 0; r < rows; r++) {
          const fill = Math.round(clamp(h - r) * 4), i = (rows - 1 - r) * MAX_COLS + c;
          if (fill) plan[i] = card(fill === 4 ? FULL : fill + 1, 1 + Math.min(3, Math.floor(r / rows * 5)));
          else if (r === Math.floor(peaks[c]) && peaks[c] > 0.6) plan[i] = card(2, HOT);
        }
      }
      turn(0);
    },

    rings() {
      const before = Math.floor(ringPhase);
      ringPhase += score.step * (score.calm ? 0.7 : 0.15) + (score.strike > 0 ? 1 : 0);
      if (score.strike > 0 && ++ringCount % 16 === 0) ringShape = (ringShape + 1 + any(3)) % 4;
      if (Math.floor(ringPhase) === before && !fresh) return;
      const n = Math.floor(ringPhase);
      const far = (c: number, r: number) => {
        const x = Math.abs(c + 0.5 - cols / 2), y = Math.abs(r + 0.5 - rows / 2) * PITCH;
        return ringShape === 0 ? Math.hypot(x, y) : ringShape === 1 ? x * 0.75 + y : ringShape === 2 ? Math.max(x, y * 1.4) : x + (r + 0.5) * PITCH * 0.7;
      };
      const BANDS = [1, 2, 3, 4, 0, 0, HOT, 0];
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const ink = BANDS[((Math.floor(far(c, r) / 2.3) - n) % BANDS.length + BANDS.length) % BANDS.length];
        plan[r * MAX_COLS + c] = ink ? card(FULL, ink) : 0;
      }
      turn(0, (c, r) => far(c, r) * 0.009);
    },

    words({ metadata }) {
      if (score.strong) wordBeats++;
      // on the fourth beat, else on any drum; only without drums by the clock
      const age = figureAge - since;
      if (!fresh && wordBeats < 4 && !(age > 3.2 && score.strike > 0) && age < 5) return;
      since = figureAge;
      wordBeats = 0;
      const max = cols >= 40 ? 6 : 9;
      const own = tidy(`${metadata?.title ?? ''} ${metadata?.artist ?? ''}`).split(/[^A-Z]+/).filter(x => x.length > 1 && x.length <= max);
      const pool = [...own, ...own, ...WORDS];
      do word = pool[(wordAt += 1 + any(3)) % pool.length]; while (pool.length > 1 && word === pool[(wordAt - 1) % pool.length] && Math.random() < 0.5);
      plan.fill(0);
      const slope = any(2);
      bigWord(word, (x, y) => 1 + Math.min(3, Math.floor(slope ? y / 7 * 4 : x / cols * 4)));
      // a line of small print above and below
      if (cols >= 40) for (const r of [1, rows - 2]) for (let c = 1; c < cols - 1; c += 2) plan[r * MAX_COLS + c] = card(slotOf('.'), 0);
      turn(5, (c, r) => c * 0.008 + r * 0.004);
    },

    departures({ metadata, audio }) {
      if (score.strong) wordBeats++;
      const now = new Date(), clock = now.toTimeString().slice(0, 8);
      const next = wordBeats >= 8 || (score.calm && figureAge - since > 5);
      const lines = rows - 6;
      if (fresh || list.length !== lines) list = Array.from({ length: lines }, (_, i) => flight(i * 4 + 1));
      else if (next) { list.shift(); list.push(flight(lines * 4)); }
      if (next || fresh) { wordBeats = 0; since = figureAge; }
      plan.fill(0);
      const narrow = cols < 40;
      write(0, 1, narrow ? 'DEPARTURES' : 'DEPARTURES   VOLTVIZ', HOT);
      write(0, cols - 9, clock);
      const title = tidy(metadata?.title ?? ''), artist = tidy(metadata?.artist ?? '');
      write(2, 1, (title || 'NOW PLAYING').slice(0, cols - 2), 4);
      write(3, 1, (artist || 'LIVE AUDIO').slice(0, cols - (narrow ? 2 : 12)), 0);
      const bpm = audio.beat.confidence > 0.3 ? Math.round(audio.beat.tempo) : 0;
      if (!narrow) write(3, cols - 8, bpm ? `${String(bpm).padStart(3)} BPM` : '', 0);
      list.forEach((x, i) => {
        const [name, ink] = STATES[(x.state + Math.max(0, 5 - i)) % STATES.length];
        write(5 + i, 1, x.time, 0);
        write(5 + i, 7, x.place, i ? 0 : 4);
        if (narrow) write(5 + i, cols - 3, x.track, ink);
        else { write(5 + i, 21, x.track, 0); write(5 + i, 27, name, ink); }
      });
      // the sound level in the last line
      const lit = Math.round(score.level * (cols - 2));
      for (let c = 0; c < cols - 2; c++) if (c < lit) plan[(rows - 1) * MAX_COLS + 1 + c] = card(3, 1 + Math.min(3, Math.floor(c / cols * 5)));
      turn(next || fresh ? 5 : 0, (c, r) => (next || fresh ? c * 0.01 + r * 0.03 : 0));
    },
  };

  /** The drop: blank, then all wheels at once, then the word. */
  function drop() {
    const stage = score.dropAge < 0.5 ? 1 : score.dropAge < 1.25 ? 2 : 3;
    if (stage === dropStage) return;
    dropStage = stage;
    if (stage === 1) {
      plan.fill(0);
      via.fill(0);
      spins.fill(0);
      turn(0, (c, r) => 0.2 - 0.2 * Math.hypot((c / cols - 0.5) * 1.4, r / rows - 0.5));
    } else if (stage === 2) {
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) plan[r * MAX_COLS + c] = card(FULL, 1 + any(INKS - 1));
      turn(0, (c, r) => Math.hypot(c - cols / 2, (r - rows / 2) * PITCH) * 0.006);
      waves.push({ x: cols / 2, y: rows * PITCH / 2, r: 0, power: 1.6, ink: HOT, flips: 0, side: 1 });
    } else {
      plan.fill(0);
      bigWord('DROP', (x) => (x + 40) % 4 === 0 ? HOT : 4);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!plan[r * MAX_COLS + c]) plan[r * MAX_COLS + c] = (c + r) % 2 ? 0 : card(3, 1);
      turn(2, (c, r) => Math.hypot(c - cols / 2, (r - rows / 2) * PITCH) * 0.008);
    }
  }

  function layout() {
    const [c, r] = canvas.width >= canvas.height * 0.95 ? WIDE : TALL;
    if (c === cols && r === rows) return;
    cols = c;
    rows = r;
    fresh = true;
    shown.fill(0); coming.fill(0); want.fill(0); via.fill(0); spins.fill(0); fall.fill(-1);
  }

  /** The strokes of the drums, on top of what the board shows. */
  function drums() {
    const s = score, W = cols, H = rows * PITCH;
    if (s.strike > 0) {
      beats++;
      const middle = figure === 'rings' || beats % 4 === 1;
      waves.push({
        x: middle ? W / 2 : W * (0.15 + 0.7 * Math.random()), y: middle ? H / 2 : H * (0.2 + 0.6 * Math.random()), r: 0,
        power: 0.25 + 0.75 * Math.pow(s.strike, 0.6), ink: beats % 2 ? 4 : 1, side: beats % 2 ? 1 : -1,
        flips: figure === 'rings' ? 0 : figure === 'spectrum' ? 0.22 : figure === 'words' ? 0.45 : 0.3,
      });
      if (waves.length > 6) waves.shift();
    }
    for (let k = waves.length - 1; k >= 0; k--) {
      const w = waves[k], from = w.r;
      w.r += s.step * 34;
      const fade = Math.exp(-w.r / 17) * w.power;
      if (fade < 0.02) { waves.splice(k, 1); continue; }
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const d = Math.hypot(c + 0.5 - w.x, (r + 0.5) * PITCH - w.y);
        if (d < from || d >= w.r) continue;
        const i = r * MAX_COLS + c;
        if (fade > Math.abs(glow[i])) glow[i] = fade * w.side;
        if (fall[i] < 0 && Math.random() < w.flips * (0.25 + fade)) via[i] = card(FULL, w.ink);
      }
    }
    if (s.snap > 0.15) {
      // colour runs along a row, or up a column in the spectrum
      const r = any(rows), dir = Math.random() < 0.5;
      for (let c = 0; c < cols; c++) {
        const i = r * MAX_COLS + c;
        if (Math.random() < 0.8) { via[i] = card(FULL, HOT); wait[i] = Math.max(wait[i], (dir ? c : cols - c) * 0.007); }
      }
    }
    if (s.tick > 0.1) for (let k = 0; k < 9; k++) {
      const i = any(rows) * MAX_COLS + any(cols);
      if (figure === 'departures' || figure === 'words') { if (want[i] || Math.random() < 0.3) spins[i] = 2; } else via[i] = card(FIRST + any(WHEEL.length), 0);
      glow[i] = Math.max(Math.abs(glow[i]), 0.35 * s.tick) * (k % 2 ? 1 : -1);
    }
  }

  /** Lets the flaps fall. */
  function mechanics(step: number) {
    const dim = Math.exp(-step / 0.15);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const i = r * MAX_COLS + c;
      glow[i] *= dim;
      if (fall[i] >= 0) {
        fall[i] += step / 0.088 * pace[i];
        if (fall[i] >= 1) { shown[i] = coming[i]; fall[i] = -1; }
      }
      if (fall[i] < 0) {
        if (wait[i] > 0) wait[i] -= step;
        else {
          let next = -1;
          if (via[i]) { next = via[i]; via[i] = 0; }
          else if (spins[i]) { spins[i]--; next = card(FIRST + any(WHEEL.length), want[i] >> 7); }
          else if (shown[i] !== want[i]) next = want[i];
          if (next >= 0 && next !== shown[i]) { coming[i] = next; fall[i] = 0; }
        }
      }
      // it starts slowly and lands at full speed
      cards.set([shown[i], coming[i], fall[i] < 0 ? -1 : Math.pow(fall[i], 1.45) * Math.PI, glow[i]], i * 4);
    }
  }

  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number, at = 0) => { U.set([a, b, c, d], offset[name] + at * 4); };

  return app.instance({
    camera: cuts.views,
    resize(w, h, dpr) { cinema.resize(w, h, dpr); layout(); },

    frame(f) {
      const { audio, settings, dt, time } = f, s = score;
      cinema.adapt(dt, time);
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      cuts.advance(s);
      const shot = cuts.shot;

      // --- the programme
      if (s.dropped) { look = lookTo; looks.next(); lookTo = looks.look; blend = 0; dropStage = 0; }
      blend = Math.min(1, blend + s.step / 0.8);
      figureAge += s.step;
      if (s.strong) figureBeats++;
      if (s.dropAge < 3.2) drop();
      else {
        if (dropStage) { dropStage = 0; fresh = true; }
        if (!held && ((figureBeats >= 32 && s.strong) || figureAge > 18)) {
          figure = FIGURES[(FIGURES.indexOf(figure) + 1) % FIGURES.length];
          fresh = true;
        }
        // an empty spectrum is an empty board: while it is quiet the departures are on
        quiet = s.level < 0.05 ? quiet + dt : 0;
        if (!held && figure === 'spectrum' && quiet > 1.2) { figure = 'departures'; fresh = true; }
        if (fresh) { figureAge = figureBeats = since = wordBeats = 0; peaks.fill(0); }
        compose[figure](f);
        fresh = false;
        drums();
      }
      if (dropStage) for (let i = 0; i < waves.length; i++) {
        const w = waves[i];
        w.r += s.step * 30;
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          const d = Math.hypot(c + 0.5 - w.x, (r + 0.5) * PITCH - w.y) - w.r;
          if (d < 0 && d > -2.5) glow[r * MAX_COLS + c] = w.power * 0.8;
        }
      }
      mechanics(Math.min(s.step, 0.1));

      // --- the camera
      sweep += s.step * (0.16 + 0.1 * s.level);
      const aspect = canvas.width / canvas.height, hx = cols / 2, hy = rows * PITCH / 2;
      const pan = (shot.pan ?? 0) * Math.sin(sweep), rise = (shot.pan ?? 0) * 0.6 * Math.sin(sweep * 0.71 + 1);
      const eye: V3 = [(shot.eye[0] + pan) * hx, (shot.eye[1] + rise) * hy, shot.eye[2]];
      const drift = shot.span && shot.span < 12 ? 0.9 : 0.25;
      const aim: V3 = [(shot.aim[0] + pan * drift) * hx, (shot.aim[1] + rise * drift) * hy, 0];
      const far = Math.hypot(eye[0] - aim[0], eye[1] - aim[1], eye[2]);
      const focal = shot.span
        ? (aspect >= 1 ? Math.max(aspect, 1.5) : aspect * 1.7) * far / (shot.span / 2)
        : Math.min(far / (hy + 1.6), aspect * far / (hx + 2.4));
      const zoom = settings.scale < 1 ? settings.scale : 1 + (settings.scale - 1) * 0.6;
      setCamera(U, offset, { eye, aim, focal: focal * zoom * (1 + 0.008 * s.kick), roll: (shot.roll ?? 0) + 0.012 * Math.sin(sweep * 0.6) });

      // --- light
      const dark = s.dropAge < 3 ? smooth(s.dropAge / 0.15) * (1 - smooth((s.dropAge - 0.5) / 0.1)) : 0;
      light += (0.62 + 0.45 * s.level + 0.35 * s.pulse - light) * (1 - Math.exp(-dt / 0.05));
      const lum = light * (1 - 0.93 * dark), t = smooth(blend);
      const tone = (k: keyof Look): V3 => hueRotate(look[k].map((x, i) => mix(x, lookTo[k][i], t)) as V3, settings.hueShift);
      const a = tone('a'), b = tone('b');
      // soft drums have to show as well
      const hit = Math.pow(s.kick, 0.6);
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      U.set([...a, 1.14 + 0.34 * hit * (1 - dark)], offset.colA);
      U.set([...b, 0.13 + 0.05 * s.pulse], offset.colB);
      set('lens', far, shot.aperture ?? 0, 0.03 + 0.05 * s.pulse, 0.03);
      set('fx', 0, 0, 1, 0);
      set('jit', 0, 0, 0, time % 61);
      set('grid', cols, rows, 0.35 + 0.9 * s.level, 0.13 + 0.26 * lum + 0.44 * hit * (1 - dark));
      const swing = sweep * 1.3;
      set('lamp', hx * 0.7 * Math.sin(swing), hy + 5, 11, (0.6 + 0.6 * hit) * lum);
      set('lamp', -hx * (0.75 + 0.35 * Math.sin(swing * 0.8 + 2)), hy * Math.cos(swing * 0.6), 7, 0.75 * lum + 0.8 * hit, 1);
      set('lamp', hx * (0.75 + 0.35 * Math.sin(swing * 0.7)), -hy * Math.cos(swing * 0.5), 7, 0.75 * lum + 0.6 * s.snare, 2);
      U.set([...tone('paper').map(x => x * 0.85), 1], offset.ink);
      for (let i = 0; i < 4; i++) U.set([...b.map((x, k) => mix(x, a[k], i / 3) * (i % 3 ? 0.9 : 1)), 1], offset.ink + (i + 1) * 4);
      U.set([...tone('hot'), 1], offset.ink + HOT * 4);
      ubo.upload();
      if (stale) uploadPrints();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, cardT);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAX_COLS, MAX_ROWS, gl.RGBA, gl.FLOAT, cards);
      passes.draw(cinema.pic, prog.board, [cardT, atlasT, noise]);
      cinema.finish(!!shot.aperture);
    },

    dispose() {
      cinema.dispose();
      for (const x of [cardT, atlasT, noise]) gl.deleteTexture(x);
    },
  });
};

export default SplitFlap;

export const options = [
  choice('figure', 'Board', FIGURES),
  choice('look', 'Look', Object.keys(LOOKS)),
];
