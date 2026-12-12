import { describe, expect, it } from 'vitest';
import { frameEventLead } from '../../src/audio/AudioEngine';
import { Analyzer, type AnalyzerEvent } from '../../src/audio/core/Analyzer';
import { MelFrontend, N_MELS } from '../../src/audio/core/melFrontend';
import { PeakPicker } from '../../src/audio/core/peakPicker';
import { Resampler } from '../../src/audio/core/resampler';
import { FrameHistory } from '../../src/audio/core/ring';
import { AnalysisCore } from '../../src/audio/host/analysisCore';
import { FALLBACK_BUFFER_SIZE, fallbackBlockStart } from '../../src/audio/host/scriptProcessorHost';
import { synth } from './synth';

describe('analysis host', () => {
  it('preserves events and hop histories in both worklet and fallback blocks', () => {
    const rate = 44100;
    const { samples } = synth([{ seconds: 8, bpm: 120, kick: true, hats: 'offbeat' }], rate);
    const run = (block: number) => {
      const events: AnalyzerEvent[] = [];
      const kick: number[] = [];
      const core = new AnalysisCore(rate, m => {
        if (m.type === 'analysis') {
          events.push(...m.events);
          kick.push(...m.kick);
        }
      }, false);
      for (let i = 0; i < samples.length; i += block) {
        const x = samples.subarray(i, i + block);
        core.process([x, x], x.length, i / rate);
      }
      return { events, kick };
    };
    const worklet = run(128), fallback = run(1024);
    expect(fallback.events).toEqual(worklet.events);
    const common = Math.min(fallback.kick.length, worklet.kick.length);
    expect(common).toBeGreaterThan(Math.floor(samples.length / 256) - 4);
    expect(fallback.kick.slice(0, common)).toEqual(worklet.kick.slice(0, common));
  });

  it('anchors AI windows to stream samples after repeated toggles and rejects stale results', () => {
    const rate = 48000;
    const a = new Analyzer(rate);
    const pause = Math.round(7.25 * rate) + 37;
    a.process(new Float32Array(pause));
    expect(a.state.silent).toBe(true);
    a.setNeuralActive(true);
    const input = new Float32Array(rate * 4 + 512).fill(0.2);
    a.process(input);
    const first = a.takeNeuralRequest()!;
    expect(a.state.songChanges).toBe(0);
    expect(first.validFrom).toBeCloseTo(pause / rate, 8);
    expect(Math.abs(first.t0 + 10 - a.state.time)).toBeLessThan(0.03);
    a.tracker.neuralConfidence = 1;
    a.setNeuralActive(false);
    expect(a.tracker.neuralConfidence).toBe(0);
    expect(a.applyNeural(first.t0, new Float32Array(500), first.validFrom)).toBeNull();
    a.process(new Float32Array(rate));
    a.songChanged();
    a.setNeuralActive(true);
    expect(a.applyNeural(first.t0, new Float32Array(500), first.validFrom)).toBeNull();
    a.process(new Float32Array(input.length));
    const next = a.takeNeuralRequest()!;
    expect(next.validFrom).toBeCloseTo((pause + input.length + rate) / rate, 8);
    expect(Math.abs(next.t0 + 10 - a.state.time)).toBeLessThan(0.03);
    expect(next.frames.every(x => x === 0)).toBe(true);
  });

  it('cached five-hop peaks match direct reads across wraparound and both edges', () => {
    const h = new FrameHistory(11, true);
    for (let i = 0; i < 40; i++) {
      h.push(Math.sin(i));
      for (let c = i - 14; c <= i + 2; c++) {
        const peak = Math.max(0, ...[-2, -1, 0, 1, 2].map(d => h.at(c + d)));
        expect(h.peak5(c)).toBe(peak);
      }
    }
  });

  it('keeps a 48 kHz sine in phase across block boundaries and reset', () => {
    const r = new Resampler(48000, 22050);
    const samples = Float32Array.from({ length: 48000 }, (_, i) => Math.sin(2 * Math.PI * 1000 * i / 48000));
    const out: number[] = [];
    for (let i = 0; i < samples.length; i += 128) r.push(samples, 128, v => out.push(v), i);
    expect(out.length).toBeGreaterThan(22000);
    let error = 0;
    for (let i = 100; i < out.length; i++) error = Math.max(error, Math.abs(out[i] - Math.sin(2 * Math.PI * 1000 * i / 22050)));
    expect(error).toBeLessThan(0.001);
    r.reset();
    const restarted: number[] = [];
    r.push(samples, 512, v => restarted.push(v));
    expect(restarted).toEqual(out.slice(0, restarted.length));
  });

  it('resampler and mel frontend preserve exact transitions across silence and ring wraparound', () => {
    const rate = 48000;
    const tone = Float32Array.from({ length: rate }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / rate));
    const silence = new Float32Array(rate);
    const signal = new Float32Array(rate * 3);
    signal.set(silence, 0);
    signal.set(tone, rate);
    signal.set(silence, rate * 2);

    // Small capacity (80 frames = 1.6 s) forces ring wraparound during the 3 s signal.
    const feBlock = new MelFrontend(rate, 80);
    const feWhole = new MelFrontend(rate, 80);
    for (let i = 0; i < signal.length; i += 128) feBlock.push(signal, Math.min(128, signal.length - i), i);
    feWhole.push(signal, signal.length, 0);
    expect(feBlock.frames).toBe(feWhole.frames);
    const a = new Float32Array(80 * N_MELS);
    const b = new Float32Array(80 * N_MELS);
    expect(feBlock.latest(80, a)).toBe(feWhole.latest(80, b));
    let maxDiff = 0;
    for (let i = 0; i < a.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
    expect(maxDiff).toBeLessThan(1e-6);
    // Final frames (deep into trailing silence) must be exact zeros.
    const tail = a.subarray(75 * N_MELS);
    expect(tail.every(v => v === 0)).toBe(true);
    // Earlier frames (covering the tone) must be non-zero.
    expect(a.subarray(0, 20 * N_MELS).some(v => v > 0)).toBe(true);
  });

  it('supports opt-in history, throttles silent posts, and still flushes events immediately', () => {
    const rate = 48000;
    const silentMsgs: number[] = [];
    const core = new AnalysisCore(rate, m => {
      if (m.type === 'analysis') {
        expect(m.phase.length).toBe(0);
        silentMsgs.push(m.state.time);
      }
    }, false, 'auto', false);
    const zero = new Float32Array(128);
    for (let i = 0; i < rate * 4; i += 128) core.process([zero, zero], 128, i / rate);
    // Throttled to ~10 Hz on sustained silence (<< 43 Hz active state cadence).
    expect(silentMsgs.length).toBeLessThan(60);

    // Enabling history at runtime begins populating diagnostic arrays immediately.
    const historyLens: number[] = [];
    const events: AnalyzerEvent[] = [];
    const coreToggle = new AnalysisCore(rate, m => {
      if (m.type === 'analysis') {
        historyLens.push(m.kick.length);
        events.push(...m.events);
      }
    }, false, 'auto', false);
    const { samples } = synth([{ seconds: 4, bpm: 128, kick: true, hats: 'offbeat' }], rate);
    for (let i = 0; i < samples.length; i += 128) {
      if (i === rate * 2) coreToggle.onMessage({ type: 'history', enabled: true });
      const s = samples.subarray(i, Math.min(samples.length, i + 128));
      coreToggle.process([s, s], s.length, i / rate);
    }
    expect(historyLens[0]).toBe(0);
    expect(historyLens.at(-1)).toBeGreaterThan(0);
    expect(events.some(e => e.type === 'kick')).toBe(true);
  });

  it('anchors ScriptProcessor fallback timestamps to input block start and bounds frame lead', () => {
    expect(FALLBACK_BUFFER_SIZE).toBe(512);
    const d = 512 / 48000;
    // Firefox/Safari: playbackTime === currentTime === t0 + d -> input start is t0.
    expect(fallbackBlockStart(1.0 + d, 1.0 + d, d)).toBeCloseTo(1.0, 9);
    // Chromium: playbackTime === t0 + 2d while currentTime ≈ t0 + d -> input start is t0 (no +2d shift).
    expect(fallbackBlockStart(1.0 + 2 * d, 1.0 + d, d)).toBeCloseTo(1.0, 9);
    // Clamped at 0 on startup.
    expect(fallbackBlockStart(0, 0, d)).toBe(0);

    // Captured streams never advance event delivery; media elements use clamped half-frame lead.
    expect(frameEventLead(true, 1 / 60)).toBe(0);
    expect(frameEventLead(false, 1 / 60)).toBeCloseTo(1 / 120, 9);
    expect(frameEventLead(false, 0.1)).toBeCloseTo(1 / 60, 9);
  });

  it('quickselect peak picker matches sorted median/MAD across active and silent windows', () => {
    const fr = 172.265625;
    const k = 1.5, delta = 0.05;
    const win = Math.round(0.5 * fr);
    const p = new PeakPicker({ frameRate: fr, k, delta, minIntervalS: 0.1 });
    // Pure zero stream updates threshold to delta with zero peaks.
    const seq: number[] = new Array(200).fill(0);
    for (let i = 0; i < 200; i++) expect(p.push(0)).toBe(0);
    expect(p.threshold).toBeCloseTo(delta, 12);

    // Pseudo-random active sequence with spikes: compare every threshold update against full sort.
    let state = 12345;
    for (let i = 0; i < 250; i++) {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      const v = i % 37 === 10 ? 1.2 : (state / 0x7fffffff) * 0.25;
      seq.push(v);
      p.push(v);
      const c = seq.length - 1 - p.lookahead;
      if (c >= win) {
        let isMax = true;
        for (let j = c - 3; j <= c + p.lookahead; j++) {
          if (j !== c && seq[j] > seq[c]) { isMax = false; break; }
        }
        if (isMax) {
          const sorted = seq.slice(c - win, c).sort((a, b) => a - b);
          const med = sorted[win >> 1];
          const mad = sorted.reduce((acc, x) => acc + Math.abs(x - med), 0) / win;
          expect(p.threshold).toBeCloseTo(med + k * mad + delta, 12);
        }
      }
    }
  });
});
