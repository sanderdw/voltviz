/**
 * Oscilloscope: an analog CRT scope drawn by a simulated electron beam (raw WebGL2 + GLSL).
 *
 * The beam is a Gaussian spot that moves along the signal. Every segment between two samples is
 * drawn with the analytic integral of the spot over the segment (erf along it, a Gaussian across
 * it), so its light per length falls with the beam speed: slow turning points glow, fast edges
 * stay faint, as on a real tube (the technique described in m1el's "woscope" write-up; own
 * implementation). The light lands in a two-component phosphor, a short fluorescence and a long
 * afterglow with its own colour, blooms, and is composited behind a slightly curved faceplate
 * with a graticule lit by the trace, a reflection in the bezel and Tek-style readouts.
 *
 * Modes (they change with the music; ?mode= locks one, ?phosphor= the colour, ?shape= a vector
 * shape): Y-T sweep with a trigger that locks onto the bass, X-Y Lissajous / goniometer, vector
 * shapes (oscilloscope music: wireframes and knots that morph and vibrate with the waveform),
 * a dot sphere on the spectrum, phosphor sparks and a polar ring.
 *
 * Passes per frame: beam (additive segments) → phosphor (persistence) → bloom (two levels) →
 * final (colour, faceplate, graticule, readouts, bezel).
 */
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target, uploadCanvas,
} from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// GLSL (WebGL2). vUv is y-down, like the WGSL original (see lib/webgl2.ts).

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;  // render w, h, aspect, px per scope unit
  vec4 scr;  // screen half width, half height (clip units, x times aspect), corner radius, curvature
  vec4 gr;   // scope unit in clip units, graticule half width, half height (units), time
  vec4 ph;   // fluorescence decay, afterglow decay, afterglow weight, glass scatter
  vec4 colF; // fluorescence rgb, exposure
  vec4 colS; // afterglow rgb, bloom gain
  vec4 colG; // graticule rgb, graticule level
  vec4 fx;   // bezel reflection, readout level, grain, -
} u;
`;

const COMMON = /* glsl */ `
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
`;

// The electron beam: one instanced quad per segment (a, b, energy, sigma), additive.
// Each segment is two vec4 instance attributes: (a.xy, b.xy) and (energy, sigma, -, -).
const BEAM_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 s0;
layout(location = 1) in vec4 s1;
out vec2 lc;
out vec2 k;

const vec2 CS[6] = vec2[6](vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0), vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0));

void main() {
  vec2 a = s0.xy;
  vec2 d = s0.zw - a;
  float sig = max(s1.y, 0.7 / u.res.w); // at least 0.7 px, so thin traces stay antialiased
  float L = length(d);
  vec2 dir = vec2(1.0, 0.0);
  if (L > 1e-6) { dir = d / L; }
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.6;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = (a + dir * along + nrm * across) * u.gr.x;
  // the WGSL clip position, flipped for the y-down offscreen target (see lib/webgl2.ts)
  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  lc = vec2(along, across) / sig;
  k = vec2(L / sig, s1.x / sig);
}
`;

const BEAM_FS = /* glsl */ `
in vec2 lc;
in vec2 k;
out vec4 fragColor;

float erf(float x) { // Abramowitz-Stegun 7.1.26
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}

// The spot integrated along the segment: a line's core is energy / length, a dot's peak
// energy / (sqrt(2 pi) sigma).
void main() {
  float x = lc.x;
  float y = lc.y;
  float len = k.x;
  float I;
  if (len < 0.02) { I = 0.39894 * exp(-0.5 * (x * x + y * y)); }
  else { I = exp(-0.5 * y * y) * 0.5 * (erf(x * 0.70711) - erf((x - len) * 0.70711)) / len; }
  fragColor = vec4(I * k.y, 0.0, 0.0, 1.0);
}
`;

// Phosphor: r = fluorescence (fades in tens of ms), g = afterglow (fades in tenths of a second).
const PHOSPHOR_GLSL = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D beam;
uniform sampler2D prev;

// An infinite or NaN value would never fade: it would feed back into every later frame, and the
// bloom would spread it into a black block. NaN fails the comparison and becomes dark.
float finite(float v) { return v >= 0.0 ? min(v, 4096.0) : 0.0; }

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  float b = finite(texelFetch(beam, ip, 0).r);
  vec2 p = texelFetch(prev, ip, 0).rg;
  p = vec2(finite(p.x), finite(p.y));
  float f = p.x * u.ph.x + b * (1.0 - u.ph.x);
  float s = min(p.y * u.ph.y + b * (1.0 - u.ph.y), 60.0);
  fragColor = vec4(f, s, 0.0, 1.0);
}
`;

const BLOOM_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
vec2 tap(vec2 uv) { return textureLod(src, uv, 0.0).rg; }
vec2 box4(vec2 uv) {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  return (tap(uv + px * vec2(-1.0, -1.0)) + tap(uv + px * vec2(1.0, -1.0))
        + tap(uv + px * vec2(-1.0, 1.0)) + tap(uv + px * vec2(1.0, 1.0))) * 0.25;
}
vec4 blur(vec2 uv, vec2 dir) {
  vec2 px = dir / vec2(textureSize(src, 0)) * 1.4;
  vec2 c = tap(uv) * 0.2270;
  c += (tap(uv + px * 1.3846) + tap(uv - px * 1.3846)) * 0.3162;
  c += (tap(uv + px * 3.2308) + tap(uv - px * 3.2308)) * 0.0703;
  return vec4(c, 0.0, 1.0);
}
`;
const DOWN_GLSL = `${BLOOM_COMMON}void main() { fragColor = vec4(box4(vUv), 0.0, 1.0); }\n`;
const BLUR_H_GLSL = `${BLOOM_COMMON}void main() { fragColor = blur(vUv, vec2(1.0, 0.0)); }\n`;
const BLUR_V_GLSL = `${BLOOM_COMMON}void main() { fragColor = blur(vUv, vec2(0.0, 1.0)); }\n`;

const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D acc;
uniform sampler2D bloom1;
uniform sampler2D bloom2;
uniform sampler2D hud;

// clip position (x times aspect) -> texture uv
vec2 toUv(vec2 c) { return vec2(c.x / u.res.z * 0.5 + 0.5, 0.5 - c.y * 0.5); }
vec2 glow(vec2 uv) {
  return textureLod(bloom1, uv, 0.0).rg * 0.55 + textureLod(bloom2, uv, 0.0).rg * 0.9;
}
float rrect(vec2 p, vec2 h, float r) {
  vec2 q = abs(p) - h + r;
  return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}
float lineCov(float d, float hw, float px) { return 1.0 - smoothstep(hw - px * 0.5, hw + px * 0.5, d); }

// The graticule in scope units (one division = 0.25): a frame, division lines, and the centre
// axes with minor ticks. px = one pixel in units.
float graticule(vec2 g, float px) {
  vec2 ext = u.gr.yz;
  vec2 e = abs(g) - ext;
  if (e.x > px * 2.0 || e.y > px * 2.0) { return 0.0; }
  float hw = px * 0.55;
  vec2 m = abs(fract(g / 0.25 + 0.5) - 0.5) * 0.25;
  // division lines are dotted, like an etched Tek graticule
  vec2 dots = abs(fract(g / 0.05 + 0.5) - 0.5) * 0.05;
  float L = max(lineCov(m.x, hw, px) * lineCov(dots.y, px * 1.1, px), lineCov(m.y, hw, px) * lineCov(dots.x, px * 1.1, px)) * 0.7;
  L = max(L, max(lineCov(abs(g.x), hw, px), lineCov(abs(g.y), hw, px)) * 0.75);
  float tick = 0.022;
  vec2 t = abs(fract(g / 0.05 + 0.5) - 0.5) * 0.05;
  if (abs(g.y) < tick) { L = max(L, lineCov(t.x, hw, px)); }
  if (abs(g.x) < tick) { L = max(L, lineCov(t.y, hw, px)); }
  L = max(L, max(lineCov(abs(e.x), hw * 1.4, px) * step(e.y, 0.0), lineCov(abs(e.y), hw * 1.4, px) * step(e.x, 0.0)));
  return L;
}

void main() {
  // the pixel centre, y down (WGSL @builtin(position)); this pass draws to the y-up canvas
  vec2 fragPos = vec2(gl_FragCoord.x, u.res.y - gl_FragCoord.y);
  float asp = u.res.z;
  vec2 p = vec2((vUv.x - 0.5) * 2.0 * asp, (0.5 - vUv.y) * 2.0);
  vec2 hs = u.scr.xy;
  float pxc = 2.0 / u.res.y;
  float sd = rrect(p, hs, u.scr.z);
  vec2 n = p / hs;
  float r2 = dot(n, n) * 0.5;
  // the faceplate bulges a little: the middle of the picture is magnified
  vec2 c = p * (1.0 - u.scr.w * (1.0 - r2));
  vec2 uv = toUv(c);

  // phosphor light: the coating is grainy, which shows in the bright parts
  float grain = 0.88 + 0.24 * hash21(floor(fragPos / 1.5) + 0.37);
  vec2 L = textureLod(acc, uv, 0.0).rg;
  vec2 G = glow(uv) * u.colS.w;
  float txt = textureLod(hud, uv, 0.0).r * u.fx.y;
  float fast = (L.x + G.x * 0.45) * grain + txt;
  float slow = (L.y * grain + G.y) * u.ph.z;
  vec3 col = u.colF.rgb * fast + u.colS.rgb * slow;
  // the graticule, edge-lit and lit by the glow of the trace
  float grat = graticule(c / u.gr.x, pxc / u.gr.x);
  col += u.colG.rgb * grat * (u.colG.w + 0.9 * (G.x + G.y));
  // light scattered in the glass: the whole screen glows faintly with what is on it
  col += u.colS.rgb * u.ph.w * (1.0 - 0.55 * r2);
  // the unlit faceplate
  col += vec3(0.006, 0.009, 0.008) * (1.0 - 0.5 * r2);
  col = vec3(1.0) - exp(-col * u.colF.w);
  // a soft sheen of the room on the glass
  vec2 sh = n - vec2(-0.5, 0.62);
  col += vec3(0.018, 0.02, 0.022) * exp(-dot(sh, sh) * 2.2);
  col *= mix(0.72, 1.0, smoothstep(1.15, 0.25, r2));

  // the bezel: dark plastic, lit a little from above, with the screen reflected in its lip
  // (only computed where it shows: inside the screen mix() would return col unchanged)
  float inside = smoothstep(pxc, -pxc, sd);
  if (inside < 1.0) {
    vec2 q = abs(p) - hs;
    vec2 m = p;
    if (q.y > q.x) { m.y = sign(p.y) * (hs.y - (abs(p.y) - hs.y) * 2.6); }
    else { m.x = sign(p.x) * (hs.x - (abs(p.x) - hs.x) * 2.6); }
    float dist = max(sd, 0.0);
    vec2 R = glow(toUv(m)) * u.colS.w;
    vec3 bez = vec3(0.018, 0.019, 0.021) * (0.75 + 0.5 * (1.0 - vUv.y));
    bez += (u.colF.rgb * R.x + u.colS.rgb * R.y * u.ph.z) * u.fx.x * exp(-dist / 0.022);
    bez += vec3(0.06) * exp(-abs(sd - pxc * 2.0) / (pxc * 1.2)) * (0.35 + 0.65 * (1.0 - vUv.y));
    bez = vec3(1.0) - exp(-bez * 1.3);
    col = mix(bez, col, inside);
  }

  // grain (camera noise) and a little dither against banding
  vec2 gs = fragPos + vec2(floor(u.gr.w * 30.0) * 37.0, 0.0);
  col += (hash21(gs) - 0.5) * u.fx.z;
  col += (hash21(gs + 17.0) - 0.5) / 255.0;
  fragColor = vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Phosphors: the fluorescence colour (bright, short) and the afterglow (the long tail).

type V3 = [number, number, number];
interface Phosphor { name: string; fast: V3; slow: V3; grat: V3 }
const PHOSPHORS: Phosphor[] = [
  { name: 'p31', fast: [0.3, 1.0, 0.42], slow: [0.1, 0.78, 0.2], grat: [0.5, 0.66, 0.56] },
  { name: 'p7', fast: [0.55, 0.76, 1.0], slow: [0.68, 0.92, 0.16], grat: [0.5, 0.58, 0.68] },
  { name: 'p11', fast: [0.22, 0.95, 0.88], slow: [0.06, 0.55, 0.66], grat: [0.46, 0.64, 0.66] },
  { name: 'p3', fast: [1.0, 0.64, 0.16], slow: [0.92, 0.36, 0.04], grat: [0.68, 0.56, 0.42] },
];

function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  const y = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  const i = 0.596 * c[0] - 0.274 * c[1] - 0.322 * c[2];
  const q = 0.211 * c[0] - 0.523 * c[1] + 0.312 * c[2];
  const i2 = i * cs - q * sn, q2 = i * sn + q * cs;
  return [
    Math.max(0, y + 0.956 * i2 + 0.621 * q2),
    Math.max(0, y - 0.272 * i2 - 0.647 * q2),
    Math.max(0, y - 1.106 * i2 + 1.703 * q2),
  ];
}

// ---------------------------------------------------------------------------------------------
// Vector shapes: closed 4D paths (w = 0 for 3D shapes), resampled by arc length to NPTS points so
// any two of them morph point by point.

type P4 = [number, number, number, number];
const NPTS = 1400;
const TAU = Math.PI * 2;

function resample(path: P4[]): Float32Array {
  const m = path.length;
  const cum = new Float64Array(m);
  for (let i = 1; i < m; i++) {
    const a = path[i - 1], b = path[i];
    cum[i] = cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2], b[3] - a[3]);
  }
  const total = cum[m - 1];
  const out = new Float32Array(NPTS * 4);
  let j = 1;
  for (let i = 0; i < NPTS; i++) {
    const s = (i / NPTS) * total;
    while (j < m - 1 && cum[j] < s) j++;
    const len = cum[j] - cum[j - 1];
    const t = len > 0 ? (s - cum[j - 1]) / len : 0;
    for (let k = 0; k < 4; k++) out[i * 4 + k] = path[j - 1][k] + (path[j][k] - path[j - 1][k]) * t;
  }
  return out;
}

/** A path along every edge of a wireframe and back (depth first), ending where it started. */
function wire(verts: P4[], edgeLen: number): P4[] {
  const edges: [number, number][] = [];
  for (let a = 0; a < verts.length; a++) {
    for (let b = a + 1; b < verts.length; b++) {
      const d = Math.hypot(...verts[a].map((x, k) => x - verts[b][k]));
      if (Math.abs(d - edgeLen) < 1e-3) edges.push([a, b]);
    }
  }
  const adj = verts.map(() => [] as number[]);
  edges.forEach(([a, b], k) => { adj[a].push(k); adj[b].push(k); });
  const used = new Uint8Array(edges.length);
  const path: P4[] = [];
  const visit = (v: number) => {
    path.push(verts[v]);
    for (const k of adj[v]) {
      if (used[k]) continue;
      used[k] = 1;
      visit(edges[k][0] === v ? edges[k][1] : edges[k][0]);
      path.push(verts[v]);
    }
  };
  visit(0);
  return path;
}

function curve(f: (t: number) => P4, steps = 2400): P4[] {
  const out: P4[] = [];
  for (let i = 0; i <= steps; i++) out.push(f((i / steps) * TAU));
  return out;
}

interface Shape { name: string; label: string; pts: Float32Array; four: number }
let shapeCache: Shape[] | null = null;
function shapes(): Shape[] {
  if (shapeCache) return shapeCache;
  const cube: P4[] = [];
  for (let i = 0; i < 8; i++) cube.push([i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1, 0]);
  const tess: P4[] = [];
  for (let i = 0; i < 16; i++) tess.push([i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1, i & 8 ? 1 : -1]);
  const phi = (1 + Math.sqrt(5)) / 2;
  const ico: P4[] = [];
  for (const s1 of [-1, 1]) for (const s2 of [-1, 1]) ico.push([0, s1, s2 * phi, 0], [s1, s2 * phi, 0, 0], [s2 * phi, 0, s1, 0]);
  const scale = (path: P4[], s: number) => path.map(p => p.map(x => x * s) as P4);
  const icoS = 0.72 / Math.hypot(1, phi);
  shapeCache = [
    { name: 'cube', label: 'CUBE', pts: resample(scale(wire(cube, 2), 0.5)), four: 0 },
    { name: 'tesseract', label: 'TESSERACT', pts: resample(scale(wire(tess, 2), 0.4)), four: 1 },
    { name: 'icosa', label: 'ICOSAHEDRON', pts: resample(scale(wire(ico, 2), icoS)), four: 0 },
    { name: 'coil', label: 'TOROID', pts: resample(curve(t => {
      const r = 0.56 + 0.19 * Math.cos(22 * t);
      return [r * Math.cos(t), r * Math.sin(t), 0.19 * Math.sin(22 * t), 0];
    }, 4000)), four: 0 },
    { name: 'knot', label: 'TORUS KNOT 2,5', pts: resample(curve(t => {
      const r = 0.5 + 0.2 * Math.cos(5 * t);
      return [r * Math.cos(2 * t), r * Math.sin(2 * t), 0.2 * Math.sin(5 * t), 0];
    })), four: 0 },
    { name: 'spring', label: 'HELIX', pts: resample([
      ...curve(t => {
        const x = t / TAU;
        return [-0.8 + 1.6 * x, 0.28 * Math.cos(TAU * 11 * x), 0.28 * Math.sin(TAU * 11 * x), 0];
      }, 3000),
      [0.8, 0, 0, 0], [-0.8, 0, 0, 0], [-0.8, 0.28, 0, 0],
    ]), four: 0 },
    { name: 'yarn', label: 'LOXODROME', pts: resample(curve(t => {
      // pole to pole and back, the way back turned by half a winding
      const up = t < Math.PI, ph = up ? t : TAU - t, off = up ? 0 : Math.PI / 14;
      const a = 14 * ph + off;
      return [0.62 * Math.sin(ph) * Math.cos(a), 0.62 * Math.cos(ph), 0.62 * Math.sin(ph) * Math.sin(a), 0];
    }, 4000)), four: 0 },
    { name: 'lissajous', label: 'LISSAJOUS 3:4:5', pts: resample(curve(t => [
      0.6 * Math.sin(3 * t + Math.PI / 2), 0.6 * Math.sin(4 * t), 0.6 * Math.sin(5 * t), 0,
    ])), four: 0 },
  ];
  return shapeCache;
}

// ---------------------------------------------------------------------------------------------
// Modes

interface Mode { name: string; calm: boolean; loud: boolean; beats: number; persist: number }
const MODES: Mode[] = [
  { name: 'yt', calm: true, loud: true, beats: 32, persist: 0.2 },
  { name: 'xy', calm: true, loud: false, beats: 32, persist: 0.45 },
  { name: 'vector', calm: true, loud: true, beats: 48, persist: 0.14 },
  { name: 'dots', calm: false, loud: true, beats: 32, persist: 0.1 },
  { name: 'sparks', calm: false, loud: true, beats: 32, persist: 0.3 },
  { name: 'polar', calm: true, loud: true, beats: 32, persist: 0.26 },
];
const YT = 0, XY = 1, VECTOR = 2, DOTS = 3, SPARKS = 4, POLAR = 5;
const YT_VARIANTS = ['bass', 'full', 'dual', 'stereo'] as const;
const TIME_STEPS = [0.1, 0.2, 0.5, 1, 2, 5]; // ms per division

const UNIFORM_FLOATS = 32;
const MAX_RENDER_PIXELS = 2560 * 1440;
const MAX_SEGS = 12000;
const N_OUTER = 560, N_INNER = 150;
const MAX_SPARKS = 1800;
const SQRT_2PI = 2.5066283;
const BEAM_GAIN = 2.6;

/** Fibonacci sphere points (x, y, z). */
function fibSphere(n: number): Float32Array {
  const out = new Float32Array(n * 3);
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(1 - y * y), a = i * ga;
    out.set([r * Math.cos(a), y, r * Math.sin(a)], i * 3);
  }
  return out;
}

const Oscilloscope: VisualizerFactory = async ({ container }) => {
  // --- programs --------------------------------------------------------------------------------
  const app = await startGL(container, 'oscilloscope', {
    beam: { vs: BEAM_VS, fs: BEAM_FS },
    phos: { fs: PHOSPHOR_GLSL, textures: ['beam', 'prev'] },
    down: { fs: DOWN_GLSL, textures: ['src'] },
    blurH: { fs: BLUR_H_GLSL, textures: ['src'] },
    blurV: { fs: BLUR_V_GLSL, textures: ['src'] },
    final: { fs: FINAL_GLSL, screen: true, textures: ['acc', 'bloom1', 'bloom2', 'hud'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const uniformData = ubo.data;
  // the beam segments: two vec4 instance attributes per segment
  const segData = new Float32Array(MAX_SEGS * 8);
  const segBuf = gl.createBuffer();
  const segVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
    gl.bufferData(gl.ARRAY_BUFFER, segData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 2; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  // Readouts (Canvas 2D, uploaded when the text changes)
  const hudCanvas = document.createElement('canvas');
  const hud = hudCanvas.getContext('2d')!;

  // --- render targets and the screen geometry --------------------------------------------------
  let W = 2, H = 2, aspect = 1, hudScale = 1;
  let hsx = 1, hsy = 1, unit = 1, GX = 1, GY = 1;
  let targets: Target[] = [];
  let beamT!: Target, accum!: Target[], b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target;
  let hudTex: WebGLTexture | null = null;
  let hudKey = '', cur = 0;

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;
    hudScale = Math.min(s, 1.5);
    hudCanvas.width = Math.max(1, Math.round(cssW * hudScale));
    hudCanvas.height = Math.max(1, Math.round(cssH * hudScale));

    // the screen fills the frame inside a bezel; the scope unit (4 divisions) fits its short side
    const margin = 0.075;
    hsx = Math.max(0.2, aspect - margin * Math.min(1, aspect));
    hsy = 1 - margin;
    unit = 0.9 * Math.min(hsy, hsx);
    GX = Math.max(1, Math.floor((hsx / unit) * 0.97 * 4)) / 4;
    GY = Math.max(1, Math.floor((hsy / unit) * 0.97 * 4)) / 4;

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (tw: number, th: number, fmt: 'r16f' | 'rg16f' = 'rg16f') => {
      const t = createTarget(gl, tw, th, fmt);
      targets.push(t);
      return t;
    };
    beamT = tex(W, H, 'r16f');
    accum = [tex(W, H), tex(W, H)];
    b1a = tex(Math.ceil(W / 4), Math.ceil(H / 4));
    b1b = tex(Math.ceil(W / 4), Math.ceil(H / 4));
    b2a = tex(Math.ceil(W / 16), Math.ceil(H / 16));
    b2b = tex(Math.ceil(W / 16), Math.ceil(H / 16));

    // the readouts: premultiplied RGBA8 at the readout canvas size (zero until the first upload)
    gl.deleteTexture(hudTex);
    hudTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, hudTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, hudCanvas.width, hudCanvas.height);
    setSampling(gl, 'linear');
    hudKey = '';
  }

  // --- beam segments ----------------------------------------------------------------------------
  let segCount = 0, totalE = 0, sigma = 0.004, gain = 1, jx = 0, jy = 0;
  function seg(ax: number, ay: number, bx: number, by: number, e: number, sig = sigma) {
    if (segCount >= MAX_SEGS || e <= 0) return;
    const o = segCount++ * 8;
    segData[o] = ax + jx; segData[o + 1] = ay + jy; segData[o + 2] = bx + jx; segData[o + 3] = by + jy;
    segData[o + 4] = e * gain * BEAM_GAIN; segData[o + 5] = sig;
    totalE += e * gain;
  }
  /** A dot whose peak is `b` (the beam held in place, or blanked between dots). */
  const dot = (x: number, y: number, b: number, sig = sigma) => seg(x, y, x, y, b * sig * SQRT_2PI, sig);

  // --- signal analysis: mono mix, bass (low-passed) signal, trigger, period --------------------
  const N = 2048;
  const mono = new Float32Array(N), bass = new Float32Array(N), soft = new Float32Array(N);
  const side = new Float32Array(N), midLp = new Float32Array(N), sideLp = new Float32Array(N);
  let left: Float32Array = mono, right: Float32Array = mono, stereo = false;
  let periodS = 400, rmsBass = 0, srate = 48000;
  const crossings: number[] = [];
  const prevWin = new Float32Array(48);
  let hasPrev = false, trigd = false;
  let tStep = 3, tStepWant = 3, tStepSince = 0;

  function analyse(audio: AudioFrame, dt: number) {
    const st = audio.stereo();
    left = st.left;
    right = st.right;
    const sr = (srate = audio.sampleRate || 48000);
    const aB = 1 - Math.exp((-TAU * 170) / sr), aS = 1 - Math.exp((-TAU * 5000) / sr), aM = 1 - Math.exp((-TAU * 1100) / sr);
    let y1 = 0, y2 = 0, z = 0, zm = 0, zs = 0, sideE = 0, midE = 0;
    for (let i = 0; i < 48; i++) y1 += (left[i] + right[i]) * 0.5;
    y1 /= 48; y2 = y1; z = y1; zm = y1;
    for (let i = 0; i < N; i++) {
      const m = (left[i] + right[i]) * 0.5, s = (left[i] - right[i]) * 0.5;
      mono[i] = m;
      side[i] = s;
      y1 += aB * (m - y1);
      y2 += aB * (y1 - y2);
      bass[i] = y2;
      z += aS * (m - z);
      soft[i] = z;
      zm += aM * (m - zm);
      zs += aM * (s - zs);
      midLp[i] = zm;
      sideLp[i] = zs;
      sideE += s * s;
      midE += m * m;
    }
    stereo = left !== right && sideE > midE * 0.004;
    // rising zero crossings of the bass signal, with hysteresis
    let e = 0;
    for (let i = 0; i < N; i++) e += bass[i] * bass[i];
    rmsBass = Math.sqrt(e / N);
    const hyst = 0.25 * rmsBass + 0.0015;
    crossings.length = 0;
    let armed = false;
    for (let i = 64; i < N; i++) {
      const v = bass[i];
      if (v < -hyst) armed = true;
      else if (armed && v >= 0 && bass[i - 1] < 0) {
        crossings.push(i - 1 + -bass[i - 1] / (v - bass[i - 1]));
        armed = false;
      }
    }
    if (crossings.length >= 3) {
      const gaps: number[] = [];
      for (let i = 1; i < crossings.length; i++) gaps.push(crossings[i] - crossings[i - 1]);
      gaps.sort((a, b) => a - b);
      const med = Math.min(sr / 30, Math.max(sr / 600, gaps[gaps.length >> 1]));
      periodS = Math.exp(Math.log(periodS) + (Math.log(med) - Math.log(periodS)) * (1 - Math.exp(-dt / 0.35)));
    }
  }

  /** The start (fractional sample) of a window of `win` samples: the crossing whose window looks
   *  most like the last one (the trace stands still), or free-running when there is none. */
  function trigger(win: number): number {
    let best = -1, bestErr = Infinity;
    const last = N - win - 2;
    for (let c = crossings.length - 1; c >= 0; c--) {
      const x = crossings[c];
      if (x > last) continue;
      if (!hasPrev) { best = x; break; }
      let err = 0;
      for (let k = 0; k < 48; k++) {
        const d = bass[Math.min(N - 1, Math.floor(x + (k / 48) * win))] - prevWin[k];
        err += d * d;
      }
      if (err < bestErr) { bestErr = err; best = x; }
      if (crossings.length - c > 10) break;
    }
    trigd = best >= 0;
    if (best < 0) best = Math.max(0, last);
    for (let k = 0; k < 48; k++) prevWin[k] = bass[Math.min(N - 1, Math.floor(best + (k / 48) * win))];
    hasPrev = trigd;
    return best;
  }

  /** Draw `win` samples of `sig` from `start` across the graticule. */
  function sweep(sig: Float32Array, start: number, win: number, yGain: number, yOff: number, b: number) {
    const i0 = Math.ceil(start), off = i0 - start;
    const dx = (2 * GX) / win;
    const n = Math.min(win, N - 1 - i0);
    let px = -GX + off * dx, py = yOff + sig[i0] * yGain;
    for (let k = 1; k <= n; k++) {
      const x = -GX + (k + off) * dx, y = yOff + sig[i0 + k] * yGain;
      seg(px, py, x, y, b * dx);
      px = x; py = y;
    }
  }

  // --- state -------------------------------------------------------------------------------------
  const params = new URLSearchParams(window.location.search);
  const lockedMode = MODES.findIndex(m => m.name === params.get('mode'));
  const lockedPh = PHOSPHORS.find(p => p.name === params.get('phosphor')) ?? null;
  const lockedShape = shapes().findIndex(s => s.name === params.get('shape'));
  const lockedVariant = YT_VARIANTS.find(v => v === params.get('variant')) ?? null;

  let mode = lockedMode >= 0 ? lockedMode : YT, modeTime = 0, beatsInMode = 0, barsInMode = 0, blank = 0;
  let ytVariant: (typeof YT_VARIANTS)[number] = 'bass', polarK = 2, xyVariant: 'ms' | 'phase' = 'phase';
  // the tube stays P31 green (only ?phosphor= picks another); the hue setting tints it
  const ph = lockedPh ?? PHOSPHORS[0];
  let pulse = 0, flash = 0, kickS = 0, snareS = 0, hatS = 0, bassS = 0, trebleS = 0, energyS = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, lastCut = -1e9;
  let yaw = 0, pitch = 0, roll = 0, xw = 0, zw = 0, spin = 0, spinVel = 0, morph = 1;
  let shapeA = lockedShape >= 0 ? lockedShape : 0, shapeB = shapeA;
  let scatter = 0;
  const outer = fibSphere(N_OUTER), inner = fibSphere(N_INNER);
  const sphereBins = new Float32Array(40);
  const proj = new Float32Array(NPTS * 3);
  const sp = {
    x: new Float32Array(MAX_SPARKS), y: new Float32Array(MAX_SPARKS), vx: new Float32Array(MAX_SPARKS), vy: new Float32Array(MAX_SPARKS),
    px: new Float32Array(MAX_SPARKS), py: new Float32Array(MAX_SPARKS), life: new Float32Array(MAX_SPARKS), max: new Float32Array(MAX_SPARKS),
    sig: new Float32Array(MAX_SPARKS), br: new Float32Array(MAX_SPARKS),
  };
  let sparkCount = 0, spawnAcc = 0;

  function enterMode(idx: number, energetic: boolean) {
    mode = idx;
    modeTime = 0;
    beatsInMode = 0;
    barsInMode = 0;
    blank = 1;
    if (mode === YT) ytVariant = lockedVariant ?? (energetic ? (['dual', 'full', 'stereo'] as const)[Math.floor(Math.random() * 3)] : YT_VARIANTS[Math.floor(Math.random() * 2)]);
    if (mode === XY) xyVariant = params.get('variant') === 'ms' || (params.get('variant') !== 'phase' && Math.random() < 0.5) ? 'ms' : 'phase';
    if (mode === POLAR) polarK = [1, 2, 3, 5][Math.floor(Math.random() * 4)];
    if (mode === VECTOR && lockedShape < 0) nextShape(true);
    if (mode === SPARKS) sparkCount = 0;
  }

  function nextShape(cut: boolean) {
    const list = shapes();
    let n = Math.floor(Math.random() * list.length);
    if (n === shapeB) n = (n + 1) % list.length;
    shapeA = cut ? n : shapeB;
    shapeB = n;
    morph = cut ? 1 : 0;
  }

  function cut(audio: AudioFrame, time: number, energetic = false) {
    lastCut = time;
    const calm = audio.silent || audio.beat.confidence < 0.3 || energyS < 0.16;
    const pool = MODES.map((_, i) => i).filter(i => i !== mode && (energetic ? MODES[i].loud && i !== XY : calm ? MODES[i].calm : MODES[i].loud));
    enterMode(pool[Math.floor(Math.random() * pool.length)], energetic || !calm);
  }

  if (lockedMode >= 0) enterMode(lockedMode, false);
  blank = 0;

  // --- audio -----------------------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, dt: number, time: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    if (beatHit(audio)) {
      const st = beatStrength(audio);
      pulse = Math.max(pulse, Math.min(1, st * sens));
      if (st >= STRONG_BEAT) {
        beatsInMode++;
        if (audio.beat.isBeat && audio.beat.barBeat === 0) {
          barsInMode++;
          flash = Math.max(flash, 0.6 * st);
          if (mode === VECTOR && lockedShape < 0 && barsInMode % 4 === 0) nextShape(false);
        }
        if (lockedMode < 0 && beatsInMode >= MODES[mode].beats) cut(audio, time);
      }
    }
    pulse *= tau(0.15);
    flash *= tau(0.2);
    const sm = (prev: number, v: number, s: number) => prev + (Math.min(1.5, v * sens) - prev) * (1 - tau(s));
    kickS = sm(kickS, audio.onsets.kick.envelope, 0.05);
    snareS = sm(snareS, audio.onsets.snare.envelope, 0.05);
    hatS = sm(hatS, audio.onsets.hat.envelope, 0.04);
    bassS = sm(bassS, audio.bands.bass, 0.12);
    trebleS = sm(trebleS, audio.bands.treble, 0.1);
    energyS += ((audio.silent ? 0 : Math.min(1, audio.level.rms * sens * 2)) - energyS) * (1 - tau(0.4));
    if (audio.onsets.snare.hit) spinVel += 1.2 * Math.min(1, audio.onsets.snare.strength * sens) * speed * (Math.random() < 0.5 ? -1 : 1);
    spinVel *= tau(0.35);
    spin += dt * spinVel;
    // a drop (the level well above its slow baseline) cuts to a loud mode
    const rms = audio.silent ? 0 : audio.level.rms;
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01 ? Math.min(1, Math.max(0, (eFast / eSlow - 1.1) * 3)) * Math.min(1, Math.max(0, (eWarm - 3) / 3)) : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.15 : 0.8));
    if (drop > 0.6 && dropArmed && lockedMode < 0 && time - lastCut > 6) {
      dropArmed = false;
      cut(audio, time, true);
    }
    if (drop < 0.25) dropArmed = true;
  }

  // --- the modes ----------------------------------------------------------------------------------
  let label = '', chans: { name: string; y: number; vdiv: number }[] = [], timeLabel = '';

  function drawYT(sens: number, scale: number, b: number, sr: number) {
    // time base: about four periods of the bass, in 1-2-5 steps that change only when they must
    const divs = GX * 8;
    const want = (4.2 * periodS) / sr / divs * 1000;
    let k = 0;
    while (k < TIME_STEPS.length - 1 && TIME_STEPS[k + 1] <= want * 1.2 && TIME_STEPS[k + 1] * divs * sr / 1000 < N * 0.72) k++;
    if (k !== tStepWant) { tStepWant = k; tStepSince = 0; }
    if (tStepSince > 0.6 || !hasPrev) tStep = tStepWant;
    const win = Math.max(16, Math.round(TIME_STEPS[tStep] * divs * sr / 1000));
    const start = trigger(win);
    const g = 0.95 * sens * scale;
    const dual = ytVariant === 'dual' || ytVariant === 'stereo';
    const off = dual ? GY * 0.5 : 0;
    const gb = g * 1.15;
    if (ytVariant === 'bass') { sweep(bass, start, win, gb, 0, b); chans = [{ name: 'CH1', y: 0, vdiv: 0.25 / gb }]; }
    else if (ytVariant === 'full') { sweep(soft, start, win, g * 0.8, 0, b); chans = [{ name: 'CH1', y: 0, vdiv: 0.25 / g }]; }
    else if (ytVariant === 'dual') {
      sweep(bass, start, win, gb * 0.8, off, b);
      sweep(soft, start, win, g * 0.7, -off, b * 0.8);
      chans = [{ name: 'CH1', y: off, vdiv: 0.25 / (gb * 0.8) }, { name: 'CH2', y: -off, vdiv: 0.25 / (g * 0.7) }];
    } else {
      sweep(left, start, win, g * 0.7, off, b);
      sweep(right, start, win, g * 0.7, -off, b);
      chans = [{ name: 'CH1', y: off, vdiv: 0.25 / (g * 0.7) }, { name: 'CH2', y: -off, vdiv: 0.25 / (g * 0.7) }];
    }
    timeLabel = `M ${TIME_STEPS[tStep] < 1 ? `${TIME_STEPS[tStep] * 1000}µs` : `${TIME_STEPS[tStep].toFixed(2)}ms`}`;
    label = ytVariant === 'bass' ? 'Y-T  BW 170Hz' : ytVariant === 'dual' ? 'Y-T  CH1 BW 170Hz' : ytVariant === 'stereo' ? 'Y-T  L / R' : 'Y-T';
  }

  function drawXY(sens: number, scale: number, b: number) {
    const n = 800, s0 = N - n;
    const g = 0.9 * sens * scale * (1 + 0.08 * pulse);
    const e = b * 0.006;
    let px = 0, py = 0;
    if (stereo && xyVariant === 'ms') {
      // goniometer: mid up, side across
      for (let i = 0; i < n; i++) {
        const k = s0 + i, x = sideLp[k] * g * 2.2, y = midLp[k] * g * 0.75;
        if (i) seg(px, py, x, y, e);
        px = x; py = y;
      }
      label = 'X-Y  M/S';
    } else {
      // the signal against itself a quarter period later: a sine draws a circle, music loops
      const d = Math.max(3, Math.min(600, Math.round(periodS / 4)));
      const v = (k: number) => bass[k] * 1.2 + (midLp[k] - bass[k]) * 0.55 + (stereo ? sideLp[k] * 0.5 : 0);
      for (let i = 0; i < n; i++) {
        const k = s0 + i, x = v(k) * g, y = v(k - d) * g;
        const rx = (x - y) * Math.SQRT1_2 * 1.4, ry = (x + y) * Math.SQRT1_2 * 0.85;
        if (i) seg(px, py, rx, ry, e);
        px = rx; py = ry;
      }
      label = `X-Y  CH2 = CH1 −${((d / srate) * 1000).toFixed(1)}ms`;
    }
    chans = [{ name: 'CH1', y: 0, vdiv: 0.25 / g }, { name: 'CH2', y: 0, vdiv: 0.25 / g }];
    timeLabel = 'X-Y';
  }

  function drawVector(dt: number, sens: number, scale: number, speed: number, b: number) {
    const list = shapes();
    const A = list[shapeA], B = list[shapeB];
    morph = Math.min(1, morph + dt * speed / 1.1);
    const t = morph * morph * (3 - 2 * morph);
    const four = A.four + (B.four - A.four) * t;
    const rate = dt * speed * (0.25 + 0.7 * energyS);
    yaw += rate * 0.9;
    pitch = 0.42 * Math.sin(yaw * 0.37) + 0.2;
    roll = spin * 0.6;
    xw += rate * 0.8;
    zw += rate * 0.45;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), spn = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
    const ca = Math.cos(xw), sa = Math.sin(xw), cb = Math.cos(zw), sb = Math.sin(zw);
    const S = 1.15 * scale * (1 + 0.1 * pulse + 0.04 * kickS);
    for (let i = 0; i < NPTS; i++) {
      const o = i * 4;
      let x = A.pts[o] + (B.pts[o] - A.pts[o]) * t;
      let y = A.pts[o + 1] + (B.pts[o + 1] - A.pts[o + 1]) * t;
      let z = A.pts[o + 2] + (B.pts[o + 2] - A.pts[o + 2]) * t;
      let w = A.pts[o + 3] + (B.pts[o + 3] - A.pts[o + 3]) * t;
      if (four > 0) {
        // rotate in the x-w and z-w planes, then a perspective from 4D to 3D
        const x4 = x * ca - w * sa, w1 = x * sa + w * ca;
        const z4 = z * cb - w1 * sb, w4 = z * sb + w1 * cb;
        const k4 = 1.5 / (2.2 - w4);
        x += (x4 * k4 - x) * four; z += (z4 * k4 - z) * four; y += (y * k4 - y) * four;
        w = w4;
      }
      // yaw, pitch, roll, then perspective
      const x1 = x * cy + z * sy, z1 = -x * sy + z * cy;
      const y1 = y * cp - z1 * spn, z2 = y * spn + z1 * cp;
      const x2 = x1 * cr - y1 * sr, y2 = x1 * sr + y1 * cr;
      const k = 2.6 / (3.0 - z2);
      proj[i * 3] = x2 * k * S;
      proj[i * 3 + 1] = y2 * k * S;
      proj[i * 3 + 2] = z2;
    }
    // the waveform shakes the beam across the path (the fuzzy edges of oscilloscope music)
    const amp = 0.032 * sens * (0.3 + 0.8 * Math.min(1, energyS * 2));
    let total = 0;
    for (let i = 0; i < NPTS; i++) {
      const j = (i + 1) % NPTS;
      total += Math.hypot(proj[j * 3] - proj[i * 3], proj[j * 3 + 1] - proj[i * 3 + 1]);
    }
    const e = b * 0.75 * (total / NPTS);
    let fx = 0, fy = 0, lx = 0, ly = 0, ld = 0;
    for (let i = 0; i <= NPTS; i++) {
      const c = i % NPTS, p = (c + NPTS - 1) % NPTS, q = (c + 1) % NPTS;
      const tx = proj[q * 3] - proj[p * 3], ty = proj[q * 3 + 1] - proj[p * 3 + 1];
      const tl = Math.hypot(tx, ty);
      const wv = mono[N - NPTS + c] * amp;
      const x = proj[c * 3] + (tl > 1e-5 ? (-ty / tl) * wv : 0);
      const y = proj[c * 3 + 1] + (tl > 1e-5 ? (tx / tl) * wv : 0);
      const depth = proj[c * 3 + 2];
      if (i === 0) { fx = x; fy = y; }
      else if (i === NPTS) seg(lx, ly, fx, fy, e * (0.62 + 0.3 * (depth + ld) * 0.5));
      else seg(lx, ly, x, y, e * (0.62 + 0.3 * (depth + ld) * 0.5));
      lx = x; ly = y; ld = depth;
    }
    chans = [{ name: 'CH1', y: 0, vdiv: 0.25 / amp / 4 }, { name: 'CH2', y: 0, vdiv: 0.25 / amp / 4 }];
    timeLabel = 'X-Y';
    label = `VECTOR  ${t < 0.5 ? A.label : B.label}`;
  }

  function drawDots(audio: AudioFrame, dt: number, sens: number, scale: number, speed: number, b: number) {
    const spec = audio.spectrum({ fftSize: 1024, smoothing: 0.6 });
    const fall = 1 - Math.exp(-dt / 0.1);
    for (let i = 0; i < 40; i++) {
      const a = Math.floor(2 * Math.pow(150, i / 40)), c = Math.max(a + 1, Math.floor(2 * Math.pow(150, (i + 1) / 40)));
      let s = 0;
      for (let k = a; k < c; k++) s += spec[k];
      const v = Math.min(1.4, (s / (c - a) / 255) * (1 + i / 50) * sens);
      sphereBins[i] = v > sphereBins[i] ? v : sphereBins[i] + (v - sphereBins[i]) * fall;
    }
    yaw += dt * speed * (0.3 + 0.8 * energyS);
    const tilt = 0.4 + 0.15 * Math.sin(yaw * 0.31);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), ct = Math.cos(tilt), st = Math.sin(tilt), cr = Math.cos(spin * 0.5), sr = Math.sin(spin * 0.5);
    const R = 0.62 * scale * (1 + 0.08 * pulse);
    const put = (pts: Float32Array, i: number, r: number, br: number, sizeMul: number) => {
      const x0 = pts[i * 3] * r, y0 = pts[i * 3 + 1] * r, z0 = pts[i * 3 + 2] * r;
      const x1 = x0 * cy + z0 * sy, z1 = -x0 * sy + z0 * cy;
      const y1 = y0 * ct - z1 * st, z2 = y0 * st + z1 * ct;
      const x2 = x1 * cr - y1 * sr, y2 = x1 * sr + y1 * cr;
      const k = 2.6 / (3.0 - z2);
      // depth of field: dots far from the focus plane are bigger and dimmer
      const defocus = 1 + 1.3 * Math.abs(z2 + 0.15) * sizeMul;
      const front = 0.45 + 0.55 * Math.max(0, Math.min(1, (z2 / Math.max(r, 0.01) + 1) * 0.5));
      dot(x2 * k, y2 * k, (br * front) / defocus, sigma * defocus * 0.8);
    };
    for (let i = 0; i < N_OUTER; i++) {
      const lat = Math.abs(outer[i * 3 + 1]);
      const bin = Math.min(39, Math.floor(lat * 39.99));
      const tw = hatS > 0.25 && ((i * 7919 + Math.floor(modeTime * 30)) % 13) === 0 ? 1.8 : 1;
      put(outer, i, R * (1 + 0.42 * sphereBins[bin]), b * 0.38 * tw, 1);
    }
    const ri = R * 0.3 * (1 + 0.3 * kickS + 0.15 * pulse);
    for (let i = 0; i < N_INNER; i++) put(inner, i, ri, b * 0.42, 0.4);
    chans = [{ name: 'CH1', y: 0, vdiv: 0.1 }, { name: 'CH2', y: 0, vdiv: 0.1 }];
    timeLabel = 'X-Y  Z-AXIS';
    label = 'DOTS  SPECTRUM SPHERE';
  }

  function drawSparks(audio: AudioFrame, dt: number, sens: number, scale: number, b: number) {
    const spawn = (n: number, power: number) => {
      for (let k = 0; k < n && sparkCount < MAX_SPARKS; k++) {
        const i = sparkCount++;
        const spread = 0.28 + 0.4 * trebleS;
        const a = Math.PI / 2 + (Math.random() - 0.5) * 2 * spread * (Math.random() < 0.8 ? 0.5 : 1);
        const v = (0.7 + 1.5 * Math.pow(Math.random(), 0.7)) * (0.75 + 0.45 * power) * Math.sqrt(scale) * GY;
        sp.x[i] = sp.px[i] = (Math.random() - 0.5) * 0.16;
        sp.y[i] = sp.py[i] = -GY * 1.02;
        sp.vx[i] = Math.cos(a) * v;
        sp.vy[i] = Math.sin(a) * v;
        sp.max[i] = sp.life[i] = 1.2 + 1.6 * Math.random();
        sp.sig[i] = 0.8 + 2.6 * Math.pow(Math.random(), 3);
        sp.br[i] = 0.35 + 0.55 * Math.random();
      }
    };
    spawnAcc += dt * (12 + 150 * energyS) * sens;
    const n = Math.floor(spawnAcc);
    spawnAcc -= n;
    spawn(n, bassS);
    if (beatHit(audio)) spawn(Math.round(90 * beatStrength(audio) * sens), 0.6 + bassS);
    const gr = 1.25 * GY, drag = Math.exp(-dt * 0.55);
    for (let i = 0; i < sparkCount; i++) {
      sp.life[i] -= dt;
      if (sp.life[i] <= 0 || sp.y[i] < -GY * 1.3) {
        // remove: move the last one here
        const l = --sparkCount;
        for (const arr of Object.values(sp)) arr[i] = arr[l];
        i--;
        continue;
      }
      sp.px[i] = sp.x[i]; sp.py[i] = sp.y[i];
      sp.vy[i] -= gr * dt;
      sp.vx[i] *= drag; sp.vy[i] *= drag;
      sp.x[i] += sp.vx[i] * dt;
      sp.y[i] += sp.vy[i] * dt;
      const f = sp.life[i] / sp.max[i];
      const tw = hatS > 0.2 ? 0.55 + 0.9 * Math.random() : 1;
      const s = sigma * sp.sig[i] * 1.3;
      const br = b * sp.br[i] * Math.min(1, f * 3) * tw / sp.sig[i];
      seg(sp.px[i], sp.py[i], sp.x[i], sp.y[i], br * s * SQRT_2PI, s);
    }
    chans = [{ name: 'CH1', y: 0, vdiv: 0.2 }];
    timeLabel = 'X-Y  Z-AXIS';
    label = 'DOTS  PHOSPHOR SPARKS';
  }

  function drawPolar(dt: number, sens: number, scale: number, speed: number, b: number) {
    let k = polarK;
    while (k > 1 && k * periodS > N * 0.45) k--;
    const win = Math.max(64, Math.min(Math.floor(N * 0.45), Math.round(k * periodS)));
    const start = trigger(win);
    yaw += dt * speed * (0.15 + 0.5 * energyS);
    const R0 = 0.6 * scale * (1 + 0.08 * pulse);
    const amp = 0.3 * sens;
    for (let ring = 0; ring < 3; ring++) {
      const s0 = start - ring * win;
      if (s0 < 0) break;
      const r0 = R0 * (1 - 0.24 * ring), br = b * Math.pow(0.55, ring);
      const i0 = Math.ceil(s0);
      let px = 0, py = 0;
      for (let i = 0; i <= win; i++) {
        const idx = Math.min(N - 1, i0 + (i % win));
        const v = bass[idx] * 1.3 + (midLp[idx] - bass[idx]) * 0.5;
        const a = yaw * (ring % 2 ? -1 : 1) + (TAU * i) / win;
        const r = Math.max(0, r0 + v * amp * (1 - 0.2 * ring));
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        if (i) seg(px, py, x, y, br * ((TAU * r0) / win));
        px = x; py = y;
      }
    }
    chans = [{ name: 'CH1', y: 0, vdiv: 0.25 / amp }];
    timeLabel = `POLAR  ${k}×T`;
    label = 'POLAR  Z-MOD';
  }

  // --- readouts ----------------------------------------------------------------------------------
  let hudNext = 0;
  function drawHud(time: number, audio: AudioFrame) {
    if (time < hudNext && hudKey) return;
    hudNext = time + 0.25;
    const bpm = audio.beat.confidence >= 0.3 && audio.beat.bpm > 0 ? `${audio.beat.bpm.toFixed(1)} BPM` : '---.- BPM';
    const state = mode === YT || mode === POLAR ? (audio.silent ? 'READY' : trigd ? "TRIG'D" : 'AUTO') : 'XY';
    const mv = (v: number) => (v >= 1 ? `${v.toFixed(2)}V` : `${Math.round(v * 1000)}mV`);
    const key = [bpm, state, label, timeLabel, W, H, ...chans.map(c => `${c.name}${mv(c.vdiv)}${c.y.toFixed(2)}`)].join('|');
    if (key === hudKey) return;
    hudKey = key;

    const cw = hudCanvas.width, ch = hudCanvas.height;
    const toX = (x: number) => (x / aspect * 0.5 + 0.5) * cw;
    const toY = (y: number) => (0.5 - y * 0.5) * ch;
    const c = hud;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, cw, ch);
    const gTop = GY * unit, gLeft = -GX * unit;
    const band = (hsy - gTop) * ch * 0.5;
    const fs = Math.max(9, Math.min(band * 0.34, 17 * hudScale));
    c.font = `400 ${fs}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
    c.fillStyle = '#fff';
    c.textBaseline = 'middle';
    const yTop = toY((hsy + gTop) * 0.5), yBot = toY(-(hsy + gTop) * 0.5);
    const xl = toX(gLeft), xr = toX(-gLeft);
    c.textAlign = 'left';
    c.fillText(chans.map(k => `${k.name} ${mv(k.vdiv)}`).join('   '), xl, yTop);
    c.fillText(`${timeLabel}`, xl, yBot);
    c.textAlign = 'right';
    c.fillText(state, xr, yTop);
    c.fillText(bpm, xr, yBot);
    c.textAlign = 'center';
    c.fillText(label, (xl + xr) / 2, yBot);
    // ground markers at the left edge of the graticule for each Y-T channel
    if (mode === YT) {
      chans.forEach((k, i) => {
        const y = toY(k.y * unit), x = xl - fs * 0.35;
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(x - fs * 0.55, y - fs * 0.38);
        c.lineTo(x - fs * 0.55, y + fs * 0.38);
        c.closePath();
        c.fill();
        c.textAlign = 'right';
        c.fillText(String(i + 1), x - fs * 0.7, y);
      });
    }
    uploadCanvas(gl, hudTex!, hudCanvas);
  }

  // --- per-frame uniforms ----------------------------------------------------------------------
  function writeUniforms(time: number, hue: number, dt: number, calm: boolean) {
    const f = uniformData;
    const persist = MODES[mode].persist * (calm ? 1.5 : 1);
    f.set([W, H, aspect, unit * H * 0.5], 0);
    f.set([hsx, hsy, 0.09, 0.045], 4);
    f.set([unit, GX, GY, time], 8);
    f.set([Math.exp(-dt / 0.03), Math.exp(-dt / persist), 0.85, scatter], 12);
    f.set([...hueRotate(ph.fast, hue), 1.5 * (1 + 0.25 * flash)], 16);
    f.set([...hueRotate(ph.slow, hue), 1.3 + 0.5 * Math.min(1, bassS) + 0.5 * flash], 20);
    f.set([...hueRotate(ph.grat, hue), 0.16], 24);
    f.set([0.6, 0.5, 0.012, 0], 28);
  }

  return app.instance({
    resize: build,

    frame({ audio, settings, dt, time }) {
      const sens = settings.sensitivity, scale = settings.scale, speed = settings.speed;
      readAudio(audio, sens, dt, time, speed);
      analyse(audio, dt);
      modeTime += dt;
      tStepSince += dt;
      morph = Math.min(1, morph);
      if (lockedMode < 0 && modeTime > 32 / Math.max(0.3, speed)) cut(audio, time);
      const calm = audio.silent || audio.beat.confidence < 0.3 || energyS < 0.16;

      // the beam: brighter on the beat, a little out of focus on the snare, jittery on hats
      segCount = 0;
      totalE = 0;
      blank = Math.max(0, blank - dt / 0.08);
      gain = 1 - blank;
      sigma = (0.0042 + 0.0035 * snareS) * Math.max(0.8, Math.min(1.6, scale));
      const jit = 0.0035 * Math.max(0, hatS - 0.15);
      jx = (Math.random() - 0.5) * jit;
      jy = (Math.random() - 0.5) * jit;
      const b = (0.9 + 0.85 * pulse + 0.35 * flash) * (audio.silent ? 0.6 : 1);
      switch (mode) {
        case YT: drawYT(sens, scale, b, srate); break;
        case XY: drawXY(sens, scale, b); break;
        case VECTOR: drawVector(dt, sens, scale, speed, b); break;
        case DOTS: drawDots(audio, dt, sens, scale, speed, b); break;
        case SPARKS: drawSparks(audio, dt, sens, scale, b); break;
        default: drawPolar(dt, sens, scale, speed, b);
      }
      scatter += (Math.min(0.06, totalE * 0.004) - scatter) * (1 - Math.exp(-dt / 0.1));
      drawHud(time, audio);
      writeUniforms(time, settings.hueShift, dt, calm);
      ubo.upload();
      if (segCount) {
        gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, segData, 0, segCount * 8);
      }

      const P = passes, G = prog;
      // the beam: additive (one, one) segments into a cleared target
      P.drawInstanced(beamT, G.beam, segVao, 6, segCount, { clear: true, additive: true });
      const next = 1 - cur;
      P.draw(accum[next], G.phos, [beamT.tex, accum[cur].tex]);
      P.draw(b1a, G.down, [accum[next].tex]);
      P.draw(b1b, G.blurH, [b1a.tex]);
      P.draw(b1a, G.blurV, [b1b.tex]);
      P.draw(b2a, G.down, [b1a.tex]);
      P.draw(b2b, G.blurH, [b2a.tex]);
      P.draw(b2a, G.blurV, [b2b.tex]);
      P.draw(null, G.final, [accum[next].tex, b1a.tex, b2a.tex, hudTex!]);
      cur = next;
    },

    dispose() {
      for (const t of targets) deleteTarget(gl, t);
      gl.deleteTexture(hudTex);
      gl.deleteBuffer(segBuf);
    },
  });
};

export default Oscilloscope;

export const options = [
  choice('mode', 'Display', [['yt', 'Waveform'], ['xy', 'Left against right'], ['vector', 'Shapes'], ['dots', 'Dots'], ['sparks', 'Sparks'], ['polar', 'Circle']]),
  choice('variant', 'Signal', [['bass', 'Waveform: bass'], ['full', 'Waveform: everything'], ['dual', 'Waveform: bass and everything'], ['stereo', 'Waveform: left and right'], ['ms', 'Left against right: upright'], ['phase', 'Left against right: phase']], { help: 'Applies to the Waveform and Left against right displays.' }),
  choice('shape', 'Shape', shapes().map(x => x.name), { help: 'Applies to the Shapes display.' }),
  choice('phosphor', 'Phosphor', PHOSPHORS.map(x => [x.name, x.name.toUpperCase()])),
];
