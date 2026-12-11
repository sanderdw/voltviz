import { describe, expect, it } from 'vitest';
import { circle, Mesh } from '../../src/visualizers/lib/mesh';

/** Volume by the divergence theorem: positive only when the triangles are closed and face outwards. */
function volume(m: Mesh): number {
  let v = 0;
  for (let i = 0; i < m.idx.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => m.pos.slice(m.idx[i + k] * 4, m.idx[i + k] * 4 + 3));
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  return v;
}

/** The smallest dot product between a triangle's plane and its vertex normals. */
function worstNormal(m: Mesh): number {
  let worst = 1;
  for (let i = 0; i < m.idx.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => m.pos.slice(m.idx[i + k] * 4, m.idx[i + k] * 4 + 3));
    const u = b.map((x, k) => x - a[k]), w = c.map((x, k) => x - a[k]);
    const g = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(...g);
    for (let k = 0; k < 3; k++) {
      const n = m.nrm.slice(m.idx[i + k] * 4, m.idx[i + k] * 4 + 3);
      worst = Math.min(worst, (g[0] * n[0] + g[1] * n[1] + g[2] * n[2]) / l);
    }
  }
  return worst;
}

describe('Mesh', () => {
  it('closes a chamfered box', () => {
    const m = new Mesh();
    m.box([1, 2, 3], [2, 1, 1], 0.1, 0);
    // the box without a prism of b²/2 along the 12 edges; the corners give a little back
    expect(volume(m)).toBeGreaterThan(2 - 16 * 0.005);
    expect(volume(m)).toBeLessThan(2 - 12 * 0.005);
    expect(worstNormal(m)).toBeGreaterThan(0.99);
  });

  it('turns a sphere and a torus with outward normals', () => {
    const s = new Mesh();
    s.sphere([0, 1, 0], 1, 48, 0);
    expect(volume(s)).toBeCloseTo((4 / 3) * Math.PI, 1);
    expect(worstNormal(s)).toBeGreaterThan(0.95);
    const t = new Mesh();
    t.lathe([0, 0, 0], circle(1, 0, 0.25, 32), 64, 0);
    expect(volume(t)).toBeCloseTo(2 * Math.PI * Math.PI * 0.0625, 1);
    expect(worstNormal(t)).toBeGreaterThan(0.95);
  });

  it('keeps hard edges hard and faces a tube outwards', () => {
    const c = new Mesh();
    c.lathe([0, 0, 0], [[0, 0], [1, 0], [1, 2], [0, 2]], 32, 0);
    expect(volume(c)).toBeCloseTo(2 * Math.PI, 1);
    expect(worstNormal(c)).toBeGreaterThan(0.95);
    const t = new Mesh();
    t.tube([[0, 0, 0], [0.5, 0.2, 0], [1, 0.2, 0.4], [1, 1, 0.4]], 0.05, 12, 0);
    expect(worstNormal(t)).toBeGreaterThan(0.3);
  });
});
