[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Tune detections and correct a track

## Reduce false kicks without losing quiet drums

1. Choose **Open audio** or drop a local track into the studio. Pick two passages from the same recording, one with sustained bass or chords and another with quiet, distinct drums.
2. Listen to both in **Original**. Record the times of extra and missing kicks. The lane totals cover the entire track, even when you zoom or loop.
3. If you have settings you want to keep, choose **Export profile** before **Reset**. Try **Acoustic, chill, ballads** under **Music style**. Changing a control switches to **Tuned**. Wait for analysis to finish.
4. Change one setting at a time using the table below. Replay both passages in **Original** and **Tuned** after each change. The sound stays the same.

| Symptom | First adjustment | Check for a side effect |
| --- | --- | --- |
| Chords or plucks produce kicks | Lower **Kick sensitivity** | Quiet kicks disappear |
| Bright attacks with little low end produce kicks | Raise **Minimum bass share** | Thin or layered drums disappear |
| One drum produces two nearby markers | Increase **Kick spacing** | Fast consecutive drums merge |
| Clear drums disappear in a dense section | Return to **Auto**, then raise **Kick sensitivity** gradually | Rolling bass or coincident hi-hats start triggering kicks |
| The picture flashes with an empty Kick lane | Inspect **Beat**, **Accent** and **Snare**, then the visualizer's trigger code | A direct spectrum threshold can still fire a flash |

Check a track you did not use for tuning before keeping a profile. For a live session, choose the corresponding **Music style** in VoltViz. Custom studio profiles stay in the studio.

## Compare with the 0.38.0 detector settings

1. Select **Tuned** and choose **Export profile** to keep a copy of your settings. Importing a profile replaces your saved tuning.
2. Save the [0.38.0 profile](../reference/voltviz-0.38.0.json) and choose **Import**. This turns off the percussion filter in **Tuned**.
3. Loop a passage with sustained bass and switch between **Original** (current defaults) and **Tuned**. Watch the Kick light in both views.
4. Import your saved profile to restore your tuning, or choose **Reset** to return to the current defaults.

## Correct individual events and keep the result

- In **Tuned**, click a lane marker or its timestamp. Use the pencil to change its time, type or strength. Use the trash button to remove it. **Undo** reverses the most recent correction.
- To add a missing event, pause at the attack, choose **Add event**, check the time in seconds and save.
- Recheck corrections after tuning. The studio matches a removed event by type, exact timestamp and source. If detection moves, a new marker can appear next to a manual replacement. Editing a Kick leaves its associated Beat or Accent independent.
- Choose **CSV** before changing tracks or closing the page. It includes every event in the current comparison, even if the table is filtered. **Export profile** saves just the tuning settings. **Import** reads that JSON file.

## Run the studio separately

With dependencies installed, run `npm run dev` and open [the studio](http://localhost:3000/studio/). The browser decodes the entire file in memory. For a long set, choose a short excerpt containing both the problem and a contrasting passage.

Run `npm run build:studio` for a standalone site. Serve the contents of `dist/studio/` at a URL ending in a slash. To host both apps together, run `npm run build` first because it replaces `dist/`, then `npm run build:studio`.

See the [control ranges and export formats](../reference/audio.md#studio-settings-and-storage) or [why bass produces false kicks](../explanation/detection.md).
