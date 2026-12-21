import { describe, expect, it } from 'vitest';
import { rmsLevel, softLevel } from '../../src/visualizers/lib/audio';
import { DashboardLevels } from '../../src/visualizers/lib/dashboardLevels';

describe('continuous visual levels', () => {
  it('preserves quiet detail and keeps increasing through the top of the sensitivity range', () => {
    expect(softLevel(0)).toBe(0);
    expect(softLevel(0.35)).toBe(0.35);
    expect(softLevel(0.7)).toBe(0.7);
    for (let i = 1; i <= 300; i++) {
      const value = softLevel(i / 100);
      expect(value).toBeGreaterThan(softLevel((i - 1) / 100));
      expect(value).toBeLessThan(1);
    }
  });

  it('keeps RMS changes visible above 0.2, where the old smoke effect stopped responding', () => {
    expect(rmsLevel(0.35, 1) - rmsLevel(0.2, 1)).toBeGreaterThan(0.2);
    expect(rmsLevel(0.5, 1)).toBeGreaterThan(rmsLevel(0.35, 1));
    expect(rmsLevel(1, 3)).toBeLessThan(1);
  });

  it('measures separate frequency ranges and takes master level from RMS', () => {
    const d = new DashboardLevels();
    const audio = {
      bands: { sub: 0.1, bass: 0.2, lowMid: 0.3, mid: 0.4, highMid: 0.5, treble: 0.6 },
      level: { rms: 0, peak: 0 }, silent: false,
    };
    d.update(audio, 1, 1 / 60);
    expect(d.bands).toEqual(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]));
    expect(d.meters).toEqual(new Float32Array([0.1, 0.4, 0.6, 0]));
    audio.level.rms = 0.25;
    for (let i = 0; i < 60; i++) d.update(audio, 1, 1 / 60);
    expect(d.meters[3]).toBeCloseTo(rmsLevel(0.25, 1));
    audio.silent = true;
    d.update(audio, 3, 1 / 60);
    expect([...d.meters, ...d.bands].every(x => x === 0)).toBe(true);
  });

  it('shows variation in every meter throughout a loud passage', () => {
    const d = new DashboardLevels();
    const readings = Array.from({ length: 4 }, () => [] as number[]);
    for (let i = 0; i < 240; i++) {
      const pulse = (1 + Math.cos(i * Math.PI / 15)) / 2;
      const audio = {
        bands: { sub: 0.7 + 0.25 * pulse, bass: 0.9, lowMid: 0.8, mid: 0.65 + 0.2 * pulse,
          highMid: 0.7, treble: 0.45 + 0.3 * pulse },
        level: { rms: 0.21 + 0.19 * pulse, peak: 1 }, silent: false,
      };
      d.update(audio, 1, 1 / 60);
      if (i >= 60) d.meters.forEach((value, j) => readings[j].push(value));
    }
    for (const series of readings) {
      expect(Math.max(...series)).toBeLessThan(0.99);
      expect(Math.max(...series) - Math.min(...series)).toBeGreaterThan(0.08);
    }
  });
});
