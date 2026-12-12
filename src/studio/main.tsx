import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowDownToLine, AudioLines, Check, ChevronDown, Download, FolderOpen, LockKeyhole,
  Pause, Play, RotateCcw, SkipBack, SkipForward, SlidersHorizontal, Upload, Volume2, VolumeX, X,
} from 'lucide-react';
import { STYLE_IDS, STYLE_PROFILES } from '../audio/core/styles';
import { demo } from './audio';
import { Markers } from './Markers';
import { applyEdits, defaults, download, knobs, lanes, parseProfile, timecode, type Comparison, type Edit, type Marker, type Profile } from './model';
import { Timeline } from './Timeline';
import { useAnalysis } from './useAnalysis';
import { usePlayer, usePlayhead } from './usePlayer';
import './studio.css';

interface Track { name: string; audio: AudioBuffer; demo?: boolean }
const key = 'voltviz.studio.profile.v1';
function load() {
  try { return parseProfile(localStorage.getItem(key) ?? ''); }
  catch { return defaults; }
}

function Cover() {
  return <svg className="cover" viewBox="0 0 64 64" aria-hidden="true">
    <defs>
      <linearGradient id="sky" x2="0.35" y2="1">
        <stop stopColor="#80f6ce" /><stop offset="0.55" stopColor="#329685" /><stop offset="1" stopColor="#0d1b32" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" fill="url(#sky)" />
    <circle cx="42" cy="21" r="11" fill="#dcffdb" />
    {Array.from({ length: 14 }, (_, i) => <path key={i} stroke="#7defcf" strokeWidth="0.6" fill="#102332"
      d={`M-2 ${22 + i * 3.2} Q 8 ${5 + i * 5} 24 ${27 + i * 2.7} T 66 ${18 + i * 3.8} L66 66 H-2Z`} />)}
  </svg>;
}

function Studio() {
  const [track, setTrack] = useState<Track>(() => ({ name: 'Afterglow', audio: demo(), demo: true }));
  const [profile, setProfile] = useState<Profile>(load);
  const [notice, setNotice] = useState('');
  const [opening, setOpening] = useState(false);
  const [drag, setDrag] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const settings = useRef<HTMLInputElement>(null);
  const readId = useRef(0);
  const [revision, setRevision] = useState(0);
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(profile)); }
    catch { setSaved(false); }
  }, [profile]);

  async function open(file: File) {
    const request = ++readId.current;
    setOpening(true);
    setNotice('');
    try {
      // Decode locally at the device rate used by the live AudioContext.
      const context = new AudioContext();
      let audio: AudioBuffer;
      try { audio = await context.decodeAudioData(await file.arrayBuffer()); }
      finally { void context.close(); }
      if (request !== readId.current) return;
      setTrack({ name: file.name, audio });
      setRevision(n => n + 1);
    } catch {
      if (request === readId.current) setNotice('Cannot decode this file. Try a WAV or MP3 supported by your browser.');
    } finally { if (request === readId.current) setOpening(false); }
  }

  return <div onDragOver={e => { e.preventDefault(); setDrag(true); }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); }}
    onDrop={e => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files[0]) void open(e.dataTransfer.files[0]); }}>
    <header>
      <div className="top">
        <div className="brand"><AudioLines strokeWidth={2.5} size={29} />VoltViz</div>
        <h1>Tuning Studio</h1>
        <span className="local"><LockKeyhole size={14} /> Local processing</span>
        <input hidden ref={picker} type="file" accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aac,.opus" aria-label="Audio file"
          onChange={e => { const f = e.target.files?.[0]; if (f) void open(f); e.target.value = ''; }} />
        <button className="primary" onClick={() => picker.current?.click()}><Upload />{opening ? 'Decoding…' : 'Open audio'}</button>
      </div>
    </header>
    {drag && <div className="drop"><FolderOpen /> Drop audio to open</div>}
    <main>
      {notice && <div role="alert" className="notice">{notice}<button onClick={() => setNotice('')} aria-label="Dismiss"><X /></button></div>}
      <input hidden ref={settings} type="file" accept=".json,application/json" aria-label="Profile file"
        onChange={async e => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          try { setProfile(parseProfile(await file.text())); setNotice(''); }
          catch { setNotice('Invalid profile. Choose a VoltViz tuning profile in JSON format.'); }
        }} />
      <Session key={revision} track={track} profile={profile} change={setProfile} saved={saved}
        importProfile={() => settings.current?.click()} />
    </main>
  </div>;
}

interface Props {
  track: Track;
  profile: Profile;
  change: (profile: Profile) => void;
  saved: boolean;
  importProfile: () => void;
}

interface TransportProps {
  track: Track;
  player: ReturnType<typeof usePlayer>;
  bpm?: number;
  step: (direction: number) => void;
}

function Transport({ track, player, bpm, step }: TransportProps) {
  const { audio } = track;
  const { time } = usePlayhead(player);
  const [unmuted, setUnmuted] = useState(0.75);
  return (
    <section className="transport panel" aria-label="Playback">
      <div className="song">
        <Cover />
        <div className="metadata">
          <div className="song-name"><h2 title={track.name}>{track.name}</h2>{track.demo && <span className="badge">DEMO</span>}</div>
          <div className="details">{audio.sampleRate / 1000} kHz <b>·</b> {audio.numberOfChannels === 1 ? 'Mono' : audio.numberOfChannels === 2 ? 'Stereo' : audio.numberOfChannels + ' channels'}</div>
        </div>
      </div>
      <div className="controls">
        <button onClick={() => step(-1)} aria-label="Previous kick" title="Previous kick"><SkipBack fill="currentColor" /></button>
        <button className="play" aria-label={player.playing ? 'Pause' : 'Play'} onClick={player.toggle}>{player.playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}</button>
        <button onClick={() => step(1)} aria-label="Next kick" title="Next kick"><SkipForward fill="currentColor" /></button>
        <div className="clock">{timecode(time, 2)} <span>/ {timecode(audio.duration, 0)}</span></div>
      </div>
      <div className="player-end">
        <div className="tempo" title="Median confident tempo"><Activity size={17} />{bpm || '—'} <small>BPM</small></div>
        <button aria-label={player.volume ? 'Mute' : 'Unmute'} onClick={() => {
          if (player.volume) setUnmuted(player.volume);
          player.adjust(player.volume ? 0 : unmuted);
        }}>{player.volume ? <Volume2 /> : <VolumeX />}</button>
        <input className="volume" type="range" min="0" max="1" step="0.01" value={player.volume} aria-label="Volume"
          onChange={e => player.adjust(e.target.valueAsNumber)} style={{ '--fill': player.volume * 100 + '%' } as CSSProperties} />
      </div>
      <input className="scrubber" type="range" aria-label="Seek track" aria-valuetext={timecode(time)}
        min="0" max={audio.duration} step="0.01" value={time} onChange={e => player.seek(e.target.valueAsNumber)}
        style={{ '--fill': time / audio.duration * 100 + '%' } as CSSProperties} />
    </section>
  );
}

function Session({ track, profile: tuned, change, saved, importProfile }: Props) {
  const { audio } = track;
  const player = usePlayer(audio);
  const [comparison, setComparison] = useState<Comparison>('Tuned');
  const profile = comparison === 'Original' ? defaults : tuned;
  const { current, progress, error } = useAnalysis(audio, profile);
  const [edits, setEdits] = useState<Edit[]>([]);
  const [selected, setSelected] = useState<Marker>();
  const events = useMemo(() => !current ? [] : comparison === 'Tuned' ? applyEdits(current.events, edits) : current.events,
    [current, comparison, edits]);
  const busy = !current;

  useEffect(() => { setComparison('Tuned'); setSelected(undefined); }, [tuned]);
  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (e.code !== 'Space' || e.repeat || e.target !== document.body) return;
      e.preventDefault();
      player.toggle();
    }
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, [player.toggle]);

  function select(e: Marker) {
    setSelected(e);
    player.seek(e.time);
  }
  function step(direction: number) {
    const now = player.position();
    const list = events.filter(e => e.type === 'kick');
    const targets = list.length ? list : events;
    const target = direction > 0 ? targets.find(e => e.time > now + 0.02) : targets.findLast(e => e.time < now - 0.02);
    if (target) select(target);
    else { setSelected(undefined); player.seek(direction > 0 ? audio.duration : 0); }
  }

  return <>
    <Transport track={track} player={player} bpm={current?.bpm} step={step} />
    <div className="workspace">
      <Timeline audio={audio} events={events} player={player} selected={selected} onSelect={select} comparison={comparison}
        progress={busy && !error ? progress : undefined}
        onCompare={v => { setSelected(undefined); setComparison(v); }} />
      <aside className="tuning panel">
        <div className="section-title"><h2><SlidersHorizontal size={18} /> Engine tuning</h2>
          <button className="reset" title="Restore default settings" onClick={() => change({ ...defaults })}><RotateCcw />Reset</button>
        </div>
        <div className="tuning-body">
          <label className="style-label" title={STYLE_PROFILES[profile.style].description}>Music style
            <span className="choose"><select value={profile.style} onChange={e => change({ ...profile, style: e.target.value as Profile['style'] })}>
              {STYLE_IDS.map(id => <option key={id} value={id}>{STYLE_PROFILES[id].label}</option>)}
            </select><ChevronDown size={16} /></span>
          </label>
          {knobs.map(({ key, label, lane, min, max, step }) => {
            const inactive = key === 'bassShare' && !profile.percussionGate;
            const v = profile[key];
            const display = key === 'kickGapMs' ? v + ' ms' : key === 'bassShare' || key === 'beatConfidence' ? Math.round(v * 100) + '%' : v.toFixed(2) + '×';
            return <label className="knob" key={key} style={{ '--tint': lanes[lane].color, '--fill': (v - min) / (max - min) * 100 + '%' } as CSSProperties}>
              <span>{label} <strong>{inactive ? 'Off' : display}</strong></span>
              <input aria-label={label} disabled={inactive} type="range" min={min} max={max} step={step} value={v} aria-valuetext={display}
                onChange={e => change({ ...profile, [key]: e.target.valueAsNumber })} />
            </label>;
          })}
          <label className="percussion-filter" title="Require drum attacks for kicks, snares and full-strength beats">
            <input type="checkbox" checked={profile.percussionGate}
              onChange={e => change({ ...profile, percussionGate: e.target.checked })} />
            Percussion filter
          </label>
          <div role="status" className="status">
            {error ? 'Analysis failed. Reload the track.' : busy ? <>Analyzing… {Math.round(progress * 100)}%</> :
              comparison === 'Original' ? 'Original · default settings' : <><Check size={15} />{saved ? 'Settings saved locally' : 'Settings for this session'}</>}
          </div>
          <div className="profiles">
            <button className="outline" onClick={importProfile}><ArrowDownToLine />Import</button>
            <button className="outline" onClick={() => download('voltviz-profile.json', 'application/json', JSON.stringify(profile, null, 2))}><Download />Export profile</button>
          </div>
        </div>
      </aside>
      <Markers events={events} selected={selected} select={select} position={player.position} duration={audio.duration} busy={busy} readOnly={comparison !== 'Tuned'}
        count={edits.length} edit={edit => {
          setEdits([...edits, edit]);
          if (edit.to) select(edit.to);
          else setSelected(undefined);
        }} undo={() => { setEdits(edits.slice(0, -1)); setSelected(undefined); }} />
    </div>
    <footer>DSP analysis · Files stay on this device. Export events as CSV to keep manual edits before changing tracks.</footer>
  </>;
}

createRoot(document.getElementById('root')!).render(<Studio />);
