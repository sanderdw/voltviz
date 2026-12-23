import { createFilm, filmPrograms, FilmQuality, halton, hueRotate, noisePixels } from '../film';
import { Mesh, type V3 } from '../mesh';
import { choice } from '../options';
import { createCamera } from '../shots';
import { createTarget, deleteTarget, setSampling, startGL, type Program, type Target } from '../webgl2';
import type { VisualizerFactory } from '../../runtime/types';
import { bankSize, BEAM_FS, BEAM_VS, COMMON, floats, FLOOR, objectProgram, offset, RAY_FS, RAY_VS, SPOT_FS, SPOT_VS } from './light';
import { clamp, mix, Score, smooth } from './score';

const LOOKS = {
  neon: [[1, 0.016, 0.32], [0.012, 0.39, 1]],
  ember: [[1, 0.24, 0.019], [1, 0.008, 0.16]],
  lagoon: [[0.008, 0.96, 0.65], [0.034, 0.104, 1]],
  aurora: [[0.47, 0.028, 1], [0.004, 0.76, 1]],
  dusk: [[1, 0.28, 0.047], [0.012, 0.48, 0.9]],
  gold: [[1, 0.087, 0.012], [1, 0.68, 0.22]],
} satisfies Record<string, [V3, V3]>;
type Look = keyof typeof LOOKS;
const looks = Object.keys(LOOKS) as Look[];

/** The settings every installation shares: its figures, when it has more than one, and the colors. */
export const kineticOptions = (figures: string[]) => [
  ...(figures.length > 1 ? [choice('figure', 'Figure', figures)] : []),
  choice('look', 'Colors', looks),
];

interface Shot {
  name: string;
  eye: V3;
  aim: V3;
  lens: number;
  /** Metres to either side of the aim point to keep in view on portrait screens. */
  width: number;
  aperture?: number;
  focus?: V3;
  /** Angle of the camera's slow travel about the aim point. */
  arc?: number;
  exposure?: number;
  /** Recompose long installations along the tall dimension of the display. */
  portrait?: { eye: V3; aim: V3; lens: number; width: number; arc?: number };
}

/** Twelve floats per instance become the attributes A, B and C in pose() and shade(). */
class Instances {
  readonly data: Float32Array;
  count = 0;
  constructor(capacity: number) {
    this.data = new Float32Array(capacity * 12);
  }

  add(x: number, y: number, z: number, w: number, bx = 0, by = 0, bz = 0, bw = 0, cx = 0, cy = 0, cz = 0, cw = 0) {
    const d = this.data, k = this.count++ * 12;
    d[k] = x; d[k + 1] = y; d[k + 2] = z; d[k + 3] = w;
    d[k + 4] = bx; d[k + 5] = by; d[k + 6] = bz; d[k + 7] = bw;
    d[k + 8] = cx; d[k + 9] = cy; d[k + 10] = cz; d[k + 11] = cw;
  }
}

export class Part extends Instances {
  readonly mesh = new Mesh();
  constructor(capacity: number, readonly twoSided = false) { super(capacity); }
}

class Lights {
  readonly rays: Instances;
  readonly beams: Instances;
  readonly spots = new Instances(1024);
  readonly bank = new Float32Array(bankSize);
  // Two rectangular area lights. Position is in world space and W is emitted power.
  readonly key = new Float32Array(4);
  readonly fill = new Float32Array(4);
  constructor(rayCount: number, beamCount: number) {
    this.rays = new Instances(rayCount);
    this.beams = new Instances(beamCount);
  }

  /** t selects a point between the two light colours. Radii are in world units. */
  ray(a: V3, b: V3, radius: number, t: number, power: number, endRadius: number, endPower: number) {
    this.rays.add(a[0], a[1], a[2], radius, b[0], b[1], b[2], endRadius, t, power, endPower);
  }

  /** Volumetric projector. A target on the stage cuts the cone at the glass plane. */
  beam(a: V3, b: V3, startRadius: number, endRadius: number, hue: number, startPower: number, endPower: number) {
    this.beams.add(...a, startRadius, ...b, endRadius, hue, startPower, endPower);
  }

  spot(x: number, z: number, length: number, width: number, angle: number, t: number, power: number, rim = 0) {
    this.spots.add(x, z, length, width, angle, t, power, rim);
  }
}

interface Installation {
  look: Look;
  shots: Shot[];
  figures: string[];
  parts: Part[];
  pose: string;
  shade: string;
  animate(score: Score, lights: Lights, figure: string): void;
  rayCount?: number;
  /** Procedural additive point clouds, drawn in both the room and the glass. */
  particles?: { vs: string; fs: string; count: number; instances: number };
  /** Only installations with moving projectors need the volumetric lighting pass. */
  beamCount?: number;
  reflection?: number;
  haze?: number;
  bloom?: number;
  exposure?: number;
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Start on the signature shot and return to it between details. A locked shot does not lock
 * the sculpture. Quiet passages have longer takes and move even without a beat grid. */
export function createDirector(scene: Pick<Installation, 'shots' | 'figures' | 'look'>, params: URLSearchParams) {
  const { shots, figures } = scene;
  const views = createCamera(shots, params.get('shot'), () => shots[shot].name, i => {
    if (i >= 0) shot = i;
    shotTime = 0;
  });
  let shot = Math.max(0, views.index), previousShot = shot;
  const heldFigure = figures.indexOf(params.get('figure') ?? '');
  const heldLook = looks.find(s => s === params.get('look'));
  let figure = Math.max(0, heldFigure);
  let shotTime = 0, figureTime = 0, lookTime = 0;
  let look = heldLook ?? scene.look, oldLook = look;
  const pickLook = () => {
    oldLook = look;
    const i = looks.indexOf(look);
    look = looks[(i + 1 + Math.floor(Math.random() * (looks.length - 1))) % looks.length];
    lookTime = 0;
  };
  return {
    views,
    advance(s: Score, downbeat: boolean, barKnown: boolean) {
      shotTime += s.step;
      figureTime += s.step;
      lookTime += s.step;
      const change = s.strong && (downbeat || !barKnown || shotTime > 10);
      if (!views.held && ((change && shotTime > 7) || shotTime > (s.calm ? 19 : 14) || s.dropped)) {
        shot = s.dropped ? 0 : (shot + 1) % shots.length;
        shotTime = 0;
      }
      if (heldFigure < 0 && ((change && figureTime > 11) || figureTime > 22)) {
        figure = (figure + 1) % figures.length;
        figureTime = 0;
      }
      if (!heldLook && ((lookTime > 38 && (change || lookTime > 50)) || (s.dropped && lookTime > 8))) pickLook();
      const cut = shot !== previousShot;
      previousShot = shot;
      return { shot: shots[shot], figure: figures[figure], cut };
    },
    colors(hue: number) {
      const t = smooth(lookTime / 2.4);
      const color = (i: number) => hueRotate(LOOKS[look][i].map((x, j) => mix(LOOKS[oldLook][i][j], x, t)) as V3, hue);
      return [color(0), color(1)];
    },
  };
}

function camera(shot: Shot, s: Score, aspect: number, scale: number) {
  const { aim, eye, arc, width, lens } = aspect < 0.92 && shot.portrait ? shot.portrait : shot;
  const a = (arc ?? 0.19) * Math.sin(s.phase * 0.28);
  const x = eye[0] - aim[0], z = eye[2] - aim[2];
  const pos: V3 = [aim[0] + x * Math.cos(a) + z * Math.sin(a),
    eye[1] + 0.098 * Math.sin(s.phase * 0.43), aim[2] + z * Math.cos(a) - x * Math.sin(a)];
  const dir = sub(aim, pos);
  const forward = norm(dir), right = norm(cross(forward, [0, 1, 0])), up = cross(right, forward);
  const focus = Math.hypot(...dir);
  const fit = aspect * focus / width;
  const focal = clamp(fit, lens * 0.25, lens) * clamp(scale, 0.5, 3) * (1 + 0.012 * s.pulse + 0.022 * Math.sin(s.phase * 0.49));
  return { pos, forward, right, up, focal, focus: shot.focus ? dot(sub(shot.focus, pos), forward) : focus };
}

// Canvas, scene and temporal resolve. First reduce shading cost, then output bandwidth.
const QUALITY = [[1, 0.9, 1], [1, 0.75, 0.9], [1, 0.61, 0.8], [0.87, 0.58, 0.76], [0.75, 0.52, 0.72]];

/** Build a fresh simulation and GL resources per layer, including during a crossfade. */
export function kinetic(id: string, create: () => Installation): VisualizerFactory {
  return async ({ container }) => {
    const scene = create();
    const params = new URLSearchParams(location.search);
    const direct = createDirector(scene, params), repeatDrop = params.get('drop') === '1';
    const score = new Score(), lights = new Lights(scene.rayCount ?? 2048, scene.beamCount ?? 0);
    const programs = {
      object: objectProgram(scene.pose, scene.shade),
      floor: { fs: FLOOR, textures: ['mirrorT', 'noiseT'] },
      ray: { vs: RAY_VS, fs: RAY_FS },
      spot: { vs: SPOT_VS, fs: SPOT_FS },
      ...filmPrograms(COMMON),
    };
    const app = await startGL<keyof typeof programs>(container, id, {
      ...programs,
      ...(scene.beamCount && { beam: { vs: BEAM_VS, fs: BEAM_FS } }),
      ...(scene.particles && { particles: scene.particles }),
    }, floats);
    if (!app.ok) return app.notice;
    const { gl, canvas, ubo, passes } = app;
    const prog: typeof app.prog & { beam?: Program; particles?: Program } = app.prog;
    const noise = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, noise);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 128, 128, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(128));
    gl.generateMipmap(gl.TEXTURE_2D);
    setSampling(gl, 'trilinear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    passes.use(prog.object);
    gl.uniform1i(prog.object.loc('noiseT'), 7);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, noise);
    gl.activeTexture(gl.TEXTURE0);
    if (prog.particles) {
      passes.use(prog.particles);
      gl.uniform1i(prog.particles.loc('noiseT'), 7);
    }

    const buffers: WebGLBuffer[] = [];
    function buffer() {
      const b = gl.createBuffer()!;
      buffers.push(b);
      return b;
    }
    function batch(rows: Instances, mesh?: Mesh) {
      const data = buffer();
      const vao = passes.vertexArray(() => {
        if (mesh) {
          [mesh.pos, mesh.nrm].forEach((v, i) => {
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer());
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
            gl.enableVertexAttribArray(i);
            gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 0, 0);
          });
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer());
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(mesh.idx), gl.STATIC_DRAW);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, data);
        gl.bufferData(gl.ARRAY_BUFFER, rows.data.byteLength, gl.DYNAMIC_DRAW);
        for (let k = 0; k < 3; k++) {
          const i = k + (mesh ? 2 : 0);
          gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 48, k * 16);
          gl.vertexAttribDivisor(i, 1);
        }
      });
      return {
        upload() {
          if (!rows.count) return;
          if (rows.count * 12 > rows.data.length) throw new RangeError(`${id} exceeded its instance capacity`);
          gl.bindBuffer(gl.ARRAY_BUFFER, data);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, rows.data, 0, rows.count * 12);
        },
        draw() {
          if (!rows.count) return;
          gl.bindVertexArray(vao);
          if (mesh) gl.drawElementsInstanced(gl.TRIANGLES, mesh.idx.length, gl.UNSIGNED_INT, 0, rows.count);
          else gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, rows.count);
        },
      };
    }
    const objects = scene.parts.map(p => batch(p, p.mesh));
    const rays = batch(lights.rays), spots = batch(lights.spots);
    const beams = prog.beam ? { program: prog.beam, ...batch(lights.beams) } : null;
    const reflection = scene.reflection ?? 1;

    const targets: Target[] = [], depths: WebGLRenderbuffer[] = [];
    let film: ReturnType<typeof createFilm> | undefined;
    let main: Target, mirror: Target, history: Target[];
    // A close-up can cover the screen with layers of glass. Remember its cost separately
    // so the next wide shot gets its detail back. New angles start at the stage's resolution.
    const profiles = new Map<Shot, FilmQuality>();
    let valid = false, frame = 0, quality = 0;
    let size: [number, number, number] = [1, 1, 1];
    function releaseScene() {
      for (const t of targets) deleteTarget(gl, t);
      for (const d of depths) gl.deleteRenderbuffer(d);
      targets.length = depths.length = 0;
    }
    function allocate(level: number) {
      releaseScene();
      quality = level;
      const [width, height, dpr] = size;
      const [output, render, resolve] = QUALITY[quality];
      const factor = Math.min(dpr, Math.sqrt(1920 * 1080 / Math.max(1, width * height))) * output;
      const w = Math.max(2, Math.round(width * factor));
      const h = Math.max(2, Math.round(height * factor));
      if (!film || canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        film?.dispose();
        film = createFilm(gl, passes, prog, w, h);
      }
      const target = (s: number, withDepth = false) => {
        const t = createTarget(gl, Math.ceil(w * s), Math.ceil(h * s), 'rgba16f');
        targets.push(t);
        if (withDepth) {
          const d = gl.createRenderbuffer()!;
          depths.push(d);
          gl.bindRenderbuffer(gl.RENDERBUFFER, d);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, t.w, t.h);
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
        }
        return t;
      };
      main = target(render, true);
      mirror = target(reflection ? render / 2 : 0, !!reflection);
      history = [target(resolve), target(resolve)];
      valid = false;
    }

    function draw(target: Target, side: number) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.w, target.h);
      gl.clear(gl.DEPTH_BUFFER_BIT | (side < 0 ? gl.COLOR_BUFFER_BIT : 0));
      if (side > 0) {
        passes.draw(main, prog.floor, [mirror.tex, noise]);
        if (lights.spots.count) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE);
          passes.use(prog.spot);
          gl.uniform1f(prog.spot.loc('side'), side);
          spots.draw();
          gl.disable(gl.BLEND);
        }
      }
      gl.enable(gl.DEPTH_TEST);
      gl.frontFace(side > 0 ? gl.CW : gl.CCW);
      passes.use(prog.object);
      gl.uniform1f(prog.object.loc('side'), side);
      for (let i = 0; i < objects.length; i++) {
        if (scene.parts[i].twoSided) gl.disable(gl.CULL_FACE);
        else gl.enable(gl.CULL_FACE);
        objects[i].draw();
      }
      gl.disable(gl.CULL_FACE);
      if (lights.rays.count || lights.beams.count || scene.particles) {
        gl.depthMask(false);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        if (lights.rays.count) {
          passes.use(prog.ray);
          gl.uniform1f(prog.ray.loc('side'), side);
          rays.draw();
        }
        if (beams && lights.beams.count) {
          passes.use(beams.program);
          gl.uniform1f(beams.program.loc('side'), side);
          beams.draw();
        }
        if (scene.particles && prog.particles) {
          const { count, instances } = scene.particles;
          const samples = Math.ceil(count * (side < 0 ? .26 : 1) * (1 - .13 * quality));
          passes.use(prog.particles);
          gl.uniform1f(prog.particles.loc('side'), side);
          gl.uniform1f(prog.particles.loc('samples'), samples);
          gl.bindVertexArray(null);
          gl.drawArraysInstanced(gl.POINTS, 0, samples, instances);
        }
        gl.depthMask(true);
        gl.disable(gl.BLEND);
      }
      gl.bindVertexArray(null);
      gl.disable(gl.DEPTH_TEST);
    }

    const u = ubo.data;
    const set = (key: keyof typeof offset, data: ArrayLike<number>) => u.set(data, offset[key]);
    return app.instance({
      camera: direct.views,
      resize(w, h, dpr) {
        size = [w, h, dpr];
        profiles.clear();
        allocate(0);
      },
      frame({ audio, settings, dt, time }) {
        if (!film) return;
        score.update(audio, dt, clamp(settings.sensitivity, 0.1, 3), clamp(settings.speed, 0.1, 3), repeatDrop);
        const { shot, figure, cut } = direct.advance(score, audio.beat.downbeat, audio.beat.barKnown);
        let profile = profiles.get(shot);
        if (!profile) {
          profile = new FilmQuality(QUALITY.length);
          profile.index = profiles.get(scene.shots[0])?.index ?? 0;
          profiles.set(shot, profile);
        }
        if (time > 1.2 && !cut) profile.update(dt);
        if (profile.index !== quality) allocate(profile.index);
        lights.rays.count = lights.spots.count = lights.beams.count = 0;
        for (const part of scene.parts) part.count = 0;
        scene.animate(score, lights, figure);
        for (const obj of objects) obj.upload();
        rays.upload();
        beams?.upload();
        spots.upload();

        const [a, b] = direct.colors(settings.hueShift);
        const aspect = canvas.width / canvas.height;
        const cam = camera(shot, score, aspect, settings.scale);
        const j = frame % 12 + 1;
        u.copyWithin(offset.old, offset.cam, offset.cam + 16);
        set('res', [canvas.width, canvas.height, aspect, frame % 4096]);
        set('rres', [main.w, main.h, 1 / main.w, 1 / main.h]);
        set('jit', [(2 * halton(j, 2) - 1) / main.w, (2 * halton(j, 3) - 1) / main.h, valid && !cut ? 1 : 0, time % 1000]);
        set('cam', [...cam.pos, cam.focal]);
        set('camR', cam.right);
        set('camU', cam.up);
        set('camF', cam.forward);
        set('colA', [...a, (shot.exposure ?? 1) * (scene.exposure ?? 1)]);
        set('colB', [...b, (scene.bloom ?? 0.145) * (1 + 0.18 * score.pulse)]);
        set('lens', [cam.focus, shot.aperture ?? 0, 0.16 + 0.13 * score.pulse, 0.032]);
        const power = 0.56 + 0.85 * score.level + 1.05 * score.pulse + 0.37 * score.kick;
        set('fx', [power, scene.haze ?? 1, 1, score.phase]);
        set('stage', [score.pulse, reflection]);
        set('key', lights.key);
        set('fill', lights.fill);
        set('bank', lights.bank);
        ubo.upload();

        if (reflection) draw(mirror, -1);
        draw(main, 1);
        const image = history[frame & 1];
        passes.draw(image, prog.taa, [main.tex, history[1 - (frame & 1)].tex]);
        film.render(image, !!shot.aperture);
        frame++;
        valid = true;
      },
      dispose() {
        releaseScene();
        film?.dispose();
        for (const buf of buffers) gl.deleteBuffer(buf);
        gl.deleteTexture(noise);
      },
    });
  };
}
