[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Repository map and commands

## Source layout

Paths are relative to the repository root.

| Path | Responsibility |
| --- | --- |
| `src/audio/core/` | Deterministic analysis in TypeScript with no app, DOM or renderer imports |
| `src/audio/host/` | Worklet, fallback processor, shared analysis host, display analyzers and message types |
| `src/audio/neural/`, `public/models/` | Worker and local Beat This! model. See the [model notice](../../public/models/NOTICE.md). |
| `src/audio/AudioEngine.ts`, `src/audio/types.ts` | Audio graph, frame delivery and renderer-facing contract |
| `src/visualizers/impl/`, `lib/`, `runtime/` | Renderer modules, reusable drawing and audio helpers, shared frame loop, resize and QA probe |
| `src/visualizers/registry.ts` | IDs, names and picker order |
| `src/app/`, `src/skins.ts` | React shell, picker, settings, Sendspin, URL state and skin styles |
| `src/studio/`, `studio/index.html` | Separate tuning client, waveform, player and analysis worker |
| `src/data/`, `src/images/` | Map data, previews and icons |
| `tests/`, `tests/unit/`, `tests/fixtures/` | Playwright, Vitest and reference annotations |
| `scripts/eval/`, `scripts/report/` | Evaluation tools and HTML report builder |
| `scripts/templates/`, `scripts/promo/` | Renderer templates and promotional material |
| `nginx/default.conf` | Static server configuration for the image |

The app owns the visualizer host. Visualizers consume audio types and frame data. The [architecture tests](../../tests/unit/architecture.test.ts) check import boundaries.

## Commands

| Command | Result |
| --- | --- |
| `npm run dev` | Main app on port 3000 and studio under `/studio/` |
| `npm run build`, `npm run build:studio` | Main site in `dist/`, then the separate studio in `dist/studio/` |
| `npm run preview`, `npm run clean` | Serve the built site or remove `dist/`, respectively |
| `npm run lint`, `npm run knip` | Type check and unused-code check |
| `npm run test:unit`, `npm test` | Unit and browser tests. Playwright uses port 3100 by default. |
| `npm run new:viz`, `npm run capture:previews` | Scaffold a visualizer or generate picker images |
| `npm run eval:prepare`, `npm run eval:beats` | Prepare local clips and score the engine offline |
| `npm run eval:live`, `npm run eval:before-after` | Measure the running renderer or compare two running builds |
| `npm run report` | Render existing evaluation data as a versioned HTML reference |
| `node scripts/eval/audit-kicks.ts`, `node scripts/eval/bench-audio.ts` | Count attacks or measure CPU cost and delivery timing |
| `npm run make:og-image`, `npm run promo -- <stage>` | Build the sharing image or run a promo stage (`track`, `cover`, `record`, `edit`, `stills`, `all`) |

## Container publication

The [CI workflow](../../.github/workflows/ci.yml) checks the source before building images for `linux/amd64` and `linux/arm64`.

| Trigger | Result |
|---------|--------|
| Push to `main` | Published to `ghcr.io/sanderdw/voltviz` as `latest`, `main` and `sha-<commit>` |
| Push to `main` with a new `package.json` version | Also published as that version, and a `v<version>` GitHub release is created from `CHANGELOG.md` |
| Push to a release branch (named like `1.2.3`) | Published as `<package.json version>-rc` and `sha-<commit>` |
| Push to any other branch, pull request from a fork | Build only |
| Manual run | Same as a push to the selected branch |

The default Docker target, `web`, serves VoltViz at `/` and Tuning Studio at `/studio/`. The Home Assistant add-on uses the `visualizer` target, published separately as `<version>-ha` for releases and `<version>-rc-ha` for release candidates. This target contains no Studio files. To test it locally, use `docker build --target visualizer -t voltviz-ha .`.

Each version tag is immutable. A version publishes only when the corresponding Git tag does not yet exist.

[Contributor setup and release steps](../../CONTRIBUTING.md)
