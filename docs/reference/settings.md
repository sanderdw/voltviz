[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Live settings and playback controls

The [URL state](../../src/app/useAppState.ts) stores the selected look and non-default settings. The [registry](../../src/visualizers/registry.ts) maps visualizer IDs to picker entries.

## URL parameters

| Parameter | Description | Default |
|-----------|-------------|---------|
| `viz` | Visualizer id (e.g. `tunnel`, `polysphere`, `fractalorb`) | `pinmirrors` |
| `shot` | Name of a [camera view](#camera-view) available in the selected visualizer | Auto |
| `look`, `palette`, `figure`, … | The visualizer's [own settings](#visualizer-settings) | Auto |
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
| `artwork` | `0` turns off **Settings → Sendspin artwork** for all visualizers. The player still shows the cover and uploaded images still work. | on |

## Visualizer settings

The top of **Settings** shows what belongs to the visualizer on screen: its **Camera view**, looks, colors, figures and files of your own. A change starts the visualizer again with the usual transition. **Auto** leaves the choice to the visualizer, which usually changes it with the music.

VoltViz remembers these settings for every visualizer while you switch or shuffle. The address carries those of the visualizer on screen, so a link such as `?viz=nixieclock&look=walnut&figure=coil` shares them. **Reset to Defaults** clears them. An uploaded image or logo stays in memory on this device: it is not part of the link and is gone after a reload.

Each visualizer declares its settings as `options` in its [module](../../src/visualizers/impl/).

## Shuffle visualizers

Open the visualizer picker and select the shuffle icon on two or more cards. Choose how often to switch, then select **Start shuffle**. If the current visualizer is outside the selection, VoltViz switches to the first one you picked. The timer starts when audio is active.

Select **Stop shuffle** in the picker or turn off **Settings → Shuffle** to clear the selection and keep the current visualizer playing. Turn **Settings → Shuffle** back on with no selection to shuffle all visualizers.

## Camera view

Open **Settings → Camera view** while a visualizer with multiple angles is playing. **Auto** follows the scene's usual camera changes. To stay on an angle you like, click **Hold current view** or select a view by name. The lighting, animation and movement within that view continue. Choose **Back to Auto** or select **Auto** to resume switching.

VoltViz remembers each visualizer’s selection while you switch or shuffle during a session. Copy the address to share the active selection. For example, `?viz=hextide&shot=plan` holds the overhead view while the columns and colours keep changing with the music. Returning to **Auto** removes `shot` from the address. Unsupported views fall back to **Auto**.

<details>
<summary>Camera names for shared links</summary>

| Visualizer | `viz` | `shot` values |
| --- | --- | --- |
| Ferrofluid | `ferrofluid` | `front`, `slant`, `low`, `macro`, `high`, `rim` |
| Nixie Clock | `nixieclock` | `front`, `slant`, `low`, `along`, `macro`, `high`, `pair` |
| VU Meter 3D | `vumeter3d` | `pair`, `slant`, `low`, `left`, `right`, `macro` |
| Split Flap | `splitflap` | `wide`, `left`, `low`, `macro`, `high`, `skim` |
| Ink Marbling | `inkmarbling` | `sheet`, `slant`, `drift`, `close` |
| Event Horizon | `eventhorizon` | `tilt`, `edge`, `high`, `dive`, `over`, `rim`, `far` |
| Fault Cathedral | `faultcathedral` | `side`, `nave`, `floor`, `gallery`, `rift` |
| Code Rain | `coderain` | `aisle`, `hall`, `orbit`, `rise`, `skim`, `crane`, `macro` |
| Smoke Rings | `smokerings` | `stage`, `low`, `axis`, `fixture`, `rim` |
| Eclipse Rings | `eclipserings` | `stage`, `rim`, `low`, `plan`, `halo` |
| Pendulum Wave | `pendulumwave` | `stage`, `end`, `macro`, `plan`, `low` |
| Prism Bloom | `prismbloom` | `stage`, `plan`, `low`, `macro`, `side` |
| Arc Loom | `arcloom` | `stage`, `comb`, `low`, `axis`, `macro` |
| Hex Tide | `hextide` | `stage`, `skim`, `plan`, `macro`, `slope` |
| Murmuration | `murmuration` | `wide`, `mirror`, `tele`, `inside`, `under`, `reeds` |
| Lamp Theatre | `lamptheatre` | `stage`, `house`, `dancer`, `left`, `right`, `lamp`, `side`, `sky` |
| Cymatics Sand Plate | `cymatics` | `top`, `tilt`, `low`, `macro`, `detail` |
| Caustics Pool | `caustics` | `top`, `near`, `tilt`, `skim`, `under`, `deep`, `up` |
| Kinetic Pin-Mirrors | `pinmirrors` | `stage`, `plan`, `wall`, `macro`, `skim`, `under`, `low`, `side`, `reverse` |
| Tesla Coil | `teslacoil` | `stage`, `low`, `front`, `solo`, `crown`, `ladder`, `rim`, `impact`, `globe` |
| Pulsar | `pulsar` | `pulsar`, `magneto`, `limb`, `ring`, `eclipse`, `wide`, `wings`, `cellstar` |
| Cyber City | `cybercity` | `canyon`, `puddle`, `skyway`, `facade`, `rooftop`, `overfly`, `vertigo` |
| Disney Drone Show | `disneydroneshow` | `lake`, `bank`, `canopy` |
| Defqon Mainstage | `defqonmainstage` | `wide`, `crane`, `pit`, `aerial`, `deck`, `anthem` |
| Fluid Smoke | `fluidsmoke` | `wide`, `macro`, `low`, `drift` |
| Cyber Grid Canvas | `cybergridcanvas` | `front`, `angle`, `close` |
| Circular | `circular` | `hero`, `top`, `low`, `macro`, `orbit` |
| Tunnel | `tunnel` | `rail`, `walkway`, `crown`, `skim`, `rear`, `tele` |
| Cosmic Particles | `cosmicparticles` | `tilt`, `face`, `edge`, `core`, `arm`, `wide`, `tail` |

</details>

In **Cymatics Sand Plate**, you can also hold one instrument while the camera moves. Add `&plate=brass` for the tongue drum, `&plate=lacquer` for the vinyl record, `&plate=glass` for the radio dial or `&plate=violin` for the spruce top. Omit `plate` to cycle through all four.

## Playback controls

**Local File** has play, pause, seek, mute and volume. **Radio** has stop, mute and volume. Select the current source in the header to switch. **Settings → Visual timing** adjusts event timing for this session by up to 250 ms in either direction. A live event can only appear after detection.

### Sendspin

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

The app analyzes audio locally. Local files stay on your device. Internet radio connects directly to the chosen playlist and station servers. Saving a station stores its URL and label in local browser storage. A Sendspin or Music Assistant connection exchanges playback data with the selected server. The self-hosted application sends no usage statistics. The public voltviz.com deployment adds [Plausible](https://plausible.io) for cookie-free counts of starts and visualizer selections.

[Connect a source or resolve a playback problem](../how-to/playback.md)
