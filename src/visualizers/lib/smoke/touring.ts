/** Touring moving head. The plinth is bolted down, the fork pans about Y and
 * the barrel tilts on the fork's X axle. Only the glass emits light. */
import { Part } from '../kinetic/stage';
import type { Frame, Mesh, P2, V3 } from '../mesh';

export const AXLE_HEIGHT = .86;
export const LENS_OFFSET = .397;

const shell = 0, metal = 1, recess = 2, glass = 3;

/** Revolve the bearing and fasteners about the side of the fork. */
function hub(mesh: Mesh, sign: number, y: number, z: number, profile: P2[], mat: number, sides = 24) {
  const frames: Frame[] = [];
  for (let i = 0; i <= sides; i++) {
    const a = i * 2 * Math.PI / sides;
    frames.push({ p: [0, y, z], up: [sign, 0, 0], out: [0, Math.cos(a), Math.sin(a)] });
  }
  mesh.sweep(frames, profile, mat);
}

// Soften just the bevel normals. The large flat panels stay flat and the
// narrow shoulder catches a thin, moving highlight as the head turns.
function casting(m: Mesh, at: V3, size: V3, bevel: number) {
  const start = m.vertices;
  m.box(at, size, bevel, shell);
  for (let i = start * 4; i < m.pos.length; i += 4) {
    for (let k = 0; k < 3; k++) {
      if (Math.abs(m.pos[i+k] - at[k]) < size[k] * .5 - bevel * .5) m.nrm[i+k] *= .28;
    }
  }
}

function barrel(m: Mesh) {
  // Local Y points out of the lens. A bank of cooling fins sits behind the front casting.
  casting(m, [0, -.261, 0], [.627, .416, .644], .095);
  casting(m, [0, -.391, 0], [.637, .037, .647], .018);
  m.box([0, -.565, 0], [.547, .444, .455], .072, recess);
  for (const sign of [-1, 1]) {
    casting(m, [sign * .285, -.533, 0], [.048, .404, .375], .021);
    for (let i = 0; i < 10; i++) {
      const z = .268 - .003 * Math.max(0, i - 6) ** 2;
      casting(m, [0, -.456 - .034 * i, sign * z], [.523, .016, .096], .006);
    }
  }
  // Separate lip, lens seat and convex front element. Leave a dark gap around the optic.
  m.lathe([0, 0, 0], [[.3,-.068],[.3,-.033],[.286,-.015],[.276,-.015],[.276,-.044]], 48, shell);
  m.lathe([0, 0, 0], [[.274,-.055],[.274,-.007],[.266,.001],[.241,.001],[.234,-.007],[.234,-.052]], 48, metal);
  m.lathe([0, 0, 0], [[.234,-.028],[.217,-.028],[.217,-.055]], 48, recess);
  m.lathe([0, 0, 0], [[.222,-.048],[.19,-.032],[.14,-.018],[.072,-.009],[0,-.006]], 48, glass);
  for (let i = 0; i < 4; i++) {
    const a = (i + .5) * Math.PI / 2;
    const at: V3 = [.305 * Math.cos(a), -.053, .305 * Math.sin(a)];
    m.lathe(at, [[.017,-.002],[.017,.003],[.013,.007],[.008,.007],[.008,0]], 8, metal);
    m.lathe(at, [[.009,.002],[0,.002]], 6, recess);
  }
}

function fork(m: Mesh) {
  m.lathe([0,0,0], [[.25,-.641],[.25,-.597],[.22,-.58]], 32, metal);
  casting(m, [0,-.534,0], [.925,.148,.366], .031);
  for (const s of [-1,1]) {
    // Flare the foot of the fork, keeping the top narrow enough for a full tilt.
    const start = m.vertices;
    casting(m, [s * .398,-.211,0], [.135,.59,.274], .027);
    for (let i = start * 4; i < m.pos.length; i += 4) {
      m.pos[i + 2] *= 1 + .68 * Math.max(0, -m.pos[i + 1]);
    }
    hub(m, s, 0, 0, [[.116,.299],[.116,.339],[.152,.347],[.152,.451],[.142,.465],[0,.465]], shell);
    hub(m, s, 0, 0, [[.132,.462],[.132,.479],[.123,.487],[.113,.487],[.113,.48],[0,.48]], metal);
    hub(m, s, 0, 0, [[.108,.479],[.108,.488],[.101,.495],[0,.495]], shell);
    for (const z of [-.103,.103]) {
      hub(m, s, -.428, z, [[.023,.463],[.023,.47],[.018,.475],[.01,.475],[.01,.467],[0,.467]], metal, 8);
    }
  }
}

function plinth(m: Mesh) {
  casting(m, [0,-.729,0], [1.035,.188,.67], .04);
  casting(m, [0,-.644,0], [.96,.036,.61], .012);
  m.box([0,-.659,0], [.998,.009,.64], .004, recess);
  for (const s of [-1,1]) {
    for (const t of [-1,1]) {
      for (const x of [.27,.432]) {
        const frames: Frame[] = [];
        for (let i = 0; i <= 8; i++) {
          const a = i * Math.PI / 4;
          frames.push({ p: [s * x, -.73, t * .335], up: [0,0,t], out: [Math.cos(a),Math.sin(a),0] });
        }
        m.sweep(frames, [[.02,-.002],[.02,.002],[.015,.007],[.009,.007],[.009,.001],[0,.001]], metal);
      }
      m.box([s * .41,-.839,t * .242], [.126,.042,.116], .012, recess);
    }
    // Recessed grille in the front and back and a carry slot on each end.
    m.box([0,-.73,s * .334], [.428,.106,.012], .005, recess);
    for (let j = -5; j <= 5; j++) {
      casting(m, [.036 * j,-.73,s * .342], [.012,.103,.015], .004);
    }
    m.box([s * .518,-.73,0], [.012,.083,.382], .005, recess);
  }
}

export function projectors() {
  const head = new Part(4), stand = new Part(4), base = new Part(4);
  barrel(head.mesh);
  fork(stand.mesh);
  plinth(base.mesh);
  // Only ceiling fixtures have a suspension tube.
  const ceiling = new Part(2);
  ceiling.mesh.lathe([0,0,0], [[.065,-4],[.065,-.81]], 12, metal);
  return { head, stand, base, ceiling };
}

export const POSE = /* glsl */ `
void pose() {
  vec3 axis = normalize(B.xyz);
  vec3 right = normalize(vec3(C.z,0.,-C.y));
  mat3 basis = mat3(right,axis,cross(right,axis));
  world = A.xyz + basis*local;
  normal = basis*normal;
}
`;

export const SHADE = /* glsl */ `
vec3 shade(vec3 n,vec3 v) {
  vec3 lamp = light(A.w);
  float edge = p5(1.-sat(dot(v,n)));
  if (mat == ${glass}.) {
    // Resolve the fine concentric steps only when they span enough pixels.
    float r = length(local.xz)/.222;
    float circles = (.5+.5*cos(r*105.)) * exp(-sq(32.*fwidth(r)));
    float iris = .09+.64*circles+.85*bell((r-.89)*32.)+.17*bell((r-.48)*13.);
    float reflection = bell((r-.78)*72.)*sat(dot(n,normalize(vec3(.24,.89,.31))));
    float core = bell(r*4.35);
    vec3 optic = lamp*(iris+core*6.8)+vec3(1.,1.,1.)*(1.82*core+.031*circles);
    return C.x*optic + 1.05*metal(n,v,.026) + .18*edge + .81*reflection;
  }
  // Textured moulding. Sample in part coordinates so the grain follows pan and tilt.
  vec2 uv = local.xy + vec2(.63,-.82)*local.z;
  vec3 grain = texture(noiseT,uv*16.).rgb-.5;
  bool steel = mat == ${metal}.;
  float rough = steel ? .09 : .27;
  vec3 N = normalize(n+grain*(steel ? .024 : .093));
  vec3 r = reflect(-v,N);
  float key = sat(dot(N,normalize(vec3(-.25,.84,.48))));
  float sheen = bell((r.y-.51+.22*r.x)/(.088+rough));
  vec3 coat = vec3(.005+.012*key+.004*grain.b);
  coat += vec3(.91,.94,1.)*(sheen*(steel ? .11 : .013)+edge*.022);
  coat += metal(N,v,rough)*(steel ? .7 : .092);
  // A cool grazing light reveals the shoulders, with the opposite colour on the back edge.
  float rim = sat(dot(N,normalize(vec3(-.2,.46,-1.))));
  coat += light(1.-A.w)*(.042*rim*rim+.16*edge);
  coat += lamp*(.073*bell((r.z+.52)*6.)+.04*edge);
  coat += vec3(.12,.13,.15)*bell((r.y-.79)*19.)*(.54+.81*grain.r);
  // Tighten the shadows around the axle, below the barrel and under the rotating plate.
  float ao = 1.;
  if (B.w == 1.) {
    ao -= .72*bell(length(local.yz+vec2(${LENS_OFFSET},0.))/.245);
    float seat = bell((length(local.xz)-.25)/.061)*smoothstep(-.082,0.,local.y);
    coat += lamp*seat*C.x*.078;
  } else if (B.w == 2.) {
    ao -= .72*bell(local.x/.31)*smoothstep(-.62,-.48,local.y);
    ao -= .38*bell((length(local.yz)-.148)/.043);
  } else {
    ao -= .92*bell(length(local.xz)/.38);
  }
  // Spill from the other projectors glances off the housing and bearing caps.
  for (int j=0; j<4; j++) {
    vec4 origin = u.bank[2*j], axis = u.bank[2*j+1];
    vec3 d = origin.xyz-world;
    float dist = length(d);
    if (dist<1.6) continue;
    vec3 l = d/dist;
    float spill = .09+.91*pow(sat(dot(-l,axis.xyz)),12.);
    float glint = pow(sat(dot(r,l)),steel ? 32. : 10.);
    coat += light(axis.w)*origin.w*spill*(.054*sat(dot(N,l))+.32*glint);
  }
  return coat*max(.12,ao)*(mat == ${recess}. ? .115 : 1.);
}
`;
