import { describe, expect, it } from 'vitest';
import { VU_STOP, VuNeedle } from '../../src/visualizers/lib/vuNeedle';

const sine = (peak: number) => Float32Array.from({ length: 2048 }, (_, i) => peak * Math.sin(i * Math.PI / 512));
const silence = new Float32Array(2048);

function hold(needle: VuNeedle, samples: Float32Array, seconds: number, fps = 60, sensitivity = 1, speed = 1) {
  let position = 0;
  for (let i = 0; i < Math.round(seconds * fps); i++) position = needle.update(samples, sensitivity, speed, 1 / fps);
  return position;
}

describe('VU needle travel', () => {
  it('leaves room for loud music and follows sensitivity without changing calibration', () => {
    expect(hold(new VuNeedle(), sine(0.4), 1)).toBeCloseTo(80, 2);
    expect(hold(new VuNeedle(), sine(0.5), 1)).toBeCloseTo(100, 2);
    expect(hold(new VuNeedle(), sine(0.5), 1, 60, 0.5)).toBeCloseTo(50, 2);
    expect(hold(new VuNeedle(), sine(0.6), 1)).toBeCloseTo(120, 2);
  });

  it('damps short peaks, including the movement after a peak ends', () => {
    const needle = new VuNeedle();
    let max = needle.update(sine(1), 1, 1, 1 / 30);
    for (let i = 0; i < 30; i++) max = Math.max(max, needle.update(silence, 1, 1, 1 / 30));
    expect(max).toBeGreaterThan(10);
    expect(max).toBeLessThan(30);
  });

  it('stops at +3 VU and returns to the zero percent mark even after overload', () => {
    const needle = new VuNeedle();
    expect(hold(needle, sine(1), 2, 60, 3)).toBeCloseTo(VU_STOP, 6);
    expect(hold(needle, silence, 0.3)).toBeLessThan(8);
    expect(hold(needle, silence, 1)).toBeCloseTo(0, 3);
  });

  it('runs on to the stop of a longer scale', () => {
    expect(hold(new VuNeedle(195), sine(1), 2)).toBeCloseTo(195, 6);
    expect(hold(new VuNeedle(195), sine(0.8), 2)).toBeCloseTo(160, 2);
  });

  it('moves at the selected speed independently of frame rate', () => {
    const reference = sine(0.5);
    const normal = hold(new VuNeedle(), reference, 0.3, 30);
    expect(normal).toBeCloseTo(95, 0);
    expect(hold(new VuNeedle(), reference, 0.3, 120)).toBeCloseTo(normal, 8);
    expect(hold(new VuNeedle(), reference, 0.15, 60, 1, 2)).toBeCloseTo(normal, 8);
  });
});
