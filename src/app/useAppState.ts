/**
 * All user-facing app state that lives in the URL (identical parameter semantics to the
 * previous App.tsx, plus `agc`, `aibeat` and `style`): read once on load, written back with
 * history.replaceState whenever it changes.
 */
import { useEffect, useState } from 'react';
import { DEFAULT_STYLE, isStyleId, type StyleId } from '../audio/core/styles';
import { skins, type SkinType } from '../skins';
import { accepts } from '../visualizers/lib/options';
import { resolveVisualizer, type VisualizerType } from '../visualizers/registry';
import type { Uploads, VisualizerOption } from '../visualizers/runtime/types';
import type { VisualizerSettings } from '../types';
import { TRANSITION_MODES, type TransitionMode } from './VisualizerStage';

export const SHUFFLE_PRESETS: { value: number; label: string }[] = [
  { value: 15, label: '15 seconds' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' },
  { value: 600, label: '10 minutes' },
];
const SHUFFLE_DEFAULT = 60;

export const DEFAULT_SETTINGS: VisualizerSettings = { sensitivity: 1.0, speed: 1.0, hueShift: 0, scale: 1.0 };

const DEFAULT_VISUALIZER: VisualizerType = 'pinmirrors';
const DEFAULT_SKIN: SkinType = 'modern';
const DEFAULT_TRANSITION: TransitionMode = 'crossfade';
const SETTING_KEYS = ['sensitivity', 'speed', 'hueShift', 'scale'] as const satisfies readonly (keyof VisualizerSettings)[];

/** The camera views and settings a visualizer has. */
interface Offer { views: readonly string[]; options: readonly VisualizerOption[] }
const NO_OFFER: Offer = { views: [], options: [] };
type Picked = Readonly<Record<string, string>>;

const params = () => new URLSearchParams(window.location.search);

/** Replace the query string of the current URL (no history entry). */
function replaceQuery(p: URLSearchParams): void {
  const qs = p.toString();
  window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
}

/** Set a parameter, or remove it when it has its default value, so links stay short. */
function setOrDelete(p: URLSearchParams, key: string, value: string | number, defaultValue: string | number): void {
  if (value !== defaultValue) p.set(key, String(value));
  else p.delete(key);
}

export function useAppState() {
  const [activeVisualizer, setActiveVisualizer] = useState<VisualizerType>(() => {
    return resolveVisualizer(params().get('viz')) ?? DEFAULT_VISUALIZER;
  });
  // Keep each lock with its visualizer across shuffles and fades. A shared link
  // carries only the active view, since names like "stage" occur in several scenes.
  const [shots, setShots] = useState<Partial<Record<VisualizerType, string>>>(() => {
    const shot = params().get('shot')?.toLowerCase();
    return shot && shot !== 'auto' ? { [activeVisualizer]: shot } : {};
  });
  const shot = shots[activeVisualizer] ?? '';
  const setShot = (name: string) => setShots(prev => ({ ...prev, [activeVisualizer]: name }));

  // What the visualizers of this session offer, known once each has been on screen, and what was
  // picked. Uploaded files are kept apart: they stay in memory and never reach the URL.
  const [offers, setOffers] = useState<Partial<Record<VisualizerType, Offer>>>({});
  const [picked, setPicked] = useState<Partial<Record<VisualizerType, Picked>>>({});
  const [uploads, setUploads] = useState<Partial<Record<VisualizerType, Uploads>>>({});
  const [revision, setRevision] = useState(0);
  const offer = offers[activeVisualizer] ?? NO_OFFER;
  const visualizerReady = (id: VisualizerType, views: readonly string[], options: readonly VisualizerOption[]) => {
    if (id !== activeVisualizer) return;
    if (shot && !views.includes(shot)) setShot('');
    if (!offers[id]) {
      const p = params();
      setPicked(prev => ({ ...prev, [id]: Object.fromEntries(options.flatMap(o => {
        const value = p.get(o.key);
        return value !== null && accepts(o, value) ? [[o.key, value]] : [];
      })) }));
    }
    setOffers(prev => ({ ...prev, [id]: { views, options } }));
  };
  /** Change one of the active visualizer's own settings; null brings back what it does by itself. */
  const setOption = (option: VisualizerOption, value: string | null) => {
    const change = (prev: Picked = {}) => {
      const { [option.key]: _, ...rest } = prev;
      return value === null ? rest : { ...rest, [option.key]: value };
    };
    const id = activeVisualizer;
    if (option.kind === 'upload') setUploads(prev => ({ ...prev, [id]: change(prev[id]) }));
    else setPicked(prev => ({ ...prev, [id]: change(prev[id]) }));
    setRevision(n => n + 1);
  };
  const resetOptions = () => {
    const own = { ...picked[activeVisualizer], ...uploads[activeVisualizer] };
    if (!Object.keys(own).length) return;
    setPicked(prev => ({ ...prev, [activeVisualizer]: {} }));
    setUploads(prev => ({ ...prev, [activeVisualizer]: {} }));
    setRevision(n => n + 1);
  };
  const [shuffleEnabled, setShuffleEnabled] = useState(() => params().get('shuffle') === '1');
  const [shuffleInterval, setShuffleInterval] = useState<number>(() => {
    const v = parseInt(params().get('shuffleTime') ?? '', 10);
    return SHUFFLE_PRESETS.some(p => p.value === v) ? v : SHUFFLE_DEFAULT;
  });
  const [shufflePool, setShufflePool] = useState<VisualizerType[]>(() => [...new Set(
    (params().get('shufflePool') ?? '').split(',').map(resolveVisualizer).filter(v => v !== null)
  )]);
  const [transitionMode, setTransitionMode] = useState<TransitionMode>(() => {
    const t = params().get('transition');
    return t && (TRANSITION_MODES as readonly string[]).includes(t) ? (t as TransitionMode) : DEFAULT_TRANSITION;
  });
  const [settings, setSettings] = useState<VisualizerSettings>(() => {
    const p = params();
    const num = (key: keyof VisualizerSettings) => {
      const n = parseFloat(p.get(key) ?? '');
      return isNaN(n) ? DEFAULT_SETTINGS[key] : n;
    };
    return { sensitivity: num('sensitivity'), speed: num('speed'), hueShift: num('hueShift'), scale: num('scale') };
  });
  const [activeSkin, setActiveSkin] = useState<SkinType>(() => {
    const s = params().get('skin');
    return s && s in skins ? (s as SkinType) : DEFAULT_SKIN;
  });
  const [sendspinArtwork, setSendspinArtwork] = useState(() => params().get('artwork') !== '0');
  const [autoGain, setAutoGain] = useState(() => params().get('agc') === '1');
  const [aiBeat, setAiBeat] = useState(() => params().get('aibeat') === '1');
  const [musicStyle, setMusicStyle] = useState<StyleId>(() => {
    const s = params().get('style');
    return isStyleId(s) ? s : DEFAULT_STYLE;
  });

  useEffect(() => {
    const p = params();
    p.set('viz', activeVisualizer);
    setOrDelete(p, 'shot', shot, '');
    // Two visualizers can use the same key, such as `look`: only the active one's settings stay
    for (const known of Object.values(offers)) for (const o of known.options) p.delete(o.key);
    for (const [key, value] of Object.entries(picked[activeVisualizer] ?? {})) p.set(key, value);
    for (const key of SETTING_KEYS) setOrDelete(p, key, settings[key], DEFAULT_SETTINGS[key]);
    setOrDelete(p, 'skin', activeSkin, DEFAULT_SKIN);
    setOrDelete(p, 'shuffle', shuffleEnabled ? '1' : '', '');
    setOrDelete(p, 'shuffleTime', shuffleEnabled ? shuffleInterval : SHUFFLE_DEFAULT, SHUFFLE_DEFAULT);
    setOrDelete(p, 'shufflePool', shufflePool.join(','), '');
    setOrDelete(p, 'transition', transitionMode, DEFAULT_TRANSITION);
    setOrDelete(p, 'artwork', sendspinArtwork ? '1' : '0', '1');
    setOrDelete(p, 'agc', autoGain ? '1' : '', '');
    setOrDelete(p, 'aibeat', aiBeat ? '1' : '', '');
    setOrDelete(p, 'style', musicStyle, DEFAULT_STYLE);
    replaceQuery(p);
  }, [activeVisualizer, shot, offers, picked, settings, activeSkin, shuffleEnabled, shuffleInterval, shufflePool, transitionMode, sendspinArtwork, autoGain, aiBeat, musicStyle]);

  return {
    activeVisualizer, setActiveVisualizer,
    shots, shot, setShot, visualizerReady, cameraViews: offer.views,
    options: offer.options, optionValues: { ...picked[activeVisualizer], ...uploads[activeVisualizer] },
    setOption, resetOptions, uploads, revision,
    shuffleEnabled, setShuffleEnabled,
    shuffleInterval, setShuffleInterval,
    shufflePool, setShufflePool,
    transitionMode, setTransitionMode,
    settings, setSettings,
    activeSkin, setActiveSkin,
    sendspinArtwork, setSendspinArtwork,
    autoGain, setAutoGain,
    aiBeat, setAiBeat,
    musicStyle, setMusicStyle,
  };
}

/** Remove a single parameter from the URL (e.g. `sendspin` after disconnecting). */
export function removeUrlParam(key: string): void {
  const p = params();
  if (!p.has(key)) return;
  p.delete(key);
  replaceQuery(p);
}
