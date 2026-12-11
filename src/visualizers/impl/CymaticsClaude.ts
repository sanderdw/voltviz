/**
 * Cymatics Sand Plate (Claude): 262,144 grains of sand on a plate that is being played
 * (raw WebGL2 + GLSL, no library).
 *
 * The figures are not drawn, they are solved: at start-up the vibration modes of four free plates
 * are computed with the method Walter Ritz published in 1909 for exactly this problem, Chladni's
 * figures. That is why the plate can have any shape: a brass square, a black lacquer disc, a
 * hexagon of glass on a light table, and the spruce top of a violin (violin makers still test
 * their tops this way).
 *
 * The sand is not drawn either. Where the plate moves, a grain is thrown up and lands somewhere
 * else; where it stands still, the grain stays. The pitch of the music picks the figure, the bar
 * switches it and the sand walks to the new lines. The kick strikes the plate from below in the
 * middle, the snare at the rim: a ring runs outwards and lifts the sand. Grains that fall off lie
 * on the table for a while and are sprinkled back. A drop throws the whole plate empty and puts
 * the lights out: then only the sand glows, as bright as it moves.
 *
 * `?plate=brass|lacquer|glass|violin`, `?shot=top|tilt|low|macro|detail`, `?figure=0..23` and
 * `?dark=1` hold a plate, a camera, a figure and the dark.
 *
 * Passes per frame: standing wave → grains (position + velocity) → heap height → shadows → plate
 * and table → grains → bloom pyramid → final.
 */
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type GL, type Target } from '../lib/webgl2';
import { modeShape, plateModes, type PlateShape } from '../lib/plateModes';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
const SIDE = 512; // the grains live in a SIDE x SIDE texture
const FIELD = 192;
const HEAP = 512;
const SHADOW = 1024;
const TILE = 128, TILES_X = 6, TILES_Y = 4; // the figures of one plate
const FIGURES = TILES_X * TILES_Y;
const SDF = 320, SDF_SPAN = 1.3; // outline texture: 1.3x the plate's box
const WAVES = 4;
const UNIFORM_FLOATS = (16 + WAVES) * 4;
/** Steps of quality while frames come too late: share of the grains drawn, render scale. */
const QUALITY = [[1, 1], [0.85, 0.86], [0.7, 0.74], [0.5, 0.62]];

// ---------------------------------------------------------------------------------------------
// Shaders. World space: the plate lies in z = 0, x along its length, z towards the light.

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;      // w, h, aspect, time
  vec4 camP;     // position, focal length
  vec4 camR;     // right, frame number
  vec4 camU;     // up, aperture
  vec4 camF;     // forward, focus distance
  vec4 plate;    // half size x, y, material, grain radius
  vec4 light;    // direction to the key light, dark (0 = studio, 1 = only the sand glows)
  vec4 sim;      // dt, vibration, gravity, table depth
  vec4 mus;      // flex (signed), hat, level, pulse
  vec4 slotW;    // weights of the figures that sound now
  vec4 slotT;    // their tiles
  vec4 sand;     // grain colour, fade
  vec4 glowA;    // glow of a slow grain, exposure
  vec4 glowB;    // glow of a fast grain, bloom
  vec4 misc;     // restart, throw (drop), tilt x, tilt y
  vec4 misc2;    // light sweep, grain noise, hue rotation (cos, sin)
  vec4 waves[${WAVES}]; // x, y, age, strength
} u;
`;

const PLATE_LIB = /* glsl */ `
uniform sampler2D sdfT;
float outline(vec2 p) {
  vec2 box = u.plate.xy * ${SDF_SPAN.toFixed(2)};
  // the texture ends at its box; further out the distance goes on
  return textureLod(sdfT, p / box * 0.5 + 0.5, 0.0).r + length(max(abs(p) - box, 0.0));
}
vec2 plateUv(vec2 p) { return p / u.plate.xy * 0.5 + 0.5; }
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

/** The standing wave: the sounding figures added up (displacement, gradient). */
const FIELD_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D figT;
float tile(float t, vec2 uv) {
  vec2 cell = vec2(mod(t, ${TILES_X}.0), floor(t / ${TILES_X}.0));
  uv = clamp(uv, 0.5 / ${TILE}.0, 1.0 - 0.5 / ${TILE}.0);
  return textureLod(figT, (cell + uv) / vec2(${TILES_X}.0, ${TILES_Y}.0), 0.0).r;
}
float w(vec2 uv) {
  float s = 0.0;
  for (int i = 0; i < 4; i++) if (abs(u.slotW[i]) > 0.001) s += u.slotW[i] * tile(u.slotT[i], uv);
  return s;
}
void main() {
  float e = 1.0 / ${TILE}.0;
  vec2 g = vec2(w(vUv + vec2(e, 0.0)) - w(vUv - vec2(e, 0.0)), w(vUv + vec2(0.0, e)) - w(vUv - vec2(0.0, e)));
  fragColor = vec4(w(vUv), g / (4.0 * e * u.plate.xy), 1.0);
}
`;

/**
 * One step of every grain. velocity.w is its state: 0 on or above the plate, negative while it
 * waits to be sprinkled, above 1 while it lies on the table.
 */
const SIM_FS = /* glsl */ `
in vec2 vUv;
layout(location = 0) out vec4 outP;
layout(location = 1) out vec4 outV;
${UBLOCK}${PLATE_LIB}${HASH}
uniform sampler2D posT;
uniform sampler2D velT;
uniform sampler2D fieldT;
uniform sampler2D heapT;

vec3 sprinkle(uvec3 k) {
  // the best of a few places: on the plate, and rather where it stands still
  vec3 best = vec3(0.0);
  float least = 9.0;
  for (uint i = 0u; i < 5u; i++) {
    vec3 h = rand3(k + uvec3(0u, 0u, 7919u * (i + 1u)));
    vec3 p = vec3((h.xy * 2.0 - 1.0) * u.plate.xy * 0.97, 0.45 + 0.5 * h.z);
    float bad = outline(p.xy) < -0.02 ? abs(textureLod(fieldT, plateUv(p.xy), 0.0).r) : 5.0;
    if (bad < least) { least = bad; best = p; }
  }
  return best;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  uvec3 key = uvec3(uvec2(c), uint(u.camR.w));
  vec3 h = rand3(key), h2 = rand3(key + uvec3(0u, 0u, 104729u));
  vec4 A = texelFetch(posT, c, 0), B = texelFetch(velT, c, 0);
  vec3 p = A.xyz, v = B.xyz;
  float id = A.w, st = B.w, dt = u.sim.x, r = u.plate.w;

  if (u.misc.x > 0.5) { // a new plate: pour the sand
    id = h.x;
    p = sprinkle(key);
    v = vec3(0.0);
    st = -0.001 - 1.3 * h2.x * h2.x;
  } else if (st < 0.0) {
    st += dt;
    if (st >= 0.0) st = 0.0;
  } else if (st > 1.0) {
    st -= dt;
    if (st <= 1.0) { p = sprinkle(key); v = vec3(0.0); st = -0.001 - 1.5 * h.x; }
  } else {
    float sd = outline(p.xy);
    bool above = p.z > -0.004;
    vec2 uv = plateUv(p.xy);
    vec2 px = vec2(1.5 / ${HEAP}.0);
    float H = textureLod(heapT, uv, 0.0).r;
    float rest = r + H * fract(id * 7.13);
    if (sd < 0.0 && above && p.z <= rest + 0.006 && v.z <= 0.05) {
      // lying on the plate
      vec3 F = textureLod(fieldT, uv, 0.0).rgb;
      float a = u.sim.y * min(abs(F.x), 1.2);
      float move = smoothstep(0.03, 0.1, a);
      v = vec3(v.xy * exp(-dt * 24.0), 0.0);
      p.z += (rest - p.z) * min(1.0, dt * 22.0);
      // a heap steeper than sand can stand slides down
      vec2 gH = vec2(textureLod(heapT, uv + vec2(px.x, 0.0), 0.0).r - textureLod(heapT, uv - vec2(px.x, 0.0), 0.0).r,
                     textureLod(heapT, uv + vec2(0.0, px.y), 0.0).r - textureLod(heapT, uv - vec2(0.0, px.y), 0.0).r) / (4.0 * px * u.plate.xy);
      float slope = length(gH);
      p.xy -= gH / max(slope, 1e-4) * max(0.0, slope - 0.55) * dt * (0.05 + 0.35 * fract(id * 7.13));
      if (h.x < move * dt * 17.0) {
        // thrown up by the plate, and away from where it moves most
        vec2 g = F.yz * sign(F.x);
        vec2 to = -g / max(length(g), 0.6);
        v.z = sqrt(a) * (0.35 + 0.75 * h.y);
        float ang = 6.2832 * h.z;
        v.xy = (to * (0.2 + 0.75 * a) + vec2(cos(ang), sin(ang)) * 0.32 * a * h2.x + u.misc.zw * 0.3) * min(1.0, a * 3.0);
      }
      // blows: a ring that runs through the plate
      for (int i = 0; i < ${WAVES}; i++) {
        vec4 w = u.waves[i];
        if (w.w < 0.01) continue;
        vec2 d = p.xy - w.xy;
        float l = length(d), f = (l - w.z * 4.2) / 0.11;
        float s = w.w * exp(-f * f) * exp(-l * 0.45) * (0.5 + 0.5 * min(1.0, abs(F.x) * 2.0));
        if (h2.y < s * dt * 60.0 * 0.8) {
          v.z = max(v.z, (0.45 + 0.95 * h2.z) * (0.35 + s) * 1.15);
          v.xy += d / max(l, 0.05) * 0.16 * s * h.y;
        }
      }
      if (u.misc.y > 0.0 && h2.x < 0.8) { // the drop
        float ang = 6.2832 * h.z;
        v = vec3(p.xy * 0.55 * h.y + vec2(cos(ang), sin(ang)) * 0.5 * h2.z * h2.z, (0.9 + 2.2 * h2.y * h2.y + 0.6 * h.x) * u.misc.y);
      }
    } else {
      v.z -= u.sim.z * dt;
      v.xy *= exp(-dt * 0.7);
    }
    vec3 q = p + v * dt;
    float sq = outline(q.xy);
    if (above && sd < 0.0 && sq >= 0.0 && q.z < 0.1 && h.y < 0.93) { // most grains stay at the rim
      v.xy *= -0.35;
      q.xy = p.xy;
      sq = sd;
    }
    if (above && sq < 0.0 && q.z < rest) {
      q.z = rest;
      if (v.z < -0.55) { v.z *= -0.3; v.xy = v.xy * 0.45 + (h2.xy - 0.5) * 0.16; }
      else v = vec3(v.xy * 0.2, 0.0);
    }
    if (q.z < -u.sim.w + r) {
      q.z = -u.sim.w + r * (1.0 + id);
      v = vec3(0.0);
      st = 3.0 + 7.0 * h.z;
    }
    p = q;
  }
  outP = vec4(p, id);
  outV = vec4(v, st);
}
`;

/** Grains as single texels: the heap (uShadow 0) or their shadow along the key light (1). */
const SPLAT_VS = UBLOCK + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D velT;
uniform float uShadow;
void main() {
  ivec2 c = ivec2(gl_VertexID % ${SIDE}, gl_VertexID / ${SIDE});
  vec3 p = texelFetch(posT, c, 0).xyz;
  float st = texelFetch(velT, c, 0).w;
  bool skip = st < 0.0 || st > 1.0 || p.z < 0.0 || (uShadow < 0.5 && p.z > 0.07);
  vec2 q = p.xy - uShadow * u.light.xy / u.light.z * p.z;
  gl_Position = skip ? vec4(9.0, 9.0, 9.0, 1.0) : vec4(q / u.plate.xy, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;
const SPLAT_FS = /* glsl */ `
out vec4 fragColor;
void main() { fragColor = vec4(1.0); }
`;

const BLUR_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D src;
uniform vec3 uStep; // direction, gain
void main() {
  float s = 0.0, n = 0.0;
  for (int i = -4; i <= 4; i++) {
    float k = exp(-float(i * i) / 7.0);
    s += k * textureLod(src, vUv + uStep.xy * float(i), 0.0).r;
    n += k;
  }
  fragColor = vec4(s / n * uStep.z);
}
`;

const ROOM = /* glsl */ `
// what a polished plate mirrors: long soft boxes over a dark studio
vec3 room(vec3 d) {
  vec2 e = d.xy / max(d.z, 0.08);
  float s = u.misc2.x;
  float a = exp(-pow(abs(e.x * 0.8 + e.y * 0.6 - 0.75 - s), 2.0) * 26.0);
  float b = exp(-pow(abs(e.x * 0.8 + e.y * 0.6 + 1.05 - s * 0.5), 2.0) * 60.0);
  float c = exp(-dot(e - vec2(-0.2 + s, 0.9), e - vec2(-0.2 + s, 0.9)) * 1.6);
  return vec3(1.0, 0.86, 0.68) * a * 1.5 + vec3(0.5, 0.7, 1.0) * b * 0.8 + vec3(0.9, 0.85, 0.8) * c * 0.35 + vec3(0.012, 0.014, 0.018) * (1.0 + d.z);
}
`;

/** The plate, its edge and the table under it. */
const PLATE_FS = FS_IO + UBLOCK + PLATE_LIB + HASH + ROOM + /* glsl */ `
uniform sampler2D fieldT;
uniform sampler2D shadowT;
uniform sampler2D heapT;
uniform sampler2D noiseT;

float gPx; // size of a pixel on the plate
/** Noise at s cells per unit, smoothed to the pixel. */
float noise(vec2 p, vec2 s) { return textureLod(noiseT, p * s / 256.0, log2(max(gPx * max(s.x, min(s.y, 300.0)), 1.0))).r; }
float noise(vec2 p, float s) { return noise(p, vec2(s)); }

float sandShadow(vec2 p) {
  vec2 uv = plateUv(p);
  vec2 d = vec2(1.2 / ${SHADOW}.0);
  float s = textureLod(shadowT, uv, 0.0).r * 2.0 + textureLod(shadowT, uv + d * vec2(1.0, 0.5), 0.0).r + textureLod(shadowT, uv + d * vec2(-0.5, 1.0), 0.0).r
          + textureLod(shadowT, uv + d * vec2(-1.0, -0.5), 0.0).r + textureLod(shadowT, uv + d * vec2(0.5, -1.0), 0.0).r;
  return exp(-s / 6.0 * 1.5);
}

vec3 wood(vec2 p, vec3 a, vec3 b, float rings, float stretch) {
  float w = p.y + 0.035 * (noise(p, vec2(0.9, 2.0)) - 0.5);
  float g = fract(w * rings + 0.25 * noise(vec2(p.x, w), vec2(0.6, rings * 0.5)));
  float late = smoothstep(0.35, 0.95, g) * (1.0 - smoothstep(0.95, 1.0, g));
  float fibre = noise(p, vec2(stretch, 260.0)) * 0.6 + noise(p, vec2(stretch * 3.0, 700.0)) * 0.4;
  return mix(a, b, late * 0.75) * (0.8 + 0.4 * fibre);
}

void main() {
  vec2 q = vec2(vUv.x * 2.0 - 1.0, 1.0 - vUv.y * 2.0) * vec2(u.res.z, 1.0);
  vec3 ro = u.camP.xyz, rd = normalize(u.camF.xyz * u.camP.w + u.camR.xyz * q.x + u.camU.xyz * q.y);
  float mat = u.plate.z, dark = u.light.w, lit = 1.0 - dark;
  vec3 L = u.light.xyz, col = vec3(0.0);
  vec3 key = vec3(1.0, 0.86, 0.68) * 2.1;
  float t = -ro.z / min(rd.z, -1e-3);
  vec3 p = ro + rd * t;
  float sd = outline(p.xy);
  float px = t / (u.camP.w * u.res.y * 0.5) / max(-rd.z, 0.25);

  gPx = px;

  // the table, seen past the plate
  if (sd > -px) {
  float T = u.sim.w;
  vec3 tp = ro + rd * (-(ro.z + T) / min(rd.z, -1e-3));
  vec2 sp = tp.xy + L.xy / L.z * T;
  float under = smoothstep(-0.16, 0.2, outline(sp)) * (0.35 + 0.65 * smoothstep(-0.35, 0.35, outline(tp.xy)));
  float pool = exp(-dot(tp.xy, tp.xy) * 0.16);
  vec3 tableC = mat > 2.5 ? wood(tp.xy * 0.5 + 3.0, vec3(0.075, 0.034, 0.016), vec3(0.028, 0.012, 0.006), 5.0, 6.0)
              : mat > 1.5 ? vec3(0.016, 0.019, 0.021) : mat > 0.5 ? vec3(0.030, 0.011, 0.010) : vec3(0.020, 0.024, 0.029);
  tableC *= 0.75 + 0.5 * noise(tp.xy, 130.0) * noise(tp.xy, 41.0);
  vec3 table = tableC * key * L.z * 1.5 * under * pool * (lit + 0.05);
  if (mat > 1.5 && mat < 2.5) table += vec3(1.0, 0.72, 0.4) * 0.11 * lit * exp(-max(outline(tp.xy), 0.0) * 3.5);
  table += tableC * u.glowA.rgb * dark * (0.25 + u.mus.z) * exp(-dot(tp.xy, tp.xy) * 0.6);
  col = table;
  }

  // the edge of the plate
  float thick = mat > 2.5 ? 0.035 : mat > 1.5 ? 0.05 : 0.028;
  if (sd > -px) {
    vec2 slide = rd.xy / min(rd.z, -1e-3) * -thick;
    for (int i = 1; i <= 5; i++) {
      vec2 e = p.xy + slide * float(i) / 5.0;
      if (outline(e) < 0.0) {
        vec2 n = normalize(vec2(outline(e + vec2(0.01, 0.0)) - outline(e - vec2(0.01, 0.0)), outline(e + vec2(0.0, 0.01)) - outline(e - vec2(0.0, 0.01))) + 1e-5);
        float dl = max(0.0, dot(n, L.xy)) * 1.4 + 0.08;
        vec3 c = mat > 2.5 ? vec3(0.46, 0.24, 0.09) : mat > 1.5 ? vec3(0.35, 0.62, 0.5) : mat > 0.5 ? vec3(0.03) : vec3(0.75, 0.5, 0.2);
        col = c * dl * key * 0.4 + (mat > 1.5 && mat < 2.5 ? vec3(0.28, 0.6, 0.46) * 0.5 : vec3(0.0));
        col *= lit;
        break;
      }
    }
  }

  if (sd < px) {
    vec3 F = textureLod(fieldT, plateUv(p.xy), 0.0).rgb;
    // the plate bends: exaggerated and slowed down, as under a stroboscope
    vec2 bend = F.yz * u.mus.x;
    for (int i = 0; i < ${WAVES}; i++) {
      vec4 w = u.waves[i];
      if (w.w < 0.01) continue;
      vec2 d = p.xy - w.xy;
      float l = length(d), f = (l - w.z * 4.2) / 0.13;
      bend += d / max(l, 0.05) * f * exp(-f * f) * w.w * exp(-l * 0.5) * 0.16;
    }
    vec3 N = normalize(vec3(-bend, 1.0));
    float rim = smoothstep(0.018, 0.0, -sd);
    if (rim > 0.0) {
      vec2 n = vec2(outline(p.xy + vec2(0.01, 0.0)) - outline(p.xy - vec2(0.01, 0.0)), outline(p.xy + vec2(0.0, 0.01)) - outline(p.xy - vec2(0.0, 0.01))) * 50.0;
      N = normalize(N + vec3(n * rim * 0.7, 0.0));
    }
    vec3 R = reflect(rd, N);
    float fres = pow(1.0 - max(0.0, dot(-rd, N)), 5.0);
    float sh = sandShadow(p.xy), dl = max(0.0, dot(N, L));
    float ao = 1.0 / (1.0 + textureLod(heapT, plateUv(p.xy), 0.0).r * 45.0);
    vec3 c;
    if (mat < 0.5) { // brushed brass
      float br = noise(p.xy, vec2(7.0, 520.0)) * 0.55 + noise(p.xy, vec2(19.0, 1300.0)) * 0.45;
      vec3 base = mix(vec3(0.70, 0.43, 0.15), vec3(0.95, 0.68, 0.33), br);
      float cloud = noise(p.xy, 2.3) * 0.6 + noise(p.xy, 6.1) * 0.4;
      base *= 0.62 + 0.5 * cloud;
      vec3 Rb = normalize(R + vec3(0.0, (br - 0.5) * 0.35, 0.0));
      c = base * (room(Rb) * 0.55 + key * dl * 0.075 * (0.8 + 0.4 * br)) * (0.35 + 0.65 * sh);
      c += base * key * pow(max(0.0, dot(normalize(L - rd), N)), 24.0) * 0.25 * sh;
    } else if (mat < 1.5) { // black lacquer
      float f = 0.045 + 0.95 * fres;
      c = room(R) * f * 1.25 + vec3(0.012, 0.009, 0.012) * key * dl * sh;
      c += vec3(0.55, 0.06, 0.02) * rim * 0.12; // the red ground shows at the worn rim
      c *= 0.5 + 0.5 * sh;
    } else if (mat < 2.5) { // glass over a light table
      float v = exp(-0.75 * dot(p.xy, p.xy));
      vec3 lamp = mix(vec3(0.95, 0.42, 0.13), vec3(1.0, 0.80, 0.50), v) * (0.22 + (0.85 + 0.15 * u.mus.w) * v);
      c = lamp * (0.35 + 0.65 * mix(1.0, sh, 0.55)) * (1.0 - 0.5 * dot(bend, vec2(0.8, 0.6)));
      c = mix(c, vec3(0.3, 0.62, 0.46) * 0.7, rim * 0.75);
      c += room(R) * (0.03 + 0.7 * fres);
    } else { // spruce, varnished
      vec3 base = wood(p.xy, vec3(0.74, 0.37, 0.11), vec3(0.50, 0.20, 0.045), 62.0 - 14.0 * abs(p.y), 5.0);
      base *= (1.0 - 0.6 * smoothstep(-0.35, 0.0, sd) * (0.6 + 0.4 * noise(p.xy, 3.0))) * (0.8 + 0.35 * noise(p.xy + 4.0, 1.7));
      base *= 1.0 - 0.25 * smoothstep(0.02, 0.0, abs(p.y) - 0.004);
      float inlay = smoothstep(0.011, 0.007, abs(sd + 0.055)) - 0.9 * smoothstep(0.0045, 0.002, abs(sd + 0.055));
      inlay *= smoothstep(0.62, 0.66, max(abs(p.y), abs(p.x) * 0.62 + 0.02)); // not around the f-holes
      base = mix(base, vec3(0.03, 0.015, 0.01), clamp(inlay, 0.0, 1.0));
      c = base * key * (dl * 0.62 * sh + 0.07 * ao);
      c += room(R) * (0.035 + 0.6 * fres) * (0.4 + 0.6 * sh);
    }
    c *= lit;
    // in the dark the sand lights the plate around it
    float H = textureLod(heapT, plateUv(p.xy), 3.0).r;
    float fin = mat < 0.5 ? 0.5 : mat < 1.5 ? 0.16 : mat < 2.5 ? 0.3 : 0.4;
    c += dark * fin * (u.glowA.rgb * (0.02 + H * 2.5) * (0.35 + u.mus.z) + u.glowB.rgb * 0.05 * u.mus.w * abs(F.x));
    col = mix(c, col, smoothstep(-px, px, sd));
  }
  fragColor = vec4(min(col, vec3(12.0)), 1.0);
}
`;

const GRAIN_VS = UBLOCK + PLATE_LIB + /* glsl */ `
uniform sampler2D posT;
uniform sampler2D velT;
uniform sampler2D heapT;
flat out vec4 vCol;    // lit colour, coverage
flat out vec4 vLight;  // key light in view space, share of the sphere's own shading
flat out vec4 vGlow;   // emission + glint, radius in pixels
flat out float vEdge;
void main() {
  ivec2 c = ivec2(gl_VertexID % ${SIDE}, gl_VertexID / ${SIDE});
  vec4 A = texelFetch(posT, c, 0), B = texelFetch(velT, c, 0);
  vec3 p = A.xyz, v = B.xyz;
  vec3 rel = p - u.camP.xyz;
  float z = dot(rel, u.camF.xyz);
  vec2 ndc = vec2(dot(rel, u.camR.xyz) / u.res.z, dot(rel, u.camU.xyz)) * u.camP.w / max(z, 0.01);
  bool hide = B.w < 0.0 || z < 0.05 || abs(ndc.x) > 1.05 || abs(ndc.y) > 1.05;
  float below = step(p.z, -0.004);
  if (below > 0.5 && !hide) { // under the plate?
    vec2 x = u.camP.xy - rel.xy * (u.camP.z / min(rel.z, -1e-3));
    hide = outline(x) < 0.0;
  }
  vec2 uv = plateUv(p.xy);
  float H = textureLod(heapT, uv, 0.0).r;
  hide = hide || (below < 0.5 && p.z < H - 2.2 * u.plate.w); // buried in the heap
  float id = A.w, id2 = fract(id * 7.13), id3 = fract(id * 91.7), mat = u.plate.z, dark = u.light.w;
  float pxScale = u.camP.w * u.res.y * 0.5 / z;
  float r = u.plate.w * (0.75 + 0.55 * id3) * pxScale;
  float coc = min(u.camU.w * abs(z / u.camF.w - 1.0) * pxScale, 0.022 * u.res.y);
  float R = max(r, 0.62) + coc;
  float cover = min(1.0, r * r / (0.62 * 0.62)) * min(1.0, pow(max(r, 0.62) / R, 2.0) * 1.35);
  // far out of focus a few grains stand for many: the cost per grain stays bounded
  float keep = min(1.0, 34.0 / (R * R));
  if (coc > r) {
    hide = hide || fract(id * 37.7) > keep;
    cover = 1.0 - pow(1.0 - min(cover, 0.98), 1.0 / keep);
  }
  if (hide) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; return; }
  gl_Position = vec4(ndc.x, ndc.y * FLIP_Y, 0.0, 1.0);
  gl_PointSize = 2.0 * R + 1.5;
  vEdge = 0.5 + coc * 0.25;

  // light on the heap it lies on
  vec3 L = u.light.xyz;
  vec2 e = vec2(1.5 / ${HEAP}.0);
  vec2 g = vec2(textureLod(heapT, uv + vec2(e.x, 0.0), 0.0).r - textureLod(heapT, uv - vec2(e.x, 0.0), 0.0).r,
                textureLod(heapT, uv + vec2(0.0, e.y), 0.0).r - textureLod(heapT, uv - vec2(0.0, e.y), 0.0).r) / (4.0 * e * u.plate.xy);
  float air = smoothstep(0.0, 0.03, p.z - H);
  vec3 N = normalize(vec3(-g * (1.0 - air), 0.9));
  float shade = 1.0;
  for (int i = 1; i <= 3; i++) {
    float s = 0.014 * float(i);
    float hh = textureLod(heapT, plateUv(p.xy + L.xy * s), 0.0).r;
    shade = min(shade, 1.0 - clamp((hh - max(p.z, H * 0.75) - L.z * s) * 90.0, 0.0, 0.75));
  }
  float depthIn = mix(0.55 + 0.45 * id2, 1.0, max(air, smoothstep(0.02, 0.0, H)));
  float diff = max(0.0, dot(N, L)) * shade * depthIn;
  vec3 key = vec3(1.0, 0.86, 0.68) * 2.1;
  vec3 base = u.sand.rgb;
  if (mat < 0.5) base *= mix(vec3(1.0), id3 < 0.12 ? vec3(0.62, 0.34, 0.2) : id3 > 0.9 ? vec3(1.15, 0.85, 0.7) : vec3(1.0, 0.97, 0.9), 0.9) * (0.72 + 0.45 * id2);
  else if (mat < 1.5) base *= 0.6 + 0.7 * id2;
  else base *= 0.45 + 1.1 * id3;
  if (below > 0.5) {
    diff = L.z * 0.6 * smoothstep(-0.1, 0.15, outline(p.xy + L.xy / L.z * (-p.z)));
    if (B.w > 1.0) cover *= smoothstep(1.0, 1.6, B.w);
  }
  vec3 fill = vec3(0.10, 0.12, 0.16) * (0.5 + 0.5 * depthIn);
  vec3 col = base * (key * diff + fill);
  if (mat > 1.5 && mat < 2.5) col = base * (key * diff * 0.35 + fill) ; // in front of the lamp
  col *= 1.0 - dark;

  // a facet that catches the light: changes as the grain rolls
  float fl = fract(sin(dot(floor(p.xy * 260.0) + id * 91.0, vec2(12.9898, 78.233))) * 43758.5);
  float metal = mat < 0.5 ? 0.5 : mat < 1.5 ? 1.0 : mat < 2.5 ? 0.12 : 0.7;
  float glint = smoothstep(0.985 - 0.03 * u.mus.y, 1.0, fl) * metal * (0.5 + 1.6 * u.mus.y) * shade;
  vec3 glow = glint * mix(vec3(1.0, 0.9, 0.75), base, 0.4) * 5.0 * (1.0 - dark) * (1.0 - below);
  float sp = length(v);
  float heat = clamp(sp * 0.55 + p.z * 0.5 * air, 0.0, 1.3);
  vec3 em = mix(u.glowA.rgb, u.glowB.rgb, smoothstep(0.12, 0.95, heat));
  glow += dark * em * (0.03 + (0.06 + 1.5 * u.mus.z) * pow(id3, 7.0) * (0.35 + 0.65 * shade * depthIn) + 0.2 * glint + 0.75 * heat * heat) * mix(1.0, 0.25, below) * (0.6 + 0.4 * id2);
  vLight = vec4(dot(L, u.camR.xyz), dot(L, u.camU.xyz), -dot(L, u.camF.xyz), smoothstep(1.2, 4.0, r) * (1.0 - min(1.0, coc / max(r, 0.5))));
  vCol = vec4(col, cover);
  vGlow = vec4(glow, R);
}
`;

const GRAIN_FS = /* glsl */ `
flat in vec4 vCol;
flat in vec4 vLight;
flat in vec4 vGlow;
flat in float vEdge;
out vec4 fragColor;
void main() {
  // rows run downwards in the target, gl_PointCoord upwards
  vec2 q = (gl_PointCoord * 2.0 - 1.0) * (vGlow.w + 0.75);
  float d = length(q);
  float a = vCol.a * smoothstep(vGlow.w + 0.75, vGlow.w - vEdge, d);
  if (a < 0.004) discard;
  vec3 c = vCol.rgb;
  if (vLight.w > 0.01) {
    vec2 n = q / vGlow.w;
    float nz = sqrt(max(0.05, 1.0 - dot(n, n)));
    float l = max(0.0, dot(vec3(n, nz), vLight.xyz));
    float sp = pow(max(0.0, dot(vec3(n, nz), normalize(vLight.xyz + vec3(0.0, 0.0, 1.0)))), 40.0);
    c = mix(c, c * (0.22 + 1.35 * l) + sp * (c * 2.0 + 0.1 * dot(c, vec3(0.4))), vLight.w);
  }
  fragColor = vec4((c + vGlow.rgb) * a, a);
}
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

const FINAL_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloomT;
uniform sampler2D noiseT;
vec3 film(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), 1.0);
  vec3 c = textureLod(sceneT, vUv, 0.0).rgb + textureLod(bloomT, vUv, 0.0).rgb * u.glowB.w;
  vec2 hue = u.misc2.zw;
  c = max(c * hue.x + cross(vec3(0.57735), c) * hue.y + vec3(dot(c, vec3(1.0 / 3.0))) * (1.0 - hue.x), 0.0);
  c *= u.glowA.w * (1.0 - 0.55 * smoothstep(0.1, 1.0, dot(q, q)));
  c = pow(film(c), vec3(1.0 / 2.2));
  float n = textureLod(noiseT, vUv * u.res.xy * 0.75 / 256.0 + fract(u.camR.w * vec2(0.754877, 0.569840)), 0.0).r - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.misc2.y * (0.5 + 1.5 * y * (1.0 - y));
  fragColor = vec4(c * u.sand.w, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// The plates

type V2 = [number, number];
type V3 = [number, number, number];

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const smooth = (t: number) => t * t * (3 - 2 * t);

type PlateName = 'brass' | 'lacquer' | 'glass' | 'violin';

interface PlateSpec extends PlateShape {
  name: PlateName;
  degree: number;
  sand: V3;
  exposure: number;
}

const METAL = [1, 1, 0.3, 1.4] as const;

/** The outline of a violin, half of it: [along the body, half width]. */
const BODY: V2[] = [
  [-1.6, 0], [-1.585, 0.2], [-1.53, 0.44], [-1.42, 0.67], [-1.26, 0.84], [-1.05, 0.93], [-0.84, 0.94], [-0.66, 0.9], [-0.52, 0.845],
  [-0.43, 0.835], [-0.385, 0.81], [-0.375, 0.74], [-0.33, 0.655], [-0.22, 0.575], [-0.06, 0.53], [0.1, 0.525], [0.25, 0.56],
  [0.36, 0.625], [0.41, 0.69], [0.43, 0.745], [0.5, 0.745], [0.62, 0.755], [0.78, 0.765], [0.96, 0.75], [1.15, 0.68], [1.32, 0.55],
  [1.43, 0.39], [1.49, 0.22], [1.52, 0],
];
const F_HOLE: V2[] = [
  [0.17, 0.25], [0.225, 0.285], [0.215, 0.33], [0.12, 0.352], [-0.1, 0.37], [-0.31, 0.39], [-0.415, 0.415], [-0.44, 0.455], [-0.4, 0.49],
];

/** Closed smooth curve through the points (Catmull-Rom), n pieces per span. */
function curve(points: V2[], n: number): V2[] {
  const out: V2[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [a, b, c, d] = [points[Math.max(0, i - 1)], points[i], points[i + 1], points[Math.min(points.length - 1, i + 2)]];
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push([0, 1].map(j => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t
        + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t * t * t)) as V2);
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

/** Distance from (x, y) to a chain of segments. */
function chain(line: V2[], x: number, y: number): number {
  let best = 1e9;
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = line[i], ex = line[i + 1][0] - ax, ey = line[i + 1][1] - ay;
    const t = clamp(((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey || 1));
    best = Math.min(best, (x - ax - ex * t) ** 2 + (y - ay - ey * t) ** 2);
  }
  return Math.sqrt(best);
}

const body = curve(BODY, 3), fHole = curve(F_HOLE, 3);
function violinOutline(x: number, y0: number): number {
  const y = Math.abs(y0);
  let width = -1;
  for (let i = 0; i + 1 < body.length; i++) {
    const [a, b] = [body[i], body[i + 1]];
    if (x >= Math.min(a[0], b[0]) && x < Math.max(a[0], b[0])) width = Math.max(width, lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0])));
  }
  const d = chain(body, x, y) * (y < width ? -1 : 1);
  const hole = Math.min(chain(fHole, x, y) - 0.019 + 0.008 * Math.abs(x + 0.1), Math.hypot(x - 0.165, y - 0.262) - 0.036, Math.hypot(x + 0.392, y - 0.482) - 0.048);
  return Math.max(d, -hole);
}

const PLATES: PlateSpec[] = [
  { name: 'brass', hx: 1, hy: 1, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.66, 0.585, 0.475], exposure: 1.05,
    outline: (x, y) => Math.max(Math.abs(x), Math.abs(y)) - 1 },
  { name: 'lacquer', hx: 1, hy: 1, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.88, 0.45, 0.10], exposure: 1.1,
    outline: (x, y) => Math.hypot(x, y) - 1 },
  { name: 'glass', hx: 1.1, hy: 1.1 * 0.8660254, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.07, 0.06, 0.06], exposure: 0.95,
    outline: (x, y) => Math.max(Math.abs(y), Math.abs(x) * 0.8660254 + Math.abs(y) * 0.5) - 1.1 * 0.8660254 },
  // spruce: far stiffer along the grain
  { name: 'violin', hx: 1.62, hy: 0.96, symmetricX: false, stiffness: [5, 0.6, 0.12, 1.2], degree: 13, sand: [0.075, 0.045, 0.03], exposure: 1.0,
    outline: violinOutline },
];

interface Plate {
  spec: PlateSpec;
  figures: WebGLTexture;
  outline: WebGLTexture;
  /** Typical steepness of every figure. */
  steep: number[];
  /** The rim in 48 directions, to frame the plate. */
  rim: V2[];
  /** Points on the lines of every figure, for the close-ups. */
  lines: V2[][];
}

/**
 * Solves a plate and picks its figures: from simple to ornate, without those that would leave a
 * large still patch (a blob of sand) or that are a turned copy of another.
 */
function buildPlate(gl: GL, spec: PlateSpec): Plate {
  const modes = plateModes(spec, spec.degree).slice(2);
  const inside: number[] = [];
  for (let b = 0; b < TILE; b += 2) {
    for (let a = 0; a < TILE; a += 2) {
      if (spec.outline((((a + 0.5) / TILE) * 2 - 1) * spec.hx, (((b + 0.5) / TILE) * 2 - 1) * spec.hy) < -0.02) inside.push(b * TILE + a);
    }
  }
  const good: { w: Float32Array; line: number[]; steep: number }[] = [];
  let last = 0;
  for (const m of modes) {
    if (good.length >= FIGURES * 2 || m.omega > 190) break;
    const twin = m.omega - last < 0.004 * m.omega;
    last = m.omega;
    if (twin) continue;
    const w = modeShape(m, TILE);
    const top = inside.map(i => Math.abs(w[i])).sort((x, y) => x - y)[Math.floor(inside.length * 0.93)];
    for (let i = 0; i < w.length; i++) w[i] = clamp(w[i] / top, -1.6, 1.6);
    const line = inside.filter(i => Math.abs(w[i]) < 0.07);
    const share = line.length / inside.length;
    if (share > 0.17 || share < 0.03) continue;
    const slope = (i: number) => Math.hypot((w[i + 1] - w[i - 1]) / (4 / TILE) / spec.hx, (w[i + TILE] - w[i - TILE]) / (4 / TILE) / spec.hy);
    good.push({ w, line, steep: inside.reduce((s, i) => s + (slope(i) || 0), 0) / inside.length });
  }
  const atlas = new Float32Array(TILE * TILES_X * TILE * TILES_Y);
  const steep: number[] = [], lines: V2[][] = [];
  for (let k = 0; k < FIGURES; k++) {
    const g = good[Math.round((k * (good.length - 1)) / (FIGURES - 1))];
    const x0 = (k % TILES_X) * TILE, y0 = Math.floor(k / TILES_X) * TILE;
    for (let b = 0; b < TILE; b++) atlas.set(g.w.subarray(b * TILE, (b + 1) * TILE), (y0 + b) * TILE * TILES_X + x0);
    steep.push(g.steep);
    lines.push(Array.from({ length: 40 }, () => {
      const i = g.line[Math.floor(Math.random() * g.line.length)];
      return [((((i % TILE) + 0.5) / TILE) * 2 - 1) * spec.hx, (((Math.floor(i / TILE) + 0.5) / TILE) * 2 - 1) * spec.hy];
    }));
  }
  const sdf = new Float32Array(SDF * SDF);
  for (let b = 0; b < SDF; b++) {
    for (let a = 0; a < SDF; a++) sdf[b * SDF + a] = spec.outline((((a + 0.5) / SDF) * 2 - 1) * spec.hx * SDF_SPAN, (((b + 0.5) / SDF) * 2 - 1) * spec.hy * SDF_SPAN);
  }
  const rim = Array.from({ length: 48 }, (_, i): V2 => {
    const a = (i / 48) * TAU;
    let r = 2;
    while (r > 0.3 && spec.outline(Math.cos(a) * r, Math.sin(a) * r) > 0) r -= 0.02;
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  return { spec, rim, figures: floatTexture(gl, TILE * TILES_X, TILE * TILES_Y, atlas), outline: floatTexture(gl, SDF, SDF, sdf), steep, lines };
}

function floatTexture(gl: GL, w: number, h: number, data: Float32Array): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16F, w, h);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.FLOAT, data);
  setSampling(gl, 'linear');
  return tex;
}

/**
 * A colour target without alpha at half the size of rgba16f: the grains lie many layers deep, so
 * blending them is mostly memory traffic.
 */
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

/** White noise that repeats, with mipmaps. */
function noiseTexture(gl: GL): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 9, gl.R8, 256, 256);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 256, gl.RED, gl.UNSIGNED_BYTE, Uint8Array.from({ length: 65536 }, () => Math.random() * 256));
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return tex;
}

/** Position and velocity of every grain, written together. */
interface State { fbo: WebGLFramebuffer; pos: WebGLTexture; vel: WebGLTexture }

function createState(gl: GL): State {
  const full = !!gl.getExtension('EXT_color_buffer_float');
  const tex = () => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, full ? gl.RGBA32F : gl.RGBA16F, SIDE, SIDE);
    setSampling(gl, 'nearest');
    return t;
  };
  const pos = tex(), vel = tex(), fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pos, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, vel, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, pos, vel };
}

// ---------------------------------------------------------------------------------------------
// Cameras

type ShotName = 'top' | 'tilt' | 'low' | 'macro' | 'detail';

interface Shot {
  name: ShotName;
  /** Elevation in degrees, how much of the plate fills the frame (1 = it just fits). */
  el: number;
  fit: number;
  focal: number;
  aperture: number;
  /** Aims at a line of the figure instead of the middle. */
  close: boolean;
  beats: number;
  weight: number;
}

const SHOTS: Shot[] = [
  { name: 'top', el: 84, fit: 1.1, focal: 2.6, aperture: 0.004, close: false, beats: 16, weight: 3 },
  { name: 'tilt', el: 47, fit: 0.9, focal: 2.4, aperture: 0.012, close: false, beats: 16, weight: 3 },
  { name: 'low', el: 25, fit: 0.62, focal: 2.1, aperture: 0.009, close: false, beats: 16, weight: 2 },
  { name: 'macro', el: 32, fit: 0.23, focal: 2.4, aperture: 0.010, close: true, beats: 8, weight: 1.3 },
  { name: 'detail', el: 66, fit: 0.42, focal: 2.6, aperture: 0.012, close: true, beats: 8, weight: 1.3 },
];

/** In the dark: a slow grain, a fast grain. */
const GLOWS: [V3, V3][] = [
  [[0.03, 0.33, 1.0], [1.0, 0.42, 0.10]],
  [[0.45, 0.07, 1.0], [0.15, 1.0, 0.75]],
  [[1.0, 0.16, 0.03], [1.0, 0.80, 0.35]],
  [[0.02, 0.75, 0.42], [0.95, 1.0, 0.45]],
];

const GRAVITY = 5.2;
const TABLE = 0.5;
/** The notes that pick a figure: 110 Hz up to four octaves higher. */
const NOTES = 48, LOWEST = 110;

// ---------------------------------------------------------------------------------------------

const CymaticsClaude: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'cymatics-claude', {
    field: { fs: FIELD_FS, textures: ['figT'] },
    sim: { fs: SIM_FS, textures: ['sdfT', 'posT', 'velT', 'fieldT', 'heapT'] },
    splat: { vs: SPLAT_VS, fs: SPLAT_FS, textures: ['posT', 'velT'] },
    blur: { fs: BLUR_FS, textures: ['src'] },
    plate: { fs: PLATE_FS, textures: ['sdfT', 'fieldT', 'shadowT', 'heapT', 'noiseT'] },
    grain: { vs: GRAIN_VS, fs: GRAIN_FS, textures: ['sdfT', 'posT', 'velT', 'heapT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT', 'noiseT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // `?plate=`, `?shot=`, `?figure=` and `?dark=1` hold a choice (tuning, preview capture)
  const params = new URLSearchParams(window.location.search);
  const lockedPlate = PLATES.findIndex(p => p.name === params.get('plate'));
  const lockedShot = SHOTS.findIndex(s => s.name === params.get('shot'));
  const lockedFigure = params.has('figure') ? clamp(Math.round(Number(params.get('figure')) || 0), 0, FIGURES - 1) : -1;
  const lockedDark = params.get('dark') === '1';

  const plates: Plate[] = [];
  for (const spec of PLATES) {
    plates.push(buildPlate(gl, spec));
    await new Promise(r => setTimeout(r, 0)); // a breath for the page between two plates
  }

  // --- render targets --------------------------------------------------------------------------
  const states = [createState(gl), createState(gl)];
  let now = 0;
  const fieldT = createTarget(gl, FIELD, FIELD, 'rgba16f');
  const heapRaw = createTarget(gl, HEAP, HEAP, 'r16f');
  const heapHalf = createTarget(gl, HEAP, HEAP, 'r16f');
  const heapT = createTarget(gl, HEAP, HEAP, 'r16f');
  const shadowT = createTarget(gl, SHADOW, SHADOW, 'r16f');
  const noiseT = noiseTexture(gl);
  const fixed = [fieldT, heapRaw, heapHalf, heapT, shadowT];

  let W = 2, H = 2, fullW = 2, fullH = 2, aspect = 1;
  let targets: Target[] = [];
  let sceneT: Target | null = null;
  let downs: Target[] = [], ups: Target[] = [];
  let quality = 0, slowT = 0, slowN = 0, before = 0, inVain = 0, settled = false;

  function buildTargets() {
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    W = Math.max(2, Math.round(fullW * QUALITY[quality][1]));
    H = Math.max(2, Math.round(fullH * QUALITY[quality][1]));
    const tex = (k: number) => {
      const t = createHdr(gl, Math.ceil(W / k), Math.ceil(H / k));
      targets.push(t);
      return t;
    };
    sceneT = tex(1);
    downs = [2, 4, 8, 16, 32].map(tex);
    ups = [2, 4, 8, 16].map(tex);
  }

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    const s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH)));
    fullW = canvas.width = Math.max(2, Math.round(cssW * s));
    fullH = canvas.height = Math.max(2, Math.round(cssH * s));
    aspect = fullW / fullH;
    buildTargets();
  }

  /** Draws fewer grains in a smaller picture while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < 120) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    // one busy moment in the music proves nothing: only two steps in vain mean that something else is slow
    if (before) inVain = ms > before * 0.97 ? inVain + 1 : 0;
    before = 0;
    if (inVain >= 2) { quality -= 2; settled = true; buildTargets(); return; }
    if (ms < 17.6 || quality === QUALITY.length - 1) return;
    before = ms;
    quality++;
    buildTargets();
  }

  // --- animation state -------------------------------------------------------------------------
  let plateIdx = lockedPlate >= 0 ? lockedPlate : Math.floor(rnd(0, PLATES.length)), nextPlate = -1, restart = true;
  let plateTime = 0, plateBeats = 0, fade = 0;
  let figure = lockedFigure >= 0 ? lockedFigure : 6, previous = figure, mixF = 1, second = figure, secondW = 0, figureTime = 0, figureBeats = 0;
  let shotIdx = Math.max(0, lockedShot), shotBeats = 0, shotTime = 0, aim: V2 = [0, 0], turn = 0, turned = 0, drift = 1;
  let energy = 0, level = 0, hush = 0, pulse = 0, hat = 0, lean = 0, flexPhase = 0, sweep = 0, boost = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, dropArmed = true, sinceDrop = 99, throwUp = 0, slow = 0;
  let dark = lockedDark ? 1 : 0, darkBeats = 0, glow = Math.floor(rnd(0, GLOWS.length)), frameNo = 0, shake = 0;
  const waves = Array.from({ length: WAVES }, () => ({ x: 0, y: 0, age: 9, s: 0 }));
  let waveAt = 0;
  const heard = new Float32Array(NOTES);
  const recent: number[] = []; // a steady bass note must not bring the same figures back every bar

  const plate = () => plates[plateIdx];
  setShot(shotIdx);

  /** A blow against the plate: a ring that starts at (x, y). */
  function blow(x: number, y: number, s: number) {
    waves[waveAt] = { x, y, age: 0, s };
    waveAt = (waveAt + 1) % WAVES;
  }

  function setShot(i: number) {
    shotIdx = i;
    shotBeats = shotTime = 0;
    drift = Math.random() < 0.5 ? -1 : 1;
    turned = 0;
    turn = SHOTS[i].name === 'top' ? rnd(-0.25, 0.25) : rnd(-0.7, 0.7);
    aimAtLine();
  }

  /** Points the close-ups at a line of the figure, not too close to the rim. */
  function aimAtLine() {
    const spots = plate().lines[figure];
    aim = spots.reduce((best, s) => {
      const m = (p: V2) => Math.abs(Math.hypot(p[0] / plate().spec.hx, p[1] / plate().spec.hy) - 0.4);
      return m(s) < m(best) ? s : best;
    }, spots[Math.floor(rnd(0, spots.length))]);
  }

  function cut(wide = false) {
    if (lockedShot >= 0) return;
    const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== shotIdx && !(wide && s.close));
    let r = Math.random() * pool.reduce((a, x) => a + x.s.weight, 0);
    setShot((pool.find(x => (r -= x.s.weight) <= 0) ?? pool[0]).i);
  }

  /** The figure of the strongest pitch of the last bar; louder music gets more ornate ones. */
  function pickFigure(): number {
    const order = [...heard.keys()].sort((a, b) => heard[b] - heard[a]).slice(0, 8);
    const of = (note: number) => clamp(Math.round((note / (NOTES - 1)) * (FIGURES - 6) + energy * 6), 0, FIGURES - 1);
    const picks = order.filter(n => heard[n] > 0.35 * heard[order[0]]).map(of);
    const other = picks.find(f => f !== figure && !recent.includes(f));
    second = picks.find(f => f !== other && f !== figure) ?? figure;
    if (other !== undefined) return other;
    // nothing new in the music: a figure near that of the strongest pitch
    for (let reach = 2; ; reach++) {
      const f = clamp(picks[0] + Math.round(rnd(-reach, reach)), 0, FIGURES - 1);
      if (f !== figure && !recent.includes(f)) return f;
    }
  }

  function switchFigure() {
    figureTime = figureBeats = 0;
    if (lockedFigure >= 0) return;
    previous = figure;
    recent.push(figure);
    if (recent.length > 5) recent.shift();
    figure = pickFigure();
    mixF = 0;
    boost = 1;
    if (SHOTS[shotIdx].close) { // step back to see the sand move
      if (lockedShot < 0) cut(true);
      else aimAtLine();
    }
  }

  function drop() {
    sinceDrop = 0;
    throwUp = 1;
    slow = 1;
    shake = 1;
    glow = (glow + 1 + Math.floor(rnd(0, GLOWS.length - 1))) % GLOWS.length;
    darkBeats = 32;
    if (lockedShot < 0) setShot(Math.random() < 0.6 ? 1 : 2);
    figureBeats = 99; // the sand lands in a new figure
  }

  function leavePlate() {
    if (lockedPlate >= 0 || nextPlate >= 0) return;
    nextPlate = (plateIdx + 1 + Math.floor(rnd(0, PLATES.length - 1))) % PLATES.length;
  }

  // --- audio -----------------------------------------------------------------------------------
  /** Which notes sound: peaks of the spectrum that stand out, remembered for about a bar. */
  function listen(audio: AudioFrame, dt: number) {
    const s = audio.spectrum({ fftSize: 8192, smoothing: 0.5 });
    const perHz = s.length / (audio.sampleRate / 2), keep = Math.exp(-dt / 1.6);
    for (let n = 0; n < NOTES; n++) {
      const f = LOWEST * 2 ** (n / 12) * perHz;
      const a = Math.floor(f * 0.975), b = Math.ceil(f * 1.025), r = Math.ceil(f * 0.12);
      let top = 0, around = 0;
      for (let i = a; i <= b; i++) top = Math.max(top, s[i] ?? 0);
      for (let i = a - r; i <= b + r; i++) around += s[i] ?? 0;
      const out = audio.silent ? 0 : Math.max(0, top - around / (b - a + 1 + 2 * r)) / 255;
      heard[n] = heard[n] * keep + out * top * dt * 0.01;
    }
  }

  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const rms = audio.silent ? 0 : audio.level.rms, loud = Math.min(1, rms * sens * 2.2);
    energy += (loud - energy) * (1 - tau(0.6));
    level += (loud - level) * (1 - tau(loud > level ? 0.04 : 0.16));
    hush += ((audio.silent ? 1 : 0) - hush) * (1 - tau(1.5)); // when the music stops the plate rings out
    hat = Math.min(1.2, audio.onsets.hat.envelope * sens);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.13;

    const { left, right } = audio.stereo();
    let l = 0, r = 0;
    for (let i = 0; i < left.length; i += 4) { l += left[i] * left[i]; r += right[i] * right[i]; }
    const side = l + r > 1e-5 ? (Math.sqrt(r) - Math.sqrt(l)) / (Math.sqrt(r) + Math.sqrt(l)) : 0;
    lean += (clamp(side * 2.5, -1, 1) - lean) * (1 - tau(0.15));

    // a drop: the level well above its slow baseline, with a beat
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const rise = eSlow > 0.01 && eWarm > 4 ? eFast / eSlow : 1;
    sinceDrop += dt;
    if (rise < 1.12) dropArmed = true;

    throwUp = 0;
    const strength = beatStrength(audio), p = Math.min(1, strength * sens);
    if (beatHit(audio)) {
      pulse = Math.max(pulse, p);
      const strong = strength >= STRONG_BEAT;
      blow(0, 0, strong ? 0.45 + 0.5 * p : p * 0.7);
      if (strong) {
        const one = audio.beat.barBeat === 0;
        plateBeats++; shotBeats++; figureBeats++;
        shake = Math.max(shake, 0.25 * p);
        if (rise > 1.3 && dropArmed && energy > 0.28 && sinceDrop > 12) { dropArmed = false; drop(); }
        if (darkBeats > 0) darkBeats--;
        // on the bar, or a little late when the bar is not known
        const due = (n: number, count: number) => count >= (one ? n : n + 3);
        const hold = energy > 0.45 && audio.beat.bpm < 150 ? 4 : 8;
        if (due(80, plateBeats) && darkBeats <= 0) leavePlate();
        else if (due(SHOTS[shotIdx].beats, shotBeats)) cut();
        else if (due(hold, figureBeats)) switchFigure();
      } else if (figureTime > 5) switchFigure(); // calm music: a new figure on an accent
    }
    if (audio.onsets.snare.hit && !calm && audio.onsets.snare.strength > 0.5) {
      const spots = plate().lines[figure], s = spots[Math.floor(rnd(0, spots.length))];
      const k = 0.92 / Math.max(0.3, Math.hypot(s[0] / plate().spec.hx, s[1] / plate().spec.hy));
      blow(s[0] * k, s[1] * k, Math.min(0.75, 0.3 + 0.3 * audio.onsets.snare.strength * sens));
    }
    if (calm && !audio.silent && figureTime > 10) switchFigure();
    if (calm) {
      darkBeats = Math.min(darkBeats, sinceDrop > 6 ? 0 : 99);
      if (shotTime > 18 / Math.max(0.3, speed)) cut();
      if (plateTime > 75) leavePlate();
    }

    pulse *= tau(audio.beat.period > 0 ? clamp(audio.beat.period * 0.32, 0.09, 0.18) : 0.18); // gone before the next beat
    shake *= tau(0.2);
    boost *= tau(0.7);
    slow *= tau(0.5);
    const wantDark = lockedDark || darkBeats > 0 ? 1 : 0;
    dark += (wantDark - dark) * (1 - tau(wantDark ? 0.07 : 0.6));
    for (const w of waves) { w.age += dt; if (w.age > 1.1) w.s = 0; }
    listen(audio, dt);

    figureTime += dt; plateTime += dt; shotTime += dt;
    mixF = Math.min(1, mixF + dt / 0.3);
    secondW += ((second === figure || calm ? 0 : 0.22) - secondW) * (1 - tau(0.5));
    flexPhase = (flexPhase + dt * speed * (5 + 9 * energy)) % TAU;
    sweep = (sweep + dt * speed * (0.06 + 0.14 * energy)) % TAU;
    turned += dt * speed * 0.1 * (0.5 + energy);

    // another plate: through black, with a fresh pour of sand
    if (nextPlate >= 0) {
      fade -= dt / 0.6;
      if (fade <= 0) {
        fade = 0;
        plateIdx = nextPlate;
        nextPlate = -1;
        plateTime = plateBeats = figureBeats = figureTime = 0;
        restart = true;
        setShot(Math.max(0, lockedShot));
      }
    } else fade = Math.min(1, fade + dt / 0.9);
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, simDt: number, scale: number, hue: number, silent: boolean) {
    const { spec, steep, rim } = plate(), s = SHOTS[shotIdx];
    const e = smooth(Math.min(1, shotTime / 12));
    const el = ((s.el + (s.close ? 4 : 5) * Math.sin(time * 0.11) - (s.name === 'top' ? 0 : 3 * e)) * Math.PI) / 180;
    const az = turn + drift * 0.35 * Math.tanh(turned) + (aspect < 1 ? Math.PI / 2 : 0); // narrow screens turn the plate on its side
    const reach = (x: number, y: number) => rim.reduce((m, p) => Math.max(m, Math.abs(p[0] * x + p[1] * y)), 0);
    const halfW = reach(Math.cos(az), Math.sin(az)), halfH = reach(-Math.sin(az), Math.cos(az));
    const fit = (Math.max(halfH * Math.max(0.55, Math.sin(el)), halfW / aspect) * s.fit * (1 - 0.06 * e)) / clamp(scale, 0.5, 3);
    const dist = s.focal * fit * (1 - 0.015 * pulse);
    const jolt = shake * 0.006 * dist;
    const look: V3 = s.close ? [aim[0] + 0.03 * drift * shotTime * fit, aim[1], 0.01] : [jolt * Math.sin(time * 61), jolt * Math.cos(time * 53), 0];
    const back: V3 = [Math.cos(el) * Math.sin(az), -Math.cos(el) * Math.cos(az), Math.sin(el)];
    const R: V3 = [Math.cos(az), Math.sin(az), 0];
    const F: V3 = [-back[0], -back[1], -back[2]];
    const Up: V3 = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]];
    const la = sweep * 0.5 + 2.3, le = spec.name === 'glass' ? 0.6 : 0.42;
    const exposure = spec.exposure * lerp(1, 1.25, dark) * (1 + lerp(0.2, 0.45, dark) * pulse);
    const flex = ((0.05 * Math.min(1, level * 1.4) + 0.12 * pulse) * Math.sin(flexPhase)) / Math.max(1, steep[figure]);
    const vibration = Math.min(1.1, (silent ? 0.35 : 0.1 + 0.3 * level) * (1 - hush) + 0.65 * pulse + 0.06 * hat + 0.4 * boost);
    U.set([W, H, aspect, time % 1000], 0);
    U.set([look[0] + back[0] * dist, look[1] + back[1] * dist, look[2] + back[2] * dist, s.focal], 4);
    U.set([...R, frameNo], 8);
    U.set([...Up, s.aperture], 12);
    U.set([...F, dist], 16);
    U.set([spec.hx, spec.hy, plateIdx, 0.0027 * Math.sqrt(spec.hx * spec.hy)], 20);
    const lh = Math.sqrt(1 - le * le);
    U.set([Math.cos(la) * lh, Math.sin(la) * lh, le, dark], 24);
    U.set([simDt, vibration, GRAVITY, TABLE], 28);
    U.set([flex, hat, level, pulse], 32);
    const m = smooth(mixF);
    U.set([m, 1 - m, secondW, 0], 36);
    U.set([figure, previous, second, 0], 40);
    U.set([...spec.sand, smooth(clamp(fade))], 44);
    U.set([...GLOWS[glow][0], exposure], 48);
    U.set([...GLOWS[glow][1], lerp(0.16, 0.2, dark)], 52);
    U.set([restart ? 1 : 0, throwUp, lean * R[0], lean * R[1]], 56);
    const h = (hue / 360) * TAU;
    U.set([0.5 * Math.sin(sweep), 0.045, Math.cos(h), Math.sin(h)], 60);
    waves.forEach((w, i) => U.set([w.x, w.y, w.age, w.s], 64 + i * 4));
  }

  // --- drawing ---------------------------------------------------------------------------------
  /** The grains as points into a target, added up or over each other. */
  function points(fbo: WebGLFramebuffer, w: number, h: number, p: typeof prog.grain, textures: WebGLTexture[], count: number, add: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    passes.use(p);
    textures.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
    if (add) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.disable(gl.BLEND);
  }

  return app.instance({
    resize: build,

    metadata: () => { if (plateTime > 20) leavePlate(); }, // another track, another plate

    frame({ audio, settings, dt, time }) {
      if (time > 3) adapt(dt);
      if (!sceneT) return;
      frameNo = (frameNo + 1) % 65536;
      readAudio(audio, settings.sensitivity, settings.speed, dt);
      // a drop is seen in slow motion
      const simDt = Math.min(dt, 1 / 30) * clamp(0.5 + 0.5 * settings.speed, 0.4, 1.6) * (1 - 0.62 * Math.min(1, slow));
      writeUniforms(time, simDt, settings.scale, settings.hueShift, audio.silent);
      ubo.upload();
      const { figures, outline, spec } = plate();

      passes.draw(fieldT, prog.field, [figures]);
      const old = states[now], next = states[(now = 1 - now)];
      passes.draw({ fbo: next.fbo, tex: next.pos, w: SIDE, h: SIDE }, prog.sim, [outline, old.pos, old.vel, fieldT.tex, heapT.tex]);
      restart = false;

      // the heaps and the shadows take turns: a frame late does not show
      const heaps = frameNo % 2 === 0;
      passes.use(prog.splat);
      gl.uniform1f(prog.splat.loc('uShadow'), heaps ? 0 : 1);
      if (heaps) {
        points(heapRaw.fbo, HEAP, HEAP, prog.splat, [next.pos, next.vel], SIDE * SIDE, true);
        // grains per texel to the height of the heap
        passes.use(prog.blur);
        gl.uniform3f(prog.blur.loc('uStep'), 1 / HEAP, 0, 1);
        passes.draw(heapHalf, prog.blur, [heapRaw.tex]);
        gl.uniform3f(prog.blur.loc('uStep'), 0, 1 / HEAP, 0.0052 / (spec.hx * spec.hy));
        passes.draw(heapT, prog.blur, [heapHalf.tex]);
      } else points(shadowT.fbo, SHADOW, SHADOW, prog.splat, [next.pos, next.vel], SIDE * SIDE, true);

      passes.draw(sceneT, prog.plate, [outline, fieldT.tex, shadowT.tex, heapT.tex, noiseT]);
      points(sceneT.fbo, W, H, prog.grain, [outline, next.pos, next.vel, heapT.tex], Math.round(SIDE * SIDE * QUALITY[quality][0]), false);

      passes.use(prog.down);
      gl.uniform1f(prog.down.loc('uThreshold'), lerp(1.1, 0.2, dark));
      passes.draw(downs[0], prog.down, [sceneT.tex]);
      gl.uniform1f(prog.down.loc('uThreshold'), 0);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.draw(null, prog.final, [sceneT.tex, ups[0].tex, noiseT]);
    },

    dispose() {
      for (const t of [...targets, ...fixed]) deleteTarget(gl, t);
      gl.deleteTexture(noiseT);
      for (const s of states) { gl.deleteFramebuffer(s.fbo); gl.deleteTexture(s.pos); gl.deleteTexture(s.vel); }
      for (const p of plates) { gl.deleteTexture(p.figures); gl.deleteTexture(p.outline); }
    },
  });
};

export default CymaticsClaude;
