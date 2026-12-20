import { Analyzer, HIT_CONFIDENCE_MIN, type AnalyzerEvent } from './core/Analyzer.ts';
import type { Profile, Timeline } from './offline.ts';

/** Use the same detector and event ordering for Studio, short clips and streamed files. */
export function timelineBuilder(rate: number, profile: Profile, playback: boolean) {
  const analyzer = new Analyzer(rate, { style: profile.style, detection: profile });
  const events: Timeline['events'] = [];
  const pulses: Timeline['pulses'] = [];
  const batch: AnalyzerEvent[] = [];
  const tempos: number[] = [];

  function process(samples: ArrayLike<number>, length: number, offset = 0) {
    analyzer.process(samples, length, offset);
    analyzer.drainInto(batch);
    if (playback) {
      const { time, bpm, pulseDivisor, pulsePeriod, confidence, beatStrength } = analyzer.state;
      // Decoder packet sizes vary. Keep a compact pulse history at roughly 12 Hz.
      if (!pulses.length || time - pulses[pulses.length - 1].time >= 0.08) {
        pulses.push({ time, bpm, pulseDivisor, pulsePeriod, confidence, beatStrength });
      }
    }
    for (const e of batch) {
      if (e.type === 'beat') {
        if (e.confidence >= HIT_CONFIDENCE_MIN) tempos.push(e.bpm);
      } else {
        events.push(e);
      }
    }
    batch.length = 0;
  }

  function finish(peaks?: number[]): Timeline {
    tempos.sort((a, b) => a - b);
    events.sort((a, b) => a.time - b.time);
    return { events, pulses, bpm: Math.round(tempos[tempos.length >> 1] || 0), profile, peaks };
  }

  return { process, finish };
}
