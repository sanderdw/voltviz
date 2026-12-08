import * as THREE from 'three';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

const vertexShader = `
  void main() {
    gl_Position = vec4(position, 1.0);
  }
`;

const fragmentShader = `
  uniform float uPhase;
  uniform float uTwist1Phase;
  uniform float uTwist2Phase;
  uniform float uTwistReact;
  uniform vec2 uResolution;

  uniform vec3 uColor1;
  uniform vec3 uColor2;
  uniform vec3 uColor3;

  uniform float uGlobalRotX;
  uniform float uGlobalRotY;
  uniform float uCoreSquash;
  uniform float uCoreRadius;
  uniform float uRayCorrection;

  uniform float uL1Twist;
  uniform float uL1Scale;
  uniform float uL1ScaleY;
  uniform float uL1Thickness;

  uniform float uL2Twist;
  uniform float uL2Scale;
  uniform float uL2ScaleY;
  uniform float uL2Thickness;

  uniform float uStepMult;
  uniform float uStepMin;

  #define MAX_STEPS 42
  #define MAX_DIST 12.8

  mat2 rot(float a) {
    float s = sin(a), c = cos(a);
    return mat2(c, -s, s, c);
  }

  // p: sample point already in the globally rotated frame (see main())
  float map(vec3 p) {
    float core = length(vec3(p.x, p.y * uCoreSquash, p.z)) - uCoreRadius;

    vec3 q = p;
    q.xz *= rot(q.y * uL1Twist + uTwist1Phase + uTwistReact);
    q *= uL1Scale;
    q.y *= uL1ScaleY;

    float g1 = dot(sin(q), cos(q.yzx));
    float r1 = abs(g1) - uL1Thickness;

    vec3 q2 = p;
    q2.xz *= rot(q2.y * uL2Twist + uTwist2Phase + uTwistReact * 0.7);
    q2 *= uL2Scale;
    // uL2ScaleY is 0, so q2.y = 0 and in dot(sin(q2), cos(q2.yzx)) the terms
    // sin(q2.x) * cos(0) and sin(0) * cos(q2.z) reduce to sin(q2.x) and 0: 3 sin/cos less.
    float g2 = sin(q2.x) + sin(q2.z) * cos(q2.x);
    float r2 = abs(g2) - uL2Thickness;

    float rays = max(r1, r2);
    rays *= uRayCorrection;

    return max(core, rays);
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy - 0.5 * uResolution) / uResolution.y;

    vec3 ro = vec3(0.0, 0.0, -4.5);
    vec3 rd = normalize(vec3(uv, 1.0));

    float t = uPhase;
    float rayT = 0.0;

    // The structure's global rotation depends on uniforms only: built once per pixel instead
    // of in every map() call.
    mat2 globalRotX = rot(uPhase * uGlobalRotX);
    mat2 globalRotY = rot(uPhase * uGlobalRotY);

    // rayColor = mix(mix(c1, c2, m1), c3, m2), so the glow sum splits into three scalar sums:
    // glow = c1 * sum(w1) + (c2 - c1) * sum(w1 * m1) + c3 * sum(w2), w2 = I * m2, w1 = I - w2.
    float sum1 = 0.0;
    float sum12 = 0.0;
    float sum3 = 0.0;

    for (int i = 0; i < MAX_STEPS; i++) {
      vec3 p = ro + rd * rayT;
      vec3 rotated = p;
      rotated.xz *= globalRotX;
      rotated.yz *= globalRotY;
      float d = map(rotated);

      // (Folding the rotation into the ray or the colour phases into start + rayT * slope looks
      // equivalent but perturbs the thin, high-twist blinds visibly: kept per sample.)
      float mixFactor1 = sin(p.y * 2.0 + p.x * 1.5 - t) * 0.5 + 0.5;
      float mixFactor2 = sin(p.z * 3.0 + t * 2.0) * 0.5 + 0.5;

      float intensity = 0.0018 / (abs(d) + 0.005);
      float w2 = intensity * mixFactor2;
      float w1 = intensity - w2;
      sum1 += w1;
      sum12 += w1 * mixFactor1;
      sum3 += w2;

      rayT += max(abs(d) * uStepMult, uStepMin);

      if (rayT > MAX_DIST) break;
    }

    vec3 glow = uColor1 * sum1 + (uColor2 - uColor1) * sum12 + uColor3 * sum3;
    vec3 finalColor = glow * 0.7;
    finalColor = smoothstep(0.0, 1.1, finalColor);
    finalColor = pow(finalColor, vec3(1.05));
    finalColor *= 1.0 - length(uv) * 0.5;

    gl_FragColor = vec4(finalColor, 1.0);
  }
`;

// Base constants matching the original params
const BASE_SPEED = 0.7;
const BASE_CORE_RADIUS = 2.8322;
const BASE_L1_TWIST_SPEED = 0.2;
const BASE_L2_TWIST_SPEED = -0.4;
const BASE_L1_THICKNESS = 0.1;
const BASE_L2_THICKNESS = 0.06;

const HoloBlinds: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  // Current frame's spectrum (fftSize 2048 / smoothing 0.8), read by bandEnergy
  let freqData: Uint8Array = new Uint8Array(0);

  // Three.js setup
  let DPR = Math.min(dpr, 1.0) * 0.8;

  const renderer = createRenderer(container, w, h, DPR, { antialias: false, depth: false, stencil: false });
  // The only draw is an opaque fullscreen quad that overwrites every pixel: clearing first is wasted.
  renderer.autoClear = false;

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // Pre-compute base HSL values for hueShift support
  const baseColor1 = new THREE.Color(0.349, 0.000, 1.000);
  const baseColor2 = new THREE.Color(1.000, 0.251, 0.000);
  const baseColor3 = new THREE.Color(0.000, 0.482, 1.000);
  const hsl1 = { h: 0, s: 0, l: 0 };
  const hsl2 = { h: 0, s: 0, l: 0 };
  const hsl3 = { h: 0, s: 0, l: 0 };
  baseColor1.getHSL(hsl1);
  baseColor2.getHSL(hsl2);
  baseColor3.getHSL(hsl3);

  const uniforms = {
    uPhase: { value: 0.0 },
    uTwist1Phase: { value: 0.0 },
    uTwist2Phase: { value: 0.0 },
    uTwistReact: { value: 0.0 },
    uResolution: { value: new THREE.Vector2(w * DPR, h * DPR) },
    uColor1: { value: new THREE.Vector3(0.349, 0.000, 1.000) },
    uColor2: { value: new THREE.Vector3(1.000, 0.251, 0.000) },
    uColor3: { value: new THREE.Vector3(0.000, 0.482, 1.000) },
    uGlobalRotX: { value: 0.1 },
    uGlobalRotY: { value: 0.03 },
    uCoreSquash: { value: -0.2 },
    uCoreRadius: { value: BASE_CORE_RADIUS },
    uRayCorrection: { value: 0.35 },
    uL1Twist: { value: 43.1 },
    uL1Scale: { value: -0.2 },
    uL1ScaleY: { value: -0.21 },
    uL1Thickness: { value: BASE_L1_THICKNESS },
    uL2Twist: { value: 0.3 },
    uL2Scale: { value: 1.5 },
    uL2ScaleY: { value: 0.0 },
    uL2Thickness: { value: BASE_L2_THICKNESS },
    uStepMult: { value: 0.48 },
    uStepMin: { value: 0.017 },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    depthWrite: false,
    depthTest: false,
  });

  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  scene.add(quad);

  let smoothedBass = 0;
  let smoothedMids = 0;
  let smoothedHighs = 0;
  let globalPhase = 0;
  let twist1Phase = 0;
  let twist2Phase = 0;
  const tmpColor = new THREE.Color();

  const bandEnergy = (start: number, end: number): number => {
    let sum = 0;
    for (let i = start; i < end; i++) sum += freqData[i];
    return end > start ? sum / ((end - start) * 255) : 0;
  };

  return {
    resize(width, height, d) {
      DPR = Math.min(d, 1.0) * 0.8;
      renderer.setPixelRatio(DPR);
      renderer.setSize(width, height);
      uniforms.uResolution.value.set(width * DPR, height * DPR);
    },
    frame({ audio, settings: s, dt }) {
      freqData = audio.spectrum({ fftSize: 2048, smoothing: 0.8 });
      const freqBins = freqData.length;
      const sampleRate = audio.sampleRate;
      const binHz = sampleRate / 2048;

      const bassEnd = Math.min(Math.floor(250 / binHz), freqBins);
      const midEnd = Math.min(Math.floor(2000 / binHz), freqBins);

      const bass = bandEnergy(0, bassEnd) * s.sensitivity;
      const mids = bandEnergy(bassEnd, midEnd) * s.sensitivity;
      const highs = bandEnergy(midEnd, freqBins) * s.sensitivity;

      smoothedBass += (bass - smoothedBass) * 0.15;
      smoothedMids += (mids - smoothedMids) * 0.12;
      smoothedHighs += (highs - smoothedHighs) * 0.10;

      const delta = dt;

      // Accumulate phases: audio modulates the rate, not a multiplier on elapsed time
      const currentSpeed = BASE_SPEED * s.speed * (1.0 + smoothedBass * 0.25);
      const midBoost = 1.0 + smoothedMids * 0.6;
      globalPhase += delta * currentSpeed;
      twist1Phase += delta * currentSpeed * BASE_L1_TWIST_SPEED * midBoost;
      twist2Phase += delta * currentSpeed * BASE_L2_TWIST_SPEED * midBoost;

      uniforms.uPhase.value = globalPhase;
      uniforms.uTwist1Phase.value = twist1Phase;
      uniforms.uTwist2Phase.value = twist2Phase;

      // Direct audio-reactive twist offset (time-independent)
      uniforms.uTwistReact.value = smoothedMids * 3.0 + smoothedBass * 1.5;

      // scale: map to core radius around the base value
      const scaleClamped = Math.max(0.5, Math.min(3.0, s.scale));
      uniforms.uCoreRadius.value = BASE_CORE_RADIUS * scaleClamped;

      // bass -> L1 thickness pulse
      uniforms.uL1Thickness.value = BASE_L1_THICKNESS + smoothedBass * 0.08;

      // highs -> L2 detail/thickness
      uniforms.uL2Thickness.value = BASE_L2_THICKNESS + smoothedHighs * 0.06;

      // hueShift: offset hue of all three base colors
      const hueDelta = s.hueShift / 360;
      tmpColor.setHSL((hsl1.h + hueDelta + 1) % 1, hsl1.s, hsl1.l);
      uniforms.uColor1.value.set(tmpColor.r, tmpColor.g, tmpColor.b);
      tmpColor.setHSL((hsl2.h + hueDelta + 1) % 1, hsl2.s, hsl2.l);
      uniforms.uColor2.value.set(tmpColor.r, tmpColor.g, tmpColor.b);
      tmpColor.setHSL((hsl3.h + hueDelta + 1) % 1, hsl3.s, hsl3.l);
      uniforms.uColor3.value.set(tmpColor.r, tmpColor.g, tmpColor.b);

      renderer.render(scene, camera);
    },
    dispose() {
      quad.geometry.dispose();
      material.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default HoloBlinds;
