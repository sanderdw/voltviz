/**
 * Streaming band-limited resampler (Kaiser-windowed sinc, table-driven). Used to bring the
 * input to the 22.05 kHz the beat model was trained on. Pure TypeScript; runs in the
 * AudioWorklet and in Node.
 */
const HALF_TAPS = 24; // zero crossings on each side, in units of the (lower) output rate
const TABLE_RES = 256; // table entries per zero crossing

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

export class Resampler {
  readonly inRate: number;
  readonly outRate: number;
  private readonly step: number; // input samples per output sample
  private readonly cutoff: number; // cycles per input sample
  private readonly half: number; // half filter length in input samples
  private readonly tapLen: number;
  private readonly table: Float64Array;
  private readonly buf: Float64Array;
  private readonly bufCap: number;
  /** Absolute input sample index currently stored at buf[0]. */
  private bufStart: number;
  private writeIdx: number;
  // Store kernels for common rational sample-rate ratios flat for contiguous MAC loops.
  private readonly phases: number;
  private readonly flatKernels: Float64Array;
  private readonly wholeStep: number;
  private readonly fracStep: number;
  private readonly emitScratch = new Float64Array(2048);
  private phase = 0;
  private written = 0; // input samples written
  private nextOut = 0; // position (input samples) of the next output sample
  private lastNonZero = -1;

  constructor(inRate: number, outRate: number) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.step = inRate / outRate;
    const ratio = Math.min(1, outRate / inRate);
    this.cutoff = 0.5 * ratio * 0.94;
    this.half = Math.ceil(HALF_TAPS / ratio);
    this.tapLen = 2 * this.half;
    // h(u) for u in [0, half], sampled at TABLE_RES per input sample
    const n = this.half * TABLE_RES + 2;
    this.table = new Float64Array(n);
    const beta = 8.6;
    const i0b = besselI0(beta);
    for (let i = 0; i < n; i++) {
      const u = i / TABLE_RES;
      const x = 2 * this.cutoff * u;
      const sinc = u === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const r = u / this.half;
      const w = r >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0b;
      this.table[i] = 2 * this.cutoff * sinc * w;
    }
    this.bufCap = Math.max(4096, 8 * this.tapLen);
    this.buf = new Float64Array(this.bufCap);
    this.bufStart = -(this.half - 1);
    this.writeIdx = this.half - 1;

    // The fractional input position repeats every outRate / gcd(inRate, outRate) samples.
    let a = inRate, b = outRate;
    while (b) [a, b] = [b, a % b];
    const period = outRate / a;
    const phases = period <= 320 ? period : 0;
    this.phases = phases;
    const phaseStep = Math.round(this.step * phases);
    this.wholeStep = phases > 0 ? Math.floor(phaseStep / phases) : 0;
    this.fracStep = phases > 0 ? phaseStep % phases : 0;
    this.flatKernels = new Float64Array(phases * this.tapLen);
    for (let j = 0; j < phases; j++) {
      const base = j * this.tapLen;
      for (let i = 0; i < this.tapLen; i++) {
        this.flatKernels[base + i] = this.h(j / phases + this.half - 1 - i);
      }
    }
  }

  reset(): void {
    this.written = this.nextOut = this.phase = 0;
    this.lastNonZero = -1;
    this.bufStart = -(this.half - 1);
    this.writeIdx = this.half - 1;
    this.buf.fill(0, 0, this.writeIdx);
  }

  private h(u: number): number {
    const a = Math.abs(u) * TABLE_RES;
    const i = Math.floor(a);
    if (i + 1 >= this.table.length) return 0;
    const f = a - i;
    return this.table[i] * (1 - f) + this.table[i + 1] * f;
  }

  /**
   * Push input samples and write every completed output sample into `out` starting at 0.
   * Returns the number of output samples written. `out` must be large enough for the chunk
   * (at least `Math.ceil(length * outRate / inRate) + 4`).
   */
  pushTo(input: ArrayLike<number>, length: number, out: Float64Array, offset = 0): number {
    const buf = this.buf;
    const half = this.half;
    const tapLen = this.tapLen;
    const phases = this.phases;
    let outCount = 0;
    let consumed = 0;
    const maxChunk = this.bufCap - tapLen - 4;

    while (consumed < length) {
      const take = Math.min(length - consumed, maxChunk);
      if (this.writeIdx + take > this.bufCap) {
        const keepAbs = Math.max(this.bufStart, Math.floor(this.nextOut) - half + 1);
        const shift = keepAbs - this.bufStart;
        if (shift > 0) {
          buf.copyWithin(0, shift, this.writeIdx);
          this.writeIdx -= shift;
          this.bufStart = keepAbs;
        }
      }
      const wIdx = this.writeIdx;
      const src = offset + consumed;
      const baseWritten = this.written;
      let lastNZ = this.lastNonZero;
      for (let i = 0; i < take; i++) {
        const x = input[src + i];
        buf[wIdx + i] = x;
        if (x !== 0) lastNZ = baseWritten + i;
      }
      this.lastNonZero = lastNZ;
      this.writeIdx = wIdx + take;
      this.written = baseWritten + take;
      consumed += take;

      const limit = this.written - half;
      if (lastNZ < Math.floor(this.nextOut) - half + 1) {
        if (phases === 1) {
          let nextOut = this.nextOut;
          const wholeStep = this.wholeStep;
          while (nextOut < limit) {
            out[outCount++] = 0;
            nextOut += wholeStep;
          }
          this.nextOut = nextOut;
        } else if (phases > 1) {
          let nextOut = this.nextOut;
          let phase = this.phase;
          const wholeStep = this.wholeStep;
          const fracStep = this.fracStep;
          while (nextOut < limit) {
            out[outCount++] = 0;
            nextOut += wholeStep;
            phase += fracStep;
            if (phase >= phases) {
              phase -= phases;
              nextOut++;
            }
          }
          this.nextOut = nextOut;
          this.phase = phase;
        } else {
          let nextOut = this.nextOut;
          const step = this.step;
          while (nextOut < limit) {
            out[outCount++] = 0;
            nextOut += step;
          }
          this.nextOut = nextOut;
        }
        continue;
      }
      const bufStart = this.bufStart;
      if (phases === 1) {
        // 44.1 kHz -> 22.05 kHz (exact 2:1): symmetric kernel around center = half - 1,
        // and final tap h(-half) === 0, cutting multiplies in half.
        const w = this.flatKernels;
        const center = half - 1;
        let nextOut = this.nextOut;
        const wholeStep = this.wholeStep;
        while (nextOut < limit) {
          const c = nextOut - bufStart;
          let a0 = buf[c] * w[center];
          let a1 = 0, a2 = 0, a3 = 0;
          let d = 1;
          for (; d <= center - 3; d += 4) {
            a0 += (buf[c - d] + buf[c + d]) * w[center - d];
            const d1 = d + 1;
            a1 += (buf[c - d1] + buf[c + d1]) * w[center - d1];
            const d2 = d + 2;
            a2 += (buf[c - d2] + buf[c + d2]) * w[center - d2];
            const d3 = d + 3;
            a3 += (buf[c - d3] + buf[c + d3]) * w[center - d3];
          }
          for (; d <= center; d++) {
            a0 += (buf[c - d] + buf[c + d]) * w[center - d];
          }
          out[outCount++] = (a0 + a1) + (a2 + a3);
          nextOut += wholeStep;
        }
        this.nextOut = nextOut;
      } else if (phases > 1) {
        const kernels = this.flatKernels;
        const wholeStep = this.wholeStep;
        const fracStep = this.fracStep;
        let phase = this.phase;
        let nextOut = this.nextOut;
        const tap4 = tapLen - 3;
        while (nextOut < limit) {
          const b0 = nextOut - half + 1 - bufStart;
          const k0 = phase * tapLen;
          let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
          let j = 0;
          for (; j < tap4; j += 4) {
            const bi = b0 + j;
            const ki = k0 + j;
            a0 += buf[bi] * kernels[ki];
            a1 += buf[bi + 1] * kernels[ki + 1];
            a2 += buf[bi + 2] * kernels[ki + 2];
            a3 += buf[bi + 3] * kernels[ki + 3];
          }
          for (; j < tapLen; j++) a0 += buf[b0 + j] * kernels[k0 + j];
          out[outCount++] = (a0 + a1) + (a2 + a3);
          nextOut += wholeStep;
          phase += fracStep;
          if (phase >= phases) {
            phase -= phases;
            nextOut++;
          }
        }
        this.phase = phase;
        this.nextOut = nextOut;
      } else {
        let nextOut = this.nextOut;
        const step = this.step;
        while (nextOut < limit) {
          const t = nextOut;
          const ft = Math.floor(t);
          const k0 = ft - half + 1;
          const k1 = ft + half;
          let acc = 0;
          for (let k = k0 > 0 ? k0 : 0; k <= k1; k++) acc += buf[k - bufStart] * this.h(t - k);
          out[outCount++] = acc;
          nextOut += step;
        }
        this.nextOut = nextOut;
      }
    }
    return outCount;
  }

  /**
   * Push input samples; calls `emit` for every output sample whose filter support is
   * complete (latency: `half` input samples).
   */
  push(input: ArrayLike<number>, length: number, emit: (v: number) => void, offset = 0): void {
    const chunkIn = Math.max(1, Math.floor((this.emitScratch.length - 8) * (this.inRate / this.outRate)));
    for (let pos = 0; pos < length; pos += chunkIn) {
      const take = Math.min(chunkIn, length - pos);
      const n = this.pushTo(input, take, this.emitScratch, offset + pos);
      for (let i = 0; i < n; i++) emit(this.emitScratch[i]);
    }
  }
}
