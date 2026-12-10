/**
 * Tesla Coil (Claude): a concert for two coils (raw WebGL2 + GLSL, no library).
 *
 * A dark concert hall, organ pipes at the back, a wet black stage. Two Tesla coils are the
 * orchestra, left and right channel, and a polished brass sphere on an earthed column stands
 * between them: that is where the lightning goes when the beat is heard. Between the coils hangs
 * a string of plasma that is the waveform itself: in quiet music it is nearly all there is.
 *
 * Shots (they change on the bar, `?shot=` holds one): the stage from the stalls, a low camera
 * over the wet floor, the view from the stage into the lit auditorium, one big coil with earthed
 * rods, a coil from above with the spectrum as a crown of streamers, a Jacob's ladder whose arcs
 * climb with the tempo, and a plasma globe. A drop strikes the camera itself and burns a
 * Lichtenberg figure into the picture; the gas in the hall (`?gas=`) changes with it.
 *
 * The arcs are 3D polylines built on the CPU, drawn as instanced Gaussian line integrals. Their
 * light is real: the strongest arcs are the lights of the raymarched hall, with shadows, haze and
 * a mirrored pass for the wet floor.
 *
 * Passes per frame: mirrored arcs → hall (colour + depth) → arcs (tested against that depth) →
 * afterglow → bloom pyramid → final.
 */
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, startGL, type Target } from '../lib/webgl2';
import type { VisualizerFactory } from '../runtime/types';

const MAX_RENDER_PIXELS = 1920 * 1080;
/** The hall is drawn at a fraction of the screen; a GPU that cannot keep up steps down this list. */
const HALL_PIXELS = [1120 * 630, 960 * 540, 800 * 450, 640 * 360];
const MAX_SEGS = 5200;
const SEG_FLOATS = 16;
const LIGHTS = 6;
const UNIFORM_FLOATS = 26 * 4;

// ---------------------------------------------------------------------------------------------
// GLSL. World units are metres, y up; the stage floor is y = 0, the audience is at +z.

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;      // render w, h, aspect, -
  vec4 cam;      // camera position, focal length
  vec4 camR;     // right, time
  vec4 camU;     // up, energy
  vec4 camF;     // forward, backdrop on
  vec4 prop;     // coil x, coil z, centre sphere, ladder
  vec4 prop2;    // globe, earthed rods, -, wetness
  vec4 colA;     // gas colour, exposure
  vec4 colB;     // lamp colour, bloom
  vec4 fx;       // flash, grain, afterglow, fade
  vec4 beat;     // kick, snare, hat, pulse
  vec4 aux;      // afterglow decay, turbulence phase, -, -
  vec4 lp[6];    // lights: position, power
  vec4 spec[8];  // 32 spectrum bars
} u;
`;

// One instanced quad per segment: a (xyz, width), b (xyz, width), (energy a, energy b, space, heat),
// (turbulence, -, -, -). space 0: world, 1: the glass of the lens (x * aspect, y, up).
const ARC_VS = UBLOCK + /* glsl */ `
layout(location = 0) in vec4 s0;
layout(location = 1) in vec4 s1;
layout(location = 2) in vec4 s2;
layout(location = 3) in vec4 s3;
uniform float uMirror;
out vec2 lc;
out vec2 k;
out vec2 e;
out vec2 hd; // heat, depth

const vec2 CS[6] = vec2[6](vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0), vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0));

vec3 turb(vec3 p, float a) {
  float t = u.aux.y;
  return p + a * vec3(sin(p.y * 5.1 + t * 7.0) + 0.6 * sin(p.x * 11.0 - t * 11.0 + p.z * 3.0),
                      sin(p.x * 4.3 - t * 6.0) + 0.6 * sin(p.z * 9.0 + t * 9.0 + p.y * 4.0),
                      sin(p.x * 6.2 + t * 8.0 + p.y * 5.0));
}

void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  lc = vec2(0.0); k = vec2(1.0); e = vec2(0.0); hd = vec2(0.0);
  vec2 a, b;
  float sa = s0.w, sb = s1.w, za = 0.0, zb = 0.0;
  float foc = u.cam.w;
  if (s2.z > 0.5) {
    if (uMirror > 0.5) return;
    a = s0.xy; b = s1.xy;
  } else {
    vec3 pa = turb(s0.xyz, s3.x), pb = turb(s1.xyz, s3.x);
    if (uMirror > 0.5) { pa.y = -pa.y; pb.y = -pb.y; }
    pa -= u.cam.xyz; pb -= u.cam.xyz;
    za = dot(pa, u.camF.xyz); zb = dot(pb, u.camF.xyz);
    const float NEAR = 0.15;
    if (za < NEAR && zb < NEAR) return;
    if (za < NEAR) { pa = mix(pa, pb, (NEAR - za) / (zb - za)); za = NEAR; }
    if (zb < NEAR) { pb = mix(pb, pa, (NEAR - zb) / (za - zb)); zb = NEAR; }
    a = vec2(dot(pa, u.camR.xyz), dot(pa, u.camU.xyz)) * foc / za;
    b = vec2(dot(pb, u.camR.xyz), dot(pb, u.camU.xyz)) * foc / zb;
    sa *= foc / za; sb *= foc / zb;
  }
  float sig = 0.5 * (sa + sb);
  float px = (uMirror > 0.5 ? 2.6 : 1.1) / u.res.y;
  float thin = min(1.0, sig / px);   // below a pixel: keep the width, lose the light
  sig = clamp(sig, px, uMirror > 0.5 ? 0.02 : 0.0046);
  vec2 d = b - a;
  float L = length(d);
  vec2 dir = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r = sig * 3.4;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = a + dir * along + nrm * across;
  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  lc = vec2(along, across) / sig;
  k = vec2(L / sig, 0.0);
  e = s2.xy * mix(0.35, 1.0, thin);
  hd = vec2(s2.w, mix(za, zb, c.x));
}
`;

const ARC_FS = /* glsl */ `
in vec2 lc;
in vec2 k;
in vec2 e;
in vec2 hd;
out vec4 fragColor;
uniform sampler2D hallT;
uniform vec2 uHall; // 1 / target size, or 0 without a depth test

float erf(float x) { // Abramowitz-Stegun 7.1.26
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return sign(x) * y;
}

// The Gaussian spot integrated along the segment, so joints neither gap nor glow.
void main() {
  float I = exp(-0.5 * lc.y * lc.y) * 0.5 * (erf(lc.x * 0.70711) - erf((lc.x - k.x) * 0.70711));
  I *= mix(e.x, e.y, clamp(lc.x / max(k.x, 1e-3), 0.0, 1.0));
  if (uHall.x > 0.0 && hd.y > 0.0) {
    float z = textureLod(hallT, gl_FragCoord.xy * uHall, 0.0).a;
    I *= smoothstep(-0.35, -0.12, z - hd.y);
  }
  fragColor = vec4(I, I * hd.x, 0.0, 1.0);
}
`;

const NOISE = /* glsl */ `
float hash21(vec2 p) {
  uvec2 q = uvec2(ivec2(floor(p))) * uvec2(1597334677u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334677u;
  return float((n ^ (n >> 15)) >> 8) / 16777216.0;
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}
`;

// The hall: rgb = light, a = depth along the view axis.
const HALL_FS = FS_IO + UBLOCK + NOISE + /* glsl */ `
uniform sampler2D reflT;

float caps(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0)) - r;
}
// x: distance, y: material (1 toroid, 2 winding, 3 copper, 4 base, 5 brass, 6 the polished sphere)
vec2 near2(vec2 a, vec2 b) { return a.x < b.x ? a : b; }

vec2 coil(vec3 p) {
  vec3 q = vec3(abs(p.x) - u.prop.x, p.y, p.z - u.prop.y);
  float r = length(q.xz);
  float bound = max(r - 1.15, q.y - 3.5);
  if (bound > 0.5) return vec2(bound, 1.0);
  vec2 d = vec2(length(vec2(r - 0.62, q.y - 3.05)) - 0.2, 1.0);
  d = near2(d, vec2(max(r - 0.6, abs(q.y - 3.05) - 0.05), 1.0));
  d = near2(d, vec2(max(r - 0.25, abs(q.y - 1.78) - 1.12), 2.0));
  float cell = clamp(floor((r - 0.72) / 0.085 + 0.5), -3.0, 3.0);
  d = near2(d, vec2(length(vec2(r - 0.72 - cell * 0.085, q.y - 0.66 - cell * 0.035)) - 0.026, 3.0));
  d = near2(d, vec2(max(r - 0.8, abs(q.y - 0.24) - 0.24) - 0.02, 4.0));
  return d;
}

// The earthed sphere the beats strike: brass on a copper column, rings of porcelain below it.
vec2 sphere(vec3 p) {
  vec3 q = p - vec3(0.0, 0.0, 0.5);
  float r = length(q.xz);
  vec2 d = vec2(length(q - vec3(0.0, 1.62, 0.0)) - 0.27, 6.0);
  d = near2(d, vec2(max(r - 0.05, abs(q.y - 0.9) - 0.6), 3.0));
  d = near2(d, vec2(max(r - 0.12 - 0.028 * sin(q.y * 42.0), abs(q.y - 0.62) - 0.3) * 0.7, 1.0));
  d = near2(d, vec2(max(r - 0.52, abs(q.y - 0.1) - 0.1) - 0.015, 4.0));
  return near2(d, vec2(max(r - 0.34, abs(q.y - 0.26) - 0.06) - 0.015, 4.0));
}

vec2 props(vec3 p) {
  vec2 d = vec2(1e3, 0.0);
  if (u.prop.w > 0.5) {
    vec3 m = vec3(abs(p.x), p.yz);
    d = near2(d, vec2(caps(m, vec3(0.13, 0.55, 0.0), vec3(0.2, 1.0, 0.0), 0.03), 3.0));
    d = near2(d, vec2(caps(m, vec3(0.2, 1.0, 0.0), vec3(0.85, 3.7, 0.0), 0.024), 3.0));
    d = near2(d, vec2(length(m - vec3(0.85, 3.72, 0.0)) - 0.06, 5.0));
    d = near2(d, vec2(max(length(m.xz - vec2(0.13, 0.0)) - 0.085 - 0.02 * sin(p.y * 60.0), abs(p.y - 0.42) - 0.16), 5.0));
    d = near2(d, vec2(length(max(abs(p - vec3(0.0, 0.13, 0.0)) - vec3(0.55, 0.13, 0.32), 0.0)) - 0.02, 4.0));
  }
  if (u.prop2.x > 0.5) {
    d = near2(d, vec2(length(p - vec3(0.0, 1.75, 0.0)) - 0.17, 5.0));
    d = near2(d, vec2(max(length(p.xz) - 0.035, abs(p.y - 1.1) - 0.6), 3.0));
    d = near2(d, vec2(max(length(p.xz) - 0.42 + 0.35 * smoothstep(0.2, 0.75, p.y), abs(p.y - 0.4) - 0.42), 4.0));
  }
  if (u.prop2.y > 0.5) {
    float a = atan(p.z, p.x), c = floor(a / 1.0472) * 1.0472 + 0.5236;
    vec3 q = vec3(p.x * cos(c) + p.z * sin(c) - 3.1, p.y, -p.x * sin(c) + p.z * cos(c));
    d = near2(d, vec2(max(length(q.xz) - 0.03, abs(p.y - 0.7) - 0.7), 3.0));
    d = near2(d, vec2(length(q - vec3(0.0, 1.45, 0.0)) - 0.1, 5.0));
    d = near2(d, vec2(max(length(q.xz) - 0.2, abs(p.y - 0.04) - 0.04), 4.0));
  }
  return d;
}

vec2 map(vec3 p) {
  vec2 d = u.prop.x < 50.0 ? coil(p) : vec2(1e3, 0.0);
  if (u.prop.z > 0.5) d = near2(d, sphere(p));
  return near2(d, props(p));
}

// The stretch of a ray that can meet an object: the union of its ellipsoid hulls (empty: x > y).
void hull(inout vec2 iv, vec3 ro, vec3 rd, vec3 c, float sy, float r) {
  vec3 o = (ro - c) * vec3(1.0, sy, 1.0), d = rd * vec3(1.0, sy, 1.0);
  float a = dot(d, d), b = dot(o, d), h = b * b - a * (dot(o, o) - r * r);
  if (h <= 0.0) return;
  h = sqrt(h);
  if (h < b) return;
  iv = vec2(min(iv.x, (-b - h) / a), max(iv.y, (h - b) / a));
}
vec2 reach(vec3 ro, vec3 rd) {
  vec2 iv = vec2(1e4, -1e4);
  if (u.prop.x < 50.0) {
    hull(iv, ro, rd, vec3(u.prop.x, 1.68, u.prop.y), 0.6, 1.46);
    if (u.prop.x > 0.0) hull(iv, ro, rd, vec3(-u.prop.x, 1.68, u.prop.y), 0.6, 1.46);
  }
  if (u.prop.z > 0.5) hull(iv, ro, rd, vec3(0.0, 0.95, 0.5), 0.6, 0.79);
  if (u.prop.w > 0.5) hull(iv, ro, rd, vec3(0.0, 1.9, 0.0), 0.6, 1.48);
  if (u.prop2.x > 0.5) hull(iv, ro, rd, vec3(0.0, 1.0, 0.0), 0.6, 0.8);
  if (u.prop2.y > 0.5) hull(iv, ro, rd, vec3(0.0, 0.5, 0.0), 2.4, 4.0);
  return iv;
}

vec3 normalAt(vec3 p) {
  const vec2 e = vec2(1.0, -1.0) * 0.0025;
  return normalize(e.xyy * map(p + e.xyy).x + e.yyx * map(p + e.yyx).x + e.yxy * map(p + e.yxy).x + e.xxx * map(p + e.xxx).x);
}

float shadow(vec3 p, vec3 l) {
  float L = length(l), s = 1.0;
  l /= L;
  vec2 iv = reach(p, l);
  if (iv.x > iv.y) return 1.0;
  float t = max(iv.x, 0.06);
  for (int i = 0; i < 16; i++) {
    float d = map(p + l * t).x;
    s = min(s, 9.0 * d / t);
    t += clamp(d, 0.05, 0.6);
    if (s < 0.02 || t > min(L - 0.45, iv.y)) break;
  }
  return clamp(s, 0.0, 1.0);
}

// Direct light of the arcs on a surface: diffuse albedo, specular strength and exponent.
vec3 lit(vec3 p, vec3 n, vec3 v, vec3 alb, float spec, float gloss, bool shad) {
  vec3 c = vec3(0.0);
  for (int i = 0; i < ${LIGHTS}; i++) {
    float w = u.lp[i].w;
    if (w < 0.004) continue;
    vec3 l = u.lp[i].xyz - p;
    float d2 = dot(l, l) + 0.12;
    float s = (shad && i < 2) ? shadow(p, l) : 1.0;
    l = normalize(l);
    float nl = max(dot(n, l), 0.0);
    float sp = pow(max(dot(n, normalize(l + v)), 0.0), gloss);
    c += s * w / d2 * (alb * nl + spec * sp * sqrt(nl));
  }
  return c * mix(u.colA.rgb, vec3(1.0), 0.25);
}

float bar(float i) { int k = int(clamp(i, 0.0, 31.0)); return u.spec[k >> 2][k & 3]; }

// What is behind the stage: organ pipes at z = -7.5, the auditorium at z = 13.
vec3 backdrop(vec3 ro, vec3 rd, float t, bool cheap) {
  if (u.camF.w < 0.5) return vec3(0.0);
  vec3 p = ro + rd * t;
  if (rd.z < 0.0) {
    float id = floor(p.x / 0.46), f = fract(p.x / 0.46) * 2.0 - 1.0;
    float a = abs(id + 0.5);
    float top = 5.2 + 3.1 * abs(cos(a * 0.21)) - 0.03 * a;
    float mouth = 1.5 + 0.35 * abs(cos(a * 0.21));
    float edge = smoothstep(1.0, 0.9, abs(f));
    vec3 n = normalize(vec3(f * 1.25, 0.0, 1.0));
    float pipe = step(p.y, top) * edge;
    float lip = smoothstep(0.09, 0.05, abs(p.y - mouth)) * step(abs(f), 0.62);
    vec3 c = pipe * lit(p, n, -rd, vec3(0.07), 1.1, 18.0, false);
    c *= 1.0 - 0.85 * lip;
    // a lamp at the foot of every pipe, as bright as its band
    float b = bar(a * 1.45);
    float up = exp(-max(p.y - 0.2, 0.0) * mix(1.5, 0.5, b)) * (0.06 + 0.94 * n.z * n.z * n.z);
    c += pipe * u.colB.rgb * up * (0.012 + 0.5 * b * b) * (1.0 - 0.8 * lip);
    c += (1.0 - pipe) * lit(p, vec3(0.0, 0.0, 1.0), -rd, vec3(0.018), 0.0, 1.0, false);
    return c * smoothstep(27.0, 11.0, abs(p.x));
  }
  // rows of little lamps along the balconies
  vec3 c = vec3(0.0);
  float bow = p.x * p.x * 0.012;
  for (int i = 0; i < 4; i++) {
    float y = 1.7 + float(i) * 1.75 + bow;
    float w = 0.9 + 0.12 * float(i);
    float id = floor(p.x / w + 0.5);
    vec2 q = vec2(p.x - id * w, p.y - y);
    float tw = 0.45 + 0.55 * bar(mod(abs(id) * 2.0 + float(i) * 5.0, 24.0));
    float d = length(q);
    c += u.colB.rgb * tw * (0.8 * smoothstep(0.15, 0.1, d) + 0.05 / (0.06 + d * d * 5.0));
    c += u.colB.rgb * 0.025 * tw * smoothstep(0.5, 0.0, q.y + 0.75) * smoothstep(-0.85, -0.72, q.y);
  }
  c += lit(p, vec3(0.0, 0.0, -1.0), -rd, vec3(0.05), 0.0, 1.0, false);
  return c * smoothstep(17.0, 9.0, abs(p.x));
}

vec3 surface(vec3 p, vec3 rd, float m, bool cheap) {
  vec3 n = normalAt(p), v = -rd;
  float fr = pow(1.0 - max(dot(n, v), 0.0), 4.0);
  vec3 amb = vec3(0.0);
  vec3 r = reflect(rd, n);
  // the lit pipes as a soft warm reflection in metal
  float warm = smoothstep(0.1, -0.6, r.z) * exp(-abs(r.y) * 2.2) * (0.05 + 0.22 * bar(3.0));
  if (m < 1.5) return lit(p, n, v, vec3(0.1), 1.5, 60.0, false) + lit(p, n, v, vec3(0.0), 0.3, 7.0, false) + u.colB.rgb * warm;
  if (m < 2.5) {
    float w = p.y * 46.0;
    float s = mix(0.75 + 0.35 * sin(w * 6.2832), 0.9, smoothstep(0.2, 0.6, fwidth(w)));
    return s * (lit(p, n, v, vec3(0.2, 0.085, 0.035), 0.5, 26.0, false) + u.colB.rgb * warm * 0.5);
  }
  if (m < 3.5) return lit(p, n, v, vec3(0.22, 0.09, 0.04), 1.2, 40.0, false) + u.colB.rgb * warm;
  if (m < 4.5) return lit(p, n, v, vec3(0.035), 0.1, 14.0, !cheap) + u.colB.rgb * 0.004;
  if (m > 5.5) {
    // a mirror of brass: the hall's lamps all around its rim, the pipes or balconies in its face
    float face = (0.25 + 0.75 * smoothstep(-0.5, 0.5, sin(atan(r.x, abs(r.z) + 0.2) * 26.0))) * smoothstep(0.75, 0.0, abs(r.y - 0.05));
    vec3 brass = vec3(1.0, 0.78, 0.42);
    return brass * (lit(p, n, v, vec3(0.12), 2.4, 70.0, false) + lit(p, n, v, vec3(0.0), 0.7, 6.0, false)
      + u.colB.rgb * (face * (0.07 + 0.2 * bar(3.0)) + 0.5 * fr)) + u.colA.rgb * fr * (0.15 + 0.8 * u.beat.x);
  }
  return lit(p, n, v, vec3(0.2, 0.14, 0.06), 1.6, 50.0, false) + u.colB.rgb * warm;
}

// Light scattered by the haze on the way: a point light integrated along the ray, in closed form.
vec3 haze(vec3 ro, vec3 rd, float t) {
  float s = 0.0;
  for (int i = 0; i < ${LIGHTS}; i++) {
    float w = u.lp[i].w;
    if (w < 0.004) continue;
    vec3 l = u.lp[i].xyz - ro;
    float b = dot(l, rd), h = sqrt(max(dot(l, l) - b * b, 0.0) + 0.09);
    s += w * (atan((t - b) / h) + atan(b / h)) / h;
  }
  return u.colA.rgb * s * 0.0048;
}

vec3 trace(vec3 ro, vec3 rd, float tmax, int steps, out float t, out float m) {
  m = 0.0;
  vec2 iv = reach(ro, rd);
  t = max(iv.x, 0.02);
  if (iv.x > iv.y) { t = tmax; return ro + rd * t; }
  tmax = min(tmax, iv.y);
  for (int i = 0; i < steps; i++) {
    vec2 d = map(ro + rd * t);
    if (d.x < 0.0012 * t + 0.0008) { m = d.y; break; }
    t += d.x;
    if (t > tmax) break;
  }
  return ro + rd * t;
}

void main() {
  vec2 q = vec2((vUv.x * 2.0 - 1.0) * u.res.z, 1.0 - vUv.y * 2.0);
  vec3 ro = u.cam.xyz;
  vec3 rd = normalize(q.x * u.camR.xyz + q.y * u.camU.xyz + u.cam.w * u.camF.xyz);
  float tf = rd.y < -1e-4 ? -ro.y / rd.y : 1e4;
  float tb = rd.z < 0.0 ? (-7.5 - ro.z) / rd.z : (13.0 - ro.z) / rd.z;
  float far = min(min(tf, tb), 45.0);
  float t, m;
  vec3 p = trace(ro, rd, far, 64, t, m);
  vec3 c;
  if (m > 0.5) {
    c = surface(p, rd, m, false);
  } else if (tf < tb && tf < 45.0) {
    t = tf;
    p = ro + rd * t;
    // wet black boards: the seams stay matt, the water lies in patches
    float seam = smoothstep(0.012, 0.004, abs(fract(p.x / 0.24) - 0.5) * 0.24) * smoothstep(0.05, 0.0, fwidth(p.x));
    float wet = smoothstep(0.25, 0.7, vnoise(p.xz * 0.55) * 0.65 + vnoise(p.xz * 2.1 + 7.0) * 0.35) * 0.75 + 0.25;
    wet *= u.prop2.w;
    vec2 g = vec2(vnoise(p.xz * 3.1) + 0.5 * vnoise(p.zx * 7.3) - 0.75, vnoise(p.xz * 3.1 + 31.0) + 0.5 * vnoise(p.zx * 7.3 + 9.0) - 0.75);
    vec3 n = normalize(vec3(g.x * 0.02, 1.0, g.y * 0.02));
    float fr = 0.07 + 0.93 * pow(1.0 - max(dot(n, -rd), 0.0), 5.0);
    c = lit(p, vec3(0.0, 1.0, 0.0), -rd, vec3(0.05 - 0.02 * seam), 0.05 * wet, 24.0, true);
    vec3 r = reflect(rd, n);
    float t2 = 1e3, m2 = 0.0;
    float rb = r.z < 0.0 ? (-7.5 - p.z) / r.z : (13.0 - p.z) / r.z;
    vec3 p2 = p;
    if (fr > 0.085) p2 = trace(p + vec3(0.0, 0.01, 0.0), r, min(rb, 14.0), 22, t2, m2);
    vec3 rc = m2 > 0.5 ? surface(p2, r, m2, true) : (rb < 45.0 ? backdrop(p, r, rb, true) : vec3(0.0));
    // the arcs are drawn mirrored in their own target
    vec2 I = textureLod(reflT, vUv + g * vec2(0.012, 0.035), 0.0).rg;
    if (m2 < 0.5 || t2 > 3.0) rc += 0.8 * I.x * mix(u.colA.rgb, vec3(1.0), clamp(I.x * 0.3, 0.0, 0.7));
    c += rc * fr * 2.4 * wet * (1.0 - 0.7 * seam);
  } else if (tb < 45.0) {
    t = tb;
    c = backdrop(ro, rd, tb, false);
  } else {
    t = 45.0;
    c = vec3(0.0);
  }
  c += haze(ro, rd, t);
  if (u.prop2.x > 0.5) {
    // the glass of the plasma globe: a rim, brighter with the music
    vec3 o = ro - vec3(0.0, 1.75, 0.0);
    float b = dot(o, rd), h = b * b - dot(o, o) + 1.0;
    if (h > 0.0) {
      vec3 n = o + rd * (-b - sqrt(h));
      float f = pow(1.0 - abs(dot(n, rd)), 3.5);
      c += u.colA.rgb * f * (0.05 + 0.35 * u.beat.w + 0.2 * u.camU.w);
    }
  }
  fragColor = vec4(min(c, vec3(60.0)), t * dot(rd, u.camF.xyz));
}
`;

// The hall is drawn smaller than the screen: smooth its silhouettes along the edge (tone-mapped luma).
const SMOOTH_FS = FS_IO + /* glsl */ `
uniform sampler2D hallT;
vec3 at(vec2 uv) { return textureLod(hallT, uv, 0.0).rgb; }
float luma(vec3 c) { float l = dot(c, vec3(0.35, 0.5, 0.15)); return sqrt(l / (l + 0.25)); }
void main() {
  vec2 px = 1.0 / vec2(textureSize(hallT, 0));
  vec4 m = textureLod(hallT, vUv, 0.0);
  float nw = luma(at(vUv + px * vec2(-0.5, -0.5))), ne = luma(at(vUv + px * vec2(0.5, -0.5)));
  float sw = luma(at(vUv + px * vec2(-0.5, 0.5))), se = luma(at(vUv + px * vec2(0.5, 0.5)));
  vec2 g = vec2((nw + ne) - (sw + se), (nw + sw) - (ne + se)); // along the edge
  float l = length(g);
  if (l < 0.035) { fragColor = m; return; }
  vec2 d = g / l * vec2(-1.0, 1.0) * px;
  vec3 c = m.rgb * 0.3 + (at(vUv + d * 0.75) + at(vUv - d * 0.75)) * 0.22 + (at(vUv + d * 1.8) + at(vUv - d * 1.8)) * 0.13;
  fragColor = vec4(c, m.a);
}
`;

// The afterglow of the arcs: r = light, g = heat.
const GLOW_FS = FS_IO + UBLOCK + /* glsl */ `
uniform sampler2D arcT;
uniform sampler2D prevT;
void main() {
  vec2 px = 0.5 / vec2(textureSize(arcT, 0));
  vec2 a = 0.25 * (textureLod(arcT, vUv + px * vec2(-1.0, -1.0), 0.0).rg + textureLod(arcT, vUv + px * vec2(1.0, -1.0), 0.0).rg
                 + textureLod(arcT, vUv + px * vec2(-1.0, 1.0), 0.0).rg + textureLod(arcT, vUv + px, 0.0).rg);
  // the old light diffuses, so the frames of a moving arc melt into a veil
  vec2 p = (textureLod(prevT, vUv + px * vec2(-2.0, -1.6), 0.0).rg + textureLod(prevT, vUv + px * vec2(1.6, -2.0), 0.0).rg
          + textureLod(prevT, vUv + px * vec2(-1.6, 2.0), 0.0).rg + textureLod(prevT, vUv + px * vec2(2.0, 1.6), 0.0).rg) * 0.25 * u.aux.x;
  fragColor = vec4(max(min(a, vec2(8.0)), p - 0.0005), 0.0, 1.0);
}
`;

const ARC_COLOUR = /* glsl */ `
// The colour of an arc: the gas at the edges, white where it is hot; cooling metal when heat > 0.
vec3 arcColour(vec2 a) {
  float h = clamp(a.y / max(a.x, 1e-4), 0.0, 1.0);
  vec3 gas = a.x * mix(u.colA.rgb, vec3(1.0), smoothstep(0.35, 2.4, a.x) * 0.92);
  vec3 ember = a.x * mix(vec3(1.0, 0.22, 0.04), u.colB.rgb, 0.4);
  return mix(gas, ember, h);
}
`;

const FIRST_FS = FS_IO + UBLOCK + ARC_COLOUR + /* glsl */ `
uniform sampler2D hallT;
uniform sampler2D arcT;
void main() {
  vec2 px = 1.0 / vec2(textureSize(arcT, 0));
  vec2 a = 0.25 * (textureLod(arcT, vUv + px * vec2(-1.0, -1.0), 0.0).rg + textureLod(arcT, vUv + px * vec2(1.0, -1.0), 0.0).rg
                 + textureLod(arcT, vUv + px * vec2(-1.0, 1.0), 0.0).rg + textureLod(arcT, vUv + px, 0.0).rg);
  vec3 c = arcColour(min(a, vec2(12.0)));
  vec3 s = textureLod(hallT, vUv, 0.0).rgb;
  fragColor = vec4(c + max(s - 0.35, 0.0) * 0.7, 1.0);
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

const FINAL_FS = FS_IO + UBLOCK + NOISE + ARC_COLOUR + /* glsl */ `
uniform sampler2D hallT;
uniform sampler2D arcT;
uniform sampler2D glowT;
uniform sampler2D bloomT;

vec3 film(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q * vec2(min(u.res.z, 1.8), 1.0), q * vec2(min(u.res.z, 1.8), 1.0));
  // a little lateral colour at the edges of the lens
  vec2 ca = q * r2 * 0.006;
  vec3 c = vec3(textureLod(hallT, vUv + ca, 0.0).r, textureLod(hallT, vUv, 0.0).g, textureLod(hallT, vUv - ca, 0.0).b);
  c += arcColour(textureLod(arcT, vUv, 0.0).rg) * 1.6;
  vec2 g = textureLod(glowT, vUv, 0.0).rg;
  c += arcColour(vec2(min(g.x, 0.9), min(g.y, 0.9))) * u.fx.z;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w;
  c *= u.colA.w * (1.0 - 0.62 * smoothstep(0.12, 1.0, r2));
  c += mix(u.colA.rgb, vec3(1.0), 0.5) * u.fx.x;
  c = film(c);
  c = pow(c, vec3(1.0 / 2.2));
  float n = hash21(floor(vUv * u.res.xy * 0.75) + floor(fract(u.camR.w * 7.13) * 917.0) * vec2(37.0, 91.0)) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.fx.y * (0.5 + 1.5 * y * (1.0 - y));
  fragColor = vec4(c * u.fx.w, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Small vector and random helpers

type V3 = [number, number, number];
const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rnd = (a = 0, b = 1) => a + Math.random() * (b - a);
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mad = (a: V3, b: V3, s: number): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const mix3 = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dirRnd = (): V3 => norm([rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)]);

/** Smooth 1D value noise, -1..1. */
function noise1(x: number, seed: number): number {
  const h = (n: number) => { const s = Math.sin((n + seed * 57.3) * 127.1) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
  const i = Math.floor(x), f = x - i, w = f * f * (3 - 2 * f);
  return h(i) + (h(i + 1) - h(i)) * w;
}

/** Rotates a colour around the grey axis. */
function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), k = (1 - cs) / 3, s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    clamp(c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    clamp(c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    clamp(c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

// ---------------------------------------------------------------------------------------------
// Gases: the colour of the discharge, and of the lamps that answer it (linear light)

interface Gas { name: string; arc: V3; lamp: V3 }
const GASES: Gas[] = [
  { name: 'nitrogen', arc: [0.3, 0.26, 1], lamp: [1, 0.42, 0.1] },
  { name: 'argon', arc: [0.72, 0.2, 1], lamp: [1, 0.5, 0.2] },
  { name: 'xenon', arc: [0.16, 0.58, 1], lamp: [1, 0.3, 0.12] },
  { name: 'neon', arc: [1, 0.2, 0.07], lamp: [0.16, 0.42, 1] },
  { name: 'mercury', arc: [0.12, 0.95, 0.72], lamp: [1, 0.36, 0.2] },
];

// ---------------------------------------------------------------------------------------------
// Arcs

/** A segment of an arc: both ends (position, width), their energy, and when growth reaches them. */
interface Seg { a: V3; b: V3; wa: number; wb: number; ea: number; eb: number; ta: number; tb: number }

/** A jagged path from a to b: midpoint displacement in 3D, 2^levels + 1 points. */
function bolt(a: V3, b: V3, rough: number, levels: number): V3[] {
  let pts: V3[] = [a, b];
  let amp = len(sub(b, a)) * rough;
  for (let l = 0; l < levels; l++) {
    const out: V3[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const d = norm(sub(pts[i], pts[i - 1]));
      const n = norm(cross(d, dirRnd()));
      out.push(mad(mix3(pts[i - 1], pts[i], rnd(0.38, 0.62)), n, amp * rnd(0.2, 1)), pts[i]);
    }
    pts = out;
    amp *= 0.54;
  }
  return pts;
}

/** Adds a path and its forks to segs. t0..t1: when the growing arc passes along it. */
function branchOut(segs: Seg[], pts: V3[], width: number, energy: number, t0: number, t1: number, forks: number, depth: number, free: boolean) {
  const n = pts.length - 1;
  // a free end thins out and fades; an end that hits something stays bright
  const taper = (s: number) => (free ? 1 - 0.85 * s : 1);
  for (let i = 0; i < n; i++) {
    const s = i / n, q = (i + 1) / n;
    segs.push({
      a: pts[i], b: pts[i + 1], wa: width * taper(s), wb: width * taper(q),
      ea: energy * taper(s), eb: energy * (q === 1 && free ? 0 : taper(q)), ta: lerp(t0, t1, s), tb: lerp(t0, t1, q),
    });
  }
  if (depth <= 0) return;
  const total = len(sub(pts[n], pts[0]));
  for (let f = 0; f < forks; f++) {
    const i = 1 + Math.floor(rnd(0.08, 0.85) * (n - 1));
    const s = i / n;
    const along = norm(sub(pts[Math.min(n, i + 3)], pts[Math.max(0, i - 3)]));
    const dir = norm(mad(along, dirRnd(), rnd(0.6, 1.1)));
    const l = total * (1 - s * 0.6) * rnd(0.16, 0.42);
    const sub2 = bolt(pts[i], mad(pts[i], dir, l), 0.16, depth > 1 ? 4 : 3);
    branchOut(segs, sub2, width * 0.6, energy * taper(s) * rnd(0.3, 0.55), lerp(t0, t1, s), lerp(t0, t1, s) + (t1 - t0) * 0.5, Math.ceil(forks * 0.4), depth - 1, true);
  }
}

interface Arc {
  segs: Seg[];
  age: number; grow: number; life: number; power: number;
  /** Restrikes: a discharge flickers a few times along the same channel. */
  flicker: number; seed: number;
  rise: number; turb: number;
  /** Where its light comes from, and how much of it the hall gets. */
  light: V3[]; glow: number;
  heat: boolean; screen: boolean;
}

// ---------------------------------------------------------------------------------------------
// Shots

type ShotName = 'stage' | 'low' | 'front' | 'solo' | 'crown' | 'ladder' | 'globe';
interface View { pos: V3; look: V3; foc: number }
interface Shot {
  name: ShotName;
  /** Also for calm passages. */
  calm: boolean;
  /** Only for calm passages. */
  onlyCalm?: boolean;
  weight: number;
  coils: 0 | 1 | 2;
  /** The earthed sphere at the centre of the stage. */
  sphere: boolean;
  exposure: number;
  /** The camera at s (grows slowly while the shot is held), m = ±1 mirrors the move. */
  view(s: number, m: number): View;
}

const COIL_X = 3.3, COIL_Z = -1.4, TOP = 3.05, RING = 0.82;
const EARTH: V3 = [0, 1.62, 0.5], EARTH_R = 0.27;
const GLOBE: V3 = [0, 1.75, 0];

const SHOTS: Shot[] = [
  { name: 'stage', calm: true, weight: 3, coils: 2, sphere: true, exposure: 1,
    view: (s, m) => ({ pos: [m * (0.9 - 0.6 * s), 1.3 + 0.2 * s, 6 - 1.3 * s], look: [0, 2.3, 0], foc: 1.8 }) },
  { name: 'low', calm: true, weight: 2, coils: 2, sphere: true, exposure: 1.05,
    view: (s, m) => ({ pos: [m * (2.3 - 0.8 * s), 0.42 + 0.12 * s, 4.5 - 0.5 * s], look: [-m * 0.1, 2.15, 0], foc: 1.5 }) },
  { name: 'front', calm: true, weight: 2, coils: 2, sphere: true, exposure: 1.1,
    view: (s, m) => ({ pos: [m * (1.3 - 0.9 * s), 1 + 0.15 * s, -6.6 + 0.7 * s], look: [0, 2.5, 0], foc: 1.75 }) },
  { name: 'solo', calm: false, weight: 2, coils: 1, sphere: false, exposure: 1,
    view: (s, m) => { const a = m * (0.35 + 0.5 * s); return { pos: [Math.sin(a) * 6.4, 0.8 + 0.35 * s, Math.cos(a) * 6.4], look: [0, 2.6, 0], foc: 1.6 }; } },
  { name: 'crown', calm: false, weight: 1.6, coils: 1, sphere: false, exposure: 1,
    view: (s, m) => { const a = m * 0.7 * s; return { pos: [Math.sin(a) * 1.3, 9.4 - 0.9 * s, Math.cos(a) * 1.3], look: [0, 2.4, 0], foc: 1.85 }; } },
  { name: 'ladder', calm: false, weight: 1.8, coils: 2, sphere: false, exposure: 1.05,
    view: (s, m) => ({ pos: [m * (1.5 - 0.8 * s), 1.15 + 0.2 * s, 4.7 - 0.6 * s], look: [0, 2.25, 0], foc: 1.75 }) },
  { name: 'globe', calm: true, onlyCalm: true, weight: 2, coils: 0, sphere: false, exposure: 1.1,
    view: (s, m) => { const a = m * (0.25 - 0.5 * s); return { pos: [Math.sin(a) * 3.9, 1.6, Math.cos(a) * 3.9], look: [0, 1.62, 0], foc: 2.15 }; } },
];

// ---------------------------------------------------------------------------------------------

const TeslaCoilClaude: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'tesla-claude', {
    arc: { vs: ARC_VS, fs: ARC_FS },
    hall: { fs: HALL_FS, textures: ['reflT'] },
    smooth: { fs: SMOOTH_FS, textures: ['hallT'] },
    glow: { fs: GLOW_FS, textures: ['arcT', 'prevT'] },
    first: { fs: FIRST_FS, textures: ['hallT', 'arcT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    final: { fs: FINAL_FS, screen: true, textures: ['hallT', 'arcT', 'glowT', 'bloomT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // The arc program reads the hall's depth; instanced draws bind no textures, so it keeps its own unit.
  const DEPTH_UNIT = 7;
  passes.use(prog.arc);
  gl.uniform1i(prog.arc.loc('hallT'), DEPTH_UNIT);

  const segData = new Float32Array(MAX_SEGS * SEG_FLOATS);
  const segBuf = gl.createBuffer();
  const segVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
    gl.bufferData(gl.ARRAY_BUFFER, segData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, SEG_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  // --- render targets --------------------------------------------------------------------------
  let W = 2, H = 2, aspect = 1;
  let targets: Target[] = [];
  let rawT: Target | null = null, hallT: Target | null = null;
  let reflT!: Target, arcT!: Target, glow!: Target[], downs!: Target[], ups!: Target[];
  let cur = 0;
  let quality = 1, slowT = 0, slowN = 0, before = 0, settled = false;

  function buildHall() {
    for (const t of [rawT, hallT]) if (t) deleteTarget(gl, t);
    const hs = Math.min(0.75, Math.sqrt(HALL_PIXELS[quality] / (W * H)));
    rawT = createTarget(gl, Math.ceil(W * hs), Math.ceil(H * hs), 'rgba16f');
    hallT = createTarget(gl, Math.ceil(W * hs), Math.ceil(H * hs), 'rgba16f');
  }

  /** Lowers the hall's resolution while frames come too late, as long as that helps. */
  function adapt(dt: number) {
    if (settled) return;
    slowT += dt;
    if (++slowN < 120) return;
    const ms = (slowT / slowN) * 1000;
    slowT = slowN = 0;
    if (before && ms > before * 0.95) { quality--; settled = true; before = 0; buildHall(); return; }
    if (ms < 18.5) { before = 0; return; }
    if (quality === HALL_PIXELS.length - 1) { settled = true; return; }
    before = ms;
    quality++;
    buildHall();
  }

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    const s = Math.min(dpr, Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH)));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (d: number, fmt: 'rgba16f' | 'rg16f') => {
      const t = createTarget(gl, Math.ceil(W * d), Math.ceil(H * d), fmt);
      targets.push(t);
      return t;
    };
    buildHall();
    arcT = tex(1, 'rg16f');
    reflT = tex(0.4, 'rg16f');
    glow = [tex(0.5, 'rg16f'), tex(0.5, 'rg16f')];
    downs = [2, 4, 8, 16, 32].map(k => tex(1 / k, 'rgba16f'));
    ups = [2, 4, 8, 16].map(k => tex(1 / k, 'rgba16f'));
  }

  // --- arcs ------------------------------------------------------------------------------------
  let arcs: Arc[] = [];
  let segCount = 0;
  const lights: { p: V3; w: number }[] = [];
  const light = (p: V3, w: number) => { if (w > 0.004) lights.push({ p, w }); };

  function put(a: V3, b: V3, wa: number, wb: number, ea: number, eb: number, turb = 0, screen = 0, heat = 0) {
    if (segCount >= MAX_SEGS || (ea < 0.004 && eb < 0.004)) return;
    const o = segCount++ * SEG_FLOATS;
    segData[o] = a[0]; segData[o + 1] = a[1]; segData[o + 2] = a[2]; segData[o + 3] = wa;
    segData[o + 4] = b[0]; segData[o + 5] = b[1]; segData[o + 6] = b[2]; segData[o + 7] = wb;
    segData[o + 8] = ea; segData[o + 9] = eb; segData[o + 10] = screen; segData[o + 11] = heat;
    segData[o + 12] = turb;
  }

  function addArc(segs: Seg[], o: Partial<Arc>) {
    if (arcs.length > 90) arcs.splice(0, 1);
    arcs.push({
      segs, age: 0, grow: 0.03, life: 0.2, power: 1, flicker: 0.5, seed: rnd(0, 100), rise: 0, turb: 0,
      light: [], glow: 0, heat: false, screen: false, ...o,
    });
  }

  /** A full strike between two points. */
  function strike(a: V3, b: V3, power: number, width = 0.02) {
    const segs: Seg[] = [];
    const main = bolt(a, b, 0.13, 6);
    branchOut(segs, main, width, 2.6, 0, 1, 7, 2, false);
    // a second, thinner channel beside it
    branchOut(segs, bolt(a, b, 0.17, 5), width * 0.5, 0.9, 0, 1, 2, 1, false);
    addArc(segs, { power, life: 0.14 + 0.09 * power, grow: 0.02, flicker: 0.75, rise: 0.2, light: [mix3(a, b, 0.25), mix3(a, b, 0.8)], glow: 5 * power });
  }

  /** A streamer that reaches into the air and finds nothing. */
  function streamer(a: V3, dir: V3, length: number, power: number, width = 0.011) {
    const segs: Seg[] = [];
    branchOut(segs, bolt(a, mad(a, dir, length), 0.15, 5), width, 1.5, 0, 1, 4, length > 0.9 ? 2 : 1, true);
    addArc(segs, { power, life: rnd(0.07, 0.16), grow: 0.05, flicker: 0.5, rise: 0.4, light: [mad(a, dir, length * 0.35)], glow: 0.9 * power * Math.min(1.5, length) });
  }

  /** The lens is struck: a Lichtenberg figure that grows over the glass, glows and cools. */
  function lichtenberg(power: number) {
    const segs: Seg[] = [];
    const reach = Math.hypot(aspect, 1);
    let budget = 0; // every limb gets its share
    const c: V3 = [rnd(-0.35, 0.35) * aspect, rnd(-0.3, 0.3), 0];
    const limb = (p: V3, ang: number, l: number, w: number, e: number, t: number, depth: number) => {
      const steps = depth > 2 ? 11 : depth > 1 ? 6 : 4;
      let bend = rnd(-0.25, 0.25);
      for (let i = 0; i < steps && segs.length < budget; i++) {
        bend = bend * 0.5 + rnd(-0.5, 0.5);
        ang += bend * 0.55;
        const d = (l / steps) * rnd(0.5, 1.5);
        const q: V3 = [p[0] + Math.cos(ang) * d, p[1] + Math.sin(ang) * d, 0];
        const t2 = t + d / reach;
        const w2 = w * (1 - 0.35 / steps), e2 = e * 0.965;
        segs.push({ a: p, b: q, wa: w, wb: w2, ea: e, eb: e2, ta: t, tb: t2 });
        if (depth > 0 && Math.random() < 0.85) {
          const side = i % 2 ? 1 : -1;
          limb(q, ang + side * rnd(0.45, 0.95), l * rnd(0.32, 0.55), w2 * 0.62, e2 * 0.68, t2, depth - 1);
        }
        p = q; t = t2; w = w2; e = e2;
      }
    };
    const n = 9, a0 = rnd(0, TAU);
    for (let i = 0; i < n; i++) {
      budget += 290;
      limb(c, a0 + (i / n) * TAU + rnd(-0.2, 0.2), reach * rnd(0.7, 1.1), 0.0032, 2, 0, 3);
    }
    addArc(segs, { power, life: 1.5, grow: 0.34, flicker: 0.12, heat: true, screen: true, light: [], glow: 0 });
  }

  // --- animation state -------------------------------------------------------------------------
  // `?shot=<name>` holds one shot, `?gas=<name>` one gas (tuning, preview capture).
  const params = new URLSearchParams(window.location.search);
  const locked = SHOTS.findIndex(s => s.name === params.get('shot'));
  const lockedGas = GASES.findIndex(g => g.name === params.get('gas'));

  let shotIdx = Math.max(0, locked), shotTime = 0, beatsInShot = 0, mirror = 1, move = 0, cutFade = 0, pendingCut = -1;
  let quick = 0;
  let gas = Math.max(0, lockedGas), gasFrom = gas, gasMix = 1;
  let energy = 0, levelS = 0, kickS = 0, snareS = 0, hatS = 0, pulse = 0, flash = 0, shake = 0;
  let lev: [number, number] = [0, 0];
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true, sinceDrop = 99;
  let turbPhase = 0, crawl = 0, side = 1, spin = 0, calmMix = 1;
  const spec = new Float32Array(32), lo = new Float32Array(32), hi = new Float32Array(32).fill(0.3);
  const owed = [0, 0];
  const ladder: { h: number; seed: number; e: number }[] = [];
  const WAVE = 112;
  const waves = [0, 1, 2].map(() => new Float32Array(WAVE));
  let waveTick = 0;

  const shot = () => SHOTS[shotIdx];
  const coilX = (s: number) => (shot().coils === 2 ? s * COIL_X : 0);
  const coilZ = () => (shot().coils === 2 ? COIL_Z : 0);
  /** A point on the toroid of the coil on side s, at angle a. */
  const onRing = (s: number, a: number, y = 0): V3 => [coilX(s) + Math.cos(a) * RING, TOP + y, coilZ() + Math.sin(a) * RING];

  /** Where a strike from side s lands on the earthed sphere: its upper half, facing the coil. */
  const onEarth = (s: number): V3 => mad(EARTH, norm([s * rnd(0.5, 1), rnd(0.3, 1), rnd(-0.7, 0.4)]), EARTH_R);

  function enterShot(i: number) {
    shotIdx = i;
    shotTime = 0;
    beatsInShot = 0;
    move = 0;
    mirror = Math.random() < 0.5 ? -1 : 1;
    ladder.length = 0;
    arcs = arcs.filter(a => a.screen);
    for (const t of glow ?? []) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
  }

  /** The next shot: never the same twice; calm passages get the calm ones. */
  function nextShot(calm: boolean, not?: ShotName): number {
    const pool = SHOTS.map((s, i) => ({ s, i })).filter(({ s, i }) => i !== shotIdx && s.name !== not && (calm ? s.calm : !s.onlyCalm));
    let r = Math.random() * pool.reduce((a, x) => a + x.s.weight, 0);
    for (const x of pool) if ((r -= x.s.weight) <= 0) return x.i;
    return pool[0].i;
  }

  /** A hit of the drums: what it strikes depends on the shot. */
  function hit(kind: 'kick' | 'snare', power: number, big: boolean) {
    const name = shot().name;
    const s = (side = -side);
    if (shot().sphere) {
      const from = (d: number): V3 => onRing(d, d > 0 ? Math.PI - rnd(-0.5, 0.9) : rnd(-0.5, 0.9), 0.1);
      if (kind === 'kick') {
        strike(from(big ? 1 : s), onEarth(big ? 1 : s), power * 1.35, 0.028);
        if (big) strike(from(-1), onEarth(-1), power * 1.35, 0.028);
      } else if (Math.random() < 0.6) {
        strike(onRing(-1, rnd(-0.4, 0.4), 0.15), onRing(1, Math.PI + rnd(-0.4, 0.4), 0.15), power * 0.9, 0.016);
      } else {
        const a = rnd(0.3, 1.2);
        strike(onRing(s, s > 0 ? a : Math.PI - a), [coilX(s) + s * rnd(0.6, 2.2), 0.02, rnd(0.2, 1.8)], power * 0.9, 0.016);
      }
    } else if (name === 'solo' || name === 'crown') {
      const n = big ? 3 : kind === 'kick' ? 1 : 2;
      const first = Math.floor(rnd(0, 6));
      for (let i = 0; i < n; i++) {
        const a = (first + i * 2) * (TAU / 6) + Math.PI / 6;
        if (kind === 'kick') strike(onRing(1, a), [Math.cos(a) * 3.1, 1.5, Math.sin(a) * 3.1], power);
        else strike(onRing(1, a + 0.5), [Math.cos(a + 0.5) * rnd(1.8, 3), 0.02, Math.sin(a + 0.5) * rnd(1.8, 3)], power * 0.8, 0.014);
      }
    } else if (name === 'ladder') {
      if (kind === 'kick') for (const l of ladder) l.e = Math.max(l.e, 1 + power);
      else strike([-0.85, 3.75, 0], [0.85, 3.75, 0], power, 0.016);
      if (big) strike(onRing(s, s > 0 ? Math.PI : 0), [s * 0.85, 3.75, 0], power);
    }
    shake = Math.max(shake, power * (big ? 1 : 0.4));
  }

  function dropHit() {
    sinceDrop = 0;
    flash = 0.16;
    shake = 1.6;
    quick = 16;
    lichtenberg(1);
    if (lockedGas < 0) { gasFrom = gas; gas = (gas + 1 + Math.floor(rnd(0, GASES.length - 1))) % GASES.length; gasMix = 0; }
    if (locked < 0) enterShot(nextShot(false, 'crown')); // the crown and the burnt figure are too much at once
    hit('kick', 1, true);
  }

  // --- audio -----------------------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energy < 0.13;
    calmMix += ((calm ? 1 : 0) - calmMix) * (1 - tau(0.8));

    const st = audio.stereo();
    let l = 0, r = 0;
    for (let i = 0; i < st.left.length; i += 4) { l += st.left[i] * st.left[i]; r += st.right[i] * st.right[i]; }
    const n = st.left.length / 4;
    // each coil plays its own channel; the difference is drawn a little larger than it is
    l = Math.sqrt(l / n); r = Math.sqrt(r / n);
    const mid = (l + r) / 2;
    const want = [mid + (l - mid) * 2, mid + (r - mid) * 2].map(v => (audio.silent ? 0 : clamp(v * 2.4 * sens, 0, 1.2)));
    lev = [0, 1].map(i => lev[i] + (want[i] - lev[i]) * (1 - tau(want[i] > lev[i] ? 0.03 : 0.14))) as [number, number];
    const rms = audio.silent ? 0 : audio.level.rms;
    energy += (Math.min(1, rms * sens * 2.2) - energy) * (1 - tau(0.5));
    levelS += (Math.min(1, rms * sens * 2.2) - levelS) * (1 - tau(0.07));
    kickS = Math.min(1.5, audio.onsets.kick.envelope * sens);
    snareS = Math.min(1.5, audio.onsets.snare.envelope * sens);
    hatS = Math.min(1.5, audio.onsets.hat.envelope * sens);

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
    if (drop > 0.6 && dropArmed && !calm && energy > 0.28 && sinceDrop > 8) { dropArmed = false; dropHit(); }
    if (drop < 0.25) dropArmed = true;

    if (beatHit(audio)) {
      const raw = beatStrength(audio), p = Math.min(1, raw * sens);
      pulse = Math.max(pulse, p);
      const one = audio.beat.barBeat === 0;
      const back = audio.beat.divisor === 2 ? audio.beat.barBeat === 2 : audio.beat.barBeat % 2 === 1;
      if (raw >= STRONG_BEAT) {
        beatsInShot++;
        hit('kick', 0.55 + 0.45 * p, one && beatsInShot > 1 && energy > 0.3);
        if (back && audio.onsets.snare.since < 0.06) hit('snare', 0.7 * p, false);
        if (locked < 0) {
          const hold = quick > 0 ? 4 : energy > 0.45 ? 16 : 24;
          if (beatsInShot >= (one ? hold : hold + 4)) enterShot(nextShot(false)); // on the bar, or a bar late
        }
        if (quick > 0) quick--;
      } else if (p > 0.08 && shot().coils && shot().name !== 'crown') {
        // an accent in calm music: one quiet streamer towards the sphere
        const s = (side = -side);
        streamer(onRing(s, s > 0 ? Math.PI + rnd(-0.4, 0.4) : rnd(-0.4, 0.4)), norm([-s, rnd(-0.1, 0.5), rnd(0, 0.5)]), 0.5 + 1.6 * p, 0.4 + p);
      }
      if (shot().name === 'ladder' && ladder.length < 5) ladder.push({ h: 0, seed: rnd(0, 100), e: 0.5 + p });
    } else if (audio.onsets.snare.hit && raws(audio.onsets.snare.strength) > 0.5 && !calm) {
      hit('snare', 0.45 + 0.25 * raws(audio.onsets.snare.strength), false);
    }
    pulse *= tau(0.18);
    flash *= tau(0.1);
    shake *= tau(0.16);
    gasMix = Math.min(1, gasMix + dt / 0.8);
    turbPhase = (turbPhase + dt * speed) % 1000;
    crawl += dt * speed * (0.8 + 2.2 * levelS);
    spin += dt * speed * (0.04 + 0.12 * energy);

    // corona: streamers from both coils, as many and as long as their channel is loud
    if (shot().coils && shot().name !== 'crown') {
      for (let c = 0; c < shot().coils; c++) {
        const v = shot().coils === 2 ? lev[c] : levelS, s = c ? 1 : -1;
        owed[c] += dt * (1.6 + 34 * v * v + 8 * v);
        const hat = audio.onsets.hat.hit ? 2 + Math.round(2 * Math.min(1, sens * audio.onsets.hat.strength)) : 0;
        owed[c] = Math.min(owed[c], 4);
        while (owed[c] >= 1) { owed[c]--; corona(s, 0.22 + (shot().name === 'solo' ? 3 : 1.75) * v * rnd(0.35, 1), 0.35 + 0.75 * v); }
        for (let i = 0; i < hat; i++) corona(s, rnd(0.2, 0.45), 0.8, 0.007);
      }
    }

    if (locked < 0) {
      // calm passages: a dissolve through black now and then
      if (calm) quick = 0;
      if (pendingCut < 0 && calm && shotTime > 16 / Math.max(0.3, speed)) pendingCut = nextShot(true);
      if (pendingCut < 0 && !calm && shot().onlyCalm && pulse > 0.5) enterShot(0);
      if (pendingCut >= 0) {
        cutFade += dt / 0.7;
        if (cutFade >= 1) { enterShot(pendingCut); pendingCut = -1; }
      } else cutFade = Math.max(0, cutFade - dt / 0.9);
    }
  }
  const raws = (s: number) => clamp(s / 1.5);

  function corona(s: number, length: number, power: number, width?: number) {
    const a = rnd(0, TAU), up = rnd(-0.35, 0.8);
    const dir = norm([Math.cos(a) + (lev[1] - lev[0]) * 0.6, up, Math.sin(a)]);
    streamer(onRing(s, a, 0.16 * Math.sign(up) * Math.min(1, Math.abs(up) * 2)), dir, length, power, width);
  }

  /** 32 log-spaced spectrum bars, each in its own auto range. */
  function readSpectrum(audio: AudioFrame, sens: number, dt: number) {
    const s = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
    const fall = 1 - Math.exp(-dt / 0.16), up = 1 - Math.exp(-dt / 1.5), down = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(260, i / 32)), b = Math.max(a + 1, Math.floor(2 * Math.pow(260, (i + 1) / 32)));
      const x = audio.silent ? 0 : avg(s, a, b) / 255;
      lo[i] = x < lo[i] ? x : lo[i] + (x - lo[i]) * up;
      hi[i] = x > hi[i] ? x : hi[i] + (x - hi[i]) * down;
      const v = clamp(((x - lo[i]) / Math.max(0.14, hi[i] - lo[i])) * Math.min(1, x * 2.5) * sens);
      spec[i] = v > spec[i] ? v : spec[i] + (v - spec[i]) * fall;
    }
  }

  /** The waveform on the plasma string: from a rising zero crossing, so it stands still. */
  function readWave(audio: AudioFrame, sens: number, dt: number) {
    const x = audio.waveformFloat({ fftSize: 2048 });
    waveTick += dt;
    if (waveTick > 0.028) { // the older strands trail behind
      waveTick = 0;
      waves[2].set(waves[1]);
      waves[1].set(waves[0]);
    }
    let z = 1;
    while (z < 1200 && !(x[z - 1] < 0 && x[z] >= 0)) z++;
    const step = 5, w = waves[0];
    for (let i = 0; i < WAVE; i++) {
      let m = 0;
      for (let j = 0; j < 14; j++) m += x[z + i * step + j] ?? 0;
      w[i] = audio.silent ? 0 : clamp((m / 14) * sens * 1.6, -1, 1);
    }
  }

  // --- continuous discharges -------------------------------------------------------------------
  /** The string between the coils: an arch of plasma that carries the waveform. */
  function plasmaString(A: V3, B: V3, arch: number, gain: number, e: number, width: number) {
    waves.forEach((w, k) => {
      let prev: V3 | null = null;
      for (let i = 0; i < WAVE; i++) {
        const s = i / (WAVE - 1), win = Math.sin(Math.PI * s);
        const wob = 0.05 * noise1(s * 9 + crawl * 1.3, k + 1) + 0.02 * noise1(s * 31 - crawl * 3, k + 4);
        const p: V3 = [lerp(A[0], B[0], s), lerp(A[1], B[1], s) + arch * 4 * s * (1 - s) * (1 + 0.05 * k) + win * (w[i] * gain * (1 - 0.18 * k) + wob),
          lerp(A[2], B[2], s) + win * (0.08 * k + 0.1 * noise1(s * 7 - crawl, k + 8))];
        if (prev) put(prev, p, width / (1 + k), width / (1 + k), e / (1 + k * 1.2), e / (1 + k * 1.2));
        prev = p;
      }
    });
    light(mix3(A, B, 0.3), e * 0.35);
    light([(A[0] + B[0]) / 2, (A[1] + B[1]) / 2 + arch, (A[2] + B[2]) / 2], e * 0.5);
  }

  /** A crawling, restless path: noise that moves instead of a new shape every frame. */
  function crawlPath(A: V3, B: V3, bow: V3, n: number, seed: number, rough: number, width: number, ea: number, eb: number) {
    const d = norm(sub(B, A)), s1 = norm(cross(d, Math.abs(d[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), s2 = cross(d, s1);
    const l = len(sub(B, A));
    let prev = A;
    for (let i = 1; i <= n; i++) {
      const s = i / n, win = Math.min(1, 3 * s) * Math.min(1, 3 * (1 - s) + (eb < 0.02 ? 1 : 0)) * l * rough;
      const f = (o: number) => noise1(s * 4 + crawl * 1.6, seed + o) + 0.5 * noise1(s * 10 - crawl * 3.1, seed + o + 3) + 0.28 * noise1(s * 25 + crawl * 6, seed + o + 5);
      const q = mad(mad(mad(mix3(A, B, s), bow, 4 * s * (1 - s)), s1, f(0) * win), s2, f(11) * win);
      const e0 = lerp(ea, eb, (i - 1) / n), e1 = lerp(ea, eb, s);
      put(prev, q, width * (0.5 + e0 * 0.5), width * (0.5 + e1 * 0.5), e0, e1);
      prev = q;
    }
  }

  function continuous(audio: AudioFrame, dt: number, speed: number) {
    const name = shot().name;
    const flick = 0.85 + 0.15 * noise1(crawl * 14, 3);
    if (shot().coils === 2) {
      const A = onRing(-1, 0, 0.1), B = onRing(1, Math.PI, 0.1);
      const e = flick * (0.28 + 0.75 * calmMix * Math.min(1, levelS * 2 + 0.15) + 0.4 * levelS);
      if (name !== 'ladder') plasmaString(A, B, 1.05, 0.8, e, 0.013);
    }
    if (name === 'ladder') {
      // an arc climbs the two rods in two beats, stretches, and tears off at the top
      const rate = audio.beat.period > 0 && audio.beat.confidence >= 0.3 ? 1 / (2 * audio.beat.period) : 0.45;
      if (!ladder.length) ladder.push({ h: 0, seed: rnd(0, 100), e: 0.5 });
      for (const a of ladder) {
        a.h += dt * rate * Math.min(2, Math.max(0.5, speed));
        a.e += (0.55 + 0.6 * levelS - a.e) * (1 - Math.exp(-dt / 0.2));
        const h = Math.min(1, a.h), x = lerp(0.2, 0.85, h), y = lerp(1, 3.72, h);
        const fade = a.h > 1 ? clamp(1 - (a.h - 1) * 5) : Math.min(1, a.h * 12);
        const lift = 0.06 + 0.3 * h * h + Math.max(0, a.h - 1) * 4;
        const e = a.e * fade * 2 * flick;
        crawlPath([-x, y, 0], [x, y, 0], [0, lift, 0], 30, a.seed, 0.06 + 0.05 * h, 0.017, e, e);
        crawlPath([-x, y, 0], [x, y, 0], [0, lift * 1.5, 0.05], 24, a.seed + 40, 0.1, 0.008, e * 0.4, e * 0.4);
        light([0, y + lift, 0.1], e * 1.1);
      }
      for (let i = ladder.length - 1; i >= 0; i--) if (ladder[i].h > 1.2) ladder.splice(i, 1);
    } else if (name === 'crown') {
      // the spectrum as a crown: bass at the front, mirrored, every band its own streamer
      const N = 44;
      for (let i = 0; i < N; i++) {
        const f = Math.abs(i - N / 2) / (N / 2);
        const v = spec[Math.min(31, Math.floor(f * 31))];
        const a = (i / N) * TAU + spin + 0.05 * noise1(crawl * 0.7, i);
        const A = onRing(1, a), R = RING + 0.16 + v * v * 2.7 * (0.9 + 0.1 * flick) + 0.1 * kickS;
        const B: V3 = [Math.cos(a) * R, TOP - 0.25 * v + 0.1 * noise1(crawl, i + 60), Math.sin(a) * R];
        const e = 0.3 + 1.25 * v;
        crawlPath(A, B, [0, 0.1 * v, 0], 14, i, 0.13, 0.016, e, 0.02);
        if (v > 0.35) {
          const M = mix3(A, B, 0.5), da = (i % 2 ? 1 : -1) * 0.22;
          crawlPath(M, [Math.cos(a + da) * R * 0.92, TOP, Math.sin(a + da) * R * 0.92], [0, 0, 0], 8, i + 90, 0.14, 0.01, e * 0.5, 0);
        }
      }
      for (let i = 0; i < 3; i++) light([Math.cos(spin + i * 2.1) * 1.4, TOP + 0.3, Math.sin(spin + i * 2.1) * 1.4], 0.6 + 2.4 * levelS);
    } else if (name === 'globe') {
      const N = 13;
      const t = crawl * 0.22;
      for (let i = 0; i < N; i++) {
        const v = spec[Math.min(31, 2 + i * 2)];
        // the filaments wander over the glass; an accent pulls them to the front, like a hand
        let d = norm([noise1(t + i * 7.1, 1) * 1.4 + Math.cos(i * 2.4), noise1(t + i * 3.3, 2) * 1.2 + (i / N) * 2 - 1, noise1(t + i * 5.7, 3) * 1.4 + Math.sin(i * 2.4)]);
        d = norm(mix3(d, norm([0.25 + 0.2 * Math.sin(t * 2), 0.2, 0.9]), clamp(pulse * 1.3) * 0.75));
        const A = mad(GLOBE, d, 0.17), B = mad(GLOBE, d, 0.985);
        const e = flick * (0.3 + 0.95 * v + 0.5 * pulse);
        crawlPath(A, B, [0, 0.13, 0], 26, i + 20, 0.085, 0.011, e, e * 0.75);
        const side1 = norm(cross(d, [0.3, 1, 0.1]));
        for (let k = -1; k <= 1; k += 2) crawlPath(mad(GLOBE, d, 0.72), mad(GLOBE, norm(mad(d, side1, 0.16 * k)), 0.985), [0, 0.03, 0], 7, i + 50 + k, 0.12, 0.007, e * 0.45, e * 0.4);
        if (i % 5 === 0) light(mad(GLOBE, d, 0.6), e * 0.5);
      }
      light(GLOBE, 0.4 + levelS + pulse);
    }
  }

  function drawArcs(dt: number) {
    for (const a of arcs) {
      a.age += dt;
      const g = a.age / a.grow;
      const since = Math.max(0, a.age - a.grow);
      const fl = 1 - a.flicker * (0.5 + 0.5 * noise1(a.age * 34, a.seed)) * Math.min(1, since * 30);
      const I = a.power * fl * Math.exp(-since / a.life);
      const rise = a.rise * a.age, cooling = a.heat ? clamp(since / 0.9) : 0;
      const growing = g < 1.6;
      for (const s of a.segs) {
        if (g < s.ta) continue;
        // the tip of a growing arc is its brightest point
        const head = growing ? 1 + 1.2 * Math.max(0, 1 - Math.abs(g - s.tb) * 7) : 1;
        // thin twigs of the burnt figure cool first
        const e = I * head * (a.heat ? Math.exp(-since * 0.5 * Math.max(0, 2 - s.ea)) : 1);
        if (a.screen) put(s.a, s.b, s.wa, s.wb, s.ea * e, s.eb * e, 0, 1, cooling);
        else {
          // hot air rises: the middle of the channel bows up, its ends stay put
          const ka = Math.min(1, s.ta), kb = Math.min(1, s.tb);
          const ra = rise * 4 * ka * (1 - ka * 0.75), rb = rise * 4 * kb * (1 - kb * 0.75);
          put([s.a[0], s.a[1] + ra, s.a[2]], [s.b[0], s.b[1] + rb, s.b[2]],
            s.wa, s.wb, s.ea * e, s.eb * e, 0.012 * Math.min(1, a.age * 8));
        }
      }
      for (const p of a.light) light(p, (a.glow * I) / a.light.length);
    }
    arcs = arcs.filter(a => a.age < a.grow + a.life * (a.heat ? 4.5 : 5));
  }

  // --- uniforms --------------------------------------------------------------------------------
  function writeUniforms(time: number, dt: number, scale: number, hue: number) {
    const s = shot();
    const v = s.view(Math.min(1.6, move), mirror);
    // a breath of handheld camera, a jolt on the big strikes
    const pos: V3 = [v.pos[0] + 0.03 * Math.sin(time * 0.43) + shake * 0.03 * Math.sin(time * 47),
      Math.max(0.2, v.pos[1] + 0.02 * Math.sin(time * 0.57) + shake * 0.025 * Math.cos(time * 41)), v.pos[2]];
    const F = norm(sub(v.look, pos));
    const R = norm(cross(F, [0, 1, 0]));
    const Up = cross(R, F);
    // narrow screens step back far enough to keep both coils
    const foc = v.foc * clamp(scale, 0.5, 3) * Math.min(1, 0.28 + (0.72 * aspect) / 1.6) * (1 + 0.012 * pulse);
    const mixG = gasMix * gasMix * (3 - 2 * gasMix);
    const arc = hueRotate(mix3(GASES[gasFrom].arc, GASES[gas].arc, mixG), hue);
    const lamp = hueRotate(mix3(GASES[gasFrom].lamp, GASES[gas].lamp, mixG), hue);
    U.set([W, H, aspect, 0], 0);
    U.set([...pos, foc], 4);
    U.set([...R, time % 1000], 8);
    U.set([...Up, energy], 12);
    U.set([...F, s.name === 'crown' ? 0 : 1], 16);
    U.set([s.coils === 2 ? COIL_X : s.coils === 1 ? 0 : 99, coilZ(), s.sphere ? 1 : 0, s.name === 'ladder' ? 1 : 0], 20);
    U.set([s.name === 'globe' ? 1 : 0, s.name === 'solo' || s.name === 'crown' ? 1 : 0, 0, 1], 24);
    U.set([...arc, s.exposure * (1 + 0.12 * drop)], 28);
    U.set([...lamp, 0.2 + 0.05 * pulse], 32);
    U.set([flash, 0.05, s.name === 'ladder' ? 0.16 : 0.45, 1 - clamp(cutFade)], 36);
    U.set([kickS, snareS, hatS, pulse], 40);
    U.set([Math.exp(-dt / 0.13), turbPhase, 0, 0], 44);
    // the strongest arcs light the hall
    lights.sort((a, b) => b.w - a.w);
    for (let i = 0; i < LIGHTS; i++) {
      const l = lights[i];
      U.set(l ? [...l.p, Math.min(7, l.w)] : [0, 0, 0, 0], 48 + i * 4);
    }
    U.set(spec, 72);
  }

  // --- drawing ---------------------------------------------------------------------------------
  function arcPass(target: Target, mirrorPass: boolean) {
    passes.use(prog.arc);
    gl.uniform1f(prog.arc.loc('uMirror'), mirrorPass ? 1 : 0);
    gl.uniform2f(prog.arc.loc('uHall'), mirrorPass ? 0 : 1 / target.w, mirrorPass ? 0 : 1 / target.h);
    gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, mirrorPass ? null : hallT!.tex);
    passes.drawInstanced(target, prog.arc, segVao, 6, segCount, { clear: true, additive: true });
  }

  return app.instance({
    resize: build,

    frame({ audio, settings, dt, time }) {
      if (time > 2) adapt(dt);
      if (!rawT || !hallT) return;
      const sens = settings.sensitivity, speed = settings.speed;
      segCount = 0;
      lights.length = 0;
      readSpectrum(audio, sens, dt);
      readWave(audio, sens, dt);
      readAudio(audio, sens, dt, speed);
      shotTime += dt;
      move += dt * speed * (0.035 + 0.04 * energy);
      continuous(audio, dt, speed);
      drawArcs(dt);
      writeUniforms(time, dt, settings.scale, settings.hueShift);
      ubo.upload();
      gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, segData, 0, segCount * SEG_FLOATS);

      arcPass(reflT, true);
      passes.draw(rawT, prog.hall, [reflT.tex]);
      passes.draw(hallT, prog.smooth, [rawT.tex]);
      arcPass(arcT, false);
      const prev = glow[cur], next = glow[(cur = 1 - cur)];
      passes.draw(next, prog.glow, [arcT.tex, prev.tex]);
      passes.draw(downs[0], prog.first, [hallT.tex, arcT.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.draw(null, prog.final, [hallT.tex, arcT.tex, next.tex, ups[0].tex]);
    },

    dispose() {
      for (const t of [...targets, rawT, hallT]) if (t) deleteTarget(gl, t);
      gl.deleteBuffer(segBuf);
    },
  });
};

export default TeslaCoilClaude;
