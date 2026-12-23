[VoltViz documentation](../README.md) / [Reference](../README.md#reference)

# Renderer examples and signal mappings

Paths in these tables are relative to [src/visualizers](../../src/visualizers/). Each image is a picker preview. Implementations and artwork can change independently of the original measurements.

## Screen graphics

| Preview | Implementation | Rendering technique |
|---|---|---|
| <img src="../../src/images/previews/oscilloscope.jpg" width="220" alt="Oscilloscope"> | **Oscilloscope** (`?viz=oscilloscope`)<br>[`impl/Oscilloscope.ts`](../../src/visualizers/impl/Oscilloscope.ts), raw WebGL2 | Beam brightness falls as the trace moves faster. Phosphor glow persists beneath the faceplate. |
| <img src="../../src/images/previews/blobtracker.jpg" width="220" alt="Blob Tracker"> | **Blob Tracker** (`?viz=blobtracker`)<br>[`impl/BlobTracker.ts`](../../src/visualizers/impl/BlobTracker.ts), raw WebGL2 | The scene places measurements and text on planes at different depths and composites a Canvas 2D overlay as a texture. |
| <img src="../../src/images/previews/lasershow.jpg" width="220" alt="Laser Show"> | **Laser Show** (`?viz=lasershow`)<br>[`impl/LaserShow.ts`](../../src/visualizers/impl/LaserShow.ts), three.js, one shader | A single shader measures beam width in device pixels and layers a white core, colored glow and haze. |
| <img src="../../src/images/previews/kaleidoscope.jpg" width="220" alt="Kaleidoscope"> | **Kaleidoscope** (`?viz=kaleidoscope`)<br>[`impl/Kaleidoscope.ts`](../../src/visualizers/impl/Kaleidoscope.ts), three.js, three passes | Mirror folds meet without seams. Edges retain their pixel width and two bloom scales use different colors. |
| <img src="../../src/images/previews/halftonepulse.jpg" width="220" alt="Halftone Pulse"> | **Halftone Pulse** (`?viz=halftonepulse`)<br>[`impl/HalftonePulse.ts`](../../src/visualizers/impl/HalftonePulse.ts), three.js, instanced | Instanced shapes share a texture atlas. The artwork supplies color and the composition changes every eight bars. |

### Canvas 2D

| Preview | Implementation | Rendering technique |
|---|---|---|
| <img src="../../src/images/previews/dutchgrid.jpg" width="160" alt="Dutch Grid"> | **Dutch Grid** (`?viz=dutchgrid`)<br>[`impl/DutchGrid.ts`](../../src/visualizers/impl/DutchGrid.ts) | Grid lines and labels use `fillText` and a small set of strokes with `shadowBlur`. |
| <img src="../../src/images/previews/polysphere.jpg" width="160" alt="Poly Sphere"> | **Poly Sphere** (`?viz=polysphere`)<br>[`impl/PolySphere.ts`](../../src/visualizers/impl/PolySphere.ts) | A manual projection turns a wireframe sphere into 2D lines. |
| <img src="../../src/images/previews/vinylsendspin.jpg" width="160" alt="Vinyl"> | **Vinyl** (`?viz=vinylsendspin`)<br>[`impl/VinylSendspin.ts`](../../src/visualizers/impl/VinylSendspin.ts) | Album art uses `drawImage`, transforms, blend modes and filters. |
| <img src="../../src/images/previews/glitchdatabend.jpg" width="160" alt="Glitch Databend"> | **Glitch Databend** (`?viz=glitchdatabend`)<br>[`impl/GlitchDatabend.ts`](../../src/visualizers/impl/GlitchDatabend.ts) | The renderer edits pixel bytes directly between `getImageData` and `putImageData`. |

### Music in a screen composition

| Signal | Oscilloscope | Laser Show | Kaleidoscope | Halftone Pulse |
|---|---|---|---|---|
| Beat | The trace pulses, a burst of sparks, a flash on the one | Beams flash and scissor apart | The cluster punches outwards, the key light flashes | Every shape swells, bloom, a shockwave through the source |
| Kick / snare | The sweep triggers on the bass. The snare spins the shape | Kicks flash the beams even before the tempo is locked | Kicks open the glow, snares turn the cluster | |
| Hats / highs | | Hats twinkle single beams. Highs chase light round the emitters and whiten the cores | Edges shimmer | Highs wobble the shapes |
| Bass / mids | | Mids ripple the beams and open the sweeps. Bass widens the halos | | Bass drives the rings, mids the plasma |
| Waveform / spectrum | The trace itself. Lissajous from left and right | | | The "spectrum sun" when there is no image |
| Strong beats / bars | Next mode after 32-48 strong beats | Next look after 16 strong beats, picked by mids against highs | Next look after 16 strong beats or ~20 s | Next look after 8 bars, with a radial wipe |
| Drop | Cuts to a loud mode | | | |

## Staged environments

| Preview | Implementation | Rendering technique |
|---|---|---|
| <img src="../../src/images/previews/faultcathedral.jpg" width="280" alt="Sunlight crossing the nave through a fracture in the stone"> | **Fault Cathedral** (`?viz=faultcathedral`)<br>[`impl/FaultCathedral.ts`](../../src/visualizers/impl/FaultCathedral.ts), [masonry](../../src/visualizers/lib/cathedral/masonry.ts), [lighting](../../src/visualizers/lib/cathedral/light.ts) | The same shadow map lights the paving, airborne dust and shafts of sunlight. Bass separates the wall, individual frequency bands turn the slabs, and kicks shake chips loose. Add `&shot=side` for the diagonal view or `&shot=nave&drop=1` to rehearse the opening. |
| <img src="../../src/images/previews/teslacoil.jpg" width="280" alt="Tesla Coil"> | **Tesla Coil** (`?viz=teslacoil`)<br>[`impl/TeslaCoil.ts`](../../src/visualizers/impl/TeslaCoil.ts), [`lib/concertHall.ts`](../../src/visualizers/lib/concertHall.ts), [`lib/mesh.ts`](../../src/visualizers/lib/mesh.ts) | The main light illuminates the hall and appears in reflections and haze. The film pass finishes the image. |
| <img src="../../src/images/previews/pinmirrors.jpg" width="280" alt="Kinetic Pin-Mirrors"> | **Kinetic Pin-Mirrors** (`?viz=pinmirrors`)<br>[`impl/PinMirrors.ts`](../../src/visualizers/impl/PinMirrors.ts), [`lib/mesh.ts`](../../src/visualizers/lib/mesh.ts) | Each of 5,152 sprung mirrors projects a patch of light according to its angle. The reflections illuminate the scene. |
| <img src="../../src/images/previews/lamptheatre.jpg" width="280" alt="Lamp Theatre"> | **Lamp Theatre** (`?viz=lamptheatre`)<br>[`impl/LampTheatre.ts`](../../src/visualizers/impl/LampTheatre.ts) | One flame projects moving silhouettes from flat puppets onto a cloth screen. |

### Kinetic light installations

These six installations share the [lens and film passes](../../src/visualizers/lib/film.ts) of Kinetic Pin-Mirrors. The [stage](../../src/visualizers/lib/kinetic/stage.ts) reflects the moving parts in black glass. In Hex Tide the moving mirrors form the floor. Use [Camera view](settings.md#camera-view) to hold a shot while the music drives the sculpture.

| Preview | Scene and response | Camera and figure names |
|---|---|---|
| <img src="../../src/images/previews/smokerings.jpg" width="240" alt="Cyan and violet beams crossing a train of smoke rings"> | [**Smoke Rings**](../../src/visualizers/impl/SmokeRings.ts) (`?viz=smokerings`)<br>Four [moving heads](../../src/visualizers/lib/smoke/touring.ts) sweep across the smoke. Each beam lights the particles it reaches and pools of colour travel across the glass. On a drop the beams converge as a wave rolls through the rings. | `shot` — stage, low, axis, fixture, rim<br>`scene=hall` — [sunlit turbine hall](../concepts/smoke-rings.md) with a fixed camera |
| <img src="../../src/images/previews/eclipserings.jpg" width="240" alt="Golden hoops reflected in a dark sphere"> | [**Eclipse Rings**](../../src/visualizers/impl/EclipseRings.ts) (`?viz=eclipserings`)<br>Five hoops respond to different frequency bands. Two lamps orbit the sculpture, moving the highlights along each ring. The hoops align on a drop, then fly apart. | `shot` — stage, rim, low, plan, halo<br>`figure` — orbit, fan, saturn |
| <img src="../../src/images/previews/pendulumwave.jpg" width="240" alt="A row of swinging chrome lights casting amber and blue beams"> | [**Pendulum Wave**](../../src/visualizers/impl/PendulumWave.ts) (`?viz=pendulumwave`)<br>A drum hit travels down a line of 25 pendulums. Each lamp pans and tilts inside its chrome shell. The beams meet as the pendulums swing through the centre together. | `shot` — stage, end, macro, plan, low<br>`figure` — wave, braid, echo |
| <img src="../../src/images/previews/prismbloom.jpg" width="240" alt="Three layers of frosted glass petals lit in pink and blue"> | [**Prism Bloom**](../../src/visualizers/impl/PrismBloom.ts) (`?viz=prismbloom`)<br>Each strike lights 42 frosted petals from their bases to their tips. The bud closes on a drop and opens again from the outer petals in. | `shot` — stage, plan, low, macro, side<br>`figure` — lotus, spiral, crown |
| <img src="../../src/images/previews/arcloom.jpg" width="240" alt="Electric filaments between two rings"> | [**Arc Loom**](../../src/visualizers/impl/ArcLoom.ts) (`?viz=arcloom`)<br>Two rotating combs weave the waveform into 96 threads. Kicks turn individual threads into branching arcs. A drop pulls the braid into a knot. | `shot` — stage, comb, low, axis, macro<br>`figure` — braid, fan, trace |
| <img src="../../src/images/previews/hextide.jpg" width="240" alt="A circular wave lifting hexagonal glass columns"> | [**Hex Tide**](../../src/visualizers/impl/HexTide.ts) (`?viz=hextide`)<br>Each of 3,744 pistons moves with its six neighbours. Snares strike two opposite edges. A drop sends a crest out from the centre. | `shot` — stage, skim, plan, macro, slope<br>`figure` — ripple, interference, spectrum |

Use `?viz=arcloom&shot=axis&figure=braid&look=aurora` to look down the length of the braid. Omit any of `shot`, `figure` or `look` to let that setting change with the music. All six accept `neon`, `ember`, `lagoon`, `aurora`, `dusk` and `gold` for `look`. Add `&drop=1` to rehearse the drop repeatedly.

### Code Rain

<img src="../../src/images/previews/coderain.jpg" width="240" alt="An aisle between walls of falling green glyphs, reflected in black water">

In [**Code Rain**](../../src/visualizers/impl/CodeRain.ts) (`?viz=coderain`) the glyphs stay in a fixed lattice while light falls through them. Kicks send a shock wave through the code and the water. Snares corrupt a layer in red, and hats rewrite single cells. A drop bursts the lattice and holds it in the air while the camera swings around it.

Hold a setting with `shot` (aisle, hall, orbit, rise, skim, crane, macro), `figure` (rain, core, crown) or `look` (code, cyber, amber, ice). Without `look` the code is green. Add `&drop=1` to repeat the drop.

### Simulation and persistent state

| | Reference | Copy it for |
|---|---|---|
| <img src="../../src/images/previews/cymatics.jpg" width="200" alt="Cymatics Sand Plate"> | **Cymatics Sand Plate** (`?viz=cymatics`)<br>[`impl/Cymatics.ts`](../../src/visualizers/impl/Cymatics.ts), [`lib/plateModes.ts`](../../src/visualizers/lib/plateModes.ts) | Plate modes calculated during initialization drive 262,144 simulated grains on the GPU. |
| <img src="../../src/images/previews/kintsugi.jpg" width="200" alt="Kintsugi"> | **Kintsugi** (`?viz=kintsugi`)<br>[`impl/Kintsugi.ts`](../../src/visualizers/impl/Kintsugi.ts) | Object-space maps retain cracks and gold deposits, keeping frame cost steady as the plate fills. |

### Split Flap, Ink Marbling and Event Horizon

These scenes use the camera, quality ladder and film passes in [`lib/cinema.ts`](../../src/visualizers/lib/cinema.ts). Add `&drop=1` to repeat the drop, `look` to hold a palette and `shot` to hold a [camera view](settings.md#camera-view).

#### Split Flap

<img src="../../src/images/previews/splitflap.jpg" width="240" alt="A departure board whose modules show rings of colour">

[**Split Flap**](../../src/visualizers/impl/SplitFlap.ts) (`?viz=splitflap`) is a departure board of 600 modules in one fullscreen pass. Every ray solves the falling flaps as rectangles on a hinge, with exact edges and shadows. Hold a program with `figure` (`spectrum`, `words`, `rings`, `departures`). The board shows the track title and artist when the source supplies them. Looks: `neon`, `solari`, `mint`, `candy`.

#### Ink Marbling

<img src="../../src/images/previews/inkmarbling.jpg" width="240" alt="Marbled paper with curls of red, blue, teal and gold ink">

[**Ink Marbling**](../../src/visualizers/impl/InkMarbling.ts) (`?viz=inkmarbling`) calculates the classic paper technique in closed form: each drop, comb and whirl is an invertible map, and a pixel follows the strokes backwards to its ink. Up to 14 strokes stay live. Older ones are baked into one picture, so the cost does not grow with the song. Looks: `ebru`, `sumi`, `lagoon`, `nocturne`, `orchid`.

#### Event Horizon

<img src="../../src/images/previews/eventhorizon.jpg" width="240" alt="A black hole bends the light of its glowing disk">

[**Event Horizon**](../../src/visualizers/impl/EventHorizon.ts) (`?viz=eventhorizon`) follows light around a black hole. The bent paths are calculated once into a lookup texture, so a pixel finds each crossing with the disk in a few reads. The disk is a record of the last second and a half: the spectrum enters at the inner edge and runs outwards. Kicks send gravitational waves through the picture. Looks: `gargantua`, `quasar`, `magnetar`, `absinthe`.

### Ferrofluid

<img src="../../src/images/previews/ferrofluid.jpg" width="240" alt="A mound of glossy black spikes in a brass dish, in front of a wall of walnut slats with a lit wave in it">

[**Ferrofluid**](../../src/visualizers/impl/Ferrofluid.ts) (`?viz=ferrofluid`) is a black magnetic liquid in a brass dish. [`lib/ferrofluid.ts`](../../src/visualizers/lib/ferrofluid.ts) moves 96 spikes on springs, each drawn out by its own part of the spectrum. They are added to a small map of heights, and the logarithm of the sum melts them together. One pass follows each ray to that surface, to the next spike it mirrors and into the room. The [frame](../../src/visualizers/lib/refine.ts) around it is that of Nixie Clock: a small picture, refined over time.

Kicks make the spikes jump, snares run outward through them and over the liquid, and hats pull at the edge. On a drop the magnet lets go. The liquid lies flat in the dark for a second, then shoots up and throws drops. The wave in the [wall](../../src/visualizers/lib/slatwall.ts) behind it follows 32 bands, bass in the middle.

`figure` holds a formation (`crown`, `spiral`, `ring`, `star`, `tide`) and `look` the liquid (`ink`, the standard, `mercury`, `gold`, `petrol`). Add `&drop=1` to repeat the drop.

### Nixie Clock

<img src="../../src/images/previews/nixieclock.jpg" width="240" alt="Six glowing nixie tubes on a black block, in front of a dark wall of walnut slats with upright strips of light">

[**Nixie Clock**](../../src/visualizers/impl/NixieClock.ts) (`?viz=nixieclock`) shows the time of day, with 12 or 24 hours as the browser's language prefers. One pass follows each ray through the glass, the honeycomb anode, ten stacked numerals and the discs that hold them, and once more from the table. The temporal pass in [`lib/film.ts`](../../src/visualizers/lib/film.ts) refines a smaller picture to the full size. Tall screens show hours and minutes.

Each tube burns on its own band of the spectrum. Kicks surge through all tubes, and snares light the mercury vapour blue. Behind the clock, out of focus, stands a [wall of walnut slats](../../src/visualizers/lib/slatwall.ts). Five upright strips of light in it follow five parts of the spectrum and go out for a second on a drop.

Between two looks at the time the tubes show two other designs, each for 9 to 18 seconds. A drop brings a loud one at once. [`lib/nixie.ts`](../../src/visualizers/lib/nixie.ts) draws them once per frame as distances into a picture with a cell per tube, and the clock's shader reads that like a numeral. Hold one with `figure`:

| `figure` | The tubes show |
| --- | --- |
| `clock` | The time. `time=123456` holds these digits |
| `bars` | 24 bands of the spectrum with falling peaks |
| `scope` | The waveform, through all tubes |
| `eye` | Magic eyes that close with their band |
| `plasma` | Lightning between two electrodes |
| `letters` | Title and artist, also as soon as a new song starts. Without them, or in a script the segments cannot show, the tempo |
| `coil` | Stacked rings; every kick runs up through them |

Local files and Sendspin supply a title; the microphone and system audio do not. Add `&drop=1` to repeat the drop. Add `&look=walnut` or `&look=ivory` for another block than the standard `midnight`.

### VU Meter 3D

<img src="../../src/images/previews/vumeter3d.jpg" width="240" alt="Two VU meters with warm orange light behind glass, on a black mirror">

[**VU Meter 3D**](../../src/visualizers/impl/VUMeter3D.ts) (`?viz=vumeter3d`) shows the left and right channel on two meters in boxes behind glass. One fullscreen pass follows each ray through the glass, past the needle to the printed dial, or to a wall of the box that mirrors it. The [needle ballistics](../../src/visualizers/lib/vuNeedle.ts) are those of VU Meter, a little slower and on a scale that runs to +5. The lamps burn steadily. They share one supply, so they dip and turn redder each time the needles push up into the red. Looks: `amber`, `ice`, `mint`, `rose`.

### Geometry and state

| Subject | Reference | Geometry | State | Shading |
|---|---|---|---|---|
| Room or stage | Tesla Coil | 168,000 triangles in nine parts selected by shot | CPU supplies arcs and sparks as segments | Geometry and lighting run in separate passes |
| Moving reflectors | Pin-Mirrors | Repeated bevelled mesh with one angle per mirror | CPU simulates a membrane and one damped spring per mirror | A floor and wall light map (`FACES`) feeds deferred lighting |
| Translucent screen | Lamp Theatre | Quads from a Canvas 2D atlas (`Leather`) | CPU simulates sprung joints and Verlet strips | Flame projections combine crisp and half-size blurred shadows (`crispT`, `softT`) before backlighting the cloth (`CLOTH_FS`) |
| Grains on a plate | Cymatics | Ray-plane intersection with a signed-distance outline | Two alternating sets of 512 × 512 position and velocity textures | The plate draws first, followed by grains as points |
| Accumulating cracks | Kintsugi | Flat plate with a height gradient | CPU shards and GPU distance, heat and ID maps | One scene pass samples the maps |

### Tesla Coil render passes

| Pass | Output | Size | Source |
|---|---|---|---|
| Reflection | The scene mirrored in the floor, lit, with mipmaps for rough patches | 1/4 of the pixels | `geometry(mbuf, true)`, `REFL_FS` |
| Geometry | Colour + material, normal + roughness, depth | scaled | `GEOM_FS`, `gBuffer` |
| Occlusion and shadows | 7-tap ambient occlusion and analytic soft shadows in one texture | half | `OCC_FS`, `SHADOW` |
| Haze | 7 jittered steps for the shadows, the light itself in closed form | 0.27 | `HAZE_FS` |
| Light | GGX, the four strongest arcs, spots, lamps, environment | scaled | `LIGHT_FS`, `BRDF` |
| Temporal antialiasing | Jitter, reprojection by depth, history held within its neighbours | larger | `TAA_FS`, `halton` |
| Depth of field | 16-point disc on a half-size copy. Blur size travels in alpha | half | `DOF_FS` |
| The bright subject | Additive, HDR, depth-tested by hand | **full** | `ARC_VS`, `ARC_FS`, `GRAIN_VS` |
| Bloom | Pyramid of 5-6 sizes, down and up again. The subject skips the brightness threshold | half and down | `DOWN_FS`, `UP_FS` |
| Film | Exposure, curve, vignette, grain, a little lateral colour | full | `FINAL_FS` |

### Music in a staged scene

| Signal | Tesla Coil | Pin-Mirrors | Lamp Theatre | Cymatics | Kintsugi |
|---|---|---|---|---|---|
| Kick | Strike to earth, sparks. The string collapses | A blow from behind. The wave runs through mirrors and drawing | The hare drums | Ring through the plate, sand jumps | New crack, gold follows |
| Snare | Side strike between the coils | The rows snap like a venetian blind | The dragon bites | A blow at the rim | Molten light runs through the seams |
| Hi-hat | Short crackle on the toroid | Single mirrors flutter | Tassels and arms tremble | Grains glint | Crazing creeps through the glaze |
| Level, bands, spectrum | Streamer length per channel, crown, organ lamps | The spectrum as a drawing. Loud mirrors blaze in the lens. Left and right strike their own edge | The cast grows with the arrangement. The fox strums on the mids | How hard the plate shakes | Bass tips loose shards, spectrum lights the rings |
| Pitch or waveform | The string is the live waveform | The waveform as a drawing | The melody lifts the dancer's arms | Picks the figure | Melody shifts the glaze |
| Bar | Next shot | Next shot or drawing | The elephant strikes the gong. Next shot | Next figure, shot or plate | - |
| Drop | Fuses blow and a flash burns into the lens. The arc colour stays fixed. | All light meets in one point for a bar, then runs out as a ring | The whole company towards the lamp, a new set | Plate thrown empty in slow motion, lights out | The big break |
| Quiet | Plasma globe, dissolves | Calm drawings, slow cuts | Only a moth circles the flame | New figure on an accent | Slow ageing |

[Build a screen graphic](../how-to/2d-visualizers.md) · [Stage a scene](../how-to/3d-environments.md) · [Profile a renderer](../how-to/profile-rendering.md)
