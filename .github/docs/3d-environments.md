# Building a 3D environment

The quality bar for visualizers that show a place or an object you could film, and how to reach it
in raw WebGL2. Three visualizers set the bar. Copy from them; this guide says what to copy and why.

| | Reference | What it teaches |
|---|---|---|
| <img src="../../src/images/previews/teslacoil.jpg" width="280" alt="Tesla Coil"> | **Tesla Coil** (`?viz=teslacoil`)<br>`impl/TeslaCoil.ts`, `lib/concertHall.ts`, `lib/mesh.ts` | A room: a real mesh, physically based materials, one motivated light, reflections, haze, film camera. The complete render chain |
| <img src="../../src/images/previews/pinmirrors.jpg" width="280" alt="Kinetic Pin-Mirrors"> | **Kinetic Pin-Mirrors** (`?viz=pinmirrors`)<br>`impl/PinMirrors.ts`, `lib/mesh.ts` | A machine: 5,152 sprung mirrors, each throwing its own patch of light at the angle it really has. The only light is what the subject throws |
| <img src="../../src/images/previews/lamptheatre.jpg" width="280" alt="Lamp Theatre"> | **Lamp Theatre** (`?viz=lamptheatre`)<br>`impl/LampTheatre.ts` | A stage: flat puppets between one flame and a cloth, with shadows really projected from the flame. Flat parts can still make a filmed place |

Two more are the source for techniques the three do not use:

| | Reference | Copy it for |
|---|---|---|
| <img src="../../src/images/previews/cymatics.jpg" width="200" alt="Cymatics Sand Plate"> | **Cymatics Sand Plate** (`?viz=cymatics`)<br>`impl/Cymatics.ts`, `lib/plateModes.ts` | A simulation on the GPU: 262,144 grains driven by physics solved at start-up |
| <img src="../../src/images/previews/kintsugi.jpg" width="200" alt="Kintsugi"> | **Kintsugi** (`?viz=kintsugi`)<br>`impl/Kintsugi.ts` | State that adds up over a song (damage, gold) at the same cost per frame |

Read this after `.github/skills/adding-visualizer/SKILL.md` (the contract, settings and checks) and
`.github/docs/audio-reactivity-patterns.md`. A picture on the screen rather than a place (a scope,
a light show, a mirror pattern) follows `.github/docs/2d-visualizers.md` instead. Names in `code`
are symbols you can search for.

## 1. What the references have in common

1. **One idea that explains everything on screen.** Two coils play the left and right channel. A
   wall of mirrors draws with light. Puppets between a flame and a cloth play the band. If an
   element needs a second explanation, leave it out.
2. **The thing itself is made, not suggested.** The organ has pipes with mouths and lips. Every
   mirror sits on a pin with a spring and has a bevel you see in the close-ups. The puppets are cut
   from leather with lace, scales and dyed windows, and jointed like the real ones. The sand
   figures are the plate's real vibration modes (Ritz, 1909). Looking up how the real thing works
   is where the best details come from.
3. **The light has a source you can point at.** Lightning lights the hall. The mirrors light the
   floor, the walls and the haze, and nothing else does. One oil flame lights the cloth: a puppet
   against the cloth casts a sharp shadow, one near the flame a huge soft one.
4. **Music changes the physics, not a brightness knob.** A kick takes the current out of the string
   and sends it to earth. A kick strikes the wall of mirrors from behind and a wave runs through
   the springs. The hare drums the kick and the elephant strikes the gong on the one.
5. **It is filmed.** A lens, a focus distance, cuts on the bar, film grain. Most shots are dark,
   with one bright subject.
6. **It looks different after a minute.** New shots, drawings, sets, colours; the cast grows with
   the arrangement; a drop is an event.

## 2. Why a scene looks like an old game engine

The first Tesla Coil had the right staging and still looked dated: painted props, metal with nothing
to reflect, and a hall at half resolution. Those and the other signs to look for:

| You see | Cause | Do this instead |
|---|---|---|
| Flat, painted props | Detail drawn in a shader on simple shapes | Model it. `Mesh` makes a lathe, a sweep, a tube or a bevelled box in one line |
| Hard, dead edges | Boxes without a chamfer | `box(…, bevel)`: the edge is what catches the light |
| Metal that looks like grey plastic | Nothing to reflect | Give metal a surrounding: an environment cube of the scene (`ENV_FS`) plus soft boxes (`studio`, `room`) |
| Everything equally shiny | One roughness per material | Vary roughness with noise: wet patches, worn varnish, brushed grooves |
| Props float | No contact shadow | Ambient occlusion and soft shadows (`OCC_FS`), a shadow or heap map (`sandShadow`) |
| Soft and jagged at once | Half resolution, stretched up | Draw small **and** refine over time (`TAA_FS`), with the bright subject on top at full size |
| Crawling, glittering detail | Texture or normal detail smaller than a pixel | Fade detail by its size in pixels (`seen`, the mip level in `noise`), and widen the highlight from the normal's derivative (`GEOM_FS`) |
| Glow like a neon sign | Bloom on a flat coloured line | HDR energy: a white-hot core, the colour only at the edges (`arcColour`), then bloom |
| Glow does not touch the room | The effect is an overlay | Feed the same arcs or gold into the lights (`light`, `shine`, the `emit` pass) |
| A wide view of everything, always | One orbiting camera | A list of shots with their own lens, focus and parts (`SHOTS`) |

## 3. Pick the technique that fits the subject

| Subject | Reference | Geometry | State | Shading |
|---|---|---|---|---|
| A room: interiors, stages, anything you walk around | Tesla Coil | Mesh: 168,000 triangles, 9 parts, drawn per shot | Arcs and sparks on the CPU, streamed as segments | Deferred: geometry first, light after |
| Many moving parts that throw light: mirrors, louvres, lamps, kinetic sculpture | Pin-Mirrors | One mirror mesh with bevels, its angle per mirror | A wave on a membrane and a damped spring per mirror, on the CPU | A light map of the floor and walls (`FACES`) first, then deferred like Tesla Coil |
| Flat layers between a light and a screen: shadow play, cut paper, stained glass | Lamp Theatre | None: quads cut from an atlas that Canvas 2D draws once (`Leather`) | Jointed, sprung puppets and Verlet strips on the CPU | Shadows projected from the flame: crisp ones multiplied, soft ones blurred at half size (`crispT`, `softT`), then the cloth lit from behind (`CLOTH_FS`) |
| Particles on a surface: sand, dust, snow, swarms | Cymatics | None: the plate is a ray-plane hit plus an outline texture (signed distance) | Position and velocity textures, 512 × 512, two copies that swap | One pass for the plate, then the grains as points |
| A surface with a memory: cracks, ink, frost, rust, growth | Kintsugi | None: a flat plate with a height slope | Shards on the CPU; distance, heat and id maps on the GPU | One large scene pass that reads the maps |

Use a mesh only when the camera moves around things. A flat subject is cheaper and sharper as a
ray-plane hit with maps. Canvas 2D is a good workshop for detail that is cut once (Lamp Theatre's
leather), not for the frame itself.

## 4. The frame, pass by pass

Tesla Coil has the complete chain. Pin-Mirrors uses most of it, with its light map first instead
of a reflection. Lamp Theatre, Cymatics and Kintsugi use the parts they need.

| Step | What it does | Size | Copy from |
|---|---|---|---|
| Reflection | The scene mirrored in the floor, lit, with mipmaps for rough patches | 1/4 of the pixels | `geometry(mbuf, true)`, `REFL_FS` |
| Geometry | Colour + material, normal + roughness, depth | scaled | `GEOM_FS`, `gBuffer` |
| Occlusion and shadows | 7-tap ambient occlusion and analytic soft shadows in one texture | half | `OCC_FS`, `SHADOW` |
| Haze | 7 jittered steps for the shadows, the light itself in closed form | 0.27 | `HAZE_FS` |
| Light | GGX, the four strongest arcs, spots, lamps, environment | scaled | `LIGHT_FS`, `BRDF` |
| Temporal antialiasing | Jitter, reprojection by depth, history held within its neighbours | larger | `TAA_FS`, `halton` |
| Depth of field | 16-point disc on a half-size copy; blur size travels in alpha | half | `DOF_FS` |
| The bright subject | Additive, HDR, depth-tested by hand | **full** | `ARC_VS`, `ARC_FS`, `GRAIN_VS` |
| Bloom | Pyramid of 5-6 sizes, down and up again; the subject skips the brightness threshold | half and down | `DOWN_FS`, `UP_FS` |
| Film | Exposure, curve, vignette, grain, a little lateral colour | full | `FINAL_FS` |

Rules that hold for all three:

- **Work in linear HDR** (`rgba16f`) until the last pass. Values above 1 are what makes bloom,
  depth of field and the film curve look right.
- **Draw the subject at full size, the room smaller.** Nobody sees that the hall is at half
  resolution while the bolts and their edges are sharp.
- **Let noise change every frame, and average it.** Shadows, haze and occlusion use a few samples
  with interleaved gradient noise (`ign`); the temporal pass turns them smooth.
- **Cut the history when the shot cuts** (`histOk = false`), or the old shot ghosts in the new one.
- **Use the final grain to hide banding** in dark gradients: about 0.035-0.045.

### Modelling

`lib/mesh.ts` has no loader and no assets. Everything is a profile swept along frames.

- Use real sizes (metres) and real proportions. Lenses, shadows and haze then behave by themselves.
- Put silhouettes first: the outline of a prop against the light matters more than its surface.
- Repeat with variation: `tower` and `flat` make a whole organ from one `pipe`, and each pipe gets
  its own tone from its id.
- Split the model in parts and draw only what the shot can see (`PARTS`, `Shot.parts`).
- Store light that never changes in the vertices: `bake` gives the auditorium the light of all its
  lamps for free.
- The hall is 220,000 vertices and builds in about 0.24 s on the laptop below. Keep it under that.

### Materials

- Metals: `f0` is the colour, no diffuse. Everything else: `f0` 0.04 plus albedo.
- Keep albedo low. Black lacquer is 0.012, dark wood 0.03-0.15. Scenes with light albedo look flat.
- Each material gets one structure of its own: grooves, windings, grain, hammering, brushing.
- Polished surfaces show shapes. Tesla Coil reflects the actual course of the bolts (`segA`,
  `segB`), Kintsugi a window with its crossbar, Cymatics long soft boxes.

### Simulation on the GPU

- Solve expensive physics once at the start and store it in a texture (`plateModes`, `buildPlate`).
  Give the page a breath between steps (`await` a `setTimeout`).
- Step with a clamped `dt` (`Math.min(dt, 1 / 30)`), so a slow frame does not throw grains away.
- Write position and velocity in one pass with two colour targets (`createState`). Ask for 32-bit
  float and fall back to 16-bit.
- Every particle that leaves needs a way back (`sprinkle`), or the scene empties over an hour.
- Splat the particles into a small height map. It gives heaps, shadows and slopes in one go.

### State that adds up

- Keep maps in the object's own space, not in screen space. The camera can then move over them.
- Only draw what is new. A crack is stamped once with `MIN` blending into a distance field, so a
  plate at 90% damage costs no more per frame than one at 30%.
- Keep the source data on the CPU and be able to redraw every map (`redrawMaps`), for a resize, a
  zoom or a new start.
- Plan the ending. Kintsugi fills up in about five minutes; then fresh glaze pours over it.

## 5. Camera and staging

- Define shots as data: position, look-at, focal length, aperture, what is in focus, which parts
  exist, how many beats it holds, and whether it suits quiet music.
- Cut on the first beat of a bar, or a few beats later when the bar is not known. Hold 16 beats for
  a wide shot and 8 for a close-up. Never show the same shot twice in a row.
- Move slowly inside a shot. Add a trace of handheld sway and a jolt on big strikes only.
- Mix wide, low, close and overhead. The close-ups sell the quality: they need depth of field and
  detail that survives them.
- Fit narrow screens on purpose: `Shot.width` widens the lens, Cymatics turns the plate a quarter.
- Add URL parameters that hold a shot and a look (`?shot=`, `?gas=`, `?plate=`, `?damage=`). You
  need them for tuning, for the thumbnail and for measuring.

## 6. Music

| Signal | Tesla Coil | Pin-Mirrors | Lamp Theatre | Cymatics | Kintsugi |
|---|---|---|---|---|---|
| Kick | Strike to earth, sparks; the string collapses | A blow from behind; the wave runs through mirrors and drawing | The hare drums | Ring through the plate, sand jumps | New crack, gold follows |
| Snare | Side strike between the coils | The rows snap like a venetian blind | The dragon bites | A blow at the rim | Molten light runs through the seams |
| Hi-hat | Short crackle on the toroid | Single mirrors flutter | Tassels and arms tremble | Grains glint | Crazing creeps through the glaze |
| Level, bands, spectrum | Streamer length per channel, crown, organ lamps | The spectrum as a drawing; loud mirrors blaze in the lens; left and right strike their own edge | The cast grows with the arrangement; the fox strums on the mids | How hard the plate shakes | Bass tips loose shards, spectrum lights the rings |
| Pitch or waveform | The string is the live waveform | The waveform as a drawing | The melody lifts the dancer's arms | Picks the figure | Melody shifts the glaze |
| Bar | Next shot | Next shot or drawing | The elephant strikes the gong; next shot | Next figure, shot or plate | - |
| Drop | Fuses blow, burn on the lens, new colour | All light meets in one point for a bar, then runs out as a ring | The whole company towards the lamp, a new set | Plate thrown empty in slow motion, lights out | The big break |
| Quiet | Plasma globe, dissolves | Calm drawings, slow cuts | Only a moth circles the flame | New figure on an accent | Slow ageing |

- **Leave room for the beat.** Cymatics first failed `eval:live` on hardcore (lock ×1.21, 1.3
  needed) because the plate shook all the time. Less constant shaking, a harder hit and a pulse
  that is gone before the next beat brought it to ×2.2-2.7.
- **Let the beat take something away as well.** The string that collapses on the kick reads better
  than one more flash.
- **Detect a drop as level well above its own slow average** (0.3 s against 6 s). Arm it once per
  rise, with a pause of 4-12 s. The loudness often jumps before the drums do: Kintsugi remembers
  the drop until the first real kick (`dropDue`).
- **Make the drop rare and large**, and give the scene time to recover from it.

## 7. Speed

Measured on 2026-12-11 on an Intel N100 laptop (integrated UHD graphics, Chrome, 1920 × 1080),
after the visualizer had settled:

| | GPU per frame | Frame rate | Most expensive passes |
|---|---|---|---|
| Cymatics, tilt / macro shot | 7.9 / 8.1 ms | 59 fps | plate 2.1-2.6, film 1.5, grains 1.3-1.4, simulation 1.3 |
| Tesla Coil, stage / rim shot | 12.1 / 13.4 ms | 47 / 44 fps | light 2.3-2.5, temporal 2.3-2.5, film 1.4, geometry 1.2 |
| Kintsugi, 30% / 90% damage | 14.7 / 12.9 ms | 43 / 42 fps | scene 9.0-11.0, film 1.8, emit 0.9 |

**Aim for 10 ms or less on this machine.** Only Cymatics gets there. It and Tesla Coil had already
stepped down to the end of their quality list when this was measured. Kintsugi has no such list yet:
copy its look, not its budget. Pin-Mirrors and Lamp Theatre have a quality list (`QUALITY`,
`adapt`) but were not measured this way yet.

What helped, with the GPU time before and after (some rounds included smaller savings too):

| Change | Where | Before → after |
|---|---|---|
| Shadows and occlusion out of the light pass, into one half-size pass with fixed loop lengths | Tesla Coil, whole frame | 64.8 → 30.4 ms |
| Bolt reflections only on surfaces smooth enough to show them | Tesla Coil, light pass | 11.8 → 5.5 ms |
| Narrower quads for blurred bolts, no extra glow (bloom does that) | Tesla Coil, arcs close up | 7.4 → 1.5 ms |
| Far out of focus, a few grains stand for many; buried grains are skipped | Cymatics, grains close up | 48.7 → 3.8 ms |
| Computed noise replaced by a noise texture with mipmaps | Cymatics, violin plate | 12.2 → 3.9 ms |
| HDR without alpha (`createHdr`, `R11F_G11F_B10F`) under many blended layers | Cymatics, grains | 5.7 → 3.9 ms |
| Noise that never changes drawn once into a map, slopes only at the seams, scene at 0.8 | Kintsugi, whole frame | 22 → 13 ms |

What did not help Tesla Coil: cheaper maths (`pow` to multiplications) and the packed HDR format.
Cutting texture reads did. The format only pays off where many layers blend.
**So measure per pass first, and test a guess by switching one thing off.**

- Wrap every draw call in an `EXT_disjoint_timer_query_webgl2` query, on a held shot, with nothing
  else using the GPU. A second browser in the background can double the numbers.
- Measure at 1920 × 1080. `eval:live` runs at 1280 × 720 and can hide the problem.
- Include the close-ups. Blur can make them the most expensive shots.
- Add a quality list (`QUALITY`, `adapt`): while frames come late, step down; if a step does not
  help, step back. Lower the room first and the subject last.
- Passes that may be a frame late can take turns, like the heap and shadow maps in Cymatics.

## 8. Traps

- **Offscreen passes are upside down** (see the conventions in `lib/webgl2.ts`). Flip the front
  face when you cull, and flip it again for a mirrored pass (`geometry`).
- **`textureGather` is not in WebGL2.** Put depth in the alpha of the light target instead.
- **`passes.draw` binds textures from unit 0.** Give samplers it does not know (cube map, noise in
  a mesh shader) a fixed unit above that (`DEPTH_UNIT`, `ENV_UNIT`, `NOISE_UNIT`).
- **The uniform block must match its float count.** Generate both from one list, as `FIELDS` does.
- **Lost state on cuts:** clear the afterglow, sparks and history when the shot changes.
- **Free what you made yourself.** `startGL` frees programs, passes and the context. Textures,
  targets and buffers are yours.
- **One Vite server per checkout.** Point the tools at the running one: `--base` for `eval:live`,
  `PREVIEW_BASE_URL` for the thumbnail, `PW_PORT` for the mount test.
- **Thumbnails render in software** at a few frames per second. A simulation needs a longer wait
  (`LONG_WARMUP_MS` in `scripts/capture-previews.ts`) and a held shot (`CAPTURE_PARAMS`).

## 9. Order of work

1. Write the idea in two sentences, and what the kick, the snare, a drop and silence do to it.
2. Look up the real thing: how it is built, how it moves, how it is photographed.
3. Get one shot right with the light, before adding more shots. If it is not convincing as a still,
   motion will not save it.
4. Add the beat, then run `eval:live`. Do not wait until the end.
5. Measure per pass and make it fast.
6. Add the other shots, the drop, the quiet look and the long arc.

### Done when

- [ ] A still of every shot could be mistaken for a photo or a film frame at first glance.
- [ ] You can name the light source in every shot, and it lights the things around it.
- [ ] The closest shot holds up at 1920 × 1080 in full screen.
- [ ] `eval:live` passes on a hard, a broken-beat and a calm excerpt.
- [ ] The drop, silence, a phone in portrait, a hue shift and `scale` 0.5 and 3 all look right.
- [ ] It settles at 10 ms or less per frame on integrated graphics, or steps down by itself.
- [ ] It still looks good, and uses no more memory, after ten minutes.
- [ ] The steps in the skill are done: lint, unit tests, mount test, thumbnail, changelog.
