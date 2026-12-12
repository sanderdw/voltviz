import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Pencil, Plus, Trash2, Undo2, X } from 'lucide-react';
import { download, kinds, lanes, timecode, type Edit, type Lane, type Marker } from './model';

interface Props {
  events: Marker[];
  selected?: Marker;
  select: (marker: Marker) => void;
  position: () => number;
  duration: number;
  edit: (change: Edit) => void;
  undo: () => void;
  count: number;
  busy: boolean;
  original: boolean;
}

const rows = 6;
export function Markers({ events, position, duration, edit, undo, count, selected, select, original, busy }: Props) {
  const disabled = original || busy;
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<Edit>({});
  const modal = useRef<HTMLDialogElement>(null);
  const filtered = useMemo(() => filter === 'all' ? events : events.filter(e => e.type === filter), [events, filter]);
  const pages = Math.ceil(filtered.length / rows);
  const current = Math.min(page, Math.max(0, pages - 1));
  useEffect(() => {
    if (!selected) return;
    if (filter !== 'all' && selected.type !== filter) {
      setFilter('all');
      setPage(Math.max(0, Math.floor(events.indexOf(selected) / rows)));
    } else setPage(Math.max(0, Math.floor(filtered.indexOf(selected) / rows)));
  }, [selected]);

  function open(marker?: Marker) {
    setDraft({ from: marker, to: marker ?? {
      time: position(), strength: 1, type: filter === 'all' ? 'kick' : filter as Lane,
    } });
  }
  useEffect(() => { if (draft.to) modal.current!.showModal(); }, [draft]);
  function csv() {
    const lines = events.map(e => [e.time.toFixed(6), e.type, e.strength.toFixed(5), e.manual ? 'manual' : 'engine'].join(','));
    download('voltviz-markers.csv', 'text/csv', ['seconds,type,strength,source', ...lines].join('\n'));
  }
  return <section className="markers panel" aria-label="Detection events">
    <div className="section-title">
      <h2>Events <span>{events.length}</span></h2>
      <select aria-label="Filter events" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }}>
        <option value="all">All types</option>
        {kinds.map(k => <option value={k} key={k}>{lanes[k].label}</option>)}
      </select>
      <div className="event-tools">
        <button disabled={!count || disabled} aria-label="Undo marker edit" title="Undo marker edit" onClick={undo}><Undo2 /></button>
        <button className="ghost" title="Export all events as CSV" disabled={!events.length || busy} onClick={csv}><Download /> CSV</button>
        <button className="outline" onClick={() => open()} disabled={disabled}><Plus /> Add event</button>
      </div>
    </div>
    <div className="table-scroll">
      <table>
        <thead><tr><th>Time</th><th>Detection</th><th>Strength</th><th>Source</th><th aria-label="Actions" /></tr></thead>
        <tbody>
          {filtered.slice(current * rows, (current + 1) * rows).map((e, i) =>
            <tr key={i} className={selected === e ? 'selected' : ''}>
              <td><button className="stamp" title="Jump to event" onClick={() => select(e)}>{timecode(e.time)}</button></td>
              <td><button className="event-type" onClick={() => select(e)}><i style={{ backgroundColor: lanes[e.type].color }} />{lanes[e.type].label}</button></td>
              <td className="strength">{e.strength.toFixed(2)}</td>
              <td>{e.manual ? 'Manual' : 'Engine'}</td>
              <td><div className="row-tools">
                <button disabled={disabled} title="Edit event" aria-label={'Edit ' + lanes[e.type].label + ' at ' + timecode(e.time)} onClick={() => open(e)}><Pencil /></button>
                <button disabled={disabled} title="Remove event" aria-label={'Remove ' + lanes[e.type].label + ' at ' + timecode(e.time)} onClick={() => edit({ from: e })}><Trash2 /></button>
              </div></td>
            </tr>)}
        </tbody>
      </table>
    </div>
    <div className="pages">
      {pages ? <span>Page {current + 1} of {pages}</span> : <span>No events in this view</span>}
      <button aria-label="Previous page" disabled={current === 0} onClick={() => setPage(current - 1)}><ChevronLeft /></button>
      <button aria-label="Next page" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight /></button>
    </div>
    <dialog onClose={() => setDraft({})} ref={modal} aria-labelledby="marker-title">
      {draft.to && <form onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const to = { type: data.get('type') as Lane, time: Number(data.get('time')), strength: Number(data.get('strength')), manual: true };
        edit({ from: draft.from, to });
        modal.current!.close();
      }}>
        <div className="section-title">
          <h2 id="marker-title">{draft.from ? 'Edit event' : 'Add event'}</h2>
          <button type="button" aria-label="Close" onClick={() => modal.current!.close()}><X /></button>
        </div>
        <label>Detection<select name="type" defaultValue={draft.to.type}>
          {kinds.map(k => <option key={k} value={k}>{lanes[k].label}</option>)}
        </select></label>
        <label>Time in seconds<input name="time" type="number" step="any" min={0} max={duration} required defaultValue={Math.min(duration, +draft.to.time.toFixed(6))} /></label>
        <label>Strength<input name="strength" type="number" min="0" required step="any" defaultValue={+draft.to.strength.toFixed(5)} /></label>
        <button className="primary" disabled={disabled}>Save event</button>
      </form>}
    </dialog>
  </section>;
}
