import { softLevel } from '../lib/audio';
import { DashboardLevels } from '../lib/dashboardLevels';
import { mountCanvas2D } from '../lib/canvas2d';
import type { VisualizerFactory } from '../runtime/types';
import type { VisualizerSettings } from '../../types';

const DataDashboard: VisualizerFactory = ({ container }) => {
  // The original scaled by devicePixelRatio (and compounded ctx.scale on every resize);
  // hiDpi sets the transform once per resize instead.
  const c = mountCanvas2D(container, { hiDpi: true });
  const canvas = c.canvas;
  const ctx = c.ctx;
  canvas.className = 'w-full h-full';
  canvas.style.background = '#0f0f1a';

  const levels = new DashboardLevels();
  const spectrum = new Float32Array(128);
  let time = 0;

  return {
    resize: (w, h, dpr) => c.resize(w, h, dpr),
    frame({ audio, settings, dt }) {
      const width = c.cssWidth;
      const height = c.cssHeight;

      levels.update(audio, settings.sensitivity, dt);
      const data = audio.spectrum({ fftSize: 256, smoothing: 0.8 });
      for (let i = 0; i < spectrum.length; i++) {
        spectrum[i] = audio.silent ? 0 : softLevel(data[i] / 255 * settings.sensitivity);
      }

      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#0f0f1a';
      ctx.fillRect(0, 0, width, height);

      time += dt * 0.6 * settings.speed;

      const padding = Math.min(width, height) * 0.05;
      const gap = padding;

      const colWidth = (width - padding * 2 - gap) / 2;
      const rowHeight = (height - padding * 2 - gap * 2) / 3;

      ctx.save();
      ctx.translate(padding, padding);

      // 1. Top Left: Equalizer
      drawEqualizer(ctx, colWidth, rowHeight, spectrum, settings);

      // 2. Top Right: Circular Progress
      ctx.save();
      ctx.translate(colWidth + gap, 0);
      drawCircularProgress(ctx, colWidth, rowHeight, levels.meters, spectrum, settings);
      ctx.restore();

      // 3. Middle Left: Sine Waves
      ctx.save();
      ctx.translate(0, rowHeight + gap);
      drawSineWaves(ctx, colWidth, rowHeight, levels.bands, time, settings);
      ctx.restore();

      // 4. Middle Right: Horizontal Bars
      ctx.save();
      ctx.translate(colWidth + gap, rowHeight + gap);
      drawHorizontalBars(ctx, colWidth, rowHeight, levels.meters, settings);
      ctx.restore();

      // 5. Bottom Left: Area Chart
      ctx.save();
      ctx.translate(0, (rowHeight + gap) * 2);
      drawAreaChart(ctx, colWidth, rowHeight, levels.meters, settings);
      ctx.restore();

      // 6. Bottom Right: Vertical Bars
      ctx.save();
      ctx.translate(colWidth + gap, (rowHeight + gap) * 2);
      drawVerticalBars(ctx, colWidth, rowHeight, levels.bands, settings);
      ctx.restore();

      ctx.restore();
    },
    dispose() {
      canvas.remove();
    },
  };
};

export default DataDashboard;

function drawEqualizer(ctx: CanvasRenderingContext2D, width: number, height: number, dataArray: ArrayLike<number>, settings: VisualizerSettings) {
  const barCount = 30;
  const barWidth = width / barCount - 2;
  const segments = Math.min(15, Math.max(1, Math.floor(height * 0.9 / 3)));
  const segmentHeight = height * 0.9 / segments;
  const baseline = height * 0.95;
  const gradient = ctx.createLinearGradient(0, baseline, 0, 0);
  gradient.addColorStop(0, `hsl(${(150 + settings.hueShift) % 360}, 100%, 50%)`);
  gradient.addColorStop(1, `hsl(${(280 + settings.hueShift) % 360}, 100%, 50%)`);
  ctx.fillStyle = gradient;

  for (let i = 0; i < barCount; i++) {
    const activeSegments = Math.round(dataArray[i] * segments);
    for (let j = 0; j < activeSegments; j++) {
      ctx.fillRect(i * (barWidth + 2), baseline - (j + 1) * segmentHeight, barWidth, segmentHeight - 2);
    }
  }
}

function drawCircularProgress(ctx: CanvasRenderingContext2D, width: number, height: number, meters: Float32Array, dataArray: ArrayLike<number>, settings: VisualizerSettings) {
  const columns = width > height * 3 ? 4 : 2;
  const rows = 4 / columns;
  const radius = Math.min(width / columns, height / rows) * 0.29;

  const drawRing = (x: number, y: number, value: number, hueStart: number, hueEnd: number, dataOffset: number) => {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#1a1a2e';
    ctx.lineWidth = Math.min(6, radius * 0.22);
    ctx.stroke();

    const gradient = ctx.createLinearGradient(x - radius, y - radius, x + radius, y + radius);
    gradient.addColorStop(0, `hsl(${(hueStart + settings.hueShift) % 360}, 100%, 50%)`);
    gradient.addColorStop(1, `hsl(${(hueEnd + settings.hueShift) % 360}, 100%, 50%)`);

    ctx.beginPath();
    ctx.arc(x, y, radius, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * value));
    ctx.strokeStyle = gradient;
    ctx.lineCap = 'round';
    ctx.stroke();

    const ticks = 30;
    for (let i = 0; i < ticks; i++) {
      const angle = (i / ticks) * Math.PI * 2 - Math.PI / 2;
      const tickValue = i / ticks;
      const innerRadius = radius * 1.24;
      const audioVal = dataArray[(i * 2 + dataOffset) % dataArray.length];
      const outerRadius = radius * (1.36 + (tickValue < value ? 0.28 * audioVal : 0));

      ctx.beginPath();
      ctx.moveTo(x + Math.cos(angle) * innerRadius, y + Math.sin(angle) * innerRadius);
      ctx.lineTo(x + Math.cos(angle) * outerRadius, y + Math.sin(angle) * outerRadius);
      ctx.strokeStyle = tickValue < value ? gradient : '#1a1a2e';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = `${Math.max(8, Math.min(12, radius * 0.52))}px Arial`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${Math.round(value * 100)}%`, x, y);
  };

  const hues = [150, 180, 260, 290];
  for (let i = 0; i < meters.length; i++) {
    const x = (i % columns + 0.5) * width / columns;
    const y = (Math.floor(i / columns) + 0.5) * height / rows;
    drawRing(x, y, meters[i], hues[i], hues[i] + 30, i * 20);
  }
}

function drawSineWaves(ctx: CanvasRenderingContext2D, width: number, height: number, bands: Float32Array, time: number, settings: VisualizerSettings) {
  const centerY = height / 2;

  const amp1 = height * 0.45 * bands[1];
  const amp2 = height * 0.45 * bands[5];

  ctx.strokeStyle = '#2a2a4a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, centerY);
  ctx.lineTo(width, centerY);
  ctx.stroke();

  ctx.beginPath();
  for (let i = 0; i < width; i++) {
    const y = centerY + Math.sin(i * 0.02 + time * 2) * amp1;
    if (i === 0) ctx.moveTo(i, y);
    else ctx.lineTo(i, y);
  }
  ctx.strokeStyle = `hsl(${(150 + settings.hueShift) % 360}, 100%, 50%)`;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.beginPath();
  for (let i = 0; i < width; i++) {
    const y = centerY + Math.cos(i * 0.03 - time * 3) * amp2;
    if (i === 0) ctx.moveTo(i, y);
    else ctx.lineTo(i, y);
  }
  ctx.strokeStyle = `hsl(${(280 + settings.hueShift) % 360}, 100%, 50%)`;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#8888aa';
  ctx.font = '10px Arial';
  ctx.textAlign = 'center';
  const tickStep = width < 260 ? 25 : 10;
  for (let i = 100; i <= 200; i += tickStep) {
    const x = 10 + ((i - 100) / 100) * (width - 20);
    ctx.fillText(i.toString(), x, height - 5);
    ctx.fillRect(x, height - 20, 1, 5);
  }
}

function drawHorizontalBars(ctx: CanvasRenderingContext2D, width: number, height: number, dataArray: ArrayLike<number>, settings: VisualizerSettings) {
  const barCount = 4;
  const barHeight = 12;
  const spacing = (height - barCount * barHeight) / (barCount + 1);
  const labels = ['SUB BASS', 'MID RANGE', 'HIGH TREBLE', 'LEVEL (RMS)'];

  for (let i = 0; i < barCount; i++) {
    const y = spacing + i * (barHeight + spacing);
    const value = dataArray[i];

    ctx.fillStyle = '#1a1a2e';
    ctx.beginPath();
    ctx.roundRect(0, y, width, barHeight, barHeight / 2);
    ctx.fill();

    const gradient = ctx.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, `hsl(${(280 - i * 30 + settings.hueShift) % 360}, 100%, 50%)`);
    gradient.addColorStop(1, `hsl(${(150 + i * 20 + settings.hueShift) % 360}, 100%, 50%)`);

    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.roundRect(0, y, width * value, barHeight, barHeight / 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = '9px Arial';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(labels[i], 10, y + barHeight / 2);
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, height - 5, width, 1);
}

function drawAreaChart(ctx: CanvasRenderingContext2D, width: number, height: number, values: Float32Array, settings: VisualizerSettings) {
  const points = values.length;
  const spacing = width / (points + 1);

  ctx.beginPath();
  ctx.moveTo(0, height);

  ctx.lineTo(0, height - values[0] * height * 0.5);

  for (let i = 0; i < points; i++) {
    const x = spacing * (i + 1);
    const y = height - values[i] * height * 0.7;

    const prevX = i === 0 ? 0 : spacing * i;
    const prevY = i === 0 ? height - values[0] * height * 0.5 : height - values[i-1] * height * 0.7;

    const cp1x = prevX + (x - prevX) / 2;
    const cp1y = prevY;
    const cp2x = prevX + (x - prevX) / 2;
    const cp2y = y;

    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
  }

  const lastX = spacing * points;
  const lastY = height - values[points-1] * height * 0.7;
  ctx.bezierCurveTo(lastX + (width - lastX) / 2, lastY, lastX + (width - lastX) / 2, height, width, height);

  ctx.lineTo(width, height);
  ctx.closePath();

  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, `hsla(${(280 + settings.hueShift) % 360}, 100%, 60%, 0.8)`);
  gradient.addColorStop(1, `hsla(${(200 + settings.hueShift) % 360}, 100%, 50%, 0.1)`);

  ctx.fillStyle = gradient;
  ctx.fill();

  ctx.strokeStyle = `hsl(${(150 + settings.hueShift) % 360}, 100%, 50%)`;
  ctx.lineWidth = 2;
  ctx.stroke();

  for (let i = 0; i < points; i++) {
    const x = spacing * (i + 1);
    const y = height - values[i] * height * 0.7;

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x, height);
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#8888aa';
    ctx.font = '10px Arial';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(values[i] * 100)}%`, x, y - 15);
  }
}

function drawVerticalBars(ctx: CanvasRenderingContext2D, width: number, height: number, dataArray: ArrayLike<number>, settings: VisualizerSettings) {
  const barCount = 6;
  const barWidth = 12;
  const spacing = (width - barCount * barWidth) / (barCount + 1);

  for (let i = 0; i < barCount; i++) {
    const x = spacing + i * (barWidth + spacing);
    const value = dataArray[i];

    ctx.fillStyle = '#1a1a2e';
    ctx.fillRect(x, 0, barWidth, height - 20);

    const gradient = ctx.createLinearGradient(0, height - 20, 0, 0);
    gradient.addColorStop(0, `hsl(${(150 + settings.hueShift) % 360}, 100%, 50%)`);
    gradient.addColorStop(1, `hsl(${(280 + settings.hueShift) % 360}, 100%, 50%)`);

    ctx.fillStyle = gradient;
    const fillHeight = value * (height - 20);
    ctx.fillRect(x, height - 20 - fillHeight, barWidth, fillHeight);
  }

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, height - 10);
  ctx.lineTo(width, height - 10);
  ctx.stroke();
}
