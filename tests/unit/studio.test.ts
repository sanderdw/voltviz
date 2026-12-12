import { describe, expect, it } from 'vitest';
import { Analyzer, type DetectionSettings } from '../../src/audio/core/Analyzer';
import { applyEdits, defaults, parseProfile, type Marker } from '../../src/studio/model';
import { synth } from './synth';

describe('studio tuning', () => {
  it('uses the live defaults and keeps the spacing override local to an analyzer', () => {
    const { samples } = synth([{ seconds: 7, bpm: 160, kick: true, hats: 'offbeat' }], 44100, 1);
    function run(detection?: Partial<DetectionSettings>) {
      const analyzer = new Analyzer(44100, { detection });
      analyzer.process(samples);
      return analyzer.drainEvents().filter(e => e.type === 'kick');
    }
    const original = run();
    expect(original.length).toBeGreaterThan(12);
    expect(run({ kickGapMs: 500 }).length).toBeLessThan(original.length);
    expect(run(defaults)).toEqual(original);
  });

  it('accepts a round trip and rejects unsafe or incomplete profiles', () => {
    const custom = { ...defaults, style: 'chill', kick: 0.7 };
    expect(parseProfile(JSON.stringify(custom))).toEqual(custom);
    for (const changes of [{ kick: 0 }, { kickGapMs: 501 }, { style: 'other' }, { bassShare: undefined }, { hat: '1' }]) {
      expect(() => parseProfile(JSON.stringify({ ...custom, ...changes }))).toThrow();
    }
  });

  it('keeps corrections tied to their event when tuning adds or removes other events', () => {
    const kick: Marker = { type: 'kick', time: 2, strength: 1 };
    const manual: Marker = { ...kick, manual: true, time: 1 };
    const beat: Marker = { ...kick, type: 'hit' };
    const original = [kick, beat];
    const edit = { from: kick, to: manual };
    const extra = { ...kick, time: 0.75 };
    expect(applyEdits([extra, ...original], [edit])).toEqual([extra, manual, beat]);
    expect(applyEdits([beat], [edit])).toEqual([manual, beat]);
    expect(applyEdits(original, [edit, { from: manual }])).toEqual([beat]);
    expect(original).toEqual([kick, beat]);
  });
});
