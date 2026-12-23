import { describe, expect, it } from 'vitest';
import { FIGURES, Magnet, OFF, SPIKES } from '../../src/visualizers/lib/ferrofluid';
import { Score } from '../../src/visualizers/lib/kinetic/score';

/** A score as it stands in loud, steady music. */
function loud() {
  const s = new Score();
  Object.assign(s, { step: 1 / 60, level: 0.8, calm: false });
  s.spectrum.forEach((_, i, all) => { all[i] = 0.5 + 0.5 * Math.sin(i); });
  return s;
}
const heights = (m: Magnet) => Array.from({ length: SPIKES }, (_, i) => m.spikes[i * 4 + 2]);

describe('the magnetic liquid', () => {
  it.each(FIGURES)('stands up as a %s, and stays within the picture at any frame rate', figure => {
    for (const dt of [1 / 144, 1 / 60, 0.1]) {
      const m = new Magnet(), s = loud();
      m.held = figure;
      s.step = dt;
      for (let t = 0; t < 3; t += dt) { s.strike = t % 0.5 < dt ? 1 : 0; m.update(s, dt, -1, () => {}); }
      const all = heights(m);
      expect(Math.max(...all)).toBeGreaterThan(0.8);
      expect(Math.max(...all)).toBeLessThanOrEqual(3.3);
      expect(all.every(h => Number.isFinite(h) && h >= 0)).toBe(true);
    }
  });

  it('lies flat after a drop, then throws drops that fall back into the dish', () => {
    const m = new Magnet(), s = loud(), dt = 1 / 60;
    const fallen: number[] = [];
    const run = (seconds: number) => {
      for (let t = 0; t < seconds; t += dt) {
        m.update(s, dt, -1, (x, z) => fallen.push(Math.hypot(x, z)));
        s.dropped = false;
        s.dropAge += dt;
      }
    };
    run(1);
    s.dropped = true;
    s.dropAge = 0;
    run(OFF - 0.1);
    expect(Math.max(...heights(m))).toBeLessThan(0.1);
    run(0.3);
    expect(m.drops.length).toBeGreaterThan(0);
    expect(Math.max(...heights(m))).toBeGreaterThan(1);
    run(3);
    expect(m.drops).toHaveLength(0);
    expect(fallen.length).toBeGreaterThan(0);
    expect(Math.max(...fallen)).toBeLessThan(6); // the rim of the dish
  });
});
