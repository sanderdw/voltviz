import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { createRenderer, disposeRenderer } from '../lib/three';
import { beatHit, beatStrength, ema } from '../lib/audio';
import type { VisualizerFactory } from '../runtime/types';

/* ── Noise helpers ───────────────────────────────────────────── */
function hash(n: number) {
  return Math.abs((Math.sin(n) * 43758.5453123) % 1);
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** hash() of the lattice keys in [-HASH_SPAN, HASH_SPAN), computed once: the noise only needs integers. */
const HASH_SPAN = 1 << 14;
const hashTable = new Float64Array(2 * HASH_SPAN);
for (let i = 0; i < hashTable.length; i++) hashTable[i] = hash(i - HASH_SPAN);
const latticeHash = (n: number) => (n >= -HASH_SPAN && n < HASH_SPAN ? hashTable[n + HASH_SPAN] : hash(n));

function noise3(x: number, y: number, z: number) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  // corner hashes of (ix + a) + (iy + b) * 57 + (iz + c) * 113: integers, so the offsets add exactly
  const n = ix + iy * 57 + iz * 113;
  return lerp(
    lerp(lerp(latticeHash(n), latticeHash(n + 1), ux), lerp(latticeHash(n + 57), latticeHash(n + 58), ux), uy),
    lerp(lerp(latticeHash(n + 113), latticeHash(n + 114), ux), lerp(latticeHash(n + 170), latticeHash(n + 171), ux), uy),
    uz
  );
}

function fbm(x: number, y: number, z: number, oct = 3) {
  let v = 0, a = 0.35, f = 1.5;
  for (let i = 0; i < oct; i++) {
    v += (noise3(x * f, y * f, z * f) * 2 - 1) * a;
    a *= 0.5;
    f *= 2;
  }
  return v;
}

/* ── Cell generation (icosahedron dual → hex grid) ───────────── */
type Cell = { center: THREE.Vector3; verts2d: [number, number][] };

const _wup = new THREE.Vector3(0, 1, 0);

function tangentFrame(center: THREE.Vector3) {
  const outward = center.clone();
  const north = _wup.clone().sub(outward.clone().multiplyScalar(_wup.dot(outward)));
  if (north.lengthSq() < 1e-6) north.set(1, 0, 0);
  north.normalize();
  const east = north.clone().cross(outward).normalize();
  return { outward, north, east };
}

function buildCells(detail: number): Cell[] {
  const geo = new THREE.IcosahedronGeometry(1, detail);
  const pos = geo.attributes.position;
  const N = pos.count;

  const tv = Array.from({ length: N }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(pos, i).normalize());

  const fc: THREE.Vector3[] = [];
  for (let i = 0; i < N; i += 3)
    fc.push(tv[i].clone().add(tv[i + 1]).add(tv[i + 2]).divideScalar(3).normalize());

  const keyMap = new Map<string, number>();
  const uv: THREE.Vector3[] = [];
  const ui: number[] = [];
  for (let i = 0; i < N; i++) {
    const v = tv[i];
    const k = `${(v.x * 1e5 + 0.5 | 0)},${(v.y * 1e5 + 0.5 | 0)},${(v.z * 1e5 + 0.5 | 0)}`;
    let idx = keyMap.get(k);
    if (idx === undefined) { idx = uv.length; uv.push(v.clone()); keyMap.set(k, idx); }
    ui[i] = idx;
  }

  const vf: Set<number>[] = uv.map(() => new Set());
  for (let i = 0; i < N; i++) vf[ui[i]].add(i / 3 | 0);

  const cells: Cell[] = [];
  for (let vi = 0; vi < uv.length; vi++) {
    const center = uv[vi];
    const fis = Array.from(vf[vi]);
    if (fis.length < 3) continue;
    const { north, east } = tangentFrame(center);
    const pts = fis.map(fi => fc[fi]);
    pts.sort((a, b) => {
      const da = a.clone().sub(center), db = b.clone().sub(center);
      return Math.atan2(da.dot(north), da.dot(east)) - Math.atan2(db.dot(north), db.dot(east));
    });
    const verts2d: [number, number][] = pts.map(p => {
      const d = p.clone().sub(center);
      return [d.dot(east), d.dot(north)];
    });
    cells.push({ center, verts2d });
  }

  geo.dispose();
  return cells;
}

/* ── Biome helpers ───────────────────────────────────────────── */
const TERRAIN_H: [number, number] = [0.001, 0.130];
const OCEAN_H: [number, number] = [0.010, 0.018];

function isOcean(v: THREE.Vector3): boolean {
  return fbm(v.x * 2.1, v.y * 2.1, v.z * 2.1) <= 0.08;
}

function rnd(a: number, b: number) { return a + Math.random() * (b - a); }

/* ── Constants ───────────────────────────────────────────────── */
const SEA_RADIUS = 0.99;
const RADIUS = 1.0;
const CLOUD_RADIUS = 1.125;
const CLOUD_H = 0.020;
const CLOUD_THRESHOLD = 0.29;

/** Map scale slider (0.5–3.0) to icosahedron detail (12–32). */
function scaleToDetail(scale: number): number {
  return Math.round(12 + (Math.max(0.5, Math.min(3.0, scale)) - 0.5) * 8);
}

/** A cloud hex: its cell centre and its vertices in the merged cloud geometry. */
type CloudEntry = { nx: number; ny: number; nz: number; start: number; count: number };

const HexGlobe: VisualizerFactory = ({ container, width: w, height: h, dpr, settings }) => {
  // --- Three.js Setup ---
  const renderer = createRenderer(container, w, h, dpr, { antialias: true });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#01030b');

  // --- Starfield background ---
  const starCount = 1500;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i++) {
    const r = 30 + Math.random() * 40;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
    starPos[i * 3 + 2] = r * Math.cos(phi);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  const starMat = new THREE.PointsMaterial({ color: '#adc9ff', size: 0.065, sizeAttenuation: true });
  scene.add(new THREE.Points(starGeo, starMat));

  const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 100);
  const frameGlobe = () => {
    camera.position.z = Math.hypot(1.16, 3.12 / Math.min(1, camera.aspect));
  };
  frameGlobe();
  camera.lookAt(0, 0, 0);

  // --- Post Processing ---
  const renderPass = new RenderPass(scene, camera);
  const bloomPass = new UnrealBloomPass(new THREE.Vector2(w, h), 0.35, 0.6, 0.75);
  const outputPass = new OutputPass();

  const composer = new EffectComposer(renderer);
  composer.addPass(renderPass);
  composer.addPass(bloomPass);
  composer.addPass(outputPass);

  // --- Lights ---
  const ambient = new THREE.HemisphereLight('#bbcfff', '#786388', 0.44);
  scene.add(ambient);
  const dirLight = new THREE.DirectionalLight('#fffefb', 2.5);
  dirLight.position.set(7, 5, 4);
  Object.assign(dirLight.shadow.camera, { left: -1.25, right: 1.25, top: 1.25, bottom: -1.25 });
  dirLight.shadow.normalBias = 0.004;
  dirLight.castShadow = true;
  scene.add(dirLight);
  const rim = new THREE.DirectionalLight('#68dfff', 2);
  rim.position.set(-5, 2, -6);
  scene.add(rim);

  // The atmosphere sits behind the tiles. Match its projected size to
  // the planet, keeping the foreground faces and their gaps crisp.
  const airGeometry = new THREE.PlaneGeometry(3.6, 3.6);
  const airMaterial = new THREE.ShaderMaterial({
    depthWrite: false, transparent: true, blending: THREE.AdditiveBlending,
    uniforms: { tint: { value: rim.color }, power: { value: 1 } },
    vertexShader: `
      varying vec2 p;
      void main() {
        p = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec2 p;
      uniform vec3 tint;
      uniform float power;
      void main() {
        float altitude = max(0., length(p) - 1.04);
        float glow = 0.42 * exp(-altitude * 21.) + 0.07 * exp(-altitude * 6.);
        gl_FragColor = vec4(tint * power * glow * (1. + 0.46 * p.y), 1.);
      }`,
  });
  const air = new THREE.Mesh(airGeometry, airMaterial);
  scene.add(air);

  // --- Build Globe ---
  const group = new THREE.Group();
  scene.add(group);

  // Sea material (animated shader, shared across globe rebuilds)
  let seaUniforms: Record<string, { value: number }> | null = null;
  const seaMat = new THREE.MeshLambertMaterial({ emissive: '#004bc5', emissiveIntensity: 0.1 });
  seaMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
    shader.uniforms.uAudio = { value: 0 };
    seaUniforms = shader.uniforms as Record<string, { value: number }>;

    shader.vertexShader = 'uniform float uTime;\nuniform float uAudio;\nvarying float vWave;\n' + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      float wave = sin(position.x * 8.0 + uTime * 1.2) * cos(position.z * 8.0 + uTime * 0.9)
                   + sin(position.y * 8.0 + uTime * 0.7) * 0.5;
      vWave = wave;
      transformed += normalize(position) * wave * (0.012 + uAudio * 0.021);`
    );

    shader.fragmentShader = 'varying float vWave;\nuniform float uHueShift;\n' + shader.fragmentShader;
    shader.uniforms.uHueShift = { value: 0 };
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <color_fragment>',
      `#include <color_fragment>
      float t = clamp(vWave * 0.46 + 0.33, 0.0, 1.0);
      // Convert base colors to HSL-shifted equivalents via hue rotation
      float cs = cos(uHueShift * 6.28318);
      float sn = sin(uHueShift * 6.28318);
      mat3 hueRot = mat3(
        0.299+0.701*cs+0.168*sn, 0.587-0.587*cs+0.330*sn, 0.114-0.114*cs-0.497*sn,
        0.299-0.299*cs-0.328*sn, 0.587+0.413*cs+0.035*sn, 0.114-0.114*cs+0.292*sn,
        0.299-0.300*cs+1.250*sn, 0.587-0.588*cs-1.050*sn, 0.114+0.886*cs-0.203*sn
      );
      vec3 dark  = hueRot * vec3(0.003, 0.055, 0.38);
      vec3 light = hueRot * vec3(0.025, 0.72, 0.77);
      diffuseColor.rgb = mix(dark, light, t);`
    );
  };

  // Cloud material, shared by all cloud hexes
  const cloudMat = new THREE.MeshStandardMaterial({
    color: '#ffffff', metalness: 0.28, roughness: 0.8,
    emissive: '#5f9aff', emissiveIntensity: 0.13
  });

  // Terrain material (height coloring, shared across globe rebuilds)
  const terrainMat = new THREE.MeshPhongMaterial();
  terrainMat.onBeforeCompile = (shader) => {
    const decl = 'varying float vIsTop;\nvarying vec3 vObjPos;\nuniform float uHueShift;\n';
    shader.uniforms.uHueShift = { value: 0 };
    shader.vertexShader = decl + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vIsTop   = step(0.7, dot(normalize(normal), normalize(position)));
      vObjPos  = position;`
    );
    shader.fragmentShader = decl + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <color_fragment>',
      `#include <color_fragment>
      float h = clamp((length(vObjPos) - 1.0) / 0.13, 0.0, 1.0);
      h = smoothstep(0.28, 0.83, h);

      float cs = cos(uHueShift * 6.28318);
      float sn = sin(uHueShift * 6.28318);
      mat3 hueRot = mat3(
        0.299+0.701*cs+0.168*sn, 0.587-0.587*cs+0.330*sn, 0.114-0.114*cs-0.497*sn,
        0.299-0.299*cs-0.328*sn, 0.587+0.413*cs+0.035*sn, 0.114-0.114*cs+0.292*sn,
        0.299-0.300*cs+1.250*sn, 0.587-0.588*cs-1.050*sn, 0.114+0.886*cs-0.203*sn
      );

      vec3 c0 = hueRot * vec3(0.737, 0.486, 0.11);
      vec3 c1 = hueRot * vec3(0.24, 0.75, 0.08);
      vec3 c2 = hueRot * vec3(0.035, 0.24, 0.065);
      vec3 c3 = vec3(1.0, 1.0, 1.0);
      float s = h * 3.0;
      vec3 topColor = s < 1.0 ? mix(c0, c1, s)
                    : s < 2.0 ? mix(c1, c2, s - 1.0)
                    :           mix(c2, c3, s - 2.0);
      vec3 sideColor = hueRot * vec3(0.37, 0.19, 0.045);
      diffuseColor.rgb = mix(sideColor, topColor, vIsTop);`
    );
  };

  // Store shader reference for terrain uniforms access
  terrainMat.onBeforeCompile = ((origCompile) => {
    return (shader: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => {
      origCompile(shader, r);
      terrainMat.userData.shader = shader;
    };
  })(terrainMat.onBeforeCompile);

  /**
   * Build the hex cells (sea, terrain, clouds) for an icosahedron detail level. Only this
   * geometry is rebuilt when the scale slider changes the detail.
   */
  const buildGlobe = (detail: number) => {
    const cells = buildCells(detail);
    const seaGeos: THREE.BufferGeometry[] = [];
    const terrainGeos: THREE.BufferGeometry[] = [];
    const cloudGeos: THREE.BufferGeometry[] = [];
    const clouds: CloudEntry[] = [];
    const tmp = new THREE.Vector3(1, 1, 1);

    for (const { center, verts2d } of cells) {
      const { outward, north, east } = tangentFrame(center);
      const basis = new THREE.Matrix4().makeBasis(east, north, outward);
      const quat = new THREE.Quaternion().setFromRotationMatrix(basis);

      const makeGeo = (r: number, ht: number) => {
        const shape = new THREE.Shape();
        verts2d.forEach(([x, y], i) => { i === 0 ? shape.moveTo(x * r, y * r) : shape.lineTo(x * r, y * r); });
        shape.closePath();
        const geo = new THREE.ExtrudeGeometry(shape, { depth: ht, bevelEnabled: false });
        geo.applyMatrix4(new THREE.Matrix4().compose(center.clone().multiplyScalar(r), quat, tmp));
        return geo;
      };

      const ocean = isOcean(center);
      seaGeos.push(makeGeo(SEA_RADIUS, rnd(...OCEAN_H)));

      const fbmScale = 5;
      if (!ocean) {
        const n = fbm(center.x * fbmScale, center.y * fbmScale, center.z * fbmScale, 4);
        const t = (n + 1) * 0.5;
        const ht = TERRAIN_H[0] + t * (TERRAIN_H[1] - TERRAIN_H[0]);
        terrainGeos.push(makeGeo(RADIUS, ht));
      }

      // Clouds: one hex per cell, shown per frame through the merged mesh's index
      const cgeo = makeGeo(CLOUD_RADIUS, CLOUD_H);
      cloudGeos.push(cgeo);
      const count = cgeo.attributes.position.count;
      const prev = clouds[clouds.length - 1];
      clouds.push({ nx: center.x, ny: center.y, nz: center.z, start: prev ? prev.start + prev.count : 0, count });
    }

    // Clouds: a single merged mesh (one draw instead of one per hex, also in the shadow pass) whose
    // index lists the vertices of the visible hexes
    const cloudMerged = mergeGeometries(cloudGeos);
    cloudGeos.forEach(g => g.dispose());
    const cloudIndex = new THREE.BufferAttribute(new Uint32Array(cloudMerged.attributes.position.count), 1);
    cloudMerged.setIndex(cloudIndex);
    cloudMerged.setDrawRange(0, 0);
    const cloudMesh = new THREE.Mesh(cloudMerged, cloudMat);
    cloudMesh.castShadow = true;
    cloudMesh.frustumCulled = false;
    group.add(cloudMesh);
    const shown = new Uint8Array(clouds.length);
    /** Shows the hexes for which `visible` is true; uploads the index only when that changed. */
    const showClouds = (visible: (c: CloudEntry) => boolean) => {
      let changed = false;
      for (let i = 0; i < clouds.length; i++) {
        const v = visible(clouds[i]) ? 1 : 0;
        if (v !== shown[i]) { shown[i] = v; changed = true; }
      }
      if (!changed) return;
      const idx = cloudIndex.array as Uint32Array;
      let n = 0;
      for (let i = 0; i < clouds.length; i++) {
        if (!shown[i]) continue;
        const { start, count } = clouds[i];
        for (let k = 0; k < count; k++) idx[n++] = start + k;
      }
      cloudMerged.setDrawRange(0, n);
      cloudIndex.clearUpdateRanges();
      cloudIndex.addUpdateRange(0, n);
      cloudIndex.needsUpdate = true;
    };

    // Sea: single merged mesh with animated shader
    const seaMerged = mergeGeometries(seaGeos);
    seaGeos.forEach(g => g.dispose());
    const seaMesh = new THREE.Mesh(seaMerged, seaMat);
    seaMesh.receiveShadow = true;
    group.add(seaMesh);

    // Terrain: single merged mesh with height coloring
    let terrainMerged: THREE.BufferGeometry | null = null;
    if (terrainGeos.length > 0) {
      terrainMerged = mergeGeometries(terrainGeos);
      terrainGeos.forEach(g => g.dispose());
      const terrainMesh = new THREE.Mesh(terrainMerged, terrainMat);
      terrainMesh.castShadow = true;
      terrainMesh.receiveShadow = true;
      group.add(terrainMesh);
    }

    return {
      detail,
      showClouds,
      dispose() {
        group.clear();
        seaMerged.dispose();
        terrainMerged?.dispose();
        cloudMerged.dispose();
      },
    };
  };

  let globe = buildGlobe(scaleToDetail(settings.scale));
  let sunlight = 0;
  let spin = 0, seaTime = 0, drift = 0, pulse = 0, cloudEnergy = 0;
  group.rotation.z = -0.21;

  return {
    resize(width, height, pr) {
      renderer.setPixelRatio(pr);
      composer.setPixelRatio(pr);
      renderer.setSize(width, height);
      composer.setSize(width, height);
      camera.aspect = width / height;
      frameGlobe();
      camera.updateProjectionMatrix();
    },
    frame({ audio, settings: s, dt }) {
      // Scale slider → icosahedron detail: rebuild only the globe geometry
      const detail = scaleToDetail(s.scale);
      if (detail !== globe.detail) {
        globe.dispose();
        globe = buildGlobe(detail);
      }

      const level = (v: number) => Math.min(1, v * s.sensitivity);
      const { bass, sub, mid, highMid, treble } = audio.bands;
      const delta = dt * s.speed;
      spin = ema(spin, level((bass + sub) * 0.5), 0.12, dt);
      cloudEnergy = ema(cloudEnergy, level((highMid + treble) * 0.5), 0.04, dt);
      pulse *= Math.exp(-dt * 7);
      if (beatHit(audio)) pulse = level(beatStrength(audio));
      group.rotation.y += delta * (0.15 + spin * 0.24);
      group.scale.setScalar(1 + 0.025 * pulse);
      air.scale.copy(group.scale);
      rim.color.setHSL(0.55 + s.hueShift / 360, 0.93, 0.52);
      // Follow sustained notes between drum hits, including music without a pulse.
      sunlight = ema(sunlight, level(audio.level.rms * 3), 0.18, dt);
      dirLight.intensity = 1.35 + 1.7 * sunlight;
      rim.intensity = 1.5 + sunlight + pulse * 1.8;
      airMaterial.uniforms.power.value = 0.48 + 0.94 * sunlight + pulse + cloudEnergy * 0.6;
      seaTime += delta;
      if (seaUniforms) {
        seaUniforms.uTime.value = seaTime;
        seaUniforms.uAudio.value = level(mid);
        seaUniforms.uHueShift.value = s.hueShift / 360;
      }
      if (terrainMat.userData.shader) {
        terrainMat.userData.shader.uniforms.uHueShift.value = s.hueShift / 360;
      }

      // Rotate a coherent cloud field independently of the planet.
      drift += delta * (0.04 + cloudEnergy * 0.12);
      const cosD = Math.cos(drift), sinD = Math.sin(drift);
      const thresholdShift = cloudEnergy * 0.09;
      globe.showClouds(({ nx, ny, nz }) => {
        const rx = nx * cosD - nz * sinD, rz = nx * sinD + nz * cosD;
        return fbm(rx * 2.4, ny * 2.4, rz * 2.4, 4) > CLOUD_THRESHOLD - thresholdShift;
      });

      composer.render();
    },
    dispose() {
      globe.dispose();
      seaMat.dispose();
      terrainMat.dispose();
      cloudMat.dispose();
      starGeo.dispose();
      dirLight.shadow.dispose();
      airGeometry.dispose();
      airMaterial.dispose();
      starMat.dispose();
      for (const pass of composer.passes) pass.dispose();
      composer.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default HexGlobe;
