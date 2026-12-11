/**
 * The vibration modes of a thin plate with free edges and any outline, by the method Walter Ritz
 * published in 1909 for Chladni's figures: the modes are sums of products of Legendre
 * polynomials that make the bending energy stationary. Pure maths, no drawing.
 */

export interface PlateShape {
  /** Half size of the box around the plate. */
  hx: number;
  hy: number;
  /** Signed distance to the outline, negative inside. Must be symmetric in y. */
  outline(x: number, y: number): number;
  /** Symmetric in x too: solves faster. */
  symmetricX: boolean;
  /** Bending stiffness along x and y, coupling, twist; isotropic with Poisson's ratio v: 1, 1, v, 2(1 - v). */
  stiffness: readonly [number, number, number, number];
}

export interface PlateMode {
  /** Angular frequency for unit mass per area. */
  omega: number;
  /** Coefficient of P_i(x / hx) P_j(y / hy) at i * (degree + 1) + j. */
  coef: Float64Array;
  degree: number;
}

/** Nodes and weights of the n-point Gauss-Legendre rule on -1..1. */
function gauss(n: number): { x: number[]; w: number[] } {
  const x: number[] = [], w: number[] = [];
  for (let i = 0; i < n; i++) {
    let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5)), slope = 0;
    for (let k = 0; k < 50; k++) {
      let p = 1, before = 0;
      for (let j = 0; j < n; j++) [p, before] = [((2 * j + 1) * z * p - j * before) / (j + 1), p];
      slope = (n * (z * p - before)) / (z * z - 1);
      const d = p / slope;
      z -= d;
      if (Math.abs(d) < 1e-14) break;
    }
    x.push(z);
    w.push(2 / ((1 - z * z) * slope * slope));
  }
  return { x, w };
}

/** P_0..P_degree at x with their first and second derivatives. */
function legendre(degree: number, x: number): [Float64Array, Float64Array, Float64Array] {
  const p = new Float64Array(degree + 1), d = new Float64Array(degree + 1), dd = new Float64Array(degree + 1);
  p[0] = 1;
  if (degree > 0) { p[1] = x; d[1] = 1; }
  for (let n = 1; n < degree; n++) {
    p[n + 1] = ((2 * n + 1) * x * p[n] - n * p[n - 1]) / (n + 1);
    d[n + 1] = d[n - 1] + (2 * n + 1) * p[n];
    dd[n + 1] = dd[n - 1] + (2 * n + 1) * d[n];
  }
  return [p, d, dd];
}

/** Eigenvalues (left on the diagonal of a) and eigenvectors (rows) of a symmetric matrix, by Jacobi rotations. */
function jacobi(a: Float64Array, n: number): Float64Array {
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0, diag = 0;
    for (let i = 0; i < n; i++) {
      diag += a[i * n + i] ** 2;
      for (let j = i + 1; j < n; j++) off += a[i * n + j] ** 2;
    }
    if (off < 1e-18 * diag) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (apq * apq < 1e-24 * Math.abs(a[p * n + p] * a[q * n + q])) continue;
        const h = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = (h < 0 ? -1 : 1) / (Math.abs(h) + Math.hypot(1, h));
        const c = 1 / Math.hypot(1, t), s = t * c;
        for (let k = 0; k < n; k++) {
          const x = a[k * n + p], y = a[k * n + q];
          a[k * n + p] = c * x - s * y;
          a[k * n + q] = s * x + c * y;
        }
        for (let k = 0; k < n; k++) {
          const x = a[p * n + k], y = a[q * n + k];
          a[p * n + k] = c * x - s * y;
          a[q * n + k] = s * x + c * y;
          const vx = v[p * n + k], vy = v[q * n + k];
          v[p * n + k] = c * vx - s * vy;
          v[q * n + k] = s * vx + c * vy;
        }
      }
    }
  }
  return v;
}

/**
 * The modes of the plate in order of frequency, without the rigid movements. `degree` is the
 * highest polynomial degree per axis: the figures are good up to about degree * 0.6 nodal lines.
 */
export function plateModes(shape: PlateShape, degree: number, nodes = 4 * degree): PlateMode[] {
  const { hx, hy, stiffness: [dx, dy, nu, twist] } = shape;
  const rule = gauss(nodes);
  const basis = rule.x.map(x => legendre(degree, x));
  const ax = 1 / hx, ay = 1 / hy, modes: PlateMode[] = [];
  // even and odd functions do not mix: each symmetry class is its own small problem
  const classes: [number | null, number][] = shape.symmetricX ? [[0, 0], [0, 1], [1, 0], [1, 1]] : [[null, 0], [null, 1]];
  for (const [parityX, parityY] of classes) {
    const is: number[] = [], js: number[] = [];
    for (let i = 0; i <= degree; i++) {
      for (let j = parityY; j <= degree; j += 2) {
        if ((parityX === null || i % 2 === parityX) && i + j <= 1.4 * degree) { is.push(i); js.push(j); }
      }
    }
    const n = is.length;
    const K = new Float64Array(n * n), M = new Float64Array(n * n);
    const w = new Float64Array(n), xx = new Float64Array(n), yy = new Float64Array(n), xy = new Float64Array(n);
    for (let a = 0; a < nodes; a++) {
      if (shape.symmetricX && rule.x[a] < 0) continue;
      for (let b = 0; b < nodes; b++) {
        if (rule.x[b] < 0) continue;
        const inside = Math.min(1, Math.max(0, 0.5 - shape.outline(rule.x[a] * hx, rule.x[b] * hy) * nodes * 0.35));
        // outside the outline a trace of stiff, nearly weightless material: without it, functions
        // that are zero on the plate would show up as modes
        const area = rule.w[a] * rule.w[b], mk = area * Math.max(inside, 1e-5), mm = area * Math.max(inside, 1e-9);
        const [px, px1, px2] = basis[a], [py, py1, py2] = basis[b];
        for (let k = 0; k < n; k++) {
          const i = is[k], j = js[k];
          w[k] = px[i] * py[j];
          xx[k] = px2[i] * py[j] * ax * ax;
          yy[k] = px[i] * py2[j] * ay * ay;
          xy[k] = px1[i] * py1[j] * ax * ay;
        }
        for (let r = 0; r < n; r++) {
          const m = mm * w[r], kx = mk * (dx * xx[r] + nu * yy[r]), ky = mk * (dy * yy[r] + nu * xx[r]), kt = mk * twist * xy[r];
          for (let c = 0; c <= r; c++) {
            M[r * n + c] += m * w[c];
            K[r * n + c] += kx * xx[c] + ky * yy[c] + kt * xy[c];
          }
        }
      }
    }
    for (let r = 0; r < n; r++) for (let c = 0; c < r; c++) K[c * n + r] = K[r * n + c];

    // K x = omega^2 M x becomes an ordinary problem with M = R Rᵀ
    const R = new Float64Array(n * n);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c <= r; c++) {
        let s = M[r * n + c];
        for (let k = 0; k < c; k++) s -= R[r * n + k] * R[c * n + k];
        R[r * n + c] = r === c ? Math.sqrt(Math.max(s, 1e-14)) : s / R[c * n + c];
      }
    }
    for (let c = 0; c < n; c++) {
      for (let r = 0; r < n; r++) {
        let s = K[r * n + c];
        for (let k = 0; k < r; k++) s -= R[r * n + k] * K[k * n + c];
        K[r * n + c] = s / R[r * n + r];
      }
    }
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        let s = K[r * n + c];
        for (let k = 0; k < c; k++) s -= R[c * n + k] * K[r * n + k];
        K[r * n + c] = s / R[c * n + c];
      }
    }
    const V = jacobi(K, n);
    for (let m = 0; m < n; m++) {
      const omega2 = K[m * n + m];
      if (!(omega2 > 0.1)) continue;
      const x = new Float64Array(n), coef = new Float64Array((degree + 1) ** 2);
      for (let r = n - 1; r >= 0; r--) {
        let s = V[m * n + r];
        for (let k = r + 1; k < n; k++) s -= R[k * n + r] * x[k];
        x[r] = s / R[r * n + r];
        coef[is[r] * (degree + 1) + js[r]] = x[r];
      }
      modes.push({ omega: Math.sqrt(omega2), coef, degree });
    }
  }
  return modes.sort((a, b) => a.omega - b.omega);
}

/** The displacement of a mode on size x size points over the plate's box (row 0 is y = -hy). */
export function modeShape(mode: PlateMode, size: number): Float32Array {
  const d1 = mode.degree + 1, out = new Float32Array(size * size), half = new Float64Array(size * d1);
  const p = Array.from({ length: size }, (_, a) => legendre(mode.degree, ((a + 0.5) / size) * 2 - 1)[0]);
  for (let a = 0; a < size; a++) {
    for (let j = 0; j < d1; j++) {
      let s = 0;
      for (let i = 0; i < d1; i++) s += p[a][i] * mode.coef[i * d1 + j];
      half[a * d1 + j] = s;
    }
  }
  for (let b = 0; b < size; b++) {
    for (let a = 0; a < size; a++) {
      let s = 0;
      for (let j = 0; j < d1; j++) s += half[a * d1 + j] * p[b][j];
      out[b * size + a] = s;
    }
  }
  return out;
}
