import { beatHit, beatStrength, ema } from '../lib/audio';
import { mountCanvas2D } from '../lib/canvas2d';
import type { VisualizerFactory } from '../runtime/types';

// Each staff carries five registers. Low notes are amber, voices mint,
// and the upper harmonics blue, as on the original two staves.
const frequencies = [35, 75, 135, 235, 380, 600, 960, 1550, 2600, 5200, 14000];
const hues = [19, 151, 215];
const laneX = [-1, -0.78, -0.56, -0.34, -0.12, 0.12, 0.34, 0.56, 0.78, 1];
type Note = { lane: number; ink: number; born: number; weight: number; tied: boolean };

// Cache the soft ink around each notehead. Per-note shadowBlur is very
// expensive when a sustained chord fills both staves.
function notehead(hue: number) {
  const sprite = document.createElement('canvas');
  sprite.width = sprite.height = 192;
  const ctx = sprite.getContext('2d')!;
  ctx.translate(96, 96);
  const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 96);
  glow.addColorStop(0, `hsla(${hue},100%,65%,0.9)`);
  glow.addColorStop(0.28, `hsla(${hue},100%,55%,0.48)`);
  glow.addColorStop(1, `hsla(${hue},100%,55%,0)`);
  ctx.fillStyle = glow;
  ctx.fillRect(-96, -96, 192, 192);
  ctx.fillStyle = `hsl(${hue},100%,62%)`;
  ctx.beginPath();
  ctx.ellipse(0, 0, 31, 19, -0.35, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.ellipse(-1, -1, 21, 12, -0.35, 0, Math.PI * 2);
  ctx.fill();
  return sprite;
}

const SheetMusic: VisualizerFactory = ({ container }) => {
  const c = mountCanvas2D(container, { hiDpi: true, alpha: false });
  const { ctx } = c;
  const notes: Note[] = [];
  const energy = new Float32Array(10);
  const last = new Float64Array(10).fill(-1);
  let sprites: HTMLCanvasElement[] = [];
  let shift = -1;
  let scroll = 0, cooldown = 0, pulse = 0, level = 0;
  let background: CanvasGradient;

  return {
    resize(w, h, dpr) {
      c.resize(w, h, dpr);
      background = ctx.createLinearGradient(0, 0, 0, h);
      background.addColorStop(0, '#050508');
      background.addColorStop(0.42, '#10111c');
      background.addColorStop(1, '#22212d');
    },
    frame({ audio, settings: s, dt }) {
      const w = c.cssWidth, h = c.cssHeight;
      if (shift !== s.hueShift) {
        shift = s.hueShift;
        sprites = hues.map(hue => notehead(hue + shift));
      }
      const hit = beatHit(audio);
      const accent = Math.min(1, beatStrength(audio) * s.sensitivity);
      pulse = Math.max(pulse * Math.exp(-dt * 8), accent);
      level = ema(level, Math.min(1, audio.level.rms * 3 * s.sensitivity), 0.22, dt);
      scroll += dt * s.speed / 3.5;
      cooldown -= dt;
      while (notes.length && scroll - notes[0].born > 1.06) notes.shift();

      const data = audio.spectrum({ fftSize: 2048, smoothing: 0.75 });
      const bin = (hz: number) => Math.round(hz * 2048 / audio.sampleRate);
      for (let lane = 0; lane < 10; lane++) {
        const end = Math.min(data.length, bin(frequencies[lane + 1]));
        let peak = 0;
        for (let j = bin(frequencies[lane]); j < end; j++) peak = Math.max(peak, data[j]);
        energy[lane] = Math.min(1, peak * s.sensitivity / 255);
      }

      // Each voice picks the strongest active register. Briefly favour new
      // notes over repeated ones, and leave actual rests between phrases.
      const voice = (start: number, end: number, ink: number) => {
        let best = -1, score = 0.22;
        for (let i = start; i < end; i++) {
          const gap = scroll - last[i];
          if (gap < 0.038) continue;
          const strength = energy[i] * Math.min(1, 0.68 + gap * 1.8);
          if (strength > score) { best = i; score = strength; }
        }
        if (best < 0) return;
        notes.push({ lane: best, born: scroll, ink, weight: Math.max(energy[best], accent),
          tied: scroll - last[best] < 0.24 });
        last[best] = scroll;
      };
      if (!audio.silent && (hit || cooldown <= 0)) {
        const { kick, snare, hat } = audio.onsets;
        if (hit || kick.hit || snare.hit || hat.hit || cooldown < -0.15) {
          if (hit || kick.hit || cooldown < -0.15) voice(0, 3, 0);
          voice(3, 7, 1);
          if (hat.hit || snare.hit || hit || cooldown < -0.15) voice(7, 10, 2);
          cooldown = 0.09;
        }
      }

      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, w, h);
      const x = (lane: number, k: number) => w * (0.5 + laneX[lane] * 0.47 * k);
      const y = (k: number) => h * (0.06 + 0.89 * k);
      const perspective = (age: number) => 1 / (4.8 - age * 3.8);
      const far = perspective(0);
      const path = new Path2D();
      for (let i = 0; i < 10; i++) {
        path.moveTo(x(i, far), y(far));
        path.lineTo(x(i, 1), y(1));
      }
      ctx.lineWidth = Math.max(1, w / 950);
      ctx.strokeStyle = `rgba(194,210,255,${0.17 + level * 0.19 + pulse * 0.36})`;
      ctx.stroke(path);
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 10; i++) {
        const hue = hues[i < 3 ? 0 : i < 7 ? 1 : 2] + shift;
        ctx.strokeStyle = `hsla(${hue},95%,58%,${energy[i] ** 3 * (0.18 + pulse * 0.5)})`;
        ctx.lineWidth = (2 + 5 * pulse) * s.scale;
        ctx.beginPath();
        ctx.moveTo(x(i, far), y(far));
        ctx.lineTo(x(i, 1), y(1));
        ctx.stroke();
      }
      for (let i = 0; i < 12; i++) {
        const k = perspective((i + (scroll * 12) % 1) / 12);
        ctx.strokeStyle = `rgba(195,204,245,${i % 3 === 0 ? 0.23 : 0.09})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const lane of [0, 5]) {
          ctx.moveTo(x(lane, k), y(k));
          ctx.lineTo(x(lane + 4, k), y(k));
        }
        ctx.stroke();
      }
      const next = new Array<Note | undefined>(10);
      const unit = Math.min(w * 0.024, h * 0.047) * Math.sqrt(s.scale);
      for (let i = notes.length - 1; i >= 0; i--) {
        const n = notes[i];
        const k = perspective(scroll - n.born);
        const px = x(n.lane, k), py = y(k);
        const r = unit * k * (0.7 + 0.3 * n.weight + 0.19 * pulse);
        const other = next[n.lane];
        ctx.strokeStyle = `hsl(${hues[n.ink] + shift},100%,70%)`;
        ctx.lineWidth = Math.max(1, 0.13 * r);
        ctx.lineCap = 'round';
        ctx.beginPath();
        if (other?.tied) {
          const k2 = perspective(scroll - other.born);
          const tx = x(n.lane, k2), ty = y(k2);
          ctx.moveTo(tx, ty);
          ctx.quadraticCurveTo((tx + px) / 2, ty - Math.min(unit * 3, (py - ty) * 1.4), px, py);
        }
        next[n.lane] = n;
        // The stems point inward on the outer lanes.
        const side = n.lane < 5 ? 1 : -1;
        const stem = px + side * r * 0.9;
        ctx.moveTo(stem, py);
        ctx.lineTo(stem, py - r * 3.1);
        if (n.ink === 2) ctx.quadraticCurveTo(stem + side * r, py - r * 2.9, stem + side * r * 0.8, py - r * 1.9);
        ctx.stroke();
        ctx.drawImage(sprites[n.ink], px - 3 * r, py - 2.3 * r, 6 * r, 4.6 * r);
      }
    },
    dispose() { c.canvas.remove(); },
  };
};

export default SheetMusic;
