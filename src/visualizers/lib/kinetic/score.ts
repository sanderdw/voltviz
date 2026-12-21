import type { AudioFrame } from '../../../audio/types';
import { avg, beatHit, beatStrength, rmsLevel, softLevel, STRONG_BEAT } from '../audio';

export const TAU = Math.PI * 2;
export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (x: number) => { const t = clamp(x); return t * t * (3 - 2 * t); };

/** A single pass over the shared audio frame. Impulses last one frame, envelopes use real
 * seconds and the mechanical clock advances at the user's speed. All state belongs to one mount. */
export class Score {
  step = 0;
  phase = 0;
  level = 0;
  bass = 0;
  mid = 0;
  high = 0;
  pan = 0;
  pulse = 0;
  kick = 0;
  snare = 0;
  hat = 0;
  strike = 0;
  snap = 0;
  tick = 0;
  count = 0;
  strong = false;
  calm = true;
  dropped = false;
  dropAge = 100;
  readonly spectrum = new Float32Array(64);
  readonly wave = new Float32Array(128);

  private sinceHit = 1;
  private running = 0;
  private fast = 0;
  private slow = 0;
  private recovery = 0;
  private armed = true;
  private pending = 0;

  /** Sample a logarithmic spectrum, or the waveform, at a fractional position in [0,1]. */
  at(t: number, data = this.spectrum) {
    const x = clamp(t) * (data.length - 1), i = Math.floor(x);
    return mix(data[i], data[Math.min(i + 1, data.length - 1)], x - i);
  }

  update(audio: AudioFrame, dt: number, sensitivity: number, speed: number, repeatDrop: boolean) {
    const gain = audio.silent ? 0 : sensitivity;
    const decay = (seconds: number) => Math.exp(-dt / seconds);
    const follow = (x: number, target: number, seconds: number) => mix(target, x, decay(seconds));
    const rms = audio.silent ? 0 : audio.level.rms;
    const { sub, bass, lowMid, mid, highMid, treble } = audio.bands;
    // Mix bands as weighted averages before applying the sensitivity. Adding them
    // outright used to peg the mid and high controls throughout loud sections.
    this.level = follow(this.level, rmsLevel(rms, gain), 0.065);
    this.bass = follow(this.bass, softLevel((0.45 * sub + 0.55 * bass) * gain), 0.08);
    this.mid = follow(this.mid, softLevel((0.35 * lowMid + 0.65 * mid) * gain), 0.1);
    this.high = follow(this.high, softLevel((0.4 * highMid + 0.6 * treble) * gain), 0.05);
    this.calm = audio.silent || (audio.beat.confidence < 0.3 && this.level < 0.32) || this.level < 0.08;
    this.step = dt * speed;
    this.phase += this.step * (0.32 + this.level * 0.84 + this.mid * 0.28);

    // One heard drum can arrive both as an onset and as a validated beat. Strike once, keeping
    // the full pulse for the beat itself. Accents in unmetered music retain their smaller weight.
    const { kick, snare, hat } = audio.onsets;
    const strength = !audio.silent && beatHit(audio) ? beatStrength(audio) : 0;
    this.strong = strength >= STRONG_BEAT;
    const pulse = clamp(strength * gain), thump = kick.hit ? clamp(kick.strength * gain) : 0;
    this.sinceHit += dt;
    this.strike = this.sinceHit >= 0.105 ? Math.max(pulse, thump * 0.65) : 0;
    if (this.strike > 0) { this.sinceHit = 0; this.count++; }
    this.snap = snare.hit ? clamp(snare.strength * gain * 0.72) : 0;
    this.tick = hat.hit ? clamp(hat.strength * gain * 0.65) : 0;
    this.pulse = Math.max(pulse, this.pulse * decay(0.13));
    this.kick = Math.max(this.strike, this.kick * decay(0.105));
    this.snare = Math.max(this.snap, this.snare * decay(0.115));
    this.hat = Math.max(this.tick, this.hat * decay(0.07));

    // Let a sudden rise wait for the next strong beat. A sustained loud section can't retrigger.
    if (!this.running && rms > 0) this.fast = this.slow = rms;
    if (rms > 0 || this.running) this.running += dt;
    this.fast = follow(this.fast, rms, 0.24);
    this.slow = follow(this.slow, rms, 5.5);
    this.pending -= dt;
    this.recovery -= dt;
    if (this.fast < this.slow * 1.12) this.armed = true;
    if (this.armed && this.running > 4 && this.recovery <= 0 && this.level > 0.26 && this.fast > 1.38 * this.slow) {
      this.pending = 1.25;
      this.armed = false;
    }
    this.dropAge += this.step;
    this.dropped = repeatDrop ? this.dropAge >= 8 : this.pending > 0 && this.strong && this.level > 0.16;
    if (this.dropped) {
      this.dropAge = this.pending = 0;
      this.recovery = 12;
    }

    const fft = audio.spectrum({ fftSize: 2048, smoothing: 0.45 });
    const hz = audio.sampleRate / (2 * fft.length);
    let from = Math.round(35 / hz);
    for (let i = 0; i < this.spectrum.length; i++) {
      const to = Math.round(35 * Math.pow(440, (i + 1) / this.spectrum.length) / hz);
      const value = clamp(avg(fft, from, Math.max(from + 1, to)) * gain / 235);
      const band = this.spectrum[i];
      this.spectrum[i] = follow(band, value, value > band ? 0.028 : 0.15);
      from = to;
    }
    const signal = audio.waveformFloat({ fftSize: 2048 });
    const { left, right } = audio.stereo();
    let l = 0, r = 0;
    for (let i = 0; i < this.wave.length; i++) {
      this.wave[i] = follow(this.wave[i], clamp(avg(signal, i * 16, i * 16 + 16) * gain * 1.9, -1, 1), 0.045);
      l += left[i * 16] ** 2;
      r += right[i * 16] ** 2;
    }
    this.pan = follow(this.pan, gain ? (r - l) / (r + l + 0.02) : 0, 0.15);
  }
}

/** Damped servos. Subdivide long frames, including at the fastest playback setting. */
export class Springs {
  readonly value: Float32Array;
  readonly velocity: Float32Array;

  constructor(count: number) {
    this.value = new Float32Array(count);
    this.velocity = new Float32Array(count);
  }

  move(i: number, target: number, step: number, rate: number, damping = 0.74) {
    const n = Math.max(1, Math.ceil(step * rate * 2.5)), h = step / n;
    let x = this.value[i], v = this.velocity[i];
    for (let j = 0; j < n; j++) {
      v += ((target - x) * rate - 2 * damping * v) * rate * h;
      x += v * h;
    }
    this.velocity[i] = v;
    return this.value[i] = x;
  }
}
