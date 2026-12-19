/** The black glass stage. Coordinates are in metres, with Y up. Mirror the actual meshes and
 * shafts through y=0 for the reflection. The floor then filters that view through its surface. */
import { FS_IO } from '../webgl2';

const fields = {
  res: 1, rres: 1, jit: 1, // output, internal resolution, subpixel jitter
  cam: 1, camR: 1, camU: 1, camF: 1,
  old: 1, oldR: 1, oldU: 1, oldF: 1,
  colA: 1, colB: 1, // two lights, exposure and bloom
  lens: 1, // focus, aperture, streak, grain
  fx: 1, // light power, haze, fade, mechanical phase
  stage: 1, // beat pulse, reflection strength
  key: 1, fill: 1, // position in metres and power of each moving light
  bank: 20, // optional shared parameters for a sculpture
};
export const offset = {} as Record<keyof typeof fields, number>;
let size = 0;
let block = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(fields)) {
  offset[k as keyof typeof fields] = size;
  size += n * 4;
  block += `  vec4 ${k}${n === 1 ? '' : '[' + n + ']'};\n`;
}
export const floats = size;
export const bankSize = fields.bank * 4;

export const COMMON = block + /* glsl */ `
} u;
const float NEAR = 0.045, FAR = 64.0, PI = 3.14159265;
float sat(float x) { return clamp(x, 0.0, 1.0); }
float sq(float x) { return x * x; }
float p5(float x) { float y = x * x; return y * y * x; }
float bell(float x) { return exp(-x * x); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }
vec3 light(float k) { return mix(u.colA.rgb, u.colB.rgb, smoothstep(0.0, 1.0, k)); }
mat2 turn(float t) { float c = cos(t), s = sin(t); return mat2(c, s, -s, c); }
`;

export const PROJECT = COMMON + /* glsl */ `
uniform float side; // +1 facing the sculpture, -1 in the floor
vec3 camera(vec3 p) {
  p.y *= side;
  p -= u.cam.xyz;
  return vec3(dot(p, u.camR.xyz), dot(p, u.camU.xyz), dot(p, u.camF.xyz));
}
vec4 project(vec3 p) {
  vec2 q = p.xy * vec2(u.cam.w / u.res.z, u.cam.w) + p.z * u.jit.xy;
  return vec4(q.x, q.y * FLIP_Y, ((FAR + NEAR) * p.z - 2.0 * NEAR * FAR) / (FAR - NEAR), p.z);
}
`;

/** The part supplies pose() and shade(). A, B and C hold the same per-instance data in both. */
const varyings = (io: 'in' | 'out') => /* glsl */ `
${io} vec3 world, normal, local;
flat ${io} float mat;
flat ${io} vec4 A, B, C;
`;

export function objectProgram(pose: string, shade: string) {
  const vs = PROJECT + varyings('out') + /* glsl */ `
layout(location = 0) in vec4 aPos;
layout(location = 1) in vec4 aNormal;
layout(location = 2) in vec4 a;
layout(location = 3) in vec4 b;
layout(location = 4) in vec4 c;
${pose}
void main() {
  A = a; B = b; C = c;
  world = local = aPos.xyz;
  normal = aNormal.xyz;
  mat = aPos.w;
  pose();
  gl_Position = project(camera(world));
}
`;
  const fs = COMMON + varyings('in') + /* glsl */ `
uniform float side;
uniform sampler2D noiseT;
out vec4 fragColor;

// Reflected strip lights. A broad panel has a narrow hot filament inside it. Widen it as
// the normal varies over a pixel, preserving the energy of the narrowest lines in wide shots.
float strip(float x, float w, float rough) {
  float s = w + rough;
  return w / s * bell(x / s);
}
vec3 studio(vec3 r, float rough) {
  float y = r.y + r.x * 0.13, z = r.z - r.y * 0.15;
  float bar = strip(y - 0.42, 0.018, rough) * 2.4 + strip(y - 0.49, 0.10, rough) * 0.34;
  float edge = strip(z + 0.30, 0.024, rough) + 0.105 * strip(z + 0.34, 0.23, rough);
  float lower = strip(y + 0.32, 0.025, rough) * 0.46 + strip(y + 0.34, 0.22, rough) * 0.045;
  vec3 l = light(0.5 + 0.66 * r.x);
  return l * (0.008 + 0.035 * max(y, 0.0) + bar + lower)
    + light(0.5 - r.x) * edge * (0.22 + 1.25 * abs(r.x))
    + vec3(0.48 * strip(y - 0.57, 0.012, rough) * sat(1.0 - 2.0 * abs(z)));
}
vec3 metal(vec3 n, vec3 v, float rough) {
  vec3 dn = fwidth(n);
  float blur = sqrt(rough * rough + min(dot(dn, dn) * 0.24, 0.14));
  return studio(reflect(-v, n), blur) * (0.54 + 0.46 * p5(1.0 - sat(dot(v, n))));
}
// A moving studio strip reflected in the direction r. The ellipse is defined relative to
// the surface, so it travels differently on each mirror and correctly in the floor view.
float softbox(vec3 r, vec4 lamp, vec2 extent, float angle, float rough) {
  vec3 d = lamp.xyz - world;
  float dist = max(0.01, length(d));
  d /= dist;
  vec3 side = normalize(vec3(-d.z, 0.0, d.x) + vec3(1e-5, 0, 0));
  vec2 p = turn(angle) * vec2(dot(r, side), dot(r, cross(d, side)));
  vec2 blur = min(vec2(0.17), 0.38 * fwidth(p)) + rough;
  vec2 w = extent * (6.0 / (3.0 + dist)) + blur;
  vec2 q = p / w;
  float profile = exp(-sq(sq(q.x)) - sq(q.y));
  return lamp.w * smoothstep(0.58, 0.98, dot(d, r)) * (1.0 - blur.y / w.y) *
    (profile + 0.095 * exp(-0.31 * dot(q, q)));
}
${shade}
void main() {
  vec3 eye = u.cam.xyz * vec3(1.0, side, 1.0), v = normalize(eye - world);
  vec3 n = normalize(normal);
  if (dot(n, v) < 0.0) n = -n;
  float z = 1.0 / gl_FragCoord.w;
  vec3 c = shade(n, v) * u.fx.x * exp(-0.022 * z);
  fragColor = vec4(clamp(c, 0.0, 120.0), z);
}
`;
  return { vs, fs };
}

export const FLOOR = FS_IO + COMMON + /* glsl */ `
uniform sampler2D mirrorT;
uniform sampler2D noiseT;
void main() {
  vec2 q = plane(vUv) - u.jit.xy * vec2(u.res.z, 1.0);
  vec3 ray = viewRay(q);
  float z = ray.y < -0.0001 ? min(-u.cam.y / ray.y, FAR) : FAR;
  vec3 p = u.cam.xyz + ray * z;
  // Only a trace of air picks up the light away from the narrow beams.
  float t = max(0.0, dot(vec3(0.0, 1.8, 0.0) - u.cam.xyz, ray) / dot(ray, ray));
  vec3 air = u.cam.xyz + ray * min(t, z);
  vec3 col = light(0.5 + 0.11 * air.x) * u.fx.y * u.fx.x
    * exp(-0.043 * dot(air.xz, air.xz) - 0.18 * sq(air.y - 1.65)) * 0.024;
  if (z < FAR) {
    vec4 stone = texture(noiseT, p.xz * 0.065);
    vec2 fine = texture(noiseT, p.xz * vec2(0.28, 1.14)).rg;
    float fresnel = 0.22 + 0.67 * p5(1.0 + normalize(ray).y);
    float rad = 0.003 + 0.009 * stone.r;
    vec2 d = ((stone.rg - 0.5) * 0.003 + (fine - 0.5) * rad) * vec2(0.7 / u.res.z, 1.9);
    vec2 uv = vUv + d;
    vec2 w = vec2(0.0, rad * 0.55);
    vec3 refl = textureLod(mirrorT, uv, 0.0).rgb * 0.42;
    refl += (textureLod(mirrorT, uv - w, 0.0).rgb + textureLod(mirrorT, uv + w, 0.0).rgb) * 0.29;
    col += refl * u.stage.y * fresnel * (0.65 + 0.5 * stone.b) * (1.0 - smoothstep(10.0, 23.0, length(p.xz)));
    col += u.fx.x * light(0.5 + p.x * 0.16) * (0.013 + 0.014 * stone.a) * exp(-0.052 * dot(p.xz, p.xz));
  }
  fragColor = vec4(col, z);
}
`;

const QUAD = PROJECT + /* glsl */ `
layout(location = 0) in vec4 a;
layout(location = 1) in vec4 b;
layout(location = 2) in vec4 c;
const vec2 corners[6] = vec2[6](vec2(-1.0), vec2(1.0,-1.0), vec2(1.0), vec2(-1.0), vec2(1.0), vec2(-1.0,1.0));
out vec3 color;
`;

/** A shaft with independent width and energy at each end. Clip in view space before
 * expanding perpendicular to the projected line, so a shaft crossing the lens stays finite. */
export const RAY_VS = QUAD + /* glsl */ `
out float across;
void main() {
  vec3 p = camera(a.xyz), q = camera(b.xyz);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  color = vec3(0.0); across = 0.0;
  if (max(p.z, q.z) <= NEAR) return;
  vec2 corner = corners[gl_VertexID];
  float t = corner.x * 0.5 + 0.5;
  float cut = (NEAR - p.z) / (q.z - p.z + 1e-8);
  if (p.z < NEAR) t = mix(cut, 1.0, t);
  if (q.z < NEAR) t *= cut;
  vec3 point = mix(p, q, t);
  vec2 dir = q.xy * p.z - p.xy * q.z;
  dir /= max(1e-6, length(dir));
  float r = mix(a.w, b.w, t);
  float pixel = 2.0 * point.z / (u.rres.y * u.cam.w) * (side < 0.0 ? 2.0 : 1.0);
  float w = max(r, pixel * 1.6);
  point.xy += vec2(-dir.y, dir.x) * corner.y * w + dir * (corner.x * pixel * 0.23);
  gl_Position = project(point);
  color = light(c.x) * mix(c.y, c.z, t) * (r / w) * u.fx.x;
  across = corner.y;
}
`;
export const RAY_FS = /* glsl */ `
in float across;
in vec3 color;
out vec4 fragColor;
void main() {
  float a = max(exp(-5.4 * across * across) - 0.0045, 0.0);
  fragColor = vec4(color * a, 0.0);
}
`;

/** Project a conservative rectangle around a cone. Compute everything in camera space so
 * the mirror pass sees the same volume and the same ellipse at the surface of the glass. */
export const BEAM_VS = QUAD + /* glsl */ `
flat out vec3 origin, axis, planeStep;
flat out vec4 radiiPower;
flat out vec2 bounds;
out vec3 sight;
void main() {
  vec3 p = camera(a.xyz), q = camera(b.xyz);
  vec3 delta = q - p;
  float len = length(delta);
  bool floorHit = b.y == 0.0;
  float stretch = floorHit ? len / a.y : 1.0;
  vec2 radius = vec2(a.w,b.w) * stretch;
  float margin = max(radius.x, radius.y);
  origin = p;
  axis = delta / len;
  planeStep = floorHit ? vec3(u.camR.y,u.camU.y,u.camF.y) * (-side/a.y) : axis / len;
  bounds = vec2(0.5 * len, 0.5 * len + margin);
  radiiPower = vec4(a.w, b.w, c.yz);
  color = light(c.x) * u.fx.x;
  vec2 corner = corners[gl_VertexID];
  if (max(p.z + radius.x, q.z + radius.y) < NEAR) {
    gl_Position = vec4(2.0,2.0,2.0,1.0);
    sight = vec3(0,0,1);
    return;
  }
  vec2 uv;
  if (min(p.z - radius.x, q.z - radius.y) <= NEAR) {
    uv = corner * vec2(u.res.z, 1.0) * (1.01 / u.cam.w);
  } else {
    vec2 h = p.xy / p.z, k = q.xy / q.z;
    vec2 extent = radius * sqrt(vec2(1.0) + vec2(dot(h,h),dot(k,k))) / (vec2(p.z,q.z) - radius);
    vec2 dir = k - h;
    dir = dot(dir,dir) > 1e-10 ? normalize(dir) : vec2(1,0);
    uv = mix(h, k, corner.x * 0.5 + 0.5)
       + max(extent.x,extent.y) * (dir * corner.x + vec2(-dir.y,dir.x) * corner.y);
  }
  sight = vec3(uv, 1.0);
  gl_Position = project(sight);
}
`;

export const BEAM_FS = COMMON + /* glsl */ `
flat in vec3 origin, axis, planeStep;
flat in vec4 radiiPower;
flat in vec2 bounds;
in vec3 color, sight;
out vec4 fragColor;
void main() {
  vec3 d = normalize(sight);
  // Clip a short ray segment between the lamp face and the actual receiving plane.
  float centre = dot(origin + axis * bounds.x, d);
  vec3 x = d * centre - origin;
  float a = dot(x, planeStep), b = dot(d, planeStep);
  vec2 planes = (vec2(0.0,1.0) - a) / (abs(b) < 1e-6 ? 1e-6 : b);
  float lo = max(max(-bounds.y, NEAR / d.z - centre), min(planes.x,planes.y));
  float hi = min(bounds.y, max(planes.x,planes.y));
  if (hi <= lo) discard;
  vec2 fraction = clamp(a + b * vec2(lo,hi), 0.0, 1.0);
  vec2 radii = mix(radiiPower.xx, radiiPower.yy, fraction);
  // Dividing the two ends by their local radii maps the cone to a unit cylinder.
  // The transformed line is still straight. Solve its chord, then invert that division.
  vec3 m = cross(x + d * lo, axis) / radii.x;
  vec3 v = cross(x + d * hi, axis) / radii.y - m;
  float inv = 1.0 / max(dot(v,v), 1e-10);
  float mid = -dot(m,v) * inv;
  vec3 nearest = m + v * mid;
  float h2 = 1.0 - dot(nearest, nearest);
  if (h2 <= 0.0) discard;
  float halfChord = sqrt(h2 * inv);
  vec2 u = clamp(mid + vec2(-halfChord,halfChord),0.0,1.0);
  if (u.y <= u.x) discard;
  vec2 hit = mix(vec2(lo), vec2(hi), u * radii.x / mix(radii.yy,radii.xx,u));
  float t = (hit.x + hit.y) * 0.5;
  float along = sat(a + b*t);
  float r = mix(radii.x,radii.y, (t - lo)/(hi - lo));
  float impact = length(m + v * sat(mid));
  float iris = bell((impact - 0.67) * 10.1);
  float scatter = 0.37 * bell(2.22 * impact) + 0.14 * bell(7.5 * impact)
    + (0.54 + 0.31 * iris) * (1.0 - smoothstep(0.50, 1.0, impact));
  float path = (hit.y - hit.x) / (2.0 * r);
  float amount = min(1.42, path * (0.43 + 0.57 * length(cross(d,axis))));
  fragColor = vec4(color * mix(radiiPower.z, radiiPower.w, along) * scatter * amount, 0.0);
  gl_FragDepth = FAR / (FAR - NEAR) * (1.0 - NEAR / ((centre + t) * d.z));
}
`;

/** Footprints of the same lights on the floor, from a diffuse pool to a focussed caustic. */
export const SPOT_VS = QUAD + /* glsl */ `
out vec2 uv;
flat out float rim;
void main() {
  uv = corners[gl_VertexID];
  vec2 p = a.xy + turn(b.x) * (a.zw * uv);
  gl_Position = project(camera(vec3(p.x, 0.0, p.y)));
  color = light(b.y) * b.z * u.fx.x;
  rim = b.w;
}
`;
export const SPOT_FS = /* glsl */ `
in vec2 uv;
in vec3 color;
flat in float rim;
out vec4 fragColor;
void main() {
  float r = length(uv);
  float k = exp(-5.7 * r * r) + rim * exp(-280.0 * (r - 0.65) * (r - 0.65));
  fragColor = vec4(color * k, 0.0);
}
`;
