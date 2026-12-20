import { Mesh, cross, sub, norm as unit, type P2, type V3 } from '../mesh';

export const ROWS = 4, COLUMNS = 8;
export const SLABS = ROWS * COLUMNS;

/** Coordinates in metres. The nave extends along +Z from the moving wall. */
export function masonry() {
  const mesh = new Mesh(), pivots: P2[] = [];
  let seed = 7463;
  const rand = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296;
  const signed = () => 2 * rand() - 1;

  function facet(a: V3, b: V3, c: V3, material: number, id: number) {
    const n = unit(cross(sub(b, a), sub(c, a)));
    const k = mesh.vertices;
    for (const p of [a, b, c]) {
      mesh.pos.push(...p, material);
      mesh.nrm.push(...n, id);
    }
    mesh.idx.push(k, k + 1, k + 2);
  }

  // Cut both neighbours from the same recursively chipped edge. The centre
  // joint is a natural fracture, the other joints follow the mason's chisel.
  function edge(a: P2, b: P2, rough: number, depth = 3): P2[] {
    if (!depth) return [a, b];
    const x = b[0] - a[0], y = b[1] - a[1], d = rough * signed();
    const m: P2 = [a[0] + x * 0.5 - y * d, a[1] + y * 0.5 + x * d];
    return [...edge(a, m, rough, depth - 1).slice(0, -1), ...edge(m, b, rough, depth - 1)];
  }
  const knots = Array.from({ length: ROWS + 1 }, (_, j) =>
    [-27, -16, -10, -5.3, 0, 5.3, 10, 16, 27].map((x, i): P2 => [
      x + signed() * (i === 4 ? 0.74 : 1.15),
      j === 0 ? -0.75 : j === ROWS ? 34 : j * 8 + 1.6 * signed(),
    ]));
  const vertical = knots.slice(1).map((row, j) => row.map((b, i) => edge(knots[j][i], b, i === 4 ? 0.1 : 0.014, i === 4 ? 5 : 3)));
  const horizontal = knots.map(row => row.slice(1).map((b, i) => edge(row[i], b, 0.018)));
  for (let j = 0; j < ROWS; j++) for (let i = 0; i < COLUMNS; i++) {
    const path = [horizontal[j][i], vertical[j][i + 1], [...horizontal[j + 1][i]].reverse(), [...vertical[j][i]].reverse()]
      .flatMap(segment => segment.slice(0, -1));
    const corners = [knots[j][i], knots[j][i + 1], knots[j + 1][i], knots[j + 1][i + 1]];
    const [x, y] = [0, 1].map(k => corners.reduce((sum, p) => sum + p[k], 0) / 4);
    const id = pivots.length;
    pivots.push([x, y]);
    const depth = 1.35 + rand() * 0.65, tilt = signed() * 0.07;
    const ring = path.map(([px, py]) => {
      const dx = x - px, dy = y - py, jag = Math.abs(px) < 2;
      const at = (shrink: number, z: number): V3 => [px + dx * shrink, py + dy * shrink, z];
      const z = depth + tilt * dx + signed() * 0.024;
      // Fractures recede into both ends of a joint, leaving no fan-shaped
      // protrusion where a vertical crack crosses a horizontal joint.
      const chip = jag ? Math.min(1, (4.8 - Math.abs(dy)) * .42) : 0;
      const notch = Math.max(0, chip) * (0.76 + .2 * Math.sin(py * 7) + .1 * signed());
      return [at(0.002, 0), at(.007 + .013 * notch, z * (.88 - .57 * notch)),
        at(.013 + rand() * .012 + .121 * notch, z - .047 - notch * (.21 + .23 * rand())),
        at(.026 + rand() * .016 + .171 * notch, z)];
    });
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k], b = ring[(k + 1) % ring.length];
      facet([x, y, depth], a[3], b[3], 1, id);
      facet([x, y, 0], b[0], a[0], 2, id);
      for (let l = 0; l < 3; l++) {
        facet(a[l], b[l], a[l + 1], 2, id);
        facet(b[l], b[l + 1], a[l + 1], 2, id);
      }
    }
  }

  // Recessed stone backing shields the peripheral joints from the light well.
  for (const side of [-1, 1]) {
    mesh.box([side * 18.5, 16, -2.2], [22, 38, 1.4], 0, 4);
    mesh.box([side * 24, 16, 29], [2, 34, 63], 0, 4);
    // The returns of the portal stand clear of the moving wall.
    const pier = side * 9.8;
    for (const [y, w, h] of [[.28, 3.25, .56], [.79, 2.92, .46], [1.12, 2.7, .2],
      [23.65, 2.72, .6], [24.36, 3.18, .82], [28.4, 3.58, 7.3]]) {
      mesh.box([pier, y, 4.3], [w, h, w], .045, 4, .52);
    }
    for (let j = 0; j < 5; j++) mesh.box([pier, 1.22 + 4.43 * (j + .5), 4.3], [2.4, 4.43, 2.4], .05, 4, j * .23);
    for (const across of [-.97, .97]) {
      mesh.box([pier + across, 12.31, 5.51], [.18, 22.18, .11], .021, 4);
    }
    for (let b = 0; b < 7; b++) {
      const z = 6.6 + 8 * b, x = side * 16;
      // Pilasters, stepped bases, capitals and lintels.
      for (const [y, w, h] of [[0.35, 4.65, 0.7], [0.88, 4.25, 0.36], [1.32, 3.9, 0.54],
        [25.9, 3.85, 0.8], [26.65, 4.3, 0.7], [27.6, 4.9, 1.2], [30.1, 5.3, 4]]) {
        mesh.box([x, y, z], [w, h, w], 0.065, 4, rand());
      }
      for (let k = 0; k < 5; k++) mesh.box([x, 1.59 + (k + 0.5) * 4.79, z], [3.4, 4.79, 3.4], 0.066, 4, rand());
      mesh.box([x, 29.8, z + 4], [4.1, 4.2, 8], 0.08, 4);
      mesh.box([side * 21, 2.92, z], [5, 5.85, 8], 0.045, 4);
      mesh.box([side * 20.7, 5.98, z], [5.6, 0.28, 8], 0.04, 3);
      mesh.box([side * 18.14, 7.18, z], [0.085, 0.08, 8], 0, 5);
      for (let k = 0; k < 4; k++) mesh.box([side * 18.14, 6.65, z + 2 * k - 4], [0.052, 1.09, 0.052], 0, 5);
    }
    for (let i = 0; i < 32; i++) {
      const h = 6.12 * (i + 1) / 32;
      mesh.box([side * 17, h / 2, 10 + i * 0.38], [2.96, h, 0.38], 0.018, 3, rand());
    }
  }
  for (let i = 0; i < 7; i++) {
    mesh.box([0, 30.75, i * 8 + 6.6], [48, 3.5, 3.7], 0.11, 4);
    mesh.box([0, 32.5, i * 8 + 4], [48, 1.2, 8], 0.04, 4);
  }
  mesh.box([0, 16, 56], [49, 34, 2], 0, 4);
  mesh.box([0, -0.42, 26], [49, 0.54, 60], 0, 4);
  for (let k = 0; k < 20; k++) for (let j = -6; j <= 6; j++) {
    mesh.box([4 * j, -0.11, k * 3 + 0.5], [3.99, 0.22, 2.99], 0.018, 3, rand());
  }

  // Fragments at the foot of the wall and the column bases.
  for (let i = 0; i < 640; i++) {
    const r = 0.016 + 0.38 * rand() ** 5;
    const x = signed() * 21, z = 1.75 + rand() ** 2 * (r < 0.1 ? 11 : 2.45);
    const crown: V3 = [x + r * signed() * 0.44, r * (0.32 + rand()), z + r * signed() * 0.5];
    const base = Array.from({ length: 5 }, (_, j): V3 => {
      const angle = j * Math.PI * 0.4;
      return [x + r * Math.cos(angle), r * (0.04 + rand() * 0.27), z - r * Math.sin(angle)];
    });
    for (let j = 0; j < 5; j++) {
      const a = base[j], b = base[(j + 1) % 5], c: V3 = [a[0], -0.02, a[2]], d: V3 = [b[0], -0.02, b[2]];
      const cap = (p: V3): V3 => [p[0] * .38 + crown[0] * .62, crown[1] * .86 + p[1] * .14, p[2] * .38 + crown[2] * .62];
      const e = cap(a), f = cap(b);
      facet(crown, e, f, 6, i);
      facet(e, a, b, 6, i);
      facet(e, b, f, 6, i);
      facet(a, c, b, 6, i);
      facet(c, d, b, 6, i);
    }
  }
  return { mesh, pivots };
}
