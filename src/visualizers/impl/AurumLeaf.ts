import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { beatStrength } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

const TENTACLE_COUNT = 8;
const CORE_LINES_PER_TENTACLE = 5;
const GLOW_LINES_PER_TENTACLE = 45;
const POINTS_PER_LINE = 150;
const PARTICLE_COUNT = 3100;
const STRANDS = TENTACLE_COUNT * (CORE_LINES_PER_TENTACLE + GLOW_LINES_PER_TENTACLE);
/** Strand points from t = ACTIVE_FROM / (POINTS_PER_LINE - 1) on share one time phase per strand. */
const ACTIVE_FROM = Math.ceil((POINTS_PER_LINE - 1) / 5);

const BASE_CAPSULE_RADIUS = 5.418;
const BASE_CAPSULE_LENGTH = 10.0;
const BASE_GROUP_SPACING = 4.0;
const BASE_SPREAD = 0.6223;
const BASE_TAPER = 4.248;
const BASE_CURL = 0.2625;
const BASE_WAVE_SPEED = 1.4;
const BASE_WRITHE_AMP = 1.4;
const BASE_PARTICLE_SPEED = 0.735;
const BASE_PARTICLE_ORBIT = 0.33;
const BASE_PARTICLE_SIZE = 0.04802;
const BASE_BLOOM_STRENGTH = 0.264;
const BASE_BLOOM_RADIUS = 0.516;
const BASE_BLOOM_THRESHOLD = 0.2;

const KICK_BLOOM_PEAK = 1.4;
const KICK_PARTICLE_PEAK = 2.5;
const KICK_BLOOM_TAU = 0.18;
const KICK_PARTICLE_TAU = 0.30;

type TentacleBase = {
  baseX: number;
  baseZ: number;
  phaseX: number;
  phaseY: number;
  phaseZ: number;
};

type StrandData = {
  core: boolean;
  tentacleIndex: number;
  localOffsetX: number;
  localOffsetZ: number;
  microPhase: number;
};

type ParticleData = {
  tentacleIndex: number;
  t: number;
  speed: number;
  angle: number;
  radiusBase: number;
  orbitSpeed: number;
};

const BLUR_X = new THREE.Vector2(1, 0);
const BLUR_Y = new THREE.Vector2(0, 1);

/**
 * UnrealBloomPass without its clears (every pass overwrites its whole target) and without its last
 * step, the additive blend of the bloom into the 4x MSAA scene target and the second resolve that
 * triggers: the output pass adds the bloom (renderTargetsHorizontal[0]) instead.
 */
class BloomPass extends UnrealBloomPass {
  private quad = new FullScreenQuad();

  constructor(resolution: THREE.Vector2, strength: number, radius: number, threshold: number) {
    super(resolution, strength, radius, threshold);
    // full-screen passes: no depth to test or write
    for (const m of [this.materialHighPassFilter, ...this.separableBlurMaterials, this.compositeMaterial]) {
      m.depthTest = false;
      m.depthWrite = false;
    }
  }

  render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    const draw = (material: THREE.Material, target: THREE.WebGLRenderTarget) => {
      this.quad.material = material;
      renderer.setRenderTarget(target);
      this.quad.render(renderer);
    };
    const high = this.highPassUniforms as Record<string, THREE.IUniform>;
    high.tDiffuse.value = readBuffer.texture;
    high.luminosityThreshold.value = this.threshold;
    draw(this.materialHighPassFilter, this.renderTargetBright);
    let input = this.renderTargetBright;
    for (let i = 0; i < this.nMips; i++) {
      const blur = this.separableBlurMaterials[i];
      blur.uniforms.colorTexture.value = input.texture;
      blur.uniforms.direction.value = BLUR_X;
      draw(blur, this.renderTargetsHorizontal[i]);
      blur.uniforms.colorTexture.value = this.renderTargetsHorizontal[i].texture;
      blur.uniforms.direction.value = BLUR_Y;
      draw(blur, this.renderTargetsVertical[i]);
      input = this.renderTargetsVertical[i];
    }
    const comp = this.compositeMaterial.uniforms;
    comp.bloomStrength.value = this.strength;
    comp.bloomRadius.value = this.radius;
    comp.bloomTintColors.value = this.bloomTintColors;
    draw(this.compositeMaterial, this.renderTargetsHorizontal[0]);
    renderer.autoClear = autoClear;
  }

  dispose() {
    super.dispose();
    this.quad.dispose();
  }
}

const AurumLeaf: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  let bassSmoothed = 0;
  let bloomImpulse = 0;
  let particleImpulse = 0;

  // ---- Renderer ----
  let DPR = Math.min(dpr, 1.0) * 0.8;
  const renderer = createRenderer(container, w, h, DPR, { antialias: false });
  renderer.setClearColor(0x000000, 1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  // ---- Scene ----
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, w / h, 0.1, 100);
  camera.position.set(0, 0, 25);

  const ambientLight = new THREE.AmbientLight(0xffffff, 0.8);
  scene.add(ambientLight);

  const masterGroup = new THREE.Group();
  scene.add(masterGroup);

  // ---- Post-processing ----
  const renderTarget = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples: 4,
    // nothing writes depth (every material is additive with depthWrite off), so no depth buffer to clear
    depthBuffer: false,
  });
  const composer = new EffectComposer(renderer, renderTarget);
  composer.addPass(new RenderPass(scene, camera));
  const bloomPass = new BloomPass(
    new THREE.Vector2(w, h),
    BASE_BLOOM_STRENGTH,
    BASE_BLOOM_RADIUS,
    BASE_BLOOM_THRESHOLD,
  );
  composer.addPass(bloomPass);
  // the output pass adds the bloom as UnrealBloomPass blended it (additive, premultiplied: rgb as is)
  const outputPass = new OutputPass();
  outputPass.uniforms.tBloom = { value: bloomPass.renderTargetsHorizontal[0].texture };
  // patch three's OutputShader; fail loudly (instead of silently losing the bloom) if it changes
  const patch = (src: string, from: string, to: string) => {
    if (!src.includes(from)) throw new Error(`AurumLeaf: OutputShader no longer contains "${from}"`);
    return src.replace(from, to);
  };
  outputPass.material.fragmentShader = patch(
    patch(outputPass.material.fragmentShader, 'uniform sampler2D tDiffuse;', 'uniform sampler2D tDiffuse;\nuniform sampler2D tBloom;'),
    'gl_FragColor = texture2D( tDiffuse, vUv );',
    'vec4 bloom = texture2D( tBloom, vUv );\ngl_FragColor = texture2D( tDiffuse, vUv );\ngl_FragColor.rgb += bloom.rgb;');
  composer.addPass(outputPass);

  // ---- Colors (base HSL cached for hue shifting) ----
  const baseCoreColor = new THREE.Color('#ffd500');
  const baseGlowColor = new THREE.Color('#ffbf52');
  const coreHSL = { h: 0, s: 0, l: 0 };
  const glowHSL = { h: 0, s: 0, l: 0 };
  baseCoreColor.getHSL(coreHSL);
  baseGlowColor.getHSL(glowHSL);
  const tmpCore = new THREE.Color();
  const tmpGlow = new THREE.Color();

  // ---- Materials ----
  // all strands are one draw: colour and opacity per vertex (core 0.4, glow 0.05), in creation order
  const lineMaterial = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const particleMaterial = new THREE.PointsMaterial({
    color: baseCoreColor.clone(),
    size: BASE_PARTICLE_SIZE,
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  // (the capsule this shape is measured from is not drawn: a fully metallic physical material lit
  // only by an ambient light reflects nothing, so under additive blending it added exactly zero)

  // ---- Tentacles ----
  const tentaclesBaseData: TentacleBase[] = [];
  const linesData: StrandData[] = [];

  const createStrand = (tentacleIndex: number, spread: number, core: boolean) => {
    linesData.push({
      core,
      tentacleIndex,
      localOffsetX: (Math.random() - 0.5) * spread,
      localOffsetZ: (Math.random() - 0.5) * spread,
      microPhase: Math.random() * 0.5,
    });
  };

  for (let r = 0; r < TENTACLE_COUNT; r++) {
    tentaclesBaseData.push({
      baseX: (Math.random() - 0.5) * BASE_GROUP_SPACING,
      baseZ: (Math.random() - 0.5) * BASE_GROUP_SPACING,
      phaseX: Math.random() * Math.PI * 2,
      phaseY: Math.random() * Math.PI * 2,
      phaseZ: Math.random() * Math.PI * 2,
    });
    for (let c = 0; c < CORE_LINES_PER_TENTACLE; c++) createStrand(r, 0.2, true);
    for (let l = 0; l < GLOW_LINES_PER_TENTACLE; l++) createStrand(r, BASE_SPREAD, false);
  }

  // all strands in one line strip, cut between strands by the primitive restart index (always on in WebGL2)
  const linePositions = new Float32Array(STRANDS * POINTS_PER_LINE * 3);
  const lineColors = new Float32Array(STRANDS * POINTS_PER_LINE * 4);
  const lineIndex = new Uint16Array(STRANDS * (POINTS_PER_LINE + 1));
  for (let d = 0, n = 0; d < STRANDS; d++) {
    for (let i = 0; i < POINTS_PER_LINE; i++) lineIndex[n++] = d * POINTS_PER_LINE + i;
    lineIndex[n++] = 0xffff;
  }
  const lineGeometry = new THREE.BufferGeometry();
  lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
  lineGeometry.setAttribute('color', new THREE.BufferAttribute(lineColors, 4));
  lineGeometry.setIndex(new THREE.BufferAttribute(lineIndex, 1));
  const lines = new THREE.Line(lineGeometry, lineMaterial);
  lines.frustumCulled = false;
  masterGroup.add(lines);
  let lineHue = NaN;
  const setLineColors = (core: THREE.Color, glow: THREE.Color) => {
    for (let d = 0; d < STRANDS; d++) {
      const { core: isCore } = linesData[d];
      const c = isCore ? core : glow;
      const a = isCore ? 0.4 : 0.05;
      for (let i = 0, o = d * POINTS_PER_LINE * 4; i < POINTS_PER_LINE; i++, o += 4) {
        lineColors[o] = c.r;
        lineColors[o + 1] = c.g;
        lineColors[o + 2] = c.b;
        lineColors[o + 3] = a;
      }
    }
    lineGeometry.attributes.color.needsUpdate = true;
  };

  // ---- Particles ----
  const particlesData: ParticleData[] = [];
  const particleGeometry = new THREE.BufferGeometry();
  const particlePositions = new Float32Array(PARTICLE_COUNT * 3);
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    particlesData.push({
      tentacleIndex: Math.floor(Math.random() * TENTACLE_COUNT),
      t: Math.random(),
      speed: (Math.random() * 0.8 + 0.2) * 0.002,
      angle: Math.random() * Math.PI * 2,
      radiusBase: Math.random(),
      orbitSpeed: (Math.random() - 0.5) * 2.0,
    });
  }
  particleGeometry.setAttribute('position', new THREE.BufferAttribute(particlePositions, 3));
  const particles = new THREE.Points(particleGeometry, particleMaterial);
  masterGroup.add(particles);

  // ---- Tentacle position helper ----
  const totalHeight = BASE_CAPSULE_LENGTH + BASE_CAPSULE_RADIUS * 2;
  const startY = -totalHeight / 2 + 0.5;
  const endY = totalHeight / 2 - 0.5;
  const lineLength = endY - startY;
  const CURL0 = startY * BASE_CURL;
  const CURL_STEP = lineLength / (POINTS_PER_LINE - 1) * BASE_CURL;

  // per strand point: everything that depends only on t (the curl angles of the writhe are fixed)
  const pointY = new Float64Array(POINTS_PER_LINE);
  const pointEnv = new Float64Array(POINTS_PER_LINE);
  const pointTaper = new Float64Array(POINTS_PER_LINE);
  const curlSC = new Float64Array(POINTS_PER_LINE * 8);
  for (let i = 0; i < POINTS_PER_LINE; i++) {
    const t = i / (POINTS_PER_LINE - 1);
    const y = startY + t * lineLength;
    const curl = y * BASE_CURL;
    pointY[i] = y;
    pointEnv[i] = Math.sin(t * Math.PI);
    pointTaper[i] = Math.min(Math.pow(t * BASE_TAPER, 2.0), 1.0) * Math.min(Math.pow((1.0 - t) * BASE_TAPER, 2.0), 1.0);
    const angles = [curl, curl * 0.5, curl * 0.8, curl * 0.4];
    for (let k = 0; k < 4; k++) {
      curlSC[i * 8 + k * 2] = Math.sin(angles[k]);
      curlSC[i * 8 + k * 2 + 1] = Math.cos(angles[k]);
    }
  }

  const getTentaclePosition = (
    tentacleIndex: number,
    t: number,
    time: number,
    microPhase: number,
    writheAmp: number,
    waveSpeed: number,
    out: { x: number; y: number; z: number },
  ) => {
    const base = tentaclesBaseData[tentacleIndex];
    const y = startY + t * lineLength;
    const activePhase = microPhase * Math.min(t * 5.0, 1.0);
    const timePhase = (time + activePhase) * waveSpeed;
    const curl = y * BASE_CURL;
    const yEnvelope = Math.sin(t * Math.PI);

    const xOffset =
      Math.sin(curl + timePhase + base.phaseX) * writheAmp +
      Math.sin(curl * 0.5 - timePhase * 0.7 + base.phaseY) * (writheAmp * 0.5);
    const zOffset =
      Math.cos(curl * 0.8 + timePhase * 1.1 + base.phaseZ) * writheAmp +
      Math.cos(curl * 0.4 - timePhase * 0.5 + base.phaseX) * (writheAmp * 0.5);

    out.x = (base.baseX + xOffset) * yEnvelope;
    out.y = y;
    out.z = (base.baseZ + zOffset) * yEnvelope;
  };

  // ---- Animation loop ----
  let elapsed = 0;
  const posOut = { x: 0, y: 0, z: 0 };

  return {
    resize(width, height, d) {
      if (width === 0 || height === 0) return;
      DPR = Math.min(d, 1.0) * 0.8;
      renderer.setPixelRatio(DPR);
      composer.setPixelRatio(DPR);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height);
      composer.setSize(width, height);
      bloomPass.setSize(width, height);
    },
    frame({ audio, settings: s, dt }) {
      elapsed += dt;

      // --- Audio: bass band (60-250Hz) ---
      const freqData = audio.spectrum({ fftSize: 2048, smoothing: 0.7 });
      const freqBins = freqData.length;
      const sampleRate = audio.sampleRate;
      const binHz = sampleRate / 2048;
      const bassLo = Math.max(1, Math.floor(60 / binHz));
      const bassHi = Math.min(Math.ceil(250 / binHz), freqBins);
      let bassSum = 0;
      for (let i = bassLo; i < bassHi; i++) bassSum += freqData[i];
      const bassRaw = bassHi > bassLo ? bassSum / ((bassHi - bassLo) * 255) : 0;
      bassSmoothed += (bassRaw - bassSmoothed) * 0.15;

      // --- Kick: heard beats (accents as fallback) ---
      const kick = beatStrength(audio);
      if (kick > 0) {
        bloomImpulse = Math.max(bloomImpulse, kick * (KICK_BLOOM_PEAK - BASE_BLOOM_STRENGTH));
        particleImpulse = Math.max(particleImpulse, kick * (KICK_PARTICLE_PEAK - BASE_PARTICLE_SPEED));
      }
      bloomImpulse *= Math.exp(-dt / KICK_BLOOM_TAU);
      particleImpulse *= Math.exp(-dt / KICK_PARTICLE_TAU);

      // --- Effective parameters ---
      const effectiveWriteAmp = BASE_WRITHE_AMP + bassSmoothed * s.sensitivity * 3.5;
      const effectiveWaveSpeed = BASE_WAVE_SPEED * s.speed;
      const effectiveParticleSpeed =
        (BASE_PARTICLE_SPEED + particleImpulse * s.sensitivity) * s.speed;
      bloomPass.strength = BASE_BLOOM_STRENGTH + bloomImpulse * s.sensitivity;

      // --- Hue shift (reset-and-rotate to avoid offsetHSL compounding) ---
      const hueDelta = s.hueShift / 360;
      tmpCore.setHSL(((coreHSL.h + hueDelta) % 1 + 1) % 1, coreHSL.s, coreHSL.l);
      tmpGlow.setHSL(((glowHSL.h + hueDelta) % 1 + 1) % 1, glowHSL.s, glowHSL.l);
      particleMaterial.color.copy(tmpCore);
      if (s.hueShift !== lineHue) {
        lineHue = s.hueShift;
        setLineColors(tmpCore, tmpGlow);
      }

      // --- Scale & auto-rotate ---
      masterGroup.scale.setScalar(s.scale);
      masterGroup.rotation.y += dt * 0.14;

      // --- Update lines ---
      const wa = effectiveWriteAmp, wh = effectiveWriteAmp * 0.5;
      for (let d = 0; d < linesData.length; d++) {
        const data = linesData[d];
        const base = tentaclesBaseData[data.tentacleIndex];
        const off = d * POINTS_PER_LINE * 3;
        // up to t = 0.2 every writhe angle grows linearly along the strand (curl and time phase), so
        // each sine/cosine pair is a unit vector rotated by a fixed step per point
        const t0 = elapsed * effectiveWaveSpeed;
        const dt0 = data.microPhase * 5 / (POINTS_PER_LINE - 1) * effectiveWaveSpeed;
        const q1 = CURL0 + t0 + base.phaseX, q2 = CURL0 * 0.5 - t0 * 0.7 + base.phaseY;
        const q3 = CURL0 * 0.8 + t0 * 1.1 + base.phaseZ, q4 = CURL0 * 0.4 - t0 * 0.5 + base.phaseX;
        let s1 = Math.sin(q1), c1 = Math.cos(q1), s2 = Math.sin(q2), c2 = Math.cos(q2);
        let s3 = Math.sin(q3), c3 = Math.cos(q3), s4 = Math.sin(q4), c4 = Math.cos(q4);
        const r1 = CURL_STEP + dt0, r2 = CURL_STEP * 0.5 - dt0 * 0.7, r3 = CURL_STEP * 0.8 + dt0 * 1.1, r4 = CURL_STEP * 0.4 - dt0 * 0.5;
        const rs1 = Math.sin(r1), rc1 = Math.cos(r1), rs2 = Math.sin(r2), rc2 = Math.cos(r2);
        const rs3 = Math.sin(r3), rc3 = Math.cos(r3), rs4 = Math.sin(r4), rc4 = Math.cos(r4);
        for (let i = 0; i < ACTIVE_FROM; i++) {
          const env = pointEnv[i], taper = pointTaper[i];
          const o = off + i * 3;
          linePositions[o] = (base.baseX + s1 * wa + s2 * wh) * env + data.localOffsetX * taper;
          linePositions[o + 1] = pointY[i];
          linePositions[o + 2] = (base.baseZ + c3 * wa + c4 * wh) * env + data.localOffsetZ * taper;
          let n = c1 * rc1 - s1 * rs1; s1 = s1 * rc1 + c1 * rs1; c1 = n;
          n = c2 * rc2 - s2 * rs2; s2 = s2 * rc2 + c2 * rs2; c2 = n;
          n = c3 * rc3 - s3 * rs3; s3 = s3 * rc3 + c3 * rs3; c3 = n;
          n = c4 * rc4 - s4 * rs4; s4 = s4 * rc4 + c4 * rs4; c4 = n;
        }
        // from t = 0.2 on the time phase is constant, so the angle-sum rule splits every writhe term
        // into the fixed curl terms (curlSC) and four phase terms per strand
        const tp = (elapsed + data.microPhase) * effectiveWaveSpeed;
        const p1 = tp + base.phaseX, p2 = -tp * 0.7 + base.phaseY, p3 = tp * 1.1 + base.phaseZ, p4 = -tp * 0.5 + base.phaseX;
        s1 = Math.sin(p1); c1 = Math.cos(p1); s2 = Math.sin(p2); c2 = Math.cos(p2);
        s3 = Math.sin(p3); c3 = Math.cos(p3); s4 = Math.sin(p4); c4 = Math.cos(p4);
        for (let i = ACTIVE_FROM; i < POINTS_PER_LINE; i++) {
          const k = i * 8;
          // sin(a + b) = sin a cos b + cos a sin b, cos(a + b) = cos a cos b - sin a sin b
          const xOffset = (curlSC[k] * c1 + curlSC[k + 1] * s1) * wa + (curlSC[k + 2] * c2 + curlSC[k + 3] * s2) * wh;
          const zOffset = (curlSC[k + 5] * c3 - curlSC[k + 4] * s3) * wa + (curlSC[k + 7] * c4 - curlSC[k + 6] * s4) * wh;
          const env = pointEnv[i], taper = pointTaper[i];
          const o = off + i * 3;
          linePositions[o] = (base.baseX + xOffset) * env + data.localOffsetX * taper;
          linePositions[o + 1] = pointY[i];
          linePositions[o + 2] = (base.baseZ + zOffset) * env + data.localOffsetZ * taper;
        }
      }
      lineGeometry.attributes.position.needsUpdate = true;

      // --- Update particles ---
      for (let i = 0; i < PARTICLE_COUNT; i++) {
        const p = particlesData[i];
        p.t -= p.speed * effectiveParticleSpeed;
        if (p.t < 0.0) {
          p.t = 1.0;
          p.tentacleIndex = Math.floor(Math.random() * TENTACLE_COUNT);
        }
        getTentaclePosition(
          p.tentacleIndex,
          p.t,
          elapsed,
          0,
          effectiveWriteAmp,
          effectiveWaveSpeed,
          posOut,
        );
        p.angle += p.orbitSpeed * 0.02;
        const bottomTaper = Math.min(Math.pow(p.t * BASE_TAPER, 2.0), 1.0);
        const topTaper = Math.min(Math.pow((1.0 - p.t) * BASE_TAPER, 2.0), 1.0);
        const groupTaper = bottomTaper * topTaper;
        const yEnvelope = Math.sin(p.t * Math.PI);
        const currentRadius = p.radiusBase * BASE_PARTICLE_ORBIT * yEnvelope * groupTaper;
        particlePositions[i * 3] = posOut.x + Math.sin(p.angle) * currentRadius;
        particlePositions[i * 3 + 1] = posOut.y;
        particlePositions[i * 3 + 2] = posOut.z + Math.cos(p.angle) * currentRadius;
      }
      particleGeometry.attributes.position.needsUpdate = true;

      composer.render();
    },
    dispose() {
      lineGeometry.dispose();
      lineMaterial.dispose();
      particleGeometry.dispose();
      particleMaterial.dispose();
      for (const pass of composer.passes) pass.dispose();
      composer.dispose();
      renderTarget.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default AurumLeaf;
