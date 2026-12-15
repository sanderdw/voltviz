import { beatHit, beatStrength, ema } from '../lib/audio';
import type { VisualizerFactory } from '../runtime/types';

type Rect = { x: number; y: number; w: number; h: number };

const MONO = '"IBM Plex Mono", "JetBrains Mono", "Courier New", monospace';
const FREQ_MIN = 20;
const FREQ_MAX = 20000;
const WATERFALL_LEN = 28;
const WATERFALL_POINTS = 64;
const SPECTRO_CELLS = 96;

// Slider ranges from the global settings panel, used to position the fake hardware knobs
const normSensitivity = (v: number) => Math.min(1, Math.max(0, (v - 0.1) / 2.9));
const normSpeed = (v: number) => Math.min(1, Math.max(0, (v - 0.1) / 2.9));
const normScale = (v: number) => Math.min(1, Math.max(0, (v - 0.5) / 2.5));

const FFT_SIZE = 2048;

const Sungalizer: VisualizerFactory = ({ container, dpr: initialDpr }) => {
  const wrapper = document.createElement('div');
  wrapper.className = 'w-full h-full bg-black overflow-hidden';
  container.appendChild(wrapper);

  const canvas = document.createElement('canvas');
  canvas.className = 'w-full h-full block';
  wrapper.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;

  const bufferLength = FFT_SIZE / 2;
  // Latest analyser data (shared, read-only arrays from the audio engine)
  let freqData: Uint8Array = new Uint8Array(bufferLength);
  let timeData: Uint8Array = new Uint8Array(FFT_SIZE);
  let sampleRate = 44100;

  // --- persistent per-session state (phase accumulators, never Date.now * speed) ---
  let phase = 0;
  let smLevel = 0;
  let vuNeedle = 0;
  let flash = 0;
  const peaks = new Float32Array(180);
  let waterfallAccum = 0;
  let spectroAccum = 0;

  // Waterfall history: raw 0..1 spectra, oldest first, newest last
  const waterfall: Float32Array[] = [];
  for (let i = 0; i < WATERFALL_LEN; i++) waterfall.push(new Float32Array(WATERFALL_POINTS));

  // Scrolling spectrogram lives on an offscreen canvas in device pixels
  const spectroCanvas = document.createElement('canvas');
  const sctx = spectroCanvas.getContext('2d');

  let dpr = initialDpr;
  let cssW = 0;
  let cssH = 0;
  let vignette: CanvasGradient | null = null;

  // Sample the FFT at a 0..1 log-frequency position (20Hz..20kHz), linear-interpolated
  const sampleFreq = (u: number) => {
    const f = FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, u);
    const bin = (f * FFT_SIZE) / sampleRate;
    const i = Math.min(bufferLength - 1, Math.floor(bin));
    const j = Math.min(bufferLength - 1, i + 1);
    const frac = bin - i;
    return (freqData[i] + (freqData[j] - freqData[i]) * frac) / 255;
  };

  const text = (
    str: string,
    x: number,
    y: number,
    size: number,
    color: string,
    align: CanvasTextAlign = 'left',
    baseline: CanvasTextBaseline = 'alphabetic',
    bold = false
  ) => {
    ctx.font = `${bold ? 'bold ' : ''}${size}px ${MONO}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillText(str, x, y);
  };

  return {
    resize(width, height, newDpr) {
      dpr = newDpr;
      cssW = width;
      cssH = height;
      canvas.width = Math.max(1, Math.round(cssW * dpr));
      canvas.height = Math.max(1, Math.round(cssH * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      vignette = null;
      peaks.fill(0);
    },
    frame({ audio, settings, dt }) {
      const s = settings;
      const delta = Math.min(0.1, dt);
      phase += delta * s.speed;

      freqData = audio.spectrum({ fftSize: FFT_SIZE, smoothing: 0.8 });
      timeData = audio.waveform({ fftSize: FFT_SIZE, smoothing: 0.8 });
      sampleRate = audio.sampleRate;

      // Level + peak tracking
      let maxV = 0;
      let maxI = 1;
      for (let i = 1; i < bufferLength; i++) {
        if (freqData[i] > maxV) {
          maxV = freqData[i];
          maxI = i;
        }
      }
      // Map the RMS level after the gain knob to a -36 to 0 dBFS meter.
      const db = 20 * Math.log10(Math.max(1e-6, audio.level.rms * s.sensitivity));
      const level = Math.min(1, Math.max(0, 1 + db / 36));
      smLevel = ema(smLevel, level, 0.12, delta);
      const peakHz = maxV > 12 ? Math.round((maxI * sampleRate) / FFT_SIZE) : 0;
      vuNeedle = ema(vuNeedle, smLevel, smLevel > vuNeedle ? 0.26 : 0.055, delta);
      flash *= Math.exp(-delta * 9);
      if (beatHit(audio)) flash = Math.min(1, beatStrength(audio) * s.sensitivity);

      // Waterfall history push
      waterfallAccum += delta * 20 * s.speed;
      while (waterfallAccum >= 1) {
        waterfallAccum -= 1;
        const recycled = waterfall.shift()!;
        for (let i = 0; i < WATERFALL_POINTS; i++) {
          recycled[i] = sampleFreq(i / (WATERFALL_POINTS - 1));
        }
        waterfall.push(recycled);
      }

      const w = cssW;
      const h = cssH;
      const hue = (30 + s.hueShift) % 360;
      const bright = `hsl(${hue}, 100%, 70%)`;
      const mid = `hsl(${hue}, 100%, 53%)`;
      const dim = `hsla(${hue}, 100%, 46%, 0.76)`;
      const faint = `hsla(${hue}, 100%, 40%, 0.36)`;
      const glow = `hsla(${hue}, 100%, 50%, 0.28)`;
      const bg = `hsl(${hue}, 60%, 3%)`;
      const red = `hsl(${(hue + 330) % 360}, 100%, 55%)`;

      ctx.globalCompositeOperation = 'source-over';
      ctx.setLineDash([]);
      ctx.shadowBlur = 0;
      ctx.lineJoin = 'round';
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // --- Layout: quad displays left, hardware side panel right ---
      const m = Math.max(4, Math.min(16, Math.round(Math.min(w, h) * 0.018)));
      const compact = w < 660 || h < 360;
      const sideW = compact ? 0 : Math.min(310, Math.round(w * 0.23));
      const g = m;
      const cellW = (w - sideW - m * (compact ? 3 : 4)) / 2;
      const cellH = (h - m * 3) / 2;
      if (cellW < 40 || cellH < 40) return;
      const font = Math.max(8, Math.min(15, cellW / 28, cellH / 19));
      const header = Math.round(font * 2.45);
      const panel = (col: number, row: number, title: string, value: string): Rect => {
        const x = m + col * (cellW + g);
        const y = m + row * (cellH + g);
        ctx.strokeStyle = dim;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
        ctx.fillStyle = faint;
        ctx.fillRect(x, y, cellW, header);
        ctx.fillStyle = bright;
        ctx.fillRect(x, y, 3, header);
        const cy = y + header / 2;
        if (cellW >= 84) text(title, x + font, cy, font, bright, 'left', 'middle', true);
        if (cellW > (title.length + value.length) * font * 0.64 + 3 * font) {
          text(value, x + cellW - font, cy, font, mid, 'right', 'middle');
        }
        return { x, y: y + header, w: cellW, h: cellH - header };
      };
      const specRect = panel(0, 0, '01 SPECTRUM', peakHz ? peakHz + ' Hz' : '— Hz');
      const depthRect = panel(1, 0, '02 WATERFALL', (WATERFALL_LEN / (20 * s.speed)).toFixed(2) + ' s');
      const sgramRect = panel(0, 1, '03 SPECTROGRAM', (5 / s.speed).toFixed(1) + ' s');
      const win = Math.floor(1024 / Math.max(0.5, s.scale));
      const scopeRect = panel(1, 1, '04 SCOPE', (1000 * win / sampleRate).toFixed(1) + ' ms');

      const dottedLine = (x1: number, y1: number, x2: number, y2: number) => {
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      };

      const strokeGlow = (path: Path2D) => {
        ctx.strokeStyle = glow;
        ctx.lineWidth = 4 + flash * 3;
        ctx.stroke(path);
        ctx.strokeStyle = bright;
        ctx.lineWidth = 1.35 + flash * 0.55;
        ctx.stroke(path);
      };

      const axis = (r: Rect) => {
        if (r.w < 112 || r.h < 55) return;
        for (const [i, label] of ['20', '100', '1k', '10k', '20k'].entries()) {
          if (r.w < 26 * font && i === 3) continue;
          const u = Math.log([20, 100, 1000, 10000, 20000][i] / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN);
          text(label, r.x + 5 + u * (r.w - 10), r.y + r.h - 6, font * 0.89, mid,
            i === 0 ? 'left' : i === 4 ? 'right' : 'center');
        }
      };

      // ============ Panel 1 (top-left): 2D spectrum ============
      ctx.save();
      ctx.beginPath();
      ctx.rect(specRect.x + 1, specRect.y + 1, specRect.w - 2, specRect.h - 2);
      ctx.clip();
      {
        const r = specRect;
        ctx.setLineDash([1, 4]);
        ctx.strokeStyle = faint;
        ctx.lineWidth = 1;
        for (let i = 1; i < 5; i++) {
          const y = r.y + (r.h * i) / 5;
          dottedLine(r.x, y, r.x + r.w, y);
        }
        for (const f of [100, 1000, 10000]) {
          const x = r.x + r.w * (Math.log(f / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN));
          dottedLine(x, r.y, x, r.y + r.h);
        }
        ctx.setLineDash([]);

        const baseY = r.y + r.h - (r.h < 55 ? 3 : font * 1.9);
        const N = peaks.length;
        const hold = new Path2D();
        const path = new Path2D();
        const outline = new Path2D();
        path.moveTo(r.x, baseY);
        for (let i = 0; i < N; i++) {
          const u = i / (N - 1);
          const v = Math.min(1, sampleFreq(u) * s.sensitivity);
          const x = r.x + u * r.w;
          const height = Math.min(1, v * s.scale) * (baseY - r.y - 5);
          const y = baseY - height;
          peaks[i] = Math.max(height, peaks[i] - delta * r.h * 0.21);
          hold.lineTo(x, baseY - peaks[i]);
          path.lineTo(x, y);
          if (i === 0) outline.moveTo(x, y);
          else outline.lineTo(x, y);
        }
        path.lineTo(r.x + r.w, baseY);
        path.closePath();
        const grad = ctx.createLinearGradient(0, r.y, 0, baseY);
        grad.addColorStop(0, `hsla(${hue}, 100%, 51%, ${0.42 + flash * 0.32})`);
        grad.addColorStop(1, `hsla(${hue}, 100%, 35%, 0.05)`);
        ctx.fillStyle = grad;
        ctx.fill(path);
        strokeGlow(outline);

        ctx.setLineDash([2, 4]);
        ctx.strokeStyle = mid;
        ctx.lineWidth = 1;
        ctx.stroke(hold);
        axis(r);
      }
      ctx.restore();

      // ============ Panel 2 (top-right): 3D depth trace ============
      ctx.save();
      ctx.beginPath();
      ctx.rect(depthRect.x + 1, depthRect.y + 1, depthRect.w - 2, depthRect.h - 2);
      ctx.clip();
      {
        const r = depthRect;
        const cx = r.x + r.w / 2;
        const frontY = r.y + r.h - font;
        const depthH = r.h * 0.64;
        const rowGeom = (t: number) => ({
          y: frontY - t * depthH,
          halfW: (r.w * 0.46) * (1 - t * 0.45),
          depthScale: 1 - t * 0.72,
        });

        // Perspective floor grid
        ctx.setLineDash([1, 4]);
        ctx.strokeStyle = faint;
        ctx.lineWidth = 1;
        for (let i = 0; i <= 5; i++) {
          const gm = rowGeom(i / 5);
          dottedLine(cx - gm.halfW, gm.y, cx + gm.halfW, gm.y);
        }
        const front = rowGeom(0);
        const back = rowGeom(1);
        for (let i = 0; i <= 8; i++) {
          const u = i / 8 - 0.5;
          dottedLine(cx + u * 2 * front.halfW, front.y, cx + u * 2 * back.halfW, back.y);
        }
        ctx.setLineDash([]);

        // Ridges back-to-front with occlusion fill; newest frame is at the front
        for (let j = WATERFALL_LEN - 1; j >= 0; j--) {
          const frameData = waterfall[WATERFALL_LEN - 1 - j];
          const t = j / (WATERFALL_LEN - 1);
          const gm = rowGeom(t);
          const ridge = new Path2D();
          const poly = new Path2D();
          poly.moveTo(cx - gm.halfW, gm.y);
          for (let i = 0; i < WATERFALL_POINTS; i++) {
            const u = i / (WATERFALL_POINTS - 1);
            const v = Math.min(1, frameData[i] * s.sensitivity);
            const x = cx - gm.halfW + u * gm.halfW * 2;
            const y = gm.y - Math.min(1.7, v * s.scale) * r.h * 0.45 * gm.depthScale;
            poly.lineTo(x, y);
            if (i === 0) ridge.moveTo(x, y);
            else ridge.lineTo(x, y);
          }
          poly.lineTo(cx + gm.halfW, gm.y);
          poly.closePath();
          ctx.fillStyle = bg;
          ctx.fill(poly);
          if (j < 4) {
            strokeGlow(ridge);
          } else {
            ctx.strokeStyle = `hsla(${hue}, 100%, 52%, ${(0.2 + 0.75 * (1 - t)).toFixed(2)})`;
            ctx.lineWidth = 1;
            ctx.stroke(ridge);
          }
        }
      }
      ctx.restore();

      // ============ Panel 3 (bottom-left): scrolling spectrogram ============
      {
        const r = sgramRect;
        const targetW = Math.max(1, Math.round((r.w - 2) * dpr));
        const targetH = Math.max(1, Math.round((r.h - 2) * dpr));
        if (sctx && (spectroCanvas.width !== targetW || spectroCanvas.height !== targetH)) {
          spectroCanvas.width = targetW;
          spectroCanvas.height = targetH;
          spectroAccum = 0;
        }
        if (sctx) {
          spectroAccum += delta * targetW * s.speed / 5;
          let cols = Math.floor(spectroAccum);
          spectroAccum -= cols;
          cols = Math.min(cols, spectroCanvas.width);
          if (cols > 0) {
            sctx.globalCompositeOperation = 'copy';
            sctx.drawImage(spectroCanvas, -cols, 0);
            sctx.globalCompositeOperation = 'source-over';
            const cellH = spectroCanvas.height / SPECTRO_CELLS;
            for (let c = 0; c < SPECTRO_CELLS; c++) {
              // Row 0 = 20kHz at the top, last row = 20Hz at the bottom
              const u = 1 - c / (SPECTRO_CELLS - 1);
              const v = Math.min(1, sampleFreq(u) * s.sensitivity);
              if (v < 0.02) continue;
              const l = 4 + 76 * Math.pow(v, 1.5);
              sctx.fillStyle = `hsla(${hue}, 100%, ${l.toFixed(0)}%, ${(0.15 + v * 0.85).toFixed(2)})`;
              sctx.fillRect(spectroCanvas.width - cols, c * cellH, cols, Math.ceil(cellH));
            }
          }
          ctx.drawImage(spectroCanvas, r.x + 1, r.y + 1, r.w - 2, r.h - 2);
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(r.x + 1, r.y + 1, r.w - 2, r.h - 2);
        ctx.clip();
        if (r.h > 60) {
          text('20 kHz', r.x + 6, r.y + font + 5, font, bright);
          text('20 Hz', r.x + 6, r.y + r.h - 7, font, bright);
        }
        ctx.restore();
      }

      // ============ Panel 4 (bottom-right): oscilloscope ============
      ctx.save();
      ctx.beginPath();
      ctx.rect(scopeRect.x + 1, scopeRect.y + 1, scopeRect.w - 2, scopeRect.h - 2);
      ctx.clip();
      {
        const r = scopeRect;
        const cy = r.y + r.h / 2;
        ctx.setLineDash([1, 4]);
        ctx.strokeStyle = faint;
        ctx.lineWidth = 1;
        for (let i = 1; i < 6; i++) dottedLine(r.x + (r.w * i) / 6, r.y, r.x + (r.w * i) / 6, r.y + r.h);
        for (let i = 1; i < 4; i++) dottedLine(r.x, r.y + (r.h * i) / 4, r.x + r.w, r.y + (r.h * i) / 4);
        ctx.setLineDash([]);
        ctx.strokeStyle = dim;
        dottedLine(r.x, cy, r.x + r.w, cy);

        // Zero-crossing trigger for a stable trace; scale acts as horizontal zoom
        let start = 0;
        for (let i = 0; i < timeData.length - win - 1; i++) {
          if (timeData[i] <= 128 && timeData[i + 1] > 128) {
            start = i;
            break;
          }
        }
        const stride = Math.max(1, Math.floor(win / r.w));
        const trace = new Path2D();
        for (let i = 0; i < win; i += stride) {
          const v = timeData[start + i] / 128 - 1;
          const x = r.x + (i / win) * r.w;
          const y = cy + v * r.h * 0.45 * s.sensitivity;
          if (i === 0) trace.moveTo(x, y);
          else trace.lineTo(x, y);
        }
        strokeGlow(trace);

        for (let i = 1; i < 60; i++) {
          const len = i % 5 === 0 ? 4 : 1.5;
          ctx.fillStyle = dim;
          ctx.fillRect(r.x + r.w * i / 60, cy - len, 1, len * 2);
        }
      }
      ctx.restore();

      // The hardware strip has a fixed faceplate layout. At phone widths
      // the four live plots take the full width instead.
      if (!compact) {
        const x = w - m - sideW;
        const H = h - 2 * m;
        const cx = x + sideW / 2;
        const size = Math.min(sideW / 16, H / 39);
        const pad = size;
        ctx.strokeStyle = dim;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, m + 0.5, sideW - 1, H - 1);
        text('S U N G A L I Z E R', cx, m + H * 0.055, size * 1.14, bright, 'center', 'middle', true);
        text('AUDIO ANALYZER  MK–II', cx, m + H * 0.097, size * 0.74, mid, 'center', 'middle');
        const top = m + H * 0.14;
        const cy = m + H * 0.41;
        const R = Math.min(sideW * 0.46, H * 0.238);
        ctx.fillStyle = faint;
        ctx.fillRect(x + pad, top, sideW - pad * 2, H * 0.3);
        for (let i = 0; i <= 30; i++) {
          const a = i / 15 - 1;
          const major = i % 5 === 0;
          const r = R - size * (major ? 0.63 : 0.28);
          ctx.strokeStyle = i >= 25 ? red : mid;
          dottedLine(cx + r * Math.sin(a), cy - r * Math.cos(a), cx + R * Math.sin(a), cy - R * Math.cos(a));
          if (major) text(String(i * 1.2 - 36), cx + (R - size * 1.3) * Math.sin(a),
            cy - (R - size * 1.3) * Math.cos(a), size * 0.66, bright, 'center', 'middle');
        }
        text('dBFS', cx, cy - R * 0.27, size * 0.8, bright, 'center', 'middle', true);
        const needle = new Path2D();
        needle.moveTo(cx, cy);
        needle.lineTo(cx + R * Math.sin(2 * vuNeedle - 1), cy - R * Math.cos(2 * vuNeedle - 1));
        strokeGlow(needle);

        ctx.fillStyle = bright;
        ctx.beginPath();
        ctx.arc(cx, cy, 3, 0, Math.PI * 2);
        ctx.fill();

        const labels = ['GAIN', 'SCALE', 'SPEED', 'LEVEL'];
        const values = [normSensitivity(s.sensitivity), normScale(s.scale), normSpeed(s.speed), smLevel];
        const radius = Math.min(sideW * 0.127, H * 0.067);
        for (let i = 0; i < 4; i++) {
          const kx = x + sideW * (i % 2 ? 0.73 : 0.27);
          const ky = m + H * (i < 2 ? 0.555 : 0.76);
          const start = -Math.PI * 1.25;
          const end = start + Math.PI * 1.5 * values[i];
          ctx.lineWidth = 1;
          ctx.strokeStyle = dim;
          for (let j = 0; j <= 10; j++) {
            const a = start + j * Math.PI * 0.15;
            const dx = Math.cos(a), dy = Math.sin(a);
            dottedLine(kx + dx * (radius + 5), ky + dy * (radius + 5),
              kx + dx * (radius + 8), ky + dy * (radius + 8));
          }
          ctx.beginPath();
          ctx.arc(kx, ky, radius, 0, 2 * Math.PI);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(kx, ky, radius + 3, start, end);
          ctx.strokeStyle = mid;
          ctx.lineWidth = 2;
          ctx.stroke();
          dottedLine(kx, ky, kx + Math.cos(end) * radius, ky + Math.sin(end) * radius);
          text(labels[i], kx, ky + radius + size * 1.36, size * 0.82, bright, 'center');
        }
        const segment = (sideW - pad * 2) / 24;
        for (let i = 0; i < 24; i++) {
          ctx.fillStyle = i / 24 < smLevel ? (i > 19 ? red : bright) : faint;
          ctx.fillRect(x + pad + i * segment, m + H * 0.894, segment * 0.76, size);
        }
        text((sampleRate / 1000).toFixed(1) + ' kHz', x + pad, m + H * 0.97, size * 0.82, mid);
        text('FFT ' + FFT_SIZE, x + sideW - pad, m + H * 0.97, size * 0.82, mid, 'right');
      }

      // ============ CRT overlay ============
      ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
      for (let sy = 0; sy < h; sy += 4) {
        ctx.fillRect(0, sy, w, 1.5);
      }
      if (!vignette) {
        vignette = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.4, w / 2, h / 2, Math.hypot(w, h) * 0.63);
        vignette.addColorStop(0, 'rgba(0,0,0,0)');
        vignette.addColorStop(1, 'rgba(0,0,0,0.48)');
      }
      ctx.fillStyle = vignette;
      ctx.fillRect(0, 0, w, h);
      const flicker = 0.015 + 0.015 * (0.5 + 0.5 * Math.sin(phase * 17) * Math.sin(phase * 7.3));
      ctx.fillStyle = `rgba(0, 0, 0, ${flicker.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    },
    dispose() {
      spectroCanvas.width = 0;
      spectroCanvas.height = 0;
      wrapper.remove();
    },
  };
};

export default Sungalizer;
