import { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, LogOut, Volume2, VolumeX, X } from 'lucide-react';
import type { SkinDefinition } from '../skins';
import type { SendspinState } from '../audio/sources/sendspinState';
import type { SendspinOutputControls } from './useSendspin';

/** Keep the thumb responsive without sending a command on every pointer move. */
export function VolumeControl({ skin, label, volume, muted, setVolume, setMuted }: {
  skin: SkinDefinition;
  label: string;
  volume: number;
  muted: boolean;
  setVolume?: (value: number) => void;
  setMuted?: (muted: boolean) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  const pending = useRef<number | null>(null);
  const flush = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (pending.current !== null) setVolume?.(pending.current);
    pending.current = null;
    setDraft(null);
  };
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const change = (value: number) => {
    setDraft(value);
    if (timer.current === null) {
      setVolume?.(value);
      timer.current = window.setTimeout(flush, 80);
    } else pending.current = value;
  };
  const id = label === 'Group' ? 'sendspin-group' : 'sendspin';
  const action = (muted ? 'Unmute ' : 'Mute ') + label.toLowerCase();
  return <div className="flex items-center gap-1">
    <button className={muted ? skin.sendspinButtonOn : skin.sendspinButton}
      title={action} aria-label={action} disabled={!setMuted} data-testid={id + '-mute'}
      onClick={() => setMuted?.(!muted)}>
      {muted ? <VolumeX size={16}/> : <Volume2 size={16}/>}
    </button>
    <input type="range" min="0" max="100" step="1" disabled={!setVolume}
      value={draft ?? volume} onChange={e => change(e.currentTarget.valueAsNumber)}
      onPointerUp={flush} onKeyUp={flush} onBlur={flush}
      className={skin.sendspinVolumeSlider} data-testid={id + '-volume'}
      aria-label={label + ' volume'} title={label + ' volume · ' + (draft ?? volume) + '%'}/>
  </div>;
}

export default function SendspinOutputPanel({ skin, state, output, groupVolume, onSwitch, onClose }: {
  skin: SkinDefinition;
  state: SendspinState;
  output: SendspinOutputControls;
  groupVolume: React.ReactNode;
  onSwitch?: () => void;
  onClose(): void;
}) {
  const { preferences, changePreferences, diagnostics, wakeStatus } = output;
  const [info, setInfo] = useState(diagnostics);
  const [draftDelay, setDraftDelay] = useState<string | null>(null);
  useEffect(() => {
    const id = window.setInterval(() => setInfo(diagnostics()), 1000);
    return () => window.clearInterval(id);
  }, [diagnostics]);
  const name = preferences.name.trim() || 'VoltViz';
  const offline = state.reconnectAttempt > 0;
  return <div role="dialog" aria-label="Audio output" data-testid="sendspin-output-panel" className={skin.sendspinPanel}>
    <div className="flex items-center justify-between gap-2">
      <h3 className={skin.sendspinPanelTitle}>Audio output</h3>
      <button onClick={onClose} className={skin.sendspinButton} aria-label="Close output"><X size={16}/></button>
    </div>
    <div className="min-h-0 overflow-y-auto overscroll-contain space-y-2 pb-1 px-1 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className={skin.sendspinListMeta}>This device</div>
          <div className="truncate" title={name}>{name}</div>
        </div>
        {preferences.silent ? <span className={skin.sendspinListMeta}>Silent</span> :
          <VolumeControl skin={skin} label="Device" volume={state.localVolume} muted={state.localMuted}
            setVolume={output.setLocalVolume} setMuted={output.setLocalMuted}/>}
      </div>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={preferences.silent} onChange={e => changePreferences({ silent: e.target.checked })}/>
        Visualize only
      </label>
      <div className="border-t border-current/15 pt-2 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className={skin.sendspinListMeta}>Sendspin group</div>
            <div className="truncate">{state.groupName || 'Current group'}</div>
          </div>
          {groupVolume}
        </div>
        <div className="flex flex-wrap gap-2">
          {onSwitch && <button className={skin.sendspinTab} disabled={offline} onClick={onSwitch} data-testid="sendspin-switch">
            <ArrowLeftRight size={13} className="inline mr-1"/>Switch group
          </button>}
          <button className={skin.sendspinTab} disabled={offline} title="Stop playback on this device and return to a solo group" onClick={output.leaveGroup}>
            <LogOut size={13} className="inline mr-1"/>Leave group
          </button>
        </div>
      </div>
      <div className="border-t border-current/15 pt-2 space-y-2">
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={preferences.sync} onChange={e => changePreferences({ sync: e.target.checked })}/>
          Synchronize with speakers
        </label>
        <label className="flex items-center justify-between gap-2">Output delay
          <span className="flex items-center gap-1 w-32">
            <input type="number" min={0} max={5000} step={1} value={draftDelay ?? state.delayMs} className={skin.dialogInput}
              onChange={e => setDraftDelay(e.currentTarget.value)}
              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              onBlur={() => {
                if (draftDelay) output.setDelay(Number(draftDelay));
                setDraftDelay(null);
              }} aria-label="Output delay in milliseconds"/> ms
          </span>
        </label>
        <p className={skin.dialogText}>Extra speaker delay, 0–5000 ms. Visuals follow automatically.</p>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={preferences.keepAwake} disabled={wakeStatus === 'unsupported'}
            onChange={e => changePreferences({ keepAwake: e.target.checked })}/>
          Keep screen awake
          {wakeStatus === 'unsupported' ? ' (unavailable)' : preferences.keepAwake && ' (' + wakeStatus + ')'}
        </label>
      </div>
      <details className="border-t border-current/15 pt-2" onToggle={e => {
        if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' });
      }}>
        <summary className="cursor-pointer">Stream details</summary>
        {info && !offline ? <div className="mt-2 text-xs tabular-nums space-y-1">
          <p>{info.format}</p>
          <p>{info.synced ? 'Clock synchronized' : 'Waiting for clock sync'} · {info.resyncCount} resyncs</p>
          <p>Sync error {info.syncErrorMs.toFixed(1)} ms · Output latency {info.outputLatencyMs.toFixed(1)} ms</p>
        </div> : <p>{state.retryPaused ? 'Disconnected' : 'Reconnecting…'}</p>}
      </details>
    </div>
  </div>;
}
