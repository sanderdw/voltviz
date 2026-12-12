/**
 * Small, allocation-free radix-4/2 complex FFT and real-input FFT plus window functions.
 * Pure TypeScript with no DOM dependencies: it runs in the AudioWorklet, on the main
 * thread and in Node (unit tests / offline evaluation).
 */
export class FFT {
  readonly size: number;
  private readonly swapA: Uint32Array;
  private readonly swapB: Uint32Array;
  private readonly oddFirst: boolean;
  /** Packed radix-4 twiddles per stage: [w1r, w1i, w2r, w2i, w3r, w3i] for k = 0..q-1. */
  private readonly stages: Float64Array[];

  constructor(size: number) {
    if (size < 2 || (size & (size - 1)) !== 0) throw new Error(`FFT size must be a power of two, got ${size}`);
    this.size = size;
    const bits = Math.round(Math.log2(size));
    this.oddFirst = (bits & 1) === 1;

    const a: number[] = [];
    const b: number[] = [];
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let bit = 0; bit < bits; bit++) r |= ((i >> bit) & 1) << (bits - 1 - bit);
      if (r > i) {
        a.push(i);
        b.push(r);
      }
    }
    this.swapA = Uint32Array.from(a);
    this.swapB = Uint32Array.from(b);

    this.stages = [];
    // Even log2(size): fused len=2+4 pass handles up to 4; radix-4 stages start at len=16.
    // Odd log2(size): len=2 pass handles 2; radix-4 stages start at len=8.
    for (let len = this.oddFirst ? 8 : 16; len <= size; len <<= 2) {
      const q = len >> 2;
      const tw = new Float64Array(q * 6);
      const ang = (-2 * Math.PI) / len;
      for (let k = 0; k < q; k++) {
        const o = k * 6;
        const a1 = ang * k;
        const a2 = a1 * 2;
        const a3 = a1 * 3;
        tw[o] = Math.cos(a1);
        tw[o + 1] = Math.sin(a1);
        tw[o + 2] = Math.cos(a2);
        tw[o + 3] = Math.sin(a2);
        tw[o + 4] = Math.cos(a3);
        tw[o + 5] = Math.sin(a3);
      }
      this.stages.push(tw);
    }
  }

  /** In-place forward transform of (re, im). */
  transform(re: Float64Array, im: Float64Array): void {
    const n = this.size;
    const swapA = this.swapA;
    const swapB = this.swapB;
    for (let s = 0; s < swapA.length; s++) {
      const i = swapA[s];
      const j = swapB[s];
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }

    if (this.oddFirst) {
      // len = 2 pass (twiddle = 1)
      for (let i = 0; i < n; i += 2) {
        const ar = re[i], ai = im[i];
        const br = re[i + 1], bi = im[i + 1];
        re[i] = ar + br; im[i] = ai + bi;
        re[i + 1] = ar - br; im[i + 1] = ai - bi;
      }
    } else {
      // Fused len = 2 and len = 4 pass (zero multiplies)
      for (let i = 0; i < n; i += 4) {
        const r0 = re[i], i0 = im[i];
        const r1 = re[i + 1], i1 = im[i + 1];
        const r2 = re[i + 2], i2 = im[i + 2];
        const r3 = re[i + 3], i3 = im[i + 3];
        const a0r = r0 + r1, a0i = i0 + i1;
        const a1r = r0 - r1, a1i = i0 - i1;
        const a2r = r2 + r3, a2i = i2 + i3;
        const a3r = r2 - r3, a3i = i2 - i3;
        re[i] = a0r + a2r; im[i] = a0i + a2i;
        re[i + 2] = a0r - a2r; im[i + 2] = a0i - a2i;
        re[i + 1] = a1r + a3i; im[i + 1] = a1i - a3r;
        re[i + 3] = a1r - a3i; im[i + 3] = a1i + a3r;
      }
    }

    const stages = this.stages;
    let len = this.oddFirst ? 8 : 16;
    for (let s = 0; s < stages.length; s++, len <<= 2) {
      const tw = stages[s];
      const q = len >> 2;
      const q2 = q << 1;
      const q3 = q + q2;
      for (let i = 0; i < n; i += len) {
        // k = 0 (all twiddles are 1 + 0i)
        {
          const i1 = i + q, i2 = i + q2, i3 = i + q3;
          const ar = re[i], ai = im[i];
          const br = re[i1], bi = im[i1];
          const cr = re[i2], ci = im[i2];
          const dr = re[i3], di = im[i3];
          const u0r = ar + br, u0i = ai + bi;
          const u1r = ar - br, u1i = ai - bi;
          const u2r = cr + dr, u2i = ci + di;
          const u3r = cr - dr, u3i = ci - di;
          re[i] = u0r + u2r; im[i] = u0i + u2i;
          re[i2] = u0r - u2r; im[i2] = u0i - u2i;
          re[i1] = u1r + u3i; im[i1] = u1i - u3r;
          re[i3] = u1r - u3i; im[i3] = u1i + u3r;
        }
        for (let k = 1, o = 6; k < q; k++, o += 6) {
          const i0 = i + k;
          const i1 = i0 + q;
          const i2 = i0 + q2;
          const i3 = i0 + q3;
          const ar = re[i0], ai = im[i0];
          const br = re[i1], bi = im[i1];
          const cr = re[i2], ci = im[i2];
          const dr = re[i3], di = im[i3];
          const w1r = tw[o], w1i = tw[o + 1];
          const w2r = tw[o + 2], w2i = tw[o + 3];
          const w3r = tw[o + 4], w3i = tw[o + 5];
          const t1r = br * w2r - bi * w2i;
          const t1i = br * w2i + bi * w2r;
          const t2r = cr * w1r - ci * w1i;
          const t2i = cr * w1i + ci * w1r;
          const t3r = dr * w3r - di * w3i;
          const t3i = dr * w3i + di * w3r;
          const u0r = ar + t1r, u0i = ai + t1i;
          const u1r = ar - t1r, u1i = ai - t1i;
          const u2r = t2r + t3r, u2i = t2i + t3i;
          const u3r = t2r - t3r, u3i = t2i - t3i;
          re[i0] = u0r + u2r; im[i0] = u0i + u2i;
          re[i2] = u0r - u2r; im[i2] = u0i - u2i;
          re[i1] = u1r + u3i; im[i1] = u1i - u3r;
          re[i3] = u1r - u3i; im[i3] = u1i + u3r;
        }
      }
    }
  }

  /** In-place inverse transform (scaled by 1/n). */
  inverse(re: Float64Array, im: Float64Array): void {
    const n = this.size;
    for (let i = 0; i < n; i++) im[i] = -im[i];
    this.transform(re, im);
    const s = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= s;
      im[i] = -im[i] * s;
    }
  }
}

/**
 * Real-input FFT of size N (power of two >= 4), backed by a half-size complex FFT.
 * Produces / consumes the non-negative half-spectrum [0..N/2].
 */
export class RealFFT {
  readonly size: number;
  private readonly half: number;
  private readonly fft: FFT;
  private readonly zRe: Float64Array;
  private readonly zIm: Float64Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;

  constructor(size: number) {
    if (size < 4 || (size & (size - 1)) !== 0) throw new Error(`RealFFT size must be a power of two >= 4, got ${size}`);
    this.size = size;
    const half = size >> 1;
    this.half = half;
    this.fft = new FFT(half);
    this.zRe = new Float64Array(half);
    this.zIm = new Float64Array(half);
    const quarter = half >> 1;
    this.cos = new Float64Array(quarter + 1);
    this.sin = new Float64Array(quarter + 1);
    for (let k = 0; k <= quarter; k++) {
      const a = (-2 * Math.PI * k) / size;
      this.cos[k] = Math.cos(a);
      this.sin[k] = Math.sin(a);
    }
  }

  /** Forward real-to-complex transform: writes bins [0..size/2] into (outRe, outIm). */
  forward(input: Float64Array, outRe: Float64Array, outIm: Float64Array): void {
    const half = this.half;
    const zRe = this.zRe;
    const zIm = this.zIm;
    for (let k = 0; k < half; k++) {
      const i = k << 1;
      zRe[k] = input[i];
      zIm[k] = input[i + 1];
    }
    this.unpack(outRe, outIm);
  }

  /** Forward transform of `input * window` without an intermediate buffer. */
  forwardWindowed(input: Float64Array, window: Float64Array, outRe: Float64Array, outIm: Float64Array): void {
    const half = this.half;
    const zRe = this.zRe;
    const zIm = this.zIm;
    for (let k = 0; k < half; k++) {
      const i = k << 1;
      zRe[k] = input[i] * window[i];
      zIm[k] = input[i + 1] * window[i + 1];
    }
    this.unpack(outRe, outIm);
  }

  private unpack(outRe: Float64Array, outIm: Float64Array): void {
    const half = this.half;
    const zRe = this.zRe;
    const zIm = this.zIm;
    this.fft.transform(zRe, zIm);
    outRe[0] = zRe[0] + zIm[0];
    outIm[0] = 0;
    outRe[half] = zRe[0] - zIm[0];
    outIm[half] = 0;
    const quarter = half >> 1;
    const cos = this.cos;
    const sin = this.sin;
    for (let k = 1; k < quarter; k++) {
      const j = half - k;
      const ar = zRe[k], ai = zIm[k];
      const br = zRe[j], bi = zIm[j];
      const er = 0.5 * (ar + br);
      const ei = 0.5 * (ai - bi);
      const or = 0.5 * (ai + bi);
      const oi = 0.5 * (br - ar);
      const wr = cos[k], wi = sin[k];
      const tr = wr * or - wi * oi;
      const ti = wr * oi + wi * or;
      outRe[k] = er + tr;
      outIm[k] = ei + ti;
      outRe[j] = er - tr;
      outIm[j] = ti - ei;
    }
    outRe[quarter] = zRe[quarter];
    outIm[quarter] = -zIm[quarter];
  }

  /** Inverse complex-to-real transform from half-spectrum [0..size/2] into `out` (length `size`). */
  inverse(inRe: Float64Array, inIm: Float64Array, out: Float64Array): void {
    const half = this.half;
    const quarter = half >> 1;
    const zRe = this.zRe;
    const zIm = this.zIm;
    const cos = this.cos;
    const sin = this.sin;
    zRe[0] = 0.5 * (inRe[0] + inRe[half]);
    zIm[0] = 0.5 * (inRe[0] - inRe[half]);
    for (let k = 1; k < quarter; k++) {
      const j = half - k;
      const ar = inRe[k], ai = inIm[k];
      const br = inRe[j], bi = inIm[j];
      const er = 0.5 * (ar + br);
      const ei = 0.5 * (ai - bi);
      const dr = 0.5 * (ar - br);
      const di = 0.5 * (ai + bi);
      const wr = cos[k], wi = sin[k];
      // Multiply d by conj(W_N^k) = (wr, -wi)
      const or = dr * wr + di * wi;
      const oi = di * wr - dr * wi;
      zRe[k] = er - oi;
      zIm[k] = ei + or;
      zRe[j] = er + oi;
      zIm[j] = or - ei;
    }
    zRe[quarter] = inRe[quarter];
    zIm[quarter] = -inIm[quarter];
    this.fft.inverse(zRe, zIm);
    for (let k = 0; k < half; k++) {
      const i = k << 1;
      out[i] = zRe[k];
      out[i + 1] = zIm[k];
    }
  }
}

export function hannWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}
