/**
 * Smoke Rings — a train of vortex rings crossing a derelict turbine hall.
 * The hall is a clean plate. Each ring is a rolled sheet of tracer particles
 * with a faster core and a loose skirt that peels away into the wake.
 */
import type { VisualizerFactory } from '../../runtime/types';
import { createTarget, deleteTarget, FS_IO, setSampling, startGL, type Target } from '../webgl2';
import { FilmQuality, hueRotate } from '../film';
import { clamp, Score, smooth } from '../kinetic/score';
import hall from '../../../images/turbine-hall.webp';

import { VORTEX } from './vortex';

const COMMON = /* glsl */ `
layout(std140) uniform U {
  vec4 view;   // visible extent in plate pixels, render pixels per unit, portrait
  vec4 air;    // clock, circulation, snare turbulence, scale
  vec4 key;    // sunlight, intensity
  vec4 fill;   // skylight, level
  vec4 music;  // roof, left and rear windows, time since drop
  vec4 panes;  // treble bands per window bay
};
`;

const TRACERS = COMMON + /* glsl */ `
uniform highp sampler3D field;
uniform vec4 ring;   // centre, projected radius, age (-1 for wakes, -2 for dust)
uniform vec3 flow;   // seed, optical mass per sample, breakup
out vec2 dye;
const float TAU = 6.2831853;
vec3 eddy(vec3 p) {
  return textureLod(field,p/32.,0.).rgb - .5;
}

// Project a small soft parcel, conserving integrated extinction when its
// diameter is clamped for sampling. Target row zero is the top of the hall.
void parcel(vec2 p, float diameter, float mass, float warmth) {
  vec2 ndc = (p-vec2(672.,378.))*2./view.xy;
  gl_Position = vec4(ndc,0.,1.);
  gl_PointSize = clamp(diameter*view.z,3.,14.);
  float d = view.z/gl_PointSize;
  dye = vec2(1.,warmth) * (mass*d*d);
}

${VORTEX}
void vortex(vec2 uv, float fluff) {
  float a = TAU*uv.x, k = uv.y;
  vec2 axis = vec2(cos(a),sin(a));
  float age = ring.w, seed = flow.x, t = air.y;
  vec2 density;
  float skirt = k*k*k;
  vec3 q = vortexPoint(a,k,seed,t,flow.z,air.z,density);
  float yaw = .25+.66*smoothstep(2.,6.,age)+.11*sin(seed+.27*t);
  vec2 xz = mat2(cos(yaw),-sin(yaw),sin(yaw),cos(yaw))*q.xz;
  float tilt = .083*sin(seed*3.+.24*t)-.134;
  vec2 pos = vec2(xz.x+tilt*q.y, q.y-.08*xz.y);
  pos *= ring.z/(1.+xz.y*ring.z*.00093);
  float sun = smoothstep(-.85,.65,axis.x+.38*axis.y+.42*density.y);
  sun = mix(sun,1.,.62*(1.-smoothstep(2.,4.,age)));
  float light = density.x+.46*sun*(1.-.28*skirt);
  float size = ring.z*(.037+.036*fluff+.025*skirt+.025*flow.z);
  parcel(ring.xy+pos,size,flow.y*light,sun);
}

// The narrow, twisted slipstream and two curling veils under it. The
// strands share a turbulent displacement field so folds stay together.
void wake(vec2 uv, float fluff) {
  float u = uv.x, k = uv.y-.5, t = air.x;
  vec2 p;
  float width, alpha;
  if (flow.x<0.) {
    p = vec2(45.+1000.*u,251.+113.*smoothstep(.29,.64,u));
    p.y += 22.*sin(29.*u+t*.88)+13.*sin(49.*u+t*.6);
    width = 34.+45.*(1.-smoothstep(.25,.55,u));
    alpha = smoothstep(.02,.25,u)*(1.-smoothstep(.66,1.,u));
  } else {
    float a = 5.4*u+.25*sin(t*.71+flow.x);
    vec2 arc = vec2(sin(a),cos(a));
    p = flow.x==0. ? vec2(585.,341.)+vec2(222.,175.)*smoothstep(.04,.82,u)+vec2(-21.,24.)*arc.yx
                   : vec2(921.,442.) + vec2(154.,93.)*arc*(1.-u);
    width = 54.;
    alpha = smoothstep(.02,.21,u)*(1.-smoothstep(.65,1.,u))*.68;
  }
  float angle = 13.*k+23.*u+t;
  vec3 q = vec3(p,0.)+vec3(sin(angle)*.4,cos(angle),sin(angle))*width*k*air.w;
  vec3 drift = vec3(t*.6,t*.25,flow.x*7.);
  vec3 n = eddy(q*.018+drift);
  vec3 m = eddy(q*.047+n-drift);
  vec3 f = eddy(q*.113+m+drift);
  q += width*(.52*n+.25*m+.09*f+.045*eddy(q*.32+f-drift));
  q.y += air.z*width*m.x;
  vec2 xy = (q.xy-vec2(672.,355.))*vec2(1.-.62*view.w,1.)+vec2(672.,355.);
  xy.y += view.w*(.18*(q.x-672.)+12.);
  float mass = flow.y*alpha*(.84+n.y+.45*m.x)*(1.-.49*view.w);
  parcel(xy,3.+5.*fluff,mass,smoothstep(135.,680.,q.x));
}

void main() {
  // A low-discrepancy sequence covers the sheet even at reduced budgets.
  float i = float(gl_VertexID);
  vec2 uv = fract(i*vec2(.754877666,.569840296));
  float fluff = fract(i*.438579);
  if (ring.w<-1.) {
    // Suspended dust is only visible where it crosses a shaft of sunlight.
    vec2 p = fract(uv+air.x*vec2(-.008,.015)*(fluff+.4))*vec2(1344.,756.);
    p += 17.*eddy(vec3(p*.011,air.x*.22)).xy;
    float shaft = p.x+.54*p.y-1110.;
    float light = exp2(-shaft*shaft*.000027);
    parcel(p,2.+4.*fluff,flow.y*light,1.);
  } else if (ring.w<0.) wake(uv,fluff);
  else vortex(uv,fluff);
}
`;

const PARCEL = /* glsl */ `
in vec2 dye;
out vec4 fragColor;
void main() {
  vec2 p = gl_PointCoord*2.-1.;
  float g = max(0.,1.-dot(p,p));
  fragColor = vec4(dye*(g*g*g),0.,0.);
}
`;

// Integrate the bright panes along three directions once. The window bars
// and roof trusses in the plate break up the shafts, even at a distance.
const WINDOWS = FS_IO + /* glsl */ `
uniform sampler2D plate;
const vec2 extent = vec2(1344.,756.);
float pane(vec2 p) {
  vec2 uv = p/extent;
  if (min(uv.x,uv.y)<0. || max(uv.x,uv.y)>1.) return 0.;
  return smoothstep(.47,.91,textureLod(plate,uv,1.35).g);
}
void main() {
  vec2 p = vUv*extent;
  vec3 rays = vec3(0.);
  for (int i=0; i<96; i++) {
    float t = (float(i)+.5)*5.;
    vec2 roof = p + vec2(.57,-1.)*t;
    vec2 side = p - vec2(.95,.62)*t;
    vec2 end = p + vec2(1.,-.47)*t;
    if (roof.y<207. && roof.x>670. && roof.x<1010.) rays.r += pane(roof);
    if (side.x<650. && abs(side.y-.29*side.x-52.)<64.) rays.g += pane(side);
    if (end.x>900. && end.x<1125. && end.y>285. && end.y<393.) rays.b += pane(end);
  }
  float glow = textureLod(plate,vUv,4.).g + textureLod(plate,vUv,6.).g;
  fragColor = vec4(rays*vec3(.066,.08,.115),max(0.,glow-.58));
}
`;

// Light crossing the hall. Compute the moving shadows and scatter at
// half resolution, leaving the surface detail to the full-size pass.
const LIGHT = COMMON + FS_IO + /* glsl */ `
uniform sampler2D windows;
uniform sampler2D smoke;
float bell(float x) { return exp2(-x*x); }
void main() {
  vec2 p = (vUv-.5)*view.xy+vec2(672.,378.);
  vec2 uv = p/vec2(1344.,756.);
  float t = air.x*.29;
  float floorMask = smoothstep(410.,620.,p.y);
  float depth = clamp((1090.-p.x+.5*(p.y-345.))/965.,0.,1.);
  // The leading edge of the drop follows the pressure wave through the hall.
  float wave = bell((music.w-1.42*depth)*3.1);
  float roofX = p.x+.57*p.y;
  float rake = .078*sin(t)+.038*sin(t*.71);
  float shift = rake*max(0.,p.y-96.);
  vec4 rays = texture(windows,uv+vec2(shift/1344.,0.));
  vec4 fixedRays = texture(windows,uv);
  float sun = music.x*(.72+.28*sin(.018*roofX+t*2.))+.83*wave;
  // Back-project to the sloping bank of windows on the left. Crossfade
  // adjacent frequency bands at the columns, keeping each beam coherent.
  float bay = (p.x-1.53*(p.y-52.))/.556;
  float note = mix(mix(panes.x,panes.y,smoothstep(190.,300.,bay)),
                   mix(panes.z,panes.w,smoothstep(530.,590.,bay)),smoothstep(392.,481.,bay));
  float side = music.y*(.64+.16*cos(.011*bay-t*3.))+.58*note+.52*wave;
  float far = music.z+.58*wave;

  // Project the moving density towards the floor, widening the penumbra
  // with distance from the smoke. Ignore samples beyond a cropped frame.
  float shadow = 0.;
  for (int i=0; i<8; i++) {
    float h = (float(i)+.5)*.125;
    float dy = max(0.,p.y-310.)*(.76+.42*h)+18.*h;
    vec2 at = vUv+vec2((.57+rake+.18*(h-.5))*dy,-dy)/view.xy;
    vec2 edge = min(at,1.-at);
    shadow += smoothstep(0.,.04,min(edge.x,edge.y))*min(1.,texture(smoke,at).r);
  }
  float transmission = exp2(-shadow*.16);
  // The far end of the roof lights the existing pools between the machines.
  float pool = bell((roofX+shift-1100.)/148.);
  float direct = (.14+.8*pool+.48*rays.r)*sun*transmission;
  float cold = side*(.14+.72*fixedRays.g);
  float haze = (1.-.91*floorMask)*(.7+.3*smoothstep(0.,265.,p.y));
  float shafts = (.23*rays.r*sun*transmission+.13*fixedRays.b*far+.072*pool*sun)*haze;
  float sky = .15*fixedRays.g*side*haze;
  float halo = fixedRays.a*mix(side,mix(sun,far,smoothstep(180.,300.,p.y)),smoothstep(580.,720.,p.x));
  fragColor = vec4(direct+.4*far*fixedRays.b, cold, shafts+.16*halo, sky);
}
`;

const COMPOSITE = COMMON + FS_IO + /* glsl */ `
uniform sampler2D light;
uniform sampler2D plate;
uniform sampler2D smoke;
uniform highp sampler3D field;
void main() {
  vec2 p = (vUv-.5)*view.xy+vec2(672.,378.);
  vec3 room = texture(plate,p/vec2(1344.,756.)).rgb;
  // Soft focus across neighbouring parcels keeps the thin folds visible.
  vec3 curl = texture(field,vec3(p*.005,air.x*.036)).rgb-.5;
  vec3 fine = texture(field,vec3(p*.013,-air.x*.056)+curl*.055).rgb-.5;
  vec2 at = vUv+(2.6*curl.xy+1.25*fine.xy)/view.xy;
  vec2 d = vec2(.68)/view.xy;
  vec2 fog = .32*texture(smoke,at).rg + .17*(
     texture(smoke,at+d).rg + texture(smoke,at-d).rg
    +texture(smoke,at+vec2(d.x,-d.y)).rg + texture(smoke,at+vec2(-d.x,d.y)).rg);
  fog *= 1.+.32*curl.z+.24*fine.z;
  float lit = fog.g/max(.0001,fog.r);
  vec4 lamps = texture(light,vUv);
  vec3 warm = key.rgb*1.65-.67, cool = fill.rgb*2.7-1.29;
  // Scale diffuse light by the photographed surface. Bright metal and
  // sunlit concrete catch a stronger response than the pits and railings.
  float value = dot(room,vec3(.28,.6,.12));
  float reflectance = smoothstep(.06,.68,value);
  vec3 bounce = warm*lamps.r + cool*lamps.g;
  vec3 ambient = mix(vec3(.54,.62,.75),vec3(.84,.84,.83),fill.w);
  room *= ambient + (.12+.36*reflectance)*bounce;
  vec3 veil = warm*lamps.b + cool*lamps.a;
  room += (1.-min(room,vec3(1.)))*(veil+.014*cool);
  vec3 scatter = mix(fill.rgb,key.rgb,lit)*(.82+.11*lamps.r+.09*lamps.g)*key.w+.52*veil;
  float opacity = 1.-exp2(-fog.r);
  vec3 color = mix(room,scatter,opacity);
  // Roll off highlights so the steelwork stays legible at the peak.
  vec3 excess = max(color-.8,0.);
  color = min(color,vec3(.8))+.22*excess/(excess+.22);
  float grain = fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  fragColor = vec4(color+(grain-.5)*.032,1.);
}
`;

const TurbineHall: VisualizerFactory = async ({ container }) => {
  const img = new Image();
  img.src = hall;
  await img.decode();
  const app = await startGL(container, 'TurbineHall', {
    mist: { vs: TRACERS, fs: PARCEL },
    windows: { fs: WINDOWS, textures: ['plate'] },
    light: { fs: LIGHT, textures: ['windows', 'smoke'] },
    composite: { fs: COMPOSITE, screen: true, textures: ['plate', 'smoke', 'light'] },
  }, 24);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const plate = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, plate);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');

  const windows = createTarget(gl, 896, 504, 'rgba16f');
  passes.draw(windows, prog.windows, [plate]);

  // Keep 3D noise on a separate texture unit from the 2D samplers.
  for (const p of [prog.mist, prog.composite]) {
    passes.use(p);
    gl.uniform1i(p.loc('field'), 3);
  }
  gl.activeTexture(gl.TEXTURE3);
  const field = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_3D, field);
  const bytes = new Uint8Array(32 ** 3 * 3);
  let randomState = 42;
  for (let i = 0; i < bytes.length; i++) {
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    bytes[i] = randomState >>> 24;
  }
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, 32, 32, 32, 0, gl.RGB, gl.UNSIGNED_BYTE, bytes);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);

  gl.activeTexture(gl.TEXTURE0);
  const score = new Score();
  const rehearse = new URLSearchParams(location.search).get('drop') === '1';
  const position = prog.mist.loc('ring'), flow = prog.mist.loc('flow');
  const budgets = [1, .76, .52];
  let quality = new FilmQuality(budgets.length);
  let smoke: Target, light: Target, travel = 0, clock = 0, spin = 0, gust = 0;
  let width = 0, height = 0, sun = .38, sky = .28, rear = .24;
  function allocate() {
    if (smoke) deleteTarget(gl, smoke);
    if (light) deleteTarget(gl, light);
    const ratio = Math.min(1, Math.sqrt(1600 * 900 * budgets[quality.index] / (width * height)));
    smoke = createTarget(gl, Math.round(width * ratio), Math.round(height * ratio), 'rg16f');
    light = createTarget(gl, Math.ceil(smoke.w / 2), Math.ceil(smoke.h / 2), 'rgba16f');
  }
  return app.instance({
    resize(w, h, dpr) {
      width = canvas.width = Math.max(1, Math.round(w * dpr));
      height = canvas.height = Math.max(1, Math.round(h * dpr));
      quality = new FilmQuality(budgets.length);
      allocate();
    },
    frame({ audio, dt, settings }) {
      if (quality.update(dt)) allocate();
      score.update(audio, dt, settings.sensitivity, settings.speed, rehearse);
      const { level, mid, bass, high, pulse, kick, snare, hat, step, dropAge } = score;
      const hit = Math.max(pulse, .76 * kick);
      clock += step * (.48 + .72 * mid + .44 * level);
      spin += step * (.82 + 1.4 * mid + 2.3 * snare);
      gust += (snare - gust) * (1 - Math.exp(-dt * 13));
      travel += step * (.24 + level * .33 + .42 * hit + .48 * Math.exp(-dropAge));
      const aspect = width / height;
      const w = Math.min(1344, 756 * aspect), h = w / aspect;
      const portrait = smooth((1.68 - aspect) / 1.24);
      const scale = clamp(settings.scale, .5, 3) ** .65 * (1 - .24 * portrait);
      const u = ubo.data;
      u.set([w, h, smoke.w / w, portrait, clock, spin, gust, scale]);
      u.set(hueRotate([1.13, 1.025, .9], settings.hueShift), 8);
      u[11] = .94 + .074 * level + .118 * hit + .045 * high;
      u.set(hueRotate([.8, .83, .87], settings.hueShift), 12);
      // A quick attack catches each hit. Let the light linger as it fades.
      const follow = (value: number, target: number) =>
        value + (target - value) * (1 - Math.exp(-dt * (target > value ? 23 : 6)));
      sun = follow(sun, .31 + .43 * bass + 1.12 * hit);
      sky = follow(sky, .23 + .52 * high + .71 * snare);
      rear = follow(rear, .24 + .76 * mid + .44 * hat);
      u[15] = clamp(.21 + level * .61 + .34 * sun);
      u.set([sun, sky, rear, dropAge], 16);
      for (let i = 0; i < 4; i++) u[20 + i] = score.at(.56 + .13 * i);
      ubo.upload();

      passes.use(prog.mist);
      gl.bindFramebuffer(gl.FRAMEBUFFER, smoke.fbo);
      gl.viewport(0, 0, smoke.w, smoke.h);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const budget = budgets[quality.index];
      gl.uniform4f(position, 0, 0, 0, -2);
      gl.uniform3f(flow, 0, 3 + high * 4 + hat * 7, 0);
      gl.drawArrays(gl.POINTS, 0, 1500);
      gl.uniform4f(position, 0, 0, 0, -1);
      for (let i = -1; i <= 1; i++) {
        const count = Math.round((i < 0 ? 54000 : 22500) * budget);
        const mass = i < 0 ? 45700 : 21600;
        gl.uniform3f(flow, i, mass * (1 + high * .7 + hat * .62) / count, 0);
        gl.drawArrays(gl.POINTS, 0, count);
      }
      // Travel counts ring spacings. Each integer crossing admits one new
      // ring at the rear without changing the seeds of the ones in flight.
      for (let i = 0; i < 8; i++) {
        const id = Math.floor(travel) - i, age = travel - id;
        const fade = smooth(age / .63) * smooth((7.29 - age) / 1.12);
        if (!fade) continue;
        const seed = id * 2.4 % (Math.PI * 2);
        const x = 1040 - 145 * Math.expm1(.286 * age);
        const y = 365 - 117 * smooth((age - 3.65) / 3.1) + portrait * (.18 * (x - 672) + 12)
          + (10 + 3 * age) * Math.sin(seed + .43 * clock) * .63;
        // A drop propagates towards the lens, overtaking the rings.
        const delay = (dropAge - age * .19) * 3.2;
        const wave = Math.exp(-delay * delay);
        const note = score.at(.89 - .105 * age);
        const radius = (21 + 4.32 * Math.exp(.505 * age)) * (1 + .105 * Math.sin(seed + .7))
          * scale * (.94 + .08 * bass + .071 * hit + .048 * note + .39 * wave);
        const loss = smooth((age - 6.15) / 1.32);
        const samples = Math.ceil((3200 + 355 * Math.min(148, radius)) * budget);
        const mass = 10.8 * radius * radius * fade * (.89 + .21 * note + .26 * Math.cos(seed));
        gl.uniform4f(position, 672 + (x - 672) * (1 - .64 * portrait), y, radius, age);
        gl.uniform3f(flow, seed, mass / samples, loss + wave * .57);
        gl.drawArrays(gl.POINTS, 0, samples);
      }
      gl.disable(gl.BLEND);
      passes.draw(light, prog.light, [windows.tex, smoke.tex]);
      passes.draw(null, prog.composite, [plate, smoke.tex, light.tex]);
    },
    dispose() {
      if (smoke) deleteTarget(gl, smoke);
      if (light) deleteTarget(gl, light);
      deleteTarget(gl, windows);
      gl.deleteTexture(plate);
      gl.deleteTexture(field);
    },
  });
};

export default TurbineHall;
