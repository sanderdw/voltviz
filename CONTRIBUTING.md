# Contribute to VoltViz

## Setup

Use Node.js 22.18 or newer. CI and Docker use Node 26. From the repository root, install the dependencies and Playwright's Chromium, then start the development server.

```sh
npm install
npm run test:install
npm run dev
```

Open [VoltViz](http://localhost:3000) or [Tuning Studio](http://localhost:3000/studio/). If Chromium needs system libraries on Linux, run `npx playwright install-deps chromium`.

## Choose a workflow

- **Visualizers** — [Scaffold and test a visualizer](docs/how-to/add-a-visualizer.md). Follow the [visualizer skill](.github/skills/adding-visualizer/SKILL.md) and [audio mapping guide](docs/how-to/audio-reactivity-patterns.md). Compare your result with the [2D](docs/how-to/2d-visualizers.md) or [3D](docs/how-to/3d-environments.md) examples. Run `npm run eval:live -- --ids <id>` and check that it passes.
- **Audio** — [Check detections and latency](docs/how-to/check-audio.md). For music from your own library, [prepare and evaluate excerpts](docs/how-to/evaluate-music.md). Keep personal manifests and recordings local.
- **Documentation** — Choose the reader's goal in the [documentation index](docs/README.md). Write a guided exercise, a procedure, a factual reference or a design explanation. Link the page from the index. Keep recorded results with their dates, inputs and limitations.

## Before you open a pull request

Add a line under `[Unreleased]` in the [changelog](CHANGELOG.md) for changes users or contributors will notice. Keep the patch focused and describe how you verified it in the pull request.

```sh
npm run lint
npm run knip
npm run test:unit
npm test
npm run build
```

The browser tests start their own server on port 3100. The architecture tests check the separation between the app, renderers and audio engine.

## Other scripts

See the [command reference](docs/reference/development.md#commands) for evaluation, previews, reports and promo assets.

## Project structure

Use the [source map](docs/reference/development.md#source-layout) to find the layer responsible for a change.

## Docker image and CI

To test the production image locally, run the commands below and open [localhost on port 8080](http://localhost:8080).

```sh
docker build -t voltviz .
docker run --rm -p 8080:80 voltviz
```

For a release, bump the version in `package.json` and prepare its changelog entry. On main, CI publishes a new version after checks pass. Version tags are immutable. See [container publication](docs/reference/development.md#container-publication) for release candidates, architectures and branch rules.

## Third-party code, assets and data

Check the license before adding code, shaders, images or data. MIT, BSD, ISC, Apache-2.0, CC BY, CC0 and public-domain contributions can be compatible. Credit the source and license at the top of the file and in [third-party notices](THIRD_PARTY_NOTICES.md).

Check each author's terms. Shadertoy defaults to CC BY-NC-SA 3.0 unless the author specifies otherwise. Only public CodePen pens carry the default MIT license. NonCommercial or ShareAlike material needs maintainer approval and an entry under “Not covered by the MIT license”. The build includes npm dependency licenses in `third-party-notices.txt` automatically.

## Reporting security issues

Follow the [private reporting instructions](SECURITY.md). Keep security issues out of public tickets.
