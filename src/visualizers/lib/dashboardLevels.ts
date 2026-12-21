import type { AudioFrame } from '../../audio/types';
import { ema, rmsLevel, softLevel } from './audio';

/** One set of readings for the rings, horizontal meters and area chart.
 * The six vertical bars show the engine's full set of frequency bands. */
export class DashboardLevels {
  readonly bands = new Float32Array(6);
  readonly meters = new Float32Array(4);

  update(audio: Pick<AudioFrame, 'silent' | 'bands' | 'level'>, sensitivity: number, dt: number) {
    if (audio.silent) {
      this.bands.fill(0);
      this.meters.fill(0);
      return;
    }
    const { sub, bass, lowMid, mid, highMid, treble } = audio.bands;
    // Band data already has spectrum smoothing. RMS comes from the current waveform.
    const band = (x: number) => softLevel(x * sensitivity);
    this.bands[0] = this.meters[0] = band(sub);
    this.bands[1] = band(bass);
    this.bands[2] = band(lowMid);
    this.bands[3] = this.meters[1] = band(mid);
    this.bands[4] = band(highMid);
    this.bands[5] = this.meters[2] = band(treble);
    this.meters[3] = ema(this.meters[3], rmsLevel(audio.level.rms, sensitivity), 0.24, dt);
  }
}
