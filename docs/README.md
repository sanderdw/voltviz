# VoltViz documentation

**New to VoltViz?** [Play a track](tutorials/first-session.md). **Investigating a false kick?** [Listen to the exact passage](how-to/tune-detections.md). **Looking for measurements?** [Go to the audio reports](#audio-reports).

This guide follows [Diátaxis](https://diataxis.fr/). Choose a tutorial to try something for the first time, a how-to guide to complete a task, reference to look up a fact, or explanation to understand a design decision.

<a id="tutorial"></a>

## Tutorials

| Start here | What you will see |
| --- | --- |
| [Play a track and save your first visualizer](tutorials/first-session.md) | Two visualizers respond to one source. |
| [Hear the drums disappear and return](tutorials/inspect-a-track.md) | The waveform continues through a four-second gap in the Kick lane. |
| [Read a beat score](tutorials/read-a-report.md) | A detector can find every labeled kick and still flash too often. |

## How-to guides

**Playback and tuning**

- [Connect Music Assistant, capture sound, share a link or troubleshoot playback](how-to/playback.md)
- [Tune detections, correct markers and export a profile](how-to/tune-detections.md)
- [Check kick accuracy, processing cost and latency](how-to/check-audio.md)
- [Evaluate your music and build a report](how-to/evaluate-music.md)

**Development**

- [Set up a checkout and submit a change](../CONTRIBUTING.md)
- [Add a visualizer](how-to/add-a-visualizer.md)
- [Map audio to motion](how-to/audio-reactivity-patterns.md)
- [Draw a 2D visualizer](how-to/2d-visualizers.md)
- [Build a 3D environment](how-to/3d-environments.md)
- [Profile rendering](how-to/profile-rendering.md)

## Reference

- [Settings, URL parameters, controls, requirements and privacy](reference/settings.md)
- [Audio events, timing and tuning controls](reference/audio.md)
- [Renderer examples and signal mappings](reference/renderers.md)
- [GPU measurements for three scenes](reference/gpu.md)
- [Repository layout, commands and container tags](reference/development.md)
- [Evaluation metrics and data sources](reference/evaluation.md)

### Audio reports

Each entry records a particular experiment. Check the version and test material before comparing results. For interactive charts, download or clone the repository and open the HTML files in a browser.

| Question | Measurement record | Supporting material |
| --- | --- | --- |
| Does bass alone trigger a kick? | [Calm music and percussion](reference/reports/percussion.md) | [Kick audit](../scripts/eval/audit-kicks.ts) |
| What changed processing cost and latency? | [CPU, callback timing and delivery](reference/reports/performance.md) | [Benchmark](../scripts/eval/bench-audio.ts) |
| Did music styles generalize? | [0.30.0 genre study](reference/reports/0.30.0.md) | [Interactive report](reports/audio-engine-report-0.30.0.html) · [Recorded inputs](reports/data/) |
| Did a shared clock improve timing? | [0.23.0 mix study](reference/reports/0.23.0.md) | [Interactive report](reports/audio-engine-report.html) · [Spectrograms](reports/assets/) |

## Explanation

- [How a sample reaches the screen](explanation/signal-path.md) and [animated walkthrough](explainer/how-voltviz-hears-the-beat.html)
- [Why bass, kicks and beats can disagree](explanation/detection.md)
- [Where latency comes from](explanation/latency.md)
- [Why VoltViz replaced its beat detectors](explanation/rewrite.md) and [conference slides](presentation/ai-as-audio-engineer.html)
- [What the visual studies demonstrate](explanation/visual-studies.md)
- [What the visualizer redesigns taught us](explanation/design-lessons.md)

[Project home](../README.md) · [Release history](../CHANGELOG.md) · [Security policy](../SECURITY.md) · [Third-party credits](../THIRD_PARTY_NOTICES.md)
