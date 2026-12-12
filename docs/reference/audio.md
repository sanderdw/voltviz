[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Audio events

## Signals and their consumers

| Signal | Meaning | Typical use |
| --- | --- | --- |
| Waveform, level and frequency bands | Continuous sound energy | Shape, movement, brightness |
| Kick, Snare, Hi-hat | Detected attacks. Snare also includes midrange sounds such as claps | Instrument-specific effects |
| Internal `beat` | Tracked grid position, tempo and confidence | Timing and phase |
| Beat (engine `hit`) | A kick or midrange attack accepted near the tracked pulse | Beat-synchronized effects |
| Accent | A standout attack while tempo confidence is low, capped at 0.45 | Gentle fallback movement |

The [visualizer helpers](../../src/visualizers/lib/audio.ts) expose `beatHit(audio)` for a hit or accent and `beatStrength(audio)` for its intensity. `STRONG_BEAT` is 0.5. A hit without percussion evidence is capped at 0.30. A one-off effect that cannot scale down can use `beatStrength(audio) >= STRONG_BEAT`.

## Analysis

| Surface | Signal path | Result |
| --- | --- | --- |
| Live visualizer | AudioWorklet, or ScriptProcessor when unavailable | One [AudioFrame](../../src/audio/types.ts) per animation timestamp shared across layers |
| Live AI Beat Tracking | A worker runs the local Beat This! model | Beat phase and bar information when available |

See [live URL settings](settings.md) and [why bass, kicks and beats can disagree](../explanation/detection.md).
