/**
 * Cosmic Particles: a spiral galaxy of 262,144 stars, gas clouds and dust grains, filmed
 * through a space telescope (raw WebGL2 + GLSL, no library).
 *
 * The arms are a density wave, as in a real disk galaxy: every star runs on an ellipse, the
 * ellipses are turned a little more with every radius, and where they crowd the arms appear. The
 * stars run through the arms (the young blue ones and the pink HII regions light up in them and
 * fade behind them), dust lanes cut across the bright side, and stars behind the disk are dimmed
 * by the dust in front of them.
 *
 * The music is gravity. A kick flares the nucleus and sends a density ring through the disk (the
 * Cartwheel galaxy): it compresses the stars it passes and lights the gas, and the rings of the
 * last beats stay visible, spaced by the tempo. A snare makes a supernova on an arm, hats let
 * young stars blink on, the bass winds the arms tighter and spins the centre, the melody shifts
 * the nebulae between H-alpha red and OIII teal, and the spectrum lights the disk by radius. A
 * drop sends a second galaxy through it: from then on the stars are a restricted N-body problem
 * (Toomre & Toomre 1972), and tidal tails and a bridge unfold until the two cores merge and the
 * remnant settles into a new galaxy.
 *
 * `?shot=tilt|face|edge|core|arm|wide|tail`, `?look=true|hubble|infrared`,
 * `?scene=birth|disk|encounter` and `?seed=n` hold a shot, a look, a scene and a galaxy.
 *
 * Passes per frame: simulation (position + velocity) → dust optical depth (1/4) → deep field and
 * stars (HDR points, full size) → gas and dust glow (1/2) → nebulae, nuclei and supernovae added
 * → bloom pyramid → six-point diffraction spikes → final.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type GL, type Target } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
const SIDE = 512;
const TOTAL = SIDE * SIDE;
// The particles, sorted by what draws them. Host galaxy first, then the visitor.
const N_STAR1 = 165000, N_STAR2 = 50000;
const N_GAS1 = 22000, N_GAS2 = 6000;
const N_DUST1 = 15000;
const STAR0 = 0, STAR_END = N_STAR1 + N_STAR2;
const GAS0 = STAR_END, GAS_END = GAS0 + N_GAS1 + N_GAS2;
const DUST0 = GAS_END, DUST_END = TOTAL;
const N_DUST2 = DUST_END - DUST0 - N_DUST1;
const BG_COUNT = 2600; // deep field: foreground stars and faint background galaxies
const RINGS = 4, NOVAE = 4, SPEC = 32;
const UNIFORM_FLOATS = (23 + RINGS + NOVAE + SPEC / 4) * 4;
/** Steps of quality while frames come too late: render scale, spikes. */
const QUALITY = [[1, 1], [0.85, 1], [0.72, 0], [0.6, 0]];

// Kinds of particle (the seed's w is kind + a random fraction; +8 for the visitor).
const K_OLD = 0, K_YOUNG = 1, K_BULGE = 2, K_GAS = 3, K_KNOT = 4, K_DUST = 5;

// The potential of a galaxy: a halo with a flat rotation curve and a Plummer bulge.
const RCH = 0.25, MB = 0.15, AB = 0.15;

// ---------------------------------------------------------------------------------------------
// Shaders. World space: the host disk lies in z = 0 around its core, z towards its north pole.

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;     // w, h, aspect, frame
  vec4 camP;    // position, focal length
  vec4 camR;    // right, star flux
  vec4 camU;    // up, point radius (px)
  vec4 camF;    // forward, gas emission
  vec4 sim;     // dt (galaxy time), pull 1, pull 2, gravity
  vec4 tau;     // galaxy time 1, galaxy time 2, init (1 birth, 2 visitor), visitor shown
  vec4 morph1;  // twist, ellipticity, bar radius, pattern speed
  vec4 morph2;
  vec4 c1;      // core 1, mass
  vec4 v1;      // its velocity, free (1 = gravity, 0 = on the density wave)
  vec4 c2;
  vec4 v2;
  vec4 inc0;    // visitor's orientation (columns), w: ring speed
  vec4 inc1;
  vec4 inc2;
  vec4 mus;     // nucleus flare, hats, level, bass
  vec4 mus2;    // mids, hat seed, gas mix (0 H-alpha .. 1 OIII), quiet
  vec4 lookA;   // star tint, saturation
  vec4 lookB;   // gas colour A, exposure
  vec4 lookC;   // gas colour B, bloom
  vec4 lookD;   // dust glow, dust absorption
  vec4 misc;    // hue cos, hue sin, grain, spikes
  vec4 rings[${RINGS}];  // radius, width, strength, -
  vec4 novae[${NOVAE}];  // particle, age, strength, -
  vec4 spec[${SPEC / 4}];
} u;
`;

const HASH = /* glsl */ `
uvec3 pcg(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 rand3(uvec3 v) { return vec3(pcg(v)) / 4294967295.0; }
`;

/** Where a star is on the density wave, in its galaxy's own frame, and its speed there. */
const GALAXY = /* glsl */ `
const float RCH = ${RCH}, MB = ${MB}, AB = ${AB};
float omega(float r, float m) { return sqrt(m * (1.0 / (r * r + RCH * RCH) + MB / pow(r * r + AB * AB, 1.5))); }
vec3 accel(vec3 d, float m) {
  float r2 = dot(d, d);
  return -d * m * (1.0 / (r2 + RCH * RCH) + MB / pow(r2 + AB * AB, 1.5));
}
float dwellOf(float k) { return k < 0.5 ? 0.22 : k < 1.5 ? 0.5 : k < 3.5 ? 0.5 : k < 4.5 ? 0.6 : 0.7; }
float offsetOf(float k) { return k > 4.5 ? -0.24 : 0.0; }
/** The phase of a star on its ellipse (0 and pi are the arms). */
float armPhase(vec4 S, float k, float tau, vec4 morph, float m) {
  return S.y + (omega(S.x, m) - morph.w) * tau;
}
vec3 localAt(vec4 S, float k, float tau, vec4 morph, float m, float push) {
  float r0 = S.x + push;
  if (abs(k - ${K_BULGE}.0) < 0.5) {
    // the bulge: orbits in every plane, flattened
    float ph = S.y + omega(S.x, m) * tau;
    float node = fract(S.w) * 6.2832 * 7.0;
    vec3 o = vec3(cos(ph), sin(ph) * cos(S.z), sin(ph) * sin(S.z)) * r0;
    o.xy = mat2(cos(node), sin(node), -sin(node), cos(node)) * o.xy;
    return vec3(o.xy, o.z * 0.55);
  }
  float ph = armPhase(S, k, tau, morph, m), c = dwellOf(k), d = offsetOf(k);
  float q = ph - c * 0.5 * sin(2.0 * (ph - d));
  // members of a cluster keep their place in it: one orbit for all, a fixed offset each
  r0 += (fract(S.w) - 0.5) * (k > 0.5 && k < 1.5 || k > 3.5 && k < 4.5 ? 0.024 : 0.012);
  float bar = morph.z;
  float e = mix(morph.y * (1.0 - 0.75 * smoothstep(0.6, 1.3, S.x)), 0.6, smoothstep(bar * 1.15, bar * 0.55, S.x));
  vec2 l = vec2(cos(q), (1.0 - e) * sin(q)) * r0;
  float th = -morph.x * log(max(S.x, max(bar, 0.17)) / max(bar, 0.17)) + morph.w * tau;
  return vec3(mat2(cos(th), sin(th), -sin(th), cos(th)) * l, S.z);
}
`;

const SIM_FS = /* glsl */ `
in vec2 vUv;
layout(location = 0) out vec4 outP;
layout(location = 1) out vec4 outV;
${UBLOCK}${HASH}${GALAXY}
uniform sampler2D posT;
uniform sampler2D velT;
uniform sampler2D seedT;
mat3 inc() { return mat3(u.inc0.xyz, u.inc1.xyz, u.inc2.xyz); }
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 S = texelFetch(seedT, c, 0);
  vec4 A = texelFetch(posT, c, 0), B = texelFetch(velT, c, 0);
  float kind = floor(S.w);
  bool two = kind >= 8.0;
  float k = mod(kind, 8.0);
  float tau = two ? u.tau.y : u.tau.x, m = two ? u.c2.w : u.c1.w;
  vec4 morph = two ? u.morph2 : u.morph1;
  // the density rings of the kicks push the stars together at their crest
  float push = 0.0;
  if (!two) for (int i = 0; i < ${RINGS}; i++) {
    vec4 R = u.rings[i];
    if (R.z < 0.002) continue;
    float x = (S.x - R.x) / R.y;
    push -= R.z * 0.12 * x * exp(-x * x);
  }
  float e = 0.02;
  vec3 h = localAt(S, k, tau, morph, max(m, 0.05), push);
  vec3 hv = (localAt(S, k, tau + e, morph, max(m, 0.05), 0.0) - localAt(S, k, tau, morph, max(m, 0.05), 0.0)) / e;
  if (two) { h = inc() * h + u.c2.xyz; hv = inc() * hv + u.v2.xyz; }
  else { h += u.c1.xyz; hv += u.v1.xyz; }
  vec3 p = A.xyz, v = B.xyz;
  if (!two && u.tau.z > 0.5 && u.tau.z < 1.5) {
    // the beginning: a ball of particles, as in the old Cosmic Particles
    vec3 r = rand3(uvec3(uvec2(c), 911u));
    float rad = 0.35 + 0.9 * pow(r.x, 0.5);
    float ct = r.y * 2.0 - 1.0, st = sqrt(1.0 - ct * ct), ph = 6.2832 * r.z;
    p = u.c1.xyz + vec3(st * cos(ph), st * sin(ph), ct) * rad;
    v = vec3(0.0);
  }
  if (u.tau.z > 1.5) { p = h; v = hv; }
  float free = two ? u.v2.w : u.v1.w;
  float pull = two ? u.sim.z : u.sim.y;
  if (free < 0.5) { p = h; v = hv; }
  else {
    vec3 a = accel(p - u.c1.xyz, u.c1.w) + accel(p - u.c2.xyz, u.c2.w);
    v += a * u.sim.x * u.sim.w;
    float sp = length(v);
    v *= min(1.0, 6.0 / max(sp, 1e-4));
    p += v * u.sim.x;
    if (pull > 0.0) { p = mix(p, h, pull); v = mix(v, hv, pull); }
  }
  outP = vec4(p, 1.0);
  outV = vec4(v, 0.0);
}
`;

/** Shared by every particle that is drawn: where it is on screen. */
const PROJECT = /* glsl */ `
bool project(vec3 p, float pxPerUnitScale, out vec2 ndc, out float pxs, out float z) {
  vec3 rel = p - u.camP.xyz;
  z = dot(rel, u.camF.xyz);
  ndc = vec2(dot(rel, u.camR.xyz) / u.res.z, dot(rel, u.camU.xyz)) * u.camP.w / max(z, 0.01);
  pxs = u.camP.w * u.res.y * 0.5 / max(z, 0.01) * pxPerUnitScale;
  return z > 0.05 && abs(ndc.x) < 1.08 && abs(ndc.y) < 1.08;
}
float ringAt(float r, out float trough) {
  float b = 0.0;
  trough = 0.0;
  for (int i = 0; i < ${RINGS}; i++) {
    vec4 R = u.rings[i];
    if (R.z < 0.002) continue;
    float x = (r - R.x) / R.y;
    b += R.z * exp(-x * x);
    float y = x + 2.2;
    trough += R.z * exp(-y * y * 0.5);
  }
  return b;
}
float specAt(float r) {
  float f = clamp(r / 1.15, 0.0, 1.0) * ${SPEC - 1}.0;
  int i = int(f);
  int j = min(i + 1, ${SPEC - 1});
  return mix(u.spec[i / 4][i % 4], u.spec[j / 4][j % 4], fract(f));
}
/** Optical depth of the host's dust at a screen point, and whether p lies behind the disk. */
float extinction(sampler2D dustT, vec3 p, vec2 ndc) {
  float tauD = textureLod(dustT, vec2(0.5 + 0.5 * ndc.x, 0.5 - 0.5 * ndc.y), 0.0).r;
  float side = (p.z - u.c1.z) * (u.camP.z - u.c1.z);
  return exp(-tauD * (side < 0.0 ? 1.0 : 0.4));
}
`;

/** Approximate colour of a black body (Kelvin), linear. */
const BLACKBODY = /* glsl */ `
vec3 blackbody(float T) {
  float t = T / 100.0;
  vec3 c;
  c.r = t <= 66.0 ? 1.0 : clamp(1.292936 * pow(t - 60.0, -0.1332047), 0.0, 1.0);
  c.g = t <= 66.0 ? clamp(0.3900816 * log(t) - 0.6318414, 0.0, 1.0) : clamp(1.1298909 * pow(t - 60.0, -0.0755148), 0.0, 1.0);
  c.b = t >= 66.0 ? 1.0 : t <= 19.0 ? 0.0 : clamp(0.5432068 * log(t - 10.0) - 1.1962541, 0.0, 1.0);
  return pow(c, vec3(2.2));
}
`;

const STAR_VS = UBLOCK + HASH + GALAXY + PROJECT + BLACKBODY + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D seedT;
uniform sampler2D dustT;
uniform vec2 uPass; // 0: resolved stars, full size; 1: the unresolved glow of the rest, 1/2 size
flat out vec3 vCol;
flat out float vR;
void main() {
  int id = gl_VertexID;
  ivec2 c = ivec2(id % ${SIDE}, id / ${SIDE});
  vec3 p = texelFetch(posT, c, 0).xyz;
  vec4 S = texelFetch(seedT, c, 0);
  float kind = floor(S.w);
  bool two = kind >= 8.0;
  float k = mod(kind, 8.0);
  vec2 ndc; float pxs, z;
  bool on = project(p, 1.0 / uPass.y, ndc, pxs, z) && (!two || u.tau.w > 0.01);
  if (!on) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; return; }
  vec3 h = rand3(uvec3(uint(id), 17u, 3u));
  float T, L;
  float r = length((p - (two ? u.c2.xyz : u.c1.xyz)).xy);
  float ph = armPhase(S, k, two ? u.tau.y : u.tau.x, two ? u.morph2 : u.morph1, two ? u.c2.w : u.c1.w);
  float arm = pow(abs(cos(ph - offsetOf(k))), 4.0);
  if (k < 0.5) {         // old disk: K and G dwarfs, a few red giants
    T = mix(3300.0, 6200.0, pow(h.x, 1.4));
    L = 0.5 + 0.9 * h.y;
    if (h.z > 0.988) { T = 3500.0; L = 9.0 + 20.0 * h.y; }
  } else if (k < 1.5) {  // young: blue, short-lived, bright in the arms
    T = mix(7500.0, 32000.0, pow(h.x, 2.5));
    L = (0.5 + 30.0 * pow(h.y, 14.0)) * (0.12 + 1.2 * arm);
  } else {               // bulge: old and yellow, dense
    T = mix(3800.0, 5600.0, h.x);
    L = 0.42 + 0.5 * h.y;
    if (h.z > 0.993) L = 8.0;
  }
  bool sharp = L > 2.5 || (k > 0.5 && k < 1.5 ? h.z < 0.5 : h.z < 0.02);
  if (sharp != (uPass.x < 0.5)) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; return; }
  vec3 col = blackbody(T);
  col = mix(vec3(dot(col, vec3(0.3, 0.6, 0.1))), col, u.lookA.w) * u.lookA.rgb;
  float tr = 0.0;
  // on the density wave a ring runs by home radius; in free flight by where the star really is
  float ring = two ? 0.0 : ringAt(u.v1.w > 0.5 ? r : S.x, tr);
  float young = k > 0.5 && k < 1.5 ? 1.0 : 0.0;
  L *= 1.0 + ring * (1.5 + 2.5 * young) - tr * 0.4;
  col = mix(col, vec3(0.55, 0.75, 1.0), min(0.7, ring * 0.6));
  if (!two) L *= 0.65 + 0.7 * specAt(r);
  if (k > 1.5 || r < 0.3) L *= 1.0 + 0.6 * u.mus.w + 3.0 * u.mus.x * exp(-r / 0.18);
  // hats: single young stars blink on
  if (young > 0.5 && rand3(uvec3(uint(id), uint(u.mus2.y), 5u)).x < 0.012) L *= 1.0 + 14.0 * u.mus.y;
  if (two) L *= u.tau.w;
  L *= extinction(dustT, p, ndc);
  // a point source: its flux spread over a small round footprint (constant surface brightness when zoomed)
  float flux = L * u.camR.w * pxs * pxs / (u.res.y * u.res.y);
  // resolved stars in a close-up: brighter, but not every one a blinding point
  if (uPass.x < 0.5) flux /= 1.0 + 0.6 * max(0.0, pxs / u.res.y - 0.6);
  // the unresolved glow keeps about one star per pixel, however close the telescope looks
  float R = uPass.x > 0.5 ? clamp(0.0062 * pxs, 1.8, 9.0) : u.camU.w * (1.0 + 0.25 * min(3.0, sqrt(flux * 4.0)));
  vR = R;
  vCol = col * flux / (R * R);
  gl_Position = vec4(ndc.x, ndc.y * FLIP_Y, 0.0, 1.0);
  gl_PointSize = 2.0 * R * 1.7 + 1.0;
}
`;
const STAR_FS = /* glsl */ `
flat in vec3 vCol;
flat in float vR;
out vec4 fragColor;
void main() {
  vec2 q = (gl_PointCoord * 2.0 - 1.0) * (vR * 1.7 + 0.5);
  float a = exp(-2.0 * dot(q, q) / (vR * vR)) * 0.64;
  if (a < 0.002) discard;
  fragColor = vec4(vCol * a, 1.0);
}
`;

/**
 * Gas and dust as soft sprites: uMode 0 is the dust's optical depth (1/4 size), 1 the glow of the
 * gas, 2 the warm glow of the dust in the infrared look (both 1/2 size).
 */
const CLOUD_VS = UBLOCK + HASH + GALAXY + PROJECT + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D seedT;
uniform sampler2D dustT;
uniform vec2 uMode; // mode, size of a pixel in full-size pixels
flat out vec3 vCol;
flat out float vR;
void main() {
  int id = gl_VertexID;
  ivec2 c = ivec2(id % ${SIDE}, id / ${SIDE});
  vec3 p = texelFetch(posT, c, 0).xyz;
  vec4 S = texelFetch(seedT, c, 0);
  float kind = floor(S.w);
  bool two = kind >= 8.0;
  float k = mod(kind, 8.0);
  vec2 ndc; float pxs, z;
  bool on = project(p, 1.0 / uMode.y, ndc, pxs, z) && (!two || u.tau.w > 0.01);
  if (!on) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; return; }
  vec3 h = rand3(uvec3(uint(id), 29u, 7u));
  float ph = armPhase(S, k, two ? u.tau.y : u.tau.x, two ? u.morph2 : u.morph1, two ? u.c2.w : u.c1.w);
  float arm = pow(abs(cos(ph - offsetOf(k))), 3.0);
  float size = k > 4.5 ? 0.03 + 0.03 * h.x : k > 3.5 ? 0.0045 + 0.006 * h.x : 0.035 + 0.045 * h.x;
  float Rt = size * pxs;
  float R = clamp(Rt, 1.0, 48.0);
  float cover = (Rt * Rt) / (R * R);
  float tr = 0.0;
  float ring = two ? 0.0 : ringAt(u.v1.w > 0.5 ? length((p - u.c1.xyz).xy) : S.x, tr);
  vec3 col;
  if (uMode.x < 0.5) {
    col = vec3(0.075 * u.lookD.w * (0.6 + 0.8 * h.y) * (0.35 + 0.9 * arm) * (two ? u.tau.w : 1.0) * (1.0 - 0.5 * min(1.0, tr)));
  } else if (uMode.x < 1.5) {
    float knot = k > 3.5 ? 1.0 : 0.0;
    vec3 a = u.lookB.rgb, b = u.lookC.rgb;
    float mixG = clamp(u.mus2.z + (h.z - 0.5) * 0.5 - knot * 0.25, 0.0, 1.0);
    col = mix(a, b, mixG);
    col = mix(col, vec3(0.45, 0.7, 1.0), min(0.8, ring) * (1.0 - knot)); // hot, blue-white shocked gas
    float e = knot > 0.5 ? (0.04 + 1.8 * arm) * (0.6 + 1.3 * u.mus2.x) : 0.07 * (0.3 + arm);
    e *= 1.0 + ring * (1.0 + 2.5 * knot) - 0.6 * min(1.0, tr);
    // the crest shocks the gas: a ring of light runs out through the disk (the Cartwheel galaxy)
    e += ring * (2.0 + 2.0 * h.y) * (1.0 - knot) * exp(-S.x * 1.6);
    col *= max(0.0, e) * u.camF.w * (two ? u.tau.w : 1.0) * extinction(dustT, p, ndc);
    if (!two) col *= 0.7 + 0.6 * specAt(S.x);
  } else {
    col = u.lookD.rgb * u.camF.w * 0.3 * (0.4 + 0.8 * arm) * (1.0 + ring * 2.0) * (two ? u.tau.w : 1.0);
  }
  vR = R;
  vCol = col * cover;
  gl_Position = vec4(ndc.x, ndc.y * FLIP_Y, 0.0, 1.0);
  gl_PointSize = 2.0 * R + 1.0;
}
`;
const CLOUD_FS = /* glsl */ `
flat in vec3 vCol;
flat in float vR;
out vec4 fragColor;
void main() {
  vec2 q = (gl_PointCoord * 2.0 - 1.0) * (vR + 0.5) / vR;
  float a = exp(-3.0 * dot(q, q));
  if (a < 0.01) discard;
  fragColor = vec4(vCol * a, 1.0);
}
`;

/** The deep field: foreground stars of our own galaxy and faint galaxies far behind. */
const BG_VS = UBLOCK + HASH + /* glsl */ `
flat out vec4 vCol;   // colour, kind (0 star, 1 galaxy)
flat out vec4 vShape; // axis, ratio, radius
void main() {
  vec3 h = rand3(uvec3(uint(gl_VertexID), 3u, 41u)), g = rand3(uvec3(uint(gl_VertexID), 8u, 13u));
  float ct = h.x * 2.0 - 1.0, st = sqrt(1.0 - ct * ct), ph = 6.2832 * h.y;
  vec3 d = vec3(st * cos(ph), st * sin(ph), ct);
  float z = dot(d, u.camF.xyz);
  vec2 ndc = vec2(dot(d, u.camR.xyz) / u.res.z, dot(d, u.camU.xyz)) * u.camP.w / max(z, 1e-3);
  bool galaxy = gl_VertexID >= ${Math.round(BG_COUNT * 0.55)};
  if (z < 0.1 || abs(ndc.x) > 1.05 || abs(ndc.y) > 1.05) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; return; }
  float px = u.camU.w;
  if (galaxy) {
    float R = px * (1.4 + 3.2 * pow(g.x, 3.0)) * u.camP.w / 4.0;
    vec3 c = mix(vec3(1.0, 0.75, 0.5), vec3(0.6, 0.7, 1.0), g.y);
    c = mix(c, vec3(1.0, 0.35, 0.25), step(0.85, g.z)); // far away and red-shifted
    vCol = vec4(c * 0.03 * (0.4 + g.z) * u.lookA.rgb, 1.0);
    vShape = vec4(cos(g.z * 31.0), sin(g.z * 31.0), 0.25 + 0.75 * g.y, R);
    gl_PointSize = 2.0 * R + 2.0;
  } else {
    float L = 0.015 + 0.25 * pow(g.x, 18.0) * 40.0;
    vec3 c = mix(vec3(1.0, 0.8, 0.6), vec3(0.75, 0.85, 1.0), g.y);
    vCol = vec4(c * L, 0.0);
    vShape = vec4(1.0, 0.0, 1.0, px);
    gl_PointSize = 2.0 * px * 1.7 + 1.0;
  }
  gl_Position = vec4(ndc.x, ndc.y * FLIP_Y, 0.0, 1.0);
}
`;
const BG_FS = /* glsl */ `
flat in vec4 vCol;
flat in vec4 vShape;
out vec4 fragColor;
void main() {
  vec2 q = (gl_PointCoord * 2.0 - 1.0) * (vShape.w * (vCol.a > 0.5 ? 1.0 : 1.7) + 1.0);
  vec2 e = vec2(dot(q, vShape.xy), dot(q, vec2(-vShape.y, vShape.x)) / vShape.z);
  float d2 = dot(e, e) / (vShape.w * vShape.w);
  float a = vCol.a > 0.5 ? exp(-3.0 * d2) + 2.5 * exp(-30.0 * d2) : exp(-2.0 * d2) * 0.64;
  fragColor = vec4(vCol.rgb * a, 1.0);
}
`;

/** Nuclei and supernovae: quads, added to the scene. */
const FLARE_VS = UBLOCK + HASH + /* glsl */ `
uniform sampler2D posT;
out vec2 vQ;
flat out vec4 vA; // colour, kind (0 nucleus, 1 supernova)
flat out vec4 vB; // core intensity, shell radius (in quad units), shell strength, age
void main() {
  int inst = gl_VertexID / 6, corner = gl_VertexID % 6;
  vec2 q = vec2(corner == 1 || corner == 2 || corner == 4 ? 1.0 : -1.0, corner == 2 || corner == 4 || corner == 5 ? 1.0 : -1.0);
  vec3 p; float size, inten;
  vec3 col;
  vB = vec4(0.0);
  if (inst < 2) {
    p = inst == 0 ? u.c1.xyz : u.c2.xyz;
    float show = inst == 0 ? 1.0 : u.tau.w * step(0.01, u.c2.w);
    size = 0.05;
    inten = show * (1.0 + 7.0 * u.mus.x + 0.8 * u.mus.w) * (inst == 0 ? 1.0 : 0.6);
    col = vec3(1.0, 0.85, 0.65);
    vA = vec4(col, 0.0);
    vB = vec4(inten, 0.0, 0.0, 0.0);
  } else {
    vec4 n = u.novae[inst - 2];
    int id = int(n.x);
    p = texelFetch(posT, ivec2(id % ${SIDE}, id / ${SIDE}), 0).xyz;
    float age = n.y;
    size = 0.03 + 0.09 * sqrt(age);
    inten = n.z * exp(-age / 0.35) * step(0.001, n.z);
    vA = vec4(mix(vec3(0.75, 0.85, 1.0), vec3(1.0, 0.7, 0.55), min(1.0, age * 1.5)), 1.0);
    vB = vec4(inten, 0.7, n.z * exp(-age / 0.6) * smoothstep(0.0, 0.08, age), age);
  }
  vec3 rel = p - u.camP.xyz;
  float z = dot(rel, u.camF.xyz);
  if (z < 0.05 || vB.x + vB.z < 0.002) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); return; }
  vec2 ndc = vec2(dot(rel, u.camR.xyz) / u.res.z, dot(rel, u.camU.xyz)) * u.camP.w / z;
  float pxs = u.camP.w * u.res.y * 0.5 / z;
  float px = max(size * pxs, 6.0 * u.camU.w);
  vQ = q * px;
  vB.y *= px;
  vec2 o = q * px / (u.res.y * 0.5) * vec2(1.0 / u.res.z, 1.0);
  gl_Position = vec4(ndc.x + o.x, (ndc.y + o.y) * FLIP_Y, 0.0, 1.0);
}
`;
const FLARE_FS = /* glsl */ `
in vec2 vQ;
flat in vec4 vA;
flat in vec4 vB;
out vec4 fragColor;
void main() {
  float d = length(vQ);
  vec3 c;
  if (vA.w < 0.5) {
    c = vA.rgb * vB.x * (exp(-d * d / 4.0) * 3.0 + exp(-d * 0.35) * 0.25);
  } else {
    float shell = vB.z * exp(-pow((d - vB.y) / max(2.5, vB.y * 0.3), 2.0)) * 0.12 * (0.6 + 0.4 * sin(atan(vQ.y, vQ.x) * 5.0 + vB.w * 3.0));
    c = vA.rgb * (vB.x * 40.0 * exp(-d * d / 3.0) + vB.x * 0.6 * exp(-d * 0.25)) + vec3(1.0, 0.35, 0.45) * shell;
  }
  fragColor = vec4(c, 1.0);
}
`;

/** Adds a smaller target (the nebulae) to the scene. */
const ADD_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() { fragColor = vec4(textureLod(src, vUv, 0.0).rgb, 1.0); }
`;

const DOWN_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uThreshold;
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv, 0.0).rgb * 4.0;
  c += textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(src, vUv + px * vec2(1.0, -1.0), 0.0).rgb;
  c += textureLod(src, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(src, vUv + px, 0.0).rgb;
  c /= 8.0;
  float y = max(c.r, max(c.g, c.b));
  fragColor = vec4(c * max(0.0, y - uThreshold) / max(y, 1e-3), 1.0);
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
/** The telescope's six diffraction spikes: three streaks through the brightest points. */
const SPIKE_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uThreshold;
vec3 bright(vec2 uv) {
  vec3 c = textureLod(src, uv, 0.0).rgb;
  float y = max(c.r, max(c.g, c.b));
  return c * max(0.0, y - uThreshold) / max(y, 1e-3);
}
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 s = vec3(0.0);
  for (int k = 0; k < 3; k++) {
    float a = 1.5708 + float(k) * 1.0472;
    vec2 d = vec2(cos(a), sin(a)) * px * 1.6;
    for (int i = 1; i <= 16; i++) {
      float w = exp(-float(i) / 4.5);
      s += (bright(vUv + d * float(i)) + bright(vUv - d * float(i))) * w;
    }
  }
  fragColor = vec4(s * 0.11, 1.0);
}
`;

const FINAL_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;
uniform sampler2D spikeT;
uniform sampler2D noiseT;
vec3 film(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), 1.0);
  // a little lateral colour towards the corners, as in a real lens
  vec2 ca = (vUv - 0.5) * 0.0016;
  vec3 c = vec3(textureLod(sceneT, vUv + ca, 0.0).r, textureLod(sceneT, vUv, 0.0).g, textureLod(sceneT, vUv - ca, 0.0).b);
  c += textureLod(bloomT, vUv, 0.0).rgb * u.lookC.w + textureLod(spikeT, vUv, 0.0).rgb * u.misc.w;
  vec2 hue = u.misc.xy;
  c = max(c * hue.x + cross(vec3(0.57735), c) * hue.y + vec3(dot(c, vec3(1.0 / 3.0))) * (1.0 - hue.x), 0.0);
  c *= u.lookB.w * (1.0 - 0.45 * smoothstep(0.15, 1.0, dot(q, q)));
  c = pow(film(c), vec3(1.0 / 2.2));
  float n = textureLod(noiseT, vUv * u.res.xy / 256.0 + fract(u.res.w * vec2(0.754877, 0.569840)), 0.0).r - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.misc.z * (0.5 + 1.5 * y * (1.0 - y));
  fragColor = vec4(c, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------

type V3 = [number, number, number];
const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);

/** A small seeded random generator (mulberry32), so `?seed=` gives the same galaxy. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The static part of every particle: radius, phase, height (or orbit tilt), kind + id. */
function buildSeeds(seed: number): Float32Array {
  const R = rng(seed * 7919 + 13);
  const out = new Float32Array(TOTAL * 4);
  const gauss = () => Math.sqrt(-2 * Math.log(R() + 1e-9)) * Math.cos(TAU * R());
  const expDisk = (h: number, max: number, min = 0) => {
    for (;;) {
      const r = -h * Math.log((R() + 1e-9) * (R() + 1e-9));
      if (r < max && r > min) return r;
    }
  };
  let i = 0;
  const put = (r: number, ph: number, z: number, kind: number, f = R()) => {
    out[i * 4] = r; out[i * 4 + 1] = ph; out[i * 4 + 2] = z; out[i * 4 + 3] = kind + clamp(f, 0, 0.999);
    i++;
  };
  const armPh = () => (R() < 0.5 ? 0 : Math.PI) + gauss() * 0.3;
  // star-forming regions: young clusters and the HII gas around them share these places
  const centres = (n: number, s: number) => Array.from({ length: n }, () => [(0.2 + 0.9 * Math.sqrt(R())) * s, armPh()] as const);
  const knots = [centres(420, 1), centres(140, 0.72)];
  const galaxy = (two: boolean, nStar: number) => {
    const s = two ? 0.72 : 1, add = two ? 8 : 0, kc = knots[two ? 1 : 0];
    const nBulge = Math.round(nStar * 0.17), nYoung = Math.round(nStar * 0.2), nOld = nStar - nBulge - nYoung;
    for (let k = 0; k < nOld; k++) {
      const r = expDisk(0.27, 1.35, 0.03) * s;
      put(r, R() * TAU, gauss() * 0.022 * (1 + r) * s, K_OLD + add);
    }
    for (let k = 0; k < nYoung; k++) {
      if (R() < 0.6) { // in an OB association
        const [r0, ph0] = kc[Math.floor(R() * kc.length)];
        put(r0, ph0 + (gauss() * 0.022) / r0, gauss() * 0.006 * s, K_YOUNG + add, 0.5 + gauss() * 0.3 * s);
      } else put(expDisk(0.33, 1.2, 0.12) * s, R() * TAU, gauss() * 0.008 * s, K_YOUNG + add);
    }
    for (let k = 0; k < nBulge; k++) {
      // a Hernquist profile, cut where it meets the disk
      const u = Math.sqrt(R() * 0.74);
      const r = ((0.075 * u) / (1 - u)) * s;
      put(r, R() * TAU, Math.acos(2 * R() - 1), K_BULGE + add);
    }
  };
  const gas = (two: boolean, n: number) => {
    const s = two ? 0.72 : 1, add = two ? 8 : 0, kc = knots[two ? 1 : 0];
    const nKnot = Math.round(n * 0.4);
    // HII regions: tight knots of gas around the young clusters, born on the arms
    for (let k = 0; k < nKnot;) {
      const [r0, ph0] = kc[Math.floor(R() * kc.length)], m = 6 + Math.floor(R() * 26);
      for (let j = 0; j < m && k < nKnot; j++, k++) put(r0, ph0 + (gauss() * 0.014) / r0, gauss() * 0.004, K_KNOT + add, 0.5 + gauss() * 0.22 * s);
    }
    for (let k = nKnot; k < n; k++) put(expDisk(0.4, 1.25, 0.15) * s, R() * TAU, gauss() * 0.01 * s, K_GAS + add);
  };
  const dust = (two: boolean, n: number) => {
    const s = two ? 0.72 : 1, add = two ? 8 : 0;
    for (let k = 0; k < n; k++) put(expDisk(0.38, 1.15, 0.1) * s, R() * TAU, gauss() * 0.006 * s, K_DUST + add);
  };
  galaxy(false, N_STAR1);
  galaxy(true, N_STAR2);
  gas(false, N_GAS1);
  gas(true, N_GAS2);
  dust(false, N_DUST1);
  dust(true, N_DUST2);
  return out;
}

function stateTexture(gl: GL, full: boolean, data: Float32Array | null): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, full ? gl.RGBA32F : gl.RGBA16F, SIDE, SIDE);
  if (data) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SIDE, SIDE, gl.RGBA, gl.FLOAT, data);
  setSampling(gl, 'nearest');
  return t;
}

/** Position and velocity of every particle, written together. */
interface State { fbo: WebGLFramebuffer; pos: WebGLTexture; vel: WebGLTexture }

function createState(gl: GL, full: boolean): State {
  const pos = stateTexture(gl, full, null), vel = stateTexture(gl, full, null), fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pos, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, vel, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, pos, vel };
}

/** HDR colour without alpha (many additive layers: mostly memory traffic). */
function createHdr(gl: GL, w: number, h: number): Target {
  if (!gl.getExtension('EXT_color_buffer_float')) return createTarget(gl, w, h, 'rgba16f');
  const tex = gl.createTexture()!, fbo = gl.createFramebuffer()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R11F_G11F_B10F, w, h);
  setSampling(gl, 'linear');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, w, h };
}

function noiseTexture(gl: GL): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, 256, 256);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 256, gl.RED, gl.UNSIGNED_BYTE, Uint8Array.from({ length: 65536 }, () => Math.random() * 256));
  setSampling(gl, 'nearest');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return tex;
}

// ---------------------------------------------------------------------------------------------
// Galaxies, looks and shots

interface Morph { twist: number; ecc: number; bar: number; pattern: number }
function randomMorph(R: () => number): Morph {
  const barred = R() < 0.45;
  return {
    twist: 1 / Math.tan(((barred ? 21 : 17) + R() * 12) * Math.PI / 180),
    ecc: 0.18 + R() * 0.12,
    bar: barred ? 0.2 + R() * 0.1 : 0.07,
    pattern: 0.35 + R() * 0.25,
  };
}

type LookName = 'true' | 'hubble' | 'infrared';
interface Look {
  name: LookName;
  tint: V3; sat: number;
  gasA: V3; gasB: V3;
  dustGlow: V3; dustAbs: number;
  exposure: number;
}
const LOOKS: Look[] = [
  { name: 'true', tint: [1, 1, 1], sat: 1.0, gasA: [1.0, 0.16, 0.3], gasB: [0.12, 0.75, 0.8], dustGlow: [0, 0, 0], dustAbs: 0.55, exposure: 1 },
  { name: 'hubble', tint: [0.9, 0.95, 1.15], sat: 0.9, gasA: [1.0, 0.62, 0.12], gasB: [0.1, 0.55, 1.0], dustGlow: [0, 0, 0], dustAbs: 0.5, exposure: 1.05 },
  { name: 'infrared', tint: [1.1, 0.75, 0.6], sat: 0.6, gasA: [0.9, 0.3, 0.6], gasB: [0.5, 0.4, 0.9], dustGlow: [0.5, 0.16, 0.03], dustAbs: 0.12, exposure: 0.95 },
];

type ShotName = 'tilt' | 'face' | 'edge' | 'core' | 'arm' | 'wide' | 'tail';
interface Shot {
  name: ShotName;
  /** Elevation above the disk (degrees), how much the frame shows (1: the disk just fits), lens. */
  el: number;
  fit: number;
  focal: number;
  beats: number;
  weight: number;
  close?: boolean;
}
const SHOTS: Shot[] = [
  { name: 'tilt', el: 34, fit: 1.4, focal: 8, beats: 16, weight: 3 },
  { name: 'face', el: 80, fit: 1.15, focal: 9, beats: 16, weight: 2.5 },
  { name: 'edge', el: 4, fit: 1.15, focal: 9, beats: 16, weight: 1.4 },
  { name: 'core', el: 52, fit: 0.36, focal: 10, beats: 8, weight: 1.3, close: true },
  { name: 'arm', el: 40, fit: 0.42, focal: 9, beats: 8, weight: 1.3, close: true },
  { name: 'wide', el: 58, fit: 0.78, focal: 6, beats: 16, weight: 0.6 },
  { name: 'tail', el: 13, fit: 0.8, focal: 6, beats: 16, weight: 0.8 },
];

type Scene = 'birth' | 'disk' | 'encounter' | 'settle';

/** The cores' gravity on each other (the same potential the stars feel). */
function coreAccel(d: V3, m: number): V3 {
  const r2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const k = m * (1 / (r2 + RCH * RCH) + MB / Math.pow(r2 + AB * AB, 1.5));
  return [-d[0] * k, -d[1] * k, -d[2] * k];
}

// ---------------------------------------------------------------------------------------------

const CosmicParticles: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'cosmicparticles', {
    sim: { fs: SIM_FS, textures: ['posT', 'velT', 'seedT'] },
    star: { vs: STAR_VS, fs: STAR_FS, textures: ['posT', 'seedT', 'dustT'] },
    cloud: { vs: CLOUD_VS, fs: CLOUD_FS, textures: ['posT', 'seedT', 'dustT'] },
    bg: { vs: BG_VS, fs: BG_FS },
    flare: { vs: FLARE_VS, fs: FLARE_FS, textures: ['posT'] },
    add: { fs: ADD_FS, textures: ['src'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    spike: { fs: SPIKE_FS, textures: ['src'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT', 'spikeT', 'noiseT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  const params = new URLSearchParams(window.location.search);
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    shotBeats = 0;
    if (i >= 0 && i !== shotIdx) setShot(i);
  });
  const lockedLook = LOOKS.findIndex(l => l.name === params.get('look'));
  const askedScene = params.get('scene') as Scene | null;
  const seedParam = params.has('seed') ? Math.floor(Number(params.get('seed')) || 0) : -1;
  const R = rng(seedParam >= 0 ? seedParam : Math.floor(Math.random() * 1e9));

  const full = !!gl.getExtension('EXT_color_buffer_float');
  const seedT = stateTexture(gl, true, buildSeeds(seedParam >= 0 ? seedParam : Math.floor(R() * 1e6)));
  const states = [createState(gl, full), createState(gl, full)];
  let now = 0;
  const noiseT = noiseTexture(gl);

  let W = 2, H = 2, fullW = 2, fullH = 2, aspect = 1;
  let targets: Target[] = [];
  let sceneT: Target | null = null, nebT: Target | null = null, dustT: Target | null = null, spikeT: Target | null = null;
  let downs: Target[] = [], ups: Target[] = [];
  let quality = 0, slowT = 0, slowN = 0, before = 0, inVain = 0, settled = false;

  function buildTargets() {
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    W = Math.max(2, Math.round(fullW * QUALITY[quality][0]));
    H = Math.max(2, Math.round(fullH * QUALITY[quality][0]));
    const tex = (k: number) => {
      const t = createHdr(gl, Math.ceil(W / k), Math.ceil(H / k));
      targets.push(t);
      return t;
    };
    sceneT = tex(1);
    nebT = tex(2);
    dustT = createTarget(gl, Math.ceil(W / 4), Math.ceil(H / 4), 'r16f');
    targets.push(dustT);
    downs = [2, 4, 8, 16, 32].map(tex);
    ups = [2, 4, 8, 16].map(tex);
    spikeT = tex(4);
  }

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    const s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH)));
    fullW = canvas.width = Math.max(2, Math.round(cssW * s));
    fullH = canvas.height = Math.max(2, Math.round(cssH * s));
    aspect = fullW / fullH;
    buildTargets();
  }

  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < 120) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (before) inVain = ms > before * 0.97 ? inVain + 1 : 0;
    before = 0;
    if (inVain >= 2) { quality = Math.max(0, quality - 2); settled = true; buildTargets(); return; }
    if (ms < 17.6 || quality === QUALITY.length - 1) return;
    before = ms;
    quality++;
    buildTargets();
  }

  // --- animation state -------------------------------------------------------------------------
  let morph1 = randomMorph(R), morph2 = randomMorph(R);
  let tau1 = 30 + R() * 50, tau2 = R() * 50;
  let scene: Scene = askedScene === 'disk' || askedScene === 'encounter' ? 'disk' : 'birth';
  let sceneTime = 0, init = scene === 'birth' ? 1 : 0, bind1 = scene === 'birth' ? 0 : 1, vis2 = 0;
  let free1 = scene === 'birth', free2 = false, gravity = scene === 'birth' ? 0 : 1;
  const c1: V3 = [0, 0, 0], v1: V3 = [0, 0, 0], c2: V3 = [0, 0, 0], v2: V3 = [0, 0, 0];
  let m2 = 0;
  let inc = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let lookIdx = lockedLook >= 0 ? lockedLook : 0, lookMix = 1, prevLook = lookIdx, lookBeats = 0;
  let shotIdx = Math.max(0, views.index), shotBeats = 0, shotTime = 0, az = R() * TAU, drift = 1, armAim = 0;
  let energy = 0, level = 0, pulse = 0, hat = 0, bass = 0, mids = 0, hatSeed = 0, quiet = 0, twistBass = 0;
  let gasMix = 0.3, gasTarget = 0.3, centroid = 0.5;
  let eFast = -1, eSlow = 0, eWarm = 0, dropArmed = true, sinceDrop = 99, dropDue = 0;
  let frameNo = 0, shake = 0, flash = 0, ringSpeed = 1, span = 1.15;
  const rings = Array.from({ length: RINGS }, () => ({ age: 9, s: 0 }));
  let ringAt = 0;
  const novae = Array.from({ length: NOVAE }, () => ({ id: 0, age: 9, s: 0 }));
  let novaAt = 0;
  const spec = new Float32Array(SPEC);
  if (askedScene === 'encounter') startEncounter();
  setShot(shotIdx);

  function setShot(i: number) {
    shotIdx = i;
    shotBeats = shotTime = 0;
    drift = R() < 0.5 ? -1 : 1;
    az += 0.6 + R() * 2.2;
    armAim = R() * TAU;
  }

  function cut(wide = false) {
    if (views.held) return;
    const enc = scene === 'encounter';
    const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== shotIdx && !(wide && s.close)
      && (enc || s.name !== 'wide'));
    let r = R() * pool.reduce((a, x) => a + x.s.weight * (enc && (x.s.name === 'wide' || x.s.name === 'tail') ? 4 : 1), 0);
    const pick = pool.find(x => (r -= x.s.weight * (enc && (x.s.name === 'wide' || x.s.name === 'tail') ? 4 : 1)) <= 0) ?? pool[0];
    setShot(pick.i);
  }

  /** The second galaxy falls in: from now on gravity moves the stars. */
  function startEncounter() {
    scene = 'encounter';
    sceneTime = 0;
    morph2 = randomMorph(R);
    tau2 = R() * 50;
    m2 = 0.55;
    // a prograde passage, a little out of the plane
    const side = R() < 0.5 ? 1 : -1;
    const a0 = R() * TAU;
    const rot = (x: number, y: number): [number, number] => [x * Math.cos(a0) - y * Math.sin(a0), x * Math.sin(a0) + y * Math.cos(a0)];
    const [px, py] = rot(2.7, -1.0), [vx, vy] = rot(-0.9, 0.78 + R() * 0.15);
    const rel: V3 = [px, py, 0.8 * side], vrel: V3 = [vx, vy, -0.25 * side];
    const M = 1 + m2;
    for (let i = 0; i < 3; i++) {
      c2[i] = c1[i] + rel[i];
      v2[i] = vrel[i] / M; v1[i] = (-vrel[i] * m2) / M;
    }
    // the visitor's disk is tilted against ours
    const ti = (25 + R() * 45) * Math.PI / 180, tn = R() * TAU;
    const ci = Math.cos(ti), si = Math.sin(ti), cn = Math.cos(tn), sn = Math.sin(tn);
    // columns: rotation about the z axis by tn, then about x by ti
    inc = [cn, sn * ci, sn * si, -sn, cn * ci, cn * si, 0, -si, ci];
    init = 2;
    free1 = free2 = true;
    bind1 = 0;
    gravity = 1;
    vis2 = 0;
    if (!views.held) setShot(SHOTS.findIndex(s => s.name === 'wide'));
  }

  /** After the merger the remnant settles into a new galaxy. */
  function settle() {
    scene = 'settle';
    sceneTime = 0;
    morph1 = randomMorph(R);
    bind1 = 0.001;
  }

  /** A new shape for the galaxy without an encounter: the stars flow to their new orbits. */
  function reshape() {
    if (scene !== 'disk') return;
    morph1 = randomMorph(R);
    free1 = true;
    gravity = 1;
    scene = 'settle';
    sceneTime = 0;
    bind1 = 0.001;
  }

  function drop() {
    sinceDrop = 0;
    flash = 1;
    shake = 1;
    if (scene === 'disk' || scene === 'birth') startEncounter();
    else if (scene === 'encounter' && sceneTime > 25) settle();
  }

  function stepCores(dTau: number) {
    if (scene !== 'encounter') return;
    const n = Math.max(1, Math.ceil(dTau / 0.004));
    const h = dTau / n;
    for (let s = 0; s < n; s++) {
      const d: V3 = [c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]];
      const r = Math.hypot(d[0], d[1], d[2]);
      const a2 = coreAccel(d, 1), a1 = coreAccel([-d[0], -d[1], -d[2]], m2);
      const fr = 0.5 * Math.exp(-r / 0.6), M = 1 + m2;
      for (let i = 0; i < 3; i++) {
        const vr = v2[i] - v1[i];
        a2[i] -= (fr * vr) / M; a1[i] += (fr * vr * m2) / M;
        v2[i] += a2[i] * h; v1[i] += a1[i] * h;
        c2[i] += v2[i] * h; c1[i] += v1[i] * h;
      }
    }
  }

  // --- audio -----------------------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const rms = audio.silent ? 0 : audio.level.rms, loud = Math.min(1, rms * sens * 2.2);
    energy += (loud - energy) * (1 - tau(0.6));
    level += (loud - level) * (1 - tau(loud > level ? 0.04 : 0.16));
    const b = audio.silent ? 0 : clamp((audio.bands.sub * 0.6 + audio.bands.bass * 0.6) * sens);
    bass += (b - bass) * (1 - tau(0.3));
    const m = audio.silent ? 0 : clamp((audio.bands.lowMid * 0.4 + audio.bands.mid * 0.8 + audio.bands.highMid * 0.4) * sens);
    mids += (m - mids) * (1 - tau(0.25));
    hat = Math.min(1.2, audio.onsets.hat.envelope * sens);
    if (audio.onsets.hat.hit) hatSeed = (hatSeed + 1) % 4096;
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.12;
    quiet += ((calm ? 1 : 0) - quiet) * (1 - tau(1.2));

    // the spectrum by radius: low in the centre, high at the rim (log frequency)
    const s = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
    const perHz = s.length / (audio.sampleRate / 2);
    let cw = 0, cs = 0;
    for (let i = 0; i < SPEC; i++) {
      const f0 = 40 * Math.pow(250, i / SPEC), f1 = 40 * Math.pow(250, (i + 1) / SPEC);
      const a = Math.floor(f0 * perHz), z = Math.max(a + 1, Math.ceil(f1 * perHz));
      let sum = 0;
      for (let j = a; j < z; j++) sum += s[j] ?? 0;
      const v = audio.silent ? 0 : clamp((sum / (z - a) / 255) * sens * 1.15);
      spec[i] += (v - spec[i]) * (1 - tau(0.08));
      if (f0 > 200 && f0 < 4000) { cw += v * v * i; cs += v * v; }
    }
    // the melody (a hysteresis on the spectral centroid of the mids) colours the nebulae
    if (cs > 0.02) centroid += (cw / cs / SPEC - centroid) * (1 - tau(0.4));
    const want = clamp((centroid - 0.35) * 3.2);
    if (Math.abs(want - gasTarget) > 0.16) gasTarget = want;
    gasMix += (gasTarget - gasMix) * (1 - tau(1.4));

    // a drop: the level well above its own slow average
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const rise = eSlow > 0.01 && eWarm > 4 ? eFast / eSlow : 1;
    sinceDrop += dt;
    if (rise < 1.12) dropArmed = true;
    if (rise > 1.3 && dropArmed && energy > 0.26 && sinceDrop > 12) { dropArmed = false; dropDue = 2; }
    dropDue = Math.max(0, dropDue - dt);

    const strength = beatStrength(audio), p = Math.min(1, strength * sens);
    if (beatHit(audio) && !audio.silent) {
      pulse = Math.max(pulse, p);
      rings[ringAt] = { age: 0, s: 0.35 + 0.65 * p };
      ringAt = (ringAt + 1) % RINGS;
      if (strength >= STRONG_BEAT) {
        const one = audio.beat.barBeat === 0;
        shotBeats++; lookBeats++;
        shake = Math.max(shake, 0.2 * p);
        if (dropDue > 0) { dropDue = 0; drop(); }
        const due = (n: number, count: number) => count >= (one ? n : n + 3);
        if (due(SHOTS[shotIdx].beats * (scene === 'encounter' && shotIdx === 5 ? 2 : 1), shotBeats)) cut();
        if (due(32, lookBeats) && lockedLook < 0) {
          lookBeats = 0;
          prevLook = lookIdx;
          lookIdx = (lookIdx + 1 + Math.floor(R() * (LOOKS.length - 1))) % LOOKS.length;
          lookMix = 0;
        }
      }
    }
    if (audio.onsets.snare.hit && !calm && audio.onsets.snare.strength > 0.35) {
      // a supernova in an HII region on an arm
      const id = GAS0 + Math.floor(R() * N_GAS1 * 0.4);
      novae[novaAt] = { id, age: 0, s: Math.min(1.4, 0.5 + 0.7 * audio.onsets.snare.strength * sens) };
      novaAt = (novaAt + 1) % NOVAE;
    }
    if (calm && shotTime > 20 / Math.max(0.3, speed)) cut(true);

    pulse *= tau(audio.beat.period > 0 ? clamp(audio.beat.period * 0.3, 0.08, 0.16) : 0.16);
    shake *= tau(0.25);
    flash *= tau(0.5);
    ringSpeed = 1.15 / (2.2 * clamp(audio.beat.period || 0.5, 0.25, 1.2));
    for (const r of rings) r.age += dt * clamp(speed, 0.5, 1.5);
    for (const n of novae) n.age += dt;
    twistBass += (bass * 0.45 - twistBass) * (1 - tau(0.35));
    lookMix = Math.min(1, lookMix + dt / 2.5);
    shotTime += dt;
    sceneTime += dt;
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, dt: number, simDt: number, scale: number, hue: number) {
    const s = SHOTS[shotIdx];
    const e = smooth(Math.min(1, shotTime / 14));
    const sep = Math.hypot(c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]);
    const two = vis2 > 0.01 && m2 > 0;
    const com: V3 = two ? [(c1[0] + c2[0] * m2) / (1 + m2), (c1[1] + c2[1] * m2) / (1 + m2), (c1[2] + c2[2] * m2) / (1 + m2)] : [...c1];
    let target: V3 = s.name === 'arm'
      ? [c1[0] + 0.55 * Math.cos(armAim), c1[1] + 0.55 * Math.sin(armAim), c1[2]]
      : s.name === 'core' ? [...c1] : com;
    // the tails stay out there after the cores have merged: the frame shrinks only slowly
    span = Math.max(1.15 + (two ? 0.6 * sep : 0), span * Math.exp(-dt / (two ? 40 : 6)), 1.15);
    let elv = s.el + 3 * Math.sin(time * 0.07);
    if (s.name === 'edge') elv = s.el + 1.5 * Math.sin(time * 0.05);
    const el = elv * Math.PI / 180;
    const a = az + drift * 0.18 * shotTime * 0.1 * (s.close ? 1.5 : 1);
    // narrow screens roll the camera a quarter turn: the disk's long axis runs up the screen
    const portrait = aspect < 0.9;
    let halfW = span, halfH = span * Math.max(s.name === 'edge' ? 0.32 : 0.45, Math.sin(el));
    if (portrait) [halfW, halfH] = [halfH, halfW];
    const fit = (Math.max(halfH, halfW / aspect) * s.fit * (1 - 0.07 * e)) / clamp(scale, 0.5, 3);
    const dist = s.focal * fit;
    const jolt = shake * 0.004 * dist;
    target = [target[0] + jolt * Math.sin(time * 47), target[1] + jolt * Math.cos(time * 41), target[2]];
    const back: V3 = [Math.cos(el) * Math.sin(a), -Math.cos(el) * Math.cos(a), Math.sin(el)];
    let Rv: V3 = [Math.cos(a), Math.sin(a), 0];
    const F: V3 = [-back[0], -back[1], -back[2]];
    let Up: V3 = [Rv[1] * F[2] - Rv[2] * F[1], Rv[2] * F[0] - Rv[0] * F[2], Rv[0] * F[1] - Rv[1] * F[0]];
    if (portrait) { const r0 = Rv; Rv = Up; Up = [-r0[0], -r0[1], -r0[2]]; }
    const look = LOOKS[lookIdx], old = LOOKS[prevLook], lm = smooth(lookMix);
    const mixV = (x: V3, y: V3): V3 => [lerp(x[0], y[0], lm), lerp(x[1], y[1], lm), lerp(x[2], y[2], lm)];
    // the galaxy brightens with the music (and dims, but never goes dark, in a pause)
    const exposure = lerp(old.exposure, look.exposure, lm) * (1 - 0.25 * quiet) * (1 + 0.25 * flash) * (0.75 + 0.45 * Math.min(1, level * 1.4))
      * (1 + 0.7 * clamp(level / (energy + 0.02) - 1, -0.5, 0.8)); // quiet music breathes too

    U.set([W, H, aspect, frameNo], 0);
    U.set([target[0] + back[0] * dist, target[1] + back[1] * dist, target[2] + back[2] * dist, s.focal], 4);
    U.set([...Rv, 1.0], 8); // star flux
    U.set([...Up, Math.max(0.75, H / 1100)], 12);
    U.set([...F, 0.04], 16); // gas emission
    // pull towards the homes: slow at first, then firm
    const pull = (b: number) => 1 - Math.exp(-dt * (0.1 + 3.0 * b * b));
    U.set([simDt, free1 ? pull(bind1) * (scene === 'encounter' ? 0 : 1) : 0, free2 ? 0 : 0, gravity], 20);
    U.set([tau1, tau2, init, vis2], 24);
    U.set([morph1.twist + twistBass, morph1.ecc, morph1.bar, morph1.pattern], 28);
    U.set([morph2.twist, morph2.ecc, morph2.bar, morph2.pattern], 32);
    U.set([...c1, 1], 36);
    U.set([...v1, free1 ? 1 : 0], 40);
    U.set([...c2, two || init === 2 ? m2 : 0], 44);
    U.set([...v2, free2 ? 1 : 0], 48);
    U.set([inc[0], inc[1], inc[2], ringSpeed], 52);
    U.set([inc[3], inc[4], inc[5], 0], 56);
    U.set([inc[6], inc[7], inc[8], 0], 60);
    U.set([pulse, hat, level, bass], 64);
    U.set([mids, hatSeed, gasMix, quiet], 68);
    U.set([...mixV(old.tint, look.tint), lerp(old.sat, look.sat, lm)], 72);
    U.set([...mixV(old.gasA, look.gasA), exposure], 76);
    U.set([...mixV(old.gasB, look.gasB), 0.22], 80);
    U.set([...mixV(old.dustGlow, look.dustGlow), lerp(old.dustAbs, look.dustAbs, lm)], 84);
    const h = (hue / 360) * TAU;
    U.set([Math.cos(h), Math.sin(h), 0.04, QUALITY[quality][1] ? 0.7 : 0], 88);
    rings.forEach((r, i) => {
      const rad = r.age * ringSpeed;
      const live = r.s > 0 && rad < 1.4 ? r.s * Math.exp(-r.age / 0.7) * (1 - quiet * 0.35) : 0;
      U.set([rad, 0.05 + 0.06 * rad, live, 0], 92 + i * 4);
    });
    novae.forEach((n, i) => U.set([n.id, n.age, n.age < 2 ? n.s : 0, 0], 92 + RINGS * 4 + i * 4));
    U.set(spec, 92 + (RINGS + NOVAE) * 4);
  }

  // --- drawing ---------------------------------------------------------------------------------
  function points(t: Target, p: typeof prog.star, textures: WebGLTexture[], first: number, count: number, clear: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.viewport(0, 0, t.w, t.h);
    passes.use(p);
    textures.forEach((x, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, x); });
    if (clear) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    if (count <= 0) return;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.POINTS, first, count);
    gl.disable(gl.BLEND);
  }

  return app.instance({
    camera: views,
    resize: build,

    metadata: () => { if (scene === 'disk' && sceneTime > 40) reshape(); },

    frame({ audio, settings, dt, time }) {
      if (time > 3) adapt(dt);
      if (!sceneT || !nebT || !dustT || !spikeT) return;
      frameNo = (frameNo + 1) % 65536;
      const speed = settings.speed;
      readAudio(audio, settings.sensitivity, speed, dt);

      // galaxy time: slow and stately; an encounter is time-lapsed
      const d = Math.min(dt, 1 / 30) * speed;
      let rate = 0.085 + 0.05 * bass + 0.03 * energy;
      if (scene === 'encounter') rate = lerp(0.5, 0.3, clamp(sceneTime / 40));
      rate *= 1 - 0.55 * quiet * (scene === 'encounter' ? 0 : 1);
      const dTau = d * rate;
      tau1 += dTau;
      tau2 += dTau;
      stepCores(dTau);

      if (scene === 'birth') {
        bind1 = Math.min(1, bind1 + d / 9);
        if (askedScene === 'encounter' && sceneTime > 0.1) startEncounter();
        if (bind1 >= 1) { scene = 'disk'; free1 = false; gravity = 1; sceneTime = 0; }
      } else if (scene === 'encounter') {
        vis2 = Math.min(1, vis2 + dt / 0.8);
        if (sceneTime > 50 / Math.max(0.5, speed)) settle();
      } else if (scene === 'settle') {
        bind1 = Math.min(1, bind1 + d / 12);
        vis2 = Math.max(0, vis2 - dt / 7);
        // the merged core glides home
        for (let i = 0; i < 3; i++) {
          c1[i] *= Math.exp(-dt / 4); v1[i] = 0;
          c2[i] = lerp(c2[i], c1[i], 1 - Math.exp(-dt / 0.8));
        }
        if (bind1 >= 1 && vis2 <= 0) { scene = 'disk'; free1 = free2 = false; m2 = 0; sceneTime = 0; }
      } else if (scene === 'disk' && askedScene === 'encounter' && sceneTime > 4) startEncounter();
      else if (scene === 'disk' && sceneTime > 150 && askedScene !== 'disk') reshape();

      writeUniforms(time, dt, dTau, settings.scale, settings.hueShift);
      ubo.upload();
      init = 0;

      const old = states[now], next = states[(now = 1 - now)];
      passes.draw({ fbo: next.fbo, tex: next.pos, w: SIDE, h: SIDE }, prog.sim, [old.pos, old.vel, seedT]);

      const showTwo = vis2 > 0.01;
      // dust: optical depth seen from the camera
      passes.use(prog.cloud);
      gl.uniform2f(prog.cloud.loc('uMode'), 0, 4);
      points(dustT, prog.cloud, [next.pos, seedT, noiseT], DUST0, showTwo ? DUST_END - DUST0 : N_DUST1, true);
      // deep field + stars
      points(sceneT, prog.bg, [], 0, 0, true);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, BG_COUNT);
      gl.disable(gl.BLEND);
      const nStars = showTwo ? STAR_END : N_STAR1;
      passes.use(prog.star);
      gl.uniform2f(prog.star.loc('uPass'), 0, 1);
      points(sceneT, prog.star, [next.pos, seedT, dustT.tex], STAR0, nStars, false);
      // the unresolved starlight, then the gas (and in the infrared look, warm dust)
      gl.uniform2f(prog.star.loc('uPass'), 1, 2);
      points(nebT, prog.star, [next.pos, seedT, dustT.tex], STAR0, nStars, true);
      passes.use(prog.cloud);
      gl.uniform2f(prog.cloud.loc('uMode'), 1, 2);
      points(nebT, prog.cloud, [next.pos, seedT, dustT.tex], GAS0, showTwo ? GAS_END - GAS0 : N_GAS1, false);
      if (LOOKS[lookIdx].dustGlow[0] > 0 || LOOKS[prevLook].dustGlow[0] > 0) {
        gl.uniform2f(prog.cloud.loc('uMode'), 2, 2);
        points(nebT, prog.cloud, [next.pos, seedT, dustT.tex], DUST0, showTwo ? DUST_END - DUST0 : N_DUST1, false);
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      passes.draw(sceneT, prog.add, [nebT.tex]);
      passes.draw(sceneT, prog.flare, [next.pos]);
      gl.drawArrays(gl.TRIANGLES, 3, 6 * (2 + NOVAE) - 3);
      gl.disable(gl.BLEND);

      passes.use(prog.down);
      gl.uniform1f(prog.down.loc('uThreshold'), 0.9);
      passes.draw(downs[0], prog.down, [sceneT.tex]);
      gl.uniform1f(prog.down.loc('uThreshold'), 0);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      if (QUALITY[quality][1]) {
        passes.use(prog.spike);
        gl.uniform1f(prog.spike.loc('uThreshold'), 1.2);
        passes.draw(spikeT, prog.spike, [downs[0].tex]);
      }
      passes.draw(null, prog.final, [sceneT.tex, ups[0].tex, spikeT.tex, noiseT]);
    },

    dispose() {
      for (const t of targets) deleteTarget(gl, t);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(seedT);
      for (const s of states) { gl.deleteFramebuffer(s.fbo); gl.deleteTexture(s.pos); gl.deleteTexture(s.vel); }
    },
  });
};

export default CosmicParticles;

export const options = [
  choice('look', 'Look', LOOKS.map(x => x.name === 'true' ? ['true', 'True color'] : x.name)),
  choice('scene', 'Scene', [['disk', 'Galaxy'], ['encounter', 'Two galaxies meet']]),
];
