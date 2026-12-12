[VoltViz documentation](../README.md) / [Explanation](../README.md#explanation)

# Why bass, kicks and beats can disagree

## Why a bass note used to trigger kicks

A 55 Hz wave lasts about 18 ms per cycle. The analyzer advances about 5.8 ms at a time. One step can land near a zero crossing and the next near a crest. The measured energy jumps even when the note stays perfectly steady. An adaptive peak detector can interpret that jump as an attack.

The [percussion detector](../../src/audio/core/percussion.ts) compares roughly 23 ms of recent bass energy with an earlier 46 ms baseline. It also checks for a broadband attack or a pronounced downward pitch sweep. The sweep preserves rounded drums with little click. A hi-hat over rolling bass can mimic a sharp drum, so the detector also considers how much of the change is treble. Rejected peaks still inform the noise floor and leave the next real kick eligible.

An early experiment used a single set of stricter energy ratios. It passed the tone and pad checks, yet accepted all 82 rolling bass notes and found only one kick in a dense 105-second excerpt. That failure explains why the test set includes both drum-free music and quiet or overlapping drums. Auto Gain changes the level seen by display analyzers. It cannot repair an incorrect classification.

## Why the beat can be right while the picture feels wrong

The [original rewrite](../presentation/ai-as-audio-engineer.html) replaced several independent beat detectors with a shared analysis frame. One test mix contained an attack 75 ms before every other beat. A detector could follow the correct tempo while repeatedly choosing that early sound. Reference beat times, listening and inspection of individual frequency bands exposed the error.

The [beat tracker](../../src/audio/core/beatTracker.ts) estimates the pulse. The optional [neural model](../../src/audio/core/neuralArbiter.ts) can help resolve an ambiguous beat position. The [analyzer](../../src/audio/core/Analyzer.ts) checks whether an audible attack supports a hit. Visualizers decide how strongly to react. A strum can support a gentle pulse through the midrange path. A visualizer that triggers camera shake directly from bass bins can bypass all those checks. This is why a regression test needs to follow the signal through to the visible effect.

![Early bass attack and the reference grid](../reports/assets/pickup-zoom.png)

The historical mix contains a pickup about 75 ms before every other beat. A bass peak at that instant is real. Using it to place every beat moves the picture ahead of the music.

## Why a renderer can still flash on a soft passage

In the 0.38.0 review, Moss Ball added the same gust for each kick and Laser Show used an envelope that started at full strength. In Defqon Mainstage the first six bins of a 512-point spectrum reached about 469 Hz at 48 kHz. That range included plenty of sounds besides a bass drum. Fluid Smoke also responded to broad spectral energy. Each visualizer needed a separate check even after the detector improved.

A continuous level can smoothly widen a beam. A sudden camera jolt calls for a validated impact and a bounded amplitude. The frame that delivers the event needs to carry that event's own strength. Reading a later state can give the right timestamp the wrong intensity. See [mapping audio to motion](../how-to/audio-reactivity-patterns.md).

## A pulse can be slower than the grid

A tracker can hold a reliable 140 BPM grid while a listener taps at 70 BPM. There are two ways to choose alternate beats. Accents on the kick and snare help select the stronger pair. A Music style changes which tempos are plausible and when a half-time pulse makes sense. A temporary break in a dance track can sound like half time too, so Auto waits for sustained evidence.

A busy chorus can obscure periodicity even as the beat stays audible. When confidence falls, the engine can let an exceptional attack drive a small accent. That keeps a piano part moving without making every pluck a scene cut.

See [how the historical style tests scored the pulse](../reference/reports/0.30.0.md) and [current percussion evidence](../reference/reports/percussion.md).
