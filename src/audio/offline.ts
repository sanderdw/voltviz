import type { AnalyzerEvent, AnalyzerState, DetectionSettings } from './core/Analyzer';
import type { StyleId } from './core/styles';

export type Profile = DetectionSettings & { style: StyleId };
export type Pulse = Pick<AnalyzerState, 'time' | 'bpm' | 'pulseDivisor' | 'pulsePeriod' | 'confidence' | 'beatStrength'>;
export interface Timeline {
  events: Exclude<AnalyzerEvent, { type: 'beat' }>[];
  pulses: Pulse[];
  bpm: number;
  profile: Profile;
}
export type Request =
  | { samples: Float32Array; rate: number }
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

/** Audio clock positions, in seconds, for the current uninterrupted run of a buffer. */
export interface Passage { start: number; offset: number }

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
    return pulses[lowerBound(pulses, now)] ?? pulses.at(-1);
  }
}
