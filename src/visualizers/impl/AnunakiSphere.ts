import * as THREE from 'three';
import { beatHit, beatStrength, ema } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

// Compile-time loop counts (they never change), so the fold loop can be unrolled
const MAX_STEPS = 148;
const FOLD_STEPS = 6;

const vertexShader = `
  void main() {
    gl_Position = vec4(position, 1.0);
  }
`;

const fragmentShader = `
  precision highp float;

  uniform vec2 uResolution;
  uniform float uSpin;
  uniform float uPulse;
  uniform float uLightPhase;
  #define MAX_STEPS ${MAX_STEPS}
  #define FOLD_STEPS ${FOLD_STEPS}
  uniform float uKifsScale;
  uniform float uKifsOffset;
  uniform float uTextureScale;
  uniform float uBrightness;
  uniform float uSphereRadius;
  uniform float uInnerRadius;
  uniform vec3 uSphereCenter;
  uniform vec3 uBaseColor;
  uniform float uZoom;
  uniform vec3 uReflectionAxes[MAX_STEPS];

  mat2 rotate2D(float angle) {
    float s = sin(angle);
    float c = cos(angle);
    return mat2(c, -s, s, c);
  }

  vec2 intersectSphere(vec3 rayOrigin, vec3 rayDir, vec3 center, float radius) {
    vec3 oc = rayOrigin - center;
    float b = dot(oc, rayDir);
    float c = dot(oc, oc) - radius * radius;
    float h = b * b - c;
    if (h < 0.0) return vec2(-1.0);
    h = sqrt(h);
    return vec2(-b - h, -b + h);
  }

  void main() {
    vec2 uvCenter = (2.0 * gl_FragCoord.xy - uResolution.xy) / min(uResolution.x, uResolution.y);

    vec3 rayOriginWorld = vec3(0.0, 0.0, 0.0);
    vec3 rayDirectionWorld = normalize(vec3(uvCenter * uZoom, -1.0));

    vec3 localRayOrigin = rayOriginWorld - uSphereCenter;
    vec3 localRayDirection = rayDirectionWorld;

    vec2 hitOuter = intersectSphere(localRayOrigin, localRayDirection, vec3(0.0), uSphereRadius);

    // Projected radius of a sphere seen from the camera, in screen coordinates.
    float radius = uSphereRadius / sqrt(dot(localRayOrigin, localRayOrigin) - uSphereRadius*uSphereRadius);
    float r = length(uvCenter) * uZoom / radius;
    float rim = abs(1.0 - r);
    vec3 light = sqrt(uBaseColor / 3.0);
    vec3 aura = light * (0.13 + 0.17 * uPulse) * exp(-rim * 10.);
    if (hitOuter.x < 0.0) {
      gl_FragColor = vec4(aura, 1.0);
      return;
    }

    float tStart = max(0.0, hitOuter.x);
    float tEnd = hitOuter.y;

    float stepSize = (tEnd - tStart) / float(MAX_STEPS);
    float currentDistance = tStart;

    vec4 accumulatedColor = vec4(0.0);

    // Inside radius inner + 0.05 the wall mask is at most 0.0073, below the 0.01 cut-off, so
    // those steps add nothing: jump straight to the first step past that inner sphere.
    vec2 hitInner = intersectSphere(localRayOrigin, localRayDirection, vec3(0.0), uInnerRadius + 0.05);

    // Uniform-only rotations and fold scale, hoisted out of the loop
    mat2 rotXY = rotate2D(uSpin * 0.15);
    mat2 rotXZ = rotate2D(uSpin * 0.10);
    float accumulatedScale = 0.1;
    for (int k = 0; k < 2 * FOLD_STEPS; k++) accumulatedScale *= uKifsScale;

    for (int i = 0; i < MAX_STEPS; i++) {
      if (currentDistance > hitInner.x && currentDistance < hitInner.y) {
        // Rounding can put a skipped sample just inside the sphere again.
        // Always advance, even when ceil returns the current index.
        int j = max(i + 1, int(ceil((hitInner.y - tStart) / stepSize)));
        i = j - 1;
        currentDistance = tStart + float(j) * stepSize;
        continue;
      }

      vec3 localPos = localRayOrigin + localRayDirection * currentDistance;
      float distFromCenter = length(localPos);

      float wallMask = smoothstep(uInnerRadius, uInnerRadius + 1.0, distFromCenter)
                     * (1.0 - smoothstep(uSphereRadius - 0.2, uSphereRadius, distFromCenter));

      if (wallMask > 0.01) {
        vec3 currentPos = localPos * uTextureScale;

        currentPos.xy *= rotXY;
        currentPos.xz *= rotXZ;

        currentPos = abs(currentPos);

        currentPos = reflect(-currentPos, uReflectionAxes[i]) - vec3(-2.6, -1.0, 0.2);

        if (currentPos.x < currentPos.z) {
          currentPos = currentPos.zyx;
        }

        for (int k = 0; k < FOLD_STEPS; k++) {
          currentPos *= uKifsScale;
          currentPos.y += uKifsOffset;

          if (currentPos.y > currentPos.z) currentPos = currentPos.xzy;

          currentPos *= uKifsScale;
          currentPos.y += uKifsOffset;

          if (currentPos.x < currentPos.y) currentPos = currentPos.yxz;
        }

        float currentDensity = max(length(currentPos.xz) / accumulatedScale, 0.001);

        vec3 spatialPhase = currentPos.xyz;
        vec3 lightIntensity = exp(sin(uLightPhase + spatialPhase)) / currentDensity;

        accumulatedColor.rgb += uBaseColor * lightIntensity * stepSize * uBrightness * wallMask;
      }

      currentDistance += stepSize;
    }

    // Separate the brightest branching filaments from the translucent wall.
    // The light rolls toward ice-white only where the folds overlap.
    vec3 energy = accumulatedColor.rgb;
    float peak = max(energy.r, max(energy.g, energy.b));
    vec3 plasma = tanh(energy * (0.78 + 0.74 * smoothstep(0.12, 0.75, peak)));
    plasma += light * smoothstep(0.47, 1.7, peak) * (0.38 + 0.32 * uPulse);
    plasma += light * (0.24 + 0.4 * uPulse) * exp(-rim * 65.);
    gl_FragColor = vec4(aura + plasma * smoothstep(0., 0.006, rim), 1.0);
  }
`;

const AnunakiSphere: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  let DPR = Math.min(dpr, 1.0) * 0.8;

  // One opaque fullscreen quad overwrites every pixel: no depth/stencil buffer and no clear needed
  const renderer = createRenderer(container, w, h, DPR, { antialias: false, depth: false, stencil: false });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.autoClear = false;

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;

  const BASE_KIFS_SCALE = 1.26;
  const BASE_KIFS_OFFSET = 8.9;
  const BASE_TEXTURE_SCALE = 1.45;
  const BASE_BRIGHTNESS = 1.423;
  const BASE_LIGHT_SPEED = 5.5;
  const BASE_COLOR_BOOST = 3.0;
  const SPHERE_RADIUS = 15.0;
  const INNER_RADIUS = 14.0;
  const SPHERE_CENTER_Z = -25.0;

  const baseColor = new THREE.Color('#7780ff');
  const baseHSL = { h: 0, s: 0, l: 0 };
  baseColor.getHSL(baseHSL);

  // The per-step fold axis depends only on the step index: normalize(tan(2.6 + 0.356 i + (2.5, 1, 0))).
  // Computed once here instead of per pixel per step (float32 inputs as on the GPU).
  const f32 = Math.fround;
  const reflectionAxes = Array.from({ length: MAX_STEPS }, (_, i) => {
    const t = f32(f32(2.6) + f32(i * f32(0.356)));
    return new THREE.Vector3(Math.tan(f32(t + 2.5)), Math.tan(f32(t + 1.0)), Math.tan(t)).normalize();
  });

  const uniforms = {
    uResolution: { value: new THREE.Vector2(w * DPR, h * DPR) },
    uSpin: { value: 0 },
    uLightPhase: { value: 0 },
    uPulse: { value: 0 },
    uKifsScale: { value: BASE_KIFS_SCALE },
    uKifsOffset: { value: BASE_KIFS_OFFSET },
    uTextureScale: { value: BASE_TEXTURE_SCALE },
    uBrightness: { value: BASE_BRIGHTNESS },
    uSphereRadius: { value: SPHERE_RADIUS },
    uInnerRadius: { value: INNER_RADIUS },
    uSphereCenter: { value: new THREE.Vector3(0.0, 0.0, SPHERE_CENTER_Z) },
    uBaseColor: { value: new THREE.Vector3() },
    uZoom: { value: 1.0 },
    uReflectionAxes: { value: reflectionAxes },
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

  const tmpColor = new THREE.Color();
  let smoothedBass = 0;
  let smoothedMids = 0;
  let smoothedHighs = 0;
  let kickFlash = 0;

  return {
    resize(width, height, d) {
      DPR = Math.min(d, 1.0) * 0.8;
      renderer.setPixelRatio(DPR);
      renderer.setSize(width, height);
      renderer.getDrawingBufferSize(uniforms.uResolution.value);
    },
    frame({ audio, settings: s, dt }) {
      const { sub, bass, mid, lowMid, highMid, treble } = audio.bands;
      const level = (v: number) => Math.min(1, v * s.sensitivity);
      smoothedBass = ema(smoothedBass, level((sub + bass) / 2), 0.2, dt);
      smoothedMids = ema(smoothedMids, level((lowMid + mid) / 2), 0.15, dt);
      smoothedHighs = ema(smoothedHighs, level((highMid + treble) / 2), 0.15, dt);
      kickFlash *= Math.exp(-dt * 9);
      if (beatHit(audio)) kickFlash = level(beatStrength(audio));

      // Integrate light travel and spin separately so a tempo or speed change
      // never jumps to a new orientation mid-song.
      uniforms.uSpin.value += dt * s.speed * (1.0 + smoothedMids * 0.55);
      uniforms.uLightPhase.value += dt * s.speed * BASE_LIGHT_SPEED * (1.0 + smoothedMids * 0.5);
      uniforms.uPulse.value = kickFlash;
      uniforms.uKifsScale.value = BASE_KIFS_SCALE + smoothedBass * 0.032 + kickFlash * 0.012;
      uniforms.uTextureScale.value = BASE_TEXTURE_SCALE + smoothedHighs * 0.15;
      uniforms.uBrightness.value = BASE_BRIGHTNESS * (1.15 + smoothedBass * 0.45 + kickFlash * 0.68);
      uniforms.uZoom.value = 1 / (s.scale * (1 + kickFlash * 0.038));

      const hueDelta = s.hueShift / 360;
      tmpColor.setHSL((baseHSL.h + hueDelta + 1) % 1, baseHSL.s, baseHSL.l);
      uniforms.uBaseColor.value.set(
        tmpColor.r * BASE_COLOR_BOOST,
        tmpColor.g * BASE_COLOR_BOOST,
        tmpColor.b * BASE_COLOR_BOOST
      );

      renderer.render(scene, camera);
    },
    dispose() {
      quad.geometry.dispose();
      material.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default AnunakiSphere;
