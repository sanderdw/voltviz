/**
 * Event Horizon. A black hole and the disc of hot gas that falls into it, seen through the light
 * it bends. The far side of the disc rises over the shadow and its underside shows below it,
 * because light from there really takes that way around.
 *
 * Every light path around a black hole that does not turn lies in a plane, so one small texture
 * holds all paths from the camera: 1 / radius by the angle at which a ray leaves the lens and the
 * angle it has travelled around the hole. It is integrated once per frame (PATH_FS). A pixel then
 * looks up where its path crosses the disc, up to twice, instead of marching there.
 *
 * Music: the disc is a record of the last second and a half. The spectrum enters at the inner edge,
 * one band per direction, and runs outwards. A kick throws a ring of heat, pulls the camera in and
 * sends a gravitational wave through the picture, which bends the light it passes. Snares light two
 * clumps of gas and the thin ring of light around the shadow, hats glitter in the gas and the
 * stars. On a drop the disc is swallowed, then two jets break out along the axis.
 *
 * Units: the Schwarzschild radius is 1. URL parameters: shot=edge|tilt|high|dive|over|rim|far,
 * look=gargantua|quasar|magnetar|absinthe, drop=1 (a drop every eight seconds).
 */
import { createCinema, createCuts, createLooks, fitFocal, noiseTexture, sceneBlock, setCamera } from '../lib/cinema';
import { hueRotate } from '../lib/film';
import { Score, smooth, TAU } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

/** The path texture: launch angle × travelled angle, up to one and a half turns. */
const PATHS = 384, STEPS = 224;
const WAVES = 4, CLUMPS = 6, RIPPLES = 3;
/** The record in the disc: bands × moments, and moments per second. */
const BANDS = 64, ROWS = 128, RATE = 60;
/** Heat runs outwards at DRIFT * (LIMIT - radius) per second. */
const DRIFT = 0.3, LIMIT = 27.3;
const INNER = 2.55, OUTER = 11.5;
const SCALES = [1, 0.85, 0.72, 0.6, 0.5] as const;

const { glsl, offset, floats, film } = sceneBlock({
  hole: 1,   // camera distance, critical launch angle, scale, tan of the pixel angle
  disc: 1,   // heat, density, inner edge, thickness
  flow: 1,   // two flow phases (seconds), blend, slow turn of the whole disc
  jet: 1,    // strength, reach, phase, glow at the foot
  sky: 1,    // star brightness, twinkle seed, twinkle, nebula
  wave: WAVES,   // radius, strength, width
  clump: CLUMPS, // radius, angle, strength, length
  ripple: RIPPLES, // place and width in critical angles, strength
  beat: 1,   // kick, snare, hat, newest row of the record
  face: 1,   // direction of the camera around the axis
});

const COMMON = glsl + /* glsl */ `
const float PI = 3.14159265, TURN = ${(3 * Math.PI).toFixed(6)};
// The paths spread out without limit next to the critical angle: spend the texture there.
float toLaunch(float x) {
  float s = 2.0 * x - 1.0, c = u.hole.y;
  return s < 0.0 ? c + c * s * s * s : c + (PI - c) * s * s * s;
}
float fromLaunch(float a) {
  float c = u.hole.y, s = a < c ? -pow((c - a) / c, 0.333333) : pow((a - c) / (PI - c), 0.333333);
  return 0.5 + 0.5 * s;
}
`;

/** u = 1/r along the path: u'' = 1.5 u² - u, in units of the Schwarzschild radius. */
const PATH_FS = FS_IO + COMMON + /* glsl */ `
void main() {
  float launch = clamp(toLaunch((vUv.x * ${PATHS}.0 - 0.5) / ${PATHS - 1}.0), 0.0004, PI - 0.0004), turn = vUv.y * TURN;
  float w = 1.0 / u.hole.x, dw = w * sqrt(1.0 - w) / tan(launch);
  int n = int(ceil(turn / 0.045));
  float h = turn / float(n);
  for (int i = 0; i < n; i++) {
    dw += 0.5 * h * (1.5 * w * w - w);
    w += h * dw;
    dw += 0.5 * h * (1.5 * w * w - w);
    if (w > 1.15 || w < -0.3) break;
  }
  fragColor = vec4(clamp(w, -0.3, 1.15), 0.0, 0.0, 1.0);
}
`;

/** How far each path is bent in the end: the travelled angle at infinity, less that of a straight line. */
const BEND_FS = FS_IO + COMMON + /* glsl */ `
void main() {
  float launch = clamp(toLaunch((vUv.x * ${PATHS}.0 - 0.5) / ${PATHS - 1}.0), 0.0004, PI - 0.0004);
  float w = 1.0 / u.hole.x, dw = w * sqrt(1.0 - w) / tan(launch), turn = 0.0;
  const float h = 0.03;
  for (int i = 0; i < 420; i++) {
    float before = w;
    dw += 0.5 * h * (1.5 * w * w - w);
    w += h * dw;
    dw += 0.5 * h * (1.5 * w * w - w);
    if (w > 1.15) break;
    if (w < 0.0) { turn += h * before / (before - w); break; }
    turn += h;
  }
  fragColor = vec4(w > 0.0 ? 9.0 : turn - (PI - launch), 0.0, 0.0, 1.0);
}
`;

const SCENE_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D pathT;
uniform sampler2D bendT;
uniform sampler2D noiseT;
uniform sampler2D soundT;

float hash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
/** The sound that is now at this radius: bass to the left and right of the hole, treble in front and behind. */
float sound(float r, float angle) {
  float age = log(${(LIMIT - INNER).toFixed(2)} / (${LIMIT.toFixed(1)} - r)) / ${DRIFT};
  float side = abs(sin(angle - u.face.x + 0.45 * age));
  float x = 1.0 - side;
  return textureLod(soundT, vec2((0.5 + x * ${BANDS - 1}.0) / ${BANDS}.0, (u.beat.w - 1.0 - max(age, 0.0) * ${RATE}.0) / ${ROWS}.0), 0.0).r;
}
float along(float x, float turn) { return textureLod(pathT, vec2((x * ${PATHS - 1}.0 + 0.5) / ${PATHS}.0, turn / TURN), 0.0).r; }

// --- the sky behind everything ---
vec3 stars(vec3 d, float px, float cells, float seed) {
  vec3 a = abs(d);
  float m = max(a.x, max(a.y, a.z));
  vec2 q = a.x == m ? d.yz / d.x : a.y == m ? d.xz / d.y : d.xy / d.z;
  float face = a.x == m ? sign(d.x) : a.y == m ? 2.0 * sign(d.y) : 3.0 * sign(d.z);
  vec2 g = q * cells, id = floor(g);
  vec3 key = vec3(id, face * 17.0 + seed);
  float bright = hash(key);
  if (bright < 0.62) return vec3(0.0);
  vec2 at = 0.2 + 0.6 * vec2(hash(key + 7.1), hash(key + 3.7));
  float r = length(g - id - at) / cells, w = max(px * 0.85, 0.00042);
  float mag = pow((bright - 0.62) / 0.38, 7.0);
  float e = exp(-r * r / (w * w)) * (0.05 + 2.6 * mag) * min(1.0, sq(0.0011 / w));
  float shine = fract(hash(key + 11.0) + u.sky.y);
  e *= 1.0 + 6.0 * u.sky.z * step(0.86, shine);
  float tone = hash(key + 5.0);
  return e * mix(vec3(1.0, 0.72, 0.5), vec3(0.62, 0.78, 1.0), tone);
}
vec3 heaven(vec3 d, float px) {
  vec3 c = stars(d, px, 38.0, 1.0) + stars(d.yzx, px, 74.0, 9.0) * 0.55;
  float milky = exp(-9.0 * sq(dot(d, normalize(vec3(0.32, 0.86, -0.4)))));
  float lod = clamp(log2(px * 300.0), 1.0, 6.0);
  float n = textureLod(noiseT, d.xy * 0.42 + d.z * 0.21, lod).r, m = textureLod(noiseT, d.zx * 0.93 - d.y * 0.37, lod).g;
  float dust = smoothstep(0.25, 0.9, m);
  float wisp = textureLod(noiseT, d.yz * 2.3 + d.x * 1.1, lod + 1.0).b;
  c += u.sky.w * milky * n * n * (1.0 - 0.8 * dust) * (0.25 + 1.1 * wisp) * (0.12 * u.colB.rgb + vec3(0.09, 0.1, 0.14));
  return c * u.sky.x;
}

// --- the gas ---
/** Streaks of gas at one flow phase: the inner parts have run ahead. */
float streaks(float r, float angle, float seconds, float lod, float seed) {
  float turned = (angle - seconds * 5.2 / (r * sqrt(r))) / (2.0 * PI);
  vec2 q = vec2(turned, r * 0.105 + seed);
  float broad = textureLod(noiseT, q * vec2(2.0, 1.4), lod).r;
  float fine = textureLod(noiseT, q * vec2(5.0, 4.3) + 0.31, lod + 2.0).g;
  float thread = textureLod(noiseT, q * vec2(3.0, 13.0) + 0.67, lod + 3.0).b;
  return broad * 0.5 + fine * 0.28 + thread * 0.32;
}
/** Light and opacity of the disc where the path meets it. slab: -1..1 through its thickness. */
vec4 gas(vec3 p, float r, vec3 toEye, float slab, float px) {
  float rin = u.disc.z;
  float edge = smoothstep(rin, rin + 0.55, r) * smoothstep(${OUTER.toFixed(1)}, ${(OUTER * 0.55).toFixed(2)}, r);
  if (edge < 0.002) return vec4(0.0);
  float angle = atan(p.z, p.x) + u.flow.w;
  float lod = clamp(log2(px * 27.0), 0.0, 5.0);
  float a = streaks(r, angle, u.flow.x, lod, slab * 0.03);
  float b = streaks(r, angle, u.flow.y, lod, slab * 0.03 + 0.43);
  float n = mix(a, b, u.flow.z);
  // keep the contrast where the two phases overlap
  n = 0.5 + (n - 0.5) * (1.0 + 0.45 * (1.0 - abs(2.0 * u.flow.z - 1.0)));
  float t = (r - ${INNER.toFixed(2)}) / ${(OUTER - INNER).toFixed(2)};
  float tone = sound(r, atan(p.z, p.x));
  float heat = pow(${INNER.toFixed(2)} / r, 1.25);

  float extra = 0.0;
  for (int i = 0; i < ${WAVES}; i++) {
    vec4 q = u.wave[i];
    float x = (r - q.x) / q.z;
    extra += q.y * exp(-x * x) * (0.35 + 0.9 * n);
  }
  for (int i = 0; i < ${CLUMPS}; i++) {
    vec4 q = u.clump[i];
    float x = (r - q.x) / 0.42, y = mod(angle - q.y + PI, 2.0 * PI) - PI;
    // the tail lags behind, along the shear
    y += (r - q.x) * q.w * 0.42;
    y /= y < 0.0 ? q.w : 0.13;
    extra += q.z * exp(-x * x - y * y);
  }

  // sound and heat thicken the gas
  float dense = edge * smoothstep(0.3 + 0.16 * t, 0.94, n + 0.22 * (1.0 - t) + 0.36 * tone + 0.1 * min(extra, 1.5) - 0.06);
  // the gas on one side comes towards the lens at up to half the speed of light
  float speed = sqrt(0.5 / max(r - 1.0, 0.6));
  vec3 dir = vec3(-p.z, 0.0, p.x) / r;
  float shift = sqrt(max(1.0 - 1.5 / r, 0.04)) / (1.0 - speed * dot(dir, toEye));
  float glint = u.beat.z * min(u.disc.x, 1.0) * smoothstep(0.64, 0.84, textureLod(noiseT, vec2(angle * 5.7296, r * 0.9) + u.sky.y * vec2(7.0, 3.0), max(0.0, lod - 1.0)).b);
  float power = heat * (0.09 + 0.16 * t + (2.6 + 2.2 * t) * tone * sqrt(tone)) * u.disc.x + extra * (0.6 + 0.6 * heat) + 1.1 * glint;
  float beam = pow(shift, 2.2);
  float hot = max(0.0, (heat * 0.78 + 0.34 * extra + 0.42 * tone - 0.08 + 0.5 * glint + 0.5 * (n - 0.55)) * shift);
  vec3 col = mix(u.colB.rgb * (0.4 + 0.6 * hot), u.colA.rgb, smoothstep(0.1, 0.62, hot));
  col = mix(col, vec3(1.0, 0.96, 0.9) * dot(u.colA.rgb, vec3(0.45, 0.45, 0.35)) * 1.7, smoothstep(0.7, 1.7, hot) * 0.7);
  float body = mix(1.0, 0.55, abs(slab));
  float e = dense * power * beam * (0.12 + 2.1 * n * n * n);
  // the brightest gas keeps its streaks: compress it before the film does
  e = e * 3.0 / (1.0 + 0.24 * e);
  return vec4(col * e, sat(dense * 1.25 * u.disc.y * body));
}

void main() {
  vec3 d = normalize(viewRay(plane(vUv)));
  float R = u.hole.x;
  vec3 e1 = u.cam.xyz / R;
  float ca = -dot(d, e1);
  vec3 side = d + e1 * ca;
  float sa = length(side), launch = atan(sa, ca);
  // gravitational waves: rings that push the light out and pull it in as they pass
  float at = launch / u.hole.y, push = 0.0;
  for (int i = 0; i < ${RIPPLES}; i++) {
    float y = (at - u.ripple[i].x) / u.ripple[i].y;
    push += u.ripple[i].z * y * exp(-y * y);
  }
  launch = max(launch + push * u.hole.y, 1e-4);
  vec3 e2 = side / max(sa, 1e-5);
  float x = fromLaunch(launch), pixel = u.hole.w;

  // where the plane of this path cuts the disc: cos(turn - tilt) = 0, every half turn
  float A = max(length(vec2(e1.y, e2.y)), 1e-4), tilt = atan(e2.y, e1.y);
  float first = mod(tilt + 0.5 * PI, PI);
  vec3 col = vec3(0.0);
  float through = 1.0, before = 1.0;
  for (int k = 0; k < 2; k++) {
    int layers = k == 0 ? 3 : 1;
    for (int j = 0; j < layers; j++) {
      float slab = k == 0 ? float(j - 1) : 0.0;
      float open = slab * u.disc.w / A;
      if (abs(open) > 0.98) continue;
      float turn = first + float(k) * PI + asin(open);
      if (turn < 0.004 || turn > TURN - 0.02) continue;
      float w = along(x, turn);
      if (w < ${(1 / OUTER).toFixed(5)} || w > 0.45) continue;
      float r = 1.0 / w, dr = -(along(x, turn + 0.02) - along(x, turn - 0.02)) / 0.04 * r * r;
      vec3 out3 = cos(turn) * e1 + sin(turn) * e2, on = cos(turn) * e2 - sin(turn) * e1;
      vec3 travel = normalize(dr * out3 + r * on);
      float far = length(out3 * r - u.cam.xyz) + float(k) * 3.0;
      vec4 g = gas(out3 * r, r, -travel, slab, pixel * far / (0.25 + 0.75 * abs(travel.y)));
      float share = layers == 3 ? 0.5 : 1.0;
      col += through * g.rgb * share * (1.0 + float(k) * (0.6 + 2.2 * u.beat.y));
      through *= 1.0 - g.a * share;
    }
    if (k == 0) before = through;
  }
  // Light that went around once more is a line thinner than a pixel, right at the critical angle.
  float line = (launch - u.hole.y * 1.002) / (pixel * 0.8 + u.hole.y * 0.0012);
  col += sq(through) * mix(u.colA.rgb, vec3(1.0), 0.25) * exp(-line * line) * (0.25 + 0.9 * u.beat.x + 3.5 * u.beat.y) * (0.3 + u.disc.x);

  // the sky, bent; nothing comes back from inside the critical angle
  float px = fwidth(launch), lit = smoothstep(-0.5 * px, 0.7 * px, launch - u.hole.y);
  if (lit > 0.0) {
    float bend = textureLod(bendT, vec2((x * ${PATHS - 1}.0 + 0.5) / ${PATHS}.0, 0.5), 0.0).r;
    float turn = PI - launch + bend;
    vec3 to = cos(turn) * e1 + sin(turn) * e2;
    float spread = clamp(length(fwidth(to)) * 0.7, pixel, 0.3);
    if (bend < 7.0) col += through * lit * heaven(to, spread);
  }

  // the jets: two narrow cones of light along the axis
  if (u.jet.x > 0.002) {
    float den = max(1.0 - d.y * d.y, 1e-4), s = dot(d.xz, -u.cam.xz) / den;
    if (s > 0.0) {
      vec3 p = u.cam.xyz + d * s;
      float h = abs(p.y), w = 0.12 + 0.05 * h, r = length(p.xz);
      float reach = smoothstep(u.jet.y, u.jet.y * 0.4, h);
      // seen from the side a cone has a left and a right: two strands wind around each other
      float at = dot(p.xz, normalize(vec2(-d.z, d.x))) / w;
      float wind = 0.3 * sin(h * 0.62 - u.jet.z * 34.0) * smoothstep(0.5, 6.0, h);
      float gust = textureLod(noiseT, vec2(h * 0.03 - u.jet.z, at * 0.045 + 0.2 * sign(p.y)), 1.0).r;
      float core = 0.75 * exp(-9.0 * sq(at - wind)) + 0.4 * exp(-14.0 * sq(at + 1.3 * wind)), halo = exp(-1.6 * sq(r / w));
      float e = u.jet.x * reach * (core * (0.5 + 1.3 * gust) + 0.34 * halo * gust) * (0.3 + 2.2 / (1.0 + 0.45 * h));
      // the lower jet stands behind the disc, both start outside the shadow
      e *= smoothstep(1.0, 3.4, h) * (p.y * u.cam.y > 0.0 ? 1.0 : before) * smoothstep(0.05, 0.4, den);
      col += e * mix(u.colB.rgb, vec3(0.75, 0.88, 1.0), 0.35 + 0.65 * core);
    }
  }
  // the air around the hole does not exist, but the lens is not perfect
  col += u.colA.rgb * u.jet.w * exp(-3.4 * abs(launch - u.hole.y) / u.hole.y) * 0.011;
  fragColor = vec4(min(col, vec3(60.0)), 0.0);
}
`;

interface Look { hot: V3; cool: V3; sky: number }
const LOOKS: Record<string, Look> = {
  gargantua: { hot: [1, 0.56, 0.2], cool: [1, 0.13, 0.02], sky: 1 },
  quasar: { hot: [0.36, 0.66, 1], cool: [0.24, 0.1, 1], sky: 1 },
  magnetar: { hot: [1, 0.3, 0.52], cool: [0.36, 0.05, 0.95], sky: 0.9 },
  absinthe: { hot: [0.45, 1, 0.52], cool: [0.01, 0.46, 0.5], sky: 0.9 },
};

interface Shot {
  name: string;
  /** Distance, height above the disc in degrees, focal length, roll. */
  r: number; up: number; focal: number; roll: number;
  /** Aim beside the hole, in its radii: right and up. */
  off?: [number, number];
  /** Speed at which the camera falls towards the hole. */
  fall?: number;
}
const SHOTS: readonly Shot[] = [
  { name: 'tilt', r: 23, up: 11, focal: 2.05, roll: -0.16, fall: 0.05 },
  { name: 'edge', r: 21, up: 3.4, focal: 2.2, roll: 0.06, fall: 0.04 },
  { name: 'high', r: 24, up: 37, focal: 2.1, roll: 0.24, fall: 0.03 },
  { name: 'dive', r: 8.6, up: 8, focal: 0.92, roll: -0.3, fall: 0.07 },
  { name: 'over', r: 27, up: 76, focal: 2.3, roll: 0.1, fall: 0.03 },
  { name: 'rim', r: 14, up: 6.5, focal: 2.3, roll: 0.12, off: [3.1, 0.7], fall: 0.03 },
  { name: 'far', r: 40, up: 17, focal: 2.05, roll: -0.42, fall: 0.05 },
];

/** Seconds after which the gas has sheared so far that it is replaced by fresh gas. */
const RENEW = 9;

const EventHorizon: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'eventhorizon', {
    ...film,
    path: { fs: PATH_FS },
    bend: { fs: BEND_FS },
    scene: { fs: SCENE_FS, textures: ['pathT', 'bendT', 'noiseT', 'soundT'] },
  }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl);
  const pathT = createTarget(gl, PATHS, STEPS, 'r16f'), bendT = createTarget(gl, PATHS, 1, 'r16f');
  const soundT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, soundT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, BANDS, ROWS, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(BANDS * ROWS));
  setSampling(gl, 'linear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  const cinema = createCinema(gl, canvas, passes, prog, { scales: SCALES });

  const params = new URLSearchParams(window.location.search);
  const repeatDrop = params.get('drop') === '1';
  const cuts = createCuts(SHOTS, params, { beats: 32, seconds: 21, drop: ['tilt', 'far', 'high'] });
  const looks = createLooks(LOOKS, params);

  const score = new Score();
  const waves = Array.from({ length: WAVES }, () => ({ r: 0, s: 0 }));
  const clumps = Array.from({ length: CLUMPS }, () => ({ r: 4, a: 0, s: 0, len: 0.2 }));
  const ripples = Array.from({ length: RIPPLES }, () => ({ at: 0, s: 0 }));
  /** The usual level of each band: what stands out from it is drawn brightest. */
  const usual = new Float32Array(BANDS), row = new Uint8Array(BANDS);
  let head = 0, hit = 0, pull = 0, rippleAt = 0;
  let waveAt = 0, clumpAt = 0, flow = 0, turn = 0, orbit = Math.random() * TAU, drift = Math.random() * 50;
  let jet = 0, jetPhase = 0, seed = 0, distance = 0, heat = 0.5, color = looks.look, colorTo = color, blend = 1;
  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number) => { U.set([a, b, c, d], offset[name]); };

  return app.instance({
    camera: cuts.views,
    resize: cinema.resize,

    frame({ audio, settings, dt, time }) {
      cinema.adapt(dt, time);
      const s = score;
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      if (cuts.advance(s)) { distance = 0; orbit += 1 + Math.random() * 4; }
      const shot = cuts.shot;

      // --- the drop: the disc is swallowed, then the jets break out
      const swallow = s.dropAge < 3 ? smooth(s.dropAge / 0.34) * (1 - smooth((s.dropAge - 0.55) / 1.6)) : 0;
      const burst = s.dropAge > 0.5 ? smooth((s.dropAge - 0.5) / 0.12) * Math.exp(-(s.dropAge - 0.5) / 3.6) : 0;
      if (s.dropped) { color = looks.look; looks.next(); colorTo = looks.look; blend = 0; }
      blend = Math.min(1, blend + s.step / 1.2);

      // --- the gas
      // weak kicks count as well: what matters is that the picture answers every one
      hit = Math.max(Math.pow(s.strike, 0.75), hit * Math.exp(-dt / 0.15));
      pull += (hit - pull) * (1 - Math.exp(-dt / 0.022));
      flow += s.step * (0.22 + 0.4 * s.level + 4.6 * hit);
      // everything in the disc lurches outwards on a hit and coasts in between
      const surge = s.step * (0.42 + 2 * hit);
      turn += s.step * 0.05;
      heat += ((s.calm ? 0.34 : 0.32 + 0.7 * s.level) - heat) * (1 - Math.exp(-dt / 0.25));
      if (s.strike > 0) {
        const w = waves[waveAt = (waveAt + 1) % WAVES];
        w.r = INNER - 0.1;
        w.s = 0.8 + 2.4 * s.strike;
        const p = ripples[rippleAt = (rippleAt + 1) % RIPPLES];
        p.at = 0.9;
        p.s = 0.1 + 0.3 * s.strike;
      }
      if (s.dropAge >= 0.55 && s.dropAge - s.step < 0.55) {
        for (const w of waves) { w.r = INNER; w.s = 0; }
        waves[0].s = 6;
        for (const p of ripples) p.s = 0;
        ripples[0].at = 0.9;
        ripples[0].s = 1;
      }
      for (const w of waves) {
        w.r += surge * DRIFT * (LIMIT - w.r);
        w.s *= Math.exp(-s.step / 0.6);
      }
      for (const p of ripples) {
        p.at += s.step * (7 + 2.2 * p.at);
        p.s *= Math.exp(-s.step / 0.3);
      }
      if (s.snap > 0.1) {
        // one on either side of the hole
        const a = Math.PI / 2 - orbit + turn + (Math.random() - 0.5) * 1.8;
        for (const side of [-1, 1]) {
          const c = clumps[clumpAt = (clumpAt + 1) % CLUMPS];
          c.r = 3.6 + Math.random() * 3;
          c.a = a + side * 1.2;
          c.s = 1.6 + 3.4 * s.snap;
          c.len = 0.16;
        }
      }
      for (const c of clumps) {
        c.a += s.step * 5.2 / Math.pow(c.r, 1.5);
        c.len = Math.min(2.4, c.len + s.step * 1.1);
        c.s *= Math.exp(-s.step / 0.55);
      }
      if (s.tick > 0) seed = Math.random();
      const jetTo = Math.max(burst * 2.4, s.calm ? 0 : 0.6 * smooth((s.level - 0.45) / 0.35) * hit);
      jet += (jetTo - jet) * (1 - Math.exp(-dt / (jetTo > jet ? 0.05 : 0.3)));
      jetPhase += s.step * (0.32 + 0.5 * hit + 0.5 * burst);

      // --- the record: this moment of the spectrum goes into every row since the last frame
      for (let i = 0; i < BANDS; i++) {
        // neighbours blend: single bands would draw thin spokes
        let x = 0;
        for (let k = -2; k <= 2; k++) x += s.spectrum[Math.min(BANDS - 1, Math.max(0, i + k))] * (3 - Math.abs(k)) / 9;
        usual[i] += (x - usual[i]) * (1 - Math.exp(-dt / 1.6));
        row[i] = 255 * Math.min(1, 0.34 * x + 2.8 * Math.max(0, x - usual[i]));
      }
      const last = Math.floor(head);
      head += surge * RATE;
      gl.bindTexture(gl.TEXTURE_2D, soundT);
      for (let y = Math.max(last + 1, Math.floor(head) - ROWS + 1); y <= Math.floor(head); y++) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y % ROWS, BANDS, 1, gl.RED, gl.UNSIGNED_BYTE, row);
      }

      // --- the camera falls slowly around the hole
      orbit += s.step * (0.035 + 0.03 * s.level);
      drift += s.step;
      distance += s.step * (shot.fall ?? 0);
      const scale = settings.scale;
      const r = Math.max(4.2, shot.r * (1 - 0.17 * (1 - Math.exp(-distance))) * (1 - 0.06 * pull) * (1 + 0.1 * swallow));
      const up = (shot.up + 1.4 * Math.sin(drift * 0.17)) * Math.PI / 180;
      const eye: V3 = [Math.sin(orbit) * Math.cos(up) * r, Math.sin(up) * r, Math.cos(orbit) * Math.cos(up) * r];
      const [ox, oy] = shot.off ?? [0, 0];
      const aim: V3 = [Math.cos(orbit) * ox, oy, -Math.sin(orbit) * ox];
      const aspect = canvas.width / canvas.height;
      const focal = fitFocal(shot.focal, aspect, 1.45) * (scale < 1 ? scale : 1 + (scale - 1) * 0.6);
      setCamera(U, offset, { eye, aim, focal, roll: shot.roll + 0.05 * Math.sin(drift * 0.11) });

      // --- uniforms
      const lerp3 = (a: V3, b: V3): V3 => a.map((x, i) => x + (b[i] - x) * smooth(blend)) as V3;
      const hot = hueRotate(lerp3(color.hot, colorTo.hot), settings.hueShift), cool = hueRotate(lerp3(color.cool, colorTo.cool), settings.hueShift);
      const f1 = (flow / RENEW) % 1, f2 = (f1 + 0.5) % 1;
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      U.set([...hot, 1.02 + 0.3 * hit], offset.colA);
      U.set([...cool, 0.1 + 0.07 * hit], offset.colB);
      set('lens', 0, 0, 0.1 + 0.16 * s.pulse + 0.2 * burst, 0.034);
      set('fx', 0, 0, 1, 0);
      set('jit', 0, 0, 0, time % 61);
      const critical = Math.asin(Math.min(1, 1.5 * Math.sqrt(3) * Math.sqrt(1 - 1 / r) / r));
      set('hole', r, critical, scale, 2 / (cinema.pic.h * focal));
      set('disc', heat * (1 - 0.94 * swallow) + 1.1 * burst * (1 - swallow) + 0.7 * hit, 1 - 0.8 * swallow,
        INNER + 0.4 * pull + 3.5 * swallow, 0.018 + 0.04 * s.bass);
      set('flow', (f1 - 0.35) * RENEW, (f2 - 0.35) * RENEW, Math.abs(2 * f1 - 1), turn);
      set('jet', jet, 7 + 30 * Math.min(1, jet), jetPhase, 0.4 + s.level + 1.4 * s.kick);
      set('sky', 1.05 * colorTo.sky, seed, s.hat, 0.42 + 0.2 * s.mid);
      waves.forEach((w, i) => U.set([w.r, w.s, 0.3 + 0.07 * (w.r - INNER), 0], offset.wave + i * 4));
      clumps.forEach((c, i) => U.set([c.r, c.a, c.s, c.len], offset.clump + i * 4));
      ripples.forEach((p, i) => U.set([p.at, 0.4 + 0.12 * p.at, p.s, 0], offset.ripple + i * 4));
      set('beat', hit, s.snare, s.hat, head % ROWS);
      set('face', Math.PI / 2 - orbit, 0, 0, 0);
      ubo.upload();

      passes.draw(pathT, prog.path);
      passes.draw(bendT, prog.bend);
      passes.draw(cinema.pic, prog.scene, [pathT.tex, bendT.tex, noise, soundT]);
      cinema.finish();
    },

    dispose() {
      cinema.dispose();
      deleteTarget(gl, pathT);
      deleteTarget(gl, bendT);
      gl.deleteTexture(noise);
      gl.deleteTexture(soundT);
    },
  });
};

export default EventHorizon;

export const options = [
  choice('look', 'Look', Object.keys(LOOKS)),
];
