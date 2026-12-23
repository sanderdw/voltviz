[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Add a visualizer to the picker

Start with the [contributor setup](../../CONTRIBUTING.md#setup). Decide what changes during a quiet passage, a distinct drum attack and a transition. Choose a renderer using the [examples](../reference/renderers.md). Read [what the redesigns taught us](../explanation/design-lessons.md) before you settle on the idea.

## Create the module

Run the scaffold once with an unused ID. This example creates a beat-reactive Canvas 2D module.

```sh
npm run new:viz -- orbitstudy "Orbit Study" --template canvas2d --beat
```

Choose `three` for instanced geometry or `shader` for a full-screen fragment shader. Omit `--beat` for a continuous effect. For raw WebGL2 use the closest multi-pass implementation as a starting point for the rendering code. The generator creates the module in `src/visualizers/impl/` and registers its ID, display name and module in [the picker registry](../../src/visualizers/registry.ts).

Start the dev server and open [the example ID](http://localhost:3000/?viz=orbitstudy). Start an audio source and check that the new entry draws.

## Work with the host

- Keep per-instance state inside the factory closure. The [runtime contract](../../src/visualizers/runtime/types.ts) supports synchronous and asynchronous setup. Add the canvas inside the provided container.
- Implement `resize`, `frame` and `dispose`. The host supplies CSS dimensions, pixel ratio, current settings, metadata and the shared audio frame. It owns resize events, the animation loop and the audio context.
- Use the optional metadata callback for track changes.
- Export `options` for the settings people can change, built with [`lib/options.ts`](../../src/visualizers/lib/options.ts). They appear at the top of the Settings panel. A change mounts the module anew: read choices and switches from the URL and files from `uploads` in the mount context. Draw no controls over the picture.
- Apply sensitivity once to amplitudes, speed to the rate of motion, scale to the main element and hue shift to the palette. Keep existing FFT size and smoothing when preserving a visualizer's look.
- Release custom textures, framebuffers, listeners and DOM nodes in `dispose`. Switch away and back to verify a second instance starts cleanly.

Choose [2D graphics](2d-visualizers.md) or [a 3D environment](3d-environments.md), then [connect each effect to the music](audio-reactivity-patterns.md).

## Check and publish the preview

With a dev server on port 3000, reuse that port for the tests and preview capture. Substitute the actual ID.

```sh
npm run lint
npm run test:unit
PW_PORT=3000 npx playwright test tests/all-visualizers.spec.ts -g orbitstudy
PREVIEW_BASE_URL=http://127.0.0.1:3000 npm run capture:previews -- orbitstudy
```

For the [live check](evaluate-music.md#check-the-rendered-picture), use `--ids orbitstudy` with prepared audio. Test a dance track, a broken beat and a quiet passage. Compare the start and end of a long session. Inspect the preview in `src/images/previews/`, check the picker in portrait and landscape, then record the change in the changelog. For an existing renderer compare its live measurements before and after the edit.

The [visualizer authoring workflow](../../.github/skills/adding-visualizer/SKILL.md) contains the detailed project checklist.
