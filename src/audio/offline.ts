import type { AnalyzerEvent, AnalyzerState, DetectionSettings } from './core/Analyzer';
import type { StyleId } from './core/styles';

export type Profile = DetectionSettings & { style: StyleId };
// The detector's highest band is 16 kHz. Playback always uses the original file.
export const ANALYSIS_RATE = 32000;
export interface StreamRequest { file: File; duration: number; style: StyleId }
export type Pulse = Pick<AnalyzerState, 'time' | 'bpm' | 'pulseDivisor' | 'pulsePeriod' | 'confidence' | 'beatStrength'>;
export interface Timeline {
  events: Exclude<AnalyzerEvent, { type: 'beat' }>[];
  pulses: Pulse[];
  bpm: number;
  profile: Profile;
  peaks?: number[];
}
export type Request =
  | { samples: Float32Array; rate: number }
  | { channels: Float32Array[]; rate: number }
  | { profile: Profile; id: number; playback?: false }
  | { style: StyleId; id: number; playback: true };
export type Reply = { id: number; result: Timeline } | { id: number; progress: number };

export function mono(audio: AudioBuffer) {
  const samples = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / audio.numberOfChannels;
  }
  return samples;
}

/** The playback worker owns these channels. Reuse the first one for the mix. */
export function mixForPlayback(channels: Float32Array[]) {
  const samples = channels[0];
  const peaks = new Array<number>(120).fill(0);
  const span = Math.ceil(samples.length / peaks.length);
  for (let bin = 0; bin < peaks.length; bin++) {
    const end = Math.min(samples.length, (bin + 1) * span);
    let peak = 0;
    for (let i = bin * span; i < end; i++) {
      let sum = samples[i];
      for (let c = 1; c < channels.length; c++) sum += channels[c][i];
      const sample = sum / channels.length;
      samples[i] = sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    peaks[bin] = peak;
  }
  return { samples, peaks };
}

/** First item at or after the requested position, including an exact seek onto a hit. */
function lowerBound(items: readonly { time: number }[], time: number) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A new object for each uninterrupted run, even when seeking to the same position. */
export interface Passage { offset: number }

export class TimelineCursor {
  private next = 0;
  private passage: Passage | null = null;
  constructor(readonly map: Timeline) {}

  reset(passage: Passage | null) {
    this.passage = passage;
    this.next = passage ? lowerBound(this.map.events, passage.offset) : 0;
  }

  /** Deliver only newly crossed events. A paused or superseded passage can't fire. */
  read(now: number, lead: number, queue: AnalyzerEvent[]) {
    const { events, pulses } = this.map;
    if (!this.passage) return;
    while (this.next < events.length && events[this.next].time <= now + lead) {
      queue.push(events[this.next++]);
    }
    // Only events use frame lead. Hold the most recent pulse until the next sample.
    const index = lowerBound(pulses, now);
    return pulses[index]?.time === now ? pulses[index] : pulses[index - 1];
  }
}
