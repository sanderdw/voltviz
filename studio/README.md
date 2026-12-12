# VoltViz Tuning Studio

Inspect an audio file locally, compare detector settings and correct individual markers on the waveform. The studio shares the live app's DSP engine. Profiles and edits stay separate from the live visualizer.

Open [Tuning Studio](https://voltviz.com/studio/) or visit `/studio/` on a standalone Docker installation. Studio is excluded from the Home Assistant app.

From the project root, run `npm install` and `npm run dev`. Open [Tuning Studio](http://localhost:3000/studio/).

- [Follow the Afterglow demo](../docs/tutorials/inspect-a-track.md)
- [Tune a passage and export corrections](../docs/how-to/tune-detections.md)
- [Look up event types and controls](../docs/reference/audio.md)
- [Understand bass and kick detections](../docs/explanation/detection.md)

For a standalone site, run `npm run build:studio` and serve `dist/studio/` at a URL ending in a slash. When deploying both apps together, build VoltViz first with `npm run build` because that command replaces `dist/`.
