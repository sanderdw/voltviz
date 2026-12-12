/**
 * Builds the self-contained HTML evidence report docs/reports/audio-engine-report-<version>.html
 * (the version in package.json) from the committed evaluation data (docs/reports/data/*.json)
 * and assets. Reports of earlier versions stay next to it; the 0.23.0 report is
 * docs/reports/audio-engine-report.html.
 *
 *   npm run report
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { STYLE_PROFILES, type StyleId } from '../../src/audio/core/styles.ts';

type Json = Record<string, any>;
const DATA = 'docs/reports/data';
const load = (f: string): Json | null => (existsSync(`${DATA}/${f}`) ? JSON.parse(readFileSync(`${DATA}/${f}`, 'utf8')) : null);
function esc(s: unknown): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const f3 = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? '–' : x.toFixed(3));
const f2 = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? '–' : x.toFixed(2));
const f0 = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? '–' : x.toFixed(0));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const badge = (ok: boolean, yes = 'pass', no = 'fail') =>
  `<span class="badge ${ok ? 'good' : 'bad'}" role="img" aria-label="${ok ? yes : no}">${ok ? '✓' : '✕'} ${ok ? yes : no}</span>`;

const parity = load('neural-parity.json');
const liveAll = load('live-all.json');
const liveDeep = load('live-deep.json');
const beforeAfter = load('before-after.json');
const agc = load('agc.json');
const skillProof = load('skill-proof.json');
const genres = load('eval-genres.json');
const genres023 = load('eval-genres-v0.23.json');
// live checks on genre excerpts: docs/reports/data/live-genre-<excerpt>.json (scripts/eval/live.ts --excerpt --style)
const liveGenres: Json[] = existsSync(DATA) ? readdirSync(DATA).filter(f => /^live-genre-.*\.json$/.test(f)).sort().map(f => load(f)!).filter(Boolean) : [];
const version: string = JSON.parse(readFileSync('package.json', 'utf8')).version;
const OUT = `docs/reports/audio-engine-report-${version}.html`;
const PREVIOUS = [
  { version: '0.30.0', file: 'audio-engine-report-0.30.0.html', note: 'the Music style setting' },
  { version: '0.23.0', file: 'audio-engine-report.html', note: 'the rewrite, measured on the DJ mix' },
];
let commit = 'unknown';
try { commit = execSync('git rev-parse --short HEAD').toString().trim(); } catch { /* not a git checkout */ }

// ---------------------------------------------------------------------------------------
// SVG chart helpers (thin marks, hairline grid, hover tooltips via data-tip)
// ---------------------------------------------------------------------------------------
interface Series { name: string; cls: string; values: (number | null)[] }

function groupedBars(cats: string[], series: Series[], opts: { yMax: number; yTicks: number[]; height?: number; fmt?: (v: number) => string; title: string }): string {
  const W = 880, H = opts.height ?? 260, L = 44, R = 12, T = 12, B = 44;
  const pw = W - L - R, ph = H - T - B;
  const gw = pw / cats.length;
  const bw = Math.min(16, (gw - 10) / series.length - 2);
  const y = (v: number) => T + ph - (v / opts.yMax) * ph;
  const fmt = opts.fmt ?? f3;
  let s = `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(opts.title)}">`;
  for (const t of opts.yTicks) s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${t}</text>`;
  s += `<line class="axis" x1="${L}" x2="${W - R}" y1="${T + ph}" y2="${T + ph}"/>`;
  cats.forEach((c, i) => {
    const gx = L + i * gw + (gw - series.length * (bw + 2)) / 2;
    series.forEach((ser, k) => {
      const v = ser.values[i];
      if (v === null || Number.isNaN(v)) return;
      const x = gx + k * (bw + 2);
      const top = y(Math.max(0, v));
      const h = Math.max(1, T + ph - top);
      s += `<path class="mark ${ser.cls}" d="M${x},${T + ph} V${top + 3} q0,-3 3,-3 h${bw - 6} q3,0 3,3 V${T + ph} Z" data-tip="${esc(`${c} · ${ser.name}: ${fmt(v)}`)}"/>`;
      if (h < 2) s += '';
    });
    s += `<text class="tick" x="${L + i * gw + gw / 2}" y="${T + ph + 16}" text-anchor="middle">${esc(c)}</text>`;
  });
  s += '</svg>';
  return s + legend(series);
}

function legend(series: { name: string; cls: string }[]): string {
  return `<div class="legend">${series.map(s => `<span><i class="key ${s.cls}"></i>${esc(s.name)}</span>`).join('')}</div>`;
}

function lineChart(opts: { xs: number[][]; ys: number[][]; series: { name: string; cls: string; dots?: boolean }[]; xMin: number; xMax: number; yMin: number; yMax: number;
  yTicks: number[]; xTicks: number[]; xLabel: string; title: string; height?: number; fmtX?: (v: number) => string; fmtY?: (v: number) => string; zeroLine?: number }): string {
  const W = 880, H = opts.height ?? 240, L = 48, R = 12, T = 12, B = 36;
  const pw = W - L - R, ph = H - T - B;
  const x = (v: number) => L + ((v - opts.xMin) / (opts.xMax - opts.xMin)) * pw;
  const y = (v: number) => T + ph - ((v - opts.yMin) / (opts.yMax - opts.yMin)) * ph;
  const fx = opts.fmtX ?? ((v: number) => v.toFixed(1));
  const fy = opts.fmtY ?? ((v: number) => v.toFixed(2));
  let s = `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(opts.title)}">`;
  for (const t of opts.yTicks) s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${t}</text>`;
  for (const t of opts.xTicks) s += `<text class="tick" x="${x(t)}" y="${T + ph + 16}" text-anchor="middle">${fx(t)}</text>`;
  s += `<text class="tick" x="${L + pw / 2}" y="${H - 4}" text-anchor="middle">${esc(opts.xLabel)}</text>`;
  s += `<line class="axis" x1="${L}" x2="${W - R}" y1="${T + ph}" y2="${T + ph}"/>`;
  if (opts.zeroLine !== undefined) s += `<line class="axis" x1="${x(opts.zeroLine)}" x2="${x(opts.zeroLine)}" y1="${T}" y2="${T + ph}"/>`;
  opts.series.forEach((ser, k) => {
    const xs = opts.xs[k], ys = opts.ys[k];
    if (ser.dots) {
      xs.forEach((xv, i) => { if (Number.isFinite(ys[i])) s += `<circle class="dot ${ser.cls}" cx="${x(xv)}" cy="${y(ys[i])}" r="4"/>`; });
    } else {
      let d = '';
      xs.forEach((xv, i) => { if (Number.isFinite(ys[i])) d += `${d ? 'L' : 'M'}${x(xv).toFixed(1)},${y(Math.min(opts.yMax, Math.max(opts.yMin, ys[i]))).toFixed(1)}`; });
      s += `<path class="line ${ser.cls}" d="${d}"/>`;
    }
  });
  // hover bins: one invisible column per x of the first series carrying all values
  const xs0 = opts.xs[0];
  const step = xs0.length > 1 ? (x(xs0[1]) - x(xs0[0])) : pw;
  xs0.forEach((xv, i) => {
    const tip = `${fx(xv)} · ` + opts.series.map((ser, k) => {
      const j = opts.xs[k].findIndex(v => Math.abs(v - xv) < 1e-9);
      return `${ser.name}: ${j >= 0 && Number.isFinite(opts.ys[k][j]) ? fy(opts.ys[k][j]) : '–'}`;
    }).join(' · ');
    s += `<rect class="hit" x="${x(xv) - step / 2}" y="${T}" width="${Math.max(1, step)}" height="${ph}" data-tip="${esc(tip)}"/>`;
  });
  s += '</svg>';
  return s + (opts.series.length > 1 ? legend(opts.series) : '');
}

// ---------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------
// Genres (scripts/eval/genres.json; audio stays local, see the manifest)
const genreExcerpts: Json[] = genres?.excerpts ?? [];
const gRes = (set: Json | null, id: string, style: string, mode: string, sr = 44100) =>
  set?.excerpts.find((e: Json) => e.id === id)?.results.find((r: Json) => r.mode === mode && r.sampleRate === sr && r.style === style);
const g023 = (id: string, mode: string) => gRes(genres023, id, 'default', mode);
const gAuto = (id: string, mode: string) => gRes(genres, id, 'auto', mode);
const gStyle = (e: Json, mode: string) => gRes(genres, e.id, e.style || 'default', mode);
const pulseF = (r: Json | undefined) => r?.pulse?.fMeasure ?? null;
const gLabel = (e: Json) => `${e.id.replace(/^genre-/, '').replace(/-a$/, ' A').replace(/-b$/, ' B')}`;
const styleLabel = (id: string) => STYLE_PROFILES[id as StyleId]?.label ?? id ?? '–';
const meanOf = (xs: (number | null)[]) => mean(xs.filter((v): v is number => v !== null && Number.isFinite(v)));
const genreRole = (role: string) => genreExcerpts.filter(e => e.role === role);
const styleAiF = meanOf(genreExcerpts.map(e => pulseF(gStyle(e, 'hybrid'))));
const autoAiF = meanOf(genreExcerpts.map(e => pulseF(gAuto(e.id, 'hybrid'))));
const old023AiF = meanOf(genreExcerpts.map(e => pulseF(g023(e.id, 'hybrid'))));
const gates = genreExcerpts.map(e => Object.values<Json>(e.gatesByStyle?.matching?.hybrid ?? {})).filter(g => g.length);
const gatesPassed = gates.filter(g => g.every(v => v.pass)).length;

// Live QA (scripts/eval/live.ts): one excerpt, one segment per visualizer
const liveResults: Json[] = liveAll?.results ?? [];
const liveExcerpt = liveAll?.excerpt ? `the ${gLabel({ id: liveAll.excerpt })} excerpt` : 'a test excerpt';
const liveSeg = liveResults.find(r => r.segment);
const livePass = liveResults.filter(r => r.pass).length;
const liveFirstPass = liveResults.filter(r => (r.rerun ? r.rerun.firstRun?.pass : r.pass)).length;
const liveOffsets = liveResults.map(r => r.beat?.medianOffsetMs).filter((v: number) => Number.isFinite(v));
liveOffsets.sort((a, b) => a - b);
const mid = Math.floor(liveOffsets.length / 2);
const liveOffsetMedian = liveOffsets.length % 2 ? liveOffsets[mid] : (liveOffsets[mid - 1] + liveOffsets[mid]) / 2;

function tiles(): string {
  const t = (value: string, label: string, sub: string) => `<div class="tile"><div class="tile-value">${value}</div><div class="tile-label">${label}</div><div class="tile-sub">${sub}</div></div>`;
  return `<div class="tiles">
    ${t(f3(styleAiF), 'Pulse F-measure, matching style', `AI on · ${genreExcerpts.length} genre excerpts · ${gates.length ? `gates passed on ${gatesPassed}/${gates.length} scored` : 'gates unavailable'}`)}
    ${t(f3(autoAiF), 'Pulse F-measure, Auto', 'AI on · available Auto scores')}
    ${t(f3(old023AiF), '0.23 engine', 'AI on · available baseline scores')}
    ${t(liveResults.length ? `${livePass}/${liveResults.length}` : '–', 'Visualizers pass live QA', liveResults.length ? `${esc(liveExcerpt)} · first run ${liveFirstPass}/${liveResults.length}` : 'unavailable')}
    ${t(Number.isFinite(liveOffsetMedian) ? `${f0(liveOffsetMedian)} ms` : '–', 'Live beat timing', 'median of per-renderer offsets')}
  </div>`;
}

function architecture(): string {
  return `<svg viewBox="0 0 880 330" class="diagram" role="img" aria-label="Architecture: sources feed one AudioEngine; the analysis runs in an AudioWorklet with an optional neural worker; visualizers receive one AudioFrame per animation frame from the VisualizerHost.">
  <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrowhead"/></marker></defs>
  <g class="box"><rect x="10" y="20" width="150" height="120" rx="8"/><text x="85" y="42" class="bt">Sources</text>
    <text x="85" y="64">Microphone</text><text x="85" y="82">System audio</text><text x="85" y="100">Sendspin</text><text x="85" y="118" class="muted">?testAudio (dev)</text></g>
  <g class="box engine"><rect x="200" y="10" width="420" height="190" rx="8"/><text x="410" y="32" class="bt">AudioEngine · one AudioContext</text></g>
  <g class="box"><rect x="215" y="45" width="190" height="140" rx="6"/><text x="310" y="65" class="bt">AudioWorklet</text>
    <text x="310" y="86">onset functions</text><text x="310" y="104">tempo (ACF + prior)</text><text x="310" y="122">beat grid + heard hits</text><text x="310" y="140">onsets · loudness</text><text x="310" y="158">log-mel frames</text><text x="310" y="176" class="muted">ScriptProcessor fallback</text></g>
  <g class="box"><rect x="425" y="45" width="180" height="60" rx="6"/><text x="515" y="68" class="bt">Neural Worker</text><text x="515" y="88">beat_this small0 (ONNX)</text></g>
  <g class="box"><rect x="425" y="120" width="180" height="65" rx="6"/><text x="515" y="142" class="bt">Display path</text><text x="515" y="160">Auto Gain → analyser pool</text><text x="515" y="176" class="muted">(fftSize, smoothing)</text></g>
  <g class="box"><rect x="660" y="20" width="210" height="160" rx="8"/><text x="765" y="42" class="bt">VisualizerHost</text>
    <text x="765" y="64">one rAF loop</text><text x="765" y="82">resize · DPR · errors</text><text x="765" y="100">AudioFrame per frame</text><text x="765" y="118">beat · onsets · bands</text><text x="765" y="136">spectrum · waveform</text><text x="765" y="160" class="muted">dev probe (QA)</text></g>
  <g class="box"><rect x="660" y="220" width="210" height="95" rx="8"/><text x="765" y="242" class="bt">Renderer modules</text><text x="765" y="264">frame(audio, settings)</text><text x="765" y="282">resize · dispose</text><text x="765" y="300" class="muted">+ optional React overlay</text></g>
  <g class="box"><rect x="200" y="235" width="420" height="80" rx="8"/><text x="410" y="257" class="bt">React shell</text><text x="410" y="279">Header · Settings (Music style, Auto Gain, AI) · Sendspin bar</text><text x="410" y="297">picker · shuffle · crossfade stage · URL state</text></g>
  <path class="flow" d="M160,80 H213" marker-end="url(#arr)"/>
  <path class="flow" d="M405,75 H423" marker-end="url(#arr)"/><path class="flow" d="M425,95 H407" marker-end="url(#arr)"/>
  <path class="flow" d="M620,110 H658" marker-end="url(#arr)"/>
  <path class="flow" d="M765,180 V218" marker-end="url(#arr)"/>
  <path class="flow" d="M620,275 H658" marker-end="url(#arr)"/>
</svg>`;
}


function offsetHistogram(): string {
  const counts: number[] = [];
  let lo = -70, width = 5;
  for (const e of genreExcerpts) {
    const hist = gStyle(e, 'hybrid')?.pulse?.offsetHistogram;
    if (!hist) continue;
    lo = hist.lo; width = hist.width;
    hist.counts.forEach((c: number, i: number) => { counts[i] = (counts[i] ?? 0) + c; });
  }
  if (!counts.length) return '<p class="muted">Offset histogram not available.</p>';
  const cats = counts.map((_, i) => `${lo + i * width}`);
  const max = Math.max(...counts);
  const top = Math.max(10, Math.ceil(max / 10) * 10);
  return groupedBars(cats.map(c => (Number(c) % 20 === 0 ? c : '')), [{ name: 'Beats', cls: 's1', values: counts }],
    { yMax: top, yTicks: [0, top / 2, top], height: 200, fmt: v => `${v} beats`, title: 'Distribution of beat offsets (ms) relative to the reference' })
    .replace(/<div class="legend">.*<\/div>$/, '');
}

function neuralSection(): string {
  const runs = genreExcerpts.map(e => gStyle(e, 'hybrid')).filter((r): r is Json => !!r?.neural);
  if (!runs.length) return '<p class="muted">AI beat tracking evaluation unavailable.</p>';
  // Archived runs store counts by kind. The current evaluator records individual decisions.
  const dec: Record<string, number> = {};
  let totalMs = 0, windows = 0;
  for (const { neural } of runs) {
    if (Array.isArray(neural.decisions)) {
      for (const { kind } of neural.decisions) dec[kind] = (dec[kind] ?? 0) + 1;
    } else {
      for (const [kind, count] of Object.entries(neural.decisions ?? {})) {
        if (typeof count === 'number') dec[kind] = (dec[kind] ?? 0) + count;
      }
    }
    if (neural.runs > 0 && Number.isFinite(neural.avgMs)) {
      totalMs += neural.avgMs * neural.runs;
      windows += neural.runs;
    }
  }
  const ms = windows ? totalMs / windows : NaN;
  return `<p>Across ${runs.length} hybrid runs the model recorded ${dec.confirm ?? 0} confirmations,
    ${dec.shift ?? 0} phase shifts, ${dec.retime ?? 0} tempo changes and ${dec.none ?? 0} abstentions.
    Mean reported inference time per window was ${f0(ms)} ms.</p>`;
}

function genreChart(mode: string, title: string): string {
  return groupedBars(genreExcerpts.map(gLabel), [
    { name: '0.23 engine', cls: 's3', values: genreExcerpts.map(e => pulseF(g023(e.id, mode))) },
    { name: 'Auto', cls: 's2', values: genreExcerpts.map(e => pulseF(gAuto(e.id, mode))) },
    { name: 'The matching Music style', cls: 's1', values: genreExcerpts.map(e => pulseF(gStyle(e, mode))) },
  ], { yMax: 1, yTicks: [0, 0.2, 0.4, 0.6, 0.8, 1], title });
}

function genreTable(): string {
  const rows = genreExcerpts.map(e => {
    const g = e.gatesByStyle?.matching?.hybrid ?? {};
    const fails = Object.entries(g).filter(([, v]: [string, any]) => !v.pass).map(([k]) => k);
    const lv = (r: Json | undefined) => r?.levelChanges ? Math.max(r.levelChanges.tempo, r.levelChanges.pulse) : null;
    return `<tr><td>${esc(gLabel(e))}</td><td>${esc(e.role)}</td><td>${esc(styleLabel(e.style))}</td><td class="num">${e.expectedPulseBpm ?? 'either'}</td>
      <td class="num">${f3(pulseF(g023(e.id, 'dsp')))}</td><td class="num">${f3(pulseF(g023(e.id, 'hybrid')))}</td>
      <td class="num">${f3(pulseF(gAuto(e.id, 'dsp')))}</td><td class="num">${f3(pulseF(gAuto(e.id, 'hybrid')))}</td>
      <td class="num">${f3(pulseF(gStyle(e, 'dsp')))}</td><td class="num strong">${f3(pulseF(gStyle(e, 'hybrid')))}</td>
      <td class="num">${f3(gStyle(e, 'hybrid')?.trackingAmlt)}</td><td class="num">${lv(g023(e.id, 'hybrid')) ?? '–'} → ${lv(gStyle(e, 'hybrid')) ?? '–'}</td>
      <td>${Object.keys(g).length ? badge(!fails.length) : '–'}${fails.length ? ` <span class="muted small">${esc(fails.join(', '))}</span>` : ''}</td></tr>`;
  }).join('');
  return `<div class="scroll"><table><thead><tr><th>Excerpt</th><th>Role</th><th>Music style</th><th class="num">Pulse BPM</th>
    <th class="num">0.23 DSP</th><th class="num">0.23 AI</th><th class="num">Auto DSP</th><th class="num">Auto AI</th><th class="num">Style DSP</th><th class="num">Style AI</th>
    <th class="num">Style AI AMLt</th><th class="num">Level changes (0.23 → style, AI)</th><th>Gates (style, AI)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function liveGenreTable(): string {
  if (!liveGenres.length) return '<p class="muted">No excerpt results available.</p>';
  const rows = liveGenres.flatMap(run => (run.results ?? []).map((r: Json) => `<tr><td>${esc(gLabel({ id: run.excerpt }))}</td><td>${esc(styleLabel(run.style))}</td><td>${esc(r.id)}</td>
    <td>${badge(!!r.pass)}</td><td>${esc(r.why ?? (r.error ? 'error' : ''))}</td><td class="num">${f2(r.beat?.fMeasure)}</td><td class="num">${f0(r.beat?.medianOffsetMs)}</td>
    <td class="num">${f0(r.fpsClean)}</td><td class="num">${r.errors?.length ?? '–'}</td></tr>`)).join('');
  return `<div class="scroll"><table class="compact"><thead><tr><th>Excerpt</th><th>Music style</th><th>Visualizer</th><th>Result</th><th>Because</th>
    <th class="num">Fired-beat F</th><th class="num">Offset ms</th><th class="num">FPS</th><th class="num">Errors</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted">Each row records the named excerpt and style. The fired-beat score uses the expected pulse.</p>`;
}

function liveTable(): string {
  if (!liveResults.length) return '<p class="muted">Live evaluation unavailable.</p>';
  const lockCell = (l: Json) => (l ? `${f2(l.ratio)}${l.p < 0.05 ? '*' : ''}` : '–');
  const rows = liveResults.map(r => `<tr><td>${esc(r.id)}</td><td>${r.beatDriven ? 'beat' : 'continuous'}</td><td>${badge(!!r.pass)}</td><td>${esc(r.why ?? (r.error ? 'error' : ''))}${r.rerun ? `<br><span class="muted small">${r.rerun.seconds} s re-run · first ${r.rerun.firstRun?.seconds ?? 20} s: ${r.rerun.firstRun?.pass ? 'pass' : 'fail'}</span>` : ''}</td>
    <td class="num">${lockCell(r.lockMotion)}</td><td class="num">${lockCell(r.lockLum)}</td>
    <td class="num">${f2(r.coupling?.r)}${r.coupling?.p < 0.05 ? '*' : ''}</td><td>${esc(r.coupling?.which ?? '')}</td>
    <td class="num">${f2(r.beat?.fMeasure)}</td><td class="num">${f0(r.fpsClean)}</td><td class="num">${r.errors?.length ?? '–'}</td></tr>`).join('');
  return `<div class="scroll"><table class="compact"><thead><tr><th>Visualizer</th><th>Kind</th><th>Result</th><th>Because</th>
    <th class="num">Beat lock (motion) ×</th><th class="num">Beat lock (lum) ×</th><th class="num">Audio r</th><th>Strongest pair</th><th class="num">Fired-beat F</th><th class="num">FPS</th><th class="num">Errors</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted">Beat lock compares motion or luminance with 200 jittered grids. A ratio of 1× indicates chance-level locking. Audio r is the strongest of eight correlations in 250 ms bins. Asterisks mark p &lt; 0.05. Beat-driven scenes require significant lock ≥ 1.3×. Continuous scenes require significant lock ≥ 1.1× or significant absolute correlation ≥ 0.25. All scenes must render, move and run without errors.</p>
    <p class="muted">Fired-beat F uses ±70 ms. FPS excludes frame readback. Renderer · ${esc(liveResults.find(r => r.renderer)?.renderer ?? 'unknown')}</p>`;
}

function sourceTable(): string {
  const sources: [string, Json | null][] = [
    ['eval-genres.json', genres], ['eval-genres-v0.23.json', genres023], ['neural-parity.json', parity],
    ['live-all.json', liveAll], ['live-deep.json', liveDeep], ['before-after.json', beforeAfter],
    ['agc.json', agc], ['skill-proof.json', skillProof],
    ...liveGenres.map((run): [string, Json] => [`Browser · ${run.excerpt}`, run]),
  ];
  const rows = sources.map(([label, run]) => `<tr><td>${esc(label)}</td><td>${run ? esc(run.generated ?? 'Undated') : 'Unavailable'}</td></tr>`);
  return `<table><thead><tr><th>Input</th><th>Recorded date</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function roleTable(): string {
  const groups = [...new Set(genreExcerpts.map(e => e.role))].map(role => [role ?? 'Unspecified', genreRole(role)] as const);
  const rows = [...groups, ['All excerpts', genreExcerpts] as const].map(([label, group]) => {
    const scores = ['dsp', 'hybrid'].flatMap(mode => [
      meanOf(group.map(e => pulseF(g023(e.id, mode)))),
      meanOf(group.map(e => pulseF(gAuto(e.id, mode)))),
      meanOf(group.map(e => pulseF(gStyle(e, mode)))),
    ]);
    return `<tr><td>${esc(label)}</td>${scores.map(v => `<td class="num">${f3(v)}</td>`).join('')}</tr>`;
  });
  return `<div class="scroll"><table><thead><tr><th>Role</th><th>0.23 DSP</th><th>Auto DSP</th><th>Style DSP</th>
    <th>0.23 AI</th><th>Auto AI</th><th>Style AI</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function deepSection(): string {
  const res: Json[] = liveDeep?.results ?? [];
  if (!res.length) return '<p class="muted">Deep evaluation unavailable.</p>';
  const ids = [...new Set(res.map(r => r.id))];
  const segs = [...new Set(res.map(r => r.segment))];
  const clsFor = (seg: string) => ['s1', 's2', 's3'][segs.indexOf(seg)] ?? 's1';
  return `<div class="legend">${segs.map(s => `<span><i class="key ${clsFor(s)}"></i>${esc(s)}</span>`).join('')}</div><div class="multiples">${ids.map(id => {
    const rs = res.filter(r => r.id === id && r.lockMotion);
    if (!rs.length) return '';
    const n = rs[0].lockMotion.profile.length;
    const xs = Array.from({ length: n }, (_, i) => (i + 0.5) / n);
    const norm = (p: number[]) => { const m = p.filter(Number.isFinite).reduce((a, b) => a + b, 0) / p.length; return p.map(v => v / m); };
    const ys = rs.map(r => norm(r.lockMotion.profile));
    const all = ys.flat().filter(Number.isFinite);
    const yMax = Math.max(1.2, Math.ceil(Math.max(...all) * 10) / 10);
    const yMin = Math.min(0.8, Math.floor(Math.min(...all) * 10) / 10);
    const chart = lineChart({ xs: rs.map(() => xs), ys, series: rs.map(r => ({ name: r.segment, cls: clsFor(r.segment) })),
      xMin: 0, xMax: 1, yMin, yMax, yTicks: [yMin, 1, yMax], xTicks: [0, 0.25, 0.5, 0.75, 1], xLabel: 'position within the beat (0 = beat)', title: `${id}: frame motion across the beat`, height: 170,
      fmtX: v => v.toFixed(2), fmtY: v => `×${v.toFixed(2)}` }).replace(/<div class="legend">.*<\/div>$/, '');
    const shots = rs.find(r => r.shots?.length)?.shots ?? [];
    const beat = shots.find((s: Json) => s.kind === 'beat'), off = shots.find((s: Json) => s.kind === 'offbeat');
    const stats = rs.map(r => `${esc(r.segment)}: beat lock ×${f2(r.lock)} · fired-beat F ${f2(r.beat?.fMeasure)} · ${f0(r.fpsClean)} fps`).join('<br>');
    return `<figure class="multiple"><figcaption><b>${esc(id)}</b> ${badge(rs.every(r => r.pass), 'pass', 'fail')}</figcaption>${chart}
      ${beat && off ? `<div class="pair"><div><img class="thumb" alt="${esc(id)} on the beat" src="${beat.dataUrl}"><span>on the beat</span></div><div><img class="thumb" alt="${esc(id)} half-way between beats" src="${off.dataUrl}"><span>half-way between beats</span></div></div>` : ''}
      <p class="muted small">${stats}</p></figure>`;
  }).join('')}</div>`;
}

function dumbbell(ids: string[], before: (number | null)[], after: (number | null)[], title: string): string {
  const rowH = 22, L = 150, R = 20, T = 20, W = 880;
  const H = T + ids.length * rowH + 30;
  const vals = [...before, ...after].filter((v): v is number => v !== null && Number.isFinite(v));
  const lo = 0.9, hi = Math.max(1.5, Math.ceil(Math.max(...vals) * 10) / 10);
  const x = (v: number) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  let s = `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(title)}">`;
  for (let t = 1; t <= hi + 1e-9; t += 0.25) s += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="${T - 6}" y2="${H - 26}"/><text class="tick" x="${x(t)}" y="${H - 10}" text-anchor="middle">×${t.toFixed(2)}</text>`;
  ids.forEach((id, i) => {
    const y = T + i * rowH + rowH / 2;
    const b = before[i], a = after[i];
    s += `<text class="tick" x="${L - 10}" y="${y + 4}" text-anchor="end">${esc(id)}</text>`;
    if (b !== null && a !== null) s += `<line class="axis" x1="${x(b)}" x2="${x(a)}" y1="${y}" y2="${y}"/>`;
    if (b !== null) s += `<circle class="dot s3" cx="${x(b)}" cy="${y}" r="5" data-tip="${esc(`${id} · before: ×${f2(b)}`)}"/>`;
    if (a !== null) s += `<circle class="dot s1" cx="${x(a)}" cy="${y}" r="5" data-tip="${esc(`${id} · after: ×${f2(a)}`)}"/>`;
  });
  return s + '</svg>' + legend([{ name: 'Before', cls: 's3' }, { name: 'After', cls: 's1' }]);
}

function beforeAfterSection(): string {
  const res: Json[] = beforeAfter?.results ?? [];
  if (!res.length) return '<p class="muted">Before/after comparison unavailable.</p>';
  const slices = [...new Set(res.map(r => r.slice))];
  return slices.map(sl => {
    const rs = res.filter(r => r.slice === sl);
    const ids = [...new Set(rs.map(r => r.id))];
    const get = (id: string, app: string) => rs.find(r => r.id === id && r.app === app);
    const chart = dumbbell(ids, ids.map(id => get(id, 'before')?.peak ?? null), ids.map(id => get(id, 'after')?.peak ?? null), `Beat-aligned visual response, ${sl}`);
    const cell = (r: Json | undefined) => (r ? `×${f2(r.peak)} @ ${r.lagMs} ms` : '–');
    const rows = ids.map(id => { const b = get(id, 'before'), a = get(id, 'after');
      return `<tr><td>${esc(id)}</td><td class="num">${cell(b)}</td><td class="num">${cell(a)}</td><td class="num">${f2(b?.coupling?.lum)} / ${f2(a?.coupling?.lum)}</td><td class="num">${f0(b?.fps)} / ${f0(a?.fps)}</td></tr>`; }).join('');
    return `<h4>${esc(sl)}</h4>${chart}<details><summary>Table</summary><div class="scroll"><table><thead><tr><th>Visualizer</th><th class="num">Before: peak @ lag</th><th class="num">After: peak @ lag</th><th class="num">r(lum, level) before / after</th><th class="num">FPS before / after</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
  }).join('');
}

function agcSection(): string {
  if (!agc) return '<p class="muted">Auto Gain comparison unavailable.</p>';
  const rows = agc.results.map((r: Json) => `<tr><td>${esc(r.label)}</td><td class="num">${f3(r.meanLevel)}</td><td class="num">${f3(r.meanBass)}</td><td class="num">${f3(r.meanLum)}</td><td class="num">${f2(r.gainDb)}</td></tr>`).join('');
  return `<table><thead><tr><th>Condition</th><th class="num">Mean level (rms)</th><th class="num">Mean bass band</th><th class="num">Bars luminance</th><th class="num">Auto Gain (dB)</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const css = `
:root{color-scheme:dark;--surface:#111827;--page:#000;--ink:#fff;--ink2:#d1d5db;--muted:#9ca3af;--grid:#1f2937;--axis:#374151;--ring:rgba(255,255,255,.10);
--s1:#a855f7;--s2:#fb923c;--s3:#6b7280;--good:#4ade80;--bad:#f87171;--code:#1f2937}
*{box-sizing:border-box}body{margin:0;color:var(--ink);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
background:radial-gradient(900px 520px at 12% -8%,rgba(147,51,234,.28),transparent 70%) no-repeat,radial-gradient(800px 480px at 96% 2%,rgba(37,99,235,.2),transparent 70%) no-repeat,var(--page)}
main{max-width:980px;margin:0 auto;padding:40px 16px 80px}.wordmark{margin:0 0 12px;font-size:14px;font-weight:300;letter-spacing:.2em;text-transform:uppercase;color:var(--ink)}.wordmark span{font-weight:700;color:#4ade80}
h1{font-size:32px;font-weight:300;line-height:1.2;margin:0 0 4px}h2{font-size:21px;font-weight:400;margin:48px 0 8px;padding-top:8px;border-top:1px solid var(--grid)}h3{font-size:17px;font-weight:500;margin:28px 0 6px}h4{font-size:15px;font-weight:500;margin:22px 0 4px}
p{margin:8px 0;color:var(--ink2)}b,strong{color:var(--ink)}.muted{color:var(--muted)}.small{font-size:12.5px}code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono","Courier New",monospace;background:var(--code);padding:1px 6px;border-radius:6px;font-size:12.5px}
.card{background:var(--surface);border:1px solid var(--ring);border-radius:16px;padding:16px;margin:12px 0}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:18px 0}.tile{background:var(--surface);border:1px solid var(--ring);border-radius:16px;padding:14px}
.tile-value{font-size:30px;font-weight:300;letter-spacing:-.5px}.tile-label{font-weight:600;font-size:13.5px;margin-top:2px}.tile-sub{font-size:12px;color:var(--muted)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13.5px;margin:8px 0}th,td{padding:6px 8px;border-bottom:1px solid var(--grid);text-align:left;vertical-align:top}th{color:var(--ink2);font-weight:600;white-space:nowrap}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}td.strong{font-weight:650}table.compact td,table.compact th{padding:4px 6px;font-size:12.5px}
.badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap;border:1px solid currentColor}.badge.good{color:var(--good)}.badge.bad{color:var(--bad)}
.chart,.diagram{width:100%;height:auto;display:block}.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}.tick,.chart text{fill:var(--muted);font-size:11px}
.mark{stroke:var(--surface);stroke-width:2}.mark.s1{fill:var(--s1)}.mark.s2{fill:var(--s2)}.mark.s3{fill:var(--s3)}.mark:hover{opacity:.8}
.line{fill:none;stroke-width:2;stroke-linejoin:round}.line.s1{stroke:var(--s1)}.line.s2{stroke:var(--s2)}.line.s3{stroke:var(--s3)}
.dot{stroke:var(--surface);stroke-width:2}.dot.s1{fill:var(--s1)}.dot.s2{fill:var(--s2)}.dot.s3{fill:var(--s3)}.hit{fill:transparent}.hit:hover{fill:var(--grid);opacity:.35}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:var(--ink2);margin:6px 0 2px}.key{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}.key.s1{background:var(--s1)}.key.s2{background:var(--s2)}.key.s3{background:var(--s3)}
.diagram .box rect{fill:var(--surface);stroke:var(--axis)}.diagram .engine rect{fill:none;stroke-dasharray:none}.diagram text{fill:var(--ink2);font-size:12px;text-anchor:middle}.diagram .bt{fill:var(--ink);font-weight:650;font-size:13px}.diagram .muted{fill:var(--muted)}.diagram .flow{stroke:var(--s1);stroke-width:2;fill:none}.diagram .arrowhead{fill:var(--s1)}
.multiples{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}.multiple{margin:0;background:var(--surface);border:1px solid var(--ring);border-radius:16px;padding:10px}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:6px}.pair span{display:block;font-size:11.5px;color:var(--muted);text-align:center}.thumb{width:100%;border-radius:6px;display:block;background:#000}
details summary{cursor:pointer;color:var(--ink2);font-size:13px;margin:6px 0}#tip{position:fixed;pointer-events:none;background:var(--surface);color:var(--ink);border:1px solid var(--ring);border-radius:6px;padding:4px 8px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.15);display:none;z-index:10;max-width:320px}
ul{color:var(--ink2);padding-left:20px}li{margin:4px 0}
@media (max-width:640px){.tile-value{font-size:24px}}`;

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>VoltViz · Audio evaluation reference · ${esc(version)}</title><style>${css}</style></head><body>
<main>
<p class="wordmark">VoltViz<span> / Reference</span></p>
<h1>Audio evaluation results</h1>
<p>Rendered ${new Date().toISOString()} with VoltViz ${esc(version)} at <code>${esc(commit)}</code>. This version identifies the report builder. Measurements can come from older builds. See <a href="#sources">input dates</a> before comparing results.</p>
<nav aria-label="Report sections"><a href="#pulse">Pulse</a> · <a href="#timing">Timing</a> · <a href="#live">Visual response</a> · <a href="#sources">Sources and limits</a></nav>
<p class="muted">A dash indicates missing data. Means include only recorded scores. Different columns can cover different excerpts.</p>
${tiles()}

<h2 id="pulse">Pulse accuracy at 44.1 kHz</h2>
${genreExcerpts.length ? `<p>${genreExcerpts.length} recorded excerpts. F-measure combines precision and recall within ±70 ms of the chosen pulse. AMLt measures continuity and allows alternative metrical levels. Gate results use the matching style with AI enabled.</p>
<div class="card"><h3>AI Beat Tracking enabled</h3>${genreChart('hybrid', 'Pulse F-measure with AI')}
<h3>DSP only</h3>${genreChart('dsp', 'Pulse F-measure with DSP')}</div>
<h3>Mean pulse F by evaluation role</h3>
<p>Two halves of a song share the same recording. A weak check can reveal a problem within a song but cannot establish performance on independent music.</p>
${roleTable()}
<details open><summary>Scores and acceptance checks by excerpt</summary>${genreTable()}</details>` : '<p>Offline scores unavailable.</p>'}

<h2 id="timing">Timing and model decisions</h2>
<p>Signed offsets compare matched pulse timestamps with reference beats for the matching style with AI enabled at 44.1 kHz. A negative value means early. The distribution excludes unmatched events and display latency.</p>
<div class="card">${offsetHistogram()}</div>
${neuralSection()}
${parity ? `<p>Separate Python parity check · mean absolute log-mel difference ${f3(parity.melMeanAbsDiff)} at mean level ${f2(parity.melMeanAbsRef)}. Generated peaks matched ${f0(parity.peaksMatchedWithin1Frame)} of ${f0(parity.pythonPeaks)} reference peaks within one 20 ms frame.</p>` : ''}

<h2 id="live">Visual response</h2>
<h3>Renderer checks</h3>
${liveResults.length ? `<p>Input · ${esc(liveExcerpt)}${liveSeg ? ` · ${esc(liveSeg.segment)}` : ''}. The score compares frames that received a beat with the reference. Frame rate affects delivery.</p>` : ''}
${liveTable()}
<h3>Browser checks by excerpt</h3>
${liveGenreTable()}
<h3>Motion through the beat cycle</h3>
${liveDeep?.results?.length ? '<p>Each curve shows motion relative to its mean. Phase zero marks a reference beat and 0.5 marks the midpoint to the next beat.</p>' : ''}
${deepSection()}
<h3>Comparison between builds</h3>
${beforeAfter?.results?.length ? '<p>Read the peak response together with its lag. Microphone capture can shift the time origin across runs.</p>' : ''}
${beforeAfterSection()}
<h3>Auto Gain</h3>
${agcSection()}
${skillProof?.steps?.length ? `<h3>Scaffold fixture</h3><p><code>${esc(skillProof.command)}</code></p>
<ul>${skillProof.steps.map((s: Json) => `<li>${esc(s.step)} · ${badge(s.ok)}</li>`).join('')}</ul>` : ''}

<h2 id="sources">Sources and limits</h2>
<p>These are saved inputs. Rendering this page performs no analysis. Compare scores only after checking the material, expected pulse, scoring rules and date of each input.</p>
${sourceTable()}
<details><summary>Current signal path</summary>${architecture()}</details>
<p><a href="../reference/evaluation.md">Metric definitions</a> · <a href="../how-to/evaluate-music.md">Run an evaluation</a> · <a href="../explanation/signal-path.md">Signal path</a></p>
<p>Historical studies · ${PREVIOUS.map(p => `<a href="${p.file}">${p.version}</a> (${esc(p.note)})`).join(' · ')}</p>
</main>
<div id="tip" role="tooltip"></div>
<script>
const tip=document.getElementById('tip');
document.addEventListener('mouseover',e=>{const t=e.target.closest&&e.target.closest('[data-tip]');if(!t){tip.style.display='none';return;}tip.textContent=t.getAttribute('data-tip');tip.style.display='block';});
document.addEventListener('mousemove',e=>{if(tip.style.display==='block'){tip.style.left=Math.min(innerWidth-330,e.clientX+12)+'px';tip.style.top=(e.clientY+14)+'px';}});
</script>
</body></html>`;

writeFileSync(OUT, html);
console.log(`wrote ${OUT} (${(html.length / 1024).toFixed(0)} KB)`);
