/**
 * Pendulum Wave. A row of bifilar pendulums, each swinging in its own plane. The lamps are
 * captive between two chrome hemispheres. Look into one bob to see the next two go past.
 * A drum sends an impulse down the line. The light in each bob pans and tilts on its own
 * gimbal. On the drop all the bobs pass through centre and refocus their beams together.
 */
import type { P2, V3 } from '../lib/mesh';
import { Part, kinetic, kineticOptions } from '../lib/kinetic/stage';
import { clamp, mix, smooth, Springs, TAU } from '../lib/kinetic/score';

const COUNT = 25, HALF = (COUNT - 1) / 2;
const R = 0.235, PITCH = 0.548, PIVOT = 6.7, LENGTH = 5.78;

function pendulums() {
  const part = new Part(COUNT);
  const ball = part.mesh;
  const hemisphere = (sign: number) => {
    const profile: P2[] = [];
    for (let i = 0; i <= 16; i++) {
      const t = 0.084 + (Math.PI / 2 - 0.084) * i / 16;
      profile.push([R * Math.cos(t), sign * R * Math.sin(t)]);
    }
    if (sign < 0) profile.reverse();
    ball.lathe([0, 0, 0], profile, 44, 0);
  };
  hemisphere(-1);
  hemisphere(1);
  ball.lathe([0, 0, 0], [[0.234, -0.02], [0.228, -0.016], [0.228, 0.016], [0.234, 0.02]], 44, 1);
  ball.lathe([0, 0, 0], [[0.051, 0.222], [0.051, 0.245], [0.034, 0.253], [0.032, 0.271], [0, 0.272]], 16, 2);
  return part;
}

const POSE = /* glsl */ `
void pose() {
  // A is the bob, B and C are its neighbours. The equator stays perpendicular to the wires.
  float co = sqrt(max(1.0 - B.w * B.w, 0.0));
  mat2 m = mat2(co, -B.w, B.w, co);
  world.yz = m * local.yz;
  normal.yz = m * normal.yz;
  world += A.xyz;
}
`;

const SHADE = /* glsl */ `
// Intersect the reflected ray with the neighbouring pendulum. The bobs move independently
// so both the position and the angle of the image in the silver change throughout a swing.
vec3 neighbour(vec3 col, vec3 r, vec3 centre) {
  vec3 d = centre - world;
  float t = dot(d, r);
  float h = ${R * R} - dot(d, d) + t * t;
  if (t <= 0.0 || h <= 0.0) return col;
  vec3 normal = (r * (t - sqrt(h)) - d) / ${R};
  float s = centre.z / ${LENGTH};
  float y = dot(normal.yz, vec2(sqrt(max(0.0, 1.0 - s*s)), -s));
  return 0.72 * studio(reflect(r, normal), 0.045) + light(A.w) * (0.03 + 2.7 * bell(y * 10.0));
}
vec3 shade(vec3 n, vec3 v) {
  vec3 led = light(A.w);
  vec3 r = reflect(-v, n);
  // The travelling warm and cold softboxes are reflected from the actual position
  // of this bob. Their reflections separate and come back together as the row swings.
  float key = softbox(r, u.key, vec2(0.52,0.115), 0.37 + 0.32 * sin(u.fx.w), 0.015);
  float fill = softbox(r, u.fill, vec2(0.37,0.063), -0.75, 0.009);
  vec3 c = metal(n, v, 0.016) * 0.24;
  float lat = abs(local.y);
  float f = 1.0 - sat(dot(n, v));
  if (mat > 1.5) return c * 0.5 + led * 0.12 + vec3(1.0,0.81,0.65) * key;
  if (mat > 0.5) {
    float groove = 0.7 + 0.3 * cos(atan(local.x, local.z) * 84.0);
    vec3 incoming = normalize(u.key.xyz - A.xyz);
    float arc = pow(max(0.0, dot(n, normalize(vec3(incoming.x, 0.0, incoming.z)))), 9.0);
    return c + C.w * mix(led, vec3(1), 0.12 * bell(lat * 148.0) + 0.29 * arc) * (1.4 + (3.4 + 8.0 * arc) * groove);
  }
  float seam = abs(lat - 0.026);
  c += led * C.w * (0.25 * bell(seam * 40.0) + 0.25 * bell(seam * 165.0));
  c += 0.32 * led * strip(r.y + 0.48, 0.05, 0.015);
  // The end bobs only have one neighbour to reflect.
  int i = int(round(A.x / ${PITCH})) + ${HALF};
  if (i > 0) c = neighbour(c, r, B.xyz);
  if (i < ${COUNT - 1}) c = neighbour(c, r, C.xyz);
  c += mix(light(0.0),vec3(1.0),0.84) * key * 7.2 + mix(light(1.0),vec3(1.0),0.71) * fill * 6.7;
  c += mix(led, vec3(1.0), 0.82) * 0.34 * strip(r.z + 0.56, 0.015, 0.016);
  // Two floor hit points share one uniform. Rebuild the beam and its exit pupil
  // from that point, then intersect the chrome's reflection with the same ellipse.
  vec4 pair = u.bank[i / 2];
  vec2 foot = ((i & 1) == 0) ? pair.xy : pair.zw;
  vec2 delta = foot - A.xz;
  vec3 axis = normalize(vec3(delta.x,-A.y,delta.y));
  vec2 along = normalize(delta + vec2(0.0001,0.0));
  float aperture = max(0.0,1.0 - dot(n,axis));
  float glass = 1.0 - smoothstep(0.045,0.066,aperture);
  float iris = bell((aperture - 0.08) * 100.0);
  float len = world.y / max(0.0001,-r.y);
  vec2 hit = world.xz + len * r.xz - foot;
  float distance = length(vec2(dot(hit,along) * (-axis.y),dot(hit,vec2(-along.y,along.x))));
  float pool = r.y < 0.0 ? bell((distance - 0.24) * 14.0) + 0.29 * bell(3.1 * distance) : 0.0;
  c += led * (C.w * (0.034 + 0.18 * sq(max(-r.y,0.0)) + 2.45 * pool + 2.7 * iris) + 0.27 * sq(f));
  c += mix(led,vec3(1.0),0.48) * 6.3 * glass * C.w;
  c *= 1.0 - 0.78 * bell((lat - 0.035) * 390.0);
  return c * (0.65 + 0.38 * led);
}
`;

const FIGURES = ['wave', 'braid', 'echo'];
export const options = kineticOptions(FIGURES);

export default kinetic('pendulumwave', () => {
  const bobs = pendulums();
  const pos = Array.from({ length: COUNT }, (): V3 => [0, 0, 0]);
  const shafts = new Springs(COUNT);
  const hits: { age: number; power: number; from: number }[] = [];
  const rippleAt = new Float32Array(COUNT);
  let phase = 0, fold = 0, alternate = 0, first = true, sweep = -0.85, pan = 1.7;
  return {
    look: 'dusk',
    figures: FIGURES,
    shots: [
      { name: 'stage', eye: [7.6, 5.6, 11.6], aim: [0.9, 1.31, 0], lens: 2.58, width: 5.55, arc: 0.13,
        portrait: { eye: [10.6, 13.2, 0.42], aim: [1.32, 1.31, 0], lens: 2.36, width: 4.5, arc: 0.055 } },
      { name: 'end', eye: [-11.3, 3.35, 0.8], aim: [-3.4, 1.23, 0], lens: 2.47, width: 2.8, aperture: 0.008, arc: 0.09,
        portrait: { eye: [-12.14, 3.98, 0.5], aim: [-3.1, 1.17, 0], lens: 2.47, width: 4.93, arc: 0.05 } },
      { name: 'macro', eye: [2.4, 1.67, 4.9], aim: [0, 1.32, 0], lens: 3.16, width: 1.5, aperture: 0.012, focus: pos[HALF] },
      { name: 'plan', eye: [-1.95, 13.65, 4.35], aim: [0, 1, 0], lens: 2.65, width: 5.25,
        portrait: { eye: [-2.4, 14.6, 0.32], aim: [-0.46, 1, 0], lens: 1.71, width: 3.92, arc: 0.08 } },
      { name: 'low', eye: [-6.4, 0.68, 9.5], aim: [-1.25, 1.24, 0], lens: 2.63, width: 4.3,
        portrait: { eye: [-8.45, 0.58, 5.25], aim: [-2.25, 1.56, 0], lens: 2.43, width: 2.37, arc: 0.055 } },
    ],
    parts: [bobs], pose: POSE, shade: SHADE,
    beamCount: COUNT * 3, // key, fill and the gimbal inside each bob
    animate(s, lights, figure) {
      phase += s.step * (1.1 + 0.68 * s.bass + 0.35 * s.mid);
      const shift = 1 - Math.exp(-1.6 * s.step);
      fold = mix(fold, figure === 'echo' ? 1 : 0, shift);
      alternate = mix(alternate, figure === 'braid' ? 1 : 0, shift);
      if (s.strike > 0) hits.push({ age: 0, power: s.strike, from: s.count % 3 === 0 ? HALF : s.count % 2 ? 0 : COUNT - 1 });
      for (const h of hits) h.age += s.step;
      while (hits.length > 10 || hits[0]?.age > 1.4) hits.shift();
      const together = smooth(s.dropAge / 0.37) * (1 - smooth((s.dropAge - 0.79) / 0.48));
      const release = Math.exp(-(((s.dropAge - 0.97) / 0.33) ** 2));
      sweep += s.step * (0.87 + 0.68 * s.bass + 0.49 * s.mid + 1.44 * s.snare + 1.2 * release);
      pan += s.step * (0.72 + 0.43 * s.level + 0.68 * s.kick);
      const key: V3 = [8.6 * Math.sin(pan), 5.9 + 1.33 * Math.cos(sweep), 4.7 * Math.cos(pan) - 2.48];
      const fill: V3 = [7.6 * Math.sin(2.82 - 1.21 * pan), 4.9 + 1.58 * Math.cos(pan), 4.05 * Math.sin(sweep) + 0.74];
      lights.key.set([...key,1 + 0.42 * s.pulse]);
      lights.fill.set([...fill,0.83 + 0.68 * s.hat]);

      // The cables have fixed length. Only the angle is sprung, so even the quickest drop
      // follows the circular arc. Sense the kick moving through the suspension from either end.
      for (let i = 0; i < COUNT; i++) {
        const d = (i - HALF) / HALF;
        const stagger = mix(d, Math.abs(d) * 1.5, fold) * (1.18 + 0.44 * Math.sin(s.phase * 0.45)) * Math.PI;
        const travel = phase - stagger + (i % 2) * Math.PI * alternate;
        const drive = (0.32 + s.bass * 0.12 + 0.065 * s.at(Math.abs(d)) + 0.13 * release) * Math.sin(travel);
        let ripple = 0;
        for (const hit of hits) {
          const u = hit.age * 29 - Math.abs(i - hit.from);
          ripple += Math.exp(-u * u / 4) * hit.power;
        }
        rippleAt[i] = ripple;
        const target = (drive + 0.105 * ripple * Math.cos(travel)) * (1 - together);
        if (first) shafts.value[i] = target;
        const angle = clamp(shafts.move(i, target, s.step, 13, 0.72), -0.64, 0.64);
        const p = pos[i];
        p[0] = (i - HALF) * PITCH;
        p[1] = PIVOT - LENGTH * Math.cos(angle);
        p[2] = LENGTH * Math.sin(angle);
      }
      first = false;
      for (let i = 0; i < COUNT; i++) {
        const p = pos[i], l = pos[i - 1] ?? p, r = pos[i + 1] ?? p;
        const d = (i - HALF) / HALF;
        const follow = Math.sin(pan + 1.61 * d);
        const t = clamp(0.5 + 0.56 * d + 0.41 * follow + 0.18 * s.pan);
        const band = s.at(Math.abs(d)), tilt = p[2] / LENGTH;
        const glint = Math.exp(-((p[2] * 2.2) ** 2)) + (i % 4 === s.count % 4 ? s.hat : 0);
        const keyPatch = Math.exp(-(((d - 0.92 * Math.sin(pan)) * 4.3) ** 2));
        const bluePatch = Math.exp(-(((d + 0.94 * Math.sin(1.17 * pan + 0.68)) * 4.7) ** 2));
        const ripple = rippleAt[i];
        const level = 0.25 + 0.31 * band + 0.38 * glint + 0.39 * s.snare * (i % 2) + 0.87 * release
          + 0.64 * ripple + 0.35 * (keyPatch + bluePatch);
        bobs.add(...p, t, ...l, tilt, ...r, level);
        // The real wires stay attached to the pivots. A pair of moving softboxes
        // brushes narrow groups of lamps, lighting the dust above just those bobs.
        for (const side of [-1, 1]) {
          lights.ray([p[0] + side * 0.012, p[1] + 0.247 * (PIVOT - p[1]) / LENGTH, p[2] - 0.247 * tilt],
            [p[0] + side * 0.21, PIVOT, 0], 0.011, t, 0.47 + 1.13 * (keyPatch + bluePatch) + 0.31 * glint, 0.008, 0.04);
        }
        if (keyPatch > 0.013) lights.beam(key, p, 0.085, 0.31, 0.03, keyPatch * 0.012, keyPatch * 0.092);
        if (bluePatch > 0.013) lights.beam(fill, p, 0.064, 0.29, 0.98, bluePatch * 0.012, bluePatch * 0.078);

        // A wave of pan and tilt runs down the row independently of the pendulum phase.
        // The two sweeps fold through one another before the drop releases them in a fan.
        const aim = sweep + d * (2.76 + 0.91 * Math.sin(pan * 0.64)) + 0.16 * ripple;
        const weave = Math.cos(sweep * 0.78 - d * 1.67 + 0.42 * s.pan);
        const dx = mix(1.19 * Math.sin(aim) + 0.38 * weave + 0.22 * s.pan, -1.34 * d, together) + 0.86 * release * d;
        const dz = mix(0.94 * Math.cos(aim + 0.44 * weave) + 0.41 * tilt + 0.24 * follow, 0.12, together)
          + 0.47 * release * (i % 2 ? 1 : -1);
        const foot: V3 = [p[0] + dx * p[1],0,p[2] + dz * p[1]];
        lights.bank[i*2] = foot[0];
        lights.bank[i*2 + 1] = foot[2];
        const stretch = Math.hypot(1,dx,dz), a = Math.atan2(dz,dx);
        const radius = (0.266 + 0.074 * p[1] * stretch) * (1 + 0.09 * s.kick + 0.12 * release);
        const power = level * (1.31 + 0.4 * ripple) / Math.pow(stretch, 1.23);
        lights.beam(p, foot, 0.107, radius, t, level * 0.48, 0.105 * power);
        lights.spot(foot[0],foot[2],radius * stretch,radius,a,t,1.12 * power,0.57);
        lights.spot(foot[0],foot[2],1.93 * radius * stretch,1.93 * radius,a,t,0.19 * power);
        for (let j = 0; j < 9; j++) {
          // Keep the small lens flares continuous when a beam crosses straight down.
          const b = j * TAU / 9 + s.phase * 0.71 - a;
          const x = Math.cos(b) * radius * stretch * 0.63, z = Math.sin(b) * radius * 0.63;
          lights.spot(foot[0] + Math.cos(a) * x - Math.sin(a) * z, foot[2] + Math.sin(a) * x + Math.cos(a) * z,
            0.19, 0.022, a + b + 0.21, t, power * (0.12 + s.high * 0.36));
        }
      }
    },
  };
});
