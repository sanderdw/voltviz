[VoltViz documentation](../README.md) / [Tutorials](../README.md#tutorials)

# Read a beat score and spot a bad conclusion

You can do this exercise with the published tables alone. You will determine whether a detector that finds every drum can still make a picture flash too often.

1. Open the [original detector table](../reference/reports/percussion.md#original-detector-at-commit-3108599). Find the row for the 128 BPM kick with bass, hats and a clap. Read across from the 44.1 kHz kick count to the grid hits. The detector emitted 166 kicks.
2. There were 41 labeled drum attacks after warmup. All 41 matched. Subtract 41 from 166. The remaining **125** events were extra triggers. Recall was 100%, yet precision was only about 25%.
3. Find the steady 55 Hz tone. It has zero grid hits. A visualizer that listened to raw kicks could still react 142 times. You have found a failure that a grid-only test would miss.
4. Return to the [revised detector results](../reference/reports/percussion.md#detection-checks). The mixed control now has 41 matches and no extras. Read the 210 BPM result too. It shows where the detector still misses drums.

You can now read the two counts independently. On music without labeled drum attacks, use [the studio](inspect-a-track.md) to listen before calling a change an improvement.
