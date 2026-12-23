import { clamp, mix, type Score } from './kinetic/score';

/** Levels of a number of bands, each between its own recent low and high: loud music would stay at the top. */
export class BandLevels {
  readonly value: Float32Array;
  private readonly low: Float32Array;
  private readonly high: Float32Array;
  /** fall: seconds. hold: how much a steady tone counts beside what moves. */
  constructor(size: number, private readonly fall: number, private readonly hold = 0.36) {
    this.value = new Float32Array(size);
    this.low = new Float32Array(size).fill(1);
    this.high = new Float32Array(size);
  }
  update(s: Score, n: number, dt: number) {
    const up = Math.exp(-dt / 5), down = Math.exp(-dt / 3), fall = Math.exp(-dt / this.fall);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v = Math.max(v, s.at(0.015 + (i + k / 4) / n * 0.85));
      const high = this.high[i] = Math.max(v, mix(v, this.high[i], up)), low = this.low[i] = Math.min(v, mix(v, this.low[i], down));
      const swing = clamp((v - low) / Math.max(high - low, 0.12));
      this.value[i] = Math.max((0.98 - this.hold) * swing ** 1.5 * Math.min(1, high * 1.4) + this.hold * v ** 2.2, this.value[i] * fall);
    }
  }
}
