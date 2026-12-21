import * as THREE from 'three';
import { beatHit, beatStrength, ema, softLevel } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

const fragmentShader = `
  uniform vec2 resolution;
  uniform vec3 lime, green, jade;
  uniform float phase, pulse, bass, treble, zoom;

  float hash(vec2 p) {
    vec3 n = fract(p.xyx * 0.1031);
    n += dot(n, n.yzx + 33.33);
    return fract((n.x + n.y) * n.z);
  }

  mat2 rot(float a) {
    float s = sin(a), c = cos(a);
    return mat2(c, -s, s, c);
  }

  // Distort a family of nested shells. March only the luminous region near
  // the nucleus, with the same sample spacing as it expands and contracts.
  void main() {
    vec2 uv = (gl_FragCoord.xy - 0.5 * resolution) / min(resolution.x, resolution.y);
    uv /= zoom;
    float r = length(uv);
    float radius = 0.093 + 0.026 * bass + 0.015 * pulse;
    vec2 xy = uv / radius;
    float d = length(xy);
    float grain = hash(gl_FragCoord.xy);
    float t = phase;
    mat2 xz = rot(0.37 * t), yz = rot(0.27 * t);
    float skin = 0., filaments = 0.;
    if (d < 2.45) {
      for (int i = 0; i < 32; ++i) {
        vec3 p = vec3(xy, (float(i) + grain) * 0.127 - 2.03);
        p.xz *= xz;
        p.yz *= yz;
        vec3 q = p + 0.13 * sin(4.5 * p.yzx + 0.6 * t);
        q += 0.042 * sin(13.0 * q.zxy - t);
        float surface = length(p) - 1.0;
        float folds = length(q) + 0.028 * sin(q.y * 24.0 + t);
        float veins = sin(17.0 * folds + 2.0 * t);
        skin += 0.055 / (1.0 + 420. * surface * surface);
        filaments += 0.13 / ((1. + 55. * veins * veins) * (1. + 8. * surface * surface));
      }
      filaments *= 1. - smoothstep(1.75, 2.45, d);
    }

    // Thin, twisting fans of light. All angular frequencies are integral
    // so the threads meet across atan's seam.
    float a = atan(uv.y, uv.x) + 0.19 * t;
    float twist = a + 0.75 * log(1. + d) + 0.19 * sin(3. * a + d - t);
    float fan = 0.5 + 0.5 * cos(4. * twist + 1.3 * sin(a * 3. - t));
    float flow = 17. * twist + 2. * sin(5. * a - 1.8 * d + t);
    float threads = 0.045 / (0.045 + abs(sin(flow + 0.7 * sin(3. * flow - t))));
    float halo = 1. / (1. + 0.82 * d * d);
    float rays = fan * fan * (0.19 + threads * (0.85 + treble)) * smoothstep(0.67, 1.25, d);
    float edge = 0.012 / (0.012 + abs(d - 1.));
    vec3 color = jade * (halo * 0.92 + rays * 2.5 / (0.9 + d));
    color += green * (0.52 * halo + skin + rays / (1. + d) + 1.25 * filaments);
    color += lime * (0.68 * edge + filaments * (2.1 + treble) + 0.23 * skin);
    color += vec3(0.86, 0.98, 0.92) * (0.25 * edge + 0.9 * skin * skin + filaments * filaments * 2.);
    color *= (1. + 0.92 * pulse) * (1. - smoothstep(0.32, 1.12, r));
    color = 1. - exp(-color * 1.35);
    color += (grain - 0.5) * (0.024 + 0.095 * color.g);
    gl_FragColor = vec4(color, 1.);
  }
`;

const InsideQuantum: VisualizerFactory = ({ container, width, height, dpr }) => {
  const renderer = createRenderer(container, width, height, Math.min(dpr, 1), { antialias: false, depth: false });
  renderer.autoClear = false;
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
  const uniforms = {
    resolution: { value: new THREE.Vector2() },
    lime: { value: new THREE.Color() }, green: { value: new THREE.Color() }, jade: { value: new THREE.Color() },
    phase: { value: 0 }, pulse: { value: 0 }, bass: { value: 0 }, treble: { value: 0 }, zoom: { value: 1 },
  };
  const geometry = new THREE.PlaneGeometry(2, 2);
  const material = new THREE.ShaderMaterial({
    uniforms, fragmentShader, depthWrite: false, depthTest: false,
    vertexShader: 'void main() { gl_Position = vec4(position, 1.0); }',
  });
  scene.add(new THREE.Mesh(geometry, material));

  return {
    resize(w, h, pr) {
      renderer.setPixelRatio(Math.min(pr, 1));
      renderer.setSize(w, h);
      renderer.getDrawingBufferSize(uniforms.resolution.value);
    },
    frame({ audio, settings: s, dt }) {
      const { bass, sub, mid, treble, highMid } = audio.bands;
      const level = (v: number) => audio.silent ? 0 : softLevel(v * s.sensitivity);
      uniforms.phase.value += dt * s.speed * (0.48 + 1.4 * level(mid));
      uniforms.bass.value = ema(uniforms.bass.value, level((bass + sub) * 0.5), 0.22, dt);
      uniforms.treble.value = ema(uniforms.treble.value, level((highMid + treble) * 0.5), 0.26, dt);
      uniforms.pulse.value *= Math.exp(-dt * 8);
      if (beatHit(audio)) uniforms.pulse.value = Math.min(1, beatStrength(audio) * s.sensitivity);
      uniforms.zoom.value = s.scale;
      const h = s.hueShift / 360;
      uniforms.lime.value.setHSL(h + 0.21, 1, 0.52);
      uniforms.green.value.setHSL(h + 0.32, 1, 0.46);
      uniforms.jade.value.setHSL(h + 0.41, 1, 0.34);
      renderer.render(scene, camera);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default InsideQuantum;
