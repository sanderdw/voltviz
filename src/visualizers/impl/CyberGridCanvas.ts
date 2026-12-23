/**
 * Cyber Grid Canvas: a pixel-mapped LED lattice. A stage wall of horizontal and vertical
 * LED pixel bars behind milky diffusers, driven the way real ones are: a "media server" renders
 * low-resolution content, and every LED pixel on the lattice samples that content at its own
 * position (Art-Net pixel mapping, as in Resolume / MadMapper). Packets of data chase along the
 * bars, kicks send a wavefront through the grid, snares light cells as backlit panels, hats sparkle
 * single LEDs, and the cyan "data" side and the red "intrusion" side fight over the wall along a
 * frontier the bass pushes.
 *
 * Passes per frame (raw WebGL2, lib/webgl2.ts):
 *   content (8 LEDs per cell, ping-pong, decay + max feedback: the media server)
 *   → wall (full size: ray to a front and a back lattice plane, LED capsules with white-hot cores,
 *     housings, node plates, backlit panels; widths in device pixels with fwidth)
 *   → bloom (narrow level in the source colour, wide level tinted to the haze)
 *   → final (exposure, ACES curve, edge chromatic aberration, grain, vignette, strobe).
 *
 * URL parameters: look=traffic|lockdown|eq|scope, shot=front|angle|close,
 * palette=cyber|ice|toxic, back=0 (no back lattice), hold=1 (no look / shot changes).
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target } from '../lib/webgl2';
import { choice, toggle } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Layout of the uniform block (vec4 slots)

const MAX_PKT = 48;
const MAX_SPARK = 24;
const MAX_RING = 4;
const N_EQ = 32;
const N_WAVE = 64;
const S_RING = 17;
const S_PKT = S_RING + MAX_RING; // 21
const S_PKTS = S_PKT + MAX_PKT; // 69
const S_SPARK = S_PKTS + MAX_PKT / 4; // 81
const S_EQ = S_SPARK + MAX_SPARK; // 105
const S_PEAK = S_EQ + N_EQ / 4; // 113
const S_WAVE = S_PEAK + N_EQ / 4; // 121
const SLOTS = S_WAVE + N_WAVE / 4; // 137
const UNIFORM_FLOATS = SLOTS * 4;

const LEDS = 8; // LED pixels per bar segment between two nodes
const MAX_RENDER_PIXELS = 2560 * 1440;

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;    // W, H, aspect, time
  vec4 lat;    // cells C, R, content texture w, h
  vec4 camP;   // camera position, tan(half fov)
  vec4 camF;   // forward, back-lattice depth
  vec4 camR;   // right, focus distance
  vec4 camU;   // up, depth-of-field amount
  vec4 colA;   // data colour, cyan base level
  vec4 colB;   // intrusion colour, red base level
  vec4 colH;   // haze colour, dimmer (blackout)
  vec4 allOn;  // light added to every LED (standby pilot, strobe), back-lattice gain
  vec4 fr1;    // frontier: centre x, y, 1 / half diagonal, bias
  vec4 fr2;    // frontier: normal x, y, phase, seam gain
  vec4 cfx;    // content decay factor, linear decay step, scan y, scan strength
  vec4 lk;     // eq gain, scope gain, scope amplitude, kick envelope
  vec4 vis;    // visible lattice bounds x0, y0, x1, y1
  vec4 fin;    // exposure, bloom narrow, bloom wide, grain
  vec4 fin2;   // chromatic aberration, vignette, white flash, panel gain
  vec4 ring[${MAX_RING}];   // x, y, radius, strength
  vec4 pkt[${MAX_PKT}];    // previous xy, current xy
  vec4 pktS[${MAX_PKT / 4}];   // strengths
  vec4 spark[${MAX_SPARK}]; // x, y, strength, -
  vec4 eq[${N_EQ / 4}];
  vec4 peak[${N_EQ / 4}];
  vec4 wave[${N_WAVE / 4}];
} u;
`;

const COMMON = /* glsl */ `
const float N = ${LEDS}.0;
float hash21(vec2 p) { p = fract(p * vec2(234.34, 435.345)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// the frontier between the two factions: > 0 is intrusion (red) territory
float frontier(vec2 p) {
  float ph = u.fr2.z;
  return dot(p - u.fr1.xy, u.fr2.xy) * u.fr1.z
    + 0.16 * sin(p.x * 0.31 + ph) * sin(p.y * 0.37 - ph * 0.8)
    + 0.08 * sin((p.x - p.y) * 0.9 + ph * 1.7) + u.fr1.w;
}
`;

// --- content: the media server, one texel per LED position -------------------------------------
const CONTENT_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D prev;
float sdSeg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
float arr(vec4 a[${N_EQ / 4}], int i) { return a[i >> 2][i & 3]; }
float waveAt(int i) { i = clamp(i, 0, ${N_WAVE - 1}); return u.wave[i >> 2][i & 3]; }
void main() {
  ivec2 tx = ivec2(gl_FragCoord.xy);
  vec2 p = vec2(tx) / N; // lattice position of this texel
  // LED persistence: an exponential fall, then a linear one, so bright trails end
  vec3 old = max(texelFetch(prev, tx, 0).rgb * u.cfx.x - u.cfx.y, 0.0);
  float f = frontier(p);
  float red = smoothstep(-0.03, 0.03, f);
  vec3 fac = mix(u.colA.rgb, u.colB.rgb, red);
  vec3 W = vec3(1.0);
  float th = 0.75 / N; // half thickness of a drawn line: one LED
  vec3 add = vec3(0.0);

  // territory: the red side glows dimly (bass), and pumps on the kick; the cyan side is dark
  // intrusion: bar segments on the red side are 'infected' (more of them with more bass); they
  // flip slowly, each on its own clock, and pump with the kick
  vec2 cell = floor(p);
  float hs = hash21(cell + 0.37);
  float clk = floor(u.fr2.z * 0.9 + hs * 7.0);
  float inf = step(hash21(cell + clk * 1.618), u.colB.w);
  add += u.colB.rgb * red * (0.005 + inf * (0.12 + 1.4 * u.colB.w + 0.8 * u.lk.w));
  add += u.colA.rgb * (1.0 - red) * u.colA.w;
  // the contested seam: LEDs along the frontier flicker between the factions
  float seam = exp(-abs(f) * 22.0) * u.fr2.w;
  float fl = hash21(floor(p * N) + floor(u.res.w * 14.0));
  add += mix(u.colA.rgb, u.colB.rgb, step(0.5, fl)) * seam * (0.4 + 0.9 * fl);

  // kick wavefronts
  for (int i = 0; i < ${MAX_RING}; i++) {
    vec4 r = u.ring[i];
    if (r.w <= 0.0) continue;
    // a square wavefront: it follows the lattice, so whole bar segments flash as it passes a line
    vec2 q = abs(p - r.xy);
    float d = max(q.x, q.y) - r.z;
    const float w = 0.3;
    float a = r.w * exp(-d * d / (w * w));
    add += mix(fac, W, 0.45 + 0.4 * exp(-r.z * 0.25)) * a * 3.2;
  }
  // data packets: a segment from the previous to the current head (the trail is the decay)
  for (int i = 0; i < ${MAX_PKT}; i++) {
    float s = u.pktS[i >> 2][i & 3];
    if (s <= 0.0) continue;
    vec4 g = u.pkt[i];
    float d = sdSeg(p, g.xy, g.zw);
    float a = s * (1.0 - smoothstep(th * 0.5, th * 1.4, d));
    add += (fac * 2.4 + W * 0.9) * a;
  }
  // hat sparks: single white LEDs
  for (int i = 0; i < ${MAX_SPARK}; i++) {
    vec4 s = u.spark[i];
    if (s.z <= 0.0) continue;
    vec2 d = p - s.xy;
    add += (W * 3.2 + fac) * s.z * exp(-dot(d, d) / (th * th * 0.6));
  }
  // the scan line on the one
  if (u.cfx.w > 0.0) {
    float d = p.y - u.cfx.z;
    add += mix(fac, W, 0.4) * u.cfx.w * exp(-d * d / 0.012);
  }
  // EQ: each cell column is a band, filled from the bottom in whole cells, with a peak-hold row
  if (u.lk.x > 0.0) {
    float x0 = u.vis.x, x1 = u.vis.z, y1 = floor(u.vis.w) - 1.0;
    float h = max(1.0, y1 - ceil(u.vis.y) - 1.0);
    float cx = floor(p.x);
    int band = int(clamp((cx - floor(x0)) / max(1.0, floor(x1) - floor(x0)) * ${N_EQ}.0, 0.0, ${N_EQ - 1}.0));
    float lv = ceil(arr(u.eq, band) * h);
    float pk = ceil(arr(u.peak, band) * h);
    float y = y1 - p.y; // cells above the floor
    if (y > -th && y < lv + th && p.x >= x0 && p.x <= x1) {
      // a segment meter: the rungs (horizontal bars) are the segments, the rails glow dimly
      float k = clamp(y / h, 0.0, 1.0);
      vec3 c = mix(u.colA.rgb, u.colB.rgb, smoothstep(0.45, 0.95, k));
      float rung = step(abs(p.y - floor(p.y + 0.5)), th);
      add += (c * 1.5 + W * 0.2) * u.lk.x * mix(0.03, 1.0, rung);
    }
    if (pk > 0.5 && abs(y - pk) < th && p.x >= x0 && p.x <= x1) add += (W * 2.0 + fac) * u.lk.x;
  }
  // SCOPE: the waveform as a stepped trace that runs along the bars
  if (u.lk.y > 0.0) {
    float x0 = u.vis.x, x1 = u.vis.z;
    float mid = floor((u.vis.y + u.vis.w) * 0.5);
    float amp = u.lk.z * (u.vis.w - u.vis.y) * 0.34;
    float cx = floor(p.x);
    float span = max(1.0, x1 - x0);
    float yA = mid + floor(waveAt(int((cx - x0) / span * ${N_WAVE}.0)) * amp + 0.5);
    float yB = mid + floor(waveAt(int((cx - 1.0 - x0) / span * ${N_WAVE}.0)) * amp + 0.5);
    float L = 0.0;
    if (abs(p.y - yA) < th) L = 1.0;
    if (abs(p.x - cx) < th && p.y > min(yA, yB) - th && p.y < max(yA, yB) + th) L = 1.0;
    // the same trace again below, in the other colour, from the second half of the window
    float yC = mid + floor(waveAt(int((cx - x0) / span * ${N_WAVE}.0 + 1.0)) * amp * 0.6 + 0.5);
    add += mix(u.colA.rgb, W, 0.25) * L * u.lk.y * 2.2;
    if (abs(p.y - yC - 2.0) < th) add += u.colB.rgb * u.lk.y * 0.8;
  }
  fragColor = vec4(max(old, add), 1.0);
}
`;

// --- the wall: the lattice as it looks from the camera ----------------------------------------
const WALL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D content;
uniform sampler2D panel;
const float HW = 0.042; // half width of a bar, in cells
vec3 sampleC(vec2 lp) { return textureLod(content, (lp * N + 0.5) / u.lat.zw, 0.0).rgb; }
vec4 panelAt(ivec2 c) { return texelFetch(panel, clamp(c, ivec2(0), ivec2(u.lat.xy) - 1), 0); }
vec3 pcol(vec4 p) { return mix(u.colA.rgb, u.colB.rgb, p.g); }

// one bar: t along it, d across it (cells), k the line it lies on
vec3 bar(float t, float d, float k, bool horiz, float pxE, float dotMix, vec3 extra) {
  const float P = 1.0 / N;
  float r = HW * 0.8;
  vec3 o = vec3(0.0);
  float sg = max(r * 0.32, pxE * 0.6);
  float cg = r * 0.32 / sg;
  if (dotMix > 0.001) {
    float ledT = (floor(t * N) + 0.5) * P;
    float lt = t - ledT;
    vec3 L = sampleC(horiz ? vec2(ledT, k) : vec2(k, ledT)) + extra;
    float dc = length(vec2(max(abs(lt) - P * 0.26, 0.0), d)) - r;
    float cover = 1.0 - smoothstep(-pxE, pxE, dc);
    float rr = (lt * lt + d * d) / (r * r);
    float diff = cover * (0.35 + 0.65 * exp(-rr * 0.8));
    float core = exp(-(lt * lt + d * d) / (2.0 * sg * sg)) * cg * cg;
    o += (L * diff + vec3(lum(L)) * core * 1.8) * dotMix;
  }
  if (dotMix < 0.999) {
    vec3 L = sampleC(horiz ? vec2(t, k) : vec2(k, t)) + extra;
    float cover = 1.0 - smoothstep(-pxE, pxE, abs(d) - r);
    float diff = cover * (0.4 + 0.6 * exp(-d * d / (r * r) * 0.8));
    float core = exp(-d * d / (2.0 * sg * sg)) * cg;
    o += (L * diff * 0.7 + vec3(lum(L)) * core * 0.8) * (1.0 - dotMix);
  }
  return o;
}

void main() {
  vec2 sc = vec2((vUv.x * 2.0 - 1.0) * u.res.z, 1.0 - vUv.y * 2.0) * u.camP.w;
  vec3 rd = normalize(u.camF.xyz + sc.x * u.camR.xyz + sc.y * u.camU.xyz);
  vec2 C = u.lat.xy;
  vec3 col = vec3(0.0);

  // --- the back lattice: coarser, dim, out of focus, seen through the open cells
  vec3 back = vec3(0.0);
  if (u.allOn.w > 0.0 && rd.z < -1e-4) {
    float t2 = (-u.camF.w - u.camP.z) / rd.z;
    vec2 P2 = u.camP.xy + rd.xy * t2;
    vec2 g2 = P2 * 0.5 + 0.25;
    vec2 dd = abs(g2 - floor(g2 + 0.5));
    float bw = 0.018 + 0.03 + length(fwidth(g2)) * 0.5;
    vec2 pr = exp(-dd * dd / (2.0 * bw * bw));
    float lines = max(pr.x, pr.y);
    float inside = step(-1.0, P2.x) * step(P2.x, C.x + 1.0) * step(-1.0, P2.y) * step(P2.y, C.y + 1.0);
    vec3 L = textureLod(content, (P2 * N + 0.5) / u.lat.zw, 0.0).rgb;
    back = (vec3(0.006, 0.007, 0.011) + L * 0.1 + u.allOn.rgb * 0.5) * lines * inside * u.allOn.w;
  }

  // --- the front lattice
  float t = -u.camP.z / min(rd.z, -1e-4);
  vec2 g = u.camP.xy + rd.xy * t;
  vec2 fw = fwidth(g);
  float px = max(max(fw.x, fw.y), 1e-5); // cells per pixel
  float blur = u.camU.w * abs(t - u.camR.w) / u.camR.w;
  float pxE = px * 0.75 + blur;
  float inWall = step(-HW * 3.0, g.x) * step(g.x, C.x + HW * 3.0) * step(-HW * 3.0, g.y) * step(g.y, C.y + HW * 3.0);
  // below ~3 px between LEDs the dots merge into a continuous bar (no shimmer at small sizes)
  float dotMix = smoothstep(2.4, 4.0, (1.0 / N) / (px + blur * 1.5));

  float ky = floor(g.y + 0.5), kx = floor(g.x + 0.5);
  float dy = g.y - ky, dx = g.x - kx;
  vec3 extra = u.allOn.rgb;
  vec3 spill = textureLod(content, (g * N + 0.5) / u.lat.zw, 0.0).rgb;

  // bar housings and the node plates (they hide the back lattice)
  float hH = 1.0 - smoothstep(-pxE, pxE, abs(dy) - HW * 1.3);
  float hV = 1.0 - smoothstep(-pxE, pxE, abs(dx) - HW * 1.3);
  float plate = 1.0 - smoothstep(-pxE, pxE, max(abs(dx), abs(dy)) - HW * 2.1);
  float occ = max(max(hH, hV), plate) * inWall;
  vec3 housing = vec3(0.011, 0.013, 0.018) * (1.0 + 2.0 * plate) + spill * 0.06 + u.allOn.rgb * 0.25;

  // backlit panels in the cells (snares)
  ivec2 cell = ivec2(floor(g));
  vec4 pn = panelAt(cell);
  vec2 qc = fract(g) - 0.5;
  float inner = 0.5 - HW * 1.6;
  float dE = inner - max(abs(qc.x), abs(qc.y));
  float inside = smoothstep(-pxE, pxE, dE) * inWall;
  float I = pn.r * u.fin2.w;
  vec3 pc = pcol(pn);
  vec3 panelL = pc * I * inside * (0.14 + 0.5 * exp(-dot(qc, qc) * 7.0))
    + pc * I * inside * exp(-max(dE, 0.0) / (0.025 + pxE)) * 0.9
    + vec3(I * I * 0.25) * inside * exp(-dot(qc, qc) * 14.0);

  // the bars bordering a freshly lit panel flash
  vec3 exH = extra, exV = extra;
  if (abs(dy) < HW * 2.5) {
    vec4 a = panelAt(ivec2(cell.x, int(ky) - 1)), b = panelAt(ivec2(cell.x, int(ky)));
    exH += (pcol(a) * a.b + pcol(b) * b.b) * 2.2;
  }
  if (abs(dx) < HW * 2.5) {
    vec4 a = panelAt(ivec2(int(kx) - 1, cell.y)), b = panelAt(ivec2(int(kx), cell.y));
    exV += (pcol(a) * a.b + pcol(b) * b.b) * 2.2;
  }

  vec3 led = vec3(0.0);
  if (abs(dy) < HW * 3.0 + pxE * 2.0) led += bar(g.x, dy, ky, true, pxE, dotMix, exH);
  if (abs(dx) < HW * 3.0 + pxE * 2.0) led += bar(g.y, dx, kx, false, pxE, dotMix, exV);
  // where two bars cross, two fixtures overlap: the node flares
  vec3 nodeL = sampleC(vec2(kx, ky)) + extra;
  float nr = (dx * dx + dy * dy) / (HW * HW);
  vec3 node = nodeL * exp(-nr * 0.35) * 0.45 + vec3(lum(nodeL)) * exp(-nr * 0.9) * 0.5;

  col = mix(back * (1.0 - min(1.0, I * 1.5) * inside), housing, occ) + (led + node + panelL) * inWall;
  // haze in front of the wall, lit by what is on it
  col += spill * 0.035 * inWall;
  col *= u.colH.w;
  fragColor = vec4(col, 1.0);
}
`;

// --- bloom ---------------------------------------------------------------------------------------
const BLOOM_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
vec3 tap(vec2 uv) { return textureLod(src, uv, 0.0).rgb; }
`;
const DOWN_GLSL = BLOOM_COMMON + /* glsl */ `
void main() {
  vec2 px = 0.5 / vec2(textureSize(src, 0));
  vec3 c = tap(vUv + vec2(-px.x, -px.y)) + tap(vUv + vec2(px.x, -px.y)) + tap(vUv + vec2(-px.x, px.y)) + tap(vUv + px);
  fragColor = vec4(min(c * 0.25, vec3(40.0)), 1.0);
}
`;
const BLUR_GLSL = BLOOM_COMMON + /* glsl */ `
uniform vec2 dir;
void main() {
  vec2 px = dir / vec2(textureSize(src, 0));
  vec3 c = tap(vUv) * 0.2270;
  c += (tap(vUv + px * 1.3846) + tap(vUv - px * 1.3846)) * 0.3162;
  c += (tap(vUv + px * 3.2308) + tap(vUv - px * 3.2308)) * 0.0703;
  fragColor = vec4(c, 1.0);
}
`;

// --- final -------------------------------------------------------------------------------------
const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D wall;
uniform sampler2D bloomA;
uniform sampler2D bloomB;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec2 uv = vUv;
  vec2 cc = uv - 0.5;
  float r2 = dot(cc * vec2(u.res.z, 1.0), cc * vec2(u.res.z, 1.0));
  vec2 ca = cc * u.fin2.x * r2;
  vec3 col;
  col.r = textureLod(wall, uv - ca, 0.0).r;
  col.g = textureLod(wall, uv, 0.0).g;
  col.b = textureLod(wall, uv + ca, 0.0).b;
  vec3 bA = textureLod(bloomA, uv, 0.0).rgb;
  vec3 bB = textureLod(bloomB, uv, 0.0).rgb;
  col += bA * u.fin.y;
  // the wide level is light scattered in the haze: tinted towards the haze colour
  col += mix(bB, u.colH.rgb * lum(bB) * 3.0, 0.45) * u.fin.z;
  col *= u.fin.x;
  col += vec3(u.fin2.z);
  col = aces(col);
  col *= 1.0 - u.fin2.y * smoothstep(0.15, 0.9, r2);
  vec2 fp = vUv * u.res.xy;
  float n = hash21(fp + fract(u.res.w * 7.31) * 97.0) - 0.5;
  col += n * u.fin.w * (0.35 + col);
  col += (hash21(fp.yx + 13.7) - 0.5) / 255.0;
  fragColor = vec4(max(col, 0.0), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Colours and helpers

type RGB = [number, number, number];
const PALETTES: Record<string, { a: RGB; b: RGB; haze: RGB; pilot: RGB }> = {
  cyber: { a: [0.0, 0.78, 1.0], b: [1.0, 0.06, 0.17], haze: [0.1, 0.14, 0.34], pilot: [0.32, 0.4, 0.62] },
  ice: { a: [0.72, 0.9, 1.0], b: [0.12, 0.3, 1.0], haze: [0.16, 0.22, 0.42], pilot: [0.4, 0.45, 0.6] },
  toxic: { a: [0.2, 1.0, 0.32], b: [1.0, 0.12, 0.8], haze: [0.16, 0.08, 0.22], pilot: [0.35, 0.45, 0.4] },
};

function hueRotate(c: RGB, deg: number): RGB {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const k = 1 / 3, s = Math.sqrt(k);
  const m0 = cos + (1 - cos) * k, m1 = k * (1 - cos) - s * sin, m2 = k * (1 - cos) + s * sin;
  return [
    Math.max(0, c[0] * m0 + c[1] * m1 + c[2] * m2),
    Math.max(0, c[0] * m2 + c[1] * m0 + c[2] * m1),
    Math.max(0, c[0] * m1 + c[1] * m2 + c[2] * m0),
  ];
}

const clamp = (v: number, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const tau = (dt: number, t: number) => 1 - Math.exp(-dt / t);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const irnd = (a: number, b: number) => Math.floor(rnd(a, b + 1));

const LOOKS = ['traffic', 'lockdown', 'eq', 'scope'] as const;
type Look = (typeof LOOKS)[number];
const SHOTS = ['front', 'angle', 'close'] as const;
type Shot = (typeof SHOTS)[number];

/** How strongly each look uses each element. */
const LOOK_W: Record<Look, { rings: number; packets: number; panels: number; sparks: number; bias: number; tau: number; eq: number; scope: number; seam: number }> = {
  traffic: { rings: 1, packets: 1, panels: 1, sparks: 1, bias: 0, tau: 0.07, eq: 0, scope: 0, seam: 1 },
  lockdown: { rings: 1.3, packets: 0.75, panels: 1.6, sparks: 1.2, bias: 0.45, tau: 0.06, eq: 0, scope: 0, seam: 1.4 },
  eq: { rings: 0.55, packets: 0.25, panels: 0.4, sparks: 0.7, bias: -0.05, tau: 0.06, eq: 1, scope: 0, seam: 0.5 },
  scope: { rings: 0.4, packets: 0.3, panels: 0, sparks: 0.6, bias: -0.25, tau: 0.05, eq: 0, scope: 1, seam: 0.6 },
};

// ---------------------------------------------------------------------------------------------

const CyberGridCanvas: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'cybergridcanvas', {
    content: { fs: CONTENT_GLSL, textures: ['prev'] },
    wall: { fs: WALL_GLSL, textures: ['content', 'panel'] },
    down: { fs: DOWN_GLSL, textures: ['src'] },
    blur: { fs: BLUR_GLSL, textures: ['src'] },
    final: { fs: FINAL_GLSL, screen: true, textures: ['wall', 'bloomA', 'bloomB'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const blurDir = prog.blur.loc('dir');

  // --- URL parameters
  const params = new URLSearchParams(window.location.search);
  const lookParam = params.get('look') as Look | null;
  const palette = PALETTES[params.get('palette') ?? ''] ?? PALETTES.cyber;
  const hold = params.get('hold') === '1';
  const showBack = params.get('back') !== '0';
  const lockedLook = lookParam && LOOKS.includes(lookParam) ? lookParam : null;
  const views = createCamera(SHOTS, params.get('shot'), () => shot, (_, name) => {
    if (name) shot = name;
  });

  // --- screen targets
  let W = 2, H = 2, aspect = 16 / 9;
  let screenT: Target[] = [];
  let wallT!: Target, h2!: Target, q4a!: Target, q4b!: Target, e8!: Target, s16a!: Target, s16b!: Target;

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;
    for (const t of screenT) deleteTarget(gl, t);
    const mk = (tw: number, th: number) => createTarget(gl, Math.max(1, Math.ceil(tw)), Math.max(1, Math.ceil(th)), 'rgba16f');
    wallT = mk(W, H);
    h2 = mk(W / 2, H / 2);
    q4a = mk(W / 4, H / 4);
    q4b = mk(W / 4, H / 4);
    e8 = mk(W / 8, H / 8);
    s16a = mk(W / 16, H / 16);
    s16b = mk(W / 16, H / 16);
    screenT = [wallT, h2, q4a, q4b, e8, s16a, s16b];
    latKey = ''; // the lattice depends on the aspect
  }

  // --- the lattice: cells, content targets (one texel per LED position) and the panel texture
  let C = 2, R = 2, Cv = 28, Rv = 16, latKey = '';
  let contentT: Target[] = [];
  let cur = 0;
  let panelTex: WebGLTexture | null = null;
  let panelI = new Float32Array(4), panelRed = new Float32Array(4), panelF = new Float32Array(4);
  let panelBytes = new Uint8Array(16);

  function buildLattice(scale: number) {
    Cv = clamp((28 * Math.sqrt(aspect / (16 / 9))) / scale, 6, 64);
    Rv = Cv / aspect;
    const key = `${Math.round(Cv * 4)}:${aspect.toFixed(3)}`;
    if (key === latKey) return;
    latKey = key;
    C = Math.ceil(Cv * 1.6) + 2;
    R = Math.ceil(Rv * 1.6) + 2;
    for (const t of contentT) deleteTarget(gl, t);
    contentT = [0, 1].map(() => createTarget(gl, C * LEDS + 1, R * LEDS + 1, 'rgba16f'));
    gl.deleteTexture(panelTex);
    panelTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, panelTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, C, R);
    setSampling(gl, 'nearest');
    panelI = new Float32Array(C * R);
    panelRed = new Float32Array(C * R);
    panelF = new Float32Array(C * R);
    panelBytes = new Uint8Array(C * R * 4);
    npkt = 0;
    nspark = 0;
    for (const r of rings) r.s = 0;
    ringNode = null;
  }

  // --- camera ------------------------------------------------------------------------------------
  const cam = { p: [0, 0, 1], f: [0, 0, -1], r: [1, 0, 0], u: [0, -1, 0], tanH: 0.36, focus: 1, dof: 0 };
  const vis = { x0: 0, y0: 0, x1: 1, y1: 1 };

  function lookAt(px: number, py: number, pz: number, tx: number, ty: number, tz: number) {
    let fx = tx - px, fy = ty - py, fz = tz - pz;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    // right = cross((0,-1,0), f), up = cross(f, right): screen up is -y (the top of the wall)
    let rx = -fz, ry = 0, rz = fx;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    const ux = fy * rz - fz * ry, uy = fz * rx - fx * rz, uz = fx * ry - fy * rx;
    cam.p = [px, py, pz]; cam.f = [fx, fy, fz]; cam.r = [rx, ry, rz]; cam.u = [ux, uy, uz];
    cam.focus = fl;
  }

  function updateVisible() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const ax = sx * aspect * cam.tanH, ay = sy * cam.tanH;
      const dx = cam.f[0] + ax * cam.r[0] + ay * cam.u[0];
      const dy = cam.f[1] + ax * cam.r[1] + ay * cam.u[1];
      const dz = Math.min(-0.05, cam.f[2] + ax * cam.r[2] + ay * cam.u[2]);
      const t = -cam.p[2] / dz;
      const x = cam.p[0] + dx * t, y = cam.p[1] + dy * t;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    vis.x0 = clamp(x0, 0, C); vis.x1 = clamp(x1, 0, C); vis.y0 = clamp(y0, 0, R); vis.y1 = clamp(y1, 0, R);
    if (vis.x1 - vis.x0 < 2) { vis.x0 = Math.max(0, vis.x0 - 1); vis.x1 = Math.min(C, vis.x1 + 1); }
    if (vis.y1 - vis.y0 < 2) { vis.y0 = Math.max(0, vis.y0 - 1); vis.y1 = Math.min(R, vis.y1 + 1); }
  }

  let shot: Shot = views.held ?? 'front';
  let shotSide = 1, drift = Math.random() * 100;

  function placeCamera(kick: number) {
    const tx = C / 2, ty = R / 2;
    const dFront = (Rv / 2) / cam.tanH;
    const push = 1 - 0.012 * kick;
    if (shot === 'front') {
      const yaw = Math.sin(drift * 0.021) * 0.03;
      const d = dFront * (1 + 0.035 * Math.sin(drift * 0.05)) * push;
      const cx = tx + Math.sin(drift * 0.031) * 0.6, cy = ty + Math.sin(drift * 0.023) * 0.4;
      lookAt(cx + Math.sin(yaw) * d, cy, Math.cos(yaw) * d, cx, cy, 0);
      cam.dof = 0;
    } else if (shot === 'angle') {
      const yaw = shotSide * (0.44 + 0.05 * Math.sin(drift * 0.03));
      const d = dFront * 0.86 * push;
      const cx = tx + shotSide * Cv * 0.08 + Math.sin(drift * 0.027) * 0.8, cy = ty;
      lookAt(cx + Math.sin(yaw) * d, cy + d * 0.07, Math.cos(yaw) * d, cx, cy, 0);
      cam.dof = 0.05;
    } else {
      const d = dFront * 0.34 * push;
      const cx = tx + Math.sin(drift * 0.045) * Cv * 0.3, cy = ty + Math.sin(drift * 0.033) * Rv * 0.25;
      const yaw = Math.sin(drift * 0.04) * 0.12;
      lookAt(cx + Math.sin(yaw) * d, cy - d * 0.05, Math.cos(yaw) * d, cx, cy, 0);
      cam.dof = 0.012;
    }
    updateVisible();
  }

  // --- the frontier (the same function as in the shaders) ---------------------------------------
  const fr = { mx: 0, my: 0, invL: 1, bias: 0, nx: 0.78, ny: 0.62, ph: 0 };
  const frontierF = (x: number, y: number) =>
    ((x - fr.mx) * fr.nx + (y - fr.my) * fr.ny) * fr.invL
    + 0.16 * Math.sin(x * 0.31 + fr.ph) * Math.sin(y * 0.37 - fr.ph * 0.8)
    + 0.08 * Math.sin((x - y) * 0.9 + fr.ph * 1.7) + fr.bias;

  // --- packets: heads routed along the bars, turning at nodes ------------------------------------
  const pk = {
    x: new Float32Array(MAX_PKT), y: new Float32Array(MAX_PKT), px: new Float32Array(MAX_PKT), py: new Float32Array(MAX_PKT),
    dir: new Uint8Array(MAX_PKT), v: new Float32Array(MAX_PKT), life: new Float32Array(MAX_PKT), s: new Float32Array(MAX_PKT),
  };
  let npkt = 0;
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];

  function spawnPacket(x: number, y: number, dir: number, v: number, life: number, s: number) {
    if (npkt >= MAX_PKT) return;
    const i = npkt++;
    pk.x[i] = pk.px[i] = x; pk.y[i] = pk.py[i] = y; pk.dir[i] = dir; pk.v[i] = v; pk.life[i] = life; pk.s[i] = s;
  }
  function killPacket(i: number) {
    const j = --npkt;
    pk.x[i] = pk.x[j]; pk.y[i] = pk.y[j]; pk.px[i] = pk.px[j]; pk.py[i] = pk.py[j];
    pk.dir[i] = pk.dir[j]; pk.v[i] = pk.v[j]; pk.life[i] = pk.life[j]; pk.s[i] = pk.s[j];
  }
  function stepPackets(dt: number) {
    for (let i = npkt - 1; i >= 0; i--) {
      pk.life[i] -= dt;
      const x = pk.x[i], y = pk.y[i];
      pk.px[i] = x; pk.py[i] = y;
      const d = pk.dir[i], dx = DX[d], dy = DY[d];
      const along = dx !== 0 ? x : y;
      const sgn = dx + dy;
      const next = sgn > 0 ? Math.floor(along + 1e-4) + 1 : Math.ceil(along - 1e-4) - 1;
      const toNode = Math.abs(next - along);
      const dist = pk.v[i] * dt;
      if (dist >= toNode) {
        // at a node: go on, or turn (a Manhattan route); stop at the node this frame
        if (dx !== 0) pk.x[i] = next; else pk.y[i] = next;
        const r = Math.random();
        if (r < 0.32) pk.dir[i] = (d + (r < 0.16 ? 1 : 3)) & 3;
      } else if (dx !== 0) pk.x[i] = x + dx * dist;
      else pk.y[i] = y + dy * dist;
      const nx = pk.x[i], ny = pk.y[i];
      if (pk.life[i] <= 0 || nx < vis.x0 - 2 || nx > vis.x1 + 2 || ny < vis.y0 - 2 || ny > vis.y1 + 2) killPacket(i);
    }
  }
  const randNode = (bandY?: number) => {
    const x = irnd(Math.ceil(vis.x0), Math.floor(vis.x1));
    const y = bandY === undefined ? irnd(Math.ceil(vis.y0), Math.floor(vis.y1))
      : clamp(Math.round(bandY + rnd(-2, 2)), Math.ceil(vis.y0), Math.floor(vis.y1));
    return [x, y];
  };

  // --- rings (kick wavefronts), sparks (hats), panels (snares) -----------------------------------
  const rings = Array.from({ length: MAX_RING }, () => ({ x: 0, y: 0, r: 0, s: 0, s0: 0, age: 0 }));
  let ringNode: [number, number] | null = null;
  function spawnRing(strength: number, offset = 0) {
    // the origin walks node to node through the red territory
    let best: [number, number] | null = null;
    for (let k = 0; k < 12; k++) {
      const [x, y] = ringNode && k < 8
        ? [clamp(ringNode[0] + irnd(-3, 3), Math.ceil(vis.x0), Math.floor(vis.x1)), clamp(ringNode[1] + irnd(-2, 2), Math.ceil(vis.y0), Math.floor(vis.y1))]
        : randNode();
      if (frontierF(x, y) > 0.05) { best = [x, y]; break; }
      if (!best) best = [x, y];
    }
    ringNode = best!;
    let slot = rings[0];
    for (const r of rings) if (r.s <= 0 || r.age > slot.age) { slot = r; if (r.s <= 0) break; }
    Object.assign(slot, { x: ringNode[0], y: ringNode[1], r: -offset, s: strength, s0: strength, age: 0 });
  }
  const sp = { x: new Float32Array(MAX_SPARK), y: new Float32Array(MAX_SPARK), s: new Float32Array(MAX_SPARK) };
  let nspark = 0, sparkAcc = 0;
  function spawnSpark(s: number) {
    let i = nspark < MAX_SPARK ? nspark++ : 0;
    if (nspark >= MAX_SPARK) { let m = 9; for (let k = 0; k < MAX_SPARK; k++) if (sp.s[k] < m) { m = sp.s[k]; i = k; } }
    const [x, y] = randNode();
    const horiz = Math.random() < 0.5, led = (irnd(0, LEDS - 1) + 0.5) / LEDS;
    sp.x[i] = horiz ? x + led : x; sp.y[i] = horiz ? y : y + led; sp.s[i] = s;
  }
  function snareCluster(strength: number) {
    const w = irnd(2, 4), h = irnd(1, 3);
    const x = irnd(Math.ceil(vis.x0), Math.max(Math.ceil(vis.x0), Math.floor(vis.x1) - w));
    const y = irnd(Math.ceil(vis.y0), Math.max(Math.ceil(vis.y0), Math.floor(vis.y1) - h));
    const red = frontierF(x + w / 2, y + h / 2) > 0 ? 1 : 0;
    for (let j = y; j < Math.min(R, y + h); j++) for (let i = x; i < Math.min(C, x + w); i++) {
      const k = j * C + i;
      panelI[k] = Math.max(panelI[k], strength);
      panelF[k] = 1;
      panelRed[k] = red;
    }
  }

  // --- audio state -------------------------------------------------------------------------------
  let levelS = 0, energy = 0, bassS = 0, bassSlow = 0.5, subS = 0, midS = 0, trebS = 0, centroid = 0.5;
  let kickEnv = 0, sinceRing = 9, flash = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, sinceDrop = 99;
  let dropPhase = 0, dropWait = 0, blackout = 0; // 1: armed, waiting for a strong beat; 2: blackout
  let scanY = -9, scanV = 0, scanS = 0, standbyScan = 0;
  let look: Look = lockedLook ?? 'traffic';
  let strongCount = 0, lookTime = 0, calmTime = 0, ph = 0;
  let decayTau = 0.13;
  const eq = new Float32Array(N_EQ), peaks = new Float32Array(N_EQ), wave = new Float32Array(N_WAVE);

  function readSpectrum(audio: AudioFrame, sens: number, dt: number) {
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.6 });
    const nyq = (audio.sampleRate || 48000) / 2, bins = spec.length;
    let num = 0, den = 0;
    for (let b = 0; b < N_EQ; b++) {
      const f0 = 40 * Math.pow(14000 / 40, b / N_EQ), f1 = 40 * Math.pow(14000 / 40, (b + 1) / N_EQ);
      const i0 = Math.max(1, Math.floor((f0 / nyq) * bins)), i1 = Math.max(i0 + 1, Math.ceil((f1 / nyq) * bins));
      let s = 0;
      for (let i = i0; i < i1 && i < bins; i++) s += spec[i];
      const v = clamp(Math.pow(clamp(((s / (i1 - i0)) / 255 - 0.5) / 0.48), 1.4) * sens * 0.85);
      eq[b] += (v - eq[b]) * tau(dt, v > eq[b] ? 0.02 : 0.09);
      peaks[b] = Math.max(peaks[b] - dt * 0.45, eq[b]);
      num += v * b; den += v;
    }
    const c = den > 0.05 ? num / den / (N_EQ - 1) : 0.5;
    centroid += (c - centroid) * tau(dt, 0.25);
  }

  const lp = new Float32Array(2048);
  function readWave(audio: AudioFrame, sens: number) {
    const wf = audio.waveformFloat({ fftSize: 2048 });
    // low-passed (~300 Hz, two poles), so the stepped trace shows the shape and not the hiss
    const a = 1 - Math.exp((-2 * Math.PI * 300) / (audio.sampleRate || 48000));
    let y1 = wf[0], y2 = wf[0];
    for (let i = 0; i < wf.length; i++) { y1 += a * (wf[i] - y1); y2 += a * (y1 - y2); lp[i] = y2; }
    // a rising zero crossing keeps the trace still
    let start = 64;
    for (let i = 65; i < 1024; i++) if (lp[i - 1] < 0 && lp[i] >= 0) { start = i; break; }
    const step = 1024 / N_WAVE;
    for (let k = 0; k < N_WAVE; k++) {
      const v = Math.tanh(lp[Math.min(wf.length - 1, start + Math.floor(k * step))] * sens * 1.3);
      wave[k] += (v - wave[k]) * 0.45; // a little persistence, so the stepped trace holds still
    }
  }

  function changeLook(calm: boolean) {
    const bassy = bassS > midS * 1.1;
    let pool: Look[];
    if (calm) pool = ['scope', 'eq'];
    else if (energy > 0.45 && bassy) pool = ['lockdown', 'traffic', 'traffic', 'eq'];
    else if (bassy) pool = ['traffic', 'lockdown', 'eq'];
    else pool = ['eq', 'scope', 'traffic'];
    pool = pool.filter(l => l !== look);
    if (!pool.length) pool = LOOKS.filter(l => l !== look);
    look = pool[Math.floor(Math.random() * pool.length)];
  }

  function advanceScene(calm: boolean) {
    // Holding a wall pattern must still allow the camera to cut in Auto.
    if (!lockedLook) changeLook(calm);
    lookTime = 0;
    strongCount = 0;
    if (!views.held && Math.random() < 0.7) {
      const opts: Shot[] = look === 'scope' || look === 'eq' ? ['front', 'front', 'angle', 'close'] : ['front', 'angle', 'angle', 'close'];
      const pick = opts.filter(s => s !== shot);
      shot = pick[Math.floor(Math.random() * pick.length)];
      shotSide = Math.random() < 0.5 ? -1 : 1;
    }
  }

  // --- uniforms ----------------------------------------------------------------------------------
  const set = (slot: number, a: number, b: number, c: number, d: number) => {
    const o = slot * 4;
    U[o] = a; U[o + 1] = b; U[o + 2] = c; U[o + 3] = d;
  };

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      const sens = settings.sensitivity, speed = settings.speed;
      buildLattice(settings.scale);
      const lw = LOOK_W[look];
      const silent = audio.silent;

      // --- the music
      const b = audio.bands;
      const rms = silent ? 0 : audio.level.rms;
      energy += (Math.min(1, rms * sens * 2.2) - energy) * tau(dt, 0.5);
      levelS += (Math.min(1, rms * sens * 2.2) - levelS) * tau(dt, 0.07);
      bassS += (clamp(b.bass * sens * 1.2) - bassS) * tau(dt, 0.18);
      bassSlow += (bassS - bassSlow) * tau(dt, 4);
      subS += (clamp(b.sub * sens * 1.2) - subS) * tau(dt, 0.25);
      midS += (clamp((b.lowMid * 0.3 + b.mid * 0.5 + b.highMid * 0.2) * sens * 1.6) - midS) * tau(dt, 0.2);
      trebS += (clamp(b.treble * sens * 2.2) - trebS) * tau(dt, 0.1);
      readSpectrum(audio, sens, dt);
      readWave(audio, sens);
      const calm = silent || (audio.beat.confidence < 0.3 && energy < 0.22);
      const standby = silent || energy < 0.02;
      calmTime = calm ? calmTime + dt : 0;

      // a drop: the level well above its slow baseline (after a warm-up), armed once per rise
      if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
      else { eFast += (rms - eFast) * tau(dt, 0.3); eSlow += (rms - eSlow) * tau(dt, 6); eWarm += dt; }
      const dropT = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3) * clamp((eWarm - 3) / 3) : 0;
      drop += (dropT - drop) * tau(dt, dropT > drop ? 0.15 : 0.8);
      sinceDrop += dt;
      if (drop > 0.6 && dropArmed && !calm && energy > 0.25 && sinceDrop > 10 && dropPhase === 0) {
        dropArmed = false; dropPhase = 1; dropWait = 0;
      }
      if (drop < 0.25) dropArmed = true;

      // --- beats and onsets
      const hit = beatHit(audio);
      const bs = hit ? beatStrength(audio) : 0;
      const strong = hit && bs >= STRONG_BEAT;
      let kick = 0;
      if (hit) kick = bs;
      else if (audio.onsets.kick.hit && audio.beat.confidence < 0.3 && sinceRing > 0.25) kick = 0.35 * clamp(audio.onsets.kick.strength / 1.5);
      sinceRing += dt;
      if (kick > 0 && sinceRing > 0.2) {
        const s = clamp(kick * sens);
        sinceRing = 0;
        kickEnv = Math.max(kickEnv, s);
        if (dropPhase !== 2) {
          spawnRing(s * lw.rings);
          if (look === 'lockdown') spawnRing(s * 0.8, 0.9);
        }
      }
      kickEnv *= Math.exp(-dt / 0.16);

      // the drop: one beat dark, then a full-wall strobe and the cut to Lockdown on the front shot
      if (dropPhase === 1) {
        dropWait += dt;
        if (strong) { dropPhase = 2; dropWait = 0; }
        else if (dropWait > 2) dropPhase = 0;
      } else if (dropPhase === 2) {
        dropWait += dt;
        const beatLen = audio.beat.period > 0.2 ? audio.beat.period : 0.45;
        if ((strong && dropWait > beatLen * 0.6) || dropWait > 1.2) {
          dropPhase = 0; sinceDrop = 0; flash = 1;
          if (!lockedLook) { look = 'lockdown'; lookTime = 0; strongCount = 0; }
          if (!views.held) shot = 'front';
          for (let k = 0; k < 40; k++) {
            const [x, y] = randNode();
            spawnPacket(x, y, irnd(0, 3), rnd(12, 22) * speed, rnd(1.5, 3), 1.2);
          }
          spawnRing(1.3); spawnRing(1.1, 1.2);
        }
      }
      blackout += ((dropPhase === 2 ? 1 : 0) - blackout) * tau(dt, dropPhase === 2 ? 0.03 : 0.12);
      flash *= Math.exp(-dt / 0.09);

      // looks: change after 32 strong beats on a strong beat (the "1" when it is known)
      if (strong) strongCount++;
      lookTime += dt;
      if (!hold && dropPhase === 0) {
        const onOne = !audio.beat.barKnown || audio.beat.barBeat === 0;
        if ((strong && onOne && strongCount >= 32) || (strong && lookTime > 50)
          || (calmTime > 6 && look !== 'scope' && look !== 'eq' && lookTime > 8)
          || (!calm && lookTime > 70)) advanceScene(calm);
      }
      const lw2 = LOOK_W[look];

      // snares light panels; their borders flash
      const sn = audio.onsets.snare;
      if (sn.hit && lw2.panels > 0 && dropPhase !== 2) {
        const s = clamp((0.45 + 0.25 * Math.min(2, sn.strength)) * sens) * (calm ? 0.5 : 1);
        snareCluster(s);
        if (look === 'lockdown' && Math.random() < 0.6) snareCluster(s * 0.8);
      }
      const kp = Math.exp(-dt / 0.42), kf = Math.exp(-dt / 0.1);
      for (let k = 0; k < panelI.length; k++) { panelI[k] *= kp; panelF[k] *= kf; }

      // hats: white LED sparks; density follows the treble
      if (audio.onsets.hat.hit) for (let k = 0, n = 1 + Math.round(trebS * 4); k < n; k++) spawnSpark(rnd(0.6, 1) * lw2.sparks);
      sparkAcc += dt * trebS * trebS * 40 * lw2.sparks * (calm ? 0.4 : 1);
      while (sparkAcc > 1) { sparkAcc -= 1; spawnSpark(rnd(0.3, 0.8)); }
      const ks = Math.exp(-dt / 0.06);
      for (let k = 0; k < nspark; k++) sp.s[k] *= ks;

      // mids drive the packets; the spectral centroid picks the rows they start in
      const rate = standby ? 0 : (0.4 + midS * 7) * lw2.packets * (calm ? 0.5 : 1);
      if (Math.random() < rate * dt) {
        const [x, y] = randNode(vis.y1 - centroid * (vis.y1 - vis.y0) * 1.2);
        spawnPacket(x, y, irnd(0, 3), (6 + midS * 12) * speed * rnd(0.8, 1.25), rnd(1.2, 2.8), rnd(0.8, 1.1));
      }
      stepPackets(Math.min(dt, 0.05));

      // the scan line: on the one, or slowly every 4 s in standby
      if (hit && audio.beat.barBeat === 0 && !calm && bs > 0.3) {
        scanY = vis.y0 - 1; scanV = (vis.y1 - vis.y0 + 2) / Math.max(0.3, (audio.beat.period || 0.45) * 0.9); scanS = 0.9;
      }
      standbyScan += dt;
      if (standby && standbyScan > 4) { standbyScan = 0; scanY = vis.y0 - 1; scanV = (vis.y1 - vis.y0 + 2) / 2.2; scanS = 0.35; }
      scanY += scanV * dt;
      if (scanY > vis.y1 + 1) scanS = 0;

      // rings grow
      for (const r of rings) {
        if (r.s <= 0) continue;
        r.age += dt;
        r.r += dt * 15 * (0.75 + 0.25 * speed);
        r.s = r.s0 * Math.exp(-r.age / 0.55);
        if (r.s < 0.02) r.s = 0;
      }

      // the frontier: bass pushes the red side towards the top left
      ph += dt * speed * (0.12 + 0.3 * energy);
      drift += dt * speed * (0.6 + energy);
      const biasT = (bassS - bassSlow) * 1.4 + (bassS - 0.65) * 0.2 + lw2.bias + (calm ? -0.1 : 0);
      fr.bias += (biasT - fr.bias) * tau(dt, 0.35);
      fr.ph = ph;
      decayTau += (lw2.tau * (0.6 + midS * 0.8) - decayTau) * tau(dt, 0.3);

      placeCamera(kickEnv);
      fr.mx = (vis.x0 + vis.x1) / 2; fr.my = (vis.y0 + vis.y1) / 2;
      fr.invL = 1 / Math.max(1, Math.hypot(vis.x1 - vis.x0, vis.y1 - vis.y0) * 0.5);
      const nl = Math.hypot(1, 0.8);
      fr.nx = 1 / nl; fr.ny = 0.8 / nl;

      // --- uniforms
      const hue = settings.hueShift;
      const A = hueRotate(palette.a, hue), B = hueRotate(palette.b, hue);
      const Hz = hueRotate(palette.haze, hue), Pl = hueRotate(palette.pilot, hue);
      const pilot = standby ? 0.05 : 0.006;
      const strobe = flash * 3.5;
      set(0, W, H, aspect, time);
      set(1, C, R, C * LEDS + 1, R * LEDS + 1);
      set(2, cam.p[0], cam.p[1], cam.p[2], cam.tanH);
      set(3, cam.f[0], cam.f[1], cam.f[2], 3);
      set(4, cam.r[0], cam.r[1], cam.r[2], cam.focus);
      set(5, cam.u[0], cam.u[1], cam.u[2], cam.dof);
      set(6, A[0], A[1], A[2], standby ? 0 : 0.003);
      set(7, B[0], B[1], B[2], standby ? 0 : (0.03 + 0.22 * bassS) * (calm ? 0.5 : 1));
      set(8, Hz[0], Hz[1], Hz[2], 1 - 0.94 * blackout);
      set(9, Pl[0] * pilot + strobe, Pl[1] * pilot + strobe, Pl[2] * pilot + strobe, showBack ? 0.6 + 0.8 * subS : 0);
      set(10, fr.mx, fr.my, fr.invL, fr.bias);
      set(11, fr.nx, fr.ny, fr.ph, standby ? 0.05 : 0.45 * lw2.seam * (0.5 + energy));
      set(12, Math.exp(-dt / decayTau), dt * 1.6, scanY, scanS);
      set(13, lw2.eq, lw2.scope, look === 'scope' ? 1 : 0.8, kickEnv * (calm ? 0.5 : 1));
      set(14, vis.x0, vis.y0, vis.x1, vis.y1);
      // the wall's dimmer breathes with the level; the kick pushes it
      set(15, 1.05 * (0.7 + 0.42 * levelS) * (1 + 0.18 * kickEnv), 0.55, 0.5 + 0.4 * energy, 0.035);
      set(16, 0.006, 0.42, 0, 1);
      for (let i = 0; i < MAX_RING; i++) { const r = rings[i]; set(S_RING + i, r.x, r.y, r.r, r.s); }
      for (let i = 0; i < MAX_PKT; i++) {
        if (i < npkt) {
          set(S_PKT + i, pk.px[i], pk.py[i], pk.x[i], pk.y[i]);
          const fade = clamp(pk.life[i] / 0.5);
          U[S_PKTS * 4 + i] = pk.s[i] * fade;
        } else U[S_PKTS * 4 + i] = 0;
      }
      for (let i = 0; i < MAX_SPARK; i++) set(S_SPARK + i, sp.x[i], sp.y[i], i < nspark ? sp.s[i] : 0, 0);
      U.set(eq, S_EQ * 4);
      U.set(peaks, S_PEAK * 4);
      U.set(wave, S_WAVE * 4);
      ubo.upload();

      // panels
      for (let k = 0; k < panelI.length; k++) {
        const o = k * 4;
        panelBytes[o] = Math.min(255, panelI[k] * 255);
        panelBytes[o + 1] = panelRed[k] * 255;
        panelBytes[o + 2] = Math.min(255, panelF[k] * panelI[k] * 255);
        panelBytes[o + 3] = 255;
      }
      gl.bindTexture(gl.TEXTURE_2D, panelTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, C, R, gl.RGBA, gl.UNSIGNED_BYTE, panelBytes);

      // --- passes
      const P = passes, G = prog;
      const next = 1 - cur;
      P.draw(contentT[next], G.content, [contentT[cur].tex]);
      cur = next;
      P.draw(wallT, G.wall, [contentT[cur].tex, panelTex!]);
      P.draw(h2, G.down, [wallT.tex]);
      P.draw(q4a, G.down, [h2.tex]);
      P.use(G.blur);
      gl.uniform2f(blurDir, 1, 0);
      P.draw(q4b, G.blur, [q4a.tex]);
      gl.uniform2f(blurDir, 0, 1);
      P.draw(q4a, G.blur, [q4b.tex]);
      P.draw(e8, G.down, [q4a.tex]);
      P.draw(s16a, G.down, [e8.tex]);
      P.use(G.blur);
      gl.uniform2f(blurDir, 1.6, 0);
      P.draw(s16b, G.blur, [s16a.tex]);
      gl.uniform2f(blurDir, 0, 1.6);
      P.draw(s16a, G.blur, [s16b.tex]);
      P.draw(null, G.final, [wallT.tex, q4a.tex, s16a.tex]);
    },

    dispose() {
      for (const t of screenT) deleteTarget(gl, t);
      for (const t of contentT) deleteTarget(gl, t);
      gl.deleteTexture(panelTex);
    },
  });
};

export default CyberGridCanvas;

export const options = [
  choice('look', 'Look', [['traffic', 'Traffic'], ['lockdown', 'Lockdown'], ['eq', 'Equalizer'], ['scope', 'Scope']]),
  choice('palette', 'Colors', Object.keys(PALETTES), { standard: 'cyber' }),
  toggle('back', 'Second grid', { value: '0', standard: true, help: 'A second grid of lights behind the first one.' }),
  toggle('hold', 'Hold still', { help: 'Keep the first look and camera instead of changing with the music.' }),
];
