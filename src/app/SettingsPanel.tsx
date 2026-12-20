import { useEffect, useState } from 'react';
import { X, Shuffle, Gauge, BrainCircuit, ChevronDown, Image } from 'lucide-react';
import type { AudioEngine } from '../audio/AudioEngine';
import type { AnalyzerState } from '../audio/core/Analyzer';
import { DEFAULT_STYLE, STYLE_IDS, STYLE_PROFILES, type StyleId } from '../audio/core/styles';
import type { SkinDefinition } from '../skins';
import type { VisualizerSettings } from '../types';
import { visualizers, type VisualizerType } from '../visualizers/registry';
import { DEFAULT_SETTINGS, SHUFFLE_PRESETS } from './useAppState';
import type { TransitionMode } from './VisualizerStage';

interface SettingsPanelProps {
  skin: SkinDefinition;
  showSettings: boolean;
  showControls: boolean;
  setShowSettings: (v: boolean) => void;
  settings: VisualizerSettings;
  setSettings: (s: VisualizerSettings) => void;
  sendspinArtwork: boolean;
  setSendspinArtwork: (v: boolean) => void;
  cameraViews: readonly string[];
  shot: string;
  setShot: (name: string) => void;
  holdCurrentShot: () => void;
  shuffleEnabled: boolean;
  setShuffleEnabled: (v: boolean) => void;
  shuffleInterval: number;
  setShuffleInterval: (v: number) => void;
  shufflePool: VisualizerType[];
  transitionMode: TransitionMode;
  setTransitionMode: (m: TransitionMode) => void;
  autoGain: boolean;
  setAutoGain: (v: boolean) => void;
  aiBeat: boolean;
  setAiBeat: (v: boolean) => void;
  musicStyle: StyleId;
  setMusicStyle: (s: StyleId) => void;
  /** The running engine (for the live beat status under Music style), or null. */
  engine: AudioEngine | null;
  /** Leave room at the bottom for the fixed player. */
  bottomInset: boolean;
  visualDelayMs: number;
  setVisualDelayMs(ms: number): void;
  prepared: boolean;
}

export default function SettingsPanel({ skin, showSettings, showControls, setShowSettings, settings, setSettings,
  sendspinArtwork, setSendspinArtwork, cameraViews, shot, setShot, holdCurrentShot,
  shuffleEnabled, setShuffleEnabled, shuffleInterval, setShuffleInterval, shufflePool, transitionMode, setTransitionMode,
  autoGain, setAutoGain, aiBeat, setAiBeat, musicStyle, setMusicStyle, engine, bottomInset, visualDelayMs, setVisualDelayMs, prepared }: SettingsPanelProps) {
  const open = showSettings && showControls;
  const beatStatus = useBeatStatus(engine, open);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowSettings(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setShowSettings]);

  return (
    <div
      inert={!open}
      aria-hidden={!open}
      className={`${skin.settingsPanel} ${open ? 'translate-x-0' : 'translate-x-full'} ${bottomInset ? 'pb-36' : ''}`}
    >
      <div className="flex justify-between items-center mb-8">
        <h3 className={skin.panelTitle}>Settings</h3>
        <button onClick={() => setShowSettings(false)} aria-label="Close panel" className={`p-2 -m-2 ${skin.panelClose}`}>
          <X size={20} />
        </button>
      </div>

      <div className="space-y-8">
        <div>
          <div className="flex items-center justify-between mb-2">
            <label htmlFor="visual-delay" className={skin.settingsLabel}>Visual timing</label>
            <button type="button" className={skin.settingsValue} title="Reset visual timing" onClick={() => setVisualDelayMs(0)}>{visualDelayMs} ms</button>
          </div>
          <input type="range" id="visual-delay" min="-250" max="250" step="5" className={skin.settingsSlider}
            value={visualDelayMs} onChange={e => setVisualDelayMs(e.target.valueAsNumber)}/>
          <p className={skin.settingsDescription}>Move hits earlier or later. {prepared
            ? 'Changing music style or enabling AI switches to live analysis.'
            : 'Live hits can only appear once detected.'}</p>
        </div>
        {cameraViews.length > 1 && (
          <div>
            <div className="flex items-center justify-between gap-2 mb-2">
              <label htmlFor="viz-camera" className={skin.settingsLabel}>Camera view</label>
              <button
                type="button"
                onClick={shot ? () => setShot('') : holdCurrentShot}
                className={`${skin.settingsValue} cursor-pointer py-1 -my-1 hover:underline`}
              >
                {shot ? 'Back to Auto' : 'Hold current view'}
              </button>
            </div>
            <div className="relative">
              <select
                id="viz-camera"
                data-testid="viz-camera"
                aria-describedby="viz-camera-help"
                value={shot || 'auto'}
                onChange={e => setShot(e.target.value === 'auto' ? '' : e.target.value)}
                className={`${skin.select} w-full`}
              >
                <option className={skin.selectOption} value="auto">Auto</option>
                {cameraViews.map(name => (
                  <option key={name} className={skin.selectOption} value={name}>{viewLabel(name)}</option>
                ))}
              </select>
              <ChevronDown size={16} aria-hidden="true" className={`${skin.settingsLabel} pointer-events-none absolute right-3 top-1/2 -translate-y-1/2`} />
            </div>
            <p id="viz-camera-help" className={skin.settingsDescription}>Auto switches views with the music. Choose a view to keep it.</p>
          </div>
        )}

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel}>Sensitivity</label>
            <span className={skin.settingsValue}>{settings.sensitivity.toFixed(1)}x</span>
          </div>
          <input
            type="range"
            min="0.1"
            max="3"
            step="0.1"
            value={settings.sensitivity}
            onChange={e => setSettings({...settings, sensitivity: parseFloat(e.target.value)})}
            className={skin.settingsSlider}
          />
          <p className={skin.settingsDescription}>Adjusts how strongly the visualizer reacts to volume.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel}>Speed</label>
            <span className={skin.settingsValue}>{settings.speed.toFixed(1)}x</span>
          </div>
          <input
            type="range"
            min="0.1"
            max="3"
            step="0.1"
            value={settings.speed}
            onChange={e => setSettings({...settings, speed: parseFloat(e.target.value)})}
            className={skin.settingsSlider}
          />
          <p className={skin.settingsDescription}>Controls the animation and movement speed.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel}>Scale</label>
            <span className={skin.settingsValue}>{settings.scale.toFixed(1)}x</span>
          </div>
          <input
            type="range"
            min="0.5"
            max="3"
            step="0.1"
            value={settings.scale}
            onChange={e => setSettings({...settings, scale: parseFloat(e.target.value)})}
            className={skin.settingsSlider}
          />
          <p className={skin.settingsDescription}>Scales the visualizer elements to fit the screen.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel}>Color Shift</label>
            <span className={skin.settingsValue}>{settings.hueShift}°</span>
          </div>
          <input
            type="range"
            min="0"
            max="360"
            step="1"
            value={settings.hueShift}
            onChange={e => setSettings({...settings, hueShift: parseInt(e.target.value)})}
            className={skin.settingsSlider}
          />
          <p className={skin.settingsDescription}>Shifts the base colors across the spectrum.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2 items-center gap-2">
            <label htmlFor="viz-artwork" className={skin.settingsLabel}>Sendspin artwork</label>
            <button
              id="viz-artwork"
              data-testid="viz-artwork-toggle"
              onClick={() => setSendspinArtwork(!sendspinArtwork)}
              className={`${skin.buttonGhost} ${sendspinArtwork ? skin.sendspinButtonActive : ''}`}
              aria-pressed={sendspinArtwork}
            >
              <Image size={14} />
              <span>{sendspinArtwork ? 'On' : 'Off'}</span>
            </button>
          </div>
          <p className={skin.settingsDescription}>Use the current track’s cover in all visualizers that support artwork. Uploaded images take priority.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2 items-center">
            <label className={skin.settingsLabel}>Shuffle</label>
            <button
              onClick={() => setShuffleEnabled(!shuffleEnabled)}
              className={`${skin.buttonGhost} ${shuffleEnabled ? skin.sendspinButtonActive : ''}`}
              aria-pressed={shuffleEnabled}
              data-testid="viz-shuffle-toggle"
            >
              <Shuffle size={14} />
              <span>{shuffleEnabled ? 'On' : 'Off'}</span>
            </button>
          </div>
          <select
            value={shuffleInterval}
            onChange={e => setShuffleInterval(parseInt(e.target.value, 10))}
            disabled={!shuffleEnabled}
            className={`${skin.select} w-full disabled:opacity-40 disabled:cursor-not-allowed`}
            data-testid="viz-shuffle-interval"
          >
            {SHUFFLE_PRESETS.map(p => (
              <option key={p.value} value={p.value} className={skin.selectOption}>{p.label}</option>
            ))}
          </select>
          <p className={skin.settingsDescription}>
            {shufflePool.length
              ? `${shufflePool.length} of ${visualizers.length} visualizers selected for shuffle. Edit the selection in the gallery.`
              : 'Automatically switch to a random visualizer at this interval.'}
          </p>
        </div>

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel}>Transition</label>
          </div>
          <select
            value={transitionMode}
            onChange={e => setTransitionMode(e.target.value as TransitionMode)}
            className={`${skin.select} w-full`}
            data-testid="viz-transition"
          >
            <option value="crossfade" className={skin.selectOption}>Crossfade</option>
            <option value="quickcut" className={skin.selectOption}>Quick cut</option>
            <option value="instant" className={skin.selectOption}>Instant</option>
          </select>
          <p className={skin.settingsDescription}>How visualizer switches blend. Crossfade is smoothest; Quick cut and Instant use less GPU on weak hardware.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2 items-center">
            <label className={skin.settingsLabel}>Auto Gain</label>
            <button
              onClick={() => setAutoGain(!autoGain)}
              className={`${skin.buttonGhost} ${autoGain ? skin.sendspinButtonActive : ''}`}
              aria-pressed={autoGain}
              data-testid="viz-autogain-toggle"
            >
              <Gauge size={14} />
              <span>{autoGain ? 'On' : 'Off'}</span>
            </button>
          </div>
          <p className={skin.settingsDescription}>Normalizes the input level so quiet sources (e.g. a microphone) react as strongly as loud ones.</p>
        </div>

        <div>
          <div className="flex justify-between mb-2">
            <label className={skin.settingsLabel} htmlFor="viz-music-style">Music style</label>
          </div>
          <select
            id="viz-music-style"
            value={musicStyle}
            onChange={e => setMusicStyle(e.target.value as StyleId)}
            className={`${skin.select} w-full`}
            data-testid="viz-music-style"
          >
            {STYLE_IDS.map(id => (
              <option key={id} value={id} className={skin.selectOption}>{STYLE_PROFILES[id].label}</option>
            ))}
          </select>
          <p className={skin.settingsDescription}>{STYLE_PROFILES[musicStyle].description}</p>
          {beatStatus && <p className={skin.settingsDescription} data-testid="viz-beat-status">Now: {beatStatus}</p>}
        </div>

        <div>
          <div className="flex justify-between mb-2 items-center">
            <label className={skin.settingsLabel}>AI Beat Tracking</label>
            <button
              onClick={() => setAiBeat(!aiBeat)}
              className={`${skin.buttonGhost} ${aiBeat ? skin.sendspinButtonActive : ''}`}
              aria-pressed={aiBeat}
              data-testid="viz-aibeat-toggle"
            >
              <BrainCircuit size={14} />
              <span>{aiBeat ? 'On' : 'Off'}</span>
            </button>
          </div>
          <p className={skin.settingsDescription}>A small neural network keeps beat effects on the beat (not the off-beat). Uses extra CPU; turn off on slow devices.</p>
        </div>

        <button
          onClick={() => {
            setSettings(DEFAULT_SETTINGS);
            setShot('');
            setSendspinArtwork(true);
            setAutoGain(false);
            setAiBeat(false);
            setMusicStyle(DEFAULT_STYLE);
            setVisualDelayMs(0);
          }}
          className={skin.settingsButton}
        >
          Reset to Defaults
        </button>
      </div>
          </div>
  );
}

const viewLabels: Record<string, string> = {
  plan: 'Overhead', top: 'Top down', macro: 'Close-up', low: 'Low angle', tele: 'Telephoto',
  axis: 'Along the axis', end: 'End view', under: 'From below', skim: 'Skimming', tilt: 'Tilted',
  angle: 'Angled', close: 'Close-up', face: 'Face-on', edge: 'Edge-on', overfly: 'Flyover',
  magneto: 'Magnetosphere', cellstar: 'Cell star', up: 'Looking up', house: 'Auditorium',
  left: 'Left close-up', right: 'Right close-up', sky: 'Dragon', arm: 'Spiral arm',
};

function viewLabel(name: string) {
  return viewLabels[name] ?? name[0].toUpperCase() + name.slice(1);
}

/** What the engine currently follows, polled twice a second while Settings is open. */
function useBeatStatus(engine: AudioEngine | null, active: boolean): string | null {
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!engine || !active) {
      setStatus(null);
      return;
    }
    const tick = () => setStatus(describeBeat(engine.analysis));
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [engine, active]);
  return status;
}

function describeBeat(st: AnalyzerState | null): string {
  if (!st || st.silent) return 'waiting for music';
  if (!st.locked || st.bpm <= 0 || st.confidence < 0.3) return 'listening for a steady beat';
  const tempo = Math.round(st.bpm);
  return st.pulseDivisor === 2 ? `half-time pulse, ${Math.round(st.bpm / 2)} BPM (tempo ${tempo})` : `every beat, ${tempo} BPM`;
}
