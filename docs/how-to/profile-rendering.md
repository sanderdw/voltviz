[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Find expensive GPU passes

1. Hold one shot and palette using its URL settings. Let adaptive quality settle and record the selected level. Close other GPU-heavy tabs.
2. Time each pass with `EXT_disjoint_timer_query_webgl2` when available. Read completed queries asynchronously and discard disjoint samples. Measure at 1920 × 1080 as well as the live harness size of 1280 × 720.
3. Check both the wide shot and the closest defocused view. Temporarily disable one expensive pass and measure again. A small shader arithmetic change may have little effect if the cost comes from texture traffic.
4. Reduce the size of soft passes first. Try a noise texture with mipmaps, smaller quads or fewer distant particles. For persistent damage, stamp only the new marks into object-space maps.
5. Use a quality ladder like `QUALITY` and `adapt` in Pin-Mirrors. Step down when frames stay late, and reverse a change that saves no time. Alternate updates to maps that can tolerate one stale frame.
6. Recheck clean FPS and the musical response with [the live harness](evaluate-music.md#check-the-rendered-picture). Save the resolution, GPU, shot and quality settings with the result.

The original target was around 10 ms of GPU work per frame on integrated graphics. See the [measured examples](../reference/gpu.md) for the passes that dominated each scene.
