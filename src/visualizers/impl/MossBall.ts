import * as THREE from 'three';
import { createRenderer, disposeRenderer } from '../lib/three';
import { beatHit, beatStrength, ema } from '../lib/audio';
import type { VisualizerFactory } from '../runtime/types';

// Adapted from https://github.com/ledhieu/imoss by ledhieu, licensed CC BY-NC 4.0
// (https://creativecommons.org/licenses/by-nc/4.0/) — NOT MIT, see THIRD_PARTY_NOTICES.md.
// Changes: adapted blade motion and lighting, with an audio-reactive Three.js host.

const vertexShader = `
  uniform float uTime;
  uniform float uPulse;
  uniform float uFront;
  uniform float uWindAmplitude;
  uniform float uLengthMultiplier;
  uniform float uClumpStrength;
  uniform float uMotionClumpBoost;

  attribute vec3 aBasePos;
  attribute vec3 aNormal;
  attribute vec3 aTangent;
  attribute vec3 aBitangent;
  attribute vec2 aBendState;
  varying float vSurge;
  attribute float aHeightScale;
  attribute float aLengthScale;

  varying float vHeight;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying float vLengthScale;

  void main() {
    vec3 pos = position;
    float t = uv.y;
    vHeight = t;

    float taper = 1.0 - t * 0.82;
    pos.x *= taper;
    pos.z *= taper;

    // A gust crosses the ball from crown to roots. Adjacent tufts lean
    // together, with a small delay along the grain of the moss.
    vec3 n = normalize(mat3(modelMatrix) * aNormal);
    float wave = n.y + uFront - 1.12 + 0.075 * sin(aBasePos.x * 4.);
    vSurge = uPulse * exp(-wave * wave * 9.);
    pos.y *= aHeightScale * aLengthScale * (uLengthMultiplier + 0.26 * vSurge);

    float strandThin = 0.5 - smoothstep(1.5, 3.5, aLengthScale * uLengthMultiplier) * 0.7;
    pos.x *= strandThin;
    pos.z *= strandThin;

    float w1 = sin(aBasePos.x * 2.0 + aBasePos.y * 1.5 + uTime);
    float w2 = cos(aBasePos.z * 1.8 + uTime * 0.7);
    float windX = (w1 + w2) * uWindAmplitude * 0.5 + 0.34 * vSurge;
    float windZ = (w1 - w2) * uWindAmplitude * 0.3;

    float bendFactor = pow(t, 1.8);

    float totalClump = uClumpStrength + uMotionClumpBoost;
    float clumpX = sin(aBasePos.x * 4.0 + aBasePos.z * 2.0) * totalClump;
    float clumpZ = cos(aBasePos.z * 4.0 + aBasePos.x * 2.0) * totalClump;

    float dx = (aBendState.x + windX + clumpX) * bendFactor;
    float dz = (aBendState.y + windZ + clumpZ) * bendFactor;

    float origLenSq = pos.x * pos.x + pos.y * pos.y + pos.z * pos.z;
    float newX = pos.x + dx;
    float newZ = pos.z + dz;
    float newLenSq = newX * newX + pos.y * pos.y + newZ * newZ;
    float lenScale = sqrt(origLenSq / max(newLenSq, 0.0001));
    pos.x = newX * lenScale;
    pos.y = pos.y * lenScale;
    pos.z = newZ * lenScale;

    vec3 orientedPos = aTangent * pos.x + aNormal * pos.y + aBitangent * pos.z;
    vec3 worldPos = aBasePos + orientedPos;
    vWorldPos = (modelMatrix * vec4(worldPos, 1.0)).xyz;
    vNormal = n;
    vLengthScale = aLengthScale;

    vec4 viewPos = modelViewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * viewPos;
  }
`;

const fragmentShader = `
  uniform vec3 uBaseColor;
  uniform vec3 uTipColor;
  uniform float uLight;
  uniform float uDew;
  varying float vSurge;
  varying float vHeight;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying float vLengthScale;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 eye = normalize(cameraPosition - vWorldPos);
    float rim = pow(1.0 - abs(dot(n, eye)), 2.5);
    float key = max(0., dot(n, normalize(vec3(-0.45, 0.85, 0.32))));
    float shade = smoothstep(0.06, 0.94, vHeight);
    float tuft = smoothstep(0.45, 1.05, vLengthScale);
    vec3 moss = mix(uBaseColor, uTipColor, shade * (0.6 + 0.4 * tuft));
    vec3 light = moss * (0.38 + 1.4 * key + rim) * (0.7 + 0.83 * uLight);
    light += sqrt(uTipColor) * (0.18 + 0.76 * key) * rim * (0.45 + shade);
    light += (sqrt(uTipColor) + 0.09) * vSurge * (0.33 + 1.15 * shade);
    light += vec3(1., 1., 0.8) * uDew * smoothstep(0.95, 1., vLengthScale)
           * smoothstep(0.8, 1., vHeight);
    gl_FragColor = vec4(light, 1.);
  }
`;

const BLADE_COUNT = 50000;
const SPHERE_RADIUS = 3;
const BG_COLOR = 0x050810;

function createBladeGeometry() {
  const segs = 6;
  const W = 0.1;
  const H = 0.4;
  const verts: number[] = [];
  const norms: number[] = [];
  const uvArr: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const y = t * H;
    const hw = W * 0.5 * (1.0 - t * 0.82);
    verts.push(-hw, y, 0, hw, y, 0);
    norms.push(0, 0, 1, 0, 0, 1);
    uvArr.push(0, t, 1, t);
  }
  for (let i = 0; i < segs; i++) {
    const b = i * 2;
    idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norms, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
  geo.setIndex(idx);
  return geo;
}

function noise3D(x: number, y: number, z: number) {
  return (
    Math.sin(x * 1.7 + y * 0.3) * Math.cos(y * 1.3 + z * 0.7) * 0.5 +
    Math.sin(z * 0.9 + x * 1.1) * 0.3
  ) + 0.5;
}

const MossBall: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  // Renderer
  const renderer = createRenderer(container, w, h, Math.min(dpr, 1.5), { antialias: true, alpha: false });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BG_COLOR);

  const camera = new THREE.PerspectiveCamera(35, w / h, 0.1, 100);
  camera.position.set(0, 0, 20);
  camera.lookAt(0, 0, 0);

  // Base/tip colors → HSL so we can hue-shift live
  const baseColor = new THREE.Color('#1a5a0e');
  const tipColor = new THREE.Color('#8fcc4f');
  const baseHSL = { h: 0, s: 0, l: 0 };
  const tipHSL = { h: 0, s: 0, l: 0 };
  baseColor.getHSL(baseHSL);
  tipColor.getHSL(tipHSL);

  const uniforms = {
    uTime: { value: 0 },
    uPulse: { value: 0 },
    uFront: { value: 0 },
    uWindAmplitude: { value: 0.25 },
    uLengthMultiplier: { value: 1.2 },
    uClumpStrength: { value: 0.4 },
    uMotionClumpBoost: { value: 0.0 },
    uBaseColor: { value: baseColor.clone() },
    uTipColor: { value: tipColor.clone() },
    uLight: { value: 0 },
    uDew: { value: 0 },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    side: THREE.DoubleSide,
    uniforms,
  });

  const bladeGeo = createBladeGeometry();
  const mesh = new THREE.InstancedMesh(bladeGeo, material, BLADE_COUNT);
  mesh.frustumCulled = false;

  // Per-blade attributes
  const basePosArr = new Float32Array(BLADE_COUNT * 3);
  const normalArr = new Float32Array(BLADE_COUNT * 3);
  const tangentArr = new Float32Array(BLADE_COUNT * 3);
  const bitangentArr = new Float32Array(BLADE_COUNT * 3);
  const bendStateArr = new Float32Array(BLADE_COUNT * 2);
  const heightScaleArr = new Float32Array(BLADE_COUNT);
  const lengthScaleArr = new Float32Array(BLADE_COUNT);

  for (let i = 0; i < BLADE_COUNT; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);

    let x = SPHERE_RADIUS * sinPhi * Math.cos(theta);
    let y = SPHERE_RADIUS * sinPhi * Math.sin(theta);
    let z = SPHERE_RADIUS * cosPhi;

    const flowAngle = noise3D(x * 0.22 + 100, y * 0.22 + 200, z * 0.22 + 300) * Math.PI * 2;
    const lockStrengthNoise = noise3D(x * 0.55 + 400, y * 0.45 + 500, z * 0.65 + 600);
    const lockStrength = Math.max(0, (lockStrengthNoise - 0.22) * 2.2);
    const detailAngle = noise3D(x * 0.9 + 700, y * 0.9 + 800, z * 0.9 + 900) * Math.PI * 2;
    const detailStrength = Math.max(0, (noise3D(x * 0.9 + 1000, y * 0.9 + 1100, z * 0.9 + 1200) - 0.4) * 1.3);
    const finalFlowAngle = flowAngle + detailAngle * detailStrength * 0.4;
    const randomRot = Math.random() * Math.PI * 2;
    const blend = lockStrength * 0.78;
    let rotAngle = randomRot * (1 - blend) + finalFlowAngle * blend;
    rotAngle += (Math.random() - 0.5) * 0.30 * (1 - lockStrength);

    const jitter = 0.08 * lockStrength;
    if (jitter > 0.002) {
      x += (Math.random() - 0.5) * jitter;
      y += (Math.random() - 0.5) * jitter;
      z += (Math.random() - 0.5) * jitter;
      const len = Math.sqrt(x * x + y * y + z * z);
      x = (x / len) * SPHERE_RADIUS;
      y = (y / len) * SPHERE_RADIUS;
      z = (z / len) * SPHERE_RADIUS;
    }

    const idx3 = i * 3;
    basePosArr[idx3] = x;
    basePosArr[idx3 + 1] = y;
    basePosArr[idx3 + 2] = z;

    const normal = new THREE.Vector3(x, y, z).normalize();
    normalArr[idx3] = normal.x;
    normalArr[idx3 + 1] = normal.y;
    normalArr[idx3 + 2] = normal.z;

    const arbitrary = Math.abs(normal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const tangentBase = new THREE.Vector3().crossVectors(arbitrary, normal).normalize();
    const bitangentBase = new THREE.Vector3().crossVectors(normal, tangentBase);
    const cosR = Math.cos(rotAngle);
    const sinR = Math.sin(rotAngle);
    const tangent = new THREE.Vector3()
      .addScaledVector(tangentBase, cosR)
      .addScaledVector(bitangentBase, sinR)
      .normalize();
    const bitangent = new THREE.Vector3().crossVectors(normal, tangent).normalize();

    tangentArr[idx3] = tangent.x;
    tangentArr[idx3 + 1] = tangent.y;
    tangentArr[idx3 + 2] = tangent.z;
    bitangentArr[idx3] = bitangent.x;
    bitangentArr[idx3 + 1] = bitangent.y;
    bitangentArr[idx3 + 2] = bitangent.z;

    // Keep the whole surface tufted as the ball turns.
    bendStateArr[2 * i] = 0.14 * Math.sin(finalFlowAngle);
    bendStateArr[2 * i + 1] = 0.14 * Math.cos(finalFlowAngle);
    const equatorFactor = 0.45 * sinPhi + 0.55 * lockStrength;
    const heightVar = 1.2 + Math.random() * 1.3;
    heightScaleArr[i] = heightVar * (0.59 + 0.43 * Math.min(1, equatorFactor));

    const isLongStrand = Math.random() < 0.0008;
    lengthScaleArr[i] = isLongStrand ? 1 + Math.random() * 1.2 : 0.5 + Math.random() * 0.5;
  }

  bladeGeo.setAttribute('aBasePos', new THREE.InstancedBufferAttribute(basePosArr, 3));
  bladeGeo.setAttribute('aNormal', new THREE.InstancedBufferAttribute(normalArr, 3));
  bladeGeo.setAttribute('aTangent', new THREE.InstancedBufferAttribute(tangentArr, 3));
  bladeGeo.setAttribute('aBitangent', new THREE.InstancedBufferAttribute(bitangentArr, 3));
  bladeGeo.setAttribute('aBendState', new THREE.InstancedBufferAttribute(bendStateArr, 2));
  bladeGeo.setAttribute('aHeightScale', new THREE.InstancedBufferAttribute(heightScaleArr, 1));
  bladeGeo.setAttribute('aLengthScale', new THREE.InstancedBufferAttribute(lengthScaleArr, 1));

  // Inner dark sphere fills any gaps between blades
  const darkGeo = new THREE.SphereGeometry(SPHERE_RADIUS - 0.05, 64, 64);
  const darkMat = new THREE.MeshBasicMaterial({ color: 0x0a1a06 });
  const darkSphere = new THREE.Mesh(darkGeo, darkMat);

  const ballGroup = new THREE.Group();
  ballGroup.add(mesh);
  ballGroup.add(darkSphere);
  scene.add(ballGroup);

  const tmpBase = new THREE.Color();
  const tmpTip = new THREE.Color();
  let smoothedAmp = 0;
  let zoom = 1;

  return {
    resize(width, height, pr) {
      renderer.setPixelRatio(Math.min(pr, 1.5));
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(0.31 / Math.min(1, camera.aspect)));
      camera.updateProjectionMatrix();
    },
    frame({ audio, settings: s, dt: delta }) {
      const level = (n: number) => Math.min(1, n * s.sensitivity);
      const { bass, sub, mid, treble } = audio.bands;
      smoothedAmp = ema(smoothedAmp, level(audio.level.rms * 3), 0.18, delta);
      uniforms.uTime.value += delta * s.speed * (0.8 + level(mid) * 2.4);
      uniforms.uFront.value += delta * s.speed * 5.4;
      uniforms.uPulse.value *= Math.exp(-delta * 2.6);
      if (beatHit(audio)) {
        uniforms.uFront.value = 0;
        uniforms.uPulse.value = level(beatStrength(audio));
      }
      const kick = level(audio.onsets.kick.envelope);
      uniforms.uWindAmplitude.value = 0.18 + level((sub + bass) / 2) * 0.44 + kick * 0.25;
      uniforms.uLengthMultiplier.value = 1.13 + smoothedAmp * 0.34;
      uniforms.uMotionClumpBoost.value = level(treble) * 0.37;
      // Expand on the attack, followed by the slower travelling gust.
      ballGroup.scale.setScalar(1 + 0.046 * kick);
      uniforms.uLight.value = 0.86 * smoothedAmp + uniforms.uPulse.value * 0.53 + 0.63 * kick;
      uniforms.uDew.value = level(audio.onsets.hat.envelope + 0.38 * treble);

      // Hue-shift base/tip colors
      const hueDelta = s.hueShift / 360;
      tmpBase.setHSL((baseHSL.h + hueDelta + 1) % 1, baseHSL.s, baseHSL.l);
      tmpTip.setHSL((tipHSL.h + hueDelta + 1) % 1, tipHSL.s, tipHSL.l);
      uniforms.uBaseColor.value.copy(tmpBase);
      uniforms.uTipColor.value.copy(tmpTip);
      darkMat.color.copy(tmpBase).multiplyScalar(0.22);

      // Auto-rotate, audio-boosted
      const rotSpeed = (0.15 + smoothedAmp * 0.6) * s.speed;
      ballGroup.rotation.y += delta * rotSpeed;
      ballGroup.rotation.x += delta * rotSpeed * 0.25;

      // Scale → camera distance (closer = larger ball)
      zoom = ema(zoom, s.scale, 0.08, delta);
      camera.position.z = 18.8 / zoom;

      renderer.render(scene, camera);
    },
    dispose() {
      bladeGeo.dispose();
      material.dispose();
      mesh.dispose();
      darkGeo.dispose();
      darkMat.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default MossBall;
