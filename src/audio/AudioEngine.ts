/**
 * The audio engine: one AudioContext per session, fed by any source, producing one
 * {@link AudioFrame} per animation frame that all visualizers (and crossfade layers) share.
 *
 *   source ─┬─> analysis host (AudioWorklet, or ScriptProcessor fallback): beats, onsets, tempo
 *           └─> Auto Gain (GainNode) ─> shared display analysers (spectrum / waveform / stereo)
 *
 * The analysis runs on the audio thread at a fixed hop rate, independent of the render frame
 * rate. Beats are *heard*, never predicted: `beat.isBeat` is true in the first frame after the
 * analysis detected a kick or snare on the tracked beat grid (~15-25 ms after the hit). The
 * tempo only filters which hits count; when the drums stop, the beats stop.
 */
import type { Player } from './sources/player';
import type { Passage, TimelineCursor } from './offline';
import type { AnalyzerEvent, AnalyzerState } from './core/Analyzer';
import { DEFAULT_STYLE } from './core/styles';
import { AnalyserPool } from './host/analyserPool';
import type { HostToEngine, NeuralRequestMessage } from './host/protocol';
import { createScriptProcessorHost, createWorkletHost, type AnalysisHost } from './host/scriptProcessorHost';
import workletUrl from './host/analysis.worklet.ts?worker&url';
import { NeuralClient } from './neural/NeuralClient';
import type { AudioFrame, AudioInput, Bands, BeatInfo, EngineOptions, OnsetInfo, SpectrumOptions } from './types';

const ONSET_TAU = 0.15;
const HISTORY = 256;
// An impulse this old has already decayed. Never replay a hidden tab's backlog.
const EVENT_MAX_AGE = 0.25;

/**
 * Allow detected media-element events up to half a frame early to compensate
 * for time between drawing and presentation. Actual display timing varies.
 * Captured audio has already been heard and needs no presentation lead.
 */
export function frameEventLead(captured: boolean, dt: number): number {
  return captured ? 0 : Math.min(Math.max(0, dt), 1 / 30) * 0.5;
}

type OnsetKind = 'kick' | 'snare' | 'hat';

export class AudioEngine {
  readonly context: AudioContext;
  private readonly source: AudioNode;
  /** A captured stream was heard before it reached us; a media element is heard through our output. */
  private readonly captured: boolean;
  private readonly player?: Player;
  private passage: Passage | null = null;
  private cursor?: TimelineCursor;
  private readonly gainNode: GainNode;
  private readonly pool: AnalyserPool;
  private host: AnalysisHost | null = null;
  private readonly neural = new NeuralClient(
    () => {
      this.pendingNeural = null;
      this.host?.send({ type: 'neuralActive', active: false });
    },
    () => this.flushPendingNeural(),
  );
  private pendingNeural: NeuralRequestMessage | null = null;
  private historyEnabled = false;
  private options: EngineOptions;
  private disposed = false;

  private state: AnalyzerState | null = null;
  private ctxOffset = 0;
  private latency = 0;
  private queue: AnalyzerEvent[] = [];
  private readonly hist = {
    phase: new Float32Array(HISTORY),
    kick: new Float32Array(HISTORY),
    threshold: new Float32Array(HISTORY),
    beats: new Uint8Array(HISTORY),
  };

  // frame state
  private frameStamp = -1;
  private startedAt = performance.now();
  private cached: AudioFrame | null = null;
  private beatCount = 0;
  private lastBeatAt = -Infinity;
  private beatConfidence = 0;
  private barBeat = 3;
  private readonly onsetState: Record<OnsetKind, { at: number; strength: number; fresh: boolean }> = {
    kick: { at: -Infinity, strength: 0, fresh: false },
    snare: { at: -Infinity, strength: 0, fresh: false },
    hat: { at: -Infinity, strength: 0, fresh: false },
  };
  private currentGain = 1;

  private constructor(ctx: AudioContext, source: AudioNode, captured: boolean, options: EngineOptions, player?: Player) {
    this.player = player;
    this.context = ctx;
    this.source = source;
    this.captured = captured;
    this.options = options;
    this.gainNode = ctx.createGain();
    source.connect(this.gainNode);
    this.pool = new AnalyserPool(ctx, this.gainNode);
  }

  /** Create an engine for a source. Call from a user gesture where possible (autoplay policy). */
  static async create(input: AudioInput, options: EngineOptions): Promise<AudioEngine> {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const player = input.kind === 'player' ? input.player : undefined;
    const ctx = player?.context ?? new Ctx({ latencyHint: 'interactive' });
    const source = input.kind === 'player' ? input.player.bus.connect(ctx.createGain())
      : input.kind === 'stream' ? ctx.createMediaStreamSource(input.stream) : ctx.createMediaElementSource(input.element);
    // a media element routed into the graph is only audible through the destination
    if (input.kind === 'element') source.connect(ctx.destination);
    const engine = new AudioEngine(ctx, source, input.kind === 'stream', options, player);
    try { await engine.startHost(); }
    catch (error) { engine.dispose(); throw error; }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
      // Stricter autoplay policies only allow resuming inside a user gesture.
      const resume = () => {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        window.removeEventListener('pointerdown', resume);
        window.removeEventListener('keydown', resume);
      };
      window.addEventListener('pointerdown', resume);
      window.addEventListener('keydown', resume);
    }
    return engine;
  }

  private async startHost(): Promise<void> {
    const onMessage = (m: HostToEngine) => this.onHostMessage(m);
    let host: AnalysisHost;
    if (this.context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        host = await createWorkletHost(this.context, workletUrl, this.options.neural, this.style, onMessage, this.historyEnabled);
      } catch (err) {
        console.warn('VoltViz: AudioWorklet unavailable, using ScriptProcessor fallback', err);
        host = await createScriptProcessorHost(this.context, this.options.neural, this.style, onMessage, this.historyEnabled);
      }
    } else {
      host = await createScriptProcessorHost(this.context, this.options.neural, this.style, onMessage, this.historyEnabled);
    }
    if (this.disposed) {
      host.dispose();
      return;
    }
    this.host = host;
    this.source.connect(host.input);
    if (this.options.neural) this.neural.start();
  }

  private get style() {
    return this.options.style ?? DEFAULT_STYLE;
  }

  /** The source says a new song started (e.g. Sendspin track metadata): restart the beat search. */
  notifySongChange(): void {
    this.pendingNeural = null;
    this.host?.send({ type: 'songChange' });
  }

  /** Latest analysis state without advancing the frame clock (for UI status displays). */
  get analysis(): AnalyzerState | null {
    return this.state;
  }

  setOptions(options: Partial<EngineOptions>): void {
    const style = this.style;
    const wasNeural = this.options.neural;
    this.options = { ...this.options, ...options };
    if (this.style !== style) this.host?.send({ type: 'style', style: this.style });
    if (options.neural !== undefined && options.neural !== wasNeural) {
      this.pendingNeural = null;
      this.host?.send({ type: 'neuralActive', active: options.neural });
      if (options.neural) this.neural.start();
      else this.neural.stop();
    }
  }

  private runNeuralRequest(m: NeuralRequestMessage): void {
    this.neural.run(m.frames).then(out => {
      if (out && this.options.neural && this.host && !this.disposed) {
        this.host.send({ type: 'neuralResult', t0: m.t0, validFrom: m.validFrom, activation: out.beat, downbeat: out.downbeat });
      }
    });
  }

  private flushPendingNeural(): void {
    const req = this.pendingNeural;
    this.pendingNeural = null;
    if (req && this.options.neural && !this.disposed && this.host) this.runNeuralRequest(req);
  }

  private onHostMessage(m: HostToEngine): void {
    if (this.disposed) return;
    if (m.type === 'analysis') {
      this.state = m.state;
      this.ctxOffset = m.ctxOffset;
      this.latency = Math.max(0, this.context.currentTime - (m.state.time + m.ctxOffset));
      for (const e of m.events) if (e.type !== 'beat') this.queue.push(e);
      // rAF can stop while analysis keeps running. Bound the queue at the source.
      if (this.queue.length > 128) this.queue.splice(0, this.queue.length - 128);
      if (m.phase.length) this.pushHistory(m.phase, m.kick, m.threshold, m.events);
    } else if (m.type === 'neuralRequest') {
      if (!this.options.neural) return;
      if (this.neural.status === 'loading') {
        this.pendingNeural = m;
        return;
      }
      this.runNeuralRequest(m);
    } else if (m.type === 'error') {
      console.error('VoltViz audio engine:', m.message);
    }
  }

  private pushHistory(phase: Float32Array, kick: Float32Array, threshold: Float32Array, events: AnalyzerEvent[]): void {
    const len = phase.length;
    if (!len) return;
    const h = this.hist;
    const n = Math.min(len, HISTORY);
    const srcOff = len - n;
    if (n < HISTORY) {
      h.phase.copyWithin(0, n);
      h.kick.copyWithin(0, n);
      h.threshold.copyWithin(0, n);
      h.beats.copyWithin(0, n);
    }
    const dst = HISTORY - n;
    h.phase.set(srcOff ? phase.subarray(srcOff) : phase, dst);
    h.kick.set(srcOff ? kick.subarray(srcOff) : kick, dst);
    h.threshold.set(srcOff ? threshold.subarray(srcOff) : threshold, dst);
    h.beats.fill(0, dst);
    for (let i = 0; i < events.length; i++) {
      if (events[i].type === 'hit') {
        h.beats[HISTORY - 1] = 1;
        break;
      }
    }
  }

  /**
   * AudioContext time of the audio being heard right now. A captured stream (microphone,
   * system audio) was heard before it entered the context: its "now" is the context's current
   * time. A media element is heard through the context's output, one output latency later.
   */
  private audibleContextTime(now: number): number {
    const ctx = this.context;
    if (this.captured) return ctx.currentTime;
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) {
        return ts.contextTime + (now - ts.performanceTime) / 1000;
      }
    }
    return ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
  }

  /**
   * The frame for animation timestamp `now` (performance.now() / rAF time). Computed once per
   * timestamp and shared by every caller in that frame.
   */
  frame(now: number = performance.now()): AudioFrame {
    if (this.cached && now === this.frameStamp) return this.cached;
    const dt = this.frameStamp < 0 ? 1 / 60 : Math.min(0.1, Math.max(0, (now - this.frameStamp) / 1000));
    this.frameStamp = now;
    this.pool.nextFrame();
    const audible = this.audibleContextTime(now);
    const delay = (this.options.visualDelayMs ?? 0) / 1000;
    const player = this.player;
    const cursor = !this.options.neural && player?.timeline?.map.profile.style === this.style ? player.timeline : undefined;
    const passage = cursor ? player!.passage : null;
    if (cursor !== this.cursor || passage !== this.passage) {
      this.cursor = cursor;
      this.passage = passage;
      cursor?.reset(passage);
      this.lastBeatAt = -Infinity;
      this.beatCount = 0;
      this.barBeat = 3;
      for (const onset of Object.values(this.onsetState)) {
        onset.at = -Infinity;
        onset.strength = 0;
      }
      this.queue.length = 0;
    }
    // A live detector cannot look ahead. An advance only changes delivery of queued
    // events, never their age (otherwise a large advance expires new events).
    // The original file can stall or seek independently of the Web Audio clock.
    // Read its current position each frame and account for audio still queued at the output.
    const ctxNow = passage ? player!.position + (audible - this.context.currentTime) - delay : audible - Math.max(0, delay);
    const frameLead = frameEventLead(this.captured, dt) + (passage ? 0 : Math.max(0, -delay));
    // Prepared events are in track seconds. Keep the live level/spectrum path, but never
    // deliver the live detector's copy of an already scheduled hit.
    if (cursor) this.queue.length = 0;
    const pulse = cursor?.read(ctxNow, frameLead, this.queue);
    const st = this.state;

    // Auto Gain: follow the analysis' suggestion smoothly, or return to unity.
    const targetGain = this.options.autoGain && st ? st.agcGain : 1;
    if (Math.abs(targetGain - this.currentGain) > 1e-3) {
      this.currentGain = targetGain;
      this.gainNode.gain.setTargetAtTime(targetGain, this.context.currentTime, 0.1);
    }

    // --- beats and onsets ------------------------------------------------------------------
    // Deliver detected hits and onsets once, on the selected playback clock.
    let keep = 0;
    let hitStrength = 0;
    let isBeat = false;
    let hitBar = -1;
    let accent = 0;
    const deliverUntil = ctxNow + frameLead;
    this.onsetState.kick.fresh = false;
    this.onsetState.snare.fresh = false;
    this.onsetState.hat.fresh = false;
    for (let i = 0; i < this.queue.length; i++) {
      const e = this.queue[i];
      const at = cursor ? e.time : e.time + this.ctxOffset;
      if (at < ctxNow - EVENT_MAX_AGE) continue;
      if (at > deliverUntil) {
        if (at < ctxNow + 2) this.queue[keep++] = e;
        continue;
      }
      if (e.type === 'hit') {
        isBeat = true;
        hitBar = e.bar;
        hitStrength = e.strength;
        this.lastBeatAt = at;
        this.beatConfidence = e.confidence;
      } else if (e.type === 'accent') {
        accent = Math.max(accent, e.strength);
      } else if (e.type !== 'beat') {
        const o = this.onsetState[e.type];
        o.at = at;
        o.strength = e.strength;
        o.fresh = true;
      }
    }
    this.queue.length = keep;

    // The pulse is what beat effects follow: every tracked beat, or every other one on a
    // half-time pulse. period/bpm describe the pulse; tempo is the tracked tempo; phase runs
    // from the last heard beat.
    const timing = pulse ?? st;
    const divisor = timing?.pulseDivisor || 1;
    const period = timing?.pulsePeriod || 0;
    const sinceBeat = Math.max(0, ctxNow - this.lastBeatAt);
    const phase = period > 0 ? Math.min(1, sinceBeat / period) : 0;
    // Bar position: from the AI downbeats when known (0 = the "1"), else counting beats.
    const barKnown = !!st && st.barPhase >= 0;
    if (isBeat) {
      this.beatCount++;
      this.barBeat = barKnown && hitBar >= 0 ? hitBar : (this.beatCount + 3) % 4;
    }
    const beat: BeatInfo = {
      isBeat,
      count: this.beatCount,
      barBeat: this.barBeat,
      barKnown,
      downbeat: isBeat && barKnown && this.barBeat === 0,
      bpm: timing ? timing.bpm / divisor : 0,
      tempo: timing?.bpm ?? 0,
      divisor,
      confidence: isBeat ? this.beatConfidence : pulse ? pulse.confidence : st && !st.silent ? st.confidence : 0,
      strength: isBeat ? hitStrength : pulse ? pulse.beatStrength : st && !st.silent ? st.beatStrength : 0,
      accent: isBeat ? 0 : accent,
      phase,
      sinceBeat,
      period,
    };

    const onset = (k: OnsetKind): OnsetInfo => {
      const o = this.onsetState[k];
      const since = Math.max(0, ctxNow - o.at);
      const amplitude = k === 'kick' ? Math.min(1, o.strength) : 1;
      return { hit: o.fresh, since, envelope: amplitude * Math.exp(-since / ONSET_TAU), strength: o.strength };
    };

    const pool = this.pool;
    // A prepared event can precede the live audio or follow its decay. Visualizers
    // gate beat and drum effects on frame.silent, so keep the delivery frame active.
    const preparedHit = cursor && (isBeat || accent > 0 || this.onsetState.kick.fresh
      || this.onsetState.snare.fresh || this.onsetState.hat.fresh);
    const sampleRate = this.context.sampleRate;
    let bandsCache: Bands | null = null;
    let levelCache: { rms: number; peak: number } | null = null;
    const engine = this;
    const frame: AudioFrame = {
      time: (now - this.startedAt) / 1000,
      dt,
      sampleRate,
      spectrum: (o?: SpectrumOptions) => pool.spectrum(o?.fftSize, o?.smoothing),
      waveform: (o?: SpectrumOptions) => pool.waveform(o?.fftSize, o?.smoothing),
      waveformFloat: (o?: SpectrumOptions) => pool.waveformFloat(o?.fftSize, o?.smoothing),
      stereo: () => pool.stereo(),
      get bands() {
        if (!bandsCache) bandsCache = computeBands(pool.spectrum(2048, 0.8), sampleRate);
        return bandsCache;
      },
      get level() {
        if (!levelCache) {
          const w = pool.waveformFloat(2048, 0.8);
          let s = 0, p = 0;
          for (let i = 0; i < w.length; i++) {
            s += w[i] * w[i];
            const a = Math.abs(w[i]);
            if (a > p) p = a;
          }
          levelCache = { rms: Math.sqrt(s / w.length), peak: p };
        }
        return levelCache;
      },
      beat,
      onsets: { kick: onset('kick'), snare: onset('snare'), hat: onset('hat') },
      silent: !preparedHit && (st?.silent ?? true),
      style: this.style,
      gain: this.currentGain,
      autoGain: this.options.autoGain,
      analysis: st ?? EMPTY_STATE,
      engine: {
        host: engine.host?.kind ?? 'worklet',
        neural: engine.options.neural ? engine.neural.status : 'off',
        neuralMs: engine.neural.lastMs,
        latency: engine.latency,
        get history() {
          if (!engine.historyEnabled) {
            engine.historyEnabled = true;
            engine.host?.send({ type: 'history', enabled: true });
          }
          return engine.hist;
        },
      },
    };
    this.cached = frame;
    return frame;
  }

  /** Stop everything and release the audio graph. The source MediaStream is not stopped. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingNeural = null;
    this.neural.stop();
    this.host?.dispose();
    this.pool.dispose();
    try { this.source.disconnect(); } catch { /* already disconnected */ }
    this.gainNode.disconnect();
    if (this.player) this.player.bus.disconnect(this.source);
    else if (this.context.state !== 'closed') this.context.close().catch(() => {});
  }
}

const BAND_RANGES: [keyof Bands, number, number][] = [
  ['sub', 20, 60],
  ['bass', 60, 250],
  ['lowMid', 250, 500],
  ['mid', 500, 2000],
  ['highMid', 2000, 6000],
  ['treble', 6000, 16000],
];

let cachedRate = 0, cachedBins = 0;
const cachedBandBounds = new Int32Array(BAND_RANGES.length * 2);
const cachedBandScales = new Float64Array(BAND_RANGES.length);

function computeBands(spec: Uint8Array, sampleRate: number): Bands {
  if (sampleRate !== cachedRate || spec.length !== cachedBins) {
    cachedRate = sampleRate;
    cachedBins = spec.length;
    const binHz = sampleRate / (spec.length * 2);
    for (let k = 0; k < BAND_RANGES.length; k++) {
      const a = Math.max(0, Math.floor(BAND_RANGES[k][1] / binHz));
      const b = Math.min(spec.length, Math.max(a + 1, Math.floor(BAND_RANGES[k][2] / binHz)));
      cachedBandBounds[k * 2] = a;
      cachedBandBounds[k * 2 + 1] = b;
      cachedBandScales[k] = b > a ? 1 / ((b - a) * 255) : 0;
    }
  }
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0;
  for (let i = cachedBandBounds[0], e = cachedBandBounds[1]; i < e; i++) s0 += spec[i];
  for (let i = cachedBandBounds[2], e = cachedBandBounds[3]; i < e; i++) s1 += spec[i];
  for (let i = cachedBandBounds[4], e = cachedBandBounds[5]; i < e; i++) s2 += spec[i];
  for (let i = cachedBandBounds[6], e = cachedBandBounds[7]; i < e; i++) s3 += spec[i];
  for (let i = cachedBandBounds[8], e = cachedBandBounds[9]; i < e; i++) s4 += spec[i];
  for (let i = cachedBandBounds[10], e = cachedBandBounds[11]; i < e; i++) s5 += spec[i];
  return {
    sub: s0 * cachedBandScales[0],
    bass: s1 * cachedBandScales[1],
    lowMid: s2 * cachedBandScales[2],
    mid: s3 * cachedBandScales[3],
    highMid: s4 * cachedBandScales[4],
    treble: s5 * cachedBandScales[5],
  };
}

const EMPTY_STATE: AnalyzerState = {
  time: 0, rms: 0, peak: 0, loudnessDb: -100, silent: true, agcGain: 1, bpm: 0, tempoCandidateBpm: 0, tempoSalience: 0,
  locked: false, beatStrength: 0, beatRise: 0, confidence: 0, period: 0, nextBeatTime: 0, nextBeatIndex: 0,
  style: DEFAULT_STYLE, barPhase: -1, songChanges: 0, novelty: 0, songChangeAt: -1, pulseDivisor: 1, pulsePeriod: 0, nextPulseTime: 0, nextPulseIndex: 0, pulseSupport: { on: 0, off: 0, strength: [0, 0], kick: [0, 0] },
  odfBroad: 0, odfKick: 0, odfSnare: 0, odfHat: 0, kickThreshold: 0,
  neural: { enabled: false, runs: 0, lastDecision: 'off', consistency: 0, lockActive: false },
};
