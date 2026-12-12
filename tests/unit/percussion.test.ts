import { describe, expect, it } from 'vitest';
import { matchBeats } from '../../scripts/eval/lib/metrics';
import { Analyzer } from '../../src/audio/core/Analyzer';
import { STRONG_BEAT } from '../../src/visualizers/lib/audio';
import { synth } from './synth';

for (const rate of [44100, 48000]) {
  const section = { seconds: 12, bpm: 84, gain: 0.1 };
  const analyze = (samples: Float32Array, style: 'auto' | 'chill' = 'auto') => {
    const a = new Analyzer(rate, { style });
    for (let i = 0; i < samples.length; i += 128) a.process(samples.subarray(i, i + 128));
    return a.drainEvents();
  };

  describe(`percussion at ${rate} Hz`, () => {
    it('rejects constant bass tones, a swelling chord and a sustained pad', () => {
      const tone = (hz: number) => Float32Array.from({ length: 6 * rate },
        (_, i) => 0.1 * Math.sin(2 * Math.PI * hz * i / rate));
      const swell = Float32Array.from({ length: 6 * rate }, (_, i) => {
        const t = 2 * Math.PI * i / rate;
        return (0.05 + 0.045 * Math.sin(t)) * (Math.sin(55 * t) + Math.sin(110 * t) + Math.sin(165 * t));
      });
      for (const samples of [tone(55), tone(110), swell, synth([{ ...section, pad: true }], rate).samples]) {
        const events = analyze(samples);
        expect(events.filter(e => e.type === 'kick' || e.type === 'hit' || e.type === 'accent')).toEqual([]);
      }
    });

    it('keeps acoustic rhythm gentle and rejects rolling bass as kicks', () => {
      for (const style of ['auto', 'chill'] as const) {
        for (const pattern of [{ strum: true }, { rollingBass: true }]) {
          const events = analyze(synth([{ ...section, ...pattern }], rate).samples, style);
          expect(events.filter(e => e.type === 'kick')).toEqual([]);
          const hits = events.filter(e => e.type === 'hit');
          if (pattern.strum) expect(hits.length).toBeGreaterThan(3);
          expect(hits.every(hit => hit.strength < STRONG_BEAT)).toBe(true);
        }
      }
    });

    it('retains quiet and mixed kicks without adding off-beat bass notes', () => {
      for (const pattern of [{ gain: 0.01 }, { rollingBass: true, hats: 'offbeat' as const, clap: true }]) {
        const s = synth([{ ...section, bpm: 128, kick: true, ...pattern }], rate);
        const ref = s.beats.filter(t => t >= 0.5);
        for (const style of ['auto', 'chill'] as const) {
          const kicks = analyze(s.samples, style).filter(e => e.type === 'kick').map(e => e.time);
          const matches = matchBeats(ref, kicks, 0.05);
          expect(matches.length / ref.length).toBeGreaterThanOrEqual(0.95);
          expect(matches.length / kicks.length).toBeGreaterThanOrEqual(0.95);
        }
      }
    });

    it('rejects off-beat hats coinciding with bass notes at slow and fast tempos', () => {
      for (const bpm of [96, 175]) {
        const s = synth([{ seconds: 12, bpm, kick: true, rollingBass: true, hats: 'offbeat', clap: true }], rate);
        const ref = s.beats.filter(t => t >= 0.5);
        const kicks = analyze(s.samples).filter(e => e.type === 'kick').map(e => e.time);
        const matches = matchBeats(ref, kicks, 0.05);
        expect(matches.length / ref.length).toBeGreaterThanOrEqual(0.95);
        expect(matches.length / kicks.length).toBeGreaterThanOrEqual(0.95);
      }
    });

    it('recognizes a descending drum without a high-frequency click', () => {
      const samples = Float32Array.from({ length: 8 * rate }, (_, i) => {
        const t = (i / rate) % 0.5;
        const phase = 2 * Math.PI * (50 * t + 110 / 30 * (1 - Math.exp(-30 * t)));
        return 0.25 * Math.sin(phase) * Math.exp(-t / 0.12);
      });
      const times = analyze(samples).filter(e => e.type === 'kick').map(e => e.time);
      expect(matchBeats(Array.from({ length: 15 }, (_, i) => (i + 1) / 2), times, 0.05).length).toBeGreaterThanOrEqual(14);
    });
  });
}
