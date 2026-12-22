/**
 * What the tubes of the Nixie Clock can show instead of numerals, and the program that switches
 * between them. Every design is drawn once per frame as distances into a small picture with one
 * cell per tube; the clock's own shader reads it like a numeral, so the glass, the mesh and the
 * glow stay the same and every design costs about as much as the time of day.
 */
import type { AudioFrame } from '../../audio/types';
import { clamp, mix, type Score } from './kinetic/score';
import type { V3 } from './mesh';
import { FS_IO } from './webgl2';

/** The order is the mode number in the shader. */
export const DESIGNS = ['clock', 'bars', 'scope', 'eye', 'plasma', 'letters', 'coil'] as const;
export type Design = (typeof DESIGNS)[number];
export const isDesign = (name: string | null): name is Design => (DESIGNS as readonly (string | null)[]).includes(name);

/** Fillings of a tube: the light of the metal, of its sheath and of the vapour. */
export const GASES: readonly (readonly [V3, V3, V3])[] = [
  [[1, 0.31, 0.065], [1, 0.135, 0.013], [0.20, 0.16, 1]],  // neon with a drop of mercury
  [[0.45, 1, 0.50], [0.04, 0.95, 0.26], [0.10, 0.90, 0.70]], // the green phosphor of a magic eye
  [[0.80, 0.62, 1], [0.40, 0.14, 1], [0.20, 0.30, 1]],     // argon
];
const GAS: Partial<Record<Design, number>> = { eye: 1, plasma: 2 };
export const gasOf = (mode: number) => GAS[DESIGNS[mode]] ?? 0;

/** Designs that need the whole row in the picture. */
export const needsRow = (d: Design) => d === 'letters' || d === 'scope';

// --- letters ---------------------------------------------------------------------------------------

/** Fourteen segments: a-f around, g and G across the middle, h i j up and k l m down from it. */
const ORDER = 'abcdefgGhijklm';
const SEGMENTS: Record<string, string> = {
  A: 'abcefgG', B: 'abcdGil', C: 'adef', D: 'abcdil', E: 'adefgG', F: 'aefgG', G: 'acdefG', H: 'bcefgG', I: 'adil', J: 'bcde', K: 'efgjm', L: 'def', M: 'bcefhj',
  N: 'bcefhm', O: 'abcdef', P: 'abefgG', Q: 'abcdefm', R: 'abefgGm', S: 'acdfgG', T: 'ail', U: 'bcdef', V: 'efkj', W: 'bcefkm', X: 'hjkm', Y: 'hjl', Z: 'adjk',
  0: 'abcdefjk', 1: 'bcj', 2: 'abdegG', 3: 'abcdG', 4: 'bcfgG', 5: 'adfgm', 6: 'acdefgG', 7: 'abc', 8: 'abcdefgG', 9: 'abcdfgG',
  '-': 'gG', '+': 'gGil', '/': 'jk', '&': 'adehjkm', "'": 'j', '?': 'abGl', '!': 'il', '*': 'gGhijklm',
};
/** The segments of a character as bits; nothing for one that the tube cannot show. */
export const segments = (ch: string) => [...(SEGMENTS[ch] ?? '')].reduce((bits, s) => bits | 1 << ORDER.indexOf(s), 0);

const plain = (s = '') => [...s.replace(/ß/g, 'ss').replace(/[Øø]/g, 'o').replace(/[Ææ]/g, 'ae').replace(/[‘’`]/g, "'").replace(/[–—]/g, '-').normalize('NFD').toUpperCase()]
  .map(c => (SEGMENTS[c] ? c : /\p{M}/u.test(c) ? '' : ' ')).join('').replace(/ +/g, ' ').trim();

/**
 * What plays, in characters that the tubes have: title and artist, else the tempo, else nothing.
 * A title in another script leaves nothing readable and counts as unknown.
 */
export function announcement(track: { title?: string; artist?: string } | null, bpm: number): string {
  const has = (s: string) => /[A-Z0-9]/.test(s) ? s : '';
  // a file goes by its name
  const title = has(plain(track?.title?.replace(/\.(mp3|wav|flac|ogg|opus|m4a|aac|aiff?|wma|webm|mp4)$/i, ''))), artist = has(plain(track?.artist));
  if (title || artist) return [title, artist].filter(Boolean).join(' - ');
  const tempo = Math.round(bpm);
  return tempo > 0 ? `${tempo}${tempo > 99 ? '' : ' '}BPM` : '';
}

const LEAD = 3;
const place = (text: string, tubes: number, steps: number) => Math.max(0, steps - LEAD) % (text.length + tubes);
/** True when a text stands still, or has just run out of the tubes. */
export const isRead = (text: string, tubes: number, steps: number) => text.length <= tubes || place(text, tubes, steps) >= text.length;
/** The characters in a row of tubes: a short text stands in the middle, a long one runs through. */
export function lineOf(text: string, tubes: number, steps: number): string {
  if (text.length <= tubes) return text.padStart(Math.floor((tubes + text.length) / 2)).padEnd(tubes);
  // it starts with its first letters in view, and runs out at the left
  const at = place(text, tubes, steps);
  return (text + ' '.repeat(tubes) + text).slice(at, at + tubes);
}

// --- the program -----------------------------------------------------------------------------------

/** Two designs, then the time again; a drop brings a loud one, a new song its title. */
export class Program {
  design: Design = 'clock';
  /** Stays on one design. */
  held: Design | null = null;
  age = 0;
  private beats = 0;
  private since = 0;
  private deck: Design[] = [];
  private song = '';

  constructor(private readonly random = Math.random) {}

  /** `text`: what the letters would say; `song`: the title, empty when the source does not tell; `read`: the whole text has been in view. */
  update(s: Pick<Score, 'step' | 'strong' | 'dropped'>, text: string, song: string, read = true): boolean {
    const before = this.design;
    this.age += s.step;
    if (s.strong) this.beats++;
    const announce = song !== '' && song !== this.song;
    this.song = song;
    if (this.held) this.go(this.held);
    else if (announce) this.go('letters', true);
    else if (this.design === 'letters' && !text) this.go(this.next(text));
    else if (s.dropped && this.design !== 'letters') this.go(this.pick(['plasma', 'bars', 'coil'], text));
    else {
      const most = this.design === 'clock' ? 14 : this.design === 'letters' ? 6 : 18, done = this.design !== 'letters' || read;
      if (done && (this.age > most || (this.age > 9 && this.beats >= 16 && s.strong))) this.go(this.next(text));
    }
    return this.design !== before;
  }

  private go(design: Design, again = false) {
    if (design === this.design && !again) return;
    this.since = design === 'clock' ? 0 : this.since + 1;
    this.design = design;
    this.age = this.beats = 0;
  }
  private next(text: string): Design {
    if (this.since >= 2) return 'clock';
    return this.pick(null, text);
  }
  /** The next one of a shuffled deck that is allowed and not on now. */
  private pick(only: Design[] | null, text: string): Design {
    const fits = (d: Design) => d !== this.design && (d !== 'letters' || text !== '') && (!only || only.includes(d));
    let at = this.deck.findIndex(fits);
    if (at < 0) {
      this.deck = DESIGNS.filter(d => d !== 'clock').map(d => [this.random(), d] as const).sort((a, b) => a[0] - b[0]).map(x => x[1]);
      at = this.deck.findIndex(fits);
    }
    return this.deck.splice(at, 1)[0];
  }
}

// --- the numbers behind the designs ----------------------------------------------------------------

export const DATA_W = 256, DATA_H = 6;
const enum Row { Wave, Bars, Peaks, Eyes, Bolts, Pulses }
const PULSE_COUNT = 6;

/** Levels of a number of bands, each between its own recent low and high: loud music would stay at the top. */
class Levels {
  readonly value: Float32Array;
  private readonly low: Float32Array;
  private readonly high: Float32Array;
  constructor(size: number, private readonly fall: number) {
    this.value = new Float32Array(size);
    this.low = new Float32Array(size).fill(1);
    this.high = new Float32Array(size);
  }
  update(s: Score, n: number, dt: number) {
    const up = Math.exp(-dt / 5), down = Math.exp(-dt / 3), fall = Math.exp(-dt / this.fall);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v = Math.max(v, s.at(0.015 + (i + k / 4) / n * 0.85));
      const high = this.high[i] = Math.max(v, mix(v, this.high[i], up)), low = this.low[i] = Math.min(v, mix(v, this.low[i], down));
      const swing = clamp((v - low) / Math.max(high - low, 0.12));
      this.value[i] = Math.max(0.62 * swing ** 1.5 * Math.min(1, high * 1.4) + 0.36 * v ** 2.2, this.value[i] * fall);
    }
  }
}

/** Fills the data texture and the clocks of the designs. */
export class Shapes {
  readonly data = new Float32Array(DATA_W * DATA_H);
  /** The clock of the lightning; it runs faster when it is loud. */
  churn = 0;
  /** Letters that have gone by. */
  steps = 0;
  /** Beats, steady between them. */
  private beat = 0;
  private stride = 0;
  private lead = 0;
  /** Seconds since a kick. */
  private quiet = 0;
  private readonly bars = new Levels(24, 0.10);
  private readonly tubes = new Levels(6, 0.16);
  private readonly bolts = new Levels(18, 0.10);
  private readonly pulses = Array.from({ length: PULSE_COUNT }, () => ({ age: 9, power: 0 }));
  private readonly raw = new Float32Array(DATA_W);

  rewind() { this.steps = this.stride = 0; }

  update(audio: AudioFrame, s: Score, tubes: number, dt: number) {
    const { data, raw } = this, at = (row: Row, x: number) => row * DATA_W + x;
    this.churn = (this.churn + s.step * (0.8 + 1.4 * s.level + 2.5 * s.kick)) % 1000;

    this.bars.update(s, tubes * 4, dt);
    this.tubes.update(s, tubes, dt);
    this.bolts.update(s, tubes * 3, dt);
    this.bars.value.forEach((v, i) => {
      data[at(Row.Bars, i)] = v;
      data[at(Row.Peaks, i)] = Math.max(v, data[at(Row.Peaks, i)] - s.step * 0.32);
    });
    data.set(this.tubes.value, at(Row.Eyes, 0));
    data.set(this.bolts.value, at(Row.Bolts, 0));
    // the beat runs on between two hits and leans towards the tracked one
    const { period, phase, confidence } = audio.beat, known = period > 0 && confidence >= 0.3;
    const before = Math.floor(this.beat);
    this.beat += dt / (known ? period : 0.75);
    if (known) this.beat += (((phase - this.beat) % 1 + 1.5) % 1 - 0.5) * (1 - Math.exp(-dt / 0.25));

    // a kick sends a ring of light up the coils; without one, a faint ring keeps going on the beat
    this.quiet += dt;
    const idle = this.quiet > 0.9 && Math.floor(this.beat) !== before;
    if (s.strike > 0.15 || idle) {
      const oldest = this.pulses.reduce((a, b) => (b.age > a.age ? b : a));
      oldest.age = 0;
      oldest.power = idle ? 0.3 : 0.45 + 0.55 * s.strike;
      if (!idle) this.quiet = 0;
    }
    this.pulses.forEach((p, i) => {
      p.age += s.step;
      data[at(Row.Pulses, i * 2)] = p.age;
      data[at(Row.Pulses, i * 2 + 1)] = p.power;
    });

    // letters move on twice a beat, at a speed that can be read
    let pace = known ? period / 2 : 0.33;
    while (pace < 0.26) pace *= 2;
    while (pace > 0.46) pace /= 2;
    this.stride += dt / pace;
    this.steps = Math.floor(this.stride);

    // the wave starts where the sound crosses zero, so it stands still
    const wave = audio.waveformFloat({ fftSize: 2048, smoothing: 0 });
    let from = 0, top = 0.05;
    for (let i = 1; i < wave.length / 3; i++) if (wave[i - 1] < 0 && wave[i] >= 0) { from = i; break; }
    for (let i = 0; i < DATA_W; i++) {
      let v = 0;
      for (let k = -8; k <= 8; k++) v += wave[clamp(from + Math.round(i * 4.5) + k, 0, wave.length - 1)] * (9 - Math.abs(k)) / 81;
      raw[i] = v;
      top = Math.max(top, Math.abs(v));
    }
    this.lead = Math.max(top, this.lead * Math.exp(-dt / 0.6));
    const size = (0.25 + 0.7 * Math.min(1, s.level * 1.2)) / this.lead, ease = 1 - Math.exp(-dt / 0.03);
    for (let i = 0; i < DATA_W; i++) data[i] += (raw[i] * size - data[i]) * ease;
  }
}

// --- the picture of distances ----------------------------------------------------------------------

export const CELL = { w: 192, h: 280 } as const;
/** Half the size of a cell, in centimetres. */
const HALF = 'vec2(1.7, 2.465)';

/** Reads the picture in the clock's shader: distance to the light, distance to the metal, strength of the light. */
export const DESIGN_READ = /* glsl */ `
vec3 design(float cell, vec2 q) {
  const vec2 H = ${HALF};
  vec2 c = clamp(q, -H + 0.012, H - 0.012);
  vec3 v = textureLod(designT, vec2((c.x / H.x * 0.5 + 0.5 + cell) / 6.0, c.y / H.y * 0.5 + 0.5), 0.0).rgb;
  return v + vec3(vec2(length(q - c)), 0.0);
}
`;

/** Needs the uniforms cells[6] (x of the tube, mode, segments, free) and play (churn, number of tubes, free, free). */
export const designShader = (glsl: string) => FS_IO + glsl + /* glsl */ `
uniform sampler2D dataT;
const vec2 H = ${HALF};
float lit = 4.0, metal = 4.0;
vec2 sum = vec2(0.0);

float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float seg(vec2 p, vec2 a, vec2 b) { vec2 e = b - a, g = p - a; return length(g - e * clamp(dot(g, e) / dot(e, e), 0.0, 1.0)); }
float data(int x, int row) { return texelFetch(dataT, ivec2(x, row), 0).r; }
float wave(float x) { return 1.7 * textureLod(dataT, vec2(x / 24.0 + 0.5, ${(0.5 / DATA_H).toFixed(5)}), 0.0).r; }
float ellipse(vec2 p, vec2 r) { float k = length(p / r), g = length(p / (r * r)); return abs(k * (k - 1.0) / max(g, 1e-4)); }

/** One more thing that burns; where two meet, the strength runs from one into the other. */
void burn(float d, float amp) {
  float w = exp(-9.0 * max(d, 0.0));
  lit = min(lit, d);
  sum += vec2(amp * w, w);
}

float bolt(float v, float k, float cell) {
  float t = u.play.x, env = pow(max(sin(3.14159 * clamp(v, 0.0, 1.0)), 0.0), 0.55);
  float a = vnoise(vec2(v * 2.6 - t * 1.3, k * 9.1 + cell * 31.0 + t * 0.9)) - 0.5, b = vnoise(vec2(v * 9.0 + t * 2.1, k * 5.3 + cell * 17.0 + t * 2.3)) - 0.5;
  float c = vnoise(vec2(v * 26.0, k * 3.7 + cell * 7.0 + t * 6.0)) - 0.5;
  return env * (1.25 * a + 0.24 * b + 0.085 * c + (k - 1.0) * 0.44);
}

void main() {
  float cell = floor(vUv.x * 6.0);
  int ci = int(cell), mode = int(u.cells[ci].y + 0.5);
  vec2 q = (vec2(fract(vUv.x * 6.0), vUv.y) * 2.0 - 1.0) * H;

  if (mode == 1) { // bars: four rods, burning up to the level of their band
    float k = clamp(floor(q.x / 0.52 + 2.0), 0.0, 3.0), x = (k - 1.5) * 0.52;
    int n = ci * 4 + int(k);
    float level = data(n, ${Row.Bars}), peak = data(n, ${Row.Peaks});
    metal = seg(q, vec2(x, -2.02), vec2(x, 1.98));
    burn(seg(q, vec2(x, -2.0), vec2(x, -1.95 + 3.8 * level)), 0.75 + 0.35 * level);
    burn(length(q - vec2(x, -1.9 + 3.8 * peak)), 0.9);
  } else if (mode == 2) { // scope: one wave through the whole row
    const float D = 0.045;
    float x = u.cells[ci].x + q.x, d = 4.0;
    vec2 a = vec2(-8.0 * D, wave(x - 8.0 * D));
    for (int i = -7; i <= 8; i++) { vec2 b = vec2(float(i) * D, wave(x + float(i) * D)); d = min(d, seg(vec2(0.0, q.y), a, b)); a = b; }
    burn(max(d, abs(q.x) - 1.12), 1.05);
    for (float y = -1.7; y < 2.0; y += 1.7) metal = min(metal, seg(q, vec2(-1.12, y), vec2(1.12, y)));
  } else if (mode == 3) { // eye: the shadow closes with the level
    float r = length(q), a = abs(atan(q.x, -q.y)), open = mix(1.75, 0.02, data(ci, ${Row.Eyes}));
    burn(max(max(r - 0.98, 0.33 - r), r * sin(clamp(open - a, -1.57, 1.57))), (0.15 + 0.17 * smoothstep(0.98, 0.35, r)) * (0.80 + 0.40 * vnoise(vec2(atan(q.x, q.y) * 16.0, 3.0))));
    metal = min(abs(r - 1.05), max(r - 0.27, 0.0));
  } else if (mode == 4) { // plasma: three bolts between two balls
    float v = (q.y + 1.72) / 3.44;
    for (float k = 0.0; k < 3.0; k++) {
      float x = bolt(v, k, cell), s = (bolt(v + 0.01, k, cell) - x) / 0.0344, power = data(ci * 3 + int(k), ${Row.Bolts});
      float d = abs(q.x - x) / sqrt(1.0 + s * s) + 0.045 + 0.06 * (1.0 - power);
      burn(length(vec2(d, max(abs(q.y) - 1.72, 0.0))), 0.25 + 1.5 * power);
    }
    metal = length(vec2(q.x, abs(q.y) - 1.86)) - 0.13;
  } else if (mode == 5) { // letters
    int bits = int(u.cells[ci].z + 0.5);
    const float X = 0.80, Y = 1.72, G = 0.09;
    const vec4 L[14] = vec4[14](
      vec4(-X + G, Y, X - G, Y), vec4(X, Y - G, X, G), vec4(X, -G, X, -Y + G), vec4(-X + G, -Y, X - G, -Y), vec4(-X, -Y + G, -X, -G), vec4(-X, G, -X, Y - G), vec4(-X + G, 0.0, -G, 0.0), vec4(G, 0.0, X - G, 0.0),
      vec4(-X + 0.17, Y - 0.2, -0.12, 0.2), vec4(0.0, Y - 0.12, 0.0, G), vec4(X - 0.17, Y - 0.2, 0.12, 0.2), vec4(-0.12, -0.2, -X + 0.17, -Y + 0.2), vec4(0.0, -G, 0.0, -Y + 0.12), vec4(0.12, -0.2, X - 0.17, -Y + 0.2));
    for (int i = 0; i < 14; i++) {
      float d = seg(q, L[i].xy, L[i].zw);
      metal = min(metal, d);
      if ((bits >> i & 1) == 1) burn(d, 1.0);
    }
  } else if (mode == 6) { // coil: a stack of rings; every kick runs up through it
    float n = clamp(floor(q.y / 0.60 + 0.5), -3.0, 3.0);
    for (float k = max(n - 1.0, -3.0); k <= min(n + 1.0, 3.0); k++) {
      vec2 p = q - vec2(0.0, k * 0.60);
      float d = ellipse(p, vec2(0.90, 0.17)), h = (k + 3.0) / 6.0, power = 0.04 + 0.30 * sq(data(ci, ${Row.Eyes})) * smoothstep(0.55, 0.0, h);
      for (int i = 0; i < ${PULSE_COUNT}; i++) {
        // from the middle of the row outwards
        float age = data(i * 2, ${Row.Pulses}) - 0.035 * abs(cell - 0.5 * (u.play.y - 1.0)), at = age / 0.62;
        power += 1.25 * data(i * 2 + 1, ${Row.Pulses}) * step(0.0, age) * exp(-sq((h - at) / (at > h ? 0.20 : 0.09))) * smoothstep(1.7, 0.9, at);
      }
      metal = min(metal, d);
      burn(d, power * (p.y < 0.0 ? 1.0 : 0.38));
    }
  }
  fragColor = vec4(min(lit, 4.0), min(metal, 4.0), sum.x / max(sum.y, 1e-20), 1.0);
}
`;
