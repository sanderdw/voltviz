/** Fixed-capacity history addressed by absolute frame index (older frames read as 0). */
export class FrameHistory {
  private readonly data: Float64Array;
  readonly capacity: number;
  readonly mask: number;
  /** Absolute index of the next frame to be written. */
  count = 0;

  readonly peaks?: Float64Array;

  constructor(capacity: number, cachePeaks = false) {
    let size = 1;
    while (size < capacity) size <<= 1;
    this.capacity = capacity;
    this.mask = size - 1;
    this.data = new Float64Array(size);
    if (cachePeaks) this.peaks = new Float64Array(size);
  }

  push(v: number): void {
    const idx = this.count;
    const mask = this.mask;
    const data = this.data;
    data[idx & mask] = v;
    this.count = idx + 1;
    const peaks = this.peaks;
    if (peaks) {
      const c = idx - 2;
      if (c >= 0) {
        let m = v > 0 ? v : 0;
        const v1 = data[(c + 1) & mask]; if (v1 > m) m = v1;
        const v0 = data[c & mask]; if (v0 > m) m = v0;
        if (c >= 1) {
          const vm1 = data[(c - 1) & mask]; if (vm1 > m) m = vm1;
          if (c >= 2) {
            const vm2 = data[(c - 2) & mask]; if (vm2 > m) m = vm2;
          }
        }
        peaks[c & mask] = m;
      }
    }
  }

  /** Value at absolute frame index `i`, or 0 when outside the retained window. */
  at(i: number): number {
    if (i < 0 || i >= this.count || i < this.count - this.capacity) return 0;
    return this.data[i & this.mask];
  }

  /** Five-hop maximum, cached for the phase search. Incomplete windows use zero padding. */
  peak5(c: number): number {
    const minCached = this.count - this.capacity + 2;
    if (this.peaks && c >= (minCached > 0 ? minCached : 0) && c + 2 < this.count) {
      return this.peaks[c & this.mask];
    }
    let m = 0;
    const v0 = this.at(c - 2); if (v0 > m) m = v0;
    const v1 = this.at(c - 1); if (v1 > m) m = v1;
    const v2 = this.at(c); if (v2 > m) m = v2;
    const v3 = this.at(c + 1); if (v3 > m) m = v3;
    const v4 = this.at(c + 2); if (v4 > m) m = v4;
    return m;
  }

  /** Linear interpolation at a fractional absolute frame index. */
  interp(x: number): number {
    const i = Math.floor(x);
    const f = x - i;
    return this.at(i) * (1 - f) + this.at(i + 1) * f;
  }

  /** Copy the most recent `n` frames (oldest first) into `out`. */
  latest(n: number, out: Float64Array): void {
    const start = this.count - n;
    const oldest = Math.max(0, this.count - this.capacity);
    const mask = this.mask;
    const data = this.data;
    for (let k = 0; k < n; k++) {
      const idx = start + k;
      out[k] = idx >= oldest && idx < this.count ? data[idx & mask] : 0;
    }
  }
}
