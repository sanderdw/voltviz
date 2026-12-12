[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Make movement follow music over a long session

## Separate a discrete change from a continuous response

Use one [audio frame](../reference/audio.md) for all effects. Let bass energy change width, a snare move a detail and a heard beat start a pulse. Keep a scene cut for a strong event. Declare the state in the renderer factory and update it inside the frame callback.

```ts
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';

let pulse = 0;
let phase = 0;
let level = 0;

// Inside frame({ audio, dt, settings })
const target = Math.min(1, audio.bands.bass * settings.sensitivity);
level += (target - level) * (1 - Math.exp(-10 * dt));
phase += dt * settings.speed * (0.3 + level);
pulse *= Math.exp(-dt / 0.15);
if (beatHit(audio)) pulse = Math.min(1, beatStrength(audio) * settings.sensitivity);
const canCut = beatStrength(audio) >= STRONG_BEAT;
const radius = 1 + level * 0.2 + pulse * 0.4;
```

Use `canCut` together with the shot duration or a bar boundary. For an accent, the pulse can move gently even when `canCut` is false. Use `audio.beat.phase` for progress after the last heard beat. Check `barKnown` before treating `barBeat === 0` as a known downbeat.

## Fix a movement that grows more violent over time

Replace `elapsedTime * audioSpeed` with the accumulated `phase` above. A small change in speed multiplied by 600 seconds creates sixty times as much displacement as the same change at ten seconds. Integrating the current rate over each frame removes that dependence on session length.

| Effect | Input |
| --- | --- |
| Rotation or shader travel | Accumulate `dt * rate` and pass phase to the shader |
| Size or color | Add a bounded offset from the current level |
| One burst per drum | Use the selected onset's `.hit` and scale the burst by its strength |
| Continuous particles | Accumulate a particles-per-second rate using `dt` |
| Spectrum | Tune `audio.spectrum({ fftSize: 2048, smoothing: 0.8 })` and try 0.2–0.5 for quicker response |

For a quiet microphone, use the display path's **Auto Gain**. A second normalization inside the scene can turn a silent passage into a full-strength response. Check silence, sustained bass and a drum entrance at the start and after ten minutes. [Measure the result](evaluate-music.md#check-the-rendered-picture).
