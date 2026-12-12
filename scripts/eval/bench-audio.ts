/**
 * Benchmark CPU cost, per-callback tail latency, message counts, and event emission latency
 * of the shared AnalysisCore host across comparable workloads.
 *   node scripts/eval/bench-audio.ts
 */
import { performance } from 'node:perf_hooks';
import { AnalysisCore } from '../../src/audio/host/analysisCore.ts';
import { FALLBACK_BUFFER_SIZE } from '../../src/audio/host/scriptProcessorHost.ts';
import { synth } from '../../tests/unit/synth.ts';

function cpuMs(): number {
  const u = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (u.user + u.system) / 1000;
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function median(xs: number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  return s[s.length >> 1];
}

function makeWorkload(rate: number, seconds: number, kind: 'dense' | 'silence' | 'strum') {
  if (kind === 'silence') return { samples: new Float32Array(rate * seconds), beats: [] as number[] };
  if (kind === 'strum') return synth([{ seconds, bpm: 84, gain: 0.1, strum: true }], rate, 1);
  return synth([{ seconds, bpm: 128, kick: true, rollingBass: true, hats: 'offbeat', clap: true }], rate, 1);
}

interface BenchRow {
  name: string;
  cpuMsPerSec: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  p999Us: number;
  maxUs: number;
  over500Us: number;
  messages: number;
  events: number;
}

function benchCore(
  name: string,
  rate: number,
  blockSize: number,
  neural: boolean,
  kind: 'dense' | 'silence' | 'strum',
  history = true,
  runs = 7,
): BenchRow {
  const seconds = 24;
  const { samples } = makeWorkload(rate, seconds, kind);
  const blocks: [Float32Array, Float32Array][] = [];
  for (let i = 0; i < samples.length; i += blockSize) {
    const s = samples.subarray(i, Math.min(samples.length, i + blockSize));
    blocks.push([s, s]);
  }

  const runOnce = () => {
    let messages = 0;
    let events = 0;
    const blockUs: number[] = new Array(blocks.length);
    const core = new AnalysisCore(
      rate,
      m => {
        if (m.type === 'analysis') {
          messages++;
          events += m.events.length;
        }
      },
      neural,
      'auto',
      history,
    );
    const c0 = cpuMs();
    for (let b = 0; b < blocks.length; b++) {
      const ch = blocks[b];
      const t = (b * blockSize) / rate;
      const bt0 = performance.now();
      core.process(ch, ch[0].length, t);
      blockUs[b] = (performance.now() - bt0) * 1000;
    }
    return { cpu: (cpuMs() - c0) / seconds, blockUs, messages, events };
  };

  // Keep scheduler noise from a single last run out of the reported tail.
  runOnce();
  runOnce();
  const results = Array.from({ length: runs }, () => {
    const result = runOnce();
    result.blockUs.sort((a, b) => a - b);
    return result;
  });
  const latency = (q: number) => median(results.map(r => quantile(r.blockUs, q)));
  const last = results[runs - 1];
  return {
    name,
    cpuMsPerSec: median(results.map(r => r.cpu)),
    p50Us: latency(0.5),
    p95Us: latency(0.95),
    p99Us: latency(0.99),
    p999Us: latency(0.999),
    maxUs: Math.max(...results.map(r => r.blockUs.at(-1)!)),
    over500Us: median(results.map(r => r.blockUs.filter(x => x > 500).length)),
    messages: last.messages,
    events: last.events,
  };
}

function measureLatency(rate: number, blockSize: number) {
  const { samples, beats } = synth([{ seconds: 24, bpm: 128, kick: true, rollingBass: true, hats: 'offbeat', clap: true }], rate, 1);
  const delivered: { type: string; eventTime: number; emitAudioTime: number }[] = [];
  let currentAudioTime = 0;
  const core = new AnalysisCore(
    rate,
    m => {
      if (m.type !== 'analysis') return;
      for (const e of m.events) delivered.push({ type: e.type, eventTime: e.time, emitAudioTime: currentAudioTime });
    },
    false,
  );
  for (let i = 0; i < samples.length; i += blockSize) {
    const s = samples.subarray(i, Math.min(samples.length, i + blockSize));
    currentAudioTime = (i + s.length) / rate;
    core.process([s, s], s.length, i / rate);
  }
  console.log(`\nEmission latency (${rate} Hz, block=${blockSize}, ${(1000 * blockSize / rate).toFixed(2)} ms/block):`);
  for (const type of ['kick', 'snare', 'hat', 'hit', 'beat']) {
    const evs = delivered.filter(d => d.type === type && d.eventTime >= 6);
    if (!evs.length) continue;
    const emitDelaysMs = evs.map(e => (e.emitAudioTime - e.eventTime) * 1000).toSorted((a, b) => a - b);
    let trueStr = '';
    if (type === 'kick' || type === 'hit') {
      const trueMs: number[] = [];
      for (const e of evs) {
        // Match using calibrated onset time, then measure from that beat to delivery.
        let nearest = beats[0];
        for (const b of beats) {
          if (Math.abs(e.eventTime - b) < Math.abs(e.eventTime - nearest)) nearest = b;
        }
        if (Math.abs(e.eventTime - nearest) < 0.05) trueMs.push((e.emitAudioTime - nearest) * 1000);
      }
      trueMs.sort((a, b) => a - b);
      trueStr = ` | true->emit p50=${quantile(trueMs, 0.5).toFixed(2)}ms p95=${quantile(trueMs, 0.95).toFixed(2)}ms max=${trueMs[trueMs.length - 1]?.toFixed(2)}ms`;
    }
    console.log(
      `  ${type.padEnd(6)} n=${String(evs.length).padEnd(4)} eventTime->emit p50=${quantile(emitDelaysMs, 0.5).toFixed(2)}ms p95=${quantile(emitDelaysMs, 0.95).toFixed(2)}ms max=${emitDelaysMs[emitDelaysMs.length - 1].toFixed(2)}ms${trueStr}`,
    );
  }
}

console.log('Median of 7 runs after 2 warmups, max across runs. AI includes feature extraction only.');
const rows: BenchRow[] = [
  benchCore('DSP only 48k/128 dense', 48000, 128, false, 'dense', true),
  benchCore('DSP only 44.1k/128 dense', 44100, 128, false, 'dense', true),
  benchCore('DSP+AI   48k/128 dense', 48000, 128, true, 'dense', true),
  benchCore('DSP+AI   44.1k/128 dense', 44100, 128, true, 'dense', true),
  benchCore('DSP only 48k/128 silence', 48000, 128, false, 'silence', true),
  benchCore('DSP+AI   48k/128 silence', 48000, 128, true, 'silence', true),
  benchCore('DSP only 48k/128 dense (no hist)', 48000, 128, false, 'dense', false),
  benchCore('DSP only 48k/128 silent (no hist)', 48000, 128, false, 'silence', false),
  benchCore('DSP only 48k/512 fallback', 48000, FALLBACK_BUFFER_SIZE, false, 'dense', false),
  benchCore('DSP only 48k/1024 legacy blk', 48000, 1024, false, 'dense', true),
  benchCore('DSP only 48k/128 strum', 48000, 128, false, 'strum', true),
];

console.log(
  'Workload'.padEnd(35) +
  'CPU ms/s'.padStart(9) +
  'p50 µs'.padStart(8) +
  'p95 µs'.padStart(8) +
  'p99 µs'.padStart(8) +
  'p99.9 µs'.padStart(9) +
  'max µs'.padStart(8) +
  ' >500µs'.padStart(8) +
  ' msgs'.padStart(6) +
  ' evts'.padStart(6),
);
for (const r of rows) {
  console.log(
    r.name.padEnd(35) +
    r.cpuMsPerSec.toFixed(2).padStart(9) +
    r.p50Us.toFixed(1).padStart(8) +
    r.p95Us.toFixed(1).padStart(8) +
    r.p99Us.toFixed(1).padStart(8) +
    r.p999Us.toFixed(1).padStart(9) +
    r.maxUs.toFixed(1).padStart(8) +
    String(r.over500Us).padStart(8) +
    String(r.messages).padStart(6) +
    String(r.events).padStart(6),
  );
}

measureLatency(48000, 128);
measureLatency(44100, 128);
measureLatency(48000, FALLBACK_BUFFER_SIZE);
measureLatency(48000, 1024);
