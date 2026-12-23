/**
 * Cyber City — rain-slicked nocturnal cyberpunk megacity in raw WebGL2.
 *
 * Towering bevelled skyscrapers, recessed glass curtain walls, cantilevered neon sign blades,
 * curved live-waveform panoramic billboards, architectural 32-band equalizer spines, overhead
 * skybridges, and an elevated night-train viaduct frame a wet black-asphalt boulevard reflecting
 * the skyline, traffic streaks, sweeping volumetric roof searchlights, and a descending cyan
 * lidar scan sheet.
 *
 * URL parameters:
 *   ?shot=canyon|puddle|skyway|facade|rooftop|overfly|vertigo
 *   ?look=rain|smog|overdrive|dawn
 *   ?scan=0..1   (locks lidar scan height)
 *   ?rain=0..2   (rain streak intensity)
 */
import { createCamera } from '../lib/shots';
import type { AudioFrame } from '../../audio/types';
import { avg, beatHit, beatStrength, STRONG_BEAT } from '../lib/audio';
import { Mesh, type P2, type V3 } from '../lib/mesh';
import {
  createTarget,
  deleteTarget,
  FS_IO,
  type Program,
  type ProgramSpec,
  setSampling,
  startGL,
  type Target,
} from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

// ---------------------------------------------------------------------------------------------
// Constants, quality ladder, texture units, and materials

const MAX_RENDER_PIXELS = 1920 * 1080;
const QUALITY: readonly [number, number][] = [
  [1.0, 0.85],
  [1.0, 0.75],
  [0.90, 0.70],
  [0.82, 0.65],
];

const NEAR = 0.25;
const FAR = 260.0;
const MAX_SEGS = 3200;
const SEG_FLOATS = 16; // s0: a.xyz + width, s1: b.xyz + energy, s2: r,g,b,depthTest, s3: fade,0,0,0

const ATLAS_UNIT = 6;
const NOISE_UNIT = 7;
const AUDIO_UNIT = 8;
const DEPTH_UNIT = 9;
const REFL_UNIT = 10;

const MAT = {
  road: 0,
  sidewalk: 1,
  concrete: 2,
  glass: 3,
  metal: 4,
  neonBlade: 5,
  billboard: 6,
  eqSpine: 7,
  bridgeGlass: 8,
  lampHead: 9,
  underLed: 10,
} as const;

// ---------------------------------------------------------------------------------------------
// Uniform block (single source of truth for GLSL layout + Float32Array offsets)

const FIELDS = {
  res: 1,      // output W, H, aspect, frame
  rres: 1,     // render rw, rh, 1/rw, 1/rh
  cam: 1,      // pos.xyz, focalLength
  camR: 1,     // right.xyz, time % 1000
  camU: 1,     // up.xyz, scanY
  camF: 1,     // forward.xyz, scanIntensity
  colA: 1,     // primary accent (cyan/teal), exposure
  colB: 1,     // secondary accent (amber/gold), bloomStrength
  colC: 1,     // tertiary accent (magenta/crimson), flareStrength
  skyTop: 1,   // zenith sky RGB, hazeDensity
  skyBot: 1,   // horizon sky RGB, rainStrength
  audio0: 1,   // energy, kickPulse, snareFlash, hatGlint
  audio1: 1,   // subBass, bass, mids, highs
  audio2: 1,   // kickDip, shockY, calmMix, dropFlash
  phase0: 1,   // scrollPhase, trafficPhase, rainPhase, glitchSeed
  lens: 1,     // focusDist, aperture, fade, mirrorActive
  beamPos: 4,  // 4 searchlights: origin xyz, power
  beamDir: 4,  // 4 searchlights: unit dir xyz, coneCos
  spec: 8,     // 32 smoothed log spectrum bands
} as const;

type Field = keyof typeof FIELDS;
const AT = {} as Record<Field, number>;
let UNIFORM_FLOATS = 0;
let UBLOCK = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(FIELDS) as [Field, number][]) {
  AT[k] = UNIFORM_FLOATS;
  UNIFORM_FLOATS += n * 4;
  UBLOCK += `  vec4 ${k}${n > 1 ? `[${n}]` : ''};\n`;
}
UBLOCK += '} u;\n';

// ---------------------------------------------------------------------------------------------
// Math & deterministic RNG helpers

const TAU = Math.PI * 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const mix3 = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hueRotate(c: V3, deg: number): V3 {
  if (!deg) return c;
  const a = (deg * Math.PI) / 180;
  const cs = Math.cos(a);
  const k = (1 - cs) / 3;
  const s = Math.sqrt(1 / 3) * Math.sin(a);
  return [
    clamp(c[0] * (cs + k) + c[1] * (k - s) + c[2] * (k + s)),
    clamp(c[0] * (k + s) + c[1] * (cs + k) + c[2] * (k - s)),
    clamp(c[0] * (k - s) + c[1] * (k + s) + c[2] * (cs + k)),
  ];
}

function noisePixels(size: number): Uint8Array {
  const rand = mulberry32(133791);
  const out = new Uint8Array(size * size * 4);
  const v = new Float32Array(size * size);
  for (let c = 0; c < 4; c++) {
    v.fill(0);
    for (let cells = 8, amp = 1; cells <= 64; cells *= 2, amp *= 0.55) {
      const g = Float32Array.from({ length: cells * cells }, () => rand());
      const k = cells / size;
      for (let y = 0; y < size; y++) {
        const gy = y * k;
        const y0 = Math.floor(gy);
        const fy = gy - y0;
        const wy = fy * fy * (3 - 2 * fy);
        const r0 = y0 * cells;
        const r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const gx = x * k;
          const x0 = Math.floor(gx);
          const fx = gx - x0;
          const wx = fx * fx * (3 - 2 * fx);
          const x1 = (x0 + 1) % cells;
          v[y * size + x] += amp * lerp(lerp(g[r0 + x0], g[r0 + x1], wx), lerp(g[r1 + x0], g[r1 + x1], wx), wy);
        }
      }
    }
    const s = v.slice().sort();
    const lo = s[Math.floor(s.length * 0.01)];
    const hi = s[Math.floor(s.length * 0.99)];
    for (let i = 0; i < v.length; i++) out[i * 4 + c] = Math.round(255 * clamp((v[i] - lo) / Math.max(1e-4, hi - lo)));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Looks & Shots

interface Look {
  name: string;
  colA: V3;   // primary cyan / lidar / hologram
  colB: V3;   // warm amber / sodium / tungsten
  colC: V3;   // magenta / crimson neon & taillights
  skyTop: V3;
  skyBot: V3;
  haze: number;
  exposure: number;
}

const LOOKS: Look[] = [
  {
    name: 'rain',
    colA: [0.04, 0.86, 1.0],
    colB: [1.0, 0.48, 0.11],
    colC: [1.0, 0.08, 0.34],
    skyTop: [0.003, 0.008, 0.024],
    skyBot: [0.012, 0.038, 0.068],
    haze: 0.85,
    exposure: 1.16,
  },
  {
    name: 'smog',
    colA: [0.10, 0.92, 0.82],
    colB: [1.0, 0.40, 0.06],
    colC: [1.0, 0.20, 0.09],
    skyTop: [0.016, 0.008, 0.004],
    skyBot: [0.105, 0.042, 0.014],
    haze: 1.22,
    exposure: 1.12,
  },
  {
    name: 'overdrive',
    colA: [0.05, 0.92, 1.0],
    colB: [0.42, 0.32, 1.0],
    colC: [1.0, 0.05, 0.58],
    skyTop: [0.006, 0.003, 0.020],
    skyBot: [0.036, 0.010, 0.062],
    haze: 0.92,
    exposure: 1.18,
  },
  {
    name: 'dawn',
    colA: [0.18, 0.86, 0.96],
    colB: [1.0, 0.62, 0.28],
    colC: [0.95, 0.28, 0.44],
    skyTop: [0.009, 0.022, 0.052],
    skyBot: [0.040, 0.088, 0.132],
    haze: 0.82,
    exposure: 1.14,
  },
];

interface CameraPose {
  pos: V3;
  look: V3;
  foc: number;
  focusDist: number;
}

interface Shot {
  name: string;
  hold: number;
  aperture: number;
  reflect: boolean;
  calmOk: boolean;
  minWidth: number;
  view(t: number, dir: number): CameraPose;
}

const SHOTS: Shot[] = [
  {
    name: 'canyon',
    hold: 16,
    aperture: 0.0,
    reflect: true,
    calmOk: true,
    minWidth: 38,
    view(t, d) {
      const z = lerp(38, 12, t);
      const x = d * (1.8 + 1.6 * Math.sin(t * 2.2));
      return { pos: [x, 5.4 + Math.sin(t * 1.5) * 0.9, z], look: [-x * 0.3, 18.0, -95], foc: 1.25, focusDist: 55 };
    },
  },
  {
    name: 'puddle',
    hold: 12,
    aperture: 0.015,
    reflect: true,
    calmOk: true,
    minWidth: 30,
    view(t, d) {
      const x = d * lerp(4.8, 2.2, t);
      const z = lerp(24, 6, t);
      return { pos: [x, 1.18, z], look: [-x * 0.25, 13.5, -82], foc: 1.65, focusDist: 38 };
    },
  },
  {
    name: 'skyway',
    hold: 16,
    aperture: 0.010,
    reflect: true,
    calmOk: false,
    minWidth: 34,
    view(t, d) {
      const x = d * lerp(9.2, 6.4, t);
      const z = lerp(16, -22, t);
      return { pos: [x, 17.5 + 1.4 * Math.sin(t * 2.0), z], look: [-d * 9.0, 21.0, z - 56], foc: 1.38, focusDist: 44 };
    },
  },
  {
    name: 'facade',
    hold: 8,
    aperture: 0.020,
    reflect: false,
    calmOk: false,
    minWidth: 20,
    view(t, d) {
      // Intimate tight study of the hero curved live-waveform billboard + neon blade framing
      const side = d >= 0 ? 1 : -1;
      const x = -side * lerp(4.8, 2.5, t);
      const y = lerp(19.5, 24.5, t);
      const z = lerp(-2.5, -10.5, t);
      return { pos: [x, y, z], look: [side * 20.5, 22.0, -23.8], foc: 2.05, focusDist: 28 };
    },
  },
  {
    name: 'rooftop',
    hold: 16,
    aperture: 0.0,
    reflect: false,
    calmOk: true,
    minWidth: 52,
    view(t, d) {
      const x = d * lerp(15.0, -6.0, t);
      const z = lerp(52, 22, t);
      return { pos: [x, 66.0 + 3.0 * Math.sin(t * 1.4), z], look: [0, 44.0, -135], foc: 1.42, focusDist: 120 };
    },
  },
  {
    name: 'overfly',
    hold: 16,
    aperture: 0.0,
    reflect: true,
    calmOk: true,
    minWidth: 48,
    view(t, d) {
      const x = d * 4.5 * Math.sin(t * 1.8);
      const z = lerp(58, 18, t);
      return { pos: [x, 47.0, z], look: [-x * 0.2, 6.0, z - 88], foc: 1.28, focusDist: 75 };
    },
  },
  {
    name: 'vertigo',
    hold: 12,
    aperture: 0.0,
    reflect: false,
    calmOk: false,
    minWidth: 30,
    view(t, d) {
      const z = lerp(-12, -30, t);
      const x = d * 2.2 * Math.sin(t * 2.4);
      return { pos: [x, 2.5, z], look: [-x * 0.5, 92.0, z - 44], foc: 0.96, focusDist: 42 };
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Canvas 2D Neon Signage Atlas (1024 x 1024, 8x2 = 16 vertical cyber-signs)
// Channels: R = primary neon glow, G = secondary accent glow, B = hot white border/core

function buildSignAtlas(): HTMLCanvasElement {
  const W = 1024;
  const H = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);

  const cols = 8;
  const rows = 2;
  const tw = W / cols; // 128
  const th = H / rows; // 512
  const tags = [
    'VOLT', 'NEON', 'APEX', 'SYNC', 'KAI9', 'ZERO', 'FLUX', 'GRID',
    'CORE', 'DRFT', 'CYBR', 'OMNI', 'NOVA', 'PULS', 'ECHO', 'DATA',
  ];
  const codes = [
    '01', '04', '07', '09', '12', '18', '24', '33',
    '42', '55', '68', '77', '81', '88', '94', '99',
  ];

  // Clean geometric cyber-kanji stroke templates (in unit [0..1] box)
  type Stroke = [number, number, number, number];
  const GLYPHS: Stroke[][] = [
    [[0.15, 0.15, 0.85, 0.15], [0.5, 0.15, 0.5, 0.88], [0.22, 0.45, 0.78, 0.45], [0.25, 0.45, 0.25, 0.78], [0.75, 0.45, 0.75, 0.78]],
    [[0.2, 0.15, 0.8, 0.15], [0.2, 0.15, 0.2, 0.85], [0.8, 0.15, 0.8, 0.85], [0.2, 0.5, 0.8, 0.5], [0.2, 0.85, 0.8, 0.85]],
    [[0.15, 0.22, 0.85, 0.22], [0.5, 0.08, 0.5, 0.92], [0.5, 0.28, 0.18, 0.78], [0.5, 0.28, 0.82, 0.78]],
    [[0.18, 0.18, 0.82, 0.18], [0.25, 0.42, 0.75, 0.42], [0.15, 0.68, 0.85, 0.68], [0.5, 0.18, 0.5, 0.88]],
    [[0.22, 0.14, 0.22, 0.86], [0.22, 0.35, 0.82, 0.35], [0.78, 0.35, 0.68, 0.86], [0.42, 0.58, 0.72, 0.58]],
    [[0.15, 0.25, 0.85, 0.25], [0.35, 0.1, 0.22, 0.88], [0.65, 0.1, 0.78, 0.88], [0.28, 0.62, 0.72, 0.62]],
    [[0.2, 0.15, 0.8, 0.15], [0.8, 0.15, 0.8, 0.55], [0.2, 0.55, 0.8, 0.55], [0.35, 0.55, 0.2, 0.9], [0.6, 0.55, 0.82, 0.9]],
    [[0.5, 0.1, 0.18, 0.45], [0.5, 0.1, 0.82, 0.45], [0.25, 0.48, 0.75, 0.48], [0.25, 0.48, 0.25, 0.88], [0.75, 0.48, 0.75, 0.88], [0.25, 0.88, 0.75, 0.88]],
    [[0.18, 0.2, 0.82, 0.2], [0.18, 0.2, 0.18, 0.55], [0.82, 0.2, 0.82, 0.88], [0.18, 0.55, 0.82, 0.55], [0.32, 0.72, 0.68, 0.72]],
    [[0.25, 0.12, 0.25, 0.88], [0.52, 0.18, 0.52, 0.82], [0.78, 0.12, 0.78, 0.88], [0.25, 0.5, 0.78, 0.5]],
    [[0.18, 0.15, 0.82, 0.15], [0.82, 0.15, 0.22, 0.85], [0.22, 0.85, 0.82, 0.85], [0.22, 0.48, 0.65, 0.48]],
    [[0.16, 0.22, 0.84, 0.22], [0.16, 0.78, 0.84, 0.78], [0.32, 0.22, 0.32, 0.78], [0.68, 0.22, 0.68, 0.78], [0.32, 0.5, 0.68, 0.5]],
  ];

  const rand = mulberry32(40499);
  for (let i = 0; i < 16; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * tw;
    const oy = row * th;
    const pad = 11;
    const x0 = ox + pad;
    const y0 = oy + pad;
    const iw = tw - pad * 2;
    const ih = th - pad * 2;

    const inverted = i % 3 === 1;
    const splitHeader = i % 2 === 0;

    // Dark sign housing fill
    ctx.fillStyle = 'rgb(8, 6, 4)';
    ctx.fillRect(x0, y0, iw, ih);

    // Outer neon border frame (primary + bright core)
    ctx.strokeStyle = inverted ? 'rgb(255, 90, 210)' : 'rgb(235, 35, 175)';
    ctx.lineWidth = 4;
    ctx.strokeRect(x0 + 3, y0 + 3, iw - 6, ih - 6);

    ctx.strokeStyle = 'rgb(120, 220, 90)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0 + 8, y0 + 8, iw - 16, ih - 16);

    // Header badge
    const headerH = splitHeader ? 78 : 54;
    if (inverted) {
      ctx.fillStyle = 'rgb(220, 40, 120)';
      ctx.fillRect(x0 + 8, y0 + 8, iw - 16, ih - 16);
      ctx.fillStyle = 'rgb(10, 10, 10)';
      ctx.fillRect(x0 + 12, y0 + 12, iw - 24, headerH - 8);
    } else {
      ctx.fillStyle = 'rgb(50, 240, 140)';
      ctx.fillRect(x0 + 10, y0 + 10, iw - 20, headerH - 8);
    }

    // Header bold code text
    ctx.save();
    ctx.font = '900 32px ui-monospace, "Arial Black", Impact, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = inverted ? 'rgb(255, 220, 255)' : 'rgb(8, 8, 8)';
    ctx.fillText(splitHeader ? codes[i] : tags[i], ox + tw * 0.5, y0 + 10 + (headerH - 8) * 0.52);
    ctx.restore();

    // Vertical cyber-kanji glyphs stacked down the sign body
    const bodyTop = y0 + headerH + 14;
    const bodyH = ih - headerH - 72;
    const glyphCount = 3 + (i % 2);
    const cellH = bodyH / glyphCount;
    const glyphW = iw - 34;

    ctx.lineCap = 'square';
    ctx.lineJoin = 'miter';
    for (let g = 0; g < glyphCount; g++) {
      const gx = ox + (tw - glyphW) * 0.5;
      const gy = bodyTop + g * cellH + 6;
      const gh = cellH - 12;
      const strokes = GLYPHS[(i * 3 + g * 5 + Math.floor(rand() * 4)) % GLYPHS.length];

      // Subtle glowing halo stroke first
      ctx.strokeStyle = inverted ? 'rgb(15, 10, 10)' : 'rgb(255, 60, 190)';
      ctx.lineWidth = inverted ? 8.5 : 7.5;
      ctx.beginPath();
      for (const [ax, ay, bx, by] of strokes) {
        ctx.moveTo(gx + ax * glyphW, gy + ay * gh);
        ctx.lineTo(gx + bx * glyphW, gy + by * gh);
      }
      ctx.stroke();

      // Inner hot core
      if (!inverted) {
        ctx.strokeStyle = g === 0 ? 'rgb(90, 255, 220)' : 'rgb(255, 110, 255)';
        ctx.lineWidth = 3.2;
        ctx.stroke();
      }
    }

    // Footer cyber tag + horizontal divider bars
    const footY = y0 + ih - 50;
    ctx.fillStyle = inverted ? 'rgb(12, 12, 12)' : 'rgb(245, 70, 130)';
    ctx.fillRect(x0 + 12, footY - 4, iw - 24, 3);
    ctx.save();
    ctx.font = '800 22px ui-monospace, "Cascadia Mono", Consolas, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = inverted ? 'rgb(10, 10, 10)' : 'rgb(100, 255, 210)';
    ctx.fillText(tags[i], ox + tw * 0.5, footY + 20);
    ctx.restore();

    // Subtle LED scanline louvers across the sign
    ctx.fillStyle = 'rgba(0, 0, 0, 0.14)';
    for (let y = y0; y < y0 + ih; y += 6) {
      ctx.fillRect(x0, y, iw, 2);
    }
  }

  return canvas;
}

// ---------------------------------------------------------------------------------------------
// Procedural 3D City Builder (Mesh + exact UVs for neon blades, curved billboards, EQ spines)

interface CityModel {
  pos: Float32Array;
  nrm: Float32Array;
  uv: Float32Array;
  idx: Uint32Array;
  strobes: V3[];
  lampLights: V3[];
  searchBases: V3[];
  billboardCenters: V3[];
}

function buildCity(): CityModel {
  const m = new Mesh();
  const uvs: number[] = [];
  const strobes: V3[] = [];
  const lampLights: V3[] = [];
  const searchBases: V3[] = [];
  const billboardCenters: V3[] = [];

  const syncUv = (u = 0, v = 0) => {
    while (uvs.length < m.vertices * 2) uvs.push(u, v);
  };

  const box = (at: V3, size: V3, bevel: number, mat: number, extra = 0) => {
    m.box(at, size, bevel, mat, extra);
    syncUv(0, 0);
  };

  // Helper: add a quad with explicit UVs and normal (counter-clockwise facing `n`)
  const quadUv = (p0: V3, p1: V3, p2: V3, p3: V3, uv0: P2, uv1: P2, uv2: P2, uv3: P2, n: V3, mat: number, extra: number) => {
    const base = m.vertices;
    const pts: [V3, P2][] = [[p0, uv0], [p1, uv1], [p2, uv2], [p3, uv3]];
    for (const [p, uv] of pts) {
      m.pos.push(p[0], p[1], p[2], mat);
      m.nrm.push(n[0], n[1], n[2], extra);
      uvs.push(uv[0], uv[1]);
    }
    // Orient triangle to match normal `n`
    const e1 = sub(p1, p0);
    const e2 = sub(p2, p0);
    const g = cross(e1, e2);
    if (dot(g, n) >= 0) {
      m.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    } else {
      m.idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  };

  // Helper: cantilevered vertical 3D neon sign blade (thin dark housing + glowing front/back UV faces)
  const addNeonBlade = (
    x: number,
    yCenter: number,
    z: number,
    widthX: number,
    heightY: number,
    thicknessZ: number,
    tileIdx: number,
    colorGroup: number,
    sideSign: number,
  ) => {
    // Frame housing
    box([x, yCenter, z], [widthX + 0.16, heightY + 0.18, thicknessZ], 0.05, MAT.metal, 0);
    // Mounting struts back into building wall
    const wallX = sideSign > 0 ? x + widthX * 0.5 + 1.1 : x - widthX * 0.5 - 1.1;
    const strutX = (x + sideSign * widthX * 0.5 + wallX) * 0.5;
    const strutW = Math.abs(wallX - (x + sideSign * widthX * 0.5));
    for (const dy of [-heightY * 0.34, heightY * 0.34]) {
      box([strutX, yCenter + dy, z], [strutW, 0.18, 0.18], 0.03, MAT.metal, 0);
    }

    const col = tileIdx % 8;
    const row = Math.floor(tileIdx / 8) % 2;
    const u0 = col / 8;
    const u1 = (col + 1) / 8;
    const v0 = row / 2;
    const v1 = (row + 1) / 2;
    // Pack colorGroup (0..2) + side (0 or 1) + tileSeed into extra
    const extra = tileIdx + colorGroup * 32 + (sideSign > 0 ? 128 : 0);

    const x0 = x - widthX * 0.5;
    const x1 = x + widthX * 0.5;
    const y0 = yCenter - heightY * 0.5;
    const y1 = yCenter + heightY * 0.5;
    const zf = z + thicknessZ * 0.5 + 0.02;
    const zb = z - thicknessZ * 0.5 - 0.02;

    // Front (+Z) and Back (-Z) luminous neon faces (v=0 is top of canvas)
    quadUv([x0, y1, zf], [x1, y1, zf], [x1, y0, zf], [x0, y0, zf], [u0, v0], [u1, v0], [u1, v1], [u0, v1], [0, 0, 1], MAT.neonBlade, extra);
    quadUv([x1, y1, zb], [x0, y1, zb], [x0, y0, zb], [x1, y0, zb], [u0, v0], [u1, v0], [u1, v1], [u0, v1], [0, 0, -1], MAT.neonBlade, extra);
  };

  // Helper: curved panoramic LED waveform billboard wrapping a tower corner
  const addCurvedBillboard = (
    cx: number,
    yBottom: number,
    cz: number,
    radius: number,
    height: number,
    aStart: number,
    aEnd: number,
    extra: number,
  ) => {
    const segs = 18;
    const yTop = yBottom + height;
    // Top & bottom dark steel bezels
    const midA = (aStart + aEnd) * 0.5;
    billboardCenters.push([cx + Math.cos(midA) * radius, yBottom + height * 0.5, cz + Math.sin(midA) * radius]);

    for (let i = 0; i < segs; i++) {
      const t0 = i / segs;
      const t1 = (i + 1) / segs;
      const a0 = lerp(aStart, aEnd, t0);
      const a1 = lerp(aStart, aEnd, t1);
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      const nMid = norm([c0 + c1, 0, s0 + s1]);
      const p0: V3 = [cx + c0 * radius, yTop, cz + s0 * radius];
      const p1: V3 = [cx + c1 * radius, yTop, cz + s1 * radius];
      const p2: V3 = [cx + c1 * radius, yBottom, cz + s1 * radius];
      const p3: V3 = [cx + c0 * radius, yBottom, cz + s0 * radius];
      quadUv(p0, p1, p2, p3, [t0, 0], [t1, 0], [t1, 1], [t0, 1], nMid, MAT.billboard, extra);

      // Backing dark trim ribs at top and bottom
      const rOut = radius + 0.35;
      for (const yRim of [yTop + 0.35, yBottom - 0.35]) {
        const b0: V3 = [cx + c0 * rOut, yRim + 0.32, cz + s0 * rOut];
        const b1: V3 = [cx + c1 * rOut, yRim + 0.32, cz + s1 * rOut];
        const b2: V3 = [cx + c1 * rOut, yRim - 0.32, cz + s1 * rOut];
        const b3: V3 = [cx + c0 * rOut, yRim - 0.32, cz + s0 * rOut];
        quadUv(b0, b1, b2, b3, [0, 0], [1, 0], [1, 1], [0, 1], nMid, MAT.metal, 0);
      }
    }
  };

  // Helper: architectural vertical spectrum equalizer strip on a tower face
  const addEqPanel = (
    x: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
    nx: number,
    nz: number,
    bandStart: number,
    bandSpan: number,
  ) => {
    const n: V3 = norm([nx, 0, nz]);
    const p0: V3 = [x, y1, z0];
    const p1: V3 = [x, y1, z1];
    const p2: V3 = [x, y0, z1];
    const p3: V3 = [x, y0, z0];
    quadUv(p0, p1, p2, p3, [bandStart, 1], [bandStart + bandSpan, 1], [bandStart + bandSpan, 0], [bandStart, 0], n, MAT.eqSpine, bandStart * 32);
  };

  // --- 1. Grand Wet-Asphalt Boulevard & Sidewalks ----------------------------------------------
  // Continuous city ground plane underneath all blocks so sky NEVER leaks through side alleys
  quadUv([-140, -0.02, 125], [140, -0.02, 125], [140, -0.02, -195], [-140, -0.02, -195], [0, 0], [1, 0], [1, 1], [0, 1], [0, 1, 0], MAT.sidewalk, 0);
  // Road plane at y = 0 (thin slab so top face is y = 0.0)
  quadUv([-15.5, 0, 110], [15.5, 0, 110], [15.5, 0, -185], [-15.5, 0, -185], [0, 0], [1, 0], [1, 1], [0, 1], [0, 1, 0], MAT.road, 0);
  // Cross-avenue road strips
  for (const cz of [-64, 0, 56]) {
    quadUv([-85, 0.01, cz + 8], [85, 0.01, cz + 8], [85, 0.01, cz - 8], [-85, 0.01, cz - 8], [0, 0], [1, 0], [1, 1], [0, 1], [0, 1, 0], MAT.road, 1);
  }
  // Raised sidewalks on both sides of the canyon (broken at cross streets)
  const blockSpans: [number, number][] = [[-165, -72], [-56, -8], [8, 48], [64, 105]];
  for (const side of [-1, 1]) {
    for (const [z0, z1] of blockSpans) {
      box([side * 18.8, 0.14, (z0 + z1) * 0.5], [6.6, 0.28, z1 - z0], 0.07, MAT.sidewalk, side > 0 ? 1 : 0);
    }
  }
  // Cross-street flanking background walls so side alleys have deep nocturnal canyon enclosure
  for (const cz of [-64, 0]) {
    for (const side of [-1, 1]) {
      box([side * 58, 28, cz], [16, 56, 18], 0.35, MAT.glass, 70 + (side > 0 ? 1 : 0) + Math.abs(cz));
    }
  }

  // --- 2. Boulevard Streetlamps ----------------------------------------------------------------
  for (let z = -132; z <= 60; z += 24) {
    if (Math.abs(z + 64) < 8 || Math.abs(z) < 8) continue;
    for (const side of [-1, 1]) {
      const lx = side * 15.7;
      // Slender dark mast
      box([lx, 3.8, z], [0.22, 7.6, 0.22], 0.04, MAT.metal, 0);
      // Cantilevered arm reaching over roadway
      box([lx - side * 1.35, 7.55, z], [2.8, 0.16, 0.22], 0.03, MAT.metal, 0);
      // Glowing warm luminaire head
      const headX = lx - side * 2.45;
      box([headX, 7.42, z], [0.95, 0.14, 0.36], 0.02, MAT.lampHead, 0);
      if (z >= -110 && z <= 42) lampLights.push([headX, 7.3, z]);
    }
  }

  // --- 3. Front-Row & Second-Row Skyscrapers (6 distinct bevelled archetypes) ------------------
  const rand = mulberry32(8082049);
  const addTower = (
    x: number,
    z: number,
    w: number,
    d: number,
    h: number,
    archetype: number,
    seed: number,
    sideSign: number,
  ) => {
    const faceX = x - sideSign * (w * 0.5);
    const podH = Math.min(13, h * 0.2);

    // Podium base (bevelled dark brutalist concrete)
    box([x, podH * 0.5, z], [w + 1.4, podH, d + 1.2], 0.28, MAT.concrete, seed);
    // Horizontal podium cornice trim
    box([x, podH + 0.35, z], [w + 2.0, 0.7, d + 1.8], 0.12, MAT.metal, seed);

    if (archetype === 0) {
      // Stepped Brutalist Ziggurat + crown + twin spires
      const h1 = h * 0.62;
      box([x, podH + (h1 - podH) * 0.5, z], [w, h1 - podH, d], 0.38, MAT.glass, seed);
      // Corner concrete structural piers
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          box([x + sx * (w * 0.46), h1 * 0.5, z + sz * (d * 0.46)], [1.6, h1, 1.6], 0.22, MAT.concrete, seed);
        }
      }
      const h2 = h * 0.86;
      box([x, h1 + (h2 - h1) * 0.5, z], [w * 0.76, h2 - h1, d * 0.76], 0.32, MAT.glass, seed + 3);
      // Recessed mechanical crown + cooling ducts
      box([x, h2 + (h - h2) * 0.5, z], [w * 0.52, h - h2, d * 0.52], 0.24, MAT.concrete, seed);
      box([x + w * 0.12, h + 1.8, z - d * 0.1], [w * 0.26, 3.6, d * 0.24], 0.15, MAT.metal, 0);
      // Tall antenna spire
      const spireH = 14 + rand() * 14;
      box([x - w * 0.1, h + spireH * 0.5, z], [0.32, spireH, 0.32], 0.05, MAT.metal, 0);
      strobes.push([x - w * 0.1, h + spireH + 0.4, z]);
    } else if (archetype === 1) {
      // Glass Curtain-Wall Monolith with bold external bevelled exoskeleton ribs
      box([x, podH + (h - podH) * 0.5, z], [w * 0.94, h - podH, d * 0.94], 0.28, MAT.glass, seed);
      // Protruding vertical steel mullions facing canyon
      const ribs = 4;
      for (let r = 0; r < ribs; r++) {
        const rz = z + lerp(-d * 0.42, d * 0.42, r / (ribs - 1));
        box([faceX - sideSign * 0.15, podH + (h - podH) * 0.5, rz], [0.75, h - podH + 1.2, 0.62], 0.1, MAT.metal, seed);
      }
      // Mid-height recessed sky-mechanical band
      box([x, h * 0.56, z], [w * 1.02, 2.2, d * 1.02], 0.14, MAT.metal, seed);
      // Cantilevered crown roof frame
      box([x, h + 1.0, z], [w * 1.04, 2.0, d * 1.04], 0.2, MAT.concrete, seed);
      strobes.push([x + sideSign * w * 0.38, h + 2.5, z + d * 0.38]);
    } else if (archetype === 2) {
      // Twin-Blade Corporate Tower with glowing architectural 32-band EQ spine down the canyon face!
      const bladeD = d * 0.38;
      box([x, podH + (h - podH) * 0.5, z - d * 0.28], [w, h - podH, bladeD], 0.3, MAT.glass, seed);
      box([x, podH + (h * 0.9 - podH) * 0.5, z + d * 0.28], [w, h * 0.9 - podH, bladeD], 0.3, MAT.glass, seed + 5);
      // Recessed central core
      box([x, podH + (h * 0.88 - podH) * 0.5, z], [w * 0.72, h * 0.88 - podH, d * 0.26], 0.16, MAT.concrete, seed);
      // Vertical glowing architectural EQ panel on the boulevard-facing core!
      const eqX = faceX + sideSign * (w * 0.12);
      addEqPanel(eqX, podH + 2.0, h * 0.86, z - d * 0.11, z + d * 0.11, -sideSign, 0, (seed % 4) * 0.2, 0.35);
      // Crown bridge & spire
      box([x, h * 0.88 + 1.2, z], [w * 0.92, 2.4, d * 0.92], 0.2, MAT.metal, 0);
      strobes.push([x, h + 1.8, z - d * 0.28]);
    } else {
      // Terraced Curtain-Wall Megablock with asymmetric concrete fins & rooftop searchlight pad
      const h1 = h * 0.56;
      box([x, podH + (h1 - podH) * 0.5, z], [w, h1 - podH, d], 0.34, MAT.glass, seed);
      // Heavy architectural corner concrete pilasters
      for (const sx of [-1, 1]) {
        box([x + sx * (w * 0.45), podH + (h1 - podH) * 0.5, z + d * 0.46], [2.2, h1 - podH, 1.8], 0.2, MAT.concrete, seed);
      }
      box([x + sideSign * w * 0.12, h1 + (h - h1) * 0.5, z - d * 0.08], [w * 0.72, h - h1, d * 0.72], 0.3, MAT.glass, seed + 7);
      // Rooftop ducts & mast
      box([x + sideSign * w * 0.12, h + 1.5, z - d * 0.08], [w * 0.42, 3.0, d * 0.4], 0.16, MAT.metal, 0);
      const spH = 12 + rand() * 10;
      box([x + sideSign * w * 0.2, h + spH * 0.5, z + d * 0.12], [0.28, spH, 0.28], 0.04, MAT.metal, 0);
      strobes.push([x + sideSign * w * 0.2, h + spH + 0.4, z + d * 0.12]);
    }
  };

  // Front-row boulevard buildings (both sides of canyon, z from +78 to -130)
  const frontZ = [80, 32, -26, -46, -86, -112, -134];
  let bSeed = 1;
  for (let i = 0; i < frontZ.length; i++) {
    const z = frontZ[i];
    for (const side of [-1, 1]) {
      const w = 18 + ((bSeed * 7) % 7);
      const d = 17 + ((bSeed * 5) % 6);
      const h = 54 + ((bSeed * 19) % 44) + (z < -70 ? 18 : 0);
      const x = side * (22.0 + w * 0.5);
      const arch = (i + (side > 0 ? 1 : 0)) % 4;
      addTower(x, z, w, d, h, arch, bSeed, side);

      // Anchor volumetric searchlights on flanking mid-skyline terraces so beams sweep across the sky wedge!
      if ((i === 3 || i === 4) && searchBases.length < 4) {
        searchBases.push([side * 22.5, 28 + (i === 4 ? 14 : 0), z - 8]);
      }

      // Add cantilevered 3D vertical neon sign blades projecting out over the sidewalks!
      // Keep blades cleanly clear of the hero curved panoramic billboards at z = -24 and z = -76
      if (z >= -120 && z <= 42) {
        const bladeCount = i === 2 || i === 3 ? 2 : 1;
        for (let k = 0; k < bladeCount; k++) {
          let bz = z + (k === 0 ? d * 0.34 : -d * 0.32);
          const by = 10.5 + ((bSeed * 11 + k * 7) % 19);
          const bh = 7.5 + ((bSeed * 3 + k * 5) % 6);
          const bw = 2.3 + (k % 2) * 0.4;
          const bx = side * (20.4 - bw * 0.42);
          if (Math.abs(bz + 24.0) < 7.2 && by > 10.0 && by < 34.0) bz = -33.2;
          if (Math.abs(bz + 76.0) < 7.5 && by > 18.0 && by < 45.0) bz = -87.0;
          addNeonBlade(bx, by, bz, bw, bh, 0.34, (bSeed * 3 + k * 5) % 16, (bSeed + k) % 3, side);
        }
      }
      bSeed++;
    }
  }

  // Second-row deep skyline megastructures (rising behind front row for rich layered silhouette)
  const backZ = [44, -12, -52, -94, -128];
  for (let i = 0; i < backZ.length; i++) {
    const z = backZ[i];
    for (const side of [-1, 1]) {
      const w = 26 + ((bSeed * 5) % 10);
      const d = 24 + ((bSeed * 7) % 8);
      const h = 92 + ((bSeed * 23) % 52);
      const x = side * (56 + w * 0.5);
      addTower(x, z, w, d, h, (bSeed + 1) % 3, bSeed, side);
      bSeed++;
    }
  }

  // --- 4. Hero Curved Panoramic Live-Waveform LED Billboards -----------------------------------
  // Projecting proudly into the boulevard view on the front-row corners at z = -22 and z = -74!
  // Right side hero curved monolith (primary target of `facade` shot and prominent in `canyon`/`puddle`)
  addCurvedBillboard(23.8, 13.5, -24.5, 5.5, 16.5, Math.PI * 0.54, Math.PI * 1.16, 0);
  // Left side hero curved monolith
  addCurvedBillboard(-23.8, 15.5, -23.5, 5.4, 15.5, -Math.PI * 0.16, Math.PI * 0.46, 1);
  // Deeper canyon flanking panoramic monoliths at z = -76
  addCurvedBillboard(24.0, 22.0, -76.0, 5.8, 18.0, Math.PI * 0.54, Math.PI * 1.16, 2);
  addCurvedBillboard(-24.0, 25.0, -76.0, 5.8, 17.0, -Math.PI * 0.16, Math.PI * 0.46, 3);

  // --- 5. Monumental Twin-Spire Horizon Citadel (z = -158) -------------------------------------
  // Frames the end of the grand boulevard with a luminous twilight sky wedge down the center!
  const citZ = -162;
  // Base podium arch spanning across the far avenue
  box([-23, 12, citZ], [26, 24, 24], 0.45, MAT.concrete, 91);
  box([23, 12, citZ], [26, 24, 24], 0.45, MAT.concrete, 92);
  // Twin soaring stepped monoliths flanking x = ±22 (leaving clean central sky gap x in [-11, +11])
  for (const side of [-1, 1]) {
    const cx = side * 23;
    box([cx, 62, citZ], [22, 82, 22], 0.42, MAT.glass, side > 0 ? 93 : 94);
    box([cx + side * 1.5, 114, citZ], [15, 28, 16], 0.35, MAT.glass, side > 0 ? 95 : 96);
    box([cx + side * 2.0, 134, citZ], [9, 14, 10], 0.25, MAT.concrete, 97);
    // Soaring twin needle spires
    box([cx + side * 2.0, 152, citZ], [0.55, 24, 0.55], 0.08, MAT.metal, 0);
    strobes.push([cx + side * 2.0, 164.6, citZ]);
    // Front-facing twin EQ strips facing right down the boulevard (+Z)
    const eqX0 = cx - 4.5;
    const eqX1 = cx + 4.5;
    quadUv(
      [eqX0, 98, citZ + 11.2], [eqX1, 98, citZ + 11.2], [eqX1, 26, citZ + 11.2], [eqX0, 26, citZ + 11.2],
      [side > 0 ? 0.5 : 0.0, 1], [side > 0 ? 1.0 : 0.5, 1], [side > 0 ? 1.0 : 0.5, 0], [side > 0 ? 0.5 : 0.0, 0],
      [0, 0, 1], MAT.eqSpine, side > 0 ? 16 : 0,
    );
  }
  // High-altitude citadel connecting skybridge at y = 76
  box([0, 76, citZ], [26, 4.4, 7.5], 0.22, MAT.bridgeGlass, 1);
  box([0, 73.5, citZ], [27, 0.9, 8.2], 0.12, MAT.underLed, 2);

  // --- 6. Overhead Skybridges Spanning the Boulevard -------------------------------------------
  const bridges: [number, number, number][] = [
    [-46, 27.5, 5.4],
    [-98, 44.0, 6.2],
    [16, 33.0, 4.8],
  ];
  bridges.forEach(([bz, by, bd], idx) => {
    // Structural lower & upper bevelled steel box girders
    box([0, by - 2.1, bz], [44.5, 0.9, bd + 0.8], 0.12, MAT.metal, idx);
    box([0, by + 2.2, bz], [44.5, 0.9, bd + 0.8], 0.12, MAT.metal, idx);
    // Glowing glass pedestrian corridor
    box([0, by, bz], [44.0, 3.4, bd], 0.14, MAT.bridgeGlass, idx);
    // Under-bridge spectrum/kick LED rib
    box([0, by - 2.65, bz], [41.0, 0.35, 0.65], 0.05, MAT.underLed, idx);
  });

  // --- 7. Elevated Transit / Maglev Viaduct (Human-scale midground frame at z = -34, y = 11.2) -
  const viaZ = -34;
  const viaY = 11.2;
  // Sculpted chamfered concrete piers on both sidewalks
  for (const side of [-1, 1]) {
    box([side * 17.4, viaY * 0.5 - 0.3, viaZ], [1.9, viaY - 0.6, 2.4], 0.2, MAT.concrete, 40);
    box([side * 17.4, viaY - 1.1, viaZ], [3.6, 1.1, 3.2], 0.16, MAT.concrete, 40);
  }
  // Slender dark bevelled steel trackway deck & parapet rails spanning x = -48..+48
  box([0, viaY, viaZ], [96, 1.15, 4.2], 0.14, MAT.metal, 41);
  box([0, viaY + 0.95, viaZ + 1.95], [96, 0.72, 0.26], 0.05, MAT.metal, 41);
  box([0, viaY + 0.95, viaZ - 1.95], [96, 0.72, 0.26], 0.05, MAT.metal, 41);
  // Subtle cyan under-rail LED guide line
  box([0, viaY - 0.65, viaZ + 1.5], [42, 0.2, 0.2], 0.03, MAT.underLed, 3);

  syncUv(0, 0);

  return {
    pos: new Float32Array(m.pos),
    nrm: new Float32Array(m.nrm),
    uv: new Float32Array(uvs),
    idx: new Uint32Array(m.idx),
    strobes,
    lampLights,
    searchBases,
    billboardCenters,
  };
}

// ---------------------------------------------------------------------------------------------
// GLSL Shaders

const COMMON =
  UBLOCK +
  /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
const float PI = 3.14159265;
float sat(float x) { return clamp(x, 0.0, 1.0); }
float p5(float x) { float y = x * x; return y * y * x; }
float linearZ(float d) { return 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR)); }
float bar(float i) { int k = int(clamp(i, 0.0, 31.0)); return u.spec[k >> 2][k & 3]; }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588238 * mod(u.res.w, 64.0), vec2(0.06711056, 0.00583715)))); }
vec2 plane(vec2 uv) { return vec2((uv.x * 2.0 - 1.0) * u.res.z, 1.0 - uv.y * 2.0); }
vec3 viewRay(vec2 q) { return (q.x * u.camR.xyz + q.y * u.camU.xyz) / u.cam.w + u.camF.xyz; }

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec3 skyColour(vec3 rd, sampler2D noiseT) {
  float h = clamp(rd.y, -0.05, 1.0);
  float horizon = pow(1.0 - sat(h), 2.8);
  vec3 c = mix(u.skyTop.rgb, u.skyBot.rgb, horizon);
  // Subtle luminous canyon horizon glow & cloud layer
  float az = exp(-abs(rd.x) * 2.2) * smoothstep(-0.02, 0.38, h) * exp(-h * 3.6);
  c += mix(u.colA.rgb, u.colB.rgb, 0.25) * az * (0.14 + 0.08 * u.audio0.x);
  if (rd.y > 0.02) {
    vec2 cuv = rd.xz / (rd.y + 0.22) * 0.14 + vec2(0.0, u.phase0.x * 0.005);
    float cl = texture(noiseT, cuv).r * 0.65 + texture(noiseT, cuv * 2.4 + 0.3).g * 0.35;
    float band = smoothstep(0.02, 0.22, rd.y) * (1.0 - smoothstep(0.45, 0.95, rd.y));
    c += mix(u.skyBot.rgb, u.colA.rgb * 0.3, 0.35) * smoothstep(0.45, 0.85, cl) * band * 0.45;
  }
  return c;
}
`;

const SKY_FS =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D noiseT;
uniform float uMirror;
void main() {
  vec3 rd = normalize(viewRay(plane(vUv)));
  if (uMirror > 0.5) rd.y = abs(rd.y);
  vec3 c = skyColour(rd, noiseT);
  fragColor = vec4(c, FAR);
}
`;

const CITY_VS =
  COMMON +
  /* glsl */ `
layout(location = 0) in vec4 aPos; // xyz, mat
layout(location = 1) in vec4 aNrm; // nx,ny,nz, extra
layout(location = 2) in vec2 aUv;
uniform float uMirror;
out vec3 wp;
out vec3 wn;
out vec2 vTex;
flat out float vMat;
flat out float vExtra;
out float vViewZ;
void main() {
  wp = aPos.xyz;
  wn = aNrm.xyz;
  vTex = aUv;
  vMat = aPos.w;
  vExtra = aNrm.w;
  vec3 p = wp;
  if (uMirror > 0.5) p.y = -p.y;
  p -= u.cam.xyz;
  float z = dot(p, u.camF.xyz);
  vViewZ = z;
  vec2 c = vec2(dot(p, u.camR.xyz) / u.res.z, dot(p, u.camU.xyz)) * u.cam.w;
  gl_Position = vec4(c.x, c.y * FLIP_Y, ((FAR + NEAR) * z - 2.0 * FAR * NEAR) / (FAR - NEAR), z);
}
`;

const CITY_FS =
  COMMON +
  /* glsl */ `
in vec3 wp;
in vec3 wn;
in vec2 vTex;
flat in float vMat;
flat in float vExtra;
in float vViewZ;
out vec4 fragColor;

uniform float uMirror;
uniform sampler2D atlasT;
uniform sampler2D noiseT;
uniform sampler2D audioT;
uniform sampler2D reflT;

#define M(x) (vMat > float(x) - 0.5 && vMat < float(x) + 0.5)

float seen(float w, float px) { return smoothstep(0.75, 0.22, px / max(w, 1e-4)); }

float ggx(float nh, float nl, float nv, float a) {
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  return a2 / (PI * d * d) * 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
}

vec3 envTerm(vec3 f0, float rough, float nv) {
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a + r.zw;
  return f0 * ab.x + ab.y;
}

vec3 neonEnv(vec3 r, vec3 p, float rough) {
  vec3 sky = skyColour(r, noiseT);
  // Subtle canyon neon bounce from left/right walls & warm road below
  float horiz = exp(-abs(r.y) * 3.5);
  float sideGlow = abs(r.x) * horiz;
  vec3 wallGlow = mix(u.colA.rgb, u.colC.rgb, smoothstep(-0.4, 0.4, sin(p.z * 0.06 + r.x * 2.0))) * 0.22;
  vec3 streetGlow = u.colB.rgb * smoothstep(0.15, -0.45, r.y) * 0.16;
  return (sky * (0.9 + 0.4 * (1.0 - rough)) + wallGlow * sideGlow + streetGlow) * (1.0 - 0.25 * u.audio2.x);
}

void main() {
  if (uMirror > 0.5 && wp.y < 0.0) discard;

  vec3 n = normalize(wn);
  vec3 camPos = u.cam.xyz;
  if (uMirror > 0.5) camPos.y = -camPos.y;
  vec3 v = normalize(camPos - wp);
  float dist = length(camPos - wp);
  float px = length(fwidth(wp));

  vec3 albedo = vec3(0.025);
  vec3 f0 = vec3(0.04);
  float rough = 0.5;
  float met = 0.0;
  vec3 emit = vec3(0.0);

  float energy = u.audio0.x;
  float kick = u.audio0.y;
  float snare = u.audio0.z;
  float hat = u.audio0.w;
  float bass = u.audio1.y;
  float mids = u.audio1.z;
  float scanY = u.camU.w;
  float scanInt = u.camF.w;
  float shockY = u.audio2.y;

  // --- Material evaluation ---
  if (M(${MAT.road})) {
    vec4 nBig = texture(noiseT, wp.xz * 0.026);
    vec4 nFine = texture(noiseT, wp.xz * 0.36);
    float puddle = smoothstep(0.30, 0.64, nBig.r * 0.72 + nBig.g * 0.28);
    albedo = mix(vec3(0.011, 0.012, 0.015), vec3(0.004, 0.005, 0.007), puddle) * (0.75 + 0.45 * nFine.b);

    // Sleek double-amber center divider + dashed lane lines + glowing embedded road-stud cat's-eyes
    if (vExtra < 0.5) {
      float dash = smoothstep(0.18, 0.22, fract(wp.z * 0.075)) * smoothstep(0.64, 0.60, fract(wp.z * 0.075));
      float laneX = min(abs(abs(wp.x) - 5.2), abs(abs(wp.x) - 10.4));
      float laneLine = smoothstep(0.09 + px * 0.5, 0.035, laneX) * dash;
      float edgeLine = smoothstep(0.11 + px * 0.5, 0.045, abs(abs(wp.x) - 14.4));
      float centerLine = smoothstep(0.08 + px * 0.4, 0.03, abs(abs(wp.x) - 0.22));
      float mark = max(laneLine * 0.48, edgeLine * 0.62) * (1.0 - 0.65 * puddle);
      albedo = mix(albedo, vec3(0.08, 0.085, 0.092), mark);
      albedo = mix(albedo, vec3(0.14, 0.09, 0.025), centerLine * (1.0 - 0.55 * puddle));

      // Glowing recessed center-line amber cat's-eye studs every 6m (pulse gently on kick!)
      float studZ = abs(fract(wp.z / 6.0) - 0.5) * 6.0;
      float stud = smoothstep(0.14 + px * 0.5, 0.04, length(vec2(wp.x, studZ)));
      emit += u.colB.rgb * stud * (1.3 + 1.4 * kick);
    }

    // Concentric raindrop ripples in wet puddles (bass + kick expand amplitude)
    vec2 rpUv = wp.xz * 0.78;
    vec2 cell = floor(rpUv);
    vec2 cf = fract(rpUv) - 0.5;
    float rSeed = hash21(cell);
    float rAge = fract(u.phase0.z * 0.55 + rSeed);
    float rDist = length(cf);
    float ring = sin((rDist - rAge * 0.52) * 38.0) * exp(-abs(rDist - rAge * 0.52) * 16.0) * (1.0 - rAge);
    vec2 rGrad = normalize(cf + 1e-4) * ring * puddle * (0.012 + 0.022 * bass + 0.018 * kick) * seen(0.26, px);

    vec2 asphaltBump = (nFine.rg - 0.5) * mix(0.09, 0.006, puddle) * seen(0.08, px);
    n = normalize(vec3(asphaltBump.x + rGrad.x, 1.0, asphaltBump.y + rGrad.y));
    rough = mix(0.28 + 0.16 * nFine.a, 0.032 + 0.025 * nBig.b, puddle);

    // Crisp wet lidar street grid bounce when scan approaches street level
    float streetScan = exp(-abs(scanY - 0.8) * 0.22) * scanInt;
    if (streetScan > 0.01) {
      vec2 gf = abs(fract(wp.xz * 0.25) - 0.5);
      float gl = smoothstep(0.475, 0.496, max(gf.x, gf.y)) * seen(0.25, px);
      emit += u.colA.rgb * gl * streetScan * 1.6;
    }
  } else if (M(${MAT.sidewalk})) {
    vec4 nT = texture(noiseT, wp.xz * 0.14);
    float wet = smoothstep(0.40, 0.70, nT.g);
    vec2 slab = abs(fract(wp.xz * 0.5) - 0.5);
    float seam = smoothstep(0.46, 0.495, max(slab.x, slab.y)) * seen(0.06, px);
    albedo = vec3(0.016, 0.018, 0.022) * (0.76 + 0.36 * nT.r) * (1.0 - 0.65 * seam);
    rough = mix(0.36, 0.065, wet);
    n = normalize(n + vec3(nT.b - 0.5, 0.0, nT.a - 0.5) * 0.028 * seen(0.15, px));
  } else if (M(${MAT.concrete})) {
    vec2 uv = abs(n.y) > 0.6 ? wp.xz : (abs(n.x) > 0.6 ? wp.zy : wp.xy);
    vec4 nT = texture(noiseT, uv * 0.08 + vExtra * 0.13);
    vec4 nF = texture(noiseT, uv * 0.42);
    // Architectural precast concrete panel joints
    vec2 pan = abs(fract(uv * vec2(0.24, 0.32)) - 0.5);
    float joint = smoothstep(0.475, 0.498, max(pan.x, pan.y)) * seen(0.12, px);
    float streak = texture(noiseT, vec2(uv.x * 0.35, uv.y * 0.04)).b;
    albedo = vec3(0.018, 0.021, 0.027) * (0.72 + 0.42 * nT.r) * (1.0 - 0.55 * joint) * mix(0.75, 1.0, streak);
    rough = mix(0.56 + 0.18 * nF.g, 0.22, smoothstep(0.55, 0.85, streak));

    // Realistic nocturnal Tokyo/cyberpunk ground-floor storefronts (recessed multi-pane warm windows + thin neon trim)
    if (abs(n.y) < 0.4 && wp.y > 0.3 && wp.y < 11.4 && abs(wp.x) > 18.0 && abs(wp.x) < 48.0) {
      float bay = floor(uv.x / 5.2);
      float bf = fract(uv.x / 5.2);
      float pilaster = smoothstep(0.09, 0.14, bf) * smoothstep(0.91, 0.86, bf);
      float shopSeed = hash21(vec2(bay, vExtra * 3.1));
      // Ground-floor recessed display glazing (y = 0.9..3.9m) with vertical door/window mullions
      float win1 = smoothstep(0.85, 1.10, wp.y) * smoothstep(4.0, 3.75, wp.y) * pilaster * step(0.28, shopSeed);
      // Narrow upper mezzanine ribbon window (y = 6.8..8.5m)
      float win2 = smoothstep(6.7, 6.95, wp.y) * smoothstep(8.6, 8.35, wp.y) * pilaster * step(0.54, hash21(vec2(bay + 11.0, vExtra)));
      float winMask = max(win1, win2);
      if (winMask > 0.01) {
        // Multi-pane vertical framing + dark lower counter/display silhouettes inside shop
        float mullion = smoothstep(0.06, 0.12, fract(bf * 4.0)) * smoothstep(0.94, 0.88, fract(bf * 4.0));
        float paneFrame = mix(0.65, mullion, seen(0.26, px));
        float interiorDepth = smoothstep(0.95, 3.6, wp.y);
        float shelfSil = 1.0 - 0.55 * step(0.55, hash21(vec2(floor(bf * 4.0), bay + vExtra))) * (1.0 - smoothstep(1.4, 2.6, wp.y));
        // Mostly rich warm tungsten/amber interiors with occasional cool cyan tech-shop glow
        vec3 shopCol = shopSeed > 0.45 ? mix(u.colB.rgb, vec3(1.0, 0.78, 0.44), 0.38)
                                       : mix(u.colA.rgb, vec3(0.75, 0.94, 1.0), 0.32);
        emit += shopCol * winMask * paneFrame * (0.22 + 0.78 * interiorDepth) * shelfSil * (0.62 + 0.32 * energy + 0.42 * kick);
        rough = mix(rough, 0.06, winMask);
      }
      // Razor-thin glowing horizontal neon fascia tube above shopfront (y = 4.65m) & cornice trim (y = 10.6m)
      float tube = smoothstep(0.13 + px * 0.4, 0.02, abs(wp.y - 4.65)) * pilaster * step(0.30, shopSeed);
      vec3 tubeCol = shopSeed > 0.62 ? u.colC.rgb : (shopSeed > 0.40 ? u.colA.rgb : u.colB.rgb);
      emit += tubeCol * tube * (2.6 + 1.8 * kick + 1.1 * snare);
    }
  } else if (M(${MAT.glass})) {
    // Sleek nocturnal curtain-wall skyscraper: crisp dark horizontal spandrel floor slabs + recessed ribbon windows
    vec2 uv = abs(n.x) > 0.6 ? wp.zy : wp.xy;
    float floorH = 3.1;
    float bayW = 1.35;
    vec2 cell = floor(uv / vec2(bayW, floorH));
    vec2 f = fract(uv / vec2(bayW, floorH));

    // Horizontal structural spandrel slabs (1.4m tall -> stays razor-crisp far down the canyon!)
    float sSlab = seen(1.1, px);
    float sMul = seen(0.28, px);
    float ribbonY = smoothstep(0.26, 0.33, f.y) * smoothstep(0.74, 0.67, f.y);
    float mulX = smoothstep(0.11, 0.19, f.x) * smoothstep(0.89, 0.81, f.x);
    float glassY = mix(0.45, ribbonY, sSlab);
    float glassX = mix(0.82, mulX, sMul);
    float pane = glassY * glassX;

    albedo = mix(vec3(0.014, 0.017, 0.023), vec3(0.004, 0.006, 0.010), pane);
    rough = mix(0.48, 0.045 + 0.05 * texture(noiseT, uv * 0.08).r, pane);
    f0 = mix(vec3(0.04), vec3(0.10, 0.12, 0.15), pane);

    // Only vertical faces have lit interior suites (roofs stay dark brutalist concrete)
    if (abs(n.y) < 0.5) {
      // Cluster occupancy into realistic horizontal office suites (3-6 narrow panes) with dark gaps
      vec2 suiteCell = vec2(floor(cell.x / 4.0), cell.y);
      float hSuite = hash21(suiteCell + vec2(vExtra * 3.17, vExtra * 1.71));
      float hPane = hash21(cell + vec2(vExtra * 5.13, 13.7));
      float hFloor = hash21(vec2(cell.y, vExtra * 2.31));
      float midWave = 0.5 + 0.5 * sin(cell.y * 0.32 - u.phase0.x * 1.6 + vExtra * 1.9);
      float suiteLit = step(0.76 - 0.14 * hFloor - 0.07 * mids * midWave, hSuite);
      float occ = max(suiteLit * step(0.26, hPane), step(0.93, hPane));

      // Recessed interior light gradient (bright ceiling fluorescent/tungsten, dark desk sill below)
      float ceilingGrad = smoothstep(0.26, 0.72, f.y);
      float blinds = 1.0 - 0.28 * smoothstep(0.55, 0.88, sin(f.y * 56.0 + hPane * 6.0)) * seen(0.12, px);

      // Rich tungsten gold + cool pale ice-cyan offices
      float isWarm = step(0.40, hash21(suiteCell + vec2(17.3, vExtra)));
      vec3 coolOffice = mix(u.colA.rgb, vec3(0.84, 0.96, 1.0), 0.65);
      vec3 warmRoom = mix(u.colB.rgb, vec3(1.0, 0.78, 0.44), 0.42);
      vec3 roomCol = mix(coolOffice, warmRoom, isWarm);
      float br = (0.25 + 0.75 * fract(hSuite * 17.3 + hPane * 3.1)) * (0.28 + 0.72 * ceilingGrad) * blinds;

      float bWeight = step(0.42, fract(vExtra * 0.371));
      float pulseBoost = 1.0 + kick * (0.35 + 1.55 * bWeight);
      emit += roomCol * occ * pane * br * 1.15 * pulseBoost;

      // Thin crisp architectural accent LED cornice every 9 floors
      float stripFloor = step(0.96, fract(cell.y / 9.0 + 0.01));
      float stripLine = smoothstep(0.045, 0.0, abs(f.y - 0.08)) * seen(0.25, px);
      float bSpec = bar(mod(vExtra * 3.0 + cell.y * 0.25, 32.0));
      emit += mix(u.colA.rgb, u.colC.rgb, fract(vExtra * 0.43)) * stripFloor * stripLine * (0.45 + 1.9 * bSpec + 2.1 * kick);
    } else {
      albedo = vec3(0.014, 0.016, 0.021);
      rough = 0.5;
    }
  } else if (M(${MAT.metal})) {
    vec4 nT = texture(noiseT, (wp.xy + wp.zy) * 0.25);
    albedo = vec3(0.14, 0.17, 0.22) * (0.72 + 0.45 * nT.r);
    f0 = vec3(0.30, 0.34, 0.40);
    met = 0.85;
    rough = 0.22 + 0.16 * nT.g;
  } else if (M(${MAT.neonBlade})) {
    // Cantilevered vertical neon kanji/cyber-glyph blade sign from Canvas 2D atlas
    float side = step(100.0, vExtra);
    float rem = vExtra - side * 128.0;
    float colorGroup = floor(rem / 32.0);
    float tileId = rem - colorGroup * 32.0;

    // Snare hits create crisp horizontal holographic glitch & discharge on neon signs!
    vec2 suv = vTex;
    float slice = floor(vTex.y * 28.0);
    float gRnd = hash21(vec2(slice, floor(u.phase0.w * 24.0) + tileId));
    float glitchAmt = snare * step(0.55, gRnd) * 0.018;
    suv.x = clamp(suv.x + (gRnd - 0.5) * glitchAmt, floor(vTex.x * 8.0) / 8.0 + 0.002, (floor(vTex.x * 8.0) + 1.0) / 8.0 - 0.002);

    vec3 mask = texture(atlasT, suv).rgb;
    vec3 prim = colorGroup < 0.5 ? u.colC.rgb : (colorGroup < 1.5 ? u.colA.rgb : u.colB.rgb);
    vec3 sec = colorGroup < 0.5 ? u.colA.rgb : (colorGroup < 1.5 ? u.colB.rgb : u.colC.rgb);

    // Rich saturated neon emission with crisp white-hot inner filaments only on hot strokes
    float hum = 0.93 + 0.07 * sin(u.camR.w * 11.0 + tileId * 5.7);
    float snareHit = snare * (0.5 + 1.1 * step(0.4, hash21(vec2(tileId, floor(u.phase0.w * 6.0)))));
    vec3 signCol = prim * mask.r * 3.1 + sec * mask.g * 2.5 + mix(prim, vec3(1.0), 0.45) * pow(mask.b, 1.4) * 1.45;
    signCol *= hum * (1.0 + 0.55 * kick + 1.65 * snareHit);
    signCol *= mix(1.0, 0.72, u.audio2.z);

    albedo = vec3(0.008);
    rough = 0.16;
    emit = signCol;
  } else if (M(${MAT.billboard})) {
    // Curved panoramic LED media facade: live rising-zero-aligned waveform + cyber telemetry!
    vec2 buv = vTex;
    // Snare horizontal tear
    float tearBand = step(0.72, hash21(vec2(floor(buv.y * 16.0), floor(u.phase0.w * 18.0) + vExtra)));
    buv.x = fract(buv.x + snare * tearBand * 0.05);

    // Sample live waveform (row 1: R = current, G = trailing echo) and 32-band spectrum (row 0)
    vec4 wSamp = texture(audioT, vec2(buv.x, 0.75));
    float wCur = (wSamp.r * 2.0 - 1.0) * 0.36;
    float wEcho = (wSamp.g * 2.0 - 1.0) * 0.34;
    float spVal = texture(audioT, vec2(buv.x, 0.25)).r;

    // Dark screen backing with fine cyber-telemetry grid (derivative faded so no moire)
    vec2 gridF = abs(fract(buv * vec2(24.0, 12.0)) - 0.5);
    float gridLine = smoothstep(0.44, 0.49, max(gridF.x, gridF.y)) * seen(0.18, px);

    // Primary live waveform ribbon (center of billboard)
    float dyCur = abs((buv.y - 0.52) - wCur);
    float dyEcho = abs((buv.y - 0.52) - wEcho);
    float waveCore = exp(-dyCur * 52.0);
    float waveHalo = exp(-dyCur * 14.0);
    float waveTrail = exp(-dyEcho * 26.0) * 0.55;

    // Bottom spectrum equalizer bar strip integrated cleanly along lower 22% of billboard
    float eqZone = smoothstep(0.72, 0.74, buv.y) * smoothstep(0.96, 0.94, buv.y);
    float eqLocalY = clamp((0.95 - buv.y) / 0.22, 0.0, 1.0);
    float barSeg = smoothstep(0.12, 0.22, fract(buv.x * 32.0)) * smoothstep(0.88, 0.78, fract(buv.x * 32.0));
    float eqLit = step(eqLocalY, spVal * 0.95 + 0.05) * eqZone * mix(0.8, barSeg, seen(0.25, px));

    // Top telemetry header bar + glowing framing borders
    float topBar = smoothstep(0.11, 0.09, buv.y) * smoothstep(0.03, 0.05, buv.y);
    float topDash = step(0.3, fract(buv.x * 10.0 - u.phase0.x * 0.4));
    float border = max(smoothstep(0.025, 0.0, min(buv.x, 1.0 - buv.x)), smoothstep(0.025, 0.0, min(buv.y, 1.0 - buv.y)));

    // Subtle physical LED pixel pitch visible in the close-up facade shot!
    vec2 ledF = fract(buv * vec2(128.0, 72.0)) - 0.5;
    float ledDot = mix(1.0, smoothstep(0.55, 0.22, length(ledF)) * 1.25 + 0.25, seen(0.12, px));

    vec3 bPrim = mod(vExtra, 2.0) < 0.5 ? u.colA.rgb : u.colC.rgb;
    vec3 bSec = mod(vExtra, 2.0) < 0.5 ? u.colC.rgb : u.colA.rgb;

    vec3 screen = bPrim * (0.07 + 0.14 * gridLine);
    screen += bSec * waveTrail * 1.6;
    screen += bPrim * waveHalo * (1.2 + 0.8 * energy);
    screen += mix(bPrim, vec3(1.0), 0.82) * waveCore * (3.2 + 2.2 * kick + 2.0 * snare);
    screen += mix(bPrim, u.colB.rgb, eqLocalY) * eqLit * (1.4 + 0.9 * kick);
    screen += bSec * topBar * topDash * (0.9 + 0.8 * hat);
    screen += mix(bPrim, vec3(1.0), 0.4) * border * (1.5 + 1.8 * kick);

    albedo = vec3(0.01);
    rough = 0.12;
    emit = screen * ledDot * (1.0 + 0.6 * u.audio2.w);
  } else if (M(${MAT.eqSpine})) {
    // 32-band architectural vertical equalizer spine embedded in skyscrapers
    float bandVal = texture(audioT, vec2(clamp(vTex.x, 0.02, 0.98), 0.25)).r;
    float level = clamp(bandVal * 1.08 + 0.06 + 0.18 * kick, 0.0, 1.0);
    float seg = smoothstep(0.15, 0.26, fract(vTex.y * 28.0)) * smoothstep(0.85, 0.74, fract(vTex.y * 28.0));
    float lit = smoothstep(level + 0.03, level - 0.02, vTex.y) * mix(0.85, seg, seen(0.4, px));
    float peakLine = exp(-abs(vTex.y - level) * 32.0);
    vec3 cLow = u.colA.rgb;
    vec3 cMid = u.colB.rgb;
    vec3 cHi = u.colC.rgb;
    vec3 col = vTex.y < 0.5 ? mix(cLow, cMid, vTex.y * 2.0) : mix(cMid, cHi, (vTex.y - 0.5) * 2.0);
    albedo = vec3(0.01);
    rough = 0.2;
    emit = col * lit * (1.4 + 1.5 * kick) + mix(col, vec3(1.0), 0.75) * peakLine * 2.4;
  } else if (M(${MAT.bridgeGlass})) {
    // Overhead skybridge dark structural glass corridor with vertical mullions + glowing interior ceiling/floor trim
    float fx = fract(wp.x * 0.55);
    float mul = smoothstep(0.08, 0.16, fx) * smoothstep(0.92, 0.84, fx);
    float band = bar(abs(wp.x) * 0.75);
    albedo = vec3(0.008, 0.011, 0.016);
    rough = 0.09;
    f0 = vec3(0.10, 0.12, 0.14);
    if (abs(n.y) < 0.5) {
      float fy = fract(wp.y * 0.294);
      float ceilingGlow = smoothstep(0.55, 0.92, fy) + smoothstep(0.28, 0.05, fy) * 0.4;
      vec3 cCor = mix(u.colA.rgb, u.colB.rgb, 0.38);
      emit = cCor * mix(0.25, mul, seen(0.3, px)) * (0.28 + 0.72 * ceilingGlow) * (0.35 + 0.85 * band + 0.95 * kick);
    }
  } else if (M(${MAT.lampHead})) {
    albedo = vec3(0.02);
    rough = 0.2;
    emit = mix(u.colB.rgb, vec3(1.0, 0.92, 0.78), 0.45) * (4.2 + 1.4 * kick);
  } else if (M(${MAT.underLed})) {
    // Under-skybridge / under-viaduct LED strips carrying beat shockwaves & hat chases
    float wave = exp(-abs(abs(wp.x) - fract(u.phase0.x * 1.4 + vExtra * 0.3) * 24.0) * 0.35);
    float b = bar(abs(wp.x) * 1.1);
    albedo = vec3(0.01);
    rough = 0.2;
    emit = mix(u.colA.rgb, u.colC.rgb, 0.35) * (0.8 + 2.4 * b + 3.2 * kick + 2.4 * hat * wave);
  }

  // Widen roughness from normal derivatives to prevent geometric edge glitter
  vec3 dn = fwidth(n);
  rough = sqrt(sqrt(min(1.0, pow(rough, 4.0) + min(0.35 * dot(dn, dn), 0.22))));
  float nv = max(dot(n, v), 1e-3);
  float a = max(rough * rough, 0.018);

  // --- Analytic canyon AO + motivated direct lights ---
  float canyonAO = mix(0.45, 1.0, smoothstep(0.0, 14.0, wp.y)) * mix(0.68, 1.0, smoothstep(22.0, 8.0, abs(wp.x)));
  if (M(${MAT.road}) || M(${MAT.sidewalk})) canyonAO = mix(0.58, 1.0, smoothstep(20.5, 12.0, abs(wp.x)));

  vec3 lit = vec3(0.0);
  // 1. Sky hemisphere & cool high-altitude rim light (brief ambient dip on kicks so transients punch!)
  float ambientScale = 1.0 - 0.34 * u.audio2.x;
  vec3 skyDir = normalize(vec3(0.28, 0.88, 0.38));
  float nlSky = max(dot(n, skyDir), 0.0);
  vec3 hSky = normalize(skyDir + v);
  vec3 specSky = f0 * ggx(max(dot(n, hSky), 0.0), nlSky, nv, a);
  vec3 diffSky = (1.0 - met) * albedo / PI;
  lit += (diffSky + specSky) * nlSky * mix(u.skyBot.rgb, u.colA.rgb, 0.3) * 2.2 * ambientScale;

  // Environment IBL reflection
  vec3 reflDir = reflect(-v, n);
  vec3 envCol = neonEnv(reflDir, wp, rough);
  lit += envTerm(mix(f0, albedo, met), rough, nv) * envCol * canyonAO * 1.15;
  lit += (1.0 - met) * albedo * mix(u.skyBot.rgb, u.colA.rgb * 0.25, 0.35) * (0.45 + 0.55 * n.y) * canyonAO * ambientScale;

  // 2. Periodic warm sodium streetlamp pools along the boulevard (x = ±13.2, every 24m)
  float lampZ = clamp(round(wp.z / 24.0) * 24.0, -132.0, 60.0);
  float lampSide = wp.x >= 0.0 ? 13.25 : -13.25;
  vec3 lVec = vec3(lampSide, 7.2, lampZ) - wp;
  float lDist2 = dot(lVec, lVec) + 2.5;
  vec3 lDir = normalize(lVec);
  float nlLamp = max(dot(n, lDir), 0.0);
  vec3 hLamp = normalize(lDir + v);
  float cone = smoothstep(0.15, 0.72, -lDir.y);
  lit += (diffSky + f0 * ggx(max(dot(n, hLamp), 0.0), nlLamp, nv, max(a, 0.08)))
       * nlLamp * (28.0 / lDist2) * (0.35 + 0.65 * cone) * u.colB.rgb * (0.85 + 0.45 * energy);

  // 3. Curved hero billboard neon spill (z = -25, y = 24)
  vec3 bbPos = vec3(wp.x >= 0.0 ? 19.5 : -19.5, 24.0, -25.0);
  vec3 bVec = bbPos - wp;
  float bDist2 = dot(bVec, bVec) + 32.0;
  vec3 bDir = normalize(bVec);
  float nlBb = max(dot(n, bDir), 0.0);
  vec3 hBb = normalize(bDir + v);
  lit += (diffSky + f0 * ggx(max(dot(n, hBb), 0.0), nlBb, nv, max(a, 0.1)))
       * nlBb * (135.0 / bDist2) * mix(u.colA.rgb, u.colC.rgb, 0.35) * (0.7 + 1.1 * energy + 1.2 * kick);

  // 4. True mipmapped planar wet-asphalt reflection on road & wet sidewalks!
  if (uMirror < 0.5 && u.lens.w > 0.5 && (M(${MAT.road}) || M(${MAT.sidewalk}))) {
    vec2 screenUv = gl_FragCoord.xy * u.rres.zw;
    // Perturb reflection sample using surface normal tilt (puddle ripples + asphalt slope)
    vec2 nOff = vec2(dot(n, u.camR.xyz), -dot(n, u.camU.xyz) + dot(vec3(0.0, 1.0, 0.0), u.camU.xyz))
              * vec2(0.45 / u.res.z, 0.72) * u.cam.w;
    float lod = clamp(rough * 8.5, 0.0, 5.5);
    vec3 mRefl = textureLod(reflT, clamp(screenUv + nOff, 0.002, 0.998), lod).rgb;
    float fres = 0.04 + 0.96 * p5(1.0 - nv);
    float reflBoost = M(${MAT.road}) ? 1.35 : 0.72;
    lit += mRefl * fres * (1.0 - rough * 0.85) * reflBoost * canyonAO;
  }

  // 5. Iconic Descending Cyan Lidar Scan Sheet + Kick Shockwave Rings!
  if (wp.y > 0.15) {
    float dScan = abs(wp.y - scanY);
    float scanCore = smoothstep(0.42 + px * 0.6, 0.0, dScan);
    float scanWash = exp(-dScan * 0.24);
    // Corner/edge emphasis so lidar highlights chamfered silhouettes and horizontal cornices
    float edgeHighlight = 0.55 + 0.65 * pow(1.0 - nv, 2.0);
    emit += mix(u.colA.rgb, vec3(0.85, 0.98, 1.0), 0.65) * scanCore * 3.8 * scanInt * (1.0 + 1.4 * kick);
    emit += u.colA.rgb * scanWash * 0.42 * edgeHighlight * scanInt * (0.75 + 0.9 * kick);

    // Kick-triggered structural power-grid shockwave climbing up skyscraper heights (crisp beat punch!)
    if (kick > 0.015) {
      float dShock = abs(wp.y - shockY);
      float sRing = exp(-dShock * 0.16) * kick;
      float sCore = smoothstep(0.95, 0.0, dShock) * kick;
      vec3 shockCol = mix(u.colA.rgb, vec3(1.0), 0.45);
      emit += shockCol * (sRing * 0.85 + sCore * 2.8) * edgeHighlight;
    }
  }

  // Drop surge illuminates the entire canyon silhouette briefly
  vec3 color = lit + emit + mix(u.colA.rgb, vec3(1.0), 0.5) * u.audio2.w * 0.25 * (1.0 - nv);

  // --- Exponential height-aware atmospheric fog (clear near canyon for velvet blacks, misty far skyline) ---
  float fogDist = max(dist - 14.0, 0.0);
  float fogDens = 0.0046 * u.skyTop.w;
  float hFog = exp(-max(wp.y, 0.0) * 0.018);
  float fogAmt = 1.0 - exp(-fogDist * fogDens * (0.42 + 0.72 * hFog));
  vec3 fogCol = mix(u.skyBot.rgb * 0.92, mix(u.colA.rgb, u.colB.rgb, 0.35) * 0.08, 0.28 * hFog);
  fogCol += mix(u.colB.rgb, u.colA.rgb, 0.45) * 0.045 * u.audio1.y * hFog;
  color = mix(color, fogCol, sat(fogAmt));

  fragColor = vec4(min(color, vec3(80.0)), clamp(vViewZ, NEAR, FAR));
}
`;

// Composite scene + closed-form analytical volumetric searchlights, street mist & full-res Lidar laser sheet!
// (Zero raymarching speckle, razor-sharp full-res lidar grid, faster on integrated GPUs)
const COMP_FS =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D sceneT;
uniform sampler2D noiseT;

void main() {
  vec4 s = textureLod(sceneT, vUv, 0.0);
  vec2 q = plane(vUv);
  vec3 ro = u.cam.xyz;
  vec3 ray = viewRay(q);
  float rayLen = length(ray);
  vec3 rd = ray / rayLen;
  float sceneZ = max(s.a, NEAR);
  float maxT = min(sceneZ * rayLen, 210.0);

  vec3 vol = vec3(0.0);
  float bass = u.audio1.y + u.audio1.x * 0.6;
  float kick = u.audio0.y;
  float snare = u.audio0.z;
  float hazeGain = u.skyTop.w;

  // 1. Four silky-smooth closed-form analytical volumetric searchlight cones (zero speckle!)
  for (int b = 0; b < 4; b++) {
    vec3 bp = u.beamPos[b].xyz;
    float bpwr = u.beamPos[b].w;
    if (bpwr <= 0.001) continue;
    vec3 bd = u.beamDir[b].xyz;
    vec3 w0 = ro - bp;
    float rb = dot(rd, bd);
    float d = dot(rd, w0);
    float e = dot(bd, w0);
    float denom = max(1.0 - rb * rb, 1e-4);
    float tC = clamp((rb * e - d) / denom, 0.0, maxT);
    vec3 pRay = ro + rd * tC;
    float sC = dot(pRay - bp, bd);
    if (sC > 0.2 && sC < 175.0) {
      float perp = length(pRay - (bp + bd * sC));
      float rad = 0.65 + sC * 0.068;
      float core = exp(-(perp * perp) / (rad * rad * 0.36));
      float halo = exp(-(perp * perp) / (rad * rad * 1.45)) * 0.32;
      float occFade = smoothstep(tC - 5.0, tC + 3.0, maxT);
      float alongFade = smoothstep(0.2, 6.0, sC) / (1.0 + sC * 0.015);
      float mist = 0.78 + 0.38 * texture(noiseT, pRay.xz * 0.011 + vec2(0.0, u.phase0.x * 0.02)).r;
      vec3 bCol = (b % 2 == 0) ? mix(u.colA.rgb, vec3(0.88, 0.96, 1.0), 0.38)
                               : mix(u.colB.rgb, u.colA.rgb, 0.58);
      vol += bCol * (core + halo) * occFade * alongFade * mist * bpwr * 0.14 * hazeGain;
    }
  }

  // 2. Smooth analytical low-altitude street-level bass mist (illuminated from below by boulevard traffic & lamps)
  float tMist = min(maxT, 125.0);
  if (tMist > 14.0) {
    vec3 pMid = ro + rd * (tMist * 0.55);
    float lowMask = exp(-max(pMid.y, 0.0) * 0.16) * smoothstep(26.0, 9.0, abs(pMid.x)) * smoothstep(14.0, 52.0, tMist);
    float mTex = texture(noiseT, pMid.xz * 0.016 + vec2(u.phase0.x * 0.012, -u.phase0.x * 0.018)).g;
    vec3 mCol = mix(u.colB.rgb, u.colA.rgb, 0.42);
    vol += mCol * lowMask * (0.45 + 0.55 * mTex) * (0.045 + 0.13 * bass + 0.07 * kick) * hazeGain;
  }

  // 3. Razor-sharp full-res analytical horizontal Lidar Scan Sheet (depth-tested against scene!)
  float scanY = u.camU.w;
  float scanInt = u.camF.w;
  if (scanInt > 0.01 && abs(rd.y) > 0.002) {
    float tPlane = (scanY - ro.y) / rd.y;
    if (tPlane > 1.2 && tPlane < maxT) {
      vec3 hit = ro + rd * tPlane;
      if (abs(hit.x) < 56.0 && hit.z > -168.0 && hit.z < 95.0) {
        float gridFreq = 0.22;
        vec2 g = abs(fract(hit.xz * gridFreq) - 0.5);
        float pxWorld = tPlane / u.rres.y;
        float lineW = clamp(0.011 + pxWorld * 0.075, 0.011, 0.14);
        float gx = smoothstep(0.5 - lineW, 0.5, g.x);
        float gz = smoothstep(0.5 - lineW, 0.5, g.y);
        float gridLine = max(gx, gz);
        float node = gx * gz;
        float canyonMask = smoothstep(56.0, 18.0, abs(hit.x));
        float distFade = exp(-tPlane * 0.009) * smoothstep(1.2, 8.0, tPlane);
        float graz = smoothstep(0.015, 0.18, abs(rd.y));
        float sheet = (0.022 + gridLine * (0.68 + 1.15 * kick) + node * 0.65) * canyonMask * distFade * graz * scanInt;
        vec3 scanCol = mix(u.colA.rgb, vec3(0.88, 0.99, 1.0), clamp(gridLine * 0.35 + node * 0.45 + kick * 0.35 + snare * 0.2, 0.0, 1.0));
        vol += scanCol * sheet * 1.45;
      }
    }
  }

  float coc = min(u.lens.y * abs(1.0 - u.lens.x / sceneZ), 0.020);
  fragColor = vec4(s.rgb + min(vol, vec3(16.0)), coc);
}
`;

// Half-res 16-tap smooth Vogel-disc bokeh DOF for close-up shots (`facade`, `puddle`, `skyway`)
const DOF_FS =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D srcT;
void main() {
  vec4 m = textureLod(srcT, vUv, 0.0);
  float own = m.a;
  float r = max(own, 0.004);
  float a = ign(gl_FragCoord.xy) * 6.2832;
  vec3 c = m.rgb;
  float w = 1.0;
  for (int i = 0; i < 16; i++) {
    float frac = (float(i) + 0.5) / 16.0;
    float s = sqrt(frac) * r;
    vec2 duv = vec2(cos(a) / u.res.z, sin(a)) * s * 0.42;
    vec4 t = textureLod(srcT, clamp(vUv + duv, 0.002, 0.998), 0.0);
    a += 2.39996;
    float k = smoothstep(s - 0.005, s + 0.004, t.a) * (1.0 - 0.35 * frac);
    c += t.rgb * k;
    w += k;
  }
  fragColor = vec4(c / w, smoothstep(0.002, 0.007, own));
}
`;

// Full-res additive Gaussian 3D line segments (traffic streaks, train windows, rain, strobes)
const SEG_VS =
  COMMON +
  /* glsl */ `
layout(location = 0) in vec4 s0; // a.xyz, width (metres)
layout(location = 1) in vec4 s1; // b.xyz, energy
layout(location = 2) in vec4 s2; // r, g, b, depthTest
layout(location = 3) in vec4 s3; // fadeTail, mirrorOnly, 0, 0
uniform float uMirror;
out vec2 lc;
out float segLen;
out vec3 vCol;
out vec2 vDepth; // viewZ, depthTest
out float vTail;

const vec2 CS[6] = vec2[6](
  vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(0.0, -1.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);

void main() {
  vec3 pa = s0.xyz;
  vec3 pb = s1.xyz;
  if (uMirror > 0.5) {
    if (pa.y < 0.0 && pb.y < 0.0) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
    pa.y = -pa.y;
    pb.y = -pb.y;
  }
  vec3 ra = pa - u.cam.xyz;
  vec3 rb = pb - u.cam.xyz;
  float za = dot(ra, u.camF.xyz);
  float zb = dot(rb, u.camF.xyz);
  if (za <= NEAR && zb <= NEAR) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  // Clip segment against near plane
  if (za < NEAR) {
    float t = (NEAR - za) / max(zb - za, 1e-4);
    ra = mix(ra, rb, t);
    za = NEAR;
  } else if (zb < NEAR) {
    float t = (NEAR - zb) / max(za - zb, 1e-4);
    rb = mix(rb, ra, t);
    zb = NEAR;
  }
  vec2 a = vec2(dot(ra, u.camR.xyz), dot(ra, u.camU.xyz)) * (u.cam.w / za);
  vec2 b = vec2(dot(rb, u.camR.xyz), dot(rb, u.camU.xyz)) * (u.cam.w / zb);
  vec2 d = b - a;
  float L = length(d);
  vec2 dir = L > 1e-5 ? d / L : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float zMid = 0.5 * (za + zb);
  float px = 2.0 / u.res.y;
  float sig = max(s0.w * u.cam.w / max(zMid, 0.5), px * 0.36);
  float r = sig * 2.6;
  vec2 c = CS[gl_VertexID];
  float along = mix(-r, L + r, c.x);
  float across = c.y * r;
  vec2 p = a + dir * along + nrm * across;
  gl_Position = vec4(p.x / u.res.z, p.y * FLIP_Y, 0.0, 1.0);
  lc = vec2(along, across) / sig;
  segLen = L / sig;
  vCol = s2.rgb * s1.w;
  vDepth = vec2(mix(za, zb, c.x), s2.w);
  vTail = s3.x;
}
`;

const SEG_FS =
  /* glsl */ `
#define NEAR ${NEAR}
#define FAR ${FAR.toFixed(1)}
in vec2 lc;
in float segLen;
in vec3 vCol;
in vec2 vDepth;
in float vTail;
out vec4 fragColor;
uniform sampler2D depthT;
uniform vec2 uInvTarget;

void main() {
  float t = clamp(lc.x / max(segLen, 1e-3), 0.0, 1.0);
  float dx = lc.x - clamp(lc.x, 0.0, segLen);
  float I = exp(-0.5 * (dx * dx + lc.y * lc.y));
  // Optional tapered tail (traffic streaks & falling rain)
  I *= mix(1.0, 0.15 + 0.85 * t, vTail);
  if (vDepth.y > 0.5) {
    float d = textureLod(depthT, gl_FragCoord.xy * uInvTarget, 0.0).r;
    float z = 2.0 * NEAR * FAR / (FAR + NEAR - (d * 2.0 - 1.0) * (FAR - NEAR));
    I *= smoothstep(-0.45, -0.05, z - vDepth.x);
  }
  if (I < 0.002) discard;
  fragColor = vec4(vCol * I, 1.0);
}
`;

// Bloom extract, pyramid down/up, 1D horizontal anamorphic streak flare, and final film pass
const EXTRACT_FS =
  FS_IO +
  /* glsl */ `
uniform sampler2D compT;
uniform sampler2D fgT;
void main() {
  vec3 c = textureLod(compT, vUv, 0.0).rgb + textureLod(fgT, vUv, 0.0).rgb;
  float l = max(c.r, max(c.g, c.b));
  float knee = smoothstep(0.65, 1.8, l);
  fragColor = vec4(min(c * knee, vec3(24.0)), 1.0);
}
`;

const DOWN_FS =
  FS_IO +
  /* glsl */ `
uniform sampler2D src;
void main() {
  vec2 px = 1.0 / vec2(textureSize(src, 0));
  vec3 c = textureLod(src, vUv, 0.0).rgb * 4.0;
  c += textureLod(src, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(src, vUv + px * vec2(1.0, -1.0), 0.0).rgb;
  c += textureLod(src, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(src, vUv + px, 0.0).rgb;
  fragColor = vec4(c * 0.125, 1.0);
}
`;

const UP_FS =
  FS_IO +
  /* glsl */ `
uniform sampler2D lower;
uniform sampler2D same;
void main() {
  vec2 px = 0.5 / vec2(textureSize(lower, 0));
  vec3 c = textureLod(lower, vUv + px * vec2(-2.0, 0.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(2.0, 0.0), 0.0).rgb
         + textureLod(lower, vUv + px * vec2(0.0, -2.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(0.0, 2.0), 0.0).rgb;
  c += 2.0 * (textureLod(lower, vUv + px * vec2(-1.0, -1.0), 0.0).rgb + textureLod(lower, vUv + px * vec2(1.0, -1.0), 0.0).rgb
            + textureLod(lower, vUv + px * vec2(-1.0, 1.0), 0.0).rgb + textureLod(lower, vUv + px, 0.0).rgb);
  fragColor = vec4(textureLod(same, vUv, 0.0).rgb + c * (0.85 / 12.0), 1.0);
}
`;

const FLARE_FS =
  FS_IO +
  /* glsl */ `
uniform sampler2D src;
uniform float uStep;
void main() {
  float px = uStep / float(textureSize(src, 0).x);
  vec3 c = vec3(0.0);
  float ws = 0.0;
  for (int i = -7; i <= 7; i++) {
    float w = exp(-0.10 * float(i * i));
    vec3 s = textureLod(src, clamp(vUv + vec2(float(i) * px, 0.0), 0.001, 0.999), 0.0).rgb;
    c += (uStep < 2.0 ? max(s - 1.35, 0.0) : s) * w;
    ws += w;
  }
  fragColor = vec4(c / ws, 1.0);
}
`;

const FINAL_FS =
  FS_IO +
  COMMON +
  /* glsl */ `
uniform sampler2D compT;
uniform sampler2D dofT;
uniform sampler2D fgT;
uniform sampler2D bloomT;
uniform sampler2D flareT;

vec3 film(vec3 x) {
  x = max(x - 0.002, 0.0);
  return (x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06);
}

void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q * vec2(min(u.res.z, 1.8), 1.0), q * vec2(min(u.res.z, 1.8), 1.0));
  // Subtle lateral chromatic aberration at lens perimeter
  vec2 ca = q * r2 * 0.0022;
  vec3 c = textureLod(compT, vUv, 0.0).rgb;
  if (r2 > 0.08) {
    c.r = textureLod(compT, clamp(vUv + ca, 0.001, 0.999), 0.0).r;
    c.b = textureLod(compT, clamp(vUv - ca, 0.001, 0.999), 0.0).b;
  }
  if (u.lens.y > 0.001) {
    vec4 s = textureLod(dofT, vUv, 0.0);
    c = mix(c, s.rgb, s.a);
  }
  c += textureLod(fgT, vUv, 0.0).rgb;
  c += textureLod(bloomT, vUv, 0.0).rgb * u.colB.w;
  c += textureLod(flareT, vUv, 0.0).rgb * mix(u.colA.rgb, vec3(0.85, 0.92, 1.0), 0.35) * u.colC.w;

  // Exposure + natural lens vignette
  c *= u.colA.w * (1.0 - 0.44 * smoothstep(0.14, 1.05, r2));
  // Crisp brief white-cyan flash on drops
  c += mix(u.colA.rgb, vec3(1.0), 0.65) * u.audio2.w * 0.12;
  c = film(c);

  // Subtle dynamic 35mm film grain (prevents dark banding in twilight sky/fog)
  vec2 g = vUv * u.res.xy + fract(u.camR.w * vec2(7.13, 11.7)) * 613.0;
  float n = fract(fract(dot(g, vec2(0.7548777, 0.5698403))) * fract(dot(g, vec2(0.3819660, 0.2360680))) * 913.7) - 0.5;
  float y = dot(c, vec3(0.3, 0.6, 0.1));
  c += n * 0.038 * (0.45 + 1.5 * y * (1.0 - y));

  fragColor = vec4(max(c, 0.0) * u.lens.z, 1.0);
}
`;

const COPY_FS =
  FS_IO +
  /* glsl */ `
uniform sampler2D src;
void main() {
  fragColor = vec4(textureLod(src, vUv, 0.0).rgb, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Scene target helper (RGBA16F color + DEPTH24 texture)

interface SceneTarget {
  fbo: WebGLFramebuffer;
  color: WebGLTexture;
  depth: WebGLTexture;
  w: number;
  h: number;
}

function createSceneTarget(gl: WebGL2RenderingContext, w: number, h: number): SceneTarget {
  w = Math.max(2, w);
  h = Math.max(2, h);
  gl.activeTexture(gl.TEXTURE0);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

  const color = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, color);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
  setSampling(gl, 'linear');
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);

  const depth = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, w, h);
  setSampling(gl, 'nearest');
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, color, depth, w, h };
}

function createMipTarget(gl: WebGL2RenderingContext, w: number, h: number): Target {
  w = Math.max(2, w);
  h = Math.max(2, h);
  gl.activeTexture(gl.TEXTURE0);
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  const levels = 1 + Math.floor(Math.log2(Math.max(w, h)));
  gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA16F, w, h);
  setSampling(gl, 'trilinear');
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, w, h };
}

function deleteSceneTarget(gl: WebGL2RenderingContext, t: SceneTarget) {
  gl.deleteFramebuffer(t.fbo);
  gl.deleteTexture(t.color);
  gl.deleteTexture(t.depth);
}

// ---------------------------------------------------------------------------------------------
// Visualizer Factory

const SPECS = {
  sky: { fs: SKY_FS },
  city: { vs: CITY_VS, fs: CITY_FS },
  copy: { fs: COPY_FS, textures: ['src'] },
  comp: { fs: COMP_FS, textures: ['sceneT'] },
  dof: { fs: DOF_FS, textures: ['srcT'] },
  seg: { vs: SEG_VS, fs: SEG_FS },
  extract: { fs: EXTRACT_FS, textures: ['compT', 'fgT'] },
  down: { fs: DOWN_FS, textures: ['src'] },
  up: { fs: UP_FS, textures: ['lower', 'same'] },
  flare: { fs: FLARE_FS, textures: ['src'] },
  final: { fs: FINAL_FS, screen: true, textures: ['compT', 'dofT', 'fgT', 'bloomT', 'flareT'] },
} as const satisfies Record<string, ProgramSpec>;

const CyberCity: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'cybercity', SPECS, UNIFORM_FLOATS);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;

  // --- URL parameters ---
  const qp = new URLSearchParams(location.search);
  const shotParam = qp.get('shot')?.toLowerCase() ?? '';
  const lookParam = qp.get('look')?.toLowerCase() ?? '';
  const views = createCamera(SHOTS, shotParam, () => SHOTS[shotIdx].name, i => {
    beatsInShot = shotTime = 0;
    pendingShot = -1;
    cutFade = 0;
    if (i >= 0 && i !== shotIdx) enterShot(i);
  });
  const lockedLook = LOOKS.findIndex(l => l.name === lookParam);
  const scanParam = qp.get('scan');
  const lockedScan = scanParam !== null && scanParam !== '' && Number.isFinite(Number(scanParam))
    ? clamp(Number(scanParam), 0, 1)
    : -1;
  const rainParam = qp.get('rain');
  const rainMult = rainParam !== null && rainParam !== '' && Number.isFinite(Number(rainParam))
    ? clamp(Number(rainParam), 0, 2)
    : 1.0;

  // --- Build city mesh & upload VAO ---
  const city = buildCity();
  const posBuf = gl.createBuffer()!;
  const nrmBuf = gl.createBuffer()!;
  const uvBuf = gl.createBuffer()!;
  const idxBuf = gl.createBuffer()!;
  const cityVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, city.pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf);
    gl.bufferData(gl.ARRAY_BUFFER, city.nrm, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, city.uv, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, city.idx, gl.STATIC_DRAW);
  });

  // --- Dynamic instanced foreground segment buffer ---
  const emptyVao = passes.vertexArray(() => {});
  const segData = new Float32Array(MAX_SEGS * SEG_FLOATS);
  const segBuf = gl.createBuffer()!;
  const segVao = passes.vertexArray(() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
    gl.bufferData(gl.ARRAY_BUFFER, segData.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, SEG_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
  });

  // --- Static textures: Signage atlas, tiling noise, and dynamic audio data texture ---
  const atlasCanvas = buildSignAtlas();
  const atlasT = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0 + ATLAS_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, atlasT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.generateMipmap(gl.TEXTURE_2D);

  const noiseT = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0 + NOISE_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, noiseT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, noisePixels(256));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.generateMipmap(gl.TEXTURE_2D);

  const audioPixels = new Uint8Array(256 * 2 * 4);
  const audioT = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0 + AUDIO_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, audioT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, audioPixels);
  setSampling(gl, 'linear');
  gl.activeTexture(gl.TEXTURE0);

  // Bind fixed texture units once on every program that uses them
  const bindUnit = (p: Program, name: string, unit: number) => {
    passes.use(p);
    const l = p.loc(name);
    if (l) gl.uniform1i(l, unit);
  };
  bindUnit(prog.sky, 'noiseT', NOISE_UNIT);
  bindUnit(prog.city, 'atlasT', ATLAS_UNIT);
  bindUnit(prog.city, 'noiseT', NOISE_UNIT);
  bindUnit(prog.city, 'audioT', AUDIO_UNIT);
  bindUnit(prog.city, 'reflT', REFL_UNIT);
  bindUnit(prog.comp, 'noiseT', NOISE_UNIT);
  bindUnit(prog.seg, 'depthT', DEPTH_UNIT);

  // --- Render targets & adaptive quality ---
  let W = 2, H = 2, aspect = 1, rw = 2, rh = 2;
  let lastCssW = 2, lastCssH = 2, lastDpr = 1;
  let quality = 0;
  let slowAccum = 0, slowCount = 0;

  let sceneBuf: SceneTarget | null = null;
  let reflBuf: SceneTarget | null = null;
  let reflT: Target | null = null;
  let compT: Target | null = null;
  let dofT: Target | null = null;
  let fgT: Target | null = null;
  let downs: Target[] = [];
  let ups: Target[] = [];
  let flares: Target[] = [];

  function freeTargets() {
    if (sceneBuf) { deleteSceneTarget(gl, sceneBuf); sceneBuf = null; }
    if (reflBuf) { deleteSceneTarget(gl, reflBuf); reflBuf = null; }
    for (const t of [reflT, compT, dofT, fgT, ...downs, ...ups, ...flares]) {
      if (t) deleteTarget(gl, t);
    }
    reflT = compT = dofT = fgT = null;
    downs = [];
    ups = [];
    flares = [];
  }

  function buildTargets(cssW: number, cssH: number, dpr: number) {
    lastCssW = cssW;
    lastCssH = cssH;
    lastDpr = dpr;
    freeTargets();

    const [cScale, rScale] = QUALITY[quality];
    const cap = Math.min(1, Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, cssW * cssH * dpr * dpr)));
    const eff = dpr * cap * cScale;
    W = Math.max(2, Math.round(cssW * eff));
    H = Math.max(2, Math.round(cssH * eff));
    canvas.width = W;
    canvas.height = H;
    aspect = W / H;

    rw = Math.max(2, Math.round(W * rScale));
    rh = Math.max(2, Math.round(H * rScale));

    const mW = Math.max(2, Math.round(rw * 0.5));
    const mH = Math.max(2, Math.round(rh * 0.5));
    sceneBuf = createSceneTarget(gl, rw, rh);
    reflBuf = createSceneTarget(gl, mW, mH);
    reflT = createMipTarget(gl, mW, mH);
    compT = createTarget(gl, rw, rh, 'rgba16f');
    dofT = createTarget(gl, mW, mH, 'rgba16f');
    fgT = createTarget(gl, W, H, 'rgba16f');

    let bw = Math.max(2, Math.round(W * 0.5));
    let bh = Math.max(2, Math.round(H * 0.5));
    for (let i = 0; i < 5; i++) {
      downs.push(createTarget(gl, bw, bh, 'rgba16f'));
      if (i < 4) ups.push(createTarget(gl, bw, bh, 'rgba16f'));
      bw = Math.max(2, Math.ceil(bw * 0.5));
      bh = Math.max(2, Math.ceil(bh * 0.5));
    }
    flares = [
      createTarget(gl, downs[2].w, downs[2].h, 'rgba16f'),
      createTarget(gl, downs[2].w, downs[2].h, 'rgba16f'),
    ];
  }

  // --- Traffic vehicles, elevated train, and rain particle seeds ---
  interface Car {
    laneX: number;
    z: number;
    speed: number;
    dir: number; // +1 approaching (+Z), -1 receding (-Z)
    len: number;
  }
  const cars: Car[] = [];
  {
    const rng = mulberry32(9901);
    const lanes: [number, number][] = [
      [-12.2, 1], [-8.0, 1], [-3.2, 1],
      [3.2, -1], [8.0, -1], [12.2, -1],
    ];
    for (let i = 0; i < 42; i++) {
      const [lx, dir] = lanes[i % lanes.length];
      cars.push({
        laneX: lx + (rng() - 0.5) * 0.6,
        z: lerp(-155, 65, rng()),
        speed: 18 + rng() * 18,
        dir,
        len: 2.2 + rng() * 2.4,
      });
    }
  }

  interface RainDrop {
    rx: number; // offset in camera-relative box
    ry: number;
    rz: number;
    speed: number;
    len: number;
    seed: number;
  }
  const rainDrops: RainDrop[] = [];
  {
    const rng = mulberry32(55123);
    for (let i = 0; i < 220; i++) {
      rainDrops.push({
        rx: (rng() - 0.5) * 44,
        ry: rng() * 32,
        rz: rng() * 42 + 1.5,
        speed: 22 + rng() * 16,
        len: 0.7 + rng() * 0.9,
        seed: rng(),
      });
    }
  }

  // --- Audio, camera, look & phase accumulator state ---
  const spec = new Float32Array(32);
  const specLo = new Float32Array(32).fill(0.05);
  const specHi = new Float32Array(32).fill(0.35);
  const waveCur = new Float32Array(256);
  const waveEcho = new Float32Array(256);

  let tick = 0;
  let shotIdx = Math.max(0, views.index);
  let shotDir = 1;
  let shotProgress = 0;
  let shotTime = 0;
  let beatsInShot = 0;
  let pendingShot = -1;
  let cutFade = 0;

  let lookIdx = lockedLook >= 0 ? lockedLook : 0;
  let lookFrom = lookIdx;
  let lookMix = 1;

  let energy = 0.25;
  let subBass = 0, bass = 0, mids = 0, highs = 0;
  let kickPulse = 0;
  let kickDip = 0;
  let snareFlash = 0;
  let hatGlint = 0;
  let shockY = 0;
  let calmMix = 0;

  // Drop detector (fast 0.3s vs slow 6s RMS, armed once, held until strong kick)
  let eFast = -1, eSlow = -1, eWarm = 0;
  let dropArmed = true;
  let dropDue = false;
  let dropDueTimer = 0;
  let sinceDrop = 20;
  let dropFlash = 0;
  let brownout = 0;

  // Phase accumulators (audio modulates rate, NEVER elapsed time * audio!)
  let scanPhase = 0.32;
  let scrollPhase = 0;
  let trafficPhase = 0;
  let rainPhase = 0;
  let trainPhase = 0.25;
  let glitchSeed = 0;
  let searchPhase = 0;
  let searchWhip = 0;
  let searchMode = 0;
  let barCount = 0;
  let camShake = 0;
  let segCount = 0;

  function pickNextShot(calmOnly: boolean): number {
    const candidates = SHOTS.map((s, i) => ({ s, i })).filter(
      x => x.i !== shotIdx && (!calmOnly || x.s.calmOk),
    );
    const pick = candidates[Math.floor(Math.random() * candidates.length)] ?? { i: 0 };
    return pick.i;
  }

  function enterShot(next: number) {
    shotIdx = next;
    shotDir = Math.random() < 0.5 ? 1 : -1;
    shotProgress = 0;
    shotTime = 0;
    beatsInShot = 0;
  }

  function triggerDrop() {
    sinceDrop = 0;
    dropDue = false;
    dropFlash = 1.0;
    brownout = 0.14; // brief 140 ms grid dip before ignition
    camShake = 1.3;
    scanPhase = 0.08; // twin lidar slam from top of canyon!
    searchMode = (searchMode + 1) % 3;
    if (lockedLook < 0) {
      lookFrom = lookIdx;
      lookIdx = (lookIdx + 1) % LOOKS.length;
      lookMix = 0;
    }
    if (!views.held) {
      enterShot(shotIdx === 0 ? 6 : 0); // punch into `canyon` or `vertigo`
    }
  }

  function pushSeg(a: V3, b: V3, width: number, energyVal: number, col: V3, depthTest: boolean, tail = 0) {
    if (segCount >= MAX_SEGS) return;
    const o = segCount * SEG_FLOATS;
    segData[o + 0] = a[0]; segData[o + 1] = a[1]; segData[o + 2] = a[2]; segData[o + 3] = width;
    segData[o + 4] = b[0]; segData[o + 5] = b[1]; segData[o + 6] = b[2]; segData[o + 7] = energyVal;
    segData[o + 8] = col[0]; segData[o + 9] = col[1]; segData[o + 10] = col[2]; segData[o + 11] = depthTest ? 1 : 0;
    segData[o + 12] = tail; segData[o + 13] = 0; segData[o + 14] = 0; segData[o + 15] = 0;
    segCount++;
  }

  function readAudio(audio: AudioFrame, sens: number, speed: number, dt: number) {
    const tau = (s: number) => Math.exp(-dt / s);
    const silent = audio.silent;
    const rawRms = silent ? 0 : audio.level.rms;

    const targetEnergy = clamp(rawRms * sens * 2.4);
    energy += (targetEnergy - energy) * (1 - tau(0.28));

    const bSub = silent ? 0 : clamp(audio.bands.sub * sens);
    const bBass = silent ? 0 : clamp(audio.bands.bass * sens);
    const bMid = silent ? 0 : clamp((audio.bands.lowMid * 0.45 + audio.bands.mid * 0.55) * sens);
    const bHi = silent ? 0 : clamp((audio.bands.highMid * 0.5 + audio.bands.treble * 0.5) * sens);
    subBass += (bSub - subBass) * (1 - tau(0.11));
    bass += (bBass - bass) * (1 - tau(0.10));
    mids += (bMid - mids) * (1 - tau(0.14));
    highs += (bHi - highs) * (1 - tau(0.10));

    const isCalm = silent || audio.beat.confidence < 0.3 || energy < 0.14;
    calmMix += ((isCalm ? 1 : 0) - calmMix) * (1 - tau(0.9));

    // 32 log-spaced smoothed spectrum bars
    const fft = audio.spectrum({ fftSize: 2048, smoothing: 0.72 });
    const fall = 1 - tau(0.14);
    const up = 1 - tau(1.4);
    const down = 1 - tau(2.4);
    for (let i = 0; i < 32; i++) {
      const a = Math.floor(2 * Math.pow(240, i / 32));
      const b = Math.max(a + 1, Math.floor(2 * Math.pow(240, (i + 1) / 32)));
      const x = silent ? 0 : avg(fft, a, b) / 255;
      specLo[i] = x < specLo[i] ? x : specLo[i] + (x - specLo[i]) * up;
      specHi[i] = x > specHi[i] ? x : specHi[i] + (x - specHi[i]) * down;
      const normV = clamp(((x - specLo[i]) / Math.max(0.14, specHi[i] - specLo[i])) * Math.min(1, x * 2.5) * sens);
      spec[i] = normV > spec[i] ? normV : spec[i] + (normV - spec[i]) * fall;
    }

    // Rising-zero-aligned live waveform for curved panoramic LED billboards
    const wf = audio.waveformFloat({ fftSize: 2048 });
    let zCross = 1;
    while (zCross < 900 && !(wf[zCross - 1] < 0 && wf[zCross] >= 0)) zCross++;
    const echoMix = 1 - tau(0.12);
    for (let i = 0; i < 256; i++) {
      const sIdx = zCross + i * 3;
      const sample = silent ? 0 : clamp((wf[sIdx] ?? 0) * sens * 1.45, -1, 1);
      waveCur[i] = sample;
      waveEcho[i] += (sample - waveEcho[i]) * echoMix;
    }

    // Pack audio texture (256x2 RGBA8): row 0 = smooth interpolated spectrum, row 1 = waveform
    for (let i = 0; i < 256; i++) {
      const f = (i / 255) * 31;
      const i0 = Math.floor(f);
      const i1 = Math.min(31, i0 + 1);
      const sVal = lerp(spec[i0], spec[i1], f - i0);
      const o0 = i * 4;
      audioPixels[o0] = Math.round(clamp(sVal) * 255);
      audioPixels[o0 + 1] = Math.round(clamp(sVal * sVal) * 255);
      audioPixels[o0 + 2] = Math.round(clamp(energy) * 255);
      audioPixels[o0 + 3] = 255;

      const o1 = (256 + i) * 4;
      audioPixels[o1] = Math.round(clamp(waveCur[i] * 0.5 + 0.5) * 255);
      audioPixels[o1 + 1] = Math.round(clamp(waveEcho[i] * 0.5 + 0.5) * 255);
      audioPixels[o1 + 2] = Math.round(clamp(Math.abs(waveCur[i])) * 255);
      audioPixels[o1 + 3] = 255;
    }
    gl.activeTexture(gl.TEXTURE0 + AUDIO_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, audioT);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 2, gl.RGBA, gl.UNSIGNED_BYTE, audioPixels);
    gl.activeTexture(gl.TEXTURE0);

    // Drop detector
    if (eFast < 0) {
      if (rawRms > 0) { eFast = rawRms; eSlow = rawRms; }
    } else {
      eFast += (rawRms - eFast) * (1 - tau(0.3));
      eSlow += (rawRms - eSlow) * (1 - tau(6.0));
      eWarm += dt;
    }
    sinceDrop += dt;
    const riseRatio = eSlow > 0.01 ? eFast / eSlow : 1;
    if (riseRatio > 1.38 && eWarm > 3.5 && dropArmed && sinceDrop > 10 && !isCalm && energy > 0.28) {
      dropArmed = false;
      dropDue = true;
      dropDueTimer = 2.6;
    }
    if (riseRatio < 1.12) dropArmed = true;
    if (dropDue) {
      dropDueTimer -= dt;
      if (dropDueTimer <= 0) dropDue = false;
    }

    // Beats, kicks, snares, hi-hats
    if (beatHit(audio)) {
      const rawStr = beatStrength(audio);
      const p = clamp(rawStr * sens, 0, 1.25);
      kickPulse = Math.max(kickPulse, p);
      kickDip = Math.max(kickDip, p * 0.9);
      shockY = 2.0; // Launch structural power-grid shockwave up towers from street level!

      if (rawStr >= STRONG_BEAT) {
        beatsInShot++;
        camShake = Math.max(camShake, p * 0.45);
        if (dropDue) {
          triggerDrop();
        }
        const isBarOne = audio.beat.barBeat === 0;
        if (isBarOne) {
          barCount++;
          if (barCount % 4 === 0) searchMode = (searchMode + 1) % 3;
        }
        if (!views.held) {
          const hold = SHOTS[shotIdx].hold;
          if (beatsInShot >= (isBarOne ? hold : hold + 4)) {
            enterShot(pickNextShot(false));
          }
        }
      }
    }

    if (audio.onsets.snare.hit && !silent) {
      const sStr = clamp(audio.onsets.snare.strength * 0.72 * sens, 0, 1.2);
      if (sStr > 0.22) {
        snareFlash = Math.max(snareFlash, sStr);
        glitchSeed += 1.0;
        searchWhip = Math.max(searchWhip, sStr);
      }
    }
    if (audio.onsets.hat.hit && !silent) {
      const hStr = clamp(audio.onsets.hat.strength * 0.85 * sens, 0, 1.2);
      hatGlint = Math.max(hatGlint, hStr);
    }

    // Crisp transient decays (clear before next hardcore beat for strong beat-locking!)
    kickPulse *= tau(0.115);
    kickDip *= tau(0.08);
    snareFlash *= tau(0.11);
    hatGlint *= tau(0.075);
    dropFlash *= tau(0.32);
    camShake *= tau(0.13);
    searchWhip *= tau(0.18);
    if (brownout > 0) brownout = Math.max(0, brownout - dt);

    // Phase accumulators (purely dt-integrated)
    const spd = clamp(speed, 0.1, 3.0);
    shockY += dt * (115.0 + 55.0 * spd);
    scanPhase = (scanPhase + dt * spd * (0.11 + 0.14 * mids + 0.05 * energy)) % 1.0;
    scrollPhase = (scrollPhase + dt * spd * (0.65 + 1.45 * energy)) % 10000;
    trafficPhase = (trafficPhase + dt * spd * (0.75 + 1.35 * bass + 1.2 * kickPulse)) % 10000;
    rainPhase = (rainPhase + dt * spd * (0.9 + 0.4 * energy)) % 10000;
    trainPhase = (trainPhase + dt * spd * (0.048 + 0.032 * energy)) % 1.0;
    searchPhase = (searchPhase + dt * spd * (0.38 + 0.55 * mids + 1.6 * searchWhip)) % TAU;
    lookMix = Math.min(1, lookMix + dt / 1.4);

    // Calm passages: hold calm shots and smoothly dissolve on long stretches
    if (!views.held) {
      if (pendingShot < 0 && isCalm && shotTime > 14 / Math.max(0.35, spd)) {
        pendingShot = pickNextShot(true);
      }
      if (pendingShot >= 0) {
        cutFade += dt / 0.65;
        if (cutFade >= 1) {
          enterShot(pendingShot);
          pendingShot = -1;
        }
      } else {
        cutFade = Math.max(0, cutFade - dt / 0.8);
      }
    }
    if (lockedLook < 0 && isCalm && lookIdx !== 3 && shotTime > 8) {
      lookFrom = lookIdx;
      lookIdx = 3; // drift into serene `dawn` blue-hour look during sustained quiet
      lookMix = 0;
    }
  }

  function buildBaseSegments(
    colA: V3,
    colB: V3,
    colC: V3,
    dt: number,
    speed: number,
  ) {
    segCount = 0;
    const spd = clamp(speed, 0.1, 3.0);

    // 1. Multi-lane expressway traffic light streaks (oncoming headlights + receding taillights)
    const carStep = dt * spd * (0.85 + 1.2 * bass + 1.6 * kickPulse);
    for (const car of cars) {
      car.z += car.dir * car.speed * carStep;
      if (car.z > 75) car.z = -155;
      if (car.z < -158) car.z = 72;

      const trail = car.len * (1.0 + 0.9 * bass + 1.2 * kickPulse);
      const headZ = car.z;
      const tailZ = car.z - car.dir * trail;
      const isHead = car.dir > 0;
      const cCar: V3 = isHead
        ? mix3(colB, [1.0, 0.94, 0.82], 0.55)
        : mix3(colC, [1.0, 0.12, 0.2], 0.45);
      const pw = (isHead ? 2.4 : 2.9) * (1.0 + 0.55 * kickPulse);

      // Pair of headlights or taillights per vehicle (1.35m wheel track)
      for (const side of [-0.66, 0.66]) {
        const x = car.laneX + side;
        pushSeg([x, 0.58, tailZ], [x, 0.58, headZ], 0.105, pw * 1.15, cCar, true, 1.0);
      }
    }

    // 2. Elevated Viaduct Night Train (8-car sleek maglev express gliding across z = -34, y = 12.6m!)
    const trainCenterX = lerp(-46, 84, trainPhase);
    const carCount = 8;
    const carSpacing = 5.6;
    const winCol = mix3(colB, [1.0, 0.92, 0.78], 0.52);
    const trainAlpha = mix3(winCol, [0.45, 0.35, 0.25], calmMix * 0.5);
    for (let c = 0; c < carCount; c++) {
      const cx = trainCenterX - c * carSpacing;
      if (cx < -55 || cx > 55) continue;
      // Row of crisp lit passenger carriage windows on front (+Z) side of train
      for (let w = -2; w <= 2; w++) {
        const wx = cx + w * 0.88;
        pushSeg([wx - 0.26, 12.76, -32.05], [wx + 0.26, 12.76, -32.05], 0.20, 2.8, trainAlpha, true, 0);
      }
      // Subtle cyan transit stripe below windows
      pushSeg([cx - 2.3, 12.22, -32.02], [cx + 2.3, 12.22, -32.02], 0.08, 1.8 + 1.3 * kickPulse, colA, true, 0);
    }
    // Lead locomotive cool cyan/white headlamp + rear crimson tail beacon
    if (trainCenterX > -52 && trainCenterX < 52) {
      pushSeg([trainCenterX + 2.7, 12.5, -32.2], [trainCenterX + 3.4, 12.5, -32.2], 0.28, 4.8, [0.85, 0.96, 1.0], true, 0);
    }
    const rearX = trainCenterX - (carCount - 1) * carSpacing - 2.8;
    if (rearX > -52 && rearX < 52) {
      pushSeg([rearX - 0.4, 12.5, -32.2], [rearX + 0.2, 12.5, -32.2], 0.24, 3.8, colC, true, 0);
    }

    // 3. Rooftop aviation obstruction strobes (alternating red/magenta + snare/hat chatter)
    city.strobes.forEach((p, idx) => {
      const blink = 0.5 + 0.5 * Math.sin(scrollPhase * 2.2 + idx * 1.9);
      const sharp = blink > 0.72 ? 1.0 : 0.22;
      const chatter = idx % 2 === 0 ? snareFlash * 2.6 : hatGlint * 1.8;
      const power = (sharp * 2.6 + chatter) * (1.0 - 0.35 * calmMix);
      pushSeg(p, [p[0], p[1] + 0.25, p[2]], 0.38, power, colC, true, 0);
    });

    // 4. Skybridge hi-hat chase filaments
    if (hatGlint > 0.08 || kickPulse > 0.15) {
      const chaseX = lerp(-20, 20, fractNum(scrollPhase * 1.6));
      for (const [bz, by] of [[-46, 24.85], [-98, 41.35]] as [number, number][]) {
        pushSeg([chaseX - 2.5, by, bz + 2.8], [chaseX + 2.5, by, bz + 2.8], 0.16, 2.2 * hatGlint + 1.4 * kickPulse, colA, true, 1.0);
        pushSeg([-chaseX - 2.5, by, bz + 2.8], [-chaseX + 2.5, by, bz + 2.8], 0.16, 2.2 * hatGlint + 1.4 * kickPulse, colC, true, 1.0);
      }
    }
  }

  function appendRainSegments(camPos: V3, camR: V3, camU: V3, camF: V3, colA: V3) {
    if (rainMult <= 0.01) return;
    const count = Math.min(rainDrops.length, Math.round(rainDrops.length * clamp(rainMult, 0, 1.6)));
    const rainBaseCol = mix3([0.38, 0.56, 0.72], colA, 0.45);
    const rainGlintCol = mix3(colA, [0.92, 0.98, 1.0], 0.65);
    for (let i = 0; i < count; i++) {
      const rd = rainDrops[i];
      const yOff = 14.0 - ((rainPhase * rd.speed + rd.ry) % 28.0);
      const xOff = rd.rx + Math.sin(rd.seed * 19.0) * 1.5;
      const zOff = rd.rz;
      const p: V3 = [
        camPos[0] + camR[0] * xOff + camU[0] * yOff + camF[0] * zOff,
        camPos[1] + camR[1] * xOff + camU[1] * yOff + camF[1] * zOff,
        camPos[2] + camR[2] * xOff + camU[2] * yOff + camF[2] * zOff,
      ];
      if (p[1] < 0.2) continue;
      const streakLen = rd.len * (1.05 + 0.45 * energy);
      const top: V3 = [p[0] + 0.17 * streakLen, p[1] + streakLen, p[2]];
      const glint = hatGlint * (rd.seed > 0.52 ? 2.6 : 0.4);
      const cRain = glint > 0.2 ? mix3(rainBaseCol, rainGlintCol, clamp(glint * 0.5)) : rainBaseCol;
      const pwr = (0.14 + 0.16 * energy + glint) * rainMult * (1.0 - 0.35 * calmMix);
      pushSeg(top, p, 0.008, pwr, cRain, true, 1.0);
    }
  }

  function fractNum(x: number) { return x - Math.floor(x); }

  function setU(f: Field, vals: ArrayLike<number>, i = 0) {
    U.set(vals, AT[f] + i * 4);
  }

  function drawScenePass(target: SceneTarget, mirrored: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    gl.clearDepth(1.0);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    // 1. Night twilight sky backdrop (no depth write)
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(emptyVao);
    passes.use(prog.sky);
    gl.uniform1f(prog.sky.loc('uMirror'), mirrored ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. City meshes (depth tested, culled; offscreen FLIP_Y=-1 flips frontFace!)
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(mirrored ? gl.CCW : gl.CW);

    passes.use(prog.city);
    gl.uniform1f(prog.city.loc('uMirror'), mirrored ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0 + REFL_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, !mirrored && reflT ? reflT.tex : noiseT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(cityVao);
    gl.drawElements(gl.TRIANGLES, city.idx.length, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(emptyVao);

    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
  }

  function drawSegments(target: Target, depthTex: WebGLTexture, mirrored: boolean, clear: boolean) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    if (clear) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    if (segCount === 0) return;

    passes.use(prog.seg);
    gl.uniform1f(prog.seg.loc('uMirror'), mirrored ? 1 : 0);
    gl.uniform2f(prog.seg.loc('uInvTarget'), 1 / target.w, 1 / target.h);
    gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, depthTex);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.bindVertexArray(segVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, segCount);
    gl.bindVertexArray(emptyVao);
    gl.disable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  return app.instance({
    camera: views,
    resize(w, h, dpr) {
      buildTargets(w, h, dpr);
    },

    frame({ audio, settings, dt, time }) {
      const safeDt = Math.min(dt, 0.05);
      // Adaptive quality ladder for integrated GPUs
      if (time > 1.5 && quality < QUALITY.length - 1) {
        if (dt > 0.026) slowAccum += dt;
        slowCount++;
        if (slowCount >= 45) {
          if (slowAccum / slowCount > 0.022) {
            quality++;
            buildTargets(lastCssW, lastCssH, lastDpr);
          }
          slowAccum = 0;
          slowCount = 0;
        }
      }
      if (!sceneBuf || !reflBuf || !reflT || !compT || !dofT || !fgT) return;

      const sens = clamp(settings.sensitivity, 0.1, 3.0);
      const speed = clamp(settings.speed, 0.1, 3.0);
      const scale = clamp(settings.scale, 0.5, 3.0);
      const hue = settings.hueShift;

      readAudio(audio, sens, speed, safeDt);
      shotTime += safeDt;
      shotProgress = Math.min(1, shotProgress + safeDt * speed * (0.042 + 0.028 * energy));

      // Camera pose + gentle handheld drift + subtle kick jolt
      const s = SHOTS[shotIdx];
      const pose = s.view(shotProgress, shotDir);
      const camPos: V3 = [
        pose.pos[0] + 0.12 * Math.sin(time * 0.41) + camShake * 0.18 * Math.sin(time * 43),
        Math.max(0.75, pose.pos[1] + 0.09 * Math.sin(time * 0.53) + camShake * 0.14 * Math.cos(time * 37)),
        pose.pos[2],
      ];
      const F = norm(sub(pose.look, camPos));
      const R = norm(cross(F, [0, 1, 0]));
      const Up = cross(R, F);

      // Fit portrait screens cleanly + map `scale` to bounded lens framing
      const fitFoc = (aspect * len(sub(pose.look, camPos))) / s.minWidth;
      const baseFoc = Math.min(pose.foc, Math.max(fitFoc, pose.foc * 0.45));
      const foc = clamp(baseFoc * (0.72 + 0.28 * scale) * (1 + 0.022 * kickPulse), 0.55, 3.4);

      // Interpolate Look colors & rotate with hueShift
      const lm = lookMix * lookMix * (3 - 2 * lookMix);
      const l0 = LOOKS[lookFrom];
      const l1 = LOOKS[lookIdx];
      const colA = hueRotate(mix3(l0.colA, l1.colA, lm), hue);
      const colB = hueRotate(mix3(l0.colB, l1.colB, lm), hue);
      const colC = hueRotate(mix3(l0.colC, l1.colC, lm), hue);
      const skyTop = hueRotate(mix3(l0.skyTop, l1.skyTop, lm), hue * 0.35);
      const skyBot = hueRotate(mix3(l0.skyBot, l1.skyBot, lm), hue * 0.35);
      const hazeDens = lerp(l0.haze, l1.haze, lm);
      const exposure = lerp(l0.exposure, l1.exposure, lm) * (brownout > 0 ? 0.32 : 1.0) * (0.94 + 0.20 * energy + 0.14 * kickPulse);

      // Lidar scan plane height (smooth descent from y = 104m down to 0.5m, never dead-black!)
      const sp = lockedScan >= 0 ? lockedScan : scanPhase;
      const scanY = lerp(102.0, 0.6, sp);
      const scanEnv = lockedScan >= 0 ? 1.0 : Math.min(1, sp * 10) * Math.min(1, (1 - sp) * 8);
      const scanInt = (0.75 + 0.55 * energy + 0.65 * kickPulse) * (0.45 + 0.55 * scanEnv) * (1.0 - 0.35 * calmMix);

      // Four sweeping rooftop searchlights (3 formations switching every 4 bars)
      const beamPowerBase = (1.1 + 1.15 * energy + 0.9 * snareFlash + 1.6 * dropFlash) * (1.0 - 0.55 * calmMix);
      for (let b = 0; b < 4; b++) {
        const base = city.searchBases[b] ?? [b % 2 === 0 ? -28 : 28, 72, -30 - b * 22];
        const side = base[0] >= 0 ? 1 : -1;
        let dx: number, dy: number, dz: number;
        if (searchMode === 0) {
          // Criss-cross sweeping canyon X
          const sw = Math.sin(searchPhase + b * 1.45);
          dx = -side * (0.42 + 0.25 * sw);
          dy = 0.78 + 0.14 * Math.cos(searchPhase * 0.8 + b);
          dz = -0.25 + 0.35 * Math.cos(searchPhase + b * 1.1);
        } else if (searchMode === 1) {
          // Tall cathedral skyline pillars gently breathing
          dx = -side * 0.12 + 0.18 * Math.sin(searchPhase * 0.7 + b * 1.7);
          dy = 0.94;
          dz = -0.16 + 0.18 * Math.cos(searchPhase * 0.6 + b);
        } else {
          // Converging apex over the central horizon citadel
          const target: V3 = [Math.sin(searchPhase) * 14, 138 + Math.cos(searchPhase * 1.3) * 16, -110];
          const d = norm(sub(target, base));
          dx = d[0]; dy = d[1]; dz = d[2];
        }
        const dir = norm([dx, dy, dz]);
        setU('beamPos', [base[0], base[1], base[2], beamPowerBase], b);
        setU('beamDir', [dir[0], dir[1], dir[2], 0.986], b);
      }

      // Upload uniform buffer
      tick = (tick + 1) % 4096;
      setU('res', [W, H, aspect, tick]);
      setU('rres', [rw, rh, 1 / rw, 1 / rh]);
      setU('cam', [camPos[0], camPos[1], camPos[2], foc]);
      setU('camR', [R[0], R[1], R[2], time % 1000]);
      setU('camU', [Up[0], Up[1], Up[2], scanY]);
      setU('camF', [F[0], F[1], F[2], scanInt]);
      setU('colA', [colA[0], colA[1], colA[2], exposure]);
      setU('colB', [colB[0], colB[1], colB[2], 0.20 + 0.18 * kickPulse + 0.14 * dropFlash]);
      setU('colC', [colC[0], colC[1], colC[2], 0.16 + 0.14 * kickPulse + 0.16 * snareFlash + 0.22 * dropFlash]);
      setU('skyTop', [skyTop[0], skyTop[1], skyTop[2], hazeDens]);
      setU('skyBot', [skyBot[0], skyBot[1], skyBot[2], rainMult]);
      setU('audio0', [energy, kickPulse, snareFlash, hatGlint]);
      setU('audio1', [subBass, bass, mids, highs]);
      setU('audio2', [kickDip, shockY, calmMix, dropFlash]);
      setU('phase0', [scrollPhase, trafficPhase, rainPhase, glitchSeed]);
      setU('lens', [pose.focusDist, s.aperture, 1.0 - clamp(cutFade), s.reflect ? 1.0 : 0.0]);
      setU('spec', spec);
      ubo.upload();

      // Build foreground dynamic segments (traffic + elevated train + strobes, then append rain for main pass)
      buildBaseSegments(colA, colB, colC, safeDt, speed);
      const reflSegCount = segCount;
      appendRainSegments(camPos, R, Up, F, colA);
      gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, segData, 0, segCount * SEG_FLOATS);

      // --- Pass 1: Planar wet-asphalt reflection (skipped on elevated/upward shots) ---
      if (s.reflect) {
        drawScenePass(reflBuf, true);
        passes.draw(reflT, prog.copy, [reflBuf.color]);
        // Mirror traffic, elevated train, and strobes directly into the wet street reflection!
        const fullCount = segCount;
        segCount = reflSegCount;
        drawSegments(reflT, reflBuf.depth, true, false);
        segCount = fullCount;

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.activeTexture(gl.TEXTURE0 + REFL_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, reflT.tex);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.activeTexture(gl.TEXTURE0);
      }

      // --- Pass 2: Main Forward PBR + HDR City Scene ---
      drawScenePass(sceneBuf, false);

      // --- Pass 3: Analytical Volumetric Searchlights, Street Mist & Full-Res Lidar Sheet ---
      passes.draw(compT, prog.comp, [sceneBuf.color]);

      // --- Pass 5: Optional Half-Res Bokeh DOF (close-ups only) ---
      if (s.aperture > 0.001) {
        passes.draw(dofT, prog.dof, [compT.tex]);
      }

      // --- Pass 6: Full-Res Additive Foreground (Traffic, Train, Rain, Strobes) ---
      drawSegments(fgT, sceneBuf.depth, false, true);

      // --- Pass 7: 5-Level Bloom Pyramid + Horizontal Anamorphic Flare ---
      passes.draw(downs[0], prog.extract, [compT.tex, fgT.tex]);
      for (let i = 1; i < downs.length; i++) {
        passes.draw(downs[i], prog.down, [downs[i - 1].tex]);
      }
      for (let i = ups.length - 1; i >= 0; i--) {
        passes.draw(ups[i], prog.up, [(ups[i + 1] ?? downs[i + 1]).tex, downs[i].tex]);
      }
      passes.use(prog.flare);
      gl.uniform1f(prog.flare.loc('uStep'), 1.0);
      passes.draw(flares[0], prog.flare, [downs[2].tex]);
      gl.uniform1f(prog.flare.loc('uStep'), 4.5);
      passes.draw(flares[1], prog.flare, [flares[0].tex]);

      // --- Pass 8: Full-Res Final Film Pass (Hejl curve, CA, vignette, 0.038 grain) ---
      passes.draw(null, prog.final, [compT.tex, dofT.tex, fgT.tex, ups[0].tex, flares[1].tex]);
    },

    dispose() {
      freeTargets();
      gl.deleteBuffer(posBuf);
      gl.deleteBuffer(nrmBuf);
      gl.deleteBuffer(uvBuf);
      gl.deleteBuffer(idxBuf);
      gl.deleteBuffer(segBuf);
      gl.deleteTexture(atlasT);
      gl.deleteTexture(noiseT);
      gl.deleteTexture(audioT);
    },
  });
};

export default CyberCity;

export const options = [
  choice('look', 'Look', LOOKS.map(x => x.name)),
  choice('rain', 'Rain', [['0', 'Dry'], ['0.5', 'Light'], ['1', 'Normal'], ['2', 'Heavy']], { standard: '1' }),
  choice('scan', 'Scan line', [['0', 'Street'], ['0.5', 'Halfway up'], ['1', 'Rooftops']], { help: 'Auto sweeps the scan up the buildings. A height keeps it there.' }),
];
