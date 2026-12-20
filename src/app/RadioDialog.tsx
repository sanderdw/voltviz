import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ListMusic, Pencil, Radio, X } from 'lucide-react';
import { readStations, stationUrl, type Station } from '../audio/sources/radio';
import type { SkinDefinition } from '../skins';
import ModalDialog from './ModalDialog';

const key = 'voltviz.stations.v1';
function load(): Station[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    return saved.map((s: Station) => ({ url: stationUrl(s.url), name: String(s.name) }));
  } catch { return []; }
}

export default function RadioDialog({ skin, onClose, onPlay }: {
  skin: SkinDefinition; onClose(): void; onPlay(station: Station): void;
}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [stations, setStations] = useState<Station[]>([]);
  const [saved, setSaved] = useState(load);
  const [save, setSave] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<Station | null>(null);
  const [loading, setLoading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function remember(list: Station[]) {
    try { localStorage.setItem(key, JSON.stringify(list)); setSaved(list); setError(''); }
    catch { setError('This browser blocked storage. Station changes could not be saved.'); return false; }
    return true;
  }
  function play(station: Station) {
    const previous = saved.find(s => s.url === station.url);
    const selected = { ...station, name: (save && name.trim()) || previous?.name || station.name };
    if (save && !remember([selected, ...saved.filter(s => s.url !== station.url)])) return;
    onPlay(selected);
  }
  // The user can change consent, edit the name or remove a station during a fetch.
  const latestPlay = useRef(play);
  useLayoutEffect(() => { latestPlay.current = play; });

  async function open(input: File | string) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setLoading(true);
    setError('');
    try {
      const list = await readStations(input, controller.signal);
      if (controller.signal.aborted) return;
      if (list.length === 1) latestPlay.current(list[0]);
      else setStations(list);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error && !(e instanceof TypeError)
        ? e.message : 'Cannot read this playlist. Try a local playlist or a direct stream URL.');
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }

  return <ModalDialog skin={skin} panelClassName={skin.dialog} labelledBy="radio-heading" onClose={onClose}>
    <div className={skin.dialogHeader}>
      <h3 id="radio-heading" className={skin.dialogTitle}>Internet radio</h3>
      <button className={skin.dialogClose} onClick={onClose} aria-label="Close"><X size={18}/></button>
    </div>
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); void open(url); }}>
      <label className={skin.dialogText} htmlFor="radio-url">Stream or playlist URL</label>
      <input id="radio-url" className={skin.dialogInput} value={url} onChange={e => setUrl(e.target.value)}
        placeholder="https://…" type="url" required autoFocus/>
      <label className={`flex items-center gap-2 ${skin.dialogText}`}>
        <input type="checkbox" checked={save} onChange={e => setSave(e.target.checked)}/>Save station URL on this device
      </label>
      {save && <div className="space-y-1">
        <label className={skin.dialogText} htmlFor="radio-name">Station name (optional)</label>
        <input id="radio-name" className={skin.dialogInput} value={name} onChange={e => setName(e.target.value)}
          placeholder="Use station title or host" maxLength={100}/>
      </div>}
      <button className={`w-full ${skin.dialogButtonPrimary}`} disabled={!url.trim() || loading}>
        {loading ? 'Opening…' : 'Play station'}
      </button>
      <input ref={picker} hidden type="file" aria-label="Radio playlist" accept=".m3u,.m3u8,.pls" onChange={e => {
        const file = e.target.files?.[0];
        if (file) void open(file);
        e.target.value = '';
      }}/>
      <button type="button" className={`flex w-full items-center gap-2 justify-center ${skin.dialogButtonSecondary}`}
        onClick={() => picker.current?.click()}><ListMusic size={17}/>Open M3U or PLS playlist</button>
    </form>
    {error && <p role="alert" className={skin.dialogText}>{error}</p>}
    {([['Playlist', stations], ['Saved stations', saved]] as const).map(([title, list]) => list.length > 0 &&
      <div key={title}>
        <h4 className={skin.dialogText}>{title}</h4>
        <div className="max-h-44 overflow-y-auto">{list.map((s, i) => list === saved && editing?.url === s.url ?
          <form key={i} className="flex items-center gap-2 py-1" onSubmit={e => {
            e.preventDefault();
            const name = editing.name.trim();
            if (name && remember(saved.map(item => item === s ? { ...s, name } : item))) setEditing(null);
          }}>
            <input autoFocus aria-label="New station name" className={`min-w-0 ${skin.dialogInput}`} maxLength={100}
              value={editing.name} onChange={e => setEditing({ ...s, name: e.target.value })}/>
            <button className={skin.dialogClose} disabled={!editing.name.trim()} aria-label="Save name"><Check size={16}/></button>
            <button type="button" className={skin.dialogClose} aria-label="Cancel rename" onClick={() => setEditing(null)}><X size={16}/></button>
          </form> :
          <div className="flex items-center gap-2" key={i}>
            <button onClick={() => list === saved ? onPlay(s) : play(s)} className="flex flex-1 items-center gap-2 min-w-0 cursor-pointer py-3 text-sm">
              <Radio size={16}/><span className="truncate">{s.name}</span>
            </button>
            {list === saved && <button className={skin.dialogClose} aria-label={`Rename ${s.name}`}
              onClick={() => setEditing(s)}><Pencil size={16}/></button>}
            {list === saved && <button className={skin.dialogClose} aria-label={`Remove ${s.name}`}
              onClick={() => remember(saved.filter(item => item !== s))}><X size={16}/></button>}
          </div>)}</div>
      </div>)}
  </ModalDialog>;
}
