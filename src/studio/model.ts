import { DEFAULT_DETECTION, type DetectionSettings } from '../audio/core/Analyzer.ts';
import { STYLE_IDS, type StyleId } from '../audio/core/styles.ts';

export const lanes = {
  kick: { label: 'Kick', color: '#ff806b' },
  hit: { label: 'Beat', color: '#51dfbd' },
  snare: { label: 'Snare', color: '#ffca67' },
  hat: { label: 'Hi-hat', color: '#bc9aff' },
  accent: { label: 'Accent', color: '#76adff' },
};
export type Lane = keyof typeof lanes;
export const kinds = Object.keys(lanes) as Lane[];
export interface Marker { type: Lane; time: number; strength: number; manual?: boolean }

/** Match the meter to the height of its marker in the timeline. */
export function markerLevel({ type, strength }: Marker) {
  const scale = type === 'hit' ? 1 : type === 'accent' ? 0.45 : 4;
  return Math.sqrt(Math.min(1, Math.max(0, strength / scale)));
}

/** Look up one sorted lane at the audio clock, even after jumping into a long mix. */
export function lanePulse(points: Marker[], time: number, from: number) {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  const marker = points[lo - 1];
  if (!marker || marker.time < from) return;
  const age = time - marker.time;
  // A short hold keeps even a single-frame hit visible. Hats need faster
  // release so separate hits stay legible in a busy pattern.
  const duration = marker.type === 'hat' ? 0.12 : 0.21;
  if (age >= duration) return;
  return { marker, glow: Math.min(1, (duration - age) / (duration - 0.05)) };
}

export type Profile = DetectionSettings & { style: StyleId };
export const defaults: Profile = { ...DEFAULT_DETECTION, style: 'auto' };
export type Comparison = 'Original' | 'Tuned';
export const knobs = [
  { key: 'kick', label: 'Kick sensitivity', lane: 'kick', min: 0.2, max: 2, step: 0.05 },
  { key: 'bassShare', label: 'Minimum bass share', lane: 'kick', min: 0, max: 0.8, step: 0.01 },
  { key: 'kickGapMs', label: 'Kick spacing', lane: 'kick', min: 40, max: 500, step: 5 },
  { key: 'snare', label: 'Snare sensitivity', lane: 'snare', min: 0.2, max: 2, step: 0.05 },
  { key: 'hat', label: 'Hi-hat sensitivity', lane: 'hat', min: 0.2, max: 2, step: 0.05 },
  { key: 'beatConfidence', label: 'Beat confidence', lane: 'hit', min: 0, max: 1, step: 0.01 },
] as const;

export function parseProfile(json: string): Profile {
  const obj = JSON.parse(json);
  if (!STYLE_IDS.includes(obj?.style)) throw new Error('Unknown music style');
  const profile: Profile = { ...defaults, style: obj.style };
  // Profiles saved before the filter became optional always used the percussion filter.
  if ('percussionGate' in obj) {
    if (typeof obj.percussionGate !== 'boolean') throw new Error('Invalid percussion filter');
    profile.percussionGate = obj.percussionGate;
  }
  for (const { key, min, max } of knobs) {
    const value = obj[key];
    if (!Number.isFinite(value) || value < min || value > max) throw new Error('Invalid setting: ' + key);
    profile[key] = value;
  }
  return profile;
}

export const sameProfile = (a: Profile, b: Profile) =>
  a.style === b.style && a.percussionGate === b.percussionGate && knobs.every(({ key }) => a[key] === b[key]);

export interface Analysis { events: Marker[]; bpm: number; profile: Profile }
export type Request = { samples: Float32Array; rate: number } | { profile: Profile; id: number };
export type Reply = { id: number; result: Analysis } | { id: number; progress: number };

// Changes are local to the track. Match by stream time, never by list position
// (a tuning change may add or remove any number of preceding detections).
export interface Edit { from?: Marker; to?: Marker }
export function applyEdits(original: Marker[], edits: Edit[]) {
  if (!edits.length) return original;
  const events = original.slice();
  for (const { from, to } of edits) {
    if (from) {
      const index = events.findIndex(e => e.time === from.time && e.type === from.type && !!e.manual === !!from.manual);
      if (index >= 0) events.splice(index, 1);
    }
    if (to) events.push(to);
  }
  return events.sort((a, b) => a.time - b.time);
}

export function timecode(s: number, precision = 3) {
  const ms = Math.max(0, Math.round(s * 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return pad(Math.floor(ms / 60000)) + ':' + pad(Math.floor(ms / 1000) % 60) +
    (precision ? '.' + String(ms % 1000).padStart(3, '0').slice(0, precision) : '');
}

export function download(name: string, type: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
