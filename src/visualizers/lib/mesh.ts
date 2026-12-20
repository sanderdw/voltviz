/**
 * A small mesh builder for the raw WebGL2 visualizers: everything round, bent or moulded is one
 * primitive, a profile swept along frames (`lathe` and `tube` are sweeps too), plus a box with
 * chamfered edges. Shapes collect in one indexed mesh; each vertex carries a material number and
 * one free value (a baked light, an id).
 */
export type V3 = [number, number, number];
/** A point of a profile: distance along the frame's `out`, and along its `up`. */
export type P2 = readonly [number, number];

/** Where a profile stands: its origin and its two axes (unit vectors, at right angles). */
export interface Frame { p: V3; out: V3; up: V3 }

export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Corners of a profile sharper than this keep their edge, the others are smoothed. */
const CREASE = Math.cos((38 * Math.PI) / 180);

export class Mesh {
  /** x, y, z, material per vertex. */
  readonly pos: number[] = [];
  /** Normal x, y, z and the free value per vertex. */
  readonly nrm: number[] = [];
  readonly idx: number[] = [];

  get vertices() { return this.pos.length / 4; }

  private vertex(p: V3, n: V3, mat: number, extra: number): number {
    this.pos.push(p[0], p[1], p[2], mat);
    this.nrm.push(n[0], n[1], n[2], extra);
    return this.vertices - 1;
  }

  /** A triangle, wound so that its front is on the side its normals point to. */
  private tri(a: number, b: number, c: number) {
    const P = (i: number): V3 => [this.pos[i * 4], this.pos[i * 4 + 1], this.pos[i * 4 + 2]];
    const N = (i: number): V3 => [this.nrm[i * 4], this.nrm[i * 4 + 1], this.nrm[i * 4 + 2]];
    const g = cross(sub(P(b), P(a)), sub(P(c), P(a)));
    if (dot(g, g) < 1e-16) return; // a pole of a lathe, for one
    const na = N(a), nb = N(b), nc = N(c);
    if (dot(g, [na[0] + nb[0] + nc[0], na[1] + nb[1] + nc[1], na[2] + nb[2] + nc[2]]) < 0) this.idx.push(a, c, b);
    else this.idx.push(a, b, c);
  }

  /**
   * Sweeps a profile along the frames. The outside of the profile is on the right-hand side of its
   * direction: a profile that runs upwards at a positive `out` faces outwards.
   */
  sweep(frames: readonly Frame[], profile: readonly P2[], mat: number, extra = 0) {
    const ends = profile.slice(1).map((b, i) => {
      const a = profile[i], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
      return { a, b, n: [dy / l, -dx / l] as P2 };
    });
    const soft = (m: P2, n: P2): P2 => {
      if (m[0] * n[0] + m[1] * n[1] < CREASE) return n;
      const x = m[0] + n[0], y = m[1] + n[1], l = Math.hypot(x, y);
      return [x / l, y / l];
    };
    const closed = Math.hypot(profile[0][0] - profile[profile.length - 1][0], profile[0][1] - profile[profile.length - 1][1]) < 1e-6;
    ends.forEach((s, i) => {
      const before = ends[i - 1] ?? (closed ? ends[ends.length - 1] : undefined);
      const after = ends[i + 1] ?? (closed ? ends[0] : undefined);
      const na = before ? soft(before.n, s.n) : s.n, nb = after ? soft(after.n, s.n) : s.n;
      let pa = -1, pb = -1;
      for (const f of frames) {
        const at = (q: P2): V3 => [0, 1, 2].map(k => f.p[k] + f.out[k] * q[0] + f.up[k] * q[1]) as V3;
        const dir = (q: P2): V3 => norm([0, 1, 2].map(k => f.out[k] * q[0] + f.up[k] * q[1]) as V3);
        const a = this.vertex(at(s.a), dir(na), mat, extra), b = this.vertex(at(s.b), dir(nb), mat, extra);
        if (pa >= 0) { this.tri(pa, a, b); this.tri(pa, b, pb); }
        pa = a; pb = b;
      }
    });
  }

  /** A profile (radius, height) turned around a vertical axis; `from`..`to` turns part of the way. */
  lathe(at: V3, profile: readonly P2[], segments: number, mat: number, extra = 0, from = 0, to = Math.PI * 2) {
    const frames: Frame[] = [];
    for (let i = 0; i <= segments; i++) {
      const a = from + ((to - from) * i) / segments;
      frames.push({ p: at, out: [Math.cos(a), 0, Math.sin(a)], up: [0, 1, 0] });
    }
    this.sweep(frames, profile, mat, extra);
  }

  /** A round tube along a path. */
  tube(path: readonly V3[], radius: number, sides: number, mat: number, extra = 0) {
    let up: V3 = [0, 1, 0];
    const frames = path.map((p, i): Frame => {
      const t = norm(sub(path[Math.min(path.length - 1, i + 1)], path[Math.max(0, i - 1)]));
      if (Math.abs(dot(t, up)) > 0.95) up = Math.abs(t[0]) > 0.7 ? [0, 0, 1] : [1, 0, 0];
      const out = norm(cross(t, up));
      up = norm(cross(out, t)); // carried along, so the tube does not twist
      return { p, out, up };
    });
    this.sweep(frames, circle(0, 0, radius, sides), mat, extra);
  }

  sphere(at: V3, radius: number, segments: number, mat: number, extra = 0) {
    const half = circle(0, 0, radius, segments).slice(0, segments / 2 + 1);
    this.lathe(at, half.map(([x, y]) => [y < -radius + 1e-6 || y > radius - 1e-6 ? 0 : x, y] as P2), segments, mat, extra);
  }

  /** A box around `at` with chamfered edges: the edges are what catches the light. */
  box(at: V3, size: V3, bevel: number, mat: number, extra = 0) {
    const h: V3 = [size[0] / 2, size[1] / 2, size[2] / 2];
    /** The corner with these signs that lies in the face of `axis`. */
    const v = (axis: number, s: V3, n: V3) =>
      this.vertex([0, 1, 2].map(k => at[k] + s[k] * (k === axis ? h[k] : h[k] - bevel)) as V3, n, mat, extra);
    const signs = [-1, 1];
    for (let a = 0; a < 3; a++) {
      const b = (a + 1) % 3, c = (a + 2) % 3;
      const S = (x: number, y: number, z: number): V3 => { const s: V3 = [0, 0, 0]; s[a] = x; s[b] = y; s[c] = z; return s; };
      for (const x of signs) {
        const n = S(x, 0, 0), q = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([y, z]) => v(a, S(x, y, z), n));
        this.tri(q[0], q[1], q[2]);
        this.tri(q[0], q[2], q[3]);
        if (!bevel) continue;
        for (const y of signs) { // the edge between the faces of a and b, along c
          const m = norm(S(x, y, 0));
          const e = [v(a, S(x, y, -1), m), v(a, S(x, y, 1), m), v(b, S(x, y, 1), m), v(b, S(x, y, -1), m)];
          this.tri(e[0], e[1], e[2]);
          this.tri(e[0], e[2], e[3]);
          if (a === 0) for (const z of signs) {
            const s: V3 = [x, y, z], k = norm(s);
            this.tri(v(0, s, k), v(1, s, k), v(2, s, k));
          }
        }
      }
    }
  }
}

/** A circle as a closed profile that starts at the bottom and faces outwards. */
export function circle(x: number, y: number, r: number, segments: number): P2[] {
  return Array.from({ length: segments + 1 }, (_, i): P2 => {
    const a = ((i % segments) / segments) * Math.PI * 2 - Math.PI / 2;
    return [x + Math.cos(a) * r, y + Math.sin(a) * r];
  });
}
