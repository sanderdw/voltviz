/**
 * Fault Cathedral. The light well and the nave share one moving screen of
 * limestone. Rays are traced through its shadow map, including the dust.
 */
import type { VisualizerFactory } from '../runtime/types';
import { createTarget, deleteTarget, setSampling, startGL } from '../lib/webgl2';
import { filmPrograms, FilmQuality, halton, hueRotate, noisePixels } from '../lib/film';
import { depthBuffer, interior, QUALITY, uploadMesh } from '../lib/interior';
import { createCamera } from '../lib/shots';
import { clamp, Score, smooth, Springs } from '../lib/kinetic/score';
import { cross, sub, norm as unit, type V3 } from '../lib/mesh';
import { masonry, SLABS } from '../lib/cathedral/masonry';
import {
  AIR, BURSTS, COMMON, floats, HAZE, offset, PARTICLE_FS, PARTICLE_VS, STONE_FS, STONE_VS, SUN_FS, SUN_VS,
} from '../lib/cathedral/light';
import limestone from '../../images/limestone.webp';

const SHOTS: { name: string; eye: V3; aim: V3; lens: number; drift: number }[] = [
  { name: 'side', eye: [-11.6, 1.48, 12.5], aim: [7, 5.65, 5.98], lens: 1.79, drift: 0.78 },
  { name: 'nave', eye: [0, 2.4, 34], aim: [0, 12.5, 0], lens: 1.62, drift: 0.55 },
  { name: 'floor', eye: [6.7, 0.52, 16], aim: [-1.4, 6, 1], lens: 1.43, drift: 1.3 },
  { name: 'gallery', eye: [12.4, 13, 31], aim: [-2, 6.7, 7], lens: 1.51, drift: 0.98 },
  { name: 'rift', eye: [-4.8, 5, 7.8], aim: [0.14, 8.3, 1.2], lens: 1.87, drift: 0.65 },
];
const EDIT = [0, 1, 4, 3, 0, 2, 1, 3, 2, 4];
const FaultCathedral: VisualizerFactory = async ({ container }) => {
  const img = new Image();
  img.src = limestone;
  await img.decode();
  const app = await startGL(container, 'FaultCathedral', {
    shadow: { vs: SUN_VS, fs: SUN_FS },
    wall: { vs: STONE_VS, fs: STONE_FS, textures: ['shadowT', 'stoneT'] },
    haze: { fs: HAZE, textures: ['sceneT', 'noiseT', 'shadowT'] },
    air: { fs: AIR, textures: ['sceneT', 'hazeT'] },
    dust: { vs: PARTICLE_VS, fs: PARTICLE_FS, textures: ['shadowT'] },
    ...filmPrograms(COMMON),
  }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, passes, ubo } = app;
  const { mesh, pivots } = masonry();
  const geometryMesh = uploadMesh(gl, passes, mesh);
  function texture(image?: HTMLImageElement) {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (image) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 128, 128, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(128));
    gl.generateMipmap(gl.TEXTURE_2D);
    setSampling(gl, 'trilinear');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    return t;
  }
  const stone = texture(img), noise = texture();
  const shadow = createTarget(gl, 1280, 896, 'rg16f', 'nearest'), shadowDepth = depthBuffer(gl, shadow);
  let view: ReturnType<typeof interior> | undefined;
  let quality = new FilmQuality(QUALITY.length);
  let size: V3 = [1, 1, 1];
  let valid = false, frame = 0;
  function allocate() {
    view?.dispose();
    view = interior(gl, passes, prog, ...size, quality.index);
    valid = false;
  }

  const params = new URLSearchParams(location.search);
  const rehearse = params.get('drop') === '1';
  const score = new Score(), hinges = new Springs(SLABS + 1);
  let shot = 0, age = 0, edit = 0, clock = 0, sun = 0.28, burst = 0, cloud = 0;
  function cut(i: number) {
    age = 0;
    if (i < 0 || i === shot) return;
    valid = false;
    shot = i;
  }
  const camera = createCamera(SHOTS, params.get('shot'), () => SHOTS[shot].name, cut);
  shot = Math.max(0, camera.index);
  const u = ubo.data;
  for (let i = 0; i < BURSTS; i++) u[offset.burst + i * 4] = 4;
  function updateCamera(aspect: number, scale: number) {
    const { eye, aim, lens, drift } = SHOTS[shot];
    const t = clock * .16, jolt = score.kick * .024 + score.snare * .009;
    const pos: V3 = [eye[0] + drift * Math.sin(t), eye[1] + .09 * Math.sin(t * .7) + jolt, eye[2] + drift * Math.sin(t * 1.28)];
    const portrait = 1 - smooth((aspect - .52) / .86);
    // At long focal lengths, follow the fissure instead of cropping it at
    // the left edge of the oblique shot.
    const reframe = Math.max(portrait, .6 * smooth((scale - 1) / 2));
    const focus: V3 = [aim[0] * (1 - .93 * reframe), aim[1] + 1.8 * portrait, aim[2] * (1 - reframe)];
    const f = unit(sub(focus, pos)), r = unit(cross(f, [0, 1, 0]));
    u.copyWithin(offset.old, offset.cam, offset.cam + 16);
    u.set([...pos, lens * (1 - .19 * portrait) * Math.pow(scale, .58)], offset.cam);
    u.set(r, offset.camR);
    u.set(cross(r, f), offset.camU);
    u.set(f, offset.camF);
  }

  function animate() {
    const s = score;
    clock += s.step;
    sun += s.step * (.098 + .26 * s.mid + .14 * s.at(.42));
    // The hinges are deliberately slower than the light passing through them.
    const release = smooth(s.dropAge / .38) * (1 - smooth((s.dropAge - 1.3) / 3.1));
    const spread = hinges.move(SLABS, .49 * s.bass + .26 * s.mid + 1.12 * release, s.step, 5.6);
    const gap = .34 + .102 * Math.sin(s.phase * .85) + spread + .12 * s.kick;
    for (let i = 0; i < SLABS; i++) {
      const [x, y] = pivots[i];
      const side = Math.sign(x);
      const note = s.at((i % 13 + 1) / 15);
      const turn = .045 * Math.sin(s.phase + i * 2.4) + side * (.18 * note + release * .14);
      const a = hinges.move(i, turn, s.step, 4 + note * 3);
      const travel = gap * Math.min(1, (26 - Math.abs(x)) / 18);
      const slit = Math.abs(x) > 5 ? (.3 * note + .11 * s.snare) * (1 + Math.sin(.89 * s.phase + y * .21 + side)) : 0;
      u.set([x, side * (travel + slit), Math.cos(a), Math.sin(a)], offset.joint + i * 4);
      if (s.dropped && Math.abs(x) < 4) {
        u.set([0, side * gap, y, 1.4], offset.burst + 4 * (burst++ % BURSTS));
      }
    }
    for (let i = 0; i < BURSTS; i++) u[offset.burst + i * 4] += s.step;
    if (s.strike > 0) {
      const side = s.count % 2 ? 1 : -1;
      u.set([0, side * gap, 1.2 + 5.4 * Math.random(), s.strike], offset.burst + 4 * (burst++ % BURSTS));
    }
    cloud = Math.min(1.7, cloud * Math.exp(-s.step / .82) + .54 * s.strike + .25 * s.snap + (s.dropped ? 1 : 0));
    u.set([gap, cloud, release, s.hat], offset.music);
    const power = .91 + .45 * s.level + 1.84 * s.pulse + .41 * s.kick + .85 * release;
    u.set([power, sun, 1, clock], offset.fx);
    u.set([(.72 * Math.sin(sun) + .13 * s.pan) * (1 - release * .92), -.66 - .15 * Math.cos(sun * 1.41) - .072 * s.mid, shadow.w, shadow.h], offset.sun);
  }

  const shadowClear = new Float32Array([1, 1, 1, 1]);
  // The scene stores HDR light in RGB and the haze ray's far distance in alpha.
  const sceneClear = new Float32Array([0, 0, 0, 64]);
  function geometry(target: typeof shadow, light: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    if (!light) {
      for (let i = 0; i < 3; i++) sceneClear[i] = u[offset.colA + i] * 6;
    }
    gl.clearBufferfv(gl.COLOR, 0, light ? shadowClear : sceneClear);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    passes.use(light ? prog.shadow : prog.wall);
    if (!light) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, shadow.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, stone);
      gl.enable(gl.CULL_FACE);
      gl.frontFace(gl.CW);
    }
    gl.enable(gl.DEPTH_TEST);
    geometryMesh.draw();
    gl.disable(gl.CULL_FACE);
    if (!light) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, shadow.tex);
      passes.use(prog.dust);
      // Opaque stone chips can silhouette against the opening. Motes only
      // scatter light and leave the underlying focus distance intact.
      gl.drawArrays(gl.POINTS, 0, BURSTS * 48);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.depthMask(false);
      gl.drawArrays(gl.POINTS, BURSTS * 48, 9500);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    gl.disable(gl.DEPTH_TEST);
  }

  return app.instance({
    camera,
    resize(w, h, dpr) {
      size = [w, h, dpr];
      quality = new FilmQuality(QUALITY.length);
      allocate();
    },
    frame({ audio, dt, time, settings }) {
      if (!view) return;
      if (time > 1 && quality.update(dt)) allocate();
      const { scene, haze } = view;
      score.update(audio, dt, clamp(settings.sensitivity, .1, 3), clamp(settings.speed, .1, 3), rehearse);
      age += score.step;
      if (!camera.held) {
        if (score.dropped) cut(1);
        else if (age > (score.calm ? 19 : 14) || (age > 7 && score.strong && (!audio.beat.barKnown || audio.beat.downbeat))) {
          do { edit = (edit + 1) % EDIT.length; } while (EDIT[edit] === shot);
          cut(EDIT[edit]);
        }
      }
      animate();
      const aspect = canvas.width / canvas.height;
      updateCamera(aspect, clamp(settings.scale, .5, 3));
      const j = frame % 12 + 1;
      u.set([canvas.width, canvas.height, aspect, frame % 4096], offset.res);
      u.set([scene.w, scene.h, 1 / scene.w, 1 / scene.h], offset.rres);
      u.set([(2 * halton(j, 2) - 1) / scene.w, (2 * halton(j, 3) - 1) / scene.h, +valid, time % 1000], offset.jit);
      u.set([...hueRotate([1, .608, .316], settings.hueShift), 1], offset.colA);
      u.set([...hueRotate([.79, .84, 1], settings.hueShift), .082], offset.colB);
      u.set([8, 0, .019, .026], offset.lens);
      ubo.upload();

      geometry(shadow, true);
      geometry(scene, false);
      passes.draw(haze, prog.haze, [scene.tex, noise, shadow.tex]);
      view.finish(frame);
      frame++;
      valid = true;
    },
    dispose() {
      view?.dispose();
      deleteTarget(gl, shadow);
      gl.deleteRenderbuffer(shadowDepth);
      geometryMesh.dispose();
      gl.deleteTexture(stone);
      gl.deleteTexture(noise);
    },
  });
};

export default FaultCathedral;
