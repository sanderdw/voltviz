/**
 * The frame around a ray-traced still life (Nixie Clock, Ferrofluid): one expensive pass draws a small
 * picture, the temporal pass of lib/film.ts refines it to the full size over a few frames, and the
 * lens finishes it. The scene's shader returns linear light with the view depth in alpha, moves its
 * rays by `u.jit.xy`, and needs `sceneBlock` with the REFINE_FIELDS. A shot is a named camera with
 * the width that has to stay in the picture.
 */
import { setCamera } from './cinema';
import { createFilm, filmPrograms, FilmQuality, halton } from './film';
import type { V3 } from './mesh';
import { createTarget, deleteTarget, type GL, type Passes, type Program, type Target } from './webgl2';

/** Uniforms for `sceneBlock`: the size of the small picture and the last camera, in this order. */
export const REFINE_FIELDS = { rres: 1, old: 1, oldR: 1, oldU: 1, oldF: 1 } as const;
type Field = keyof typeof REFINE_FIELDS | 'colA' | 'colB' | 'fx' | 'res' | 'jit' | 'lens' | 'cam' | 'camR' | 'camU' | 'camF';

export const refinePrograms = (glsl: string) => ({ taa: filmPrograms(`const float NEAR = 1.0, FAR = 200.0;\n${glsl}`).taa });

/** Size of the output, and of the picture in it that the temporal pass refines. The output stays large: the fine lines need it. */
const QUALITY = [[1, 1], [1, 0.75], [1, 0.54], [1, 0.46], [0.84, 0.48], [0.75, 0.46]] as const;
/** Without a graphics card every ray counts: seconds per frame at the sizes above. */
const SOFTWARE = [0.4, 0.4] as const;

export interface StillShot {
  name: string;
  eye: V3; aim: V3;
  /** Width that stays in the picture. */
  span: number;
  /** The point that is sharp; the aim when omitted. */
  focus?: V3;
  aperture?: number; roll?: number; sway?: number;
  /** Eye, aim and width on a tall screen. */
  tall?: { eye: V3; aim: V3; span: number };
}

export function createRefiner(
  gl: GL, canvas: HTMLCanvasElement, passes: Passes,
  prog: Record<'taa' | keyof Omit<ReturnType<typeof filmPrograms>, 'taa'>, Program>,
  U: Float32Array, offset: Record<Field, number>,
) {
  const quality = new FilmQuality(QUALITY.length);
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const software = /swiftshader|llvmpipe|basic render/i.test(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
  let size: [number, number, number] = [1, 1, 1];
  let lens: ReturnType<typeof createFilm> | undefined;
  let main!: Target, history: Target[] = [];
  let frame = 0, valid = false, blur = false, sweep = Math.random() * 100;
  const set = (name: Field, ...v: [number, number, number, number]) => { U.set(v, offset[name]); };
  function release() {
    lens?.dispose();
    for (const t of [main, ...history]) if (t) deleteTarget(gl, t);
  }
  function build() {
    release();
    const [output, render] = software ? SOFTWARE : QUALITY[quality.index], [width, height, dpr] = size;
    const s = Math.min(dpr, Math.sqrt(1920 * 1080 / Math.max(1, width * height))) * output;
    const w = canvas.width = Math.max(2, Math.round(width * s)), h = canvas.height = Math.max(2, Math.round(height * s));
    main = createTarget(gl, Math.ceil(w * render), Math.ceil(h * render), 'rgba16f');
    history = [0, 1].map(() => createTarget(gl, w, h, 'rgba16f'));
    lens = createFilm(gl, passes, prog, w, h);
    valid = false;
  }
  return {
    get aspect() { return canvas.width / canvas.height; },
    get tall() { return canvas.width / canvas.height < 0.95; },
    resize(w: number, h: number, dpr: number) { size = [w, h, dpr]; build(); },
    /** Call first in every frame; the first seconds (shader warm-up) do not count. */
    adapt(dt: number, time: number) { if (time > 1.5 && quality.update(dt)) build(); },
    /** The camera of this frame, drifting slowly. tallest: height that stays in the picture. lowest: of the eye. */
    shoot(shot: StillShot, cut: boolean, { step, time, scale, tallest, lowest }: { step: number; time: number; scale: number; tallest: number; lowest: number }) {
      sweep += step;
      const { aspect, tall } = this, view = tall && shot.tall ? shot.tall : shot, sway = shot.sway ?? 0, { aim } = view;
      const eye: V3 = [view.eye[0] + sway * Math.sin(sweep), Math.max(lowest, view.eye[1] + 0.3 * sway * Math.sin(sweep * 0.71 + 1)), view.eye[2]];
      const far = Math.hypot(eye[0] - aim[0], eye[1] - aim[1], eye[2] - aim[2]);
      const zoom = scale < 1 ? scale : 1 + (scale - 1) * 0.6;
      const focal = 2 * far * Math.min(aspect / view.span, 1 / Math.min(view.span * 0.62, tallest)) * zoom;
      U.copyWithin(offset.old, offset.cam, offset.cam + 16);
      setCamera(U, offset, { eye, aim, focal, roll: (shot.roll ?? 0) + 0.004 * Math.sin(sweep * 0.6) });
      const sharp = tall ? aim : shot.focus ?? aim, F = offset.camF, j = frame % 16 + 1;
      blur = !!shot.aperture;
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      set('rres', main.w, main.h, 1 / main.w, 1 / main.h);
      set('jit', (2 * halton(j, 2) - 1) / main.w, (2 * halton(j, 3) - 1) / main.h, valid && !cut ? 1 : 0, time % 61);
      set('lens', sharp.reduce((a, x, i) => a + (x - eye[i]) * U[F + i], 0), shot.aperture ?? 0, 0.012, 0.03);
    },
    /** Draws the scene (after the upload of the uniforms) and brings it to the screen. */
    draw(scene: Program, textures: readonly WebGLTexture[]) {
      passes.draw(main, scene, textures);
      const image = history[frame & 1];
      passes.draw(image, prog.taa, [main.tex, history[1 - (frame & 1)].tex]);
      lens!.render(image, blur);
      frame++;
      valid = true;
    },
    dispose: release,
  };
}
