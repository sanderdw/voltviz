/**
 * Prism Bloom. Three crowns of frosted glass hinge open around luminous stamens.
 * A strike travels from the heart to each tip. Each moving facet throws its own fan of light
 * onto black glass. On a drop the bud closes, stores the light and unfolds from the outside in.
 */
import type { Frame, V3 } from '../lib/mesh';
import { Part, kinetic, kineticOptions } from '../lib/kinetic/stage';
import { clamp, mix, smooth, Springs, TAU } from '../lib/kinetic/score';

const crowns = [18, 14, 10];
const petals = crowns.reduce((a, b) => a + b);
const HEIGHT = 0.73;
const LENGTH = 3;

function makePetal() {
  const part = new Part(petals);
  // A folded ridge and a silver bevel on both edges. Each station of the sweep narrows and
  // twists towards the tip. Use the same centreline for the rays leaving the cut glass below.
  const path: Frame[] = [];
  for (let i = 0; i <= 30; i++) {
    const t = i / 30;
    const w = 0.006 + 0.68 * Math.pow(Math.sin(Math.PI * t), 0.74) * (0.32 + t);
    const y = 0.39 * t ** 3 - 0.21 * Math.sin(Math.PI * t);
    const tilt = Math.atan((1.17 * t * t - 0.21 * Math.PI * Math.cos(Math.PI * t)) / LENGTH);
    const twist = 0.49 * t - 0.17, ca = Math.cos(tilt), sa = Math.sin(tilt);
    const c = w * Math.cos(twist), s = w * Math.sin(twist);
    path.push({ p: [LENGTH * t, y, 0], out: [-sa * s, ca * s, c], up: [-sa * c, ca * c, -s] });
  }
  part.mesh.sweep(path, [
    [-1, 0.14], [-0.74, -0.07], [0, -0.23], [0.74, -0.07], [1, 0.14],
    [0.98, 0.20], [0.84, 0.14], [0.2, 0.016], [0, 0.085], [-0.2, 0.016],
    [-0.84, 0.14], [-0.98, 0.20], [-1, 0.14],
  ], 0);
  return part;
}

const POSE = /* glsl */ `
void pose() {
  if (mat > 0.5) {
    world = local * A.w + A.xyz;
    return;
  }
  // X runs up the petal, Y across the hinge, Z along the hinge pin.
  vec3 radial = vec3(B.x, 0.0, B.y), axis = vec3(-B.y, 0.0, B.x);
  vec3 up = vec3(0.0, 1.0, 0.0);
  mat3 m = mat3(radial * B.z + up * B.w, up * B.z - radial * B.w, axis);
  vec3 scale = vec3(A.z, A.z, A.w);
  world = m * (local * scale) + radial * A.x + up * A.y;
  normal = m * (normal / scale);
  // Recover the frame of the sweep at each vertex. The nearest point on the curved
  // centreline gives a continuous coordinate even where the glass twists near a tip.
  float t = sat(local.x / 3.0);
  for (int j=0; j<3; j++) {
    float y = 0.39 * t * t * t - 0.21 * sin(t * PI);
    float slope = (1.17 * t * t - 0.21 * PI * cos(PI * t)) / 3.0;
    t = sat(t + (local.x - 3.0 * t + slope * (local.y - y)) / (3.0 * (1.0 + slope*slope)));
  }
  float angle = 0.49 * t - 0.17;
  float height = 0.39 * t * t * t - 0.21 * sin(t * PI);
  float slope = (1.17 * t * t - 0.21 * PI * cos(PI * t)) / 3.0;
  float w = 0.006 + 0.68 * pow(max(sin(t * PI), 0.0), 0.74) * (0.32 + t);
  float coord = (cos(angle) * local.z + sin(angle) * (local.y - height) * sqrt(1.0 + slope*slope)) / w;
  local = vec3(t,coord,local.z);
}
`;

const SHADE = /* glsl */ `
vec3 shade(vec3 n, vec3 v) {
  vec3 lamp = light(C.x);
  if (mat > 0.5) {
    float edge = 1.0 - sat(dot(n, v));
    return metal(n, v, 0.025) + C.y * mix(lamp, vec3(1.0), 0.34 * sq(1.0 - edge)) * (0.65 + 1.5 * edge);
  }
  float t = local.x, coord = local.y;
  float q = abs(coord), px = min(0.55, fwidth(coord));
  float facing = sat(dot(n,v));
  vec3 radial = vec3(B.x,0.0,B.y);
  vec3 transverse = vec3(-B.y,0.0,B.x);
  float fold = dot(n,transverse);
  // A soft key through the etched face, with a second bounce from the centre.
  // Pigment is fixed to each petal. There is no view-dependent spectral split.
  vec3 k = normalize(u.key.xyz-world);
  vec3 f = normalize(u.fill.xyz-world);
  vec3 centre = normalize(vec3(0,1.8,0)-world);
  float wrap = 0.5 + 0.5 * dot(k,n);
  float translucent = sq(sat(-dot(n,f))) * smoothstep(0.3,1.0,t);
  float through = sq(abs(dot(n,centre)));
  vec3 body = mix(lamp, vec3(1.0,0.9,0.82),0.027);
  vec3 ivory = mix(lamp,vec3(1.0,0.94,0.92),0.26);
  vec4 pore = texture(noiseT, vec2(t*1.8 + B.x, coord*0.42 + B.y));
  float satin = 0.926 + 0.15 * pore.r;
  float grain = 0.91 + 0.17 * texture(noiseT, local.xz * vec2(0.51,0.64)).b;
  float deep = 1.0 - 0.48 * bell((q-0.21)*6.4);
  float front = C.w * bell(7.7 * (t - C.z));
  float drive = 0.62 + 0.41 * C.y + 0.56 * front;
  // A shallow frosted body with soft folds. The roots are in the shadow of the next crown.
  float shade = 0.51 + 0.43 * smoothstep(-0.2,0.2,fold) + 0.25 * wrap;
  float depth = mix(0.18,1.0,smoothstep(0.1,0.93,t));
  float lightness = (0.018 + 0.27 * wrap * wrap + 0.16 * through + 0.13 * translucent);
  vec3 glass = body * satin * grain * drive * shade * lightness * deep;
  glass += lamp * (0.014 + 0.047 * C.y) * (0.44 + 0.56 * q);
  glass += ivory * (0.009 + 0.061 * drive) * sq(1.0-facing);
  glass += lamp * (0.02 + 0.14 * through) * (0.19 + C.y) * (0.34 + 1.14 * front);
  // Delicate paired cuts follow the petal's growth. Feather strokes taper as they
  // approach the edge. Derivatives keep the engraving stable in the widest view.
  float stem = strip(coord,0.014 + 0.019*(1.0-t),px*0.67);
  float line = t*8.15 - 1.77 * pow(max(q,0.001),1.57) - 0.62 * q + 0.042 * sin(13.0*q + 9.0*t);
  float branch = strip(fract(line+0.5) - 0.5, 0.041, 0.58 * fwidth(line));
  branch *= smoothstep(0.02,0.095,q) * (1.0 - smoothstep(0.48,0.98,q)) * smoothstep(0.12,0.48,t);
  float filament = stem * 0.86 + branch * 0.26;
  glass += ivory * (0.16 + C.y + 1.59 * front) * filament;
  glass += lamp * 0.19 * (C.y + 0.77 * front) * bell(q * 7.0);
  glass += lamp * (0.074 + 0.15 * front) * bell((q-0.83)*11.0) * (0.45 + 0.7*t);
  // The cut lip alone is polished. A travelling line of transmitted light follows
  // the bevel without casting a broad highlight across the sandblasted faces.
  float bevel = smoothstep(0.935 - 0.18*px,0.995 + 0.12*px,q);
  float edge = strip(q-0.973,0.014,px*0.44);
  float sparkle = softbox(reflect(-v,n),u.key,vec2(0.58,0.081),0.69,0.032);
  float glow = (0.28 + 0.84 * C.y + 1.24 * front) * (0.72 + 0.41 * wrap + 0.38 * dot(k,radial));
  glass += ivory * (bevel * 0.72 + 2.17 * edge + pow(t,16.0)*0.83) * glow;
  glass += vec3(1.0,0.94,0.91) * sparkle * (bevel + edge) * 0.84;
  return glass * depth;
}
`;

const FIGURES = ['lotus', 'spiral', 'crown'];
export const options = kineticOptions(FIGURES);

export default kinetic('prismbloom', () => {
  const blade = makePetal(), seed = new Part(80);
  seed.mesh.sphere([0, 0, 0], 1, 12, 1);
  const hinge = new Springs(petals);
  let spin = 0, wind = 0, first = true, waveAt = 2, power = 0;
  return {
    look: 'neon',
    figures: FIGURES,
    shots: [
      { name: 'stage', eye: [3.4, 5.2, 9.4], aim: [0, 1.25, 0], lens: 2.95, width: 3.9,
        portrait: { eye: [3.3, 7.24, 8.6], aim: [0, 1.08, 0], lens: 2.41, width: 4.13 } },
      { name: 'plan', eye: [0, 10.1, 0.3], aim: [0, 0.96, 0], lens: 2.35, width: 3.8, arc: 0.52 },
      { name: 'low', eye: [-4.7, 1.9, 7.6], aim: [0, 1.4, 0], lens: 3.0, width: 3.15 },
      { name: 'macro', eye: [1.8, 4.1, 3.9], aim: [0, 1.6, 0.3], lens: 3.15, width: 1.35, aperture: 0.03 },
      { name: 'side', eye: [-5.8, 7.1, 4.9], aim: [0, 1.0, 0], lens: 2.21, width: 3.45, arc: 0.34 },
    ],
    parts: [blade, seed], pose: POSE, shade: SHADE,
    bloom: 0.139, reflection: 0.72, haze: 0.68,
    animate(s, lights, figure) {
      spin += s.step * (0.11 + 0.24 * s.mid + 0.69 * s.snare);
      wind = mix(wind, figure === 'spiral' ? 1 : figure === 'crown' ? -1 : 0, 1 - Math.exp(-3.2 * s.step));
      if (s.strike > 0) { waveAt = 0; power = s.strike; }
      waveAt = Math.min(2, waveAt + s.step * 2.6);
      const bud = smooth(s.dropAge * 6);
      const close = bud * (1 - smooth((s.dropAge - 0.53) * 3.4));
      const flash = Math.exp(-(((s.dropAge - 0.93) * 4.1) ** 2));
      const azimuth = s.phase * 0.53 - 1.15;
      lights.key.set([5.7 * Math.cos(azimuth), 6.1, 5.7 * Math.sin(azimuth), 0.83 + 0.42*s.hat]);
      lights.fill.set([-3.4 * Math.cos(azimuth), 3.2, -3.4 * Math.sin(azimuth), 0.74]);
      let k = 0;
      for (let row = 0; row < crowns.length; row++) {
        const n = crowns[row], direction = row % 2 ? -1 : 1;
        const radius = 0.48 - row * 0.143, root = HEIGHT + row * 0.13;
        const size = 1.0 - 0.155 * row;
        const closed = bud * (1 - smooth((s.dropAge - 0.44 - 0.09 * row) * 3.4));
        for (let i = 0; i < n; i++, k++) {
          const az = (i + 0.5 * row) / n * TAU + direction * spin * (1 - row * 0.15);
          const cx = Math.cos(az), cz = Math.sin(az);
          const band = s.at(Math.abs(i * 2 / n - 1));
          const sway = Math.sin(az * (3 + row) - s.phase * 1.05 + row * 1.1);
          const wave = mix(sway * 0.09, wind > 0 ? Math.sin(az * 2 + s.phase * 1.46) * 0.27 : 0.28 * Math.cos(i * Math.PI), Math.abs(wind));
          const tilt = 0.105 + row * 0.373 + wave + 0.16 * band - s.bass * 0.07;
          const target = mix(tilt, 1.20 + row * 0.104, closed) - 0.115 * flash;
          if (first) hinge.value[k] = target;
          hinge.velocity[k] -= s.strike * (2.65 + 0.6 * row);
          const angle = clamp(hinge.move(k, target, s.step, 9 + row * 3.5, 0.53), -0.16, 1.43);
          const ca = Math.cos(angle), sa = Math.sin(angle);
          const hue = 0.5 + 0.54 * Math.sin(az + 0.87 * row + s.phase * 0.34) + 0.07 * sway;
          const t = clamp(hue);
          const front = waveAt - (2 - row) * 0.108;
          const bright = 0.13 + 0.09 * sway + 0.41 * band * band + 0.08 * row + 0.44 * flash
            + s.hat * (i % 4 === 1 ? 0.57 : 0.05);
          blade.add(radius, root, size, size * (0.92 + 0.13 * row), cx, cz, ca, sa, t, bright, front, power);

          const dist = radius + size * (LENGTH * ca - 0.39 * sa);
          const height = root + size * (LENGTH * sa + 0.39 * ca);
          const tip: V3 = [cx * dist, height, cz * dist];
          const throwDist = dist + height * (0.65 - sa * 0.49) + 0.8 * flash;
          const focus = bright * (1.1 + 1.45 * power * Math.exp(-((front - 1) ** 2) * 28));
          for (let j = -2; j <= 2; j++) {
            const a = az + j * 0.045 + 0.13 * sa * direction;
            const tx = Math.cos(a) * throwDist, tz = Math.sin(a) * throwDist;
            const color = clamp(t + 0.064 * j);
            lights.ray(tip, [tx, 0, tz], 0.032, color, 0.072 * focus, 0.23, 0.013 * focus);
            lights.spot(tx, tz, 0.85 + sa, 0.15 + 0.075 * sa, a, color, focus * 0.48);
          }
        }
      }
      first = false;
      for (let i = 0; i < 80; i++) {
        const r = Math.sqrt((i + 0.5) / 80), a = i * 2.399963 - spin;
        const h = 1.17 + (0.78 + 0.46 * s.mid + 0.7 * close) * (1 - r * r * 0.71) + 0.16 * Math.sin(a * 3 + s.phase) + s.pulse * 0.21;
        const x = Math.cos(a) * r * 0.54, z = Math.sin(a) * r * 0.54, t = 0.5 + 0.35 * Math.sin(a + s.phase);
        seed.add(x, h, z, 0.024 + 0.022 * s.at(r), 0, 0, 0, 0, t, 3.6 + 4.3 * s.hat + 8 * flash);
        lights.ray([x * 0.44, HEIGHT, z * 0.44], [x, h, z], 0.011, t, 0.4, 0.018, 1.5);
      }
      lights.spot(0, 0, 4.2, 4.2, 0, 0.5, 0.095 + 0.3 * flash);
    },
  };
});
