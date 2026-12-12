[VoltViz documentation](../../README.md) / [Reference](../../README.md#reference)

# CPU cost and delivery latency

The optimization pass used the percussion-filtered analyzer as its baseline. Both versions ran the same detector settings. The earlier filtering work changed event counts and has a [separate record](percussion.md).

## Paired measurements

The later paired benchmark used 24 seconds of 48 kHz stereo audio at 128 BPM on an Intel N100 with Node 26.15. CPU figures are medians of seven alternating runs with diagnostic history enabled. The workload combined kicks, rolling bass, offbeat hats and claps.

| Measurement | Before optimization | After optimization |
| --- | ---: | ---: |
| DSP thread CPU per second of audio | 9.96 ms | 3.96 ms |
| DSP plus AI feature extraction per second of audio | 18.54 ms | 8.92 ms |
| Median kick delivery delay, 128-sample AudioWorklet simulation | 27.42 ms | 27.42 ms |
| Median kick delivery delay, fallback simulation | 37.67 ms at 1,024 samples | 32.83 ms at 512 samples |

The type and timestamp of each of the 418 events matched across both runs. The [benchmark](../../../scripts/eval/bench-audio.ts) exercises the shared host in Node. Browser messaging, model inference, operating system audio buffers and display timing remain outside these figures.

In a separate Chromium check, both the AudioWorklet and the forced ScriptProcessor fallback detected seven kicks in the first 5.5 seconds of Afterglow, with none during the soft opening. Both began reporting diagnostic history when requested. This check covered event delivery in a browser. Measuring sound-to-screen delay still requires testing on the target device.

## Callback timing under load

A separate profiling run used the same processor and Node version, 24-second stereo inputs and 128-sample blocks unless stated otherwise. The table shows seven-run median CPU cost per second of audio and the 99.9th percentile callback duration after two warmup runs. Keep these before-and-after pairs together. The paired measurements above came from a different run.

| Workload | CPU before → after (ms/s) | Callback p99.9 before → after (µs) |
| --- | ---: | ---: |
| Dense drums, 48 kHz, history on | 10.86 → 4.30 | 573.6 → 191.1 |
| Dense drums, 48 kHz, history disabled in revised host | 10.86 → 3.87 | 573.6 → 188.3 |
| Dense drums, 44.1 kHz | 9.92 → 3.90 | 567.7 → 192.9 |
| Dense drums with AI frontend, 48 kHz | 18.73 → 8.84 | 606.7 → 219.5 |
| Dense drums with AI frontend, 44.1 kHz | 17.99 → 7.23 | 624.3 → 198.8 |
| Digital silence, 48 kHz, history on | 9.29 → 0.61 | 365.1 → 13.3 |
| Digital silence, 48 kHz, history disabled in revised host | 9.29 → 0.48 | 365.1 → 10.1 |
| Fallback, 48 kHz, block reduced from 1,024 to 512 | 9.74 → 3.75 | 723.7 → 213.0 |
| Strums, 48 kHz | 9.98 → 4.09 | 651.7 → 240.4 |

On the 48 kHz dense DSP workload with history, callbacks above 500 µs fell from 73 to zero. With AI feature extraction, they fell from 80 to one. The 48 kHz callback budget for 128 samples is about 2,667 µs. A 500 µs callback alone does not establish a missed deadline.

## Earlier experiments

The original 0.38.0 profiling trial cached five-frame peaks for phase searches and precomputed 147 filter phases for 48 kHz resampling. DSP fell from 16.55 to 12.90 ms/s and the path with AI features fell from 45.02 to 24.38 ms/s. All 568 events matched and the largest per-value difference across eight neural windows was 0.0000012. A subsequent [percussion change](percussion.md#earlier-performance-experiment) altered the event stream.

An offline AI timing test enabled tracking 7.25 seconds into a 120 BPM pattern at 44.1 kHz. The second model decision shifted the grid by −243 ms. Anchoring the model window to the stream clock restored four confirmations. The test applied model decisions synchronously.

## Interpretation limits

- The matched comparison used warm runs and measured thread CPU. The standalone benchmark times individual blocks as well. Absolute times vary with machine load and instrumentation.
- The 128-sample and fallback rows describe simulated emission from the host. A browser can spend more time on scheduling, message transfer, drawing and presentation.
- The default live path omits diagnostic history until it is read. In 24 seconds of digital silence, state messages fell from 1,032 with history to 258 without it. Event-bearing blocks still flush immediately.
- Eight model-input windows in the paired run differed by at most 2.33 × 10⁻¹⁰ per value. This comparison checks the inputs to the model. Inference and real-device synchronization need their own tests.

[Run the benchmark](../../how-to/check-audio.md) · [Understand the clocks](../../explanation/latency.md)
