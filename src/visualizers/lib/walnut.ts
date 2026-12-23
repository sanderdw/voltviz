import { FS_IO, setSampling, type GL, type Passes, type Program } from './webgl2';

/** Walnut, 28 by 14 cm, drawn once: the root of its colour, and how much the lacquer shines. */
export const WALNUT_FS = FS_IO + /* glsl */ `
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
void main() {
  vec2 p = vUv * vec2(28.0, 14.0);
  // the board is cut through the rings of the tree at a low angle: long arches and tight lines
  float lean = fbm(p * vec2(0.045, 0.13) + 3.0), wobble = fbm(p * vec2(0.22, 1.1) + 21.0);
  float rings = p.y * 1.5 + 9.0 * lean + 0.55 * wobble, ring = fract(rings), year = hash(vec2(floor(rings), 5.0));
  float late = smoothstep(0.15, 0.93, ring) * smoothstep(1.0, 0.95, ring);
  // fibres: very long, very thin, never quite straight
  float y = p.y + 0.12 * wobble;
  float fibre = 0.55 * vnoise(vec2(p.x * 0.55, y * 52.0)) + 0.3 * vnoise(vec2(p.x * 1.3 + 9.0, y * 105.0)) + 0.15 * vnoise(vec2(p.x * 3.1, y * 190.0));
  float broad = fbm(vec2(p.x * 0.07, y * 0.55) + 40.0);
  vec3 c = mix(vec3(0.120, 0.050, 0.022), vec3(0.270, 0.132, 0.062), smoothstep(0.25, 0.72, broad * 0.75 + 0.25 * year));
  c = mix(c, vec3(0.036, 0.015, 0.008), (0.35 + 0.45 * year) * late);
  c *= 0.40 + 1.20 * fibre;
  // chatoyance: soft bands across the grain where the fibres lean
  c *= 0.86 + 0.28 * fbm(p * vec2(0.8, 0.16) + 9.0);
  // open pores: hair-thin dashes along the fibres
  float pore = smoothstep(0.74, 0.86, vnoise(vec2(p.x * 2.6 + 50.0 * hash(vec2(floor(y * 70.0), 1.0)), y * 70.0)));
  c *= 1.0 - 0.72 * pore * (1.0 - 0.6 * late);
  fragColor = vec4(sqrt(c), (0.70 + 0.30 * fibre) * (1.0 - 0.5 * pore));
}
`;

/** Draws the wood once, to be read with mipmaps; it mirrors at its edges. */
export function walnutTexture(gl: GL, passes: Passes, prog: Program): WebGLTexture {
  const woodT = gl.createTexture()!, woodF = gl.createFramebuffer()!;
  gl.bindTexture(gl.TEXTURE_2D, woodT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2048, 1024, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, woodF);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, woodT, 0);
  passes.draw({ tex: woodT, fbo: woodF, w: 2048, h: 1024 }, prog);
  gl.deleteFramebuffer(woodF);
  gl.bindTexture(gl.TEXTURE_2D, woodT);
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  return woodT;
}
