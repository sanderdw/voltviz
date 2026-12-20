import { Analyzer, DEFAULT_DETECTION, HIT_CONFIDENCE_MIN, type AnalyzerEvent } from './core/Analyzer.ts';
import type { Timeline, Reply, Request } from './offline.ts';

let samples: Float32Array;
let rate: number;
let latest = 0;
const send = (message: Reply) => self.postMessage(message);

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if ('samples' in data) {
    samples = data.samples;
    rate = data.rate;
    return;
  }
  const { id } = data;
  const profile = 'profile' in data ? data.profile : { ...DEFAULT_DETECTION, style: data.style };
  latest = id;
  const analyzer = new Analyzer(rate, { style: profile.style, detection: profile });
  const events: Timeline['events'] = [];
  const pulses: Timeline['pulses'] = [];
  const batch: AnalyzerEvent[] = [];
  const tempos: number[] = [];
  let last = performance.now();
  // Yield between chunks for progress and cancellation. A new profile can
  // supersede this pass without copying the entire PCM buffer again.
  for (let i = 0; i < samples.length; i += 4096) {
    analyzer.process(samples, Math.min(4096, samples.length - i), i);
    analyzer.drainInto(batch);
    if (data.playback) {
      const { time, bpm, pulseDivisor, pulsePeriod, confidence, beatStrength } = analyzer.state;
      pulses.push({ time, bpm, pulseDivisor, pulsePeriod, confidence, beatStrength });
    }
    for (const e of batch) {
      if (e.type === 'beat') {
        if (e.confidence >= HIT_CONFIDENCE_MIN) tempos.push(e.bpm);
      } else {
        events.push(e);
      }
    }
    batch.length = 0;
    if (performance.now() - last > 80) {
      send({ id, progress: i / samples.length });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (latest !== id) return;
      last = performance.now();
    }
  }
  tempos.sort((a, b) => a - b);
  events.sort((a, b) => a.time - b.time);
  send({ id, result: { events, pulses, bpm: Math.round(tempos[tempos.length >> 1] || 0), profile } });
};
