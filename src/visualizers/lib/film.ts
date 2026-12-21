/**
 * The lens shared by Pin-Mirrors and the kinetic installations. The incoming HDR image has
 * linear view depth in alpha. The temporal resolve replaces that depth with a blur radius.
 * Only the final pass maps linear light to the display.
 */
import type { V3 } from './mesh';
import { createTarget, deleteTarget, FS_IO, type GL, type Passes, type Program, type Target } from './webgl2';

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Step down only while it helps. At a fixed frame cap, restore the previous resolution
 * instead of sacrificing detail for no gain. Each renderer supplies its own quality ladder. */
export class FilmQuality {
  index = 0;
  private seconds = 0;
  private frames = 0;
  private before = 0;
  private steps = 0;
  private settled = false;

  constructor(private readonly levels: number) {}

  /** True when the targets need to be rebuilt. */
  update(dt: number) {
    if (this.settled) return false;
    this.seconds += dt;
    if (++this.frames < (this.index ? 90 : 40)) return false;
    const ms = (this.seconds / this.frames) * 1000;
    this.seconds = this.frames = 0;
    if (ms < 20.5) { this.before = 0; return false; }
    if (this.before && ms > this.before * 0.95) {
      this.index -= this.steps;
      this.settled = true;
      return true;
    }
    if (this.index === this.levels - 1) { this.settled = true; return false; }
    this.before = ms;
    this.steps = Math.min(ms > 27 ? 2 : 1, this.levels - 1 - this.index);
    this.index += this.steps;
    return true;
  }
}

/** The radical inverse of i: well spread jitter. */
export function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
}

/** Four channels of tiling noise, each a sum of octaves stretched to the whole range. */
export function noisePixels(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4), v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.6) {
      const g = Float32Array.from({ length: cells * cells }, () => Math.random()), k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k, y0 = Math.floor(gy), fy = gy - y0, wy = fy * fy * (3 - 2 * fy), r0 = y0 * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k, x0 = Math.floor(gx), fx = gx - x0, wx = fx * fx * (3 - 2 * fx), x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const s = v.slice().sort(), lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = 255 * clamp((v[i] - lo) / (hi - lo));
  }
  return out;
}

/** Rotates a colour around the grey axis. */
export function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180, cs = Math.cos(a), k = (1 - cs) / 3, s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    Math.max(0, c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    Math.max(0, c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    Math.max(0, c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

// --- temporal antialiasing -----------------------------------------------------------------------

const TAA_FS = /* glsl */ `
uniform sampler2D litT; // light, depth
uniform sampler2D histT;
vec3 pack(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 unpack(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 0.004); }
vec3 ycc(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), 0.5 * (c.r - c.b), dot(c, vec3(-0.25, 0.5, -0.25))); }
vec3 rgb(vec3 c) { float t = c.x - c.z; return vec3(t + c.y, c.x + c.z, t - c.y); }
void main() {
  vec2 at = (vUv + u.jit.xy * vec2(0.5, -0.5)) * u.rres.xy;
  ivec2 c0 = ivec2(floor(at)), hi = ivec2(u.rres.xy) - 1;
  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0);
  float ws = 0.0, best = 0.0, zn = FAR, z0 = FAR;
  const ivec2 O[5] = ivec2[5](ivec2(0), ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int k = 0; k < 5; k++) {
    ivec2 i = clamp(c0 + O[k], ivec2(0), hi);
    vec2 d = vec2(c0 + O[k]) + 0.5 - at;
    vec4 t = texelFetch(litT, i, 0);
    zn = min(zn, t.a);
    if (k == 0) z0 = t.a;
    vec3 c = ycc(pack(t.rgb));
    float w = exp(-2.4 * dot(d, d));
    sum += c * w; ws += w; best = max(best, w);
    m1 += c; m2 += c * c;
  }
  vec3 cur = sum / ws;
  m1 /= 5.0;
  vec3 sd = sqrt(max(m2 / 5.0 - m1 * m1, 0.0)) * 1.25 + 0.0015;
  float coc = min(u.lens.y * abs(1.0 - u.lens.x / z0), 0.045);
  vec3 p = u.cam.xyz + viewRay(plane(vUv)) * zn;
#ifdef MOVING_GEOMETRY
  p = previousPosition(p);
#endif
  p -= u.old.xyz;
  float z = dot(p, u.oldF.xyz);
  vec2 q = vec2(dot(p, u.oldR.xyz) / u.res.z, -dot(p, u.oldU.xyz)) * u.old.w / z;
  vec2 uv = q * 0.5 + 0.5;
  if (u.jit.z < 0.5 || z < NEAR || any(greaterThan(abs(q), vec2(1.0)))) { fragColor = vec4(unpack(rgb(cur)), coc); return; }
  // Catmull-Rom in five reads: a moving picture stays sharp
  vec2 size = vec2(textureSize(histT, 0)), s = uv * size, tc = floor(s - 0.5) + 0.5, f = s - tc;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f), w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2, a0 = (tc - 1.0) / size, a3 = (tc + 2.0) / size, a12 = (tc + w2 / w12) / size;
  vec4 mid = textureLod(histT, a12, 0.0);
  vec4 h = vec4(textureLod(histT, vec2(a12.x, a0.y), 0.0).rgb, 1.0) * (w12.x * w0.y)
         + vec4(textureLod(histT, vec2(a0.x, a12.y), 0.0).rgb, 1.0) * (w0.x * w12.y)
         + vec4(mid.rgb, 1.0) * (w12.x * w12.y)
         + vec4(textureLod(histT, vec2(a3.x, a12.y), 0.0).rgb, 1.0) * (w3.x * w12.y)
         + vec4(textureLod(histT, vec2(a12.x, a3.y), 0.0).rgb, 1.0) * (w12.x * w3.y);
  vec3 old = ycc(pack(max(h.rgb / h.a, 0.0)));
  vec3 dv = old - m1, k = abs(dv) / sd;
  float far = max(k.x, max(k.y, k.z));
  if (far > 1.0) old = m1 + dv / far;
  // the size of the blur settles in the same way, or the edges would be ragged
  fragColor = vec4(unpack(rgb(mix(old, cur, mix(0.05, 0.16, best)))), mix(mid.a, coc, 0.12));
}
`;

// --- lens and film -------------------------------------------------------------------------------

const HALF_FS = FS_IO + /* glsl */ `
uniform sampler2D srcT;
void main() { fragColor = textureLod(srcT, vUv, 0.0); }
`;
const DOF_FS = /* glsl */ `
uniform sampler2D srcT;
void main() {
  vec4 m = textureLod(srcT, vUv, 0.0);
  float own = m.a, w = 1.0, a = ign(gl_FragCoord.xy) * 6.2832, r = max(own, 0.01);
  vec3 c = m.rgb;
  for (int i = 0; i < 16; i++) {
    float s = sqrt((float(i) + 0.5) / 16.0) * r;
    vec4 t = textureLod(srcT, vUv + vec2(cos(a) / u.res.z, sin(a)) * s * 0.5, 0.0);
    a += 2.39996;
    float k = smoothstep(s - 0.004, s + 0.002, t.a);
    c += t.rgb * k;
    w += k;
  }
  fragColor = vec4(c / w, 1.0);
}
`;
const FIRST_FS = FS_IO + /* glsl */ `
uniform sampler2D sceneT;
uniform vec2 uPx;
void main() {
  vec3 c = vec3(0.0);
  for (int i = 0; i < 4; i++) c += min(max(textureLod(sceneT, vUv + (vec2(i & 1, i >> 1) - 0.5) * uPx, 0.0).rgb - 0.7, 0.0), vec3(24.0));
  fragColor = vec4(c * 0.25, 1.0);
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
const FLARE_FS = FS_IO + /* glsl */ `
uniform sampler2D src;
uniform float uStep;
void main() {
  float px = uStep / float(textureSize(src, 0).x), ws = 0.0;
  vec3 c = vec3(0.0);
  for (int i = -7; i <= 7; i++) {
    float w = exp(-0.11 * float(i * i));
    vec3 s = textureLod(src, vUv + vec2(float(i) * px, 0.0), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 1.0, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;
const FINAL_FS = /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D softT;
uniform sampler2D bloomT;
uniform sampler2D flareT;
/** The film: Hejl and Burgess-Dawson's curve, display gamma included. */
vec3 film(vec3 x) { x = max(x - 0.002, 0.0); return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06); }
void main() {
  vec2 q = (vUv - 0.5) * vec2(min(u.res.z, 1.8), 1.0);
  float r2 = dot(q, q);
  vec4 t = textureLod(sceneT, vUv, 0.0);
  vec3 c = t.rgb;
  // decided at full size: the edge of what is sharp stays sharp
  if (u.lens.y > 0.0) c = mix(c, textureLod(softT, vUv, 0.0).rgb, smoothstep(0.003, 0.012, t.a));
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w + textureLod(flareT, vUv, 0.0).rgb * u.lens.z;
  c *= u.colA.w * (1.0 - 0.5 * smoothstep(0.12, 1.0, r2));
  c = film(c);
  vec2 g = vUv * u.res.xy + fract(u.jit.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * u.lens.w * (0.4 + 1.6 * y * (1.0 - y));
  fragColor = vec4(c * u.fx.z, 1.0);
}
`;

/** COMMON supplies the current and previous camera, lens, film settings and projection helpers. */
export function filmPrograms(common: string) {
  return {
    taa: { fs: FS_IO + common + TAA_FS, textures: ['litT', 'histT'] },
    half: { fs: HALF_FS, textures: ['srcT'] },
    dof: { fs: FS_IO + common + DOF_FS, textures: ['srcT'] },
    first: { fs: FIRST_FS, textures: ['sceneT'] },
    down: { fs: DOWN_FS, textures: ['src'] },
    up: { fs: UP_FS, textures: ['lower', 'same'] },
    flare: { fs: FLARE_FS, textures: ['src'] },
    final: { fs: FS_IO + common + FINAL_FS, screen: true, textures: ['sceneT', 'softT', 'bloomT', 'flareT'] },
  };
}

/** The temporal resolve is drawn by the renderers that keep a history, not by createFilm. */
type FilmPrograms = Record<Exclude<keyof ReturnType<typeof filmPrograms>, 'taa'>, Program>;

export function createFilm(gl: GL, passes: Passes, prog: FilmPrograms, width: number, height: number) {
  const targets: Target[] = [];
  const tex = (divisor: number) => {
    const t = createTarget(gl, Math.ceil(width / divisor), Math.ceil(height / divisor), 'rgba16f');
    targets.push(t);
    return t;
  };
  const halfT = tex(2), softT = tex(2);
  const downs = [4, 8, 16, 32, 64].map(tex), ups = [4, 8, 16, 32].map(tex);
  const flares = [tex(8), tex(8)];
  return {
    render(pic: Target, blur: boolean) {
      if (blur) {
        passes.draw(halfT, prog.half, [pic.tex]);
        passes.draw(softT, prog.dof, [halfT.tex]);
      }
      passes.use(prog.first);
      gl.uniform2f(prog.first.loc('uPx'), 0.5 / downs[0].w, 0.5 / downs[0].h);
      passes.draw(downs[0], prog.first, [pic.tex]);
      for (let i = 1; i < downs.length; i++) passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      for (let i = ups.length - 1; i >= 0; i--) passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1);
      passes.draw(flares[0], prog.flare, [downs[1].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);
      passes.draw(null, prog.final, [pic.tex, softT.tex, ups[0].tex, flares[1].tex]);
    },
    dispose() {
      for (const t of targets) deleteTarget(gl, t);
    },
  };
}
