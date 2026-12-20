/**
 * Creates the AudioEngine (and the VisualizerHost that draws with it) for the current audio
 * input, and tears both down when the input changes or goes away.
 */
import { useEffect, useState } from 'react';
import { AudioEngine } from '../audio/AudioEngine';
import type { AudioInput, EngineOptions } from '../audio/types';
import { VisualizerHost } from '../visualizers/runtime/VisualizerHost';

export function useAudioEngine(input: AudioInput | null, options: EngineOptions, onError: (message: string) => void) {
  const [pair, setPair] = useState<{ input: AudioInput; engine: AudioEngine; host: VisualizerHost } | null>(null);
  const [initialOptions] = useState(options);
  const latestOptions = useLatest(options);

  useEffect(() => {
    if (!input) return;
    let cancelled = false;
    let created: { input: AudioInput; engine: AudioEngine; host: VisualizerHost } | null = null;
    AudioEngine.create(input, { ...initialOptions, ...latestOptions.current }).then(engine => {
      if (cancelled) {
        engine.dispose();
        return;
      }
      created = { input, engine, host: new VisualizerHost(engine) };
      if (import.meta.env.DEV) {
        const g = window as unknown as { __voltviz?: Record<string, unknown> };
        g.__voltviz = { ...(g.__voltviz ?? {}), engine, host: created.host };
      }
      setPair(created);
    }).catch(() => { if (!cancelled) onError('Could not start the audio engine. Please try another source.'); });
    return () => {
      cancelled = true;
      if (created) {
        created.host.dispose();
        created.engine.dispose();
      }
      setPair(null);
    };
  }, [input, initialOptions]);

  useEffect(() => {
    pair?.engine.setOptions(options);
  }, [pair, options.autoGain, options.neural, options.style, options.visualDelayMs]);

  return pair?.input === input ? pair : null;
}

function useLatest<T>(value: T) {
  const [ref] = useState(() => ({ current: value }));
  ref.current = value;
  return ref;
}
