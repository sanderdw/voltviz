/**
 * Host-independent glue around the Analyzer: downmixes input channels, runs the analysis and
 * batches messages. Shared by the AudioWorklet and the ScriptProcessor fallback.
 */
import { Analyzer, type AnalyzerEvent } from '../core/Analyzer.ts';
import type { StyleId } from '../core/styles.ts';
import { HOPS_PER_MESSAGE, SILENT_HOPS_PER_MESSAGE, type EngineToHost, type HostToEngine } from './protocol.ts';

const EMPTY_F32 = new Float32Array(0);

export class AnalysisCore {
  readonly analyzer: Analyzer;
  private readonly post: (m: HostToEngine, transfer?: Transferable[]) => void;
  private mono = new Float32Array(128);
  private events: AnalyzerEvent[] = [];
  private phase = new Float32Array(16);
  private kick = new Float32Array(16);
  private threshold = new Float32Array(16);
  private histLen = 0;
  private historyEnabled: boolean;
  private postedSilent = false;
  private hopsSincePost = 0;
  private ctxOffset = NaN;
  private readonly sampleRate: number;
  private samples = 0;

  constructor(
    sampleRate: number,
    post: (m: HostToEngine, transfer?: Transferable[]) => void,
    neural: boolean,
    style?: StyleId,
    history = true,
  ) {
    this.analyzer = new Analyzer(sampleRate, { neural, style });
    this.post = post;
    this.sampleRate = sampleRate;
    this.historyEnabled = history;
  }

  onMessage(m: EngineToHost): void {
    if (m.type === 'neuralResult') this.analyzer.applyNeural(m.t0, m.activation, m.validFrom, m.downbeat);
    else if (m.type === 'neuralActive') this.analyzer.setNeuralActive(m.active);
    else if (m.type === 'style') this.analyzer.setStyle(m.style);
    else if (m.type === 'songChange') this.analyzer.songChanged();
    else if (m.type === 'history') {
      this.historyEnabled = m.enabled;
      if (!m.enabled) this.histLen = 0;
    }
  }

  private ensureHistCapacity(need: number): void {
    if (need <= this.phase.length) return;
    let cap = this.phase.length;
    while (cap < need) cap <<= 1;
    const nextPhase = new Float32Array(cap);
    const nextKick = new Float32Array(cap);
    const nextThreshold = new Float32Array(cap);
    nextPhase.set(this.phase.subarray(0, this.histLen));
    nextKick.set(this.kick.subarray(0, this.histLen));
    nextThreshold.set(this.threshold.subarray(0, this.histLen));
    this.phase = nextPhase;
    this.kick = nextKick;
    this.threshold = nextThreshold;
  }

  /** Process one block. `channels` are the input channel arrays; `contextTime` the block start. */
  process(channels: Float32Array[], length: number, contextTime: number): void {
    const nCh = channels.length;
    if (!nCh || length === 0) return;
    let m: Float32Array;
    if (nCh === 1) {
      m = channels[0];
    } else {
      if (this.mono.length < length) this.mono = new Float32Array(length);
      m = this.mono;
      if (nCh === 2) {
        const l = channels[0], r = channels[1];
        for (let i = 0; i < length; i++) m[i] = (l[i] + r[i]) * 0.5;
      } else {
        // mean of all channels (the beat model was trained on the channel mean)
        const inv = 1 / nCh;
        for (let i = 0; i < length; i++) {
          let s = 0;
          for (let c = 0; c < nCh; c++) s += channels[c][i];
          m[i] = s * inv;
        }
      }
    }
    const a = this.analyzer;
    // Stream time -> context time, re-anchored every block: the worklet's currentTime can lag
    // the context by the module load time (~350 ms in Chrome) on the first blocks, and a frozen
    // offset would then stamp every event that much too early.
    this.ctxOffset = contextTime - this.samples / this.sampleRate;
    this.samples += length;
    // A fallback callback can span several hops. Capture every diagnostic
    // sample and still send a single batch at the end of the callback.
    const hop = a.hop;
    const recordHist = this.historyEnabled;
    for (let offset = 0; offset < length; offset += hop) {
      const before = a.state.time;
      a.process(m, Math.min(hop, length - offset), offset);
      if (a.state.time === before) continue;
      if (recordHist) {
        const idx = this.histLen;
        if (idx >= this.phase.length) this.ensureHistCapacity(idx + 1);
        this.phase[idx] = a.state.odfSnare;
        this.kick[idx] = a.state.odfKick;
        this.threshold[idx] = a.state.kickThreshold;
        this.histLen = idx + 1;
      }
      this.hopsSincePost++;
    }
    a.drainInto(this.events);
    const req = a.takeNeuralRequest();
    if (req) this.post({ type: 'neuralRequest', t0: req.t0, validFrom: req.validFrom, frames: req.frames }, [req.frames.buffer]);
    const silentCadence = !recordHist && a.state.silent && this.postedSilent ? SILENT_HOPS_PER_MESSAGE : HOPS_PER_MESSAGE;
    if (this.events.length > 0 || this.hopsSincePost >= silentCadence) this.flush();
  }

  private flush(): void {
    const n = this.histLen;
    if (n > 0) {
      const phase = this.phase.slice(0, n);
      const kick = this.kick.slice(0, n);
      const threshold = this.threshold.slice(0, n);
      this.post(
        { type: 'analysis', ctxOffset: this.ctxOffset, state: this.analyzer.state, events: this.events, phase, kick, threshold },
        [phase.buffer, kick.buffer, threshold.buffer],
      );
      this.histLen = 0;
    } else {
      this.post(
        { type: 'analysis', ctxOffset: this.ctxOffset, state: this.analyzer.state, events: this.events, phase: EMPTY_F32, kick: EMPTY_F32, threshold: EMPTY_F32 },
      );
    }
    this.postedSilent = this.analyzer.state.silent;
    this.events = [];
    this.hopsSincePost = 0;
  }
}
