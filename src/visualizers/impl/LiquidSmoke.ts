/**
 * Liquid Smoke — a section through a train of vortex rings in a sheet of light.
 * The CPU carries the centres of circulation. Their combined flow transports two
 * kinds of fog on the GPU, so the strands outlive the forces that made them.
 * ?scene=roll|drift|crosswind|collision &palette=copper|moon|orchid
 */
import { beatHit, beatStrength, binFor, rmsLevel, softLevel, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, startGL, type Target } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

const MAX_CORES = 12;
const WAVE = 9;
const VORTICES = WAVE + 8;
const COMMON = FS_IO + /* glsl */ `
layout(std140) uniform U {
  vec4 frame;    // extent in short sides, time step, turbulence phase
  vec4 hits;     // key, kick, snare, hat
  vec4 air;      // draft xy, turbulent speed, gust sign
  vec4 cool;     // RGB, light intensity
  vec4 warm;     // RGB, grain seed
  vec4 mouth[2]; // centre and unit tangent
  vec4 feed[2];  // radius, continuous flow, new cap, initial winding
  vec4 wave[8];
  vec4 core[${MAX_CORES}]; // position, circulation / 2pi, softening squared
};
vec2 perp(vec2 d) { return vec2(-d.y, d.x); }
float sq(float a) { return a*a; }
float bell(float a) { return exp2(-a*a); }
float hash(vec2 p) {
  vec3 q = fract(p.xyx * vec3(0.1031,0.1030,0.0973));
  q += dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
vec4 corners(vec2 p) {
  vec2 i = floor(p);
  return vec4(hash(i),hash(i+vec2(1,0)),hash(i+vec2(0,1)),hash(i+1.0));
}
float noise(vec2 p) {
  vec4 c = corners(p);
  vec2 f = fract(p);
  f = f*f*(3.0-2.0*f);
  return mix(mix(c.x,c.y,f.x), mix(c.z,c.w,f.x), f.y);
}
`;

// One velocity sample per few density texels. The curl of a scalar noise
// potential adds small eddies without introducing local sinks or sources.
const FLOW = COMMON + /* glsl */ `
vec2 curl(vec2 p) {
  vec4 c = corners(p);
  vec2 f = fract(p), u = f*f*(3.0-2.0*f);
  return perp(6.0*f*(1.0-f)*vec2(mix(c.y-c.x,c.w-c.z,u.y),mix(c.z-c.x,c.w-c.y,u.x)));
}
void main() {
  vec2 p = (vUv-0.5)*frame.xy;
  vec2 v = air.xy;
  for (int i=0; i<${MAX_CORES}; i++) {
    vec2 d = p-core[i].xy;
    v += perp(d)*(core[i].z/(dot(d,d)+core[i].w));
  }
  float t = frame.w;
  vec2 q = p*7.0 + vec2(-t*0.9,t*0.36);
  v += air.z*(curl(q)+0.7*curl(2.4*q+vec2(t,-t))
           +0.51*curl(5.4*q+1.7*t)+0.4*curl(11.9*q-2.3*t));
  for (int j=0; j<2; j++) {
    vec2 axis = mouth[j].zw;
    vec2 d = p-mouth[j].xy;
    vec2 uv = vec2(dot(d,axis),dot(d,perp(axis))) / feed[j].x;
    float jet = bell(uv.y*1.65)*bell((uv.x+0.25)*0.63);
    float peel = bell((uv.x-2.6)*0.49)*bell(uv.y-0.95*air.w);
    v += feed[j].y*(axis*jet*(0.29+0.78*hits.y) + perp(axis)*peel*air.w*hits.z*0.88);
  }
  fragColor = vec4(v/frame.xy,0,1);
}
`;

const TRANSPORT = COMMON + /* glsl */ `
uniform sampler2D fog;
uniform sampler2D flow;
vec2 trace(float dt) {
  vec2 halfStep = 0.5 * dt * texture(flow,vUv).xy;
  return vUv + dt * texture(flow,vUv + halfStep).xy;
}
`;

const PREDICT = TRANSPORT + /* glsl */ `
void main() {
  fragColor = vec4(texture(fog,trace(-frame.z)).rg,0,1);
}
`;

const CORRECT = TRANSPORT + /* glsl */ `
uniform sampler2D predicted;
float sampleWave(int i) { return wave[i/4][i%4]; }
float pleat(float t) {
  float k = clamp(t*31.0,0.0,30.999);
  return mix(sampleWave(int(k)),sampleWave(int(k)+1),fract(k));
}

// Launch a curved membrane across the two cores. A little inverse winding
// starts the sheet already rolled around the lip, particularly on first play.
vec2 cap(vec2 p, float winding) {
  vec2 pole = vec2(0,sign(p.y));
  vec2 r = p-pole;
  float angle = -smoothstep(0.0,0.42,abs(p.y))*pole.y*winding/(0.18+dot(r,r));
  vec2 q = pole + cos(angle)*r + sin(angle)*perp(r);
  float n = noise(3.6*q+frame.w);
  float x = q.x-0.43+0.23*sq(q.y)+0.13*pleat(0.5+q.y*0.28)+0.12*(n-0.5);
  float w = 0.8+0.45*n;
  float veil = 0.14*bell(x*5.2) + 0.64*bell(x*32.0*w) + 0.22*bell((x+0.28)*30.0);
  float silk = bell((x-0.12-0.11*n)*38.0)+0.3*bell((x+0.19)*32.0);
  return vec2(veil,0.45*silk)*bell(q.y*0.62)*(0.4+0.94*n)*(1.0-smoothstep(1.45,1.92,abs(q.y)));
}
vec2 source(int j, vec2 p) {
  vec2 axis = mouth[j].zw;
  vec2 d = p-mouth[j].xy;
  vec2 q = vec2(dot(d,axis),dot(d,perp(axis)))/feed[j].x;
  if (abs(q.x)>3.6 || abs(q.y)>2.7) return vec2(0);
  float t = frame.w + float(j)*19.0;
  float n = noise(q*vec2(2.5,4.0)-vec2(t*4.0,t*0.3));
  float y = q.y+0.115*sin(q.x*3.4-t*3.0)+0.095*(n-0.5);
  float tail = bell((q.x+1.22)*1.9);
  float veil = 0.09*bell(3.4*y)+0.3*bell(30.0*(y+0.22+0.08*n));
  float silk = bell(28.0*y)+0.35*bell(17.0*(y-0.17-0.09*n));
  float tear = hits.z*bell(q.x-1.6)*bell(19.0*(y-air.w*0.8));
  vec2 smoke = vec2(veil,0.5*silk)*tail*(0.32+n)*(1.0+1.8*hits.y);
  smoke.y += 1.8*tear;
  smoke *= frame.z*6.8*feed[j].y;
  if (feed[j].z>0.0) smoke += feed[j].z*cap(q,feed[j].w);
  return j==0 ? smoke : mix(smoke,smoke.yx,0.88);
}
void main() {
  vec2 back = trace(-frame.z);
  vec2 size = vec2(textureSize(fog,0));
  vec2 base = (floor(back*size-0.5)+0.5)/size;
  vec2 a = texture(fog,base).rg;
  vec2 b = textureOffset(fog,base,ivec2(1,0)).rg;
  vec2 c = textureOffset(fog,base,ivec2(0,1)).rg;
  vec2 d = textureOffset(fog,base,ivec2(1,1)).rg;
  // MacCormack correction limited to the four donors at the departure point.
  vec2 error = texture(fog,vUv).rg - texture(predicted,trace(frame.z)).rg;
  vec2 s = texture(predicted,vUv).rg + 0.49*error;
  s = clamp(s,min(min(a,b),min(c,d)),max(max(a,b),max(c,d)));
  vec2 edge = min(back,1.0-back)*frame.xy;
  s *= smoothstep(0.0,0.002,min(edge.x,edge.y));
  s *= exp(-frame.z*vec2(0.76,1.21));
  vec2 p = (vUv-0.5)*frame.xy;
  if (feed[0].y>0.0) s += source(0,p);
  if (feed[1].y>0.0) s += source(1,p);
  fragColor = vec4(min(s,vec2(1.45)),0,1);
}
`;

// Soft extinction towards a high raking key. Light skims the near side
// of each ridge while the opposite side retains a little coloured fill.
const LIGHT = COMMON + /* glsl */ `
uniform sampler2D fog;
float depth(vec2 p) { return dot(texture(fog,p).rg,vec2(1.0)); }
void main() {
  vec2 dye = texture(fog,vUv).rg;
  float m = dye.x+dye.y;
  vec2 ray = vec2(0.54,-0.84)/frame.xy;
  float nearKey = depth(vUv+ray*0.003);
  float nearFill = depth(vUv-ray*0.003);
  float path = nearKey*0.42+depth(vUv+ray*0.011)*0.72+
               depth(vUv+ray*0.026)*0.92+depth(vUv+ray*0.065)*0.8;
  float transmission = exp2(-5.4*path);
  vec2 texel = 1.0/vec2(textureSize(fog,0));
  vec2 grad = vec2(depth(vUv+vec2(texel.x,0))-depth(vUv-vec2(texel.x,0)),
                   depth(vUv+vec2(0,texel.y))-depth(vUv-vec2(0,texel.y)));
  float edge = length(grad);
  float slope = clamp(4.5*(nearFill-nearKey),-0.85,1.5);
  float crest = max(0.0,m-0.5*(nearKey+nearFill));
  float rim = min(1.0,10.0*crest + 3.8*edge);
  // Very thin scattered light peaks where the density changes fastest.
  float lace = edge/(0.014 + m);
  float veil = 0.73 + 0.82*min(1.0,lace*1.35);
  vec3 body = cool.rgb*dye.x + warm.rgb*dye.y;
  float key = (0.19+1.35*transmission)*(1.0+0.8*slope);
  vec3 light = body*veil*(0.105+key*(0.78+4.0*hits.x));
  light += warm.rgb*m*(0.018+hits.z*0.48)*max(0.0,-slope);
  light += mix(body,vec3(m),0.48)*rim*(0.66+1.2*hits.x+hits.w*2.35);
  light += vec3(0.9,0.94,1.0)*m*m*(0.015+0.38*rim);
  float glint = hits.x*hits.x;
  light += glint*sqrt(body)*0.43*(0.6+transmission);
  fragColor = vec4(light*cool.w,1);
}
`;

const SCATTER = FS_IO + /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 h = 1.15/vec2(textureSize(src,0));
  vec3 sum = texture(src,vUv).rgb*2.0;
  sum += texture(src,vUv+h).rgb + texture(src,vUv-h).rgb;
  h.y = -h.y;
  sum += texture(src,vUv+h).rgb + texture(src,vUv-h).rgb;
  fragColor = vec4(sum/6.0,1);
}
`;

const FINISH = COMMON + /* glsl */ `
uniform sampler2D lit;
uniform bool portrait;
uniform sampler2D closeGlow;
uniform sampler2D wideGlow;

// Catmull-Rom reconstruction. Combine the two inner taps with linear
// filtering, skipping the four tiny corner weights and renormalising.
vec3 reconstruct(vec2 uv) {
  vec2 sz = vec2(textureSize(lit,0));
  vec2 pos = uv*sz, centre = floor(pos-0.5)+0.5, f = pos-centre;
  vec2 a = -0.5*f*(1.0-f)*(1.0-f);
  vec2 b = -0.5*f*f*(1.0-f);
  vec2 middle = 1.0-a-b;
  vec2 sampleAt = (centre+(f+a-2.0*b)/middle)/sz;
  vec2 left = (centre-1.0)/sz, right = (centre+2.0)/sz;
  vec3 c = texture(lit,sampleAt).rgb*middle.x*middle.y;
  c += middle.y*(a.x*texture(lit,vec2(left.x,sampleAt.y)).rgb
               + b.x*texture(lit,vec2(right.x,sampleAt.y)).rgb);
  c += middle.x*(a.y*texture(lit,vec2(sampleAt.x,left.y)).rgb
               + b.y*texture(lit,vec2(sampleAt.x,right.y)).rgb);
  return max(vec3(0), c/(1.0-(a.x+b.x)*(a.y+b.y)));
}
void main() {
  // Rotate the entire light sheet into the long axis in portrait.
  vec2 uv = !portrait ? vUv : vec2(1.0-vUv.y,vUv.x);
  vec3 c = reconstruct(uv);
  vec3 close = texture(closeGlow,uv).rgb;
  vec3 wide = texture(wideGlow,uv).rgb;
  c += 0.32*max(c-close,vec3(0));
  c += 0.09*close + 0.16*wide;
  vec2 d = vUv-0.5;
  c *= (1.0-0.98*dot(d,d))*1.57;
  c = max(c,vec3(0.0));
  c = (c*(2.51*c+0.03))/(c*(2.43*c+0.59)+0.14);
  c = sqrt(c) + vec3(0.006,0.011,0.022);
  c += (hash(gl_FragCoord.xy+warm.w)-0.5)*(0.012+0.026*min(1.0,c.g));
  fragColor = vec4(c,1);
}
`;

interface Core {
  x: number; y: number;
  mx: number; my: number;
  vx: number; vy: number;
  spin: number; soft: number;
}

const clamp = (x: number) => Math.min(1, Math.max(0, x));
const follow = (x: number, target: number, dt: number, tau: number) =>
  x + (target - x) * (1 - Math.exp(-dt / tau));

// Midpoint integration. The two opposite spins of an isolated pair carry
// one another forward. Approaching pairs trade partners and turn sideways.
function advance(cores: Core[], dx: number, dy: number, dt: number) {
  const count = Math.ceil(dt * 90);
  const h = dt / count;
  for (let step = 0; step < count; step++) {
    for (let pass = 0; pass < 2; pass++) {
      for (const a of cores) {
        let vx = dx, vy = dy;
        for (const b of cores) {
          if (a === b) continue;
          const x = pass ? a.mx - b.mx : a.x - b.x;
          const y = pass ? a.my - b.my : a.y - b.y;
          const omega = b.spin / (x*x + y*y + b.soft);
          vx -= y * omega;
          vy += x * omega;
        }
        a.vx = vx;
        a.vy = vy;
      }
      for (const a of cores) {
        if (!pass) {
          a.mx = a.x + a.vx * h * 0.5;
          a.my = a.y + a.vy * h * 0.5;
        } else {
          a.x += a.vx * h;
          a.y += a.vy * h;
          a.soft += h * 0.0014;
          a.spin *= Math.exp(-h * 0.59);
        }
      }
    }
  }
}

const scenes = ['roll', 'drift', 'crosswind', 'collision'] as const;
const palettes = {
  copper: [202, 0.985, 1.12, 15, 0.987, 1.65],
  moon: [214, 0.69, 1.28, 168, 0.26, 1.3],
  orchid: [259, 0.89, 1.38, 349, 0.87, 1.85],
};
type Palette = keyof typeof palettes;

// HSV in linear light. The hue control turns both illuminants together.
function gel(dst: Float32Array, offset: number, h: number, s: number, v: number, blend: number) {
  for (let i = 0; i < 3; i++) {
    const k = (h / 60 + 5 - 2 * i) % 6;
    const c = v * (1 - s * clamp(Math.min(k, 4 - k)));
    dst[offset + i] += (c - dst[offset + i]) * blend;
  }
}

const LiquidSmoke: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'liquidsmoke', {
    flow: { fs: FLOW },
    predict: { fs: PREDICT, textures: ['fog', 'flow'] },
    correct: { fs: CORRECT, textures: ['fog', 'flow', 'predicted'] },
    light: { fs: LIGHT, textures: ['fog'] },
    scatter: { fs: SCATTER, textures: ['src'] },
    finish: { fs: FINISH, screen: true, textures: ['lit', 'closeGlow', 'wideGlow'] },
  }, 4 * (VORTICES + MAX_CORES));
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const u = ubo.data;
  const params = new URLSearchParams(location.search);
  const locked = scenes.find(s => s === params.get('scene'));
  const fixed = (Object.keys(palettes) as Palette[]).find(p => p === params.get('palette'));
  let scene: typeof scenes[number] = locked ?? 'roll';
  let palette: Palette = fixed ?? 'copper';
  let flow: Target, fog: Target, next: Target, predicted: Target, lit: Target;
  const bloom: Target[] = [];
  const targets: Target[] = [];
  const cores: Core[] = [];
  let aspect = 1, portrait = false, fresh = true;
  let bass = 0, mid = 0, treble = 0, aim = 0, phase = 0, sway = 0;
  let pulse = 0, kick = 0, snare = 0, hat = 0, side = 1;
  let breath = 0, fast = 0, slow = 0, warmup = 0, quiet = 0, sinceDrop = 100, armed = true;
  let sinceLaunch = 10, bars = 0, seed = 0, capStrength = 0;
  let split = 0, tilt = 0, offset = 0, drift = 0;

  function release() {
    for (const t of targets) deleteTarget(gl, t);
    targets.length = bloom.length = cores.length = 0;
  }

  return app.instance({
    resize(w, h, dpr) {
      const width = Math.max(1, Math.round(w * dpr)), height = Math.max(1, Math.round(h * dpr));
      if (targets.length && width === canvas.width && height === canvas.height) return;
      canvas.width = width;
      canvas.height = height;
      release();
      fresh = true;
      aspect = Math.max(width, height) / Math.min(width, height);
      const short = Math.min(width, height, 640, Math.sqrt(660000 / aspect), 2048 / aspect);
      const make = (factor: number, hdr = false) => {
        const t = createTarget(gl, Math.round(short * aspect * factor), Math.round(short * factor),
          hdr ? 'rgba16f' : 'rg16f');
        targets.push(t);
        return t;
      };
      flow = make(1 / 3);
      fog = make(1);
      next = make(1);
      predicted = make(1);
      lit = make(1, true);
      for (let i = 1; i <= 5; i++) bloom.push(make(2 ** -i, true));
      passes.use(prog.finish);
      portrait = height > width;
      gl.uniform1i(prog.finish.loc('portrait'), portrait ? 1 : 0);
    },

    frame({ audio, settings, dt }) {
      const { bands, beat, onsets, silent } = audio;
      const sens = settings.sensitivity;
      const amp = (x: number) => silent ? 0 : clamp(x * sens);
      const strength = beatHit(audio) ? beatStrength(audio) : 0;
      const strong = strength >= STRONG_BEAT;
      const drive = 0.26 + 0.74 * clamp(beat.confidence * 2);
      pulse = Math.max(pulse * Math.exp(-dt / 0.105), amp(strength));
      kick = Math.max(kick * Math.exp(-dt / 0.12), onsets.kick.hit ? amp(onsets.kick.strength) * drive : 0);
      if (onsets.snare.hit) side *= -1;
      snare = Math.max(snare * Math.exp(-dt / 0.135), onsets.snare.hit ? amp(onsets.snare.strength) * drive : 0);
      hat = Math.max(hat * Math.exp(-dt / 0.046), onsets.hat.hit ? amp(onsets.hat.strength) * drive : 0);
      const gain = silent ? 0 : sens;
      bass = follow(bass, softLevel((0.45 * bands.sub + 0.55 * bands.bass) * gain), dt, 0.135);
      mid = follow(mid, softLevel((0.4 * bands.lowMid + 0.6 * bands.mid) * gain), dt, 0.2);
      treble = follow(treble, softLevel(bands.treble * 1.4 * gain), dt, 0.14);
      const fft = audio.spectrum({ fftSize: 2048, smoothing: 0.8 });
      const lo = binFor(320, audio.sampleRate, fft.length);
      const hi = Math.min(fft.length, binFor(3200, audio.sampleRate, fft.length));
      let weight = 0, moment = 0;
      for (let i = lo; i < hi; i++) {
        const e = (fft[i] / 255) ** 3;
        weight += e;
        moment += e * (i - lo) / (hi - lo);
      }
      aim = follow(aim, clamp(moment / (weight + 0.001) * 2) - 0.72, dt, 0.28);
      // The leading pressure pulse accelerates old rings too. Use the same
      // clock for the field, its moving cores, and the transported fog.
      // With no reliable pulse, the music's phrasing sets the speed and
      // light of the plume. Retain the tail as each note rings out.
      breath = follow(breath, rmsLevel(audio.level.rms, gain), dt, 0.065);
      const phrasing = Math.max(drift, 1 - clamp(beat.confidence * 2.5));
      const surge = 1 - 0.28 * drive + 1.47 * pulse + 0.24 * kick
        + phrasing * (breath - 0.53) * 1.12;
      const step = Math.min(0.06, dt * settings.speed * surge);
      phase += step * (0.7 + 1.25 * mid + 0.64 * treble);
      sway += step * (1.24 + 2.67 * mid);
      seed = (seed + 13.77) % 71;

      const rms = silent ? 0 : audio.level.rms;
      if (warmup === 0 && rms > 0) fast = slow = rms;
      if (slow > 0) warmup += dt;
      fast = follow(fast, rms, dt, 0.24);
      slow = follow(slow, rms, dt, 6);
      quiet = silent || beat.confidence < 0.3 || fast < 0.044 ? quiet + dt : 0;
      sinceDrop += dt;
      const ratio = fast / Math.max(0.015, slow);
      if (ratio < 1.08 && sinceDrop > 8) armed = true;
      const drop = strong && warmup > 4 && armed && ratio > 1.36 && bass > 0.36;
      if (!locked) {
        if (drop) {
          scene = 'collision';
          sinceDrop = bars = 0;
          armed = false;
        } else if (quiet > 2.4) {
          scene = 'drift';
          bars = 0;
        } else if (strong && quiet === 0) {
          if (scene === 'drift' || (scene === 'collision' && sinceDrop > 3.6)) {
            scene = 'roll';
            bars = 0;
          } else if (beat.barBeat === 0 && ++bars >= 4) {
            scene = scene === 'roll' && treble + mid > 0.43 ? 'crosswind' : 'roll';
            bars = 0;
          }
        }
      }
      if (!fixed) palette = scene === 'drift' ? 'moon' : scene === 'crosswind' ? 'orchid' : 'copper';

      const blend = fresh ? 1 : 1 - Math.exp(-dt / 0.18);
      const dual = scene === 'crosswind' || scene === 'collision';
      split += (Number(dual) - split) * blend;
      drift += (Number(scene === 'drift') - drift) * blend;
      offset += ((scene === 'crosswind' ? 0.145 : 0) - offset) * blend;
      const vertical = portrait ? -0.07 : aspect < 1.2 ? -1.02 : -1.36;
      const angle = dual ? 0 : scene === 'drift' ? vertical : -0.46 / aspect;
      tilt += (angle - tilt) * blend;
      const dx = (1 - split) * Math.cos(tilt) * (0.205 + 0.07 * bass);
      const dy = (1 - split) * Math.sin(tilt) * (0.205 + 0.07 * bass);

      const size = Math.pow(Math.max(0.5, Math.min(3, settings.scale)), 0.48);
      const radius = (0.102 + 0.07 * bass) * size * (1 - 0.25 * split - 0.31 * drift);
      const pressure = silent ? 0 : (0.72 + 0.39 * mid + 0.16 * bass) * (1 - 0.11 * drift);
      const previousAge = sinceLaunch;
      sinceLaunch += step;
      const launch = !silent && (fresh || (drop && !locked) ||
        (sinceLaunch > 0.57 + 0.56 * drift && strong && onsets.kick.since < 0.14) ||
        sinceLaunch > 1.22 + 0.58 * drift);
      if (launch) {
        sinceLaunch = 0;
        capStrength = (0.76 + 0.55 * pulse) * (1 - 0.23 * drift);
        const wave = audio.waveformFloat({ fftSize: 256 });
        for (let i = 0; i < 32; i++) u[4 * WAVE + i] = Math.max(-1, Math.min(1, wave[i * 8] * sens));
      }
      // Strike immediately on kicks. Give the sheet time to form on a
      // breath between hits, distributing its dose over simulation time.
      const duration = 0.045 + 0.085 * drift;
      const cap = launch ? capStrength * (fresh ? 1 : pulse * 0.8) : 0;
      if (launch) capStrength -= cap;
      const dose = launch ? cap : capStrength * (clamp(sinceLaunch / duration) - clamp(previousAge / duration));
      advance(cores, dx, dy, step);
      for (let j = 0; j < 2; j++) {
        const dir = 1 - 2 * j;
        const lean = (0.09 + 0.15 * mid + drift * 0.24) * Math.sin(sway + j) + aim * mid * 0.62;
        const a = tilt + lean * (1 - 0.8 * split);
        const ax = dir * Math.cos(a), ay = dir * Math.sin(a);
        const x = dir * (-aspect * (0.31 - 0.024 * split) * (1 - drift) - drift * (portrait ? 0.38 * aspect : 0.12));
        const y = dir * (0.16 * (1 - split) + (portrait ? -0.11 : 0.15) * drift + offset) + Math.sin(sway * 0.63 + j) * 0.039;
        const power = pressure * (j ? split : 1);
        const fire = launch && (j === 0 || dual);
        u.set([x, y, ax, ay], 20 + j * 4);
        u.set([radius, power, j ? dose * split : dose, fresh ? 1.5 : 0.38], 28 + j * 4);
        if (!fire) continue;
        for (const sign of [-1, 1]) {
          const spin = sign * radius * (0.46 + 0.31 * bass + 0.19 * pulse + 0.33 * split - 0.26 * drift);
          cores.push({
            x: x - sign * ay * radius, y: y + sign * ax * radius,
            mx: 0, my: 0, vx: 0, vy: 0, spin, soft: (radius * 0.32) ** 2,
          });
        }
        if (cores.length > MAX_CORES) cores.splice(0, 2);
      }
      u.set([aspect, 1, step, phase], 0);
      u.set([pulse, kick, snare, hat], 4);
      u.set([dx, dy, 0.081 + 0.088 * treble + 0.038 * bass - 0.023 * drift, side], 8);
      const [h1, s1, v1, h2, s2, v2] = palettes[palette];
      gel(u, 12, h1 + settings.hueShift, s1, v1, blend);
      gel(u, 16, h2 + settings.hueShift, s2, v2, blend);
      u[15] = 1 + phrasing * (0.32 + 3.14 * breath * breath - 1);
      u[19] = seed;
      for (let i = 0; i < MAX_CORES; i++) {
        const c = cores[i];
        const k = 4 * (VORTICES + i);
        u[k] = c?.x ?? 0;
        u[k + 1] = c?.y ?? 0;
        u[k + 2] = c?.spin ?? 0;
        u[k + 3] = c?.soft ?? 1;
      }
      ubo.upload();
      passes.draw(flow, prog.flow);
      passes.draw(predicted, prog.predict, [fog.tex, flow.tex]);
      passes.draw(next, prog.correct, [fog.tex, flow.tex, predicted.tex]);
      [fog, next] = [next, fog];
      passes.draw(lit, prog.light, [fog.tex]);
      let prev = lit;
      for (const t of bloom) {
        passes.draw(t, prog.scatter, [prev.tex]);
        prev = t;
      }
      passes.draw(null, prog.finish, [lit.tex, bloom[1].tex, bloom[4].tex]);
      fresh = silent && fresh;
    },

    dispose: release,
  });
};

export default LiquidSmoke;

export const options = [
  choice('scene', 'Scene', scenes),
  choice('palette', 'Colors', Object.keys(palettes)),
];
