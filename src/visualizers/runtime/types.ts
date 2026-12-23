/**
 * The contract between the visualizer runtime and a visualizer. A visualizer is a plain
 * module (no React, no Web Audio): it receives a container to render into and, every frame,
 * the shared AudioFrame plus the current settings.
 */
import type { AudioFrame } from '../../audio/types';
import type { TrackMetadata, VisualizerSettings } from '../../types';

export interface MountContext {
  /** Empty, absolutely-filled container. Append canvases / DOM here. */
  container: HTMLDivElement;
  /** Initial CSS size of the container and the capped device pixel ratio (<= 2). */
  width: number;
  height: number;
  dpr: number;
  settings: VisualizerSettings;
  metadata: TrackMetadata | null;
  /** Files picked in the Settings panel, by the key of their upload option. */
  uploads: Uploads;
}

export type Uploads = Readonly<Record<string, string>>;

export interface FrameContext {
  audio: AudioFrame;
  settings: VisualizerSettings;
  metadata: TrackMetadata | null;
  /** Seconds since this visualizer was mounted, and since the previous frame (<= 0.1). */
  time: number;
  dt: number;
  width: number;
  height: number;
  dpr: number;
}

/** A renderer's named views. A null selection hands cuts back to its own director. */
export interface CameraControl {
  readonly views: readonly string[];
  readonly current: string;
  select(view: string | null): void;
}

export interface VisualizerInstance {
  frame(f: FrameContext): void;
  /** Omit for visualizers with a single camera or no camera. */
  camera?: CameraControl;
  /** CSS size of the container changed (also called once right after mount). */
  resize?(width: number, height: number, dpr: number): void;
  /** Track metadata changed (optional; it is also passed every frame). */
  metadata?(m: TrackMetadata | null): void;
  dispose(): void;
}

export type VisualizerFactory = (ctx: MountContext) => VisualizerInstance | Promise<VisualizerInstance>;

/**
 * One setting of a visualizer in the Settings panel; build them with lib/options.ts. A changed
 * setting mounts the visualizer anew, behind the usual transition, so a module only has to read its
 * settings once: choices and switches from the URL, files from `uploads`.
 */
export type VisualizerOption = { readonly key: string; readonly label: string; readonly help?: string } & (
  | { readonly kind: 'choice'; readonly values: readonly (readonly [value: string, label: string])[]; readonly standard?: string }
  | { readonly kind: 'toggle'; readonly value: string; readonly standard: boolean }
  | { readonly kind: 'upload'; readonly accept: string; readonly as: 'text' | 'url' }
);

/** Shape of a visualizer module (src/visualizers/impl/<Name>.ts). */
export interface VisualizerModule {
  default: VisualizerFactory;
  options?: readonly VisualizerOption[];
}
