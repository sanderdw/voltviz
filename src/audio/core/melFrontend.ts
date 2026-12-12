import { RealFFT, hannWindow } from './fft.ts';
import { Resampler } from './resampler.ts';

/**
 * Streaming log-mel spectrogram identical in definition to beat_this's `LogMelSpect`
 * (torchaudio MelSpectrogram: 22.05 kHz, n_fft 1024, hop 441 = 50 fps, periodic Hann,
 * centred frames, "frame_length" normalization, magnitude, 128 Slaney mels 30 Hz - 11 kHz,
 * then log1p(1000 x)). Parity with the Python implementation is checked by
 * scripts/eval/neural-parity.ts.
 */
export const MODEL_SR = 22050;
export const N_FFT = 1024;
export const HOP = 441;
export const N_MELS = 128;
export const MODEL_FPS = MODEL_SR / HOP; // 50

const F_MIN = 30;
const F_MAX = 11000;

function hzToMelSlaney(f: number): number {
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = minLogHz / fSp;
  const logstep = Math.log(6.4) / 27;
  return f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logstep : f / fSp;
}

function melToHzSlaney(m: number): number {
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = minLogHz / fSp;
  const logstep = Math.log(6.4) / 27;
  return m >= minLogMel ? minLogHz * Math.exp(logstep * (m - minLogMel)) : fSp * m;
}

/** torchaudio.functional.melscale_fbanks(513, 30, 11000, 128, 22050, norm=None, "slaney"). */
export function melFilterbank(): { start: Int32Array; weights: Float64Array[] } {
  const nFreqs = N_FFT / 2 + 1;
  const allFreqs = Array.from({ length: nFreqs }, (_, i) => (i * Math.floor(MODEL_SR / 2)) / (nFreqs - 1));
  const mMin = hzToMelSlaney(F_MIN);
  const mMax = hzToMelSlaney(F_MAX);
  const fPts = Array.from({ length: N_MELS + 2 }, (_, i) => melToHzSlaney(mMin + ((mMax - mMin) * i) / (N_MELS + 1)));
  const start = new Int32Array(N_MELS);
  const weights: Float64Array[] = [];
  for (let m = 0; m < N_MELS; m++) {
    const lo = fPts[m], c = fPts[m + 1], hi = fPts[m + 2];
    const row: number[] = [];
    let first = -1;
    for (let k = 0; k < nFreqs; k++) {
      const f = allFreqs[k];
      const down = (f - lo) / (c - lo);
      const up = (hi - f) / (hi - c);
      const w = Math.max(0, Math.min(down, up));
      if (w > 0) {
        if (first < 0) first = k;
        row[k - first] = w;
      } else if (first >= 0) break;
    }
    start[m] = Math.max(0, first);
    weights.push(Float64Array.from(row.map(v => v ?? 0)));
  }
  return { start, weights };
}

export class MelFrontend {
  /** Number of mel frames retained (the model window plus slack). */
  readonly capacity: number;
  /** Absolute index of the next mel frame; frame i is centred at time i / MODEL_FPS. */
  frames = 0;

  private readonly resampler: Resampler | null;
  private readonly fft = new RealFFT(N_FFT);
  private readonly window = hannWindow(N_FFT);
  private readonly frameBuf = new Float64Array(N_FFT);
  private readonly re = new Float64Array(N_FFT / 2 + 1);
  private readonly im = new Float64Array(N_FFT / 2 + 1);
  private readonly mag = new Float64Array(N_FFT / 2 + 1);
  private readonly melStart: Int32Array;
  private readonly melLen: Int32Array;
  private readonly melOffset: Int32Array;
  private readonly melWeights: Float64Array;
  private readonly melMinBin: number;
  private readonly melMaxBin: number;
  private readonly ring: Float32Array; // capacity x N_MELS
  // resampled audio history (enough for one frame plus the reflect padding at the start)
  private readonly audio = new Float64Array(8192);
  private readonly resampBuf = new Float64Array(2048);
  private readonly resampChunkIn: number;
  private audioCount = 0;
  private lastNonZero = -1;

  constructor(inputRate: number, capacityFrames = 600) {
    this.capacity = capacityFrames;
    this.ring = new Float32Array(capacityFrames * N_MELS);
    this.resampler = inputRate === MODEL_SR ? null : new Resampler(inputRate, MODEL_SR);
    this.resampChunkIn = Math.max(1, Math.floor((this.resampBuf.length - 8) * (inputRate / MODEL_SR)));
    const fb = melFilterbank();
    this.melStart = fb.start;
    this.melLen = new Int32Array(N_MELS);
    this.melOffset = new Int32Array(N_MELS);
    let total = 0;
    let minBin = N_FFT / 2;
    let maxBin = 0;
    for (let m = 0; m < N_MELS; m++) {
      const len = fb.weights[m].length;
      this.melLen[m] = len;
      this.melOffset[m] = total;
      total += len;
      if (len > 0) {
        const s = fb.start[m];
        if (s < minBin) minBin = s;
        if (s + len - 1 > maxBin) maxBin = s + len - 1;
      }
    }
    this.melMinBin = minBin;
    this.melMaxBin = maxBin;
    const scale = 1000 / Math.sqrt(N_FFT);
    this.melWeights = new Float64Array(total);
    for (let m = 0; m < N_MELS; m++) {
      const ws = fb.weights[m];
      const off = this.melOffset[m];
      for (let j = 0; j < ws.length; j++) this.melWeights[off + j] = ws[j] * scale;
    }
  }

  /** Begin a new contiguous segment. No samples from before a pause may leak in. */
  reset(): void {
    this.frames = this.audioCount = 0;
    this.lastNonZero = -1;
    this.resampler?.reset();
    this.audio.fill(0);
    // latestPadded only reads rows overwritten since the reset.
  }

  push(input: ArrayLike<number>, length: number = input.length, offset = 0): void {
    const audio = this.audio;
    if (this.resampler) {
      const resamp = this.resampler;
      const out = this.resampBuf;
      const chunkIn = this.resampChunkIn;
      for (let pos = 0; pos < length; pos += chunkIn) {
        const take = Math.min(chunkIn, length - pos);
        const n = resamp.pushTo(input, take, out, offset + pos);
        const cnt = this.audioCount;
        let lastNZ = this.lastNonZero;
        for (let i = 0; i < n; i++) {
          const v = out[i];
          audio[(cnt + i) & 8191] = v;
          if (v !== 0) lastNZ = cnt + i;
        }
        this.lastNonZero = lastNZ;
        this.audioCount = cnt + n;
        while (this.frames * HOP + N_FFT / 2 <= this.audioCount) this.computeFrame(this.frames++);
      }
      return;
    }
    for (let pos = 0; pos < length; pos += 2048) {
      const take = Math.min(2048, length - pos);
      const cnt = this.audioCount;
      const src = offset + pos;
      let lastNZ = this.lastNonZero;
      for (let i = 0; i < take; i++) {
        const v = input[src + i];
        audio[(cnt + i) & 8191] = v;
        if (v !== 0) lastNZ = cnt + i;
      }
      this.lastNonZero = lastNZ;
      this.audioCount = cnt + take;
      while (this.frames * HOP + N_FFT / 2 <= this.audioCount) this.computeFrame(this.frames++);
    }
  }

  private computeFrame(f: number): void {
    const out = (f % this.capacity) * N_MELS;
    const c = f * HOP - N_FFT / 2;
    if (this.lastNonZero < 0 || (c >= 0 && this.lastNonZero < c)) {
      this.ring.fill(0, out, out + N_MELS);
      return;
    }
    const audio = this.audio;
    const frameBuf = this.frameBuf;
    if (c >= 0) {
      const start = c & 8191;
      if (start + N_FFT <= 8192) {
        for (let i = 0; i < N_FFT; i++) frameBuf[i] = audio[start + i];
      } else {
        for (let i = 0; i < N_FFT; i++) frameBuf[i] = audio[(c + i) & 8191];
      }
    } else {
      // reflect padding before the start of the stream (torch.stft center=True, pad_mode reflect)
      for (let i = 0; i < N_FFT; i++) {
        const idx = c + i;
        frameBuf[i] = audio[(idx < 0 ? -idx : idx) & 8191];
      }
    }
    const re = this.re, im = this.im;
    this.fft.forwardWindowed(frameBuf, this.window, re, im);
    const mag = this.mag;
    const maxBin = this.melMaxBin;
    for (let k = this.melMinBin; k <= maxBin; k++) {
      const rk = re[k], ik = im[k];
      mag[k] = Math.sqrt(rk * rk + ik * ik);
    }
    const ring = this.ring;
    const melStart = this.melStart;
    const melLen = this.melLen;
    const melOffset = this.melOffset;
    const melWeights = this.melWeights;
    for (let m = 0; m < N_MELS; m++) {
      const s = melStart[m];
      const len = melLen[m];
      const off = melOffset[m];
      let acc = 0;
      for (let j = 0; j < len; j++) acc += melWeights[off + j] * mag[s + j];
      ring[out + m] = Math.log1p(acc);
    }
  }

  private copyRows(first: number, count: number, dstRow: number, out: Float32Array): void {
    if (count <= 0) return;
    const startRow = first % this.capacity;
    const firstPart = Math.min(count, this.capacity - startRow);
    out.set(this.ring.subarray(startRow * N_MELS, (startRow + firstPart) * N_MELS), dstRow * N_MELS);
    const rem = count - firstPart;
    if (rem > 0) {
      out.set(this.ring.subarray(0, rem * N_MELS), (dstRow + firstPart) * N_MELS);
    }
  }

  /**
   * Like `latest`, but when fewer than `n` frames exist the older part of the window is
   * zero-filled (the model reads that as silence). Returns the absolute index of the first
   * row, which is negative when padded.
   */
  latestPadded(n: number, out: Float32Array): number {
    const have = Math.min(this.frames, n, this.capacity);
    const pad = n - have;
    out.fill(0, 0, pad * N_MELS);
    const first = this.frames - have;
    this.copyRows(first, have, pad, out);
    return first - pad;
  }

  /**
   * Copy the most recent `n` frames (oldest first) into `out` (n x 128, row-major) and
   * return the absolute index of the first copied frame, or -1 if not enough frames yet.
   */
  latest(n: number, out: Float32Array): number {
    if (this.frames < n || n > this.capacity) return -1;
    const first = this.frames - n;
    this.copyRows(first, n, 0, out);
    return first;
  }
}
