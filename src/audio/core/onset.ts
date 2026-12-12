import { Biquad } from './biquad.ts';
import { RealFFT, hannWindow } from './fft.ts';

/** Per-hop features produced by {@link OnsetFeatures}. */
export interface OnsetFrame {
  /** Broadband log spectral flux (all bands). */
  broad: number;
  /** Kick onset strength: rise of the 35-150 Hz time-domain envelope out of silence/sidechain gaps. */
  kick: number;
  /**
   * Mid-band flux, 150 Hz - 6 kHz: kick clicks, claps and snares. This is the most reliable
   * beat-phase cue: sub-bass onsets are fooled by pickups / rolling basslines and the band
   * above 6 kHz by off-beat hats (see docs/reports/audio-engine-report.html).
   */
  mid: number;
  /** Hi-hat / cymbal flux, 6 kHz and up. */
  hat: number;
  /**
   * Rise of the *linear* energy in the snare band (1-5 kHz) and in the kick band (35-150 Hz)
   * over the last 2-3 hops. Linear, unlike the log-domain functions above, so a loud snare or
   * kick stands out against hi-hats and a wobble bass: used for the bar-level half-time
   * signature, not for the beat phase.
   */
  snareRise: number;
  kickRise: number;
  /**
   * Mean energy of the hop in the kick band (35-150 Hz) and in the click/snare band (1-5 kHz,
   * time-domain filters: sharper in time than the FFT bands). For the beat strength.
   */
  lowEnergy: number;
  clickEnergy: number;
  /** Successively longer half cycles of the filtered bass during an attack. */
  fallingBass: boolean;
  /** RMS and peak of the raw hop. */
  rms: number;
  peak: number;
}

/** Frame rate the whole core runs at, independent of the sample rate (~5.8 ms hops). */
export const TARGET_FRAME_RATE = 172.265625;

export function hopSizeFor(sampleRate: number): number {
  return Math.round(sampleRate / TARGET_FRAME_RATE);
}

const FFT_SIZE = 1024;
/** Log compression: flux is a difference of logs, so onsets are loudness-invariant. */
const LOG_GAMMA = 1000;
/** Compare against the frame `FLUX_LAG` hops back (~11.6 ms) - sharper than consecutive frames. */
const FLUX_LAG = 2;
const KICK_LAG = 3;

/**
 * Onset features computed once per hop. Spectral bands use a 1024-point Hann FFT with
 * quarter-octave log bands and SuperFlux-style max filtering of the reference frame. The
 * kick function works in the time domain because a 1024-point FFT has only ~3 bins below
 * 150 Hz; an IIR band gives both better timing and a cleaner "rise out of the sidechain gap".
 */
export class OnsetFeatures {
  readonly sampleRate: number;
  readonly hop: number;
  readonly frameRate: number;

  private readonly fft = new RealFFT(FFT_SIZE);
  private readonly window = hannWindow(FFT_SIZE);
  private readonly input = new Float64Array(FFT_SIZE);
  private readonly re = new Float64Array(FFT_SIZE / 2 + 1);
  private readonly im = new Float64Array(FFT_SIZE / 2 + 1);
  private readonly bandStart: Int32Array;
  private readonly bandEnd: Int32Array;
  private readonly bandScale: Float64Array;
  private readonly midStart: number;
  private readonly midEnd: number;
  private readonly hatStart: number;
  private readonly invNb: number;
  private readonly invNMid: number;
  private readonly invNHat: number;
  private readonly logBands: Float64Array[];
  private readonly maxFiltered: Float64Array;
  private frame = 0;
  private readonly windowHops: number;
  private silentHops: number;

  private lastBass = 0;
  private crossing = -Infinity;
  private lastHalfCycle = Infinity;
  private sweepUntil = -Infinity;
  private readonly minHalfCycle: number;
  private readonly maxHalfCycle: number;
  private readonly kickHp: Biquad;
  private readonly kickLp1: Biquad;
  private readonly kickLp2: Biquad;
  private readonly clickHp1: Biquad;
  private readonly clickHp2: Biquad;
  private readonly clickLp: Biquad;
  private readonly kickLog: Float64Array;
  private readonly kickLin: Float64Array;
  private readonly snareLin: Float64Array;
  private readonly snareStart: number;
  private readonly snareEnd: number;
  private readonly snareNorm: number;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.hop = hopSizeFor(sampleRate);
    this.frameRate = sampleRate / this.hop;
    this.windowHops = Math.ceil(FFT_SIZE / this.hop);
    this.silentHops = this.windowHops;
    this.minHalfCycle = sampleRate / 400;
    this.maxHalfCycle = sampleRate / 180;

    // Quarter-octave bands from bin 1 up to 16 kHz; every band has at least one bin.
    const binHz = sampleRate / FFT_SIZE;
    const lastBin = Math.min(FFT_SIZE / 2 - 1, Math.floor(16000 / binHz));
    const starts: number[] = [];
    const ends: number[] = [];
    let b = 1;
    while (b <= lastBin) {
      const e = Math.min(lastBin + 1, Math.max(b + 1, Math.round(b * Math.pow(2, 0.25))));
      starts.push(b);
      ends.push(e);
      b = e;
    }
    this.bandStart = Int32Array.from(starts);
    this.bandEnd = Int32Array.from(ends);
    const n = starts.length;
    const norm = 4 / FFT_SIZE; // Hann coherent gain 0.5, single-sided x2
    this.bandScale = new Float64Array(n);
    let midStart = n, midEnd = 0, hatStart = n, nMid = 0, nHat = 0;
    for (let i = 0; i < n; i++) {
      this.bandScale[i] = (LOG_GAMMA * norm) / (ends[i] - starts[i]);
      const hz = ((starts[i] + ends[i] - 1) / 2) * binHz;
      if (hz >= 150 && hz < 6000) {
        if (i < midStart) midStart = i;
        midEnd = i + 1;
        nMid++;
      } else if (hz >= 6000) {
        if (i < hatStart) hatStart = i;
        nHat++;
      }
    }
    this.midStart = midStart;
    this.midEnd = midEnd;
    this.hatStart = hatStart;
    this.invNb = 1 / n;
    this.invNMid = nMid ? 1 / nMid : 0;
    this.invNHat = nHat ? 1 / nHat : 0;
    this.logBands = Array.from({ length: FLUX_LAG + 1 }, () => new Float64Array(n));
    this.maxFiltered = new Float64Array(n);

    this.kickHp = Biquad.highpass(sampleRate, 35);
    this.kickLp1 = Biquad.lowpass(sampleRate, 150);
    this.kickLp2 = Biquad.lowpass(sampleRate, 150);
    this.clickHp1 = Biquad.highpass(sampleRate, 1000);
    this.clickHp2 = Biquad.highpass(sampleRate, 1000);
    this.clickLp = Biquad.lowpass(sampleRate, 5000);
    this.kickLog = new Float64Array(KICK_LAG + 1);
    this.kickLin = new Float64Array(KICK_LAG + 1);
    this.snareLin = new Float64Array(FLUX_LAG + 1);
    this.snareStart = Math.round(1000 / binHz);
    this.snareEnd = Math.min(FFT_SIZE / 2 - 1, Math.round(5000 / binHz));
    this.snareNorm = (norm * norm) / (this.snareEnd - this.snareStart + 1);
  }

  /** Log band magnitudes of the latest hop (quarter-octave bands up to 16 kHz). */
  get currentBands(): Float64Array {
    return this.logBands[(this.frame + FLUX_LAG) % (FLUX_LAG + 1)];
  }

  get bandCount(): number {
    return this.bandStart.length;
  }

  /** Process exactly `hop` new samples. */
  processHop(samples: ArrayLike<number>, offset: number, out: OnsetFrame): void {
    const hop = this.hop;
    // Fast path for sustained digital silence (all-zero input window and settled filters).
    let anyNonZero = false;
    for (let i = 0; i < hop; i++) {
      if (samples[offset + i] !== 0) {
        anyNonZero = true;
        break;
      }
    }
    if (!anyNonZero && this.silentHops >= this.windowHops) {
      const slot = this.frame % (FLUX_LAG + 1);
      this.logBands[slot].fill(0);
      this.snareLin[slot] = 0;
      const kSlot = this.frame % (KICK_LAG + 1);
      this.kickLog[kSlot] = 0;
      this.kickLin[kSlot] = 0;
      out.rms = 0;
      out.peak = 0;
      out.lowEnergy = 0;
      out.clickEnergy = 0;
      out.fallingBass = this.frame <= this.sweepUntil;
      out.broad = 0;
      out.mid = 0;
      out.hat = 0;
      out.snareRise = 0;
      out.kick = 0;
      out.kickRise = 0;
      this.frame++;
      return;
    }

    const input = this.input;
    input.copyWithin(0, hop);
    const dstBase = FFT_SIZE - hop;

    // Hoist the six biquad filters' coefficients and states into local registers for the hop.
    const kh = this.kickHp, kl1 = this.kickLp1, kl2 = this.kickLp2;
    const ch1 = this.clickHp1, ch2 = this.clickHp2, cl = this.clickLp;
    const kh_b0 = kh.b0, kh_b1 = kh.b1, kh_b2 = kh.b2, kh_a1 = kh.a1, kh_a2 = kh.a2;
    let kh_x1 = kh.x1, kh_x2 = kh.x2, kh_y1 = kh.y1, kh_y2 = kh.y2;
    const kl1_b0 = kl1.b0, kl1_b1 = kl1.b1, kl1_b2 = kl1.b2, kl1_a1 = kl1.a1, kl1_a2 = kl1.a2;
    let kl1_x1 = kl1.x1, kl1_x2 = kl1.x2, kl1_y1 = kl1.y1, kl1_y2 = kl1.y2;
    const kl2_b0 = kl2.b0, kl2_b1 = kl2.b1, kl2_b2 = kl2.b2, kl2_a1 = kl2.a1, kl2_a2 = kl2.a2;
    let kl2_x1 = kl2.x1, kl2_x2 = kl2.x2, kl2_y1 = kl2.y1, kl2_y2 = kl2.y2;
    const ch1_b0 = ch1.b0, ch1_b1 = ch1.b1, ch1_b2 = ch1.b2, ch1_a1 = ch1.a1, ch1_a2 = ch1.a2;
    let ch1_x1 = ch1.x1, ch1_x2 = ch1.x2, ch1_y1 = ch1.y1, ch1_y2 = ch1.y2;
    const ch2_b0 = ch2.b0, ch2_b1 = ch2.b1, ch2_b2 = ch2.b2, ch2_a1 = ch2.a1, ch2_a2 = ch2.a2;
    let ch2_x1 = ch2.x1, ch2_x2 = ch2.x2, ch2_y1 = ch2.y1, ch2_y2 = ch2.y2;
    const cl_b0 = cl.b0, cl_b1 = cl.b1, cl_b2 = cl.b2, cl_a1 = cl.a1, cl_a2 = cl.a2;
    let cl_x1 = cl.x1, cl_x2 = cl.x2, cl_y1 = cl.y1, cl_y2 = cl.y2;

    let lastBass = this.lastBass;
    let crossing = this.crossing;
    let lastHalfCycle = this.lastHalfCycle;
    let sweepUntil = this.sweepUntil;
    const minHC = this.minHalfCycle;
    const maxHC = this.maxHalfCycle;
    const frameBase = this.frame * hop;

    let sumSq = 0;
    let peak = 0;
    let kickSq = 0;
    let clickSq = 0;
    for (let i = 0; i < hop; i++) {
      const x = samples[offset + i];
      input[dstBase + i] = x;
      sumSq += x * x;
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;

      // Kick cascade: HP 35 -> LP 150 -> LP 150
      const k0 = kh_b0 * x + kh_b1 * kh_x1 + kh_b2 * kh_x2 - kh_a1 * kh_y1 - kh_a2 * kh_y2;
      kh_x2 = kh_x1; kh_x1 = x; kh_y2 = kh_y1; kh_y1 = k0;
      const k1 = kl1_b0 * k0 + kl1_b1 * kl1_x1 + kl1_b2 * kl1_x2 - kl1_a1 * kl1_y1 - kl1_a2 * kl1_y2;
      kl1_x2 = kl1_x1; kl1_x1 = k0; kl1_y2 = kl1_y1; kl1_y1 = k1;
      const k = kl2_b0 * k1 + kl2_b1 * kl2_x1 + kl2_b2 * kl2_x2 - kl2_a1 * kl2_y1 - kl2_a2 * kl2_y2;
      kl2_x2 = kl2_x1; kl2_x1 = k1; kl2_y2 = kl2_y1; kl2_y1 = k;
      kickSq += k * k;
      if ((k > 0) !== (lastBass > 0)) {
        const at = frameBase + i;
        const halfCycle = at - crossing;
        if (lastHalfCycle > minHC && lastHalfCycle < maxHC &&
            halfCycle > lastHalfCycle * 1.07 && halfCycle < lastHalfCycle * 1.5) {
          sweepUntil = this.frame + 2;
        }
        crossing = at;
        lastHalfCycle = halfCycle;
      }
      lastBass = k;

      // Click cascade: HP 1000 -> HP 1000 -> LP 5000
      const c0 = ch1_b0 * x + ch1_b1 * ch1_x1 + ch1_b2 * ch1_x2 - ch1_a1 * ch1_y1 - ch1_a2 * ch1_y2;
      ch1_x2 = ch1_x1; ch1_x1 = x; ch1_y2 = ch1_y1; ch1_y1 = c0;
      const c1 = ch2_b0 * c0 + ch2_b1 * ch2_x1 + ch2_b2 * ch2_x2 - ch2_a1 * ch2_y1 - ch2_a2 * ch2_y2;
      ch2_x2 = ch2_x1; ch2_x1 = c0; ch2_y2 = ch2_y1; ch2_y1 = c1;
      const c = cl_b0 * c1 + cl_b1 * cl_x1 + cl_b2 * cl_x2 - cl_a1 * cl_y1 - cl_a2 * cl_y2;
      cl_x2 = cl_x1; cl_x1 = c1; cl_y2 = cl_y1; cl_y1 = c;
      clickSq += c * c;
    }

    if (!anyNonZero && kickSq < 1e-30 && clickSq < 1e-30) {
      // Flush subnormal filter tails to zero once silent.
      kh.reset(); kl1.reset(); kl2.reset();
      ch1.reset(); ch2.reset(); cl.reset();
      this.lastBass = 0;
      this.silentHops++;
    } else {
      kh.x1 = kh_x1; kh.x2 = kh_x2; kh.y1 = kh_y1; kh.y2 = kh_y2;
      kl1.x1 = kl1_x1; kl1.x2 = kl1_x2; kl1.y1 = kl1_y1; kl1.y2 = kl1_y2;
      kl2.x1 = kl2_x1; kl2.x2 = kl2_x2; kl2.y1 = kl2_y1; kl2.y2 = kl2_y2;
      ch1.x1 = ch1_x1; ch1.x2 = ch1_x2; ch1.y1 = ch1_y1; ch1.y2 = ch1_y2;
      ch2.x1 = ch2_x1; ch2.x2 = ch2_x2; ch2.y1 = ch2_y1; ch2.y2 = ch2_y2;
      cl.x1 = cl_x1; cl.x2 = cl_x2; cl.y1 = cl_y1; cl.y2 = cl_y2;
      this.lastBass = lastBass;
      this.silentHops = 0;
    }
    this.crossing = crossing;
    this.lastHalfCycle = lastHalfCycle;
    this.sweepUntil = sweepUntil;

    const invHop = 1 / hop;
    const ke = kickSq * invHop;
    out.rms = Math.sqrt(sumSq * invHop);
    out.fallingBass = this.frame <= sweepUntil;
    out.lowEnergy = ke;
    out.clickEnergy = clickSq * invHop;
    out.peak = peak;

    // --- spectral flux -----------------------------------------------------------------
    const re = this.re;
    const im = this.im;
    this.fft.forwardWindowed(input, this.window, re, im);

    const slot = this.frame % (FLUX_LAG + 1);
    const cur = this.logBands[slot];
    const ref = this.logBands[(this.frame + 1) % (FLUX_LAG + 1)]; // frame - FLUX_LAG
    const bandStart = this.bandStart;
    const bandEnd = this.bandEnd;
    const bandScale = this.bandScale;
    const nb = bandStart.length;
    for (let bnd = 0; bnd < nb; bnd++) {
      let s = 0;
      const e = bandEnd[bnd];
      for (let k = bandStart[bnd]; k < e; k++) {
        const rk = re[k], ik = im[k];
        s += Math.sqrt(rk * rk + ik * ik);
      }
      cur[bnd] = Math.log1p(bandScale[bnd] * s);
    }
    // SuperFlux: max-filter the reference frame across neighbouring bands (suppresses vibrato).
    const mf = this.maxFiltered;
    for (let bnd = 0; bnd < nb; bnd++) {
      let m = ref[bnd];
      if (bnd > 0 && ref[bnd - 1] > m) m = ref[bnd - 1];
      if (bnd < nb - 1 && ref[bnd + 1] > m) m = ref[bnd + 1];
      mf[bnd] = m;
    }
    let broad = 0, mid = 0, hat = 0;
    const warm = this.frame >= FLUX_LAG;
    if (warm) {
      const midStart = this.midStart;
      const midEnd = this.midEnd;
      const hatStart = this.hatStart;
      for (let bnd = 0; bnd < nb; bnd++) {
        const d = cur[bnd] - mf[bnd];
        if (d > 0) {
          broad += d;
          if (bnd >= midStart && bnd < midEnd) mid += d;
          else if (bnd >= hatStart) hat += d;
        }
      }
    }
    out.broad = broad * this.invNb;
    out.mid = mid * this.invNMid;
    out.hat = hat * this.invNHat;
    let se = 0;
    for (let k = this.snareStart; k <= this.snareEnd; k++) {
      const rk = re[k], ik = im[k];
      se += rk * rk + ik * ik;
    }
    se *= this.snareNorm;
    this.snareLin[slot] = se;
    const sRise = warm ? se - this.snareLin[(this.frame + 1) % (FLUX_LAG + 1)] : 0;
    out.snareRise = sRise > 0 ? sRise : 0;

    // --- kick ---------------------------------------------------------------------------
    const kl = this.kickLog;
    const kSlot = this.frame % (KICK_LAG + 1);
    kl[kSlot] = Math.log1p(LOG_GAMMA * Math.sqrt(ke));
    const kRef = kl[(this.frame + 1) % (KICK_LAG + 1)]; // frame - KICK_LAG
    const kd = this.frame >= KICK_LAG ? kl[kSlot] - kRef : 0;
    out.kick = kd > 0 ? kd : 0;
    this.kickLin[kSlot] = ke;
    const kRise = this.frame >= KICK_LAG ? ke - this.kickLin[(this.frame + 1) % (KICK_LAG + 1)] : 0;
    out.kickRise = kRise > 0 ? kRise : 0;

    this.frame++;
  }
}
