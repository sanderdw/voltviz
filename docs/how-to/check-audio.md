[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Check accuracy and investigate late reactions

## Check a detector change

Run the [kick audit](../../scripts/eval/audit-kicks.ts) and the regression tests from the repository root.

```sh
node scripts/eval/audit-kicks.ts
npm run test:unit
npm run lint
npm run knip
```

Read the `kicks`, `matched/expected` and `strong hits` columns together. A detector can match every known kick and still fire many extra times. For labeled kicks, divide matches by detections for precision and by expected kicks for recall. The audit matches each kick once within 50 ms and skips reference beats during the first 0.5 s of warmup.

For real music, pass one or more local files to the audit with FFmpeg installed. For example, run `node scripts/eval/audit-kicks.ts "path/to/track.wav"`. Listen to uncertain detections and annotate actual drum attacks before calculating accuracy. Keep separate examples for tuning and evaluation.

## Investigate a delayed visual response

1. Run `node scripts/eval/bench-audio.ts` before and after the change on the same machine. Keep the audio, sample rate, block size, diagnostic history and AI setting fixed. Run the benchmark separately from builds and browser tests.
2. Compare CPU time per second of audio and the slowest callbacks. At 48 kHz, a 128-sample block spans 2.67 ms. Inspect the 99.9th percentile and maximum callback time even when average CPU use is low.
3. Compare `true->emit` for known kicks. It measures the time from the synthetic drum to the end of the block that delivered the event. `eventTime->emit` starts at the engine's calibrated timestamp. A marker can line up perfectly with the waveform even if the decision arrives later.
4. Run the browser checks below. On the target device, also check the first visible frame after resuming a hidden tab, a switch between visualizers, and enabling AI partway through a song. Record the browser, audio source, host and frame rate.

```sh
npm run test:install
npm test -- tests/audio-engine.spec.ts tests/studio.spec.ts --workers=1
```

If a crossfade times out, check layer removal and the number of running audio contexts separately. During this work the shared workspace exceeded the five-second timeout. The same test passed with the visualizer version used for the isolated preview. That result leaves the cause of the slower transition open.

See [how to run a music library evaluation](evaluate-music.md), [latency measurements](../reference/reports/performance.md) and [the percussion audit](../reference/reports/percussion.md).
