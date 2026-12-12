import { describe, expect, it } from 'vitest';
import { Analyzer, type DetectionSettings } from '../../src/audio/core/Analyzer';
import { applyEdits, defaults, lanePulse, markerLevel, parseProfile, sameProfile, type Marker } from '../../src/studio/model';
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

  it('reproduces the unfiltered rolling bass response without changing live defaults', () => {
    const { samples } = synth([{ seconds: 8, bpm: 84, rollingBass: true }], 44100);
    function count(detection?: DetectionSettings) {
      const analyzer = new Analyzer(44100, { detection });
      analyzer.process(samples);
      return analyzer.drainEvents().filter(e => e.type === 'kick').length;
    }
    const unfiltered = { ...defaults, percussionGate: false };
    expect(count(unfiltered)).toBe(31);
    expect(count()).toBe(0);
    expect(count(defaults)).toBe(0);
    expect(sameProfile(unfiltered, defaults)).toBe(false);
  });

  it('accepts a round trip and rejects unsafe or incomplete profiles', () => {
    const custom = { ...defaults, style: 'chill', kick: 0.7 };
    expect(parseProfile(JSON.stringify(custom))).toEqual(custom);
    expect(parseProfile(JSON.stringify({ ...custom, percussionGate: undefined }))).toEqual(custom);
    expect(() => parseProfile(JSON.stringify({ ...custom, percussionGate: 'false' }))).toThrow();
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

describe('studio detection lights', () => {
  const first: Marker = { type: 'kick', time: 1, strength: 1 };
  const second: Marker = { ...first, time: 1.125, strength: 4, manual: true };
  const points = [first, second];

  it('holds, fades and retriggers at the latest marker without anticipating it', () => {
    expect(lanePulse([], 1, 0)).toBeUndefined();
    expect(lanePulse(points, 0.999, 0)).toBeUndefined();
    expect(lanePulse(points, 1, 0)).toEqual({ marker: first, glow: 1 });
    expect(lanePulse(points, 1.1, 0)?.glow).toBeLessThan(1);
    expect(lanePulse(points, 1.125, 0)).toEqual({ marker: second, glow: 1 });
    expect(lanePulse(points, 1.34, 0)).toBeUndefined();
    expect(lanePulse([{ ...first, type: 'hat' }], 1.13, 0)).toBeUndefined();
  });

  it('excludes earlier markers after a seek or loop, including backward jumps', () => {
    expect(lanePulse(points, 1.18, 1.15)).toBeUndefined();
    expect(lanePulse(points, 1.04, 1)?.marker).toBe(first);
    expect(lanePulse(points, 1.04, 1.01)).toBeUndefined();
  });

  it('scales the meter like the waveform markers for each detector', () => {
    expect(markerLevel(first)).toBe(0.5);
    expect(markerLevel(second)).toBe(1);
    expect(markerLevel({ ...first, type: 'hit' })).toBe(1);
    expect(markerLevel({ ...first, type: 'accent', strength: 0.45 })).toBe(1);
    expect(markerLevel({ ...first, strength: 12 })).toBe(1);
  });
});
