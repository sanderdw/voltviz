import { ADTS, AudioSampleSink, BlobSource, FLAC, Input, MP3, MP4, OGG, WAVE, WEBM } from 'mediabunny';
import { DEFAULT_DETECTION } from './core/Analyzer.ts';
import { Resampler } from './core/resampler.ts';
import { ANALYSIS_RATE, type Reply, type StreamRequest } from './offline.ts';
import { timelineBuilder } from './timelineBuilder.ts';

const send = (message: Reply) => self.postMessage(message);

// Decode only a few packets ahead. Never materialize the full file or its decoded channels.
async function prepare({ file, duration, style }: StreamRequest) {
  const input = new Input({
    source: new BlobSource(file, { maxCacheSize: 2 * 1024 * 1024 }),
    formats: [MP3, MP4, FLAC, OGG, WAVE, ADTS, WEBM],
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new Error('Unsupported audio codec');
    let resampler: Resampler | undefined;
    const builder = timelineBuilder(ANALYSIS_RATE, { ...DEFAULT_DETECTION, style }, true);
    const mono = new Float32Array(4096);
    const channel = new Float32Array(mono.length);
    const out = new Float64Array(Math.ceil(mono.length * ANALYSIS_RATE / 8000) + 4);
    const peaks = new Array<number>(120).fill(0);
    let frames = 0;
    let rate = 0;
    let last = performance.now();

    for await (const packet of new AudioSampleSink(track).samples()) {
      try {
        // HE-AAC may decode at twice the rate in the container header.
        if (!resampler) {
          rate = packet.sampleRate;
          if (rate < 8000 || rate > 192000) throw new Error('Unsupported sample rate');
          resampler = new Resampler(rate, ANALYSIS_RATE);
        }
        const span = Math.ceil(duration * rate / peaks.length);
        // Trim encoder preroll and overlaps, and preserve small gaps on the media clock.
        const delta = Math.round(packet.timestamp * rate) - frames;
        if (delta + packet.numberOfFrames <= 0) continue;
        if (packet.sampleRate !== rate || Math.abs(delta) > rate * 0.1 || frames > (duration + 1) * rate) {
          throw new Error('Discontinuous audio timestamps');
        }
        if (delta > 0) {
          mono.fill(0);
          for (let gap = delta; gap > 0; gap -= mono.length) {
            builder.process(out, resampler.pushTo(mono, Math.min(gap, mono.length), out));
          }
          frames += delta;
        }
        for (let offset = Math.max(0, -delta); offset < packet.numberOfFrames; offset += mono.length) {
          const length = Math.min(mono.length, packet.numberOfFrames - offset);
          mono.fill(0, 0, length);
          for (let c = 0; c < packet.numberOfChannels; c++) {
            packet.copyTo(channel, { format: 'f32-planar', planeIndex: c, frameOffset: offset, frameCount: length });
            for (let i = 0; i < length; i++) mono[i] += channel[i] / packet.numberOfChannels;
          }
          for (let i = 0; i < length; i++) {
            const bin = Math.min(peaks.length - 1, Math.floor((frames + i) / span));
            peaks[bin] = Math.max(peaks[bin], Math.abs(mono[i]));
          }
          builder.process(out, resampler.pushTo(mono, length, out));
          frames += length;
        }
      } finally {
        packet.close();
      }
      if (performance.now() - last > 80) {
        send({ id: 1, progress: Math.min(1, frames / rate / duration) });
        last = performance.now();
      }
    }
    if (!frames || Math.abs(frames / rate - duration) > 0.25) throw new Error('Incomplete audio');
    return builder.finish(peaks);
  } finally {
    input.dispose();
  }
}

self.onmessage = async ({ data }: MessageEvent<StreamRequest>) => {
  try {
    send({ id: 1, result: await prepare(data) });
  } catch {
    // Let the player use the browser decoder for unsupported containers and codecs.
    self.postMessage({ unsupported: true });
  }
};
