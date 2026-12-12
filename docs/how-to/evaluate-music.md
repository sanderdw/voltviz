[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Evaluate music and build a report

For a check without private audio, start with the [synthetic audit](check-audio.md) or go straight to [rendering a report](#render-a-report-from-saved-data). The original DJ mix and personal library are separate datasets. Public reference annotations alone cannot recreate the recordings.

## Prepare a local excerpt

Use Node.js, FFmpeg and uv. Pick a track you can use locally. Give it a unique ID, choose the expected pulse before listening to the detector and hold back a different song for evaluation.

Add an entry like this to the `excerpts` array of the local, ignored `scripts/eval/genres.json`. If you are starting from scratch, the complete file can look like this.

```json
{
  "excerpts": [
    {
      "id": "lib-acoustic-a", "file": "acoustic.wav", "start": 0, "seconds": 90,
      "role": "tuning", "genre": "acoustic", "style": "chill",
      "expectedPulseBpm": 84, "note": "Quiet intro and a drum entrance"
    }
  ]
}
```

Put the recording in `~/Music` or set `VOLTVIZ_MUSIC_DIR`. The [preparation script](../../scripts/eval/prepare-audio.ts) skips missing files and existing WAVs. Give a revised cut a fresh ID so its audio, annotations and results stay together.

```sh
npm run eval:prepare
uv run scripts/eval/reference.py .cache/test-audio/lib-acoustic-a.wav tests/fixtures/lib-acoustic-a.reference.json --seconds 90 --source lib-acoustic-a
npm run eval:beats -- --only lib-acoustic-a --styles auto,matching --out .cache/eval/local-beats.json
```

The Python step uses the dependencies declared in [reference.py](../../scripts/eval/reference.py). Keep excerpts short to bound memory use. Match the reference duration to the prepared clip. The evaluator writes results even when a score fails a gate. Review the failing metric and the reference pulse before changing thresholds. Use `--rates 44100,48000` and `--modes dsp,hybrid` to compare both default paths.

## Check the rendered picture

Start the dev server with `npm run dev` and keep it running. Use another terminal with system Chrome installed. Point the tools at the same port if Vite is already running.

```sh
npm run eval:live -- --base http://127.0.0.1:3000 --excerpt lib-acoustic-a --style chill --ids rawaudio,bars --start 10 --out .cache/eval/local-live.json
```

Read the health result, fired-beat F, motion and luminance lock, audio correlation and clean FPS. A passing beat tracker can still drive an imperceptible effect. Check the [metric definitions](../reference/evaluation.md) and watch the passage.

- Repeat the same command with `--reanalyze` to reuse frames in `.cache/eval/live-raw/`. A renderer change needs a fresh capture.
- Use `--deep` for the predefined subset across intro, build and loud passages. Give the excerpt enough audio after each start.
- With the original `genre-hardcore-a` clip and two running builds, use `npm run eval:before-after -- --old http://127.0.0.1:3102 --new http://127.0.0.1:3101`. The fake microphone has an uncertain start offset. Compare the change in lag across builds.

## Render a report from saved data

Run `npm run report`. The [generator](../../scripts/report/build-report.ts) renders the available JSON inputs from [the report data directory](../reports/data/) into `docs/reports/audio-engine-report-<version>.html`. Open the file locally. Its build date refers to rendering. Check the source table for input dates. Older inputs can be undated.

For a new evaluation, review the private outputs first. The generator reads `eval-genres.json` for offline results and optional `live-all.json`, `live-deep.json`, `live-genre-*.json`, `before-after.json` and `agc.json` for browser results. Use the evaluation tools' `--out` argument to select matching filenames where supported. Preserve the baseline files when preparing comparisons. Check for private paths, titles and images before sharing.

Record the tested revision, source material, settings, hardware, sample rate and failures alongside the result. Add a versioned Markdown record to [Reference](../README.md#reference). Keep older measurements attached to their original versions.
