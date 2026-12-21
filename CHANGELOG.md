# Changelog

## [Unreleased]

## [0.51.0] - 2026-12-21

### Visualizers
- Give the VU Meter more headroom on loud music. The needles now damp brief peaks, return to zero in silence and leave the scale markings clear.
- Data Dashboard now shows live band levels and overall RMS instead of preset percentages. Meters return to zero in silence. Removed the decorative play and pause icons below the equalizer.
- Keep changes in loud passages visible in Liquid Smoke, Inside Quantum, Smoke Rings, Eclipse Rings, Pendulum Wave, Prism Bloom, Arc Loom, Hex Tide and Fault Cathedral. Beat hits retain their original strength.

### Sendspin
- Choose **Visualize only** before connecting or from **Audio output**. This device stays silent even if another player unmutes the group. Speaker volume and mute no longer change the signal used for beat detection.
- Play in sync with other speakers by default. Adjust output delay for external speakers, with the same compensation applied to the visuals. **Stream details** shows audio format, clock status, sync error, output latency and resyncs.
- Use the bar for this device's volume. Open the speaker button for group volume, mute, Switch group and Leave group. Repeat skips modes the server does not offer.
- Set a player name, pair with servers that display a code request, and reuse the last standalone server address. The player keeps the last track visible during connection loss and offers **Reconnect** after automatic retries.
- Enable **Keep screen awake** on supported displays and follow track progress on the lock screen in browsers with Media Session support.

### Radio
- Keep station names when opening M3U playlists with a space after the comment marker, including lists from Webradiostreams.nl.

## [0.50.1] - 2026-12-20

### Music Assistant & Sendspin
- Connect Sendspin directly through Music Assistant 2.11's authenticated Ingress `/sendspin` proxy with a persistent, VoltViz-namespaced `ingress_client_key` shared with the Music Assistant API WebSocket (falling back to the add-on proxy on older Music Assistant versions).
- Start Music Assistant's API connection in parallel with Sendspin and pair the web player via `sendspin/pair_web_player` so encrypted sessions upgrade cleanly for every user role.
- Save default player visibility settings at most once per browser player ID and stop retrying immediately when the signed-in user lacks player-configuration permissions.
- Fall back to the Music Assistant queue item's artwork whenever Sendspin metadata omits `artwork_url` (future-proofing for Sendspin spec #388 across both the player bar and all cover-art visualizers).
- Fix grouped-player queue synchronization so inactive local queue events no longer overwrite a group leader's queue, re-resolve active queues on group/source changes, drop 5-second queue polling, pre-skip `queue_time_updated` frames before JSON parsing, and fetch library playlists in a single request.

### Controls
- Upgrade favorites to Music Assistant 2.11's tri-state `music/favorites/set_item` (with automatic fallback for MA 2.10), add a **Dislike** button next to favorites, and stay in sync with live `favorite_updated` events.
- Add **±15s skip** controls (`seek_relative` / `player_queues/skip`), **Play next** and **Live sources** (`music/live_sources`) in the media picker, **remove item**, **clear queue**, **Autoplay** and **Crossfade** toggles in the queue panel, a **Switch group** button when advertised, and browser **MediaSession** hardware/lock-screen controls.
- Throttle volume slider updates while dragging, label group volume clearly when grouped, clamp the seek slider to `seek_max_ms`, display Music Assistant refusal reasons in the bar, avoid destructive queue replacement before queue state resolves, and hide write controls for Music Assistant 2.11 Guest accounts.

## [0.50.0] - 2026-12-20

### Audio and playback
- Choose **System Audio**, **Sendspin**, **Local File**, **Radio** or **Microphone**. You can pick a visualizer before playback and switch sources without losing your scene or settings.
- **Local File** prepares beat and drum timings on your device. Seek with the waveform, fine-tune sync in **Settings → Visual timing**, or skip preparation and play with live analysis.
- VoltViz plays the original file and analyzes longer tracks in small chunks to reduce memory use. The Sendspin client loads only when you open its connection dialog.
- **Radio** plays direct streams and stations from M3U and PLS playlists. Save stations by name and rename them on this device.
- Collapse the Local File, Radio or Sendspin player to a tab showing the current track or station.
- **Sendspin** now assumes HTTPS for bare server names. The new artwork setting lets you turn off cover art in visualizers while keeping it in the player.

### Interface
- The Modern skin uses Plus Jakarta Sans and a softly blurred, animated vinyl record behind the source chooser. You can pause the record, and it stays still with reduced motion enabled.
- The playback header keeps VoltViz visible on phones and groups the source button with the visualizer picker. **Hide UI** also hides the version number.
- Select two or more visualizers in the picker, choose an interval and select **Start shuffle**. **Stop shuffle** clears the selection and leaves the current scene playing.
- **Camera view** lets you hold an angle or return to automatic cuts. VoltViz remembers each scene’s view as you switch or shuffle.

### Visualizers added or updated since 0.39.1
- Seven new scenes join the picker — **Smoke Rings**, **Fault Cathedral**, **Eclipse Rings**, **Pendulum Wave**, **Prism Bloom**, **Arc Loom** and **Hex Tide**.
- **Cymatics Sand Plate** adds a tongue drum, vinyl record and glass radio dial. **Kintsugi** can display album art beneath the gold repairs.
- **Tesla Coil** keeps its selected flash colour through drops. The default stays blue-violet.
- **Kinetic Pin-Mirrors**, **Caustics Pool**, **Murmuration**, **Lamp Theatre**, **Pulsar**, **Cyber City**, **Defqon Mainstage**, **Fluid Smoke**, **Cyber Grid Canvas**, **Circular**, **Tunnel** and **Cosmic Particles** now let you choose camera angles.
- **Fireworks Show** adds reflections over water. **Disney Drone Show** cycles through seven formations.
- **Moss Ball**, **Trails Stream**, **Inside Quantum**, **Anunaki Sphere** and **3D Equalizer** respond more clearly to the beat and spectrum.
- **Sheet Music** uses two staves, **Sungalizer** adds peak hold and **Hex Globe** reveals more coastline. The maps are now named **Dutch Grid** and **Dutch Grid Classic**.
- **Blur Image**, **Background Image**, **Glitch Background**, **Vinyl**, **Halftone Pulse** and **Particles Stream** handle missing or changing album art more reliably.

## [0.42.0] - 2026-12-20

### Added
- [**Smoke Rings**](https://voltviz.com/?viz=smokerings) sends curling rings through four moving spotlights above black glass. The beams meet on a drop. Try a [close view of the lights](https://voltviz.com/?viz=smokerings&shot=fixture) or the [sunlit turbine hall](https://voltviz.com/?viz=smokerings&scene=hall).
- [**Fault Cathedral**](https://voltviz.com/?viz=faultcathedral) opens 32 hinged limestone slabs to the music. Sunbeams sweep through falling dust and across the nave. A drop pulls the wall apart and floods the hall with light.
- [**Eclipse Rings**](https://voltviz.com/?viz=eclipserings) spins five illuminated hoops around a mirrored sphere. Two moving lights sweep across the rings as they line up for an eclipse.
- [**Pendulum Wave**](https://voltviz.com/?viz=pendulumwave) sends each drum hit down a row of 25 chrome pendulums. Their beams swing independently and converge on the drop.
- [**Prism Bloom**](https://voltviz.com/?viz=prismbloom) opens 42 frosted glass petals in three layers. A pulse of light travels from the centre to each tip.
- **Settings → Sendspin artwork** turns cover art on or off across all visualizers. Artwork is on by default. Turning it off keeps the cover in the player and preserves uploaded images. Shared links remember the choice.
- **Settings → Camera view** offers **Auto**, a choice of named views and **Hold current view** in every visualizer with multiple angles. The app remembers your choice for each visualizer while you switch or shuffle. Shared links include the selected view.

### Changed
- [**Kintsugi**](https://voltviz.com/?viz=kintsugi) prints the current Sendspin cover across the entire plate, beneath the glossy glaze and gold repairs. Without artwork, the original ceramic surface returns.
- Updated Lucide icons, Playwright, React types, Knip, TypeScript, Vite and their dependencies.
- **Sendspin** defaults to HTTPS when you enter a bare server name such as `sendspin-demo.voltviz.com`. Explicit HTTP and WebSocket addresses still work.
- **Cymatics Sand Plate** keeps its spruce violin top and adds a hammered brass tongue drum, a vinyl record and a glass radio dial in place of the three plain plates. Snares strike alternating drum tongues, the record label shows available Sendspin cover art and the tuning needle follows the strongest note.

## [0.40.1] - 2026-12-19

### Added
- [**Arc Loom**](https://voltviz.com/?viz=arcloom) weaves the waveform into 96 glowing threads. Kicks send branching lightning along the braid, and a drop pulls it into a bright knot.
- [**Hex Tide**](https://voltviz.com/?viz=hextide) sends ripples across 3,744 glass columns. Snares strike opposite edges, and a drop sends a wave out from the centre.

Both visualizers share the lighting and camera effects of **Kinetic Pin-Mirrors**.

## [0.40.0] - 2026-12-16

### Changed
- **Fireworks Show** lights up a night sky over water. Snares draw rings, strong downbeats open double blooms, and sustained notes send golden willows across the reflections.
- **Moss Ball** ripples with the music, and **Trails Stream** carries the spectrum around its bend. **Sheet Music** draws glowing notes across two staves. The two maps are listed as **Dutch Grid** and **Dutch Grid Classic**.
- **Sungalizer** keeps its amber 2D display with clearer traces, peak hold and a compact layout. **Inside Quantum** and **Anunaki Sphere** pulse with the beat, **Hex Globe** reveals more of its coastlines and **3D Equalizer** lights up a ripple of bars from bass to treble.
- **Disney Drone Show** now cycles through seven formations over the lake. The golden Mickey silhouette, magic castle, heart and fairy dust spiral from 0.38.0 return alongside the moth, seed and orchid.

### Fixed
- **Blur Image** now shows the current track’s cover and updates it when Sendspin changes tracks. If you upload your own background, it stays in place across track changes.
- **Blur Image**, **Background Image**, **Glitch Background** and **Vinyl** show the standard cover if Sendspin artwork is missing or fails to load.
- **Halftone Pulse** and **Particles Stream** retry a cover that failed to load when it appears again later in the queue.

## [0.39.1] - 2026-12-12

Everything new since 0.37.0, combining the 0.38.0 and 0.39.0 releases.

### Added
- **Eight new visualizers**, each a filmed 3D scene that plays the track:
  - **Tesla Coil**: two coils in a concert hall play the left and right channel. Kicks strike to earth and a drop blows the fuses.
  - **Kinetic Pin-Mirrors**: a wall of 5,152 sprung mirrors that draws rings, stars, the spectrum or the waveform with light.
  - **Cymatics Sand Plate**: sand forms the vibration patterns of a played plate of brass, lacquer, glass or a violin top.
  - **Kintsugi**: a glazed plate breaks on the beat and is mended with gold.
  - **Caustics Pool**: the music shapes water, and the refracted light draws mandalas, flowers and the spectrum on the floor.
  - **Murmuration**: 65,536 starlings over a Dutch polder at dusk, flying the shape of the last ten seconds of the song.
  - **Lamp Theatre**: a shadow puppet stage lit by a single flame, where the puppets play the track.
  - **Liquid Smoke**: smoke rings in a sheet of coloured light. On a drop a second train of rings collides with the first.

### Changed
- **Kinetic Pin-Mirrors** is the new default visualizer.
- **Tunnel**, **Circular**, **Cosmic Particles**, **Cyber Grid Canvas**, **Fluid Smoke**, **Disney Drone Show**, **Cyber City** and **Defqon Mainstage** are rebuilt from scratch as filmed scenes with their own camera shots and drops. Defqon Mainstage no longer has a crowd.
- Most new and rebuilt scenes accept URL parameters such as `?shot=`, `?look=` or `?palette=` to hold one camera or look.
- The audio engine uses less CPU, and less during silence.

### Fixed
- Steady bass, soft chords and acoustic strums no longer trigger kick effects as often. The **Acoustic, chill, ballads** style is stricter still.
- Turning on AI Beat Tracking during playback no longer shifts the beat.
- Crossfading into **Circular** no longer leaves the old visualizer on screen on slow GPUs.
- **Caustics Pool** and **Kinetic Pin-Mirrors** no longer freeze on a drop.

### Removed
- The **Psychedelic Skull** visualizer. Links to it open the default visualizer.

## [0.37.0] - 2026-12-08

### Changed
- **Pulsar, Oscilloscope, Daybreak and Blob Tracker now render with WebGL2 instead of WebGPU**, so they work on plain-http pages (a self-hosted VoltViz or Home Assistant at an `http://` address), in Firefox and on browsers without WebGPU. They look the same: with the same seed and audio, Pulsar, Daybreak and Oscilloscope render pixel-identical frames to the WebGPU versions, and Blob Tracker differs only by the frame-to-frame jitter its tracker already had. They are also faster: less GPU time per frame in every scene measured (Blob Tracker about 4×), and less CPU time per frame. The picker no longer tags them "(WebGPU)".
- **Oscilloscope stays phosphor green.** It no longer swaps to a blue, cyan or amber tube now and then on a mode change; the colour only changes with the hue setting (or `?phosphor=`).
- **Fourteen heavy visualizers are faster and look the same.** The same frames render with less wasted work per pixel or per frame (skipped back faces, buildings and steps that cannot add anything, per-frame constants moved out of the shaders, one draw instead of hundreds, repainting only what changed). With the same seed and audio, every frame checked matches the old one to within a couple of colour levels on at most a few pixels. GPU + CPU time per frame at 1920×1080 on an Intel N-series laptop GPU:

  | Visualizer | Before | After |
  |---|---|---|
  | Fractal Orb | 174 ms | 53 ms |
  | Cyber City | 103 ms | 61 ms |
  | Inside Quantum | 80 ms | 71 ms |
  | Laser Show | 62 ms | 24 ms |
  | Shambhala | 53 ms | 49 ms |
  | Holo Blinds | 42 ms | 33 ms |
  | Aurora Waves | 39 ms | 32 ms |
  | Anunaki Sphere | 32 ms | 22 ms |
  | Aurum Leaf | 30 ms | 14 ms |
  | Trails Stream | 28 ms | 24 ms |
  | Hex Globe | 18 ms | 8.6 ms |
  | MS Defrag | 14 ms | 0.3 ms |
  | Glitch Databend | 11 ms | 6.5 ms |
  | CRT Terminal | 10.4 ms | 10.1 ms |

## [0.36.1] - 2026-12-02

### Changed
- Updated dependencies: `@sendspin/sendspin-js` 6.1.0 (keeps buffered audio before `from_timestamp` on `stream/clear` so replacing the next track no longer silences the end of the current track), `lucide-react` 1.86.0, `vite` 8.4.1, `@vitejs/plugin-react` 6.3.1, `vitest` 5.1.2, `playwright` 1.65.2, `knip` 6.50.0, and type definitions; `nginx` 1.31.10 (`CVE-2026-132779`) in the Docker image.
- Sendspin URL dialog and visualizer picker now use the native `<dialog>` element (`showModal()` with light-dismiss, Escape/back-gesture dismissal, focus containment and restoration).

### Fixed
- Pressing Enter in the Sendspin URL dialog while composing text with an IME no longer submits prematurely.
- The CRT skin's flicker animation now respects `prefers-reduced-motion`, and retro skin range sliders now render consistently in Firefox with visible keyboard focus outlines.

### Internal
- Updated `actions/setup-node` to `v7.2.0` in CI.
- Targeted ES2023 and replaced spread-then-sort copies with `toSorted()` and deep-clone JSON round-trips with `structuredClone()`.

## [0.36.0] - 2026-11-23

### Changed
- **VoltViz no longer contains any tracking.** The Matomo snippet is gone from the page, so the Docker image, the Home Assistant app and self-hosted installs send nothing anywhere. Until now every install reported its visits to the Matomo server behind voltviz.com.
- The app reports usage only to a `window.voltvizStats` hook that a deployment may define itself: once when audio actually starts and once per visualizer picked while it runs, with the audio source. Page loads and shuffle steps are not reported. Without the hook, nothing happens.
- The nginx config includes `/etc/nginx/site.d/*.conf` inside its server block (empty in the image), for a deployment's own additions. voltviz.com uses it for its Plausible statistics.
- Updated dependencies: lucide-react 1.78, knip 6.48, vitest 5.1.1 and the locked versions of their dependencies; nginx 1.31.9 in the Docker image.

## [0.35.3] - 2026-11-17

### Changed
- The Docker image is published only after the checks pass. The `<version>` image tag is written once, from `main`, together with a `v<version>` GitHub release; release branches publish `<version>-rc` instead.

### Internal
- CI and the image build are one workflow (`ci.yml`) that runs once per push. The image builds the site once instead of once per platform under emulation, actions are pinned to commits and kept current by Dependabot, and a failed Playwright run uploads its report.

## [0.35.2] - 2026-11-17

### Changed
- Updated dependencies. `@sendspin/sendspin-js` 6.0.0 speaks the Sendspin 1.0 release-candidate protocol and requires `aiosendspin` 10.x on the server: **Music Assistant 2.10.7 or newer**. Older Music Assistant versions close the connection during the handshake.
- A Sendspin server URL may also be given as `ws://` or `wss://`.

### Fixed
- Disconnecting from Sendspin releases the player's audio output instead of keeping it open.

### Internal
- The README covers running and using VoltViz only; the script list, project structure and Docker/CI details moved to `CONTRIBUTING.md`.
- `App.tsx` only composes the app: the Sendspin session (`useSendspin`), the shuffle timer (`useShuffle`) and usage events (`analytics.ts`) have their own modules.
- Visualizers receive an app-owned `TrackMetadata`; only `src/audio/sources` imports the Sendspin SDK.
- Every skin-specific style is in `skins.ts`; the components no longer branch on the active skin.
- The log-mel front end and resampler moved to `audio/core`, which now imports nothing outside itself.
- `tests/unit/architecture.test.ts` checks the layering (app → visualizers → audio types; `audio/core` pure), and TypeScript reports unused locals.
- `npm run knip` (also in CI) reports unused files, exports and dependencies.
- Removed dead code and the `src/visualizers.ts` re-export; the visualizer picker moved to `src/app`.

## [0.35.1] - 2026-10-17

### Changed
- New default artwork for the visualizers that show a picture before a track's cover arrives (Vinyl, Background Image, Blur Image, Glitch Background, Particles Stream).
- **Vinyl** crops a non-square image to its centre instead of squashing it.
- The upload and style buttons of a visualizer start hidden behind its eye button, so a fresh app shows only the visualizer.
- Updated dependencies.

### Fixed
- Hide UI also hides the upload and style buttons of visualizers.
- The WebGPU visualizers explain that they need HTTPS or localhost when opened over plain http, instead of suggesting another browser ([#35](https://github.com/sanderdw/voltviz/issues/35)).

## [0.35.0] - 2026-10-16

### Added
- **Pulsar (WebGPU)**: a black-and-white space montage cut to the beat: a pulsar and its magnetosphere, eclipses, a sunrise over a planet, a beam through curtains of gas and a cellular star in front of the Milky Way.

### Changed
- Updated dependencies.

## [0.34.0] - 2026-10-14

### Added
- **Oscilloscope (WebGPU)**: an analog CRT scope drawn by a simulated electron beam, with phosphor afterglow.

### Changed
- Updated dependencies.

## [0.33.0] - 2026-10-11

### Added
- **Blob Tracker (WebGPU)**: the first WebGPU visualizer.
- **Daybreak (WebGPU)**: soft light geometry in a two-tone film look (sun burst, stars, ribbons, beacon cones, a dawn horizon).


## [0.32.0] - 2026-10-04

### Added
- **Laser Show**: mirrored laser emitters fan beams and wide smoky beams through a hazy room, with looks that follow the beat, the mids and the highs.
- **Kaleidoscope**: neon-edged 3D blocks tumble in a mirrored 4-, 8- or 12-fold snowflake that punches out on the beat and changes look every 16 strong beats.

### Changed
- **Vinyl**, **Glitch Background** and **Background Image** show the cover of the Sendspin track and accept an uploaded image; the separate Sendspin versions are merged into them.
- Updated dependencies.

## [0.31.1] - 2026-09-30

### Changed
- **Calm music stays calm.** On music without a steady beat (ballads, piano, soft acoustic songs), beat effects now pulse gently on the hits that stand out, at most about twice a second, instead of flashing at full strength on every note. One-off effects (switching an icon or a look, fireworks) wait for a real beat. Raw Audio shows these accents and their strength.
- Visualizers made with `npm run new:viz` scale their beat effect by the beat strength.
- Updated dependencies.

## [0.31.0] - 2026-09-29

### Added
- **Extended Sendspin controls**: progress bar with seeking, album name, a hideable player, and, when opened from the Home Assistant sidebar, Music Assistant's queue, a Start list (playlists, recently played, search) and a favorite button.
- **Mobile support**: the visualizer now works on phones, including Android.

## [0.30.0] - 2026-09-28

### Added
- **Music style** (Settings, Auto by default): tells the beat tracking what kind of music is playing. Pick House/techno/trance, Hardstyle/hardcore, Dubstep/drum & bass/trap, Hip-hop/rap/R&B, Rock/pop/live band or Acoustic/chill when the beat effects run at double or half the speed you feel. Settings also shows what the engine is following right now. Link it with `?style=`.
- **Half-time pulse**: with the Dubstep, drum & bass, trap style, beat effects follow the kick and snare of half-time beats (70 BPM at 140 BPM) instead of flashing twice as fast. The Rock style does the same when the drums are laid out that way.
- **Bar detection** with AI Beat Tracking on: the AI model now also finds the first beat of every bar, so changes that wait for a new bar (Halftone Pulse switching to its next look, Disney Drone Show changing formation) land on the "1" of the music instead of on any beat. The Rock/pop/live band style also uses it to tell half-time drums (snare on beat 3) from a normal backbeat.
- **Song changes**: VoltViz notices when a new song starts (after a pause, or when the sound and the tempo change together) and looks for the beat again instead of carrying the old song's beat into the new one. With Sendspin it uses the track change itself. This helps most when the next song has about the same tempo.

### Changed
- **Beat effects only react to what is really playing.** A beat now fires when a kick or snare is actually heard on the beat, about 20 ms after the hit, instead of on a predicted beat. When the drums stop, the beat effects stop at once instead of running on for a few seconds. The tempo is only used to ignore hits between the beats.
- **Build-ups stay calm.** Beat effects are as strong as the hit on the beat: a build-up over a pumping pad or a riser gives a faint pulse, the drop the full effect. Looks, icons and fireworks only change on a real drum hit. Raw Audio shows the beat strength.
- Beat effects on music without a steady kick drum (acoustic, piano, many rock and hip-hop songs) now also react to snare and strum hits while no steady beat is found.
- Songs with vocals, melodies or dense drums (rap, hardcore, ballads) lose the beat less often.
- Hardcore, gabber and uptempo up to 230 BPM can be followed with the Hardstyle/hardcore style.
- The explainer ([How VoltViz hears the beat](docs/explainer/how-voltviz-hears-the-beat.html)) describes the heard beats, the beat grid and the beat strength. The numbers in the 0.30.0 audio engine report predate these changes; a full refresh of the report will follow.
- Raw Audio shows more of the engine: the beat strength, the beat grid and the tempo estimate, the Music style, the half-time pulse, whether the bar comes from the AI's downbeats (the "1" is ringed and flashes), song changes and the AI's last decision.

### Fixed
- Kick, snare and hi-hat effects react the moment you hear the hit again. On some starts (seen with the microphone and system audio in Chrome) every hit arrived about a third of a second late, so effects that fire on a single hit never fired.
- Half-time drums (hits on every other beat) no longer leave the beat tracker without a tempo.
- The tempo no longer suddenly runs a third too fast or too slow on rock and pop songs.
- With AI Beat Tracking on, the tempo no longer flips between double and half speed on some songs.
- With AI Beat Tracking on, the beat less often jumps to the off-beat for a few seconds on steady dance tracks.
- After an update, the page always loads the new version; a tab that was open during the update reloads once instead of failing to load a visualizer.

## [0.23.0] - 2026-09-27

### Added
- **New audio engine.** Visualizers now react on the beat you hear instead of slightly early, follow the tempo of the music, and use less CPU: one audio pipeline for the whole app instead of one per visualizer.
- **AI Beat Tracking** (Settings, off by default): a small AI model that runs on your own device and keeps the beat in time on tricky music, such as rolling basslines or off-beat hi-hats. Uses extra CPU.
- **Auto Gain** (Settings, off by default): a quiet microphone now reacts as strongly as loud system audio.
- **Halftone Pulse** visualizer, now the default: a grid of shapes built from your image, the Sendspin artwork or a generated scene, which swells and glows on the beat.
- **Raw Audio** visualizer: shows everything the audio engine hears (beat, tempo, kicks, snares, hi-hats, loudness, frequency bands) live.

### Changed
- Beat-driven visualizers (such as Cyber City, Fireworks Show, Defqon Mainstage, Fractal Orb and Razor 1911) now flash on the beat. Cyber City's skyline no longer jumps on every kick.
- Audio Debug shows the new engine: the detected BPM, the predicted beats and the AI status.
- Glitch Background, Blur Image, Background Image and Vinyl show the standard cover until you upload an image.
- Better fit on phones and small screens: the header, the Settings panel and the visualizer picker no longer overflow, and Escape closes Settings.

### Fixed
- Switching visualizers no longer slowly leaks memory.
- Data Dashboard is drawn at the right size again after resizing the window.
- When a Sendspin connection is lost for good, VoltViz goes back to the start screen instead of showing a frozen visualizer.
- The Sendspin repeat button no longer stays greyed out on servers that support repeat.

### Removed
- The Ghost Rainbow, Neon Hex Tunnel, Festival Stage and ASCII visualizers. Links to them now open the default visualizer.

## [0.22.3] - 2026-08-31

### Added
- Open Graph / Twitter card image (`og-image.png`, 1200×630) plus `og:locale`, `og:image:*` and `twitter:image` tags, so links to voltviz.com render a proper preview. Generated by `npm run make:og-image`.
- `robots.txt`, `sitemap.xml`, `humans.txt`, `llms.txt` and `/.well-known/security.txt` (RFC 9116) served from the site root.
- Maskable 512×512 PWA icon.

### Fixed
- VoltViz no longer shares its Sendspin identity with the Music Assistant web player. `@sendspin/sendspin-js` persists the client's identity keypair in `localStorage` under fixed, un-namespaced keys (`sendspin-identity-sk`, `sendspin-psks`, ...), and `player.clientId` (the base64url public key) is the Music Assistant player id. Music Assistant's own frontend uses the same SDK with the same defaults, so when both run as Home Assistant add-ons under Ingress they are same-origin, share that key, and register as *one* MA player whose name flipped between "VoltViz" and "Web (Chrome on Windows)" every time either tab (re)connected — MA unregisters and re-creates the player on each connect of an existing client id — freezing playback whenever both tabs were open. VoltViz now passes its own `storage` adapter that prefixes every SDK key with `voltviz:`, giving it a separate, still persistent identity and therefore its own MA player. The old un-prefixed key is deliberately not migrated (under Ingress it belongs to the MA web player), so standalone (non-Ingress) deployments register as a new MA player once; the stale previous "VoltViz" player can be removed in Music Assistant's player settings.
- Icons moved from `fav/` to `public/`, so `/favicon.ico`, `/apple-touch-icon.png` and `/site.webmanifest` exist at the site root instead of being hashed into `assets/`. The manifest previously shipped empty `name`/`short_name`, a white theme color and icon paths that 404'd in production; it now uses relative paths that also work under Home Assistant ingress and is served as `application/manifest+json`.
- nginx sends `X-Content-Type-Options: nosniff` and `Referrer-Policy` headers and serves `/.well-known/` files explicitly (no SPA fallback).

## [0.22.2] - 2026-08-30

### Changed
- Dependency bumps

### Fixed
- Music Assistant 2.10.x compatibility: VoltViz now advertises `productName: 'Web Player'` so MA classifies it as a standalone web player instead of a hidden `PROTOCOL` endpoint — the player and its transport controls now appear in the MA UI.
- The player-config call runs once the player is registered (first `server/state`), verifies its result, retries up to 5 times, and sets both `hide_in_ui: false` and `expose_player_to_ha: true`.
- "Connected" is no longer reported on a bare WebSocket open: the check now requires a non-empty `serverState` (only sent post-activation), so an incompatible server shows a clear error after 10 seconds instead of looping in a silent reconnect.
- The visualizer no longer starts on a silent stream while the handshake is still pending; it starts when the server activates the player.

### Known limitations
- The Sendspin client and server move in lockstep on the encryption/pairing spec: `@sendspin/sendspin-js` 5.0.0 requires `aiosendspin` 9.x, i.e. Music Assistant 2.10.0b14 or newer (verified against MA 2.10.1). Older MA builds close the connection silently during the handshake.
- MA's web-player classification is a server-side heuristic on `product_name`; if a future MA release replaces it with an explicit flag, VoltViz should adopt that instead.
- The public demo server (`https://sendspin-demo.voltviz.com`) is being replaced by a purpose-built server on `aiosendspin` 9.x that speaks the current encrypted spec; the demo link has been broken since VoltViz 0.21.2.

## [0.22.1] - 2026-08-30

### Fixed
- VoltViz no longer disappears as a player under Music Assistant 2.10.x: MA only treats a Sendspin client as a standalone web player when `device_info.product_name` is one of its known web/app values (`Web Browser`, `Web Player`, `Mobile Application`, `PWA`). The `productName: 'VoltViz'` introduced in 0.22.0 made MA classify VoltViz as a `PROTOCOL` endpoint instead, wrapping it in a hidden auto-created "universal player" (`up…` player ids) with no controller commands — so the player never showed up in the MA UI and the transport buttons stayed disabled. VoltViz now advertises `productName: 'Web Player'`.
- The Music Assistant player-config call now runs when the player is actually registered (on the first `server/state`) instead of racing MA right after the WebSocket opens, verifies the command result, and retries up to 5 times. It also sets `expose_player_to_ha: true` alongside `hide_in_ui: false`, since MA registers web players hidden *and* not exposed to Home Assistant by default.
- "Connected" is no longer reported on a bare WebSocket open: the SDK closes the socket silently on a failed Noise handshake or activation, which previously left the UI claiming connected with no player registered. The dialog now shows "Connecting…" until the first server state arrives and reports an error if the server does not activate the player within 10 seconds.

### Known limitations
- The Sendspin client and server still move in lockstep on the encryption/pairing spec: `@sendspin/sendspin-js` 5.0.0 requires the `aiosendspin` 9.x line, i.e. Music Assistant 2.10.0b14 or newer (verified against MA 2.10.1). Older MA builds close the connection silently during the handshake.
- MA's web-player classification is a server-side heuristic on `product_name` (upstream TODO in `providers/sendspin/player.py`); if a future MA release replaces it with an explicit flag in the spec, VoltViz should adopt that instead.

## [0.22.0] - 2026-08-30

### Changed
- Dependency bumps

## [0.21.2] - 2026-08-06

### Fixed
- Sendspin player registration is now stable across page reloads and reconnects: `@sendspin/sendspin-js` 4.0.0 persists a long-lived Curve25519 identity keypair in browser `localStorage`, and `player.clientId` is the base64url-encoded public key (43 characters) that the protocol uses as the client id and Music Assistant uses as the player id — so each browser re-registers as the same player.
- Fixed TypeScript build errors with `@sendspin/sendspin-js` 4.0.0 by removing deprecated `playerId` from `SendspinPlayerConfig` and using `player.clientId`.
- Added `player.unlock()` call before connecting in `startSendspin()` to satisfy mobile browser autoplay policies and ensure seamless audio playback on mobile devices.

### Changed
- Dependency bumps
- `lucide-react` 1.31.0 and `@types/node` 26.2.0. Every other dependency was already at its latest release.
- Transitive `nanoid` lifted to 3.3.18 (via `vite` → `postcss`), clearing the high-severity ReDoS advisory GHSA-2v37-7h3g-55p8. `npm audit` now reports no vulnerabilities.

### Known limitations
- `@sendspin/sendspin-js` is deliberately held at 4.0.0. The Sendspin client and server move in lockstep on the encryption/pairing spec, so the SDK version must match the `aiosendspin` version bundled by your Music Assistant build:

  | Music Assistant | aiosendspin | Compatible `@sendspin/sendspin-js` |
  | --- | --- | --- |
  | 2.9.x stable | 6.0.5 (no encryption) | 3.x |
  | 2.10.0b13 | 7.0.0 | **4.0.0** (shipped here) |
  | 2.10.0b14 and later | 9.0.0 | 5.0.0 |

  Sendspin mode therefore requires Music Assistant 2.10.0b13. Since 4.0.0 the SDK always performs a Noise KKpsk2 handshake with no unencrypted fallback, and server-side encryption only arrived in `aiosendspin` 7.0.0, so it cannot connect to 2.9.x stable at all. Moving to `@sendspin/sendspin-js` 5.0.0 for Music Assistant 2.10.0b14+ needs no application code changes — VoltViz uses none of the pairing APIs that changed, and the `ServerStateMetadata` and `serverState.controller` shapes it reads are identical between the two versions.

## [0.21.1] - 2026-08-01

### Fixed
- Built asset URLs are now relative (Vite `base: './'`), so visualizer preview thumbnails and other bundled assets load correctly when the app is served under a path prefix such as Home Assistant ingress.

## [0.21.0] - 2026-08-01

### Added
- Visualizer gallery picker – the header dropdown is replaced by a modal with preview screenshot cards for every visualizer.
- Shuffle mode – toggle in the settings panel that switches to a random visualizer at a selectable interval (15s–10m), persisted via `shuffle`/`shuffleTime` URL params.
- Seamless crossfade between visualizers – the previous visualizer keeps rendering while the next one loads and warms up, then fades in; applies to shuffle switches and manual selection.
- Transition style setting (Crossfade / Quick cut / Instant) in the settings panel, persisted via the `transition` URL param – lighter modes for low-end hardware.
- Sungalizer visualizer – retro amber-phosphor CRT quad analyzer: 2D spectrum, 3D depth-trace waterfall, scrolling spectrogram, and oscilloscope, plus a hardware-style side panel with reactive VU needle and knobs (Canvas 2D).

### Changed
- Visualizer registration consolidated into a single manifest (`src/visualizers.ts`); new visualizers need just one entry plus a generated thumbnail.
- Dependency bumps

## [0.20.0] - 2026-06-30

### Added
- Particles Stream visualizer – flies a luma-sliced pixel-particle field of the album artwork toward the camera with afterimage motion blur; bass-reactive speed and brightness, with image upload (Three.js/WebGL).

### Changed
- Dependency bumps

## [0.19.1] - 2026-06-15

### Added
- Holo Blinds visualizer – raymarched twisting gyroid confined to a squashed sphere core with audio-reactive brightness, twist speed, and detail (Three.js/WebGL).
- Inside Quantum visualizer – full-screen KIFS fractal with volumetric raymarching, asymmetric folding, domain warping, and accumulated glow (Three.js/WebGL). Audio-reactive warp amplitude, rotation speed, and ray thickness.

### Changed
- Dependency bumps

### Acknowledgments
- Shoutout to [@sabosugi](https://x.com/sabosugi) for the nice visuals.

## [0.18.0] - 2026-05-23

### Added
- Skins system – switch the entire UI between **Modern**, **Win95**, **Winamp**, and **CRT** themes. Selectable via the `?skin=` URL parameter (e.g. `?skin=winamp`); the active skin is persisted to the URL alongside the other settings.
- ASCII visualizer – Canvas 2D audio-reactive ASCII art renderer.
- Cyber City visualizer – raymarched neon-grid cityscape flythrough with audio-driven scan pulses, fog, and dot density (Three.js/WebGL).
- Audio Debug visualizer – diagnostic view with waveform, FFT spectrum, kick detection, plus stereo correlation meter and rolling spectrogram (Canvas 2D).
- Aurum Leaf visualizer – tentacled energy bloom with particles, kick-reactive bloom bursts, and UnrealBloom post-processing (Three.js/WebGL).
- Anunaki Sphere visualizer – raymarched KIFS-folded sphere with auto-rotation and audio-reactive brightness/zoom (Three.js/WebGL).
- Trails Stream visualizer – bending tube-trail stream with blur, bloom, and audio-reactive exposure (Three.js/WebGL).
- Shambhala visualizer – voxel tunnel raymarcher with space-folding, glow, and audio-reactive exposure (Three.js/WebGL).

### Changed
- FractalOrb: refactored audio analysis and visual response for tighter reactivity.
- Vite: raised `chunkSizeWarningLimit` from 550 to 600 to accommodate the new shader-heavy visualizers.
- Dependency bumps

## [0.17.0] - 2026-05-13

### Added
- Music Assistant player visibility: Sendspin player is now automatically unhidden in Music Assistant after connecting, so it is visible in the UI.
- Moss Ball visualizer.
- Razor 1911 visualizer.

### Changed
- Updated Sendspin correction mode from `sync` to `quality-local`.
- Dependency bumps

## [0.16.0] - 2026-05-05

### Added
- Aurora Waves visualizer – raymarched fractal wave field with glowing volumetric accumulation, audio-reactive wave amplitudes, glow, and time scaling (Three.js/WebGL).
- MS Defrag visualizer – nostalgic Microsoft Defragmenter screen with cluster grid, audio-driven reading/writing/optimizing events, progress bar, and elapsed clock (Canvas 2D).
- Fractal Orb visualizer – raymarched fractal energy sphere with audio-reactive density, internal animation speed, glow, chromatic aberration, and pulsing scale (Three.js/WebGL).
- Dependency bumps

## [0.15.0] - 2026-04-23

### Added
- MilkDrop Warp visualizer – deep-tunnel feedback variant with vortex spiral warp, radial frequency bars, waveform spirals, concentric depth rings, and cross-shaped energy flare (Three.js/WebGL).
- MilkDrop visualizer – audio-reactive feedback-warp visualizer with ping-pong framebuffers, per-pixel motion vectors, kaleidoscopic symmetry, and psychedelic color cycling (Three.js/WebGL).
- Dependency bumps

## [0.14.0] - 2026-04-22

### Added
- Hex Globe visualizer – audio-reactive hexagonal globe inspired by https://github.com/wehwayne2/x-challenge-geo (Three.js/WebGL).

## [0.13.4] - 2026-04-20

### Fixed
- Fixed error messages being hidden behind the Sendspin connect dialog by rendering the error toast at the root level with a higher z-index.
- Reduced MusicGrid internal sensitivity by 0.8× damping factor to lower over-reactivity to audio.
- Dependency bumps

## [0.13.2] - 2026-04-14

### Changed
- Refactored Sendspin UI state in `src/App.tsx` into a single typed state object to simplify updates and reduce scattered state handling.
- Optimized visualizer rendering with memoization in `src/App.tsx` so the active visualizer element is only recreated when relevant inputs change.
- Improved error UX by adding a dismiss action to the in-app error banner.
- Using unique playerId

### Fixed
- Fixed Sendspin playback startup on phones/smaller screens by improving mobile autoplay handling so visualizations reliably start after connecting.

## [0.13.1] - 2026-04-14

### Added
- Added URL parameter support for visualizer selection and settings: navigate to `/?viz=tunnel&sensitivity=1.5&hueShift=180` to deep-link a specific visualizer with custom settings.
- URL is automatically updated when changing the visualizer or adjusting settings in the UI.
- Only non-default settings are included in the URL to keep it clean.

## [0.13.1] - 2026-04-14

### Added
- Added URL parameter support for visualizer selection and settings: navigate to `/?viz=tunnel&sensitivity=1.5&hueShift=180` to deep-link a specific visualizer with custom settings.
- URL is automatically updated when changing the visualizer or adjusting settings in the UI.
- Only non-default settings are included in the URL to keep it clean.

## [0.13.0] - 2026-04-13

### Added
- Added URL parameter support for direct Sendspin connection: navigate to `/?sendspin=<url>` to pre-fill the server URL and auto-open the connect dialog.
- Added Vinyl Player visualizer that displays Sendspin artwork, song title, and artist name.
- Added Glitch Player visualizer that applies audio-reactive glitch effects to Sendspin artwork.
- Added Background Player visualizer that uses Sendspin artwork as background behind the frequency bars.

## [0.12.0] - 2026-04-13

### Added
- Added [Music Assistant](https://music-assistant.io) support with [Sendspin](https://www.sendspin-audio.com) as a third audio source alongside Microphone and System Audio, enabling visualization of audio streams.

## [0.11.0] - 2026-04-08

### Added
- Added an analog VU Meter visualizer with dual L/R meters, authentic dB/percentage scales, ballistic needle smoothing, and vintage styling.

## [0.10.0] - 2026-03-25

### Added
- Added a new Flame visualizer with an audio-reactive shader effect using Three.js.

### Changed
- Registered the Flame visualizer in the visualizer selector and render mapping in `src/App.tsx`.
- Bumped project version in `package.json` from `0.9.0` to `0.10.0`.
- Reduced CyberMatrix default brightness: lowered bloom strength, particle audio reactivity, and line opacity multipliers so the visualizer no longer requires low sensitivity to look good.
- Added more swing to CyberMatrix: sinusoidal camera orbit, pendulum scene sway, and increased rotation amplitude for a more dynamic feel.

## [0.9.0] - 2026-03-24

### Added
- Initial public release of VoltViz
- 30+ visualization styles:
  - Particle Effects: WebGL Particles, Data Cloud, Fireworks
  - Abstract Patterns: CyberMatrix, Neon Hex Tunnel, Neon Wave
  - 3D Visualizations: Poly Sphere, Perlin Sphere, 3D Equalizer
  - Retro Styles: CRT Terminal, Vinyl Record, Glitch Effects
  - Festival Vibes: Festival Stage, Mega Festival Stage, Disney Drone Show
  - Organic Effects: Fluid Smoke, Ghost Rainbow, Psychedelic Skull
  - Data Driven: Music Grid, WebGL Music Grid, Data Dashboard
  - And more: Bars, Circular, Tunnel, Wave Terrain, Blur Visualizer
- Real-time audio input from microphone or system audio
- High-performance GPU-accelerated rendering with Three.js and WebGL
- Interactive controls: pause, resume, visualization switching
- Responsive design for desktop and tablet devices
- Docker deployment with Nginx
- GitHub Actions CI/CD pipeline for automatic Docker image building and publishing to GHCR
- Issue and pull request templates for bug reports, feature requests, and new visualization ideas
- MIT License for open-source distribution
- Professional README with quick start guides and feature documentation
- TypeScript support for type-safe development
- Tailwind CSS for modern styling

---

## How to Contribute

We welcome contributions through issues and pull requests. Use the templates in `.github/` and keep `CHANGELOG.md` updated for contributor-facing changes.

## Support

For bugs, feature requests, or questions:
- Open an [Issue](https://github.com/sanderdw/voltviz/issues)
- Check existing [Issues](https://github.com/sanderdw/voltviz/issues) first
