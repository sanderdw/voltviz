/**
 * Hex Tide. A floor of hexagonal pistons with smoked glass caps. A spring membrane
 * linking their six neighbours carries impacts across the floor. When two pistons part,
 * the exposed glass lights the gap. A strip light skates across the tilted tops.
 */
import { Part, kinetic, kineticOptions } from '../lib/kinetic/stage';
import { clamp, mix, smooth, TAU } from '../lib/kinetic/score';

const COLS = 72, ROWS = 52, COUNT = COLS * ROWS;
const PITCH = 0.284, DZ = PITCH * Math.sqrt(0.75), R = PITCH * 0.96 / Math.sqrt(3);
const BASE = 1.12;

function piston() {
  const part = new Part(COUNT);
  const m = part.mesh;
  // Flat sides, a narrow diamond-cut bevel, then a flat mirror.
  const a = Math.PI / 6;
  m.lathe([0, 0, 0], [[R, -1], [R, -0.019]], 6, 0, 0, a, a + TAU);
  m.lathe([0, 0, 0], [[R, -0.019], [R * 0.94, 0]], 6, 1, 0, a, a + TAU);
  m.lathe([0, 0, 0], [[R * 0.94, 0], [0, 0]], 6, 2, 0, a, a + TAU);
  return part;
}

const POSE = /* glsl */ `
void pose() {
  world += A.xyz;
  if (local.y < -0.5) world.y = 0.0;
  else world.y += dot(local.xz, B.xy);
  if (mat > 0.5) normal = normalize(normal - vec3(B.x, 0.0, B.y) * normal.y);
}
`;

const SHADE = /* glsl */ `
vec3 shade(vec3 n, vec3 v) {
  // The normals on the six sides of a lathe vary continuously. Use a plane normal on
  // each glass face, then a smooth one for the much smaller bevel.
  vec3 face = normalize(cross(dFdy(world), dFdx(world)));
  if (dot(face, v) < 0.0) face = -face;
  vec3 led = light(A.w);
  float e = B.z;
  float fade = 1.0 - smoothstep(0.56, 1.16, length(A.xz * vec2(0.101, 0.142)));
  float h = max(0.0, A.y + dot(world.xz - A.xz, B.xy) - world.y);
  vec3 c;
  if (mat < 0.5) {
    // When the cap rises, light travels down the flutes in the newly exposed glass.
    float falloff = exp(-h * (7.5 - 2.3 * min(e, 1.0)));
    float cut = dot(vec2(-face.z, face.x), local.xz);
    float flute = 0.74 + 0.26 * cos(212.0 * cut);
    c = metal(face, v, 0.045) * 0.12 + led * (0.023 + e * (0.08 + flute * 0.48));
    c += led * (0.12 + e * 2.9) * bell((h - 0.032) * 108.0);
    c *= falloff;
  } else if (mat < 1.5) {
    c = metal(face, v, 0.028) * 0.74 + led * (0.026 + e * 1.4 + C.z * 1.25);
  } else {
    // A slightly cambered cap reflects the long ceiling panels. The turned-in border
    // picks up a second reflection with a different normal.
    vec2 p = abs(local.xz);
    float edge = max(p.x, dot(p, vec2(0.5, 0.8660254))) / 0.128;
    vec2 dust = texture(noiseT, world.xz * 0.28).rg - 0.5;
    n.xz += local.xz * (0.44 + 1.1 * smoothstep(0.86, 0.99, edge)) + dust * 0.028;
    n = normalize(n);
    vec3 r = reflect(-v, n);
    float rough = 0.015 + 0.045 * B.w;
    float key = strip(r.z - 0.32 * r.x + 0.59, 0.025, rough);
    float panel = strip(r.x + 0.18 * r.z + 0.26, 0.029, rough);
    float glint = strip(r.z - r.x * 0.72 + 0.38, 0.012, rough * 0.56);
    float spot = 0.10 + 1.6 * bell(2.4 * (r.x + 0.23));
    float fall = 0.18 + 0.82 * smoothstep(0.0, 0.42, A.y - C.x + 0.25);
    vec3 spec = light(sat(A.w + r.x * 0.26));
    c = spec * (0.004 + e * 0.038 + 0.15 * panel + 0.73 * key);
    c += metal(n, v, rough) * (0.19 + 0.37 * e);
    c *= fall;
    c += led * (0.008 * B.w + e * (0.01 + 0.16 * C.y + 0.16 * smoothstep(0.8, 0.98, edge)));
    c += mix(vec3(1.0), led, 0.80) * (0.12 + 0.88 * fall) * (glint * spot * 1.29 + C.z * (0.48 + 1.35 * glint));
    c *= 1.0 - 0.62 * bell((edge - 0.87) * 55.0);
  }
  return c * fade * fade;
}
`;

/** Pinned edges. Only one height per cell is needed to exchange forces in all six directions.
 * First update every velocity from the old heights, then move the entire sheet together. */
class Membrane {
  readonly x = new Float32Array(COUNT);
  readonly z = new Float32Array(COUNT);
  readonly r = new Float32Array(COUNT);
  readonly angle = new Float32Array(COUNT);
  readonly h = new Float32Array(COUNT);
  readonly v = new Float32Array(COUNT);

  constructor() {
    for (let j = 0, k = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++, k++) {
      const x = this.x[k] = (i - COLS / 2 + 0.25 + 0.5 * (j & 1)) * PITCH;
      const z = this.z[k] = (j - (ROWS - 1) / 2) * DZ;
      this.r[k] = Math.hypot(x, z);
      this.angle[k] = Math.atan2(z, x);
    }
  }

  strike(x: number, z: number, power: number, size: number) {
    for (let k = 0; k < COUNT; k++) {
      const d = ((this.x[k] - x) ** 2 + (this.z[k] - z) ** 2) / (size * size);
      if (d < 7) this.v[k] += power * (1 - 0.47 * d) * Math.exp(-d);
    }
  }

  step(dt: number) {
    const n = Math.max(1, Math.ceil(dt * 72)), step = dt / n;
    const { h, v } = this, decay = Math.exp(-2.8 * step);
    for (let t = 0; t < n; t++) {
      for (let j = 1; j < ROWS - 1; j++) {
        const d = (j & 1) ? 1 : -1;
        for (let i = 1, k = j * COLS + 1; i < COLS - 1; i++, k++) {
          const lap = h[k - 1] + h[k + 1] + h[k - COLS] + h[k + COLS] + h[k - COLS + d] + h[k + COLS + d] - 6 * h[k];
          v[k] = (v[k] + (lap * 490 - 17 * h[k]) * step) * decay;
        }
      }
      for (let k = 0; k < COUNT; k++) h[k] = clamp(h[k] + v[k] * step, -0.75, 1.65);
    }
  }
}

const FIGURES = ['ripple', 'interference', 'spectrum'];
export const options = kineticOptions(FIGURES);

export default kinetic('hextide', () => {
  const part = piston(), wave = new Membrane();
  const ids = Float32Array.from({ length: COUNT }, () => Math.random());
  const top = new Float32Array(COUNT), glow = new Float32Array(COUNT), spec = new Float32Array(COUNT);
  let split = 0, rake = 0, sweep = 0, flash = 0;
  return {
    look: 'lagoon',
    figures: FIGURES,
    shots: [
      { name: 'stage', eye: [3.1, 6.4, 8.6], aim: [0, 1.04, 0], lens: 2.67, width: 3.92,
        portrait: { eye: [2.8, 10.5, 6.1], aim: [0, 1.08, 0.64], lens: 2.41, width: 3.36 } },
      { name: 'skim', eye: [-4.3, 2.16, 5.36], aim: [0, 1.12, 0], lens: 2.01, width: 2.75, aperture: 0.014,
        portrait: { eye: [-2.84, 2.89, 6.6], aim: [0, 1.08, 1.25], lens: 2.25, width: 2.13, arc: 0.14 } },
      { name: 'plan', eye: [0, 13.5, 0.21], aim: [0, 1.1, 0], lens: 2.4, width: 4.1, arc: 0.51, exposure: 1.83 },
      { name: 'macro', eye: [1.32, 2.48, 2.62], aim: [0, 1, 0], lens: 2.4, width: 1.31, aperture: 0.022 },
      { name: 'slope', eye: [-6.5, 5.4, 4.2], aim: [0, 1.1, 0], lens: 2.18, width: 3.6 },
    ],
    parts: [part], pose: POSE, shade: SHADE,
    reflection: 0, haze: 0.15, bloom: 0.19, exposure: 1.18,
    animate(s, lights, figure) {
      const ease = 1 - Math.exp(-2.6 * s.step);
      split = mix(split, figure === 'interference' ? 1 : 0, ease);
      rake = mix(rake, figure === 'spectrum' ? 1 : 0, ease);
      sweep += s.step * (1.36 + 0.67 * s.bass);
      if (s.strike > 0) {
        const x = s.count % 4 ? 2.48 * Math.sin(s.count * 2.4) + s.pan * 1.3 : 0;
        wave.strike(x, 1.63 * Math.sin(s.count * 1.8), 18 * s.strike, 0.77);
      }
      if (s.snap > 0) {
        wave.strike(-3.65, -1.6, 12 * s.snap, 0.58);
        wave.strike(3.65, 1.6, 12 * s.snap, 0.58);
      }
      if (s.tick) flash = Math.random();
      if (s.dropped) wave.strike(0, 0, 28, 1.52);
      wave.step(s.step);
      const blast = 7.8 * (1 - Math.exp(-1.5 * s.dropAge)), quiet = 1 - 0.72 * Math.exp(-s.dropAge * 1.75);

      for (let k = 0; k < COUNT; k++) {
        const x = wave.x[k], z = wave.z[k], r = wave.r[k], a = wave.angle[k];
        const radius = r + 0.13 * Math.sin(a * 3 + s.phase) + 0.14 * Math.sin(x * 1.13 + z);
        const band = spec[k] = s.at(mix(Math.abs(a / Math.PI), Math.min(1, Math.abs(x) / 7), rake));
        const ripples = Math.cos(2.94 * radius - sweep * 1.9 - 0.45 * band);
        const lattice = Math.sin(2.3 * x + sweep) * Math.sin(2.1 * z - 1.23 * sweep);
        const ridges = Math.cos(2.27 * z + 1.18 * sweep + x * 0.32 - 2.7 * band);
        const shape = mix(mix(ripples, lattice, split), ridges, rake);
        const front = Math.exp(-(((r - blast) * 2.1) ** 2)) * (1 - smooth((s.dropAge - 0.7) / 1.2));
        const rise = wave.h[k] * 0.8 + front * 1.16;
        const crest = Math.pow(0.5 + 0.5 * shape, 5) * (0.32 + 0.56 * band);
        const small = (ids[k] - 0.5) * (0.075 + 0.12 * s.high);
        top[k] = clamp(BASE + quiet * ((0.16 + 0.18 * band) * shape + 0.31 * crest + small)
          + rise + rake * band * 0.65, 0.13, 3.3);
        glow[k] = Math.max(0, quiet * crest + 1.2 * rise + 0.13 * Math.abs(wave.v[k]) + front * 1.6);
      }
      // The local gradient rocks each lid, and the tallest nearby piston shades its neighbour.
      // Keep the optical slope small enough that the vertical sides never invert.
      const lx = Math.cos(s.phase * 0.39), lz = Math.sin(s.phase * 0.39);
      // The cameras look from +Z. Feed the depth buffer front to back so a hidden
      // piston wall costs no fragment lighting, particularly in the low shots.
      for (let j = ROWS - 1; j >= 0; j--) {
        const d = (j & 1) ? 1 : -1;
        for (let i = COLS - 1, k = j * COLS + i; i >= 0; i--, k--) {
          const x = wave.x[k], z = wave.z[k], h = top[k];
          const side = i === 0 || j === 0 || i === COLS - 1 || j === ROWS - 1;
          const dx = side ? 0 : clamp((top[k + 1] - top[k - 1]) * 0.44, -0.45, 0.45);
          const dz = side ? 0 : clamp((top[k + COLS] + top[k + COLS + d] - top[k - COLS] - top[k - COLS + d]) * 0.25, -0.45, 0.45);
          const high = side ? h : Math.max(top[k - 1], top[k + 1], top[k - COLS], top[k + COLS], top[k - COLS + d], top[k + COLS + d]);
          const hue = 0.5 + 0.53 * Math.sin((x * lx + z * lz) * 0.58 + 0.33 * s.phase - 0.16 * wave.r[k]);
          const glitter = Math.abs(ids[k] - flash) < 0.015 ? s.hat : 0;
          const e = glow[k] * (0.53 + 0.74 * ids[k]);
          part.add(x, h, z, hue, dx, dz, e, ids[k], high, spec[k], glitter);
          if (e > 0.28 && ids[k] > 0.59 && wave.r[k] < 5.6) {
            const lift = 0.12 + Math.min(2.21, 0.74 * e + 0.43 * s.high + 0.62 * s.pulse);
            lights.ray([x, h, z], [x - dx, h + lift, z - dz], 0.195, hue, e * (0.092 + 0.076 * s.pulse), 0.44, 0);
          }
        }
      }
    },
  };
});
