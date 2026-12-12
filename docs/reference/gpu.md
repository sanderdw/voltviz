[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# GPU measurements for three environments

These measurements came from Chrome at 1920 × 1080 on an Intel N100 laptop with integrated UHD graphics on 11 December 2026. Timing started after each visualizer settled. Pass durations are in milliseconds.

| Scene and shot | GPU per frame | Frame rate | Most expensive passes |
|---|---|---|---|
| Cymatics, tilt / macro shot | 7.9 / 8.1 ms | 59 fps | plate 2.1-2.6, film 1.5, grains 1.3-1.4, simulation 1.3 |
| Tesla Coil, stage / rim shot | 12.1 / 13.4 ms | 47 / 44 fps | light 2.3-2.5, temporal 2.3-2.5, film 1.4, geometry 1.2 |
| Kintsugi, 30% / 90% damage | 14.7 / 12.9 ms | 43 / 42 fps | scene 9.0-11.0, film 1.8, emit 0.9 |

Cymatics and Tesla Coil were already at their lowest adaptive quality. Kintsugi had no quality ladder in this run. The same timing method had yet to be applied to Pin-Mirrors or Lamp Theatre.

## Recorded changes

Some timings include several changes made together. Whole-frame results and individual pass timings use different scopes.

| Change | Where | Before → after |
|---|---|---|
| Shadows and occlusion out of the light pass, into one half-size pass with fixed loop lengths | Tesla Coil, whole frame | 64.8 → 30.4 ms |
| Bolt reflections only on surfaces smooth enough to show them | Tesla Coil, light pass | 11.8 → 5.5 ms |
| Narrower quads for blurred bolts, no extra glow (bloom does that) | Tesla Coil, arcs close up | 7.4 → 1.5 ms |
| Grouped distant grains outside the focal plane and skipped buried grains | Cymatics, grains close up | 48.7 → 3.8 ms |
| Computed noise replaced by a noise texture with mipmaps | Cymatics, violin plate | 12.2 → 3.9 ms |
| HDR without alpha (`createHdr`, `R11F_G11F_B10F`) under many blended layers | Cymatics, grains | 5.7 → 3.9 ms |
| Noise that never changes drawn once into a map, slopes only at the seams, scene at 0.8 | Kintsugi, whole frame | 22 → 13 ms |

Replacing powers with multiplications and packing HDR targets did little for Tesla Coil. Packed targets helped Cymatics where many layers blended. [Measure a held shot](../how-to/profile-rendering.md) to check which cost applies to a new scene.
