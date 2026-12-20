# VoltViz

Turn music from system audio, a local file, internet radio, a microphone or a [Music Assistant](https://music-assistant.io) player into real-time visuals in your browser. Music Assistant connects through [Sendspin](https://www.sendspin-audio.com).

[![VoltViz](images/voltviz-poster.png)](https://voltviz.com)

## Run VoltViz

Open [voltviz.com](https://voltviz.com) and choose an audio source. Pick **System Audio** to share a tab or screen, **Sendspin** to connect Music Assistant, or [play a local file or station](docs/how-to/playback.md#play-a-local-file). To start with music already playing, open the [demo server](https://voltviz.com/?sendspin=https://sendspin-demo.voltviz.com) and click **Connect**.

For Home Assistant, [add the VoltViz App repository](https://github.com/sanderdw/hassio-addons) and install the app.

[![Add the VoltViz repository to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fsanderdw%2Fhassio-addons)

For Docker, run the following command and open [localhost on port 8080](http://localhost:8080).

```sh
docker run --rm -p 8080:80 ghcr.io/sanderdw/voltviz:latest
```

[Run from source](CONTRIBUTING.md#setup) · [Open the documentation](docs/README.md)

## Visualizers

Choose from more than 60 visualizers. The filmed 3D scenes include Tesla Coil, Kinetic Pin-Mirrors, Cymatics Sand Plate and six [kinetic light installations](docs/reference/renderers.md#kinetic-light-installations) including Eclipse Rings, Pendulum Wave and Prism Bloom. You can also try particle fields, festival stages, retro screens, shaders and artwork displays. Every scene runs in WebGL or Canvas, so it also works on plain-http installs and in Firefox. Shuffle changes the scene on a timer. [Try two visualizers with the same track](docs/tutorials/first-session.md) or [browse examples](docs/reference/renderers.md).

For scenes with multiple angles, open **Settings → Camera view**. Keep **Auto** for the usual camera changes, select a specific angle or click **Hold current view** to stay on the one you see. [Camera settings and shared links](docs/reference/settings.md#camera-view)

## How to connect Music Assistant

Choose **Sendspin**, enter your server address and click **Connect**. Select VoltViz as the player in Music Assistant. [Connection steps and server examples](docs/how-to/playback.md#connect-music-assistant)

## How to link to a visualizer and its settings

Choose a visualizer, adjust the settings and copy the address. [See example links](docs/how-to/playback.md#share-a-visualizer).

## Troubleshooting

[Resolve playback, browser permission and GPU issues](docs/how-to/playback.md#troubleshoot-playback-and-graphics).

## Reference

### URL parameters

[Visualizer IDs, settings, defaults and server links](docs/reference/settings.md#url-parameters)

### Playback controls

[Player controls and Home Assistant features](docs/reference/settings.md#playback-controls)

### Requirements

[Browser, GPU and server requirements](docs/reference/settings.md#requirements)

## How it works

The audio engine analyzes sound locally and shares its timing and spectrum with the active visualizer. [Follow a sample to the screen](docs/explanation/signal-path.md) or [watch the animated walkthrough](docs/explainer/how-voltviz-hears-the-beat.html).

## Further reading

Explore the [tutorials](docs/README.md#tutorials), [how-to guides](docs/README.md#how-to-guides), [reference and reports](docs/README.md#reference) and [design explanations](docs/README.md#explanation).

## Privacy

Audio analysis runs in your browser. The hosted site counts audio starts and visualizer choices using self-hosted Plausible. [Network and privacy details](docs/reference/settings.md#privacy)

## Contributing

See the [contribution guide](CONTRIBUTING.md) for setup, checks and releases. Use the [security policy](SECURITY.md) to report security issues privately.

## License and credits

MIT © 2026 VoltViz Contributors, see [LICENSE](LICENSE). Some visualizer shaders keep their own (non-commercial) license.

Thanks to [@sabosugi](https://x.com/sabosugi) for the visuals, [imoss](https://github.com/ledhieu/imoss) by ledhieu for the Moss Ball shaders, kuvkar for the Flame shader, and JKU Linz for the [Beat This!](https://github.com/CPJKU/beat_this) model behind AI Beat Tracking. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
