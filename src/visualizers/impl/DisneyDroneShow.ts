/**
 * The Night Garden. A single fleet in seven poses over a winter garden.
 * All distances are metres. Y is up, the promenade is on positive Z.
 */
import { createCamera } from '../lib/shots';
import { avg, beatHit, beatStrength, binFor, STRONG_BEAT } from '../lib/audio';
import { createTarget, deleteTarget, FS_IO, startGL, type GL, type Target } from '../lib/webgl2';
import { choice, toggle } from '../lib/options';
import type { FrameContext, VisualizerFactory } from '../runtime/types';

type V = [number, number, number];
const { sin, cos, exp, sqrt, abs, max, min, PI } = Math;
const TAU = 2 * PI;
const sat = (x: number) => min(1, max(0, x));
const mix = (x: number, y: number, a: number) => x + (y - x) * a;
function ease(t: number) {
  t = sat(t);
  return t * t * (3 - 2 * t);
}
function randomSequence() {
  let n = 481516;
  return () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0) / 4294967296;
}

// A level camera with lens shift. For the second view lower the eye below
// the water and put the waterline near the bottom of the texture.
const COMMON = /* glsl */ `
layout(std140) uniform U {
  vec4 res;   // output pixels, aspect, time
  vec4 cam;   // sin/cos heading, radius, elevation
  vec4 lens;  // field height at flight plane, waterline, x shift, fleet size
  vec4 fx;    // low end, roof pulse, cos/sin hue
  vec4 leftLight;
  vec4 rightLight;
} u;
uniform float mirror;
vec3 wing(float x) { return mix(u.leftLight.rgb,u.rightLight.rgb,smoothstep(-18.,18.,x)); }
float shore() { return mix(u.lens.y, .94, mirror); }
vec4 project(vec3 p) {
  float d = u.cam.z - dot(p.xz, u.cam.xy);
  vec2 q = vec2(dot(p.xz, vec2(u.cam.y,-u.cam.x)), -p.y);
  q.y += (1.-2.*mirror)*u.cam.w*(1.-d/u.cam.z);
  q *= u.cam.z/u.lens.x;
  q.x = q.x/u.res.z + u.lens.z*d;
  q.y += (shore()-.5)*d;
  return vec4(2.*q, d-120., d);
}
`;

const SKY =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D noiseMap;
uniform sampler2D woods;
float n(vec2 p) { return textureLod(noiseMap, p/256.,0.).r; }
void main() {
  vec2 p = vec2((vUv.x-.5-u.lens.z)*u.res.z, shore()-vUv.y)*u.lens.x;
  float y = max(p.y,0.);
  float t = u.res.w;
  vec2 uv = vec2(p.x+u.cam.x*85.+t*.18,y)*vec2(.045,.15);
  float low = n(uv);
  float cloud = .46*low + .26*n(uv*2.3+low) + .16*n(uv*5.2) + .08*n(uv*12.) + .04*n(uv*30.);
  float fog = exp(-y*.048);
  vec3 c = vec3(.002,.004,.013) + vec3(.009,.021,.055)*exp(-y*.021);
  c += vec3(.031,.024,.065)*fog + vec3(.105,.043,.027)*exp(-y*.12);
  c *= .58 + .72*cloud + .38*smoothstep(.35,.68,cloud);
  c += vec3(.052,.026,.038)*smoothstep(.46,.79,cloud)*exp(-y*.047);
  vec2 cell = vec2(p.x+u.cam.x*245.,y)*.38;
  vec3 s = textureLod(noiseMap,(floor(cell)+.5)/256.,0.).rgb;
  vec2 r = fract(cell)-.12-.76*s.xy;
  c += step(.76,s.z)*exp(-dot(r,r)*340.)*smoothstep(8.,40.,y)*(.025+.14*s.x*s.x);
  // Three stands of trees at different distances behind the island.
  vec3 tree = texture(woods,vec2((p.x+u.cam.x*62.)/260.+.5,clamp(y/25.,.001,.999))).rgb;
  c = mix(c,vec3(.026,.019,.046)*(.55+cloud),tree.r);
  tree = texture(woods,vec2((p.x+u.cam.x*34.)/260.+.5,clamp(y/25.,.001,.999))).rgb;
  c = mix(c,vec3(.013,.013,.028)*(.55+low),tree.g);
  tree = texture(woods,vec2((p.x-u.cam.x*12.)/260.+.5,clamp(y/25.,.001,.999))).rgb;
  c = mix(c,vec3(.002,.003,.008)+.004*wing(p.x),tree.b);
  c += (vec3(.028,.01,.006)+.009*wing(p.x))*exp(-abs(y-3.)*.28)*(.32+low);
  fragColor=vec4(c,1.);
}
`;

const HOUSE_VS =
  COMMON +
  /* glsl */ `
layout(location=0) in vec3 position;
layout(location=1) in vec3 colour;
layout(location=2) in float glass;
out vec3 light;
void main(){
  gl_Position = project(position);
  light = colour*(1.+u.fx.y*.48) + glass*wing(position.x);
}
`;
const HOUSE_FS = /* glsl */ `
in vec3 light;
out vec4 fragColor;
void main(){fragColor=vec4(light,1.);}
`;

const LED_VS =
  COMMON +
  /* glsl */ `
layout(location=0) in vec3 position;
layout(location=1) in vec3 colour;
layout(location=2) in float size;
uniform vec2 pixels;
out vec2 uv;
out vec3 light;
void main(){
  const vec2 corners[6] = vec2[6](vec2(-1,-1),vec2(1,-1),vec2(-1,1),vec2(-1,1),vec2(1,-1),vec2(1,1));
  vec4 p = project(position);
  float radius = size * min(pixels.y/900.,pixels.x/1170.) * u.cam.z/p.w;
  float width = max(radius,mix(.72,.93,mirror));
  uv = corners[gl_VertexID]*5.;
  light = colour*min(1.,pow(radius/width,1.45))*(1.+mirror*.65);
  p.xy += uv*width*2./pixels*p.w;
  gl_Position = p;
}
`;
const LED_FS = /* glsl */ `
in vec2 uv;
in vec3 light;
out vec4 fragColor;
void main(){
  float d = dot(uv,uv);
  float profile = exp(-1.6*d)+.084*exp(-.235*d);
  fragColor=vec4(light*profile,0.);
}
`;

const LAKE =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D image;
uniform sampler2D noiseMap;
void main(){
  float h=(vUv.y-u.lens.y)*u.lens.x;
  float t=u.res.w;
  float near = sqrt(max(.01,h));
  vec2 p=vec2((vUv.x-.5)*u.res.z*u.lens.x/(1.+near*.36),near*32.);
  vec2 a=textureLod(noiseMap,(p*vec2(.32,1.)+t*vec2(.47,2.1))/256.,0.).xy-.5;
  vec2 b=textureLod(noiseMap,(p*vec2(.85,2.4)-t*vec2(.7,3.8))/256.,0.).xy-.5;
  vec2 c=textureLod(noiseMap,(p*vec2(.1,.32)+t*vec2(.2,-.81))/256.,0.).xy-.5;
  vec2 slope = a + .66*b + .8*c;
  float chop=(.21+near*.53)*(.8+.55*u.fx.x);
  float x=vUv.x + slope.x*chop*.24/(u.res.z*u.lens.x);
  float y=h+slope.y*chop*3.1;
  vec3 water=vec3(.0025,.004,.010)*(.84+.32*c.x+.25*b.x);
  // A narrow reflection for the lamps and a broad vertical lobe from
  // facets steep enough to catch the lights high above the house.
  vec3 lamp=vec3(0.), sky=vec3(0.);
  for(int j=-2;j<=2;j++){
    float s=float(j);
    lamp+=textureLod(image,vec2(x,.94-(y+s*.39*chop)/u.lens.x),0.).rgb;
    float high=h*(2.5+.7*u.fx.x)+slope.y*chop*7.+s*1.6;
    sky+=textureLod(image,vec2(x+.0009*s,.94-high/u.lens.x),0.).rgb;
  }
  water += lamp*.115*exp(-h*.036) + sky*.055*smoothstep(2.,11.,h);
  water *= .81+.38*a.x+.5*b.y;
  fragColor=vec4(water,1.);
}
`;

const DOWN =
  FS_IO +
  /* glsl */ `
uniform sampler2D src;
uniform float threshold;
void main(){
  vec2 d=1./vec2(textureSize(src,0)), e=vec2(d.x,-d.y);
  vec3 c=texture(src,vUv).rgb*.5+.125*(texture(src,vUv+d).rgb+texture(src,vUv-d).rgb+
    texture(src,vUv+e).rgb+texture(src,vUv-e).rgb);
  fragColor=vec4(max(c-threshold,0.),1.);
}
`;
const UP =
  FS_IO +
  /* glsl */ `
uniform sampler2D base;
uniform sampler2D smallTex;
void main(){
  vec2 d=.72/vec2(textureSize(smallTex,0)), e=vec2(d.x,-d.y);
  vec3 b=texture(smallTex,vUv+d).rgb+texture(smallTex,vUv-d).rgb+
    texture(smallTex,vUv+e).rgb+texture(smallTex,vUv-e).rgb;
  fragColor=vec4(texture(base,vUv).rgb+.235*b,1.);
}
`;
const FILM =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D scene;
uniform sampler2D glow;
void main(){
  vec2 q = vUv-.5;
  vec3 c=texture(scene,vUv).rgb+texture(glow,vUv).rgb*.47;
  c*=1.-.62*smoothstep(.035,.55,dot(q,q));
  c=max(c*u.fx.z+cross(vec3(.57735),c)*u.fx.w+dot(c,vec3(1./3.))*(1.-u.fx.z),0.);
  c=(c*(6.2*c+.5))/(c*(6.2*c+1.7)+.06);
  float g=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))+fract(u.res.w*7.1)));
  fragColor=vec4(c+.027*(g-.5),1.);
}
`;

function textures(gl: GL) {
  const rand = randomSequence();
  function make(w: number, h: number, data: Uint8Array) {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
  }
  const noise = make(
    256,
    256,
    Uint8Array.from({ length: 256 * 256 * 4 }, () => rand() * 256)
  );
  const w = 4096,
    h = 400;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d')!;
  g.globalCompositeOperation = 'lighter';
  for (let k = 0; k < 3; k++) {
    g.fillStyle = ['red', 'lime', 'blue'][k];
    for (let i = 0; i < 385; i++) {
      const x = rand() * w;
      const poplar = rand() < 0.072;
      const tall = (poplar ? 112 : 43) * rand() + 28;
      const y = (2 - k) * 44 + 17 * sin(x * 0.015 + k) + tall * (0.4 + 0.67 * abs(sin(x / 660)));
      const r = poplar ? 7 + rand() * 9 : 19 + rand() * 32;
      g.fillRect(x - r * 0.48, 0, r * 0.96, y * 0.72);
      g.beginPath();
      g.ellipse(x, y * 0.63, r, y * 0.36, 0, 0, TAU);
      g.fill();
      for (let j = 0; j < 62; j++) {
        const a = rand() * TAU,
          bump = rand() * 6 + 1;
        const dx = x + (r + 9 * rand()) * cos(a);
        const dy = y * (0.63 + 0.36 * sin(a)) + rand() * 11;
        for (let l = 0; l < 3; l++) g.fillRect(dx + rand() * 9 - 4, dy + rand() * 10 - 4, 2, 2);
        g.beginPath();
        g.arc(dx, dy, bump, 0, TAU);
        g.fill();
      }
    }
  }
  const woods = make(w, h, new Uint8Array(g.getImageData(0, 0, w, h).data.buffer));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  canvas.width = canvas.height = 0;
  return { noise, woods };
}

// Seven glazed shells, each swept from a tilted elliptical rim. Each pane
// has a dark gasket, a copper edge and a different catch of the sky.
function lanternHouse() {
  const rand = randomSequence();
  const triangles: number[] = [],
    bulbs: number[] = [];
  const stone: V = [0.004, 0.004, 0.009],
    copper: V = [0.28, 0.091, 0.022];
  function quad(a: V, b: V, c: V, d: V, colour: V, glass = 0) {
    for (const v of [a, b, c, a, c, d]) triangles.push(...v, ...colour, glass);
  }
  function wall(x: number, x1: number, y: number, y1: number, z: number, c: V) {
    quad([x, y, z], [x1, y, z], [x1, y1, z], [x, y1, z], c);
  }
  function lamp(x: number, y: number, z: number, size: number, strength = 1) {
    bulbs.push(x, y, z, 4 * strength, 1.43 * strength, 0.36 * strength, size);
  }
  for (let i = 0; i < 480; i++) {
    const x = rand() * 260 - 130;
    const glow = rand() ** 4;
    bulbs.push(x, 0.7 + rand() ** 2 * 3, -28 - rand() * 12, glow, 0.25 * glow, 0.1 * glow, 0.56 + rand() * 0.65);
  }
  // The colonnade continues as a low promenade on either side.
  wall(-150, 150, 0, 1.05, 23, stone);
  wall(-150, 150, 0.9, 1, 23.1, [0.078, 0.027, 0.014]);
  for (let i = -18; i <= 18; i++) {
    if (abs(i) < 5) continue;
    const x = i * 7.4;
    wall(x - 0.09, x + 0.09, 1, 2.4, 23.1, stone);
    lamp(x, 2.38, 23.2, 1.23);
    for (let j = -4; j <= 4; j++) lamp(x + j * 0.76, 1.08, 23.2, 0.62, 0.18 / (1 + j * j * 0.35));
  }
  wall(-31, 31, 0, 2.7, 25, stone);
  wall(-30, 30, 2.56, 2.69, 25.1, copper);
  wall(-31, 31, 0.27, 0.39, 25.1, [0.09, 0.035, 0.01]);
  for (let i = -16; i <= 16; i++) {
    const x = i * 1.78;
    const power = 0.018 + 0.26 * rand() ** 2;
    const colour: V = [power, power * 0.31, power * 0.062];
    wall(x - 0.59, x + 0.59, 0.73, 1.66, 25.12, colour);
    for (let j = 0; j < 8; j++) {
      const a = (j * PI) / 8,
        b = ((j + 1) * PI) / 8;
      quad(
        [x + 0.59 * cos(a), 1.66, 25.12],
        [x + 0.59 * cos(b), 1.66, 25.12],
        [x + 0.59 * cos(b), 1.66 + 0.6 * sin(b), 25.12],
        [x + 0.59 * cos(a), 1.66 + 0.6 * sin(a), 25.12],
        colour
      );
    }
    wall(x - 0.053, x + 0.053, 0.73, 2.26, 25.2, stone);
    if (i % 2 === 0) lamp(x + 0.86, 2.55, 25.35, 0.93, 0.6);
  }
  for (let i = -3; i <= 3; i++) {
    const side = Math.sign(i),
      k = abs(i),
      x = i * 7.42,
      z = 14 + 0.86 * k;
    const h = [9.4, 8.2, 6.3, 4.4][k],
      radius = [9.5, 8, 7.5, 7.4][k];
    const m = 24 - k * 4;
    function pane(a: number, b: number, bias = 0): V {
      const t = PI * a,
        r = cos(b * 1.55);
      return [
        x + radius * r * cos(t) - side * b * b * 3.1,
        2.7 + h * sin(b * 1.55),
        z + (8 - k * 0.83) * r * sin(t) + bias,
      ];
    }
    for (let j = 0; j < m; j++) {
      for (let l = 0; l < 8; l++) {
        const a = j / m,
          b = (j + 1) / m,
          v = l / 8,
          w = (l + 1) / 8;
        const warmth = (0.008 + 0.17 * rand() ** 2) * (1 - v) ** 2;
        const spec = (0.024 + 0.085 * rand()) * (0.24 + v) * (0.16 + 0.96 * sin(a * PI) ** 6);
        quad(pane(a, v), pane(b, v), pane(b, w), pane(a, w), [warmth + 0.005, warmth * 0.35 + 0.011, 0.024], spec);
        quad(pane(a, v, 0.05), pane(a + 0.009, v, 0.05), pane(a + 0.009, w, 0.05), pane(a, w, 0.05), stone);
        if (j % 2 === 0) {
          quad(pane(a, v, 0.09), pane(a + 0.004, v, 0.09), pane(a + 0.004, w, 0.09), pane(a, w, 0.09), copper, 0.13);
        }
        quad(
          pane(a, v, 0.1),
          pane(b, v, 0.1),
          pane(b, v + 0.012, 0.1),
          pane(a, v + 0.012, 0.1),
          l === 0 ? copper : stone,
          0.024
        );
        if (j % 3 === 0 && l % 2 === 0) lamp(...pane(a, v, 0.22), 0.77, 0.52);
      }
    }
  }
  for (let j = 0; j < 64; j++) {
    const a = (TAU * j) / 64;
    lamp(2.16 * cos(a), 12.92 + 0.19 * sin(a), 14 + 2.16 * sin(a), 0.83, 0.56);
  }
  lamp(0, 12.76, 14, 3.5, 2);
  for (let j = -55; j <= 55; j++) {
    // Bushes along the stone embankment, broken up by path lights.
    const x = j * 0.55;
    const h = 0.29 + rand() ** 2 * 0.63 * (0.5 + 0.5 * cos(j * 0.51));
    wall(x - 0.38, x + 0.38, 0.12, h, 25.9, [0.002, 0.003, 0.006]);
    if (j % 6 === 0) lamp(x, 0.43, 26, 0.76, 0.35);
  }
  return { triangles: new Float32Array(triangles), bulbs };
}

// Cubic strokes are measured once so even the hooked tips have uniform spacing.
type Point = [number, number];
type Path = (t: number) => Point;
function stroke(...p: number[]): Path {
  const points: Point[] = [[p[0], p[1]]],
    lengths = [0];
  let total = 0;
  for (let i = 0; i + 7 < p.length; i += 6) {
    for (let j = 1; j <= 64; j++) {
      const b = j / 64,
        a = 1 - b;
      const at = (k: number) => a * a * a * p[k] + 3 * a * b * (a * p[k + 2] + b * p[k + 4]) + b * b * b * p[k + 6];
      const x = at(i),
        y = at(i + 1),
        prev = points[points.length - 1];
      total += Math.hypot(x - prev[0], y - prev[1]);
      lengths.push(total);
      points.push([x, y]);
    }
  }
  return (t) => {
    const l = t * total;
    let j = 1;
    while (j < lengths.length - 1 && lengths[j] < l) j++;
    const a = points[j - 1],
      b = points[j],
      u = (l - lengths[j - 1]) / (lengths[j] - lengths[j - 1]);
    return [mix(a[0], b[0], u), mix(a[1], b[1], u)];
  };
}
function oval(x: number, y: number, r: number, s: number, tilt = 0): Path {
  return (t) => {
    const a = r * cos(t * TAU),
      b = s * sin(t * TAU);
    return [x + a * cos(tilt) - b * sin(tilt), y + a * sin(tilt) + b * cos(tilt)];
  };
}
const enum Row {
  Edge,
  Fringe,
  Vein,
  Gold,
  Eye,
  Body,
  Feelers,
  Dust,
}
interface Slot {
  x: number;
  y: number;
  bank: number;
  row: Row;
  t: number;
  band: number;
}
// The same rows serve all three drawings. In particular the curled lower
// petals and leaf tips are the same two strings of lights as the moth tails.
function orchid(): Path[] {
  return [
    stroke(2, 2, 5, 22, 18, 28, 29, 24, 35, 21, 32, 14, 27, 10, 36, 15, 45, 13, 51, 9),
    stroke(51, 9, 59, 3, 50, -6, 39, -6, 27, -6, 20, -2, 14, 1, 10, 3, 7, 2, 3, 1),
    stroke(5, 4, 12, 22, 25, 26, 29, 20, 32, 15, 23, 10, 16, 6),
    oval(18, 13, 6.6, 3.7, 0.76),
    oval(18, 13, 3.8, 1.52, 0.76),
    stroke(6, 3, 10, 9, 11, 15, 19, 19),
    stroke(11, 4, 20, 5, 26, 9, 35, 10),
    stroke(5, 8, 7, 19, 12, 22, 17, 23),
    stroke(28, 6, 36, 9, 41, 9, 46, 8),
    stroke(34, 4, 41, 6, 46, 5, 49, 5),
    stroke(37, 1, 43, 3, 46, 2, 48, 2),
    stroke(38, -2, 42, -2, 45, -1, 48, 0),
    stroke(18, 2, 26, 3, 32, 2, 38, 3),
    stroke(4, -1, 12, -1, 19, -7, 31, -8, 39, -9, 41, -14, 37, -17),
    stroke(37, -17, 26, -25, 19, -13, 15, -16, 11, -20, 17, -24, 8, -25, 4, -26, 3, -23, 0.1, -23),
    stroke(0.1, -23, 5, -19, 1, -17, 5, -12, 8, -9, 11, -11, 11, -7, 11, -5, 6, -3, 3, -3),
    oval(24, -12, 6.8, 3, -0.25),
    oval(24, -12, 3.2, 1.38, -0.25),
    stroke(12, -5, 19, -8, 20, -8, 24, -8),
    stroke(14, -12, 17, -15, 21, -16, 25, -17),
    stroke(24, -17, 26, -18, 31, -18, 35, -16),
    stroke(11, -9, 12, -14, 7, -15, 7, -21),
    stroke(2, -6, 7, -8, 3, -12, 2, -14),
    stroke(30, -10, 33, -10, 36, -11, 36, -12),
    stroke(31, -13, 33, -14, 35, -14, 36, -13),
    stroke(8, -16, 11, -20, 11, -22, 7, -23),
    stroke(5, -5, 8, -7, 8, -11, 3, -18),
    stroke(0.2, 24, 6, 19, 4, 12, 1, 6),
    stroke(0.2, 5, 6, 4, 6, -3, 0.2, -6),
    stroke(0.2, 3, 3, 2, 3, -2, 0.2, -3),
    stroke(0, -29, -7, -17, 12, -14, 2, -4, 2, 7, 11, 10, 18, 13),
  ];
}

function seed(): Path[] {
  return [
    stroke(1, -13, 5, 4, 15, 25, 34, 23, 47, 22, 49, 12, 45, 6),
    stroke(45, 6, 39, -3, 24, 0, 25, 10, 26, 20, 39, 19, 40, 12, 41, 6, 34, 4, 31, 9),
    stroke(3, -9, 11, 8, 17, 24, 37, 21),
    oval(16, 3, 7.2, 3.3, 1.04),
    oval(16, 3, 4, 1.46, 1.04),
    stroke(5, -12, 10, -9, 17, -6, 22, 3),
    stroke(12, -9, 22, -6, 23, 5, 24, 12),
    stroke(16, 11, 24, 19, 27, 20, 30, 19),
    stroke(40, 20, 45, 18, 45, 13, 44, 10),
    stroke(41, 15, 42, 12, 42, 9, 38, 6),
    stroke(43, 7, 39, 2, 35, 3, 33, 3),
    stroke(32, 3, 28, 6, 26, 8, 27, 11),
    stroke(29, 9, 30, 16, 38, 16, 37, 10),
    stroke(2, -16, 19, 1, 39, -13, 57, 3),
    stroke(57, 3, 50, -12, 43, -17, 28, -19, 17, -21, 14, -20, 10, -22, 7, -24, 3, -23, 1, -21),
    stroke(1, -21, 14, -13, 40, -21, 53, -1),
    oval(25, -12, 7, 2.95, 0.11),
    oval(25, -12, 3.4, 1.25, 0.11),
    stroke(5, -16, 10, -13, 13, -13, 17, -12),
    stroke(6, -18, 12, -15, 15, -15, 19, -15),
    stroke(13, -11, 19, -8, 21, -8, 25, -8),
    stroke(25, -8, 33, -8, 36, -8, 40, -7),
    stroke(33, -11, 38, -11, 41, -9, 45, -7),
    stroke(34, -13, 39, -13, 42, -11, 43, -10),
    stroke(30, -16, 34, -16, 36, -15, 39, -14),
    stroke(21, -18, 24, -17, 27, -17, 29, -17),
    stroke(37, -9, 43, -6, 50, -5, 55, 1),
    stroke(0.2, 23, 8, 14, 5, 5, 0.3, 1),
    stroke(0.1, 19, 3, 14, 3, 8, 0.1, 5),
    stroke(0.1, -1, 0.6, -6, 0.7, -10, 0.2, -14),
    stroke(0.1, -29, 1, -19, 4, -9, 12, -5, 15, 0, 14, 1, 16, 3),
  ];
}

// The four point clouds from v0.38.0, centred on the garden's flight plane.
// Seed the samples once so the same drones return to each figure on every visit.
function classicPoses(droneCount: number) {
  const rand = randomSequence();
  // Mickey Head
  const mickey: V[] = [];
  for (let i = 0; i < droneCount; i++) {
    const r = rand();
    let center: V, radius: number;
    if (r < 0.5) { center = [0, 15, 0]; radius = 20; }
    else if (r < 0.75) { center = [-22, 37, 0]; radius = 10; }
    else { center = [22, 37, 0]; radius = 10; }

    const theta = rand() * TAU;
    const phi = Math.acos(2 * rand() - 1);
    const rCube = Math.cbrt(rand()) * radius;

    mickey.push([
      center[0] + rCube * sin(phi) * cos(theta),
      center[1] - 21 + rCube * sin(phi) * sin(theta),
      center[2] + rCube * cos(phi)
    ]);
  }

  const castle: V[] = [], heart: V[] = [], spiral: V[] = [];
  for (let i = 0; i < droneCount; i++) {
    // The keep, three towers and their tapered roofs.
    const part = rand();
    let x: number, y: number;
    if (part < 0.4) {
      x = (rand() - 0.5) * 50;
      y = rand() * 20 - 20;
    } else {
      const roof = part >= 0.9;
      const tower = roof ? Math.floor(rand() * 3) : part < 0.6 ? 0 : part < 0.75 ? 1 : 2;
      const h = rand();
      const centre = [0, -18, 18][tower];
      x = centre + (rand() - 0.5) * (tower ? 8 : 12) * (roof ? 1 - h : 1);
      const top = tower ? 15 : 25;
      y = roof ? top + h * (tower ? 15 : 20) : top * h;
    }
    castle.push([x, (y - 12.5) * 0.84, (rand() - 0.5) * 10]);

    const t = rand() * TAU;
    const r = rand() * 3;
    const hx = 16 * sin(t) ** 3;
    const hy = 13 * cos(t) - 5 * cos(2 * t) - 2 * cos(3 * t) - cos(4 * t);
    heart.push([hx * 1.8 + (rand() - 0.5) * r, hy * 1.8 + 4 + (rand() - 0.5) * r, (rand() - 0.5) * 15]);

    // Tilt the six turns of fairy dust towards the level lake camera.
    const angle = rand() * PI * 12;
    const radius = angle * 2;
    const spread = (rand() - 0.5) * 3;
    const depth = sin(angle) * radius + spread;
    spiral.push([(cos(angle) * radius + spread) * 0.74, depth * 0.35 + (rand() - 0.5) * 2, depth * 0.48]);
  }
  return [mickey, castle, heart, spiral];
}

function poses() {
  const slots: Slot[] = [];
  const petals = orchid(),
    leaves = seed();
  const flower: Point[] = [],
    bud: Point[] = [];
  let bank = 0,
    band = 0,
    index = 0;
  function line(n: number, row: Row, path: Path) {
    for (let j = 0; j < n; j++) {
      const t = (j + 0.5) / n;
      const [x, y] = path(t);
      slots.push({ x, y, bank, row, t, band });
      flower.push(petals[index](t));
      bud.push(leaves[index](t));
    }
    index++;
    if (row === Row.Vein) band++;
  }
  line(63, Row.Edge, stroke(1.7, 1.7, 18, 16, 43, 24.5, 59, 24, 62, 24, 63, 22, 61, 20));
  line(
    79,
    Row.Fringe,
    stroke(61, 20, 54, 14, 58, 11, 52, 10, 48, 9, 52, 5, 46, 5, 42, 5, 45, 1, 39, 1, 25, -0.2, 14, 3, 2, -1)
  );
  line(40, Row.Vein, stroke(8, 5, 28, 17, 45, 21, 58, 22));
  line(28, Row.Eye, oval(38, 11.1, 5.6, 3.85, 0.29));
  line(15, Row.Gold, oval(38, 11.1, 3.1, 1.95, 0.29));
  line(21, Row.Vein, stroke(5, 1.6, 15, 7, 23, 7, 30, 10.6));
  line(23, Row.Vein, stroke(9, 1.6, 18, 3.8, 27, 3, 36, 5.5));
  line(15, Row.Vein, stroke(22, 9.3, 29, 12, 29, 14, 35, 16.3));
  line(10, Row.Vein, stroke(44.5, 14, 51, 17, 52, 19, 55, 20));
  line(9, Row.Vein, stroke(45, 11, 50, 12, 50, 14, 55, 15));
  line(8, Row.Vein, stroke(43, 7, 46, 7, 49, 9, 51, 10));
  line(7, Row.Vein, stroke(36, 4, 38, 4, 39, 4, 43, 5));
  line(16, Row.Gold, stroke(58, 19, 50, 16, 54, 6, 40, 3));
  bank = 1;
  line(41, Row.Edge, stroke(2, -2.3, 14, 1.4, 29, -2.4, 41, -0.5));
  line(
    54,
    Row.Fringe,
    stroke(
      41,
      -0.5,
      42,
      -7,
      36,
      -6,
      36,
      -9,
      36,
      -13,
      31,
      -12,
      30,
      -15,
      28,
      -21,
      23,
      -14,
      20,
      -21,
      17,
      -28,
      9,
      -25,
      8,
      -20
    )
  );
  line(45, Row.Edge, stroke(8, -20, 18, -28, 20, -13, 13, -14, 8, -15, 11, -10, 7, -10, 3, -10, 4, -6, 2, -3));
  line(28, Row.Eye, oval(23, -8.4, 5.4, 4, -0.17));
  line(15, Row.Gold, oval(23, -8.4, 3.1, 2, -0.17));
  line(13, Row.Vein, stroke(4, -3, 9, -4, 10, -8, 15, -9));
  line(11, Row.Vein, stroke(6, -2, 10, -2, 13, -3, 17, -5.7));
  line(10, Row.Vein, stroke(9, -9, 14, -10, 14, -13, 18, -13));
  line(12, Row.Vein, stroke(18, -3, 24, -2, 27, -4, 31, -3));
  line(9, Row.Vein, stroke(27, -4, 32, -4, 34, -3, 39, -2));
  line(7, Row.Vein, stroke(30, -7, 33, -7, 34, -6, 38, -5));
  line(6, Row.Vein, stroke(29, -10, 31, -10, 32, -10, 34, -9));
  line(7, Row.Vein, stroke(24, -14, 26, -14, 29, -13, 31, -12));
  line(17, Row.Gold, stroke(38, -3, 33, -13, 25, -12, 19, -18));
  bank = 2;
  line(26, Row.Feelers, stroke(0.9, 5, 4, 15, 15, 20, 14, 14, 13, 12, 10, 13, 11, 15));
  line(22, Row.Body, stroke(0.18, 5, 3.2, 5, 0.9, 1, 1.56, -2, 1.4, -5, 1.3, -10, 0.13, -13));
  line(11, Row.Gold, stroke(0.15, 2, 0.56, -2, 0.38, -5, 0.16, -9));
  bank = 3;
  line(32, Row.Dust, stroke(0, -29, 10, -25, -7, -13, 1, -7, 6, -3, 17, -9, 23, -8));
  const garden = [slots.map(({ x, y }): Point => [x, y]), flower, bud];
  // Expand the two wings into individual flights so the spiral can be asymmetric.
  const positions = garden.map((half) => [-1, 1].flatMap((sign) => half.map(([x, y]): V => [sign * x, y, 0])));
  positions.push(...classicPoses(slots.length * 2));
  return { slots, positions };
}

const PALETTE_NAMES = ['lagoon', 'ember', 'frost', 'gold', 'blue', 'pink', 'violet'];
const palettes: V[][] = [
  [
    [0.055, 1, 0.62],
    [0.016, 0.26, 1],
    [0.46, 0.06, 1],
    [1, 0.32, 0.034],
    [1, 0.047, 0.067],
  ],
  [
    [1, 0.145, 0.045],
    [0.98, 0.034, 0.32],
    [0.36, 0.055, 1],
    [1, 0.61, 0.12],
    [0.36, 0.68, 1],
  ],
  [
    [0.39, 0.75, 1],
    [0.043, 0.31, 1],
    [0.4, 0.15, 1],
    [1, 0.54, 0.32],
    [0.13, 1, 0.81],
  ],
  // Gold, blue, pink and violet, in the order of the original show.
  [[1, 0.61, 0.14], [1, 0.87, 0.42], [1, 0.34, 0.05], [1, 0.91, 0.69], [1, 0.49, 0.08]],
  [[0.09, 0.44, 1], [0.03, 0.86, 1], [0.16, 0.15, 1], [0.44, 0.9, 1], [1, 0.62, 0.18]],
  [[1, 0.02, 0.12], [1, 0.04, 0.36], [0.84, 0.02, 0.19], [1, 0.24, 0.45], [1, 0.75, 0.53]],
  [[0.54, 0.08, 1], [0.94, 0.04, 0.86], [0.26, 0.12, 1], [0.85, 0.44, 1], [0.26, 0.92, 1]],
];

const gardenFigures = ['moth', 'orchid', 'seed'];
const classicFigures = ['mickey', 'castle', 'heart', 'spiral'];
const figures = [...gardenFigures, ...classicFigures];
// The seed grows back into the orchid and moth after the classic sequence.
const programme = ['moth', ...classicFigures, 'seed', 'orchid'].map((name) => figures.indexOf(name));

function flight(bulbs: number[], params: URLSearchParams) {
  const { slots: shape, positions } = poses();
  const data = new Float32Array(bulbs.length + shape.length * 14);
  data.set(bulbs);
  const fixedPalette = PALETTE_NAMES.indexOf(params.get('palette') ?? '');
  const fixedFigure = figures.indexOf(params.get('figure') ?? '');
  const shots = ['lake', 'bank', 'canopy'];
  const camera = createCamera(shots, params.get('shot'), () => shots[shot], i => {
    if (i >= 0) shot = i;
    shotBars = shotAge = 0;
  });
  const holdDrop = params.get('drop') === '1';
  const rest = params.get('rest') === '1';
  let figure = max(0, fixedFigure),
    target = figure,
    turn = 1,
    cue = 0;
  let shot = max(0, camera.index),
    cuts = 0,
    age = 0,
    shotAge = 0,
    bars = 0,
    shotBars = 0;
  let fast = 0,
    slow = 0,
    warm = 0,
    cooldown = 10,
    armed = 0,
    rising = false,
    finale = 2;
  const colours = palettes[0].map((c) => c.slice());
  let time = 0,
    pulse = 0,
    bass = 0,
    mid = 0,
    flap = 0,
    pollen = 0,
    pitch = 0,
    awake = 1;
  let sweep = 1,
    sparkle = 0,
    beat = 0;
  const bands = new Float32Array(16);
  // Upper and lower eyespot centres, indexed like the three flight poses.
  const centres = [
    [38, 11.1, 23, -8.4],
    [18, 13, 24, -12],
    [16, 3, 25, -12],
  ];
  function update({ audio, dt, settings }: FrameContext, u: Float32Array, aspect: number) {
    const { sensitivity, speed, hueShift, scale } = settings;
    const { kick, snare, hat } = audio.onsets;
    const active = !audio.silent && !rest;
    const step = dt * speed;
    time += step;
    const amp = (v: number) => (active ? sat(v * sensitivity) : 0);
    const follow = (x: number, y: number, t: number) => mix(x, y, 1 - exp(-dt / t));
    awake = follow(awake, active ? 1 : 0, active ? 0.22 : 1.6);
    bass = follow(bass, amp((audio.bands.bass + audio.bands.sub) * 0.6), 0.21);
    mid = follow(mid, amp((audio.bands.mid + audio.bands.lowMid) * 0.8), 0.16);
    const fft = audio.spectrum({ fftSize: 2048, smoothing: 0.64 });
    let sum = 0,
      moment = 0;
    for (let j = 0; j < 16; j++) {
      const lo = binFor(70 * 1.35 ** j, audio.sampleRate, fft.length);
      const hi = binFor(70 * 1.35 ** (j + 1), audio.sampleRate, fft.length);
      const power = avg(fft, lo, max(lo + 1, hi)) / 255;
      bands[j] = follow(bands[j], amp(power * 1.38), 0.052);
      if (j >= 4 && j <= 12) {
        sum += power;
        moment += power * (j - 4);
      }
    }
    pitch = follow(pitch, sum > 0.1 ? amp(moment / (sum * 6)) : 0, 0.25);
    pulse *= exp(-dt / 0.094);
    if (active && beatHit(audio)) {
      pulse = max(pulse, amp(beatStrength(audio)));
      if (beatStrength(audio) >= STRONG_BEAT) beat++;
    }
    // A rise in level can precede the kick by several beats. Remember one
    // crossing, expire it after four seconds and wait for a fresh rise.
    const rms = active ? audio.level.rms : 0;
    if (!active) {
      armed = warm = 0;
      rising = false;
      finale = 2;
    } else {
      fast = warm ? follow(fast, rms, 0.3) : rms;
      slow = warm ? follow(slow, rms, 6) : rms;
      warm += dt;
      cooldown += dt;
      armed = max(0, armed - dt);
      if (fast < 1.12 * slow) rising = false;
      if (!rising && fast > 1.36 * slow && slow > 0.009 && warm > 4) {
        rising = true;
        if (cooldown > 10) armed = 4;
      }
    }
    const strong = active && beatHit(audio) && beatStrength(audio) >= STRONG_BEAT;
    const bar = strong && (audio.beat.barKnown ? audio.beat.downbeat : beat % 4 === 0);
    const drop = armed > 0 && ((kick.hit && kick.strength >= 0.75) || (strong && kick.since < 0.08));
    if (drop) {
      finale = cooldown = armed = 0;
    }
    finale += dt / max(1.25, 4 * audio.beat.period);
    if (holdDrop && active) finale = 0.32 + 0.32 * sin(time * 2.7);
    if (bar) {
      bars++;
      shotBars++;
    }
    // Complete a flight even if the music stops. Never cut across a turn.
    turn = min(1, turn + step / 3.65);
    if (turn === 1) figure = target;
    if (active) {
      age += step;
      shotAge += step;
      if (fixedFigure < 0 && turn === 1 && !drop && ((bar && (bars >= 8 || age > 13) && age >= 9) || age > 21)) {
        cue = (cue + 1) % programme.length;
        target = programme[cue];
        turn = age = bars = 0;
      }
      if (!camera.held && turn === 1 && (drop || (bar && shotBars >= 4 && shotAge > 5) || shotAge > 19)) {
        shot = drop ? 0 : [2, 0, 1, 0][cuts++ % 4];
        shotBars = shotAge = 0;
      }
    }
    if (snare.hit) sweep *= -1;
    if (hat.hit) sparkle = (sparkle + 3) % 11;
    const drive = audio.beat.confidence < 0.3 ? 0.31 : 1;
    const glint = amp(hat.envelope ** 3 * min(1, hat.strength)) * drive;
    const strike = amp(kick.envelope * min(1, kick.strength)) * drive;
    const slash = amp(min(1, snare.strength)) * drive;
    flap += step * (0.52 * awake + 1.68 * bass + 0.5 * mid);
    pollen = (pollen + step * (0.19 + 0.55 * mid)) % 1;
    const narrow = sat((1.36 - aspect) * 1.25);
    const size = scale < 1 ? mix(0.67, 1, scale * 2 - 1) : 1 + 0.058 * (scale - 1);
    const bankView = shot === 1,
      close = shot === 2;
    const height = max(close ? 93 : bankView ? 112 : 102, ((close ? 143 : 154) * max(1, size * 0.975)) / aspect);
    const heading = (bankView ? -0.36 : close ? 0.2 : 0) + 0.057 * sin(time * 0.16);
    const line = mix(close ? 0.93 : bankView ? 0.83 : 0.803, close ? 0.71 : 0.655, narrow);
    const cy = max(44.2, height * (0.423 - 0.135 * narrow));
    const shift = (bankView ? 0.062 : close ? -0.023 : 0) * (1 - narrow);
    const ring = finale < 1 ? sat(sensitivity) * (1 - ease((finale - 0.7) / 0.3)) : 0;
    u.set(
      [
        aspect,
        time,
        sin(heading),
        cos(heading),
        close ? 285 : 355,
        close ? 16 : bankView ? 1.6 : 4,
        height,
        line,
        shift,
        size,
        bass,
        strike + ring,
        cos((hueShift * PI) / 180),
        sin((hueShift * PI) / 180),
      ],
      2
    );
    let at = bulbs.length;
    const palette = colours;
    const desired = palettes[fixedPalette < 0 ? target : fixedPalette];
    for (let i = 0; i < palette.length; i++) {
      for (let c = 0; c < 3; c++) palette[i][c] = follow(palette[i][c], desired[i][c], warm < dt * 2 ? 0.001 : 0.66);
    }
    const fromClassic = Number(figure >= gardenFigures.length);
    const toClassic = Number(target >= gardenFigures.length);
    let drone = 0;
    for (const sign of [-1, 1]) {
      let red = 0,
        green = 0,
        blue = 0;
      for (let i = 0; i < shape.length; i++) {
        const { bank, row, t, band } = shape[i];
        const from = positions[figure][drone],
          to = positions[target][drone++];
        const f = ease((turn - 0.049 * bank - 0.07 * t) / 0.78);
        const classic = mix(fromClassic, toClassic, f);
        const garden = 1 - classic;
        const travel = 4 * f * (1 - f);
        const x = mix(from[0], to[0], f),
          y = mix(from[1], to[1], f);
        const span = sat(abs(x) / mix(bank === 1 ? 47 : 61, 32, classic));
        const moth = mix(Number(figure === 0), Number(target === 0), f);
        const angle =
          0.105 + (0.105 + 0.255 * bass) * sin(flap - span * 0.98 - bank * 0.56) + travel * (bank === 0 ? 0.37 : -0.43);
        let px = x,
          py = y,
          z = mix(from[2], to[2], f);
        if (bank < 2) {
          px = x * cos(angle * garden);
          py += garden * span * ((1.4 + 1.6 * moth) * sin(flap - 0.95 * span - bank * 0.47) - 1.35 * bass);
          py += travel * (bank === 0 ? 2.3 : -2.3) * span;
          z += garden * (abs(x) * sin(angle) + (bank === 1 ? 2 : -2));
        }
        if (row === Row.Feelers) py += garden * t * (2 + 3 * moth) * (pitch - 0.5);
        if (bank === 3) {
          px += sign * garden * sin(4 * t + time) * 1.4 * sin(PI * t);
          py = mix(py, (13.5 - cy) / size, garden * (1 - ease(t * 2.7)));
          z += garden * 14 * (1 - t);
        }
        // Keep the clouds intact on sustained bass, then expand briefly on each hit.
        const swell = mix(1, 0.96 + 0.034 * bass + 0.055 * pulse, classic);
        px *= swell;
        py *= swell;
        const rim = row === Row.Edge || row === Row.Fringe;
        const dust = row === Row.Dust;
        const gold = row === Row.Gold || row === Row.Body || dust;
        const accent = row === Row.Eye || row === Row.Feelers;
        const colour = gold ? palette[3] : row === Row.Fringe ? palette[1] : palette[0];
        const inner = row === Row.Vein;
        const fade = inner ? 0.5 + 0.48 * sin(PI * t) : row === Row.Edge ? 0.28 * (1 - span) : 0;
        const shade = bank === 1 ? palette[2] : palette[1];
        const reach = inner ? ease((bands[band] - 0.85 * t) * 6) : 0;
        let power = inner ? (0.32 + 1.3 * reach) * (1 - 0.9 * pulse) : rim ? 2.36 + 6 * pulse : accent ? 2.34 : 2.55;
        const flash = (rim ? pulse * 0.32 : 0) + ((rim || accent) && (i + sparkle) % 11 === 0 ? glint * 3.4 : 0);
        const delta = (sweep > 0 ? span : 1 - span) - snare.since / 0.22;
        const chase = bank < 2 && abs(delta) < 0.35 ? slash * exp(-delta * delta * 118) : 0;
        const trail = (t - pollen) * 17,
          fire = (t - kick.since / 0.28) * 9;
        if (dust) power = 0.035 + 7 * exp(-trail * trail) + 13 * strike * exp(-fire * fire);
        if (row === Row.Body) power += 6 * strike;
        const pulseGold = bank === Math.floor(beat / 4) % 2 && row === Row.Gold ? pulse * 5 : 0;
        power = (power + pulseGold) * (rim ? 0.089 + 0.911 * awake : awake);
        if (classic > 0) {
          const twinkle = 0.4 * sin(time * 2.1 + i * 7.3) + 0.65 * bands[i % bands.length];
          power = mix(power, 0.08 + awake * (1.19 + twinkle + 3.8 * pulse + strike), classic);
        }
        const gain = power * (1 - 0.88 * chase) * (1 - travel * (rim ? 0.16 : 0.86));
        let amber = 0;
        if (ring > 0) {
          const k = bank === 0 ? 0 : 2;
          const dx = x - sign * mix(centres[figure]?.[k] ?? 0, centres[target]?.[k] ?? 0, f);
          const dy = y - mix(centres[figure]?.[k + 1] ?? 0, centres[target]?.[k + 1] ?? 0, f);
          const front = (sqrt(dx * dx + dy * dy) - 52 * finale) * 0.16;
          amber = ring * ((row === Row.Eye ? 5 : 0) + 10 * exp(-front * front));
        }
        const r = gain * (mix(colour[0], shade[0], fade) + flash) + 6 * chase * palette[4][0];
        const g = gain * (mix(colour[1], shade[1], fade) + flash) + 6 * chase * palette[4][1];
        const b = gain * (mix(colour[2], shade[2], fade) + flash) + 6 * chase * palette[4][2];
        red += r + amber;
        green += g + amber * 0.41;
        blue += b + amber * 0.04;
        data[at++] = px * size;
        data[at++] = cy + py * size;
        data[at++] = z * size;
        data[at++] = r + amber;
        data[at++] = g + amber * 0.41;
        data[at++] = b + amber * 0.04;
        data[at++] = (inner ? 1.26 : dust ? 1.92 : 1.54) * sqrt(size);
      }
      const factor = 0.36 / shape.length;
      u.set([red * factor, green * factor, blue * factor, 0], sign < 0 ? 16 : 20);
    }
  }
  return { data, update, camera };
}

const DisneyDroneShow: VisualizerFactory = async ({ container }) => {
  const app = await startGL(
    container,
    'disneydroneshow',
    {
      sky: { fs: SKY, textures: ['noiseMap', 'woods'] },
      house: { vs: HOUSE_VS, fs: HOUSE_FS },
      leds: { vs: LED_VS, fs: LED_FS },
      lake: { fs: LAKE, textures: ['image', 'noiseMap'] },
      down: { fs: DOWN, textures: ['src'] },
      up: { fs: UP, textures: ['base', 'smallTex'] },
      film: { fs: FILM, screen: true, textures: ['scene', 'glow'] },
    },
    24
  );
  if (!app.ok) return app.notice;
  const { gl, canvas, passes, prog, ubo } = app;
  const { noise, woods } = textures(gl);
  const { triangles, bulbs } = lanternHouse();
  const fleet = flight(bulbs, new URLSearchParams(location.search));
  const buffers: WebGLBuffer[] = [];
  function geometry(data: Float32Array, instanced: boolean) {
    const buffer = gl.createBuffer()!;
    buffers.push(buffer);
    const vao = passes.vertexArray(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, instanced ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      for (let i = 0; i < 3; i++) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, i === 2 ? 1 : 3, gl.FLOAT, false, 28, 12 * i);
        gl.vertexAttribDivisor(i, Number(instanced));
      }
    });
    return { buffer, vao, count: data.length / 7 };
  }
  const building = geometry(triangles, false),
    lights = geometry(fleet.data, true);
  const targets: Target[] = [],
    depth: WebGLRenderbuffer[] = [];
  const down: Target[] = [],
    up: Target[] = [];
  let scene: Target, reflection: Target;
  function release() {
    targets.forEach((t) => deleteTarget(gl, t));
    depth.forEach((d) => gl.deleteRenderbuffer(d));
    targets.length = depth.length = down.length = up.length = 0;
  }
  function target(divisor: number, withDepth = false) {
    const t = createTarget(gl, Math.ceil(canvas.width / divisor), Math.ceil(canvas.height / divisor), 'rgba16f');
    targets.push(t);
    if (withDepth) {
      const d = gl.createRenderbuffer()!;
      depth.push(d);
      gl.bindRenderbuffer(gl.RENDERBUFFER, d);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, t.w, t.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    return t;
  }
  let quality = 0,
    accumulated = 0,
    frames = 0;
  function build() {
    release();
    scene = target(1, true);
    reflection = target(2 + quality, true);
    for (let i = 0; i < 5; i++) {
      const divisor = (quality === 2 ? 3 : 2) * 2 ** i;
      down.push(target(divisor));
      if (i < 4) up.push(target(divisor));
    }
  }
  function render(t: Target, mirrored: boolean) {
    for (const p of [prog.sky, prog.house, prog.leds]) {
      passes.use(p);
      gl.uniform1f(p.loc('mirror'), Number(mirrored));
    }
    gl.uniform2f(prog.leds.loc('pixels'), t.w, t.h);
    passes.draw(t, prog.sky, [noise, woods]);
    if (!mirrored) {
      gl.enable(gl.SCISSOR_TEST);
      const y = Math.floor(ubo.data[9] * t.h);
      gl.scissor(0, y, t.w, t.h - y);
      passes.draw(t, prog.lake, [reflection.tex, noise]);
      gl.disable(gl.SCISSOR_TEST);
    }
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    passes.drawInstanced(t, prog.house, building.vao, building.count, 1);
    gl.depthMask(false);
    passes.drawInstanced(t, prog.leds, lights.vao, 6, lights.count, { additive: true });
    gl.depthMask(true);
    gl.disable(gl.DEPTH_TEST);
  }
  return app.instance({
    camera: fleet.camera,
    resize(w, h, dpr) {
      const ratio = min(dpr, sqrt(3300000 / max(1, w * h)));
      canvas.width = max(2, Math.round(w * ratio));
      canvas.height = max(2, Math.round(h * ratio));
      quality = frames = accumulated = 0;
      build();
    },
    frame(ctx) {
      if (ctx.time > 2 && quality < 2) {
        accumulated += ctx.dt;
        if (++frames >= 90) {
          if (accumulated / frames > 0.021) {
            quality++;
            build();
          }
          accumulated = frames = 0;
        }
      }
      ubo.data[0] = canvas.width;
      ubo.data[1] = canvas.height;
      fleet.update(ctx, ubo.data, canvas.width / canvas.height);
      ubo.upload();
      gl.bindBuffer(gl.ARRAY_BUFFER, lights.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, fleet.data);
      render(reflection, true);
      render(scene, false);
      let src = scene;
      passes.use(prog.down);
      for (const dst of down) {
        gl.uniform1f(prog.down.loc('threshold'), src === scene ? 0.047 : 0);
        passes.draw(dst, prog.down, [src.tex]);
        src = dst;
      }
      for (let j = up.length - 1; j >= 0; j--) {
        passes.draw(up[j], prog.up, [down[j].tex, src.tex]);
        src = up[j];
      }
      passes.draw(null, prog.film, [scene.tex, src.tex]);
    },
    dispose() {
      release();
      gl.deleteTexture(noise);
      gl.deleteTexture(woods);
      buffers.forEach((b) => gl.deleteBuffer(b));
    },
  });
};

export default DisneyDroneShow;

export const options = [
  choice('figure', 'Figure', figures),
  choice('palette', 'Colors', PALETTE_NAMES),
  toggle('rest', 'Resting drones', { help: 'Keep the drones calm, as in a silent moment.' }),
];
