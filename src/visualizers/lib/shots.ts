import type { CameraControl } from '../runtime/types';

/** Reuse the renderer's shot table for the selector, URL and live cuts. Make the
 * new lock visible before the cut so a drop can't immediately override it. */
export function createCamera<Name extends string>(
  shots: readonly (Name | { name: Name })[],
  initial: string | null,
  current: () => string,
  change: (index: number, name: Name | undefined) => void,
): CameraControl & { readonly index: number; readonly held: Name | undefined } {
  const views = shots.map(s => typeof s === 'string' ? s : s.name);
  const find = (name: string | null) => views.findIndex(v => v === name);
  let index = find(initial);
  return {
    views,
    get current() { return current(); },
    get index() { return index; },
    get held() { return views[index]; },
    select(name) {
      const next = find(name);
      if (next === index) return;
      index = next;
      change(index, views[index]);
    },
  };
}

/** Draw once per drop. Re-rolling inside findIndex can miss every camera. */
export function pickDropShot(
  shots: readonly { name: string }[], names: readonly string[], current: number, roll = Math.random(),
): number {
  const name = names[Math.floor(roll * names.length)];
  const index = shots.findIndex(shot => shot.name === name);
  return index < 0 ? current : index;
}
