[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Evaluation metrics and datasets

## Reference annotations

The [offline annotator](../../scripts/eval/reference.py) uses madmom as its primary tracker and Beat This! as a cross-check. The original mix used ten-second windows with agreement F ≥ 0.90 within ±70 ms. The genre tests allow agreement at alternate metrical levels. An excerpt can have a chosen pulse, such as 70 BPM over a 140 BPM grid.

The [offline evaluator](../../scripts/eval/eval-beats.ts) streams 128-sample blocks, normally at 44.1 and 48 kHz. It skips five seconds at startup and models one second of neural inference delay. Current scoring uses heard hits for visible pulses and the underlying grid for tracking. Historical predictive scores retain their original definitions.

## Metric dictionary

| Metric | Definition | Interpretation |
| --- | --- | --- |
| Precision | Matched detections divided by all detections | Extra triggers lower this score |
| Recall | Matched reference events divided by all reference events | Missed events lower this score |
| F-measure | Harmonic mean of precision and recall | The beat tests use ±70 ms. The synthetic kick audit uses ±50 ms. |
| AMLt | Fraction of the track covered by correct continuous sequences, allowing alternate metrical levels | A consistent half-time or offbeat sequence can score well |
| Median offset | Median signed time of a matched detection minus reference time | Negative is early. A late render can add delay after a correct timestamp. |
| Level changes | Tempo or pulse level switches after the first 15 s | Captures repeated jumps between half and double time |
| Beat lock | Depth of beat-aligned motion or luminance relative to jittered grids | 1× is comparable to chance. A delayed periodic pulse can still score well. |
| Audio coupling | Strongest correlation between a picture feature and an audio feature in 250 ms bins | The circular-shift test accounts for selecting the strongest pair |
| Clean FPS | Frame rate with canvas readback off | Measures renderer speed separately from the probe |

The [metric implementations](../../scripts/eval/lib/metrics.ts) and [picture statistics](../../scripts/eval/lib/visual.ts) define the calculations. The old and current tests have distinct acceptance rules.

## Acceptance rules

- **Genre evaluation.** Pulse F ≥ 0.80 (0.70 for Chill), tracking AMLt ≥ 0.90, absolute median offset ≤ 20 ms and at most one level change after 15 seconds. The recovery limit on song changes is six seconds.
- **Live render.** The picture must render, move and produce no console errors. Beat-driven scenes require significant beat lock ≥ 1.3×. Continuous scenes need significant lock ≥ 1.1× or significant absolute correlation ≥ 0.25. Significance uses p < 0.05. [Live checks](../../scripts/eval/live.ts) classify individual visualizers.
- **Kick controls.** Match labeled drum attacks individually. The [percussion record](reports/percussion.md) covers negative examples, quiet drums and dense mixtures.

## Data provenance

| Material | Scope |
| --- | --- |
| [0.23.0](reports/0.23.0.md) | DJ mix and the original migration to a shared clock |
| [0.30.0](reports/0.30.0.md) | Style comparison on six songs and a mix regression check |
| [Reference files](../../tests/fixtures/) | Beat and downbeat annotations. The local music and private manifests are excluded. |
| [Report data](../reports/data/) | Saved measurements. Each dataset has its own date and coverage. |
| [Performance record](reports/performance.md) | Paired CPU timings and block delivery delays, separate from beat accuracy |

[Run an evaluation](../how-to/evaluate-music.md) · [Read a result step by step](../tutorials/read-a-report.md)
