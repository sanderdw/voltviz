/**
 * Caustics Pool: the music shapes the water, the water draws with light (raw WebGL2 + GLSL).
 *
 * Light falls through a sheet of water onto a dark floor. Wherever the water bulges it works as a
 * lens, so whoever shapes the surface can draw with the light underneath. That is what the music
 * does: a ridge of water along the live waveform becomes a glowing line, standing waves become a
 * mandala that snaps into focus on the beat and turns inside out on the next. Real waves run
 * through it all: the kick drops into the water (in the middle on the one), the snare chops it
 * diagonally, hi-hats are rain, and the left and right channel send waves in from their own edge.
 * A drop is one huge splash in slow motion, whose wave front carries the next colours outwards.
 *
 * The waves are a wave equation on a grid, with walls that reflect. The drawings are added to its
 * height. Then every cell of the grid carries its light through the surface to the floor (in some
 * looks per colour: water bends blue more than red). Where cells land on top of each other it is
 * bright. Beyond its edges the pool is its own mirror image, as it is for the waves, so it never ends.
 *
 * `?shot=`, `?figure=`, `?look=` hold a camera, a drawing and a look; `?drop=1` repeats the splash.
 *
 * Passes per frame: waves (a few steps) → height (waves + drawing) → slope → caustics (one grid, or one per
 * colour) → light in the water → water and floor → bloom and flare → final.
 */
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createCamera, pickDropShot } from '../lib/shots';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target, type TargetFormat } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

type V3 = [number, number, number];

const MAX_RENDER_PIXELS = 1920 * 1080;
/** Canvas, picture; slow GPUs step down. */
const QUALITY = [[1, 0.8], [1, 0.68], [1, 0.58], [0.85, 0.58], [0.75, 0.58]];

// The pool in metres: x -8..8, z -4.5..4.5, the surface at y = 0, the floor at y = -DEPTH.
const POOL_W = 16, POOL_H = 9, DEPTH = 3;
/** Cells of the wave simulation; each one carries its light to the floor. */
const SIM_W = 384, SIM_H = 216;
const MAP_W = 1440, MAP_H = 810;
/** Sound for the drawings: WAVES rows of waveform (the past), then one of spectrum. */
const DATA_W = 128, WAVES = 14, DATA_H = 16;
const MAX_DROPS = 16;
/** How fast waves run, and the longest step that stays stable. */
const WAVE_SPEED = 4.2, STEP = (0.62 * (POOL_W / SIM_W)) / WAVE_SPEED;

// ---------------------------------------------------------------------------------------------
// The uniform block: one list gives both the GLSL and the offsets.

const FIELDS = {
  res: 1,    // output w, h, aspect; -0.5 or 0.5 in turn
  cam: 1,    // camera, focal length
  camR: 1, camU: 1,
  camF: 1,   // w: size of a pixel at distance 1
  opt: 1,    // whether colours part ways, how far, slope of the surface, light in the water
  fig0: 1,   // the drawing: which, how strong, its focus (-1..1), number of sides
  fig1: 1,   // the one before it
  turn: 1,   // rotation, drift, swell, how far the waveforms have moved up
  snd: 1,    // level, pulse, the splash, high
  lampA: 1,  // where the two lights stand: direction; exposure
  lampB: 1,  // bloom
  front: 1,  // the wave front that brings the new look: centre, radius, softness
  colA: 2,   // per look (new, old): first light; contrast
  colB: 2,   // second light; how far their drawings lie apart
  water: 2,  // how much light the water takes per metre; glow of the water
  floor: 2,  // colour of the floor; sparkle
  mat: 2,    // mosaic, sand, polish, ambient light
  lens: 1,   // flare, grain, fade, time
} as const;
type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(FIELDS) as [Field, number][]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += n * 4;
  UBLOCK += `  vec4 ${k}${n > 1 ? `[${n}]` : ''};\n`;
}
UBLOCK += '} u;\n';

const f = (x: number) => x.toFixed(4);

// ---------------------------------------------------------------------------------------------
// GLSL. vUv is y-down; row 0 of every map of the pool is its far edge (z = -4.5).

const COMMON = UBLOCK + /* glsl */ `
const float PI = 3.14159265;
const vec2 POOL = vec2(${f(POOL_W)}, ${f(POOL_H)});
const float DEPTH = ${f(DEPTH)};
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
/** 0 where the old look still is, 1 where the wave front has passed. */
float fresh(vec2 p) { return smoothstep(u.front.z + u.front.w, u.front.z - u.front.w, length(p - u.front.xy)); }
`;

// The waves: height and speed. Edges reflect (a cell beyond the edge is as high as the one before it).
const WAVE_FS = FS_IO + COMMON + /* glsl */ `
uniform highp sampler2D waveT;
uniform vec4 uStep;            // dt, (c dt / dx)^2 / dt, drag, number of drops
uniform vec4 uDrop[${MAX_DROPS}]; // x, z, radius, power
uniform vec4 uChop;            // direction, place, power
uniform vec4 uEdge;            // left, right, time of the pulse
vec2 at(ivec2 c) { return texelFetch(waveT, clamp(c, ivec2(0), textureSize(waveT, 0) - 1), 0).xy; }
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 s = at(c);
  vec2 a = at(c + ivec2(1, 0)) + at(c - ivec2(1, 0)) + at(c + ivec2(0, 1)) + at(c - ivec2(0, 1));
  vec2 b = at(c + ivec2(1, 1)) + at(c - ivec2(1, 1)) + at(c + ivec2(1, -1)) + at(c + ivec2(-1, 1));
  vec2 lap = (4.0 * a + b - 20.0 * s) / 6.0;
  float v = s.y + lap.x * uStep.y + lap.y * 0.07;
  vec2 p = (vUv - 0.5) * POOL;
  int n = int(uStep.w);
  for (int i = 0; i < n; i++) {
    vec4 d = uDrop[i];
    vec2 q = (p - d.xy) / d.z;
    float r2 = dot(q, q);
    if (r2 < 12.0) v -= d.w * (1.0 - r2) * exp(-r2);
  }
  if (uChop.w > 0.0) {
    // long crests across the pool, as if it was struck with the edge of a hand
    float k = (dot(p, uChop.xy) - uChop.z) / 0.3;
    v += uChop.w * k * exp(-k * k) * (0.6 + 0.4 * sin(dot(p, vec2(-uChop.y, uChop.x)) * 2.1 + uChop.z * 7.0));
  }
  float l = (p.x + 0.5 * POOL.x) / 0.4, r = (0.5 * POOL.x - p.x) / 0.4;
  v += uEdge.x * exp(-l * l) + uEdge.y * exp(-r * r);
  v *= uStep.z;
  fragColor = vec4(clamp((s.x + v * uStep.x) * (1.0 - 0.35 * uStep.x), -0.6, 0.6), clamp(v, -8.0, 8.0), 0.0, 1.0);
}
`;

// The height of the water: the waves, a swell that never stops, and the drawing. In units where a
// curvature of 1 focuses exactly on the floor: a ridge of width w needs a height of w * w.
const HEIGHT_FS = FS_IO + COMMON + /* glsl */ `
uniform highp sampler2D waveT;
uniform sampler2D dataT;
const float W = 0.2;
float ridge(float d, float w) { return w * w * exp(-0.5 * d * d / (w * w)); }
float row(float x, float r) { return texture(dataT, vec2(x, (r + 0.5) / ${f(DATA_H)})).r; }
float spec(float x) { return row(clamp(x, 0.004, 0.996), ${f(WAVES)}); }

/** Standing waves in n directions: triangles, squares, or patterns that never repeat. */
float mandala(vec2 p, float n, float s) {
  float h = 0.0, k = 2.0 * PI / (1.5 - 0.25 * u.snd.x), m = 0.0;
  for (float i = 0.0; i < n; i++) {
    float a = u.turn.x * 0.35 + PI * i / n;
    float q = dot(p, vec2(cos(a), sin(a)));
    h += cos(q * k);
    m += cos(q * k * 2.0 + PI * 0.5 * s);
  }
  return s * (h * 3.8 / (n * k * k) + m * 0.5 * u.snd.w / (n * k * k));
}
/** The spectrum bent into rings, low notes below, mirrored left and right. */
float rings(vec2 p, float s) {
  float a = abs(atan(p.x, p.y)) / PI, r = length(p), v = spec(a), h = 0.0;
  for (float i = 0.0; i < 3.0; i++) h += ridge(r - (0.75 + i * 1.25 + (0.35 + 0.3 * i) * v + 0.25 * u.snd.y), W - 0.02 * i);
  return h * s * 1.25;
}
/** The waveform of this moment in front, the past behind it. */
float waves(vec2 p, float s) {
  float y = (p.y + 0.5 * POOL.y) / 0.72 - u.turn.w, r0 = floor(y + 0.5), h = 0.0;
  for (float i = -1.0; i <= 1.0; i++) {
    float r = r0 + i, age = ${f(WAVES - 1)} - r;
    if (r < 0.0 || age < 0.0) continue;
    float x = p.x / 15.0 + 0.5, v = row(x, r), dv = (row(x + 0.004, r) - row(x - 0.004, r)) / (0.008 * 15.0) * 0.85;
    h += ridge((y - r) * 0.72 - v * 0.85, 0.16) / (1.0 + 0.5 * dv * dv) * (1.0 - 0.6 * age / ${f(WAVES)});
  }
  return h * s * 1.7;
}
/** A hundred lenses, each with a note: loud ones burn a star on the floor. */
float lenses(vec2 p, float s) {
  const vec2 G = vec2(0.98, 0.85);
  float h = 0.0, y0 = floor(p.y / G.y + 0.5);
  for (float j = -1.0; j <= 1.0; j++) {
    float y = y0 + j, o = 0.5 * mod(abs(y), 2.0), x = floor(p.x / G.x - o + 0.5) + o;
    vec2 c = vec2(x, y) * G, d = p - c;
    float v = spec(length(c) / 7.2);
    h += 0.04 * pow(max(1.0 - dot(d, d) / 0.24, 0.0), 3.0) * (0.1 + 1.25 * v);
  }
  return h * (0.35 + 0.8 * s);
}
float spiral(vec2 p, float n, float s) {
  float r = length(p), a = atan(p.y, p.x), k = 2.0 * PI / 1.35;
  return s * 1.5 / (k * k) * cos(n * a + k * r - u.turn.x * 5.0) * smoothstep(0.25, 1.3, r);
}
/** A flower that opens on the beat, with its echoes around it. */
float flower(vec2 p, float n, float s) {
  float r = length(p), a = atan(p.x, p.y) + u.turn.x * 0.4, c = abs(cos(0.5 * n * a));
  float R = 0.9 + (0.8 + 0.7 * u.snd.y) * sqrt(c), h = 0.0;
  for (float i = 0.0; i < 3.0; i++) h += ridge((r - R * (0.5 + 0.75 * i)) / (1.0 + 0.5 * (1.0 - c)), 0.19);
  return h * s * 1.25;
}
float drawing(vec4 g, vec2 p) {
  int id = int(g.x);
  if (g.y < 0.01 || id == 0) return 0.0;
  float s = abs(g.z), h;
  if (id == 1) h = mandala(p, g.w, g.z);
  else if (id == 2) h = rings(p, s);
  else if (id == 3) h = waves(p, s);
  else if (id == 4) h = lenses(p, s);
  else if (id == 5) h = spiral(p, g.w, g.z);
  else h = flower(p, g.w, s);
  return h * g.y;
}
void main() {
  vec2 p = (vUv - 0.5) * POOL;
  float h = texelFetch(waveT, ivec2(gl_FragCoord.xy), 0).x;
  // the swell: nine waves of nearly the same length, from all sides, so that they make cells of light
  float t = u.turn.y, sw = 0.0;
  for (int i = 0; i < 9; i++) {
    float k = 2.7 + 0.31 * float((i * 4) % 9), a = float(i) * 2.39996 + 0.5;
    sw += sin(dot(p, vec2(cos(a), sin(a))) * k + t * sqrt(k) * 0.75 + float(i * i)) / (k * k);
  }
  h += sw * 0.62 * u.turn.z;
  fragColor = vec4(h + drawing(u.fig0, p) + drawing(u.fig1, p), 0.0, 0.0, 1.0);
}
`;

const SLOPE_FS = FS_IO + COMMON + /* glsl */ `
uniform highp sampler2D heightT;
float at(ivec2 c) { return texelFetch(heightT, clamp(c, ivec2(0), textureSize(heightT, 0) - 1), 0).x; }
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  float a = at(c + ivec2(-1, -1)), b = at(c + ivec2(0, -1)), d = at(c + ivec2(1, -1)), e = at(c + ivec2(-1, 0)), g = at(c + ivec2(1, 0));
  float h = at(c + ivec2(-1, 1)), i = at(c + ivec2(0, 1)), j = at(c + ivec2(1, 1)), m = at(c);
  vec2 dx = POOL / vec2(textureSize(heightT, 0));
  vec2 s = vec2(d + 2.0 * g + j - a - 2.0 * e - h, h + 2.0 * i + j - a - 2.0 * b - d) / (8.0 * dx);
  // water stands square against a wall: no light leaves the pool
  s *= smoothstep(0.0, 0.5, 0.5 * POOL - abs((vUv - 0.5) * POOL));
  fragColor = vec4(s, m, 1.0);
}
`;

// Every cell of the surface carries its light to the floor: all of it at once, or once per colour.
const CAUSTIC_VS = COMMON + /* glsl */ `
uniform sampler2D slopeT;
out vec2 from;
flat out vec3 tone;
void main() {
  ivec2 n = textureSize(slopeT, 0), c = ivec2(gl_VertexID % n.x, gl_VertexID / n.x);
  vec2 uv = vec2(c) / vec2(n - 1);
  float k = u.opt.x > 0.5 ? 1.0 + (float(gl_InstanceID) - 1.0) * u.opt.y : 1.0;
  vec2 to = uv + texelFetch(slopeT, c, 0).xy * k / POOL;
  from = uv * vec2(${f(MAP_W)}, ${f(MAP_H)});
  tone = u.opt.x > 0.5 ? vec3(equal(ivec3(gl_InstanceID), ivec3(0, 1, 2))) : vec3(1.0);
  gl_Position = vec4(to * 2.0 - 1.0 + u.res.w * vec2(0.5, 0.25) * 2.0 / vec2(${f(MAP_W)}, ${f(MAP_H)}), 0.0, 1.0);
}
`;
const CAUSTIC_FS = /* glsl */ `
in vec2 from;
flat in vec3 tone;
out vec4 fragColor;
void main() {
  // half now and half in the next frame: smoother edges, and a trace of motion blur
  // how much surface shines on this texel; where the light folds over, that would be endless
  vec2 a = dFdx(from), b = dFdy(from);
  fragColor = vec4(tone * 0.5 * min(abs(a.x * b.y - a.y * b.x), 26.0), 1.0);
}
`;

// What the light in the water and the picture share.
const WATER = COMMON + /* glsl */ `
uniform sampler2D mapT;   // light on the floor, mirrored beyond the edges
uniform sampler2D slopeT; // slope x, z, height
/** The slope at p; the mirrored pools lean the other way. */
vec3 slope(vec2 p) {
  vec2 t = p / POOL + 0.5, s = 1.0 - 2.0 * mod(floor(t), 2.0);
  return textureLod(slopeT, t, 0.0).xyz * vec3(s, 1.0);
}
/** Where a ray from the camera goes: from the surface or the camera, through the water. */
struct Path { vec3 a; vec3 d; float len; float air; vec3 n; bool up; bool turned; float pass; vec3 away; };
Path trace(vec3 ro, vec3 d, float bend, vec2 fine) {
  Path w;
  w.turned = false; w.up = false; w.pass = 1.0; w.away = vec3(0.0); w.n = vec3(0.0, 1.0, 0.0); w.air = 0.0;
  if (ro.y > 0.0) {
    float t = ro.y / max(-d.y, 0.02);
    vec3 p = ro + d * t;
    vec3 s = slope(p.xz);
    p.xz += d.xz / max(-d.y, 0.25) * -s.z * 0.5;
    s = slope(p.xz);
    w.n = normalize(vec3(-(s.xy * bend + fine), 1.0).xzy);
    w.air = t;
    w.a = vec3(p.x, 0.0, p.z);
    w.away = reflect(d, w.n);
    w.pass = 1.0 - (0.02 + 0.98 * p5(1.0 - sat(dot(w.n, -d))));
    w.d = refract(d, w.n, 0.75);
    w.d.y = min(w.d.y, -0.05);
    w.len = DEPTH / -w.d.y;
  } else {
    w.a = ro; w.d = d;
    if (d.y > 0.0) { w.up = true; w.len = -ro.y / max(d.y, 0.004); }
    else w.len = (ro.y + DEPTH) / max(-d.y, 0.004);
  }
  return w;
}
`;

// Shafts of light between the surface and the floor, at a quarter of the size.
const GLOW_FS = FS_IO + WATER + /* glsl */ `
void main() {
  vec2 q = vec2((vUv.x * 2.0 - 1.0) * u.res.z, 1.0 - vUv.y * 2.0);
  vec3 rd = normalize((q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz);
  Path w = trace(u.cam.xyz, rd, 0.0, vec2(0.0));
  float far = min(w.len, 13.0), sum = 0.0;
  ivec2 b = ivec2(gl_FragCoord.xy) & 3;
  int k = ((b.x ^ b.y) & 1) * 8 + (b.y & 1) * 4 + (((b.x ^ b.y) >> 1) & 1) * 2 + ((b.y >> 1) & 1); // every step once in 4 x 4 texels
  float off = (float(k) + 0.5) / 16.0;
  const float N = 10.0;
  vec3 A = vec3(0.0), B = vec3(0.0);
  for (float i = 0.0; i < N; i++) {
    // closer together near the camera
    float x = (i + off) / N, t = far * x * (0.35 + 0.65 * x), dt = far * (0.35 + 1.3 * x) / N;
    vec3 p = w.a + w.d * t;
    float deep = sat(-p.y / DEPTH), up = (p.y + DEPTH);
    float lod = mix(5.5, 2.0, deep);
    vec2 a = p.xz - u.lampA.xz / u.lampA.y * up * 0.75, c = p.xz - u.lampB.xz / u.lampB.y * up * 0.75;
    float ia = textureLod(mapT, a / POOL + 0.5, lod).g, ib = textureLod(mapT, (c + vec2(0.31, 0.22)) / POOL + 0.5, lod).g;
    float fr = fresh(p.xz);
    vec3 sig = mix(u.water[1].rgb, u.water[0].rgb, fr);
    vec3 tr = exp(-sig * (t + deep * DEPTH * 0.5)) * dt;
    // only what is brighter than its surroundings makes a shaft
    A += tr * mix(u.colA[1].rgb, u.colA[0].rgb, fr) * (0.015 + max(ia - 0.9, 0.0));
    B += tr * mix(u.colB[1].rgb, u.colB[0].rgb, fr) * (0.015 + max(ib - 0.9, 0.0));
  }
  // water throws light forwards: shafts blaze when you look towards their lamp
  vec3 la = -normalize(u.lampA.xyz * vec3(0.75, 1.0, 0.75)), lb = -normalize(u.lampB.xyz * vec3(0.75, 1.0, 0.75));
  float ca = dot(w.d, la), cb = dot(w.d, lb);
  vec3 c = A * (0.26 + 0.9 * pow(sat(-ca), 5.0)) + B * (0.26 + 0.9 * pow(sat(-cb), 5.0));
  if (u.cam.y > 0.0) c *= smoothstep(-0.02, -0.12, rd.y);
  fragColor = vec4(c * 0.05 * u.opt.w * mix(u.water[1].w, u.water[0].w, fresh(w.a.xz)), 1.0);
}
`;
const SOFT_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  // the jitter repeats every 4 texels: this average removes it exactly
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv + px * vec2(-0.5, -0.5), 0.0).rgb + textureLod(src, vUv + px * vec2(1.5, -0.5), 0.0).rgb
         + textureLod(src, vUv + px * vec2(-0.5, 1.5), 0.0).rgb + textureLod(src, vUv + px * 1.5, 0.0).rgb;
  fragColor = vec4(c * 0.25, 1.0);
}
`;

const SCENE_FS = FS_IO + WATER + /* glsl */ `
uniform sampler2D noiseT;
uniform sampler2D glowT;

/** The lamps above the water, as a mirror or the surface shows them. */
vec3 sky(vec3 d, float fr, float haze) {
  vec3 a = mix(u.colA[1].rgb, u.colA[0].rgb, fr), b = mix(u.colB[1].rgb, u.colB[0].rgb, fr);
  float x = max(2.0 - 2.0 * dot(d, u.lampA.xyz), 0.0), y = max(2.0 - 2.0 * dot(d, u.lampB.xyz), 0.0);
  return a * (16.0 * exp(-x * 900.0) + haze * (0.4 * exp(-x * 60.0) + 0.05 * exp(-x * 4.0)))
       + b * (16.0 * exp(-y * 900.0) + haze * (0.4 * exp(-y * 60.0) + 0.05 * exp(-y * 4.0)))
       + (a + b) * 0.012 * sat(1.0 - abs(d.y));
}

void main() {
  vec2 q = vec2((vUv.x * 2.0 - 1.0) * u.res.z, 1.0 - vUv.y * 2.0);
  vec3 ro = u.cam.xyz, rd = normalize((q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz);
  // ripples too small for the simulation, fading with the distance
  vec2 sp = ro.xz + rd.xz * abs(ro.y) / max(abs(rd.y), 0.02);
  vec4 m1 = texture(noiseT, sp * 0.17 + u.turn.y * vec2(0.021, 0.013)), m2 = texture(noiseT, sp * 0.31 - u.turn.y * vec2(0.017, 0.026));
  vec2 fine = (m1.rg + m2.ba - 1.0) * 0.05 * (0.4 + u.snd.w + 0.6 * u.snd.x);
  Path w = trace(ro, rd, u.opt.z, fine);
  vec3 above = vec3(0.0);
  float fr;
  if (w.up) {
    // from below: a round window on the world above, and around it the mirrored floor
    vec3 p = w.a + w.d * w.len, s = slope(p.xz);
    float calm = exp(-w.len * 0.05);
    vec3 n = normalize(vec3((s.xy * u.opt.z + fine) * calm, -1.0).xzy);
    vec3 r = refract(w.d, n, 1.3333), m = reflect(w.d, n);
    float ci = sat(dot(n, -w.d)), open = dot(r, r) > 0.0 ? 1.0 - (0.02 + 0.98 * p5(1.0 - sat(abs(dot(r, n))))) : 0.0;
    fr = fresh(p.xz);
    vec3 sig = mix(u.water[1].rgb, u.water[0].rgb, fr);
    if (open > 0.0) {
      // rings of light stand over the pool, so that you can see how the water bends them
      vec3 rr = normalize(r);
      float q = length(rr.xz), band = exp(-30.0 * pow(sin(q * 7.0 - u.turn.y * 0.6), 2.0));
      vec3 ring = mix(mix(u.colA[1].rgb, u.colA[0].rgb, fr), mix(u.colB[1].rgb, u.colB[0].rgb, fr), smoothstep(-0.7, 0.7, rr.x));
      above = (sky(rr, fr, 1.0) + ring * band * 0.5 * (0.4 + u.snd.x)) * open * exp(-sig * w.len);
    }
    m.y = min(m.y, -0.03);
    w.turned = true;
    w.pass = 1.0 - open;
    w.a = p; w.d = m;
    w.air = w.len; // what lies behind it, in water
    w.len = DEPTH / -m.y;
  }
  vec3 p = w.a + w.d * w.len;
  float wet = w.len + (w.turned ? w.air : 0.0);
  vec2 fw = max(abs(dFdx(p.xz)), abs(dFdy(p.xz)));
  float px = max(fw.x, fw.y);
  fr = fresh(p.xz);
  vec4 cA = mix(u.colA[1], u.colA[0], fr), cB = mix(u.colB[1], u.colB[0], fr), wat = mix(u.water[1], u.water[0], fr);
  vec4 flo = mix(u.floor[1], u.floor[0], fr), mat = mix(u.mat[1], u.mat[0], fr);

  // the floor
  vec4 n0 = texture(noiseT, p.xz * 0.11), n1 = texture(noiseT, p.xz * 0.9);
  vec3 base = flo.rgb * (0.75 + 0.5 * n0.r);
  vec2 lean = vec2(0.0);
  float shine = mat.z * (0.6 + 0.8 * n1.g);
  if (mat.x > 0.01) {
    // glass mosaic: no two stones alike
    const float S = 0.19;
    vec2 g = p.xz / S + (n0.gb - 0.5) * 0.35, c = floor(g), l = abs(fract(g) - 0.5);
    float id = hash(c), id2 = hash(c + 71.3), soft = px / S;
    float joint = mix(smoothstep(0.5, 0.43 - soft * 0.5, max(l.x, l.y)), 0.75, sat(soft * 1.6));
    float near = sat(1.4 - soft * 1.6);
    vec3 stone = base * (1.0 + near * (id - 0.5) * 1.1) * mix(vec3(1.0), vec3(0.7, 1.05, 1.25), step(0.78, id2) * near);
    base = mix(base, mix(base * 0.35, stone, joint), mat.x);
    lean = (vec2(id, id2) - 0.5) * 0.22 * near * mat.x;
  }
  if (mat.y > 0.01) {
    // sand, combed by the water
    float a = p.x * 1.1 + p.z * 4.6 + (n0.r + n0.g) * 5.0;
    float near = sat(1.3 - px * 9.0);
    base *= 1.0 + mat.y * (0.34 * sin(a) * near + (n1.b - 0.5) * 0.5);
    lean.y += 0.25 * cos(a) * near * mat.y;
  }

  // the light that the water has drawn there, twice: once for each lamp
  vec2 dx = dFdx(p.xz) / POOL, dy = dFdy(p.xz) / POOL;
  vec2 apart = cB.w * vec2(0.8, 0.6);
  vec3 la = textureGrad(mapT, (p.xz + apart) / POOL + 0.5, dx, dy).rgb, lb = textureGrad(mapT, (p.xz - apart) / POOL + 0.5, dx, dy).rgb;
  // the eye follows the bright lines: plain light stays in the background
  la = la * mat.w + la * la * la / (la * la + 20.0) * cA.w;
  lb = lb * mat.w + lb * lb * lb / (lb * lb + 20.0) * cA.w;
  float crest = (length(p.xz - u.front.xy) - u.front.z) / (0.25 + 0.05 * u.front.z);
  la *= 1.0 + u.snd.z * 2.5 * exp(-crest * crest);
  lb *= 1.0 + u.snd.z * 2.5 * exp(-crest * crest);
  vec3 La = cA.rgb * la * (1.0 + dot(lean, u.lampA.xz) * 3.0), Lb = cB.rgb * lb * (1.0 + dot(lean, u.lampB.xz) * 3.0);
  vec3 c = base * (La + Lb);
  // polish, and grains that happen to face you
  vec3 h = normalize(vec3(lean.x, 1.0, lean.y));
  float ga = pow(sat(dot(reflect(w.d, h), normalize(u.lampA.xyz))), 40.0), gb = pow(sat(dot(reflect(w.d, h), normalize(u.lampB.xyz))), 40.0);
  c += (La * ga + Lb * gb) * shine * 0.3;
  if (flo.w > 0.01) {
    vec2 g = p.xz * 34.0, i = floor(g);
    float e = hash(i), d = length(fract(g) - 0.5 - 0.3 * (vec2(hash(i + 3.1), hash(i + 9.7)) - 0.5));
    float tw = pow(0.5 + 0.5 * sin(e * 400.0 + u.turn.y * 1.7 + dot(rd.xz, vec2(60.0, 47.0))), 12.0);
    c += (La + Lb) * flo.w * step(0.93, e) * tw * smoothstep(0.35, 0.1, d) * sat(1.3 - px * 34.0) * 1.2;
  }

  // through the water, back to the eye
  c *= exp(-wat.rgb * (wet + DEPTH * 0.5)) * w.pass;
  if (wet > 12.0) c *= exp(-(wet - 12.0) * 0.2);
  c += above;
  if (ro.y > 0.0) {
    c += sky(w.away, fresh(w.a.xz), sat(w.air * 0.12 - 0.6)) * (1.0 - w.pass) * smoothstep(0.95, 0.7, dot(w.n, -rd));
    c *= exp(-max(w.air - 9.0, 0.0) * 0.09);
  }
  if (ro.y > 0.0) c = mix(c, sky(rd, fr, 0.6) * 0.25, smoothstep(-0.05, 0.0, rd.y));
  c += textureLod(glowT, vUv, 0.0).rgb;
  fragColor = vec4(min(c, vec3(80.0)), 1.0);
}
`;

const FIRST_FS = FS_IO + /* glsl */ `
uniform sampler2D sceneT;
uniform vec2 uPx;
void main() {
  vec3 c = vec3(0.0);
  for (int i = 0; i < 4; i++) c += min(max(textureLod(sceneT, vUv + (vec2(i & 1, i >> 1) - 0.5) * uPx, 0.0).rgb - 0.7, 0.0), vec3(24.0));
  fragColor = vec4(c * 0.25, 1.0);
}
`;
const DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv, 0.0).rgb * 4.0;
  c += textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(src, vUv + px * vec2(1.0, -1.0), 0.0).rgb;
  c += textureLod(src, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(src, vUv + px, 0.0).rgb;
  fragColor = vec4(c / 8.0, 1.0);
}
`;
const UP_FS = FS_IO + /* glsl */ `
uniform sampler2D lower;
uniform sampler2D same;
void main() {
  vec2 px = 0.5 / vec2(textureSize(lower, 0));
  vec3 c = textureLod(lower, vUv + px * vec2(-2.0, 0.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(2.0, 0.0), 0.0).rgb
         + textureLod(lower, vUv + px * vec2(0.0, -2.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(0.0, 2.0), 0.0).rgb;
  c += 2.0 * (textureLod(lower, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(1.0, -1.0), 0.0).rgb
            + textureLod(lower, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(lower, vUv + px, 0.0).rgb);
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb + c / 12.0 * 0.85, 1.0);
}
`;
const FLARE_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uStep;
void main() {
  float px = uStep / float(textureSize(src, 0).x), ws = 0.0;
  vec3 c = vec3(0.0);
  for (int i = -7; i <= 7; i++) {
    float w = exp(-0.11 * float(i * i));
    vec3 s = textureLod(src, vUv + vec2(float(i) * px, 0.0), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 1.0, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;
const FINAL_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;
uniform sampler2D flareT;
/** The film: Hejl and Burgess-Dawson's curve, display gamma included. */
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), 1.0);
  vec3 c = textureLod(sceneT, vUv, 0.0).rgb;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.lampB.w + textureLod(flareT, vUv, 0.0).rgb * u.lens.x;
  c *= u.lampA.w * (1.0 - 0.5 * smoothstep(0.12, 1.0, dot(q, q)));
  c = film(c);
  vec2 g = vUv * u.res.xy + fract(u.lens.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.lens.y * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c * u.lens.z, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Small helpers

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Four channels of tiling noise, each a sum of octaves stretched to the whole range. */
function noisePixels(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4), v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.6) {
      const g = Float32Array.from({ length: cells * cells }, () => Math.random()), k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k, y0 = Math.floor(gy), fy = gy - y0, wy = fy * fy * (3 - 2 * fy), r0 = y0 * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k, x0 = Math.floor(gx), fx = gx - x0, wx = fx * fx * (3 - 2 * fx), x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const s = v.slice().sort(), lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = 255 * clamp((v[i] - lo) / (hi - lo));
  }
  return out;
}

/** Rotates a colour around the grey axis. */
function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), k = (1 - cs) / 3, s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    Math.max(0, c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    Math.max(0, c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    Math.max(0, c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Looks: two lamps, the water and the floor (linear light)

interface Look {
  name: string;
  a: V3; b: V3;
  /** How much the bright lines stand out, and how much plain light there is. */
  contrast: number; ambient: number;
  /** How far the drawings of the two lamps lie apart (metres). */
  apart: number;
  /** Spread of the colours: water has 0.02, a prism more. 0 costs a third of the light pass. */
  prism: number;
  /** Light lost per metre of water, and how much the water itself lights up. */
  water: V3; glow: number;
  floor: V3; sparkle: number; mosaic: number; sand: number; polish: number;
}
const LOOKS: Look[] = [
  { name: 'neon', a: [5, 0.25, 2.1], b: [0.2, 1.9, 5], contrast: 1, ambient: 0.05, apart: 0.16, prism: 0, water: [0.05, 0.05, 0.03], glow: 1, floor: [0.2, 0.2, 0.23], sparkle: 0.5, mosaic: 0, sand: 0, polish: 1 },
  { name: 'noon', a: [4.4, 4, 3.3], b: [0.9, 1.7, 2.1], contrast: 0.9, ambient: 0.28, apart: 0.03, prism: 0.09, water: [0.3, 0.055, 0.035], glow: 0.7, floor: [0.3, 0.56, 0.6], sparkle: 0, mosaic: 1, sand: 0, polish: 0.5 },
  { name: 'gold', a: [5, 2.5, 0.6], b: [3.4, 0.8, 0.12], contrast: 1, ambient: 0.05, apart: 0.1, prism: 0, water: [0.03, 0.06, 0.12], glow: 0.9, floor: [0.36, 0.3, 0.22], sparkle: 1, mosaic: 0, sand: 1, polish: 0.4 },
  { name: 'prism', a: [3.4, 3.4, 3.4], b: [0.5, 0.35, 1.5], contrast: 1.1, ambient: 0.04, apart: 0.02, prism: 0.2, water: [0.05, 0.04, 0.03], glow: 0.7, floor: [0.24, 0.24, 0.26], sparkle: 0.8, mosaic: 0, sand: 0, polish: 1 },
  { name: 'lagoon', a: [0.15, 3.6, 2.3], b: [0.1, 0.7, 4.6], contrast: 1, ambient: 0.06, apart: 0.2, prism: 0, water: [0.2, 0.03, 0.04], glow: 1.2, floor: [0.3, 0.36, 0.36], sparkle: 0.4, mosaic: 1, sand: 0, polish: 0.8 },
  { name: 'ember', a: [5.4, 0.7, 0.1], b: [2.3, 0.1, 2.6], contrast: 1, ambient: 0.05, apart: 0.14, prism: 0, water: [0.02, 0.08, 0.08], glow: 1, floor: [0.34, 0.3, 0.3], sparkle: 0.7, mosaic: 0, sand: 0.5, polish: 0.8 },
];

// ---------------------------------------------------------------------------------------------
// Shots

interface Shot {
  name: string;
  calm: boolean;
  weight: number;
  exposure: number;
  /** Shafts of light in the water, and how steep the surface looks. */
  shafts: number; chop: number;
  /** Shows a drawing whole; the others only show parts of it. */
  whole?: boolean;
  /** Narrow screens: the widest lens it may take, as a part of its own. */
  wide: number;
  view(s: number, m: number, turn: number): { pos: V3; look: V3; up: V3; foc: number };
}
const SHOTS: Shot[] = [
  { name: 'top', whole: true, calm: true, weight: 3, exposure: 1, shafts: 0.35, chop: 0.35, wide: 0.6,
    view: (s, m, t) => ({ pos: [0.02, 4.1 - 0.7 * s, 0], look: [0, -3, 0], up: [Math.sin(m * 0.1 * t), 0, -Math.cos(m * 0.1 * t)], foc: 1.62 }) },
  { name: 'near', whole: true, calm: true, weight: 2, exposure: 1, shafts: 0.3, chop: 0.4, wide: 0.7,
    view: (s, m, t) => ({ pos: [m * 0.5 * (1 - s), 1.7 - 0.3 * s, 0.4], look: [m * 0.2, -3, 0], up: [Math.sin(m * 0.5 + 0.2 * t), 0, -Math.cos(m * 0.5 + 0.2 * t)], foc: 1.62 }) },
  { name: 'tilt', whole: true, calm: true, weight: 2.4, exposure: 1.1, shafts: 0.6, chop: 0.4, wide: 0.6,
    view: (s, m) => ({ pos: [m * (2.4 - 1.6 * s), 3.3 - 0.4 * s, 6 - 0.8 * s], look: [0, -2.4, 0.2], up: [0, 1, 0], foc: 1.75 }) },
  { name: 'skim', calm: false, weight: 1.6, exposure: 1.25, shafts: 0.8, chop: 0.5, wide: 0.7,
    view: (s, m) => ({ pos: [m * (3.4 - 1.4 * s), 0.95 + 0.25 * s, 5 - 0.6 * s], look: [-m * 0.6, -1.9, 0.2], up: [0, 1, 0], foc: 1.5 }) },
  { name: 'under', whole: true, calm: true, weight: 2.4, exposure: 1.1, shafts: 1, chop: 0.45, wide: 0.6,
    view: (s, m) => ({ pos: [m * (2.6 - 1.5 * s), -0.9 - 0.25 * s, 5.4 - 1 * s], look: [0, -2.5, -0.4], up: [0, 1, 0], foc: 1.2 }) },
  { name: 'deep', calm: true, weight: 1.8, exposure: 1.1, shafts: 1, chop: 0.45, wide: 0.6,
    view: (s, m) => ({ pos: [m * (3.2 - 1.4 * s), -2.55 + 0.2 * s, 4.6 - 0.6 * s], look: [-m * 0.4, -1.6, -1], up: [0, 1, 0], foc: 1.15 }) },
  { name: 'up', calm: true, weight: 1.2, exposure: 1.25, shafts: 0.35, chop: 1, wide: 0.6,
    view: (s, m, t) => ({ pos: [m * 0.5 * (1 - s), -2.9 + 0.3 * s, 0.5 - 0.3 * s], look: [0, 0, 0], up: [Math.sin(m * 0.1 * t), 0, -Math.cos(0.1 * t)], foc: 0.95 }) },
];

// ---------------------------------------------------------------------------------------------
// Drawings (the numbers are those of `drawing` in the shader)

interface Figure { name: string; id: number; calm: boolean; weight: number; sides?: number[] }
const FIGURES: Figure[] = [
  { name: 'sea', id: 0, calm: true, weight: 1 },
  { name: 'mandala', id: 1, calm: true, weight: 2.5, sides: [3, 4, 5, 6, 7] },
  { name: 'rings', id: 2, calm: true, weight: 1.5 },
  { name: 'waves', id: 3, calm: true, weight: 1.5 },
  { name: 'lenses', id: 4, calm: false, weight: 1.3 },
  { name: 'spiral', id: 5, calm: true, weight: 1.3, sides: [2, 3, 5] },
  { name: 'flower', id: 6, calm: false, weight: 1.5, sides: [5, 6, 8] },
];

// ---------------------------------------------------------------------------------------------

const Caustics: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'caustics', {
    wave: { fs: WAVE_FS, textures: ['waveT'] },
    height: { fs: HEIGHT_FS, textures: ['waveT', 'dataT'] },
    slope: { fs: SLOPE_FS, textures: ['heightT'] },
    caustic: { vs: CAUSTIC_VS, fs: CAUSTIC_FS },
    halve: { fs: FS_IO + 'void main() { fragColor = vec4(0.0); }' },
    glow: { fs: GLOW_FS, textures: ['mapT', 'slopeT'] },
    soft: { fs: SOFT_FS, textures: ['src'] },
    scene: { fs: SCENE_FS, textures: ['mapT', 'slopeT', 'noiseT', 'glowT'] },
    first: { fs: FIRST_FS, textures: ['sceneT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT', 'flareT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // --- maps of the pool ------------------------------------------------------------------------
  const float = !!gl.getExtension('EXT_color_buffer_float');
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  function map(w: number, h: number, format: number, filter: 'nearest' | 'linear' | 'trilinear', levels = 1): Target {
    const tex = gl.createTexture()!, fbo = gl.createFramebuffer()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, levels, format, w, h);
    setSampling(gl, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fbo, w, h };
  }
  // half floats are too coarse for waves: the light depends on how their slope changes
  const water = [0, 1].map(() => map(SIM_W, SIM_H, float ? gl.RG32F : gl.RGBA16F, 'nearest'));
  const heightT = map(SIM_W, SIM_H, float ? gl.R32F : gl.RGBA16F, 'nearest');
  const slopeT = map(SIM_W, SIM_H, gl.RGBA16F, 'linear');
  const mapT = map(MAP_W, MAP_H, float ? gl.R11F_G11F_B10F : gl.RGBA16F, 'trilinear', 8);
  if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);

  const noiseT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(256));
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

  const data = new Float32Array(DATA_W * DATA_H);
  const dataT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, dataT);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16F, DATA_W, DATA_H);
  setSampling(gl, 'linear');

  const indices = gl.createBuffer()!;
  const gridVao = passes.vertexArray(() => {
    const idx = new Uint32Array((SIM_W - 1) * (SIM_H - 1) * 6);
    for (let j = 0, k = 0; j < SIM_H - 1; j++) for (let i = 0; i < SIM_W - 1; i++) {
      const a = j * SIM_W + i, b = a + 1, c = a + SIM_W, d = c + 1;
      // the diagonal alternates, so that round waves stay round
      idx.set((i + j) & 1 ? [a, b, c, b, d, c] : [a, b, d, a, d, c], k);
      k += 6;
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  });
  const emptyVao = passes.vertexArray(() => {});
  const GRID_INDICES = (SIM_W - 1) * (SIM_H - 1) * 6;

  // --- render targets --------------------------------------------------------------------------
  let W = 2, H = 2, aspect = 1;
  let outputs: Target[] = [];
  let sceneT!: Target, glowT!: Target, softT!: Target, downs!: Target[], ups!: Target[], flares!: Target[];
  let quality = 0, slowT = 0, slowN = 0, before = 0, steps = 0, settled = false;

  /** Lowers the resolution while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled || dt > 0.09) return;
    slowT += dt; slowN++;
    if (slowT < 2) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (before && ms > before * 0.95) { quality -= steps; settled = true; build(...size); return; }
    if (ms < 18.2 || quality >= QUALITY.length - 1) { if (before) settled = ms < 18.2; before = 0; return; }
    before = ms;
    steps = ms > 26 && quality < QUALITY.length - 2 ? 2 : 1;
    quality += steps;
    build(...size);
  }

  let size: [number, number, number] = [1, 1, 1];
  function build(w: number, h: number, dpr: number) {
    size = [w, h, dpr];
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    const s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH))) * QUALITY[quality][0];
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;
    for (const t of outputs) deleteTarget(gl, t);
    outputs = [];
    const tex = (d: number, fmt: TargetFormat = 'rgba16f') => {
      const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), fmt);
      outputs.push(t);
      return t;
    };
    sceneT = tex(QUALITY[quality][1]);
    glowT = tex(0.25);
    softT = tex(0.25);
    downs = [4, 8, 16, 32, 64].map(k => tex(1 / k));
    ups = [4, 8, 16, 32].map(k => tex(1 / k));
    flares = [tex(1 / 8), tex(1 / 8)];
  }

  // --- the water -------------------------------------------------------------------------------
  let cur = 0, owed = 0, tick = 0, colours = 1;
  const drops: number[] = []; // x, z, radius, power
  const chop = [1, 0, 0, 0], edges = [0, 0];
  function splash(x: number, z: number, r: number, power: number) {
    if (drops.length < MAX_DROPS * 4) drops.push(x, z, r, power);
  }
  function flow(dt: number) {
    owed = Math.min(owed + dt, STEP * 8);
    passes.use(prog.wave);
    gl.uniform4f(prog.wave.loc('uStep'), STEP, (0.62 * 0.62) / STEP, Math.exp(-STEP * 1.1), drops.length / 4);
    if (drops.length) gl.uniform4fv(prog.wave.loc('uDrop'), drops);
    gl.uniform4fv(prog.wave.loc('uChop'), chop);
    gl.uniform4f(prog.wave.loc('uEdge'), edges[0], edges[1], 0, 0);
    for (let first = true; owed >= STEP; owed -= STEP) {
      passes.draw(water[1 - cur], prog.wave, [water[cur].tex]);
      cur = 1 - cur;
      if (!first) continue;
      // the blows land once
      first = false;
      gl.uniform4f(prog.wave.loc('uStep'), STEP, (0.62 * 0.62) / STEP, Math.exp(-STEP * 1.1), 0);
      gl.uniform4f(prog.wave.loc('uChop'), 1, 0, 0, 0);
      gl.uniform4f(prog.wave.loc('uEdge'), 0, 0, 0, 0);
      drops.length = 0;
      chop[3] = edges[0] = edges[1] = 0;
    }
  }

  // --- animation state -------------------------------------------------------------------------
  const params = new URLSearchParams(window.location.search);
  const index = (list: readonly { name: string }[], key: string) => list.findIndex(s => s.name === params.get(key));
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    beatsInShot = shotTime = 0;
    pendingCut = -1;
    cutFade = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });
  const lockedFig = index(FIGURES, 'figure'), lockedLook = index(LOOKS, 'look'), loopDrop = params.get('drop') === '1';
  let shotIdx = Math.max(0, views.index), figIdx = lockedFig >= 0 ? lockedFig : 1;
  let look = lockedLook >= 0 ? lockedLook : Math.floor(rnd(0, LOOKS.length)), oldLook = look;
  const front = { x: 0, z: 0, r: 99, speed: 5 };
  let sides = 6, oldFig = 0, oldSides = 6, oldLens = 0, figMix = 1;
  let shotTime = 0, move = 0, mirror = 1, beatsInShot = 0, figTime = 0, lookTime = 0;
  let pendingCut = -1, cutFade = 0;
  let energy = 0, level = 0, pulse = 0, calmMix = 1, eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, sinceDrop = 99;
  let lev: [number, number] = [0, 0];
  /** The drawing: its focus now and where it goes (-1 and 1: crests and troughs trade places). */
  let lens = 0, side = 1, punch = 0;
  let turn = rnd(0, TAU), drift = rnd(0, 100), scroll = 0, high = 0, slow = 1, wild = 0;
  const bars = new Float32Array(64), lo = new Float32Array(64).fill(0.1), hi = new Float32Array(64).fill(0.5), wave = new Float32Array(DATA_W);
  const shot = () => SHOTS[shotIdx];

  function pick<T extends { weight: number }>(list: readonly T[], now: number, ok: (x: T) => boolean): number {
    const pool = list.map((x, i) => ({ x, i })).filter(({ x, i }) => i !== now && ok(x));
    let r = Math.random() * pool.reduce((a, p) => a + p.x.weight, 0);
    for (const p of pool) if ((r -= p.x.weight) <= 0) return p.i;
    return pool[0]?.i ?? now;
  }
  const nextShot = (calm: boolean) => pick(SHOTS, shotIdx, s => !calm || s.calm);

  function nextFigure(calm: boolean) {
    figTime = 0;
    const next = lockedFig >= 0 ? lockedFig : pick(FIGURES, figIdx, g => (calm ? g.calm : g.id > 0));
    oldFig = figIdx; oldSides = sides; oldLens = lens; figMix = 0;
    figIdx = next;
    const s = FIGURES[next].sides;
    if (s) sides = s[Math.floor(rnd(0, s.length))];
  }

  function enterShot(i: number) {
    shotIdx = i;
    shotTime = move = beatsInShot = 0;
    mirror = Math.random() < 0.5 ? -1 : 1;
  }

  /** The new colours run outwards with a wave from (x, z). */
  function nextLook(x: number, z: number, speed: number) {
    if (front.r < 12) return;
    lookTime = 0;
    oldLook = look;
    if (lockedLook < 0) look = (look + 1 + Math.floor(rnd(0, LOOKS.length - 1))) % LOOKS.length;
    front.x = x; front.z = z; front.r = 0; front.speed = speed;
  }

  function dropHit() {
    sinceDrop = 0;
    // one huge splash, and for a moment time stands almost still
    splash(0, 0, 0.75, 7.5);
    slow = 0.2;
    wild = 1;
    front.r = 99;
    nextLook(0, 0, WAVE_SPEED);
    if (!views.held) enterShot(pickDropShot(SHOTS, ['top', 'tilt', 'under'], shotIdx));
    nextFigure(false);
    // the old drawing is gone at once, the new one waits for the wave to pass
    oldLens = 0;
    figMix = -1.2;
  }

  // --- audio -----------------------------------------------------------------------------------
  /** 64 log-spaced spectrum bars, each in its own auto range; the waveform from a rising zero. */
  function readSound(audio: AudioFrame, sens: number, dt: number) {
    const s = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
    const fall = 1 - Math.exp(-dt / 0.16), up = 1 - Math.exp(-dt / 1.5), down = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 64; i++) {
      const a = Math.floor(2 * Math.pow(260, i / 64)), b = Math.max(a + 1, Math.floor(2 * Math.pow(260, (i + 1) / 64)));
      const x = audio.silent ? 0 : avg(s, a, b) / 255;
      lo[i] = x < lo[i] ? x : lo[i] + (x - lo[i]) * up;
      hi[i] = x > hi[i] ? x : hi[i] + (x - hi[i]) * down;
      const v = clamp(((x - lo[i]) / Math.max(0.14, hi[i] - lo[i])) * Math.min(1, x * 2.5) * sens);
      bars[i] = v > bars[i] ? v : bars[i] + (v - bars[i]) * fall;
    }
    const { left, right } = audio.stereo();
    let l = 0, r = 0, peak = 0.02, start = 0;
    for (let i = 0; i < left.length; i += 4) { l += left[i] * left[i]; r += right[i] * right[i]; peak = Math.max(peak, Math.abs(left[i] + right[i]) / 2); }
    lev = audio.silent ? [0, 0] : [Math.sqrt((l * 4) / left.length), Math.sqrt((r * 4) / left.length)];
    for (let i = 1; i < 700; i++) if (left[i - 1] + right[i - 1] <= 0 && left[i] + right[i] > 0) { start = i; break; }
    const gain = audio.silent ? 0 : (Math.min(1, peak * sens * 2.2) / peak) * 0.5;
    for (let i = 0; i < DATA_W; i++) {
      let v = 0;
      for (let k = 0; k < 10; k++) v += left[start + i * 10 + k] + right[start + i * 10 + k];
      wave[i] = (v / 20) * 2 * gain;
    }
    // light can only draw a smooth line
    for (let n = 0; n < 12; n++) for (let i = 1, a = wave[0]; i < DATA_W - 1; i++) { const b = wave[i]; wave[i] = (a + 2 * b + wave[i + 1]) / 4; a = b; }
  }

  /** The newest waveform lies in front; every half a beat or so it moves one row back. */
  function writeData(dt: number, speed: number) {
    scroll += dt * speed * (0.5 + 3.2 * level);
    while (scroll >= 1) {
      scroll -= 1;
      data.copyWithin(0, DATA_W, DATA_W * WAVES);
    }
    data.set(wave, DATA_W * (WAVES - 1));
    for (let i = 0; i < DATA_W; i++) {
      const x = (i / (DATA_W - 1)) * 63, a = Math.floor(x);
      data[DATA_W * WAVES + i] = lerp(bars[a], bars[Math.min(63, a + 1)], x - a);
    }
    gl.bindTexture(gl.TEXTURE_2D, dataT);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, DATA_W, DATA_H, gl.RED, gl.FLOAT, data);
  }

  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.13;
    calmMix += ((calm ? 1 : 0) - calmMix) * (1 - tau(0.8));
    const rms = audio.silent ? 0 : audio.level.rms;
    energy += (Math.min(1, rms * sens * 2.2) - energy) * (1 - tau(0.5));
    level += (Math.min(1, rms * sens * 2.2) - level) * (1 - tau(0.09));
    high += (avg(bars, 40, 64) - high) * (1 - tau(0.1));

    // a drop: the level well above its slow baseline, with a beat
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3) * clamp((eWarm - 3) / 3) : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.15 : 0.8));
    sinceDrop += dt;
    if ((drop > 0.6 && dropArmed && !calm && energy > 0.28 && sinceDrop > 12) || (loopDrop && sinceDrop > 7)) { dropArmed = false; dropHit(); }
    if (drop < 0.25) dropArmed = true;

    if (beatHit(audio)) {
      const raw = beatStrength(audio), p = Math.min(1.2, raw * sens), one = audio.beat.barBeat === 0;
      const back = audio.beat.divisor === 2 ? audio.beat.barBeat === 2 : audio.beat.barBeat % 2 === 1;
      pulse = Math.max(pulse, p);
      punch = Math.max(punch, p);
      side = -side;
      if (raw >= STRONG_BEAT) {
        beatsInShot++;
        if (sinceDrop > 0.6) {
          if (one) splash(0, 0, 0.5, 1.15 * p);
          else {
            // around the middle, as many as the drawing has sides
            const n = wild > 0.3 ? 6 : back ? 2 : 3, r = back ? 3.2 : 2.3, a0 = turn + audio.beat.barBeat * 0.8;
            for (let i = 0; i < n; i++) splash(Math.cos(a0 + (i / n) * TAU) * r * 1.3, Math.sin(a0 + (i / n) * TAU) * r, 0.4, 0.6 * p);
          }
          if (back) {
            const m = Math.max(0.15, (lev[0] + lev[1]) / 2);
            edges[0] = 0.5 * p * clamp(lev[0] / m, 0.2, 1.6);
            edges[1] = 0.5 * p * clamp(lev[1] / m, 0.2, 1.6);
          }
        }
        const hold = (energy > 0.45 ? 6.5 : 9) / clamp(speed, 0.4, 2);
        if (one && lookTime > 18) nextLook(0, 0, 5.5);
        if (!views.held && beatsInShot >= 3 && shotTime > (one ? hold : hold + 2)) {
          enterShot(nextShot(false));
          if (figTime > 10) nextFigure(false);
        } else if (figTime > (one ? 10 : 13) || (FIGURES[figIdx].id === 0 && figTime > 2)) nextFigure(false);
      } else if (p > 0.06) splash(rnd(-4, 4), rnd(-2.4, 2.4), 0.45, 1.1 * p);
    }
    const snare = audio.onsets.snare, hat = audio.onsets.hat;
    if (snare.hit) {
      const p = clamp(snare.strength / 1.5) * Math.min(1, sens) * (calm ? 0.35 : 1), a = (Math.random() < 0.5 ? 1 : -1) * rnd(0.5, 0.9);
      if (p > 0.25) { chop[0] = Math.cos(a); chop[1] = Math.sin(a); chop[2] = rnd(-3.5, 3.5); chop[3] = 1.1 * p; }
    }
    if (hat.hit) {
      const p = clamp(hat.strength / 1.5) * Math.min(1.3, sens);
      for (let i = 0; i < 3; i++) splash(rnd(-7, 7), rnd(-4, 4), 0.2, 0.5 * p);
    }
    // silence: now and then a drop falls
    if (calm && Math.random() < dt * 0.35) splash(rnd(-4, 4), rnd(-2.5, 2.5), 0.3, 0.8);

    pulse *= tau(0.18);
    punch *= tau(0.3);
    wild *= tau(2.5);
    slow += (1 - slow) * (1 - tau(0.5));
    // on the beat the drawing snaps into focus, then it lets go a little
    const want = calm ? 0.75 * Math.sin(drift * 0.55) : side * (0.55 + 0.2 * level + 0.45 * punch);
    lens += (want - lens) * (1 - tau(calm ? 0.5 : 0.045));
    figMix = Math.min(1, figMix + dt / 0.5);

    turn += dt * speed * (0.08 + 0.35 * level) * (1 - 0.6 * calmMix);
    drift += dt * speed * (0.55 + 0.6 * level) * slow;
    front.r += dt * front.speed * slow;
    figTime += dt;
    lookTime += dt;

    if (calm) {
      if (figTime > 16 / Math.max(0.3, speed)) nextFigure(true);
      if (lookTime > 45) nextLook(rnd(-3, 3), rnd(-2, 2), 1.6);
      if (!views.held && pendingCut < 0 && shotTime > 20 / Math.max(0.3, speed)) pendingCut = nextShot(true);
    }
    if (pendingCut >= 0) {
      cutFade += dt / 0.7;
      if (cutFade >= 1) { enterShot(pendingCut); pendingCut = -1; }
    } else cutFade = Math.max(0, cutFade - dt / 0.9);
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, scale: number, hue: number) {
    const s = shot(), v = s.view(Math.min(1.6, move), mirror, turn);
    const pos: V3 = [v.pos[0] + 0.02 * Math.sin(time * 0.43), v.pos[1] + 0.015 * Math.sin(time * 0.57), v.pos[2]];
    const F = norm([v.look[0] - pos[0], v.look[1] - pos[1], v.look[2] - pos[2]]), R = norm(cross(F, v.up)), Up = cross(R, F);
    const foc = v.foc * clamp(aspect / 1.6, s.wide, 1) * clamp(scale, 0.5, 3) * (1 + 0.012 * pulse);
    const set = (n: Field, ...values: number[]) => U.set(values, AT[n]);
    const fig = FIGURES[figIdx];
    set('res', W, H, aspect, (tick = 1 - tick) - 0.5);
    set('cam', ...pos, foc);
    set('camR', ...R, 0);
    set('camU', ...Up, 0);
    set('camF', ...F, 2 / (foc * H));
    const prism = lerp(LOOKS[oldLook].prism, LOOKS[look].prism, clamp(front.r / 5));
    colours = prism > 0 ? 3 : 1;
    set('opt', prism > 0 ? 1 : 0, prism, s.chop, s.shafts * (1 + 0.5 * pulse + wild));
    set('fig0', fig.id, Math.max(0, figMix), lens, sides);
    set('fig1', FIGURES[oldFig].id, clamp(1 - figMix), oldLens, oldSides);
    // the swell makes room for the drawing
    set('turn', turn, drift, fig.id ? lerp(0.1, 0.25, calmMix) : 1, scroll);
    set('snd', level, pulse, wild, high);
    const a = 0.3 * Math.sin(drift * 0.08);
    set('lampA', ...norm([0.34 + 0.2 * a, 1, -0.42]), s.exposure * (0.92 + 0.12 * pulse));
    set('lampB', ...norm([-0.42, 1, -0.2 + 0.3 * a]), 0.11 + 0.03 * pulse);
    set('front', front.x, front.z, front.r, 0.35 + 0.06 * Math.min(front.r, 10));
    [LOOKS[look], LOOKS[oldLook]].forEach((k, i) => {
      const at = (n: Field) => AT[n] + i * 4;
      U.set([...hueRotate(k.a, hue), k.contrast], at('colA'));
      U.set([...hueRotate(k.b, hue), k.apart], at('colB'));
      U.set([...k.water, k.glow], at('water'));
      U.set([...hueRotate(k.floor, hue), k.sparkle], at('floor'));
      U.set([k.mosaic, k.sand, k.polish, k.ambient], at('mat'));
    });
    set('lens', 0.14 + 0.08 * pulse, 0.035, 1 - clamp(cutFade), time % 1000);
  }

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      if (time > 1.2) adapt(dt);
      if (!outputs.length) return;
      const sens = settings.sensitivity, speed = settings.speed;
      readSound(audio, sens, dt);
      readAudio(audio, sens, dt, speed);
      writeData(dt, speed);
      shotTime += dt;
      move += dt * speed * (0.03 + 0.04 * energy);
      writeUniforms(time, settings.scale, settings.hueShift);
      ubo.upload();

      flow(Math.min(dt, 1 / 24) * slow * clamp(speed, 0.3, 2));
      passes.draw(heightT, prog.height, [water[cur].tex, dataT]);
      passes.draw(slopeT, prog.slope, [heightT.tex]);
      gl.enable(gl.BLEND);
      gl.blendColor(0.5, 0.5, 0.5, 0.5);
      gl.blendFunc(gl.ONE, gl.CONSTANT_COLOR);
      passes.draw(mapT, prog.halve);
      gl.blendFunc(gl.ONE, gl.ONE);
      passes.use(prog.caustic);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slopeT.tex);
      gl.bindVertexArray(gridVao);
      gl.drawElementsInstanced(gl.TRIANGLES, GRID_INDICES, gl.UNSIGNED_INT, 0, colours);
      gl.bindVertexArray(emptyVao);
      gl.disable(gl.BLEND);
      gl.bindTexture(gl.TEXTURE_2D, mapT.tex);
      gl.generateMipmap(gl.TEXTURE_2D);

      passes.draw(glowT, prog.glow, [mapT.tex, slopeT.tex]);
      passes.draw(softT, prog.soft, [glowT.tex]);
      passes.draw(sceneT, prog.scene, [mapT.tex, slopeT.tex, noiseT, softT.tex]);
      passes.use(prog.first);
      gl.uniform2f(prog.first.loc('uPx'), 0.5 / downs[0].w, 0.5 / downs[0].h);
      passes.draw(downs[0], prog.first, [sceneT.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[1].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);
      passes.draw(null, prog.final, [sceneT.tex, ups[0].tex, flares[1].tex]);
    },

    dispose() {
      for (const t of [...outputs, ...water, heightT, slopeT, mapT]) deleteTarget(gl, t);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(dataT);
      gl.deleteBuffer(indices);
    },
  });
};

export default Caustics;

export const options = [
  choice('figure', 'Figure', FIGURES.map(x => x.name)),
  choice('look', 'Look', LOOKS.map(x => x.name)),
];
