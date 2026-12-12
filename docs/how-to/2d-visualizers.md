[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Build a sharp 2D visualizer

## Choose the medium and renderer

Pick one physical or graphic idea. In a scope, a slower beam leaves a brighter trace. In a laser show, an intense beam has a white core and a colored halo. Decide which detail must hold up in a still at full screen.

| Drawing task | Starting point |
| --- | --- |
| Lines, type, record covers, image compositing | `mountCanvas2D` with `{ hiDpi: true }` for new line art and type |
| Multi-pass glow, refraction, afterimages and haze | [WebGL2 helpers](../../src/visualizers/lib/webgl2.ts) with half-float targets |
| A full-screen shader or many instances sharing geometry | [Three.js helpers](../../src/visualizers/lib/three.ts) |

The [reference gallery](../reference/renderers.md#screen-graphics) includes implementations and music mappings. A kaleidoscope can use 3D geometry and still read as a flat pattern. For a camera moving between objects, use the [staging guide](3d-environments.md).

## Draw one complete look

1. Set the composition at portrait, 1080p and high pixel density. Measure thin lines in device pixels. Use analytic coverage or `fwidth` for edges and check the seams of mirrored wedges.
2. Keep the sharp detail at full size. Accumulate light in a linear half-float target, blur a smaller copy for the halo and tone-map once at the end. Separate narrow glow from the wide halo so each can have its own color.
3. Draw repeated shapes, text and overlays into an atlas or reusable canvas texture. Update the texture when its content changes. Instance repeated shapes in one draw.
4. Give each band or attack a distinct job using the [reactivity guide](audio-reactivity-patterns.md). Choose the next look on a strong beat or bar. Include a calm mode and an interesting fallback for missing artwork.
5. Provide a URL parameter such as `?mode=` or `?palette=` to hold each look for screenshots and profiling. On a drop, check that the change remains visible when the music is already loud.

## Diagnose the result

| You see | Cause | Do this instead |
|---|---|---|
| Beams that should glow look like clip art | A light look drawn as flat colour strokes | Combine a white core, colored halo and faint wide haze in HDR (`LaserShow.ts`) |
| Canvas 2D that stutters on a big screen | `shadowBlur` on hundreds of strokes, or a full-screen effect per pixel on the CPU | Limit blur to a few strokes or move full-screen glow to the GPU |
| Canvas 2D lines that are soft on a HiDPI screen | The canvas is at CSS size | `mountCanvas2D(container, { hiDpi: true })` |
| Glow like a neon sign | A blur of a coloured line | Bloom from HDR energy, with a narrow level in the edge colour and a wide one in the halo colour (`Kaleidoscope.ts`) |
| Crossings that clip to a flat blob | Colours added in 8 bits, then clamped | Add in a half-float target, tone-map once at the end |
| Edges that crawl or go soft on a 4K screen | Lines drawn at a fixed size in a bitmap | Measure widths in device pixels in the shader, antialias with `fwidth` |
| Everything pulses together | Every element follows `level` or `bass` | Give kick, snare, hats, mids and highs their own element |
| The scene looks unchanged after five minutes | One look, one palette | Looks that cut on strong beats or bars, chosen by what the music sounds like |
| A mirror pattern with seams | The scene is drawn per wedge and pasted | Fold each output pixel's angle into one wedge and sample there (`Kaleidoscope.ts`) |
| A HUD that looks pasted on | A DOM overlay or a second canvas on top | Draw it in Canvas 2D, upload it as a texture and mix it in the final pass (`BlobTracker.ts`) |
| Slow on a laptop with thousands of shapes | Canvas 2D `drawImage` per shape per frame | Draw the shapes once into an atlas, render instanced quads (`HalftonePulse.tsx`) |

## Verify the scene

Inspect a still, then run a full track. Check silence, the first minute, a breakdown, a return to the chorus, portrait, a hue shift and both scale limits. [Profile the expensive passes](profile-rendering.md) and complete the [mount and preview checks](add-a-visualizer.md#check-and-publish-the-preview).

## Done when

- [ ] The scene reads clearly in a still, with sharp lines at 1080p and on a high-density or 4K screen.
- [ ] You can identify what each drum and frequency band controls. The scene changes over a minute and clearly responds to a break or drop.
- [ ] The live checks pass on a hard track, a broken beat and a quiet passage.
- [ ] Portrait, silence, hue shifts and scale values of 0.5 and 3 all work.
- [ ] The renderer approaches 60 fps on integrated graphics.
- [ ] Type checks, unit tests and the mount test pass. The preview and changelog reflect the change.
