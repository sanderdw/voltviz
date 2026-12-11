/**
 * The model of Tesla Coil: a concert hall with an organ on its stage, two Tesla coils and the
 * other instruments that lightning can play on. World units are metres, y up; the stage floor is
 * y = 0, the organ is at -z and the auditorium at +z. Every part is its own range of one mesh.
 */
import { circle, type Frame, Mesh, type P2, type V3 } from './mesh';

/** Materials, as the shader knows them (they travel with the vertices). */
export const MAT = {
  lacquer: 0, aluminium: 1, winding: 2, copper: 3, porcelain: 4, brass: 5, tin: 6, wood: 7, gold: 8,
  velvet: 9, plaster: 10, floor: 11, lamp: 12, rubber: 13, dark: 14,
} as const;

export const PARTS = ['floor', 'organ', 'sides', 'auditorium', 'coil', 'earth', 'rods', 'ladder', 'globe'] as const;
export type Part = (typeof PARTS)[number];

/** The toroid of a coil: height of its centre, ring radius, tube radius. */
export const TORUS = { y: 3.05, R: 0.62, r: 0.2 };
export const EARTH: V3 = [0, 1.62, 0.5];
export const EARTH_R = 0.27;
export const GLOBE: V3 = [0, 1.75, 0];
/** The earthed rods stand on this circle; the first one at 30 degrees. */
export const ROD_RADIUS = 3.1;
export const ROD_TOP = 1.45;
/** A rail of the Jacob's ladder (right-hand one) at the height 0..1 of an arc: its x and y. */
export const rail = (h: number): P2 => [0.16 + 0.74 * h ** 1.7, 1 + 2.75 * h];

export interface HallModel {
  mesh: Mesh;
  /** First index and index count of every part. */
  ranges: Record<Part, [number, number]>;
}

const TAU = Math.PI * 2;
const rep = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));

function coil(m: Mesh) {
  // a plinth of black lacquer with a brass band
  m.lathe([0, 0, 0], [[0, 0], [0.98, 0], [0.98, 0.05], [0.94, 0.09], [0.94, 0.14]], 72, MAT.lacquer);
  m.lathe([0, 0, 0], [[0.95, 0.14], [0.965, 0.15], [0.965, 0.17], [0.95, 0.18]], 72, MAT.brass);
  m.lathe([0, 0, 0], [[0.92, 0.18], [0.92, 0.36], [0.95, 0.4], [0.95, 0.46], [0.935, 0.475], [0, 0.475]], 72, MAT.lacquer);
  // the primary: eight turns of copper tube, a shallow cone on combs of black lacquer
  const turns = 8, per = 44;
  m.tube(rep(turns * per + 1, (i): V3 => {
    const s = i / (turns * per), r = 0.4 + 0.5 * s, a = s * turns * TAU;
    return [Math.cos(a) * r, 0.6 + 0.16 * s * s, Math.sin(a) * r];
  }), 0.019, 10, MAT.copper);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + 0.2, c = Math.cos(a), s = Math.sin(a);
    const out: V3 = [c, 0, s], side: V3 = [-s, 0, c];
    // a comb: a thin plate on edge, seen as two faces and a rim
    m.sweep([-1, 1].map((k): Frame => ({ p: [side[0] * 0.016 * k, 0.475, side[2] * 0.016 * k], out, up: [0, 1, 0] })),
      [[0.36, 0], [0.94, 0], [0.94, 0.275], [0.36, 0.11], [0.36, 0]], MAT.lacquer);
    for (const k of [-1, 1]) {
      m.sweep([[0.36, 0.11], [0.94, 0.275]].map(([r, h]): Frame => ({
        p: [c * r + side[0] * 0.016 * k, 0.475, s * r + side[2] * 0.016 * k], out: [side[0] * k, 0, side[2] * k], up: [0, h, 0],
      })), [[0, 0], [0, 1]], MAT.lacquer);
    }
  }
  // the secondary between two collars, then the neck
  m.lathe([0, 0, 0], [[0.3, 0.475], [0.3, 0.56], [0.285, 0.58], [0.25, 0.58]], 56, MAT.lacquer);
  m.lathe([0, 0, 0], [[0.25, 0.58], [0.25, 2.66]], 64, MAT.winding);
  m.lathe([0, 0, 0], [[0.25, 2.66], [0.275, 2.665], [0.275, 2.74], [0.26, 2.76], [0.12, 2.76]], 56, MAT.lacquer);
  m.lathe([0, 0, 0], [[0.12, 2.76], [0.15, 2.79], [0.12, 2.82], [0.15, 2.85], [0.12, 2.88], [0.15, 2.91], [0.1, 2.94], [0.1, 3.02]], 40, MAT.porcelain);
  // the toroid of spun aluminium and the plate that carries it
  m.lathe([0, TORUS.y, 0], circle(TORUS.R, 0, TORUS.r, 40), 112, MAT.aluminium);
  m.lathe([0, TORUS.y, 0], [[0, -0.035], [0.46, -0.035]], 64, MAT.aluminium);
  m.lathe([0, TORUS.y, 0], [[0.46, 0.035], [0.14, 0.035], [0.13, 0.05], [0.11, 0.075], [0, 0.085]], 64, MAT.aluminium);
  // the feed cable, across the stage and out
  m.tube(rep(40, (i): V3 => { const s = i / 39; return [0.3 * Math.sin(s * 5) * s, 0.022, -0.9 - s * 5]; }), 0.022, 8, MAT.rubber);
}

function earth(m: Mesh) {
  const at: V3 = [EARTH[0], 0, EARTH[2]];
  m.lathe(at, [[0, 0], [0.54, 0], [0.54, 0.04], [0.5, 0.08], [0.5, 0.17], [0.47, 0.2], [0.36, 0.2], [0.36, 0.29], [0.33, 0.32], [0, 0.32]], 64, MAT.lacquer);
  m.lathe(at, [[0.5, 0.1], [0.512, 0.11], [0.512, 0.135], [0.5, 0.145]], 64, MAT.brass);
  // sheds of porcelain
  const sheds: P2[] = [[0.1, 0.32]];
  for (let i = 0; i < 7; i++) {
    const y = 0.35 + i * 0.085;
    sheds.push([0.1, y], [0.17, y + 0.01], [0.178, y + 0.022], [0.17, y + 0.032], [0.1, y + 0.055]);
  }
  sheds.push([0.1, 0.96], [0, 0.96]);
  m.lathe(at, sheds, 48, MAT.porcelain);
  m.lathe(at, [[0.11, 0.95], [0.11, 0.98], [0.07, 1.0], [0.05, 1.04], [0.045, 1.2], [0.05, 1.28], [0.09, 1.33], [0.1, 1.36], [0.07, 1.38]], 48, MAT.brass);
  m.sphere(EARTH, EARTH_R, 72, MAT.brass);
}

function rods(m: Mesh) {
  for (let i = 0; i < 6; i++) {
    const a = ((i + 0.5) / 6) * TAU, at: V3 = [Math.cos(a) * ROD_RADIUS, 0, Math.sin(a) * ROD_RADIUS];
    m.lathe(at, [[0, 0], [0.2, 0], [0.2, 0.03], [0.17, 0.06], [0.06, 0.08], [0.03, 0.14], [0.024, 0.2], [0.024, ROD_TOP - 0.16], [0.04, ROD_TOP - 0.13], [0.03, ROD_TOP - 0.08]], 32, MAT.brass);
    m.sphere([at[0], ROD_TOP, at[2]], 0.1, 40, MAT.brass);
  }
}

function ladder(m: Mesh) {
  m.box([0, 0.15, 0], [1.2, 0.26, 0.7], 0.02, MAT.lacquer);
  m.box([0, 0.02, 0], [1.28, 0.04, 0.78], 0.01, MAT.brass);
  m.box([0, 0.29, 0], [1.1, 0.02, 0.6], 0.006, MAT.brass);
  for (const s of [-1, 1]) {
    const sheds: P2[] = [[0.07, 0.3]];
    for (let i = 0; i < 6; i++) { const y = 0.32 + i * 0.09; sheds.push([0.07, y], [0.125, y + 0.014], [0.13, y + 0.026], [0.125, y + 0.036], [0.07, y + 0.06]); }
    sheds.push([0.07, 0.88], [0, 0.88]);
    m.lathe([s * 0.16, 0, 0], sheds, 40, MAT.porcelain);
    m.lathe([s * 0.16, 0, 0], [[0.075, 0.87], [0.075, 0.91], [0.04, 0.93], [0.04, 0.98]], 32, MAT.brass);
    m.tube([[s * 0.16, 0.95, 0], ...rep(40, (i): V3 => { const [x, y] = rail(i / 39); return [s * x, y, 0]; })], 0.024, 14, MAT.copper);
    const [x, y] = rail(1);
    m.sphere([s * x, y + 0.03, 0], 0.062, 32, MAT.brass);
  }
}

function globe(m: Mesh) {
  m.lathe([0, 0, 0], [[0, 0], [0.62, 0], [0.62, 0.05], [0.57, 0.1], [0.56, 0.3], [0.5, 0.42], [0.34, 0.52], [0.28, 0.62], [0.3, 0.72], [0.36, 0.79]], 72, MAT.lacquer);
  m.lathe([0, 0, 0], [[0.36, 0.78], [0.385, 0.8], [0.385, 0.83], [0.35, 0.85]], 72, MAT.brass);
  m.lathe([0, 0, 0], [[0.565, 0.1], [0.58, 0.11], [0.58, 0.13], [0.565, 0.14]], 72, MAT.brass);
  m.lathe([0, 0, 0], [[0.05, 0.8], [0.035, 0.9], [0.028, 1.5], [0.05, 1.6]], 32, MAT.brass);
  m.sphere(GLOBE, 0.17, 56, MAT.brass);
}

/** A flue pipe: a foot, a mouth with its lips, the body. It faces the direction a (radians). */
function pipe(m: Mesh, x: number, y: number, z: number, r: number, h: number, a = Math.PI / 2) {
  const foot = r * 3.2, seg = r > 0.13 ? 28 : 18;
  const id = Math.min(1, Math.abs(x) / 10);
  m.lathe([x, y, z], [[r * 0.28, 0], [r, foot], [r, h], [r * 0.93, h], [r * 0.93, h - r]], seg, MAT.tin, id);
  const c = Math.cos(a), s = Math.sin(a), w = r * 0.62, depth = Math.sqrt(r * r - w * w);
  const out: V3 = [c, 0, s], side: V3 = [-s, 0, c];
  /** A flat plate in front of the pipe: its outline runs along the side and up. */
  const plate = (d: number, pts: P2[], mat: number, lean = 0) => {
    const p = (q: P2): Frame => ({ p: [x + c * d + side[0] * q[0], y + foot + q[1], z + s * d + side[2] * q[0]], out, up: [-c * lean, 1, -s * lean] });
    m.sweep([p(pts[0]), p(pts[1])], [[0, 0], [0, pts[2][1] - pts[1][1]]], mat, id);
  };
  const cut = r * 0.42;
  plate(depth + r * 0.3, [[-w * 0.94, 0], [w * 0.94, 0], [w, cut]], MAT.dark);                     // the mouth
  plate(depth + r * 0.36, [[-w, cut], [w, cut], [w, cut + r * 0.8]], MAT.tin, 0.42);               // upper lip
  plate(depth + r * 0.36, [[-w, -r * 0.5], [w, -r * 0.5], [w, 0]], MAT.tin, -0.3);                 // lower lip
  for (const k of [-1, 1]) {                                                                       // ears
    const q = (d: number): Frame => ({ p: [x + c * d + side[0] * w * k, y + foot - r * 0.25, z + s * d + side[2] * w * k], out: [side[0] * k, 0, side[2] * k], up: [0, 1, 0] });
    m.sweep([q(depth * 0.9), q(depth + r * 0.62)], [[0.004, 0], [0.004, cut + r * 0.4]], MAT.rubber, id);
    m.sweep([q(depth * 0.9), q(depth + r * 0.62)], [[-0.004, cut + r * 0.4], [-0.004, 0]], MAT.rubber, id);
  }
}

const ORGAN_Z = -8.5, SILL = 1.5;

function organ(m: Mesh) {
  // the back of the case
  m.box([0, 5.5, ORGAN_Z - 0.75], [21, 11, 0.1], 0, MAT.wood);
  /** A tower: pipes on a half round, under a crown. */
  const tower = (x: number, R: number, n: number, r: number, h: number) => {
    for (let i = 0; i < n; i++) {
      const a = Math.PI * ((i + 0.5) / n), k = Math.abs(i - (n - 1) / 2) / ((n - 1) / 2);
      pipe(m, x + Math.cos(a) * (R - r), SILL + 0.12, ORGAN_Z + Math.sin(a) * (R - r), r, h * (1 - 0.14 * k) - 0.5, a);
    }
    const turn = (p: P2[], mat: number) => m.lathe([x, 0, ORGAN_Z], p, 48, mat, 0, 0, Math.PI);
    const top = SILL + h;
    // plinth and crown
    turn([[R + 0.02, 0], [R + 0.02, 0.12], [R - 0.02, 0.16], [R - 0.02, SILL - 0.22], [R + 0.05, SILL - 0.14], [R + 0.14, SILL - 0.04], [R + 0.14, SILL + 0.1], [R + 0.1, SILL + 0.12], [0, SILL + 0.12]], MAT.wood);
    turn([[R + 0.145, SILL], [R + 0.16, SILL + 0.015], [R + 0.16, SILL + 0.045], [R + 0.145, SILL + 0.06]], MAT.gold);
    turn([[0, top], [R + 0.02, top], [R + 0.02, top + 0.1], [R + 0.1, top + 0.2], [R + 0.22, top + 0.28], [R + 0.22, top + 0.4], [R + 0.1, top + 0.46], [0, top + 0.6]], MAT.wood);
    turn([[R + 0.03, top + 0.02], [R + 0.045, top + 0.035], [R + 0.045, top + 0.07], [R + 0.03, top + 0.085]], MAT.gold);
    turn([[R + 0.22, top + 0.3], [R + 0.24, top + 0.32], [R + 0.24, top + 0.36], [R + 0.22, top + 0.38]], MAT.gold);
    // posts that carry the crown, carved panels below
    for (const s of [-1, 1]) m.box([x + s * (R + 0.02), SILL + h / 2, ORGAN_Z - 0.02], [0.14, h, 0.2], 0.02, MAT.wood);
    for (let i = 0; i < 5; i++) {
      const a = Math.PI * ((i + 0.5) / 5), w = (Math.PI * R) / 5 - 0.12;
      frame([x + Math.cos(a) * R, 0.72, ORGAN_Z + Math.sin(a) * R], w, 0.8, a);
    }
  };
  /** A raised frame on a panel, facing the direction a. */
  const frame = (at: V3, w: number, h: number, a: number) => {
    const out: V3 = [Math.cos(a), 0, Math.sin(a)], side: V3 = [-out[2], 0, out[0]];
    const p = (x: number, y: number): V3 => [at[0] + side[0] * x + out[0] * 0.01, at[1] + y, at[2] + side[2] * x + out[2] * 0.01];
    const c = [p(-w / 2, -h / 2), p(w / 2, -h / 2), p(w / 2, h / 2), p(-w / 2, h / 2)];
    c.forEach((q, i) => m.tube([q, c[(i + 1) % 4]], 0.018, 6, MAT.gold));
  };
  /** A flat field of pipes between two towers. */
  const flat = (x0: number, x1: number, n: number, h0: number, h1: number, r: number) => {
    const w = x1 - x0, mid = (x0 + x1) / 2, aw = Math.abs(w);
    for (let i = 0; i < n; i++) {
      const s = (i + 0.5) / n;
      pipe(m, x0 + w * s, SILL + 0.12, ORGAN_Z + 0.2, r, h0 + (h1 - h0) * s * s);
    }
    m.box([mid, SILL / 2 - 0.1, ORGAN_Z + 0.1], [aw, SILL - 0.2, 0.5], 0.01, MAT.wood);
    m.box([mid, SILL, ORGAN_Z + 0.16], [aw, 0.24, 0.74], 0.04, MAT.wood);
    m.tube([[x0, SILL + 0.03, ORGAN_Z + 0.535], [x1, SILL + 0.03, ORGAN_Z + 0.535]], 0.02, 8, MAT.gold);
    const k = Math.max(1, Math.round(aw / 0.9));
    for (let i = 0; i < k; i++) frame([x0 + (w * (i + 0.5)) / k, 0.66, ORGAN_Z + 0.35], aw / k - 0.16, 0.8, Math.PI / 2);
    // the bent rail over the pipe tops
    m.tube(rep(20, (i): V3 => { const s = i / 19; return [x0 + w * s, SILL + 0.2 + h0 + (h1 - h0) * s * s + 0.12, ORGAN_Z + 0.16]; }), 0.055, 10, MAT.wood);
    m.tube(rep(20, (i): V3 => { const s = i / 19; return [x0 + w * s, SILL + 0.2 + h0 + (h1 - h0) * s * s + 0.15, ORGAN_Z + 0.215]; }), 0.016, 6, MAT.gold);
  };
  tower(0, 1.12, 7, 0.2, 5.9);
  for (const s of [-1, 1]) {
    flat(s * 1.2, s * 3.1, 10, 4.1, 3.1, 0.082);
    tower(s * 3.9, 0.74, 5, 0.16, 5);
    flat(s * 4.7, s * 6.9, 12, 3.2, 4.4, 0.08);
    tower(s * 8.1, 1.14, 7, 0.21, 7.2);
  }
}

function sides(m: Mesh) {
  for (const s of [-1, 1]) {
    m.box([s * 10.4, 6, -2], [0.2, 12, 15], 0, MAT.wood);
    for (let i = 0; i < 6; i++) {
      const z = -8 + i * 2.5;
      m.box([s * 10.2, 5.5, z], [0.3, 11, 0.42], 0.03, MAT.wood);
      m.box([s * 10.16, 0.5, z], [0.34, 1, 0.52], 0.03, MAT.wood);
      m.box([s * 10.14, 3.4, z], [0.3, 0.12, 0.5], 0.03, MAT.gold);
    }
    for (let i = 0; i < 5; i++) {
      const z = -6.75 + i * 2.5, x = s * 10.27;
      const c: V3[] = [[x, 1.2, z - 0.8], [x, 1.2, z + 0.8], [x, 3.1, z + 0.8], [x, 3.1, z - 0.8]];
      c.forEach((q, k) => m.tube([q, c[(k + 1) % 4]], 0.02, 6, MAT.gold));
    }
  }
}

/** The line of a balcony: along the side walls and round the back of the hall. */
function horseshoe(y: number, grow: number, step: number): Frame[] {
  const rx = 9.2 + grow, rz = 8 + grow, z0 = 6, zc = 11, pts: V3[] = [];
  for (let z = z0; z < zc; z += step) pts.push([-rx, y, z]);
  const n = Math.round((Math.PI * (rx + rz)) / 2 / step);
  for (let i = 0; i <= n; i++) { const a = Math.PI * (1 - i / n); pts.push([Math.cos(a) * rx, y, zc + Math.sin(a) * rz]); }
  for (let z = zc - step; z >= z0; z -= step) pts.push([rx, y, z]);
  return pts.map((p, i): Frame => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[2] - a[2]);
    return { p, out: [(b[2] - a[2]) / l, 0, -(b[0] - a[0]) / l], up: [0, 1, 0] }; // towards the hall
  });
}

function auditorium(m: Mesh) {
  const lamps: V3[] = [];
  const lamp = (p: V3, r: number) => {
    m.sphere(p, r, 12, MAT.lamp, (lamps.length * 0.618) % 1);
    lamps.push(p);
  };
  const before = m.vertices;
  for (let t = 0; t < 3; t++) {
    const line = horseshoe(2.7 + t * 2.5, t * 0.35, 0.24);
    m.sweep(line, [[-2.6, -0.1], [-0.05, -0.1], [0, -0.06], [0.06, 0.02], [0.13, 0.16], [0.15, 0.34], [0.11, 0.52], [0.04, 0.66]], MAT.plaster);
    m.sweep(line, [[0.04, 0.66], [0.11, 0.67], [0.12, 0.7], [0.11, 0.73], [0.04, 0.74]], MAT.gold);
    m.sweep(line, [[0.06, -0.04], [0.085, -0.02], [0.085, 0.01], [0.06, 0.03]], MAT.gold);
    m.sweep(line, [[0.06, 0.735], [0.04, 0.8], [-0.04, 0.82], [-0.14, 0.8], [-0.14, 0.3]], MAT.velvet);
    for (let i = 4; i < line.length - 4; i += 5) {
      const { p, out } = line[i], at = (d: number, h: number): V3 => [p[0] + out[0] * d, p[1] + h, p[2] + out[2] * d];
      m.tube([at(0.12, 0.22), at(0.22, 0.2), at(0.26, 0.3), at(0.26, 0.37)], 0.012, 6, MAT.gold);
      lamp(at(0.26, 0.42), 0.052);
    }
  }
  // the wall behind the tiers, with pilasters of plaster
  const wall = horseshoe(0, 2.6, 0.5);
  m.sweep(wall, rep(14, (i): P2 => [0, -1 + i]), MAT.velvet);
  for (let i = 2; i < wall.length; i += 6) {
    const { p, out } = wall[i];
    m.lathe([p[0] + out[0] * 0.1, 0, p[2] + out[2] * 0.1], [[0.17, -1], [0.15, 11.4], [0.24, 11.7], [0.24, 12]], 14, MAT.plaster);
  }
  // the ceiling: a ring of gold around the chandelier
  m.lathe([0, 12, 11], [[0, 1.7], [1.6, 1.6], [4.2, 1.2], [6.8, 0.3], [7, 0.02], [14, 0]], 72, MAT.plaster);
  m.lathe([0, 12, 11], circle(6.9, 0, 0.12, 10), 90, MAT.gold);
  m.lathe([0, 12, 11], circle(4.2, 1.15, 0.07, 10), 90, MAT.gold);
  const ch: V3 = [0, 9.6, 11];
  m.tube([[0, 13.6, 11], [0, 9, 11]], 0.03, 8, MAT.gold);
  for (const [r, y, n] of [[1.75, 0, 24], [1.2, 0.55, 16], [0.65, 1.05, 9]] as const) {
    m.lathe([ch[0], ch[1] + y, ch[2]], circle(r, 0, 0.03, 8), 64, MAT.gold);
    for (let i = 0; i < n; i++) { const a = (i / n) * TAU; lamp([ch[0] + Math.cos(a) * r, ch[1] + y + 0.13, ch[2] + Math.sin(a) * r], 0.06); }
  }
  // the stalls: rows of seats on a rising floor
  for (let r = 0; r < 11; r++) {
    const z = 8.6 + r * 0.98, y = -1 + 0.085 * r, half = Math.min(7.6, 7.6 * Math.sqrt(Math.max(0, 1 - ((z - 9) / 11.5) ** 2)));
    m.box([0, y - 0.05, z + 0.1], [20, 0.1, 1], 0, MAT.dark);
    const n = Math.floor((half * 2) / 0.6);
    for (let i = 0; i < n; i++) {
      const x = (i - (n - 1) / 2) * 0.6;
      if (Math.abs(x) < 0.5) continue; // the aisle
      m.box([x, y + 0.62, z + 0.2], [0.5, 0.62, 0.1], 0.04, MAT.velvet);
      m.box([x, y + 0.42, z - 0.02], [0.46, 0.12, 0.42], 0.04, MAT.velvet);
      m.box([x - 0.28, y + 0.4, z], [0.05, 0.5, 0.44], 0.02, MAT.wood);
    }
  }
  bake(m, before, lamps);
}

/** The light of the lamps on everything around them, into the free value of the vertices. */
function bake(m: Mesh, from: number, lamps: V3[]) {
  for (let i = from; i < m.vertices; i++) {
    const o = i * 4;
    if (m.pos[o + 3] === MAT.lamp) continue;
    const x = m.pos[o], y = m.pos[o + 1], z = m.pos[o + 2], nx = m.nrm[o], ny = m.nrm[o + 1], nz = m.nrm[o + 2];
    let e = 0;
    for (const l of lamps) {
      const dx = l[0] - x, dy = l[1] - y, dz = l[2] - z, d2 = dx * dx + dy * dy + dz * dz + 0.02;
      if (d2 > 60) continue;
      const c = dx * nx + dy * ny + dz * nz;
      if (c > 0) e += c / (d2 * Math.sqrt(d2));
    }
    m.nrm[o + 3] = Math.min(1, e / BAKE_RANGE);
  }
}
/** The free value 0..1 of the auditorium stands for this much light. */
export const BAKE_RANGE = 12;

export function buildHall(): HallModel {
  const mesh = new Mesh();
  const ranges = {} as HallModel['ranges'];
  const build: Record<Part, (m: Mesh) => void> = {
    floor: m => { m.box([0, -0.5, -1.25], [20.8, 1, 16.5], 0.03, MAT.floor); },
    organ, sides, auditorium, coil, earth, rods, ladder, globe,
  };
  for (const p of PARTS) {
    const first = mesh.idx.length;
    build[p](mesh);
    ranges[p] = [first, mesh.idx.length - first];
  }
  return { mesh, ranges };
}
