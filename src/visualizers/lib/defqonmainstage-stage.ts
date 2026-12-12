/** Mainstage in metres. The apron faces +Z, the wet field is at y=0. */
import { type Frame, Mesh, type P2, type V3 } from './mesh';

const MAT = {
  ground: 0,
  steelDark: 1,
  steelBright: 2,
  speaker: 3,
  ledMain: 4,
  ledWing: 5,
  ledTrim: 6,
  fixture: 7,
  sun: 8,
  blade: 9,
} as const;

export type Part = 'ground' | 'stage' | 'wings' | 'field';

export interface StageRange {
  part: Part;
  offset: number;
  count: number;
}

export interface FlameNozzle {
  pos: V3;
  height: number;
  radius: number;
}

export interface MovingHead {
  pos: V3;
  side: -1 | 1;
  group: number;
}

export interface LaserEmitter {
  pos: V3;
  side: -1 | 1;
  bank: 0 | 1 | 2; // 0 = center arch/altar, 1 = inner wings, 2 = outer wings
}

export interface BlinderPod {
  pos: V3;
  size: number;
}

export interface StageModel {
  pos: Float32Array;
  nrm: Float32Array;
  idx: Uint32Array;
  ranges: Record<Part, StageRange>;
  flames: FlameNozzle[];
  co2: V3[];
  heads: MovingHead[];
  lasers: LaserEmitter[];
  blinders: BlinderPod[];
  strobes: V3[];
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mix3 = (a: V3, b: V3, t: number): V3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Bevelled rectangular profile for sweeping beams and ribs. */
function rectProfile(w: number, h: number, bev: number): P2[] {
  const hw = w * 0.5, hh = h * 0.5, b = Math.min(bev, hw * 0.4, hh * 0.4);
  return [
    [hw - b, -hh], [hw, -hh + b],
    [hw, hh - b], [hw - b, hh],
    [-hw + b, hh], [-hw, hh - b],
    [-hw, -hh + b], [-hw + b, -hh],
    [hw - b, -hh],
  ];
}

/** Sweeps an oriented bevelled beam between two 3D points. */
function strut(m: Mesh, a: V3, b: V3, w: number, h: number, mat: number, extra = 0, bev = 0.04) {
  const dir = norm(sub(b, a));
  let ref: V3 = [0, 0, 1];
  if (Math.abs(dot(dir, ref)) > 0.92) ref = [1, 0, 0];
  const out = norm(cross(dir, ref));
  const up = norm(cross(out, dir));
  const frames: Frame[] = [
    { p: a, out, up },
    { p: b, out, up },
  ];
  m.sweep(frames, rectProfile(w, h, bev), mat, extra);
}

/** Builds an authentic 4-chord open steel box-truss with diagonal cross-bracing between `a` and `b`. */
function boxTruss(
  m: Mesh,
  a: V3,
  b: V3,
  width: number,
  chordR: number,
  bayLen: number,
  chordMat: number,
  braceMat: number,
) {
  const total = len(sub(b, a));
  const dir = norm(sub(b, a));
  let ref: V3 = [0, 0, 1];
  if (Math.abs(dot(dir, ref)) > 0.92) ref = [1, 0, 0];
  const u = norm(cross(dir, ref));
  const v = norm(cross(u, dir));
  const hw = width * 0.5;
  const corners: [number, number][] = [
    [-hw, -hw], [hw, -hw], [hw, hw], [-hw, hw],
  ];
  const at = (t: number, cu: number, cv: number): V3 => [
    a[0] + dir[0] * t + u[0] * cu + v[0] * cv,
    a[1] + dir[1] * t + u[1] * cu + v[1] * cv,
    a[2] + dir[2] * t + u[2] * cu + v[2] * cv,
  ];

  // Four main chords
  for (const [cu, cv] of corners) {
    strut(m, at(0, cu, cv), at(total, cu, cv), chordR * 2, chordR * 2, chordMat, 0, chordR * 0.35);
  }

  // Diagonal web bracing on front/back & side faces
  const bays = Math.max(2, Math.round(total / bayLen));
  const step = total / bays;
  const br = chordR * 0.62;
  for (let i = 0; i < bays; i++) {
    const t0 = i * step, t1 = (i + 1) * step;
    const flip = i & 1;
    // Front & back face diagonals
    for (const cv of [-hw, hw]) {
      const p0 = at(t0, flip ? -hw : hw, cv);
      const p1 = at(t1, flip ? hw : -hw, cv);
      strut(m, p0, p1, br * 2, br * 2, braceMat, 0, br * 0.25);
    }
    // Left & right side diagonals (every other bay to keep polycount lean while visibly latticed)
    for (const cu of [-hw, hw]) {
      const p0 = at(t0, cu, flip ? -hw : hw);
      const p1 = at(t1, cu, flip ? hw : -hw);
      strut(m, p0, p1, br * 2, br * 2, braceMat, 0, br * 0.25);
    }
    // Occasional square collar frame
    if (i === 0 || i === bays - 1 || i % 3 === 0) {
      for (let c = 0; c < 4; c++) {
        const [u0, v0] = corners[c], [u1, v1] = corners[(c + 1) % 4];
        strut(m, at(t0, u0, v0), at(t0, u1, v1), br * 1.8, br * 1.8, braceMat, 0, br * 0.2);
      }
    }
  }
}

/** Point on the Gothic-industrial pointed cathedral arch curve (`s` in 0..1 from base to apex). */
function archPoint(side: -1 | 1, s: number, spanX: number, baseY: number, apexY: number, z: number): V3 {
  // Smooth pointed Gothic curve: rises steeply at the piers, curves gracefully to a dramatic peak
  const a = s * (Math.PI * 0.5);
  const x = side * spanX * Math.pow(Math.cos(a), 0.78);
  const y = baseY + (apexY - baseY) * Math.pow(Math.sin(a), 0.86);
  return [x, y, z];
}

/** Sweeps one bevelled cathedral steel rib + optional inner LED trim strip. */
function buildCathedralRib(
  m: Mesh,
  spanX: number,
  baseY: number,
  apexY: number,
  z: number,
  w: number,
  d: number,
  withTrim: boolean,
  trimId: number,
) {
  const segs = 16;
  for (const side of [-1, 1] as const) {
    const pts: V3[] = [];
    for (let i = 0; i <= segs; i++) {
      pts.push(archPoint(side, i / segs, spanX, baseY, apexY, z));
    }
    const frames: Frame[] = pts.map((p, i) => {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(segs, i + 1)];
      const tan = norm(sub(next, prev));
      const out: V3 = [0, 0, 1];
      const up = norm(cross(out, tan));
      return { p, out, up };
    });
    m.sweep(frames, rectProfile(d, w, 0.08), MAT.steelDark, 0);

    // Metallic bevel flange along the outer spine of the rib
    const outerFrames = frames.map(f => ({
      p: [f.p[0] + f.up[0] * (w * 0.52), f.p[1] + f.up[1] * (w * 0.52), f.p[2]] as V3,
      out: f.out,
      up: f.up,
    }));
    m.sweep(outerFrames, rectProfile(d * 0.55, 0.16, 0.03), MAT.steelBright, 0);

    // Inner glowing pixel-strip trim facing the audience
    if (withTrim) {
      const trimFrames = frames.map(f => ({
        p: [f.p[0] - f.up[0] * (w * 0.53), f.p[1] - f.up[1] * (w * 0.53), f.p[2] + d * 0.35] as V3,
        out: f.out,
        up: f.up,
      }));
      m.sweep(trimFrames, rectProfile(0.18, 0.18, 0.03), MAT.ledTrim, trimId);
    }
  }
}

/** Builds a curved J-shaped hanging line-array PA speaker rig. */
function buildLineArray(m: Mesh, top: V3, count: number, width: number, yaw: number) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const rotY = (v: V3): V3 => [v[0] * cy + v[2] * sy, v[1], -v[0] * sy + v[2] * cy];

  // Bumper frame & bridle rigging chains
  m.box([top[0], top[1] + 0.35, top[2]], [width * 1.05, 0.25, 1.35], 0.04, MAT.steelBright, 0);
  strut(m, [top[0] - width * 0.4, top[1] + 0.45, top[2]], [top[0] - width * 0.4, top[1] + 3.4, top[2]], 0.09, 0.09, MAT.steelBright);
  strut(m, [top[0] + width * 0.4, top[1] + 0.45, top[2]], [top[0] + width * 0.4, top[1] + 3.4, top[2]], 0.09, 0.09, MAT.steelBright);

  let curY = top[1];
  let curZ = top[2];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const tilt = t * t * 0.62; // authentic J-curve downward splay
    const boxH = 0.44;
    const boxD = 0.85;
    const localOff = rotY([0, 0, Math.sin(tilt) * 0.32]);
    const center: V3 = [top[0] + localOff[0], curY - boxH * 0.5, curZ + localOff[2]];
    // Sweep one tilted bevelled speaker cabinet
    const fDir = rotY([0, -Math.sin(tilt), Math.cos(tilt)]);
    const uDir = rotY([0, Math.cos(tilt), Math.sin(tilt)]);
    const rDir = rotY([1, 0, 0]);
    const frames: Frame[] = [
      { p: [center[0] - rDir[0] * width * 0.5, center[1], center[2] - rDir[2] * width * 0.5], out: fDir, up: uDir },
      { p: [center[0] + rDir[0] * width * 0.5, center[1], center[2] + rDir[2] * width * 0.5], out: fDir, up: uDir },
    ];
    m.sweep(frames, rectProfile(boxD, boxH * 0.92, 0.05), MAT.speaker, i / count);
    curY -= boxH * Math.cos(tilt) * 0.98;
    curZ -= boxH * Math.sin(tilt) * 0.72;
  }
}

/** Builds a curved concave LED screen wall facing +Z. */
function buildCurvedLedWall(
  m: Mesh,
  width: number,
  y0: number,
  y1: number,
  centerZ: number,
  curveDepth: number,
  segsX: number,
  mat: number,
  extra: number,
) {
  const frames: Frame[] = [];
  for (let i = 0; i <= segsX; i++) {
    const u = i / segsX;
    const x = (u - 0.5) * width;
    const normX = (u - 0.5) * 2; // -1..1
    const z = centerZ + normX * normX * curveDepth;
    // Tangent along +X, normal pointing forward (+Z) and slightly inward
    const dzdx = (4 * normX * curveDepth) / width;
    const fwd = norm([-dzdx, 0, 1]);
    frames.push({ p: [x, (y0 + y1) * 0.5, z], out: fwd, up: [0, 1, 0] });
  }
  const hh = (y1 - y0) * 0.5;
  // Front glowing screen face only (profile running upward at positive `out` faces outwards = +Z)
  const prof: P2[] = [[0.06, -hh], [0.06, hh]];
  m.sweep(frames, prof, mat, extra);
  // Dark structural backing shell behind the LED cabinets
  const backProf: P2[] = [[-0.55, hh], [-0.55, -hh], [0.04, -hh], [0.04, hh], [-0.55, hh]];
  m.sweep(frames, backProf, MAT.steelDark, 0);
}

/** Builds a vertical wing LED monolith panel with bevelled steel framing and LED trim edges. */
function buildLedTotem(
  m: Mesh,
  cx: number,
  y0: number,
  y1: number,
  cz: number,
  w: number,
  yaw: number,
  totemIdx: number,
) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const right: V3 = [cy, 0, -sy];
  const fwd: V3 = [sy, 0, cy];
  const midY = (y0 + y1) * 0.5;
  const hh = (y1 - y0) * 0.5;
  const pL: V3 = [cx - right[0] * w * 0.5, midY, cz - right[2] * w * 0.5];
  const pR: V3 = [cx + right[0] * w * 0.5, midY, cz + right[2] * w * 0.5];

  // Glowing front LED face (`extra` encodes totem index 0..11 normalized + flag)
  const frames: Frame[] = [
    { p: pL, out: fwd, up: [0, 1, 0] },
    { p: pR, out: fwd, up: [0, 1, 0] },
  ];
  m.sweep(frames, [[0.18, -hh], [0.18, hh]], MAT.ledWing, totemIdx);

  // Structural bevelled dark steel cabinet housing behind screen
  m.sweep(frames, [[-0.5, hh + 0.25], [-0.5, -hh - 0.25], [0.14, -hh - 0.25], [0.14, hh + 0.25], [-0.5, hh + 0.25]], MAT.steelDark, 0);

  // Thin glowing vertical pixel-strip trim along outer vertical frame edges
  for (const s of [-1, 1]) {
    const px = cx + right[0] * s * (w * 0.5 + 0.16) + fwd[0] * 0.22;
    const pz = cz + right[2] * s * (w * 0.5 + 0.16) + fwd[2] * 0.22;
    strut(m, [px, y0, pz], [px, y1, pz], 0.14, 0.14, MAT.ledTrim, 2 + Math.abs(totemIdx), 0.02);
  }
}

/** Builds a moving-head fixture yoke + head housing. */
function buildMovingHead(m: Mesh, pos: V3) {
  m.box([pos[0], pos[1] + 0.22, pos[2]], [0.46, 0.16, 0.42], 0.03, MAT.steelDark, 0);
  m.box([pos[0] - 0.18, pos[1] - 0.02, pos[2]], [0.08, 0.36, 0.12], 0.02, MAT.steelDark, 0);
  m.box([pos[0] + 0.18, pos[1] - 0.02, pos[2]], [0.08, 0.36, 0.12], 0.02, MAT.steelDark, 0);
  m.box([pos[0], pos[1] - 0.12, pos[2] + 0.05], [0.28, 0.28, 0.36], 0.05, MAT.fixture, 0.5);
}

/** Builds a propane flame tower nozzle manifold on the stage apron. */
function buildFlameUnit(m: Mesh, pos: V3) {
  m.box([pos[0], pos[1] + 0.28, pos[2]], [0.78, 0.56, 0.72], 0.06, MAT.steelDark, 0);
  m.box([pos[0], pos[1] + 0.62, pos[2]], [0.36, 0.22, 0.36], 0.04, MAT.steelBright, 0);
  m.box([pos[0], pos[1] + 0.76, pos[2]], [0.22, 0.14, 0.22], 0.02, MAT.fixture, 0.2);
}

/** A polygon with its corners cut off (closed: the first point is repeated at the end). */
function chamfer(poly: P2[], c: number): P2[] {
  const out: P2[] = [];
  poly.forEach((p, i) => {
    const a = poly[(i + poly.length - 1) % poly.length], b = poly[(i + 1) % poly.length];
    const da = Math.hypot(a[0] - p[0], a[1] - p[1]), db = Math.hypot(b[0] - p[0], b[1] - p[1]);
    out.push([p[0] + ((a[0] - p[0]) / da) * c, p[1] + ((a[1] - p[1]) / da) * c], [p[0] + ((b[0] - p[0]) / db) * c, p[1] + ((b[1] - p[1]) / db) * c]);
  });
  out.push(out[0]);
  return out;
}

/** A flat polygon (convex), as a fan. */
function cap(m: Mesh, pts: V3[], n: V3, mat: number, extra = 0) {
  const c: V3 = [0, 0, 0];
  for (const p of pts) for (let i = 0; i < 3; i++) c[i] += p[i] / pts.length;
  const i0 = m.vertices;
  for (const p of [c, ...pts]) { m.pos.push(p[0], p[1], p[2], mat); m.nrm.push(n[0], n[1], n[2], extra); }
  for (let i = 0; i < pts.length; i++) m.idx.push(i0, i0 + 1 + i, i0 + 1 + ((i + 1) % pts.length));
}

// Half-width and heights are shared with the shader, so the chase follows the sloping tips.
export const BLADE_WIDTH = 4.65;
export const BLADES = Array.from({ length: 13 }, (_, i) => {
  const k = i - 6, n = Math.abs(k);
  const height = [38, 32, 33, 25, 26, 18, 19][n];
  return { x: 6.8 * k, z: -13.1 + 0.215 * n * n, tilt: k * 0.059,
    hl: height + (k < 0 ? 3.8 : 0), hr: height + (k > 0 ? 3.8 : 0), apex: k ? 0 : 4.8 };
});

function buildCrown(m: Mesh) {
  const w = BLADE_WIDTH / 2;
  BLADES.forEach((b, i) => {
    const s = Math.sin(b.tilt), c = Math.cos(b.tilt);
    const out: V3 = [c, -s, 0], up: V3 = [s, c, 0];
    const poly: P2[] = [[-w, 0], [w, 0], [w, b.hr]];
    if (b.apex) poly.push([0, b.hl + b.apex]);
    poly.push([-w, b.hl]);
    const prof = chamfer(poly, 0.14);
    const at = (x: number, y: number, dz: number): V3 => [b.x + c * x + s * y, -s * x + c * y, b.z + dz];
    m.sweep([{ p: at(0, 0, -1.15), out, up }, { p: at(0, 0, 0), out, up }], prof, MAT.steelDark);
    cap(m, prof.slice(0, -1).map(([x, y]) => at(x, y, 0)), [0, 0, 1], MAT.blade, i);
    for (const side of [-1, 1]) {
      const h = side < 0 ? b.hl : b.hr;
      strut(m, at(w * side, 1, 0), at(w * side, h, 0), 0.22, 0.24, MAT.steelBright);
      strut(m, at(w * side, h, 0), at(0, (b.hl + b.hr) / 2 + b.apex, 0), 0.18, 0.22, MAT.ledTrim, i);
    }
  });
}

export const FLAME_X = [-31.5, -20.5, -11.4, -4.6, 4.6, 11.4, 20.5, 31.5] as const;
export const SUN_Y = 15.8, RADIUS = 9.65;
function buildSun(m: Mesh) {
  const at = (i: number, r: number, z: number): V3 => {
    const a = i * Math.PI / 48;
    return [Math.cos(a) * r, SUN_Y + Math.sin(a) * r, z];
  };
  const ring = (r: number, z: number) => Array.from({ length: 97 }, (_, i) => at(i, r, z));
  cap(m, ring(RADIUS, -4.85).slice(0, 96), [0, 0, 1], MAT.sun);
  m.tube(ring(RADIUS + 0.27, -4.9), 0.34, 10, MAT.steelDark);
  m.tube(ring(RADIUS + 0.28, -4.55), 0.07, 6, MAT.ledTrim, 1);
  m.tube(ring(RADIUS + 1.35, -5.0), 0.18, 8, MAT.steelBright);
  for (let i = 0; i < 48; i++) {
    const a = at(i * 2, RADIUS + 0.55, -4.9);
    const b = at(i * 2 + 1, RADIUS + 1.35, -5);
    strut(m, a, b, 0.16, 0.14, MAT.steelBright);
    if (i % 2 === 0) m.box(b, [0.26, 0.26, 0.4], 0.04, MAT.ledTrim, i);
  }
}

/** Builds the entire procedural festival mainstage mesh + fixture anchor lists. */
export function buildStage(): StageModel {
  const m = new Mesh();
  const ranges = {} as Record<Part, StageRange>;
  const flames: FlameNozzle[] = [];
  const co2: V3[] = [];
  const heads: MovingHead[] = [];
  const lasers: LaserEmitter[] = [];
  const blinders: BlinderPod[] = [];
  const strobes: V3[] = [];

  const record = (part: Part, fn: () => void) => {
    const offset = m.idx.length;
    fn();
    ranges[part] = { part, offset, count: m.idx.length - offset };
  };

  // --- PART 1: GROUND -------------------------------------------------------------------------
  record('ground', () => {
    // Wide wet festival field plane (y = 0)
    const frames: Frame[] = [
      { p: [-140, 0, -40], out: [0, 0, 1], up: [0, 1, 0] },
      { p: [140, 0, -40], out: [0, 0, 1], up: [0, 1, 0] },
    ];
    m.sweep(frames, [[180, 0], [0, 0]], MAT.ground);
  });

  // --- PART 2: MAIN STAGE CORE, RIBBED CATHEDRAL ARCH, LED WALL & RISER ----------------
  record('stage', () => {
    // Main stage deck plinth (92 m wide, 2.6 m high)
    m.box([0, 1.3, -5.2], [92, 2.6, 11.4], 0.14, MAT.steelDark, 0);
    // Steel deck front fascia lip
    m.box([0, 2.52, 0.55], [92.4, 0.26, 0.45], 0.05, MAT.steelBright, 0);
    // Thin front apron LED accent strip
    m.box([0, 2.34, 0.68], [46, 0.14, 0.12], 0.02, MAT.ledTrim, 0.5);

    // Massive sub-bass speaker wall along the front apron under the deck (dual-18" stacks)
    for (let i = -15; i <= 15; i++) {
      if (Math.abs(i) <= 1) continue; // center tech cable ramp
      const sx = i * 1.48;
      m.box([sx, 0.68, 0.95], [1.34, 1.24, 1.05], 0.06, MAT.speaker, 0.1);
      m.box([sx, 1.78, 0.88], [1.34, 0.92, 0.95], 0.06, MAT.speaker, 0.2);
    }

    // Stepped central support for the curved waveform strip.
    m.box([0, 3.3, -3.2], [13.5, 1.4, 5.2], 0.12, MAT.steelDark, 0);
    m.box([0, 4.5, -2.9], [9.4, 1.2, 4.2], 0.12, MAT.steelDark, 0);
    for (const [y, w] of [[3.92, 13.4], [5.06, 9.3]]) {
      m.box([0, y, -0.5], [w, 0.11, 0.82], 0.035, MAT.steelBright);
      m.box([0, y - 0.09, -0.14], [w - 0.2, 0.075, 0.1], 0.01, MAT.ledTrim, 0.4);
    }
    // Outer steel braces
    for (const s of [-1, 1] as const) {
      strut(m, [s * 7.4, 2.6, -0.5], [s * 4.9, 5.45, -1.0], 0.55, 0.55, MAT.steelBright, 0, 0.06);
      strut(m, [s * 7.8, 2.6, -4.8], [s * 5.1, 5.45, -4.6], 0.45, 0.45, MAT.steelDark, 0, 0.05);
      // Side LED chevron bars
      strut(m, [s * 7.1, 2.75, -0.32], [s * 4.75, 5.35, -0.8], 0.16, 0.16, MAT.ledTrim, 1.0, 0.02);
    }
    // cantilevered front fascia LED screen (live waveform oscilloscope)
    buildCurvedLedWall(m, 7.6, 5.15, 6.45, -1.15, 0.35, 10, MAT.ledWing, -1); // extra = -1 marks fascia
    // Steel cap & rim above fascia
    m.box([0, 6.52, -1.35], [8.1, 0.18, 1.15], 0.04, MAT.steelBright, 0);
    buildSun(m);
    // Recessed Curved Monolith LED Wall (26 m wide × 15.2 m tall inside the cathedral arch)
    buildCurvedLedWall(m, 26.0, 6.4, 21.6, -8.8, 2.2, 22, MAT.ledMain, 0);
    // Structural steel frame & vertical cabinet mullions framing the recessed monolith
    m.box([0, 6.18, -7.8], [26.8, 0.55, 1.8], 0.08, MAT.steelDark, 0);
    m.box([0, 21.85, -7.8], [22.0, 0.55, 1.8], 0.08, MAT.steelDark, 0);

    // THE GREAT RIBBED CATHEDRAL ARCH (5 soaring steel ribs forming a deep vaulted canopy)
    const ribConfigs: [number, number, number, number, number, boolean, number][] = [
      // [spanX, baseY, apexY, z, width, withTrim, trimId]
      [17.4, 2.6, 28.4, -2.8, 1.35, true, 0],
      [16.8, 2.6, 27.6, -4.4, 1.05, false, 0],
      [16.1, 2.6, 26.8, -6.0, 1.15, true, 1],
      [15.4, 2.6, 25.9, -7.6, 0.95, false, 0],
      [14.7, 2.6, 25.0, -9.2, 1.10, true, 2],
    ];
    for (const [spanX, baseY, apexY, z, w, withTrim, trimId] of ribConfigs) {
      buildCathedralRib(m, spanX, baseY, apexY, z, w, 0.95, withTrim, trimId);
    }

    // Longitudinal steel purlins & open diagonal vault bracing linking the 5 ribs
    for (const side of [-1, 1] as const) {
      for (let k = 1; k <= 6; k++) {
        const s = k / 7;
        const pFront = archPoint(side, s, 17.4, 2.6, 28.4, -2.8);
        const pBack = archPoint(side, s, 14.7, 2.6, 25.0, -9.2);
        strut(m, pFront, pBack, 0.34, 0.34, MAT.steelBright, 0, 0.05);
        // Cross diagonal bracing between adjacent purlins on outer vault
        if (k < 6) {
          const s2 = (k + 1) / 7;
          const pFront2 = archPoint(side, s2, 17.4, 2.6, 28.4, -2.8);
          const pMid = mix3(pFront, pBack, 0.5);
          strut(m, pMid, pFront2, 0.16, 0.16, MAT.steelDark, 0, 0.02);
        }
      }
      // Massive cathedral buttress piers anchoring the arch to the deck
      m.box([side * 17.6, 6.2, -5.8], [2.8, 7.6, 7.8], 0.18, MAT.steelDark, 0);
      // Recessed horizontal vents and two inset light rails on each pier.
      for (let k = 0; k < 15; k++) {
        m.box([side * 17.6, 3.2 + k * 0.45, -1.87], [2.26, 0.17, 0.16], 0.04, MAT.steelBright);
      }
      for (const x of [16.48, 18.72]) {
        m.box([side * x, 6.24, -1.77], [0.18, 7.1, 0.18], 0.03, MAT.steelDark);
        m.box([side * x, 6.24, -1.65], [0.075, 6.95, 0.07], 0.01, MAT.ledTrim, 2);
      }
      m.box([side * 16.4, 10.6, -4.2], [1.2, 4.5, 4.2], 0.12, MAT.steelBright, 0);
    }

    // Soaring Central Cathedral Crown Spire & Lattice Finial (y = 28.0 -> 35.8 m)
    boxTruss(m, [0, 27.2, -3.4], [0, 35.4, -4.2], 1.25, 0.11, 1.3, MAT.steelDark, MAT.steelBright);
    for (const s of [-1, 1] as const) {
      // Flanking secondary Gothic pinnacle spires
      strut(m, [s * 4.4, 25.4, -3.0], [s * 2.6, 32.4, -3.6], 0.42, 0.42, MAT.steelDark, 0, 0.06);
      strut(m, [s * 2.6, 32.4, -3.6], [0, 35.2, -4.2], 0.24, 0.24, MAT.steelBright, 0, 0.04);
      strut(m, [s * 9.8, 21.8, -3.0], [s * 6.8, 28.8, -3.6], 0.38, 0.38, MAT.steelDark, 0, 0.05);
      // Glowing spire trim accent
      strut(m, [s * 4.2, 25.6, -2.65], [s * 2.5, 32.1, -3.25], 0.12, 0.12, MAT.ledTrim, 3, 0.02);
    }

    // Cantilevered PA Rigging Arms & 4 J-Shaped Line-Array Speaker Hangs
    for (const s of [-1, 1] as const) {
      // Main L/R line arrays just outside the cathedral arch piers
      boxTruss(m, [s * 16.5, 22.8, -4.2], [s * 20.5, 22.8, -0.8], 0.85, 0.08, 1.2, MAT.steelDark, MAT.steelBright);
      buildLineArray(m, [s * 19.4, 19.2, -1.2], 12, 1.48, s * -0.14);

      // Outfill L/R line arrays on mid-wing gantry
      boxTruss(m, [s * 34.0, 19.5, -2.4], [s * 38.2, 19.5, 1.2], 0.78, 0.07, 1.2, MAT.steelDark, MAT.steelBright);
      buildLineArray(m, [s * 37.2, 16.2, 0.8], 10, 1.32, s * -0.26);
    }

    // Visible Propane Flame Nozzles (8 units along stage front + inner wing risers)

    for (let i = 0; i < FLAME_X.length; i++) {
      const fx = FLAME_X[i];
      const absX = Math.abs(fx);
      const fy = absX < 13 ? 2.6 : absX < 25 ? 3.4 : 2.9;
      const fz = absX < 13 ? 0.1 : absX < 25 ? 0.8 : 2.1;
      if (absX >= 13) m.box([fx, fy / 2, fz], [1.35, fy, 1.4], 0.08, MAT.steelDark);
      buildFlameUnit(m, [fx, fy, fz]);
      flames.push({
        pos: [fx, fy + 0.85, fz],
        height: absX < 13 ? 10.5 : absX < 25 ? 9.2 : 8.2,
        radius: absX < 13 ? 1.45 : 1.25,
      });
    }

    // CO2 Cryo Jet Nozzles (6 front-apron pods angled toward the field)
    for (const cx of [-16.0, -9.2, -3.2, 3.2, 9.2, 16.0]) {
      m.box([cx, 2.75, 0.45], [0.42, 0.34, 0.52], 0.04, MAT.fixture, 0.3);
      co2.push([cx, 2.95, 0.65]);
    }

    // Moving-head fixtures along the cathedral arch & brow
    for (const s of [-1, 1] as const) {
      for (let k = 0; k < 3; k++) {
        const pt = archPoint(s, 0.28 + k * 0.24, 17.4, 2.6, 28.4, -2.2);
        buildMovingHead(m, pt);
        heads.push({ pos: [pt[0], pt[1] - 0.15, pt[2] + 0.2], side: s, group: k });
      }
    }

    // Blinder pods along arch upper ribs
    for (const s of [-1, 1] as const) {
      for (const st of [0.42, 0.72]) {
        const pt = archPoint(s, st, 17.5, 2.6, 28.5, -2.0);
        m.box(pt, [1.25, 0.85, 0.45], 0.06, MAT.fixture, 1.0);
        blinders.push({ pos: [pt[0], pt[1], pt[2] + 0.3], size: 0.72 });
      }
    }
    // Apex blinder cluster
    m.box([0, 28.2, -2.1], [1.6, 0.95, 0.45], 0.06, MAT.fixture, 1.0);
    blinders.push({ pos: [0, 28.2, -1.8], size: 0.88 });

    // Center & inner arch laser emitters
    for (const lx of [-13.5, -8.0, -3.6, 3.6, 8.0, 13.5]) {
      const ly = Math.abs(lx) < 5 ? 6.65 : Math.abs(lx) < 10 ? 22.8 : 17.5;
      const lz = Math.abs(lx) < 5 ? -1.1 : -2.2;
      if (Math.abs(lx) > 5) {
        strut(m, [lx, ly, lz - 0.3], [lx * 1.1, ly + 1.8, -4.5], 0.17, 0.17, MAT.steelDark);
      }
      m.box([lx, ly, lz - 0.12], [0.56, 0.32, 0.45], 0.04, MAT.fixture);
      lasers.push({ pos: [lx, ly, lz + 0.15], side: lx < 0 ? -1 : 1, bank: 0 });
    }

    // Arch rib atomic strobe bars
    for (const s of [-1, 1] as const) {
      for (const st of [0.18, 0.55, 0.85]) {
        const pt = archPoint(s, st, 17.4, 2.6, 28.4, -2.15);
        strobes.push([pt[0], pt[1], pt[2] + 0.25]);
      }
    }
  });

  // --- PART 3: THREE STEPPED OUTWARD-SWEEPING BOX-TRUSS WINGS & VERTICAL LED TOTEMS -----------
  record('wings', () => {
    buildCrown(m);
    for (const s of [-1, 1] as const) {
      // Sweeping amphitheatre curve: outer wings angle slightly forward (+Z) to wrap the field
      const yaw1 = s * -0.14;
      const yaw2 = s * -0.26;
      const yaw3 = s * -0.38;

      // WING 1: Inner Cathedral Buttress Tower (x = ±24.5, h = 23.5 m)
      boxTruss(m, [s * 22.4, 2.6, -4.6], [s * 22.4, 23.8, -4.6], 1.45, 0.11, 1.8, MAT.steelDark, MAT.steelBright);
      boxTruss(m, [s * 27.6, 2.6, -3.6], [s * 27.6, 21.8, -3.6], 1.35, 0.10, 1.8, MAT.steelDark, MAT.steelBright);
      // Raked crown bridge connecting arch to Wing 1
      boxTruss(m, [s * 16.5, 22.4, -4.2], [s * 27.8, 21.2, -3.6], 1.25, 0.10, 1.7, MAT.steelDark, MAT.steelBright);
      boxTruss(m, [s * 17.2, 12.2, -4.5], [s * 27.6, 12.2, -3.6], 0.95, 0.08, 1.6, MAT.steelDark, MAT.steelBright);
      // Diagonal gothic raking strut atop Wing 1
      strut(m, [s * 22.4, 23.8, -4.6], [s * 19.2, 27.6, -4.2], 0.42, 0.42, MAT.steelDark, 0, 0.06);
      // Wing 1 tall vertical LED EQ monolith
      buildLedTotem(m, s * 25.0, 5.2, 20.2, -3.5, 4.2, yaw1, s < 0 ? 1 : 2);

      // WING 2: Mid Industrial Truss Pylon (x = ±35.2, h = 19.2 m)
      boxTruss(m, [s * 32.8, 2.6, -2.0], [s * 32.8, 19.6, -2.0], 1.30, 0.10, 1.8, MAT.steelDark, MAT.steelBright);
      boxTruss(m, [s * 37.8, 2.6, -0.6], [s * 37.8, 17.8, -0.6], 1.20, 0.09, 1.8, MAT.steelDark, MAT.steelBright);
      // Connecting gantry bridge from Wing 1 to Wing 2
      boxTruss(m, [s * 27.6, 18.8, -3.6], [s * 37.8, 17.4, -0.6], 1.15, 0.09, 1.7, MAT.steelDark, MAT.steelBright);
      boxTruss(m, [s * 27.6, 10.2, -3.6], [s * 37.8, 10.2, -0.6], 0.85, 0.07, 1.6, MAT.steelDark, MAT.steelBright);
      // Wing 2 vertical LED EQ totem
      buildLedTotem(m, s * 35.3, 4.8, 16.8, -0.8, 3.8, yaw2, s < 0 ? 3 : 4);

      // WING 3: Outer Swept Buttress Fin (x = ±46.5, h = 14.8 m)
      boxTruss(m, [s * 43.2, 0.0, 1.4], [s * 43.2, 15.2, 1.4], 1.15, 0.09, 1.8, MAT.steelDark, MAT.steelBright);
      boxTruss(m, [s * 49.5, 0.0, 3.8], [s * 51.8, 13.0, 4.6], 1.05, 0.08, 1.8, MAT.steelDark, MAT.steelBright);
      // Swept top fin truss
      boxTruss(m, [s * 37.8, 15.2, -0.6], [s * 51.8, 12.8, 4.6], 1.05, 0.08, 1.7, MAT.steelDark, MAT.steelBright);
      // Diagonal outer stabilizer leg down to the field
      strut(m, [s * 51.8, 12.8, 4.6], [s * 56.5, 0.0, 6.2], 0.45, 0.45, MAT.steelDark, 0, 0.06);
      // Wing 3 vertical LED EQ totem
      buildLedTotem(m, s * 46.4, 3.4, 12.4, 2.8, 3.4, yaw3, s < 0 ? 5 : 6);

      // Wing moving-head beams
      buildMovingHead(m, [s * 25.0, 21.8, -2.9]);
      heads.push({ pos: [s * 25.0, 21.6, -2.7], side: s, group: 3 });
      buildMovingHead(m, [s * 35.3, 18.0, -0.2]);
      heads.push({ pos: [s * 35.3, 17.8, 0.0], side: s, group: 4 });
      buildMovingHead(m, [s * 46.4, 13.6, 3.2]);
      heads.push({ pos: [s * 46.4, 13.4, 3.4], side: s, group: 5 });

      // Wing blinders & laser projectors
      m.box([s * 25.0, 21.2, -2.7], [1.35, 0.78, 0.42], 0.06, MAT.fixture, 1.0);
      blinders.push({ pos: [s * 25.0, 21.2, -2.4], size: 0.75 });
      m.box([s * 35.3, 17.4, 0.1], [1.25, 0.72, 0.42], 0.06, MAT.fixture, 1.0);
      blinders.push({ pos: [s * 35.3, 17.4, 0.4], size: 0.68 });

      lasers.push({ pos: [s * 25.0, 20.6, -2.8], side: s, bank: 1 });
      lasers.push({ pos: [s * 35.3, 17.0, 0.1], side: s, bank: 1 });
      lasers.push({ pos: [s * 46.4, 12.8, 3.4], side: s, bank: 2 });

      // Wing strobe bars
      strobes.push([s * 22.4, 14.5, -3.7]);
      strobes.push([s * 32.8, 12.2, -1.2]);
      strobes.push([s * 43.2, 9.2, 2.2]);
    }
  });

  // --- PART 4: FIELD ELEMENTS (RAILS & DISTANT DELAY/FOH TOWERS) ---------------
  record('field', () => {
    // Short open rails flanking a clear central strip of rain-soaked tarmac.
    for (const side of [-1, 1]) {
      for (let i = 0; i < 8; i++) {
        const x = side * (26 + i * 3);
        m.box([x, 0.53, 5.4], [0.09, 1.06, 0.09], 0.015, MAT.steelBright);
        m.box([x, 0.06, 5.4], [0.22, 0.12, 0.8], 0.025, MAT.steelDark);
        if (i === 7) continue;
        for (const h of [0.34, 1.02]) m.box([x + side * 1.5, h, 5.4], [3, 0.08, 0.09], 0.015, MAT.steelBright);
      }
    }

    // Two distant field delay speaker truss towers (add dramatic depth in wide & aerial shots)
    for (const s of [-1, 1] as const) {
      boxTruss(m, [s * 34, 0, 52], [s * 34, 16.5, 52], 1.25, 0.09, 2.0, MAT.steelDark, MAT.steelBright);
      m.box([s * 34, 15.2, 52.7], [1.4, 3.2, 0.9], 0.06, MAT.speaker, 0.3);
      // Small glowing delay tower marker strip
      strut(m, [s * 34, 4.0, 51.3], [s * 34, 14.5, 51.3], 0.14, 0.14, MAT.ledTrim, 4, 0.02);
    }
  });

  return {
    pos: new Float32Array(m.pos),
    nrm: new Float32Array(m.nrm),
    idx: new Uint32Array(m.idx),
    ranges,
    flames,
    co2,
    heads,
    lasers,
    blinders,
    strobes,
  };
}
