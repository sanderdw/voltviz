export interface PeakPickerOptions {
  /** Frames per second of the input function. */
  frameRate: number;
  /** Length of the adaptive-threshold window before the candidate (seconds). */
  windowS?: number;
  /** Threshold = median + k * mean absolute deviation + delta. */
  k?: number;
  delta?: number;
  /** Frames after the candidate that must be seen before deciding (latency). */
  lookahead?: number;
  /** Frames before the candidate it must dominate. */
  lookbehind?: number;
  /** Minimum time between two peaks (seconds). */
  minIntervalS?: number;
}

/** In-place quickselect: places the k-th smallest value of `a[0..n-1]` at `a[k]`. */
function quickselect(a: Float64Array, n: number, k: number): number {
  let left = 0;
  let right = n - 1;
  while (left < right) {
    const mid = (left + right) >> 1;
    // Median-of-three pivot
    let aL = a[left], aM = a[mid], aR = a[right];
    if (aM < aL) { a[left] = aM; a[mid] = aL; const t = aL; aL = aM; aM = t; }
    if (aR < aL) { a[left] = aR; a[right] = aL; const t = aL; aL = aR; aR = t; }
    if (aR < aM) { a[mid] = aR; a[right] = aM; aM = aR; }
    const pivot = aM;
    let i = left;
    let j = right;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const t = a[i]; a[i] = a[j]; a[j] = t;
        i++;
        j--;
      }
    }
    if (j < k) left = i;
    if (k < i) right = j;
  }
  return a[k];
}

/**
 * Causal adaptive-threshold peak picker. A frame is a peak when it is the local maximum of
 * [c - lookbehind, c + lookahead] and exceeds a robust (median + MAD) threshold of the
 * preceding window, so it adapts to the material without any level normalization.
 */
export class PeakPicker {
  private readonly data: Float64Array;
  private readonly mask: number;
  private count = 0;
  private readonly win: number;
  private readonly k: number;
  private readonly delta: number;
  readonly lookahead: number;
  private readonly lookbehind: number;
  private readonly minInterval: number;
  private readonly scratch: Float64Array;
  private lastPeak = -1e9;
  /** Most recent threshold, exposed for diagnostics. */
  threshold = 0;

  constructor(o: PeakPickerOptions) {
    this.win = Math.max(8, Math.round((o.windowS ?? 0.5) * o.frameRate));
    this.k = o.k ?? 1.5;
    this.delta = o.delta ?? 0.02;
    this.lookahead = o.lookahead ?? 2;
    this.lookbehind = o.lookbehind ?? 3;
    this.minInterval = Math.round((o.minIntervalS ?? 0.08) * o.frameRate);
    let size = 1;
    const cap = this.win + this.lookahead + this.lookbehind + 4;
    while (size < cap) size <<= 1;
    this.data = new Float64Array(size);
    this.mask = size - 1;
    this.scratch = new Float64Array(this.win);
  }

  /**
   * Push the value of the newest frame. Returns the strength (> 0) when the frame
   * `lookahead` frames back is a peak, otherwise 0. The peak frame index is
   * `count - 1 - lookahead` at the time of the call.
   */
  push(v: number, eligible = true): number {
    const data = this.data;
    const mask = this.mask;
    data[this.count & mask] = v;
    this.count++;
    const c = this.count - 1 - this.lookahead;
    const win = this.win;
    if (c < win) return 0;
    const vc = data[c & mask];
    for (let i = c - this.lookbehind; i <= c + this.lookahead; i++) {
      if (i !== c && data[i & mask] > vc) return 0;
    }
    // Robust threshold over the window before the candidate.
    const s = this.scratch;
    const start = c - win;
    let nonZero = false;
    for (let i = 0; i < win; i++) {
      const x = data[(start + i) & mask];
      s[i] = x;
      if (x !== 0) nonZero = true;
    }
    if (!nonZero) {
      this.threshold = this.delta;
      if (!eligible || vc <= this.threshold || c - this.lastPeak < this.minInterval) return 0;
      this.lastPeak = c;
      return (vc - this.threshold) / (this.threshold + 1e-9);
    }
    const med = quickselect(s, win, win >> 1);
    let mad = 0;
    for (let i = 0; i < win; i++) {
      const d = s[i] - med;
      mad += d < 0 ? -d : d;
    }
    mad /= win;
    this.threshold = med + this.k * mad + this.delta;
    // Rejected candidates still inform the noise floor, but never consume the cooldown.
    if (!eligible || vc <= this.threshold || c - this.lastPeak < this.minInterval) return 0;
    this.lastPeak = c;
    return (vc - this.threshold) / (this.threshold + 1e-9);
  }
}
