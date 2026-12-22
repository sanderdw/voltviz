/**
 * What a raw WebGL2 scene needs around its own shaders: a uniform block with a camera and the
 * film settings, render targets that follow the canvas and an adaptive quality ladder, a noise
 * texture, and a director that cuts between shots. The film chain itself is lib/film.ts, without
 * its temporal pass: these scenes antialias analytically, because everything in them moves.
 */
import { createFilm, filmPrograms, FilmQuality, noisePixels } from './film';
import type { Score } from './kinetic/score';
import { cross, norm, sub, type V3 } from './mesh';
import { createCamera } from './shots';
import { createTarget, deleteTarget, setSampling, type GL, type Passes, type Program, type Target, type TargetFormat } from './webgl2';

const BASE = [
  'res',  // canvas W, H, aspect, time
  'cam',  // position, focal length (1 / tan(half fov))
  'camR', 'camU', 'camF',
  'colA', // first colour, exposure
  'colB', // second colour, bloom
  'lens', // focus, aperture, streak, grain
  'fx',   // free, free, fade, free
  'jit',  // free, free, free, grain seed
] as const;
type Base = (typeof BASE)[number];

const LENS = /* glsl */ `
float sat(float x) { return clamp(x, 0.0, 1.0); }
float sq(float x) { return x * x; }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }
`;

/** The `U` block: the camera and film fields plus the scene's own (name → number of vec4s). */
export function sceneBlock<K extends string>(own: Record<K, number>) {
  const offset = {} as Record<Base | K, number>;
  let size = 0, members = '';
  const add = (name: Base | K, count: number) => {
    offset[name] = size;
    size += count * 4;
    members += `  vec4 ${name}${count > 1 ? `[${count}]` : ''};\n`;
  };
  for (const name of BASE) add(name, 1);
  for (const name of Object.keys(own) as K[]) add(name, own[name]);
  const glsl = `layout(std140) uniform U {\n${members}} u;\n${LENS}`;
  const { taa: _taa, ...film } = filmPrograms(glsl);
  return { glsl, offset, floats: size, film };
}

export interface CameraPose { eye: V3; aim: V3; focal: number; roll?: number }

/** Writes the camera into the uniform data. */
export function setCamera(data: Float32Array, offset: Record<Base, number>, { eye, aim, focal, roll = 0 }: CameraPose) {
  const f = norm(sub(aim, eye)), r = norm(cross(f, [0, 1, 0])), up = cross(r, f);
  const c = Math.cos(roll), s = Math.sin(roll);
  data.set([...eye, focal], offset.cam);
  data.set(r.map((x, i) => x * c + up[i] * s), offset.camR);
  data.set(up.map((x, i) => x * c - r[i] * s), offset.camU);
  data.set(f, offset.camF);
}

/** The focal length that keeps `width` (in units of the frame height at focal 1) visible in portrait. */
export const fitFocal = (focal: number, aspect: number, width = 1.25) => Math.min(focal, focal * Math.max(0.3, aspect / width));

/** Tiling noise in four channels, with mipmaps, repeating. */
export function noiseTexture(gl: GL, size = 256): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(size));
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  return tex;
}

type FilmSet = Omit<ReturnType<typeof filmPrograms>, 'taa'>;

/**
 * The canvas size, the HDR picture and the film chain. `scales` is the quality ladder (render
 * scale per level); `rebuilt` runs after every change with the size of the picture, to make the
 * scene's own targets with `target`, which are freed on the next change.
 */
export function createCinema(
  gl: GL, canvas: HTMLCanvasElement, passes: Passes, prog: Record<keyof FilmSet, Program>,
  { scales, maxPixels = 1920 * 1080, rebuilt }: {
    scales: readonly number[];
    maxPixels?: number;
    rebuilt?: (target: (scale: number, format?: TargetFormat) => Target, w: number, h: number) => void;
  },
) {
  const quality = new FilmQuality(scales.length);
  let size: [number, number, number] = [1, 1, 1];
  let film: ReturnType<typeof createFilm> | null = null;
  let targets: Target[] = [];
  let pic!: Target;
  const free = () => {
    film?.dispose();
    for (const t of targets) deleteTarget(gl, t);
    targets = [];
  };
  function build() {
    free();
    const [width, height, dpr] = size, w = Math.max(1, width), h = Math.max(1, height);
    const s = Math.min(dpr, Math.sqrt(maxPixels / (w * h)));
    canvas.width = Math.max(2, Math.round(w * s));
    canvas.height = Math.max(2, Math.round(h * s));
    const k = scales[quality.index], W = Math.ceil(canvas.width * k), H = Math.ceil(canvas.height * k);
    const target = (scale: number, format: TargetFormat = 'rgba16f') => {
      const t = createTarget(gl, Math.ceil(W * scale), Math.ceil(H * scale), format);
      targets.push(t);
      return t;
    };
    pic = target(1);
    film = createFilm(gl, passes, prog, W, H);
    rebuilt?.(target, W, H);
  }
  return {
    get pic() { return pic; },
    /** 0 is the best level. */
    get level() { return quality.index; },
    resize(w: number, h: number, dpr: number) { size = [w, h, dpr]; build(); },
    /** Call once per frame before drawing; the first second (shader warm-up) does not count. */
    adapt(dt: number, time: number) { if (time > 1.2 && quality.update(dt)) build(); },
    finish(blur = false) { film!.render(pic, blur); },
    dispose: free,
  };
}

/**
 * Cuts between shots: after a number of strong beats, after some seconds without them (longer in
 * calm music), and on a drop to one of the `drop` shots. A held camera view never cuts.
 */
export function createCuts<S extends { name: string }>(
  shots: readonly S[], params: URLSearchParams,
  { beats, seconds, drop }: { beats: number; seconds: number; drop: readonly string[] },
) {
  let index = 0, age = 0, count = 0, fresh = true;
  const go = (i: number) => { index = i; age = count = 0; fresh = true; };
  const views = createCamera(shots, params.get('shot'), () => shots[index].name, i => { if (i >= 0) go(i); });
  index = Math.max(0, views.index);
  let queue: number[] = [];
  const next = () => {
    if (!queue.length) queue = shots.map((_, i) => i).filter(i => i !== index).sort(() => Math.random() - 0.5);
    return queue.pop()!;
  };
  return {
    views,
    get shot() { return shots[index]; },
    /** Seconds in this shot. */
    get age() { return age; },
    /** True in the first frame of a shot. */
    advance(s: Score): boolean {
      age += s.step;
      if (s.strong) count++;
      if (!views.held) {
        if (s.dropped) go(Math.max(0, shots.findIndex(x => x.name === drop[Math.floor(Math.random() * drop.length)])));
        else if (s.dropAge > 5 && ((count >= beats && s.strong) || age > seconds * (s.calm ? 1.4 : 1))) go(next());
      }
      const cut = fresh;
      fresh = false;
      return cut;
    },
  };
}

/** A palette by name from `?look=`, or one that changes on every drop when none is held. */
export function createLooks<L>(looks: Record<string, L>, params: URLSearchParams) {
  const names = Object.keys(looks), held = names.indexOf(params.get('look') ?? '');
  let at = Math.max(0, held);
  return {
    get look() { return looks[names[at]]; },
    next() { if (held < 0) at = (at + 1) % names.length; },
  };
}

