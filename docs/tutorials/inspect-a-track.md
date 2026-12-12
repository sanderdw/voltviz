[VoltViz documentation](../README.md) / [Tutorials](../README.md#tutorials)

# Hear the drums disappear and return

Use the built-in **Afterglow** track to see what the detector hears when the kick drops out and returns. You need [Node.js 22.18 or newer](../../CONTRIBUTING.md#setup) and a browser. From the repository root, run these commands.

```sh
npm install
npm run dev
```

1. Open [Tuning Studio](http://localhost:3000/studio/). Wait for analysis to finish. Choose **Original** to use the default settings, even if you previously saved a profile.
2. Select **Kick** in the Waveform menu and press **Play**. The first two seconds contain melody and chords. Listen for the drum entering around 00:02. The orange marks above the waveform line up with the Kick lane.
3. Drag across the waveform from about 00:10 to 00:18. The passage repeats. The drums drop out between **00:12 and 00:16**. You should see a gap in the Kick lane while the waveform continues. Other lanes can still show activity.
4. Pause and click the first Kick marker after the break. The playhead moves to about 00:16 and the Events table selects the corresponding row. Press **Play** to hear the drums return.
5. Click the highlighted loop times to leave the loop. Press **Next kick** to step through the drum pattern.

You have compared the sound, the waveform and the detector's decision for the same passage. Use the same check when a visual effect feels too busy.

Next, [tune a passage from your own music](../how-to/tune-detections.md).
