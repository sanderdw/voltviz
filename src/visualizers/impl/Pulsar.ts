/**
 * Pulsar: a black-and-white space montage cut to the beat (raw WebGL2 + GLSL, no library).
 *
 * Eight photographic shots, all procedural: a pulsar with its thin twin beams, its magnetosphere
 * (beaded dipole loops in 3D, cones of light along the axis), a sunrise over a planet's limb, a
 * ring eclipse with a jet, an eclipse with plasma filaments, a distant pulsar sweeping a wide
 * beam through a star field, a beam crossing curtains of gas, and a cellular star in front of the
 * Milky Way. The camera pushes in on every shot. In calm passages a shot is held long; with a
 * groove the edit cuts on the bar; a drop flashes white and the edit speeds up like a music
 * video: a new shot every other beat.
 *
 * Passes per frame: scene (HDR light, slightly reduced resolution: it is soft anyway) → bloom
 * (two levels) → anamorphic streaks (wide horizontal blurs) → final (filmic tone, contrast,
 * vignette, gradient map, white flash, grain) at full resolution.
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import {
  createTarget, deleteTarget, FS_IO, startGL, type Target,
} from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// GLSL (WebGL2). vUv is y-down, like the WGSL original (see lib/webgl2.ts).

const UBLOCK = /* glsl */ `
layout(std140) uniform U {
  vec4 res;   // render w, h, aspect, world units per render px
  vec4 fres;  // scene w, h, world units per scene px, -
  vec4 a;     // time, shot time, kick, snare
  vec4 b;     // hat, bass, mid, treble
  vec4 cam;   // world point at the frame centre (x, y), zoom, roll
  vec4 sc;    // shot id, seed, energy, pulse
  vec4 fx;    // exposure, bloom gain, streak gain, grain
  vec4 fx2;   // -, white flash, vignette, mirror (-1/1)
  vec4 ramp[6]; // gradient map stops: rgb, position
  vec4 sp[8];   // shot parameters
  vec4 spec[8]; // 32 spectrum bars 0..1
} u;
`;

const COMMON = /* glsl */ `
const float PI = 3.14159265;
mat2 rot2(float a) { float c = cos(a); float s = sin(a); return mat2(c, s, -s, c); }
float h11(float x) { return fract(sin(x * 91.3458) * 47453.5453); }
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float sq(float x) { return x * x; }
`;

const SCENE_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
// World coordinates: y up, the frame is 2 units high; the camera pushes in, drifts and rolls.
vec2 world(vec2 uv) {
  vec2 s = vec2((uv.x - 0.5) * 2.0 * u.res.z * u.fx2.w, (0.5 - uv.y) * 2.0);
  return rot2(u.cam.w) * s / u.cam.z + u.cam.xy;
}
float fpx() { return u.fres.z / u.cam.z; }

vec2 h22(vec2 p) { return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), w.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), w.x), w.y);
}
float fbm(vec2 p) {
  float v = 0.0; float a = 0.5; vec2 q = p;
  for (int i = 0; i < 5; i++) { v += a * vnoise(q); q = rot2(0.6) * q * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
  return v;
}
// sharp creases: filaments of gas
float ridged(vec2 p) {
  float v = 0.0; float a = 0.55; vec2 q = p;
  for (int i = 0; i < 5; i++) { float n = 1.0 - abs(2.0 * vnoise(q) - 1.0); v += a * n * n; q = rot2(0.7) * q * 2.1 + vec2(3.1, 1.7); a *= 0.5; }
  return v;
}
vec2 voronoi(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  float d1 = 8.0; float d2 = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      float d = length(g + h22(i + g) - f);
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
    }
  }
  return vec2(d1, d2);
}
float specBar(int i) { int k = clamp(i, 0, 31); return u.spec[k / 4][k % 4]; }
float disc(float r, float R, float px) { return smoothstep(R + px, R - px, r); }

// Point stars: soft dots (they are photographed, not drawn), twinkling faster on hi-hats.
float starLayer(vec2 p, float cell, float dens, float seed) {
  vec2 g = p / cell;
  vec2 id = floor(g) + seed;
  float h = hash21(id);
  vec2 pos = h22(id + 3.1) * 0.8 + 0.1;
  float d = length(fract(g) - pos) * cell / fpx();
  float tw = 0.75 + 0.25 * sin(u.a.x * (0.8 + 3.0 * h) * (1.0 + 1.5 * u.b.x) + h * 50.0);
  float b = pow(hash21(id + 1.3), 2.5);
  return step(1.0 - dens, h) * b * tw * (exp(-d * d / 0.9) + 0.15 * exp(-d / 2.5) * b);
}
float starfield(vec2 p, float dens) {
  return 1.6 * starLayer(p, 0.11, min(0.9, dens * 0.18), 0.0)
       + 0.8 * starLayer(p, 0.05, min(0.9, dens * 0.22), 7.0)
       + 0.45 * starLayer(p, 0.024, min(0.9, dens * 0.26), 13.0);
}

// A beam of light from c along d: (thin core, soft sheath, distance along); it widens with the distance.
vec3 beam(vec2 p, vec2 c, vec2 d, float w0, float grow) {
  vec2 q = p - c;
  float along = dot(q, d);
  float perp = abs(q.x * d.y - q.y * d.x);
  float w = w0 + grow * abs(along) + fpx() * 0.6;
  return vec3(exp(-perp * perp / (w * w)), exp(-perp / (w * 6.0 + 0.01)), along);
}

// 0 pulsar: the white star, two thin beams through it, a soft halo, faint stars.
float shotPulsar(vec2 p) {
  vec4 P = u.sp[0]; // beam angle, star radius, beam intensity, glow
  float R = P.y;
  float r = length(p);
  float px = fpx();
  float L = 0.05 + 0.07 * fbm(p * 1.1 + vec2(u.a.x * 0.01, 4.0)) + starfield(p, 0.7);
  float x = max(r - R, 0.0);
  L += P.w * (1.1 * exp(-x / (R * 0.16)) + 0.3 * exp(-x / (R * 0.9)) + 0.13 * exp(-r / (R * 5.0)));
  vec3 b = beam(p, vec2(0.0), vec2(cos(P.x), sin(P.x)), 0.0022, 0.0028);
  float s = abs(b.z);
  float shimmer = 0.85 + 0.3 * vnoise(vec2(b.z * 9.0 - u.a.y * 6.0, 3.0));
  L += P.z * (2.2 * b.x + 0.16 * b.y) * shimmer / (1.0 + 0.2 * s) * smoothstep(R * 0.5, R * 1.2, s);
  return mix(L, 3.2 + 0.6 * (1.0 - r / R), disc(r, R, px * 1.3));
}

// 1 magnetosphere: dipole loops in planes through the magnetic axis (beaded, like the field
// lines of a simulation), cones of light streaming out along the axis, the star in the middle.
float shotMagneto(vec2 p) {
  vec3 M = u.sp[0].xyz;
  float R = u.sp[0].w;
  vec3 E1 = u.sp[1].xyz;
  vec3 E2 = u.sp[2].xyz;
  float r = length(p);
  float px = fpx();
  float L = 0.02 + 0.04 * fbm(p * 1.4 + 2.0) + 0.8 * starfield(p, 0.4);
  vec2 A = M.xy;
  float al = max(length(A), 1e-3);
  vec2 d = A / al;
  float along = dot(p, d);
  float perp = abs(p.x * d.y - p.y * d.x);
  float s = abs(along);
  float streaks = 0.68 + 0.32 * vnoise(vec2(atan(perp, s) * 70.0, sign(along) * 9.0 + u.a.x * 0.15));
  L += u.sp[2].w * exp(-sq(perp / max(s * 0.42, 1e-3))) * smoothstep(R, R * 4.0, s) * 0.9 / (1.0 + 0.5 * s) * streaks * (0.3 + 0.7 * al);
  for (int i = 0; i < 6; i++) {
    float phi = float(i) * PI / 6.0 + u.sp[3].x;
    vec3 e = cos(phi) * E1 + sin(phi) * E2;
    vec2 E = e.xy;
    float det0 = A.x * E.y - A.y * E.x;
    float det = abs(det0) < 1e-3 ? 1e-3 : det0;
    float x = (p.x * E.y - p.y * E.x) / det;
    float y = (A.x * p.y - A.y * p.x) / det;
    float rr = max(length(vec2(x, y)), 1e-4);
    float s2 = y * y / (rr * rr);
    float th = atan(y, x);
    float behind = x * M.z + y * e.z < 0.0 ? 1.0 - disc(r, R, px) : 1.0;
    float edgeOn = smoothstep(0.04, 0.16, abs(det0));
    for (int j = 0; j < 2; j++) {
      int k = i * 2 + j;
      float Lj = R * (3.2 + 4.2 * float(j) + 2.6 * h11(float(k) * 3.7 + u.sc.y * 11.0));
      float f = rr - Lj * s2;
      float dd = abs(f) / max(fwidth(f), 1e-6);
      float bead = 0.35 + 0.9 * smoothstep(0.3, 0.9, vnoise(vec2(th * 30.0 + u.a.y * 2.5 * (j == 0 ? 1.0 : -1.0), float(k) * 5.0)));
      float line = exp(-dd * dd / 1.6) + 0.22 * exp(-dd / 5.0);
      L += u.sp[1].w * line * bead * behind * edgeOn * (0.45 + 0.9 * specBar(k * 2 + 2));
    }
  }
  return mix(L, 2.2 + 0.4 * (1.0 - r / R), disc(r, R, px * 1.3));
}

// 2 limb: a sunrise over a dark planet: the star just behind the limb with rays and a plume,
// the thin bright atmosphere, a faintly lit surface.
float shotLimb(vec2 p) {
  vec2 C = u.sp[0].xy; float Rp = u.sp[0].z; float sa = u.sp[0].w;
  float flare = u.sp[1].x; float rays = u.sp[1].y;
  float px = fpx();
  vec2 q = p - C;
  float r = length(q);
  vec2 n = vec2(cos(sa), sin(sa));
  vec2 S = C + n * (Rp + 0.015);
  float bg = 0.04 + 0.14 * fbm(p * 0.8 + 3.0) * smoothstep(-1.2, 1.0, p.y) + 0.6 * starfield(p, 0.3);
  vec2 ds = p - S;
  float rs = length(ds);
  float sun = flare * (3.5 * exp(-rs / 0.05) + 0.9 * exp(-rs / 0.22) + 0.3 * exp(-rs / 0.8));
  float ra = atan(ds.y, ds.x);
  float spikes = 0.0;
  for (int k = 0; k < 3; k++) {
    spikes += pow(abs(cos(ra * float(3 + k * 2) + float(k) * 1.3 + u.sp[1].z)), 50.0 + 40.0 * float(k));
  }
  sun += rays * spikes * 0.4 / (1.0 + rs * 9.0);
  float pa = dot(ds, n);
  float pt = dot(ds, vec2(-n.y, n.x));
  float plume = exp(-sq(pt / (0.05 + 0.3 * max(pa, 0.0)))) * exp(-max(pa, 0.0) / 0.8) * smoothstep(-0.05, 0.05, pa)
              * (0.7 + 0.6 * fbm(vec2(pt * 5.0, pa * 2.5 - u.a.x * 0.25)));
  float near = exp(-sq(acos(clamp(dot(q / max(r, 1e-4), n), -1.0, 1.0))) / 0.3);
  float rimW = 0.005 + 0.012 * near;
  float rim = exp(-sq((r - Rp) / rimW)) * (1.0 + 3.0 * near)
            + exp(-max(r - Rp, 0.0) / 0.05) * step(Rp, r) * (0.2 + 0.9 * near);
  float surf = 0.03 + 0.2 * fbm(q * 2.6 + 7.0) * (0.3 + 0.7 * exp(-(Rp - r) / 0.5)) * (0.5 + near) + 0.6 * near * exp(-(Rp - r) / 0.05);
  return mix(bg + sun + flare * plume * 1.4, surf, disc(r, Rp, px)) + rim;
}

// 3 ring: a dark hazy disc with a bright rim, a flare inside its lower edge and a jet leaving it,
// horizontal streaks of light behind.
float shotRing(vec2 p) {
  vec2 C = u.sp[0].xy; float R = u.sp[0].z; float ja = u.sp[0].w;
  float fl = u.sp[1].x;
  float px = fpx();
  vec2 q = p - C;
  float r = length(q);
  float L = 0.1 + 0.2 * fbm(p * 1.1 + vec2(u.a.x * 0.02, 5.0));
  for (int k = 0; k < 5; k++) {
    float hk = h11(float(k) * 7.3 + u.sc.y * 3.0);
    float yk = C.y - R * 0.35 + (hk - 0.5) * 1.1;
    L += 0.3 * exp(-sq((p.y - yk) / (0.012 + 0.04 * hk))) * (0.3 + fbm(vec2(p.x * 1.4, float(k) * 4.0))) * exp(-abs(p.x - C.x) / 1.6);
  }
  vec2 F = C + vec2(0.15 * R, -0.45 * R);
  vec2 df = p - F;
  float inner = 0.08 + 0.35 * exp(-length(df) / (0.5 * R)) + 0.12 * fbm(q * 3.0);
  L = mix(L, inner, disc(r, R, px) * 0.85);
  float bottom = smoothstep(0.3, -0.9, q.y / max(r, 1e-4));
  L += exp(-sq((r - R) / 0.009)) * (1.6 + 1.6 * bottom) + exp(-abs(r - R) / 0.06) * 0.35;
  L += fl * (4.0 * exp(-length(df) / 0.035) + 1.6 * exp(-sq(df.x / 0.5) - sq(df.y / 0.022)) + 0.6 * exp(-length(df) / 0.25));
  vec3 b = beam(p, F, vec2(cos(ja), sin(ja)), 0.02, 0.07);
  L += fl * (1.5 * b.x + 0.2 * b.y) * smoothstep(0.0, 0.08, b.z) / (1.0 + 0.4 * max(b.z, 0.0));
  return L;
}

// 4 eclipse: a black disc against a flare on its limb, plasma filaments swept around it.
float shotEclipse(vec2 p) {
  vec2 C = u.sp[0].xy; float R = u.sp[0].z; float fa = u.sp[0].w;
  float fl = u.sp[1].x; float fil = u.sp[1].y;
  float px = fpx();
  vec2 q = p - C;
  float r = length(q);
  vec2 F = C + vec2(cos(fa), sin(fa)) * R * 0.97;
  vec2 df = p - F;
  float dfl = length(df);
  float t = u.a.x;
  vec2 w = p + 0.3 * vec2(fbm(p * 1.2 + vec2(t * 0.04, 0.0)), fbm(p * 1.2 + vec2(4.0, -t * 0.03)));
  float filaments = pow(ridged(w * vec2(1.4, 2.2) + vec2(t * 0.05, 0.0)), 3.0) * 1.6;
  float L = 0.04 + 0.1 * fbm(p * 0.7) + filaments * fil * (0.07 + 1.5 * exp(-dfl / 0.7));
  float x = max(r - R, 0.0);
  L += step(R, r) * (0.9 * exp(-x / 0.05) + 0.3 * exp(-x / 0.35)) * (0.7 + 0.6 * fbm(vec2(atan(q.y, q.x) * 4.0, x * 3.0 - t * 0.1)));
  float inside = 0.025 + 0.06 * fbm(q * 4.0) * smoothstep(R, R * 0.4, r);
  L = mix(L, inside, disc(r, R, px));
  L += exp(-sq((r - R) / 0.007)) * 1.2;
  // a prominence: a bright thread from the flare across the disc
  vec2 pd = vec2(-cos(fa + 0.12), -sin(fa + 0.12));
  vec3 b = beam(p, F, pd, 0.004, 0.006);
  L += fl * 1.4 * b.x * step(0.0, b.z) * exp(-max(b.z, 0.0) / (R * 0.9)) * (0.6 + 0.6 * vnoise(vec2(b.z * 18.0, t)));
  L += fl * (6.0 * exp(-dfl / 0.045) + 1.2 * exp(-dfl / 0.22) + 1.3 * exp(-sq(df.x / 0.9) - sq(df.y / 0.02)));
  return L;
}

// 5 wide: a distant pulsar, a broad mottled beam sweeping a dense field of stars.
float shotWide(vec2 p) {
  vec2 C = u.sp[0].xy; float ang = u.sp[0].z; float R = u.sp[0].w;
  float bi = u.sp[1].x;
  float px = fpx();
  float clusters = smoothstep(0.45, 0.75, fbm(p * 1.3 + 9.0));
  float L = 0.025 + 0.08 * fbm(p * 0.9 + 1.0) + 1.1 * starfield(p, 0.8 + 2.5 * clusters);
  vec2 d = vec2(cos(ang), sin(ang));
  vec3 b = beam(p, C, d, 0.05, 0.09);
  float mott = 0.6 + 0.6 * fbm(vec2(b.z * 2.5 - u.a.x * 0.4, dot(p - C, vec2(-d.y, d.x)) * 9.0));
  float end = 1.0 + 3.0 * smoothstep(0.4, 2.2, -b.z);
  L += bi * (0.42 * b.x * mott * end + 0.12 * b.y);
  vec3 core = beam(p, C, d, 0.004, 0.006);
  L += bi * 0.5 * core.x / (1.0 + abs(core.z));
  float r = length(p - C);
  L += 0.6 * exp(-max(r - R, 0.0) / 0.015) + 0.2 * exp(-r / 0.15);
  return mix(L, 2.6, disc(r, R, px));
}

// 6 wings: a beam and its star crossing curtains of gas that rise in a V.
float shotWings(vec2 p) {
  vec2 C = u.sp[0].xy; float ang = u.sp[0].z; float bi = u.sp[0].w;
  vec2 W = u.sp[1].xy; float gas = u.sp[1].z;
  float t = u.a.x;
  float L = 0.025 + 0.06 * fbm(p * 1.2) + 0.5 * starfield(p, 0.3);
  float h = p.y - W.y;
  float m = 0.0;
  for (int k = 0; k < 2; k++) {
    float sg = float(k) * 2.0 - 1.0;
    float cx = W.x + sg * (0.12 + 0.55 * max(h, 0.0)) + 0.08 * sin(h * 3.0 + float(k) * 2.0);
    m += exp(-sq((p.x - cx) / (0.1 + 0.22 * max(h, 0.0)))) * smoothstep(-0.35, 0.05, h);
  }
  vec2 w = p + 0.2 * vec2(fbm(p * 1.5 + vec2(0.0, t * 0.05)), fbm(p * 1.5 + 6.0));
  float fils = pow(ridged(w * vec2(4.0, 1.3) + vec2(0.0, -t * 0.06)), 3.0);
  L += gas * m * (0.1 + 1.6 * fils);
  vec2 d = vec2(cos(ang), sin(ang));
  vec3 b = beam(p, C, d, 0.003, 0.004);
  L += bi * (1.8 * b.x + 0.25 * b.y) * (1.0 + 0.8 * smoothstep(0.0, 1.5, b.z));
  float r = length(p - C);
  return L + bi * (3.0 * exp(-r / 0.012) + 0.6 * exp(-r / 0.08));
}

// 7 cell star: an overexposed star with a cellular surface, the Milky Way behind it.
float shotCell(vec2 p) {
  vec2 S = u.sp[0].xy; float R = u.sp[0].z; float ba = u.sp[0].w;
  vec2 O = u.sp[1].xy; float glow = u.sp[1].z;
  float px = fpx();
  vec2 bd = vec2(cos(ba), sin(ba));
  float dist = abs((p.x - O.x) * bd.y - (p.y - O.y) * bd.x);
  float band = exp(-sq(dist / 0.42));
  float clouds = fbm(p * 2.2 + 11.0);
  float dust = fbm(p * 4.5 + vec2(3.0, 1.0));
  float L = 0.02 + band * (0.06 + 0.75 * clouds * clouds) * (1.0 - 0.85 * smoothstep(0.48, 0.7, dust));
  L += 1.1 * starfield(p, 0.5 + 3.5 * band);
  vec2 q = (p - S) / R;
  float r = length(q);
  float x = max(r - 1.0, 0.0) * R;
  L += glow * (0.9 * exp(-x / 0.03) + 0.25 * exp(-x / 0.25) + 0.08 * exp(-x / 1.0));
  float z = sqrt(max(1.0 - r * r, 0.0));
  vec2 sc0 = q / (0.35 + z) * 3.2 + vec2(u.a.x * 0.03, 0.0);
  vec2 sc = sc0 + 0.18 * vec2(vnoise(sc0 * 2.5), vnoise(sc0 * 2.5 + 5.0));
  vec2 v = voronoi(sc);
  float edge = smoothstep(0.01, 0.2, v.y - v.x);
  float surf = glow * mix(0.3, 1.7, edge) * (0.8 + 0.35 * vnoise(sc * 3.0 + u.a.x * 0.2)) * (0.8 + 0.4 * (1.0 - z));
  return mix(L, surf, disc(r * R, R, px));
}

void main() {
  vec2 p = world(vUv);
  float L;
  switch (int(u.sc.x)) {
    case 1: L = shotMagneto(p); break;
    case 2: L = shotLimb(p); break;
    case 3: L = shotRing(p); break;
    case 4: L = shotEclipse(p); break;
    case 5: L = shotWide(p); break;
    case 6: L = shotWings(p); break;
    case 7: L = shotCell(p); break;
    default: L = shotPulsar(p); break;
  }
  fragColor = vec4(max(L, 0.0), 0.0, 0.0, 1.0);
}
`;

// One source per pass (an entry point each in WGSL).
const BLOOM_COMMON = FS_IO + /* glsl */ `
uniform sampler2D src;
float tap(vec2 uv) { return textureLod(src, uv, 0.0).r; }
float box4(vec2 uv) {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  return (tap(uv + px * vec2(-1.0, -1.0)) + tap(uv + px * vec2(1.0, -1.0))
        + tap(uv + px * vec2(-1.0, 1.0)) + tap(uv + px * vec2(1.0, 1.0))) * 0.25;
}
float blur(vec2 uv, vec2 dir) {
  vec2 px = dir / vec2(textureSize(src, 0)) * 1.3;
  float c = tap(uv) * 0.2270;
  c += (tap(uv + px * 1.3846) + tap(uv - px * 1.3846)) * 0.3162;
  c += (tap(uv + px * 3.2308) + tap(uv - px * 3.2308)) * 0.0703;
  return c;
}
// anamorphic lens streaks: very wide horizontal blurs of the brightest light
float streak(vec2 uv, float spread) {
  vec2 px = vec2(spread / float(textureSize(src, 0).x), 0.0);
  float c = tap(uv);
  float ws = 1.0;
  for (int k = 1; k <= 7; k++) {
    float w = exp(-float(k * k) / 16.0);
    c += (tap(uv + px * float(k)) + tap(uv - px * float(k))) * w;
    ws += 2.0 * w;
  }
  return c / ws;
}
`;
const bloomPass = (expr: string) => `${BLOOM_COMMON}void main() { fragColor = vec4(${expr}, 0.0, 0.0, 1.0); }\n`;
// soft knee: only the bright light blooms
const DOWN1_GLSL = `${BLOOM_COMMON}void main() { float c = box4(vUv); fragColor = vec4(c * smoothstep(0.8, 2.6, c), 0.0, 0.0, 1.0); }\n`;
const DOWN_GLSL = bloomPass('box4(vUv)');
const BLUR_H_GLSL = bloomPass('blur(vUv, vec2(1.0, 0.0))');
const BLUR_V_GLSL = bloomPass('blur(vUv, vec2(0.0, 1.0))');
const STREAK1_GLSL = bloomPass('streak(vUv, 3.0)');
const STREAK2_GLSL = bloomPass('streak(vUv, 11.0)');

const FINAL_GLSL = FS_IO + UBLOCK + COMMON + /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D bloom1;
uniform sampler2D bloom2;
uniform sampler2D streakT;

vec3 ramp(float v) {
  vec3 c = u.ramp[0].rgb;
  for (int k = 1; k < 6; k++) { c = mix(c, u.ramp[k].rgb, smoothstep(u.ramp[k - 1].w, u.ramp[k].w, v)); }
  return c;
}

void main() {
  vec2 sp = vec2((vUv.x - 0.5) * 2.0 * u.res.z, (0.5 - vUv.y) * 2.0);
  float L = textureLod(sceneT, vUv, 0.0).r
          + u.fx.y * (textureLod(bloom1, vUv, 0.0).r * 0.55 + textureLod(bloom2, vUv, 0.0).r * 0.9)
          + u.fx.z * textureLod(streakT, vUv, 0.0).r;
  float v = 1.0 - exp(-max(L, 0.0) * u.fx.x);
  v = mix(v, v * v * (3.0 - 2.0 * v), 0.4);
  v *= 1.0 - u.fx2.z * smoothstep(0.5, 1.9, length(sp * vec2(0.72, 1.0)));
  // film grain, a little coarser than a pixel, strongest in the mid tones
  float g = hash21(floor(vUv * u.res.xy * 0.7) + fract(u.a.x * 7.13) * 917.0) - 0.5;
  v += g * u.fx.w * (0.4 + 1.8 * v * (1.0 - v));
  v += u.fx2.y;
  fragColor = vec4(ramp(clamp(v, 0.0, 1.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Palettes: gradient maps from black to white. Mono is the reference look; a drop may tint it.

type V3 = [number, number, number];
interface Palette { name: string; stops: V3[]; weight: number }
const RAMP_POS = [0, 0.15, 0.35, 0.55, 0.78, 1];

const PALETTES: Palette[] = [
  { name: 'mono', weight: 4, stops: [[0, 0, 0], [0.13, 0.13, 0.135], [0.34, 0.34, 0.35], [0.56, 0.56, 0.57], [0.8, 0.8, 0.81], [1, 1, 1]] },
  { name: 'xray', weight: 1, stops: [[0, 0.005, 0.015], [0.04, 0.09, 0.2], [0.12, 0.3, 0.5], [0.36, 0.64, 0.86], [0.76, 0.91, 1], [1, 1, 1]] },
  { name: 'magnetar', weight: 1, stops: [[0.01, 0, 0.02], [0.15, 0.04, 0.24], [0.45, 0.13, 0.5], [0.86, 0.38, 0.6], [1, 0.78, 0.8], [1, 1, 1]] },
  { name: 'crab', weight: 1, stops: [[0.01, 0.005, 0], [0.17, 0.07, 0.03], [0.5, 0.2, 0.08], [0.9, 0.52, 0.2], [1, 0.86, 0.62], [1, 1, 1]] },
];

function pickPalette(not: string): Palette {
  const pool = PALETTES.filter(p => p.name !== not);
  let r = Math.random() * pool.reduce((s, p) => s + p.weight, 0);
  for (const p of pool) if ((r -= p.weight) <= 0) return p;
  return pool[0];
}

function mixPalette(a: Palette, b: Palette, t: number): Palette {
  const s = t * t * (3 - 2 * t);
  return { name: b.name, weight: b.weight, stops: a.stops.map((c, i) => c.map((v, j) => v + (b.stops[i][j] - v) * s) as V3) };
}

function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  const k = 1 / 3, sq = Math.sqrt(1 / 3);
  const m0 = cs + (1 - cs) * k, m1 = k * (1 - cs) - sq * sn, m2 = k * (1 - cs) + sq * sn;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clamp(c[0] * m0 + c[1] * m1 + c[2] * m2),
    clamp(c[0] * m2 + c[1] * m0 + c[2] * m1),
    clamp(c[0] * m1 + c[1] * m2 + c[2] * m0),
  ];
}

// ---------------------------------------------------------------------------------------------
// Shots. Each one lays itself out from a seeded random source when it is cut to, then writes
// its shader parameters (sp, 8 vec4) every frame.

interface ShotIn {
  t: number; spin: number; pulse: number; kick: number; snare: number; hat: number;
  bass: number; mid: number; treble: number; ax: number;
}
interface Shot {
  name: string;
  /** Fits a calm passage (held long). */
  calm: boolean;
  exposure: number;
  enter(r: () => number): void;
  /** Writes the shader parameters; returns the subject the camera pushes in on (world). */
  frame(i: ShotIn, sp: Float32Array): [number, number];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const range = (r: () => number, a: number, b: number) => a + (b - a) * r();
const sgn = (r: () => number) => (r() < 0.5 ? -1 : 1);

function pulsarShot(): Shot {
  let base = 0, spin0 = NaN;
  return {
    name: 'pulsar', calm: true, exposure: 1.25,
    enter(r) { base = Math.PI / 2 + range(r, 0.25, 0.5) * sgn(r); spin0 = NaN; },
    frame(i, sp) {
      if (Number.isNaN(spin0)) spin0 = i.spin;
      sp.set([base + 0.35 * (i.spin - spin0), 0.1 * (1 + 0.06 * i.kick), 1 + 0.6 * i.pulse + 0.4 * i.treble, 1 + 0.7 * i.pulse + 0.3 * i.bass], 0);
      return [0, 0];
    },
  };
}

function magnetoShot(): Shot {
  let alpha = 1, beta = 2;
  return {
    name: 'magneto', calm: true, exposure: 1.2,
    enter(r) { alpha = range(r, 1.05, 1.35); beta = Math.PI / 2 + range(r, 0.3, 0.6) * sgn(r); },
    frame(i, sp) {
      const b = beta + 0.04 * Math.sin(i.t * 0.4);
      const M = [Math.sin(alpha) * Math.cos(b), Math.sin(alpha) * Math.sin(b), Math.cos(alpha)];
      // a basis of the plane perpendicular to the axis
      const l1 = Math.hypot(M[0], M[1]) || 1;
      const e1 = [M[1] / l1, -M[0] / l1, 0];
      const e2 = [M[1] * e1[2] - M[2] * e1[1], M[2] * e1[0] - M[0] * e1[2], M[0] * e1[1] - M[1] * e1[0]];
      sp.set([...M, 0.095 * (1 + 0.05 * i.kick)], 0);
      sp.set([...e1, 0.75 + 0.5 * i.pulse + 0.3 * i.mid], 4);
      sp.set([...e2, 0.6 + 0.5 * i.bass + 0.4 * i.pulse], 8);
      sp.set([0.12 * i.spin], 12);
      return [0, 0];
    },
  };
}

function limbShot(): Shot {
  let cx = 0, sa = 0;
  return {
    name: 'limb', calm: true, exposure: 1.15,
    enter(r) { cx = range(r, 0.15, 0.4); sa = Math.PI / 2 + range(r, 0.2, 0.32); },
    frame(i, sp) {
      sp.set([cx, -0.88, 1.55, sa], 0);
      sp.set([1 + 0.8 * i.pulse + 0.3 * i.bass, 0.5 + 1.3 * i.treble + 0.6 * i.hat, 0.05 * i.t], 4);
      return [cx + 1.55 * Math.cos(sa), -0.88 + 1.55 * Math.sin(sa)];
    },
  };
}

function ringShot(): Shot {
  let cx = 0, ja = 0;
  return {
    name: 'ring', calm: false, exposure: 1.05,
    enter(r) { cx = -range(r, 0.15, 0.35); ja = -Math.PI / 2 + range(r, 0.25, 0.45); },
    frame(i, sp) {
      sp.set([cx, 0.22, 0.62, ja], 0);
      sp.set([1 + 0.9 * i.pulse + 0.3 * i.bass], 4);
      return [cx + 0.09, 0.22 - 0.28];
    },
  };
}

function eclipseShot(): Shot {
  let cx = 0, fa = 0;
  return {
    name: 'eclipse', calm: false, exposure: 1.1,
    enter(r) { cx = range(r, 0.25, 0.45); fa = Math.PI + range(r, -0.15, 0.15); },
    frame(i, sp) {
      sp.set([cx, 0.0, 0.55, fa], 0);
      sp.set([1 + 0.9 * i.pulse + 0.3 * i.bass, 0.7 + 0.8 * i.mid + 0.3 * i.snare], 4);
      return [cx + 0.53 * Math.cos(fa), 0.53 * Math.sin(fa)];
    },
  };
}

function wideShot(): Shot {
  let base = 0, spin0 = NaN;
  return {
    name: 'wide', calm: true, exposure: 1.3,
    enter(r) { base = range(r, -0.5, -0.2); spin0 = NaN; },
    frame(i, sp) {
      if (Number.isNaN(spin0)) spin0 = i.spin;
      sp.set([0, 0, base + 0.08 * (i.spin - spin0), 0.018], 0);
      sp.set([0.8 + 0.7 * i.pulse + 0.3 * i.bass], 4);
      return [0, 0];
    },
  };
}

function wingsShot(): Shot {
  let ang = 0, wx = 0;
  return {
    name: 'wings', calm: false, exposure: 1.2,
    enter(r) { ang = range(r, 0.2, 0.45); wx = range(r, 0.3, 0.55); },
    frame(i, sp) {
      sp.set([-0.45, -0.12, ang, 1 + 0.8 * i.pulse + 0.3 * i.treble], 0);
      sp.set([wx, -0.45, 0.8 + 0.6 * i.mid + 0.3 * i.pulse], 4);
      return [-0.45, -0.12];
    },
  };
}

function cellShot(): Shot {
  let ba = 0;
  return {
    name: 'cellstar', calm: false, exposure: 1.15,
    enter(r) { ba = range(r, 0.2, 0.45); },
    frame(i, sp) {
      sp.set([0.55 * i.ax - 0.15, -0.55, 0.62 * (1 + 0.03 * i.kick), ba], 0);
      sp.set([-0.3, 0.55, 1 + 0.6 * i.pulse + 0.3 * i.bass], 4);
      return [0.55 * i.ax - 0.15, -0.55];
    },
  };
}

// shader ids follow this order
const SHOTS: Shot[] = [pulsarShot(), magnetoShot(), limbShot(), ringShot(), eclipseShot(), wideShot(), wingsShot(), cellShot()];

// ---------------------------------------------------------------------------------------------

const UNIFORM_FLOATS = 120;
const MAX_RENDER_PIXELS = 2560 * 1440;
const SCENE_SCALE = 0.8, MAX_SCENE_PIXELS = 1920 * 1080;

const Pulsar: VisualizerFactory = async ({ container }) => {
  // --- programs --------------------------------------------------------------------------------
  const app = await startGL(container, 'pulsar', {
    scene: { fs: SCENE_GLSL },
    down1: { fs: DOWN1_GLSL, textures: ['src'] },
    down: { fs: DOWN_GLSL, textures: ['src'] },
    blurH: { fs: BLUR_H_GLSL, textures: ['src'] },
    blurV: { fs: BLUR_V_GLSL, textures: ['src'] },
    streak1: { fs: STREAK1_GLSL, textures: ['src'] },
    streak2: { fs: STREAK2_GLSL, textures: ['src'] },
    final: { fs: FINAL_GLSL, screen: true, textures: ['sceneT', 'bloom1', 'bloom2', 'streakT'] },
  }, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const uniformData = ubo.data;

  // --- render targets --------------------------------------------------------------------------
  let W = 2, H = 2, FW = 2, FH = 2, aspect = 1;
  let targets: Target[] = [];
  let sceneT!: Target, b1a!: Target, b1b!: Target, b2a!: Target, b2b!: Target, sa!: Target, sb!: Target;

  function build(w: number, h: number, dpr: number) {
    const cssW = Math.max(1, w), cssH = Math.max(1, h);
    let s = dpr;
    if (cssW * cssH * s * s > MAX_RENDER_PIXELS) s = Math.sqrt(MAX_RENDER_PIXELS / (cssW * cssH));
    W = Math.max(2, Math.round(cssW * s));
    H = Math.max(2, Math.round(cssH * s));
    aspect = W / H;
    canvas.width = W;
    canvas.height = H;
    let fs = SCENE_SCALE;
    if (W * H * fs * fs > MAX_SCENE_PIXELS) fs = Math.sqrt(MAX_SCENE_PIXELS / (W * H));
    FW = Math.max(2, Math.round(W * fs));
    FH = Math.max(2, Math.round(H * fs));

    for (const t of targets) deleteTarget(gl, t);
    targets = [];
    const tex = (tw: number, th: number) => {
      const t = createTarget(gl, tw, th, 'r16f');
      targets.push(t);
      return t;
    };
    sceneT = tex(FW, FH);
    b1a = tex(Math.ceil(FW / 4), Math.ceil(FH / 4));
    b1b = tex(Math.ceil(FW / 4), Math.ceil(FH / 4));
    b2a = tex(Math.ceil(FW / 16), Math.ceil(FH / 16));
    b2b = tex(Math.ceil(FW / 16), Math.ceil(FH / 16));
    sa = tex(Math.ceil(FW / 4), Math.ceil(FH / 4));
    sb = tex(Math.ceil(FW / 4), Math.ceil(FH / 4));
  }

  // --- animation state -------------------------------------------------------------------------
  // `?shot=<name>` holds one shot, `?palette=<name>` one palette (tuning, preview capture).
  const params = new URLSearchParams(window.location.search);
  const lockedPal = PALETTES.find(p => p.name === params.get('palette')) ?? null;
  const views = createCamera(SHOTS, params.get('shot'), () => SHOTS[shotIdx].name, i => {
    beatsInShot = 0;
    stutter = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });

  let shotIdx = 0, shotTime = 0, seed = Math.random(), mirror = 1, beatsInShot = 0;
  let zoom0 = 1, push = 0.03, pushT = 0, panTime = 0, driftX = 0, driftY = 0, roll = 0;
  let focus: [number, number] = [0, 0];
  let white = 0, stutter = 0;
  let drift = 0, stepTarget = 0, stepCur = 0;
  let pulse = 0, kickS = 0, snareS = 0, hatS = 0, bassS = 0, midS = 0, trebleS = 0, energyS = 0;
  let eFast = -1, eSlow = 0, eWarm = 0, drop = 0, dropArmed = true;
  let palFrom = lockedPal ?? PALETTES[0], palTo = palFrom, palMix = 1;
  const specBars = new Float32Array(32);
  const barLo = new Float32Array(32), barHi = new Float32Array(32).fill(0.3);

  const palette = () => (palMix >= 1 ? palTo : mixPalette(palFrom, palTo, palMix));

  function enterShot(idx: number) {
    shotIdx = idx;
    shotTime = 0;
    beatsInShot = 0;
    seed = Math.random();
    const r = mulberry32(Math.floor(seed * 2 ** 32));
    SHOTS[idx].enter(r);
    mirror = views.held ? 1 : sgn(r);
    zoom0 = range(r, 0.92, 1.08);
    push = range(r, 0.02, 0.05);
    pushT = panTime = 0;
    driftX = range(r, -0.012, 0.012);
    driftY = range(r, -0.008, 0.008);
    roll = range(r, -0.05, 0.05);
  }

  /** The next shot: never the same twice; calm passages get the calm ones. */
  function nextShot(calm: boolean): number {
    // the pulsar is the hero: it comes back more often
    if (shotIdx !== 0 && Math.random() < 0.25) return 0;
    const pool = SHOTS.map((_, i) => i).filter(i => i !== shotIdx && (!calm || SHOTS[i].calm));
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function cut(calm: boolean) {
    enterShot(nextShot(calm));
  }

  /** A drop: a white flash, a new shot, then a few bars of fast cuts. */
  function dropCut() {
    white = 1;
    if (!lockedPal) {
      palFrom = palette();
      palTo = Math.random() < 0.35 ? pickPalette(palTo.name) : PALETTES[0];
      palMix = palTo === palFrom ? 1 : 0;
    }
    if (!views.held) {
      stutter = 16;
      cut(false);
    }
  }

  enterShot(Math.max(0, views.index));

  // --- audio -----------------------------------------------------------------------------------
  function readAudio(audio: AudioFrame, sens: number, dt: number, speed: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const calm = audio.silent || audio.beat.confidence < 0.3 || energyS < 0.15;
    if (beatHit(audio)) {
      const st = Math.min(1, beatStrength(audio) * sens);
      pulse = Math.max(pulse, st);
      stepTarget += (Math.PI / 10) * st * Math.min(2, speed);
      if (beatStrength(audio) >= STRONG_BEAT && !views.held) {
        beatsInShot++;
        if (stutter > 0) {
          // like the reference: a new shot every other beat
          stutter--;
          if (stutter % 2 === 0) cut(false);
        }
        else if (!calm && beatsInShot >= (energyS > 0.45 ? 8 : 16) && (audio.beat.barBeat === 0 || beatsInShot >= 20)) {
          cut(false); // on the bar
        }
      }
    }
    pulse *= tau(0.18);
    white *= tau(0.12);
    const sm = (prev: number, v: number, s: number) => prev + (Math.min(1.5, v * sens) - prev) * (1 - tau(s));
    kickS = sm(kickS, audio.onsets.kick.envelope, 0.05);
    snareS = sm(snareS, audio.onsets.snare.envelope, 0.05);
    hatS = sm(hatS, audio.onsets.hat.envelope, 0.04);
    bassS = sm(bassS, audio.bands.bass, 0.12);
    midS = sm(midS, audio.bands.mid, 0.15);
    trebleS = sm(trebleS, audio.bands.treble, 0.1);
    energyS += ((audio.silent ? 0 : Math.min(1, audio.level.rms * sens * 2)) - energyS) * (1 - tau(0.4));

    // drop: the level well above its slow baseline
    const rms = audio.silent ? 0 : audio.level.rms;
    if (eFast < 0) { if (rms > 0) eFast = eSlow = rms; } // seed both from the first sound
    else {
      eFast += (rms - eFast) * (1 - tau(0.3));
      eSlow += (rms - eSlow) * (1 - tau(6));
      eWarm += dt;
    }
    const dropT = eSlow > 0.01 ? Math.min(1, Math.max(0, (eFast / eSlow - 1.1) * 3)) * Math.min(1, Math.max(0, (eWarm - 3) / 3)) : 0;
    drop += (dropT - drop) * (1 - tau(dropT > drop ? 0.15 : 0.8));
    // a drop needs a beat: a swell in calm music is no drop
    if (drop > 0.6 && dropArmed && !calm) {
      dropArmed = false;
      dropCut();
    }
    if (drop < 0.25) dropArmed = true;

    // calm passages (or a shot held too long): the next shot after a while
    if (calm) stutter = 0;
    if (!views.held && stutter === 0 && shotTime > 13 / Math.max(0.3, speed) && (calm || shotTime > 30)) cut(calm);

    // the beams turn: a slow drift and a tick on every beat
    stepCur += (stepTarget - stepCur) * (1 - tau(0.09));
    drift += dt * speed * (0.1 + 0.15 * energyS);
    palMix = Math.min(1, palMix + dt / 1.2);
  }

  /** 32 log-spaced spectrum bars, each in its own auto range (a floor and a ceiling that adapt). */
  function readSpectrum(audio: AudioFrame, sens: number, dt: number) {
    const spec = audio.spectrum({ fftSize: 1024, smoothing: 0.75 });
    const fall = 1 - Math.exp(-dt / 0.15);
    const loRise = 1 - Math.exp(-dt / 1.5), hiFall = 1 - Math.exp(-dt / 2.5);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(200, i / 32)), b = Math.max(a + 1, Math.floor(2 * Math.pow(200, (i + 1) / 32)));
      const x = (avg(spec, a, b) / 255) * (0.9 + i / 60);
      barLo[i] = x < barLo[i] ? x : barLo[i] + (x - barLo[i]) * loRise;
      barHi[i] = x > barHi[i] ? x : barHi[i] + (x - barHi[i]) * hiFall;
      const range = Math.max(0.12, barHi[i] - barLo[i]);
      const v = Math.min(1, Math.max(0, 0.08 + ((x - barLo[i]) / range) * 0.92) * Math.min(1, x * 3) * sens);
      specBars[i] = v > specBars[i] ? v : specBars[i] + (v - specBars[i]) * fall;
    }
  }

  // --- per-frame uniforms ----------------------------------------------------------------------
  function writeUniforms(time: number, scale: number, hue: number) {
    const f = uniformData;
    const shot = SHOTS[shotIdx];
    f.set([W, H, aspect, 2 / H], 0);
    f.set([FW, FH, 2 / FH, 0], 4);
    f.set([time, shotTime, kickS, snareS], 8);
    f.set([hatS, bassS, midS, trebleS], 12);
    // the camera pushes in on every shot (portrait screens pull back to keep the subject)
    const fit = Math.min(1, 0.4 + 0.6 * aspect / 1.4);
    // the push-in keeps the shot's subject where it is on screen
    const grow = Math.exp(Math.min(pushT, 0.6)) * (1 + 0.03 * pulse + 0.02 * drop);
    const zoom = fit * scale * zoom0 * grow;
    const shake = 0.006 * drop;
    const cx = focus[0] * (1 - 1 / grow) + driftX * panTime + shake * Math.sin(time * 31);
    const cy = focus[1] * (1 - 1 / grow) + driftY * panTime + shake * Math.cos(time * 27);
    f.set([cx, cy, zoom, roll + 0.006 * Math.sin(time * 0.3)], 16);
    f.set([shotIdx, seed, energyS, pulse], 20);
    f.set([shot.exposure * (1 + 0.25 * pulse) * (1 + 0.15 * drop), 0.55 + 0.25 * drop, 0.12 + 0.2 * drop + 0.1 * trebleS, 0.045 + 0.015 * hatS], 24);
    f.set([0, Math.min(1, white), 0.55, mirror], 28);
    palette().stops.forEach((c, i) => f.set([...hueRotate(c, hue), RAMP_POS[i]], 32 + i * 4));
    f.set(specBars, 88);
  }

  return app.instance({
    camera: views,
    resize: build,

    frame({ audio, settings, dt, time }) {
      readAudio(audio, settings.sensitivity, dt, settings.speed);
      readSpectrum(audio, settings.sensitivity, dt);
      shotTime += dt;
      // Stop a held pan before it drifts off the star. The beam clock keeps running.
      if (!views.held || panTime < 16) panTime += dt;
      // short stutter shots push in fast, like the reference
      pushT += dt * push * settings.speed * (0.6 + 1.2 * energyS + (stutter > 0 ? 4 : 0));
      const sp = uniformData.subarray(56, 88);
      sp.fill(0);
      focus = SHOTS[shotIdx].frame({
        t: time, spin: drift + stepCur, pulse, kick: kickS, snare: snareS, hat: hatS,
        bass: bassS, mid: midS, treble: trebleS, ax: aspect,
      }, sp);
      writeUniforms(time, settings.scale, settings.hueShift);

      ubo.upload();
      const P = passes, G = prog;
      P.draw(sceneT, G.scene);
      P.draw(b1a, G.down1, [sceneT.tex]);
      P.draw(b1b, G.blurH, [b1a.tex]);
      P.draw(b1a, G.blurV, [b1b.tex]);
      P.draw(b2a, G.down, [b1a.tex]);
      P.draw(b2b, G.blurH, [b2a.tex]);
      P.draw(b2a, G.blurV, [b2b.tex]);
      P.draw(sa, G.streak1, [b1a.tex]);
      P.draw(sb, G.streak2, [sa.tex]);
      P.draw(null, G.final, [sceneT.tex, b1a.tex, b2a.tex, sb.tex]);
    },

    dispose() {
      for (const t of targets) deleteTarget(gl, t);
    },
  });
};

export default Pulsar;

export const options = [
  choice('palette', 'Colors', PALETTES.map(x => x.name)),
];
