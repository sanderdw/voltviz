[VoltViz documentation](../README.md) / [Explanation](../README.md#explanation)

# Where audio and display time go

There are four clocks to keep straight. Samples establish when a sound happened. The detector needs some later samples to recognize it. A host delivers the decision in a block. Finally the renderer has to draw a frame that reaches the display. Improving any one stage can leave the others unchanged.

## Why faster analysis can leave detection delay unchanged

The peak picker looks two steps ahead, about 11.6 ms. The percussion checks use that same interval to gather evidence. Shortening it changes which attacks qualify. The optimization kept that decision window and reduced work inside each callback instead.

- [Real-input FFTs](../../src/audio/core/fft.ts) share work across symmetric frequency bins. The [tempo estimator](../../src/audio/core/tempo.ts) skips flat windows and reuses precomputed tempo weights.
- The [resampler](../../src/audio/core/resampler.ts) reuses filter coefficients for common sample rates. The [mel frontend](../../src/audio/core/melFrontend.ts) computes each bin magnitude once for overlapping filters. Silence shortcuts must preserve sample counts and allow filter tails to settle.
- The [analysis host](../../src/audio/host/analysisCore.ts) reuses buffers and sends events immediately. Diagnostic history starts on demand. During sustained silence without history, state updates slow from every four steps to every sixteen.
- The [fallback host](../../src/audio/host/scriptProcessorHost.ts) collects half as many samples per callback and estimates input block start from the audio clock. Smaller blocks reduce waiting and increase callback frequency. The [frame scheduler](../../src/audio/AudioEngine.ts) allows up to half a frame of lead for media playback, capped at 16.7 ms. Captured streams use zero lead. Events older than 250 ms expire so a resumed tab avoids replaying a backlog.

## Why changes of state deserve their own tests

Enabling AI at 7.25 seconds once caused a model window to end at 4.00 seconds while the stream had reached 11.256 seconds. The next correction moved the beat by 243 ms, nearly half a beat at 120 BPM. The engine now anchors each activation to the processed sample count, resets the resampler and discards stale state. While the model loads, the engine keeps the newest pending window so it can run as soon as the worker is ready.

The [neural client](../../src/audio/neural/NeuralClient.ts) allows one inference at a time. If the worker fails, the engine stops preparing model inputs and continues with DSP. The [live engine](../../src/audio/AudioEngine.ts) also shares one audio context across visualizers, so a crossfade can draw two layers without restarting beat tracking.

The studio faces a similar problem when a slider moves during analysis. It sends the samples to a worker once, delays repeated requests briefly and ignores superseded results. The **Original** pass stays available for comparison. Playback updates the clock and timeline independently of the settings form and event list.

The [paired measurements](../reference/reports/performance.md) show which stages changed. For a delayed effect, [measure each stage separately](../how-to/check-audio.md#investigate-a-delayed-visual-response).
