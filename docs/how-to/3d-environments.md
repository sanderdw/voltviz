[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Stage a 3D environment

## Establish the shot

Write down what the audience sees, where the light comes from and what a kick does to the subject. Start with one convincing still. Use a mesh when the camera exposes different sides of an object. For a flat plate a ray-plane intersection and surface maps can preserve finer detail at lower cost.

Choose a [geometry and state model](../reference/renderers.md#geometry-and-state). Tesla Coil uses an actual room, Pin-Mirrors uses thousands of sprung parts and Lamp Theatre projects the shadows of flat puppets onto a cloth. Make the source of light affect the room, reflections and haze.

## Build the image

Use the [Tesla Coil pass sequence](../reference/renderers.md#tesla-coil-render-passes) as a menu. Render the subject sharply and reduce the resolution of soft shadows, haze and reflections. Keep linear HDR values through lighting and bloom. Jitter inexpensive samples across frames and reproject them with depth. Clamp history to its neighborhood, clear it on a shot cut and tone-map only at the end.

### Model the subject

Start with a silhouette against the light. Use the profiles and sweeps in [mesh.ts](../../src/visualizers/lib/mesh.ts) and work in meters so the lens, light falloff and haze share a scale.

1. Build one detailed part, then vary its proportions across instances. In the concert hall, `tower` and `flat` arrange the same `pipe` with different tones.
2. Group geometry by visibility. Use `PARTS` and `Shot.parts` to omit anything outside the shot.
3. Bake fixed illumination into vertex attributes. The reference auditorium built 220,000 vertices in about 0.24 seconds on an Intel N100. Measure startup again as geometry grows.

### Light the materials

For a metal, use the surface color as normal-incidence reflectance (`f0`) and omit diffuse light. For dielectrics, start with `f0` around 0.04 and add the diffuse color. Try 0.012 for black lacquer and 0.03–0.15 for dark wood.

Choose one recognizable surface detail, such as grain or brushed grooves. Check the reflected shapes in close-up. Tesla Coil reflects individual bolt segments (`segA` and `segB`), Kintsugi reflects a window frame and Cymatics reflects soft boxes.

### Simulate moving parts

1. Precompute expensive modes during startup as in `plateModes` and `buildPlate`. Store them in a texture and yield between batches so the page can draw.
2. Limit the step with `Math.min(dt, 1 / 30)` to keep a slow frame from throwing grains off the plate.
3. Use two color targets in `createState` to write position and velocity together. Try 32-bit floating point with a 16-bit fallback.
4. Replace particles that escape using a function such as `sprinkle`. Check the particle count after a long run.
5. Accumulate particles into a small height map and use its slopes to shade heaps and cast shadows.

### Preserve changes across shots

Attach accumulated marks to object coordinates so they stay fixed as the camera moves. Stamp new cracks once into a distance field with `MIN` blending. The redraw cost then stays similar at 30% and 90% damage.

Keep enough data on the CPU to rebuild textures after resizing or zooming, as `redrawMaps` does. Decide how the cycle ends. Kintsugi pours fresh glaze over the plate when the surface fills after about five minutes.

## Move the camera

Define a record per shot with camera position, target, focal length, aperture, focus, visible parts, duration in beats and suitability for quiet music.

- Alternate wide, low, overhead and close views. Start with 16 beats for a wide shot and eight for a detail. Avoid consecutive repeats.
- Cut on a known downbeat. When bar position is uncertain, allow a few more beats before cutting. Keep the camera drift subtle and reserve jolts for strong impacts.
- Recheck depth of field and surface detail at the closest distance. For portrait screens, adjust `Shot.width` or rotate the subject as Cymatics does.
- For scenes with multiple angles, pass the shot table and the initial `?shot=` value to [createCamera](../../src/visualizers/lib/shots.ts). Return the control as `camera` on the instance so [Settings](../reference/settings.md#camera-view) can list the available views. The getter should report the live angle in Auto. On selection, cancel pending cuts and use the same camera setup as an automatic cut. Skip automatic changes, including drops, while `held` is set. See the [kinetic stage](../../src/visualizers/lib/kinetic/stage.ts) for an example.

## Give the beat a physical consequence

A kick can collapse a string, launch a wave across a wall or lift sand off a plate. A snare can strike the rim while hats catch individual grains. Choose a quiet state before increasing the intensity of the loud one. See the [signal mappings](../reference/renderers.md#music-in-a-staged-scene).

Cymatics first measured 1.21× beat lock on hardcore. The plate was already shaking continuously. Reducing the background motion and making each strike decay before the next raised the measurement to 2.2–2.7×.

For a drop, compare a short level average around 0.3 seconds with a slow one around six seconds. Arm the change once per rise. Leave 4–12 seconds to recover. When the level jumps ahead of the drums, hold the transition until the next validated kick as Kintsugi does in `dropDue`.

## Troubleshoot a scene

| You see | Cause | Do this instead |
|---|---|---|
| Flat, painted props | Detail drawn in a shader on simple shapes | Model it. `Mesh` makes a lathe, a sweep, a tube or a bevelled box in one line |
| Hard, dead edges | Boxes without a chamfer | Use `box(…, bevel)` to catch light along the edge |
| Metal that looks like grey plastic | Nothing to reflect | Reflect an environment cube of the scene (`ENV_FS`) plus soft boxes (`studio`, `room`) |
| Everything equally shiny | One roughness per material | Vary roughness across wet patches, worn varnish and brushed grooves |
| Props float | No contact shadow | Ambient occlusion and soft shadows (`OCC_FS`), a shadow or heap map (`sandShadow`) |
| Soft and jagged at once | Half resolution, stretched up | Draw small **and** refine over time (`TAA_FS`), with the bright subject on top at full size |
| Crawling, glittering detail | Texture or normal detail smaller than a pixel | Fade detail by its size in pixels (`seen`, the mip level in `noise`), and widen the highlight from the normal's derivative (`GEOM_FS`) |
| Glow like a neon sign | Bloom on a flat coloured line | Add bloom to an HDR core with color at the edges (`arcColour`) |
| Glow does not touch the room | The effect is an overlay | Feed the same arcs or gold into the lights (`light`, `shine`, the `emit` pass) |
| A wide view of everything, always | One orbiting camera | A list of shots with their own lens, focus and parts (`SHOTS`) |

## Check WebGL state and cleanup

- Follow the orientation conventions in [webgl2.ts](../../src/visualizers/lib/webgl2.ts). Reverse front-face winding for offscreen culling and reverse it again for a mirrored view.
- WebGL2 lacks `textureGather`. Store depth in the light target's alpha channel.
- Reserve texture units above those used by `passes.draw`, which starts at zero. Explicitly assign cube map, depth and noise samplers.
- Derive the uniform block and its float count from the same field list, as `FIELDS` does.
- On a cut, clear afterglow, sparks and temporal history. On disposal, release custom textures, targets and buffers. `startGL` handles programs, passes and the context.
- Reuse the running Vite instance with `--base` for live evaluation, `PREVIEW_BASE_URL` for thumbnails and `PW_PORT` for the mount test.
- For a simulation that needs time to settle on software rendering, configure `LONG_WARMUP_MS` and `CAPTURE_PARAMS` in the [preview script](../../scripts/capture-previews.ts).

[Profile a held shot](profile-rendering.md) before adding the remaining camera angles. Check the quiet look, the drop, a long session and the [preview and mount checks](add-a-visualizer.md#check-and-publish-the-preview).

## Done when

- [ ] Each shot has an identifiable light source that illuminates the surroundings. The closest view holds its detail at 1080p.
- [ ] Live checks pass on hard, broken-beat and calm excerpts.
- [ ] Verify the drop, silence, portrait, a hue shift and scale values of 0.5 and 3.
- [ ] GPU time settles near 10 ms per frame on integrated graphics, or adaptive quality reduces the cost.
- [ ] After ten minutes, the motion stays controlled and memory use is stable.
- [ ] Type checks, unit tests and the mount test pass. Review the thumbnail and update the changelog.
