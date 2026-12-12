/**
 * Count public onset events separately from grid hits and fallback accents.
 *   node scripts/eval/audit-kicks.ts [.cache/test-audio/genre-*.wav]
 * Optional files require ffmpeg. Their kick counts are activity, not ground truth.
 */
import { basename } from 'node:path';
import { Analyzer } from '../../src/audio/core/Analyzer.ts';
import { STRONG_BEAT } from '../../src/visualizers/lib/audio.ts';
import { synth, type Section } from '../../tests/unit/synth.ts';
import { matchBeats } from './lib/metrics.ts';
import { streamMono } from './lib/stream.ts';

function audit(name: string, rate: number, style: 'auto' | 'chill') {
  const analyzer = new Analyzer(rate, { style });
  const kicks: number[] = [];
  let hits = 0, strong = 0, accents = 0, fromMid = 0;
  let previous = '';
  function process(block: Float32Array) {
    analyzer.process(block);
    for (const event of analyzer.drainEvents()) {
      if (event.type === 'kick') kicks.push(event.time);
      if (event.type === 'accent') accents++;
      if (event.type === 'hit') {
        hits++;
        if (previous === 'snare') fromMid++;
        if (event.strength >= STRONG_BEAT) strong++;
      }
      // Analyzer emits the source onset immediately before its hit.
      previous = event.type;
    }
  }
  function report(reference?: number[]) {
    const seconds = analyzer.state.time;
    // The picker needs half a second of history. Only score drum controls after warmup.
    const expected = reference?.filter(t => t >= 0.5);
    const matched = expected ? `${matchBeats(expected, kicks, 0.05).length}/${expected.length}` : '-';
    console.log([name, rate, style, seconds.toFixed(2), kicks.length, (60 * kicks.length / seconds).toFixed(1), matched,
      hits, fromMid, strong, accents].join('\t'));
  }
  return { process, report };
}

console.log('signal\tHz\tstyle\tseconds\tkicks\tkicks/min\tmatched/expected\thits\tvia mid\tstrong hits\taccents');
for (const rate of [44100, 48000]) {
  const base = { seconds: 20, bpm: 84, gain: 0.1 };
  const make = (extra: Partial<Section>) => {
    const { samples, beats } = synth([{ ...base, ...extra }], rate);
    return { samples, reference: extra.kick ? beats : undefined };
  };
  const tone = (hz: number) => ({
    samples: Float32Array.from({ length: rate * base.seconds },
      (_, i) => base.gain * Math.sin(2 * Math.PI * hz * i / rate)),
    reference: undefined,
  });
  const signals = {
    silence: make({}), '55 Hz': tone(55), '110 Hz': tone(110), pad: make({ pad: true }),
    strum: make({ strum: true }), 'rolling bass': make({ rollingBass: true }),
    '128 BPM kick': make({ bpm: 128, kick: true }),
    'quiet 128 BPM kick': make({ bpm: 128, kick: true, gain: 0.01 }),
    '128 BPM kick with bass, hats and clap': make({ bpm: 128, kick: true, rollingBass: true, hats: 'offbeat', clap: true }),
  };
  for (const [name, { samples, reference }] of Object.entries(signals)) {
    for (const style of ['auto', 'chill'] as const) {
      const run = audit(name, rate, style);
      for (let i = 0; i < samples.length; i += 128) run.process(samples.subarray(i, i + 128));
      run.report(reference);
    }
  }
  for (const path of process.argv.slice(2)) {
    const auto = audit(basename(path), rate, 'auto');
    const chill = audit(basename(path), rate, 'chill');
    await streamMono(path, { sampleRate: rate }, block => {
      auto.process(block);
      chill.process(block);
    });
    auto.report();
    chill.report();
  }
}
