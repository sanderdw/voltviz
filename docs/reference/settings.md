[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Live settings and playback controls

The [URL state](../../src/app/useAppState.ts) stores the selected look and non-default settings. The [registry](../../src/visualizers/registry.ts) maps visualizer IDs to picker entries.

## URL parameters

| Parameter | Description | Default |
|-----------|-------------|---------|
| `viz` | Visualizer id (e.g. `tunnel`, `polysphere`, `fractalorb`) | `pinmirrors` |
| `sensitivity` | Audio reactivity multiplier (0.1–3.0) | `1.0` |
| `speed` | Animation speed multiplier (0.1–3.0) | `1.0` |
| `hueShift` | Color shift in degrees (0–360) | `0` |
| `scale` | Element scale multiplier (0.5–3.0) | `1.0` |
| `skin` | Interface skin, `modern`, `win95`, `winamp` or `crt` | `modern` |
| `agc` | `1` enables Auto Gain (normalizes quiet inputs such as a microphone) | off |
| `aibeat` | `1` enables AI Beat Tracking (keeps beat grid aligned and uses extra CPU) | off |
| `style` | Music style for the beat tracking. Choices include `electronic` (house, techno, trance), `hard` (hardstyle, hardcore), `bass` (dubstep, drum & bass, trap, half-time pulse), `hiphop`, `band` (rock, pop, live band), `chill` (acoustic, ballads) | `auto` |
| `shuffle` | `1` switches to a random visualizer at an interval | off |
| `shuffleTime` | Shuffle interval in seconds, `15`, `30`, `60`, `120`, `300` or `600` | `60` |
| `shufflePool` | Comma-separated visualizer ids to shuffle between | all |
| `transition` | How visualizers switch, `crossfade`, `quickcut` or `instant` | `crossfade` |
| `sendspin` | Server URL to prefill the Sendspin connection dialog | none |

[Arc Loom and Hex Tide](renderers.md#kinetic-light-installations) also accept `shot`, `figure` and `look`. For example, `?viz=hextide&shot=plan` holds the overhead camera while the columns and colours keep changing with the music.

## Playback controls

| Control | Available behavior |
| --- | --- |
| Now playing | Artwork, title, artist and album. An empty player shows **Nothing playing**. |
| Status | Paused, stopped or reconnecting with the attempt count out of ten |
| Progress | Elapsed and total time with seeking if the server supports it. Streams can display **LIVE**. |
| Transport | Previous, play or pause, stop, next, volume, mute, shuffle and repeat |
| Tab | Hides the bar while retaining the title. Clicking restores it. |

The Home Assistant sidebar app also uses Music Assistant's API. **Start** offers playlists with favorites first, recently played items and search. Play on an empty queue opens the same list. **Queue** lists current and upcoming tracks and allows jumping to one. **Favorite** adds the track to Music Assistant favorites. These controls are exclusive to the sidebar integration.

## Requirements

| For | You need |
|-----|----------|
| Visualizers | A browser with WebGL2 and hardware acceleration (any current Chrome, Edge, Firefox or Safari), on `http://` or `https://` |
| Microphone / System Audio | A page on `https://` or `localhost` (on plain `http://`, use Sendspin) |
| Music Assistant | Version 2.10.7 or newer. Older versions close the connection during the handshake |
| The `sendspin` CLI demo server | Version 9.1 or newer |

VoltViz uses `@sendspin/sendspin-js` 6.x, which speaks the encrypted Sendspin protocol of `aiosendspin` 10.x.

## Privacy

The app analyzes audio locally. A Sendspin or Music Assistant connection exchanges playback data with the selected server. The self-hosted application sends no usage statistics. The public voltviz.com deployment adds [Plausible](https://plausible.io) for cookie-free counts of starts and visualizer selections.

[Connect a source or resolve a playback problem](../how-to/playback.md)
