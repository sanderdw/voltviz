// Generates the preview thumbnails shown in the visualizer picker.
//
//   npm run capture:previews            # all visualizers
//   npm run capture:previews -- bars    # only the given ids
//
// Requires no running server (spawns `vite` on PREVIEW_PORT, default 3100, if nothing answers there) and no real
// audio hardware: Chromium's fake-media flags feed a generated WAV into
// getUserMedia so every visualizer has a lively signal to react to.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { visualizers } from '../src/visualizers/registry.ts';
import { hasEmptyTop } from './lib/hasEmptyTop.ts';
import { hideAppUi } from './lib/hideAppUi.ts';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'images', 'previews');
// Own port with --strictPort so another local service on a common port is never captured.
const PORT = Number(process.env.PREVIEW_PORT ?? 3100);
const BASE_URL = process.env.PREVIEW_BASE_URL ?? `http://127.0.0.1:${PORT}`;
const WARMUP_MS = 3500;
/** Simulations that need longer to take shape (this browser renders in software, a few frames a second). */
const LONG_WARMUP_MS: Record<string, number> = { sheetmusic: 6500, fireworksshow: 6500, sungalizer: 7300, cybergridcanvas: 12_000, coderain: 8000, fluidsmoke: 12_000, murmuration: 9000, lamptheatre: 14_000, cymatics: 25000, inkmarbling: 14_000, nixieclock: 20_000 };

// Extra query params for visualizers that need tweaking to screenshot well.
// cybermatrix: its bloom pass saturates to white under headless software GL;
// minimal sensitivity keeps the capture recognizable.
const CAPTURE_PARAMS: Record<string, string> = {
  nixieclock: '&shot=slant&figure=clock&time=123456&look=midnight&scale=1.1',
  ferrofluid: '&shot=front&figure=crown&look=ink&scale=1.25',
  vumeter3d: '&shot=pair&look=amber&sensitivity=1.8&speed=0.15',
  splitflap: '&shot=left&figure=rings&look=neon',
  inkmarbling: '&shot=sheet&look=ebru',
  eventhorizon: '&shot=tilt&look=gargantua&scale=1.2',
  coderain: '&shot=aisle&sensitivity=1.6',
  smokerings: '&shot=stage&look=aurora&speed=0.65',
  faultcathedral: '&shot=side&drop=1&speed=0.55',
  eclipserings: '&shot=low&figure=orbit&look=gold',
  pendulumwave: '&shot=stage&figure=wave&look=dusk',
  prismbloom: '&shot=stage&figure=lotus&look=neon',
  arcloom: '&shot=stage&figure=braid&look=aurora',
  hextide: '&shot=stage&figure=ripple&look=lagoon',
  cybermatrix: '&sensitivity=0.01',
  blobtracker: '&scene=drift',
  caustics: '&shot=top&figure=flower&look=neon',
  cosmicparticles: '&scene=disk&shot=tilt&look=hubble',
  cybergridcanvas: '&look=traffic&shot=front',
  fluidsmoke: '&mode=tunnel&palette=ember&shot=wide',
  cymatics: '&plate=violin&shot=top&figure=14',
  daybreak: '&scene=burst&palette=dawn',
  murmuration: '&shot=wide&sky=rose&form=ribbon',
  lamptheatre: '&act=palace&shot=stage&cast=4',
  oscilloscope: '&mode=vector&shape=cube',
  pinmirrors: '&shot=stage&figure=ring&look=neon',
  pulsar: '&shot=pulsar&palette=mono',
  kintsugi: '&damage=0.3&glaze=celadon',
  teslacoil: '&shot=stage&gas=nitrogen',
};

function writeFakeAudioWav(path: string): void {
  const sampleRate = 44100;
  const seconds = 30;
  const total = sampleRate * seconds;
  const samples = new Int16Array(total);
  const bpm = 120;
  const beatLen = (60 / bpm) * sampleRate;
  // Mid-range arpeggio notes (A minor-ish) cycled per half beat
  const notes = [220, 261.63, 329.63, 440, 329.63, 261.63];
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const beatPos = (i % beatLen) / beatLen;
    // Decaying 55 Hz kick on every beat
    const kick = Math.sin(2 * Math.PI * 55 * beatPos * (60 / bpm)) * Math.exp(-beatPos * 10);
    // Arpeggio with a soft attack/decay envelope per half beat
    const noteIdx = Math.floor(i / (beatLen / 2)) % notes.length;
    const notePos = (i % (beatLen / 2)) / (beatLen / 2);
    const arp = Math.sin(2 * Math.PI * notes[noteIdx] * t) * Math.exp(-notePos * 4) * 0.4;
    // Hi-hat noise burst on off-beats
    const hatPos = ((i + beatLen / 2) % beatLen) / beatLen;
    const hat = (Math.random() * 2 - 1) * Math.exp(-hatPos * 30) * 0.25;
    const v = kick * 0.8 + arp + hat;
    samples[i] = Math.max(-1, Math.min(1, v)) * 0x5fff;
  }
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);          // fmt chunk size
  buf.writeUInt16LE(1, 20);           // PCM
  buf.writeUInt16LE(1, 22);           // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);           // block align
  buf.writeUInt16LE(16, 34);          // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  Buffer.from(samples.buffer).copy(buf, 44);
  writeFileSync(path, buf);
}

async function serverIsUp(): Promise<boolean> {
  try {
    await fetch(BASE_URL);
    return true;
  } catch {
    return false;
  }
}

async function ensureServer(): Promise<() => void> {
  if (await serverIsUp()) return () => {};
  const child: ChildProcess = spawn('npx', ['vite', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (await serverIsUp()) return () => child.kill();
  }
  child.kill();
  throw new Error(`Dev server did not become reachable at ${BASE_URL}`);
}

const only = process.argv.slice(2);
const unknown = only.filter(id => !visualizers.some(v => v.id === id));
if (unknown.length) {
  console.error(`Unknown visualizer id(s): ${unknown.join(', ')}`);
  process.exit(1);
}

const wavPath = join(tmpdir(), 'voltviz-fake-audio.wav');
writeFakeAudioWav(wavPath);
mkdirSync(OUT_DIR, { recursive: true });

const stopServer = await ensureServer();
const browser = await chromium.launch({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wavPath}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});

try {
  const page = await browser.newPage({ viewport: { width: 800, height: 450 } });

  /** Returns why the capture failed, or null when it succeeded. */
  const captureOnce = async (id: string): Promise<string | null> => {
    await page.goto(`${BASE_URL}/?viz=${id}${CAPTURE_PARAMS[id] ?? ''}`);
    await page.getByRole('button', { name: 'Microphone' }).click();
    await hideAppUi(page);
    await page.waitForTimeout(LONG_WARMUP_MS[id] ?? WARMUP_MS);
    // Guard against audio-capture flakes that bounce the app back to the landing page
    const heroVisible = await page.getByRole('heading', { name: 'Visualize Your Sound' })
      .isVisible().catch(() => false);
    if (heroVisible) return 'app fell back to the landing page';
    const jpeg = await page.screenshot({ type: 'jpeg', quality: 70 });
    if (await hasEmptyTop(page, jpeg)) return 'visualizer left a bar at the top';
    writeFileSync(join(OUT_DIR, `${id}.jpg`), jpeg);
    return null;
  };

  const failed: string[] = [];
  for (const { id } of visualizers) {
    if (only.length && !only.includes(id)) continue;
    const problem = await captureOnce(id) && await captureOnce(id);
    if (problem) {
      failed.push(id);
      console.error(`FAILED ${id} twice: ${problem}`);
    } else {
      console.log(`captured ${id}`);
    }
  }
  if (failed.length) {
    process.exitCode = 1;
    console.error(`\n${failed.length} capture(s) failed: ${failed.join(', ')}`);
  }
} finally {
  await browser.close();
  stopServer();
}
