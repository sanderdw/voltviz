import { useEffect, useRef, useState } from 'react';
import { visualizers, type VisualizerType } from '../visualizers/registry';
import { loadVisualizer } from '../visualizers/modules';
import type { TrackMetadata, VisualizerSettings } from '../types';
import type { VisualizerHost, LayerHandle } from '../visualizers/runtime/VisualizerHost';
import type { CameraControl, Uploads, VisualizerModule, VisualizerOption } from '../visualizers/runtime/types';

// New layers warm up invisibly for WARMUP_MS (first frames, shader compile)
// before the FADE_MS opacity transition starts. FADE_MS must match duration-700.
const WARMUP_MS = 400;
const FADE_MS = 700;

export const TRANSITION_MODES = ['crossfade', 'quickcut', 'instant'] as const;
// crossfade: old runs until new warmed up, then opacity blend (~1.1s overlap)
// quickcut:  old runs until new warmed up, then hard cut (~0.4s overlap)
// instant:   old unmounts immediately; brief black while the new one loads
export type TransitionMode = (typeof TRANSITION_MODES)[number];

const loaders = Object.fromEntries(visualizers.map(v => [v.id, () => loadVisualizer(v)])) as Record<VisualizerType, () => Promise<VisualizerModule>>;

interface LayerProps {
  id: VisualizerType;
  host: VisualizerHost;
  settings: VisualizerSettings;
  metadata: TrackMetadata | null;
  uploads: Uploads | undefined;
  shot: string | null;
  onReady: (views: readonly string[], options: readonly VisualizerOption[]) => void;
  /** The module failed to load or start: nothing to show. */
  onFailed: () => void;
}

/** One visualizer layer: loads the module and mounts it through the host. */
function VisualizerLayer({ id, host, settings, metadata, uploads, shot, onReady, onFailed }: LayerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const handleRef = useRef<LayerHandle | null>(null);
  const settingsRef = useRef(settings);
  const metadataRef = useRef(metadata);
  const uploadsRef = useRef(uploads);
  const onReadyRef = useRef(onReady);
  const onFailedRef = useRef(onFailed);
  settingsRef.current = settings;
  metadataRef.current = metadata;
  onReadyRef.current = onReady;
  onFailedRef.current = onFailed;
  const [camera, setCamera] = useState<CameraControl>();

  useEffect(() => {
    let cancelled = false;
    let handle: LayerHandle | null = null;
    loaders[id]().then(mod => {
      if (cancelled || !ref.current) return;
      handle = host.mount(id, ref.current, mod.default, settingsRef.current, metadataRef.current, uploadsRef.current);
      handleRef.current = handle;
      handle.ready.then(inst => {
        if (cancelled) return;
        if (!inst) {
          onFailedRef.current();
          return;
        }
        setCamera(inst.camera);
        onReadyRef.current(inst.camera?.views ?? [], mod.options ?? []);
      });
    }).catch(err => {
      if (cancelled) return;
      console.error(`VoltViz: failed to load visualizer "${id}"`, err);
      onFailedRef.current();
    });
    return () => {
      cancelled = true;
      handle?.dispose();
      handleRef.current = null;
    };
  }, [id, host]);

  useEffect(() => { handleRef.current?.setSettings(settings); }, [settings]);
  useEffect(() => { handleRef.current?.setMetadata(metadata); }, [metadata]);
  useEffect(() => { camera?.select(shot); }, [camera, shot]);

  return <div ref={ref} className="absolute inset-0 overflow-hidden" data-testid="viz-canvas-root" />;
}

interface Layer {
  id: VisualizerType;
  revision: number;
  key: number;
  visible: boolean;
}

interface VisualizerStageProps {
  host: VisualizerHost;
  visualizer: VisualizerType;
  /** Changes with the visualizer's own settings, which it reads when it mounts. */
  revision: number;
  uploads: Partial<Record<VisualizerType, Uploads>>;
  shots: Partial<Record<VisualizerType, string>>;
  onReady: (id: VisualizerType, views: readonly string[], options: readonly VisualizerOption[]) => void;
  settings: VisualizerSettings;
  /** The track that is playing, when the audio source knows it. */
  metadata: TrackMetadata | null;
  transition: TransitionMode;
}

export default function VisualizerStage({ host, visualizer, revision, uploads, shots, onReady, settings, metadata, transition }: VisualizerStageProps) {
  const keyCounter = useRef(0);
  const timeoutsRef = useRef<number[]>([]);
  const transitionRef = useRef(transition);
  transitionRef.current = transition;
  const [layers, setLayers] = useState<Layer[]>([{ id: visualizer, revision, key: 0, visible: true }]);

  useEffect(() => () => timeoutsRef.current.forEach(t => window.clearTimeout(t)), []);

  useEffect(() => {
    setLayers(prev => {
      const last = prev[prev.length - 1];
      if (last.id === visualizer && last.revision === revision) return prev;
      keyCounter.current += 1;
      const next = { id: visualizer, revision, key: keyCounter.current };
      if (transitionRef.current === 'instant') return [{ ...next, visible: true }];
      // Cap at 2 layers: on rapid switches keep the newest one that can be seen
      return [prev.findLast(l => l.visible) ?? last, { ...next, visible: false }];
    });
  }, [visualizer, revision]);

  const beginFade = (key: number) => {
    timeoutsRef.current.push(window.setTimeout(() => {
      setLayers(prev => prev.map(l => (l.key === key ? { ...l, visible: true } : l)));
      const cutDelay = transitionRef.current === 'crossfade' ? FADE_MS + 100 : 50;
      timeoutsRef.current.push(window.setTimeout(() => {
        // Drop only layers older than the one that just faded in, in case an even
        // newer (still invisible) layer has been pushed meanwhile
        setLayers(prev => {
          const idx = prev.findIndex(l => l.key === key);
          return idx > 0 ? prev.slice(idx) : prev;
        });
      }, cutDelay));
    }, WARMUP_MS));
  };

  // A layer that failed while fading in is dropped so the previous visualizer stays on screen.
  // A layer that is already visible (the first one, or after an instant switch) has nothing to fall
  // back to and stays; the host has logged the error.
  const dropFailed = (key: number) => {
    setLayers(prev => {
      const idx = prev.findIndex(l => l.key === key);
      return idx > 0 && !prev[idx].visible ? prev.filter(l => l.key !== key) : prev;
    });
  };

  return (
    <>
      {layers.map(l => (
        <div
          key={l.key}
          data-testid="viz-layer"
          data-viz={l.id}
          className={`absolute inset-0 ${transition === 'crossfade' ? 'transition-opacity duration-700' : ''} ${l.visible ? 'opacity-100' : 'opacity-0'}`}
        >
          <VisualizerLayer
            id={l.id}
            host={host}
            shot={shots[l.id] || null}
            settings={settings}
            metadata={metadata}
            uploads={uploads[l.id]}
            onReady={(views, options) => {
              onReady(l.id, views, options);
              if (!l.visible) beginFade(l.key);
            }}
            onFailed={() => dropFailed(l.key)}
          />
        </div>
      ))}
    </>
  );
}

