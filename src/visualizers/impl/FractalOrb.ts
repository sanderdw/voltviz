import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { beatStrength } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

const vertexShader = `
  varying vec3 vLocalPosition;
  varying vec3 vNormal;
  varying vec3 vViewPosition;

  void main() {
    vLocalPosition = position;
    vNormal = normalize(normalMatrix * normal);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPosition = -mvPosition.xyz;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const fragmentShader = `
  uniform float uTime;
  uniform vec3 uLocalCamPos;
  uniform vec3 uPrimaryColor;
  uniform vec3 uSecondaryColor;
  uniform float uDensity;
  // The four plane rotations of a fractal step (see stepRotation()) are linear and uniform-only,
  // so they arrive as one matrix.
  uniform mat3 uStepRot;

  varying vec3 vLocalPosition;
  varying vec3 vNormal;
  varying vec3 vViewPosition;

  // Fractal shape parameters (constant for this visualizer)
  const float FRACTAL_SCALE = 0.97;
  const float FRACTAL_DECAY = -16.7;
  const float SMOOTHNESS = 0.031;
  const float ASYMMETRY = 0.55;
  const vec3 ASYM_OFFSET = vec3(0.05, -0.02, 0.03) * ASYMMETRY;

  // pos: the sample point (anchor) already rotated and offset for the first step
  float evaluateStructure(vec3 anchor, vec3 pos) {
    float densityAcc = 0.0;

    for (int step = 0; step < 4; ++step) {
      if (step > 0) pos = uStepRot * pos + ASYM_OFFSET;

      vec3 foldedSq = pos * pos + SMOOTHNESS;
      vec3 foldedPos = sqrt(foldedSq);
      // = dot(foldedPos, foldedPos) >= 3 * SMOOTHNESS, so no division guard is needed
      float magnitudeSq = foldedSq.x + foldedSq.y + foldedSq.z;

      pos = foldedPos * (FRACTAL_SCALE / magnitudeSq) - FRACTAL_SCALE;

      float ySq = pos.y * pos.y;
      float zSq = pos.z * pos.z;
      float yz2 = 2.0 * pos.y * pos.z;
      pos.yz = vec2(ySq - zSq, yz2);

      pos = vec3(pos.z, pos.x, pos.y);

      densityAcc += exp(FRACTAL_DECAY * abs(dot(pos, anchor)));
    }

    return densityAcc * 0.5;
  }

  vec2 getVolumeBounds(vec3 origin, vec3 dir, float radius) {
    float b = dot(origin, dir);
    float c = dot(origin, origin) - radius * radius;
    float discriminant = b * b - c;
    if (discriminant < 0.0) return vec2(-1.0);
    float root = sqrt(discriminant);
    return vec2(-b - root, -b + root);
  }

  vec3 traceEnergy(vec3 origin, vec3 dir, vec2 limits) {
    float currentDepth = limits.x;
    float marchStep = 0.02;
    float fieldVal = 0.0;
    // Emission is mix(secondary, primary, blend) * weight, so the 0.99-decayed sum equals
    // secondary * sum(weight) + (primary - secondary) * sum(blend * weight): two scalar sums.
    float weightAcc = 0.0;
    float blendAcc = 0.0;
    // A sample's first fractal step is uStepRot * (origin + depth * dir) + offset: linear in depth
    vec3 rotOrigin = uStepRot * origin + ASYM_OFFSET;
    vec3 rotDir = uStepRot * dir;

    for (int i = 0; i < 48; i++) {
      currentDepth += marchStep * exp(-2.0 * fieldVal);
      if (currentDepth > limits.y) break;

      vec3 samplePoint = origin + currentDepth * dir;
      fieldVal = evaluateStructure(samplePoint, rotOrigin + currentDepth * rotDir);

      float weight = fieldVal * 1.8 + fieldVal * fieldVal;
      weightAcc = 0.99 * weightAcc + weight;
      blendAcc = 0.99 * blendAcc + smoothstep(0.0, 0.4, fieldVal) * weight;
    }

    return (0.08 * uDensity) * (uSecondaryColor * weightAcc + (uPrimaryColor - uSecondaryColor) * blendAcc);
  }

  void main() {
    vec3 normal = normalize(vNormal);
    vec3 viewDir = normalize(vViewPosition);
    float facingRatio = max(dot(normal, viewDir), 0.0);
    float edgeAA = smoothstep(0.0, 0.05, facingRatio);
    // edgeAA scales both colour and alpha, so at 0 (every back face, plus grazing front faces)
    // the additive blend adds nothing: skip the raymarch.
    if (edgeAA <= 0.0) discard;

    vec3 rayOrig = uLocalCamPos;
    vec3 rayDir = normalize(vLocalPosition - uLocalCamPos);

    float t = uTime * 0.1;
    float s = sin(t);
    float c = cos(t);
    mat2 rotXZ = mat2(c, s, -s, c);
    rayOrig.xz *= rotXZ;
    rayDir.xz *= rotXZ;

    vec2 limits = getVolumeBounds(rayOrig, rayDir, 2.0);
    if (limits.x < 0.0) discard;

    vec3 volumeColor = traceEnergy(rayOrig, rayDir, limits);

    vec3 finalColor = 0.5 * log(1.0 + volumeColor);
    finalColor = clamp(finalColor, 0.0, 1.0);
    finalColor *= edgeAA;

    float maxLuma = max(finalColor.r, max(finalColor.g, finalColor.b));
    float alpha = clamp(maxLuma * 1.5, 0.0, 1.0) * edgeAA;

    gl_FragColor = vec4(finalColor, alpha);
  }
`;

const atmosphereVertexShader = `
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPosition = -mvPosition.xyz;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const atmosphereFragmentShader = `
  uniform vec3 uColor;
  uniform float uGlow;
  uniform float uLevel;
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  void main() {
    vec3 normal = normalize(vNormal);
    vec3 viewDir = normalize(vViewPosition);
    float vdn = max(dot(normal, viewDir), 0.0);
    float edgeFade = smoothstep(0.0, 0.15, vdn);
    float innerFadePoint = clamp(1.0 - uLevel, 0.0, 0.99);
    float centerFade = smoothstep(1.0, innerFadePoint, vdn);
    float alpha = edgeFade * centerFade * uGlow;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

const ChromaticAberrationShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: 0.025 },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uAmount;
    varying vec2 vUv;
    void main() {
      vec4 baseColor = texture2D(tDiffuse, vUv);
      float luma = max(baseColor.r, max(baseColor.g, baseColor.b));
      float mask = smoothstep(0.01, 0.1, luma);
      vec2 offset = (vUv - 0.5) * uAmount;
      float r = texture2D(tDiffuse, vUv + offset).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - offset).b;
      vec3 aberratedColor = vec3(r, g, b);
      gl_FragColor = vec4(mix(baseColor.rgb, aberratedColor, mask), 1.0);
    }
  `,
};

const FRACTAL_ASYMMETRY = 0.55; // ASYMMETRY in the shader

// One fractal step's rotation as a matrix (column-major, as GLSL mat3): the GLSL
// `p.xy *= rot(anim); p.yz *= rot(anim); p.xz *= rot(0.5 * asym); p.yz *= rot(0.3 * asym)`
// with rot(a) = mat2(cos a, sin a, -sin a, cos a), i.e. (u, v) -> (u cos + v sin, v cos - u sin).
function stepRotation(animAngle: number, out: THREE.Matrix3): void {
  const ca = Math.cos(animAngle), sa = Math.sin(animAngle);
  const c1 = Math.cos(0.5 * FRACTAL_ASYMMETRY), s1 = Math.sin(0.5 * FRACTAL_ASYMMETRY);
  const c2 = Math.cos(0.3 * FRACTAL_ASYMMETRY), s2 = Math.sin(0.3 * FRACTAL_ASYMMETRY);
  const e = out.elements;
  for (let col = 0; col < 3; col++) {
    let x = col === 0 ? 1 : 0, y = col === 1 ? 1 : 0, z = col === 2 ? 1 : 0, u: number;
    u = x * ca + y * sa; y = y * ca - x * sa; x = u;
    u = y * ca + z * sa; z = z * ca - y * sa; y = u;
    u = x * c1 + z * s1; z = z * c1 - x * s1; x = u;
    u = y * c2 + z * s2; z = z * c2 - y * s2; y = u;
    e[col * 3] = x; e[col * 3 + 1] = y; e[col * 3 + 2] = z;
  }
}

const FractalOrb: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  // Kick state (driven by predicted beats)
  let kickEnergy = 0;

  // Renderer
  const renderer = createRenderer(container, w, h, Math.min(dpr, 1.0), { antialias: false });
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);

  const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 100);
  camera.position.set(0, 0, 6);

  // Base colors (Default preset). We re-derive HSL each frame and apply hueShift.
  const basePrimary = new THREE.Color('#00b3ff');
  const baseSecondary = new THREE.Color('#2e9aff');
  const basePrimaryHSL = { h: 0, s: 0, l: 0 };
  const baseSecondaryHSL = { h: 0, s: 0, l: 0 };
  basePrimary.getHSL(basePrimaryHSL);
  baseSecondary.getHSL(baseSecondaryHSL);

  const BASE_DENSITY = 3.0;
  const BASE_GLOW = 0.15;
  const BASE_INTERNAL_ANIM = 0.43;
  const BASE_CA = 0.025;
  const BASE_ROTATION = 0.89;

  const orbUniforms = {
    uTime: { value: 0 },
    uLocalCamPos: { value: new THREE.Vector3() },
    uPrimaryColor: { value: basePrimary.clone() },
    uSecondaryColor: { value: baseSecondary.clone() },
    uDensity: { value: BASE_DENSITY },
    uStepRot: { value: new THREE.Matrix3() },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: orbUniforms,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const atmosphereUniforms = {
    uColor: { value: basePrimary.clone() },
    uGlow: { value: BASE_GLOW },
    uLevel: { value: 1.0 },
  };

  const atmosphereMaterial = new THREE.ShaderMaterial({
    vertexShader: atmosphereVertexShader,
    fragmentShader: atmosphereFragmentShader,
    uniforms: atmosphereUniforms,
    transparent: true,
    side: THREE.FrontSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const geometry = new THREE.SphereGeometry(2.0, 64, 64);
  const orb = new THREE.Mesh(geometry, material);
  scene.add(orb);

  const atmosphereMesh = new THREE.Mesh(geometry, atmosphereMaterial);
  atmosphereMesh.scale.set(1.03, 1.03, 1.03);
  orb.add(atmosphereMesh);

  // Post-processing
  const composer = new EffectComposer(renderer);
  composer.setPixelRatio(Math.min(dpr, 1.0));
  composer.setSize(w, h);
  composer.addPass(new RenderPass(scene, camera));
  const caPass = new ShaderPass(ChromaticAberrationShader);
  caPass.uniforms.uAmount.value = BASE_CA;
  composer.addPass(caPass);

  const localCam = new THREE.Vector3();
  const tmpPrimary = new THREE.Color();
  const tmpSecondary = new THREE.Color();
  let smoothedBass = 0;
  let smoothedMids = 0;
  let smoothedHighs = 0;

  return {
    resize(width, height, pr) {
      renderer.setPixelRatio(Math.min(pr, 1.0));
      composer.setPixelRatio(Math.min(pr, 1.0));
      renderer.setSize(width, height);
      composer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    },
    frame({ audio, settings: s, dt }) {
      // Frequency band analysis (Hz-based boundaries)
      const dataArray = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
      const bufferLength = dataArray.length;
      const sampleRate = audio.sampleRate;
      const binHz = sampleRate / 2048;

      const subBassEnd = Math.min(Math.floor(60 / binHz), bufferLength);
      const bassEnd = Math.min(Math.floor(250 / binHz), bufferLength);
      const midEnd = Math.min(Math.floor(2000 / binHz), bufferLength);
      const highMidEnd = Math.min(Math.floor(6000 / binHz), bufferLength);

      const bandEnergy = (start: number, end: number) => {
        let sum = 0;
        for (let i = start; i < end; i++) sum += dataArray[i];
        return end > start ? (sum / ((end - start) * 255)) : 0;
      };

      const subBass = bandEnergy(0, subBassEnd) * s.sensitivity;
      const bass = bandEnergy(subBassEnd, bassEnd) * s.sensitivity;
      const mids = bandEnergy(bassEnd, midEnd) * s.sensitivity;
      const highMids = bandEnergy(midEnd, highMidEnd) * s.sensitivity;
      const highs = bandEnergy(highMidEnd, bufferLength) * s.sensitivity;

      // Smooth the values for visual response
      smoothedBass += ((subBass + bass) * 0.5 - smoothedBass) * 0.2;
      smoothedMids += (mids - smoothedMids) * 0.15;
      smoothedHighs += ((highMids + highs) * 0.5 - smoothedHighs) * 0.15;

      // Kick: heard beats (accents as fallback when there is no confident tempo)
      kickEnergy = Math.max(kickEnergy, beatStrength(audio));
      // Decay kick energy for visual response
      kickEnergy *= 0.88;

      const delta = dt;
      orbUniforms.uTime.value += delta * (0.5 + smoothedMids * 0.6) * s.speed;
      orbUniforms.uDensity.value = BASE_DENSITY * (1.0 + smoothedBass * 0.8 + kickEnergy * 1.5);
      const internalAnim = BASE_INTERNAL_ANIM * (1.0 + smoothedMids * 1.2);
      stepRotation(orbUniforms.uTime.value * internalAnim, orbUniforms.uStepRot.value);
      atmosphereUniforms.uGlow.value = BASE_GLOW + smoothedBass * 0.6 + kickEnergy * 0.8;
      caPass.uniforms.uAmount.value = BASE_CA + smoothedHighs * 0.04 + kickEnergy * 0.06;

      // Hue shift the base colors
      const hueDelta = s.hueShift / 360;
      tmpPrimary.setHSL((basePrimaryHSL.h + hueDelta) % 1, basePrimaryHSL.s, basePrimaryHSL.l);
      tmpSecondary.setHSL((baseSecondaryHSL.h + hueDelta) % 1, baseSecondaryHSL.s, baseSecondaryHSL.l);
      orbUniforms.uPrimaryColor.value.copy(tmpPrimary);
      orbUniforms.uSecondaryColor.value.copy(tmpSecondary);
      atmosphereUniforms.uColor.value.copy(tmpPrimary);

      // Pulse + scale — kicks cause a visible pop
      const targetScale = s.scale * (1.0 + smoothedBass * 0.08 + kickEnergy * 0.15);
      orb.scale.setScalar(targetScale);

      // Auto-rotation
      const rotSpeed = BASE_ROTATION * s.speed;
      orb.rotation.y += delta * rotSpeed;
      orb.rotation.x += delta * rotSpeed * 0.5;

      orb.updateMatrixWorld();
      localCam.copy(camera.position);
      orb.worldToLocal(localCam);
      orbUniforms.uLocalCamPos.value.copy(localCam);

      composer.render();
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      atmosphereMaterial.dispose();
      for (const pass of composer.passes) pass.dispose();
      composer.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default FractalOrb;
