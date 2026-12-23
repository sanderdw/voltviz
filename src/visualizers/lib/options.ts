/**
 * The settings of one visualizer, declared by its module as `export const options` and shown in the
 * Settings panel under its name. A choice or a switch travels in the URL under its own key; the
 * module reads it from there when it mounts (see VisualizerOption in runtime/types.ts).
 */
import type { VisualizerOption } from '../runtime/types';

type Value = string | readonly [value: string, label: string];

const title = (name: string) => name[0].toUpperCase() + name.slice(1);

/**
 * A list to pick from. Without a `standard` the visualizer chooses by itself, and the list starts
 * with Auto; with one, that value is what it shows when nothing was picked.
 */
export function choice(key: string, label: string, values: readonly Value[], extra: { standard?: string; help?: string } = {}): VisualizerOption {
  return { kind: 'choice', key, label, values: values.map(v => typeof v === 'string' ? [v, title(v)] : v), ...extra };
}

/** On or off. `value` is written to the URL when it differs from `standard` (off, unless told otherwise). */
export function toggle(key: string, label: string, extra: { value?: string; standard?: boolean; help?: string } = {}): VisualizerOption {
  return { kind: 'toggle', key, label, value: '1', standard: false, ...extra };
}

/** A file of the user, which stays in the browser. The module finds it in `uploads[key]` when it mounts. */
export function upload(key: string, label: string, extra: { accept: string; as: 'text' | 'url'; help?: string }): VisualizerOption {
  return { kind: 'upload', key, label, ...extra };
}

/** An own picture instead of the cover art. */
export const imageUpload = (label: string) =>
  upload('image', label, { accept: 'image/*', as: 'url', help: 'Shown instead of the cover art. The image stays on this device.' });

/** Does this value, from a link or from an earlier visit, mean anything to the option? */
export function accepts(option: VisualizerOption, value: string): boolean {
  if (option.kind === 'toggle') return value === option.value;
  if (option.kind === 'upload') return false;
  // A scale such as 0 to 1 is offered in steps, but a link may hold anything in between.
  const scale = option.values.every(([v]) => v !== '' && Number.isFinite(Number(v)));
  return option.values.some(([v]) => v === value) || (scale && value !== '' && Number.isFinite(Number(value)));
}
