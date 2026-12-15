import { coverImage } from '../lib/coverImage';
import { imageUploadOverlay } from '../lib/imageUpload';
import { mountCanvas2D } from '../lib/canvas2d';
import type { VisualizerFactory } from '../runtime/types';

const BlurImage: VisualizerFactory = ({ container, metadata: initialMetadata }) => {
  const wrapper = document.createElement('div');
  wrapper.className = 'w-full h-full relative bg-black';
  container.appendChild(wrapper);

  const c = mountCanvas2D(wrapper);
  c.canvas.className = 'absolute inset-0 w-full h-full';
  const canvas = c.canvas;
  const ctx = c.ctx;

  // Offscreen canvases for ping-pong blur
  const offCanvas1 = document.createElement('canvas');
  const offCtx1 = offCanvas1.getContext('2d')!;
  const offCanvas2 = document.createElement('canvas');
  const offCtx2 = offCanvas2.getContext('2d')!;

  let image: HTMLImageElement | null = null;
  const cover = coverImage(initialMetadata, next => { image = next; });

  let time = 0;
  let smoothedIntensity = 0;

  const drawCoverImage = (context: CanvasRenderingContext2D, targetW: number, targetH: number, dx = 0, dy = 0) => {
    context.fillStyle = '#000';
    context.fillRect(0, 0, targetW, targetH);

    if (image) {
      const img = image;
      const scale = Math.max(targetW / img.width, targetH / img.height);
      const drawW = img.width * scale;
      const drawH = img.height * scale;
      const drawX = (targetW - drawW) / 2 + dx;
      const drawY = (targetH - drawH) / 2 + dy;
      context.drawImage(img, drawX, drawY, drawW, drawH);
    }
  };

  return {
    resize(w, h, dpr) {
      c.resize(w, h, dpr);
      // Downscale offscreen canvases for performance and smoother blur
      const downscale = 4;
      offCanvas1.width = Math.floor(w / downscale);
      offCanvas1.height = Math.floor(h / downscale);
      offCanvas2.width = Math.floor(w / downscale);
      offCanvas2.height = Math.floor(h / downscale);
    },
    frame({ audio, settings }) {
      const w = canvas.width;
      const h = canvas.height;
      const offW = offCanvas1.width;
      const offH = offCanvas1.height;
      const currentSettings = settings;

      const dataArray = audio.spectrum({ fftSize: 512, smoothing: 0.7 });
      const bufferLength = dataArray.length;

      let sum = 0;
      for (let i = 0; i < bufferLength; i++) {
        sum += dataArray[i];
      }
      const average = sum / bufferLength;
      const intensity = (average / 255) * currentSettings.sensitivity;

      smoothedIntensity += (intensity - smoothedIntensity) * 0.2;
      time += 0.01 * currentSettings.speed;

      ctx.clearRect(0, 0, w, h);

      // 1. Draw base image to main canvas
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1.0;
      drawCoverImage(ctx, w, h);

      // 2. Prepare highlights on offCanvas1
      offCtx1.globalCompositeOperation = 'source-over';
      offCtx1.globalAlpha = 1.0;
      drawCoverImage(offCtx1, offW, offH);

      // Crush blacks to isolate highlights
      offCtx1.globalCompositeOperation = 'multiply';
      offCtx1.drawImage(offCanvas1, 0, 0);
      offCtx1.drawImage(offCanvas1, 0, 0);

      // 3. Vertical light rays via scaling
      offCtx2.clearRect(0, 0, offW, offH);
      offCtx2.globalCompositeOperation = 'lighter';

      const numSamples = 40;
      // Base stretch + audio reactive stretch
      const maxStretch = 1 + smoothedIntensity * 25 * currentSettings.scale;

      const pulsePhase = time * 8;
      const pulseBrightness = 0.5 + smoothedIntensity * 2.0;
      for (let i = 0; i < numSamples; i++) {
        const t = i / numSamples;
        const scaleY = 1 + t * maxStretch;
        // Sine wave travels through the ray stack, creating a rippling pulse
        const pulse = 0.5 + 0.5 * Math.sin(pulsePhase - t * Math.PI * 2.5);
        offCtx2.globalAlpha = (pulseBrightness / numSamples) * pulse;
        offCtx2.save();
        offCtx2.translate(offW / 2, offH / 2);
        offCtx2.scale(1, scaleY);
        offCtx2.drawImage(offCanvas1, -offW / 2, -offH / 2);
        offCtx2.restore();
      }

      // 4. Tint the light rays
      offCtx2.globalCompositeOperation = 'source-atop';
      offCtx2.globalAlpha = 1.0;
      const hue = (currentSettings.hueShift + time * 50) % 360;
      offCtx2.fillStyle = `hsla(${hue}, 60%, 35%, 0.6)`;
      offCtx2.fillRect(0, 0, offW, offH);

      // 5. Draw the blurred streaks over the main canvas
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = Math.min(0.6, 0.3 + smoothedIntensity * 0.5);
      ctx.drawImage(offCanvas2, 0, 0, w, h);

      // Optional: Add a second layer of streaks for extra intensity
      if (smoothedIntensity > 0.4) {
        ctx.globalAlpha = Math.min(0.4, (smoothedIntensity - 0.4) * 1.2);
        ctx.filter = `hue-rotate(90deg)`;
        ctx.drawImage(offCanvas2, 0, 0, w, h);
        ctx.filter = 'none';
      }
    },
    dispose() {
      cover.dispose();
      image = null;
      offCanvas1.width = offCanvas1.height = 0;
      offCanvas2.width = offCanvas2.height = 0;
      wrapper.remove();
    },
    metadata: cover.metadata,
    api: { setImage: cover.setImage },
  };
};

export default BlurImage;

export const Overlay = imageUploadOverlay('Background');
