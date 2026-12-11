import { describe, expect, it } from 'vitest';
import { modeShape, plateModes, type PlateShape } from '../../src/visualizers/lib/plateModes';

const isotropic = [1, 1, 0.3, 1.4] as const;
const square: PlateShape = { hx: 1, hy: 1, outline: (x, y) => Math.max(Math.abs(x), Math.abs(y)) - 1, symmetricX: true, stiffness: isotropic };
const disc: PlateShape = { hx: 1, hy: 1, outline: (x, y) => Math.hypot(x, y) - 1, symmetricX: true, stiffness: isotropic };

describe('plateModes', () => {
  it('finds the published frequencies of a free square plate', () => {
    // Leissa (1973), v = 0.3, omega a² sqrt(rho / D) with side a = 2
    const f = plateModes(square, 12).slice(0, 5).map(m => m.omega * 4);
    [13.49, 19.79, 24.43, 35.02, 35.02].forEach((want, i) => expect(Math.abs(f[i] / want - 1)).toBeLessThan(0.02));
  });

  it('finds the published frequencies of a free disc, without spurious modes', () => {
    // v = 0.3: 5.358 (two diameters, twice), 9.003 (one circle), 12.439 (three diameters, twice)
    const f = plateModes(disc, 12).slice(0, 5).map(m => m.omega);
    [5.36, 5.36, 9.0, 12.44, 12.44].forEach((want, i) => expect(Math.abs(f[i] / want - 1)).toBeLessThan(0.03));
  });

  it('draws the cross of the first square figure', () => {
    const n = 32, w = modeShape(plateModes(square, 8)[0], n);
    const at = (x: number, y: number) => w[y * n + x];
    expect(at(0, 0) * at(n - 1, n - 1)).toBeGreaterThan(0);
    expect(at(0, 0) * at(n - 1, 0)).toBeLessThan(0);
    expect(Math.abs(at(16, 4) / at(0, 0))).toBeLessThan(0.1);
  });
});
