[VoltViz documentation](../README.md) / [Explanation](../README.md#explanation)

# What the visualizer redesigns taught us

Releases 0.38.0 and 0.39.0 built every new or rebuilt visualizer twice, each time with a different AI model. The owner picked one version from a video. This page records what those choices suggest about design. The [how-to guides](../README.md#how-to-guides) cover the techniques.

The owner gave few reasons, so most points below are patterns in the choices. The page says when a reason was stated.

## How were the versions compared?

Each 0.39.0 redesign went through the same steps:

1. Two models each wrote a proposal: a diagnosis of the original, the idea, the look, the renderer, a music table and a speed plan.
2. Each model read the other's proposal and replied. That reply had to keep its own version distinct, so the owner got two real alternatives, not two copies.
3. Each model built its version and checked it on a GPU machine. The hardcore excerpt had to lock to the beat. The calm excerpt only had to run without errors.
4. One video per visualizer played the original for 8 seconds, version A for 18 seconds, version B for 18 seconds, then A and B side by side. All parts used the same stretch of the same track.

The owner chose by watching the videos. The checks were a gate, not the deciding factor. Two of the picks only coupled weakly to the calm excerpt: Cyber Grid Canvas scored 0.24 against a bar of 0.25, and Cyber City scored 0.29 without passing. Retest calm music on a picked version before you rely on it.

## Which version won?

| Visualizer | Picked | Not picked |
|---|---|---|
| Tunnel | Gemini: a flooded transit tunnel with arches of light and strobes | Claude: a concrete tunnel lit only by rings of LEDs |
| Circular | Gemini: a ring of quartz light rods that carries the spectrum | Codex: a long-exposure fan of optical fibres |
| Cosmic Particles | Claude: a spiral galaxy that merges with a second one | Codex: a comet with two tails |
| Cyber Grid Canvas | Claude: an LED lattice on a stage wall | Codex: a magnetic-core memory plane |
| Fluid Smoke | Gemini: a smoke studio with a real fluid simulation | Codex: smoke rings in a sheet of light, kept as **Liquid Smoke** |
| Disney Drone Show | Codex: drones that grow a seedling into an orchid and a moth | Claude: 15 figures over a lake tower |
| Cyber City | Gemini: a rainy neon street canyon | Codex: a harbour seen from a ferry, with a koi on the facades |
| Defqon Mainstage | A third build that combined both, with no people | Claude: an LED crown and sun disc with a crowd; Gemini: a steel stage over a misty field |
| Trails Stream | The original | Claude: LED tape on a studio cove; Codex: a jumping fountain |
| Psychedelic Skull | Neither: removed | Claude and Gemini: a skull under liquid-light projection |

In 0.38.0 the Claude versions of Cymatics Sand Plate, Kintsugi and Tesla Coil won. In 0.39.0 Gemini won four times, Claude twice and Codex once, plus Liquid Smoke and the combined Defqon Mainstage. No model won every time, so keep pairing different models.

## Keep what the name promises

Most winners read the theme plainly and then made it real. Cyber City became a neon street at night, not a harbour with a koi. Cyber Grid Canvas stayed a grid of light, now LED bars on a stage. The particles of Cosmic Particles became the stars of a galaxy. Circular still shows the spectrum as a ring.

The clever reinterpretations lost: a core memory plane, a comet, a ferry. Each was a good idea, but a viewer could not tell it apart from the name in the picker.

Disney Drone Show is the exception. The less literal version won. It is still a drone show, but its figures grow into each other over the song instead of following one after another.

## Leave people out

For Defqon Mainstage the owner asked for a combination of both versions with "no people". The new version replaced the crowd with an empty festival field: wet ground that mirrors the stage, haze and the sound desk tower. Do not draw crowds, silhouettes or performers in a new scene.

## Keep a strong loser, combine two halves, or stop

- **A second character becomes a second visualizer.** The owner picked Gemini's Fluid Smoke but kept the Codex rings "as it is more liquid". They became Liquid Smoke. Before you delete the losing version, check whether it has a look of its own.
- **Two halves can make a whole.** Each Defqon Mainstage version had part of a good stage. A third model watched both videos and read both write-ups, then built one stage from them.
- **The original can still win.** Neither Trails Stream redesign replaced the original. A rebuild has to be clearly better at first glance, or the original stays.
- **A theme can run out.** Both Psychedelic Skull versions coupled poorly to calm music. The owner removed the visualizer, and old links now open the default.

## Check the frame people see first

The picker preview is the first impression. A simulation often looks wrong at the default capture time. Cosmic Particles showed a ball of dust, Cyber Grid Canvas an almost empty wall, and Fluid Smoke two small puffs. Each needed its own settings in the [preview script](../../scripts/capture-previews.ts): `CAPTURE_PARAMS` holds a strong shot, and `LONG_WARMUP_MS` lets the scene fill up first.

## Related pages

- [Add a visualizer](../how-to/add-a-visualizer.md)
- [Draw a 2D visualizer](../how-to/2d-visualizers.md) and [build a 3D environment](../how-to/3d-environments.md)
- [What the visual studies demonstrate](visual-studies.md)
- [Release history](../../CHANGELOG.md)
