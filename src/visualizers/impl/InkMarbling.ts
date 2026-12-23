/**
 * Ink Marbling. Inks float on a bath of thickened water, as in Turkish ebru and Japanese
 * suminagashi. A drop of ink pushes everything around it aside without mixing with it, a needle
 * drags the inks along, a comb does so in rows.
 *
 * Every one of those strokes has an exact formula (Lu, Jaffer et al., "Mathematical Marbling",
 * 2012), and so has its inverse. A pixel therefore walks back through the last strokes, newest
 * first, until it lands in the drop it came from: the edges are as sharp as the screen, at any
 * size, and a stroke can grow while others lie on top of it. Strokes that have come to rest are
 * baked into one large picture of the bath (BAKE_FS), so the cost does not grow with the song.
 *
 * Music: each kick lets a drop fall, four at the same place make rings. Snares pull a needle or
 * turn a whirl, hats sprinkle fine dots, the bass rocks the bath, the mids carry a slow current.
 * On a drop one huge spot of ink clears the bath, a comb follows and the colours change.
 *
 * URL parameters: shot=sheet|close|slant|drift, look=ebru|sumi|lagoon|nocturne|orchid,
 * drop=1 (a drop every eight seconds).
 */
import { createCinema, createCuts, createLooks, noiseTexture, sceneBlock, setCamera } from '../lib/cinema';
import { hueRotate } from '../lib/film';
import { clamp, mix, Score, smooth, TAU } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

/** Strokes a pixel walks through live; older ones are in the picture. */
const LIVE = 14;
/** Half the size of the bath, and the size of its picture. */
const HALF_W = 1.96, HALF_H = 1.12;
const PICTURE = [2560, 1464] as const;
const SCALES = [1, 0.85, 0.7, 0.58] as const;
const RIPPLES = 3;

const { glsl, offset, floats, film } = sceneBlock({
  bath: 1,   // wobble phase, wobble size, wet light, -
  lamp: 1,   // direction of the window, strength
  gold: 1,   // colour, glint
  ripple: RIPPLES, // x, z, radius, strength
  op: LIVE * 3,
});

const COMMON = glsl + /* glsl */ `
uniform ivec2 uRange; // the strokes to walk back through: from, to
const vec2 HALF = vec2(${HALF_W}, ${HALF_H});
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

/** Walks p back through the strokes. Ink that is met on the way adds to ink (rgb, gold); the rest is left. */
void marble(inout vec2 p, inout vec4 ink, inout float left) {
  for (int i = ${LIVE - 1}; i >= 0; i--) {
    if (i < uRange.x || i >= uRange.y) continue;
    vec4 a = u.op[i * 3], b = u.op[i * 3 + 1], c = u.op[i * 3 + 2];
    if (a.x < 0.5) { // a drop: centre, radius; colour, gold
      vec2 v = p - a.yz;
      float d = length(v), s = d - a.w, w = max(fwidth(d), 1e-5);
      float cover = left * sat(0.5 - s / w) * step(1e-4, a.w);
      ink += vec4(b.rgb, b.w) * cover;
      left -= cover;
      // right at the edge the bath is stretched without limit: stop one pixel short of it
      p = a.yz + v * sqrt(max(1.0 - a.w * a.w / max(d * d, 1e-9), min(1.6 * w / max(d, 1e-5), 1.0) * step(1e-4, a.w)));
    } else if (a.x < 1.5) { // a needle or a comb: point, angle; pull, softness, spacing, bend
      vec2 m = vec2(cos(a.w), sin(a.w)), n = vec2(-m.y, m.x), v = p - a.yz;
      float across = dot(v, n) + b.w * sin(dot(v, m) * 3.1);
      if (b.z > 0.0) across = mod(across + 0.5 * b.z, b.z) - 0.5 * b.z;
      p -= m * b.x * exp(-abs(across) / b.y);
    } else if (a.x < 2.5) { // a whirl: centre, radius; pull, softness
      vec2 v = p - a.yz;
      float d = max(length(v), 1e-3), t = b.x * exp(-abs(d - a.w) / b.y) * smoothstep(0.0, 0.05, d) / max(d, 0.09);
      float cs = cos(t), sn = sin(t);
      p = a.yz + vec2(cs * v.x + sn * v.y, cs * v.y - sn * v.x);
    } else { // dots from a brush: centre, size of the cloud; colour, gold; seed, grid, growth
      vec2 q = p / c.y, id = floor(q);
      float h = hash(id + c.x), size = c.z * (0.1 + 0.24 * hash(id + c.x + 5.0));
      vec2 at = id + 0.35 + 0.3 * vec2(hash(id + c.x + 9.0), hash(id + c.x + 13.0));
      float far = length(at * c.y - a.yz) / a.w, d = length(q - at);
      // a dot needs both a throw of the dice and to be near the brush; the grid changes at cell
      // borders, so its width comes from p itself
      float w = max(length(fwidth(p)) * 0.7 / c.y, 1e-4);
      float cover = left * step(h, 0.62 * exp(-far * far * 2.2)) * sat(0.5 - (d - size) / w);
      ink += vec4(b.rgb, b.w) * cover;
      left -= cover;
    }
  }
}
vec2 toPicture(vec2 p) { return p / HALF * 0.5 + 0.5; }
`;

/** The picture under the oldest strokes, drawn once more with those strokes in it. */
const BAKE_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D bathT;
/** Catmull-Rom in nine reads: a picture that is resampled a hundred times must stay sharp. */
vec4 sharp(vec2 uv) {
  vec2 size = vec2(textureSize(bathT, 0)), s = uv * size, tc = floor(s - 0.5) + 0.5, f = s - tc;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f), w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2, a0 = (tc - 1.0) / size, a1 = (tc + w2 / w12) / size, a3 = (tc + 2.0) / size;
  vec4 c = textureLod(bathT, vec2(a0.x, a0.y), 0.0) * w0.x * w0.y + textureLod(bathT, vec2(a1.x, a0.y), 0.0) * w12.x * w0.y + textureLod(bathT, vec2(a3.x, a0.y), 0.0) * w3.x * w0.y
    + textureLod(bathT, vec2(a0.x, a1.y), 0.0) * w0.x * w12.y + textureLod(bathT, a1, 0.0) * w12.x * w12.y + textureLod(bathT, vec2(a3.x, a1.y), 0.0) * w3.x * w12.y
    + textureLod(bathT, vec2(a0.x, a3.y), 0.0) * w0.x * w3.y + textureLod(bathT, vec2(a1.x, a3.y), 0.0) * w12.x * w3.y + textureLod(bathT, a3, 0.0) * w3.x * w3.y;
  return clamp(c, 0.0, 1.0);
}
void main() {
  vec2 p = (vUv * 2.0 - 1.0) * HALF;
  vec4 ink = vec4(0.0);
  float left = 1.0;
  marble(p, ink, left);
  vec2 uv = toPicture(p);
  float squeeze = length(fwidth(uv) * vec2(textureSize(bathT, 0)));
  vec4 old = mix(sharp(uv), texture(bathT, uv), smoothstep(1.6, 2.6, squeeze));
  // stored as square roots, so that eight bits are enough
  fragColor = sqrt(max(ink + left * vec4(old.rgb * old.rgb, old.a * old.a), 0.0));
}
`;

const INK_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D bathT;
void main() {
  vec3 ray = viewRay(plane(vUv));
  float t = u.cam.y / max(-ray.y, 0.01);
  vec2 p = u.cam.xz + ray.xz * t;
  // the bath rocks, and each kick sends a ring through it: that bends what lies on it
  vec2 q = p * 1.7;
  p += u.bath.y * vec2(sin(q.y * 1.3 + u.bath.x) + 0.6 * sin(q.x * 0.9 + q.y * 2.1 - u.bath.x * 0.7), cos(q.x * 1.1 - u.bath.x * 0.8) + 0.6 * cos(q.y * 0.8 - q.x * 1.9 + u.bath.x * 1.1));
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 r = u.ripple[i];
    vec2 v = p - r.xy;
    float d = max(length(v), 1e-3), x = (d - r.z) / 0.11;
    p += v / d * r.w * 0.018 * x * exp(-x * x);
  }
  // the edge of the bath is in the dark
  vec2 rim = smoothstep(HALF + 0.1, HALF - 0.04, abs(p));
  vec4 ink = vec4(0.0);
  float left = 1.0;
  marble(p, ink, left);
  vec2 uv = toPicture(p);
  vec4 old = texture(bathT, uv, -0.6);
  ink += left * vec4(old.rgb * old.rgb, old.a * old.a);
  fragColor = vec4(sqrt(ink.rgb * rim.x * rim.y), ink.a);
}
`;

const LIGHT_FS = FS_IO + COMMON + /* glsl */ `
uniform sampler2D inkT;
uniform sampler2D noiseT;
float body(vec4 c) { return dot(c.rgb, vec3(0.3, 0.55, 0.15)) - 0.35 * c.a; }
void main() {
  vec4 c = textureLod(inkT, vUv, 0.0);
  vec3 ray = viewRay(plane(vUv)), v = -normalize(ray);
  float t = u.cam.y / max(-ray.y, 0.01);
  vec2 p = u.cam.xz + ray.xz * t;
  vec2 px = 1.3 / vec2(textureSize(inkT, 0));
  // ink has a thickness: its edges catch the light
  vec2 slope = vec2(body(textureLod(inkT, vUv + vec2(px.x, 0.0), 0.0)) - body(textureLod(inkT, vUv - vec2(px.x, 0.0), 0.0)),
                    body(textureLod(inkT, vUv - vec2(0.0, px.y), 0.0)) - body(textureLod(inkT, vUv + vec2(0.0, px.y), 0.0)));
  vec2 q = p * 1.7;
  vec2 swell = u.bath.y * vec2(1.3 * cos(q.y * 1.3 + u.bath.x), -1.1 * sin(q.x * 1.1 - u.bath.x * 0.8));
  float ring = 0.0;
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 r = u.ripple[i];
    vec2 w = p - r.xy;
    float d = max(length(w), 1e-3), x = (d - r.z) / 0.11, e = r.w * exp(-x * x);
    swell += w / d * e * (1.0 - 2.0 * x * x) * 0.11;
    ring += e;
  }
  float lod = clamp(log2(t * 520.0 / (u.res.y * u.cam.w)), 0.0, 4.0);
  vec4 grain = textureLod(noiseT, p * 2.4, lod);
  vec2 tooth = (grain.rg - 0.5) * 0.028;
  vec3 n = normalize(vec3(swell.x + 0.3 * slope.x + tooth.x, 1.0, swell.y - 0.3 * slope.y + tooth.y));
  vec3 l = normalize(u.lamp.xyz), h = normalize(l + v);
  vec3 r = reflect(-v, n);

  vec3 albedo = c.rgb * c.rgb;
  float diffuse = 0.62 + 0.38 * dot(n, l) / max(l.y, 0.2);
  vec3 col = albedo * diffuse * (0.95 + 0.07 * (grain.b - 0.5));
  // the window behind the table: four soft panes on the wet surface
  vec2 pane = r.xz / max(r.y, 0.15) - u.lamp.xz / u.lamp.y;
  vec2 bars = smoothstep(vec2(0.34, 0.5), vec2(0.27, 0.42), abs(pane)) * smoothstep(0.008, 0.03, abs(pane));
  col += vec3(0.95, 0.97, 1.0) * bars.x * bars.y * u.bath.z * (0.03 + 0.97 * pow(1.0 - sat(dot(n, v)), 5.0));
  col += 0.5 * pow(sat(dot(n, h)), 220.0) * u.bath.z * (0.3 + abs(slope.x) + abs(slope.y));

  // gold leaf: flakes, each tilted its own way
  if (c.a > 0.01) {
    const mat2 T1 = mat2(0.8, 0.6, -0.6, 0.8), T2 = mat2(0.42, 0.91, -0.91, 0.42);
    vec2 fold = textureLod(noiseT, p * 0.8 + 0.3, 1.0).rg - 0.5, leafy = textureLod(noiseT, T1 * p * 3.1, lod + 1.0).ba - 0.5;
    vec2 flake = textureLod(noiseT, T2 * p * 13.7, clamp(lod + 1.5, 0.0, 6.0)).rg - 0.5;
    vec2 tilt = fold * 0.85 + leafy * 0.2 + flake * 0.14;
    vec3 m = normalize(n + vec3(tilt.x, 0.0, tilt.y));
    float shine = pow(sat(dot(m, h)), 38.0), sky = 0.5 + 0.5 * dot(reflect(-v, m), vec3(-0.55, 0.5, -0.67));
    vec3 leaf = u.gold.rgb * (0.1 + 0.62 * sky * sky + shine * (1.2 + 3.0 * u.gold.w));
    col = mix(col, leaf, c.a);
  }
  col += albedo * ring * 0.14;
  col *= u.lamp.w * (1.0 - 0.13 * length(vUv - vec2(0.3, 0.25)));
  float blur = u.lens.y > 0.0 ? min(u.lens.y * abs(1.0 - u.lens.x / t), 0.03) : 0.0;
  fragColor = vec4(col, blur);
}
`;

const hex = (h: string): V3 => [1, 3, 5].map(i => (parseInt(h.slice(i, i + 2), 16) / 255) ** 2.2) as V3;
interface Look {
  /** The first ink is the ground that the others lie on. */
  inks: V3[];
  /** Share of drops that are gold. */
  gold: number;
}
const LOOKS: Record<string, Look> = {
  ebru: { inks: ['#f3ead6', '#16285c', '#d63a24', '#12757c', '#e9a52c', '#f3ead6'].map(hex), gold: 0.13 },
  lagoon: { inks: ['#e9f4ee', '#04384d', '#0b9a9a', '#ff6f59', '#0a6283', '#bfe8dc'].map(hex), gold: 0.12 },
  nocturne: { inks: ['#0c0f2b', '#3d1f8f', '#e0347c', '#7fb8ff', '#141a4c', '#0c0f2b'].map(hex), gold: 0.2 },
  sumi: { inks: ['#f5f2ea', '#121318', '#f5f2ea', '#4c6076', '#121318', '#c9cdd0'].map(hex), gold: 0.1 },
  orchid: { inks: ['#fbe9e4', '#7a1450', '#ef5d86', '#ffb35c', '#3b1a5e', '#fbe9e4'].map(hex), gold: 0.12 },
};
const GOLD: V3 = [1, 0.62, 0.22];

interface Shot { name: string; eye: V3; aim: V3; focal: number; aperture?: number; follow?: number; pan?: number }
const SHOTS: readonly Shot[] = [
  { name: 'sheet', eye: [0, 4, 0.03], aim: [0, 0, 0], focal: 3.95, pan: 0.04 },
  { name: 'slant', eye: [0.2, 1.9, 1.5], aim: [0, 0, 0], focal: 3.75, aperture: 0.03, pan: 0.07 },
  { name: 'drift', eye: [0, 3, 0.03], aim: [0, 0, 0], focal: 4.5, pan: 0.42 },
  { name: 'close', eye: [0.1, 2, 0.5], aim: [0, 0, 0], focal: 4.1, aperture: 0.012, follow: 0.75, pan: 0.05 },
];

/** A stroke as the shader reads it, with the entry that grows (index into `data`) and how long it takes. */
interface Stroke { data: number[]; grow: number; full: number; age: number; seconds: number }

const InkMarbling: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'inkmarbling', {
    ...film,
    bake: { fs: BAKE_FS, textures: ['bathT'] },
    ink: { fs: INK_FS, textures: ['bathT'] },
    light: { fs: LIGHT_FS, textures: ['inkT', 'noiseT'] },
  }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl);

  // --- the picture of the bath, twice: one is read while the other is drawn
  const createPictures = (scale: number) => [0, 1].map((): Target => {
    const picW = Math.round(PICTURE[0] * scale), picH = Math.round(PICTURE[1] * scale), levels = 1 + Math.floor(Math.log2(picW));
    const t = createTarget(gl, 1, 1, 'rgba8');
    gl.deleteTexture(t.tex);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, picW, picH);
    setSampling(gl, 'trilinear');
    // a comb pulls in what lies outside the frame: more of the same
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { ...t, tex, w: picW, h: picH };
  });
  let pictures = createPictures(0.5); // prepare() makes them full size on a GPU
  let front = 0;

  let inkT!: Target;
  const cinema = createCinema(gl, canvas, passes, prog, {
    scales: SCALES,
    rebuilt: target => { inkT = target(1, 'rgba16f'); },
  });

  const params = new URLSearchParams(window.location.search);
  const repeatDrop = params.get('drop') === '1';
  const cuts = createCuts(SHOTS, params, { beats: 36, seconds: 24, drop: ['sheet', 'sheet', 'slant'] });
  const looks = createLooks(LOOKS, params);
  const score = new Score();

  // --- strokes
  const strokes: Stroke[] = [];
  const push = (data: number[], grow: number, seconds: number) => {
    if (strokes.length >= LIVE) return;
    const full = data[grow];
    data[grow] = 0;
    strokes.push({ data, grow, full, age: 0, seconds });
  };
  let hue = 0, inkAt = 1, size = 1;
  const color = (i: number): number[] => {
    const { inks, gold } = looks.look;
    if (i < 0) return [...GOLD, 1];
    if (Math.random() < gold) return [...GOLD, 1];
    return [...hueRotate(inks[i % inks.length], hue), 0];
  };
  const drop = (x: number, y: number, r: number, ink: number[], seconds = 0.6) => push([0, x, y, r, ...ink, 0, 0, 0, 0], 3, seconds);
  const needle = (x: number, y: number, a: number, pull: number, soft: number, spacing = 0, bend = 0, seconds = 0.5) =>
    push([1, x, y, a, pull, soft, spacing, bend, 0, 0, 0, 0], 4, seconds);
  const whirl = (x: number, y: number, r: number, pull: number, soft: number, seconds = 0.8) =>
    push([2, x, y, r, pull, soft, 0, 0, 0, 0, 0, 0], 4, seconds);
  const sprinkle = (x: number, y: number, r: number, ink: number[], grid: number) =>
    push([3, x, y, r, ...ink, Math.floor(Math.random() * 500), grid, 1, 0], 10, 0.22);

  const range = (p: (typeof prog)['bake' | 'ink'], from: number, to: number) => {
    passes.use(p);
    gl.uniform2i(p.loc('uRange'), from, to);
  };
  const writeStrokes = () => strokes.forEach((s, i) => U.set(s.data, offset.op + i * 12));
  /** Draws the oldest strokes into the picture and forgets them. */
  function bake(count: number) {
    range(prog.bake, 0, count);
    const to = pictures[1 - front];
    passes.draw(to, prog.bake, [pictures[front].tex]);
    gl.bindTexture(gl.TEXTURE_2D, to.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    front = 1 - front;
    strokes.splice(0, count);
  }

  /** A finished sheet to start with: stones, a few combs, a few whirls. Yields after each layer,
   * to spread the work over the first frames. Without a real GPU a full layer takes seconds:
   * then the picture stays at half the size and the sheet gets one round. */
  function* prepare() {
    const flush = () => {
      for (const s of strokes) s.data[s.grow] = s.full;
      writeStrokes();
      ubo.upload();
      if (strokes.length) bake(strokes.length);
    };
    const any = (h: number) => (Math.random() * 2 - 1) * h;
    const ground = () => { drop(0, 0, 9, [...hueRotate(looks.look.inks[0], hue), 0]); flush(); };
    const began = performance.now();
    ground();
    yield;
    // half a second for a single stroke is not a GPU
    const slow = performance.now() - began > 500;
    if (!slow) {
      for (const t of pictures) deleteTarget(gl, t);
      pictures = createPictures(1);
      ground();
      yield;
    }
    for (let round = 0; round < (slow ? 1 : 3); round++) {
      for (let i = 0; i < 48; i++) {
        drop(any(HALF_W), any(HALF_H), 0.07 + 0.16 * Math.random(), color(1 + i));
        if (strokes.length === LIVE) { flush(); yield; }
      }
      flush();
      yield;
      const a = round % 2 ? Math.PI / 2 + 0.1 : 0.12;
      needle(0, 0, a, 0.32, 0.08, 0.38, 0.02);
      needle(0.19, 0.19, a + Math.PI, 0.32, 0.08, 0.38, 0.03);
      for (let i = 0; i < 5; i++) whirl(any(1.5), any(0.8), 0.05 + 0.12 * Math.random(), 0.45 * (i % 2 ? 1 : -1), 0.16);
      flush();
      yield;
    }
  }

  // --- where the next ink falls: a place for four kicks, then somewhere else
  const spot = { x: -0.5, y: 0.1, left: 4 };
  function move() {
    const { x, y } = spot;
    do {
      spot.x = (Math.random() * 2 - 1) * 1.25;
      spot.y = (Math.random() * 2 - 1) * 0.68;
    } while (Math.hypot(spot.x - x, spot.y - y) < 0.7);
    spot.left = 3 + Math.floor(Math.random() * 3);
  }

  const ripples = Array.from({ length: RIPPLES }, () => ({ x: 0, y: 0, r: 0, s: 0 }));
  let rippleAt = 0, rock = Math.random() * 100, wobble = 0.01, drift = Math.random() * 50, current = 0, idle = 0;
  let combAt = -1, combAngle = 0, wantsLook = false, glint = 0, lookX = 0, lookY = 0;
  const start = prepare();
  let ready = false;
  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number) => { U.set([a, b, c, d], offset[name]); };

  return app.instance({
    camera: cuts.views,
    resize: cinema.resize,

    frame({ audio, settings, dt, time }) {
      cinema.adapt(dt, time);
      hue = settings.hueShift;
      size = clamp(settings.scale, 0.5, 2.2);
      const s = score;
      s.update(audio, dt, settings.sensitivity, settings.speed, repeatDrop);
      cuts.advance(s);
      const shot = cuts.shot;
      if (!ready) ready = !!start.next().done;

      // --- strokes grow fast at first, as ink spreads
      for (const k of strokes) {
        k.age = Math.min(1, k.age + s.step / k.seconds);
        k.data[k.grow] = k.full * (1 - (1 - k.age) ** 3);
      }

      // --- the music makes new ones
      idle += s.step;
      if (s.dropped) {
        looks.next();
        wantsLook = true;
        spot.x = 0; spot.y = 0; spot.left = 4;
        drop(0, 0, 0.86 * size, [...hueRotate(looks.look.inks[1], hue), 0], 0.8);
        combAt = 1.1;
        combAngle = Math.random() < 0.5 ? 0.08 : Math.PI / 2 + 0.06;
      } else if (!ready) {
        idle = 0;
      } else if (s.strike > 0 && idle > 0.16) {
        idle = 0;
        if (spot.left-- <= 0) move();
        const r = (wantsLook ? 0.3 : 0.12 + 0.13 * s.strike) * size * (0.85 + 0.3 * Math.random());
        drop(spot.x + (Math.random() - 0.5) * 0.02, spot.y + (Math.random() - 0.5) * 0.02, r, color(inkAt++));
        wantsLook = false;
        Object.assign(ripples[rippleAt = (rippleAt + 1) % RIPPLES], { x: spot.x, y: spot.y, r: 0.05, s: 0.3 + 0.9 * s.strike });
      } else if (idle > 1.7) { // nobody drums: ink still falls now and then, slowly
        idle = 0;
        if (spot.left-- <= 0) move();
        drop(spot.x, spot.y, (0.1 + 0.1 * s.level + 0.06 * Math.random()) * size, color(inkAt++), 1.6);
      }
      if (ready && s.snap > 0.1) {
        const a = Math.random() * TAU, pull = (0.16 + 0.3 * s.snap) * size;
        if (Math.random() < 0.6) needle(spot.x + Math.cos(a) * 0.1, spot.y + Math.sin(a) * 0.1, a, pull, 0.05 + 0.05 * Math.random(), 0, (Math.random() - 0.5) * 0.1, 0.3);
        else whirl(spot.x + 0.25 * Math.cos(a), spot.y + 0.25 * Math.sin(a), 0.05 + 0.1 * Math.random(), pull * (a > Math.PI ? 0.8 : -0.8), 0.12, 0.4);
      }
      if (ready && s.tick > 0.12 && strokes.length < LIVE - 5 && Math.random() < 0.5) {
        const a = Math.random() * TAU, d = 0.35 + 0.6 * Math.random();
        sprinkle(spot.x + d * Math.cos(a), spot.y + d * Math.sin(a), 0.14 + 0.16 * s.tick, color(Math.random() < 0.45 ? -1 : inkAt), 0.034 * size);
      }
      // the current: one long, slow whirl after another
      current -= s.step;
      if (ready && current <= 0 && strokes.length < LIVE - 6) {
        current = 3.2;
        whirl((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 1.1, 0.25 + 0.3 * Math.random(), (0.12 + 0.3 * s.mid) * (Math.random() < 0.5 ? 1 : -1), 0.35, 3);
      }
      // the comb: there, and back between its own teeth
      if (combAt > 0) {
        combAt -= s.step;
        if (combAt <= 0) {
          const back = combAngle > 3;
          needle(0, back ? 0.13 : 0, combAngle, 0.34, 0.07, 0.26, 0.012, 0.75);
          if (!back) { combAt = 1; combAngle += Math.PI; }
        }
      }

      // --- old strokes go into the picture, a few at a time
      let done = 0;
      while (done < strokes.length && strokes[done].age >= 1) done++;
      writeStrokes();

      // --- the bath and the light
      rock += s.step * (0.5 + 0.9 * s.bass);
      wobble += (0.006 + 0.011 * s.bass - wobble) * (1 - Math.exp(-dt / 0.2));
      for (const r of ripples) { r.r += s.step * 1.15; r.s *= Math.exp(-s.step / 0.42); }
      drift += s.step * (0.6 + 0.5 * s.level);
      glint += (s.high - glint) * (1 - Math.exp(-dt / 0.06));

      // --- the camera
      const aspect = canvas.width / canvas.height, portrait = aspect < 1;
      const pan = shot.pan ?? 0, follow = shot.follow ?? 0, soft = 1 - Math.exp(-s.step / 1.6);
      lookX += (spot.x * follow - lookX) * soft;
      lookY += (spot.y * follow - lookY) * soft;
      const px = lookX + pan * Math.sin(drift * 0.13), pz = lookY + pan * 0.45 * Math.cos(drift * 0.17);
      const eye: V3 = [shot.eye[0] + px, shot.eye[1], shot.eye[2] + pz], aim: V3 = [shot.aim[0] + px, 0, shot.aim[2] + pz];
      // the bath always fills the frame: across its long side in landscape, turned in portrait
      const long = portrait ? 1 / aspect : aspect, fit = Math.max(1, long / (HALF_W / HALF_H));
      setCamera(U, offset, {
        eye, aim, focal: shot.focal * fit / (portrait ? long : 1) * (1 + 0.012 * s.kick + 0.02 * Math.sin(drift * 0.11)),
        roll: portrait ? Math.PI / 2 : 0.03 * Math.sin(drift * 0.09),
      });
      const window: V3 = [-0.62 + 0.3 * Math.sin(drift * 0.07), 1, -0.85 + 0.2 * Math.cos(drift * 0.05)];
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      set('colA', 1, 1, 1, 1.3);
      set('colB', 1, 1, 1, 0.05 + 0.03 * s.pulse);
      const focus = Math.hypot(...eye.map((x, i) => x - aim[i]));
      set('lens', focus, shot.aperture ?? 0, 0.03, 0.028);
      set('fx', 0, 0, 1, 0);
      set('jit', 0, 0, 0, time % 61);
      set('bath', rock, wobble, 0.55 + 0.35 * s.level, 0);
      set('lamp', ...window, mix(0.94, 1.04, s.level) + 0.2 * smooth(s.kick));
      set('gold', ...GOLD, glint + 0.6 * s.hat);
      ripples.forEach((r, i) => U.set([r.x, r.y, r.r, r.s], offset.ripple + i * 4));
      ubo.upload();
      if (done >= 4 || (done && strokes.length > LIVE - 4)) {
        bake(done);
        writeStrokes();
        ubo.upload();
      }

      range(prog.ink, 0, strokes.length);
      passes.draw(inkT, prog.ink, [pictures[front].tex]);
      passes.draw(cinema.pic, prog.light, [inkT.tex, noise]);
      cinema.finish(!!shot.aperture);
    },

    dispose() {
      cinema.dispose();
      for (const t of pictures) deleteTarget(gl, t);
      gl.deleteTexture(noise);
    },
  });
};

export default InkMarbling;

export const options = [
  choice('look', 'Look', Object.keys(LOOKS)),
];
