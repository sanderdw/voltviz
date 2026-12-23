/**
 * Eclipse Rings. Five motorised hoops around a black mirror. Each hoop carries a different
 * register of the spectrum. The sphere reflects the hoops in their actual planes. On a drop
 * the planes coincide for an eclipse, then fly apart. Two lamps travel on different orbits.
 * Their projected positions on each ring drive the running lights and their reflected images.
 */
import type { V3 } from '../lib/mesh';
import { Part, kinetic, kineticOptions } from '../lib/kinetic/stage';
import { clamp, mix, smooth, Springs, TAU } from '../lib/kinetic/score';

const RINGS = 5, LINKS = 112;
const CENTRE = 3.42, CORE = 1.17;

function hoops() {
  const part = new Part(RINGS * LINKS);
  const m = part.mesh;
  // A machined saddle with glass set into either cheek, a bright inside track and a
  // narrower engraving around the outside. The gaps let light escape between links.
  m.box([0, 0, 0], [0.956, 0.118, 0.111], 0.012, 0);
  for (const sign of [-1, 1]) m.box([0, sign * 0.061, 0], [0.88, 0.006, 0.032], 0, 1);
  m.box([0, 0, -0.058], [0.894, 0.072, 0.006], 0, 1);
  m.box([0, 0, 0.057], [0.81, 0.016, 0.004], 0, 2);
  return part;
}

const POSE = /* glsl */ `
void pose() {
  if (mat > 2.5) {
    world = local * A.w + A.xyz;
    return;
  }
  mat3 basis = mat3(C.xyz, cross(B.xyz, C.xyz), B.xyz);
  world = basis * vec3(local.x * C.w, local.yz) + A.xyz;
  normal = basis * normal;
}
`;

const SHADE = /* glsl */ `
vec3 globe(vec3 n, vec3 v) {
  vec3 r = reflect(-v, n);
  vec3 p = world - A.xyz;
  float nv = sat(dot(n, v));
  float rim = sq(1.0 - nv);
  vec3 k = normalize(u.key.xyz - A.xyz), f = normalize(u.fill.xyz - A.xyz);
  float facing = dot(n, k), away = dot(n, f);
  vec3 sun = mix(light(0.94), vec3(1.0,0.82,0.5), 0.26);
  vec3 ember = light(0.07);
  vec3 c = mix(ember,sun,sat(facing * 1.6)) * (0.004 + 0.022 * rim);
  // A ring cut by an oblique ray appears thinner. Widen it by a pixel in the reflection.
  float px = 2.0 / (u.rres.y * u.cam.w * gl_FragCoord.w);
  for (int i = 0; i < ${RINGS}; i++) {
    vec4 hoop = u.bank[i], axis = u.bank[i + ${RINGS}];
    float den = dot(hoop.xyz, r);
    float d = -dot(hoop.xyz, p) / (den + 0.00001);
    if (d > 0.0 && d < 5.2) {
      vec3 hit = p + r * d;
      float radius = length(hit);
      vec3 h = hit / max(radius, 0.01);
      vec4 second = u.bank[i + ${2 * RINGS}];
      vec2 gain = u.bank[i + ${3 * RINGS}].xy;
      float primary = gain.x * exp(14.0 * (min(dot(h,axis.xyz),1.0)-1.0));
      float counter = gain.y * exp(21.0 * (min(dot(h,second.yzw),1.0)-1.0));
      float dist = (radius - hoop.w) * (0.16 + 0.84 * abs(den));
      float blur = 0.018 + px * (0.81 + d * 1.7);
      float band = strip(dist, 0.041, blur) + 0.08 * strip(dist, 0.16, blur);
      vec3 hot = 0.32 * light(axis.w) + 3.5 * primary * sun * u.key.w + 1.9 * counter * ember * u.fill.w;
      c += hot * second.x * band * (0.24 + 0.62 * rim);
    }
  }
  // The key moves behind the mirror. At grazing incidence only a crescent of the
  // outer lip catches it. Project onto the view plane to keep the cusp on the lit side.
  vec3 projected = k - v * dot(v, k);
  float alignment = dot(n, projected) / max(length(projected), 0.08);
  float crescent = sq(sat(0.5 + 0.5 * alignment));
  float cusp = exp(19.0 * (min(1.0, alignment) - 1.0));
  float opposite = sq(sat(0.16 + 0.86 * away));
  float penumbra = rim * rim + 2.7 * bell(7.5 * nv);
  c += (sun * u.key.w * (1.43 * crescent + 5.3 * cusp) + ember * (0.19 + 1.35 * opposite * u.fill.w))
    * penumbra * (0.72 + 0.93 * u.stage.x);
  c += sun * (0.15 * crescent * rim + 0.14 * cusp * rim + 0.027 * sq(sat(facing)));
  c += sun * softbox(r, u.key, vec2(0.23,0.045), 0.32, 0.018) * (1.12 + 2.05 * rim);
  c += ember * softbox(r, u.fill, vec2(0.4,0.023), -0.5, 0.02) * 0.97;
  return c;
}

vec3 shade(vec3 n, vec3 v) {
  if (mat > 2.5) return globe(n, v);
  vec3 led = light(A.w);
  float power = B.w;
  vec3 r = reflect(-v,n);
  float spark = softbox(r,u.key,vec2(0.54,0.075),0.17,0.022);
  float edge = softbox(r,u.fill,vec2(0.21,0.19),-0.64,0.03);
  vec3 gloss = 0.39 * metal(n, v, 0.018) + 3.9 * vec3(1.0,0.92,0.73) * spark + 2.95 * light(0.18) * edge;
  if (mat > 0.5) {
    float groove = 0.78 + 0.22 * cos(local.x * 31.4);
    vec3 core = mix(led, vec3(1), 0.068 * sat(power));
    return gloss * 0.52 + core * power * groove * (mat < 1.5 ? 4.9 : 2.4);
  }
  float inner = sat(0.5 - local.z * 9.0);
  float seam = bell((abs(local.x) - 0.42) * 55.0);
  float brush = texture(noiseT, vec2(local.x * 0.07, local.y * 4.0 + local.z * 3.2)).g;
  return gloss * (0.28 + 0.55 * led) * (0.61 + 0.52 * brush)
    + led * (0.012 + power * (0.038 + 0.13 * inner + 0.06 * seam));
}
`;

const FIGURES = ['orbit', 'fan', 'saturn'];
export const options = kineticOptions(FIGURES);

export default kinetic('eclipserings', () => {
  const ring = hoops(), globe = new Part(1);
  globe.mesh.sphere([0, 0, 0], 1, 84, 3);
  const tilt = new Springs(RINGS), spin = new Float64Array(RINGS);
  let first = true, stack = 0, fan = 0, roll = 0, orbit = 2.05, sweep = -0.28;
  return {
    look: 'gold',
    figures: FIGURES,
    shots: [
      { name: 'stage', eye: [1.82, 4.65, 12.26], aim: [0, 3.05, 0], lens: 2.87, width: 3.72, arc: 0.21 },
      { name: 'rim', eye: [-4.6, 2.42, 4.21], aim: [0, 3.47, 0], lens: 3.23, width: 1.77, aperture: 0.016 },
      { name: 'low', eye: [4.1, 0.52, 9.56], aim: [0, 2.79, 0], lens: 2.45, width: 3.61 },
      { name: 'plan', eye: [-0.62, 12.3, 0.5], aim: [0, 3.39, 0], lens: 2.35, width: 3.6, arc: 0.51 },
      { name: 'halo', eye: [-3.78, 6.9, 8.2], aim: [0, 3.08, 0], lens: 2.32, width: 3.63 },
    ],
    parts: [globe, ring], pose: POSE, shade: SHADE,
    beamCount: RINGS * LINKS, // two lamps for every other facet
    reflection: 0.79, haze: 0.8, bloom: 0.17,
    animate(s, lights, figure) {
      const ease = 1 - Math.exp(-1.9 * s.step);
      stack = mix(stack, figure === 'saturn' ? 1 : 0, ease);
      fan = mix(fan, figure === 'fan' ? 1 : 0, ease);
      roll += s.step * (0.25 + 0.37 * s.mid + 0.91 * s.snare);
      const flatten = smooth(s.dropAge / 0.43) * (1 - smooth((s.dropAge - 0.96) / 0.4));
      const flare = Math.exp(-(((s.dropAge - 1.27) / 0.29) ** 2));
      const radius = CORE + 0.041 * s.bass + 0.09 * s.kick + 0.075 * flare;
      orbit += s.step * (0.58 + 0.76 * s.level + 0.42 * s.mid + 1.28 * s.kick + 1.73 * flare);
      sweep += s.step * (0.54 + 0.68 * s.bass + 1.53 * s.snare + 0.31 * s.high);
      // The lemon key rises above the far side and crosses in front of the five
      // meridians. A lower, slower copper lamp travels in the opposite direction.
      const a1 = orbit + 0.24 * Math.sin(sweep) + 0.26 * s.pan, a2 = 4.99 - sweep * 1.11;
      const kx = 5.37 * Math.cos(a1), ky = 3.83 * Math.sin(a1) + 0.7;
      const kz = -2.72 + 3.19 * Math.sin(sweep * 0.77 + 0.85);
      const fx = 4.85 * Math.cos(a2), fy = 2.95 * Math.sin(a2 + 0.31), fz = 3.84 * Math.sin(a2);
      const key = 0.95 + 0.74 * s.pulse + 1.28 * flare;
      const fill = 0.55 + 0.68 * s.snare + 0.33 * s.high;
      lights.key.set([kx, CENTRE + ky, kz, key]);
      lights.fill.set([fx, CENTRE + fy, fz, fill]);
      const bearing = 1.31 * sweep + 0.44 * Math.sin(orbit * 1.37) + 0.23 * s.pan;
      globe.add(0, CENTRE, 0, radius);
      for (let k = 0; k < RINGS; k++) {
        const d = k / (RINGS - 1), sign = k % 2 ? -1 : 1;
        const band = s.at(d * 0.83 + 0.042);
        spin[k] += sign * s.step * (0.31 + 0.58 * band + 1.55 * s.pulse + 0.64 * s.snare);
        const az = mix(0.82 * Math.sin(roll * 0.58 + k * 1.93) + 0.15, 0.22, stack + fan) * (1 - flatten);
        const base = 1.12 + 0.76 * Math.sin(0.81 * roll + k * 1.28) + 0.19 * band;
        const spread = mix(base, 0.16 + d * 2.83, fan);
        const want = mix(mix(spread, d * 0.37 + 0.18 * Math.sin(roll), stack), Math.PI / 2, flatten);
        if (first) tilt.value[k] = want;
        tilt.velocity[k] += (1.29 * s.strike + 0.79 * s.snap) * sign;
        const a = tilt.move(k, want, s.step, 7.8 + k * 0.7, 0.62);
        const ca = Math.cos(az), sa = Math.sin(az), co = Math.cos(a), si = Math.sin(a);
        const r = 1.56 + k * 0.377 + 0.08 * band + 0.074 * s.pulse + 0.073 * flare;
        const color = clamp(d + 0.18 * Math.sin(roll + k));
        const energy = 0.29 + 0.55 * band + 0.32 * s.kick + 0.52 * flare;
        // The same basis drives the moving mesh, the light shafts and the reflection.
        // As a lamp crosses the normal there is no preferred direction along the hoop.
        // Fade that lobe through the pole so a half-turn cannot snap across the glass.
        const project = (x: number, y: number, z: number) => {
          const u = x * ca - z * sa, v = x * sa * co + y * si + z * ca * co;
          return [Math.atan2(v, u), smooth(3.9 * Math.hypot(u, v) / Math.hypot(x, y, z))];
        };
        const [sun, gain] = project(kx, ky, kz);
        const [ember, bounce] = project(fx, fy, fz);
        const cs = Math.cos(sun), sn = Math.sin(sun), cm = Math.cos(ember), sm = Math.sin(ember);
        lights.bank.set([sa * si, -co, ca * si, r], 4 * k);
        lights.bank.set([ca * cs + sa * co * sn, si * sn, -sa * cs + ca * co * sn, color], 4 * (RINGS + k));
        lights.bank.set([energy, ca * cm + sa * co * sm, si * sm, -sa * cm + ca * co * sm], 4 * (2 * RINGS + k));
        lights.bank.set([gain, bounce], 4 * (3 * RINGS + k));
        for (let i = 0; i < LINKS; i++) {
          const t = TAU * i / LINKS, angle = t + spin[k];
          const c = Math.cos(angle), b = Math.sin(angle);
          const x = ca * c + sa * co * b, y = si * b, z = -sa * c + ca * co * b;
          const tx = -ca * b + sa * co * c, ty = si * c, tz = sa * b + ca * co * c;
          const moving = gain * Math.exp((c * cs + b * sn - 1) * 14), counter = bounce * Math.exp((c * cm + b * sm - 1) * 21);
          const accent = i % 14 === 0 ? 0.25 + 1.87 * s.hat : 0;
          const tone = s.at((k + 0.5 + 0.5 * Math.sin(t)) / RINGS);
          const lit = energy * (0.068 + 0.31 * tone + key * (2.26 * moving + 1.84 * moving ** 6)
            + fill * 2.45 * counter + accent + 0.17 * flatten);
          const colorHere = mix(mix(clamp(color + 0.17 * Math.cos(angle + s.phase * 0.7)), 0.04, 0.89 * counter), 0.95, 0.87 * moving);
          const p: V3 = [x * r, CENTRE + y * r, z * r];
          ring.add(...p, colorHere, x, y, z, lit, tx, ty, tz, TAU * r / LINKS);
          if (lit > 0.12 && i % 2 === 0) {
            lights.ray([x * radius, CENTRE + y * radius, z * radius], p, 0.044, colorHere,
              0.009 * lit, 0.061, 0.065 * lit);
          }
          if (y < 0.1) {
            lights.spot(p[0], p[2], 0.73, 0.28, Math.atan2(z,x), colorHere, 0.038 * lit / (0.2 + p[1]));
          }
          if (i % 2 === 0) {
            // Tilted facets send each fan out across the glass. The floor ellipse
            // lengthens with the angle of incidence and the beam ends at its centre.
            for (let bank = 0; bank < 2; bank++) {
              const strength = energy * (bank ? counter * counter * fill : moving * moving * key);
              if (strength < 0.002) continue;
              const offset = bank ? b * cm - c * sm : b * cs - c * sn;
              const h = (bank ? 3.48 - 0.81 * bearing : bearing) + 0.32 * (k - 2) + offset * (1.31 + 1.7 * flare);
              const tilt = 0.55 + 0.67 * (0.5 + 0.5 * Math.sin(sweep + 1.57 * k + bank * Math.PI)) + 0.54 * flare;
              const reach = p[1] * tilt, reachX = reach * Math.cos(h), reachZ = reach * Math.sin(h);
              const foot: V3 = [p[0] + reachX, 0, p[2] + reachZ];
              const width = 0.08 + 0.042 * p[1], length = width * Math.hypot(1,tilt);
              const tint = bank ? 0.08 : 0.92;
              const e = strength * (0.74 + 0.26 * Math.cos(2.07 * k + sweep * 1.8)) / (1 + p[1] * 0.12);
              lights.beam(p, foot, 0.035, width, tint, e * 0.265, e * 0.044);
              lights.spot(foot[0],foot[2],length * 2.2,width * 1.35,h,tint,1.14 * e);
              lights.spot(foot[0],foot[2],length * 4.1,width * 2.7,h,tint,0.131 * e);
            }
          }
        }
      }
      first = false;
    },
  };
});
