/**
 * Arc Loom. Two rotating combs feed three ribbons of light across a dark stage. A live
 * waveform runs along the warp. Kicks ionise individual threads into branching arcs,
 * snares twist the waist and a drop draws all the threads through a single bright knot.
 */
import type { V3 } from '../lib/mesh';
import { Part, kinetic, kineticOptions } from '../lib/kinetic/stage';
import { clamp, mix, smooth, TAU } from '../lib/kinetic/score';

const THREADS = 96, STEPS = 80, GROUP = THREADS / 3;
const SPAN = 4.93, HEIGHT = 2.55, RADIUS = 1.48;

/** A small conductor in a slotted annular rail. The two halves of the rail are mirrored. */
function makeComb() {
  const part = new Part(THREADS * 2, true);
  const m = part.mesh;
  m.box([0, -0.22, 0], [0.092, 0.128, 0.23], 0.011, 0);
  m.box([0, -0.219, 0.119], [0.077, 0.027, 0.005], 0, 1);
  m.lathe([0, 0, 0], [[0.04, -0.16], [0.04, -0.118], [0.022, -0.101], [0.015, -0.023]], 10, 0);
  m.lathe([0, 0, 0], [[0.016, -0.023], [0.014, -0.008], [0, 0]], 10, 1);
  return part;
}

const POSE = /* glsl */ `
void pose() {
  mat3 basis = mat3(vec3(0.0, -B.y, B.x), vec3(A.w, 0.0, 0.0), vec3(0.0, B.x, B.y));
  world = basis * local + A.xyz;
  normal = basis * normal;
}
`;

const SHADE = /* glsl */ `
vec3 shade(vec3 n, vec3 v) {
  vec3 led = light(B.z);
  if (mat > 0.5) return led * B.w * (local.y < -0.1 ? 1.7 : 9.0);
  vec3 r = reflect(-v, n);
  vec3 steel = metal(n, v, 0.025);
  float near = sat(1.0 + 5.0 * local.y);
  float wires = strip(r.y, 0.13, 0.05) * max(0.0, r.x * A.w);
  return steel * (0.32 + led * 0.7) + led * B.w * (0.026 + 0.52 * near + 1.85 * wires);
}
`;

// One stable jagged path per conductor. Switching live wires on an attack keeps the fine
// branches coherent for their lifetime, including on slow displays.
function fray() {
  const noise = new Float32Array(THREADS * (STEPS + 1));
  for (let i = 0; i < noise.length; i++) noise[i] = Math.random() * 2 - 1;
  return noise;
}

const FIGURES = ['braid', 'fan', 'trace'];
export const options = kineticOptions(FIGURES);

export default kinetic('arcloom', () => {
  const comb = makeComb(), fuzz = fray();
  // All 96 threads pass through the same cross-sections. Sample the sound and the changing
  // shape of each section just once, before applying the individual wire's twist and jitter.
  const sections = Array.from({ length: STEPS + 1 }, (_, j) => {
    const u = j / STEPS, x = SPAN * (u * 2 - 1);
    return { u, x, mid: Math.sin(Math.PI * u), waist: Math.exp(-x * x * 0.5), bend: Math.sin(TAU * u),
      waveform: 0, spectrum: 0, fan: 0, flash: 0, tension: 0 };
  });
  let spool = 0, spread = 0, trace = 0, twist = 0;
  let accents = 0;
  const sparks: { p: V3; v: V3; life: number; t: number }[] = [];
  return {
    look: 'aurora',
    figures: FIGURES,
    shots: [
      { name: 'stage', eye: [3.4, 4.2, 11.6], aim: [0.26, 2.08, 0], lens: 2.94, width: 5.44,
        portrait: { eye: [6.8, 11.8, 0.58], aim: [0.98, 2.4, 0], lens: 1.78, width: 3.1, arc: 0.1 } },
      { name: 'comb', eye: [-6.7, 3.12, 4.35], aim: [-3.35, 2.59, 0], lens: 2.32, width: 1.96, aperture: 0.014,
        portrait: { eye: [-7.03, 4.3, 3.57], aim: [-4.39, 2.05, 0], lens: 1.93, width: 2.25, arc: 0.11 } },
      { name: 'low', eye: [-3.8, 0.84, 9.7], aim: [-0.38, 2.26, 0], lens: 2.32, width: 4.45 },
      { name: 'axis', eye: [8.85, 2.79, 0.72], aim: [0, 2.42, 0], lens: 1.93, width: 2.45, arc: 0.1,
        portrait: { eye: [9.06, 2.77, 0.25], aim: [0, 1.78, 0], lens: 1.74, width: 4.45, arc: 0.055 } },
      { name: 'macro', eye: [1.32, 3.5, 5.5], aim: [0, 2.51, 0], lens: 2.57, width: 1.96, arc: 0.26, aperture: 0.01 },
    ],
    rayCount: THREADS * STEPS + 2048,
    bloom: 0.14,
    parts: [comb], pose: POSE, shade: SHADE,
    animate(s, lights, figure) {
      // The left and right banks turn at different rates. The twist between them is bounded.
      spool += s.step * (0.25 + 0.45 * s.mid + 0.55 * s.pulse);
      twist += s.step * (0.25 + 0.43 * s.bass + 1.7 * s.snare);
      if (s.tick) accents++;
      const ease = 1 - Math.exp(-2.3 * s.step);
      spread = mix(spread, figure === 'fan' ? 1 : 0, ease);
      trace = mix(trace, figure === 'trace' ? 1 : 0, ease);
      const knot = smooth(s.dropAge / 0.3) * (1 - smooth((s.dropAge - 0.56) / 0.46));
      const release = Math.exp(-(((s.dropAge - 1.05) * 3.7) ** 2));
      const turns = TAU * (1.21 + 0.36 * Math.sin(twist) - 0.62 * spread + 0.21 * release);
      for (const section of sections) {
        const { u, waist } = section;
        section.waveform = s.at(u, s.wave);
        section.spectrum = s.at(Math.abs(u * 2 - 1));
        section.fan = Math.sin(u * TAU * 1.5 + s.phase * 0.7);
        section.flash = Math.exp(-(((u - 0.5) * 2 - s.pan * 0.36) ** 2) * 10);
        section.tension = 1 - knot * waist;
      }
      for (let i = 0; i < THREADS; i++) {
        const ribbon = Math.floor(i / GROUP), f = (i % GROUP + 0.5) / GROUP - 0.5;
        const theta = spool + (ribbon + 0.5) * TAU / 3;
        const color = clamp(0.5 + 0.53 * Math.sin(theta + s.phase * 0.24) + 0.32 * f);
        const band = s.at(Math.abs(2 * f));
        const arc = (i + s.count * 7) % 31 === 0 ? Math.max(s.kick, s.pulse) : 0;
        const bright = 0.21 + 0.34 * band + 0.29 * (0.5 + 0.5 * Math.sin(i * 35.1)) + 0.83 * arc;
        const glint = (i + accents * 5) % 11 === 0 ? 1.8 * s.hat : 0;
        let x0 = 0, y0 = 0, z0 = 0, last = 0;
        const width = 0.012 + 0.006 * band + 0.038 * arc;
        for (let j = 0; j <= STEPS; j++) {
          const { u, x, mid, bend, fan, waveform, spectrum, flash, tension } = sections[j];
          const alpha = theta + turns * u + f * (TAU / 3 - mid * (1.45 - spread * 1.38))
            + mid * (0.29 * fan + 0.53 * s.snare * (ribbon - 1));
          const r = (RADIUS + mid * (0.61 * (spectrum - 0.67) - 0.35 + 0.47 * f
            + s.kick * 0.45 + 0.56 * release - 0.36 * spread)) * tension;
          const jitter = fuzz[i * (STEPS + 1) + j] * (0.006 + arc * 0.29);
          const y = Math.max(0.08, HEIGHT + mix(r * Math.cos(alpha), f * 0.76 + 0.21 * (ribbon - 1), trace * mid)
            + mid * (tension * ((0.16 + 0.98 * trace) * waveform + 0.32 * fan + 0.5 * spread * bend) + jitter));
          const z = r * Math.sin(alpha) + mid * jitter * 0.63;
          const energy = bright * (0.44 + 0.7 * spectrum + flash * s.pulse + 0.55 * Math.cos(u * 15 - 3.1 * s.phase + f))
            + glint + arc * 8 + 0.065;
          const power = Math.max(0.05, energy) * (1 - 0.64 * knot * flash);
          if (j === 0 || j === STEPS) {
            comb.add(x, y, z, j === 0 ? 1 : -1, Math.cos(alpha), Math.sin(alpha), color, bright + glint);
            if (i % 3 === 0) lights.spot(x, z, 0.52, 0.27, 0, color, bright * 0.18);
          }
          if (j) lights.rays.add(x0, y0, z0, width, x, y, z, width, color, last, power);

          // Branches are fixed to the selected wire, so they decay without jumping on successive frames.
          if (arc > 0.09 && j % 13 === 4) {
            let from: V3 = [x, y, z];
            const sign = j % 2 ? 1 : -1;
            for (let k = 1; k <= 6; k++) {
              const height = y + sign * (0.077 * k + fuzz[(j + k) % STEPS] * 0.087);
              const to: V3 = [x + 0.097 * k, Math.max(height, 0), z + 0.062 * k];
              lights.ray(from, to, 0.021, color, arc * (7 - k) * 0.8, 0.014, arc * (6 - k) * 0.8);
              if (height <= 0) break;
              from = to;
            }
          }
          if (s.strike > 0.12 && arc && j % 9 === 4 && sparks.length < 190) {
            sparks.push({ p: [x, y, z], v: [3 * Math.random() - 1.5, 4 * Math.random() - 1, 2 * Math.random() - 1],
              life: 0.22 + Math.random() * 0.61, t: color });
          }
          if (j % 4 === 0 && i % 8 === 0) {
            const power = bright * (0.06 + 0.38 * s.pulse) / (0.5 + y * y);
            lights.spot(x, z, 1.04, 0.69, 0, color, power);
            lights.ray([x, y, z], [x, 0, z], 0.25, color, power * 0.32, 0.75, 0);
          }
          x0 = x; y0 = y; z0 = z; last = power;
        }
      }
      for (let i = sparks.length - 1; i >= 0; i--) {
        const spark = sparks[i], { p, v, t } = spark;
        spark.life -= s.step;
        if (spark.life <= 0 || p[1] <= 0) { sparks.splice(i, 1); continue; }
        v[1] -= 6.9 * s.step;
        for (let j = 0; j < 3; j++) p[j] += v[j] * s.step;
        if (p[1] > 0) lights.ray(p, [p[0] - 0.022 * v[0], p[1] - 0.022 * v[1], p[2] - 0.022 * v[2]],
          0.022, t, 6 * spark.life, 0.012, 0.1);
      }
    },
  };
});
