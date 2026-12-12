[VoltViz documentation](../../README.md) / [Reference](../../README.md#reference)

# Kick detection and calm music

The [kick audit](../../../scripts/eval/audit-kicks.ts) runs both Auto and Chill at 44.1 and 48 kHz. Each synthetic signal lasts 20 seconds. Drum scoring begins at 0.5 seconds and matches each expected event once within 50 ms.

## Detection checks

| Detection check | Observation |
| --- | --- |
| Original 55 Hz tone at 44.1 kHz, 20 s | 142 kicks, zero grid hits |
| Current audit at 44.1 and 48 kHz, Auto and Chill | Zero kicks on silence, 55 Hz, 110 Hz, pads, strums and rolling bass |
| Isolated, quiet and mixed drums at 128 BPM | 41 of 41 kicks matched in each audit control, zero extras |
| Four relaxation excerpts at 44.1 kHz, about 358 s | 2,787 kicks before percussion filtering, 218 in Auto and 25 in Chill afterward |
| Fast mixed drums at 210 BPM in Auto | 32 of 40 matched at 44.1 kHz and 34 of 40 at 48 kHz |

The relaxation recordings lack individual kick labels. Their counts show how often the detector fired. The synthetic controls establish which hits were correct. The [percussion tests](../../../tests/unit/percussion.test.ts) require at least 95% precision and recall on the quiet and mixed 128 BPM controls.

## Original detector at commit `3108599`

The 0.38.0 baseline below counts raw kicks, audible grid hits and strong hits at 44.1 kHz in Auto. The old kick picker also produced 138 kicks on 55 Hz and zero on 110 Hz at 48 kHz. Both tones were steady at both rates.

| Input | Kicks at 44.1 kHz | Kicks at 48 kHz | Hits at 44.1 kHz | Strong hits at 44.1 kHz | Accents at 44.1 kHz |
|---|---:|---:|---:|---:|---:|
| Silence | 0 | 0 | 0 | 0 | 0 |
| Steady 55 Hz | 142 | 138 | 0 | 0 | 1 |
| Steady 110 Hz | 72 | 0 | 0 | 0 | 23 |
| Sustained chord | 89 | 82 | 10 | 0 | 16 |
| Acoustic strums at 84 BPM | 125 | 126 | 20 | 20 | 7 |
| Rolling bass alone | 82 | 82 | 42 | 24 | 7 |
| 128 BPM kick | 41 | 41 | 32 | 32 | 9 |
| Same kick 20 dB quieter | 61 | 49 | 32 | 32 | 1 |
| Kick, rolling bass, hats and clap | 166 | 166 | 32 | 32 | 9 |

On the mixed pattern, all 41 reference kicks matched and 125 extra triggers slipped through. A transition from 20 seconds of drums at 120 BPM into a 12-second pad yielded 51 extra kicks at 44.1 kHz and 49 at 48 kHz after the first 100 ms of the pad. Neither run produced a grid hit in that interval.

## Why the first proposed gate was rejected

The prototype required both bass and click power to double, with bass contributing at least 20% of overall power. It compared four recent bass hops with hops 5–12 back and six click hops with hops 6–14 back. At 44.1 kHz it removed both tones and the sustained pad, retained all 41 quiet kicks and reduced mixed triggers from 166 to 51. It also accepted 27 strums and all 82 rolling bass notes, then found only one kick in a 105-second hardcore excerpt. Those thresholds were discarded.

Ten of the original 20 strum hits came through the midrange path. A change to the low-frequency detector alone could never address those hits. The [event contract](../audio.md) distinguishes a gentle pulse from an impact.

## Recordings and known limits

The four relaxation excerpts total about 358 seconds. At 48 kHz the old detector fired 2,776 times. The revised detector fired 225 times in Auto and 26 in Chill. On one 74-second excerpt the detector produced 20 kicks in Auto and four in Chill. Only listening or drum annotations can establish which were genuine. A gentle rhythm can still produce Beat or Accent markers.

At 210 BPM the mixed signal exposed missed kicks. The stricter Chill preset can also suppress genuine drums in dense music. The 128 BPM results apply to the stated patterns and rates.

## Earlier performance experiment

During the percussion work the same 24-second stereo workload went from 13.67 to 11.76 CPU ms/s for DSP and from 40.95 to 20.97 CPU ms/s with AI feature extraction. Host messages fell from 2,160 to 1,107. Event filtering changed during this comparison. The [later optimization measurements](performance.md) compare matching event streams.

[How to audit detections](../../how-to/check-audio.md) · [Why the energy threshold failed](../../explanation/detection.md)
