import * as THREE from 'three';
import { beatHit, beatStrength, ema } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

const SIZE = 50;
const BANDS = 64;

// The grid is static. A whole frame of animation fits in one radial spectrum
// and a handful of uniforms, including the moving light reflected down each bar.
const vertexShader = `
  attribute vec2 offset;
  uniform float bands[${BANDS}];
  uniform float time, hue, scale, pulse, front;
  varying vec3 tint, face, local;
  varying float power, height, distanceToEye;
  void main() {
    float r = length(offset);
    float bin = r * ${BANDS - 1}.0 / 35.36;
    float level = mix(bands[int(bin)], bands[int(bin)+1], fract(bin));
    float wave = 0.5 + 0.5 * sin(r * 0.58 - time * 2.4);
    float crest = pulse * exp(-0.15 * (r-front)*(r-front));
    power = level + crest * 0.5;
    height = 0.26 + scale * (wave * (0.48 + level) + level * (12.0 - 0.17*r) + 2.3 * crest);
    vec3 pos = vec3(offset.x + position.x, position.y * height, offset.y + position.z);
    vec4 view = modelViewMatrix * vec4(pos, 1.);
    distanceToEye = -view.z;
    gl_Position = projectionMatrix * view;
    face = normal;
    local = position;
    float h = r * 0.029 - time * 0.055 + hue + 0.72;
    tint = 0.5 + 0.5 * cos(6.283185 * (h + vec3(0., -0.3333, 0.3333)));
    tint = tint * tint;
  }
`;

const fragmentShader = `
  varying vec3 tint, face, local;
  varying float power, height, distanceToEye;
  void main() {
    float below = (1.0 - local.y) * height;
    float cap = 1.0 - smoothstep(0.015, 0.07 + fwidth(below), below);
    float top = max(face.y, 0.);
    float edge = 0.43 - max(abs(local.x), abs(local.z));
    float bevel = top * (1. - smoothstep(0., 0.025 + fwidth(edge), edge));
    float light = 0.18 + 0.1 * abs(face.z) + 0.045 * face.x;
    float wall = light * (0.12 + 0.88 * local.y * local.y) + 0.22 * exp(-below * 1.5);
    float emission = mix(wall, 1., cap) + 0.25 * bevel;
    vec3 color = (0.035 + tint) * emission * (0.22 + 1.28 * power);
    color += (0.045 + 0.32 * power * power) * (0.8 * cap + bevel);
    color *= 1.0 - smoothstep(41., 95., distanceToEye) * 0.78;
    gl_FragColor = vec4(color + vec3(0.0016, 0.0004, 0.006), 1.);
    #include <colorspace_fragment>
  }
`;

const ThreeDEqualizer: VisualizerFactory = ({ container, width, height, dpr }) => {
  const renderer = createRenderer(container, width, height, dpr);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#070218');
  const camera = new THREE.PerspectiveCamera(53, width / height, 0.1, 200);
  const geometry = new THREE.InstancedBufferGeometry();
  const box = new THREE.BoxGeometry(0.86, 1, 0.86);
  box.translate(0, 0.5, 0);
  geometry.setIndex(box.index);
  geometry.setAttribute('position', box.attributes.position);
  geometry.setAttribute('normal', box.attributes.normal);
  const offsets = new Float32Array(SIZE * SIZE * 2);
  for (let i = 0; i < SIZE * SIZE; i++) {
    offsets[2 * i] = i % SIZE - (SIZE - 1) / 2;
    offsets[2 * i + 1] = Math.floor(i / SIZE) - (SIZE - 1) / 2;
  }
  geometry.setAttribute('offset', new THREE.InstancedBufferAttribute(offsets, 2));
  geometry.instanceCount = SIZE * SIZE;
  const bands = new Float32Array(BANDS);
  const boundaries = Uint16Array.from({ length: BANDS + 1 },
    (_, i) => Math.ceil(750 ** (i / BANDS)));

  const uniforms = {
    bands: { value: bands }, time: { value: 0 }, hue: { value: 0 },
    scale: { value: 1 }, pulse: { value: 0 }, front: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader });
  const grid = new THREE.Mesh(geometry, material);
  grid.frustumCulled = false;
  scene.add(grid);

  return {
    resize(w, h, pr) {
      renderer.setPixelRatio(pr);
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    frame({ audio, settings: s, dt }) {
      const t = uniforms.time.value += dt * s.speed;
      const data = audio.spectrum({ fftSize: 2048, smoothing: 0.62 });
      // Give bass and voices room across the inner rings. Average the
      // wider treble bands so single-bin peaks don't cut holes in a wave.
      for (let i = 0; i < BANDS; i++) {
        const lo = boundaries[i];
        const hi = boundaries[i + 1] + 1;
        let energy = 0;
        for (let j = lo; j < hi; j++) energy += data[j] ** 2;
        const v = Math.min(1, Math.sqrt(energy / (hi - lo)) / 255 * s.sensitivity);
        bands[i] = ema(bands[i], v * v, v * v > bands[i] ? 0.55 : 0.16, dt);
      }
      uniforms.hue.value = s.hueShift / 360;
      uniforms.scale.value = Math.sqrt(s.scale);
      uniforms.front.value += dt * s.speed * 57;
      uniforms.pulse.value *= Math.exp(-dt * 2.7);
      if (beatHit(audio)) {
        uniforms.front.value = 0;
        uniforms.pulse.value = Math.min(1, beatStrength(audio) * s.sensitivity);
      }

      const angle = 0.56 + t * 0.15;
      const radius = 44 * Math.max(1, 1.25 / camera.aspect) ** 0.58;
      camera.position.set(Math.sin(angle) * radius, 24 + 4 * Math.sin(t * 0.24), Math.cos(angle) * radius);
      camera.lookAt(0, 3.2 * uniforms.scale.value, 0);
      renderer.render(scene, camera);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default ThreeDEqualizer;
