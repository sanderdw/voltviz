/**
 * Lamp Theatre: a shadow puppet stage lit by one oil flame, seen from the audience.
 *
 * The optics are real. Every puppet is a flat piece of cut and dyed leather somewhere between the
 * lamp and the cloth, and its shadow is projected from the lamp: pressed against the cloth it is
 * crisp, near the flame it is huge and soft, with a blur that has the shape of the flame.
 *
 * - `Leather` is the workshop: it cuts the puppets with Canvas 2D (lace, scales, vines, dyed
 *   windows) into one atlas of transmitted light.
 * - Puppets are jointed and sprung; the band plays the track (see `Music`). The cast grows with the
 *   arrangement, a drop calls the whole company.
 * - Frame: shadows near the cloth multiply into `crispT`; a puppet near the lamp is first put
 *   together in a cell and then blurred into `softT` (half size); `CLOTH_FS` lights the cloth from
 *   behind; then bloom and film.
 *
 * URL parameters for tuning and thumbnails: `?shot=stage|house|dancer|left|right|lamp|side|sky`,
 * `?act=grove|palace|sea|night` and `?cast=1..5` hold a camera, a set and the number of puppets.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import type { VisualizerFactory } from '../runtime/types';
import { avg, beatHit, beatStrength } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, type Program, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import { choice } from '../lib/options';

// ---------------------------------------------------------------------------------------------
// The workshop: puppets are cut from leather with Canvas 2D. Units: half the height of the cloth is
// 1, x to the right, y up. Colours are the light that comes through, linear, so a hole is white.

type P2 = readonly [number, number];
/** A point of an outline; a third value makes it a sharp corner. */
type Pt = readonly [number, number, number?];

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const polar = (c: P2, a: number, r: number): P2 => [c[0] + Math.cos(a) * r, c[1] + Math.sin(a) * r];

/** Repeatable random numbers for the workshop, so every puppet looks the same on every visit. */
let craftSeed = 7;
function craft(a = 0, b = 1): number {
  craftSeed = (craftSeed * 16807) % 2147483647;
  return a + (craftSeed / 2147483647) * (b - a);
}

/** A smooth curve through the points (Catmull-Rom), broken at corners. */
function curve(pts: readonly Pt[], closed = false, steps = 10): P2[] {
  const n = pts.length, out: P2[] = [];
  const at = (i: number) => pts[closed ? (i + n) % n : clamp(i, 0, n - 1)];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const b = at(i), c = at(i + 1);
    const a = b[2] ? b : at(i - 1), d = c[2] ? c : at(i + 2);
    for (let k = 0; k < steps; k++) {
      const t = k / steps, t2 = t * t, t3 = t2 * t;
      const f = (j: 0 | 1) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t2 + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t3);
      out.push([f(0), f(1)]);
    }
  }
  if (!closed) out.push([at(n - 1)[0], at(n - 1)[1]]);
  return out;
}

/** Points every `gap` along a line, with the direction of the line there. */
function walk(line: readonly P2[], gap: number, closed = false): { p: P2; a: number; t: number }[] {
  const pts = closed ? [...line, line[0]] : line;
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const n = Math.max(1, Math.round(total / gap)), step = total / n;
  const out: { p: P2; a: number; t: number }[] = [];
  let next = closed ? step / 2 : 0, done = 0;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const l = Math.hypot(x1 - x0, y1 - y0);
    while (next <= done + l + 1e-9 && out.length <= n) {
      const f = l ? (next - done) / l : 0;
      out.push({ p: [lerp(x0, x1, f), lerp(y0, y1, f)], a: Math.atan2(y1 - y0, x1 - x0), t: next / total });
      next += step;
    }
    done += l;
  }
  return out;
}

const circle = (c: P2, r: number, r2 = r, rot = 0): P2[] => Array.from({ length: 36 }, (_, i) => {
  const a = (i / 36) * TAU, x = Math.cos(a) * r, y = Math.sin(a) * r2;
  return [c[0] + x * Math.cos(rot) - y * Math.sin(rot), c[1] + x * Math.sin(rot) + y * Math.cos(rot)];
});
const mirror = (pts: readonly Pt[]): Pt[] => pts.map(([x, y, c]) => [-x, y, c] as Pt);

const LEATHER = 'rgb(7,3,2)';
const DYE = {
  red: 'rgb(150,10,5)', blood: 'rgb(84,5,4)', orange: 'rgb(205,62,8)', amber: 'rgb(232,134,28)',
  jade: 'rgb(26,92,52)', indigo: 'rgb(26,44,118)', rose: 'rgb(190,52,48)',
} as const;
type Dye = keyof typeof DYE;

/** One piece of leather: `box` is what it covers [x0, y0, x1, y1]. */
class Leather {
  readonly canvas: HTMLCanvasElement;
  readonly g: CanvasRenderingContext2D;
  private readonly mask: HTMLCanvasElement;
  private readonly m: CanvasRenderingContext2D;
  constructor(readonly box: readonly [number, number, number, number], ppu: number) {
    const w = Math.ceil((box[2] - box[0]) * ppu), h = Math.ceil((box[3] - box[1]) * ppu);
    const make = () => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true })!;
      g.setTransform(ppu, 0, 0, -ppu, -box[0] * ppu, box[3] * ppu);
      g.lineJoin = g.lineCap = 'round';
      return [c, g] as const;
    };
    [this.canvas, this.g] = make();
    [this.mask, this.m] = make();
  }
  private trace(g: CanvasRenderingContext2D, line: readonly P2[], closed: boolean) {
    g.beginPath();
    line.forEach(([x, y], i) => { if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    if (closed) g.closePath();
  }
  /** Adds leather (or dyed, see-through leather). */
  fill(line: readonly P2[], dye?: Dye) {
    this.g.fillStyle = dye ? DYE[dye] : LEATHER;
    this.trace(this.g, line, true);
    this.g.fill();
    return this;
  }
  stroke(line: readonly P2[], w: number, dye?: Dye, closed = false) {
    this.g.strokeStyle = dye ? DYE[dye] : LEATHER;
    this.g.lineWidth = w;
    this.trace(this.g, line, closed);
    this.g.stroke();
    return this;
  }
  /** Cuts a hole. */
  cut(line: readonly P2[]) {
    this.g.globalCompositeOperation = 'destination-out';
    this.trace(this.g, line, true);
    this.g.fill();
    this.g.globalCompositeOperation = 'source-over';
    return this;
  }
  /** Limits what follows to the inside of a shape. */
  within(line: readonly P2[], f: () => void) {
    this.g.save();
    this.trace(this.g, line, true);
    this.g.clip();
    f();
    this.g.restore();
    return this;
  }
  /** A knife line that swells in the middle and ends in points. */
  line(line: readonly P2[], w: number, dye?: Dye | 'leather', swell = 0.5) {
    const n = line.length, a: P2[] = [], b: P2[] = [];
    for (let i = 0; i < n; i++) {
      const p = line[Math.max(0, i - 1)], q = line[Math.min(n - 1, i + 1)];
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const t = i / (n - 1), r = (w / 2) * Math.pow(Math.sin(Math.PI * clamp(t, 0.02, 0.98)), swell);
      const nx = (-(q[1] - p[1]) / l) * r, ny = ((q[0] - p[0]) / l) * r;
      a.push([line[i][0] + nx, line[i][1] + ny]);
      b.push([line[i][0] - nx, line[i][1] - ny]);
    }
    const s = [...a, ...b.reverse()];
    return dye ? this.fill(s, dye === 'leather' ? undefined : dye) : this.cut(s);
  }
  /** A cut line that follows the edge of a shape, `d` inside it, with bridges that hold it together. */
  edge(outline: readonly P2[], d: number, w: number, dash: readonly number[] = [0.05, 0.012], dye?: Dye) {
    const { m, g } = this;
    m.save();
    m.setTransform(1, 0, 0, 1, 0, 0);
    m.clearRect(0, 0, this.mask.width, this.mask.height);
    m.restore();
    m.globalCompositeOperation = 'source-over';
    m.lineCap = 'butt';
    m.strokeStyle = dye ? DYE[dye] : '#000';
    this.trace(m, outline, true);
    m.lineWidth = 2 * (d + w);
    m.setLineDash([...dash]);
    m.stroke();
    m.setLineDash([]);
    m.globalCompositeOperation = 'destination-out';
    m.lineWidth = 2 * d;
    m.stroke();
    g.save();
    this.trace(g, outline, true);
    g.clip();
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (!dye) g.globalCompositeOperation = 'destination-out';
    g.drawImage(this.mask, 0, 0);
    g.restore();
    return this;
  }
  dot(c: P2, r: number, dye?: Dye | 'leather') {
    const o = circle(c, r);
    return dye ? this.fill(o, dye === 'leather' ? undefined : dye) : this.cut(o);
  }
  /** A row of punched holes. */
  beads(line: readonly P2[], gap: number, r: number, closed = false) {
    for (const { p } of walk(line, gap, closed)) this.dot(p, r);
    return this;
  }
  /** A drop: pointed at `c`, round at the far end. */
  drop(c: P2, a: number, len: number, w: number, dye?: Dye | 'leather') {
    const s = curve([[0, 0, 1], [len * 0.45, w * 0.36], [len * 0.82, w * 0.5], [len, 0], [len * 0.82, -w * 0.5], [len * 0.45, -w * 0.36]], true, 5)
      .map(([x, y]) => [c[0] + x * Math.cos(a) - y * Math.sin(a), c[1] + x * Math.sin(a) + y * Math.cos(a)] as const);
    return dye ? this.fill(s, dye === 'leather' ? undefined : dye) : this.cut(s);
  }
  /** Drops along a line, at an angle to it. */
  drops(line: readonly P2[], gap: number, len: number, w: number, turn = Math.PI / 2, closed = false, dye?: Dye | 'leather') {
    for (const { p, a } of walk(line, gap, closed)) this.drop(p, a + turn, len, w, dye);
    return this;
  }
  flower(c: P2, r: number, n = 8, turn = 0, dye?: Dye) {
    if (dye) this.dot(c, r * 0.94, dye);
    for (let i = 0; i < n; i++) {
      const a = turn + (i / n) * TAU;
      this.drop(polar(c, a, r * 0.3), a, r * 0.62, (r * 2.9) / n);
    }
    return this.dot(c, r * 0.17);
  }
  /** A spiral tendril. */
  curl(c: P2, a: number, size: number, hand: 1 | -1 = 1, w = size * 0.16, dye?: Dye | 'leather') {
    const pts: P2[] = [];
    for (let i = 0; i <= 26; i++) {
      const t = i / 26, r = size * 0.5 * Math.pow(1 - t, 0.75) + size * 0.07, th = a + Math.PI + hand * t * 8.2;
      pts.push([c[0] + Math.cos(a) * size * 0.57 + Math.cos(th) * r, c[1] + Math.sin(a) * size * 0.57 + Math.sin(th) * r]);
    }
    return this.line(pts, w, dye, 0.35).dot(pts[26], w * 0.6, dye);
  }
  /** A vine with curls and leaves left and right. */
  vine(line: readonly P2[], size: number, w = size * 0.13) {
    this.line(line, w, undefined, 0.25);
    walk(line, size * 0.8).forEach(({ p, a }, i) => {
      const s = i % 2 ? 1 : -1;
      this.curl(p, a + s * 1.15, size * 0.72, s as 1 | -1, w);
      this.drop(polar(p, a - s * 1.4, size * 0.1), a - s * 0.95, size * 0.42, size * 0.17);
    });
    return this;
  }
  /** Rows of scales: crescents that open towards `a`. */
  scales(shape: readonly P2[], size: number, a = 0, w = 0.16, dot = true) {
    const [x0, y0, x1, y1] = this.box, c: P2 = [(x0 + x1) / 2, (y0 + y1) / 2];
    const R = Math.hypot(x1 - x0, y1 - y0) / 2, n = Math.ceil(R / size) + 1;
    return this.within(shape, () => {
      for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
        const u = i * size * 0.8, v = (j + (i & 1) * 0.5) * size;
        const p: P2 = [c[0] + u * Math.cos(a) - v * Math.sin(a), c[1] + u * Math.sin(a) + v * Math.cos(a)];
        this.line(Array.from({ length: 11 }, (_, k) => polar(p, a - 1.35 + k * 0.27, size * 0.5)), size * w, undefined, 0.6);
        if (dot) this.dot(polar(p, a, size * 0.16), size * 0.085);
      }
    });
  }
  /** A net of small diamonds. */
  lattice(shape: readonly P2[], size: number, a = 0, fill = 0.5) {
    const [x0, y0, x1, y1] = this.box, c: P2 = [(x0 + x1) / 2, (y0 + y1) / 2];
    const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 2 / size) + 1;
    return this.within(shape, () => {
      for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
        const p: P2 = [c[0] + (i * Math.cos(a) - j * Math.sin(a)) * size, c[1] + (i * Math.sin(a) + j * Math.cos(a)) * size];
        if ((i + j) & 1) this.dot(p, size * 0.13);
        else this.cut([0, 1, 2, 3].map(k => polar(p, a + k * (Math.PI / 2), size * fill)));
      }
    });
  }
  /** Tongues of flame along a line, as part of the silhouette; each has its own cut. */
  flames(line: readonly P2[], gap: number, len: number, turn: number, lean = 0.5, dye?: Dye) {
    walk(line, gap).forEach(({ p, a, t }, i) => {
      const l = len * (0.75 + 0.35 * Math.sin(Math.PI * t)) * (i % 2 ? 0.78 : 1), b = a + turn;
      const e = polar(p, b, -gap * 0.35);
      const at = (u: number, v: number): P2 => [e[0] + Math.cos(b) * u - Math.sin(b) * v, e[1] + Math.sin(b) * u + Math.cos(b) * v];
      const k = Math.sign(lean) || 1, f = Math.abs(lean);
      const s = curve([[...at(0, -gap * 0.62 * k)] as Pt, [...at(l * 0.45, -gap * 0.42 * k)] as Pt, [...at(l * 1.05, l * f * k), 1] as Pt,
        [...at(l * 0.55, gap * 0.42 * k)] as Pt, [...at(0, gap * 0.62 * k)] as Pt], true, 7);
      this.fill(s);
      const inner = curve([[...at(l * 0.2, -gap * 0.16 * k)] as Pt, [...at(l * 0.5, -gap * 0.16 * k)] as Pt, [...at(l * 0.86, l * f * 0.66 * k), 1] as Pt,
        [...at(l * 0.48, gap * 0.2 * k)] as Pt], true, 6);
      if (dye) this.fill(inner, dye); else this.cut(inner);
    });
    return this;
  }
}

/** A part of a puppet: what it covers and how it is cut. The joint it hangs from is (0, 0). */
interface Craft { box: readonly [number, number, number, number]; draw(l: Leather): void }

// --- the dancer --------------------------------------------------------------------------------

const DANCER: Record<string, Craft> = {
  dHead: { box: [-0.36, -0.03, 0.2, 0.7], draw(l) {
    // feathers behind the crown
    for (let i = 0; i < 6; i++) {
      const a = 1.62 + i * 0.25, r = 0.4 - i * 0.035, o: P2 = [-0.045, 0.19];
      const e = polar(o, a, r), n = a - Math.PI / 2;
      const mid = polar(polar(o, a, r * 0.6), n, 0.035 + i * 0.004), tip = polar(e, a + 0.9, 0.035);
      const s = curve([[...o] as Pt, [...polar(mid, n, 0.022)] as Pt, [...polar(e, n, 0.02)] as Pt, [...tip, 1] as Pt, [...polar(e, n, -0.028)] as Pt, [...polar(mid, n, -0.03)] as Pt], true);
      l.fill(s);
      const rib = curve([[...polar(o, a, 0.07)] as Pt, [...mid] as Pt, [...e] as Pt]);
      l.within(s, () => walk(rib, 0.014).forEach(({ p, a: b, t }) => {
        if (t < 0.2) return;
        l.line([polar(p, b + 0.6, 0.006), polar(p, b + 0.75, 0.02), polar(p, b + 0.95, 0.036)], 0.0055);
        l.line([polar(p, b - 0.6, 0.006), polar(p, b - 0.75, 0.02), polar(p, b - 0.95, 0.036)], 0.0055);
      }));
      l.dot(polar(e, a, -0.012), 0.013, i % 2 ? 'orange' : 'red').dot(polar(e, a, -0.012), 0.005, 'leather');
    }
    // hair knot and the crown's spire
    l.fill(curve([[-0.06, 0.2], [-0.13, 0.19], [-0.165, 0.13], [-0.13, 0.075], [-0.07, 0.07]], true));
    for (let i = 0; i < 4; i++) l.line(curve([[-0.075, 0.18 - i * 0.022], [-0.115, 0.17 - i * 0.02], [-0.145, 0.135 - i * 0.012]]), 0.005);
    const spire = curve([[-0.085, 0.215, 1], [-0.07, 0.27], [-0.085, 0.31], [-0.04, 0.33], [-0.05, 0.38], [-0.02, 0.4], [-0.022, 0.46], [0.0, 0.5], [0.012, 0.66, 1],
      [0.03, 0.5], [0.046, 0.46], [0.045, 0.4], [0.075, 0.38], [0.068, 0.33], [0.112, 0.31], [0.1, 0.27], [0.108, 0.212, 1]], true);
    l.fill(spire);
    // the face, in profile
    const face = curve([[-0.034, -0.02, 1], [-0.04, 0.03], [-0.075, 0.07], [-0.088, 0.13], [-0.08, 0.2], [-0.05, 0.235], [0.03, 0.245], [0.092, 0.225],
      [0.098, 0.192], [0.101, 0.172], [0.12, 0.148], [0.141, 0.122, 1], [0.113, 0.113, 1], [0.117, 0.103], [0.118, 0.096, 1], [0.107, 0.0885, 1], [0.114, 0.081],
      [0.106, 0.069], [0.106, 0.055], [0.088, 0.037], [0.06, 0.04], [0.038, 0.03], [0.032, -0.02, 1]], true);
    l.fill(face);
    l.line(curve([[0.048, 0.158], [0.07, 0.17], [0.098, 0.166]]), 0.0075); // brow
    l.line(curve([[0.035, 0.139], [0.063, 0.149], [0.093, 0.139]]), 0.0055);
    l.line(curve([[0.04, 0.133], [0.066, 0.1295], [0.093, 0.137]]), 0.0055);
    l.dot([0.07, 0.139], 0.0045, 'leather');
    l.line(curve([[0.083, 0.09], [0.097, 0.089], [0.108, 0.09]]), 0.0045);
    l.line(curve([[0.082, 0.06], [0.094, 0.064], [0.104, 0.062]]), 0.0035);
    l.line(curve([[0.045, 0.05], [0.015, 0.068], [0.0, 0.1]]), 0.0055); // jaw
    l.line(curve([[0.118, 0.12], [0.112, 0.127], [0.117, 0.134]]), 0.004);
    // crown: bands, leaves, a jewel
    const band = curve([[-0.084, 0.19], [-0.02, 0.207], [0.05, 0.208], [0.1, 0.196]]);
    l.line(band, 0.009, 'amber', 0.2);
    l.beads(curve([[-0.083, 0.209], [-0.02, 0.226], [0.05, 0.227], [0.102, 0.214]]), 0.0145, 0.0042);
    l.line(curve([[-0.078, 0.228], [-0.02, 0.244], [0.05, 0.245], [0.1, 0.232]]), 0.005, undefined, 0.2);
    for (let i = 0; i < 5; i++) l.drop([-0.052 + i * 0.033, 0.257 + (i % 4 ? 0.004 : -0.004)], Math.PI / 2 + (2 - i) * 0.1, 0.044, 0.02, i % 2 ? 'orange' : undefined);
    l.line(curve([[-0.062, 0.315], [0.012, 0.327], [0.09, 0.313]]), 0.006, undefined, 0.2);
    for (let i = 0; i < 4; i++) l.drop([-0.026 + i * 0.026, 0.34], Math.PI / 2, 0.032, 0.015);
    l.line(curve([[-0.034, 0.385], [0.012, 0.393], [0.06, 0.384]]), 0.005, undefined, 0.2);
    for (let i = 0; i < 3; i++) l.drop([-0.005 + i * 0.018, 0.403], Math.PI / 2, 0.028, 0.012, i === 1 ? 'red' : undefined);
    l.line([[0.0, 0.452], [0.024, 0.452]], 0.006, undefined, 0.2).drop([0.012, 0.465], Math.PI / 2, 0.06, 0.015);
    // a leaf that rises from the temple, and the ear ring
    const leaf = curve([[-0.03, 0.19], [-0.09, 0.22], [-0.14, 0.3, 1], [-0.075, 0.275], [-0.02, 0.23]], true);
    l.fill(leaf).line(curve([[-0.045, 0.21], [-0.08, 0.24], [-0.115, 0.278]]), 0.008, 'orange');
    l.dot([-0.018, 0.118], 0.028, 'leather').flower([-0.018, 0.118], 0.025, 7);
    l.drop([-0.018, 0.094], -Math.PI / 2, 0.045, 0.019, 'leather').drop([-0.018, 0.083], -Math.PI / 2, 0.026, 0.009, 'red');
  } },
  dBody: { box: [-0.22, -0.17, 0.22, 0.49], draw(l) {
    const r: Pt[] = [[0.03, 0.47, 1], [0.036, 0.43], [0.09, 0.415], [0.145, 0.385], [0.125, 0.33], [0.1, 0.3], [0.108, 0.25], [0.075, 0.19], [0.056, 0.135], [0.075, 0.08], [0.122, 0.02], [0.118, -0.06], [0.05, -0.1]];
    const body = curve([...r, [0, -0.105], ...mirror(r).reverse()], true);
    l.fill(body);
    // the collar
    const half = Array.from({ length: 13 }, (_, i) => Math.PI + (i / 12) * Math.PI);
    const c: P2 = [0, 0.425];
    const arc = (rx: number, ry = rx * 0.86): P2[] => half.map(a => [c[0] + Math.cos(a) * rx, c[1] + Math.sin(a) * ry]);
    l.fill([...arc(0.168), ...curve([[0.165, 0.43], [0.1, 0.452], [0, 0.458], [-0.1, 0.452], [-0.165, 0.43]])]);
    for (const { p, a } of walk(arc(0.158), 0.0375)) l.dot(polar(p, a - Math.PI / 2, 0.006), 0.021, 'leather').drop(polar(p, a + Math.PI / 2, 0.016), a - Math.PI / 2, 0.034, 0.019, 'red');
    l.line(arc(0.126), 0.006, undefined, 0.1).beads(arc(0.11), 0.016, 0.0046).line(arc(0.094), 0.005, undefined, 0.1);
    l.drops(arc(0.063), 0.0165, 0.023, 0.012, -Math.PI / 2).line(arc(0.05), 0.005, 'amber', 0.1);
    for (let i = 0; i < 3; i++) l.line([[-0.028, 0.452 + i * 0.011], [0, 0.447 + i * 0.011], [0.028, 0.452 + i * 0.011]], 0.0042, undefined, 0.2);
    // garlands that cross on the chest
    for (const s of [-1, 1]) {
      l.beads(curve([[s * 0.1, 0.28], [s * 0.045, 0.225], [0, 0.205]]), 0.0125, 0.0038);
      l.line(curve([[s * 0.093, 0.255], [s * 0.05, 0.2], [0, 0.18]]), 0.005);
      l.line(curve([[s * 0.072, 0.18], [s * 0.052, 0.14], [s * 0.066, 0.095]]), 0.005);
    }
    l.dot([0, 0.196], 0.026, 'leather').flower([0, 0.196], 0.026, 8, 0.2, 'orange');
    l.drop([0, 0.168], -Math.PI / 2, 0.04, 0.013);
    // the belt with its buckle and tongues
    const belt = (y: number, w: number): P2[] => curve([[-w, y + 0.012], [0, y - 0.008], [w, y + 0.012]]);
    l.line(belt(0.083, 0.068), 0.0055, undefined, 0.15).line(belt(0.062, 0.08), 0.015, 'orange', 0.12).beads(belt(0.062, 0.076), 0.0165, 0.0036).line(belt(0.041, 0.092), 0.0055, undefined, 0.15);
    for (let i = -3; i <= 3; i++) if (i) l.drop([i * 0.029, 0.026 - Math.abs(i) * 0.0035], -Math.PI / 2 + i * 0.07, 0.07, 0.025, i % 2 ? 'red' : undefined);
    l.beads(curve([[-0.105, -0.05], [-0.05, -0.072], [0, -0.078], [0.05, -0.072], [0.105, -0.05]]), 0.0165, 0.0045);
    l.dot([0, 0.058], 0.036, 'leather').flower([0, 0.058], 0.033, 10, 0, 'red');
  } },
  dUpper: { box: [-0.06, -0.31, 0.06, 0.055], draw(l) {
    const s = curve([[-0.034, 0.02], [0, 0.038], [0.034, 0.02], [0.037, -0.05], [0.027, -0.15], [0.024, -0.25], [0, -0.278], [-0.024, -0.25], [-0.028, -0.15], [-0.039, -0.05]], true);
    l.fill(s);
    // armlet with a wing
    l.fill(curve([[-0.042, -0.065], [-0.056, -0.02, 1], [-0.02, -0.04], [0, -0.012, 1], [0.02, -0.04], [0.056, -0.02, 1], [0.042, -0.065], [0.035, -0.12], [-0.037, -0.12]], true));
    l.drop([0, -0.066], Math.PI / 2, 0.04, 0.016, 'red').line([[-0.033, -0.075], [0, -0.081], [0.033, -0.075]], 0.005, undefined, 0.2);
    l.beads([[-0.027, -0.093], [0, -0.098], [0.027, -0.093]], 0.0118, 0.0036).line([[-0.031, -0.109], [0, -0.115], [0.03, -0.109]], 0.005, undefined, 0.2);
    l.line(curve([[0.009, -0.135], [0.011, -0.18], [0.007, -0.235]]), 0.0042);
  } },
  dFore: { box: [-0.05, -0.29, 0.05, 0.04], draw(l) {
    l.fill(curve([[-0.025, 0.004], [0, 0.026], [0.025, 0.004], [0.026, -0.07], [0.017, -0.17], [0.0155, -0.25], [0, -0.262], [-0.0155, -0.25], [-0.018, -0.17], [-0.029, -0.07]], true));
    for (const [y, r] of [[-0.2, 0.026], [-0.224, 0.023]]) l.fill(circle([0, y], r, 0.0125));
    l.fill(curve([[-0.023, -0.195], [-0.03, -0.15, 1], [-0.009, -0.172], [0, -0.14, 1], [0.009, -0.172], [0.03, -0.15, 1], [0.023, -0.195]], true));
    l.line([[-0.022, -0.2], [0, -0.204], [0.022, -0.2]], 0.0055, 'amber', 0.2).beads([[-0.016, -0.224], [0, -0.227], [0.016, -0.224]], 0.0095, 0.0034);
    l.drop([0, -0.188], Math.PI / 2, 0.034, 0.01);
    l.line(curve([[0.008, -0.03], [0.01, -0.08], [0.005, -0.14]]), 0.004);
  } },
  // a dancer's hand: the fingers bend back
  dHand: { box: [-0.06, -0.17, 0.13, 0.03], draw(l) {
    l.fill(curve([[-0.014, 0.014], [0.014, 0.014], [0.026, -0.02], [0.036, -0.05], [0.026, -0.078], [0.0, -0.084], [-0.02, -0.062], [-0.021, -0.025]], true));
    const finger = (pts: readonly Pt[], w: number) => {
      const c = curve(pts, false, 20), n = c.length - 1;
      c.forEach((p, i) => l.dot(p, lerp(w, w * 0.36, (i / n) ** 1.4), 'leather'));
    };
    finger([[0.025, -0.052], [0.047, -0.079], [0.076, -0.088], [0.108, -0.074]], 0.0102);
    finger([[0.018, -0.066], [0.04, -0.1], [0.072, -0.115], [0.112, -0.106]], 0.0104);
    finger([[0.007, -0.07], [0.024, -0.115], [0.054, -0.138], [0.094, -0.136]], 0.0102);
    finger([[-0.006, -0.068], [0.002, -0.118], [0.025, -0.147], [0.062, -0.155]], 0.0092);
    finger([[-0.012, -0.018], [-0.034, -0.038], [-0.04, -0.06], [-0.03, -0.082]], 0.0096); // thumb
    l.line(curve([[0.012, -0.03], [0.005, -0.048], [-0.006, -0.058]]), 0.0038).dot([0.003, -0.012], 0.005, 'red');
  } },
  dThigh: { box: [-0.13, -0.41, 0.13, 0.08], draw(l) {
    const s = curve([[-0.085, 0.03], [0, 0.062], [0.085, 0.03], [0.1, -0.08], [0.083, -0.2], [0.064, -0.31], [0.052, -0.365], [0, -0.385], [-0.052, -0.365], [-0.066, -0.31], [-0.087, -0.2], [-0.102, -0.08]], true);
    l.fill(s);
    const inner = curve([[-0.062, 0.005], [0, 0.03], [0.062, 0.005], [0.074, -0.08], [0.06, -0.2], [0.046, -0.295], [0, -0.306], [-0.046, -0.295], [-0.062, -0.2], [-0.076, -0.08]], true);
    l.fill(inner, 'blood');
    l.within(inner, () => {
      for (const [x, y, r] of [[0.0, -0.06, 0.044], [0.0, -0.162, 0.038], [0, -0.252, 0.03]] as const) {
        l.dot([x, y], r * 1.12, 'leather').flower([x, y], r, 9, 0.2, 'red');
        for (const q of [-1, 1]) {
          l.curl([q * r * 1.15, y + 0.02], Math.PI / 2 - q * 0.5, 0.035, q as 1 | -1, 0.005);
          l.curl([q * r * 1.15, y - 0.02], -Math.PI / 2 + q * 0.5, 0.035, -q as 1 | -1, 0.005);
        }
      }
    });
    l.edge(s, 0.007, 0.0055, [0.045, 0.009]);
    l.line([[-0.046, -0.322], [0, -0.334], [0.046, -0.322]], 0.006, 'amber', 0.15).beads([[-0.04, -0.341], [0, -0.352], [0.04, -0.341]], 0.0155, 0.0042);
  } },
  dShin: { box: [-0.09, -0.46, 0.18, 0.06], draw(l) {
    const cloth = curve([[-0.055, 0.02], [0, 0.04], [0.055, 0.02], [0.056, -0.07], [0.05, -0.15], [0.075, -0.235, 1], [0.04, -0.222], [0.012, -0.246, 1], [-0.02, -0.224], [-0.066, -0.24, 1], [-0.05, -0.15], [-0.058, -0.07]], true);
    l.fill(cloth);
    const leg = curve([[-0.028, -0.2], [0.028, -0.2], [0.021, -0.3], [0.02, -0.36], [0.035, -0.382], [0.08, -0.405], [0.126, -0.414], [0.158, -0.402], [0.15, -0.424], [0.1, -0.438], [0.0, -0.436], [-0.034, -0.434], [-0.045, -0.41], [-0.026, -0.375], [-0.022, -0.3]], true);
    l.fill(leg);
    const inner = curve([[-0.034, 0.0], [0, 0.014], [0.034, 0.0], [0.036, -0.08], [0.033, -0.155], [0, -0.17], [-0.033, -0.155], [-0.038, -0.08]], true);
    l.fill(inner, 'blood').within(inner, () => {
      l.dot([0, -0.04], 0.03, 'leather').flower([0, -0.04], 0.027, 8, 0.2, 'orange');
      l.dot([0, -0.115], 0.026, 'leather').flower([0, -0.115], 0.024, 8, 0.4, 'red');
      for (const q of [-1, 1]) l.curl([q * 0.026, -0.078], q > 0 ? 0.8 : Math.PI - 0.8, 0.024, q as 1 | -1, 0.0045);
    });
    l.edge(cloth, 0.006, 0.005, [0.04, 0.008]);
    l.beads([[-0.034, -0.186], [0, -0.193], [0.034, -0.186]], 0.014, 0.004);
    // anklets and toes
    for (const y of [-0.335, -0.357]) l.fill(circle([-0.001, y], 0.034, 0.0125)).line([[-0.028, y], [0, y - 0.004], [0.027, y]], 0.0055, y < -0.35 ? 'amber' : undefined, 0.2);
    l.line(curve([[0.1, -0.417], [0.122, -0.42], [0.142, -0.415]]), 0.0038).line(curve([[0.02, -0.395], [0.05, -0.408], [0.085, -0.42]]), 0.004);
  } },
  // the cloth panel that hangs between the legs
  dPanel: { box: [-0.1, -0.5, 0.1, 0.05], draw(l) {
    const s = curve([[-0.035, 0.02, 1], [0.035, 0.02, 1], [0.045, -0.15], [0.062, -0.32], [0.085, -0.42], [0.05, -0.43], [0.03, -0.475], [0, -0.44], [-0.03, -0.475], [-0.05, -0.43], [-0.085, -0.42], [-0.062, -0.32], [-0.045, -0.15]], true);
    l.fill(s).edge(s, 0.007, 0.006, [0.05, 0.009]);
    const inner = curve([[-0.018, -0.01, 1], [0.018, -0.01, 1], [0.025, -0.15], [0.04, -0.32], [0.05, -0.395], [0, -0.415], [-0.05, -0.395], [-0.04, -0.32], [-0.025, -0.15]], true);
    l.fill(inner, 'orange').within(inner, () => {
      for (let i = 0; i < 7; i++) {
        const y = -0.03 - i * 0.056, r = 0.016 + i * 0.0035;
        l.dot([0, y], r * 1.2, 'leather').flower([0, y], r, 8, 0, i % 2 ? 'red' : undefined);
        l.line([[-0.05, y - 0.028], [0, y - 0.034], [0.05, y - 0.028]], 0.006, 'leather', 0.2);
      }
    });
  } },
};

// --- the hare with the drum --------------------------------------------------------------------

const HARE: Record<string, Craft> = {
  hBody: { box: [-0.36, -0.2, 0.36, 0.5], draw(l) {
    // the cushion
    const cushion = curve([[-0.3, -0.1], [-0.34, -0.135], [-0.3, -0.18], [0, -0.19], [0.3, -0.18], [0.34, -0.135], [0.3, -0.1], [0, -0.09]], true);
    l.fill(cushion).beads(curve([[-0.29, -0.137], [0, -0.143], [0.29, -0.137]]), 0.021, 0.0065, false).line(curve([[-0.3, -0.117], [0, -0.121], [0.3, -0.117]]), 0.006, 'amber', 0.1).line(curve([[-0.29, -0.16], [0, -0.168], [0.29, -0.16]]), 0.006, undefined, 0.1);
    // legs, crossed
    const legs = curve([[-0.15, 0.06], [-0.25, 0.0], [-0.29, -0.07], [-0.22, -0.115], [0, -0.11], [0.2, -0.115], [0.3, -0.1], [0.335, -0.07], [0.31, -0.045], [0.24, -0.04], [0.16, 0.045]], true);
    l.fill(legs);
    const trouser = curve([[-0.13, 0.03], [-0.225, -0.02], [-0.25, -0.07], [-0.18, -0.092], [0.05, -0.09], [0.15, -0.07], [0.18, -0.03], [0.12, 0.025]], true);
    l.fill(trouser, 'indigo').within(trouser, () => {
      for (const [x, y, r] of [[-0.175, -0.045, 0.034], [-0.08, -0.03, 0.042], [0.025, -0.045, 0.038], [0.118, -0.03, 0.036]] as const) l.dot([x, y], r * 1.12, 'leather').flower([x, y], r, 9, 0.3, 'orange');
    });
    l.line(curve([[0.2, -0.06], [0.25, -0.07], [0.3, -0.072]]), 0.006).line(curve([[0.22, -0.085], [0.26, -0.09], [0.305, -0.085]]), 0.005);
    // the jacket
    const coat = curve([[-0.03, 0.46, 1], [0.065, 0.46, 1], [0.125, 0.4], [0.14, 0.3], [0.125, 0.17], [0.15, 0.05], [0.16, -0.02], [0, -0.035], [-0.17, -0.02], [-0.165, 0.08], [-0.165, 0.2], [-0.15, 0.33], [-0.105, 0.42]], true);
    l.fill(coat).edge(coat, 0.008, 0.006, [0.05, 0.01]);
    const inner = curve([[-0.02, 0.4], [0.06, 0.4], [0.1, 0.3], [0.09, 0.18], [-0.12, 0.18], [-0.115, 0.3]], true);
    l.fill(inner, 'red').lattice(inner, 0.021, 0.79, 0.62);
    l.fill(curve([[0.0, 0.44], [0.05, 0.44], [0.055, 0.3], [0.045, 0.17], [0.01, 0.17], [0.012, 0.3]], true)).beads([[0.026, 0.41], [0.032, 0.3], [0.026, 0.19]], 0.03, 0.0065);
    // the sash round its belly
    l.fill(curve([[-0.18, 0.165], [0, 0.145], [0.145, 0.165], [0.14, 0.085], [0, 0.065], [-0.18, 0.085]], true));
    l.line(curve([[-0.16, 0.148], [0, 0.13], [0.13, 0.148]]), 0.007, undefined, 0.15).line(curve([[-0.165, 0.1], [0, 0.082], [0.13, 0.1]]), 0.007, undefined, 0.15);
    l.drops(curve([[-0.15, 0.124], [0, 0.106], [0.12, 0.124]]), 0.03, 0.024, 0.013, 0, false, 'amber');
    l.drops(curve([[-0.15, 0.06], [0, 0.04], [0.13, 0.055]]), 0.034, 0.05, 0.022, -Math.PI / 2);
    // a round tail
    l.flames(curve([[-0.15, 0.02], [-0.21, 0.035], [-0.235, 0.0], [-0.22, -0.04]]), 0.032, 0.045, Math.PI * 1.5, 0.2);
  } },
  hHead: { box: [-0.2, -0.06, 0.24, 0.26], draw(l) {
    const head = curve([[-0.05, -0.04, 1], [-0.08, 0.02], [-0.115, 0.09], [-0.09, 0.17], [-0.01, 0.215], [0.07, 0.195], [0.13, 0.15], [0.185, 0.115], [0.2, 0.085], [0.18, 0.06], [0.186, 0.04], [0.16, 0.015], [0.1, 0.0], [0.055, -0.01], [0.04, -0.04, 1]], true);
    l.fill(head);
    l.flames(curve([[0.0, 0.005], [-0.04, -0.005], [-0.08, 0.02]]), 0.035, 0.05, -Math.PI / 2, -0.4); // ruff
    // eye
    l.cut(curve([[0.035, 0.122], [0.065, 0.142], [0.1, 0.13], [0.075, 0.11]], true)).dot([0.072, 0.125], 0.011, 'leather').line(curve([[0.025, 0.145], [0.06, 0.163], [0.1, 0.152]]), 0.006);
    l.line(curve([[0.197, 0.083], [0.175, 0.082], [0.16, 0.07]]), 0.005).line(curve([[0.172, 0.055], [0.14, 0.038], [0.1, 0.045]]), 0.006);
    l.dot([0.184, 0.1], 0.006, 'rose');
    for (let i = 0; i < 3; i++) l.dot([0.138 + i * 0.014, 0.077 - (i % 2) * 0.012], 0.0035);
    l.curl([0.0, 0.07], -0.5, 0.06, 1, 0.008);
    for (let i = 0; i < 3; i++) l.line(curve([[-0.035 - i * 0.018, 0.03 + i * 0.024], [-0.05 - i * 0.015, 0.06 + i * 0.022], [-0.04 - i * 0.015, 0.09 + i * 0.02]]), 0.006);
    for (let i = 0; i < 3; i++) l.line(curve([[0.15, 0.058 + i * 0.006], [0.2, 0.052 + i * 0.016], [0.236, 0.03 + i * 0.028]]), 0.003, 'leather', 0.3); // whiskers
    // a cap with a brooch
    const cap = curve([[-0.11, 0.13], [-0.085, 0.2], [0.0, 0.245], [0.08, 0.215], [0.105, 0.175], [0.04, 0.19], [-0.05, 0.17]], true);
    l.fill(cap).line(curve([[-0.1, 0.152], [-0.045, 0.186], [0.04, 0.203], [0.09, 0.19]]), 0.007, 'amber', 0.2);
    l.drops(curve([[-0.07, 0.19], [-0.01, 0.212], [0.06, 0.209]]), 0.022, 0.018, 0.011, Math.PI / 2).dot([0.09, 0.187], 0.017, 'leather').dot([0.09, 0.187], 0.011, 'red');
  } },
  hEar: { box: [-0.08, -0.04, 0.08, 0.46], draw(l) {
    const ear = curve([[-0.025, -0.02], [0.025, -0.02], [0.05, 0.1], [0.062, 0.22], [0.045, 0.35], [0.006, 0.44, 1], [-0.04, 0.35], [-0.06, 0.22], [-0.048, 0.1]], true);
    l.fill(ear);
    const inner = curve([[0, 0.05, 1], [0.025, 0.13], [0.036, 0.22], [0.025, 0.32], [0.003, 0.38, 1], [-0.02, 0.32], [-0.032, 0.22], [-0.022, 0.13]], true);
    l.fill(inner, 'rose').within(inner, () => { for (let i = 0; i < 8; i++) l.line(curve([[-0.036, 0.1 + i * 0.037], [0, 0.084 + i * 0.037], [0.036, 0.1 + i * 0.037]]), 0.0075, 'leather', 0.3); });
    l.fill(circle([0, 0.035], 0.036, 0.013)).line([[-0.028, 0.035], [0, 0.032], [0.028, 0.035]], 0.006, 'amber', 0.2);
  } },
  hUpper: { box: [-0.07, -0.25, 0.07, 0.06], draw(l) {
    const s = curve([[-0.045, 0.015], [0, 0.045], [0.045, 0.015], [0.055, -0.08], [0.045, -0.19], [0, -0.23], [-0.045, -0.19], [-0.055, -0.08]], true);
    l.fill(s).edge(s, 0.007, 0.0055, [0.04, 0.009]);
    const i = curve([[0, 0.012], [0.026, -0.02], [0.03, -0.09], [0.02, -0.16], [0, -0.185], [-0.02, -0.16], [-0.03, -0.09], [-0.026, -0.02]], true);
    l.fill(i, 'red').lattice(i, 0.02, 0.79, 0.62);
  } },
  // forearm, paw and beater in one
  hFore: { box: [-0.07, -0.52, 0.07, 0.05], draw(l) {
    l.fill(curve([[-0.04, 0.01], [0, 0.035], [0.04, 0.01], [0.044, -0.07], [0.05, -0.13, 1], [0, -0.118], [-0.05, -0.13, 1], [-0.044, -0.07]], true));
    l.line([[-0.04, -0.106], [0, -0.098], [0.04, -0.106]], 0.007, 'amber', 0.15).beads([[-0.035, -0.084], [0, -0.077], [0.035, -0.084]], 0.0145, 0.0042).line([[-0.036, -0.062], [0, -0.056], [0.036, -0.062]], 0.005, undefined, 0.15);
    l.fill(curve([[-0.024, -0.1], [0.024, -0.1], [0.024, -0.2], [0.034, -0.235], [0.02, -0.265], [-0.02, -0.265], [-0.034, -0.235], [-0.024, -0.2]], true));
    for (const x of [-0.011, 0.002, 0.015]) l.line([[x, -0.228], [x, -0.243], [x, -0.258]], 0.004);
    l.stroke([[0, -0.2], [0, -0.45]], 0.014).fill(circle([0, -0.47], 0.04, 0.034)).line([[-0.034, -0.458], [0, -0.452], [0.034, -0.458]], 0.006, undefined, 0.2).dot([0, -0.478], 0.011, 'orange');
    l.beads([[0, -0.29], [0, -0.41]], 0.024, 0.0032);
  } },
  hDrum: { box: [-0.3, -0.24, 0.3, 0.26], draw(l) {
    const r: Pt[] = [[0.2, 0.19, 1], [0.245, 0.06], [0.25, -0.03], [0.21, -0.17, 1]];
    const barrel = curve([...r, ...mirror(r).reverse()], true);
    l.fill(barrel);
    const hoop = (y: number, w: number) => curve([[-w, y, 1], [0, y - 0.014], [w, y, 1]]);
    // lacing
    const n = 11;
    for (let i = 0; i < n; i++) {
      const x = (i + 0.5) / n * 2 - 1, at = (u: number, y: number, k: number): P2 => [u * lerp(0.19, 0.236, k), y - 0.014 * (1 - u * u)];
      const u0 = x - 1 / n, u1 = x + 1 / n;
      l.line([at(u0, 0.15, 0), at(lerp(u0, x, 0.5), 0.102, 0.5), at(x, 0.055, 0.8)], 0.0065, undefined, 0.2).line([at(u1, 0.15, 0), at(lerp(u1, x, 0.5), 0.102, 0.5), at(x, 0.055, 0.8)], 0.0065, undefined, 0.2);
      l.drop(at(x, 0.135, 0.1), -Math.PI / 2, 0.034, 0.018, i % 2 ? 'orange' : 'red');
    }
    l.line(hoop(0.047, 0.233), 0.006, undefined, 0.08).line(hoop(-0.062, 0.233), 0.006, undefined, 0.08);
    const belly = [...curve([[-0.236, 0.034, 1], [0, 0.02], [0.236, 0.034, 1]]), ...curve([[0.236, -0.048, 1], [0, -0.062], [-0.236, -0.048, 1]])];
    l.fill(belly, 'blood').within(belly, () => {
      for (let i = -3; i <= 3; i++) { const p: P2 = [i * 0.072, -0.009 - 0.014 * (1 - (i / 3.2) ** 2)]; l.dot(p, 0.037, 'leather').flower(p, 0.034, 9, i, i % 2 ? 'orange' : 'red'); }
    });
    l.beads(hoop(-0.083, 0.222), 0.0185, 0.005);
    for (let i = -5; i <= 5; i++) l.drop([i * 0.036, -0.105 - 0.013 * (1 - (i / 6) ** 2)], -Math.PI / 2, 0.045, 0.021);
    // hoops, skin and feet
    l.fill(curve([[-0.215, 0.205], [-0.22, 0.175], [0, 0.158], [0.22, 0.175], [0.215, 0.205], [0, 0.196]], true)).beads(hoop(0.187, 0.2), 0.0225, 0.0052);
    l.fill(curve([[-0.2, 0.2], [0, 0.192], [0.2, 0.2], [0, 0.226]], true));
    l.fill(curve([[-0.215, -0.16], [0, -0.178], [0.215, -0.16], [0.225, -0.2], [0, -0.212], [-0.225, -0.2]], true)).line(hoop(-0.178, 0.2), 0.006, 'amber', 0.1);
    for (const s of [-1, 1]) l.fill(curve([[s * 0.2, -0.18], [s * 0.26, -0.195], [s * 0.285, -0.232, 1], [s * 0.15, -0.232, 1]], true)).curl([s * 0.19, -0.212], s > 0 ? 0 : Math.PI, 0.05, s as 1 | -1, 0.006);
  } },
};

// --- the fox with the lute ---------------------------------------------------------------------

const FOX: Record<string, Craft> = {
  fBody: { box: [-0.3, -0.36, 0.36, 0.46], draw(l) {
    // a root to sit on
    const seat = curve([[-0.2, -0.14], [0.16, -0.14], [0.2, -0.2], [0.185, -0.28], [0.26, -0.35, 1], [-0.28, -0.35, 1], [-0.21, -0.28], [-0.23, -0.2]], true);
    l.fill(seat).edge(seat, 0.009, 0.006, [0.06, 0.012]);
    for (const [x, y, s] of [[-0.12, -0.24, 1], [0.0, -0.25, -1], [0.1, -0.24, 1]] as const) l.curl([x, y], 0.6 * s, 0.085, s, 0.009);
    // the robe, with one leg forward
    const robe = curve([[-0.045, 0.42, 1], [0.05, 0.42, 1], [0.11, 0.36], [0.125, 0.24], [0.1, 0.1], [0.12, 0.02], [0.24, -0.02], [0.28, -0.08], [0.25, -0.19], [0.285, -0.285], [0.2, -0.275], [0.14, -0.3], [0.1, -0.2], [0.06, -0.135], [-0.12, -0.15], [-0.215, -0.14], [-0.2, -0.03], [-0.14, 0.1], [-0.145, 0.25], [-0.11, 0.36]], true);
    l.fill(robe).edge(robe, 0.008, 0.006, [0.05, 0.01]);
    const chest = curve([[-0.06, 0.35], [0.05, 0.35], [0.085, 0.24], [0.066, 0.11], [-0.1, 0.11], [-0.108, 0.24]], true);
    l.fill(chest, 'jade').scales(chest, 0.04, -Math.PI / 2, 0.2);
    const lap = curve([[-0.1, 0.04], [0.08, 0.035], [0.2, -0.04], [0.23, -0.08], [0.21, -0.19], [0.215, -0.24], [0.15, -0.245], [0.12, -0.14], [0.04, -0.095], [-0.16, -0.105], [-0.155, -0.04]], true);
    l.fill(lap, 'jade').within(lap, () => {
      for (const [x, y, r] of [[-0.11, -0.04, 0.042], [0.0, -0.028, 0.044], [0.108, -0.045, 0.042], [0.18, -0.13, 0.034], [0.18, -0.21, 0.026]] as const) l.dot([x, y], r * 1.13, 'leather').flower([x, y], r, 10, 0.2, 'orange');
    });
    l.fill(curve([[-0.155, 0.1], [0, 0.085], [0.108, 0.1], [0.112, 0.05], [0, 0.032], [-0.165, 0.05]], true)).beads(curve([[-0.145, 0.075], [0, 0.06], [0.1, 0.075]]), 0.018, 0.005);
    // the foot
    l.fill(curve([[0.15, -0.27], [0.25, -0.265], [0.29, -0.3], [0.345, -0.325], [0.33, -0.345], [0.16, -0.345]], true)).line(curve([[0.22, -0.3], [0.27, -0.318], [0.315, -0.328]]), 0.005);
    // neckerchief
    l.fill(curve([[-0.08, 0.4], [0, 0.44], [0.085, 0.4], [0.07, 0.36], [0.0, 0.31, 1], [-0.07, 0.36]], true)).line(curve([[-0.06, 0.385], [0, 0.365], [0.065, 0.385]]), 0.007, 'orange', 0.2).drop([0, 0.355], -Math.PI / 2, 0.034, 0.014);
  } },
  fHead: { box: [-0.22, -0.06, 0.32, 0.4], draw(l) {
    const head = curve([[-0.05, -0.04, 1], [-0.09, 0.04], [-0.1, 0.12], [-0.075, 0.18], [0.0, 0.215], [0.08, 0.19], [0.15, 0.14], [0.23, 0.11], [0.297, 0.1], [0.3, 0.078], [0.275, 0.066], [0.2, 0.05], [0.13, 0.015], [0.07, 0.0], [0.045, -0.04, 1]], true);
    l.fill(head);
    for (const [x, t] of [[-0.06, -0.05], [0.02, 0.03]] as const) { // ears
      const ear = curve([[x - 0.045, 0.16, 1], [x - 0.05 + t, 0.27], [x - 0.02 + t, 0.375, 1], [x + 0.045 + t * 0.5, 0.28], [x + 0.06, 0.18, 1]], true);
      l.fill(ear).fill(curve([[x - 0.018, 0.205, 1], [x - 0.022 + t * 0.8, 0.27], [x - 0.016 + t, 0.335, 1], [x + 0.02 + t * 0.5, 0.265], [x + 0.03, 0.21, 1]], true), 'orange');
      l.line([[x + 0.002, 0.2], [x + t * 0.4, 0.255], [x - 0.012 + t, 0.32]], 0.008, 'leather', 0.5);
    }
    l.flames(curve([[0.05, 0.02], [-0.02, -0.005], [-0.075, 0.03], [-0.1, 0.1]]), 0.04, 0.07, -Math.PI / 2, -0.45, 'orange'); // cheek fur
    l.cut(curve([[0.055, 0.132, 1], [0.085, 0.147], [0.135, 0.124, 1], [0.09, 0.122]], true)).dot([0.098, 0.133], 0.0095, 'leather');
    l.line(curve([[0.04, 0.152], [0.08, 0.17], [0.14, 0.143]]), 0.006);
    l.line(curve([[0.292, 0.073], [0.22, 0.066], [0.16, 0.054], [0.12, 0.066]]), 0.006).dot([0.289, 0.093], 0.006, 'rose');
    l.line(curve([[0.25, 0.1], [0.2, 0.11], [0.16, 0.127]]), 0.005);
    for (let i = 0; i < 3; i++) l.dot([0.2 + i * 0.016, 0.085 - (i % 2) * 0.008], 0.0033);
    l.curl([0.0, 0.08], 0.3, 0.07, -1, 0.0085).drop([0.0, 0.14], 2.4, 0.06, 0.02).flower([0.02, 0.185], 0.02, 7, 0, 'red');
    // a feather behind the ear
    const q = curve([[-0.06, 0.18, 1], [-0.12, 0.22], [-0.2, 0.3, 1], [-0.165, 0.2], [-0.1, 0.16]], true);
    l.fill(q).line(curve([[-0.07, 0.182], [-0.12, 0.205], [-0.17, 0.26]]), 0.008, 'red');
  } },
  fTail: { box: [-0.56, -0.16, 0.06, 0.28], draw(l) {
    const t = curve([[0.03, 0.03], [0.02, -0.04], [-0.1, -0.09], [-0.25, -0.12], [-0.38, -0.07], [-0.46, 0.05], [-0.5, 0.18], [-0.53, 0.25, 1], [-0.4, 0.21], [-0.3, 0.16], [-0.2, 0.09], [-0.1, 0.05]], true);
    l.fill(t);
    l.flames(curve([[-0.1, -0.08], [-0.25, -0.11], [-0.38, -0.06], [-0.46, 0.06]]), 0.05, 0.05, Math.PI / 2, 0.8);
    for (let i = 0; i < 5; i++) {
      const o = i * 0.031;
      l.line(curve([[-0.06, 0.025 - o * 0.6], [-0.2, 0.05 - o], [-0.32, 0.09 - o * 1.05], [-0.39, 0.15 - o * 1.1]]), 0.009, i % 2 ? 'orange' : undefined);
    }
    const tip = curve([[-0.4, 0.185], [-0.43, 0.12], [-0.475, 0.1], [-0.5, 0.19], [-0.515, 0.235, 1]], true);
    l.cut(tip).line(curve([[-0.44, 0.13], [-0.46, 0.18], [-0.5, 0.225]]), 0.009, 'leather');
  } },
  // the lute lies along x; the hand plucks at (0, 0)
  fLute: { box: [-0.22, -0.17, 0.74, 0.17], draw(l) {
    const bowl = curve([[0.2, 0.024], [0.11, 0.05], [0.04, 0.105], [-0.06, 0.135], [-0.16, 0.1], [-0.2, 0], [-0.16, -0.1], [-0.06, -0.135], [0.04, -0.105], [0.11, -0.05], [0.2, -0.024]], true);
    l.fill(bowl).edge(bowl, 0.009, 0.0065, [0.05, 0.011]);
    const top = curve([[0.12, 0.018], [0.03, 0.072], [-0.06, 0.098], [-0.135, 0.07], [-0.162, 0], [-0.135, -0.07], [-0.06, -0.098], [0.03, -0.072], [0.12, -0.018]], true);
    l.fill(top, 'amber');
    l.dot([-0.02, 0], 0.05, 'leather').flower([-0.02, 0], 0.045, 12, 0, 'red');
    for (const s of [-1, 1]) l.curl([-0.085, s * 0.05], s * 0.4, 0.05, s as 1 | -1, 0.007, 'leather').drop([0.055, s * 0.03], s * 0.5, 0.04, 0.014, 'leather');
    l.fill([[-0.135, 0.036], [-0.12, 0.036], [-0.12, -0.036], [-0.135, -0.036]]);
    l.fill([[0.1, 0.02], [0.56, 0.0145], [0.56, -0.0145], [0.1, -0.02]]);
    for (let i = 0; i < 11; i++) l.line([[0.19 + i * 0.033, 0.013], [0.19 + i * 0.033, 0], [0.19 + i * 0.033, -0.013]], 0.0055, undefined, 0.2);
    for (const y of [-0.009, 0, 0.009]) l.stroke([[-0.128, y], [0.2, y]], 0.0022);
    // the peg box bends back and ends in a scroll
    l.fill(curve([[0.55, 0.018], [0.63, 0.04], [0.69, 0.09], [0.71, 0.145], [0.675, 0.15], [0.65, 0.105], [0.6, 0.055], [0.53, 0.014], [0.53, -0.0145], [0.56, -0.0145]], true)).dot([0.7, 0.14], 0.026, 'leather').dot([0.7, 0.14], 0.009, 'red');
    for (let i = 0; i < 4; i++) { const p: P2 = [0.585 + i * 0.026, 0.035 + i * 0.02]; l.stroke([polar(p, -0.9, 0.055), polar(p, 2.24, 0.045)], 0.008).dot(polar(p, -0.9, 0.06), 0.0115, 'leather').dot(polar(p, 2.24, 0.05), 0.0115, 'leather'); }
  } },
  fUpper: { box: [-0.07, -0.25, 0.07, 0.06], draw(l) {
    const s = curve([[-0.042, 0.015], [0, 0.045], [0.042, 0.015], [0.05, -0.08], [0.042, -0.18], [0, -0.22], [-0.042, -0.18], [-0.05, -0.08]], true);
    l.fill(s).edge(s, 0.007, 0.0055, [0.04, 0.009]);
    const i = curve([[0, 0.012], [0.024, -0.02], [0.027, -0.09], [0.018, -0.155], [0, -0.178], [-0.018, -0.155], [-0.027, -0.09], [-0.024, -0.02]], true);
    l.fill(i, 'jade').scales(i, 0.032, -Math.PI / 2, 0.2);
  } },
  fFore: { box: [-0.08, -0.28, 0.08, 0.05], draw(l) {
    l.fill(curve([[-0.036, 0.01], [0, 0.034], [0.036, 0.01], [0.045, -0.06], [0.066, -0.13, 1], [0.0, -0.112], [-0.066, -0.13, 1], [-0.045, -0.06]], true));
    l.line([[-0.05, -0.102], [0, -0.088], [0.05, -0.102]], 0.007, 'amber', 0.15).beads([[-0.04, -0.08], [0, -0.068], [0.04, -0.08]], 0.015, 0.0042);
    l.fill(curve([[-0.02, -0.1], [0.02, -0.1], [0.019, -0.17], [0.03, -0.2], [0.028, -0.235], [0.012, -0.262], [-0.012, -0.262], [-0.028, -0.235], [-0.028, -0.2], [-0.019, -0.17]], true));
    for (const x of [-0.011, 0.002, 0.014]) l.line([[x, -0.226], [x * 1.1, -0.243], [x * 1.1, -0.258]], 0.0042);
  } },
};

// --- the crane ---------------------------------------------------------------------------------

/** A fan of flight feathers along a bone. */
function plumes(l: Leather, bone: readonly P2[], n: number, a0: number, a1: number, len0: number, len1: number, w: number, dye: Dye) {
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1), k = Math.min(bone.length - 1, Math.round(t * (bone.length - 1))), p = bone[k];
    const a = lerp(a0, a1, t), r = lerp(len0, len1, t) * (i % 2 ? 0.95 : 1), n2 = a + Math.PI / 2;
    const s = curve([[...polar(p, n2, w * 0.4)] as Pt, [...polar(polar(p, a, r * 0.55), n2, w * 0.62)] as Pt, [...polar(p, a + 0.02, r)] as Pt,
      [...polar(polar(p, a, r * 0.86), n2, -w * 0.5)] as Pt, [...polar(polar(p, a, r * 0.4), n2, -w * 0.5)] as Pt], true, 8);
    l.fill(s);
    const mid: P2[] = [0.16, 0.4, 0.66, 0.88].map(q => polar(p, a, r * q));
    l.line(mid, w * 0.2, i % 2 ? dye : undefined, 0.4);
    for (const q of [0.5, 0.62, 0.74]) l.line([polar(polar(p, a, r * q), n2, w * 0.16), polar(polar(p, a, r * (q + 0.05)), n2, w * 0.4)], w * 0.1);
  }
}

const CRANE: Record<string, Craft> = {
  cBody: { box: [-0.62, -0.16, 0.6, 0.24], draw(l) {
    // legs trail behind, the neck reaches forward
    for (const s of [0, 1]) l.stroke(curve([[-0.16, -0.02 - s * 0.02], [-0.34, -0.05 - s * 0.028], [-0.5, -0.045 - s * 0.045]]), 0.011).line(curve([[-0.49, -0.044 - s * 0.045], [-0.55, -0.05 - s * 0.05], [-0.6, -0.034 - s * 0.06]]), 0.018, 'leather', 0.4);
    plumes(l, curve([[-0.1, 0.03], [-0.13, 0.0], [-0.12, -0.03]]), 5, 2.85, 3.35, 0.2, 0.22, 0.05, 'red');
    const body = curve([[-0.18, 0.02], [-0.1, 0.07], [0.04, 0.085], [0.14, 0.065], [0.23, 0.08], [0.32, 0.13], [0.4, 0.165], [0.46, 0.168], [0.49, 0.152], [0.588, 0.118, 1], [0.49, 0.124], [0.46, 0.112], [0.41, 0.115], [0.34, 0.075], [0.26, 0.02], [0.17, -0.025], [0.04, -0.075], [-0.08, -0.06]], true);
    l.fill(body);
    const breast = curve([[-0.1, 0.02], [0.0, 0.05], [0.12, 0.036], [0.17, 0.018], [0.1, -0.02], [0.02, -0.045], [-0.07, -0.034]], true);
    l.fill(breast, 'rose').scales(breast, 0.04, Math.PI, 0.22);
    l.drops(curve([[0.2, 0.045], [0.27, 0.07], [0.34, 0.112], [0.4, 0.14]]), 0.025, 0.02, 0.01, 0);
    l.dot([0.455, 0.145], 0.0065).line([[0.5, 0.138], [0.53, 0.13], [0.565, 0.122]], 0.0045);
    l.line(curve([[0.42, 0.16], [0.36, 0.19], [0.28, 0.186]]), 0.016, 'leather', 0.3).line(curve([[0.44, 0.163], [0.39, 0.208], [0.32, 0.22]]), 0.016, 'leather', 0.3);
    l.line(curve([[0.425, 0.158], [0.45, 0.163], [0.478, 0.152]]), 0.009, 'red');
  } },
  cWing: { box: [-0.36, -0.06, 0.16, 0.5], draw(l) { // rises from the shoulder at (0, 0); the hand is at (0.03, 0.36)
    const bone = curve([[0.03, 0.0], [0.07, 0.12], [0.07, 0.25], [0.03, 0.36]]);
    plumes(l, bone, 9, 3.3, 2.75, 0.24, 0.33, 0.058, 'indigo');
    plumes(l, bone, 8, 3.2, 2.7, 0.13, 0.17, 0.045, 'orange');
    const arm = curve([[-0.02, -0.03], [0.055, -0.02], [0.1, 0.11], [0.1, 0.25], [0.06, 0.38], [0.02, 0.39], [0.02, 0.25], [0.02, 0.11]], true);
    l.fill(arm).scales(curve([[0.0, 0.0], [0.045, 0.0], [0.084, 0.11], [0.084, 0.25], [0.045, 0.35], [0.034, 0.25], [0.034, 0.11]], true), 0.032, -Math.PI / 2, 0.2);
  } },
  cTip: { box: [-0.36, -0.06, 0.2, 0.52], draw(l) {
    const bone = curve([[0.0, 0.0], [0.03, 0.08], [0.05, 0.16]]);
    plumes(l, bone, 8, 2.75, 1.25, 0.33, 0.34, 0.056, 'indigo');
    plumes(l, bone, 5, 2.7, 1.7, 0.16, 0.15, 0.04, 'orange');
    l.fill(curve([[-0.03, -0.03], [0.03, -0.03], [0.06, 0.08], [0.065, 0.18], [0.04, 0.18], [0.0, 0.08]], true)).beads(bone, 0.022, 0.0055);
  } },
};

// --- the elephant with the gong ----------------------------------------------------------------

const ELEPHANT: Record<string, Craft> = {
  eBody: { box: [-0.56, -0.26, 0.42, 0.5], draw(l) {
    const b = curve([[0.36, 0.2], [0.25, 0.27], [0.1, 0.285], [-0.1, 0.29], [-0.3, 0.26], [-0.45, 0.17], [-0.5, 0.02], [-0.485, -0.12], [-0.42, -0.2], [-0.28, -0.19], [-0.05, -0.2], [0.16, -0.19], [0.3, -0.14], [0.38, 0.0]], true);
    l.fill(b);
    // the tail
    l.stroke(curve([[-0.48, 0.1], [-0.525, 0.0], [-0.515, -0.11]]), 0.013).drop([-0.515, -0.09], -Math.PI / 2 - 0.1, 0.1, 0.034, 'leather').line([[-0.516, -0.115], [-0.519, -0.14], [-0.522, -0.17]], 0.006);
    // the blanket
    const rug = curve([[-0.3, 0.262, 1], [-0.1, 0.29], [0.12, 0.283, 1], [0.145, 0.1], [0.15, -0.14, 1], [-0.08, -0.16], [-0.34, -0.14, 1], [-0.33, 0.1]], true);
    l.fill(rug).edge(rug, 0.01, 0.007, [0.06, 0.011]);
    const inner = curve([[-0.265, 0.225, 1], [-0.1, 0.245], [0.09, 0.238, 1], [0.108, 0.1], [0.113, -0.085, 1], [-0.08, -0.1], [-0.3, -0.085, 1], [-0.293, 0.1]], true);
    l.fill(inner, 'red').within(inner, () => {
      l.dot([-0.092, 0.075], 0.105, 'leather').flower([-0.092, 0.075], 0.098, 14, 0, 'orange').dot([-0.092, 0.075], 0.04, 'leather').flower([-0.092, 0.075], 0.036, 8, 0.3, 'red');
      for (const [x, y, a, h] of [[-0.25, 0.2, -0.8, 1], [0.065, 0.2, -2.3, -1], [-0.265, -0.06, 0.8, -1], [0.083, -0.06, 2.3, 1]] as const) l.curl([x, y], a, 0.1, h, 0.011).drop([x, y], a + h * 0.9, 0.07, 0.022).drop([x, y], a - h * 0.9, 0.05, 0.018);
    });
    l.beads(curve([[-0.318, -0.112], [-0.08, -0.13], [0.13, -0.112]]), 0.0235, 0.0065);
    for (let i = 0; i < 13; i++) { const x = -0.325 + i * 0.0385; l.drop([x, -0.14 - 0.013 * Math.sin((i / 12) * Math.PI)], -Math.PI / 2, 0.055, 0.025, 'leather').dot([x, -0.178 - 0.013 * Math.sin((i / 12) * Math.PI)], 0.0065, i % 2 ? 'orange' : undefined); }
    // a small roofed seat
    l.fill(curve([[-0.26, 0.27], [0.08, 0.27], [0.095, 0.325], [-0.275, 0.325]], true)).beads([[-0.25, 0.302], [0.07, 0.302]], 0.0235, 0.0062);
    for (const x of [-0.235, -0.15, -0.03, 0.055]) l.stroke([[x, 0.3], [x, 0.4]], 0.014);
    l.fill(curve([[-0.31, 0.385, 1], [-0.2, 0.415], [-0.13, 0.46], [-0.09, 0.495, 1], [-0.05, 0.46], [0.02, 0.415], [0.13, 0.385, 1], [-0.09, 0.375]], true)).line(curve([[-0.25, 0.393], [-0.09, 0.39], [0.07, 0.393]]), 0.0065, 'amber', 0.15).drop([-0.09, 0.405], Math.PI / 2, 0.06, 0.028, 'red');
    for (const s of [-1, 1]) l.drop([-0.09 + s * 0.045, 0.405], Math.PI / 2 - s * 0.35, 0.034, 0.015);
    // skin: wrinkles and dots
    for (let i = 0; i < 5; i++) l.line(curve([[0.2 + i * 0.026, 0.18 - i * 0.01], [0.215 + i * 0.028, 0.06], [0.2 + i * 0.026, -0.08 + i * 0.01]]), 0.006);
    for (let i = 0; i < 3; i++) l.line(curve([[-0.375 - i * 0.032, 0.16 - i * 0.03], [-0.39 - i * 0.032, 0.02], [-0.375 - i * 0.03, -0.12]]), 0.006);
  } },
  eLeg: { box: [-0.12, -0.36, 0.13, 0.1], draw(l) {
    l.fill(curve([[-0.09, 0.04], [0, 0.08], [0.09, 0.04], [0.092, -0.08], [0.07, -0.2], [0.076, -0.29], [0.1, -0.335], [0.085, -0.35], [-0.07, -0.35], [-0.082, -0.335], [-0.07, -0.27], [-0.072, -0.16], [-0.095, -0.06]], true));
    for (const y of [-0.235, -0.268]) l.fill(circle([0.002, y], 0.084, 0.018)).beads([[-0.062, y + 0.002], [0, y - 0.004], [0.065, y + 0.002]], 0.0175, 0.0052);
    l.line([[-0.07, -0.251], [0, -0.257], [0.07, -0.251]], 0.006, 'amber', 0.2);
    for (let i = 0; i < 3; i++) l.line(curve([[0.05 + i * 0.016, -0.318], [0.054 + i * 0.016, -0.331], [0.05 + i * 0.016, -0.344]]), 0.006);
    for (let i = 0; i < 3; i++) l.line(curve([[-0.06, -0.1 - i * 0.03], [0, -0.112 - i * 0.03], [0.055, -0.1 - i * 0.03]]), 0.0055);
  } },
  eHead: { box: [-0.2, -0.27, 0.32, 0.27], draw(l) {
    const h = curve([[-0.13, 0.12], [-0.06, 0.2], [0.04, 0.235], [0.14, 0.21], [0.205, 0.14], [0.235, 0.05], [0.275, -0.04], [0.28, -0.1], [0.2, -0.12], [0.14, -0.13], [0.07, -0.145], [-0.03, -0.13], [-0.12, -0.05]], true);
    l.fill(h);
    // tusk
    l.fill(curve([[0.14, -0.1], [0.2, -0.165], [0.3, -0.18, 1], [0.21, -0.2], [0.13, -0.17], [0.095, -0.12]], true)).line(curve([[0.16, -0.132], [0.205, -0.172], [0.265, -0.181]]), 0.012);
    // brow plate
    const plate = curve([[-0.05, 0.195, 1], [0.04, 0.235], [0.14, 0.21, 1], [0.185, 0.13], [0.205, 0.02, 1], [0.14, 0.055], [0.09, 0.13], [0.02, 0.165]], true);
    l.fill(plate).edge(plate, 0.007, 0.006, [0.04, 0.009]).flower([0.092, 0.175], 0.03, 9, 0, 'red').flower([0.155, 0.1], 0.021, 8, 0, 'orange').drop([0.168, 0.074], -1.2, 0.04, 0.014).drop([0.04, 0.19], 2.9, 0.05, 0.016);
    l.cut(curve([[0.085, 0.033, 1], [0.115, 0.05], [0.15, 0.03, 1], [0.115, 0.018]], true)).dot([0.118, 0.034], 0.0095, 'leather').line(curve([[0.07, 0.05], [0.105, 0.07], [0.145, 0.052]]), 0.006).line(curve([[0.08, 0.012], [0.11, 0.0], [0.145, 0.01]]), 0.005);
    l.line(curve([[0.16, -0.06], [0.12, -0.085], [0.07, -0.075]]), 0.007);
    for (let i = 0; i < 4; i++) l.line(curve([[0.2 + i * 0.009, 0.0 - i * 0.026], [0.228 + i * 0.008, -0.01 - i * 0.026], [0.25 + i * 0.007, -0.006 - i * 0.025]]), 0.005);
  } },
  eEar: { box: [-0.3, -0.3, 0.08, 0.16], draw(l) {
    const e = curve([[0.04, 0.08], [-0.05, 0.135], [-0.17, 0.12], [-0.265, 0.03], [-0.285, -0.08], [-0.235, -0.19], [-0.14, -0.275], [-0.09, -0.24], [-0.05, -0.15], [0.02, -0.08], [0.055, 0.0]], true);
    l.fill(e).edge(e, 0.009, 0.007, [0.045, 0.011]);
    const i = curve([[0.0, 0.05], [-0.08, 0.09], [-0.17, 0.075], [-0.23, 0.005], [-0.24, -0.08], [-0.2, -0.165], [-0.135, -0.225], [-0.1, -0.18], [-0.07, -0.1], [-0.01, -0.04]], true);
    l.fill(i, 'blood').within(i, () => {
      l.vine(curve([[-0.02, 0.01], [-0.09, 0.015], [-0.15, -0.03], [-0.165, -0.1], [-0.14, -0.17]]), 0.085, 0.009);
    });
  } },
  // the trunk, along x; it is bent like a ribbon
  eTrunk: { box: [0, -0.075, 0.62, 0.075], draw(l) {
    l.fill(curve([[0, 0.072, 1], [0.2, 0.054], [0.45, 0.033], [0.6, 0.024], [0.615, 0.0], [0.6, -0.028], [0.45, -0.035], [0.2, -0.056], [0, -0.074, 1]], true));
    for (let i = 0; i < 24; i++) { const x = 0.05 + i * 0.0225, w = lerp(0.052, 0.018, i / 24); l.line([[x - 0.008, w], [x + 0.005, 0.1 * w], [x, -w * 0.5]], 0.0058, i % 6 === 2 ? 'amber' : undefined, 0.4); }
  } },
  eBeater: { box: [-0.05, -0.05, 0.36, 0.06], draw(l) {
    l.stroke([[-0.04, 0], [0.28, 0]], 0.016).fill(circle([0.3, 0], 0.05, 0.042)).beads([[0.03, 0], [0.22, 0]], 0.027, 0.0036).flower([0.3, 0], 0.03, 7, 0, 'orange');
  } },
  eFrame: { box: [-0.36, -0.5, 0.36, 0.5], draw(l) {
    for (const s of [-1, 1]) {
      const post = curve([[s * 0.25, 0.34, 1], [s * 0.292, 0.34, 1], [s * 0.285, 0.1], [s * 0.3, -0.1], [s * 0.285, -0.4], [s * 0.35, -0.485, 1], [s * 0.19, -0.485, 1], [s * 0.25, -0.4], [s * 0.262, -0.1], [s * 0.25, 0.1]], true);
      l.fill(post);
      for (let i = 0; i < 7; i++) l.drop([s * 0.272, 0.28 - i * 0.1], -Math.PI / 2, 0.062, 0.017, i % 2 ? 'red' : undefined);
      l.curl([s * 0.27, -0.462], s > 0 ? 0 : Math.PI, 0.05, s as 1 | -1, 0.006);
    }
    const beam = curve([[-0.345, 0.44, 1], [-0.28, 0.4], [-0.15, 0.42], [0, 0.46], [0.15, 0.42], [0.28, 0.4], [0.345, 0.44, 1], [0.31, 0.34], [0.15, 0.335], [0, 0.36], [-0.15, 0.335], [-0.31, 0.34]], true);
    l.fill(beam).edge(beam, 0.008, 0.006, [0.05, 0.01]);
    l.flames(curve([[0.2, 0.41], [0.1, 0.43], [0, 0.455], [-0.1, 0.43], [-0.2, 0.41]]), 0.05, 0.05, -Math.PI / 2, 0.02);
    for (let i = -3; i <= 3; i++) l.flower([i * 0.062, 0.385 + 0.018 * Math.cos(i * 0.5)], 0.0215, 8, 0, i % 2 ? 'orange' : 'red');
    l.fill(curve([[-0.28, -0.4], [0, -0.385], [0.28, -0.4], [0.28, -0.43], [0, -0.415], [-0.28, -0.43]], true));
  } },
  eGong: { box: [-0.24, -0.5, 0.24, 0.02], draw(l) { // hangs from (0, 0)
    for (const s of [-1, 1]) l.stroke([[s * 0.07, 0.01], [s * 0.095, -0.085]], 0.009);
    const c: P2 = [0, -0.26];
    l.fill(circle(c, 0.215));
    const ring = (r: number) => circle(c, r);
    l.fill(ring(0.196), 'orange').fill(ring(0.188));
    l.beads(ring(0.17), 0.0235, 0.006, true);
    for (let i = 0; i < 18; i++) l.drop(polar(c, (i / 18) * TAU, 0.1), (i / 18) * TAU, 0.052, 0.023, i % 2 ? 'amber' : 'red');
    l.fill(ring(0.09), 'amber').fill(ring(0.08)).flower(c, 0.07, 12, 0, 'orange').dot(c, 0.026, 'leather').dot(c, 0.013);
  } },
};

// --- the dragon --------------------------------------------------------------------------------

/** Draws f three times, a length p apart, so that a strip repeats without a seam. */
function tiled(l: Leather, p: number, f: (x: number) => void) {
  for (let k = -1; k <= 1; k++) { l.g.save(); l.g.translate(k * p, 0); f(k * p); l.g.restore(); }
}

const DRAGON: Record<string, Craft> = {
  gHead: { box: [-0.4, -0.3, 0.64, 0.6], draw(l) {
    // the mane
    const back = curve([[0.16, 0.19], [0.06, 0.2], [-0.04, 0.13], [-0.07, 0.0], [-0.02, -0.12], [0.06, -0.16]]);
    l.flames(back, 0.066, 0.25, -Math.PI / 2, -0.28, 'red');
    l.flames(curve([[0.14, 0.15], [0.04, 0.14], [-0.02, 0.05], [0.0, -0.06], [0.06, -0.12]]), 0.055, 0.14, -Math.PI / 2, -0.3, 'orange');
    // horns
    for (const [x, y, k] of [[0.17, 0.17, 1], [0.08, 0.18, 0.86]] as const) {
      const at = (u: number, v: number): Pt => [x + u * k, y + v * k];
      const horn = curve([[...at(0.04, -0.02)] as Pt, [...at(0.03, 0.08)] as Pt, [...at(-0.03, 0.18)] as Pt, [...at(-0.12, 0.27)] as Pt, [...at(-0.2, 0.385), 1] as unknown as Pt, [...at(-0.17, 0.24)] as Pt, [...at(-0.1, 0.15)] as Pt, [...at(-0.05, 0.06)] as Pt, [...at(-0.045, -0.02)] as Pt], true);
      l.fill(horn).within(horn, () => { for (let i = 0; i < 9; i++) { const t = i / 9, c = at(lerp(0.0, -0.125, t * t * 0.4 + t * 0.6), lerp(0.04, 0.27, t)); l.line([polar([c[0], c[1]], 0.55, 0.05), polar([c[0], c[1]], 1.2, 0.008), polar([c[0], c[1]], 2.7, 0.05)], 0.0075, undefined, 0.4); } });
    }
    const skull = curve([[-0.03, 0.12], [0.06, 0.19], [0.16, 0.2], [0.22, 0.195], [0.27, 0.215], [0.31, 0.185], [0.35, 0.135], [0.42, 0.125], [0.49, 0.155], [0.545, 0.165], [0.59, 0.135], [0.6, 0.085], [0.58, 0.05],
      [0.545, 0.035, 1], [0.54, -0.035, 1], [0.518, 0.03, 1], [0.49, 0.026, 1], [0.478, -0.022, 1], [0.458, 0.018, 1], [0.425, 0.008, 1], [0.412, -0.034, 1], [0.39, 0.0, 1], [0.36, -0.01, 1], [0.345, -0.048, 1], [0.322, -0.018, 1], [0.29, -0.024, 1], [0.277, -0.056, 1], [0.255, -0.03, 1], [0.2, -0.045], [0.16, -0.08], [0.12, -0.13], [0.04, -0.15], [-0.03, -0.12], [-0.06, 0.0]], true);
    l.fill(skull);
    // lip, gum, nostril
    l.line(curve([[0.565, 0.062], [0.5, 0.05], [0.42, 0.035], [0.32, 0.006], [0.22, -0.018], [0.165, -0.055]]), 0.0105, 'red', 0.3);
    l.curl([0.5, 0.11], 0.35, 0.075, 1, 0.0105).line(curve([[0.47, 0.13], [0.42, 0.1], [0.36, 0.1]]), 0.008);
    l.line(curve([[0.45, 0.075], [0.38, 0.06], [0.3, 0.035]]), 0.006).drops(curve([[0.43, 0.092], [0.37, 0.08], [0.31, 0.06]]), 0.026, 0.02, 0.011, 2.6);
    // the eye under its brow
    l.dot([0.245, 0.108], 0.05, 'leather').dot([0.245, 0.106], 0.041).dot([0.245, 0.106], 0.031, 'orange').dot([0.256, 0.108], 0.0165, 'leather').dot([0.261, 0.114], 0.0045);
    l.flames(curve([[0.315, 0.16], [0.26, 0.175], [0.2, 0.16], [0.17, 0.12]]), 0.04, 0.085, -Math.PI / 2, -0.5, 'orange');
    l.line(curve([[0.305, 0.142], [0.25, 0.16], [0.2, 0.14]]), 0.009);
    // the cheek
    const cheek = curve([[0.17, 0.05], [0.18, 0.0], [0.13, -0.07], [0.05, -0.11], [-0.01, -0.07], [-0.02, 0.02], [0.03, 0.09], [0.11, 0.1]], true);
    l.scales(cheek, 0.047, Math.PI, 0.18).line(curve([[0.185, 0.07], [0.195, 0.0], [0.14, -0.085]]), 0.008);
    l.flames(curve([[0.17, -0.06], [0.1, -0.12], [0.02, -0.12]]), 0.05, 0.08, -Math.PI / 2, -0.5);
  } },
  gJaw: { box: [-0.08, -0.26, 0.48, 0.14], draw(l) {
    const tongue = curve([[0.03, 0.0], [0.14, 0.035], [0.25, 0.04], [0.34, 0.075], [0.385, 0.12, 1], [0.33, 0.105], [0.25, 0.08], [0.13, 0.065]], true);
    l.fill(tongue, 'red').line(curve([[0.08, 0.035], [0.2, 0.052], [0.32, 0.085]]), 0.007, 'leather');
    l.flames(curve([[0.0, -0.06], [0.1, -0.085], [0.22, -0.075], [0.32, -0.06]]), 0.048, 0.12, -Math.PI / 2, -0.55, 'orange');
    const jaw = curve([[-0.05, 0.03], [0.0, 0.035], [0.08, 0.0], [0.12, 0.002, 1], [0.135, 0.042, 1], [0.155, 0.002, 1], [0.19, 0.0, 1], [0.205, 0.038, 1], [0.225, 0.0, 1], [0.26, 0.0, 1], [0.276, 0.042, 1], [0.296, 0.004, 1], [0.33, 0.01, 1], [0.352, 0.078, 1], [0.376, 0.024, 1], [0.41, 0.03], [0.425, 0.005], [0.4, -0.045], [0.32, -0.07], [0.2, -0.085], [0.08, -0.09], [-0.02, -0.06]], true);
    l.fill(jaw).line(curve([[0.39, -0.005], [0.3, -0.022], [0.18, -0.03], [0.06, -0.03]]), 0.009, 'red', 0.3).drops(curve([[0.36, -0.04], [0.24, -0.056], [0.1, -0.06], [0.02, -0.04]]), 0.032, 0.026, 0.013, 0);
  } },
  // the body, along x: one length of a pattern that repeats
  gBody: { box: [0, -0.15, 0.48, 0.26], draw(l) {
    const P = 0.48;
    const line = (y: number): P2[] => [[0, y], [P, y]];
    tiled(l, P, () => l.flames([[0.03, 0.1], [0.45, 0.1]], 0.06, 0.1, Math.PI / 2, 0.75, 'red'));
    l.fill([[-0.1, 0.115], [P + 0.1, 0.115], [P + 0.1, -0.13], [-0.1, -0.13]]);
    tiled(l, P, () => {
      for (let i = 0; i < 8; i++) for (let j = 0; j < 4; j++) {
        const p: P2 = [(i + (j & 1) * 0.5) * 0.06 + 0.012, 0.068 - j * 0.037];
        l.line(Array.from({ length: 11 }, (_, k) => polar(p, 1.75 + k * 0.28, 0.0285)), 0.0078, undefined, 0.6).dot(polar(p, Math.PI, 0.008), 0.0045);
      }
      for (let i = 0; i < 8; i++) { // belly plates
        const x = i * 0.06 + 0.006;
        l.fill(curve([[x, -0.079, 1], [x + 0.048, -0.079, 1], [x + 0.055, -0.1], [x + 0.044, -0.118], [x + 0.004, -0.118], [x - 0.004, -0.1]], true), i % 2 ? 'orange' : 'red');
      }
    });
    l.line(line(0.101), 0.006, 'amber', 0.001);
    l.stroke([[-0.05, -0.072], [P + 0.05, -0.072]], 0.006);
  } },
  gTail: { box: [-0.5, -0.4, 0.06, 0.4], draw(l) { // grows to the left from (0, 0)
    l.flames(curve([[-0.02, 0.06], [-0.1, 0.045], [-0.14, 0.0], [-0.1, -0.045], [-0.02, -0.06]]), 0.036, 0.3, -Math.PI / 2, 0.12, 'red');
    l.fill(curve([[0.04, 0.034], [-0.06, 0.05], [-0.16, 0.02], [-0.2, 0.0], [-0.16, -0.02], [-0.06, -0.05], [0.04, -0.034]], true)).curl([0.0, 0], Math.PI, 0.075, 1, 0.01).drop([-0.1, 0], Math.PI, 0.07, 0.024, 'orange');
  } },
  gClaw: { box: [-0.16, -0.46, 0.24, 0.1], draw(l) {
    l.flames(curve([[-0.07, 0.02], [-0.08, -0.07], [-0.05, -0.15]]), 0.055, 0.1, -Math.PI / 2, 0.5, 'orange');
    const arm = curve([[-0.08, 0.03], [0, 0.075], [0.08, 0.03], [0.085, -0.06], [0.05, -0.15], [0.06, -0.22], [0.07, -0.29], [0.02, -0.32], [-0.03, -0.29], [-0.02, -0.21], [-0.05, -0.12], [-0.085, -0.05]], true);
    l.fill(arm).scales(curve([[-0.055, 0.02], [0, 0.05], [0.055, 0.02], [0.06, -0.06], [0.028, -0.14], [-0.02, -0.13], [-0.058, -0.05]], true), 0.04, Math.PI / 2, 0.2);
    l.beads([[0.018, -0.17], [0.02, -0.27]], 0.02, 0.0055);
    for (const [a, r] of [[-0.35, 0.19], [-0.95, 0.19], [-1.6, 0.17], [-2.5, 0.13]] as const) {
      const o: P2 = [0.022, -0.275], k = polar(o, a, r * 0.6), t = polar(k, a - 1.05, r * 0.6);
      l.stroke([o, k], 0.034).dot(k, 0.021, 'leather').line(curve([[...polar(k, a + 2.4, 0.02)] as Pt, [...polar(k, a - 0.3, 0.035)] as Pt, [...t] as Pt]), 0.034, 'leather', 0.5).dot(k, 0.006, 'amber');
    }
  } },
};

// --- ribbons, along x --------------------------------------------------------------------------

const RIBBONS: Record<string, Craft> = {
  sash: { box: [0, -0.05, 0.4, 0.05], draw(l) {
    const P = 0.4;
    l.fill([[-0.1, 0.047], [P + 0.1, 0.047], [P + 0.1, -0.047], [-0.1, -0.047]]);
    l.fill([[-0.1, 0.029], [P + 0.1, 0.029], [P + 0.1, -0.029], [-0.1, -0.029]], 'red');
    tiled(l, P, () => {
      for (let i = 0; i < 5; i++) { const x = i * 0.08 + 0.02; l.dot([x, 0], 0.026, 'leather').flower([x, 0], 0.0235, 8, 0.2, 'orange'); l.drop([x + 0.04, 0.003], Math.PI / 2, 0.022, 0.012).drop([x + 0.04, -0.003], -Math.PI / 2, 0.022, 0.012); }
      for (let i = 0; i < 20; i++) l.dot([i * 0.02, 0.038], 0.0042).dot([i * 0.02, -0.038], 0.0042);
    });
  } },
  tassel: { box: [0, -0.06, 0.2, 0.06], draw(l) {
    l.fill(curve([[0, 0.045, 1], [0.03, 0.05], [0.05, 0.03], [0.05, -0.03], [0.03, -0.05], [0, -0.045, 1]], true)).line([[0.025, 0.04], [0.028, 0], [0.025, -0.04]], 0.008, 'amber', 0.2);
    for (let i = -3; i <= 3; i++) l.line(curve([[0.04, i * 0.0085], [0.11, i * 0.0125], [0.185 - Math.abs(i) * 0.006, i * 0.016]]), 0.0105, 'leather', 0.2);
  } },
  strand: { box: [0, -0.03, 0.3, 0.03], draw(l) { l.fill([[-0.1, 0.02], [0.4, 0.02], [0.4, -0.02], [-0.1, -0.02]]); } },
};

// --- scenery -----------------------------------------------------------------------------------

/** A clump of leaves: a scalloped shape full of cut leaves. */
function foliage(l: Leather, c: P2, rx: number, ry: number, dye: Dye) {
  const n = Math.round(7 + rx * 22), s: P2[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU, b = ((i + 1) / n) * TAU, p: P2 = [c[0] + Math.cos(a) * rx, c[1] + Math.sin(a) * ry], q: P2 = [c[0] + Math.cos(b) * rx, c[1] + Math.sin(b) * ry];
    const m: P2 = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], r = Math.hypot(q[0] - p[0], q[1] - p[1]) / 2, d = Math.atan2(q[1] - p[1], q[0] - p[0]);
    for (let k = 0; k < 7; k++) s.push(polar(m, d + Math.PI - (k / 7) * Math.PI * -1, r * 1.12));
  }
  l.fill(s);
  const at = (u: number, v: number): P2 => [c[0] + u * rx, c[1] + v * ry];
  for (let ring = 0; ring < 4; ring++) {
    const k = 0.9 - ring * 0.25, m = Math.max(3, Math.round((rx + ry) * k * 24));
    for (let i = 0; i < m; i++) {
      const a = ((i + ring * 0.5) / m) * TAU + 0.2, p = at(Math.cos(a) * k * 0.82, Math.sin(a) * k * 0.82), o = Math.atan2(Math.sin(a) * ry, Math.cos(a) * rx);
      l.drop(p, o + craft(-0.35, 0.35), 0.05, 0.026, (i + ring) % 3 === 0 ? undefined : dye);
    }
  }
}

const SCENERY: Record<string, Craft> = {
  tree: { box: [-0.66, -0.1, 0.56, 1.72], draw(l) { // stands on (0, 0)
    const limb = (pts: readonly Pt[], w0: number, w1: number) => { const c = curve(pts, false, 14); c.forEach((p, i) => l.dot(p, lerp(w0, w1, i / (c.length - 1)), 'leather')); };
    limb([[0.0, -0.08], [0.03, 0.2], [-0.04, 0.45], [0.02, 0.72], [-0.02, 0.98], [0.04, 1.25]], 0.066, 0.022);
    limb([[-0.02, 0.5], [-0.14, 0.64], [-0.28, 0.7], [-0.38, 0.8]], 0.034, 0.012);
    limb([[0.01, 0.7], [0.12, 0.82], [0.24, 0.86], [0.31, 0.94]], 0.03, 0.012);
    limb([[-0.02, 0.95], [-0.12, 1.05], [-0.2, 1.16]], 0.024, 0.011);
    for (const s of [-1, 1]) limb([[0, 0.06], [s * 0.08, -0.02], [s * 0.2, -0.06], [s * 0.3, -0.09]], 0.042, 0.012);
    for (let i = 0; i < 8; i++) { const y = 0.06 + i * 0.085, x = [0.015, 0.03, 0.015, -0.015, -0.035, -0.03, 0.0, 0.02][i]; l.line(curve([[x - 0.02, y], [x + 0.012, y + 0.035], [x - 0.005, y + 0.075]]), 0.0095).drop([x + 0.022, y + 0.02], Math.PI / 2, 0.03, 0.011, 'amber'); }
    foliage(l, [-0.4, 0.86], 0.19, 0.13, 'jade');
    foliage(l, [0.31, 0.99], 0.17, 0.13, 'jade');
    foliage(l, [-0.22, 1.2], 0.2, 0.14, 'jade');
    foliage(l, [0.08, 1.4], 0.24, 0.19, 'jade');
    foliage(l, [-0.16, 0.95], 0.12, 0.08, 'jade');
    // fruit on threads
    for (const [x, y, r] of [[-0.47, 0.74, 0.1], [-0.33, 0.73, 0.16], [0.24, 0.86, 0.12], [0.38, 0.87, 0.18], [-0.1, 1.07, 0.1]] as const) { l.stroke([[x, y], [x, y - r]], 0.005).dot([x, y - r - 0.02], 0.027, 'leather').dot([x, y - r - 0.02], 0.018, 'red').dot([x, y - r - 0.02], 0.006); }
  } },
  cloud: { box: [-0.46, -0.16, 0.46, 0.2], draw(l) {
    const s = curve([[-0.45, -0.07, 1], [-0.36, -0.06], [-0.34, 0.02], [-0.25, 0.055], [-0.18, 0.03], [-0.15, 0.12], [-0.03, 0.17], [0.08, 0.12], [0.1, 0.05], [0.17, 0.09], [0.26, 0.06], [0.28, -0.02], [0.35, -0.01], [0.45, -0.06, 1], [0.3, -0.085], [0.16, -0.075], [0.05, -0.12], [-0.08, -0.085], [-0.25, -0.1]], true);
    l.fill(s).edge(s, 0.008, 0.0065, [0.07, 0.012]);
    l.curl([-0.08, 0.0], 0.9, 0.13, 1, 0.016, 'orange').curl([-0.3, -0.03], 0.6, 0.075, 1, 0.011).curl([0.12, -0.02], 0.5, 0.09, 1, 0.012, 'orange').curl([0.1, -0.03], 2.6, 0.06, -1, 0.009);
    for (const [x, y, a] of [[-0.2, -0.045, 3.3], [-0.02, -0.06, 3.2], [0.25, -0.045, 0.1], [0.32, -0.05, 0.1]] as const) l.drop([x, y], a, 0.06, 0.016);
  } },
  sun: { box: [-0.47, -0.47, 0.47, 0.47], draw(l) {
    const c: P2 = [0, 0], ring = (r: number) => circle(c, r);
    l.flames([...ring(0.375), polar(c, 0, 0.375)], 0.084, 0.085, -Math.PI / 2, 0.45, 'orange');
    l.fill(ring(0.385)).beads(ring(0.366), 0.0285, 0.0075, true).fill(ring(0.348), 'red');
    for (let i = 0; i < 24; i++) { const a = (i / 24) * TAU; l.drop(polar(c, a, 0.215), a, 0.118, 0.034, 'leather').drop(polar(c, a, 0.235), a, 0.08, 0.018, i % 2 ? 'amber' : undefined); }
    l.fill(ring(0.205)).fill(ring(0.192), 'orange').fill(ring(0.182));
    for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU; l.curl(polar(c, a, 0.092), a, 0.075, i % 2 ? 1 : -1, 0.0095); }
    l.fill(ring(0.085), 'red').dot(c, 0.07, 'leather').flower(c, 0.066, 12);
  } },
  lantern: { box: [-0.15, -0.56, 0.15, 0.02], draw(l) { // hangs from (0, 0)
    l.stroke([[0, 0.02], [0, -0.12]], 0.007);
    l.fill(curve([[-0.06, -0.14, 1], [-0.03, -0.11], [0, -0.095, 1], [0.03, -0.11], [0.06, -0.14, 1]], true)).fill([[-0.08, -0.138], [0.08, -0.138], [0.065, -0.162], [-0.065, -0.162]]);
    const b = curve([[-0.062, -0.16], [-0.11, -0.2], [-0.125, -0.255], [-0.11, -0.31], [-0.062, -0.35], [0, -0.356], [0.062, -0.35], [0.11, -0.31], [0.125, -0.255], [0.11, -0.2], [0.062, -0.16], [0, -0.154]], true);
    l.fill(b, 'red').stroke(b, 0.011, undefined, true);
    for (const x of [-0.082, -0.042, 0, 0.042, 0.082]) l.line(curve([[x * 0.62, -0.158], [x * 1.18, -0.255], [x * 0.62, -0.353]]), 0.0095, 'leather', 0.1);
    l.dot([0, -0.255], 0.045, 'leather').flower([0, -0.255], 0.041, 10, 0, 'amber');
    l.fill([[-0.065, -0.348], [0.065, -0.348], [0.05, -0.376], [-0.05, -0.376]]);
    for (let i = -3; i <= 3; i++) l.line([[i * 0.013, -0.37], [i * 0.016, -0.45], [i * 0.018, -0.53 + Math.abs(i) * 0.015]], 0.009, 'leather', 0.2);
    l.dot([0, -0.385], 0.014, 'leather');
  } },
  pavilion: { box: [-0.62, -0.06, 0.62, 1.36], draw(l) {
    const roof = (y: number, w: number, h: number, t: number) => {
      const r: Pt[] = [[w, y - 0.02, 1], [w * 0.86, y + 0.015], [w * 0.6, y + h * 0.4], [t, y + h, 1]];
      const s = curve([...r, ...mirror(r).reverse(), [0, y - 0.04]], true);
      l.fill(s).edge(s, 0.009, 0.007, [0.06, 0.012]);
      l.within(s, () => { for (let k = 0; k < 3; k++) { const n = 14 - k * 3; for (let i = 0; i < n; i++) { const u = ((i + 0.5) / n) * 2 - 1; l.drop([u * w * (0.72 - k * 0.17), y + 0.02 + h * (0.13 + k * 0.2)], Math.PI / 2 - u * 0.5, h * 0.19, w * 0.06, (i + k) % 3 ? 'red' : undefined); } } });
      for (const q of [-1, 1]) { l.curl([q * w * 0.95, y - 0.02], q > 0 ? 0.6 : Math.PI - 0.6, 0.075, -q as 1 | -1, 0.014, 'leather'); l.stroke([[q * w * 0.9, y], [q * w * 0.9, y - 0.06]], 0.005).dot([q * w * 0.9, y - 0.07], 0.016, 'leather').dot([q * w * 0.9, y - 0.07], 0.007); }
    };
    // steps, pillars, railing
    l.fill([[-0.6, -0.05], [0.6, -0.05], [0.56, 0.0], [-0.56, 0.0]]).fill([[-0.53, 0], [0.53, 0], [0.5, 0.05], [-0.5, 0.05]]).beads([[-0.48, 0.025], [0.48, 0.025]], 0.032, 0.0085).line([[-0.55, -0.025], [0, -0.025], [0.55, -0.025]], 0.008, 'amber', 0.1);
    for (const x of [-0.44, -0.235, 0.235, 0.44]) {
      l.fill([[x - 0.024, 0.04], [x + 0.024, 0.04], [x + 0.02, 0.58], [x - 0.02, 0.58]]).fill([[x - 0.036, 0.04], [x + 0.036, 0.04], [x + 0.026, 0.09], [x - 0.026, 0.09]]).fill([[x - 0.022, 0.52], [x + 0.022, 0.52], [x + 0.045, 0.58], [x - 0.045, 0.58]]);
      for (let i = 0; i < 6; i++) l.drop([x, 0.115 + i * 0.068], Math.PI / 2, 0.05, 0.016, i % 2 ? 'red' : undefined);
    }
    for (const s of [-1, 1]) { const p: P2[] = [[s * 0.42, 0.05], [s * 0.255, 0.05], [s * 0.255, 0.2], [s * 0.42, 0.2]]; l.fill(p).lattice([[s * 0.41, 0.065], [s * 0.265, 0.065], [s * 0.265, 0.185], [s * 0.41, 0.185]], 0.024, 0.79, 0.6); }
    const arch = [...curve([[-0.22, 0.58, 1], [-0.215, 0.46], [-0.12, 0.5], [0, 0.555], [0.12, 0.5], [0.215, 0.46], [0.22, 0.58, 1]])];
    l.fill(arch).fill([[-0.48, 0.565], [0.48, 0.565], [0.48, 0.62], [-0.48, 0.62]]);
    for (let i = -7; i <= 7; i++) l.flower([i * 0.062, 0.593], 0.021, 8, 0, i % 2 ? 'orange' : 'red');
    roof(0.63, 0.6, 0.24, 0.24);
    l.fill([[-0.23, 0.84], [0.23, 0.84], [0.23, 0.97], [-0.23, 0.97]]).lattice([[-0.215, 0.865], [0.215, 0.865], [0.215, 0.95], [-0.215, 0.95]], 0.021, 0.79, 0.6);
    roof(0.96, 0.4, 0.22, 0.05);
    l.fill(curve([[-0.045, 1.16], [0, 1.15], [0.045, 1.16], [0.02, 1.21], [0.012, 1.26], [0, 1.35, 1], [-0.012, 1.26], [-0.02, 1.21]], true)).dot([0, 1.195], 0.011, 'amber');
  } },
  // three strips that repeat along x
  ground: { box: [0, -0.16, 1.2, 0.14], draw(l) {
    const P = 1.2;
    tiled(l, P, () => {
      for (let i = 0; i < 12; i++) { const x = i * 0.1 + craft(0, 0.05); for (let k = 0; k < 4; k++) { const a = Math.PI / 2 + (k - 1.5) * 0.35 + 0.1, r = (0.05 + 0.06 * Math.abs(Math.sin(i * 2.4 + k))) * 1.1; l.line(curve([[x, 0.0], [...polar([x, 0], a, r * 0.6)] as Pt, [...polar([x + 0.01, 0], a - 0.25, r)] as Pt]), 0.017, 'leather', 0.5); } }
    });
    l.fill([[-0.1, 0.025], [P + 0.1, 0.025], [P + 0.1, -0.2], [-0.1, -0.2]]);
    tiled(l, P, () => {
      for (let i = 0; i < 6; i++) { l.curl([i * 0.2 + 0.03, -0.065], i % 2 ? 0.35 : -0.35, 0.095, i % 2 ? -1 : 1, 0.0125, i % 2 ? 'orange' : undefined).drop([i * 0.2 + 0.15, -0.065], i % 2 ? 0.7 : -0.7, 0.06, 0.02).drop([i * 0.2 + 0.02, -0.065], Math.PI + (i % 2 ? -0.6 : 0.6), 0.04, 0.016); }
      for (let i = 0; i < 40; i++) l.dot([i * 0.03 + 0.015, -0.002], 0.0062).dot([i * 0.03 + 0.015, -0.135], 0.0062);
    });
  } },
  wave: { box: [0, -0.34, 0.84, 0.18], draw(l) {
    const P = 0.84;
    const top = (x0: number): Pt[] => [[x0, -0.03], [x0 + 0.1, -0.015], [x0 + 0.2, 0.06], [x0 + 0.29, 0.135], [x0 + 0.385, 0.145], [x0 + 0.435, 0.095], [x0 + 0.415, 0.045, 1], [x0 + 0.375, 0.075], [x0 + 0.33, 0.055], [x0 + 0.34, -0.005], [x0 + 0.42, -0.045]];
    const sea = curve([...top(-P / 2), ...top(0), ...top(P / 2), ...top(P), [P * 1.5, -0.03]], false, 8);
    const under = (d: number): P2[] => [...sea.map(([x, y]) => [x, y - d] as const), [P * 1.5, -0.5], [-P / 2, -0.5]];
    l.fill(under(0));
    l.within(under(0.03), () => l.fill(under(0.045), 'indigo'));
    for (let i = 0; i < 4; i++) l.stroke(sea.map(([x, y]) => [x, y * (1 - i * 0.22) - 0.082 - i * 0.056] as const), 0.02).line(sea.map(([x, y]) => [x, y * (1 - i * 0.22) - 0.108 - i * 0.056] as const), 0.008, undefined, 0.001);
    tiled(l, P, () => { for (const x of [0, P / 2]) { l.curl([x + 0.26, 0.055], 0.7, 0.105, -1, 0.0125); l.dot([x + 0.46, 0.12], 0.011, 'leather').dot([x + 0.475, 0.075], 0.008, 'leather').dot([x + 0.44, 0.155], 0.007, 'leather'); for (let k = 0; k < 4; k++) l.drop([x + 0.1 + k * 0.035, -0.032 + k * 0.016], 0.5 + k * 0.1, 0.03, 0.011); } });
  } },
  valance: { box: [0, -0.4, 0.8, 0.1], draw(l) { // hangs from y = 0
    const P = 0.8;
    const hem = (d: number): P2[] => { const o: P2[] = []; for (let k = -1; k < 5; k++) for (let i = 0; i < 16; i++) { const t = i / 16; o.push([(k + t) * 0.4, -0.12 - 0.11 * Math.sin(Math.PI * t) - 0.03 * Math.pow(Math.abs(2 * t - 1), 6) + d]); } return o; };
    const shape = (d: number): P2[] => [[-0.5, 0.2], ...hem(d), [2, 0.2]];
    for (const { p } of walk(hem(0), 0.0185)) l.line([[p[0], p[1] + 0.01], [p[0] + 0.002, p[1] - 0.03], [p[0], p[1] - 0.07]], 0.0105, 'leather', 0.25);
    l.fill(shape(0)).fill(shape(0.028), 'red').fill([[-0.1, 0.2], [2, 0.2], [2, -0.052], [-0.1, -0.052]]);
    l.beads(hem(0.013), 0.0235, 0.0058);
    tiled(l, P, () => {
      for (const x of [0, 0.4]) {
        l.dot([x + 0.2, -0.112], 0.062, 'leather').flower([x + 0.2, -0.112], 0.056, 12, 0, 'orange');
        for (const s of [-1, 1]) l.curl([x + 0.2 + s * 0.07, -0.095], s > 0 ? -0.2 : Math.PI + 0.2, 0.08, s as 1 | -1, 0.012, 'leather').drop([x + 0.2 + s * 0.065, -0.14], s > 0 ? -0.3 : Math.PI + 0.3, 0.06, 0.02, 'leather');
        l.fill(curve([[x - 0.03, -0.1], [x, -0.07], [x + 0.03, -0.1], [x + 0.02, -0.17], [x, -0.19], [x - 0.02, -0.17]], true)).drop([x, -0.1], -Math.PI / 2, 0.06, 0.02, 'amber');
        for (let i = -3; i <= 3; i++) l.line([[x + i * 0.005, -0.18], [x + i * 0.011, -0.27], [x + i * 0.014, -0.38 + Math.abs(i) * 0.01]], 0.0125, 'leather', 0.2);
      }
      for (let i = 0; i < 20; i++) l.drop([i * 0.04 + 0.02, -0.04], Math.PI / 2, 0.034, 0.017, i % 2 ? 'amber' : undefined);
    });
  } },
  mothWing: { box: [-0.02, -0.2, 0.3, 0.24], draw(l) {
    const s = curve([[0, 0.02, 1], [0.1, 0.13], [0.23, 0.215], [0.285, 0.2, 1], [0.255, 0.1], [0.19, 0.015], [0.22, -0.06], [0.17, -0.16], [0.09, -0.13], [0.03, -0.04], [0, -0.02, 1]], true);
    l.fill(s).edge(s, 0.009, 0.007, [0.03, 0.01]);
    l.flower([0.17, 0.1], 0.036, 9, 0, 'orange').flower([0.13, -0.07], 0.027, 8, 0, 'red');
    for (let i = 0; i < 5; i++) l.drop([0.04 + i * 0.006, 0.02 - i * 0.012], 0.75 - i * 0.34, 0.07, 0.016);
  } },
  mothBody: { box: [-0.06, -0.14, 0.06, 0.18], draw(l) {
    l.fill(curve([[0, 0.08], [0.024, 0.05], [0.026, 0.0], [0.015, -0.08], [0, -0.13, 1], [-0.015, -0.08], [-0.026, 0.0], [-0.024, 0.05]], true));
    for (const s of [-1, 1]) l.line(curve([[s * 0.006, 0.07], [s * 0.022, 0.125], [s * 0.054, 0.165]]), 0.0085, 'leather', 0.3);
    for (let i = 0; i < 4; i++) l.line([[-0.016, 0.0 - i * 0.024], [0, -0.005 - i * 0.024], [0.016, 0.0 - i * 0.024]], 0.0055);
  } },
};

// ---------------------------------------------------------------------------------------------
// GLSL. The cloth is the plane z = 0, the lamp hangs behind it at +z, the audience sits at -z.

const FIELDS = {
  res: 1,   // output w, h, aspect, time
  lamp: 1,  // x, y, distance to the cloth, brightness
  flame: 1, // half width, half height, light through the cloth (glow), hot spot
  m0: 1, m1: 1, m2: 1, // cloth to clip space (homogeneous)
  i0: 1, i1: 1, i2: 1, // and back
  eye: 1,   // camera, frame visible
  warm: 1,  // light in the middle, exposure
  edge: 1,  // light at the edges, bloom
  hall: 1,  // half width and height of the cloth, ripple, smoke
  fx: 1,    // grain, fade, pulse, vignette
  h0: 1, h1: 1, h2: 1, // hue
} as const;
type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const k of Object.keys(FIELDS) as Field[]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += FIELDS[k] * 4;
  UBLOCK += `  vec4 ${k};\n`;
}
UBLOCK += '} u;\n';

const COMMON = UBLOCK + /* glsl */ `
float sat(float x) { return clamp(x, 0.0, 1.0); }
float hash21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1, 0)), f.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), f.x), f.y);
}
`;

/** Floats per piece: four corners, their distance to the cloth, atlas rectangle, kind and sizes. */
const PIECE = 20;
const PIECE_IN = /* glsl */ `
layout(location = 0) in vec4 aC01;
layout(location = 1) in vec4 aC23;
layout(location = 2) in vec4 aZ;
layout(location = 3) in vec4 aUv;
layout(location = 4) in vec4 aKind; // 0 leather, 1 rod | atlas texels per unit, or half width | fade | width of the quad
const int CORNER[6] = int[6](0, 1, 2, 2, 1, 3);
out vec2 vTex;
out float vZ;
flat out vec4 vKind;
`;

// Straight onto the cloth: the shadow of a point, projected from the lamp.
const CRISP_VS = COMMON + PIECE_IN + /* glsl */ `
void main() {
  int c = CORNER[gl_VertexID];
  vec2 p = c == 0 ? aC01.xy : c == 1 ? aC01.zw : c == 2 ? aC23.xy : aC23.zw;
  vZ = aZ[c];
  vTex = vec2((c & 1) == 0 ? aUv.x : aUv.z, c < 2 ? aUv.y : aUv.w);
  vKind = aKind;
  float D = u.lamp.z;
  vec3 h = vec3(p * D - u.lamp.xy * vZ, D - vZ);
  gl_Position = vec4(dot(u.m0.xyz, h), dot(u.m1.xyz, h) * FLIP_Y, 0.0, dot(u.m2.xyz, h));
}
`;
const CRISP_FS = 'out vec4 fragColor;\n' + COMMON + /* glsl */ `
uniform sampler2D atlasT;
in vec2 vTex;
in float vZ;
flat in vec4 vKind;
void main() {
  vec2 pen = u.flame.xy * max(vZ, 0.0) / u.lamp.z; // the flame seen through a point of the puppet
  if (vKind.x > 0.5) {
    float d = abs(vTex.y) * vKind.w, r = pen.x + 0.0012, w = vKind.y;
    float a = 0.5 * (clamp((w - d) / r, -1.0, 1.0) + clamp((w + d) / r, -1.0, 1.0));
    fragColor = vec4(vec3(0.02, 0.01, 0.006) * a, a) * vKind.z;
    return;
  }
  vec2 size = vec2(textureSize(atlasT, 0)), t = vTex * size;
  vec2 dx = dFdx(t), dy = dFdy(t);
  float foot = 0.5 * log2(max(dot(dx, dx), dot(dy, dy)) + 1e-6);
  vec2 r = pen * vKind.y;
  if (r.y < 0.6) { fragColor = textureLod(atlasT, vTex, max(foot, 0.0)) * vKind.z; return; }
  float lod = clamp(max(foot, log2(0.75 * (r.x + r.y) * 0.5 + 1.0)), 0.0, 4.5);
  vec2 q = r / size * 0.62;
  fragColor = (textureLod(atlasT, vTex + q * vec2(0.38, 0.92), lod) + textureLod(atlasT, vTex + q * vec2(-0.92, 0.38), lod)
             + textureLod(atlasT, vTex + q * vec2(-0.38, -0.92), lod) + textureLod(atlasT, vTex + q * vec2(0.92, -0.38), lod)) * 0.25 * vKind.z;
}
`;

// A puppet near the lamp is put together flat first (corners are in clip space already) ...
const CELL_VS = PIECE_IN + /* glsl */ `
void main() {
  int c = CORNER[gl_VertexID];
  vec2 p = c == 0 ? aC01.xy : c == 1 ? aC01.zw : c == 2 ? aC23.xy : aC23.zw;
  vZ = 0.0;
  vTex = vec2((c & 1) == 0 ? aUv.x : aUv.z, c < 2 ? aUv.y : aUv.w);
  vKind = aKind;
  gl_Position = vec4(p.x, p.y * FLIP_Y, 0.0, 1.0);
}
`;
const CELL_FS = /* glsl */ `
uniform sampler2D atlasT;
in vec2 vTex;
in float vZ;
flat in vec4 vKind;
out vec4 fragColor;
void main() { fragColor = texture(atlasT, vTex) * vKind.z; }
`;
// ... and then projected as a whole, blurred with the shape of the flame.
const SOFT_FS = 'out vec4 fragColor;\n' + COMMON + /* glsl */ `
uniform sampler2D cellT;
in vec2 vTex;
in float vZ;
flat in vec4 vKind; // cell u0, v0 (unused) | cell texture per unit x, y
void main() {
  vec2 r = u.flame.xy * vZ / u.lamp.z * vKind.zw;
  float lod = clamp(log2(0.5 * (r.x + r.y) * 0.5 * float(textureSize(cellT, 0).x) + 1.0), 0.0, 5.0);
  vec3 c = vec3(0.0);
  for (int i = 0; i < 14; i++) {
    float a = float(i) * 2.39996, q = sqrt((float(i) + 0.5) / 14.0);
    c += textureLod(cellT, vTex + vec2(cos(a), sin(a)) * q * r, lod).rgb;
  }
  fragColor = vec4(c / 14.0, 1.0);
}
`;

// What never changes about the cloth: its folds. rg = slope, b = light, a = stains.
const FOLDS_FS = FS_IO + COMMON + /* glsl */ `
float folds(vec2 p) {
  float h = 0.0;
  for (int i = 0; i < 26; i++) {
    float k = float(i);
    vec2 a = vec2(hash21(vec2(k, 1.7)) * 2.0 - 1.0, hash21(vec2(k, 4.1)) * 2.0 - 1.0);
    // most folds run in from an edge, where the cloth is tied
    if (i < 18) { if (i % 2 == 0) a.y = sign(a.y) * 1.02; else a.x = sign(a.x) * 1.02; }
    vec2 e = a * 0.55 + (vec2(hash21(vec2(k, 7.3)), hash21(vec2(k, 9.9))) - 0.5) * 0.7;
    a *= u.hall.xy; e *= u.hall.xy;
    vec2 d = e - a;
    float t = dot(p - a, d) / dot(d, d), l = length(d);
    vec2 n = vec2(-d.y, d.x) / l;
    float s = dot(p - a, n) + 0.05 * (vnoise(vec2(t * 3.0, k)) - 0.5) + 0.012 * (vnoise(vec2(t * 14.0, k)) - 0.5);
    float w = mix(0.012, 0.05, hash21(vec2(k, 2.2))) * (0.6 + t);
    h += mix(0.4, 1.0, hash21(vec2(k, 5.5))) * w * exp(-s * s / (w * w)) * smoothstep(-0.02, 0.06, t) * smoothstep(1.0, 0.25, t);
  }
  h += 0.030 * vnoise(p * 2.3 + 3.0) + 0.012 * vnoise(p * 5.1) + 0.004 * vnoise(p * 13.0);
  return h;
}
void main() {
  vec2 p = (vUv * 2.0 - 1.0) * vec2(1.0, -1.0) * u.hall.xy;
  float e = 0.006, h = folds(p);
  vec2 g = vec2(folds(p + vec2(e, 0.0)) - h, folds(p + vec2(0.0, e)) - h) / e;
  float stain = vnoise(p * 1.7 + 9.0) * 0.6 + vnoise(p * 4.3) * 0.4;
  float ring = smoothstep(0.018, 0.0, abs(length((p - u.hall.xy * vec2(-0.62, 0.55)) * vec2(1.0, 1.25) + 0.05 * vnoise(p * 7.0)) - 0.24));
  fragColor = vec4(g, 1.0 + dot(g, vec2(0.5, 0.42)) - 0.9 * max(h - 0.03, 0.0), stain - 0.35 * ring);
}
`;

const CLOTH_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D crispT;
uniform sampler2D softT;
uniform sampler2D foldT;
uniform sampler2D weaveT;

vec3 wood(vec2 p, vec2 lit) { // the frame, lit by what comes through the cloth
  vec2 d = abs(p) - u.hall.xy;
  bool side = d.x > d.y;
  float across = (side ? d.x : d.y), along = side ? p.y : p.x;
  vec2 g = side ? vec2(p.x * 9.0, p.y * 0.8) : vec2(p.y * 9.0 + 7.0, p.x * 0.8);
  float grain = vnoise(g * vec2(5.0, 2.0)) * 0.5 + vnoise(g * vec2(16.0, 5.0)) * 0.35;
  float t = (across - 0.085) / 0.2;
  // a round moulding, a groove with beads, a flat board
  float hgt = t < 0.3 ? sqrt(max(0.0, 1.0 - pow(t / 0.15 - 1.0, 2.0))) : 0.0;
  float slope = t < 0.3 ? -(t / 0.15 - 1.0) : 0.0;
  float k = fract(along * 9.0) - 0.5, v = (t - 0.5) * 2.2;
  float bead = max(0.0, 1.0 - (k * k * 4.6 + v * v * 12.0));
  slope += bead > 0.0 ? -v * 2.6 * step(0.36, t) * step(t, 0.64) : 0.0;
  float body = step(0.0, t) * smoothstep(1.45, 1.4, t);
  float inner = exp(-max(across, 0.0) * 3.4);
  float e = (0.16 + 0.9 * max(0.0, -slope * 0.0 + (t < 0.3 ? (1.0 - t / 0.3) : 0.0)) + 0.5 * bead * (0.5 - v)) * inner;
  return vec3(0.34, 0.15, 0.06) * (0.35 + 0.9 * grain) * e * body * lit.x;
}

void main() {
  vec2 ndc = vec2(vUv.x * 2.0 - 1.0, 1.0 - vUv.y * 2.0);
  vec3 h = vec3(dot(u.i0.xyz, vec3(ndc, 1.0)), dot(u.i1.xyz, vec3(ndc, 1.0)), dot(u.i2.xyz, vec3(ndc, 1.0)));
  vec2 p = h.xy / h.z;
  vec2 fwP = fwidth(p);
  float px = max(fwP.x, fwP.y), time = u.res.w;
  vec2 rim = abs(p) - u.hall.xy;
  float outside = max(rim.x, rim.y);

  vec4 f = texture(foldT, vec2(0.5, 0.5) + vec2(0.5, -0.5) * p / u.hall.xy);
  // the cloth breathes, and a hit runs through it
  vec2 push = f.xy * 0.004 + u.hall.z * 0.006 * vec2(sin(p.y * 7.0 - time * 9.0), cos(p.x * 6.0 - time * 8.0));
  vec3 T = textureLod(crispT, vUv + push * vec2(1.0, -1.0), 0.0).rgb * textureLod(softT, vUv + push, 0.0).rgb;

  // light from the flame
  vec3 L = vec3(p, 0.0) - u.lamp.xyz * vec3(1.0, 1.0, 1.0);
  float r2 = dot(L, L), D = u.lamp.z;
  float fall = pow(D * D / r2, 2.1);
  vec3 V = normalize(vec3(p, 0.0) - u.eye.xyz);
  float c = 1.0 - dot(V, normalize(-L));       // 0 where the eye looks straight into the flame
  float glow = exp(-c * 26.0) * 0.9 + exp(-c * 150.0) * 1.3;
  vec2 hp = p - (u.eye.xy + (u.lamp.xy - u.eye.xy) * (-u.eye.z / (u.lamp.z - u.eye.z)));
  vec2 fl = hp / (u.flame.xy * vec2(0.62, 0.72));
  fl.x *= 1.0 + 0.5 * smoothstep(-0.4, 1.4, fl.y); // the flame itself, pointed at the top
  float hot = exp(-dot(fl, fl) * 0.9) * 6.0 + exp(-dot(hp, hp) * 190.0) * 2.4;
  // threads draw the light out into a cross
  float star = exp(-abs(hp.x) * 46.0) / (1.0 + 90.0 * hp.y * hp.y) + exp(-abs(hp.y) * 46.0) / (1.0 + 90.0 * hp.x * hp.x);

  // the weave: threads, then slubs; it fades when it is smaller than a pixel
  vec4 w = texture(weaveT, p * 4.2), w2 = texture(weaveT, p * 0.83 + 0.31);
  float thread = mix(1.0, 0.62 + 0.76 * w.r, smoothstep(0.004, 0.0009, px)) * (0.86 + 0.28 * w2.g);
  float light = f.b * (0.9 + 0.2 * f.a);
  // a seam down the cloth, sewn by hand
  float sx = p.x - u.hall.x * 0.46 - 0.006 * sin(p.y * 5.0), st = fract(p.y * 17.0) - 0.5;
  light *= 1.0 - 0.34 * smoothstep(0.009, 0.005, abs(sx)) + 0.16 * smoothstep(0.004, 0.0, abs(sx + 0.013));
  light *= 1.0 - 0.45 * smoothstep(0.0032 + px, 0.0032, abs(sx - st * 0.02)) * smoothstep(0.34, 0.28, abs(st));

  // smoke rises from the lamp, its shadow drifts over the cloth
  vec2 sp = (p - u.lamp.xy) * vec2(1.5, 0.8);
  float sm = vnoise(sp * 2.2 + vec2(0.4 * sin(time * 0.21), -time * 0.34) + 1.5 * vnoise(sp * 1.6 - vec2(0.0, time * 0.22)));
  float smoke = 1.0 - u.hall.w * smoothstep(0.42, 0.95, sm) * smoothstep(-0.5, 0.6, p.y - u.lamp.y + 0.2);

  vec3 tint = mix(u.warm.rgb, u.edge.rgb, smoothstep(0.1, 1.25, sqrt(dot(p - u.lamp.xy, p - u.lamp.xy)) / max(1.0, 0.62 * u.hall.x)));
  vec3 col = tint * fall * (0.50 + 0.8 * glow * u.flame.z) * light * thread * smoke;
  col += mix(u.warm.rgb, vec3(1.0, 0.62, 0.27), 0.6) * (hot * u.flame.w * (0.7 + 0.5 * w.r) + star * 0.42 * u.flame.z) * smoke * mix(light, 1.0, 0.5);
  col *= T * u.lamp.w;
  // leather is never quite black: the room reflects a little, and the cloth scatters
  col += tint * fall * 0.006 * light;

  if (outside > -0.05) {
    // hem, cords and frame
    float hem = smoothstep(-0.034, -0.028, outside);
    col *= 1.0 - 0.6 * hem;
    float along = rim.x > rim.y ? p.y : p.x, k = abs(fract(along * 5.0) - 0.5);
    float cord = smoothstep(0.009 + px, 0.009, abs(outside - 0.005 - k * 0.2) * 0.75) * step(0.0, outside) * step(outside, 0.1);
    vec3 spill = mix(tint, u.warm.rgb, 0.5) * u.lamp.w * (0.35 + 0.65 * fall);
    vec3 dark = spill * 0.010 * exp(-max(outside, 0.0) * 2.0);
    vec3 frame = dark + spill * cord * vec3(0.075, 0.05, 0.028) + spill * wood(p, vec2(1.0)) * 1.1;
    col = mix(col, frame, smoothstep(0.0, px * 1.5, outside));
  }
  if (u.eye.w > 0.01) {
    // the people in front: heads and shoulders, out of focus
    vec3 dir = vec3(p, 0.0) - u.eye.xyz;
    vec2 q = u.eye.xy + dir.xy * ((-1.1 - u.eye.z) / dir.z);
    float d = 1.0;
    for (int i = 0; i < 7; i++) {
      float k = float(i), r1 = hash21(vec2(k, 3.0)), r3 = hash21(vec2(k, 8.0));
      float mid = 1.0 - abs(k - 3.0) / 3.0; // the middle seats are lower
      vec2 c = vec2((k - 3.0) * 0.52 + (r1 - 0.5) * 0.16 + 0.006 * sin(time * 0.7 + k * 2.0), -u.hall.y * 0.74 - 0.1 * mid + 0.07 * r3 + 0.004 * sin(time * 0.9 + k));
      vec2 e = q - c;
      float s = length(e * vec2(1.18, 0.94)) - 0.105;
      s = min(s, length(max(abs(e - vec2(0.0, -0.14)) - vec2(0.018, 0.08), 0.0)) - 0.026); // neck
      s = min(s, length(max(abs(e - vec2(0.0, -0.42)) - vec2(0.12, 0.12), 0.0)) - 0.11);
      if (r3 > 0.45) s = min(s, length((e - vec2(0.05 * (r1 - 0.5), 0.115)) * vec2(1.0, 1.15)) - 0.05); // a bun
      d = min(d, s);
    }
    float a = smoothstep(0.011, -0.011, d) * u.eye.w;
    col = mix(col, mix(tint, u.warm.rgb, 0.5) * u.lamp.w * (0.003 + 0.022 * smoothstep(-0.016, 0.004, d) * smoothstep(-0.86, -0.6, q.y / u.hall.y)), a);
  }
  fragColor = vec4(max(col, 0.0), 1.0);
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
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb * 0.5 + c / 12.0 * 0.8, 1.0);
}
`;

const FINAL_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), min(1.0 / u.res.z, 1.8) * 1.0);
  float r2 = dot(q, q);
  vec3 c = textureLod(sceneT, vUv, 0.0).rgb;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.edge.w;
  c *= u.warm.w * (1.0 - u.fx.w * smoothstep(0.1, 1.1, r2));
  c = max(vec3(dot(u.h0.xyz, c), dot(u.h1.xyz, c), dot(u.h2.xyz, c)), 0.0);
  c = film(c * u.fx.y);
  vec2 g = vUv * u.res.xy + fract(u.res.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.x * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Joints, springs and ribbons

/** (x, y) -> (a x + c y + e, b x + d y + f) */
type M = readonly [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];
/** Moves to (x, y), turns and scales, within m. */
function joint(m: M, x: number, y: number, a = 0, sx = 1, sy = sx): M {
  const c = Math.cos(a), s = Math.sin(a);
  return [(m[0] * c + m[2] * s) * sx, (m[1] * c + m[3] * s) * sx, (m[2] * c - m[0] * s) * sy, (m[3] * c - m[1] * s) * sy,
    m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
const put = (m: M, x: number, y: number): P2 => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** A value that swings to its target. */
class Spring {
  v = 0;
  constructor(public x = 0, private readonly speed = 12, private readonly damp = 0.6) {}
  to(target: number, dt: number) {
    for (let n = Math.ceil(dt / 0.012), h = dt / n; n > 0; n--) {
      this.v += ((target - this.x) * this.speed * this.speed - this.v * 2 * this.damp * this.speed) * h;
      this.x += this.v * h;
    }
    return this.x;
  }
}

/** Two bones from `a` to `b`; returns their angles, for parts that hang down at 0. */
function reach(a: P2, b: P2, l0: number, l1: number, bend: 1 | -1): [number, number] {
  const dx = b[0] - a[0], dy = b[1] - a[1], d = clamp(Math.hypot(dx, dy), Math.abs(l0 - l1) + 0.01, l0 + l1 - 0.004);
  const base = Math.atan2(dy, dx) + Math.PI / 2;
  const k = Math.acos(clamp((l0 * l0 + d * d - l1 * l1) / (2 * l0 * d), -1, 1));
  const e = Math.acos(clamp((l0 * l0 + l1 * l1 - d * d) / (2 * l0 * l1), -1, 1));
  return [base + bend * k, -bend * (Math.PI - e)];
}

/** A strip of leather that hangs and flies (Verlet). */
class Ribbon {
  readonly p: [number, number][];
  private readonly q: [number, number][];
  constructor(n: number, readonly link: number, private readonly gravity = 1.6, private readonly air = 2.2) {
    this.p = Array.from({ length: n }, (_, i) => [0, -i * link]);
    this.q = this.p.map(a => [a[0], a[1]]);
  }
  step(at: P2, dt: number, windX: number, windY: number, phase = 0) {
    const { p, q, link } = this, h = Math.min(dt, 1 / 30), keep = Math.exp(-this.air * h);
    if (Math.hypot(p[0][0] - at[0], p[0][1] - at[1]) > 0.8) { // it jumped with its puppet
      const dx = at[0] - p[0][0], dy = at[1] - p[0][1];
      for (const a of [...p, ...q]) { a[0] += dx; a[1] += dy; }
    }
    for (let i = 1; i < p.length; i++) {
      const t = i / p.length, vx = (p[i][0] - q[i][0]) * keep, vy = (p[i][1] - q[i][1]) * keep;
      q[i][0] = p[i][0]; q[i][1] = p[i][1];
      // a wave runs down the cloth
      const w = Math.sin(i * 0.75 - phase) * t;
      p[i][0] += vx + (windX * t + w * 2.4) * h * h; p[i][1] += vy + (windY * t - this.gravity + w * 3.4) * h * h;
    }
    p[0][0] = at[0]; p[0][1] = at[1];
    for (let k = 0; k < 6; k++) for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, d = (l - link) / l, w = i === 1 ? 0 : 0.5;
      a[0] += dx * d * w; a[1] += dy * d * w; b[0] -= dx * d * (1 - w); b[1] -= dy * d * (1 - w);
    }
  }
}

/** Smooth noise over time, -1..1. */
function wander(t: number, seed: number): number {
  return (Math.sin(t * 1.0 + seed * 1.7) + Math.sin(t * 0.618 + seed * 4.1) * 0.8 + Math.sin(t * 1.83 + seed * 2.9) * 0.5) / 2.3;
}

/** What the music does, as the puppets feel it. */
interface Music {
  now: number; dt: number;
  beat: number;    // seconds
  phase: number;   // 0..1 since the last beat
  count: number;   // beats heard
  hit: number;     // strength of a beat in this frame, or 0
  bar: boolean;    // this beat starts a bar
  pulse: number; kick: number; snare: number; hat: number; bass: number; energy: number;
  snareHit: number;
  melody: number;  // 0..1, how high the tune is
  strum: number;   // 0..1, the middle of the spectrum
  bright: number;
  speed: number;
}

/** Collects the pieces of one puppet, in its own plane. */
interface Draw {
  part(name: string, m: M): void;
  /** A strip along points; `u` runs through the repeating part `name`. */
  strip(name: string, pts: readonly P2[], width: (t: number) => number, period: number): void;
  /** A control rod from a point of the puppet; `to` is the hand below, relative to it. */
  rod(from: P2, to: P2, w?: number): void;
}

// ---------------------------------------------------------------------------------------------
// The company. Every puppet stands on y = 0 of its own plane.

interface Puppet { draw(d: Draw, m: Music, dt: number): void; width: number; height: number }

function dancer(): Puppet {
  // upper arm, forearm, hand (right, left), thigh, shin (right, left), lean, head
  const POSES: readonly (readonly number[])[] = [
    [1.35, 1.45, 0.5, 0.65, 0.75, 0.6, 0.34, -0.62, 0.16, -0.3, 0.05, -0.04],
    [2.1, 0.75, 0.7, 1.15, -0.75, 0.3, 0.62, -1.15, 0.12, -0.18, -0.08, 0.08],
    [0.75, 1.75, 0.6, 1.75, 1.1, 0.7, 0.14, -0.22, 0.58, -1.05, 0.1, 0.02],
    [1.6, -1.15, 0.3, 1.6, 1.35, 0.8, 0.5, -0.95, 0.5, -0.95, 0.0, 0.0],
    [2.5, 0.45, 0.8, 2.3, 0.6, 0.7, 0.28, -0.5, 0.28, -0.5, -0.05, 0.12],
    [1.0, 0.85, 0.4, 2.35, 0.7, 0.8, 0.95, -1.6, 0.06, -0.1, 0.12, -0.06],
    [1.75, 1.25, 0.9, 0.5, 1.6, 0.5, 0.08, -0.14, 0.9, -1.55, -0.12, 0.06],
    [1.25, 0.25, 0.6, 1.25, 0.25, 0.6, 0.42, -0.8, 0.42, -0.8, 0.0, 0.0],
  ];
  const REST = [0.28, 0.5, 0.4, 0.34, 0.6, 0.4, 0.1, -0.18, 0.1, -0.18, 0.04, -0.1];
  const s = REST.map((v, i) => new Spring(v, i < 3 || (i > 2 && i < 6) ? 10.5 : 11.5, 0.58));
  const panel = new Spring(0, 7, 0.22), sway = new Spring(0, 6, 0.5), arms = new Spring(0, 7, 0.75);
  const sashes = [new Ribbon(15, 0.062, 1.5, 1.6), new Ribbon(15, 0.062, 1.5, 1.6)];
  let pose = 0, last = -1, since = 0;
  return {
    width: 1.0, height: 1.5,
    draw(d, m, dt) {
      since += dt;
      if ((m.hit > 0.18 && (m.energy > 0.45 || m.count % 2 === 0)) || (m.energy > 0.05 && since > 2.6)) {
        last = pose; since = 0;
        while (pose === last) pose = Math.floor(Math.random() * POSES.length);
      }
      const calm = clamp(1 - m.energy * 6), t = POSES[pose];
      const a = s.map((q, i) => q.to(lerp(t[i], REST[i], calm) + 0.07 * wander(m.now * 1.1, i * 3.3), dt));
      const lift = arms.to((m.melody - 0.35) * 1.25 * (1 - calm), dt), tremble = m.hat * 0.22 * Math.sin(m.now * 47);
      const sw = sway.to(0.1 * Math.sin((m.count + m.phase) * Math.PI) * (1 - calm), dt);
      // the lower foot stands on the ground
      const foot = (q: number, w: number) => 0.345 * Math.cos(q) + 0.425 * Math.cos(q + w);
      const hip = Math.max(foot(a[6], a[7]), foot(a[8], a[9])) - 0.022 * m.pulse;
      const root = joint(ID, sw * 0.4, hip, a[10] * 0.5 + sw * 0.3);
      for (const [q, i] of [[1, 6], [-1, 8]] as const) {
        const th = joint(root, q * 0.052, -0.035, q * a[i], q, 1);
        d.part('dThigh', th);
        d.part('dShin', joint(th, 0, -0.345, a[i + 1]));
      }
      d.part('dPanel', joint(root, 0, -0.045, panel.to(-sw * 2.2 - a[10], dt)));
      const body = joint(root, 0, 0, a[10] * 0.6 + sw * 0.25);
      const hands: P2[] = [];
      for (const [q, i] of [[1, 0], [-1, 3]] as const) {
        const up = joint(body, q * 0.118, 0.378, q * (a[i] + lift * (1 - a[i] / 3.4)), q, 1);
        d.part('dUpper', up);
        const fore = joint(up, 0, -0.258, a[i + 1] + lift * 0.3);
        d.part('dFore', fore);
        const hand = joint(fore, 0, -0.245, a[i + 2] * 0.6 + tremble * (q > 0 ? 1 : -0.8) + 0.2 * Math.sin(m.now * 1.7 + q));
        d.part('dHand', hand);
        const wrist = put(hand, 0, -0.03);
        hands.push(wrist);
        d.rod(wrist, [q * 0.22, -1.5]);
      }
      d.part('dBody', body);
      d.part('dHead', joint(body, 0.004, 0.455, a[11] - a[10] * 0.5 + 0.05 * Math.sin((m.count + m.phase) * Math.PI) * (1 - calm)));
      d.rod(put(body, 0, 0.0), [0.05, -1.9], 0.0085);
      sashes.forEach((r, i) => {
        const q = i ? -1 : 1, at = put(body, q * 0.09, 0.07);
        const wind = 1.2 * wander(m.now * 1.4, i * 9) + q * (0.35 + 2.6 * m.pulse);
        r.step(at, dt, wind, 2.2 * m.pulse + 0.9 * m.hat, m.now * 5.2 + i * 2);
        d.strip('sash', r.p, v => 0.8 - 0.1 * v, 0.4);
        const n = r.p.length, e = r.p[n - 1], f = r.p[n - 2];
        d.part('tassel', joint(ID, e[0], e[1], Math.atan2(e[1] - f[1], e[0] - f[0]) + m.hat * 0.35 * Math.sin(m.now * 41 + i), 0.8));
      });
      void hands;
    },
  };
}

function hare(): Puppet {
  const raise = [1, 1], earA = new Spring(0.1, 9, 0.2), earB = new Spring(-0.2, 8, 0.2), nod = new Spring(0, 13, 0.45), skin = new Spring(0, 30, 0.25);
  let side = 0;
  return {
    width: 1.15, height: 1.05,
    draw(d, m, dt) {
      if (m.hit > 0.05) { side ^= 1; raise[side] = -m.hit; nod.v -= 2.4 * m.hit; earA.v += 5 * m.hit; earB.v += 6 * m.hit; skin.v -= 2.2 * m.hit; }
      const wake = clamp(m.energy * 5), ready = lerp(0.25, 1, wake);
      for (const i of [0, 1]) raise[i] = raise[i] < 0 ? Math.min(0.02, raise[i] + dt * 14) : raise[i] + (ready - raise[i]) * (1 - Math.exp(-dt / (0.28 * m.beat + 0.03)));
      const n = nod.to(0.02 * Math.sin(m.now), dt);
      const root = joint(ID, -0.2, 0.19, 0.02 * wander(m.now, 3) - 0.03 * n);
      d.part('hBody', root);
      const drum = joint(ID, 0.36, 0.235, 0, 1 - skin.to(0, dt) * 0.25, 1 + skin.x * 0.4);
      d.part('hDrum', drum);
      const arm = (i: number, x: number) => {
        const sh = put(root, x, 0.36), k = Math.max(0, raise[i]), e = k * k * (3 - 2 * k);
        const tip: P2 = [lerp(0.28 + i * 0.16, 0.1 + i * 0.1, e), lerp(0.475, 1.06, e)];
        const [a, b] = reach(sh, tip, 0.205, 0.47, -1);
        const up = joint(ID, sh[0], sh[1], a);
        d.part('hUpper', up);
        d.part('hFore', joint(up, 0, -0.205, b));
        if (i) d.rod(put(joint(up, 0, -0.205, b), 0, -0.2), [0.2, -1.5]);
      };
      arm(0, 0.02);
      arm(1, 0.075);
      const head = joint(root, 0.03, 0.45, n - 0.04);
      for (const [q, x, r] of [[earA, -0.05, 0.22], [earB, 0.0, -0.06]] as const) d.part('hEar', joint(head, x, 0.17, q.to(r + 0.06 * wander(m.now * 0.8, x * 90), dt)));
      d.part('hHead', head);
      d.rod(put(root, -0.02, 0.1), [0.0, -1.6], 0.008);
    },
  };
}

function fox(): Puppet {
  const tail = new Spring(0, 4, 0.25), nod = new Spring(0, 9, 0.4), fret = new Spring(0.4, 13, 0.75), pluck = new Spring(0, 24, 0.5);
  let way = 1, wait = 0;
  return {
    width: 1.1, height: 1.15,
    draw(d, m, dt) {
      wait -= dt;
      if (m.strum > 0.3 && wait < 0) { way = -way; wait = clamp(m.beat / 2, 0.16, 0.4); }
      if (m.hit > 0.1) { nod.v += 1.1 * m.hit; tail.v += 2.2 * m.hit; }
      const root = joint(ID, 0, 0.35, 0.02 * wander(m.now * 0.7, 8));
      d.part('fTail', joint(root, -0.17, -0.1, tail.to(0.12 * Math.sin(m.now * 0.9), dt) - 0.1));
      d.part('fBody', root);
      const lute = joint(root, 0.0, 0.17, 0.46 + nod.x * 0.25 + 0.02 * Math.sin(m.now * 1.3));
      d.part('fLute', lute);
      const arm = (sx: number, to: P2, bend: 1 | -1) => {
        const sh = put(root, sx, 0.33), [a, b] = reach(sh, to, 0.2, 0.235, bend), up = joint(ID, sh[0], sh[1], a);
        d.part('fUpper', up);
        d.part('fFore', joint(up, 0, -0.2, b));
      };
      const pl = put(lute, -0.02, pluck.to(way * 0.07 * clamp(m.strum * 1.6), dt));
      arm(-0.06, pl, -1);
      const fr = put(lute, fret.to(0.47 - 0.2 * m.melody, dt), -0.03);
      arm(0.07, fr, 1);
      d.part('fHead', joint(root, 0.015, 0.42, nod.to(0.06 * Math.sin(m.now * 0.8), dt) * 0.5 + 0.08 * (m.melody - 0.4)));
      d.rod(put(root, 0.02, 0.2), [0.04, -1.7], 0.008);
      d.rod(pl, [-0.18, -1.5]);
    },
  };
}

function crane(): Puppet {
  let flap = 0;
  return {
    width: 1.3, height: 0.9,
    draw(d, m, dt) {
      flap += dt * (2.6 + 4.6 * m.energy + 2.5 * m.pulse) * m.speed;
      const root = joint(ID, 0, 0.45 + 0.035 * Math.sin(flap + 2.2), 0.1 + 0.05 * Math.sin(flap * 0.5));
      const wing = (o: number, x: number, k: number) => {
        const up = Math.sin(flap + o), tip = Math.sin(flap + o - 0.9);
        const w = joint(root, x, 0.045, 0.18 - 0.12 * up, k, k * (0.3 + 0.75 * up));
        d.part('cWing', w);
        d.part('cTip', joint(w, 0.035, 0.35, -0.15 - 0.4 * tip, 1, 1));
      };
      wing(-0.35, 0.09, 0.88);
      d.part('cBody', root);
      wing(0, 0.0, 1);
      d.rod(put(root, 0.02, 0), [0.03, -1.9], 0.007);
    },
  };
}

function elephant(): Puppet {
  const ear = new Spring(0, 7, 0.25), nod = new Spring(0, 7, 0.4), gong = new Spring(0, 6.5, 0.09);
  let swing = 1, walk = 0;
  return {
    width: 1.95, height: 1.1,
    draw(d, m, dt) {
      walk += dt * (0.6 + 2.2 * m.energy) * m.speed;
      if (m.hit > 0.15 && m.bar) { swing = -0.5; gong.v += 2.6 * m.hit; nod.v += 1.1; }
      if (m.hit > 0.1) ear.v += 2.6 * m.hit;
      swing = swing < 0 ? Math.min(0.01, swing + dt * 8) : swing + (1 - swing) * (1 - Math.exp(-dt / (m.beat * 1.1)));
      const root = joint(ID, -0.42, 0.5 + 0.008 * Math.sin(walk * 2), 0.012 * Math.sin(walk));
      [-0.4, 0.18].forEach((x, i) => d.part('eLeg', joint(root, x, -0.14, 0.14 * Math.sin(walk + i * 2.6), 0.96)));
      d.part('eBody', root);
      [-0.28, 0.28].forEach((x, i) => d.part('eLeg', joint(root, x, -0.14, 0.14 * Math.sin(walk + 1.6 + i * 2.6))));
      const head = joint(root, 0.39, 0.1, nod.to(0.05 * Math.sin(walk * 0.7), dt));
      // the trunk: raised, then down on the gong
      const e = Math.max(0, swing), pts: P2[] = [put(head, 0.2, -0.05)];
      let a = lerp(-0.75, -0.95, e);
      for (let i = 1; i < 15; i++) { const t = i / 14; a += lerp(0.075, 0.2, e) * (0.4 + 1.2 * t); const q = pts[i - 1]; pts.push([q[0] + Math.cos(a) * 0.036, q[1] + Math.sin(a) * 0.036]); }
      d.part('eBeater', joint(ID, pts[14][0], pts[14][1], a - lerp(0.35, 0.1, e), 0.8));
      d.strip('eTrunk', pts, () => 1, -1);
      d.part('eHead', head);
      d.part('eEar', joint(head, -0.03, 0.07, ear.to(0.06 * Math.sin(walk * 1.3), dt) * 0.5, 1 - 0.12 * Math.abs(ear.x)));
      const fr = joint(ID, 0.62, 0.5);
      d.part('eFrame', fr);
      d.part('eGong', joint(fr, 0, 0.36, gong.to(0, dt) * 0.35));
      d.rod(put(root, -0.1, 0.1), [0, -1.7], 0.009);
    },
  };
}

function dragon(): Puppet {
  const jaw = new Spring(0.1, 17, 0.42), look = new Spring(0, 5, 0.5), whisk = [new Ribbon(12, 0.045, 0.5, 2.5), new Ribbon(11, 0.042, 0.5, 2.5)];
  let swim = 0, bite = 0;
  const N = 46, LEN = 3.1;
  return {
    width: 2.4, height: 1.1,
    draw(d, m, dt) {
      swim += dt * (0.7 + 1.9 * m.energy + 1.6 * m.pulse) * m.speed;
      if (m.snareHit > 0) bite = Math.min(1, 0.55 + 0.45 * m.snareHit);
      bite *= Math.exp(-dt / 0.11);
      const open = jaw.to(0.1 + 0.75 * bite + 0.12 * m.bass, dt);
      const hx = 0.78 + 0.07 * Math.sin(swim * 0.6), hy = 0.62 + 0.07 * Math.sin(swim * 0.9);
      const aim = look.to(0.12 * Math.sin(swim * 0.5) + 0.1 * m.bass, dt);
      // the spine meanders: its direction swings, so its length stays the same
      const pts: P2[] = [[hx, hy]];
      const dir = (t: number) => Math.PI + 0.06 + (0.3 + 0.8 * Math.min(1, t * 3)) * Math.sin(t * 8.4 - swim + 0.9) * (1 - 0.25 * t);
      for (let i = 1; i <= N; i++) { const a = dir((i - 0.5) / N), q = pts[i - 1]; pts.push([q[0] + Math.cos(a) * (LEN / N), q[1] + Math.sin(a) * (LEN / N)]); }
      const thick = (t: number) => (0.66 + 0.42 * Math.sin(Math.min(1, t * 2.4) * Math.PI / 2)) * Math.pow(1 - t * 0.96, 0.62);
      const at = (t: number, dy: number, turn: number, k: number): M => { const i = Math.round(t * N), a = dir(t) + Math.PI; return joint(joint(ID, pts[i][0], pts[i][1], a), 0, dy, turn, k); };
      d.part('gClaw', at(0.13, -0.07, -0.35 + 0.35 * Math.sin(swim * 1.1), 0.72));
      d.part('gClaw', at(0.6, -0.06, -0.2 + 0.35 * Math.sin(swim * 1.1 + 2), 0.66));
      const e = pts[N], f = pts[N - 2];
      d.part('gTail', joint(ID, e[0], e[1], Math.atan2(f[1] - e[1], f[0] - e[0]) + 0.15 * Math.sin(swim * 1.6), 0.72));
      d.strip('gBody', pts, thick, 0.48);
      d.part('gClaw', at(0.185, -0.08, 0.15 + 0.4 * Math.sin(swim * 1.1 + 1.2), 0.8));
      d.part('gClaw', at(0.66, -0.07, 0.1 + 0.4 * Math.sin(swim * 1.1 + 3.4), 0.72));
      const head = joint(ID, hx - 0.02, hy + 0.01, (dir(0) + Math.PI) * 0.5 - Math.PI * 0 + aim + 0.16 * open, 0.92);
      const flat = joint(ID, hx - 0.02, hy + 0.01, Math.atan2(Math.sin(dir(0) + Math.PI), Math.cos(dir(0) + Math.PI)) * 0.5 + aim + 0.2 * open, 0.92);
      void head;
      whisk.forEach((r, i) => {
        r.step(put(flat, 0.56 - i * 0.05, 0.1 - i * 0.03), dt, 1.6 + 1.2 * wander(m.now * 1.7, i * 5) - 3 * m.pulse, 1.1 * wander(m.now * 1.3, 4 + i * 7) + 0.8 + 2 * m.hat, m.now * 6 + i);
        d.strip('strand', r.p, v => 0.62 * (1 - v * 0.85), 0.3);
      });
      d.part('gJaw', joint(flat, 0.14, -0.05, -open));
      d.part('gHead', flat);
      d.rod(put(flat, 0.1, -0.02), [0.1, -2.0], 0.0085);
      d.rod(pts[Math.round(N * 0.55)], [-0.05, -2.0], 0.0085);
    },
  };
}

function moth(): Puppet {
  let flap = 0;
  return {
    width: 0.7, height: 0.5,
    draw(d, m, dt) {
      flap += dt * (17 + 10 * m.energy);
      const root = joint(ID, 0, 0.2, 0.5 * wander(m.now * 0.9, 2)), k = 0.35 + 0.65 * Math.abs(Math.sin(flap));
      d.part('mothWing', joint(root, 0.012, 0, 0.1, k, 1));
      d.part('mothWing', joint(root, -0.012, 0, -0.1, -k, 1));
      d.part('mothBody', root);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Staging

type Act = 'grove' | 'palace' | 'sea' | 'night';
type Role = 'dancer' | 'hare' | 'fox' | 'crane' | 'elephant' | 'dragon';
interface Scene { left: Role; right: Role; warm: readonly [number, number, number]; edge: readonly [number, number, number] }
const ACTS: Record<Act, Scene> = {
  grove: { left: 'hare', right: 'fox', warm: [1, 0.395, 0.09], edge: [0.86, 0.15, 0.03] },
  palace: { left: 'elephant', right: 'fox', warm: [1, 0.41, 0.1], edge: [0.78, 0.05, 0.03] },
  sea: { left: 'hare', right: 'fox', warm: [1, 0.48, 0.17], edge: [0.08, 0.34, 0.4] },
  night: { left: 'hare', right: 'elephant', warm: [1, 0.47, 0.19], edge: [0.13, 0.14, 0.5] },
};
const ACT_NAMES = Object.keys(ACTS) as Act[];
const MAKE: Record<Role, () => Puppet> = { dancer, hare, fox, crane, elephant, dragon };
const SIZE: Record<Role, number> = { dancer: 0.86, hare: 0.76, fox: 0.74, crane: 0.62, elephant: 0.63, dragon: 0.8 };
/** How far from the cloth a puppet is played, and how much a hit throws it towards the lamp. */
const PLAY: Record<Role, readonly [number, number]> = { dancer: [0.012, 0.05], hare: [0.016, 0.09], fox: [0.016, 0.07], crane: [0.1, 0.12], elephant: [0.02, 0.07], dragon: [0.07, 0.16] };

type ShotName = 'stage' | 'house' | 'dancer' | 'left' | 'right' | 'lamp' | 'side' | 'sky';
/** Half width and height to show (the tighter one fits), where, from which side, for how many beats. */
const SHOTS: Record<ShotName, { w: number; h: number; yaw: number; pitch: number; beats: number; calm: boolean }> = {
  stage: { w: 0, h: 0, yaw: 0, pitch: 0, beats: 32, calm: true },
  house: { w: 0, h: 0, yaw: 0.1, pitch: 0.04, beats: 16, calm: true },
  dancer: { w: 0.62, h: 0.6, yaw: 0.08, pitch: 0, beats: 16, calm: true },
  left: { w: 0.66, h: 0.5, yaw: -0.16, pitch: 0.03, beats: 8, calm: false },
  right: { w: 0.66, h: 0.5, yaw: 0.16, pitch: 0.03, beats: 8, calm: false },
  lamp: { w: 0.85, h: 0.5, yaw: 0, pitch: -0.06, beats: 8, calm: true },
  side: { w: 1.1, h: 0.74, yaw: 0.72, pitch: 0.06, beats: 16, calm: false },
  sky: { w: 0.8, h: 0.48, yaw: -0.1, pitch: -0.05, beats: 8, calm: false },
};
const SHOT_NAMES = Object.keys(SHOTS) as ShotName[];

/** A piece of scenery. `from` is the side it comes in from. */
interface Prop { part: string; x: number; y: number; z: number; s: number; flip?: boolean; from: readonly [number, number]; kind?: 'strip' | 'hang' | 'turn' | 'drift'; speed?: number; /** Thin hide lets light through: scenery behind the players. */ thin?: number }

function scenery(act: Act, W: number, H: number, k: number): Prop[] {
  const floor = -H + 0.13, grass: Prop = { part: 'ground', x: 0, y: floor, z: 0.006, s: 1, from: [0, -1], kind: 'strip' };
  const tree = (x: number, s: number, flip: boolean): Prop => ({ part: 'tree', x, y: floor, z: 0.022, s: s * k, flip, from: [Math.sign(x), 0] });
  const cloud = (x: number, y: number, s: number, z: number): Prop => ({ part: 'cloud', x, y, z, s: s * k, from: [Math.sign(x), 0.4], kind: 'drift', thin: 0.7 });
  /** A tree right at the lamp: only a huge soft shadow of it reaches the cloth. */
  const near = (x: number, y: number, z: number, flip: boolean): Prop => ({ part: 'tree', x, y, z, s: 0.62 * k, flip, from: [Math.sign(x), 0], thin: 0.5 });
  const lantern = (x: number, s: number, drop: number): Prop => ({ part: 'lantern', x, y: H - drop, z: 0.02, s: s * k, from: [0, 1], kind: 'hang' });
  switch (act) {
    case 'grove': return [grass, tree(-W + 0.16, 1.02, false), tree(W - 0.14, 0.92, true), cloud(-0.6 * W, H - 0.4, 0.7, 0.34), cloud(0.6 * W, H - 0.55, 0.6, 0.2), near(-0.5 * W, -0.55, 0.62, false)];
    case 'palace': return [grass, { part: 'pavilion', x: 0.03, y: floor + 0.02, z: 0.3, s: 1.06 * k, from: [0, -1], thin: 0.42 }, lantern(-0.8 * W, 0.95, 0.12), lantern(-0.5 * W, 0.7, 0.12), lantern(0.5 * W, 0.7, 0.12), lantern(0.8 * W, 0.95, 0.12)];
    case 'sea': return [
      { part: 'sun', x: 0.4 * W, y: H - 0.78, z: 0.2, s: 0.9 * k, from: [0, 1], kind: 'turn', speed: 0.06, thin: 0.5 }, cloud(-0.55 * W, H - 0.48, 0.9, 0.1),
      { part: 'wave', x: 0, y: floor + 0.13, z: 0.1, s: 0.95, from: [0, -1], kind: 'strip', speed: 0.05 }, { part: 'wave', x: 0, y: floor - 0.02, z: 0.01, s: 0.8, from: [0, -1], kind: 'strip', speed: -0.09 },
    ];
    case 'night': return [grass, { part: 'sun', x: -0.02, y: H - 0.84, z: 0.22, s: 1.28 * k, from: [0, 1], kind: 'turn', speed: -0.03, thin: 0.45 }, near(-0.42 * W, -0.5, 0.6, true), tree(W - 0.1, 1.02, true), cloud(-0.6 * W, H - 0.6, 0.95, 0.14), cloud(0.45 * W, H - 0.95, 0.7, 0.3)];
  }
}

const LAMP_Z = 1.7, ROOM = 128;
const MAX_PIECES = 1400, CELL = 768, CELLS = 4;
const MAX_RENDER_PIXELS = 1920 * 1200;
const QUALITY = [1, 0.84, 0.72, 0.62];
const PPU = 700;
const smooth = (t: number) => { const x = clamp(t); return x * x * (3 - 2 * x); };

const LampTheatre: VisualizerFactory = async ({ container, metadata }) => {
  const params = new URLSearchParams(location.search);
  const lockAct = ACT_NAMES.find(a => a === params.get('act'));
  const views = createCamera(SHOT_NAMES, params.get('shot'), () => shot, (_, name) => {
    wish = null;
    shotBeats = 0;
    if (name && name !== shot) enterShot(name);
  });
  const lockCast = Number(params.get('cast')) || 0;

  const product = { textures: [] as string[] };
  const app = await startGL(container, 'lamptheatre', {
    crisp: { vs: CRISP_VS, fs: CRISP_FS, textures: ['atlasT'] },
    cell: { vs: CELL_VS, fs: CELL_FS, textures: ['atlasT'] },
    soft: { vs: CRISP_VS, fs: SOFT_FS, textures: ['cellT'] },
    folds: { fs: FOLDS_FS, ...product },
    cloth: { fs: CLOTH_FS, textures: ['crispT', 'softT', 'foldT', 'weaveT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const set = (f: Field, v: readonly number[]) => ubo.data.set(v, AT[f]);

  // --- cut the puppets -------------------------------------------------------------------------
  craftSeed = 7;
  const STRIPS = new Set(['gBody', 'sash', 'strand', 'ground', 'wave', 'valance']);
  interface Part { box: readonly [number, number, number, number]; x: number; y: number; ppu: number }
  const crafts: [string, Craft, number][] = [];
  for (const [group, k] of [[DANCER, 1], [HARE, 0.85], [FOX, 0.85], [CRANE, 0.75], [ELEPHANT, 0.8], [DRAGON, 0.95], [RIBBONS, 0.9], [SCENERY, 0.62]] as const) {
    for (const [name, c] of Object.entries(group)) {
      // a strip gets a margin, so that it repeats without a seam
      const box = STRIPS.has(name) ? [c.box[0] - ROOM / 1024, c.box[1], c.box[2] + ROOM / 1024, c.box[3]] as const : c.box;
      crafts.push([name, { box, draw: c.draw }, PPU * k]);
    }
  }
  const atlasW = 4096, GAP = 12;
  const parts = new Map<string, Part>();
  {
    let x = GAP, y = GAP, row = 0;
    const height = ([, c, q]: (typeof crafts)[number]) => (c.box[3] - c.box[1]) * q;
    for (const item of [...crafts].sort((a, b) => height(b) - height(a))) {
      const [name, c, q] = item, w = Math.ceil((c.box[2] - c.box[0]) * q), h = Math.ceil(height(item));
      if (x + w + GAP > atlasW) { x = GAP; y += row + GAP; row = 0; }
      parts.set(name, { box: c.box, x, y, ppu: q });
      x += w + GAP;
      row = Math.max(row, h);
    }
    parts.set('', { box: [0, 0, 0, 0], x: 0, y: y + row + GAP, ppu: 1 });
  }
  const atlasH = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, Math.ceil(parts.get('')!.y / 16) * 16);
  const atlasT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, atlasT);
  gl.texStorage2D(gl.TEXTURE_2D, 6, gl.RGBA8, atlasW, atlasH);
  for (const [name, c, q] of crafts) {
    const l = new Leather(c.box, q), p = parts.get(name)!;
    c.draw(l);
    gl.bindTexture(gl.TEXTURE_2D, atlasT);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, p.x, p.y, gl.RGBA, gl.UNSIGNED_BYTE, l.canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    await new Promise(r => setTimeout(r));
    if (gl.isContextLost()) break;
  }
  gl.bindTexture(gl.TEXTURE_2D, atlasT);
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');

  // --- the weave: linen, 32 threads to a tile --------------------------------------------------
  const weaveT = gl.createTexture()!;
  {
    const n = 256, px = new Uint8Array(n * n * 4), th = 32, per = n / th;
    const rough = (seed: number) => Array.from({ length: th }, (_, i) => 0.72 + 0.28 * Math.abs(Math.sin(i * 12.9898 + seed) * 43758.5453 % 1));
    const warp = rough(1.3), weft = rough(5.1);
    const soft = (x: number, y: number) => { // tiling noise
      let v = 0;
      for (const [a, b, c, w] of [[1, 2, 0.3, 0.3], [3, -1, 1.9, 0.25], [2, 5, 4.2, 0.2], [7, 3, 2.2, 0.15], [5, -8, 0.7, 0.1]]) v += w * Math.sin((a * x + b * y) * TAU / n + c + 1.5 * Math.sin(((b * x - a * y) * TAU) / n));
      return 0.5 + 0.5 * v;
    };
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const i = Math.floor(x / per), j = Math.floor(y / per), u = ((x + 0.5) % per) / per * 2 - 1, v = ((y + 0.5) % per) / per * 2 - 1;
      const a = Math.sqrt(Math.max(0, 1 - u * u)) * warp[i], b = Math.sqrt(Math.max(0, 1 - v * v)) * weft[j];
      const over = (i + j) & 1 ? a * (0.85 + 0.15 * v * v) + 0.25 * b : b * (0.85 + 0.15 * u * u) + 0.25 * a;
      const k = (y * n + x) * 4;
      px[k] = 255 * clamp(1.08 - over * 0.72); // thread stops light, the gaps let it through
      px[k + 1] = 255 * clamp(soft(x, y));
      px[k + 2] = px[k + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, weaveT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.generateMipmap(gl.TEXTURE_2D);
    setSampling(gl, 'trilinear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  }

  // --- buffers and targets ---------------------------------------------------------------------
  const crispData = new Float32Array(MAX_PIECES * PIECE), cellData = new Float32Array(MAX_PIECES * PIECE), softData = new Float32Array(CELLS * PIECE);
  let crispN = 0, cellN = 0, softN = 0;
  const buffers: WebGLBuffer[] = [];
  const pieces = (data: Float32Array) => {
    const buf = gl.createBuffer()!;
    buffers.push(buf);
    const vao = passes.vertexArray(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
      for (let i = 0; i < 5; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, PIECE * 4, i * 16); gl.vertexAttribDivisor(i, 1); }
    });
    return { buf, vao, data };
  };
  const crispB = pieces(crispData), cellB = pieces(cellData), softB = pieces(softData);

  /** Multiplies pieces into a target that starts as "all light comes through". */
  function shade(target: Target, p: Program, b: typeof crispB, n: number, tex: WebGLTexture) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    gl.clearColor(1, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!n) return;
    passes.use(p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.data, 0, n * PIECE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(b.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
    gl.disable(gl.BLEND);
    emptyVao();
  }
  const blank = passes.vertexArray(() => { /* the fullscreen passes need no attributes */ });
  const emptyVao = () => gl.bindVertexArray(blank);

  const cellT = createTarget(gl, CELL * 2, CELL * 2, 'rgba8');
  gl.deleteTexture(cellT.tex);
  cellT.tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, cellT.tex);
  gl.texStorage2D(gl.TEXTURE_2D, 6, gl.RGBA8, cellT.w, cellT.h);
  setSampling(gl, 'trilinear');
  gl.bindFramebuffer(gl.FRAMEBUFFER, cellT.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cellT.tex, 0);

  const foldT = createTarget(gl, 1280, 1280, 'rgba16f');
  let crispT!: Target, softT!: Target, sceneT!: Target;
  let downs: Target[] = [], ups: Target[] = [], targets: Target[] = [];
  let size: [number, number, number] = [1, 1, 1], aspect = 1.78, outH = 1080;
  let hallW = 1.95, hallH = 1.1, foldsDirty = true;
  let quality = 0, settled = false, slowT = 0, slowN = 0, before = 0;

  function build(w: number, h: number, dpr: number) {
    size = [w, h, dpr];
    const cssW = Math.max(1, w), cssH = Math.max(1, h), s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH)));
    const W = Math.max(2, Math.round(cssW * s)), H = Math.max(2, Math.round(cssH * s)), q = QUALITY[quality];
    aspect = W / H;
    outH = H;
    canvas.width = W;
    canvas.height = H;
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (d: number, f: TargetFormat) => { const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), f); targets.push(t); return t; };
    crispT = tex(Math.max(q, 0.84), 'rgba8');
    softT = tex(0.42, 'rgba8');
    sceneT = tex(q, 'rgba16f');
    downs = [2, 4, 8, 16, 32, 64].map(k => tex(1 / k, 'rgba16f'));
    ups = [2, 4, 8, 16, 32].map(k => tex(1 / k, 'rgba16f'));
    // the cloth takes the shape of the window
    const nw = aspect >= 1 ? 1.1 * Math.max(aspect, 1.2) : 1.12, nh = aspect >= 1 ? 1.1 : Math.min(2.05, 1.12 / aspect);
    if (Math.abs(nw - hallW) + Math.abs(nh - hallH) > 0.01) { hallW = nw; hallH = nh; foldsDirty = true; for (const st of sets) st.props = scenery(st.act, hallW, hallH, figure()); }
  }
  /** Lowers the resolution of the cloth while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < (quality ? 90 : 50)) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (ms < 20.5) { before = 0; return; }
    if (before && ms > before * 0.95) { quality--; settled = true; build(...size); return; }
    if (quality === QUALITY.length - 1) { settled = true; return; }
    before = ms;
    quality++;
    build(...size);
  }
  /** Puppets get a little smaller on a narrow cloth. */
  const figure = () => clamp(0.35 + 0.65 * (hallW / 1.95), 0.72, 1.1);

  // --- the stage -------------------------------------------------------------------------------
  interface Actor {
    role: Role | 'moth'; puppet: Puppet; size: number;
    x: number; y: number; px: number; py: number; // where it is, where it belongs
    on: boolean; there: number; // 0 gone, 1 on the cloth
    face: 1 | -1; turn: Spring; leap: number; seed: number;
  }
  const actor = (role: Role | 'moth', puppet: Puppet, s: number): Actor => ({ role, puppet, size: s, x: 0, y: 0, px: 0, py: 0, on: false, there: 0, face: 1, turn: new Spring(0, 7, 0.8), leap: 0, seed: Math.random() * 99 });
  const company = (Object.keys(MAKE) as Role[]).map(r => actor(r, MAKE[r](), SIZE[r]));
  const theMoth = actor('moth', moth(), 0.5);
  const who = (r: Role) => company.find(a => a.role === r)!;
  let act: Act = lockAct ?? ACT_NAMES[Math.floor(Math.random() * 2)];
  interface Stage { act: Act; props: Prop[]; on: boolean; there: number }
  let sets: Stage[] = [{ act, props: scenery(act, hallW, hallH, figure()), on: true, there: 0 }];
  let warm = [...ACTS[act].warm], edge = [...ACTS[act].edge];
  let actAge = 0, castN = lockCast || 1, castWait = 0, shot: ShotName = views.held ?? 'stage', shotBeats = 0, shotAge = 0, shotSide = 1, wish: ShotName | null = null;
  const lamp = { x: new Spring(0, 2.1, 0.12), y: new Spring(0.12, 3, 0.4), z: new Spring(LAMP_Z, 5, 0.55) };
  const look = { x: 0, y: 0, h: 1, yaw: 0, pitch: 0 };
  let crowd = 0, shake = 0, time = 0, flare = 0, title = metadata?.title;

  // pieces of the puppet that is being drawn, in its own plane
  const tmp = new Float32Array(MAX_PIECES * 13);
  const rods: { a: P2; b: P2; w: number }[] = [];
  let tmpN = 0;
  const piece = (c: readonly number[], u0: number, v0: number, u1: number, v1: number, ppu: number) => {
    if (tmpN >= MAX_PIECES) return;
    tmp.set(c, tmpN * 13);
    tmp.set([u0 / atlasW, v0 / atlasH, u1 / atlasW, v1 / atlasH, ppu], tmpN * 13 + 8);
    tmpN++;
  };
  const draw: Draw = {
    part(name, m) {
      const p = parts.get(name)!, [x0, y0, x1, y1] = p.box;
      const a = put(m, x0, y0), b = put(m, x1, y0), c = put(m, x0, y1), d = put(m, x1, y1);
      piece([...a, ...b, ...c, ...d], p.x, p.y + (y1 - y0) * p.ppu, p.x + (x1 - x0) * p.ppu, p.y, p.ppu / Math.max(0.2, Math.hypot(m[2], m[3])));
    },
    strip(name, pts, width, period) {
      const p = parts.get(name)!, [x0, y0, x1, y1] = p.box, n = pts.length, up = name === 'gBody' ? -1 : 1;
      let total = 0;
      for (let i = 1; i < n; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      const side = (i: number): P2 => { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(-(b[1] - a[1]) / l) * up, ((b[0] - a[0]) / l) * up]; };
      let s = 0, na = side(0), wa = width(0);
      for (let i = 1; i < n; i++) {
        const a = pts[i - 1], b = pts[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]), nb = side(i), wb = width(i / (n - 1));
        const u = period < 0 ? x0 + ((x1 - x0) * s) / total : s % period, du = period < 0 ? ((x1 - x0) * l) / total : l;
        const q = (e: P2, m: P2, w: number, y: number): P2 => [e[0] + m[0] * y * w, e[1] + m[1] * y * w];
        piece([...q(a, na, wa, y0), ...q(b, nb, wb, y0), ...q(a, na, wa, y1), ...q(b, nb, wb, y1)],
          p.x + (u - x0) * p.ppu, p.y + (y1 - y0) * p.ppu, p.x + (u + du - x0) * p.ppu, p.y, p.ppu);
        s += l; na = nb; wa = wb;
      }
    },
    rod(from, to, w = 0.0055) { rods.push({ a: from, b: to, w }); },
  };

  let pxPerUnit = 500;
  /** Puts what was drawn at (x, y, z) in the theatre, turned by `turn` around its upright axis. */
  function stagePieces(x: number, y: number, z: number, s: number, turn: number, fade: number, D: number) {
    const cs = Math.cos(turn) * s, sn = Math.sin(turn) * s;
    if (!tmpN || fade < 0.004) { tmpN = 0; rods.length = 0; return; }
    let x0 = 9, y0 = 9, x1 = -9, y1 = -9;
    for (let i = 0; i < tmpN; i++) for (let k = 0; k < 8; k += 2) {
      const u = tmp[i * 13 + k], v = tmp[i * 13 + k + 1];
      if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v;
    }
    z += Math.abs(sn) * Math.max(Math.abs(x0), Math.abs(x1)); // no part goes through the cloth
    const far = Math.min(z, D * 0.8), blur = (ubo.data[AT.flame] * far) / (D - far) * pxPerUnit;
    if (blur > 4.5 && softN < CELLS && cellN + tmpN < MAX_PIECES) {
      const pad = 0.06 * (x1 - x0 + y1 - y0);
      x0 -= pad; x1 += pad; y0 -= pad; y1 += pad;
      const cx = softN % 2, cy = softN >> 1, w = x1 - x0, h = y1 - y0;
      for (let i = 0; i < tmpN; i++) {
        const o = (cellN + i) * PIECE, t = i * 13;
        for (let k = 0; k < 8; k += 2) {
          cellData[o + k] = (cx + (tmp[t + k] - x0) / w) - 1;
          cellData[o + k + 1] = (tmp[t + k + 1] - y0) / h - cy;
        }
        cellData.set([0, 0, 0, 0, tmp[t + 8], tmp[t + 9], tmp[t + 10], tmp[t + 11], 0, tmp[t + 12], fade, 0], o + 8);
      }
      cellN += tmpN;
      const o = softN * PIECE, zz = (u: number) => clamp(z + u * sn, 0, D * 0.82);
      const in0 = 1.5 / CELL; // stay inside the cell
      softData.set([x + x0 * cs, y + y0 * s, x + x1 * cs, y + y0 * s, x + x0 * cs, y + y1 * s, x + x1 * cs, y + y1 * s,
        zz(x0), zz(x1), zz(x0), zz(x1), (cx + in0) / 2, (cy + 1 - in0) / 2, (cx + 1 - in0) / 2, (cy + in0) / 2,
        0, 0, 0.5 / (w * s), 0.5 / (h * s)], o);
      softN++;
    } else {
      for (let i = 0; i < tmpN && crispN < MAX_PIECES; i++) {
        const o = crispN++ * PIECE, t = i * 13;
        for (let k = 0; k < 4; k++) {
          const u = tmp[t + k * 2], v = tmp[t + k * 2 + 1];
          crispData[o + k * 2] = x + u * cs; crispData[o + k * 2 + 1] = y + v * s;
          crispData[o + 8 + k] = clamp(z + u * sn, 0, D * 0.82);
        }
        crispData.set([tmp[t + 8], tmp[t + 9], tmp[t + 10], tmp[t + 11], 0, tmp[t + 12] / s, fade, 0], o + 12);
      }
    }
    // the rods run from the puppet back to the hands, so they get wider and softer on the way;
    // the hands are always below the stage
    for (const { a, b, w } of rods) {
      if (crispN >= MAX_PIECES) break;
      const ax = x + a[0] * cs, ay = y + a[1] * s, az = clamp(z + a[0] * sn, 0, D * 0.7), long = Math.max(1, (ay + hallH * 0.75) / (-b[1] * s)), bx = ax + b[0] * s * long, by = ay + b[1] * s * long, bz = Math.min(az + 0.5, D * 0.78);
      const l = Math.hypot(bx - ax, by - ay) || 1, full = w + 0.05, nx = (-(by - ay) / l) * full, ny = ((bx - ax) / l) * full;
      crispData.set([ax - nx, ay - ny, bx - nx, by - ny, ax + nx, ay + ny, bx + nx, by + ny, az, bz, az, bz, -1, -1, 1, 1, 1, w, fade, full], crispN++ * PIECE);
    }
    tmpN = 0;
    rods.length = 0;
  }

  // --- listening -------------------------------------------------------------------------------
  const M0: Music = { now: 0, dt: 0, beat: 0.5, phase: 0, count: 0, hit: 0, bar: false, pulse: 0, kick: 0, snare: 0, hat: 0, bass: 0, energy: 0, snareHit: 0, melody: 0.4, strum: 0, bright: 0, speed: 1 };
  let eFast = -1, eMid = 0, drums = 0, eSlow = 0, eWarm = 0, ePeak = 0.05, drop = 0, wasDrop = 0, sinceDrop = 99, quiet = 0, full = 0, dropNow = false, pLo = 0.4, pHi = 0.6;
  function listen(audio: AudioFrame, sens: number, dt: number) {
    const m = M0, tau = (s: number) => Math.exp(-dt / s);
    const sm = (p: number, v: number, s: number) => p + (Math.min(1.3, v * sens) - p) * (1 - tau(s));
    const rms = audio.silent ? 0 : audio.level.rms;
    if (audio.beat.confidence > 0.3 && audio.beat.period > 0) m.beat = clamp(audio.beat.period, 0.3, 1.1);
    m.phase = audio.beat.confidence > 0.3 ? audio.beat.phase : (m.phase + dt / m.beat) % 1;
    m.hit = beatHit(audio) ? clamp(beatStrength(audio) * Math.sqrt(sens), 0.06, 1) : 0;
    if (m.hit) m.count++;
    m.bar = m.hit > 0 && (audio.beat.barKnown ? audio.beat.barBeat === 0 : m.count % 4 === 0);
    m.pulse = Math.max(m.pulse * tau(0.13), m.hit);
    m.kick = sm(m.kick, audio.onsets.kick.envelope, 0.03);
    m.snare = sm(m.snare, audio.onsets.snare.envelope, 0.03);
    m.hat = sm(m.hat, audio.silent ? 0 : audio.onsets.hat.envelope, 0.03);
    m.snareHit = audio.onsets.snare.hit ? clamp(0.4 + 0.5 * audio.onsets.snare.strength) * Math.min(1.2, Math.sqrt(sens)) : 0;
    m.bass = sm(m.bass, audio.silent ? 0 : (audio.bands.sub + audio.bands.bass) * 0.5, 0.11);
    m.energy = sm(m.energy, rms * 2.2, 0.45);
    m.strum = sm(m.strum, audio.silent ? 0 : audio.bands.mid * 1.4, 0.08);
    m.bright = sm(m.bright, audio.silent ? 0 : audio.bands.highMid * 1.6, 0.2);
    // how high the tune lies: the weight of the spectrum between 250 Hz and 3 kHz, in its own range
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.8 });
    const hz = audio.sampleRate / 2048;
    let sum = 0, w = 0;
    for (let i = 0; i < 24; i++) {
      const f = 250 * Math.pow(12, i / 24), a = Math.floor(f / hz), v = avg(spec, a, Math.max(a + 1, Math.floor((f * 1.109) / hz))) / 255;
      sum += v * v * v * i; w += v * v * v;
    }
    if (w > 0.02 && !audio.silent) {
      const c = sum / w / 24;
      pLo = Math.min(c, pLo + (c - pLo) * (1 - tau(5))); pHi = Math.max(c, pHi + (c - pHi) * (1 - tau(5)));
      m.melody += (clamp((c - pLo) / Math.max(0.1, pHi - pLo)) - m.melody) * (1 - tau(0.14));
    } else m.melody += (0.35 - m.melody) * (1 - tau(0.8));

    // how full the arrangement is, against the loudest of the last minutes; and drops
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else { eFast += (rms - eFast) * (1 - tau(0.3)); eSlow += (rms - eSlow) * (1 - tau(6)); eWarm += dt; }
    ePeak = Math.max(0.05, Math.max(ePeak * tau(150), eSlow));
    // (soft music keeps a small cast: loudness and a clear beat count too)
    eMid += (rms - eMid) * (1 - tau(1.1));
    drums += ((audio.silent ? 0 : 0.5 * audio.beat.confidence + 0.5 * audio.beat.strength) - drums) * (1 - tau(2.5));
    full = smooth((eMid / ePeak - 0.3) / 0.45) * Math.pow(clamp(0.1 + 0.5 * clamp(eSlow / 0.28) + 0.42 * drums), 1.5);
    const dt2 = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3) * clamp((eWarm - 3) / 3) : 0;
    drop += (dt2 - drop) * (1 - tau(dt2 > drop ? 0.12 : 1.1));
    sinceDrop += dt;
    // (a real one: loud, and after a lull, not just the swell of a piano)
    dropNow = drop > 0.5 && wasDrop <= 0.5 && sinceDrop > 9 && eWarm > 8 && eFast > 0.2 && eSlow < ePeak * 0.8;
    if (dropNow) sinceDrop = 0;
    wasDrop = drop;
    quiet = audio.silent ? quiet + dt : 0;
    return m;
  }

  // --- directing -------------------------------------------------------------------------------
  function changeAct(next?: Act) {
    if (lockAct) return;
    const list = ACT_NAMES.filter(a => a !== act);
    act = next ?? list[Math.floor(Math.random() * list.length)];
    actAge = 0;
    for (const s of sets) s.on = false;
    sets.push({ act, props: scenery(act, hallW, hallH, figure()), on: true, there: 0 });
  }
  function cut(to?: ShotName) {
    if (views.held) return;
    const m = M0, calm = m.energy < 0.18 || full < 0.2;
    const seen = (r: Role) => who(r).there > 0.8;
    const ok = SHOT_NAMES.filter(n => n !== shot && (!calm || SHOTS[n].calm) && (n !== 'left' || seen(ACTS[act].left)) && (n !== 'right' || seen(ACTS[act].right)) && (n !== 'sky' || seen('dragon')));
    // every other shot is a wide one
    enterShot(to ?? (shot !== 'stage' && Math.random() < 0.6 ? 'stage' : ok[Math.floor(Math.random() * ok.length)]));
  }
  function enterShot(name: ShotName) {
    shot = name;
    shotBeats = 0; shotAge = 0; shotSide = Math.random() < 0.5 ? 1 : -1;
    const v = frameShot();
    Object.assign(look, v);
  }
  function subject(): Role | undefined {
    if (shot === 'left' || shot === 'right') return ACTS[act][shot];
    if (shot === 'sky') return 'dragon';
    if (shot === 'dancer') return 'dancer';
  }
  function frameShot() {
    const s = SHOTS[shot], cover = Math.min(hallH * 0.93, (hallW * 0.95) / aspect), push = smooth(shotAge / 30);
    const fit = (w: number, h: number) => Math.min(Math.max(h, Math.min(w, hallW * 0.9) / aspect), hallH * 1.3);
    const v = { x: 0, y: 0, h: cover * (1 - 0.06 * push), yaw: s.yaw * shotSide, pitch: s.pitch };
    const a = who(subject() ?? 'dancer');
    if (shot === 'stage') { v.y = -0.02; v.x = 0.05 * Math.sin(shotAge * 0.11) * hallW * 0.4; v.yaw = 0.05 * Math.sin(shotAge * 0.13); }
    else if (shot === 'house') { v.h = Math.max(hallH * 1.36, (hallW * 1.22) / aspect) * (1 - 0.07 * push); v.y = -0.04; }
    else if (shot === 'lamp') { v.h = fit(s.w, s.h) * (1 - 0.1 * push); v.x = lamp.x.x * 0.6; v.y = 0.2; }
    else if (shot === 'side') { v.h = fit(s.w, s.h) * (1.04 - 0.1 * push); v.x = 0.15 * shotSide * hallW; v.y = -0.14 * hallH; v.yaw = shotSide * (0.8 - 0.2 * push); }
    else if (shot === 'sky') { v.h = fit(s.w, s.h); v.x = a.x + 0.4 * a.face * a.size; v.y = a.y + 0.5 * a.size; }
    else { const k = shot === 'dancer' ? 0.98 : 0.5; v.h = fit(s.w, s.h) * (1.04 - 0.1 * push); v.x = a.x; v.y = a.y + a.size * figure() * k; }
    return v;
  }

  function direct(m: Music, dt: number) {
    actAge += dt; shotAge += dt; castWait -= dt;
    const asleep = quiet > 1.5;
    if (dropNow && !asleep) {
      changeAct();
      castN = 5; castWait = 6;
      shake = 1; flare = 1;
      for (const a of company) if (a.there > 0.4) a.leap = 1;
      cut('stage');
    }
    // the cast follows the arrangement, one puppet at a time
    if (!lockCast) {
      const want = asleep ? 0 : 1 + Math.round(4 * full);
      if (asleep) castN = quiet > 4 ? 0 : 1;
      else if (castN < 1) castN = 1;
      else if (want > castN && m.hit && castWait <= 0) { castN++; castWait = m.beat * 1.8; }
      else if (want < castN && castWait <= 0) { castN = full < 0.2 ? want : castN - 1; castWait = m.beat * 2.5; }
    }
    if (m.bar && actAge > 70 && !asleep) changeAct();
    if (m.hit) shotBeats++;
    const hold = SHOTS[shot].beats;
    if (wish) { cut(wish); wish = null; }
    else if ((m.bar && shotBeats >= hold) || shotAge > 34) cut();

    const { left, right } = ACTS[act], order: Role[] = act === 'sea' ? ['dancer', right, 'dragon', 'crane', left] : act === 'night' ? ['dancer', left, 'crane', right, 'dragon'] : ['dancer', right, left, 'crane', 'dragon'];
    const n = lockCast || castN, floor = -hallH + 0.135 + (act === 'sea' ? 0.02 : 0), tall = hallH > 1.3;
    // Auto cuts only to visible actors. A viewer can also request one waiting in the wings.
    const featured = views.held && !lockCast && !asleep ? subject() : undefined;
    for (const a of company) {
      const r = a.role as Role, i = order.indexOf(r);
      const want = r === featured || (i >= 0 && i < n);
      if (want && !a.on && a.there < 0.02) { // it comes from its own side
        a.face = r === right || (r === 'crane' && Math.random() < 0.5) ? -1 : 1;
        a.turn.x = a.face > 0 ? 0 : Math.PI;
        a.x = NaN;
      }
      a.on = want;
      a.there = clamp(a.there + (want ? dt / (m.beat * 2.4) : -dt / (m.beat * 3)), 0, 1);
      if (a.there <= 0) continue;
      const side = r === right ? 1 : -1;
      if (r === 'dancer') { a.px = 0.10 * hallW * wander(time * 0.23, 5);
        // it makes room for the dragon
        a.size = tall ? 1.24 : SIZE.dancer * (1 - 0.16 * smooth(who('dragon').there)); a.py = tall ? floor + 0.42 : floor; }
      else if (r === 'crane') { a.px = hallW * 0.62 * Math.sin(time * 0.16 + a.seed); a.py = hallH - 0.95 + 0.14 * Math.sin(time * 0.31 + a.seed); if (Math.cos(time * 0.16 + a.seed) * a.face < -0.25) a.face = -a.face as 1 | -1; }
      else if (r === 'dragon') { a.px = -0.06 * hallW + 0.08 * Math.sin(time * 0.2); a.py = hallH - (tall ? 1.1 : 0.97) + 0.04 * Math.sin(time * 0.37); }
      else { a.px = side * hallW * (r === 'elephant' ? 0.56 : 0.565); a.py = floor; if (act === 'sea') a.py += 0.05 + 0.025 * Math.sin(time * 0.9 + side); }
      if (act === 'sea' && r === 'dancer') a.py += 0.06 + 0.02 * Math.sin(time * 0.8);
      if (Number.isNaN(a.x)) { a.x = a.px; a.y = a.py; }
      a.x += (a.px - a.x) * (1 - Math.exp(-dt * 2.5));
      a.y += (a.py - a.y) * (1 - Math.exp(-dt * 2.5));
    }
    // moths come to a lamp that burns quietly
    theMoth.on = quiet > 3 || (m.energy < 0.16 && full < 0.2);
    theMoth.there = clamp(theMoth.there + (theMoth.on ? dt / 2.5 : -dt / 1.2));

    for (const s of sets) s.there = clamp(s.there + (s.on ? dt / 1.5 : -dt / 1.1));
    sets = sets.filter(s => s.on || s.there > 0);
    const mixTo = (a: number[], b: readonly number[]) => a.forEach((v, i) => { a[i] = v + (b[i] - v) * (1 - Math.exp(-dt / 0.8)); });
    mixTo(warm, ACTS[act].warm);
    mixTo(edge, ACTS[act].edge);
  }

  function perform(m: Music, dt: number, scale: number) {
    const D = lamp.z.x, k = figure() * scale;
    crispN = cellN = softN = 0;
    // the biggest shadows first: there are four cells for soft ones
    const cast = [theMoth, ...company].filter(a => a.there > 0);
    for (const a of cast) {
      const e = smooth(a.there), [z0, bounce] = a.role === 'moth' ? [0.75, 0] : PLAY[a.role];
      a.leap = Math.max(0, a.leap - dt / (m.beat * 1.6));
      const jump = Math.sin(Math.PI * smooth(a.leap)) * 0.55
        // now and then the flyers come close to the flame
        + (a.role === 'dragon' ? 0.34 * Math.pow(0.5 + 0.5 * Math.sin(time * 0.27 + a.seed), 5) : a.role === 'crane' ? 0.4 * Math.pow(0.5 + 0.5 * Math.sin(time * 0.33 + a.seed), 3) : 0);
      a.turn.to(a.face > 0 ? 0 : Math.PI, dt);
      if (a.role === 'moth') { a.x = lamp.x.x + 0.3 * Math.sin(time * 1.1) + 0.14 * Math.sin(time * 2.7); a.y = lamp.y.x - 0.05 + 0.2 * Math.sin(time * 1.43 + 1) + 0.07 * Math.sin(time * 3.9); }
      a.puppet.draw(draw, m, dt);
      const z = z0 + (1 - e) * (1 - e) * 1.0 + bounce * m.pulse * 0.8 + jump;
      const sky = a.role === 'crane' || a.role === 'dragon', away = (1 - e) * (a.role === 'moth' ? 0.8 : 1.15) * (sky ? 0.4 : -1);
      stagePieces(a.x + (sky ? -a.face * (1 - e) * 1.2 : 0), a.y + away, z, a.size * k, a.turn.x, smooth(a.there * 4), D);
    }
    for (const s of sets) {
      const e = smooth(s.there), out = 1 - e;
      for (const p of s.props) {
        const z = p.z + out * out * 0.8 + (p.kind ? 0 : 0.012 * m.pulse), fade = smooth(s.there * 3) * (p.thin ?? 1);
        let x = p.x + p.from[0] * out * 1.3, y = p.y + p.from[1] * out * 1.1;
        if (p.kind === 'strip') {
          const q = parts.get(p.part)!, P = (q.box[2] - q.box[0] - (2 * ROOM) / 1024), v0 = q.y + (q.box[3] - q.box[1]) * q.ppu, u0 = q.x + (ROOM / 1024) * q.ppu;
          const off = (((time * (p.speed ?? 0)) / p.s) % P + P) % P, n = Math.ceil((hallW * 1.05) / (P * p.s)) + 1;
          for (let i = -n; i < n; i++) { const a = i * P + off; piece([a, q.box[1], a + P, q.box[1], a, q.box[3], a + P, q.box[3]], u0, v0, u0 + P * q.ppu, q.y, q.ppu); }
          y += p.speed ? 0.02 * Math.sin(time * 0.9 + p.z * 40) + 0.03 * m.pulse : 0;
        } else {
          let a = 0;
          if (p.kind === 'hang') a = 0.05 * Math.sin(time * 1.3 + p.x * 4) + 0.05 * m.pulse * Math.sin(p.x * 9);
          if (p.kind === 'turn') a = time * (p.speed ?? 0) + 0.05 * m.pulse;
          if (p.kind === 'drift') x += 0.1 * Math.sin(time * 0.1 + p.x * 3);
          if (p.part === 'tree') a = 0.012 * Math.sin(time * 0.7 + p.x) + 0.012 * m.pulse;
          draw.part(p.part, joint(ID, 0, 0, a, p.flip ? -1 : 1, 1));
        }
        stagePieces(x, y, z, p.s, 0, fade, D);
      }
    }
    // the valance is always there
    const q = parts.get('valance')!, P = 0.8, n = Math.ceil(hallW / (P * 0.62)) + 1, u0 = q.x + (ROOM / 1024) * q.ppu;
    for (let i = -n; i < n; i++) piece([i * P, q.box[1], (i + 1) * P, q.box[1], i * P, q.box[3], (i + 1) * P, q.box[3]], u0, q.y + (q.box[3] - q.box[1]) * q.ppu, u0 + P * q.ppu, q.y, q.ppu);
    stagePieces(0.02 * Math.sin(time * 0.5), hallH + 0.0, 0.004 + 0.012 * m.pulse, 0.62, 0, 1, D);
  }

  // --- camera ----------------------------------------------------------------------------------
  function camera(dt: number) {
    const v = frameShot(), f = 1 - Math.exp(-dt * 1.6);
    for (const k of ['x', 'y', 'h', 'yaw', 'pitch'] as const) look[k] += (v[k] - look[k]) * f;
    shake *= Math.exp(-dt / 0.3);
    const dist = 4.1, sx = look.x + shake * 0.02 * Math.sin(time * 61), sy = look.y + shake * 0.02 * Math.sin(time * 53 + 1) + 0.003 * wander(time * 0.9, 2);
    const cy = Math.cos(look.yaw), syw = Math.sin(look.yaw), cp = Math.cos(look.pitch), sp = Math.sin(look.pitch);
    const F = [-syw * cp, -sp, cy * cp], R = [cy, 0, syw], Up = [-syw * sp, cp, cy * sp]; // forward, right, up
    const E = [sx - F[0] * dist, sy - F[1] * dist, -F[2] * dist], foc = dist / look.h;
    // rows of cloth (x, y, 1) -> clip
    const row = (q: readonly number[], g: number) => [q[0] * g, q[1] * g, -(q[0] * E[0] + q[1] * E[1] + q[2] * E[2]) * g];
    const m = [row(R, foc / aspect), row(Up, foc), row(F, 1)];
    const [[a, b, c], [d, e, g], [h, i, j]] = m;
    const A = e * j - g * i, B = -(d * j - g * h), C = d * i - e * h, det = 1 / (a * A + b * B + c * C);
    set('m0', m[0]); set('m1', m[1]); set('m2', m[2]);
    set('i0', [A * det, -(b * j - c * i) * det, (b * g - c * e) * det]);
    set('i1', [B * det, (a * j - c * h) * det, -(a * g - c * d) * det]);
    set('i2', [C * det, -(a * i - b * h) * det, (a * e - b * d) * det]);
    crowd += ((shot === 'house' ? 1 : 0) - crowd) * (shotAge < 0.1 ? 1 : f);
    set('eye', [E[0], E[1], E[2], crowd]);
    pxPerUnit = outH / (2 * look.h);
  }

  cut(views.held ?? 'stage');
  let born = 0;

  return app.instance({
    camera: views,
    resize: build,
    metadata(md) {
      if (md?.title && md.title !== title) { if (title) changeAct(); title = md.title; }
    },
    frame({ audio, settings, dt: rawDt }) {
      const dt = Math.min(rawDt, 0.05), sp = settings.speed;
      time += dt * lerp(1, sp, 0.7);
      born += dt;
      const m = listen(audio, settings.sensitivity, dt);
      m.now = time; m.dt = dt; m.speed = sp;
      direct(m, dt);

      // the lamp hangs on a chain: bass swings it and brings it closer to the cloth
      if (m.hit) { lamp.x.v += (m.count % 2 ? 1 : -1) * 0.2 * m.hit * (0.4 + m.bass); lamp.z.v -= 1.3 * m.hit; }
      const asleep = smooth((quiet - 1) / 3);
      lamp.x.to(0.1 * Math.sin(time * 0.37), dt);
      lamp.y.to(0.14 - (hallH > 1.3 ? 0.06 : 0) + 0.03 * Math.sin(time * 0.9) - 0.06 * m.pulse, dt);
      lamp.z.to(LAMP_Z - 0.34 * m.bass + 0.1 * Math.sin(time * 0.23), dt);
      flare *= Math.exp(-dt / 0.7);
      const flick = 0.035 * wander(time * 9, 1) + 0.03 * wander(time * 23, 4) + 0.02 * wander(time * 51, 7);
      const bright = (0.74 + 0.22 * m.energy + 0.42 * m.pulse + 0.14 * m.snare + 0.9 * flare + flick) * (1 - 0.62 * asleep);
      const grow = 1 + 0.3 * m.pulse + 0.5 * flare + 0.6 * flick - 0.3 * asleep;
      set('res', [canvas.width, canvas.height, aspect, time % 1000]);
      set('lamp', [lamp.x.x, lamp.y.x, lamp.z.x, bright]);
      set('flame', [0.036 * grow, 0.074 * grow, 1, 0.55 + 0.35 * m.pulse]);
      set('warm', [...warm, 1.15 + 0.35 * crowd]);
      set('edge', [...edge, 0.16]);
      set('hall', [hallW, hallH, 0.5 * m.pulse + 0.4 * flare + 0.12, 0.3]);
      set('fx', [0.042, smooth(born / 0.8), m.pulse, 0.55]);
      const h = (settings.hueShift * Math.PI) / 180, c = Math.cos(h), s = Math.sin(h), t = (1 - c) / 3, u = s * 0.57735;
      set('h0', [c + t, t - u, t + u]); set('h1', [t + u, c + t, t - u]); set('h2', [t - u, t + u, c + t]);
      camera(dt);
      perform(m, dt, lerp(1, settings.scale, 0.6));
      ubo.upload();

      if (foldsDirty) { passes.draw(foldT, prog.folds); foldsDirty = false; }
      shade(cellT, prog.cell, cellB, cellN, atlasT);
      if (softN) { gl.bindTexture(gl.TEXTURE_2D, cellT.tex); gl.generateMipmap(gl.TEXTURE_2D); }
      shade(softT, prog.soft, softB, softN, cellT.tex);
      shade(crispT, prog.crisp, crispB, crispN, atlasT);
      passes.draw(sceneT, prog.cloth, [crispT.tex, softT.tex, foldT.tex, weaveT]);
      downs.forEach((d, i) => passes.draw(d, prog.down, [i ? downs[i - 1].tex : sceneT.tex]));
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [i === ups.length - 1 ? downs[i + 1].tex : ups[i + 1].tex, downs[i].tex]);
      passes.draw(null, prog.final, [sceneT.tex, ups[0].tex]);
      if (born > 1.5) adapt(rawDt);
    },
    dispose() {
      for (const t of [...targets, cellT, foldT]) deleteTarget(gl, t);
      for (const b of buffers) gl.deleteBuffer(b);
      gl.deleteTexture(atlasT);
      gl.deleteTexture(weaveT);
    },
  });
};
export default LampTheatre;

export const options = [
  choice('act', 'Act', ACT_NAMES),
  choice('cast', 'Puppets', ['1', '2', '3', '4', '5'], { help: 'Auto brings in more puppets as the music fills up.' }),
];
