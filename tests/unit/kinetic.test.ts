import { describe, expect, it } from 'vitest';
import type { AudioFrame } from '../../src/audio/types';
import { FilmQuality } from '../../src/visualizers/lib/film';
import { Score, Springs } from '../../src/visualizers/lib/kinetic/score';
import { createDirector } from '../../src/visualizers/lib/kinetic/stage';

/** Only the inputs the installations consume. No audio device or WebGL context is needed. */
function frame() {
  const fft = new Uint8Array(1024);
  const channel = new Float32Array(2048);
  const onset = { hit: false, strength: 0 };
  return {
    silent: false, sampleRate: 48000,
    level: { rms: 0.1, peak: 0.25 },
    bands: { sub: 0.12, bass: 0.2, lowMid: 0.3, mid: 0.1, highMid: 0.11, treble: 0.05 },
    beat: { isBeat: false, strength: 0, accent: 0, confidence: 1 },
    onsets: { kick: { ...onset }, snare: { ...onset }, hat: { ...onset } },
    spectrum: () => fft, waveformFloat: () => channel, stereo: () => ({ left: channel, right: channel }),
  } as AudioFrame;
}

describe('kinetic installations', () => {
  it('holds through silence and drops while the sculpture changes, then resumes cuts on Auto', () => {
    const director = createDirector({
      shots: ['stage', 'rim', 'plan'].map(name => ({ name, eye: [0, 1, 2], aim: [0, 0, 0], lens: 1, width: 1 })),
      figures: ['orbit', 'wave'], look: 'gold',
    }, new URLSearchParams());
    const score = new Score();
    const advance = (seconds: number, dropped = false) => {
      score.step = seconds;
      score.dropped = dropped;
      return director.advance(score, false, false);
    };
    expect(director.views.current).toBe('stage');
    director.views.select('rim');
    expect(advance(0.1)).toMatchObject({ shot: { name: 'rim' }, cut: true });
    expect(advance(23)).toMatchObject({ shot: { name: 'rim' }, cut: false, figure: 'wave' });
    expect(advance(0.1, true).cut).toBe(false);
    director.views.select(null);
    expect(advance(0.1).cut).toBe(false);
    expect(advance(20)).toMatchObject({ shot: { name: 'plan' }, cut: true });
    expect(advance(0.1, true)).toMatchObject({ shot: { name: 'stage' }, cut: true });
  });

  it('keeps individual hinges stable at maximum speed even on long frames', () => {
    const hinges = new Springs(2);
    // At 3× speed the host's maximum 0.1 s frame advances the mechanism by 0.3 s.
    for (let i = 0; i < 100; i++) {
      const position = hinges.move(0, i % 2, 0.3, 16, 0.53);
      expect(Math.abs(position)).toBeLessThan(1.5);
    }
    for (let i = 0; i < 10; i++) hinges.move(0, 0.35, 0.3, 16, 0.53);
    expect(hinges.value[0]).toBeCloseTo(0.35, 5);
    expect(hinges.velocity[0]).toBeCloseTo(0, 5);
    expect(hinges.value[1]).toBe(0);
  });

  it('only keeps reductions in resolution that improved the frame rate', () => {
    function run(rates: number[]) {
      const quality = new FilmQuality(5);
      const changes: number[] = [];
      for (const [i, fps] of rates.entries()) {
        const frames = i ? 90 : 40;
        for (let f = 0; f < frames; f++) if (quality.update(1 / fps)) changes.push(quality.index);
      }
      return changes;
    }
    expect(run([60, 60, 60])).toEqual([]);
    expect(run([30, 30, 30])).toEqual([2, 0]);
    expect(run([30, 45, 60])).toEqual([2, 3]);
  });

  it('coalesces an early kick and its beat, but keeps the beat flash and independent percussion', () => {
    const s = new Score(), audio = frame();
    audio.onsets.kick.hit = true;
    audio.onsets.kick.strength = 1;
    s.update(audio, 0.02, 1, 1, false);
    expect(s.strike).toBeGreaterThan(0);
    expect(s.pulse).toBe(0);
    audio.onsets.kick.hit = false;
    audio.beat.isBeat = audio.onsets.hat.hit = audio.onsets.snare.hit = true;
    audio.beat.strength = audio.onsets.hat.strength = audio.onsets.snare.strength = 1;
    s.update(audio, 0.02, 0.5, 1, false);
    expect(s.count).toBe(1);
    expect(s.strike).toBe(0);
    expect(s.pulse).toBe(0.5);
    expect(s.tick).toBeGreaterThan(0);
    expect(s.snap).toBeGreaterThan(0);
  });

  it('holds a rise for a heard beat and fires only once over sustained loud music', () => {
    const s = new Score(), audio = frame();
    const update = () => s.update(audio, 0.05, 1, 1, false);
    for (let i = 0; i < 110; i++) update();
    audio.level.rms = 0.38;
    for (let i = 0; i < 8; i++) { update(); expect(s.dropped).toBe(false); }
    audio.beat.isBeat = true;
    audio.beat.strength = 1;
    update();
    expect(s.dropped).toBe(true);
    expect(s.dropAge).toBe(0);
    for (let i = 0; i < 320; i++) {
      audio.beat.isBeat = i % 10 === 9;
      update();
      expect(s.dropped).toBe(false);
    }
  });

  it('decays in real time, independent of display rate and mechanical speed', () => {
    function after(fps: number, speed: number) {
      const s = new Score(), audio = frame();
      audio.level.rms = audio.bands.lowMid = audio.bands.mid = 0;
      audio.beat.accent = 0.35;
      s.update(audio, 0, 1, speed, false);
      audio.beat.accent = 0;
      for (let i = 0; i < fps / 2; i++) s.update(audio, 1 / fps, 1, speed, false);
      return s;
    }
    const a = after(20, 0.1), b = after(60, 3);
    expect(a.pulse).toBeCloseTo(0.35 * Math.exp(-0.5 / 0.13), 6);
    expect(a.pulse).toBeCloseTo(b.pulse, 6);
    expect(b.phase).toBeCloseTo(a.phase * 30, 6);
  });

  it('keeps continuous levels responsive in loud mixes without weakening a beat', () => {
    const s = new Score(), audio = frame();
    const settle = (value: number) => {
      for (const key of Object.keys(audio.bands) as (keyof AudioFrame['bands'])[]) audio.bands[key] = value;
      audio.level.rms = value / 2;
      for (let i = 0; i < 60; i++) s.update(audio, 1 / 60, 1, 1, false);
      return [s.bass, s.mid, s.high, s.level];
    };
    const loud = settle(0.7);
    const louder = settle(0.95);
    louder.forEach((value, i) => {
      expect(value).toBeLessThan(0.99);
      expect(value - loud[i]).toBeGreaterThan(0.04);
    });
    audio.beat.isBeat = true;
    audio.beat.strength = 1;
    s.update(audio, 1 / 60, 1, 1, false);
    expect(s.pulse).toBe(1);
  });

  it('bounds the spectrum and waveform and falls quiet even if stale samples remain', () => {
    const s = new Score(), audio = frame();
    audio.spectrum().fill(255);
    audio.waveformFloat().fill(-1);
    for (let i = 0; i < 20; i++) s.update(audio, 0.1, 3, 3, false);
    expect(s.at(1)).toBeCloseTo(1);
    expect(s.at(0, s.wave)).toBeCloseTo(-1);
    audio.silent = true;
    audio.beat.isBeat = audio.onsets.kick.hit = true;
    audio.beat.strength = audio.onsets.kick.strength = 1;
    for (let i = 0; i < 20; i++) s.update(audio, 0.1, 3, 3, false);
    expect(s.calm).toBe(true);
    expect(s.strike).toBe(0);
    expect(s.at(0.33)).toBeCloseTo(0, 4);
    expect(s.at(0.6, s.wave)).toBeCloseTo(0, 4);
    expect(audio.spectrum()[0]).toBe(255);
    expect(audio.waveformFloat()[0]).toBe(-1);
  });

  it('interpolates the signed waveform and follows the louder stereo channel', () => {
    const s = new Score(), audio = frame();
    const signal = audio.waveformFloat(), quiet = new Float32Array(signal.length);
    signal.fill(-0.25, 0, 1024);
    signal.fill(0.25, 1024);
    audio.stereo = () => ({ left: quiet, right: signal });
    for (let i = 0; i < 20; i++) s.update(audio, 0.1, 1, 1, false);
    expect(s.at(0, s.wave)).toBeCloseTo(-0.475);
    expect(s.at(0.5, s.wave)).toBeCloseTo(0);
    expect(s.at(1, s.wave)).toBeCloseTo(0.475);
    expect(s.pan).toBeGreaterThan(0.9);
    audio.stereo = () => ({ left: signal, right: quiet });
    for (let i = 0; i < 20; i++) s.update(audio, 0.1, 1, 1, false);
    expect(s.pan).toBeLessThan(-0.9);
  });
});
