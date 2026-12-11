# Building a 2D visualizer

The quality bar for visualizers that are a picture on the screen rather than a place you film: a
scope, a light show, a print, a mirror pattern, a grid, a record. Five GPU visualizers set the bar
for light; four Canvas 2D visualizers show how to do a flat, graphic look. Copy from them; this
guide says what to copy and why. Pick the renderer from the look (section 3), not the other way
round.

| | Reference | What it teaches |
|---|---|---|
| <img src="../../src/images/previews/oscilloscope.jpg" width="220" alt="Oscilloscope"> | **Oscilloscope** (`?viz=oscilloscope`)<br>`impl/Oscilloscope.ts`, raw WebGL2 | A medium simulated, not imitated: an electron beam whose brightness falls with its speed, phosphor with afterglow, a faceplate |
| <img src="../../src/images/previews/blobtracker.jpg" width="220" alt="Blob Tracker"> | **Blob Tracker** (`?viz=blobtracker`)<br>`impl/BlobTracker.ts`, raw WebGL2 | A look that is honest: the tracker really measures the frame; type on planes with depth of field; a Canvas 2D HUD as a texture |
| <img src="../../src/images/previews/lasershow.jpg" width="220" alt="Laser Show"> | **Laser Show** (`?viz=lasershow`)<br>`impl/LaserShow.ts`, three.js, one shader | Light measured in device pixels: a white-hot core, a coloured halo, haze; every band has a job |
| <img src="../../src/images/previews/kaleidoscope.jpg" width="220" alt="Kaleidoscope"> | **Kaleidoscope** (`?viz=kaleidoscope`)<br>`impl/Kaleidoscope.ts`, three.js, three passes | Edges of a constant pixel width, seamless mirror folds, a bloom whose narrow and wide levels have their own colour |
| <img src="../../src/images/previews/halftonepulse.jpg" width="220" alt="Halftone Pulse"> | **Halftone Pulse** (`?viz=halftonepulse`)<br>`impl/HalftonePulse.tsx`, three.js, instanced | Thousands of shapes per frame from an atlas; the track's artwork as the source; a look that changes every 8 bars |

For a flat, graphic look, Canvas 2D:

| | Example | What it teaches |
|---|---|---|
| <img src="../../src/images/previews/dutchgrid.jpg" width="160" alt="Dutch Grid"> | **Dutch Grid** (`?viz=dutchgrid`)<br>`impl/DutchGrid.ts`, 417 lines | Lines, a grid and type (`fillText`), with `shadowBlur` on a few strokes only |
| <img src="../../src/images/previews/polysphere.jpg" width="160" alt="Poly Sphere"> | **Poly Sphere** (`?viz=polysphere`)<br>`impl/PolySphere.ts`, 244 lines | A 3D-looking wireframe projected by hand and drawn with plain 2D lines |
| <img src="../../src/images/previews/vinylsendspin.jpg" width="160" alt="Vinyl"> | **Vinyl** (`?viz=vinylsendspin`)<br>`impl/VinylSendspin.ts`, 290 lines | Image compositing: album art with `drawImage`, rotation, blend modes and filters |
| <img src="../../src/images/previews/glitchdatabend.jpg" width="160" alt="Glitch Databend"> | **Glitch Databend** (`?viz=glitchdatabend`)<br>`impl/GlitchDatabend.ts`, 335 lines | CPU pixel tricks: `getImageData`/`putImageData`, real byte-level corruption a shader cannot easily fake |

These four render at CSS size. New line art and text should pass `{ hiDpi: true }` to
`mountCanvas2D`, so it is sharp on HiDPI screens (Raw Audio does).

Read this after `.github/skills/adding-visualizer/SKILL.md` (the contract, settings and checks) and
`.github/docs/audio-reactivity-patterns.md`.

**2D or 3D?** Ask whether the camera stands in a space. Lamp Theatre has flat puppets, but they
hang between a flame and a cloth on a stage you watch from the seats: that is a filmed place, so it
follows `.github/docs/3d-environments.md`. Kaleidoscope renders 3D blocks, but what you see is a
flat mirror pattern: that is 2D.

## 1. What the five GPU references have in common

Points 1, 4, 5 and 6 hold for a Canvas 2D visualizer too; 2 and 3 are how the GPU ones get there.

1. **A real medium behind the look.** A cathode ray tube, an LED wall with a tracker, lasers in
   haze, a mirror tube, a halftone print. The medium explains every detail: why a slow beam glows
   and a fast one stays faint, why crossing beams turn white, why the edge of a mirror is seamless.
   Look up how the medium works before you draw it. Oscilloscope's beam follows a published
   write-up of how a real tube behaves.
2. **Light, not paint.** Colours add up in a half-float target and are tone-mapped at the end, so
   where light piles up it goes towards white instead of clipping into a flat colour. A coloured
   line is a white core with the colour in its halo.
3. **Sharp at every size.** Lines and edges are computed in device pixels: the analytic integral of
   a beam (Oscilloscope), a distance to a half-line (Laser Show), an edge from the box-local
   position with `fwidth` (Kaleidoscope). Nothing is a stretched bitmap, and nothing shimmers when
   it moves slowly.
4. **Every part of the music has a job.** Kicks, snares, hats, bass, mids and highs each move a
   different thing (see section 4). A visualizer where everything pulses with the level looks
   cheap, however well it is drawn.
5. **It changes over a song.** Modes, looks and palettes cut on strong beats or bars, and the music
   picks which one comes next. After a minute it looks different, and a drop is an event.
6. **A finish at full resolution.** A last pass adds what a camera or a screen adds: tone curve,
   grain, a little chromatic aberration, a vignette, a faceplate or an LED mask. Soft layers can be
   drawn smaller; the finish and the sharp lines are not.

## 2. Why a 2D visualizer looks cheap

| You see | Cause | Do this instead |
|---|---|---|
| Beams that should glow look like clip art | A light look drawn as flat colour strokes | Draw it on the GPU: a white-hot core, a coloured halo, a wide faint haze, added in HDR (`LaserShow.ts`) |
| Canvas 2D that stutters on a big screen | `shadowBlur` on hundreds of strokes, or a full-screen effect per pixel on the CPU | Blur only a few strokes; if the look needs glow everywhere, it belongs on the GPU |
| Canvas 2D lines that are soft on a HiDPI screen | The canvas is at CSS size | `mountCanvas2D(container, { hiDpi: true })` |
| Glow like a neon sign | A blur of a coloured line | Bloom from HDR energy, with a narrow level in the edge colour and a wide one in the halo colour (`Kaleidoscope.ts`) |
| Crossings that clip to a flat blob | Colours added in 8 bits, then clamped | Add in a half-float target, tone-map once at the end |
| Edges that crawl or go soft on a 4K screen | Lines drawn at a fixed size in a bitmap | Measure widths in device pixels in the shader, antialias with `fwidth` |
| Everything pulses together | Every element follows `level` or `bass` | Give kick, snare, hats, mids and highs their own element |
| A screensaver: the same after five minutes | One look, one palette | Looks that cut on strong beats or bars, chosen by what the music sounds like |
| A mirror pattern with seams | The scene is drawn per wedge and pasted | Fold each output pixel's angle into one wedge and sample there (`Kaleidoscope.ts`) |
| A HUD that looks pasted on | A DOM overlay or a second canvas on top | Draw it in Canvas 2D, upload it as a texture and mix it in the final pass (`BlobTracker.ts`) |
| Slow on a laptop with thousands of shapes | Canvas 2D `drawImage` per shape per frame | Draw the shapes once into an atlas, render instanced quads (`HalftonePulse.tsx`) |

## 3. Renderer: pick it from the look

- **Canvas 2D** (`lib/canvas2d.ts`, `mountCanvas2D`) for a flat, graphic look: lines, grids,
  text, simple shapes, line art, image compositing, CPU pixel tricks (Dutch Grid, Poly Sphere,
  Vinyl, Glitch Databend). Crisp lines and type come for free; in WebGL they are extra work and
  look no better. The file stays small, and there are no shaders, lost contexts or GPU budget.
  Not for glow, bloom, blur, refraction or lighting over the whole screen, thousands of particles,
  or full-screen effects at 4K: it runs on the CPU.
- **Raw WebGL2** (`lib/webgl2.ts`, `startGL`) for light with several passes and their own targets:
  Oscilloscope, Blob Tracker, Pulsar, Daybreak. `startGL` gives you half-float targets, parallel
  shader compilation, a std140 uniform block, the fallback notice and cleanup. Read its conventions
  first: offscreen passes are upside down.
- **three.js** (`lib/three.ts`) for one full-screen shader (Laser Show) or instanced geometry with
  a small post chain (Kaleidoscope, Halftone Pulse).

A GPU visualizer can still use Canvas 2D for what it draws once or rarely and uploads as a
texture: an atlas of shapes (Halftone Pulse), a HUD (Blob Tracker), cut-out leather (Lamp Theatre).

## 4. Music

| Signal | Oscilloscope | Laser Show | Kaleidoscope | Halftone Pulse |
|---|---|---|---|---|
| Beat | The trace pulses, a burst of sparks, a flash on the one | Beams flash and scissor apart | The cluster punches outwards, the key light flashes | Every shape swells, bloom, a shockwave through the source |
| Kick / snare | The sweep triggers on the bass; the snare spins the shape | Kicks flash the beams even before the tempo is locked | Kicks open the glow, snares turn the cluster | |
| Hats / highs | | Hats twinkle single beams; highs chase light round the emitters and whiten the cores | Edges shimmer | Highs wobble the shapes |
| Bass / mids | | Mids ripple the beams and open the sweeps; bass widens the halos | | Bass drives the rings, mids the plasma |
| Waveform / spectrum | The trace itself; Lissajous from left and right | | | The "spectrum sun" when there is no image |
| Strong beats / bars | Next mode after 32-48 strong beats | Next look after 16 strong beats, picked by mids against highs | Next look after 16 strong beats or ~20 s | Next look after 8 bars, with a radial wipe |
| Drop | Cuts to a loud mode | | | |

- **Cut on strong beats** (`beatStrength(audio) >= STRONG_BEAT`), not on every beat, and let the
  character of the music pick the next look.
- **Have a calm look.** Oscilloscope marks each mode as fit for calm or loud music.
- **Add URL parameters that hold a look** (`?mode=`, `?phosphor=`, `?shape=`, `?scene=`,
  `?palette=`). You need them for tuning and for the thumbnail.
- **Use what the track gives you.** Blob Tracker writes the track title and artist; Halftone Pulse
  draws the artwork.

## 5. Speed

- Aim for 10 ms of GPU time per frame or less at 1920 × 1080 on integrated graphics (see the
  measuring method in `3d-environments.md`, section 7). Laser Show took 24 ms on the Intel N-series
  laptop in 0.37.0: copy its look, not its budget.
- Draw soft layers (glow, haze, feedback) at reduced resolution and the sharp ones at full size.
- One instanced draw instead of many; one full-screen shader instead of many overlapping quads.

## 6. Done when

- [ ] A still could be a photo of the real medium (a scope, a laser show, a print) at first glance.
- [ ] Lines and edges are sharp in full screen at 1920 × 1080 and on a 4K or HiDPI screen.
- [ ] You can name what the kick, the snare, the hats, the bass and the mids each do.
- [ ] It looks different after a minute, and a drop or a breakdown is visible.
- [ ] `eval:live` passes on a hard, a broken-beat and a calm excerpt.
- [ ] Silence, a phone in portrait, a hue shift and `scale` 0.5 and 3 all look right.
- [ ] It runs at 60 fps on integrated graphics, or close to it.
- [ ] The steps in the skill are done: lint, unit tests, mount test, thumbnail, changelog.
