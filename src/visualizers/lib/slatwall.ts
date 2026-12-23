/**
 * The wall of a listening room: walnut slats with light in them that follows the music, like the
 * lamps at the organ of Tesla Coil. Every lamp burns on its own part of the spectrum, a loud band
 * reaches further along the wood, and a drop blows the fuse for a moment.
 *
 * It stands across the picture at z = SLATZ, in centimetres. `beyond(o, d, px)` is what a ray meets
 * there and `strip(x)` how bright the lamps near x are, for the light on a table in front of it. The
 * scene's shader needs `sceneBlock` with the WALL_FIELDS, `woodT` (lib/walnut.ts) and `noiseT`.
 */
import { BandLevels } from './bandLevels';
import type { Score } from './kinetic/score';
import type { V3 } from './mesh';

/** Uniforms for `sceneBlock`. */
export const WALL_FIELDS = {
  wall: 1,  // light of the room, level of the lamps, free, free
  slats: 1, // tint of the wood
  strip: 1, // colour of the lamps, their mean level
  bands: 8, // 32 levels
} as const;

const COMMON = /* glsl */ `
const float WALLZ = -34.0, SLATZ = -32.8, PITCH = 1.1;
float burn(float v) { return (0.12 + 1.85 * v * v) * u.wall.y; }
/** The wall is soft before the lens blurs it, or its samples show as grains in the lamps. */
float hazy(float px) { return px + 0.05 + 4.5 * u.lens.y; }
/** Light of the lamps in the ceiling, in arches down the wall. */
float arches(vec2 p) {
  float x = mod(p.x + 9.5, 19.0) - 9.5, down = max(19.0 - p.y, 0.1);
  return exp(-sq(x / (0.6 + 0.30 * down))) * exp(-0.13 * down) * 1.5;
}
float wallAt(vec3 o, vec3 d) { return (SLATZ - o.z) / min(d.z, -1e-3); }
`;

/** Five strips from the floor to the ceiling. */
const STRIPS = /* glsl */ `
/** The strips, unevenly spread in the gaps between the slats; the row repeats out of sight. */
const float STRIPS[5] = float[](3.0, 9.0, -12.0, -19.0, 21.0);
float aside(int i, float x) { float d = x / PITCH - STRIPS[i]; return (d - 68.0 * round(d / 68.0)) * PITCH; }
float level(int i) { return u.bands[i >> 2][i & 3]; }
float strip(float x) {
  float sum = 0.0;
  for (int i = 0; i < 5; i++) sum += burn(level(i)) * exp(-abs(aside(i, x)) / 2.2);
  return sum;
}
vec3 beyond(vec3 o, vec3 d, float px) {
  vec2 p = o.xy + d.xy * wallAt(o, d);
  px = hazy(px);
  float s = p.x / PITCH, id = floor(s), f = s - id - 0.5, w = px / PITCH + 0.02, slat = smoothstep(0.34 + w, 0.34 - w, abs(f));
  float tone = fract(sin(id * 127.1) * 43758.5), wide = 0.075 + px, line = 0.0, face = 0.0, edge = 0.0;
  for (int i = 0; i < 5; i++) {
    float x = aside(i, p.x), a = abs(x), v = level(i), mine = burn(v);
    line += mine * 0.075 / wide * exp(-sq(x / wide));
    // the fronts of the slats catch the haze of light, their sides look into the strip; a loud band reaches further
    face += mine * (0.30 / (a + 0.45) * exp(-a / (1.6 + 2.4 * v)));
    edge += mine * exp(-a / 1.3) * smoothstep(0.10, 0.34, -f * sign(x));
  }
  vec4 g = texture(woodT, vec2(p.y * 0.031 + tone * 7.0, id * 0.137 + f * 0.05));
  vec3 wood = g.rgb * g.rgb * 3.4 * (0.75 + 0.45 * tone) * mix(vec3(1.0), u.slats.rgb, 0.25);
  vec3 c = wood * (u.strip.rgb * (face * 0.75 + edge * 0.45) + vec3(0.030, 0.021, 0.017) * u.wall.x + vec3(1.0, 0.70, 0.45) * 0.030 * arches(p) * u.wall.x);
  vec3 gap = vec3(0.0010, 0.0008, 0.0008) + u.strip.rgb * face * 0.012;
  return mix(gap, c, slat) + mix(u.strip.rgb, vec3(1.0, 0.8, 0.55), 0.18) * line * 1.25;
}
`;

/** The slats are cut open in a wave down to the plaster, with a strip along both edges. */
const WAVE = /* glsl */ `
float crest(float x) { return 9.5 + 1.65 * sin(x * 0.262 + 2.0) + 0.35 * sin(x * 0.097); }
float trough(float x) { return 4.1 + 1.20 * sin(x * 0.262 + 2.15) + 0.30 * sin(x * 0.081 + 1.0); }
/** Every stretch of the strips burns on its own band, the bass in the middle. */
float band(float x) {
  float b = 31.0 - abs(mod(abs(x) * 1.05, 62.0) - 31.0), f = fract(b);
  int i = int(b), k = min(i + 1, 31);
  return mix(u.bands[i >> 2][i & 3], u.bands[k >> 2][k & 3], f);
}
float strip(float x) { return burn(band(x)); }
vec3 beyond(vec3 o, vec3 d, float px) {
  px = hazy(px);
  vec2 p = o.xy + d.xy * wallAt(o, d);
  float up = p.y - crest(p.x), low = trough(p.x) - p.y, over = max(up, low);
  if (over < 0.0) {
    // the plaster in the opening; the strips are behind the edges of the slats
    p = o.xy + d.xy * (WALLZ - o.z) / min(d.z, -1e-3);
    float a = max(crest(p.x) - p.y, 0.0), b = max(p.y - trough(p.x), 0.0), rough = texture(noiseT, p * 0.11).r;
    float glow = 0.13 / (a + 0.09 + px) + 0.13 / (b + 0.09 + px) + 0.12 * (exp(-a / 0.9) + exp(-b / 0.9)) - 0.05;
    vec3 c = vec3(0.70, 0.62, 0.54) * (u.strip.rgb * glow * strip(p.x) * 0.50 + vec3(0.0085, 0.0062, 0.0050) * u.wall.x * (1.0 + 1.2 * arches(p)));
    return c * (0.94 + 0.12 * rough);
  }
  float s = p.x / PITCH, id = floor(s), f = s - id - 0.5, w = px / PITCH, v = band((id + 0.5) * PITCH), mine = burn(v);
  float slat = smoothstep(0.32 + w, 0.32 - w, abs(f)), tone = fract(sin(id * 127.1) * 43758.5);
  vec4 g = texture(woodT, vec2(p.y * 0.031 + tone * 7.0, id * 0.137 + f * 0.05));
  vec3 wood = g.rgb * g.rgb * 3.4 * (0.70 + 0.55 * tone) * mix(vec3(1.0), u.slats.rgb, 0.25);
  // light grazes along the slat from its cut end, as at the foot of an organ pipe; a loud band reaches further
  float round1 = sqrt(max(1.0 - sq(f / 0.36), 0.0)), graze = 0.34 / (over + 0.30) + 0.26 * exp(-over / (1.0 + 4.5 * v));
  vec3 c = wood * (u.strip.rgb * mine * graze * (0.35 + 0.65 * round1) + vec3(1.0, 0.70, 0.45) * 0.055 * arches(p) * (0.6 + 0.4 * round1) * u.wall.x + vec3(0.006, 0.005, 0.005) * u.wall.x);
  // a soft sheen down the middle, and the lit rim of the cut
  c += u.strip.rgb * mine * (0.050 * exp(-sq((f + 0.10) / 0.07)) * exp(-over / 3.2) + 0.025 / (0.05 + px) * exp(-over / (0.05 + px)));
  vec3 dark = vec3(0.0010, 0.0008, 0.0008) + u.strip.rgb * mine * 0.10 * exp(-over / 0.45);
  return mix(dark, c, slat);
}
`;

export type WallKind = 'strips' | 'wave';
export const slatWall = (kind: WallKind) => COMMON + (kind === 'strips' ? STRIPS : WAVE);

/** First band of each of the five upright strips. */
const GROUPS = [0, 3, 8, 15, 23] as const;
/** Warm white. */
const LAMP: V3 = [1, 0.43, 0.13];

/** The music in the lamps of the wall. */
export class WallLight {
  private readonly levels = new BandLevels(32, 0.16, 0.12);
  private readonly bands = new Float32Array(32);
  private fuse = 1;
  constructor(private readonly kind: WallKind) {}

  /** room: light of the room. tint: of the wood. Returns the level of the lamps. */
  update(s: Score, dt: number, data: Float32Array, offset: Record<keyof typeof WALL_FIELDS, number>,
    { room, tint, tone }: { room: number; tint: V3; tone: (c: V3) => V3 }): number {
    this.levels.update(s, 32, dt);
    const dark = s.dropAge < 1.1;
    this.fuse += ((dark ? 0.03 : 1) - this.fuse) * (1 - Math.exp(-dt / (dark ? 0.03 : 0.35)));
    const glow = this.fuse * (0.40 + 0.20 * s.level + 0.38 * s.kick);
    const { bands } = this, loud = this.levels.value, lamps = this.kind === 'strips' ? GROUPS.length : 32;
    if (this.kind === 'strips') GROUPS.forEach((from, i) => {
      const part = loud.subarray(from, GROUPS[i + 1] ?? 32);
      bands[i] = part.reduce((a, b) => a + b, 0) / part.length;
    });
    // each band against its neighbours, so that they stay apart when everything is loud
    else loud.forEach((v, i) => {
      let around = 0;
      for (let k = -3; k <= 3; k++) around += loud[Math.min(Math.max(i + k, 0), 31)] / 7;
      bands[i] = Math.min(Math.max(v + 1.8 * (v - around) - 0.06, 0), 1.1);
    });
    const mean = bands.reduce((a, b) => a + b * b, 0) / lamps;
    data.set([room, glow, 0, 0], offset.wall);
    data.set([...tint, 0], offset.slats);
    data.set([...tone(LAMP), glow * (0.12 + 1.85 * mean)], offset.strip);
    data.set(bands, offset.bands);
    return glow;
  }
}
