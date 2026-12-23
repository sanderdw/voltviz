/**
 * Kintsugi: a glazed plate that breaks on the beat and is mended with gold (raw WebGL2).
 *
 * The plate is a real partition into shards. It lives on the CPU as convex polygons; a hit splits
 * them with spokes and rings around the impact, so a new crack ends at an older one, as in real
 * ceramic. A noise warp, applied where the maps are read, turns the straight cuts into natural
 * cracks. Cracks run outward first, then gold flows after them along the same path.
 *
 * Shards that are knocked out come back in one of the two traditional ways: "kake" (the gap is
 * filled with solid gold) or "yobitsugi" (a shard of another pot is fitted in). Over a song the
 * gold adds up. When the plate is full, the song changes or the music stops for a while, fresh
 * glaze pours over it and a new plate begins.
 *
 * Maps (in plate space, so the camera can move over them):
 *   seam  - distance to the nearest crack and to the nearest gold (MIN blending)
 *   heat  - how hot the gold is, and hairlines that heal by themselves (decays)
 *   id    - the shard at each point; its tilt and state come from a small data texture
 *   glaze - static per plate: crack warp, crazing, thickness, colour field
 * They are only added to, so a plate with 600 shards costs the same per frame as a new one.
 *
 * Passes per frame: stamp new cracks and gold -> emit (glowing gold) -> glow blurs -> scene
 * (glaze, shards, gold) + gold dust -> bloom -> final.
 *
 * `?damage=0..1` starts with an already mended plate, `?glaze=celadon|ink|oxblood` holds a glaze.
 */
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, startGL, type Target } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// GLSL. Plate space: y up, the view is about 2 units high on a 16:9 screen.

const PLATE_X = -0.10, PLATE_Y = 0.04;
const MAX_SHARDS = 1024;
/** Distances in the seam map are stored up to this far from a crack. */
const REACH = 0.075;

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 view;   // half width, half height (plate units at zoom 1), units per px, zoom
  vec4 cam;    // pan x, y, roll, perspective
  vec4 ext;    // map half width, half height, units per map texel, crazing 0..1
  vec4 t;      // time, slow phase, pulse, drop
  vec4 au;     // kick, snare, hat, bass
  vec4 tone;   // glaze 0 celadon - 0.5 ink - 1 oxblood, artwork strength, brightness, extra gold width
  vec4 light;  // towards the light x, y; slope of the light; intensity
  vec4 pour;   // active, front y, -, ripple phase
  vec4 sweep;  // snare sweep: x, y, radius, amount
  vec4 plate;  // plate centre x, y, energy, hue turn (radians)
  vec4 wave[4];// shock waves: x, y, radius, amount
  vec4 spec[6];// 24 spectrum bars 0..1
  vec4 fin;    // exposure, bloom, grain, -
  vec4 res;    // canvas w, h, scene w, h
} u;
`;
const UNIFORM_FLOATS = 22 * 4;

const COMMON = /* glsl */ `
const float TAU = 6.2831853;
const float REACH = ${REACH.toFixed(4)};
float hash21(vec2 p) { vec3 a = fract(vec3(p.xyx) * 0.1031); a += dot(a, a.yzx + 33.33); return fract((a.x + a.y) * a.z); }
vec2 hash22(vec2 p) { return vec2(hash21(p), hash21(p + 41.7)); }
mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), w.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), w.x), w.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * vnoise(p); p = rot2(0.63) * p * 2.07 + vec2(3.1, 7.7); a *= 0.5; }
  return v;
}
`;

const MAPPING = /* glsl */ `
vec2 mapUv(vec2 q) { return vec2(q.x / u.ext.x * 0.5 + 0.5, 0.5 - q.y / u.ext.y * 0.5); }
vec2 unmap(vec2 uv) { return vec2((uv.x - 0.5) * 2.0 * u.ext.x, (0.5 - uv.y) * 2.0 * u.ext.y); }
`;

// Static per plate. A: crack warp (xy) and two levels of crazing, as distances to their lines.
const CRAZE = /* glsl */ `
// distance to the border of a jittered cell pattern
float cells(vec2 p) {
  vec2 ip = floor(p), fp = fract(p);
  vec2 near = vec2(0.0); float best = 9.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 d = g + hash22(ip + g) - fp;
    float l = dot(d, d);
    if (l < best) { best = l; near = d; }
  }
  float b = 9.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 d = g + hash22(ip + g) - fp;
    vec2 e = d - near;
    if (dot(e, e) > 1e-4) b = min(b, dot(0.5 * (near + d), normalize(e)));
  }
  return b;
}
`;
const GLAZE_A_GLSL = FS_IO + UBLOCK + COMMON + MAPPING + CRAZE + /* glsl */ `
uniform float seed;
void main() {
  vec2 p = unmap(vUv);
  vec2 s = p + seed * vec2(17.3, 9.1);
  // the warp that makes straight cuts into cracks: a lazy bend, a wander and a fine jag
  vec2 w = (vec2(vnoise(s * 1.7), vnoise(s * 1.7 + 31.0)) - 0.5) * 0.15
         + (vec2(vnoise(s * 6.3 + 5.0), vnoise(s * 6.3 + 57.0)) - 0.5) * 0.034
         + (vec2(vnoise(s * 27.0 + 3.0), vnoise(s * 27.0 + 71.0)) - 0.5) * 0.0085
         + (vec2(vnoise(s * 80.0), vnoise(s * 80.0 + 19.0)) - 0.5) * 0.0024;
  vec2 c = s + (vec2(vnoise(s * 5.0 + 11.0), vnoise(s * 5.0 + 83.0)) - 0.5) * 0.16
             + (vec2(vnoise(s * 21.0), vnoise(s * 21.0 + 13.0)) - 0.5) * 0.022;
  float c1 = cells(rot2(0.4) * c * vec2(4.4, 5.6)) / 5.0;
  float c2 = cells(rot2(1.1) * c * vec2(12.5, 10.5) + 7.0) / 11.5;
  fragColor = vec4(w, c1, c2);
}
`;
// B (half size): glaze thickness, where crazing starts first, the colour field, surface waviness.
const GLAZE_B_GLSL = FS_IO + UBLOCK + COMMON + MAPPING + /* glsl */ `
uniform float seed;
void main() {
  vec2 s = unmap(vUv) + seed * vec2(17.3, 9.1);
  vec2 f = vec2(fbm(s * 0.9 + 2.0), fbm(s * 0.9 + 19.0));
  float thick = fbm(s * vec2(1.6, 1.2) + f * 1.6);
  float start = clamp(fbm(s * 1.5 + 40.0) * 1.5 - 0.22 + 0.12 * (vnoise(s * 9.0) - 0.5), 0.0, 1.0);
  float field = fbm(s * 1.05 + f * 2.2 + 90.0);
  float wavy = (vnoise(s * 6.0) * 1.2 + vnoise(s * 15.0) * 0.8 + vnoise(s * 44.0) * 0.55) - 1.27; // slope
  fragColor = vec4(thick, start, field, wavy);
}
`;

// C: mottling and iron specks in the glaze; for the gold how the brush varied its width and the
// slope of its surface.
const GLAZE_C_GLSL = FS_IO + UBLOCK + COMMON + MAPPING + /* glsl */ `
uniform float seed;
void main() {
  vec2 p = unmap(vUv) + seed * vec2(17.3, 9.1);
  vec2 cg = p * 17.0, ci = floor(cg), co = hash22(ci + 7.0);
  float big = hash21(ci + 3.0); big *= big * big;
  float speck = step(0.62, hash21(ci)) * smoothstep(1.0, 0.45, length(fract(cg) - 0.2 - 0.6 * co) / (0.025 + 0.085 * big));
  float tone = (0.94 + 0.12 * vnoise(rot2(0.7) * p * vec2(60.0, 41.0))) * (1.0 - 0.7 * speck);
  float width = 0.0062 * (vnoise(p * 10.0) - 0.5) + 0.0024 * (vnoise(p * 37.0) - 0.5);
  vec2 g = p * 46.0;
  vec2 slope = (vnoise(g) - vec2(vnoise(g + vec2(0.7, 0.0)), vnoise(g + vec2(0.0, 0.7)))) * 0.15;
  g = p * vec2(150.0, 210.0);
  slope += (vec2(vnoise(g), vnoise(g + 37.0)) - 0.5) * 0.07; // burnished powder
  fragColor = vec4(tone, width * 100.0, slope);
}
`;

// Cracks, gold and heat: a capsule around a piece of a crack.
const STAMP_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 seg;  // a, b
layout(location = 1) in vec4 att;  // half width, margin around it; seam: 1 crack / 2 gold, half width at b; heat: x, y
out vec2 vP;
flat out vec4 vSeg;
flat out vec4 vAtt;
void main() {
  vec2 d = seg.zw - seg.xy;
  float l = length(d);
  vec2 t = l > 1e-5 ? d / l : vec2(1.0, 0.0);
  vec2 n = vec2(-t.y, t.x);
  vec2 c = vec2(gl_VertexID == 1 || gl_VertexID == 3 || gl_VertexID == 4 ? 1.0 : 0.0,
                gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : 0.0);
  float r = att.x + att.y;
  vec2 q = mix(seg.xy - t * r, seg.zw + t * r, c.x) + n * r * (c.y * 2.0 - 1.0);
  vP = q;
  vSeg = seg;
  vAtt = att;
  gl_Position = vec4(q / u.ext.xy * vec2(1.0, FLIP_Y), 0.0, 1.0);
}
`;
const STAMP_IN = /* glsl */ `
in vec2 vP;
flat in vec4 vSeg;
flat in vec4 vAtt;
out vec4 fragColor;
float capsule() {
  vec2 pa = vP - vSeg.xy, ba = vSeg.zw - vSeg.xy;
  return length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-9), 0.0, 1.0));
}
`;
const SEAM_GLSL = STAMP_IN + /* glsl */ `
const float REACH = ${REACH.toFixed(4)};
void main() {
  vec2 ba = vSeg.zw - vSeg.xy;
  float t = clamp(dot(vP - vSeg.xy, ba) / max(dot(ba, ba), 1e-9), 0.0, 1.0);
  float d = min(capsule() - mix(vAtt.x, vAtt.w, t), REACH);
  fragColor = vAtt.z < 1.5 ? vec4(d, REACH, 0.0, 1.0) : vec4(REACH, d, 0.0, 1.0);
}
`;
// gold that pooled in the corner between two seams: seg = corner, angles of the two seams
const POOL_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 seg;
layout(location = 1) in vec4 att;  // half width, size, roundness, -
out vec2 vP;
flat out vec4 vSeg;
flat out vec4 vAtt;
void main() {
  vec2 c = vec2(gl_VertexID == 1 || gl_VertexID == 3 || gl_VertexID == 4 ? 1.0 : -1.0,
                gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : -1.0);
  vP = c * att.y;
  vSeg = seg;
  vAtt = att;
  gl_Position = vec4((seg.xy + vP) / u.ext.xy * vec2(1.0, FLIP_Y), 0.0, 1.0);
}
`;
const POOL_GLSL = /* glsl */ `
in vec2 vP;
flat in vec4 vSeg;
flat in vec4 vAtt;
out vec4 fragColor;
const float REACH = ${REACH.toFixed(4)};
float ray(float a) { vec2 d = vec2(cos(a), sin(a)); return length(vP - d * max(dot(vP, d), 0.0)); }
void main() {
  float r = length(vP);
  if (r > vAtt.y) discard;
  float a = ray(vSeg.z), b = ray(vSeg.w);
  float k = vAtt.z * smoothstep(vAtt.y, vAtt.y * 0.15, r) + 1e-5;
  float h = max(k - abs(a - b), 0.0) / k;
  fragColor = vec4(REACH, min(min(a, b) - h * h * k * 0.25 - vAtt.x, REACH), 0.0, 1.0);
}
`;
const HEAT_GLSL = STAMP_IN + /* glsl */ `
void main() {
  float d = max(capsule() - vAtt.x, 0.0) / vAtt.y;
  float f = clamp(1.0 - d, 0.0, 1.0);
  fragColor = vec4(vAtt.zw * f * f, 0.0, 1.0);
}
`;
const FADE_GLSL = 'in vec2 vUv;\nout vec4 fragColor;\nvoid main() { fragColor = vec4(0.0); }\n';

const SHARD_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec3 vtx; // position, shard id
flat out float vId;
void main() {
  vId = vtx.z;
  gl_Position = vec4(vtx.xy / u.ext.xy * vec2(1.0, FLIP_Y), 0.0, 1.0);
}
`;
const SHARD_GLSL = 'flat in float vId;\nout vec4 fragColor;\nvoid main() { fragColor = vec4(vId, 0.0, 0.0, 1.0); }\n';

// How brightly the gold glows at q (shared by the emit pass and the scene).
const GLOWING = /* glsl */ `
float band(float d, float w) { d /= w; return exp(-d * d); }
// how far the gold reaches (negative: inside gold); grow widens it per shard, brush varies it
float goldDist(float dG, float grow, float open, float brush) {
  if (dG > REACH * 0.98 && grow <= REACH * 0.8) return dG;
  float near = smoothstep(REACH, 0.0, dG);
  return dG - (dG < REACH * 0.98 || grow > REACH * 0.8 ? grow : 0.0) - (u.tone.w + brush * 0.01 - 0.0020 * open) * near;
}
float excite(vec2 q, float heat) {
  float e = heat;
  for (int i = 0; i < 4; i++) {
    vec4 w = u.wave[i];
    if (w.w > 0.015) { e += w.w * 0.85 * band(length(q - w.xy) - w.z, 0.11 + 0.10 * w.z); }
  }
  float r = length(q - u.sweep.xy);
  e += u.sweep.w * (0.9 * band(r - u.sweep.z, 0.24) + 0.16);
  return e;
}
vec3 molten(float e) {
  e = max(e, 0.0);
  return mix(vec3(1.0, 0.17, 0.012), vec3(1.0, 0.46, 0.10), smoothstep(0.2, 1.3, e)) * e * e * (0.7 + 1.2 * e);
}
`;

const EMIT_GLSL = FS_IO + UBLOCK + COMMON + MAPPING + GLOWING + /* glsl */ `
uniform sampler2D seamT;
uniform sampler2D heatT;
uniform highp sampler2D idT;
uniform highp sampler2D dataT;
uniform sampler2D glazeC;
void main() {
  vec2 q = unmap(vUv);
  float dG = textureLod(seamT, vUv, 0.0).g;
  int id = int(texelFetch(idT, ivec2(vUv * vec2(textureSize(idT, 0))), 0).r + 0.5);
  float d = goldDist(dG, texelFetch(dataT, ivec2(id, 1), 0).y, texelFetch(dataT, ivec2(id, 2), 0).y,
    textureLod(glazeC, vUv, 0.0).y);
  float m = smoothstep(0.006, -0.004, d);
  fragColor = vec4(m > 0.0 ? molten(min(excite(q, textureLod(heatT, vUv, 0.0).r), 1.35)) * m : vec3(0.0), 1.0);
}
`;

// The height of the shards, for their shadows.
const HEIGHT_GLSL = FS_IO + UBLOCK + MAPPING + /* glsl */ `
uniform highp sampler2D idT;
uniform highp sampler2D dataT;
void main() {
  int id = int(texelFetch(idT, ivec2(vUv * vec2(textureSize(idT, 0))), 0).r + 0.5);
  vec4 a = texelFetch(dataT, ivec2(id, 0), 0), b = texelFetch(dataT, ivec2(id, 1), 0);
  fragColor = vec4(b.x + dot(a.zw, unmap(vUv) - a.xy) - (1.0 - b.w) * 0.12, 0.0, 0.0, 1.0);
}
`;

const BLUR_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
vec3 tap(vec2 uv) { return textureLod(src, uv, 0.0).rgb; }
vec3 box4(vec2 uv) {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  return (tap(uv + px * vec2(-1.0, -1.0)) + tap(uv + px * vec2(1.0, -1.0))
        + tap(uv + px * vec2(-1.0, 1.0)) + tap(uv + px * vec2(1.0, 1.0))) * 0.25;
}
vec3 blur(vec2 uv, vec2 dir) {
  vec2 px = dir / vec2(textureSize(src, 0));
  return tap(uv) * 0.2270 + (tap(uv + px * 1.3846) + tap(uv - px * 1.3846)) * 0.3162
       + (tap(uv + px * 3.2308) + tap(uv - px * 3.2308)) * 0.0703;
}
`;
const blurPass = (expr: string) => `${BLUR_COMMON}void main() { fragColor = vec4(${expr}, 1.0); }\n`;
const BRIGHT_GLSL = `${BLUR_COMMON}void main() { vec3 c = min(box4(vUv), 12.0); float l = max(c.r, max(c.g, c.b)); fragColor = vec4(c * smoothstep(0.55, 1.8, l), 1.0); }\n`;

const SCENE_GLSL = FS_IO + UBLOCK + COMMON + MAPPING + GLOWING + /* glsl */ `
uniform sampler2D seamT;
uniform sampler2D heatT;
uniform highp sampler2D idT;
uniform highp sampler2D dataT;
uniform sampler2D glazeA;
uniform sampler2D glazeB;
uniform sampler2D nextA;
uniform sampler2D nextB;
uniform sampler2D glow1;
uniform sampler2D glow2;
uniform sampler2D heightT;
uniform sampler2D glazeC;
uniform sampler2D nextC;

vec2 toPlate(vec2 s) {
  s /= 1.0 - u.cam.w * s.y / u.view.y;
  return rot2(u.cam.z) * s / u.view.w + u.cam.xy;
}

float box(vec2 p, vec2 b, float soft) {
  vec2 d = abs(p) - b;
  return smoothstep(soft, -soft, length(max(d, 0.0)) + min(max(d.x, d.y), 0.0));
}
// The studio around the plate, looked up by the direction a ray leaves the surface in:
// a large window low on the light's side, a cold strip opposite, darkness between.
vec3 studio(vec2 r, float rough) {
  vec2 l = u.light.xy;
  vec2 q = vec2(dot(r, l), dot(r, vec2(-l.y, l.x)));
  float s = 0.085 + rough * 0.45;
  float win = box(q - vec2(0.60, 0.02), vec2(0.20, 0.34), s);
  win *= 1.0 - 0.75 * (1.0 - smoothstep(0.006, 0.02 + s * 0.8, abs(q.y - 0.02))) * smoothstep(0.3, 0.0, rough);
  float strip = box(q - vec2(-0.62, -0.1), vec2(0.035, 0.5), s * 0.8);
  vec3 c = vec3(0.86, 0.94, 1.0) * win * 2.7 + vec3(0.42, 0.62, 0.9) * strip * 1.1;
  float sky = smoothstep(-0.25, 0.75, q.x);
  c += vec3(0.05, 0.055, 0.065) + vec3(0.33, 0.34, 0.34) * sky * sky;
  return c * u.light.w;
}

struct Shard { vec2 c; vec2 tilt; float lift; float grow; float kind; float there; float seed; float open; };
Shard shard(int id) {
  vec4 a = texelFetch(dataT, ivec2(id, 0), 0), b = texelFetch(dataT, ivec2(id, 1), 0), c = texelFetch(dataT, ivec2(id, 2), 0);
  return Shard(a.xy, a.zw, b.x, b.y, b.z, b.w, c.x, c.y);
}
int shardAt(vec2 q) { return int(texelFetch(idT, ivec2(clamp(mapUv(q), 0.0, 0.9999) * vec2(textureSize(idT, 0))), 0).r + 0.5); }
float spectrum(float x) {
  x = clamp(x, 0.0, 1.0) * 23.0;
  int i = int(x); int j = min(i + 1, 23);
  return mix(u.spec[i / 4][i % 4], u.spec[j / 4][j % 4], smoothstep(0.0, 1.0, fract(x)));
}

// the painted shards of other pots; returns the colour, a = how matte it is
vec3 foreign(float kind, vec2 p, float seed, float px) {
  p = rot2(seed * TAU) * p;
  float aa = px * 1.2;
  if (kind < 1.5) { // blue and white: overlapping waves (seigaiha)
    vec2 g = p * 13.0;
    float best = 9.0;
    for (int k = 0; k < 3; k++) {
      float row = floor(g.y * 2.0) - float(k) + 1.0;
      vec2 c = vec2((floor(g.x - 0.5 * mod(row, 2.0)) + 0.5) + 0.5 * mod(row, 2.0), row * 0.5);
      float r = length(g - c);
      if (r < 0.56 && g.y > c.y - 0.02) { best = r; }
    }
    float w = abs(fract(best * 5.4) - 0.5) / 5.4;
    float line = smoothstep(0.018 + aa * 13.0, 0.018, 0.092 - w - 0.028);
    return mix(vec3(0.30, 0.33, 0.33), vec3(0.010, 0.030, 0.15), line * 0.92);
  }
  if (kind < 2.5) { // cream slip with iron brushwork
    float b = vnoise(vec2(p.x * 11.0, p.y * 70.0)) * 0.6 + 0.4 * vnoise(p * 9.0);
    float stroke = smoothstep(0.10, 0.02, abs(p.y * 5.0 + 0.35 * sin(p.x * 11.0 + seed * 9.0)) - 0.10);
    return mix(vec3(0.28, 0.215, 0.13), vec3(0.045, 0.018, 0.010), stroke * smoothstep(0.25, 0.6, b));
  }
  if (kind < 3.5) { // turquoise
    return mix(vec3(0.006, 0.07, 0.085), vec3(0.03, 0.17, 0.16), vnoise(p * 8.0));
  }
  // indigo with a white hemp-leaf grid (asanoha)
  vec2 g = p * 17.0; float l = 1.0;
  for (int k = 0; k < 6; k++) {
    vec2 d = vec2(cos(float(k) * TAU / 12.0), sin(float(k) * TAU / 12.0));
    float per = k % 2 == 0 ? 1.0 : 0.57735;
    l = min(l, abs(fract(dot(g, d) / per + 0.5) - 0.5) * per);
  }
  return mix(vec3(0.02, 0.03, 0.11), vec3(0.26, 0.29, 0.34), smoothstep(0.035 + aa * 11.0, 0.03, l) * 0.8);
}

float pourDist(vec2 p) { // > 0 where the new glaze has arrived
  float x = p.x * 1.3 + u.pour.w * 0.1;
  float f = (vnoise(vec2(x * 1.3, 3.0)) - 0.5) * 0.5 + (vnoise(vec2(x * 4.2, 9.0)) - 0.5) * 0.24
          + 0.05 * sin(p.x * 3.0 + u.pour.w);
  return p.y - u.pour.y + f;
}

void main() {
  vec2 s = vec2((vUv.x - 0.5) * 2.0 * u.view.x, (0.5 - vUv.y) * 2.0 * u.view.y);
  vec2 p = toPlate(s);
  float px = u.view.z / u.view.w;
  vec2 muv = mapUv(p);

  // which plate: the old one or the glaze that is pouring over it
  float pd = u.pour.x > 0.0 ? pourDist(p) : -1.0;
  bool fresh = pd > 0.0;
  vec4 ga = fresh ? textureLod(nextA, muv, 0.0) : textureLod(glazeA, muv, 0.0);
  vec4 gb = fresh ? textureLod(nextB, muv, 0.0) : textureLod(glazeB, muv, 0.0);
  vec2 muv2 = mapUv(p.yx * vec2(-1.0, 1.0) * 0.7 + 0.13); // the other axis of the waviness
  float wavy2 = textureLod(glazeB, muv2, 0.0).w;
  vec2 q = p + ga.xy;
  vec2 quv = mapUv(q);
  float tone = fresh ? textureLod(nextC, muv, 0.0).x : textureLod(glazeC, muv, 0.0).x;
  vec4 brush = textureLod(glazeC, quv, 0.0);

  // seams: distances and their direction
  vec2 seam = vec2(REACH), grad = vec2(0.0), gradC = vec2(0.0);
  float dG = REACH;
  Shard sh = Shard(q, vec2(0.0), 0.0, 0.0, 0.0, 1.0, 0.5, 0.0);
  vec2 hot = vec2(0.0);
  if (!fresh) {
    seam = textureLod(seamT, quv, 0.0).rg;
    sh = shard(shardAt(q));
    dG = goldDist(seam.g, sh.grow, sh.open, brush.y);
    if (seam.r < 0.026 || dG < px) { // slopes matter only at the broken edges and on the gold
      vec2 e = vec2(1.4 * max(u.ext.z, px), 0.0);
      vec2 x1 = textureLod(seamT, mapUv(q + e.xy), 0.0).rg, x0 = textureLod(seamT, mapUv(q - e.xy), 0.0).rg;
      vec2 y1 = textureLod(seamT, mapUv(q + e.yx), 0.0).rg, y0 = textureLod(seamT, mapUv(q - e.yx), 0.0).rg;
      grad = vec2(x1.g - x0.g, y1.g - y0.g) / (2.0 * e.x);
      gradC = vec2(x1.r - x0.r, y1.r - y0.r) / (2.0 * e.x);
    }
    hot = textureLod(heatT, quv, 0.0).rg;
  }
  float gold = smoothstep(px, -px, dG);
  float gap = seam.r - 0.0045 * sh.open;         // loose shards stand apart
  float fissure = smoothstep(px, -px, gap) * step(seam.r, REACH * 0.98);

  // --- the surface: slope = gradient of its height -------------------------------------------
  vec2 rp = p - u.plate.xy;
  float r = length(rp) + 1e-4;
  vec2 rd = rp / r;
  float fog = clamp(gb.x, 0.0, 1.0);
  // thrown on a wheel: a shallow dish, a step where the well begins, faint finger rings
  vec2 slope = rd * (0.045 * r + 0.30 * band(r - 1.42, 0.10) - 0.13 * band(r - 1.66, 0.08)
    + 0.006 * sin(r * 74.0 + fog * 5.0));
  slope += vec2(gb.w, wavy2) * 0.016;
  // shock waves in the glaze
  float ring = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 w = u.wave[i];
    if (w.w > 0.015) {
      vec2 d = q - w.xy; float l = length(d) + 1e-4; float x = (l - w.z) / (0.05 + 0.05 * w.z);
      float a = w.w * exp(-x * x);
      slope += d / l * a * x * 0.20;
      ring += a;
    }
  }
  slope += sh.tilt;
  float edge = fresh ? 1.0 : smoothstep(0.0, 0.016, gap);
  slope -= gradC * (1.0 - edge) * 0.22 * (1.0 - gold) * step(seam.r, REACH * 0.98); // rounded shard edges
  float rim = 0.0;
  if (u.pour.x > 0.0 && fresh) { // the thick lip of the pouring glaze
    rim = exp(-pd * 11.0);
    slope += vec2(0.25 * (vnoise(vec2(p.x * 6.0, 4.0)) - 0.5), 1.0) * rim * 0.42 + vec2(0.0, 0.05 * sin(pd * 26.0 - u.pour.w * 3.0)) * exp(-pd * 3.0);
  }

  // --- light ---------------------------------------------------------------------------------
  vec2 L = u.light.xy;
  float shade = 1.0;
  if (!fresh) {
    float h0 = sh.lift + dot(sh.tilt, q - sh.c) - (1.0 - sh.there) * 0.12;
    float occ = 0.0;
    float jit = hash21(floor(vUv * u.res.zw)) * 0.35 + 0.75;
    for (int i = 1; i <= 4; i++) {
      float st = 0.0048 * float(i * i) * jit + 0.003;
      occ = max(occ, (1.0 - 0.13 * float(i)) * smoothstep(0.0, 0.016, textureLod(heightT, mapUv(q + L * st), 0.0).r - h0 - st * u.light.z));
    }
    shade = 1.0 - 0.82 * occ;
  }
  if (u.pour.x > 0.0 && !fresh) shade *= 0.35 + 0.65 * smoothstep(0.0, 0.16, -pd);
  vec3 n = normalize(vec3(-slope, 1.0));
  vec3 ld = normalize(vec3(L, u.light.z * 1.5));
  float dif = max(dot(n, ld), 0.0);
  vec2 refl = s * 0.36 - 2.0 * slope;
  float graze = min(length(s) * 0.30 + length(slope) * 0.8, 1.0);
  float fres = 0.052 + 0.22 * graze * graze * graze;

  // --- glaze ---------------------------------------------------------------------------------
  float fld = gb.z + 0.42 * (sh.seed - 0.5);
  // one way from celadon through ink to oxblood, so green and red never mix to mud
  float way = clamp(u.tone.x + (fld - 0.5) * 0.34, 0.0, 1.0);
  float deep = smoothstep(0.2, 0.8, fog);
  vec3 cel = mix(vec3(0.030, 0.078, 0.052), vec3(0.005, 0.021, 0.016), deep);
  vec3 inkc = mix(vec3(0.010, 0.018, 0.032), vec3(0.0015, 0.003, 0.008), deep);
  vec3 oxc = mix(vec3(0.130, 0.0070, 0.0045), vec3(0.028, 0.0008, 0.0012), deep);
  vec3 glaze = mix(mix(cel, inkc, smoothstep(0.12, 0.50, way)), oxc, smoothstep(0.50, 0.88, way));
  // the spectrum lights the finger rings from within
  float sv = spectrum(r / 1.95);
  glaze *= 1.0 + sv * (0.42 + 0.22 * band(fract(r * 9.0 - 0.35 * fog) - 0.5, 0.28)) * u.tone.z;
  glaze *= tone * (0.80 + 0.40 * sh.seed);

  bool other = sh.kind > 0.5 && sh.kind < 4.5 && !fresh;
  if (other) glaze = foreign(sh.kind, q - sh.c, sh.seed, px);

  // crazing: opens where the glaze is under most tension, and glints while it does
  float front = u.ext.w * 1.25 - gb.y - (other ? 0.2 : 0.0);
  float w1 = smoothstep(0.0, 0.22, front), w2 = smoothstep(0.18, 0.5, front);
  if (fresh) { w1 = 0.0; w2 = 0.0; }
  float cl = max(smoothstep(0.0011 + px * 0.9, 0.0002, ga.z) * w1, smoothstep(0.0008 + px * 0.8, 0.0, ga.w) * w2 * 0.7);
  float creep = cl * (0.05 + 1.1 * band(front - 0.12, 0.13) );
  glaze = mix(glaze, glaze * 0.28 + vec3(0.006, 0.004, 0.002), cl * 0.75);

  // the lamp stands low on one side: the plate falls off into the dark
  float fall = mix(0.42, 1.25, smoothstep(-1.7, 1.5, dot(s, L)));
  vec3 col = glaze * (dif * 2.6 * fall * u.light.w * vec3(1.0, 0.95, 0.86) + 0.16 * vec3(0.95, 1.0, 1.0)) * shade;
  // The print runs across the whole plate under the clear coat. Replacement shards
  // keep their own pattern, and the exposed clay and gold stay opaque.
  float transmission = 0.0;
  if (u.tone.y > 0.0 && !other) {
    float pigment = u.tone.y;
    float lamp = 0.39 + 0.58 * dif * fall * u.light.w;
    transmission = pigment * clamp(lamp * (1.19 - 0.40 * fog) * tone * (0.9 + 0.2 * sh.seed), 0.0, 0.85);
    transmission *= shade * edge * sh.there * (1.0 - gold) * (1.0 - 0.58 * cl) * (1.0 - rim);
    col *= 1.0 - 0.82 * pigment;
    // A soft strip of window light bends with the clear glaze and breaks at the seams.
    float windowX = dot(refl, L) + 0.018 * gb.w;
    float shine = band(windowX - 0.20, 0.057) * 0.073 + band(windowX - 0.12, 0.012) * 0.03;
    col += vec3(0.80, 0.91, 1.0) * shine * pigment * edge * shade * (1.0 - cl);
  }
  float gloss = 1.0 - 0.55 * cl;
  col += studio(refl, 0.0) * fres * gloss * mix(0.45, 1.0, shade) * edge;
  col += vec3(0.95, 0.85, 0.62) * creep * u.au.z * 0.13 * (0.35 + shade);
  if (rim > 0.0) col += glaze * rim * 1.2;

  // the broken edge shows the pale clay under the glaze; below it the gap is dark
  if (!fresh) {
    float chip = smoothstep(0.0035 + 0.0015 + 0.02 * brush.z, 0.0, gap) * (1.0 - fissure) * step(seam.r, REACH * 0.98);
    float lit = 0.35 + 0.9 * max(dot(gradC, -L), 0.0);
    col = mix(col, vec3(0.30, 0.25, 0.19) * lit * shade * u.light.w, chip * (0.25 + 0.6 * sh.open));
    col = mix(col, vec3(0.004, 0.003, 0.003), fissure);
    // hairlines that heal by themselves
    float hair = smoothstep(0.12, 0.5, hot.g);
    col = mix(col, col * 0.12, hair * 0.85);
    col += vec3(1.0, 0.62, 0.28) * smoothstep(0.62, 1.0, hot.g) * 0.8;
    // an empty place: the dark lacquer bed under a lost shard
    float hole = (1.0 - sh.there) * (1.0 - fissure);
    float depth = smoothstep(0.0, 0.03, seam.r);
    col = mix(col, vec3(0.016, 0.006, 0.004) * (0.4 + depth) + studio(refl * 1.6 + 0.2, 0.25) * 0.008, smoothstep(0.1, 0.8, hole));
  }

  vec3 g1 = fresh ? vec3(0.0) : textureLod(glow1, quv, 0.0).rgb;
  // --- light of the molten gold on the glaze ---------------------------------------------------
  if (!fresh) {
    vec3 g2 = textureLod(glow2, quv, 0.0).rgb;
    vec3 around = g1 * 0.45 + g2 * 0.9;
    col += around * (glaze * 3.2 + 0.020) * (0.4 + 0.6 * edge) * (1.0 - fissure);
  }

  // --- gold ------------------------------------------------------------------------------------
  if (gold > 0.0) {
    float in1 = clamp(-dG / 0.0085, 0.0, 1.0);
    vec2 gd = length(grad) > 0.2 ? normalize(grad) : vec2(0.0);
    vec2 gs = gd * (1.0 - in1) * -0.95 + sh.tilt * 0.6;   // a raised bead, flat inside
    gs += brush.zw;
    vec3 gn = normalize(vec3(-gs, 1.0));
    vec3 tint = mix(vec3(0.95, 0.50, 0.13), vec3(1.0, 0.62, 0.23), 0.5 + brush.y * 1.4);
    vec3 metal = studio(s * 0.36 - 2.0 * gs, 0.12) * 0.62 + pow(max(dot(gn, ld), 0.0), 2.6) * 0.46 * u.light.w + 0.010;
    metal *= tint * mix(0.55, 1.0, shade);
    float e = min(excite(q, hot.r), 1.35);
    metal += molten(e) * (0.75 + 0.5 * in1) + tint * g1 * 0.5;
    // the lacquer line under the edge of the gold
    col *= 1.0 - 0.5 * smoothstep(0.010, 0.0, dG);
    col = mix(col, metal, gold);
  } else {
    col *= 1.0 - 0.45 * smoothstep(0.007, 0.0, dG) * (fresh ? 0.0 : 1.0);
  }
  col += vec3(1.0, 0.85, 0.6) * ring * 0.012;
  fragColor = vec4(max(col, 0.0), 1.0 - transmission);
}
`;

// Gold dust and chips, in screen space.
const DUST_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 pos;  // x, y, size, brightness
layout(location = 1) in vec4 att;  // angle, stretch, chip 0..1, defocus
out vec2 vQ;
flat out vec4 vA;
void main() {
  vec2 c = vec2(gl_VertexID == 1 || gl_VertexID == 3 || gl_VertexID == 4 ? 1.0 : -1.0,
                gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : -1.0);
  vQ = c;
  vA = vec4(pos.w, att.yzw);
  float ca = cos(att.x), sa = sin(att.x);
  vec2 o = mat2(ca, sa, -sa, ca) * (c * vec2(1.0 + att.y, 1.0)) * pos.z;
  gl_Position = vec4((pos.xy + o) / u.view.xy * vec2(1.0, FLIP_Y), 0.0, 1.0);
}
`;
const DUST_GLSL = /* glsl */ `
in vec2 vQ;
flat in vec4 vA;
out vec4 fragColor;
void main() {
  float r = dot(vQ, vQ);
  if (r > 1.0) discard;
  float f = mix((1.0 - r) * (1.0 - r), 0.35 * smoothstep(1.0, 0.8, r) * (0.7 + 0.6 * r), vA.w);
  fragColor = vec4(mix(vec3(1.0, 0.60, 0.22), vec3(0.75, 0.72, 0.66), vA.z) * f * vA.x, 0.0); // additive dust preserves scene alpha
}
`;

const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloom1;
uniform sampler2D bloom2;
vec3 film(vec3 x) { // a soft shoulder that keeps the hue of bright gold
  x = max(x, 0.0);
  float m = max(x.r, max(x.g, x.b)) + 1e-5;
  vec3 a = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
  float k = (m * (2.51 * m + 0.03)) / (m * (2.43 * m + 0.59) + 0.14);
  return clamp(mix(a, x / m * k, 0.45), 0.0, 1.0);
}
void main() {
  vec2 c = vUv - 0.5;
  vec4 scene = textureLod(sceneT, vUv, 0.0);
  vec3 col = scene.rgb;
  col += u.fin.y * (textureLod(bloom1, vUv, 0.0).rgb * 0.30 + textureLod(bloom2, vUv, 0.0).rgb * 0.45);
  col *= u.fin.x * (1.0 - 0.62 * smoothstep(0.16, 0.95, dot(c, c) * 2.3));
  col = film(col);
  col = pow(col, vec3(1.0 / 2.2));
  if (u.plate.w != 0.0) { // hue setting: turn around the grey axis
    float ca = cos(u.plate.w), sa = sin(u.plate.w); vec3 k = vec3(0.57735);
    col = col * ca + cross(k, col) * sa + k * dot(k, col) * (1.0 - ca);
  }
  float g = hash21(floor(vUv * u.res.xy) + fract(u.t.x * 5.17) * 713.0) - 0.5;
  col += g * u.fin.z * (0.5 + col);
  // Premultiplied canvas. Bright glints and molten gold obscure the print underneath.
  col = clamp(col, 0.0, 1.0);
  float peak = max(col.r, max(col.g, col.b));
  fragColor = vec4(col, 1.0 - max(0.0, 1.0 - scene.a) * (1.0 - peak));
}
`;

// ---------------------------------------------------------------------------------------------
// The plate: convex shards and the cuts through them.

type Rand = () => number;
function mulberry32(a: number): Rand {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const range = (r: Rand, a: number, b: number) => a + (b - a) * r();

type P2 = [number, number];
/** A straight cut with the time (plate seconds) the crack and the gold reach its ends. */
interface Cut { a: P2; b: P2; w: number; w2: number; made: number }
interface Piece { a: P2; b: P2; w: number; w2: number; crackAt: number; goldAt: number; heat: number; cracked: boolean }

/** Gold in the corner at c between the seams that leave it at angles a and b. */
interface Pool { c: P2; a: number; b: number; w: number; size: number; at: number; step: number }

interface ShardState {
  id: number;
  pts: P2[];
  c: P2;
  area: number;
  inr: number;
  seed: number;
  /** Direction the bass tips it in, and how loose it is (1 just broken, 0.2 mended). */
  dir: P2; loose: number;
  tx: number; ty: number; vx: number; vy: number;
  lift: number; vl: number;
  grow: number;
  /** 0 own glaze, 1-4 a shard of another pot, 5 gold. */
  kind: number;
  there: number;
  /** Waiting for the crack to pass before it may move on its own. */
  freeAt: number;
  lostAt: number; backAt: number; backAs: number;
}

/** The part of a convex polygon on the left of the line through p with direction d. */
function clipLeft(pts: P2[], p: P2, d: P2): P2[] {
  const out: P2[] = [];
  const side = (q: P2) => d[0] * (q[1] - p[1]) - d[1] * (q[0] - p[0]);
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const sa = side(a), sb = side(b);
    if (sa >= 0) out.push(a);
    if ((sa > 0 && sb < 0) || (sa < 0 && sb > 0)) {
      const t = sa / (sa - sb);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

function measure(pts: P2[]): { c: P2; area: number; inr: number } {
  let a = 0, x = 0, y = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const k = p[0] * q[1] - q[0] * p[1];
    a += k; x += (p[0] + q[0]) * k; y += (p[1] + q[1]) * k;
  }
  if (Math.abs(a) < 1e-9) return { c: pts[0] ?? [0, 0], area: 0, inr: 0 };
  const c: P2 = [x / (3 * a), y / (3 * a)];
  let inr = 9;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (l > 1e-6) inr = Math.min(inr, Math.abs((q[0] - p[0]) * (c[1] - p[1]) - (q[1] - p[1]) * (c[0] - p[0])) / l);
  }
  return { c, area: Math.abs(a) / 2, inr };
}

/** From p (inside) along d to the edge of a convex polygon: how far, the angle of that edge, and how close its nearest corner is. */
function exit(pts: P2[], p: P2, d: P2): [distance: number, angle: number, corner: number] {
  let best = Infinity, angle = 0, corner = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const den = d[0] * ey - d[1] * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / den;
    const s = ((a[0] - p[0]) * d[1] - (a[1] - p[1]) * d[0]) / den;
    if (t > 1e-6 && s >= -1e-6 && s <= 1 + 1e-6 && t < best) {
      best = t;
      angle = Math.atan2(ey, ex);
      corner = Math.min(s, 1 - s) * Math.hypot(ex, ey);
    }
  }
  return [best, angle, corner];
}

function inside(pts: P2[], p: P2): boolean {
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) < -1e-9) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------

const MAX_RENDER_PIXELS = 2560 * 1440;
/** The scene is drawn a little smaller than the canvas; grain and tone mapping are full size. */
const SCENE_SCALE = 0.8;
const MAX_SCENE_PIXELS = 1600 * 900;
const MAX_MAP_PIXELS = 2300 * 1300;
/** The maps cover this much more than the view, for the camera, perspective and warp. */
const MARGIN = 1.2;
const FULL_PLATE = 430;
/** Half the side of the (square) clay the shards are cut from: covers every aspect and zoom-out. */
const DOMAIN = 6.5;
const DUST = 260;
const STAMPS = 4096;
const CRACK_SPEED = 5.5;

const GLAZES = ['celadon', 'ink', 'oxblood'];

const Kintsugi: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'kintsugi', {
    glazeA: { fs: GLAZE_A_GLSL },
    glazeB: { fs: GLAZE_B_GLSL },
    glazeC: { fs: GLAZE_C_GLSL },
    seam: { vs: STAMP_VS, fs: SEAM_GLSL },
    pool: { vs: POOL_VS, fs: POOL_GLSL },
    heat: { vs: STAMP_VS, fs: HEAT_GLSL },
    fade: { fs: FADE_GLSL },
    shard: { vs: SHARD_VS, fs: SHARD_GLSL },
    emit: { fs: EMIT_GLSL, textures: ['seamT', 'heatT', 'idT', 'dataT', 'glazeC'] },
    height: { fs: HEIGHT_GLSL, textures: ['idT', 'dataT'] },
    bright: { fs: BRIGHT_GLSL, textures: ['src'] },
    down: { fs: blurPass('box4(vUv)'), textures: ['src'] },
    blurH: { fs: blurPass('blur(vUv, vec2(1.0, 0.0))'), textures: ['src'] },
    blurV: { fs: blurPass('blur(vUv, vec2(0.0, 1.0))'), textures: ['src'] },
    scene: {
      fs: SCENE_GLSL,
      textures: ['seamT', 'heatT', 'idT', 'dataT', 'glazeA', 'glazeB', 'nextA', 'nextB', 'glow1', 'glow2', 'heightT', 'glazeC', 'nextC'],
    },
    dust: { vs: DUST_VS, fs: DUST_GLSL },
    final: { fs: FINAL_GLSL, screen: true, textures: ['sceneT', 'bloom1', 'bloom2'] },
  }, UNIFORM_FLOATS, { alpha: true });
  if (!app.ok) return app.notice;
  const { gl, canvas, prog: G, ubo, passes: P } = app;
  canvas.style.position = 'relative';

  // --- geometry buffers --------------------------------------------------------------------------
  const attribute = (loc: number, size: number, stride: number, offset: number, divisor: number) => {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
    gl.vertexAttribDivisor(loc, divisor);
  };
  const instanced = (count: number) => {
    const buf = gl.createBuffer()!;
    const vao = P.vertexArray(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, count * 32, gl.DYNAMIC_DRAW);
      attribute(0, 4, 8, 0, 1);
      attribute(1, 4, 8, 4, 1);
    });
    return { buf, vao, data: new Float32Array(count * 8) };
  };
  const stamps = instanced(STAMPS);
  const dust = instanced(DUST);
  const meshBuf = gl.createBuffer()!;
  const meshVao = P.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
    attribute(0, 3, 3, 0, 0);
  });
  const shardData = new Float32Array(MAX_SHARDS * 3 * 4);
  const dataTex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, dataTex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, MAX_SHARDS, 3);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // --- render targets ----------------------------------------------------------------------------
  let W = 2, H = 2, SW = 2, SH = 2, halfW = 1.78, halfH = 1, viewScale = 1;
  let cssHeight = 1;
  let targets: Target[] = [];
  let seamT!: Target, heatT!: Target, idT!: Target, emitT!: Target, heightT!: Target;
  let glaze!: { a: Target; b: Target; c: Target }[];
  let e1a!: Target, e1b!: Target, e2a!: Target, e2b!: Target;
  let sceneT!: Target, b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target;
  let extX = 2, extY = 1.2, texel = 0.002;
  let mapsDirty = true;
  const glazeSeed = [Math.random() * 40, Math.random() * 40];

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    cssHeight = cssH;
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    canvas.width = W;
    canvas.height = H;
    const fs = Math.min(SCENE_SCALE, Math.sqrt(MAX_SCENE_PIXELS / (W * H)));
    SW = Math.max(2, Math.round(W * fs));
    SH = Math.max(2, Math.round(H * fs));
    // the same plate area on every screen shape: 2 units high at 16:9
    const aspect = W / H;
    halfH = Math.sqrt(16 / 9 / aspect);
    halfW = halfH * aspect;

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (tw: number, th: number, f: Parameters<typeof createTarget>[3], filter: 'linear' | 'nearest' = 'linear') => {
      const t = createTarget(gl, Math.ceil(tw), Math.ceil(th), f, filter);
      targets.push(t);
      return t;
    };
    const ms = Math.min(1, Math.sqrt(MAX_MAP_PIXELS / (SW * SH * MARGIN * MARGIN))) * MARGIN;
    const MW = SW * ms, MH = SH * ms;
    seamT = tex(MW, MH, 'rg16f');
    heatT = tex(MW * 0.7, MH * 0.7, 'rg16f');
    idT = tex(MW, MH, 'r16f', 'nearest');
    glaze = [0, 1].map(() => ({ a: tex(MW, MH, 'rgba16f'), b: tex(MW / 2, MH / 2, 'rgba16f'), c: tex(MW, MH, 'rgba16f') }));
    emitT = tex(MW / 3, MH / 3, 'rgba16f');
    heightT = tex(MW / 3, MH / 3, 'r16f');
    e1a = tex(MW / 6, MH / 6, 'rgba16f'); e1b = tex(MW / 6, MH / 6, 'rgba16f');
    e2a = tex(MW / 24, MH / 24, 'rgba16f'); e2b = tex(MW / 24, MH / 24, 'rgba16f');
    sceneT = tex(SW, SH, 'rgba16f');
    b1a = tex(SW / 4, SH / 4, 'rgba16f'); b1b = tex(SW / 4, SH / 4, 'rgba16f');
    b2a = tex(SW / 16, SH / 16, 'rgba16f'); b2b = tex(SW / 16, SH / 16, 'rgba16f');
    mapsDirty = true;
  }

  // --- plate state -------------------------------------------------------------------------------
  const params = new URLSearchParams(window.location.search);
  const lockedGlaze = GLAZES.indexOf(params.get('glaze') ?? '');
  const startDamage = clamp(parseFloat(params.get('damage') ?? '0') || 0, 0, 1);
  const rnd = mulberry32(Math.floor(Math.random() * 2 ** 32));

  let shards: ShardState[] = [];
  let cuts: Cut[] = [];
  let pieces: Piece[] = [];
  let pools: Pool[] = [];
  let flowing: Pool[] = [];
  let newShards: ShardState[] = [];
  let now = 0;       // plate seconds: scaled by the speed setting
  let plateAge = 0;  // seconds of music this plate has heard
  let craze = 0;
  let beat = 0.5;    // seconds per beat
  let site: P2 = [0.3, -0.05];

  const visible = (c: P2, k = 1) => Math.abs(c[0]) < (halfW / viewScale) * k && Math.abs(c[1]) < (halfH / viewScale) * k;

  function makeShard(id: number, pts: P2[], from: ShardState | null, freeAt: number): ShardState {
    const m = measure(pts);
    const ang = rnd() * Math.PI * 2;
    return {
      id, pts, ...m, seed: rnd(),
      dir: [Math.cos(ang), Math.sin(ang)], loose: from ? 1 : 0.15,
      tx: from?.tx ?? 0, ty: from?.ty ?? 0, vx: 0, vy: 0,
      // the same plane as the parent, so nothing moves until the crack gets here
      lift: from ? from.lift + from.tx * (m.c[0] - from.c[0]) + from.ty * (m.c[1] - from.c[1]) : 0, vl: 0,
      grow: from && from.kind < 5 ? from.grow : 0, kind: from && from.kind < 5 ? from.kind : 0,
      there: 1, freeAt, lostAt: Infinity, backAt: Infinity, backAs: 0,
    };
  }

  /** Replaces a shard by its parts (slivers that are too thin are dropped: the crack hides them). */
  function replace(old: ShardState, parts: P2[][], freeAt: (c: P2) => number): ShardState[] {
    const made: ShardState[] = [];
    for (const pts of parts) {
      if (pts.length < 3 || measure(pts).area < 1e-5) continue;
      if (made.length && shards.length >= MAX_SHARDS) break;
      const s = makeShard(made.length ? shards.length : old.id, pts, old, 0);
      s.freeAt = freeAt(s.c);
      shards[s.id] = s;
      made.push(s);
    }
    newShards.push(...made);
    return made;
  }

  const splittable = (s: ShardState) => s.there > 0.99 && s.lostAt === Infinity && s.kind < 5;

  /**
   * Queues a cut as short pieces: the crack runs outward from c at CRACK_SPEED, the gold follows
   * after `wait` seconds at its own pace.
   */
  function addCut(a: P2, b: P2, w: number, c: P2, wait: number, goldSpeed: number, heat: number, taper = 1) {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1e-4) return;
    const w2 = w * taper;
    cuts.push({ a, b, w, w2, made: now });
    const n = clamp(Math.ceil(l / 0.035), 1, 120);
    for (let i = 0; i < n; i++) {
      const p: P2 = [a[0] + (b[0] - a[0]) * (i / n), a[1] + (b[1] - a[1]) * (i / n)];
      const q: P2 = [a[0] + (b[0] - a[0]) * ((i + 1) / n), a[1] + (b[1] - a[1]) * ((i + 1) / n)];
      const d = Math.hypot((p[0] + q[0]) / 2 - c[0], (p[1] + q[1]) / 2 - c[1]);
      if (!visible(p, 1.6)) continue; // out of the maps: kept in cuts for a later zoom-out
      pieces.push({ a: p, b: q, w: w + (w2 - w) * (i / n), w2: w + (w2 - w) * ((i + 1) / n), crackAt: now + d / CRACK_SPEED, goldAt: now + wait + d / goldSpeed, heat, cracked: false });
    }
  }

  /** Lets gold pool where a seam (leaving c at angle `out`) meets another that runs along `line`. */
  function addPools(c: P2, out: number, line: number, w: number, at: number, room: number) {
    if (!visible(c, 1.5)) return;
    for (const other of [line, line + Math.PI]) {
      const open = Math.abs(Math.atan2(Math.sin(out - other), Math.cos(out - other)));
      if (open < 0.25 || rnd() < 0.2) continue;
      flowing.push({ c, a: out, b: other, w: w * 0.8, size: Math.min(range(rnd, 0.02, 0.085) * Math.min(1, w / 0.006), room * 0.75), at, step: 0 });
    }
  }

  const freeing = (c: P2) => (m: P2) => now + Math.hypot(m[0] - c[0], m[1] - c[1]) / CRACK_SPEED + 0.02;

  /** One crack through a shard, carrying on into its neighbours while it has energy left. */
  function crackThrough(from: P2, dir: P2, reach: number, w: number, origin: P2, wait: number, gs: number, heat: number, inner = true) {
    let p: P2 = from, d = dir, left = reach, line: number | null = null, lineRoom = 0;
    for (let k = 0; k < 5 && left > 0.04; k++) {
      const probe: P2 = [p[0] + d[0] * 0.004, p[1] + d[1] * 0.004];
      const s = shards.find(q => splittable(q) && inside(q.pts, probe));
      if (!s || s.area < 0.01) return;
      const [t, edge, corner] = exit(s.pts, probe, d);
      if (!Number.isFinite(t)) return;
      const end: P2 = [probe[0] + d[0] * t, probe[1] + d[1] * t];
      const parts = [clipLeft(s.pts, probe, d), clipLeft(s.pts, probe, [-d[0], -d[1]])];
      if (parts.some(x => measure(x).inr < 0.014)) return;
      replace(s, parts, freeing(origin));
      addCut(p, end, w, origin, wait, gs, heat, 0.7);
      const arrive = (x: P2) => now + wait + Math.hypot(x[0] - origin[0], x[1] - origin[1]) / gs;
      const along = Math.atan2(d[1], d[0]);
      if (line !== null) addPools(p, along, line, w, arrive(p), Math.min(t, lineRoom));
      addPools(end, along + Math.PI, edge, w, arrive(end), Math.min(t, corner));
      if (k === 0 && inner) { // it began inside the shard: the other half of the cut
        const [t2, edge2, corner2] = exit(s.pts, p, [-d[0], -d[1]]);
        if (Number.isFinite(t2)) {
          const back: P2 = [p[0] - d[0] * t2, p[1] - d[1] * t2];
          addCut(p, back, w, origin, wait, gs, heat, 0.7);
          addPools(back, along, edge2, w, arrive(back), Math.min(t2, corner2));
        }
      }
      line = edge;
      lineRoom = corner;
      left -= t;
      p = end;
      const turn = range(rnd, -0.3, 0.3);
      d = [d[0] * Math.cos(turn) - d[1] * Math.sin(turn), d[0] * Math.sin(turn) + d[1] * Math.cos(turn)];
      w *= 0.8;
    }
  }

  /** A web of cracks around c: spokes to the edge of the shard it hits, rings between them. */
  function shatter(c: P2, spokes: number, rings: number, radius: number, w: number, wait: number, gs: number, heat: number): ShardState[] {
    const s = shards.find(q => splittable(q) && inside(q.pts, c));
    if (!s) return [];
    const a0 = rnd() * Math.PI * 2;
    const ang = Array.from({ length: spokes }, (_, i) => a0 + ((i + range(rnd, -0.3, 0.3)) / spokes) * Math.PI * 2);
    const dirs = ang.map((a): P2 => [Math.cos(a), Math.sin(a)]);
    const exits = dirs.map(d => exit(s.pts, c, d));
    const lens = exits.map(e => e[0]);
    const radii = Array.from({ length: rings }, (_, k) => ang.map(() => radius * (0.16 + 0.84 * Math.pow((k + 0.5) / (rings - 0.5), 1.2)) * range(rnd, 0.8, 1.2)));
    const parts: P2[][] = [];
    for (let i = 0; i < spokes; i++) {
      const j = (i + 1) % spokes;
      let wedge = clipLeft(clipLeft(s.pts, c, dirs[i]), c, [-dirs[j][0], -dirs[j][1]]);
      for (let k = 0; k < rings; k++) {
        const ri = radii[k][i], rj = radii[k][j];
        if (ri > lens[i] * 0.94 || rj > lens[j] * 0.94) break;
        if (rnd() < 0.16 + 0.1 * k) continue; // rings are never complete
        const p: P2 = [c[0] + dirs[i][0] * ri, c[1] + dirs[i][1] * ri], q: P2 = [c[0] + dirs[j][0] * rj, c[1] + dirs[j][1] * rj];
        const d: P2 = [q[0] - p[0], q[1] - p[1]];
        const inner = clipLeft(wedge, p, d), outer = clipLeft(wedge, p, [-d[0], -d[1]]);
        if (measure(inner).area < 2e-5 || measure(outer).area < 2e-5) continue;
        parts.push(inner);
        wedge = outer;
        addCut(p, q, w * 0.66, c, wait + 0.15 * beat, gs, heat);
        const along = Math.atan2(d[1], d[0]);
        addPools(p, along, ang[i], w * 0.7, now + wait + 0.3 * beat + ri / gs, Math.min(Math.hypot(...d), ri, lens[i] - ri));
        addPools(q, along + Math.PI, ang[j], w * 0.7, now + wait + 0.3 * beat + rj / gs, Math.min(Math.hypot(...d), rj, lens[j] - rj));
      }
      parts.push(wedge);
    }
    const made = replace(s, parts, freeing(c));
    dirs.forEach((d, i) => {
      const end: P2 = [c[0] + d[0] * lens[i], c[1] + d[1] * lens[i]];
      addCut(c, end, w * range(rnd, 0.8, 1.35), c, wait, gs, heat, 0.45);
      addPools(end, ang[i] + Math.PI, exits[i][1], w * 0.8, now + wait + lens[i] / gs, Math.min(lens[i], exits[i][2]));
      flowing.push({ c, a: ang[i], b: ang[(i + 1) % spokes], w, size: Math.min(range(rnd, 0.03, 0.06), lens[i] * 0.75, lens[(i + 1) % spokes] * 0.75), at: now + wait, step: 0 });
      if (radius * 1.7 > lens[i]) crackThrough(end, d, radius * 1.7 - lens[i], w * 0.7, c, wait, gs, heat, false);
    });
    cuts.push({ a: c, b: c, w: w * 1.2, w2: w * 1.2, made: now });
    pieces.push({ a: c, b: c, w: w * 1.2, w2: w * 1.2, crackAt: now, goldAt: now + wait, heat, cracked: false });
    return made;
  }

  /** Knocks small shards out; they come back as gold or as a piece of another pot. */
  function knockOut(near: P2, count: number) {
    const gold = shards.reduce((a, s) => a + (s.kind === 5 && visible(s.c) ? s.area : 0), 0) / (4 * halfW * halfH / viewScale ** 2);
    const pool = shards.filter(s => splittable(s) && s.kind === 0 && visible(s.c, 0.95) && s.inr > 0.022 && s.area < 0.05)
      .map(s => ({ s, d: Math.hypot(s.c[0] - near[0], s.c[1] - near[1]) + rnd() * 0.25 }))
      .sort((a, b) => a.d - b.d).slice(0, count);
    for (const { s, d } of pool) {
      s.lostAt = now + d / CRACK_SPEED + 0.08;
      s.backAs = s.inr < REACH * 0.75 && gold < 0.12 && rnd() < 0.62 ? 5 : 1 + Math.floor(rnd() * 4);
      s.backAt = s.lostAt + beat * (s.backAs === 5 ? range(rnd, 1, 3) : range(rnd, 3, 8));
    }
  }

  /** Somewhere worth hitting: a large shard, rarely in the dead centre, not where it just was. */
  function pickSite(minArea: number, reach = 0.85): P2 | null {
    let best: P2 | null = null, score = -1;
    for (let i = 0; i < 40; i++) {
      const p: P2 = [range(rnd, -reach, reach) * halfW / viewScale, range(rnd, -reach, reach) * halfH / viewScale];
      const s = shards.find(q => splittable(q) && inside(q.pts, p));
      if (!s || s.area < minArea) continue;
      const room = Math.min(1, Math.hypot(p[0] - site[0], p[1] - site[1]) / 0.7);
      const v = (Math.min(s.area, 1.2) + 0.1) * (0.4 + room) * (0.5 + rnd());
      if (v > score) { score = v; best = p; }
    }
    return best;
  }

  /** A plate with a few old, quiet repairs. */
  function newPlate(animated: boolean) {
    shards = []; cuts = []; pieces = []; pools = []; flowing = []; newShards = [];
    const D = DOMAIN;
    shards.push(makeShard(0, [[-D, -D], [D, -D], [D, D], [-D, D]], null, 0));
    newShards.push(shards[0]);
    craze = 0.06;
    plateAge = 0;
    const gs = 0.55, h = 0.42;
    const x = range(rnd, 0.35, 0.6) * halfW * (rnd() < 0.5 ? -1 : 1), y = range(rnd, -0.3, 0.3) * halfH;
    const a = range(rnd, 1.1, 2.0);
    // one old break: a long seam and two that branch off it
    const o: P2 = [x, y];
    crackFrom(o, a, gs, h);
    crackFrom([x * 0.4, y * 0.5], a + range(rnd, 1.1, 1.9), gs, h);
    crackFrom([-x * 0.9, -y - 0.2 * halfH], a + range(rnd, 0.7, 1.4), gs, h);
    if (!animated) settle();
  }
  function crackFrom(o: P2, ang: number, gs: number, heat: number) {
    crackThrough(o, [Math.cos(ang), Math.sin(ang)], 9, 0.0052, o, 0.4, gs, heat);
  }

  /** Everything queued is done and cold. */
  function settle() {
    for (const p of pieces) { p.crackAt = p.goldAt = now; p.heat = 0; }
    for (const p of flowing) p.at = -1e9;
    for (const s of shards) {
      s.loose = 0.22; s.freeAt = 0;
      if (s.backAt < Infinity) { s.kind = s.backAs; s.lostAt = s.backAt = Infinity; s.grow = s.kind === 5 ? 0.09 : 0; }
    }
  }

  const damage = () => clamp((shards.length - 8) / FULL_PLATE, 0, 1);

  /** Breaks in a plate without showing it (`?damage=`). */
  function preAge(amount: number) {
    let n = 0;
    while (damage() < amount && n++ < 400) {
      const big = n % 9 === 1;
      const c = pickSite(big ? 0.05 : 0.012);
      if (!c) break;
      site = c;
      if (big) { shatter(c, 9, 3, 0.5, 0.0075, 0, 1, 0); knockOut(c, 2); }
      else if (n % 3 === 0) shatter(c, 4, 1, 0.16, 0.0055, 0, 1, 0);
      else crackThrough(c, [Math.cos(n), Math.sin(n)], 0.3, 0.005, c, 0, 1, 0);
    }
    craze = amount * 0.9;
    plateAge = amount * 230;
    settle();
  }

  // --- what the music does -----------------------------------------------------------------------
  let pulse = 0, kickS = 0, snareS = 0, hatS = 0, bassS = 0, energyS = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0;
  let dropDue = 0, wasDrop = 0, sinceStrong = 0, sinceBig = 99;
  let beats = 0, sinceWeb = 99, quiet = 0, sinceFracture = 0;
  let way = 0.1;
  let push = 0, shake = 0, spin = 0;
  let pour = -1, pourWish = 0;
  let title: string | undefined;
  const waves = [0, 1, 2, 3].map(() => ({ x: 0, y: 0, r: 0, a: 0 }));
  let wave = 0;
  const sweep = { x: 0, y: 0, r: 9, a: 0 };
  const bars = new Float32Array(24), barLo = new Float32Array(24), barHi = new Float32Array(24).fill(0.3);
  const hairs: { a: P2; b: P2; at: number; v: number }[] = [];

  interface Speck { x: number; y: number; vx: number; vy: number; size: number; life: number; span: number; chip: number; far: number; tw: number }
  const specks: Speck[] = [];

  /** Plate space to screen space (the inverse of toPlate in the shader). */
  let camX = 0, camY = 0, camRoll = 0, camPersp = 0.1, zoom = 1;
  function toScreen(p: P2): P2 {
    const x = (p[0] - camX) * zoom, y = (p[1] - camY) * zoom;
    const c = Math.cos(-camRoll), s = Math.sin(-camRoll);
    const a = x * c - y * s, b = x * s + y * c;
    const k = 1 / (1 + (camPersp * b) / halfH);
    return [a * k, b * k];
  }

  function burst(at: P2, count: number, force: number) {
    const [x, y] = toScreen(at);
    for (let i = 0; i < count && specks.length < DUST; i++) {
      const a = rnd() * Math.PI * 2, v = force * Math.pow(rnd(), 1.6);
      const chip = rnd() < 0.3 ? 1 : 0;
      specks.push({
        x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v + force * 0.15, size: range(rnd, 0.0016, chip ? 0.005 : 0.0038),
        life: 0, span: range(rnd, 0.5, 1.6), chip, far: 0, tw: rnd() * 6.28,
      });
    }
  }

  function strike(c: P2, strength: number) {
    waves[wave] = { x: c[0], y: c[1], r: 0.02, a: 0.35 + 0.75 * strength };
    wave = (wave + 1) % 4;
    // shards near the hit jump
    for (const s of shards) {
      if (!visible(s.c, 1.2)) continue;
      const dx = s.c[0] - c[0], dy = s.c[1] - c[1], d = Math.hypot(dx, dy) + 0.02;
      const f = strength * Math.exp(-d * 2.2) * (0.35 + s.loose);
      s.vx += (dx / d) * f * -1.5; s.vy += (dy / d) * f * -1.5;
      s.vl += f * 0.22;
    }
    // a star of hairlines that closes again by itself
    const n = 4 + Math.floor(rnd() * 3), a0 = rnd() * 6.28;
    for (let i = 0; i < n; i++) {
      let a = a0 + (i / n) * 6.28 + range(rnd, -0.3, 0.3), p = c;
      const steps = 3 + Math.floor(strength * 5 * rnd());
      for (let k = 0; k < steps; k++) {
        a += range(rnd, -0.28, 0.28);
        const l = range(rnd, 0.025, 0.07);
        const q: P2 = [p[0] + Math.cos(a) * l, p[1] + Math.sin(a) * l];
        hairs.push({ a: p, b: q, at: now + k * 0.012, v: 1.25 });
        p = q;
      }
    }
  }

  /** A hit on the plate; `strength` 0..1 decides how far the fracture spreads. */
  function hit(strength: number, big: boolean) {
    const room = FULL_PLATE + 60 - shards.length;
    // the pace: a plate takes about five minutes of steady music to fill
    const want = 10 + FULL_PLATE * (1 - Math.exp(-plateAge / 150)) * 1.06;
    const web = big || (strength >= STRONG_BEAT && sinceWeb >= 8 && shards.length < want);
    sinceFracture = 0;
    const wait = beat * (big ? 0.9 : 0.5), gs = clamp(0.75 / beat, 0.6, 2.4);
    const c = (web ? pickSite(0.12, 0.55) ?? pickSite(0.04, 0.75) : pickSite(0.018)) ?? pickSite(0.004) ?? site;
    site = c;
    if (room > 0 && web) {
      sinceWeb = 0;
      const k = big ? 1 : 0.35 + 0.4 * strength;
      shatter(c, Math.round(6 + 7 * k), big ? 5 : 2 + Math.round(rnd()), 0.28 + 0.5 * k, 0.0056 + 0.0032 * k, wait, gs, 0.95 + 0.25 * k);
      knockOut(c, big ? 6 : shards.length > 60 ? 2 : 1);
      burst(c, big ? 110 : 34, big ? 2.1 : 1.1);
    } else if (room > 0 && shards.length < want + 14) {
      if (strength > 0.6 && rnd() < 0.3) shatter(c, 3 + Math.floor(rnd() * 2), 1, 0.12, 0.0052, wait, gs, 0.9);
      else {
        const a = rnd() * 6.28;
        crackThrough(c, [Math.cos(a), Math.sin(a)], 0.12 + 0.5 * strength * rnd(), 0.0026 + 0.0036 * strength * rnd(), c, wait, gs, 0.85);
      }
      burst(c, 8 + Math.round(8 * strength), 0.7);
    } else burst(c, 6, 0.5);
    strike(c, big ? 1.25 : strength);
  }

  function startPour() {
    if (pour >= 0) return;
    pour = 0;
    pourWish = 0;
    glazeSeed[1] = Math.random() * 40;
    drawGlaze(1);
  }
  function endPour() {
    pour = -1;
    glaze.reverse();
    glazeSeed.reverse();
    newPlate(true);
    mapsDirty = true;
  }

  function readAudio(audio: AudioFrame, sens: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const sm = (prev: number, v: number, s: number) => prev + (Math.min(1.4, v * sens) - prev) * (1 - tau(s));
    if (audio.beat.confidence > 0.3 && audio.beat.period > 0) beat = clamp(audio.beat.period, 0.3, 1.1);
    const rms = audio.silent ? 0 : audio.level.rms;
    energyS += (Math.min(1, rms * sens * 2.2) - energyS) * (1 - tau(0.4));
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; }
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01 ? clamp((eFast / eSlow - 1.1) * 3, 0, 1) * clamp((eWarm - 3) / 3, 0, 1) : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.12 : 1.1));
    // a drop is remembered until the first real kick: the loudness often jumps before the drums do
    // (armed once per rise, and not when the break that started it has just landed)
    dropDue = drop > 0.5 && wasDrop <= 0.5 && sinceBig > 1.5 ? 6 : Math.max(0, dropDue - dt);
    wasDrop = drop;
    sinceStrong += dt;
    sinceBig += dt;

    // (soft music breaks the plate more slowly)
    if (!audio.silent) { plateAge += dt * (0.35 + 0.65 * Math.min(1, energyS * 1.7)); quiet = 0; } else quiet += dt;
    sinceFracture += dt;

    if (beatHit(audio)) {
      const st = Math.min(1, beatStrength(audio) * Math.sqrt(sens));
      pulse = Math.max(pulse, st);
      beats++; sinceWeb++;
      if (pour < 0) {
        // the big break: the kick that lands a drop, or the first one after a passage without drums.
        // Right after a jump in loudness the strengths read low, so a drop waits 1.5 s at most for a strong one
        const strong = beatStrength(audio) >= STRONG_BEAT;
        const big = eWarm > 5 && (dropDue > 0 ? sinceBig > 4 && (strong || dropDue < 4.5) : strong && sinceBig > 10 && sinceStrong > 3);
        if (strong) sinceStrong = 0;
        if (big) { dropDue = 0; sinceBig = 0; shake = 1; }
        hit(st, big);
      } else {
        waves[wave] = { x: range(rnd, -1, 1) * halfW, y: range(rnd, 0, 1) * halfH, r: 0.02, a: 0.5 * st };
        wave = (wave + 1) % 4;
      }
      push += 0.5 * st;
    }
    // soft music without beats still ages the plate, slowly
    if (pour < 0 && !audio.silent && sinceFracture > 7) {
      sinceFracture = 0;
      const c = pickSite(0.05);
      if (c) { site = c; const a = rnd() * 6.28; crackThrough(c, [Math.cos(a), Math.sin(a)], 0.5, 0.0046, c, beat, 0.5, 0.6); }
    }
    if (audio.onsets.snare.hit) {
      const st = Math.min(1.1, (0.35 + 0.65 * audio.onsets.snare.strength) * Math.sqrt(sens));
      Object.assign(sweep, { x: site[0], y: site[1], r: 0, a: Math.max(sweep.a, st) });
    }
    if (audio.onsets.hat.hit) craze = Math.min(1, craze + 0.0035 * Math.min(1.5, sens) * (1 - craze));

    pulse *= tau(0.16);
    push *= tau(0.22);
    shake *= tau(0.35);
    kickS = sm(kickS, audio.onsets.kick.envelope, 0.04);
    snareS = sm(snareS, audio.onsets.snare.envelope, 0.04);
    hatS = sm(hatS, audio.onsets.hat.envelope, 0.03);
    bassS = sm(bassS, audio.silent ? 0 : audio.bands.bass, 0.1);

    // the glaze follows the balance of the music: bright and airy = celadon, dark = ink, dense mids = oxblood
    const b = audio.bands;
    const lo = b.sub + b.bass, mi = b.lowMid + b.mid, hi = b.highMid + b.treble;
    const sum = lo + mi + hi + 0.05;
    const melody = bars[8] * 0.2 + bars[11] * 0.35 + bars[14] * 0.35;
    // 0 celadon, 0.5 ink, 1 oxblood
    const wayT = lockedGlaze >= 0 ? [-0.15, 0.5, 1.15][lockedGlaze]
      : clamp(0.5 + 1.5 * (mi / sum - 0.36) - 1.5 * (hi / sum - 0.16) + 0.5 * (energyS - 0.4) + 0.25 * (melody - 0.35), 0, 1);
    way += (wayT - way) * (lockedGlaze >= 0 ? 1 : 1 - tau(1.2));

    // a new plate: the old one is full, or there has been a long silence
    if (pour < 0) {
      if (shards.length >= FULL_PLATE || plateAge > 420) {
        pourWish += dt;
        if (eFast < eSlow * 0.8 || pourWish > 24) startPour();
      }
      if (quiet > 6 && damage() > 0.04) startPour();
    }
  }

  /** 24 log-spaced spectrum bars, each in its own slowly adapting range. */
  function readSpectrum(audio: AudioFrame, sens: number, dt: number) {
    const spec = audio.spectrum({ fftSize: 2048, smoothing: 0.75 });
    const fall = 1 - Math.exp(-dt / 0.2), loRise = 1 - Math.exp(-dt / 1.5), hiFall = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 24; i++) {
      const a = Math.floor(2 * Math.pow(220, i / 24)), b = Math.max(a + 1, Math.floor(2 * Math.pow(220, (i + 1) / 24)));
      const x = audio.silent ? 0 : avg(spec, a, b) / 255;
      barLo[i] = x < barLo[i] ? x : barLo[i] + (x - barLo[i]) * loRise;
      barHi[i] = x > barHi[i] ? x : barHi[i] + (x - barHi[i]) * hiFall;
      const v = clamp(((x - barLo[i]) / Math.max(0.12, barHi[i] - barLo[i])) * Math.min(1, x * 3) * sens, 0, 1);
      bars[i] = v > bars[i] ? bars[i] + (v - bars[i]) * 0.6 : bars[i] + (v - bars[i]) * fall;
    }
  }

  // --- simulation --------------------------------------------------------------------------------
  const heatStamps: number[][] = [];
  const seamStamps: number[][] = [];
  const poolStamps: number[][] = [];
  const poolStamp = (p: Pool, k: number) => [...p.c, p.a, p.b, p.w, p.size * 1.3, p.size * k, 0];

  function moveShards(dt: number) {
    const h = Math.min(dt, 1 / 30);
    for (const s of shards) {
      if (now > s.freeAt) {
        const size = clamp(0.2 / (Math.sqrt(s.area) + 0.06), 0.25, 1.5);
        // the bigger a shard, the less it may tip: its edge rises about the same
        const amp = Math.min((0.055 + 0.17 * bassS * s.loose + 0.10 * drop * s.loose) * size, 0.016 / Math.sqrt(s.area));
        const ax = (s.dir[0] * amp - s.tx) * 190 - s.vx * 13, ay = (s.dir[1] * amp - s.ty) * 190 - s.vy * 13;
        s.vx += ax * h; s.vy += ay * h;
        s.tx = clamp(s.tx + s.vx * h, -0.4, 0.4); s.ty = clamp(s.ty + s.vy * h, -0.4, 0.4);
        const al = ((0.012 + 0.03 * bassS) * s.loose * size - s.lift) * 150 - s.vl * 12;
        s.vl += al * h;
        s.lift = clamp(s.lift + s.vl * h, -0.05, 0.09);
        s.loose += (0.22 - s.loose) * (1 - Math.exp(-dt / (beat * 14)));
      }
      if (now > s.lostAt) {
        if (now < s.backAt) s.there = Math.max(0, s.there - dt / 0.16);
        else if (s.backAs === 5) {
          if (s.grow === 0) heatStamps.push([s.c[0], s.c[1], s.c[0], s.c[1], s.inr * 0.9, s.inr + 0.05, 1.15, 0]);
          s.grow += (dt / (beat * 2.2)) * 0.085;
          if (s.grow >= 0.085) { s.grow = 0.09; s.kind = 5; s.there = 1; s.lostAt = s.backAt = Infinity; s.loose = 0.2; }
        } else {
          if (s.there === 0) { s.kind = s.backAs; s.lift = -0.05; s.loose = 0.8; }
          s.there = Math.min(1, s.there + dt / 0.5);
          if (s.there >= 1) s.lostAt = s.backAt = Infinity;
        }
      }
      const o = s.id * 4, r1 = MAX_SHARDS * 4 + o, r2 = MAX_SHARDS * 8 + o;
      shardData[o] = s.c[0]; shardData[o + 1] = s.c[1]; shardData[o + 2] = s.tx; shardData[o + 3] = s.ty;
      shardData[r1] = s.lift; shardData[r1 + 1] = s.grow; shardData[r1 + 2] = s.kind; shardData[r1 + 3] = s.there;
      shardData[r2] = s.seed; shardData[r2 + 1] = now > s.freeAt ? clamp((s.loose - 0.22) / 0.78, 0, 1) : 0;
    }
  }

  function runPieces() {
    let keep = 0;
    for (const p of pieces) {
      if (!p.cracked && now >= p.crackAt) {
        p.cracked = true;
        seamStamps.push([...p.a, ...p.b, p.w * 0.8, REACH, 1, p.w2 * 0.8]);
      }
      if (p.cracked && now >= p.goldAt) {
        seamStamps.push([...p.a, ...p.b, p.w, REACH, 2, p.w2]);
        if (p.heat > 0) heatStamps.push([...p.a, ...p.b, p.w + 0.004, 0.03, p.heat, 0]);
        continue;
      }
      pieces[keep++] = p;
    }
    pieces.length = keep;
    keep = 0;
    // pools fill up in a few steps after the seam got there
    for (const p of flowing) {
      const k = Math.min(1, (now - p.at) / (beat * 1.6));
      if (k > 0 && k * 24 >= p.step) {
        poolStamps.push(poolStamp(p, k));
        if (p.step === 0 && p.at > 0) heatStamps.push([...p.c, ...p.c, 0.008, 0.045, 1.0, 0]);
        p.step = Math.floor(k * 24) + 1;
        if (k >= 1) { pools.push(p); continue; }
      }
      flowing[keep++] = p;
    }
    flowing.length = keep;
    keep = 0;
    for (const l of hairs) {
      if (now >= l.at) heatStamps.push([...l.a, ...l.b, 0.0004, 0.0068, 0, l.v]);
      else hairs[keep++] = l;
    }
    hairs.length = keep;
  }

  function moveDust(dt: number) {
    // a little gold powder always hangs in the light
    if (specks.length < DUST && rnd() < dt * (4 + 26 * energyS)) {
      const far = rnd() < 0.25 ? 1 : 0;
      specks.push({
        x: range(rnd, -1, 1) * halfW, y: range(rnd, -1, 1) * halfH, vx: range(rnd, -0.03, 0.03), vy: range(rnd, -0.03, 0.02),
        size: far ? range(rnd, 0.008, 0.02) : range(rnd, 0.0012, 0.0032), life: 0, span: range(rnd, 3, 7), chip: 0, far, tw: rnd() * 6.28,
      });
    }
    let keep = 0;
    for (const s of specks) {
      s.life += dt;
      if (s.life > s.span) continue;
      const drag = Math.exp(-dt * (s.span > 2.5 ? 0.3 : 3.2));
      s.vx *= drag; s.vy = s.vy * drag - dt * (s.span > 2.5 ? 0 : 0.35 + 0.5 * s.chip);
      s.x += s.vx * dt; s.y += s.vy * dt;
      const k = s.life / s.span;
      const on = Math.min(1, k * 8) * (1 - k) * (0.55 + 0.45 * Math.sin(s.tw + s.life * (5 + 7 * (1 - s.far))));
      const v = Math.hypot(s.vx, s.vy);
      dust.data.set([s.x, s.y, s.size, (s.far ? 0.07 : s.span > 2.5 ? 0.7 : 3.2 * (1 - 0.8 * s.chip)) * on * (0.6 + 0.8 * energyS),
        Math.atan2(s.vy, s.vx), Math.min(5, v * 4), s.chip, s.far], keep * 8);
      specks[keep++] = s;
    }
    specks.length = keep;
  }

  // --- drawing into the maps ---------------------------------------------------------------------
  function drawStamps(target: Target, program: typeof G.seam, list: number[][], equation: number) {
    gl.enable(gl.BLEND);
    for (let i = 0; i < list.length; i += STAMPS) {
      const part = list.slice(i, i + STAMPS);
      part.forEach((v, k) => stamps.data.set(v, k * 8));
      gl.bindBuffer(gl.ARRAY_BUFFER, stamps.buf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, stamps.data, 0, part.length * 8);
      gl.blendEquation(equation);
      gl.blendFunc(gl.ONE, gl.ONE);
      P.drawInstanced(target, program, stamps.vao, 6, part.length);
    }
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
    list.length = 0;
  }

  function drawShards(list: ShardState[]) {
    const v: number[] = [];
    for (const s of list) {
      for (let i = 1; i < s.pts.length - 1; i++) {
        for (const p of [s.pts[0], s.pts[i], s.pts[i + 1]]) v.push(p[0], p[1], s.id);
      }
    }
    if (!v.length) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STREAM_DRAW);
    P.drawInstanced(idT, G.shard, meshVao, v.length / 3, 1);
  }

  function drawGlaze(i: number) {
    for (const [p, t] of [[G.glazeA, glaze[i].a], [G.glazeB, glaze[i].b], [G.glazeC, glaze[i].c]] as const) {
      P.use(p);
      gl.uniform1f(p.loc('seed'), glazeSeed[i]);
      P.draw(t, p);
    }
  }

  function clear(t: Target, v: number) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.clearColor(v, v, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Redraws every map from the plate (after a resize, a zoom or a new plate). */
  function redrawMaps() {
    mapsDirty = false;
    clear(seamT, REACH);
    clear(heatT, 0);
    drawGlaze(0);
    if (pour >= 0) drawGlaze(1);
    // cuts made just now (a new plate) still have to run; all others are drawn whole
    const all: number[][] = [];
    for (const c of cuts) if (now - c.made > 0.1 || !pieces.length) all.push([...c.a, ...c.b, c.w * 0.8, REACH, 1, c.w2 * 0.8], [...c.a, ...c.b, c.w, REACH, 2, c.w2]);
    for (const p of pieces) p.cracked = false;
    drawStamps(seamT, G.seam, all, gl.MIN);
    drawStamps(seamT, G.pool, pools.map(p => poolStamp(p, 1)), gl.MIN);
    drawShards(shards);
    newShards = [];
  }

  // Display the image behind the WebGL canvas so even non-CORS Sendspin covers work.
  // Its projection is the inverse of toPlate(), including the camera's perspective divide.
  let artwork = '', printStrength = 0;
  let cover: HTMLImageElement | null = null;
  function setCover(url: string) {
    if (url === artwork) return;
    artwork = url;
    printStrength = 0;
    cover?.remove();
    cover = null;
    if (!url) return;
    const image = new Image();
    image.alt = '';
    image.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none';
    image.src = url;
    cover = image;
  }

  function projectCover(image: HTMLImageElement, dt: number) {
    if (!image.complete || !image.naturalWidth) return;
    if (!image.isConnected) {
      // These demo covers are printable CD inserts. The front is the upper left square.
      if (/^https:\/\/sendspin-demo\.voltviz\.com\/artwork\/[56]\.png$/.test(image.src)) {
        image.style.setProperty('object-view-box', 'inset(2% 35% 57% 1%)');
        image.style.objectPosition = '50% 20%';
      }
      canvas.before(image);
    }
    printStrength = Math.min(1, printStrength + dt * 1.6);
    const c = Math.cos(camRoll), s = Math.sin(camRoll);
    const scale = cssHeight / (2 * halfH);
    // Keep the print fixed to the plate with room for the camera to drift. On very
    // tall or wide screens the rolled, far corners can reach beyond the normal margin.
    const far = 1 / (1 - camPersp);
    const unit = Math.max(zoom * MARGIN / viewScale,
      far * (c + Math.abs(s) * halfH / halfW) + zoom * Math.abs(camX) / halfW,
      far * (c + Math.abs(s) * halfW / halfH) + zoom * Math.abs(camY) / halfH) / scale;
    const column = (a: number, b: number, w: number) => [a * scale, -b * scale, 0, w + b * camPersp / halfH];
    image.style.transform = `matrix3d(${[
      ...column(c * unit, -s * unit, 0), ...column(-s * unit, -c * unit, 0),
      0, 0, 1, 0, ...column(-zoom * (c * camX + s * camY), zoom * (s * camX - c * camY), 1),
    ].join(',')})`;
  }

  // --- uniforms ----------------------------------------------------------------------------------
  function writeUniforms(time: number, hue: number) {
    const f = ubo.data;
    f.set([halfW, halfH, (2 * halfH) / SH, zoom], 0);
    f.set([camX, camY, camRoll, camPersp], 4);
    f.set([extX, extY, texel, craze], 8);
    f.set([time, spin, pulse, drop], 12);
    f.set([kickS, snareS, hatS, bassS], 16);
    f.set([way, printStrength, 0.35 + 0.65 * energyS, 0.0105 * Math.pow(damage(), 1.4)], 20);
    const la = 2.35 + 0.42 * Math.sin(spin * 0.21) + 0.12 * Math.sin(spin * 0.083);
    f.set([Math.cos(la), Math.sin(la), 0.42, 0.86 + 0.16 * energyS + 0.10 * pulse], 24);
    f.set([pour >= 0 ? 1 : 0, pour >= 0 ? extY * 1.35 - pour * extY * 2.75 : 0, 0, spin], 28);
    f.set([sweep.x, sweep.y, sweep.r, sweep.a], 32);
    f.set([PLATE_X, PLATE_Y, energyS, (hue * Math.PI) / 180], 36);
    waves.forEach((w, i) => f.set([w.x, w.y, w.r, w.a], 40 + i * 4));
    f.set(bars, 56);
    f.set([1.22 + 0.10 * pulse + 0.12 * drop, 0.75 + 0.3 * drop, 0.035, 0], 80);
    f.set([W, H, SW, SH], 84);
  }

  let started = false;

  return app.instance({
    resize: build,

    frame({ audio, settings, dt, time, metadata }) {
      if (title && metadata?.title && metadata.title !== title && damage() > 0.04) startPour();
      title = metadata?.title;
      setCover(metadata?.artwork_url?.trim() ?? '');
      const speed = settings.speed;
      if (Math.abs(viewScale - settings.scale) > 1e-3) { viewScale = settings.scale; mapsDirty = true; }
      extX = (halfW * MARGIN) / viewScale;
      extY = (halfH * MARGIN) / viewScale;
      texel = (2 * extY) / seamT.h;
      if (!started) {
        started = true;
        newPlate(startDamage === 0);
        if (startDamage > 0) preAge(startDamage);
      }

      readSpectrum(audio, settings.sensitivity, dt);
      readAudio(audio, settings.sensitivity, dt);
      now += dt * speed;
      spin += dt * speed * (0.5 + 0.9 * energyS);
      for (const w of waves) { w.r += dt * speed * (2.4 - Math.min(1.2, w.r * 0.5)); w.a *= Math.exp(-dt / 0.34); }
      sweep.r += dt * speed * 4.2;
      sweep.a *= Math.exp(-dt / 0.26);
      if (pour >= 0) {
        pour += (dt * speed) / 5.5;
        if (pour >= 1) endPour();
      }

      // the camera breathes over the plate and leans in on every beat
      camX = 0.05 * Math.sin(spin * 0.11) + 0.010 * shake * Math.sin(time * 47);
      camY = 0.035 * Math.sin(spin * 0.083 + 1) + 0.010 * shake * Math.cos(time * 39);
      camX /= viewScale; camY /= viewScale;
      camRoll = 0.035 * Math.sin(spin * 0.061);
      camPersp = 0.085 + 0.03 * Math.sin(spin * 0.07);
      zoom = viewScale * (1.09 + 0.05 * Math.sin(spin * 0.047) + 0.014 * push + 0.03 * drop);
      if (cover) projectCover(cover, dt);

      moveShards(dt * Math.min(1.5, speed));
      runPieces();
      moveDust(dt);
      writeUniforms(time, settings.hueShift);
      ubo.upload();

      if (mapsDirty) redrawMaps();
      if (newShards.length) { drawShards(newShards); newShards = []; }
      if (seamStamps.length) drawStamps(seamT, G.seam, seamStamps, gl.MIN);
      if (poolStamps.length) drawStamps(seamT, G.pool, poolStamps, gl.MIN);
      // heat cools, hairlines close
      gl.enable(gl.BLEND);
      gl.blendColor(Math.exp(-dt * speed / 2.1), Math.exp(-dt * speed / 0.55), 1, 1);
      gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR);
      P.draw(heatT, G.fade);
      gl.disable(gl.BLEND);
      if (heatStamps.length) drawStamps(heatT, G.heat, heatStamps, gl.MAX);

      gl.bindTexture(gl.TEXTURE_2D, dataTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAX_SHARDS, 3, gl.RGBA, gl.FLOAT, shardData);

      P.draw(heightT, G.height, [idT.tex, dataTex]);
      P.draw(emitT, G.emit, [seamT.tex, heatT.tex, idT.tex, dataTex, glaze[0].c.tex]);
      P.draw(e1a, G.down, [emitT.tex]);
      P.draw(e1b, G.blurH, [e1a.tex]);
      P.draw(e1a, G.blurV, [e1b.tex]);
      P.draw(e2b, G.down, [e1a.tex]);
      P.draw(e2a, G.blurH, [e2b.tex]);
      P.draw(e2b, G.blurV, [e2a.tex]);

      P.draw(sceneT, G.scene, [seamT.tex, heatT.tex, idT.tex, dataTex, glaze[0].a.tex, glaze[0].b.tex,
        glaze[1].a.tex, glaze[1].b.tex, e1a.tex, e2b.tex, heightT.tex, glaze[0].c.tex, glaze[1].c.tex]);
      if (specks.length) {
        gl.bindBuffer(gl.ARRAY_BUFFER, dust.buf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, dust.data, 0, specks.length * 8);
        P.drawInstanced(sceneT, G.dust, dust.vao, 6, specks.length, { additive: true });
      }
      P.draw(b1b, G.bright, [sceneT.tex]);
      P.draw(b1a, G.blurH, [b1b.tex]);
      P.draw(b1b, G.blurV, [b1a.tex]);
      P.draw(b2b, G.down, [b1b.tex]);
      P.draw(b2a, G.blurH, [b2b.tex]);
      P.draw(b2b, G.blurV, [b2a.tex]);
      P.draw(null, G.final, [sceneT.tex, b1b.tex, b2b.tex]);
    },

    dispose() {
      cover?.remove();
      for (const t of targets) deleteTarget(gl, t);
      gl.deleteTexture(dataTex);
      gl.deleteBuffer(stamps.buf);
      gl.deleteBuffer(dust.buf);
      gl.deleteBuffer(meshBuf);
    },
  });
};

export default Kintsugi;

export const options = [
  choice('glaze', 'Glaze', GLAZES),
  choice('damage', 'Mended at the start', [['0', 'Whole plate'], ['0.3', 'A few cracks'], ['0.6', 'Many cracks'], ['1', 'Full of gold']], { standard: '0' }),
];
