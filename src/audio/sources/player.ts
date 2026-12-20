import type { StyleId } from '../core/styles';
import { mono, TimelineCursor, type Passage, type Reply, type Request, type Timeline } from '../offline';

export const RADIO_ERROR = 'Cannot play this station. Check the stream URL, format and cross-origin access. You can also play it in another tab and choose System Audio.';

function analyze(buffer: AudioBuffer, style: StyleId, signal: AbortSignal, progress: (fraction: number) => void) {
  const worker = new Worker(new URL('../analyze.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Timeline>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if ('progress' in data) progress(data.progress);
      else resolve(data.result);
    };
    worker.onerror = () => reject(new Error('Analysis unavailable'));
    const samples = mono(buffer);
    worker.postMessage({ samples, rate: buffer.sampleRate } satisfies Request, [samples.buffer]);
    worker.postMessage({ id: 1, style, playback: true } satisfies Request);
  }).finally(() => worker.terminate());
}

/** Owns playback, independent of the visualization. Volume never changes analysis levels. */
export class Player {
  readonly context = new AudioContext({ latencyHint: 'interactive' });
  readonly bus = this.context.createGain();
  private readonly output = this.context.createGain();
  private readonly element = new Audio();
  private readonly abort = new AbortController();
  private buffer?: AudioBuffer;
  private node?: AudioBufferSourceNode;
  private pausedAt = 0;
  private objectUrl?: string;
  passage: Passage | null = null;
  timeline?: TimelineCursor;
  peaks?: number[];
  status: 'loading' | 'playing' | 'paused' | 'ended' | 'error' = 'loading';
  error = '';
  onChange?: () => void;

  constructor(readonly kind: 'radio' | 'file', readonly title: string) {
    this.bus.connect(this.output).connect(this.context.destination);
    this.volume = 0.75;
    // Unlock the output during the original click, before decoding or worker startup.
    void this.context.resume().catch(() => {});
    const el = this.element;
    el.crossOrigin = 'anonymous';
    el.preload = 'metadata';
    this.context.createMediaElementSource(el).connect(this.bus);
    el.onplaying = () => this.update('playing');
    el.onwaiting = () => this.update('loading');
    el.onpause = () => { if (!el.ended && !el.error) this.update('paused'); };
    el.onended = () => this.update('ended');
    el.onerror = () => this.fail();
    el.ondurationchange = () => this.onChange?.();
  }

  private update(status: Player['status']) {
    this.status = status;
    this.onChange?.();
  }

  private fail() {
    this.error = this.kind === 'radio' ? RADIO_ERROR : 'This browser could not play the file. Try an MP3 or WAV.';
    this.update('error');
  }

  get duration() { return this.buffer?.duration ?? (Number.isFinite(this.element.duration) ? this.element.duration : 0); }
  get volume() { return this.output.gain.value; }
  set volume(v: number) { this.output.gain.value = Math.max(0, Math.min(1, v)); }

  get position() {
    if (!this.buffer) return this.element.currentTime;
    if (!this.passage) return this.pausedAt;
    return Math.min(this.duration, this.context.currentTime - this.passage.start + this.passage.offset);
  }

  async prepare(file: File, style: StyleId, progress: (fraction: number) => void) {
    const { signal } = this.abort;
    this.objectUrl = URL.createObjectURL(file);
    const el = this.element;
    el.src = this.objectUrl;
    // Stream long mixes instead of retaining a multichannel PCM copy and a worker copy.
    if (file.size > 96 * 1024 * 1024) return;
    await new Promise<void>((resolve, reject) => {
      el.addEventListener('loadedmetadata', () => resolve(), { once: true, signal });
      el.addEventListener('error', () => reject(new Error(this.error)), { once: true, signal });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    if (!this.duration || this.duration > 900) return;
    const bytes = await file.arrayBuffer();
    signal.throwIfAborted();
    const buffer = await this.context.decodeAudioData(bytes);
    signal.throwIfAborted();
    const timeline = await analyze(buffer, style, signal, progress);
    signal.throwIfAborted();
    this.timeline = new TimelineCursor(timeline);
    this.buffer = buffer;
    const samples = buffer.getChannelData(0);
    const span = Math.ceil(samples.length / 120);
    this.peaks = Array.from({ length: 120 }, (_, i) => {
      let peak = 0;
      for (let j = i * span; j < Math.min(samples.length, (i + 1) * span); j++) peak = Math.max(peak, Math.abs(samples[j]));
      return peak;
    });
  }

  /** Start a prepared track once the first scene is ready. A failed scene cannot block playback. */
  startPrepared() {
    if (this.buffer && this.status === 'loading' && this.context.state !== 'closed') this.play();
  }

  /** Skip or cancel analysis. The element already points at the selected local file. */
  skip() { this.abort.abort(); }

  openStation(url: string) {
    this.element.src = url;
    this.play();
  }

  play() {
    void this.context.resume().catch(() => {});
    if (!this.buffer) {
      this.update('loading');
      void this.element.play().catch(e => {
        if (e.name === 'NotAllowedError') this.update('paused');
        else if (e.name !== 'AbortError') this.fail();
      });
      return;
    }
    if (this.node) return;
    if (this.pausedAt >= this.duration) this.pausedAt = 0;
    const node = this.node = this.context.createBufferSource();
    node.buffer = this.buffer;
    node.connect(this.bus);
    this.passage = { start: this.context.currentTime, offset: this.pausedAt };
    node.onended = () => {
      if (this.node !== node) return;
      this.node = undefined;
      this.passage = null;
      this.pausedAt = this.duration;
      node.disconnect();
      this.update('ended');
    };
    node.start(this.passage.start, this.pausedAt);
    this.update('playing');
  }

  pause() {
    if (!this.buffer) { this.element.pause(); return; }
    this.pausedAt = this.position;
    this.passage = null;
    this.node?.stop();
    this.node?.disconnect();
    this.node = undefined;
    this.update('paused');
  }

  seek(time: number) {
    if (!this.buffer) { this.element.currentTime = time; return; }
    const resume = !!this.node;
    this.pause();
    this.pausedAt = Math.max(0, Math.min(time, this.duration));
    if (resume && this.pausedAt < this.duration) this.play();
  }

  dispose() {
    this.abort.abort();
    this.onChange = undefined;
    this.pause();
    this.buffer = undefined;
    this.timeline = undefined;
    this.element.removeAttribute('src');
    this.element.load();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    void this.context.close().catch(() => {});
  }
}
