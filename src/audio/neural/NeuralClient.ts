/**
 * Main-thread side of the beat model: owns the Worker, loads the model lazily and runs at
 * most one inference at a time. Requests arriving while one is in flight are dropped, so on
 * slow devices the model simply runs less often (graceful degradation).
 */
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';

export type NeuralStatus = 'off' | 'loading' | 'ready' | 'error' | 'unsupported';

export class NeuralClient {
  status: NeuralStatus = 'off';
  lastMs = 0;
  error = '';
  private worker: Worker | null = null;
  private busy = false;
  private nextId = 1;
  private pending = new Map<number, (a: { beat: Float32Array; downbeat: Float32Array } | null) => void>();

  constructor(private readonly onUnavailable: () => void, private readonly onReady?: () => void) {}

  start(): void {
    if (this.worker) return;
    if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
      this.status = 'unsupported';
      this.onUnavailable();
      return;
    }
    this.status = 'loading';
    let worker: Worker;
    try {
      worker = new Worker(new URL('./neural.worker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      this.fail(String(error));
      return;
    }
    this.worker = worker;
    worker.onmessage = (e: MessageEvent) => {
      if (this.worker !== worker) return;
      const m = e.data;
      if (m.type === 'ready') {
        this.status = 'ready';
        this.onReady?.();
      } else if (m.type === 'result') {
        this.lastMs = m.ms;
        this.busy = false;
        this.pending.get(m.id)?.({ beat: m.activation, downbeat: m.downbeat });
        this.pending.delete(m.id);
      } else if (m.type === 'error') {
        this.fail(m.message);
      }
    };
    worker.onerror = ev => {
      if (this.worker === worker) this.fail(ev.message || 'worker error');
    };
    const modelUrl = new URL('models/beat_this_small0.onnx', document.baseURI).href;
    worker.postMessage({ type: 'init', modelUrl, wasmUrl: new URL(wasmUrl, document.baseURI).href });
  }

  /** Runs the model if ready and idle; resolves the beat and downbeat activations, or null when skipped or failed. */
  run(frames: Float32Array): Promise<{ beat: Float32Array; downbeat: Float32Array } | null> {
    if (!this.worker || this.status !== 'ready' || this.busy) return Promise.resolve(null);
    this.busy = true;
    const id = this.nextId++;
    return new Promise(resolve => {
      this.pending.set(id, resolve);
      this.worker!.postMessage({ type: 'run', id, frames }, [frames.buffer]);
    });
  }

  /** The model can't run: fall back to DSP-only tracking and release every waiting request. */
  private fail(message: string): void {
    console.warn('VoltViz: beat model unavailable, falling back to DSP-only beat tracking:', message);
    this.error = message;
    this.stop();
    this.status = 'error';
    this.onUnavailable();
  }

  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.busy = false;
    for (const cb of this.pending.values()) cb(null);
    this.pending.clear();
    if (this.status !== 'unsupported') this.status = 'off';
  }
}
