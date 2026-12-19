# Smoke Rings turbine hall backdrop

The built-in imagegen tool edited the supplied reference image to create the [turbine hall](../../src/images/turbine-hall.webp). The [hall scene](../../src/visualizers/lib/smoke/hall.ts) (`?viz=smokerings&scene=hall`) uses the bright panes in this fixed view to shape the light. WebGL2 renders the rings, trails and dust, then uses their density to cast shadows across the hall.

## Edit prompt

> Remove only the floating smoke rings and their wispy trails from this photograph. Preserve the exact framing, turbine hall, rust, moss, machinery, windows, suspended crane hook, dark shadows and angled shafts of dusty sunlight. Fill in the obscured details naturally. Photorealistic, sharp fine texture, identical 16:9 composition, no added objects or text.
