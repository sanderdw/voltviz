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

## Capture sound from this device

Choose **Microphone** and grant permission, or choose **System Audio** and select a tab or screen that offers audio sharing. Include sound in the browser's sharing dialog. If the picture stays still, check that the source is playing and that the browser actually shared an audio track. Try **Auto Gain** for a quiet microphone.

## Connect Music Assistant

![VoltViz selected as a player in Music Assistant](../../images/home-assistant/music-assistant.png)

1. Select **Sendspin** in the header. Enter the server address, for example `http://homeassistant.local:8927`. The dialog also accepts `ws://` and `wss://` addresses.
2. Click **Connect**. In Music Assistant select VoltViz as the player and start a track.
3. Check that the title changes in the playback bar. Use the tab above the bar to hide or restore the controls.

For a local demo server, run `uvx sendspin serve --demo`. To prefill the dialog, bookmark a URL such as `http://localhost:8080/?sendspin=http://homeassistant.local:8927`.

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
