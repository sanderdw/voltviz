import { DEFAULT_DETECTION } from './core/Analyzer.ts';
import { timelineBuilder } from './timelineBuilder.ts';
import { mixForPlayback, type Reply, type Request } from './offline.ts';

let samples: Float32Array;
let peaks: number[] | undefined;
let rate: number;
let latest = 0;
const send = (message: Reply) => self.postMessage(message);

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if ('samples' in data) {
    samples = data.samples;
    peaks = undefined;
    rate = data.rate;
    return;
  }
  if ('channels' in data) {
    ({ samples, peaks } = mixForPlayback(data.channels));
    rate = data.rate;
    return;
  }
  const { id } = data;
  const profile = 'profile' in data ? data.profile : { ...DEFAULT_DETECTION, style: data.style };
  latest = id;
  const builder = timelineBuilder(rate, profile, !!data.playback);
  let last = performance.now();
  // Yield between chunks for progress and cancellation. A new profile can
  // supersede this pass without copying the entire PCM buffer again.
  for (let i = 0; i < samples.length; i += 4096) {
    builder.process(samples, Math.min(4096, samples.length - i), i);
    if (performance.now() - last > 80) {
      send({ id, progress: i / samples.length });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (latest !== id) return;
      last = performance.now();
    }
  }
  send({ id, result: builder.finish(peaks) });
};
