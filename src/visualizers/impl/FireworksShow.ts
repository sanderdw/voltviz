import * as THREE from 'three';
import { avg, beatHit, beatStrength, ema, STRONG_BEAT } from '../lib/audio';
import { createRenderer, disposeRenderer } from '../lib/three';
import type { VisualizerFactory } from '../runtime/types';

function createGlowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.14, 'rgba(255,255,255,0.55)');
    gradient.addColorStop(0.42, 'rgba(255,255,255,0.095)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
  }
  return new THREE.CanvasTexture(canvas);
}

type Shape = 'peony' | 'ring' | 'willow' | 'double';
const LIGHTS = 6;
const MAX_PARTICLES = 30000;
const TAU = Math.PI * 2;

// The brightest recent bursts light the haze and scatter across the water.
// Sample the ripples in perspective so the broken highlights narrow in the distance.
const landscape = `
  varying vec2 vUv;
  uniform vec3 lightColor[${LIGHTS}];
  uniform vec2 center[${LIGHTS}];
  uniform float horizon, clock, aspect, level, pulse;
  float hash(vec2 p) {
    vec3 a = fract(p.xyx * vec3(0.1031,0.1030,0.0973));
    a += dot(a, a.yzx + 33.33);
    return fract((a.x + a.y) * a.z);
  }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f*f*(3.-2.*f);
    return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),
               mix(hash(i+vec2(0,1)),hash(i+1.),f.x), f.y);
  }
  void main() {
    float x = (vUv.x - .5) * aspect;
    float y = vUv.y - horizon;
    float h = abs(y);
    float ambient = exp(-h*4.);
    vec3 col = vec3(.009,.013,.043) + vec3(.054,.065,.132)*ambient;
    col += vec3(.044,.045,.080) * level + vec3(.055,.048,.067) * pulse;
    float wave = 0., offset = 0.;
    if (y < 0.) {
      vec2 p = vec2(x * 5., 62.) / (.062 + h);
      wave = noise(p + vec2(clock*.36,clock*2.7));
      wave = .62*wave + .38*noise(p*1.93 - vec2(clock*.24,clock*2.));
      offset = (wave - .5)*(.22 + h*2.);
      col *= .31 + .57*wave;
    }
    for (int i=0; i<${LIGHTS}; i++) {
      vec2 diff = (vUv - center[i]) * vec2(aspect,1.);
      if (y >= 0.) {
        float d2 = dot(diff,diff);
        col += lightColor[i] * (.16 * exp(-d2*9.) + .25 * exp(-d2*110.));
      } else {
        float dx = diff.x + offset;
        float scatter = .032 + .59*smoothstep(.42,.79,wave) + 1.1*smoothstep(.61,.92,wave);
        col += lightColor[i] * scatter * (exp(-dx*dx*43.) + .88*exp(-dx*dx*380.)) * exp(-h*3.);
      }
    }
    if (y >= 0.) {
      float hill = .003 + .025*noise(vec2(x*8.,2.)) + .009*noise(vec2(x*55.,6.));
      if (y < hill) col = vec3(.008,.009,.021);
      if (y < .004 && hash(vec2(floor(x*260.),10.)) > .83) col += vec3(.81,.48,.21)*exp(-y*620.);
    }
    col += (hash(gl_FragCoord.xy)-.5)/255.;
    gl_FragColor = vec4(col,1.);
  }`;

const FireworksShow: VisualizerFactory = ({ container, width: w, height: h, dpr }) => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, w / h, 1, 2000);
  camera.position.set(0, 5, 135);
  const renderer = createRenderer(container, w, h, dpr, { antialias: false, powerPreference: 'high-performance' });

  const lights = Array.from({ length: LIGHTS }, () => new THREE.Color(0));
  const centers = Array.from({ length: LIGHTS }, () => new THREE.Vector2());
  const uniforms = {
    lightColor: { value: lights }, center: { value: centers },
    horizon: { value: 0.18 }, aspect: { value: w / h }, clock: { value: 0 },
    pulse: { value: 0 }, level: { value: 0 }, hats: { value: 0 }, pixels: { value: 1 },
  };
  const backdrop = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms, depthTest: false, depthWrite: false, fragmentShader: landscape,
    vertexShader: `varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy,0.,1.); }`,
  }));
  backdrop.frustumCulled = false;
  backdrop.renderOrder = -1;
  scene.add(backdrop);

  // Stars
  const starGeo = new THREE.BufferGeometry();
  const starPos = new Float32Array(1000 * 3);
  for (let i = 0; i < 1000; i++) {
    starPos[i * 3] = (Math.random() - 0.5) * 1000;
    starPos[i * 3 + 1] = 30 + Math.random() * 500;
    starPos[i * 3 + 2] = -200 - Math.random() * 500;
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  const starMat = new THREE.PointsMaterial({ color: 0xffffff, size: 1.0, transparent: true, opacity: 0.3 });
  const stars = new THREE.Points(starGeo, starMat);
  scene.add(stars);

  // Keep the particle pool circular. Only a spawn changes the underlying colour
  // or size. A crackle can brighten a spark for one frame without bleaching it.
  const particleGeo = new THREE.BufferGeometry();
  const positions = new Float32Array(MAX_PARTICLES * 3);
  const velocities = new Float32Array(MAX_PARTICLES * 3);
  const colors = new Float32Array(MAX_PARTICLES * 3);
  const sizes = new Float32Array(MAX_PARTICLES);
  const times = new Float32Array(MAX_PARTICLES * 4);
  particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  particleGeo.setAttribute('velocity', new THREE.BufferAttribute(velocities, 3));
  particleGeo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  particleGeo.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
  particleGeo.setAttribute('timing', new THREE.BufferAttribute(times, 4));
  const attributes = Object.values(particleGeo.attributes).filter(attr => attr instanceof THREE.BufferAttribute);
  for (const attr of attributes) attr.setUsage(THREE.DynamicDrawUsage);
  const texture = createGlowTexture();
  const particleMat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, pointTexture: { value: texture } },
    vertexShader: `
      attribute float size;
      attribute vec3 velocity, aColor;
      attribute vec4 timing;
      uniform float clock, pixels, hats, pulse, level;
      varying vec3 vColor;
      void main() {
        float age = clock - timing.x;
        float life = timing.y;
        float seed = timing.z;
        float delay = timing.w;
        if (age < delay || age >= life) { gl_Position = vec4(2.,2.,2.,1.); return; }
        float t = age - delay;
        bool willow = life > 2.4;
        // Exact solution for constant gravity and linear drag. Delayed samples
        // travel along the same curve as the head of each falling branch.
        float drag = willow ? 1.65 : 1.36;
        float travel = (1. - exp(-drag*t)) / drag;
        vec3 p = position + velocity * travel;
        p.y -= (willow ? 35. : 23.) * (t - travel) / drag;
        float fade = 1. - smoothstep(.16, 1., age/life);
        fade *= smoothstep(0., 7., p.y);
        float twinkle = .5 + .5*sin(seed*141. + t*(15. + seed*12.));
        float glitter = hats * smoothstep(.88,1.,twinkle);
        vec3 ink = aColor;
        if (willow) ink *= exp(-t*vec3(.04,.44,1.3));
        ink = mix(ink, vec3(1.,.96,.84), glitter*.76);
        vColor = ink * fade * (.64 + .32*twinkle + .39*level + .69*pulse + glitter);
        vec4 mvPosition = modelViewMatrix * vec4(p,1.);
        gl_PointSize = clamp(size * pixels * (1. + .53*glitter) / -mvPosition.z, 1., 70.);
        gl_Position = projectionMatrix * mvPosition;
      }`,
    fragmentShader: `
      uniform sampler2D pointTexture;
      varying vec3 vColor;
      void main() {
        float glow = texture2D(pointTexture,gl_PointCoord).a;
        gl_FragColor = vec4(vColor * glow, 1.);
      }`,
    blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
  });
  const particleSystem = new THREE.Points(particleGeo, particleMat);
  particleSystem.frustumCulled = false;
  scene.add(particleSystem);
  let emitted = 0;
  function spawnParticle(p: THREE.Vector3, v: THREE.Vector3, ink: THREE.Color, life: number,
    size: number, delay = 0, brightness = 1, seed = Math.random()) {
    const i = emitted++ % MAX_PARTICLES;
    p.toArray(positions, 3 * i);
    v.toArray(velocities, 3 * i);
    colors[3 * i] = ink.r * brightness;
    colors[3 * i + 1] = ink.g * brightness;
    colors[3 * i + 2] = ink.b * brightness;
    sizes[i] = size;
    times[4 * i] = uniforms.clock.value;
    times[4 * i + 1] = life;
    times[4 * i + 2] = seed;
    times[4 * i + 3] = delay;
  }

  const velocity = new THREE.Vector3();
  const projected = new THREE.Vector3();
  const white = new THREE.Color(1, 0.88, 0.65);
  const gold = new THREE.Color();
  const ink = new THREE.Color();
  let lightIndex = 0;
  function explode(target: THREE.Vector3, color: THREE.Color, shape: Shape, radius: number, count: number) {
    projected.copy(target).project(camera);
    centers[lightIndex].set(0.5 + projected.x / 2, 0.5 + projected.y / 2);
    lights[lightIndex].copy(color).multiplyScalar(1.3);
    lightIndex = (lightIndex + 1) % LIGHTS;
    const tilt = Math.random() * 0.95 - 0.68;
    const yaw = (Math.random() - 0.5) * 1.1;
    const willow = shape === 'willow';
    for (let i = 0; i < count; i++) {
      const theta = shape === 'ring' ? TAU * i / count : Math.random() * TAU;
      const inner = shape === 'double' && i % 3 === 0;
      const z = 2 * Math.random() - 1;
      const r = Math.sqrt(1 - z * z);
      const c = Math.cos(theta), s = Math.sin(theta);
      velocity.set(r * c, r * s, z);
      let speed = radius * (1.25 + 0.49 * Math.random());
      if (shape === 'ring') {
        velocity.set(c * Math.cos(yaw) - s * Math.sin(tilt) * Math.sin(yaw),
          s * Math.cos(tilt), c * Math.sin(yaw) + s * Math.sin(tilt) * Math.cos(yaw));
        speed = radius * (1.64 + 0.08 * Math.random());
      } else if (willow) {
        velocity.y = Math.abs(velocity.y) * 0.78;
        speed *= 1.12;
      } else if (inner) speed *= 0.44;
      velocity.multiplyScalar(speed);
      const seed = Math.random();
      const life = willow ? 2.55 + seed * 0.95 : 1.17 + seed * 0.92;
      ink.copy(inner ? white : color).lerp(white, 0.16 * seed);
      spawnParticle(target, velocity, ink, life, (willow ? 8 : 11) + 10 * seed, 0, 1, seed);
      // Break up the long willow trails into scattered flecks of gold.
      const samples = willow ? 32 : 7;
      for (let j = 1; j < samples; j++) {
        const f = j / samples;
        spawnParticle(target, velocity, ink, life, 6 + seed * 3,
          (willow ? 0.84 : 0.14) * f, (1 - f) * (willow ? 0.66 : 0.31), seed);
      }
    }
  }

  const rockets: { target: THREE.Vector3; origin: THREE.Vector3; duration: number;
    age: number; hue: number; shape: Shape; strength: number }[] = [];
  let sequence = 0;
  const columns = [0, -0.53, 0.46, -0.22, 0.59, -0.39, 0.21];
  const hues = [0.026, 0.94, 0.52, 0.106, 0.71, 0.015, 0.43];
  function launch(shape: Shape, strength: number, duration: number) {
    const z = -23 - Math.random() * 54;
    const span = (135 - z) * 0.59 * camera.aspect;
    const x = columns[sequence % columns.length] * span * Math.min(1, camera.aspect);
    const y = (135 - z) * (0.48 + Math.random() * 0.17);
    const target = new THREE.Vector3(x, y, z);
    const origin = new THREE.Vector3(x * 0.72, 0, z + 15);
    const hue = shape === 'willow' ? 0.102 : hues[sequence % hues.length];
    rockets.push({ target, origin, age: 0, duration, hue, shape, strength });
    sequence++;
  }

  let cooldown = 0;
  let quietTimer = 0;
  const tip = new THREE.Vector3();
  const color = new THREE.Color();
  return {
    resize(width, height, pr) {
      renderer.setPixelRatio(pr);
      renderer.setSize(width, height);
      uniforms.aspect.value = camera.aspect = width / height;
      uniforms.pixels.value = Math.min(height, width * 1.45) * pr / 720 * 190;
      camera.updateProjectionMatrix();
    },
    frame({ audio, settings, dt }) {
      const gain = (v: number) => Math.min(1, v * settings.sensitivity);
      const data = audio.spectrum({ fftSize: 512, smoothing: 0.7 });
      const bass = gain(avg(data, 0, 6) / 255);
      const mid = gain(avg(data, 6, 40) / 255);
      const high = gain(avg(data, 40, 150) / 255);
      const strength = beatStrength(audio);
      const hit = beatHit(audio);
      const step = dt * settings.speed;
      const start = emitted;
      const hueShift = settings.hueShift / 360;
      const kick = gain(audio.onsets.kick.envelope);
      uniforms.clock.value += step;
      uniforms.hats.value = gain(audio.onsets.hat.envelope * 0.85) + high * 0.3;
      uniforms.level.value = ema(uniforms.level.value, gain(audio.level.rms * 3), 0.26, dt);
      uniforms.pulse.value = Math.max(uniforms.pulse.value * Math.exp(-dt * 9), gain(strength), kick * 0.8);
      const decay = Math.exp(-1.72 * dt);
      for (const light of lights) light.multiplyScalar(decay);
      camera.position.x = Math.sin(uniforms.clock.value * 0.28) * 5;
      camera.position.y = 5 + kick * 0.85;
      camera.lookAt(0, 68, -40);
      camera.updateMatrixWorld();
      uniforms.horizon.value = 0.5 + projected.set(0, camera.position.y, -40).project(camera).y / 2;

      // Choose a whole number of beats for the ascent. A heard beat near
      // the apex takes priority over an old prediction if the tempo drifts.
      cooldown -= dt;
      quietTimer -= dt;
      const period = audio.beat.confidence >= 0.3 ? audio.beat.period : 0;
      const flight = 0.89 / Math.sqrt(settings.speed);
      if (!audio.silent && hit && strength >= STRONG_BEAT && cooldown <= 0) {
        const duration = period > 0 ? Math.max(1, Math.round(flight / period)) * period : flight;
        const beat = audio.beat.barBeat;
        const shape = beat === 0 ? 'double' : beat === 1 && audio.onsets.snare.since < 0.12 ? 'ring'
          : beat === 3 && mid > 0.32 ? 'willow' : 'peony';
        launch(shape, gain(strength) * 0.65 + bass * 0.35, duration);
        if (beat === 0 && bass > 0.56 && camera.aspect > 1.1) {
          launch('peony', 0.46 * bass, duration);
        }
        cooldown = 0.23;
        quietTimer = 0.72;
      } else if (!audio.silent && (mid > 0.065 || uniforms.level.value > 0.06)
          && (quietTimer <= 0 || (hit && quietTimer < 0.42))) {
        // Without stable tempo, use softer accents to cue the next ascent.
        launch(sequence % 3 === 1 ? 'peony' : 'willow', 0.18 + mid * 0.55 + gain(strength) * 0.24, flight);
        quietTimer = 1.32 - mid * 0.57;
      }

      gold.setHSL(0.095 + hueShift, 0.96, 0.56);
      for (let i = rockets.length - 1; i >= 0; i--) {
        const rocket = rockets[i];
        const { target, origin, shape, duration } = rocket;
        const from = rocket.age;
        rocket.age += dt;
        color.setHSL(rocket.hue + hueShift, 0.98, 0.55);
        const remaining = duration - rocket.age;
        const softAttack = !period && (audio.onsets.kick.hit || audio.onsets.snare.hit);
        if (remaining <= 0 || (hit && remaining < 0.075) || (softAttack && remaining < duration * 0.21)) {
          const radius = (38 + rocket.strength * 32) * Math.min(1, camera.aspect) * Math.sqrt(settings.scale);
          const count = Math.floor((shape === 'willow' ? 100 : shape === 'ring' ? 120 : 310) * (0.72 + mid * 0.64));
          explode(target, color, shape, radius, count);
          rockets.splice(i, 1);
          continue;
        }
        // Emit at a fixed rate even when the frame time changes.
        for (let j = Math.floor(from * 145); j < Math.floor(rocket.age * 145); j++) {
          const t = j / (145 * duration);
          tip.lerpVectors(origin, target, t);
          tip.y = target.y * t * (2 - t);
          velocity.set((Math.random() - 0.5) * 5, Math.random() * 3, 0);
          spawnParticle(tip, velocity, gold, 0.25 + Math.random() * 0.45, 5 + Math.random() * 4);
        }
        const t = rocket.age / duration;
        tip.lerpVectors(origin, target, t);
        tip.y = target.y * t * (2 - t);
        spawnParticle(tip, velocity.set(0, 0, 0), white, 0.09, 19);
      }

      if (emitted !== start) {
        const offset = start % MAX_PARTICLES;
        const first = Math.min(emitted - start, MAX_PARTICLES - offset);
        for (const attr of attributes) {
          attr.addUpdateRange(offset * attr.itemSize, first * attr.itemSize);
          const wrapped = emitted - start - first;
          if (wrapped > 0) attr.addUpdateRange(0, wrapped * attr.itemSize);
          attr.needsUpdate = true;
        }
      }
      particleGeo.setDrawRange(0, Math.min(MAX_PARTICLES, emitted));
      renderer.render(scene, camera);
    },
    dispose() {
      backdrop.geometry.dispose();
      backdrop.material.dispose();
      starGeo.dispose();
      starMat.dispose();
      particleGeo.dispose();
      texture.dispose();
      particleMat.dispose();
      disposeRenderer(renderer);
    },
  };
};

export default FireworksShow;
