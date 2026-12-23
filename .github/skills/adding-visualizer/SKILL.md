---
name: adding-visualizer
description: 'Add or update VoltViz visualizers on the renderer-module architecture: pick the renderer from the look (Canvas 2D for flat, graphic and image-based looks; raw WebGL2 or three.js for light on a screen; raw WebGL2 for a filmed 3D place), meet the quality bar of the reference visualizers (Oscilloscope, Blob Tracker, Laser Show, Kaleidoscope, Halftone Pulse; Tesla Coil, Kinetic Pin-Mirrors, Lamp Theatre), react to the shared AudioFrame (beats, onsets, bands, spectrum), map the four settings, and prove it works on real music with `npm run eval:live`. Use when creating a new visualizer or changing how an existing one looks or reacts to audio.'
argument-hint: '[what the visualizer should look like / react to]'
---

# Adding a visualizer

A visualizer is a **plain TypeScript module** in `src/visualizers/impl/` — no React, no
Web Audio. The app gives it a container to draw into and, every animation frame, one shared
`AudioFrame` (beats, onsets, bands, spectrum, waveform) plus the user's settings. The audio
engine, the render loop, resizing, DPR, crossfades and error isolation are all handled for you.

## 0. The look first, then the renderer

A new visualizer has to stand next to the best ones in the picker. Decide what it should look
like; that picks the renderer. No renderer is the default, and the quality bar is the same for
all of them. Before you settle on the idea, read `docs/explanation/design-lessons.md`: what the
owner picked when two models built the same visualizer (keep what the name promises, no people,
when to keep the original).

| The look | Renderer | Copy from | Guide |
|---|---|---|---|
| **Flat and graphic**: lines, grids, text, simple shapes, line art, or built from an image | Canvas 2D: `mountCanvas2D` (`lib/canvas2d.ts`) | Dutch Grid (lines, `fillText`, `shadowBlur`), PolySphere (a 3D-looking wireframe from plain 2D lines), Vinyl (album art: `drawImage`, rotation, blend modes, filters), Glitch Databend (`getImageData`/`putImageData`: real byte-level corruption) | `docs/how-to/2d-visualizers.md` |
| **Light on a screen**: glow, bloom, haze, refraction, per-pixel effects over the whole screen, thousands of particles or shapes | Raw WebGL2 (`startGL`, `lib/webgl2.ts`) or three.js (`lib/three.ts`) | Oscilloscope, Blob Tracker (raw WebGL2); Laser Show, Kaleidoscope, Halftone Pulse (three.js) | `docs/how-to/2d-visualizers.md` |
| **A place or an object you film**: depth, a moving camera, materials, a light you can point at | Raw WebGL2 | Tesla Coil, Kinetic Pin-Mirrors, Lamp Theatre; Cymatics and Kintsugi for simulation and state that adds up | `docs/how-to/3d-environments.md` |

**Canvas 2D is the right choice** for flat, vector and typographic looks (building crisp lines and
text in WebGL is extra work and looks no better), for compositing images, and for CPU pixel tricks
a shader cannot easily fake. The files stay small (the four above are 240-420 lines, against
1,200-2,300 for a 3D reference), and there are no shaders, lost contexts or GPU budget to manage.
Pass `{ hiDpi: true }` for line art and text, so it is sharp on HiDPI screens (as in Raw Audio).

**Canvas 2D is the wrong choice** for glow, bloom, blur, refraction or lighting over the whole
screen (`shadowBlur` is fine on a handful of strokes, slow on hundreds), for thousands of particles
or instances (Murmuration), for real 3D, and for full-screen effects at high resolution: it runs on
the CPU and gets heavy on 4K and HiDPI screens. A GPU visualizer can still use Canvas 2D for what it
draws once or rarely and uploads as a texture: an atlas (Halftone Pulse, Lamp Theatre), a HUD (Blob
Tracker).

What the best ones share, whatever the renderer:

- **One idea, built on how the real thing works**: a tube, a laser in haze, a print, a record, a
  coil, a mirror on a spring, a shadow from a flame. Look it up; the details come from there.
- **Every part of the music has its own job** (kick, snare, hats, bass, mids, melody), and the
  look changes over a song: cuts on strong beats or bars, a drop that is an event, a calm look.
- **Sharp at every size**: a HiDPI canvas, or line widths measured in device pixels in a shader.
- **On the GPU, light in HDR**: added in a half-float target and tone-mapped once at the end, with
  bloom from real energy, and a finishing pass at full resolution (curve, grain, vignette).
- **URL parameters that hold a shot, mode or look**, for tuning and the thumbnail. Declare them as
  `options` (`lib/options.ts`), so they are in the Settings panel too; never draw controls on screen.

Copy look and structure from the examples in the table. The plain templates below are only a
starting point, and many older visualizers in the picker are not at this bar.

## 1. Scaffold (1 minute)

```bash
npm run new:viz -- <id> "<Display Name>" --template canvas2d|three|shader [--beat]
# e.g.
npm run new:viz -- starfield "Star Field" --template three --beat
```

Always pass `--template`, picked from the table in section 0:

- `canvas2d` — Canvas 2D, for a flat, graphic look.
- `shader` — a full-screen fragment shader (three.js), for light on a screen.
- `three` — a three.js scene with a mesh, for instanced shapes or simple geometry.
- `--beat` — include the beat-reactive parts (a pulse on every beat).

Raw WebGL2 (multi-pass, and every 3D environment) has no template: take the render setup of the
closest example (its passes, targets, bloom and final pass) and build your idea on it. The
templates give you a module that compiles, is registered and passes the checks; the look is
yours to build.

This creates `src/visualizers/impl/<Module>.ts` and adds
`{ id, name, module }` to the top of `src/visualizers/registry.ts` (the single source of truth for ids,
names and picker order). The generated file compiles and runs as-is. Open
`http://localhost:3000/?viz=<id>` (`npm run dev`), start an audio source, and iterate.

## 2. The contract

```ts
import type { VisualizerFactory } from '../runtime/types';

const MyViz: VisualizerFactory = ({ container, width, height, dpr, settings, metadata, uploads }) => {
  // one-time setup: create your canvas / renderer inside `container`
  return {
    resize(w, h, dpr) {},               // CSS size + DPR (capped at 2); also called right after mount
    frame({ audio, settings, dt, time, width, height, dpr, metadata }) {}, // draw one frame
    dispose() {},                       // free everything you created (GPU!), remove DOM you added
    metadata?(m) {},                    // optional: Sendspin track metadata changed
  };
};
export default MyViz;
// optional: settings in the panel. A change mounts the module anew, which reads them from the URL
// (`new URLSearchParams(location.search).get('look')`) and a file from `uploads.image`.
export const options = [choice('look', 'Look', ['neon', 'gold']), imageUpload('Image')];
```

- The factory may be `async` (e.g. to load data); state lives in the closure.
- Never call `requestAnimationFrame`, never add `resize` listeners, never create an
  `AudioContext` — the host does all of that once for every layer.
- Helpers: `lib/canvas2d.ts` (`mountCanvas2D`), `lib/three.ts` (`createRenderer`,
  `disposeObject`, `disposeRenderer`), `lib/audio.ts` (`avg`, `ema`, `binFor`, `beatHit`, `beatStrength`, `STRONG_BEAT`),
  `lib/webgl2.ts` (`startGL`, `createTarget`, `setSampling`, `deleteTarget`, `uploadCanvas`, `FS_IO`:
  raw WebGL2 multi-pass shaders, as in Oscilloscope, Blob Tracker and every 3D reference; read its
  conventions first), `lib/mesh.ts` (`Mesh`: lathe, sweep, tube and bevelled box, no assets).

## 3. Which audio field for which effect

Open `?viz=rawaudio` (the **Raw Audio** visualizer) to see every field below live on your own music.

| You want… | Use | Notes |
|---|---|---|
| a flash / burst / cut **on the beat** | `beatHit(audio)` (lib/audio) | a kick or snare that was **heard** on the beat (~15-25 ms after it, never predicted: when the drums stop, it stops); without a confident tempo it falls back to an accent (`audio.beat.accent`): a standout kick (or snare, for styles without a steady kick), at most one per 0.4 s |
| how **hard** that beat should hit | `beatStrength(audio)` (0..1, 0 without a hit), `audio.beat.strength` | multiply the effect by it: low in a build-up without a drum hit (a pumping pad, a riser), 1 on a full kick, at most 0.45 on an accent (so soft music without a confident tempo pulses gently). One-off events that cannot be weaker (switch a look, spawn something): only when `beatStrength(audio) >= STRONG_BEAT` |
| something that **grows and decays** with each beat | `audio.beat.sinceBeat` → `Math.exp(-sinceBeat / 0.15)` | or keep your own `pulse` set to 1 on `beatHit` and decayed by `dt` |
| motion **locked to the tempo** (swing, bounce, strobe per bar) | `audio.beat.phase` (0→1 from the last heard beat over one beat period), `audio.beat.barBeat` (0–3), `audio.beat.bpm` | restarts at every heard beat; stays at 1 when the beats stop |
| kick / snare / hi-hat hits | `audio.onsets.kick/snare/hat` → `.hit`, `.envelope` (decays, τ 150 ms), `.strength` | detected onsets, ~15-25 ms after they happen; also between the beats (snare rolls, hats in a build-up) |
| overall loudness | `audio.level.rms` / `.peak` | display path (after Auto Gain) |
| bass / mids / highs | `audio.bands.sub, bass, lowMid, mid, highMid, treble` (0..1) | means of the 2048/0.8 spectrum per Hz range |
| bars / a spectrum | `audio.spectrum({ fftSize, smoothing })` → `Uint8Array` (fftSize/2) | shared analysers, read once per frame; any fftSize 32…32768 |
| an oscilloscope | `audio.waveform({ fftSize })` (bytes, 128 = 0) / `waveformFloat()` | |
| stereo (VU, Lissajous) | `audio.stereo()` → `{ left, right }` | right === left for mono sources |
| a quiet passage / pause | `audio.silent`, `audio.beat.confidence` | fade out effects when `confidence < 0.3` |

The arrays returned by `spectrum()`/`waveform()` are shared between visualizers: read them,
never write into them.

## 4. Rules that keep it looking right on real music

1. **Never multiply an audio-modulated value by elapsed time.** Use a phase accumulator:
   `phase += dt * speed * (0.3 + level)` — the same kick has the same effect after 10 s and
   after 10 minutes (see `docs/how-to/audio-reactivity-patterns.md`).
2. **Use `dt`** for smoothing and decays (`x += (target - x) * Math.min(1, dt * 10)`,
   `pulse *= Math.exp(-dt / 0.15)`) so the look does not depend on the frame rate.
3. **Trigger beat effects with `beatHit(audio)`**, not with your own threshold on the bass —
   bass thresholds fire on rolling basslines and off-beats (the engine's report shows why).
4. **Bound everything**: band values are 0..1 at sensitivity 1; clamp after multiplying.
5. **Dispose** geometries, materials, textures, render targets, composer passes and call
   `disposeRenderer(renderer)`; remove any listener or DOM node you added.

## 5. Settings mapping (all visualizers)

| Setting | Range | Map it to |
|---|---|---|
| `sensitivity` | 0.1–3, default 1 | multiply audio amplitudes (bands, spectrum values, pulse sizes) |
| `speed` | 0.1–3, default 1 | the rate of phase accumulators / animation speed |
| `hueShift` | 0–360° | add to every hue (`(hue + hueShift) % 360`, or `/360` in shaders) |
| `scale` | 0.5–3, default 1 | the size of the main element |

**Auto Gain** (Settings, off by default) normalizes the input level for the display path, so
`spectrum`, `bands` and `level` are comparable between a quiet microphone and loud system
audio. You don't need to do anything for it — just don't add your own gain normalization.
**AI Beat Tracking** (off by default) only affects how reliable `audio.beat` is.

## 6. Prove it works (required before you're done)

```bash
npm run lint                      # type-check the whole project
npm run test:unit                 # engine unit tests
npm run eval:prepare              # once: cuts the genre excerpts from your music library (.cache/, gitignored)
DISABLE_HMR=true npx vite --port 3101 --strictPort &   # dev server for the harness
npm run eval:live -- --ids <id>   # plays genre-hardcore-a through the real app and measures it
```

`eval:live` must print **PASS** for your id:
- it renders, moves, and logs no console errors;
- **beat-driven** visualizers (`--beat`) must visibly move with the beat: the frame motion (or
  luminance) folded onto the reference beats must be modulated ≥ 1.3× more than on randomly
  jittered beat grids (p < 0.05). The test is phase-agnostic, so a smoothed reaction counts;
- continuous visualizers need beat locking ≥ 1.1× **or** a significant correlation (|r| ≥ 0.25)
  between what they draw and the audio (level, bass, lit spectrum or kick envelope).

If it fails, the printed values tell you why (`lock m×1.02` = the beat is invisible: make the
pulse bigger or trigger it with `beatHit`; `r=0.05` = the picture ignores the music).
The raw per-frame data is kept in `.cache/eval/live-raw/`, and `--reanalyze` recomputes the
verdict without a browser.

Then:
- go through the "Done when" list of your guide (`2d-visualizers.md` or `3d-environments.md`), and
  look at it full screen next to the references: if it looks like a lesser version of them, it is
  not done;
- `npx playwright test tests/all-visualizers.spec.ts -g <id>` (mounts without errors);
- `npm run capture:previews -- <id>` to create the picker thumbnail
  (`src/images/previews/<id>.jpg`; until then the picker shows a placeholder);
- add a line under `## [Unreleased]` in `CHANGELOG.md`.

## Modifying an existing visualizer

Same contract and rules. Keep its `fftSize`/`smoothing` in `audio.spectrum(...)` unless you
intend to change its look, run `npm run eval:live -- --ids <id>` before and after, and
re-capture the preview if the look changed.
