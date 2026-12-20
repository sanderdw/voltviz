import type { StyleId } from '../core/styles';
import { ANALYSIS_RATE, TimelineCursor, type StreamRequest, type Passage, type Reply, type Request, type Timeline } from '../offline';

export const RADIO_ERROR = 'Cannot play this station. Check the stream URL, format and cross-origin access. You can also play it in another tab and choose System Audio.';

function analyze(source: AudioBuffer | File, duration: number, style: StyleId, signal: AbortSignal, progress: (fraction: number) => void) {
  const worker = source instanceof File
    ? new Worker(new URL('../prepare.worker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('../analyze.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Timeline>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    worker.onmessage = ({ data }: MessageEvent<Reply | { unsupported: true }>) => {
      if ('unsupported' in data) return reject(new Error('Unsupported codec'));
      if ('progress' in data) progress(data.progress);
      else resolve(data.result);
    };
    worker.onerror = () => reject(new Error('Analysis unavailable'));
    if (source instanceof File) {
      worker.postMessage({ file: source, duration, style } satisfies StreamRequest);
      return;
    }
    const buffer = source;
    // Transfer ownership without allocating a second track-sized mono buffer.
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    worker.postMessage({ channels, rate: buffer.sampleRate } satisfies Request, channels.map(c => c.buffer));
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
  private preparedStarted = false;
  private objectUrl?: string;
  passage: Passage | null = null;
  timeline?: TimelineCursor;
  get peaks() { return this.timeline?.map.peaks; }
  status: 'loading' | 'playing' | 'paused' | 'ended' | 'error' = 'loading';
  error = '';
  onChange?: () => void;
  onFirstPlay?: () => void;

  constructor(readonly kind: 'radio' | 'file', readonly title: string) {
    this.bus.connect(this.output).connect(this.context.destination);
    this.volume = 0.75;
    // Unlock the output during the original click, before decoding or worker startup.
    void this.context.resume().catch(() => {});
    const el = this.element;
    el.crossOrigin = 'anonymous';
    el.preload = 'metadata';
    this.context.createMediaElementSource(el).connect(this.bus);
    el.onplaying = () => {
      this.update('playing');
      this.onFirstPlay?.();
      this.onFirstPlay = undefined;
    };
    el.onseeking = () => { this.passage = null; };
    el.onseeked = () => {
      if (!el.paused && el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) this.update('playing');
      else this.onChange?.();
    };
    el.onwaiting = () => this.update('loading');
    el.onpause = () => { if (!el.ended && !el.error) this.update('paused'); };
    el.onended = () => this.update('ended');
    el.onerror = () => this.fail();
    el.ondurationchange = () => this.onChange?.();
  }

  private update(status: Player['status']) {
    if (status !== 'playing') this.passage = null;
    else if (this.timeline && !this.element.seeking) this.passage ??= { offset: this.position };
    this.status = status;
    this.onChange?.();
  }

  private fail() {
    this.error = this.kind === 'radio' ? RADIO_ERROR : 'This browser could not play the file. Try an MP3 or WAV.';
    this.update('error');
  }

  get duration() { return Number.isFinite(this.element.duration) ? this.element.duration : 0; }
  get volume() { return this.output.gain.value; }
  set volume(v: number) { this.output.gain.value = Math.max(0, Math.min(1, v)); }

  get position() { return this.element.currentTime; }

  async prepare(file: File, style: StyleId, progress: (fraction: number) => void) {
    const { signal } = this.abort;
    this.objectUrl = URL.createObjectURL(file);
    const el = this.element;
    el.src = this.objectUrl;
    // Skip whole-file decoding for large files and long mixes.
    if (file.size > 96 * 1024 * 1024) return;
    await new Promise<void>((resolve, reject) => {
      el.addEventListener('loadedmetadata', () => resolve(), { once: true, signal });
      el.addEventListener('error', () => reject(new Error(this.error)), { once: true, signal });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    if (!this.duration || this.duration > 900) return;
    // Avoid loading a demuxer for short clips. For longer tracks only keep a few
    // packets in memory, with native decoding as a fallback for unsupported codecs.
    if (this.duration > 60) {
      try {
        const timeline = await analyze(file, this.duration, style, signal, progress);
        signal.throwIfAborted();
        this.timeline = new TimelineCursor(timeline);
        return;
      } catch {
        signal.throwIfAborted();
        // Avoid a large whole-file allocation on browsers without a streaming decoder.
        if (this.duration > 300) return;
      }
    }
    const bytes = await file.arrayBuffer();
    signal.throwIfAborted();
    const buffer = await new OfflineAudioContext(1, 1, ANALYSIS_RATE).decodeAudioData(bytes);
    signal.throwIfAborted();
    const timeline = await analyze(buffer, this.duration, style, signal, progress);
    signal.throwIfAborted();
    this.timeline = new TimelineCursor(timeline);
  }

  /** Start a prepared track once the first scene is ready. A failed scene cannot block playback. */
  startPrepared() {
    if (!this.timeline || this.preparedStarted || this.status !== 'loading') return;
    this.preparedStarted = true;
    this.play();
  }

  /** Skip or cancel analysis. The element already points at the selected local file. */
  skip() { this.abort.abort(); }

  openStation(url: string) {
    this.element.src = url;
    this.play();
  }

  play() {
    void this.context.resume().catch(() => {});
    this.update('loading');
    void this.element.play().catch(e => {
      if (e.name === 'NotAllowedError') this.update('paused');
      else if (e.name !== 'AbortError') this.fail();
    });
  }

  pause() {
    // Before the first scene is ready the element is already paused and emits no event.
    // Cancel the pending automatic start even in that case.
    this.update('paused');
    this.element.pause();
  }

  seek(time: number) {
    this.passage = null;
    this.element.currentTime = Math.max(0, Math.min(time, this.duration));
  }

  dispose() {
    this.abort.abort();
    this.onChange = undefined;
    this.onFirstPlay = undefined;
    this.pause();
    this.timeline = undefined;
    this.element.removeAttribute('src');
    this.element.load();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    void this.context.close().catch(() => {});
  }
}
