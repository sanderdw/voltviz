/**
 * Cymatics Sand Plate: 262,144 grains of sand on a plate that is being played
 * (raw WebGL2 + GLSL, no library).
 *
 * The figures are not drawn, they are solved: at start-up the vibration modes of four free plates
 * are computed with the method Walter Ritz published in 1909 for exactly this problem, Chladni's
 * figures. That is why the plate can have any shape: a brass tongue drum, a vinyl record, a
 * glass radio dial, and the spruce top of a violin (violin makers still test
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
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type GL, type Target } from '../lib/webgl2';
import { modeShape, plateModes, type PlateShape } from '../lib/plateModes';
import { choice, toggle } from '../lib/options';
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

const float PIN_RADIUS = 0.021, PIN_SHAFT = 0.063;

// Trace towards the camera from the label or a grain. The top hemisphere
// joins the straight shaft at its equator, so the tip never overhangs.
bool spindleHit(vec3 p, vec3 view, out vec3 hit) {
  vec3 q = p - vec3(0.0, 0.0, PIN_SHAFT);
  float b = dot(q, view);
  float h = b * b + PIN_RADIUS * PIN_RADIUS - dot(q, q);
  if (h >= 0.0) {
    float t = sqrt(h) - b;
    hit = p + t * view;
    if (t >= 0.0 && hit.z >= PIN_SHAFT) return true;
  }
  float a = dot(view.xy, view.xy);
  b = dot(p.xy, view.xy);
  h = b * b + a * (PIN_RADIUS * PIN_RADIUS - dot(p.xy, p.xy));
  if (h < 0.0 || a < 1e-8) return false;
  float t = (sqrt(h) - b) / a;
  hit = p + t * view;
  return t >= 0.0 && hit.z >= 0.0 && hit.z <= PIN_SHAFT;
}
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
    // The spindle keeps the center clear without changing the disc's vibration modes.
    if (u.plate.z == 1.0 && q.z >= 0.0 && length(q.xy) < PIN_RADIUS + r) {
      vec3 delta = vec3(q.xy, max(q.z - PIN_SHAFT, 0.0));
      float d = length(delta);
      if (d < PIN_RADIUS + r) {
        vec3 n = d > 1e-7 ? delta / d : vec3(1.0, 0.0, 0.0);
        q += n * (PIN_RADIUS + r - d);
        v -= n * (1.3 * min(dot(v, n), 0.0));
      }
    }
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
uniform sampler2D labelT;
uniform bool uRemoteLabel;
uniform float uNeedle;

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

float stripe(float d, float halfWidth) {
  return 1.0 - smoothstep(halfWidth - gPx * 0.6, halfWidth + gPx * 0.6, abs(d));
}

// A turned metal knob with a fluted edge and a brushed face.
vec3 knob(vec2 p, float r, vec3 tint, vec3 L, vec3 base) {
  float d = length(p);
  base *= 0.25 + 0.75 * smoothstep(r, r * 1.7, length(p + L.xy * r * 0.4));
  if (d >= r) return base;
  float a = atan(p.y, p.x);
  float flute = 0.48 + 0.45 * sin(a * 54.0);
  float brush = 0.1 * noise(vec2(d, 0.0), 180.0);
  float sun = abs(dot(p / max(d, 0.001), L.xy));
  float shine = 0.07 + 0.5 * pow(sun, 6.0) + brush;
  if (d > 0.83 * r) shine = (0.18 + flute) * (0.14 + 1.6 * sun * sun);
  return tint * (shine + 0.8 * stripe(d - 0.83 * r, 0.003));
}

// Intersect the tuning knob's cap and cylindrical side from the top of the cabinet.
vec3 tuningKnob(vec2 p, vec2 ray, vec3 L, vec3 base) {
  const float r = 0.146;
  const vec3 brass = vec3(0.93, 0.53, 0.17);
  vec2 top = p + ray * 0.068;
  if (length(top) < r) return knob(top, r, brass, L, base);
  float a = max(dot(ray, ray), 0.00001);
  float b = dot(p, ray);
  float disc = b * b - a * (dot(p, p) - r * r);
  if (disc > 0.0) {
    float z = (sqrt(disc) - b) / a;
    if (z > 0.0 && z < 0.068) {
      vec2 n = (p + ray * z) / r;
      float flute = 0.6 + 0.38 * sin(54.0 * atan(n.y, n.x));
      return brass * flute * (0.13 + max(0.0, dot(n, L.xy))) * (0.42 + 8.0 * z);
    }
  }
  return base * (0.18 + 0.82 * smoothstep(r, r + 0.086, length(p + L.xy * 0.072)));
}

// Shadow and reflection bands along the parked pickup arm, to the right of the record.
vec3 turntable(vec2 p, vec3 L, vec3 base) {
  float r = length(p);
  if (r < 1.075) {
    float a = atan(p.y, p.x);
    float knurl = 0.56 + 0.44 * sin(a * 360.0);
    float shine = pow(abs(cos(a + 0.9 + u.misc2.x)), 8.0);
    return vec3(0.9, 0.73, 0.54) * (0.12 + shine) *
      (0.08 + stripe(r - 1.042, 0.019) * knurl + stripe(r - 1.015, 0.003) + stripe(r - 1.066, 0.004));
  }
  base *= 0.4 + 0.6 * smoothstep(1.075, 1.19, r);
  vec2 arm = p - vec2(1.25, 0.68);
  arm.x -= arm.y * 0.095;
  if (arm.y < 0.0 && arm.y > -1.07) {
    base *= 1.0 - 0.75 * stripe(arm.x - 0.055, 0.036);
    float band = stripe(arm.x + 0.011, 0.004) + 0.36 * stripe(arm.x - 0.015, 0.003);
    base = mix(base, vec3(0.9, 0.82, 0.74) * (0.055 + band), stripe(arm.x, 0.026));
  }
  vec2 head = arm + vec2(0.0, 1.12);
  if (abs(head.x) < 0.061 && abs(head.y) < 0.129) {
    base = vec3(0.022) + vec3(0.21, 0.115, 0.05) * stripe(head.x + 0.056, 0.003);
    base += vec3(0.5) * stripe(length(vec2(abs(head.x) - 0.033, head.y + 0.04)), 0.009);
  }
  return knob(arm, 0.148, vec3(0.47, 0.4, 0.32), L, base);
}

// Each overlapping hammer blow leaves a shallow cup with a glint on one lip.
vec2 hammer(vec2 p) {
  vec2 q = p * 33.0 + vec2(noise(p, 9.0), noise(p + 1.0, 9.0)) * 1.6;
  vec2 dent = vec2(0.0);
  for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) {
    vec2 cell = floor(q) + vec2(i, j);
    vec3 h = rand3(uvec3(ivec2(cell) + 128, 12));
    vec2 v = cell + (h.xy - 0.5) * 0.46 - q;
    float d = dot(v, v) / (0.27 + 0.23 * h.z);
    dent += v * (1.0 - smoothstep(0.61, 1.0, d));
  }
  return dent * (1.0 - smoothstep(0.008, 0.028, gPx));
}

vec3 drum(vec2 p, float sd, vec3 N, vec3 rd, vec3 L, float sh) {
  // Dents break up the reflection. The high spots are rubbed bright and the valleys tarnish.
  float mottling = noise(p, 4.0) * 0.55 + noise(p, 13.0) * 0.28 + noise(p, 48.0) * 0.17;
  vec2 dents = hammer(p);
  float grain = noise(p, 260.0);
  vec3 n = normalize(N + vec3(dents * 0.36 + (grain - 0.5) * 0.08, 0.0));
  vec3 R = reflect(rd, n);
  vec3 bronze = mix(vec3(0.24, 0.079, 0.018), vec3(0.93, 0.48, 0.105), smoothstep(0.02, 0.96, mottling));
  float dl = max(0.0, dot(L, n));
  float polish = pow(max(0.0, dot(R, L)), 10.0);
  vec3 c = bronze * (vec3(1.0, 0.84, 0.64) * (0.085 + 0.61 * dl + 1.5 * polish) + room(R) * 0.48);
  c += vec3(1.0, 0.56, 0.18) * stripe(sd + 0.009, 0.002) * dl;
  return c * (0.77 + 0.43 * grain) * (0.21 + 0.79 * sh);
}

vec3 spindleSilver(vec3 hit, vec3 rd, vec3 key, float pixelWidth) {
  vec3 n = normalize(vec3(hit.xy, max(0.0, hit.z - PIN_SHAFT)));
  vec3 R = reflect(rd, n);
  // The straight sides reflect below the horizon. Wrap two tall studio lights
  // around the shaft and let the rounded tip pick up the overhead boxes.
  vec2 right = u.camR.xy;
  vec2 az = vec2(dot(R.xy, right), dot(R.xy, vec2(right.y, -right.x))) / max(length(R.xy), 0.001);
  float sweep = u.misc2.x;
  float a = length(az - normalize(vec2(-0.88 + sweep, 0.69)));
  float b = length(az - normalize(vec2(0.94, -0.25 + 0.6 * sweep)));
  float blur = 0.08 + min(0.2, pixelWidth / PIN_RADIUS);
  float cool = 2.6 * (1.0 - smoothstep(0.22 - blur, 0.22 + blur, a)) + 0.42 * exp(-2.2 * a * a);
  float warm = 1.5 * (1.0 - smoothstep(0.14 - blur, 0.14 + blur, b)) + 0.18 * exp(-3.0 * b * b);
  vec3 studio = vec3(0.82, 0.91, 1.0) * cool + vec3(1.0, 0.93, 0.81) * warm;
  vec3 overhead = room(R) + key * 1.8 * pow(max(0.0, dot(R, u.light.xyz)), 36.0);
  float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 3.0);
  vec3 silver = vec3(0.032, 0.036, 0.042) + 0.65 * rim + mix(studio, overhead, smoothstep(-0.1, 0.42, R.z));
  return silver * (0.2 + 0.8 * smoothstep(0.0, 0.018, hit.z));
}

vec3 record(vec2 p, vec3 R, float dl, float fres, float sh, inout float reveal) {
  float r = length(p);
  vec2 radial = p / max(r, 0.001);
  // A pair of narrow highlights across the grooves. Fade the finest cuts out before they alias.
  vec2 axis = normalize(vec2(0.76, -0.65 + u.misc2.x) + R.xy * 0.5);
  float fan = pow(abs(dot(axis, radial)), 30.0);
  float grooves = 0.75 + 0.43 * sin(r * 1390.0) * (1.0 - smoothstep(0.001, 0.003, gPx));
  float bands = stripe((fract(r * 6.2) - 0.5) / 6.2, 0.0056);
  grooves *= (0.45 + noise(vec2(r, 0.0), 430.0)) * (1.0 - 0.75 * bands);
  vec3 c = vec3(0.005, 0.004, 0.005) + room(R) * (0.026 + 0.5 * fres);
  c += vec3(0.104, 0.154, 0.21) * fan * grooves + vec3(0.007) * grooves;
  c += vec3(0.065) * (stripe(r - 0.981, 0.003) + stripe(r - 0.355, 0.002));
  if (r < 0.315) {
    float paper = noise(p, 18.0) * 0.55 + noise(p, 190.0) * 0.45;
    c = mix(vec3(0.28, 0.022, 0.009), vec3(0.99, 0.156, 0.038), paper);
    // Print the cover on the paper, leaving a narrow rim around the artwork.
    float lod = log2(max(1.0, gPx * float(textureSize(labelT, 0).x) / 0.58));
    vec2 printPos = u.res.z < 1.0 ? vec2(p.y, -p.x) : p;
    vec4 ink = textureLod(labelT, 0.5 + printPos * vec2(1.0, -1.0) / 0.58, lod);
    float mask = stripe(r, 0.29);
    c = mix(c, ink.rgb * (0.8 + 0.4 * paper), ink.a * mask);
    if (uRemoteLabel) c *= 1.0 - mask;
    c *= 0.22 + 0.68 * dl;
    c += vec3(0.44, 0.25, 0.073) * (stripe(r - 0.29, 0.002) + stripe(r - 0.081, 0.002)) * paper;
    vec2 shadow = -u.light.xy * PIN_SHAFT / u.light.z;
    float along = clamp(dot(p, shadow) / dot(shadow, shadow), 0.0, 1.0);
    float d = length(p - shadow * along) - PIN_RADIUS;
    float shade = (0.36 + 0.64 * smoothstep(-0.006, 0.007 + 0.025 * along, d))
                * (0.18 + 0.82 * smoothstep(PIN_RADIUS, PIN_RADIUS + 0.012, r));
    c *= shade;
    // Let the browser composite display-only artwork under the paper, shadows and sand.
    if (uRemoteLabel) reveal = mask * shade * (0.25 + 0.75 * sh) * clamp(0.65 + 0.35 * dl + 0.15 * paper, 0.0, 1.0);
  }
  return c * (0.25 + 0.75 * sh);
}

vec3 radio(vec2 p, float sd, vec3 rd, vec3 R, float fres, float sh) {
  // The face, red pointer and scale sit at different depths beneath the grains.
  vec2 ray = rd.xy / sqrt(1.52 * 1.52 - dot(rd.xy, rd.xy));
  vec2 face = p + ray * 0.085;
  float v = noise(face, 5.0) * 0.6 + noise(face, 124.0) * 0.4;
  vec3 c = vec3(0.006, 0.057, 0.046) * (0.46 + 0.86 * v);
  float edge = -sd;
  c *= (0.48 + 0.52 * smoothstep(0.03, 0.26, edge));
  vec2 needle = p + ray * 0.042;
  float x = needle.x - uNeedle - 0.12 * needle.y;
  c *= 1.0 - 0.45 * stripe(x - 0.04, 0.016);
  c = mix(c, vec3(0.56, 0.024, 0.009) + vec3(0.34, 0.09, 0.04) * stripe(x + 0.007, 0.002), stripe(x, 0.012));
  vec2 scale = abs(p + ray * 0.016);
  float tick = abs(fract(scale.x * 32.0 + 0.5) - 0.5) / 32.0;
  float major = stripe((fract(scale.x * 8.0 + 0.5) - 0.5) / 8.0, 0.0075);
  float lengthY = 0.016 + 0.019 * major;
  if (scale.x < 0.952) c += vec3(0.73, 0.49, 0.22) * stripe(tick, 0.0017 + major * 0.0007)
      * stripe(scale.y - 0.745 + lengthY, lengthY);
  c *= 0.45 + 0.55 * sh;
  c *= 0.52 + 0.48 * sandShadow(face + u.light.xy * 0.065);
  c = mix(c, vec3(0.03, 0.21, 0.16) * (0.45 + 0.55 * sin(edge * 195.0)), stripe(edge - 0.04, 0.018));
  float lamp = length(vec2(abs(p.x) - u.plate.x + 0.085, p.y));
  c += vec3(1.0, 0.56, 0.15) * (3.4 * exp(-lamp * 29.0) + 0.44 * exp(-lamp * 5.7)) * (1.0 + u.mus.w * 0.7);
  c += room(R) * (0.029 + 0.46 * fres);
  if (edge < 0.025) c = vec3(0.86, 0.48, 0.15) * (0.12 + 0.55 * stripe(edge - 0.017, 0.003) + room(R));
  return c;
}

void main() {
  vec2 q = vec2(vUv.x * 2.0 - 1.0, 1.0 - vUv.y * 2.0) * vec2(u.res.z, 1.0);
  vec3 ro = u.camP.xyz, rd = normalize(u.camF.xyz * u.camP.w + u.camR.xyz * q.x + u.camU.xyz * q.y);
  float mat = u.plate.z, dark = u.light.w, lit = 1.0 - dark;
  float reveal = 0.0;
  vec3 L = u.light.xyz, col = vec3(0.0);
  vec3 key = vec3(1.0, 0.86, 0.68) * 2.1;
  float t = -ro.z / min(rd.z, -1e-3);
  vec3 p = ro + rd * t;
  float sd = outline(p.xy);
  float pixelWidth = t / (u.camP.w * u.res.y * 0.5);
  float px = pixelWidth / max(-rd.z, 0.25);

  gPx = px;

  // the table, seen past the plate
  if (sd > -px) {
    float T = u.sim.w;
    vec2 tp = ro.xy + rd.xy * (-(ro.z + T) / min(rd.z, -1e-3));
    vec2 sp = tp + L.xy / L.z * T;
    float under = smoothstep(-0.16, 0.2, outline(sp)) * (0.35 + 0.65 * smoothstep(-0.35, 0.35, outline(tp)));
    float pool = exp(-dot(tp, tp) * 0.16);
    vec3 tableC;
    if (mat > 2.5) {
      tableC = wood(tp * 0.5 + 3.0, vec3(0.075, 0.034, 0.016), vec3(0.028, 0.012, 0.006), 5.0, 6.0);
    } else if (mat > 0.5) {
      vec2 burl = tp + 0.19 * noise(tp, 3.4) + 0.053 * noise(tp, 12.0);
      tableC = wood(burl, vec3(0.091, 0.033, 0.014), vec3(0.042, 0.012, 0.005), 28.0, 18.0);
      tableC *= 0.41 + 0.95 * noise(burl, vec2(5.5, 65.0));
      if (mat < 1.5) tableC = turntable(tp, L, tableC);
      else {
        vec2 center = vec2(sign(tp.x) * 1.32, -0.75);
        tableC = tuningKnob(tp - center, rd.xy / min(rd.z, -0.001), L, tableC);
      }
    } else tableC = vec3(0.019, 0.025, 0.042);
    tableC *= 0.75 + 0.5 * noise(tp, 130.0) * noise(tp, 41.0);
    col = tableC * key * L.z * 1.5 * under * pool * (lit + 0.05);
    col += tableC * u.glowA.rgb * dark * (0.25 + u.mus.z) * exp(-dot(tp, tp) * 0.6);
  }

  // the edge of the plate
  float thick = mat > 2.5 ? 0.035 : mat > 1.5 ? 0.065 : mat > 0.5 ? 0.026 : 0.125;
  if (sd > -px) {
    vec2 slide = rd.xy / min(rd.z, -1e-3) * -thick;
    for (int i = 1; i <= 5; i++) {
      vec2 e = p.xy + slide * float(i) / 5.0;
      if (outline(e) < 0.0) {
        vec2 n = normalize(vec2(outline(e + vec2(0.01, 0.0)) - outline(e - vec2(0.01, 0.0)), outline(e + vec2(0.0, 0.01)) - outline(e - vec2(0.0, 0.01))) + 1e-5);
        float dl = max(0.0, dot(n, L.xy)) * 1.4 + 0.08;
        vec3 c = mat > 2.5 ? vec3(0.46, 0.24, 0.09) : mat > 1.5 ? vec3(0.66, 0.35, 0.095) : mat > 0.5 ? vec3(0.045) : vec3(0.48, 0.192, 0.048);
        col = c * dl * key * 0.4;
        if (mat < 0.5) col *= (0.9 - 0.14 * float(i)) * (0.5 + noise(e, 69.0));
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
    if (mat < 0.5) {
      c = drum(p.xy, sd, N, rd, L, sh);
    } else if (mat < 1.5) {
      c = record(p.xy, R, dl, fres, sh, reveal);
    } else if (mat < 2.5) {
      c = radio(p.xy, sd, rd, R, fres, sh);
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
  if (mat == 1.0 && length(p.xy) < 0.6) {
    vec3 hit;
    if (spindleHit(p, -rd, hit)) {
      reveal = 0.0;
      col = spindleSilver(hit, rd, key, pixelWidth) * lit;
    }
  }
  fragColor = vec4(min(col, vec3(12.0)), 1.0 - reveal * lit);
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
  if (!hide && u.plate.z == 1.0 && p.z < PIN_SHAFT + PIN_RADIUS && length(p.xy) < 0.6) {
    vec3 hit;
    hide = spindleHit(p, normalize(-rel), hit);
  }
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
  if (mat < 0.5) base *= (0.55 + 0.9 * id2) * (id3 > 0.94 ? vec3(2.9, 2.1, 1.7) : vec3(1.0));
  else if (mat < 1.5) base *= 0.24 + 1.1 * id2;
  else base *= 0.45 + 1.1 * id3;
  if (below > 0.5) {
    diff = L.z * 0.6 * smoothstep(-0.1, 0.15, outline(p.xy + L.xy / L.z * (-p.z)));
    if (B.w > 1.0) cover *= smoothstep(1.0, 1.6, B.w);
  }
  vec3 fill = vec3(0.10, 0.12, 0.16) * (0.5 + 0.5 * depthIn);
  vec3 col = base * (key * diff + fill);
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
  vec4 scene = textureLod(sceneT, vUv, 0.0);
  vec3 c = scene.rgb + textureLod(bloomT, vUv, 0.0).rgb * u.glowB.w;
  vec2 hue = u.misc2.zw;
  c = max(c * hue.x + cross(vec3(0.57735), c) * hue.y + vec3(dot(c, vec3(1.0 / 3.0))) * (1.0 - hue.x), 0.0);
  c *= u.glowA.w * (1.0 - 0.55 * smoothstep(0.1, 1.0, dot(q, q)));
  c = pow(film(c), vec3(1.0 / 2.2));
  float n = textureLod(noiseT, vUv * u.res.xy * 0.75 / 256.0 + fract(u.camR.w * vec2(0.754877, 0.569840)), 0.0).r - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.misc2.y * (0.5 + 1.5 * y * (1.0 - y));
  fragColor = vec4(c * u.sand.w, mix(1.0, scene.a, u.sand.w));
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

// Two tongues per edge. Each cut wraps around a rounded tip, then tapers towards the rim.
const DRUM_X = 1.12, DRUM_Y = 0.94;
function tongueCut(along: number, across: number, length: number): number {
  if (along < 0) return Math.abs(Math.hypot(along, across) - 0.065) - 0.017;
  const t = Math.min(1, along / length);
  return Math.hypot(along - length * t, Math.abs(across) - 0.065 - 0.031 * t) - (0.017 - 0.007 * t);
}

function drumOutline(x: number, y: number): number {
  x = Math.abs(x);
  y = Math.abs(y);
  const r = 0.46, dx = x - DRUM_X + r, dy = y - DRUM_Y + r;
  const body = Math.hypot(Math.max(0, dx), Math.max(0, dy)) + Math.min(0, Math.max(dx, dy)) - r;
  return Math.max(body, -tongueCut(x - 0.64, y - 0.19, 0.38), -tongueCut(y - 0.56, x - 0.2, 0.29));
}

const DIAL_X = 1.47, DIAL_Y = 0.83;
const PLATES: PlateSpec[] = [
  { name: 'brass', hx: DRUM_X, hy: DRUM_Y, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.037, 0.025, 0.023], exposure: 1.05,
    outline: drumOutline },
  { name: 'lacquer', hx: 1, hy: 1, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.68, 0.238, 0.037], exposure: 1.1,
    outline: (x, y) => Math.hypot(x, y) - 1 },
  { name: 'glass', hx: DIAL_X, hy: DIAL_Y, symmetricX: true, stiffness: METAL, degree: 16, sand: [0.72, 0.558, 0.37], exposure: 0.95,
    outline: (x, y) => Math.max(Math.abs(y) - DIAL_Y, (Math.abs(x) - DIAL_X) * 0.8660254 + Math.abs(y) * 0.5) },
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

/** Local covers are textures. Cross-origin covers can be displayed by the browser even when
 * their server does not allow WebGL to read the pixels. Project those behind the canvas. */
function recordLabel(gl: GL, canvas: HTMLCanvasElement) {
  const tex = gl.createTexture()!;
  let requested = '';
  let pending: HTMLImageElement | null = null;
  let remote: HTMLImageElement | null = null;

  function clear() {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }
  clear();
  setSampling(gl, 'trilinear');

  function cancel() {
    if (pending) pending.onload = pending.onerror = null;
    pending = null;
    remote?.remove();
    remote = null;
  }

  function update(url: string) {
    if (url === requested) return;
    cancel();
    requested = url;
    clear();
    if (!url) return;
    let source: URL;
    try { source = new URL(url, document.baseURI); } catch { return; }
    const external = source.protocol !== 'data:' && source.origin !== location.origin;
    const image = new Image();
    pending = image;
    if (!external) image.crossOrigin = 'anonymous';
    image.onerror = cancel;
    image.onload = () => {
      cancel();
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      if (!side || gl.isContextLost()) return;
      if (external) {
        image.alt = '';
        image.style.cssText = 'position:absolute;left:50%;top:50%;margin:-256px;width:512px;height:512px;max-width:none;object-fit:cover;pointer-events:none';
        canvas.before(image);
        remote = image;
        return;
      }
      const square = document.createElement('canvas');
      square.width = square.height = Math.min(side, 512);
      const ctx = square.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
        side, side, 0, 0, square.width, square.height);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, square);
      gl.generateMipmap(gl.TEXTURE_2D);
    };
    image.src = url;
  }

  return { tex, update, get remote() { return remote; }, dispose() { cancel(); gl.deleteTexture(tex); } };
}

/** Project a 512px square onto the record's 0.58-unit label with the same perspective as
 * the grain shader. The fourth row supplies the perspective divide, in camera space. */
function projectLabel(image: HTMLImageElement, height: number, focal: number, portrait: boolean,
  camera: V3, right: V3, up: V3, forward: V3) {
  const scale = height * focal / 2;
  const unit = 0.58 / 512;
  const dot = (v: V3) => v[0] * camera[0] + v[1] * camera[1] + v[2] * camera[2];
  const axis = (i: number, sign: number) => [
    right[i] * scale * unit * sign, -up[i] * scale * unit * sign, 0, forward[i] * unit * sign,
  ];
  const matrix = [
    ...axis(portrait ? 1 : 0, 1), ...axis(portrait ? 0 : 1, portrait ? 1 : -1),
    0, 0, 1, 0, -dot(right) * scale, dot(up) * scale, 0, -dot(forward),
  ];
  image.style.transform = `matrix3d(${matrix.join(',')})`;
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
/** The notes that pick a figure: 110 Hz up to four octaves higher. */
const NOTES = 48, LOWEST = 110;

// ---------------------------------------------------------------------------------------------

const Cymatics: VisualizerFactory = async ({ container, metadata: initialMetadata }) => {
  const app = await startGL(container, 'cymatics', {
    field: { fs: FIELD_FS, textures: ['figT'] },
    sim: { fs: SIM_FS, textures: ['sdfT', 'posT', 'velT', 'fieldT', 'heapT'] },
    splat: { vs: SPLAT_VS, fs: SPLAT_FS, textures: ['posT', 'velT'] },
    blur: { fs: BLUR_FS, textures: ['src'] },
    plate: { fs: PLATE_FS, textures: ['sdfT', 'fieldT', 'shadowT', 'heapT', 'noiseT', 'labelT'] },
    grain: { vs: GRAIN_VS, fs: GRAIN_FS, textures: ['sdfT', 'posT', 'velT', 'heapT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    final: { fs: FINAL_FS, screen: true, textures: ['sceneT', 'bloomT', 'noiseT'] },
  }, UNIFORM_FLOATS, { alpha: true });
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // `?plate=`, `?shot=`, `?figure=` and `?dark=1` hold a choice (tuning, preview capture)
  const params = new URLSearchParams(window.location.search);
  const lockedPlate = PLATES.findIndex(p => p.name === params.get('plate'));
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    shotBeats = 0;
    if (i >= 0 && i !== shotIdx) setShot(i);
  });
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
  canvas.style.position = 'relative';
  const label = recordLabel(gl, canvas);
  const fixed = [fieldT, heapRaw, heapHalf, heapT, shadowT];

  let W = 2, H = 2, fullW = 2, fullH = 2, aspect = 1;
  let targets: Target[] = [];
  let sceneT: Target | null = null;
  let remoteLabel = false, cssHeight = 1;
  let downs: Target[] = [], ups: Target[] = [];
  let quality = 0, slowT = 0, slowN = 0, before = 0, inVain = 0, settled = false;

  function createScene() {
    if (sceneT) deleteTarget(gl, sceneT);
    // Only the scene needs alpha for display-only covers. Keep the bloom buffers compact.
    return remoteLabel ? createTarget(gl, W, H, 'rgba16f') : createHdr(gl, W, H);
  }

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
    sceneT = createScene();
    downs = [2, 4, 8, 16, 32].map(tex);
    ups = [2, 4, 8, 16].map(tex);
  }

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    cssHeight = cssH;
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
  let shotIdx = Math.max(0, views.index), shotBeats = 0, shotTime = 0, panTime = 0;
  let aim: V2 = [0, 0], turn = 0, turned = 0, drift = 1;
  let energy = 0, level = 0, hush = 0, pulse = 0, hat = 0, lean = 0, flexPhase = 0, sweep = 0, boost = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, dropArmed = true, sinceDrop = 99, throwUp = 0, slow = 0;
  let dark = lockedDark ? 1 : 0, darkBeats = 0, glow = Math.floor(rnd(0, GLOWS.length)), frameNo = 0, shake = 0;
  const waves = Array.from({ length: WAVES }, () => ({ x: 0, y: 0, age: 9, s: 0 }));
  let waveAt = 0;
  const heard = new Float32Array(NOTES);
  let needle = 0.38, nextTongue = 0;
  let track = initialMetadata;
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
    shotBeats = shotTime = panTime = 0;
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
    if (views.held) return;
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
      if (!views.held) cut(true);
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
    if (!views.held) setShot(Math.random() < 0.6 ? 1 : 2);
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
    let strongest = 0;
    for (let n = 0; n < NOTES; n++) {
      const f = LOWEST * 2 ** (n / 12) * perHz;
      const a = Math.floor(f * 0.975), b = Math.ceil(f * 1.025), r = Math.ceil(f * 0.12);
      let top = 0, around = 0;
      for (let i = a; i <= b; i++) top = Math.max(top, s[i] ?? 0);
      for (let i = a - r; i <= b + r; i++) around += s[i] ?? 0;
      const out = audio.silent ? 0 : Math.max(0, top - around / (b - a + 1 + 2 * r)) / 255;
      heard[n] = heard[n] * keep + out * top * dt * 0.01;
      if (heard[n] > heard[strongest]) strongest = n;
    }
    return strongest;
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
        // A held plate or camera must not consume the beat needed by the other changes.
        if (lockedPlate < 0 && due(80, plateBeats) && darkBeats <= 0) leavePlate();
        else if (!views.held && due(SHOTS[shotIdx].beats, shotBeats)) cut();
        else if (due(hold, figureBeats)) switchFigure();
      } else if (figureTime > 5) switchFigure(); // calm music: a new figure on an accent
    }
    if (audio.onsets.snare.hit && !calm && audio.onsets.snare.strength > 0.5) {
      const hit = Math.min(0.75, 0.3 + 0.3 * audio.onsets.snare.strength * sens);
      if (plate().spec.name === 'brass') {
        // Strike opposite pairs, then move to the next pair of tongues.
        const side = nextTongue & 1 ? -1 : 1, offset = nextTongue & 4 ? -1 : 1;
        if (nextTongue & 2) blow(side * offset * 0.2, side * 0.64, hit);
        else blow(side * 0.72, side * offset * 0.19, hit);
        nextTongue = (nextTongue + 1) % 8;
      } else {
        const spots = plate().lines[figure], s = spots[Math.floor(rnd(0, spots.length))];
        const k = 0.92 / Math.max(0.3, Math.hypot(s[0] / plate().spec.hx, s[1] / plate().spec.hy));
        blow(s[0] * k, s[1] * k, hit);
      }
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
    const note = listen(audio, dt);
    if (plate().spec.name === 'glass' && !audio.silent && heard[note] > 0.001) {
      needle += ((note / (NOTES - 1) - 0.5) * 1.62 - needle) * (1 - tau(0.28));
    }

    figureTime += dt; plateTime += dt; shotTime += dt;
    // Keep the chosen line of sand in the frame even if the close-up lasts for a whole song.
    if (!views.held || panTime < 16) panTime += dt;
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
        setShot(Math.max(0, views.index));
      }
    } else fade = Math.min(1, fade + dt / 0.9);
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, simDt: number, scale: number, hue: number, silent: boolean) {
    const { spec, steep, rim } = plate(), s = SHOTS[shotIdx];
    const e = smooth(Math.min(1, shotTime / 12));
    const el = ((s.el + (s.close ? 4 : 5) * Math.sin(time * 0.11) - (s.name === 'top' ? 0 : 3 * e)) * Math.PI) / 180;
    const yaw = turn + drift * 0.35 * Math.tanh(turned);
    const az = (spec.name === 'glass' ? yaw * 0.35 : yaw) + (aspect < 1 ? Math.PI / 2 : 0); // narrow screens turn the plate on its side
    const reach = (x: number, y: number) => rim.reduce((m, p) => Math.max(m, Math.abs(p[0] * x + p[1] * y)), 0);
    const halfW = reach(Math.cos(az), Math.sin(az)), halfH = reach(-Math.sin(az), Math.cos(az));
    // Leave room for the front rim and controls in the establishing oblique shot.
    const tilted = s.name === 'tilt' && spec.name !== 'violin';
    const framing = tilted ? 1.18 : s.fit;
    const fit = (Math.max(halfH * Math.max(0.55, Math.sin(el)), halfW / aspect) * framing * (1 - 0.06 * e)) / clamp(scale, 0.5, 3);
    const dist = s.focal * fit * (1 - 0.015 * pulse);
    const jolt = shake * 0.006 * dist;
    const look: V3 = s.close ? [aim[0] + 0.03 * drift * panTime * fit, aim[1], 0.01] : [jolt * Math.sin(time * 61), jolt * Math.cos(time * 53), 0];
    const back: V3 = [Math.cos(el) * Math.sin(az), -Math.cos(el) * Math.cos(az), Math.sin(el)];
    if (tilted) {
      // Perspective enlarges the nearer half of the plate. Aim a little closer to that edge.
      const shift = halfH * halfH / dist;
      look[0] += back[0] * shift;
      look[1] += back[1] * shift;
    }
    const R: V3 = [Math.cos(az), Math.sin(az), 0];
    const F: V3 = [-back[0], -back[1], -back[2]];
    const Up: V3 = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]];
    const la = sweep * 0.5 + 2.3, le = spec.name === 'glass' ? 0.6 : 0.42;
    const exposure = spec.exposure * lerp(1, 1.25, dark) * (1 + lerp(0.2, 0.45, dark) * pulse);
    const flex = ((0.05 * Math.min(1, level * 1.4) + 0.12 * pulse) * Math.sin(flexPhase)) / Math.max(1, steep[figure]);
    const vibration = Math.min(1.1, (silent ? 0.35 : 0.1 + 0.3 * level) * (1 - hush) + 0.65 * pulse + 0.06 * hat + 0.4 * boost);
    U.set([W, H, aspect, time % 1000], 0);
    const camera: V3 = [look[0] + back[0] * dist, look[1] + back[1] * dist, look[2] + back[2] * dist];
    if (label.remote) projectLabel(label.remote, cssHeight, s.focal, aspect < 1, camera, R, Up, F);
    U.set([...camera, s.focal], 4);
    U.set([...R, frameNo], 8);
    U.set([...Up, s.aperture], 12);
    U.set([...F, dist], 16);
    U.set([spec.hx, spec.hy, plateIdx, (spec.name === 'violin' ? 0.0027 : 0.0023) * Math.sqrt(spec.hx * spec.hy)], 20);
    const lh = Math.sqrt(1 - le * le);
    U.set([Math.cos(la) * lh, Math.sin(la) * lh, le, dark], 24);
    const depth = spec.name === 'violin' ? 0.5 : spec.name === 'brass' ? 0.16 : 0.072;
    U.set([simDt, vibration, GRAVITY, depth], 28);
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
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time, metadata }) {
      if (time > 3) adapt(dt);
      if (!sceneT) return;
      // Artwork can arrive separately. Only a track change should switch plates.
      if (metadata !== track) {
        if (plateTime > 20 && (track?.title !== metadata?.title || track?.artist !== metadata?.artist)) leavePlate();
        track = metadata;
      }
      frameNo = (frameNo + 1) % 65536;
      readAudio(audio, settings.sensitivity, settings.speed, dt);
      const { figures, outline, spec } = plate();
      label.update(spec.name === 'lacquer' ? metadata?.artwork_url?.trim() ?? '' : '');
      if (remoteLabel !== !!label.remote) {
        remoteLabel = !!label.remote;
        passes.use(prog.plate);
        gl.uniform1i(prog.plate.loc('uRemoteLabel'), Number(remoteLabel));
        sceneT = createScene();
      }
      // a drop is seen in slow motion
      const simDt = Math.min(dt, 1 / 30) * clamp(0.5 + 0.5 * settings.speed, 0.4, 1.6) * (1 - 0.62 * Math.min(1, slow));
      writeUniforms(time, simDt, settings.scale, settings.hueShift, audio.silent);
      ubo.upload();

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

      if (spec.name === 'glass') {
        passes.use(prog.plate);
        gl.uniform1f(prog.plate.loc('uNeedle'), needle);
      }
      passes.draw(sceneT, prog.plate, [outline, fieldT.tex, shadowT.tex, heapT.tex, noiseT, label.tex]);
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
      if (sceneT) deleteTarget(gl, sceneT);
      for (const t of [...targets, ...fixed]) deleteTarget(gl, t);
      gl.deleteTexture(noiseT);
      label.dispose();
      for (const s of states) { gl.deleteFramebuffer(s.fbo); gl.deleteTexture(s.pos); gl.deleteTexture(s.vel); }
      for (const p of plates) { gl.deleteTexture(p.figures); gl.deleteTexture(p.outline); }
    },
  });
};

export default Cymatics;

export const options = [
  choice('plate', 'Plate', PLATES.map(x => x.name)),
  choice('figure', 'Figure', Array.from({ length: FIGURES }, (_, i) => [String(i), `Figure ${i + 1}`]), { help: 'Auto follows the strongest note.' }),
  toggle('dark', 'Dark room', { help: 'Keep the room dark with only the glow of the plate.' }),
];
