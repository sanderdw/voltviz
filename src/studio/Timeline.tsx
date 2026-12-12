import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { AudioLines, EyeOff, Maximize, Minus, Plus, Repeat2, ScanLine } from 'lucide-react';
import { envelope } from './audio';
import { kinds, lanePulse, lanes, markerLevel, timecode, type Comparison, type Lane, type Marker } from './model';
import { usePlayhead, type usePlayer, type Region } from './usePlayer';

type Player = ReturnType<typeof usePlayer>;
interface Props {
  audio: AudioBuffer;
  events: Marker[];
  player: Player;
  selected?: Marker;
  onSelect: (marker: Marker) => void;
  comparison: Comparison;
  progress?: number;
  onCompare: (comparison: Comparison) => void;
}

interface WaveProps {
  audio: AudioBuffer;
  start: number;
  span: number;
  overlay?: Marker[];
}
const Wave = memo(function Wave({ audio, start, span, overlay }: WaveProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const peaks = useMemo(() => envelope(audio), [audio]);
  useEffect(() => {
    const canvas = ref.current!;
    const paint = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      const scale = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext('2d')!;
      ctx.scale(scale, scale);
      const color = ctx.createLinearGradient(0, 0, 0, h);
      color.addColorStop(0, '#58e6c6');
      color.addColorStop(0.5, '#a3f6e1');
      color.addColorStop(1, '#2eb7a0');
      ctx.fillStyle = color;
      const { levels, rate, max } = peaks;
      const step = span * rate / w;
      const amp = (v: number) => Math.pow(Math.abs(v) / max, 0.78) * h * 0.48;
      for (let x = 0; x < w; x++) {
        const a = Math.floor(start * rate + x * step);
        const b = Math.min(levels.length / 2, Math.ceil(start * rate + (x + 1) * step));
        let lo = 0, hi = 0;
        for (let i = a; i < b; i++) {
          lo = Math.min(lo, levels[2 * i]);
          hi = Math.max(hi, levels[2 * i + 1]);
        }
        ctx.fillRect(x, h / 2 - amp(hi), 1, Math.max(1, amp(hi) + amp(lo)));
      }
      if (!overlay?.length) return;
      ctx.fillStyle = lanes[overlay[0].type].color;
      // At song-level zoom, merge dense flags into a strip along the top.
      // On shorter passages extend each marker through the waveform.
      let previous = -Infinity;
      for (const point of overlay) {
        if (point.time < start) continue;
        if (point.time > start + span) break;
        const x = Math.round((point.time - start) * w / span);
        if (x === previous) continue;
        ctx.globalAlpha = 0.95;
        ctx.fillRect(x - 1, 0, 3, 6);
        if (x - previous >= 6) {
          ctx.globalAlpha = 0.38;
          ctx.fillRect(x, 6, 1, h - 6);
        }
        previous = x;
      }
    };
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    paint();
    return () => observer.disconnect();
  }, [peaks, start, span, overlay]);
  return <canvas aria-hidden="true" ref={ref} />;
});

interface StripProps {
  type: Lane;
  points: Marker[];
  start: number;
  span: number;
  selected?: Marker;
  onSelect: Props['onSelect'];
  seek: Player['seek'];
}

// Bound the number of DOM nodes even when viewing a full-length dance mix.
const Strip = memo(function Strip({ type, points, start, span, selected, onSelect, seek }: StripProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const visible = useMemo(() => points.filter(p => p.time >= start && p.time <= start + span), [points, start, span]);
  useEffect(() => {
    const el = ref.current!;
    function draw() {
      const w = el.clientWidth, h = el.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
      const ctx = el.getContext('2d')!;
      ctx.scale(dpr, dpr);
      for (const p of visible) {
        const x = Math.round((p.time - start) / span * w);
        const level = markerLevel(p);
        const size = 8 + Math.round((h - 19) * level);
        ctx.fillStyle = lanes[type].color;
        ctx.globalAlpha = 0.5 + level * level * 0.5;
        ctx.fillRect(x - 1.5, (h - size) / 2, 3, size);
        ctx.globalAlpha = 1;
        if (p.manual) ctx.fillRect(x - 3, 2, 6, 3);
        if (p === selected) {
          ctx.strokeStyle = '#fff';
          ctx.strokeRect(x - 4.5, 3.5, 9, h - 7);
        }
      }
    }
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    draw();
    return () => observer.disconnect();
  }, [visible, selected, span, start, type]);
  function nearest(el: HTMLCanvasElement, clientX: number) {
    const rect = el.getBoundingClientRect();
    const t = start + (clientX - rect.left) / rect.width * span;
    let best: Marker | undefined;
    let distance = 9 * span / rect.width;
    for (const p of visible) {
      if (Math.abs(t - p.time) < distance) {
        distance = Math.abs(t - p.time);
        best = p;
      }
    }
    return { best, t };
  }
  return <canvas ref={ref} aria-hidden="true"
    onPointerMove={e => {
      const { best } = nearest(e.currentTarget, e.clientX);
      e.currentTarget.title = best ? lanes[type].label + ' · ' + timecode(best.time) + ' · ' + best.strength.toFixed(2) : '';
      e.currentTarget.style.cursor = best ? 'pointer' : 'crosshair';
    }}
    onClick={e => {
      const { best, t } = nearest(e.currentTarget, e.clientX);
      if (best) onSelect(best);
      else seek(t);
    }} />;
});

export function Timeline({ audio, events, player, selected, onSelect, comparison, onCompare, progress }: Props) {
  const { duration } = audio;
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(0);
  const [hidden, setHidden] = useState<Lane[]>([]);
  const [overlay, setOverlay] = useState<Lane | ''>('kick');
  const [drag, setDrag] = useState<Region | null>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const span = duration / zoom;
  const start = Math.max(0, Math.min(offset, duration - span));
  const split = useMemo(() => kinds.map(type => events.filter(e => e.type === type)), [events]);
  const pos = (t: number) => (t - start) / span * 100;
  const { time, from } = usePlayhead(player);
  const pulses = split.map((points, i) => player.playing && progress === undefined && !hidden.includes(kinds[i])
    ? lanePulse(points, time, from) : undefined);
  const x = pos(time);
  const maxZoom = Math.max(1, duration / Math.min(1, duration));
  function magnify(total: number) {
    const value = Math.max(1, Math.min(total, maxZoom));
    setZoom(value);
    setOffset(Math.max(0, Math.min(time - duration / value / 2, duration - duration / value)));
  }
  useEffect(() => {
    if (zoom > 1 && (x < 0 || x >= 100)) {
      setOffset(Math.max(0, Math.min(time - span * 0.1, duration - span)));
    }
  }, [time]);

  function timeAt(e: PointerEvent) {
    const rect = gutter.current!.getBoundingClientRect();
    return start + Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * span;
  }
  const region = drag ?? player.loop;
  const bar = region && [Math.min(...region), Math.max(...region)];
  return <section className="timeline panel" aria-label="Detection timeline" aria-busy={progress !== undefined}>
    <div className="section-title">
      <h2>Detection timeline</h2>
      <div className="switch" aria-label="Compare detection settings">
        <button aria-pressed={comparison === 'Original'} title="Current defaults" onClick={() => onCompare('Original')}>Original</button>
        <button aria-pressed={comparison === 'Tuned'} title="Your settings and edits" onClick={() => onCompare('Tuned')}>Tuned</button>
      </div>
      <div className="zoom">
        <button title="Zoom out" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => magnify(zoom / 2)}><Minus /></button>
        <span>{Number(zoom.toFixed(1))}×</span>
        <button title="Zoom in" aria-label="Zoom in" disabled={zoom >= maxZoom} onClick={() => magnify(zoom * 2)}><Plus /></button>
        <button title="Fit track" aria-label="Fit track" onClick={() => magnify(1)}><Maximize /></button>
      </div>
    </div>
    {progress !== undefined && <div className="analyzing">Analyzing audio… {Math.round(progress * 100)}%</div>}
    <div className="timeline-body">
      <div className="labels">
        <div className="wave-label">
          <AudioLines size={22} />Waveform
          <select aria-label="Waveform overlay" value={overlay} style={{ color: overlay ? lanes[overlay].color : undefined }}
            onChange={e => setOverlay(e.target.value as Lane | '')}>
            <option value="">Off</option>
            {kinds.map(k => <option key={k} value={k}>{lanes[k].label}</option>)}
          </select>
        </div>
        {kinds.map((kind, i) => {
          const pulse = pulses[i];
          const visible = !hidden.includes(kind);
          const { label, color } = lanes[kind];
          return <button key={kind} aria-pressed={visible} data-active={!!pulse}
            style={{ '--lane-color': color, '--glow': pulse?.glow ?? 0 } as CSSProperties}
            title={(visible ? 'Hide ' : 'Show ') + label}
            onClick={() => setHidden(visible ? [...hidden, kind] : hidden.filter(k => k !== kind))}>
            {visible ? <i aria-hidden="true" /> : <EyeOff size={12} />}
            {label} <small>{split[i].length}</small>
            {pulse && <span className="hit-meter" aria-hidden="true"
              style={{ '--peak': Math.max(1, Math.round(markerLevel(pulse.marker) * 12)) } as CSSProperties} />}
          </button>;
        })}
      </div>
      <div className="plot" ref={gutter}>
        <div className="ruler">{Array.from({ length: 9 }, (_, i) =>
          <span key={i} style={{ left: i * 12.5 + '%' }}>{timecode(start + i * span / 8, span < 8 ? 2 : span < 24 ? 1 : 0)}</span>)}</div>
        {bar && <div className="region" style={{ left: pos(bar[0]) + '%', width: (bar[1] - bar[0]) * 100 / span + '%' }} />}
        <div className="wave" title="Click to seek or drag to loop a passage"
          onPointerDown={e => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const t = timeAt(e);
            setDrag([t, t]);
          }}
          onPointerMove={e => { if (drag) setDrag([drag[0], timeAt(e)]); }}
          onPointerCancel={() => setDrag(null)}
          onPointerUp={e => {
            if (!drag) return;
            const t = timeAt(e), a = Math.min(drag[0], t), b = Math.max(drag[0], t);
            if (b - a > Math.max(0.05, span * 0.006)) player.repeat([a, b]);
            else player.seek(t);
            setDrag(null);
          }}>
          <Wave audio={audio} start={start} span={span} overlay={overlay ? split[kinds.indexOf(overlay)] : undefined} />
        </div>
        {kinds.map((type, i) => <div key={type} className="strip">
          {!hidden.includes(type) && <Strip type={type} points={split[i]} start={start} span={span}
            selected={selected} onSelect={onSelect} seek={player.seek} />}
        </div>)}
        {x >= 0 && x <= 100 && <div className="playhead" aria-hidden="true" style={{ left: x + '%' }}>
          {pulses.map((pulse, i) => pulse && <span key={kinds[i]} className="hit-light"
            style={{ '--row': i, '--glow': pulse.glow, '--lane-color': lanes[kinds[i]].color } as CSSProperties} />)}
        </div>}
      </div>
    </div>
    {zoom > 1 && <input className="pan" type="range" min={0} max={duration - span} step="any"
      aria-label="Pan timeline" value={start} onChange={e => setOffset(e.target.valueAsNumber)} />}
    <div className="timeline-foot">
      {selected ? <span className="inspection">
        <i style={{ backgroundColor: lanes[selected.type].color }} />
        {lanes[selected.type].label} · {timecode(selected.time)} · Strength {selected.strength.toFixed(2)}
      </span> : <><ScanLine size={15} /> <span>Click to seek · Drag waveform to loop</span></>}
      <button className={player.loop ? 'loop-on' : ''} aria-pressed={!!player.loop}
        onClick={() => player.repeat(player.loop ? null : [start, start + span])}>
        <Repeat2 size={15} /> {player.loop ? timecode(player.loop[0], 1) + ' – ' + timecode(player.loop[1], 1) : 'Loop view'}
      </button>
    </div>
  </section>;
}
