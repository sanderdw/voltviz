[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Audio events and studio controls

## Signals and their consumers

| Signal | Meaning | Typical use |
| --- | --- | --- |
| Waveform, level and frequency bands | Continuous sound energy | Shape, movement, brightness |
| Kick, Snare, Hi-hat | Detected attacks. Snare also includes midrange sounds such as claps | Instrument-specific effects |
| Internal `beat` | Tracked grid position, tempo and confidence | Timing and phase |
| Studio **Beat** / engine `hit` | A kick or midrange attack accepted near the tracked pulse | Beat-synchronized effects |
| Accent | A standout attack while tempo confidence is low, capped at 0.45 | Gentle fallback movement |

The [studio worker](../../src/studio/analyze.worker.ts) plots heard hits in the Beat lane. Its BPM readout uses the median of grid estimates with confidence of at least 0.30. A style can follow every other grid beat. Marker strengths have detector-specific scales.

During playback, each visible lane lights up as the playhead crosses a marker in the selected **Original** or **Tuned** pass. Only **Tuned** includes manual edits. The segmented meter uses the same scale as marker height, so compare strengths within a lane. With reduced motion enabled, the label dot and meter remain active without the playhead flashes.

The [visualizer helpers](../../src/visualizers/lib/audio.ts) expose `beatHit(audio)` for a hit or accent and `beatStrength(audio)` for its intensity. `STRONG_BEAT` is 0.5. A hit without percussion evidence is capped at 0.30. A one-off effect that cannot scale down can use `beatStrength(audio) >= STRONG_BEAT`.

## Studio settings and storage

| Control | Profile key | Default | Range |
| --- | --- | --- | --- |
| Music style | `style` | `auto` | [Style IDs](../../src/audio/core/styles.ts) |
| Percussion filter | `percussionGate` | On | `true` or `false` |
| Kick sensitivity | `kick` | 1.00× | 0.20–2.00× |
| Minimum bass share | `bassShare` | 8% | 0–80% |
| Kick spacing | `kickGapMs` | 100 ms | 40–500 ms |
| Snare sensitivity | `snare` | 1.00× | 0.20–2.00× |
| Hi-hat sensitivity | `hat` | 1.00× | 0.20–2.00× |
| Beat confidence | `beatConfidence` | 30% | 0–100% |

[Profiles](../../src/studio/model.ts) store percentages as fractions. Profiles without `percussionGate` keep the filter enabled. Switching it off bypasses the kick and snare checks, including minimum bass share, and removes the 0.30 strength cap on beats without impact evidence. Beat confidence sets the threshold between heard beats and fallback accents. The studio saves settings in browser storage when available. Manual edits last for the current track session. CSV columns are `seconds,type,strength,source`, with source `engine` or `manual`.

The [studio](../../studio/README.md) decodes audio locally and holds the full decoded track in memory. It runs the shared digital signal processing (DSP) analyzer without live neural corrections. `npm run build:studio` produces `dist/studio/`. Build the main app first when hosting both, since `npm run build` replaces `dist/`.

## Analysis and playback

| Surface | Signal path | Result |
| --- | --- | --- |
| Live visualizer | AudioWorklet, or ScriptProcessor when unavailable | One [AudioFrame](../../src/audio/types.ts) per animation timestamp shared across layers |
| Live AI Beat Tracking | A worker runs the local Beat This! model | Beat phase and bar information when available |
| Studio Original | Default DSP, Auto style, no manual edits | Baseline markers for the entire track |
| Studio Tuned | Same DSP with the selected profile, followed by edits | Adjusted markers over the original sound |

The [studio player](../../src/studio/usePlayer.ts) supports play, pause, volume, mute and seeking. Space toggles playback when the page body has focus. Previous and Next step through kicks, falling back to other events on a track with no kicks. Zoom changes the visible interval. A drag on the waveform loops a passage. Clicking a lane label toggles its visibility.

See [live URL settings](settings.md) and [how to tune a track](../how-to/tune-detections.md).
