/**
 * Main-thread fallback host for contexts without AudioWorklet (AudioWorklet requires a
 * secure context, e.g. Sendspin over plain http on a LAN). Uses the same AnalysisCore; the
 * ScriptProcessorNode delivers every sample, so the analysis is identical, only on the
 * main thread.
 */
import type { StyleId } from '../core/styles.ts';
import type { EngineToHost, HostToEngine } from './protocol.ts';

export interface AnalysisHost {
  readonly kind: 'worklet' | 'scriptprocessor';
  readonly input: AudioNode;
  send(m: EngineToHost): void;
  dispose(): void;
}

/** 512 samples (~10.7 ms @ 48 kHz): halves fallback buffering delay and burst size vs 1024. */
export const FALLBACK_BUFFER_SIZE = 512;

/**
 * Input block start time for a ScriptProcessor callback. `AudioProcessingEvent.playbackTime`
 * is the scheduled *output* time (1-2 buffer durations after input block start depending on
 * browser), so passing it directly shifts event timestamps into the future and delays delivery.
 */
export function fallbackBlockStart(playbackTime: number, currentTime: number, duration: number): number {
  return Math.max(0, Math.min(playbackTime, currentTime) - duration);
}

export async function createScriptProcessorHost(
  ctx: AudioContext,
  neural: boolean,
  style: StyleId,
  onMessage: (m: HostToEngine) => void,
  history = true,
): Promise<AnalysisHost> {
  const { AnalysisCore } = await import('./analysisCore.ts');
  const node = ctx.createScriptProcessor(FALLBACK_BUFFER_SIZE, 2, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  node.connect(sink).connect(ctx.destination); // must be pulled to run
  const core = new AnalysisCore(ctx.sampleRate, m => queueMicrotask(() => onMessage(m)), neural, style, history);
  const channels: Float32Array[] = [];
  node.onaudioprocess = e => {
    channels.length = 0;
    for (let c = 0; c < e.inputBuffer.numberOfChannels; c++) channels.push(e.inputBuffer.getChannelData(c));
    const start = fallbackBlockStart(e.playbackTime, ctx.currentTime, e.inputBuffer.duration);
    core.process(channels, e.inputBuffer.length, start);
  };
  return {
    kind: 'scriptprocessor',
    input: node,
    send: m => core.onMessage(m),
    dispose: () => {
      node.onaudioprocess = null;
      node.disconnect();
      sink.disconnect();
    },
  };
}

export async function createWorkletHost(
  ctx: AudioContext,
  moduleUrl: string,
  neural: boolean,
  style: StyleId,
  onMessage: (m: HostToEngine) => void,
  history = true,
): Promise<AnalysisHost> {
  await ctx.audioWorklet.addModule(moduleUrl);
  const node = new AudioWorkletNode(ctx, 'voltviz-analysis', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { neural, style, history },
  });
  node.port.onmessage = (e: MessageEvent<HostToEngine>) => onMessage(e.data);
  node.onprocessorerror = () => onMessage({ type: 'error', message: 'analysis worklet crashed' });
  return {
    kind: 'worklet',
    input: node,
    send: m => node.port.postMessage(m),
    dispose: () => {
      node.port.onmessage = null;
      node.disconnect();
    },
  };
}
