[VoltViz documentation](../README.md) / [Explanation](../README.md#explanation)

# How VoltViz learned to share a beat

A visualizer change used to change the listener. Each component opened its own audio graph. During a crossfade two graphs ran together, and the same bass note could trigger different reactions depending on which of six detector designs was running. The rewrite moved timing into a shared engine. Each renderer still chooses its own spectrum resolution and smoothing.

## An early sound explained the timing error

The first evaluation used two independent offline trackers to establish a reference. Their agreement made the repeated timing error interesting. A spectrogram of the first DJ excerpt showed a pickup 75 ms before alternate beats. An earlier low-frequency peak was a real musical event, yet following it made the picture jump ahead of the rhythm.

![Reference beats and kick bodies over twenty seconds](../reports/assets/reference-kicks-20s.png)

The kick body gives evidence of impact. The band between 150 Hz and 6 kHz proved more reliable for placing the beat in this mix. Open hats above 6 kHz often emphasized the offbeat. Combining the bands serves tempo estimation, while choosing the phase requires more selective evidence.

![Onset functions for the same passage](../reports/assets/onset-functions-44s.png)

## Test material changes status when it informs a decision

A promising first design lost the pulse on a new excerpt. A longer pattern of 32 beats helped, yet another evaluation exposed an offbeat lock. Every clip used to decide the next change became development material. The [first-run tables](../reports/audio-engine-report.html#iterations) preserve those misses alongside the last four untouched excerpts.

Adding a neural model introduced another failure. Overlapping windows could confirm the same wrong half-tempo interpretation at a DJ transition. Fast DSP tracking and slower neural decisions therefore have separate jobs. The model can confirm, shift, retime or abstain. A song boundary changes which evidence belongs to the new track. Enabling AI in the middle of playback also needs a fresh time origin.

![Reference phase check for the original mix](../reports/assets/reference-phase-check.png)

## The audience sees the renderer

A score for a predicted grid says little about an effect after the drums stop. Later versions required an actual attack for a visible beat. Still later, the percussion audit found false raw kicks that had never become grid hits. Those are different errors with different tests.

The [visualizer measurements](../reports/audio-engine-report.html#live) looked at actual frame motion and brightness. An effect can be periodic but late, or quiet but responsive. Measuring frame rate with the probe disabled isolates the cost of the picture. The choice of an acceptable pulse, especially on half-time music, still belongs to the listener.

## What the human and the tools contributed

The maintainer chose the quality criteria, the intended pulse and whether neural tracking should be optional. AI-assisted work explored the signal, implemented alternatives, migrated the renderers and built repeatable tests. It also exposed the cost of evaluating long files and of reusing passages during tuning. A smaller excerpt, an independent reference and a record of failed first runs made those choices open to review.

The [conference slides](../presentation/ai-as-audio-engineer.html) document this historical collaboration. Use the arrow keys to advance and press **?** for shortcuts. For current behavior see [detection](detection.md) and [latency](latency.md).
