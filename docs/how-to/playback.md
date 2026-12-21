[VoltViz documentation](../README.md) / [How-to guides](../README.md#how-to-guides)

# Connect audio and share a setup

## Choose where to run VoltViz

- Open [voltviz.com](https://voltviz.com) for a microphone, shared audio or a reachable secure Sendspin server.
- In Home Assistant, [add the VoltViz App repository](https://github.com/sanderdw/hassio-addons), install the app and open it from the sidebar for library controls.

  [![Open your Home Assistant instance and show the add app repository dialog with a specific repository URL pre-filled.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fsanderdw%2Fhassio-addons)
- For a local Docker instance, run the command below and open [localhost on port 8080](http://localhost:8080).

```sh
docker run --rm -p 8080:80 ghcr.io/sanderdw/voltviz:latest
```

For a source checkout, follow the [developer setup](../../CONTRIBUTING.md#setup).

## Play a local file

Choose **Local File** or drop a song onto VoltViz. Your browser decodes and analyzes the music on this device. When the player shows **Analyzed**, beat and drum effects follow the prepared timeline. Click the waveform to seek. Try **Settings → Visual timing** if the picture and sound feel out of step. Negative values advance hits and positive values delay them.

VoltViz plays the original file. For tracks longer than one minute it reads the audio in small chunks, mixing and resampling only the analysis copy. If your browser cannot decode the format in chunks, VoltViz can still prepare tracks up to five minutes long using the browser's regular decoder. Longer tracks then use live analysis. For the widest support, use HTTPS or localhost.

**Play now with live analysis** skips preparation. VoltViz also uses live analysis for files larger than 96 MiB, tracks longer than 15 minutes, or when preparation is unavailable. AI Beat Tracking and changes to Music style use live analysis while the settings differ from the prepared timeline.

## Listen to internet radio

Choose **Radio** and paste a direct stream URL or a link ending in `.m3u` or `.pls`. You can also open a playlist from your device. Pick a station when the list contains several entries.

To keep a station, check **Save station URL on this device** before playing it. Enter a **Station name** or leave it blank to keep the existing name, playlist title or stream hostname. Use the pencil beside a saved station to rename it. Avoid saving private links on shared devices.

The station must allow browser audio analysis through CORS and use a format your browser plays. On HTTPS, use a secure stream. If the station blocks access, open it in a separate tab and use **System Audio**. HLS playlists with media segments are unsupported.

## Hide the player or switch sources

For Local File, Radio and Sendspin, select the tab above the player to hide the controls while audio keeps playing. The tab shows the track or station name. Select it again to bring the controls back. Your browser remembers this choice separately for each source.

Open the current source in the header to choose another one. The visualizer and its settings stay selected. You can also pick a visualizer before starting audio.

## Capture sound from this device

Choose **Microphone** and grant permission, or choose **System Audio** and select a tab or screen that offers audio sharing. Include sound in the browser's sharing dialog. If the picture stays still, check that the source is playing and that the browser actually shared an audio track. Try **Auto Gain** for a quiet microphone.

## Connect Music Assistant

![VoltViz selected as a player in Music Assistant](../../images/home-assistant/music-assistant.png)

1. Select **Sendspin** in the source chooser. Enter the server address, for example `http://homeassistant.local:8927`. The dialog also accepts `ws://` and `wss://` addresses.
2. Click **Connect**. In Music Assistant select VoltViz as the player and start a track.
3. Check that the title changes in the playback bar. Use the tab above the bar to hide or restore the controls.

For a local demo server, run `uvx sendspin serve --demo`. To prefill the dialog, bookmark a URL such as `http://localhost:8080/?sendspin=http://homeassistant.local:8927`.

## Set up a Sendspin display

Open **Sendspin** and expand **Player name** to distinguish devices. The name is sent on connection. Music Assistant may retain a name you set there. VoltViz remembers the last standalone server address in this browser. If a pairing code appears, enter it on your server.

For a silent wall display, select **Visualize only** before connecting. Start playback on this player or include it in a playing group. The browser still receives the stream. Changing volume or unmuting the group leaves this device silent until you clear **Visualize only**.

Use the volume controls in the bar for this browser. Select the speaker name for **Audio output**.

- Use the group controls to change volume for everyone. **Switch group** cycles through playing groups when available. **Leave group** stops playback on this device and returns it to a solo group.
- Keep **Synchronize with speakers** on for multiroom playback. Turn it off to use the previous local playback mode, which can drift relative to other speakers.
- If a receiver adds a known delay, enter it in **Output delay** in milliseconds. VoltViz schedules audio earlier and delays its analysis by the same amount. Start at zero and compensate only for extra delay after the browser output.
- Expand **Stream details** for the current format and timing. **Keep screen awake** needs a supported browser and permission. It applies while Sendspin is active and the screen is visible.

## Share a visualizer

Pick a visualizer, change the settings and copy the address bar. VoltViz omits default settings. A link can combine a visualizer, its settings and a server address. Check the address for private hostnames before sharing.

- [Tunnel with a hue shift and faster motion](https://voltviz.com/?viz=tunnel&sensitivity=1.5&speed=2.0&hueShift=180&scale=1.2)
- Vinyl with a prefilled local server uses `/?sendspin=http://homeassistant.local:8927&viz=vinylsendspin&hueShift=90`.

## Troubleshoot playback and graphics

| Symptom | Action |
| --- | --- |
| The server closes the connection immediately | Compare the installed server and client with the [requirements](../reference/settings.md#requirements). |
| The hosted page cannot reach a local HTTP server | HTTPS pages can block mixed content. Use a secure server address or a local Docker instance on the same network with matching HTTP schemes. Home Assistant typically uses port 8123 and Sendspin uses 8927. |
| Capture is unavailable on a LAN address | Use HTTPS or localhost for microphone and system capture. Plain HTTP on the LAN can use Sendspin. |
| The library buttons are missing | Open the Home Assistant app through its sidebar. The direct port exposes the standard Sendspin controls. |
| A visualizer reports GPU rendering is unavailable | Enable graphics acceleration in the browser and reload. Check WebGL2 and half-float render target support for effects such as Pulsar, Daybreak and Oscilloscope. Try a Canvas 2D visualizer on limited devices. |
| Every second beat feels more natural | Try the matching music style and [compare the pulse and grid](../explanation/detection.md#a-pulse-can-be-slower-than-the-grid). |
