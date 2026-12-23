/** Smoke Rings. Four moving heads rake a train of vortices over black glass.
 * The lens axis, visible cone and light scattered at each tracer share a pose.
 * &scene=hall keeps the sunlit turbine hall available as an alternate setting.
 */
import type { VisualizerFactory } from '../runtime/types';
import { toggle } from '../lib/options';
import { kinetic, kineticOptions } from '../lib/kinetic/stage';
import { PROJECT } from '../lib/kinetic/light';
import { mix, TAU } from '../lib/kinetic/score';
import { norm, sub, type V3 } from '../lib/mesh';
import { VORTEX } from '../lib/smoke/vortex';
import { AXLE_HEIGHT, LENS_OFFSET, projectors, POSE, SHADE } from '../lib/smoke/touring';

const RINGS = 7;

const MIST = PROJECT + /* glsl */ `
uniform sampler2D noiseT;
uniform float samples;
out vec3 energy;
vec3 eddy(vec3 p) {
  return textureLod(noiseT,(p.xy+p.z*vec2(.71,-.54))*.116,0.).rgb-.5;
}
${VORTEX}

// bank 0..7 holds the four lens positions, powers, axes and colours.
// Scatter most strongly through the centre of a beam and towards the eye.
vec3 illuminate(vec3 p) {
  vec3 eye = normalize(u.cam.xyz*vec3(1.,side,1.)-p);
  vec3 lightSum = vec3(0.);
  for (int j=0;j<4;j++) {
    vec4 origin = u.bank[2*j], axis = u.bank[2*j+1];
    vec3 d = p-origin.xyz;
    float along = max(dot(d,axis.xyz),0.);
    vec3 off = d-along*axis.xyz;
    float width = .20+.163*along;
    float r2 = dot(off,off)/sq(width);
    float core = exp(-2.8*r2);
    float incidence = sat(dot(axis.xyz,eye));
    float scatter = .66+1.6*incidence*incidence;
    float cone = .028+.15*exp(-.38*r2)+1.79*core;
    lightSum += light(axis.w)*origin.w*scatter*cone/(1.+.042*along*along);
  }
  return lightSum;
}

void main() {
  int j = gl_InstanceID;
  vec4 motion = u.bank[8];  // travel, roll, snare, drop age
  float i = float(gl_VertexID);
  vec2 uv = fract(i*vec2(.754877666,.569840296));
  float fluff = fract(i*.438579);
  float k = uv.y, t = motion.y;
  vec3 p;
  float diameter, mass;
  if (j<${RINGS}) {
    vec4 ring = u.bank[10+j];
    float age = fract(motion.x)+float(j);
    float seed = mod(floor(motion.x)-float(j),83.)*2.4;
    float tear = smoothstep(5.35,7.,age);
    float wave = bell((motion.w-.17*age)*3.8);
    vec2 density;
    vec3 q = vortexPoint(2.*PI*uv.x,k,seed,t,.007+.44*tear+.19*wave,motion.z,density);
    q.yz = turn(.18*sin(seed+.46*t)+.18*motion.z)*q.yz;
    q.xz = turn(1.14+.15*sin(seed+.33*t))*q.xz;
    p = ring.xyz+q*ring.w;
    float fade = smoothstep(0.,.86,age)*(1.-smoothstep(5.67,7.,age));
    mass = 9.5*fade*density.x*sq(ring.w)*(1.+wave);
    diameter = ring.w*(.03+.036*fluff+.044*k*k);
  } else if (fluff<.085) {
    // Motes become visible for a moment as a beam crosses them.
    p = vec3(uv.x*10.-5.,fract(uv.y+t*.023)*5.,fract(i*.618034)*4.-2.);
    p += .21*eddy(p*.42+t*.047);
    mass = (.24+u.bank[9].x)*1.6;
    diameter = .018;
  } else {
    // A rolling veil is stretched between the rings along the draft.
    float x = 10.*(uv.x-.5), a = x*2.2+t+11.*k;
    float r = (.11+.51*k)*(.75+.25*cos(3.*x+t));
    p = vec3(x,2.3+r*sin(a)+.38*sin(1.37*x+t*.5),-.24*x+r*cos(a));
    vec3 n = eddy(p*1.63+vec3(t*.23,0.,0.));
    p += .29*n+.14*eddy(p*4.7+n-t*.12)+.056*eddy(p*9.+n);
    mass = 1.72*smoothstep(0.,.21,min(uv.x,1.-uv.x))*(1.+motion.z);
    diameter = .049+.084*fluff;
  }
  vec3 v = camera(p);
  gl_Position = project(v);
  float pixels = .5*u.rres.y*u.cam.w/max(v.z,NEAR)*(side<0. ? .5 : 1.);
  gl_PointSize = clamp(diameter*pixels,3.,17.);
  energy = illuminate(p)*mass*sq(pixels/gl_PointSize)/samples*u.fx.x;
  if (p.y<0. || v.z<.3) gl_Position = vec4(2.,2.,2.,1.);
}
`;
const PARCEL = /* glsl */ `
in vec3 energy;
out vec4 fragColor;
void main(){
  vec2 d = gl_PointCoord*2.-1.;
  float g = max(0.,1.-dot(d,d));
  fragColor = vec4(energy*g*g*g,0.);
}
`;

const stage = kinetic('smokerings', () => {
  const { head, stand, base, ceiling } = projectors();
  let travel = .38, roll = 0, sweep = 0, gust = 0;
  return {
    look: 'aurora',
    figures: ['drift'],
    shots: [
      { name: 'stage', eye: [-3.9,3.28,11.6], aim: [-.49,2.29,0], lens: 3.31, width: 5.87, arc: .1,
        portrait: { eye: [-9.7,8.6,4.7], aim: [0,2.15,0], lens: 1.91, width: 3.48, arc: .08 } },
      { name: 'low', eye: [-4.8,1.0,8.35], aim: [-1.23,2.3,.1], lens: 2.83, width: 4.75, arc: .11 },
      { name: 'axis', eye: [-9.5,2.8,2.5], aim: [0,2.33,0], lens: 3.13, width: 2.75, arc: .102 },
      { name: 'fixture', eye: [3.05,1.1,2.4], aim: [3.64,1.33,-1.61], lens: 2.45, width: 2.12, arc: .052,
        portrait: { eye: [3.42,1.03,2.53], aim: [4.57,1.59,-1.61], lens: 2.06, width: 1.27, arc: .05 } },
      { name: 'rim', eye: [-4.6,6.4,4.2], aim: [-.52,2.25,0], lens: 2.92, width: 2.84, arc: .17 },
    ],
    parts: [head, stand, base, ceiling], pose: POSE, shade: SHADE,
    particles: { vs: MIST, fs: PARCEL, count: 25800, instances: RINGS + 1 },
    rayCount: 8, beamCount: 4, haze: .27, reflection: 1.17, bloom: .167,
    animate(s, lights) {
      const hit = Math.max(s.pulse,.76*s.kick);
      travel += s.step*(.31+.42*s.level+.68*hit+.52*Math.exp(-s.dropAge));
      roll += s.step*(.74+1.22*s.mid+1.91*s.snare);
      sweep += s.step*(.41+.56*s.mid+.47*s.high+.73*hit);
      gust = mix(gust,s.snare,1-Math.exp(-13*s.step));
      const flash = Math.exp(-(((s.dropAge-.62)*2.4)**2));
      for (let i=0; i<4; i++) {
        const sign = i%2 ? 1 : -1, top = i<2;
        const pivot: V3 = [sign*(top ? 4.3 : 5.02),top ? 4.93 : AXLE_HEIGHT,top ? -2.13 : -1.61];
        const phase = sweep*(top ? 1 : -.91)+i*TAU*.287;
        const aim: V3 = [sign*(1.23+2.42*Math.sin(phase))*(1-flash),
          2.32+.51*Math.cos(phase*1.51),.34*Math.cos(phase)-sign*.39];
        const dir = norm(sub(aim, pivot));
        const lens: V3 = [pivot[0]+dir[0]*LENS_OFFSET,pivot[1]+dir[1]*LENS_OFFSET,pivot[2]+dir[2]*LENS_OFFSET];
        const tint = top ? i : 3-i;
        const power = .64+.49*s.at(.13+i*.21)+(top ? .78*hit : .74*s.snare+.28*s.hat)+.78*flash;
        head.add(...lens,tint,...dir,1,power,dir[0],dir[2]);
        stand.add(...pivot,tint,0,top ? -1 : 1,0,2,power,dir[0],dir[2]);
        base.add(...pivot,tint,0,top ? -1 : 1,0,0,power,0,1);
        if (top) ceiling.add(...pivot,tint,0,-1,0,0,power,0,1);
        lights.bank.set([...lens,power,...dir,tint],8*i);
        const length = top ? -lens[1]/dir[1] : 7.82;
        const end: V3 = [lens[0]+length*dir[0],top ? 0 : lens[1]+length*dir[1],lens[2]+length*dir[2]];
        const radius = .2+.163*length;
        lights.beam(lens,end,.2,radius,tint,power*.095,top ? power*.011 : 0);
        lights.ray(lens,end,.13,tint,power*.11,.39*radius,0);
        const throat: V3 = [lens[0]+dir[0]*.36,lens[1]+dir[1]*.36,lens[2]+dir[2]*.36];
        lights.ray(lens,throat,.17,tint,.5*power,.14,0);
        if (top) lights.spot(end[0],end[2],radius/-dir[1],radius,Math.atan2(dir[2],dir[0]),tint,.19*power,.085);
        else lights.spot(pivot[0],pivot[2],1.22,.84,0,tint,.14*power);
      }
      lights.bank.set([travel,roll,gust,s.dropAge,s.hat],32);
      for (let i=0; i<RINGS; i++) {
        const age = travel%1+i, x = (3.5-age)*1.62;
        const wave = Math.exp(-(((s.dropAge-.17*age)*3.8)**2));
        const note = s.at(.92-age*.122);
        const y = 2.36+.36*Math.sin(1.17*x+.41*roll)+.17*note;
        const r = .746+.052*age+.128*note+.085*s.bass+.14*hit+.35*wave;
        lights.bank.set([x,y,-.24*x+.18*Math.cos(roll*.3+age),r],40+4*i);
      }
    },
  };
});

const SmokeRings: VisualizerFactory = async ctx => {
  if (new URLSearchParams(location.search).get('scene') === 'hall') {
    const { default: hall } = await import('../lib/smoke/hall');
    return hall(ctx);
  }
  return stage(ctx);
};
export default SmokeRings;

export const options = [
  toggle('scene', 'Turbine hall', { value: 'hall', help: 'A sunlit hall instead of the dark stage. Colors apply to the stage.' }),
  ...kineticOptions([]),
];
