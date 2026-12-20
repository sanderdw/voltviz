/**
 * Shared helpers for the raw WebGL2 visualizers (Blob Tracker, Daybreak, Oscilloscope, Pulsar).
 * `startGL` does the setup and the lifecycle they share: a context that can render to half-float
 * targets, parallel (non-blocking) program compilation with readable errors, a std140 uniform
 * buffer, the passes, the Canvas 2D notice when WebGL2 is missing or the context is lost, and
 * freeing it all on dispose. A visualizer adds its render targets and its frame.
 *
 * Conventions (they keep the shaders identical in meaning to their WebGPU originals, which are in
 * git history up to 0.36.1):
 * - `vUv` is y-down: (0, 0) is the top-left of the frame, as in WGSL.
 * - Offscreen passes are drawn upside down (FLIP_Y = -1), so texel row 0 is the top row and
 *   `vUv` both samples and writes the same place; only the pass to the canvas is drawn upright.
 *   `gl_FragCoord` therefore matches WebGPU's `@builtin(position)` in offscreen passes; in a
 *   canvas pass derive pixel positions from `vUv` instead.
 * - The uniform block `U` is std140: arrays of vec4 have a 16-byte stride, so the same
 *   Float32Array layout as the WGSL uniform struct uploads unchanged.
 */
import type { VisualizerInstance } from '../runtime/types';
import { mountCanvas2D } from './canvas2d';

export type GL = WebGL2RenderingContext;

/** Prepended to every shader. */
const HEADER = '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n';

/** Fragment shader inputs and output for fullscreen passes. */
export const FS_IO = 'in vec2 vUv;\nout vec4 fragColor;\n';

/** The fullscreen triangle; FLIP_Y is -1 for offscreen passes (see the conventions above). */
const FULLSCREEN_VS = /* glsl */ `
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p.x, p.y * FLIP_Y, 0.0, 1.0);
}
`;

interface GLSetup {
  gl: GL;
  canvas: HTMLCanvasElement;
}

const LOST = 'The WebGL context was lost.';

/**
 * A canvas with a WebGL2 context that can render to (and blend into) half-float targets.
 * Returns a reason string when that is not possible.
 */
function createGL(container: HTMLDivElement, alpha: boolean): GLSetup | string {
  const canvas = document.createElement('canvas');
  canvas.className = 'w-full h-full block';
  const gl = canvas.getContext('webgl2', {
    alpha, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance',
  });
  if (!gl) return 'This browser has no WebGL2: enable hardware acceleration.';
  // R16F / RG16F / RGBA16F render targets (blending into 16-bit float needs nothing more)
  if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
    return 'This GPU cannot render to half-float (HDR) targets.';
  }
  container.appendChild(canvas);
  return { gl, canvas };
}

// --- programs ----------------------------------------------------------------------------------

export interface ProgramSpec {
  /** Fragment shader body (without #version / precision). */
  fs: string;
  /** Vertex shader body; defaults to the fullscreen triangle. */
  vs?: string;
  /** Draws to the canvas (upright) instead of an offscreen target. */
  screen?: boolean;
  /** Sampler uniforms in texture-unit order: draw(…, textures) binds textures[i] to unit i. */
  textures?: readonly string[];
}

export interface Program {
  prog: WebGLProgram;
  label: string;
  units: number;
  loc(name: string): WebGLUniformLocation | null;
}

function shaderError(gl: GL, sh: WebGLShader, src: string, label: string): Error {
  const log = gl.getShaderInfoLog(sh) ?? '';
  const lines = src.split('\n');
  // ANGLE/driver logs look like "ERROR: 0:123: ..."; show the offending lines
  const ctx = [...log.matchAll(/\d+:(\d+):/g)].slice(0, 3)
    .map(m => { const n = Number(m[1]); return `  ${n}: ${(lines[n - 1] ?? '').trim()}`; }).join('\n');
  return new Error(`${label}: ${log.trim()}${ctx ? `\n${ctx}` : ''}`);
}

/**
 * Compiles and links every program in parallel (KHR_parallel_shader_compile keeps the page
 * responsive while the driver works), then checks them; throws with readable errors.
 */
async function compilePrograms<K extends string>(
  gl: GL, specs: Record<K, ProgramSpec>, label: string,
): Promise<Record<K, Program>> {
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const shaderCache = new Map<string, WebGLShader>();
  const shader = (type: number, src: string) => {
    const key = `${type}\n${src}`;
    let sh = shaderCache.get(key);
    if (!sh) {
      sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      shaderCache.set(key, sh);
    }
    return sh;
  };
  const pending = (Object.keys(specs) as K[]).map(name => {
    const s = specs[name];
    const flip = s.screen ? '1.0' : '-1.0';
    const vsSrc = `${HEADER}#define FLIP_Y ${flip}\n${s.vs ?? FULLSCREEN_VS}`;
    const fsSrc = `${HEADER}${s.fs}`;
    const vs = shader(gl.VERTEX_SHADER, vsSrc);
    const fs = shader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    return { name, s, prog, vs, fs, vsSrc, fsSrc };
  });

  if (parallel) {
    const done = () => pending.every(p => gl.getProgramParameter(p.prog, parallel.COMPLETION_STATUS_KHR));
    while (!done() && !gl.isContextLost()) await new Promise(r => setTimeout(r, 4));
  }
  if (gl.isContextLost()) throw new Error(LOST);

  const out = {} as Record<K, Program>;
  for (const p of pending) {
    const what = `${label}-${p.name}`;
    if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS)) {
      if (!gl.getShaderParameter(p.vs, gl.COMPILE_STATUS)) throw shaderError(gl, p.vs, p.vsSrc, `${what} (vertex)`);
      if (!gl.getShaderParameter(p.fs, gl.COMPILE_STATUS)) throw shaderError(gl, p.fs, p.fsSrc, `${what} (fragment)`);
      throw new Error(`${what}: ${gl.getProgramInfoLog(p.prog)}`);
    }
    gl.useProgram(p.prog);
    const block = gl.getUniformBlockIndex(p.prog, 'U');
    if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(p.prog, block, 0);
    const tex = p.s.textures ?? [];
    tex.forEach((n, i) => {
      const l = gl.getUniformLocation(p.prog, n);
      if (l) gl.uniform1i(l, i);
    });
    const locs = new Map<string, WebGLUniformLocation | null>();
    const prog = p.prog;
    out[p.name] = {
      prog, label: what, units: tex.length,
      loc(n) {
        if (!locs.has(n)) locs.set(n, gl.getUniformLocation(prog, n));
        return locs.get(n)!;
      },
    };
  }
  for (const sh of shaderCache.values()) gl.deleteShader(sh);
  gl.useProgram(null);
  return out;
}

// --- uniform buffer ----------------------------------------------------------------------------

/**
 * Throws when a program's `U` block is not exactly the uniform buffer's size: a wrong float count
 * would otherwise show up as a silently shifted layout or a black frame.
 */
function checkUniformBlock(gl: GL, programs: Record<string, Program>, floats: number) {
  for (const p of Object.values(programs)) {
    const block = gl.getUniformBlockIndex(p.prog, 'U');
    if (block === gl.INVALID_INDEX) continue;
    const size = gl.getActiveUniformBlockParameter(p.prog, block, gl.UNIFORM_BLOCK_DATA_SIZE) as number;
    if (size !== floats * 4) throw new Error(`${p.label}: uniform block U is ${size} bytes, the buffer ${floats * 4}`);
  }
}

export interface UniformBuffer {
  /** The std140 layout of the `U` block; write it, then upload() once per frame. */
  readonly data: Float32Array;
  upload(): void;
}

/** A uniform buffer bound to block binding 0 (the `U` block of every program). */
function createUniformBuffer(gl: GL, floats: number): UniformBuffer & { dispose(): void } {
  const data = new Float32Array(floats);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
  gl.bufferData(gl.UNIFORM_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buf);
  return {
    data,
    upload() {
      gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data);
    },
    dispose() { gl.deleteBuffer(buf); },
  };
}

// --- render targets ----------------------------------------------------------------------------

export type TargetFormat = 'r16f' | 'rg16f' | 'rgba16f' | 'rgba8';

const FORMATS: Record<TargetFormat, (gl: GL) => number> = {
  r16f: gl => gl.R16F, rg16f: gl => gl.RG16F, rgba16f: gl => gl.RGBA16F, rgba8: gl => gl.RGBA8,
};

export interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  w: number;
  h: number;
}

/**
 * A texture to render into and sample from: linear filtering, clamped to its edges. Leaves the
 * texture bound and the clear colour at zero (every pass binds what it uses).
 */
export function createTarget(gl: GL, w: number, h: number, format: TargetFormat, filter: 'linear' | 'nearest' = 'linear'): Target {
  w = Math.max(1, w);
  h = Math.max(1, h);
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, FORMATS[format](gl), w, h);
  setSampling(gl, filter);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  // start black (WebGPU textures are zero-initialised too)
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, w, h };
}

/** Sampler state of the texture bound to TEXTURE_2D. */
export function setSampling(gl: GL, filter: 'linear' | 'nearest' | 'trilinear') {
  const mag = filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
  const min = filter === 'trilinear' ? gl.LINEAR_MIPMAP_LINEAR : mag;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

export function deleteTarget(gl: GL, t: Target) {
  gl.deleteFramebuffer(t.fbo);
  gl.deleteTexture(t.tex);
}

// --- drawing -----------------------------------------------------------------------------------

/** Draws through one shared, empty vertex array (the vertex shaders build their own geometry). */
function createPasses(gl: GL, canvas: HTMLCanvasElement) {
  const shared = gl.createVertexArray();
  const owned: WebGLVertexArrayObject[] = [];
  gl.bindVertexArray(shared);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  gl.disable(gl.DITHER); // WebGPU does not dither either
  let current: WebGLProgram | null = null;

  /** Makes p the current program (for setting a plain uniform outside the `U` block). */
  function use(p: Program) {
    if (current !== p.prog) { gl.useProgram(p.prog); current = p.prog; }
  }

  /** Binds the target (null = canvas), the program and its textures. */
  function bind(target: Target | null, p: Program, textures: readonly WebGLTexture[]) {
    if (import.meta.env.DEV && textures.length !== p.units) {
      throw new Error(`${p.label}: ${textures.length} textures bound for ${p.units} samplers`);
    }
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.w, target.h);
      // No invalidateFramebuffer / clear before a pass that overwrites every pixel: measured on
      // ANGLE (Vulkan, Intel), either one costs ~0.2 ms per frame at 1080p for nothing.
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
    }
    use(p);
    for (let i = 0; i < textures.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textures[i]);
    }
  }

  return {
    use,
    /** A fullscreen pass; textures[i] goes to the i-th sampler of the program's `textures`. */
    draw(target: Target | null, p: Program, textures: readonly WebGLTexture[] = []) {
      bind(target, p, textures);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    /**
     * A vertex array for instanced geometry, freed with the passes: `setup` runs while it is
     * bound (bind the buffer, set the attributes and their divisors).
     */
    vertexArray(setup: () => void): WebGLVertexArrayObject {
      const v = gl.createVertexArray();
      gl.bindVertexArray(v);
      setup();
      gl.bindVertexArray(shared);
      owned.push(v);
      return v;
    },
    /**
     * `instances` copies of `vertices` triangle vertices from `vao`, optionally into a target
     * cleared first and added (one, one) to what is there.
     */
    drawInstanced(target: Target | null, p: Program, vao: WebGLVertexArrayObject, vertices: number, instances: number,
      opts: { clear?: boolean; additive?: boolean } = {}) {
      bind(target, p, []);
      if (opts.clear) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      if (!instances) return;
      if (opts.additive) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
      }
      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, vertices, instances);
      gl.bindVertexArray(shared);
      if (opts.additive) gl.disable(gl.BLEND);
    },
    dispose() {
      for (const v of owned) gl.deleteVertexArray(v);
      gl.deleteVertexArray(shared);
    },
  };
}

export type Passes = Omit<ReturnType<typeof createPasses>, 'dispose'>;

/** Uploads a canvas (premultiplied, as WebGPU's copyExternalImageToTexture with premultipliedAlpha). */
export function uploadCanvas(gl: GL, tex: WebGLTexture, source: TexImageSource) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
}

// --- context loss and the fallback notice ------------------------------------------------------

/** Calls onLost (once) when the context is lost; returns a function that stops listening. */
function onContextLost(canvas: HTMLCanvasElement, onLost: () => void): () => void {
  const h = (e: Event) => { e.preventDefault(); onLost(); };
  canvas.addEventListener('webglcontextlost', h, { once: true });
  return () => canvas.removeEventListener('webglcontextlost', h);
}

/** Splits text into lines that fit maxWidth (at word boundaries; '\n' starts a new line). */
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > maxWidth) { lines.push(line); line = word; } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

/** A static notice for browsers without WebGL2 (or after the context is lost). */
function glFallback(container: HTMLDivElement, reason: string): VisualizerInstance {
  const c = mountCanvas2D(container, { hiDpi: true });
  const draw = () => {
    const { ctx, cssWidth: w, cssHeight: h } = c;
    ctx.fillStyle = '#050807';
    ctx.fillRect(0, 0, w, h);
    const fs = Math.max(12, Math.min(18, h / 40));
    ctx.font = `500 ${fs}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
    ctx.textAlign = 'center';
    const lines = wrapText(ctx, reason, Math.max(120, w - 100));
    const lh = fs * 1.5;
    const top = h / 2 - (fs * 1.9 + lines.length * lh) / 2; // the title, a gap, the reason
    ctx.fillStyle = '#d8f5e4';
    ctx.fillText('GPU RENDERING NOT AVAILABLE', w / 2, top + fs);
    ctx.fillStyle = 'rgba(216,245,228,0.55)';
    lines.forEach((l, i) => ctx.fillText(l, w / 2, top + fs * 1.9 + (i + 1) * lh - fs * 0.25));
    const tw = Math.max(260, ...lines.map(l => ctx.measureText(l).width));
    const bw = Math.min(w - 40, tw + 60), bh = fs * 1.9 + lines.length * lh + fs * 1.8;
    ctx.strokeStyle = 'rgba(216,245,228,0.8)';
    ctx.strokeRect(Math.round(w / 2 - bw / 2) + 0.5, Math.round(top - fs * 0.9) + 0.5, Math.round(bw), Math.round(bh));
  };
  return {
    resize(w, h, dpr) { c.resize(w, h, dpr); draw(); },
    frame() { /* static notice */ },
    dispose() { c.canvas.remove(); },
  };
}

// --- setup and lifecycle -----------------------------------------------------------------------

export interface GLApp<K extends string> {
  ok: true;
  gl: GL;
  canvas: HTMLCanvasElement;
  prog: Record<K, Program>;
  ubo: UniformBuffer;
  passes: Passes;
  /**
   * The visualizer's own instance wrapped in the shared lifecycle: frame() is skipped after
   * dispose and after a context loss, which swaps the canvas for the notice (sized like the last
   * resize); dispose() runs the visualizer's own dispose (its targets and other GL objects), then
   * frees the uniform buffer, the passes, the programs and the context.
   */
  instance(inner: VisualizerInstance): VisualizerInstance;
}

/**
 * Creates the context, compiles `specs` and makes a uniform buffer of `uniformFloats` floats for
 * their `U` block. Without WebGL2 (or when the context is lost while compiling) it returns the
 * notice to show instead; a shader error frees the context and throws.
 */
export async function startGL<K extends string>(
  container: HTMLDivElement, label: string, specs: Record<K, ProgramSpec>, uniformFloats: number,
  { alpha = false } = {},
): Promise<GLApp<K> | { ok: false; notice: VisualizerInstance }> {
  const setup = createGL(container, alpha);
  if (typeof setup === 'string') return { ok: false, notice: glFallback(container, setup) };
  const { gl, canvas } = setup;
  const loseContext = () => gl.getExtension('WEBGL_lose_context')?.loseContext();

  let prog: Record<K, Program>;
  try {
    prog = await compilePrograms(gl, specs, label);
    checkUniformBlock(gl, prog, uniformFloats);
  } catch (e) {
    const wasLost = gl.isContextLost();
    loseContext();
    canvas.remove();
    if (wasLost) return { ok: false, notice: glFallback(container, LOST) };
    throw e;
  }
  const ubo = createUniformBuffer(gl, uniformFloats);
  const passes = createPasses(gl, canvas);

  let disposed = false;
  let lost: VisualizerInstance | null = null;
  let size: [number, number, number] | null = null;
  const stopLost = onContextLost(canvas, () => {
    if (disposed) return;
    canvas.remove();
    lost = glFallback(container, LOST);
    if (size) lost.resize?.(...size);
  });

  return {
    ok: true, gl, canvas, prog, ubo, passes,
    instance: inner => ({
      ...inner,
      resize(w, h, dpr) {
        size = [w, h, dpr];
        if (lost) lost.resize?.(w, h, dpr);
        else inner.resize?.(w, h, dpr);
      },
      frame(ctx) {
        if (!disposed && !lost) inner.frame(ctx);
      },
      dispose() {
        disposed = true;
        stopLost();
        lost?.dispose();
        inner.dispose();
        ubo.dispose();
        passes.dispose();
        for (const p of Object.values<Program>(prog)) gl.deleteProgram(p.prog);
        loseContext(); // frees the GPU memory now instead of at garbage collection
        canvas.remove();
      },
    }),
  };
}
