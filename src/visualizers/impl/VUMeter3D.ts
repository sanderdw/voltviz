/**
 * VU Meter 3D. Two VU meters, left and right, each in a box behind glass with its own lamp.
 *
 * One fullscreen pass follows a ray through the window: the glass, the black cover over the
 * movement, the needle, the printed dial, and the walls of the box, which mirror the dial. The
 * lamp sits low behind the cover, so the paper glows cream at the bottom and orange at the top,
 * and the needle throws a longer, softer shadow up the dial. The front stands on a black gloss
 * table that mirrors it. The print is drawn once, from strokes, so no font is needed.
 *
 * Music: a needle shows the loudness of its own channel, with the ballistics of a real VU meter.
 * The lamps burn steadily. Both hang on one supply, so they dip and turn redder when the needles
 * push up into the red. The red lamp lights on a kick and above 0 VU. A drop only cuts the camera.
 * URL parameters: shot=pair|slant|low|left|right|macro, look=amber|ice|mint|rose.
 */
import { createCinema, createCuts, createLooks, noiseTexture, sceneBlock, setCamera } from '../lib/cinema';
import { hueRotate } from '../lib/film';
import { clamp, mix, Score, smooth } from '../lib/kinetic/score';
import type { V3 } from '../lib/mesh';
import { VuNeedle } from '../lib/vuNeedle';
import { FS_IO, setSampling, startGL } from '../lib/webgl2';
import { choice } from '../lib/options';
import type { VisualizerFactory } from '../runtime/types';

const SCALES = [1, 0.85, 0.72, 0.6, 0.5] as const;

// --- the meter: half the window, the depth of the box, and the scale above the pivot
const HALF_W = 1.36, HALF_H = 0.9, DEPTH = 0.34;
const PIVOT = -1.34, ARC_TOP = 0.09, ARC_R = 2.6;
/** The needle ends just above the marks. */
const REACH = 1.66;
/** Deflection in percent of 0 VU, and the angle of the needle there in degrees. */
const TRAVEL = [[0, -44], [10, -37.5], [31.6, -26.5], [44.7, -17], [56.2, -7.5], [70.8, 2.5], [89.1, 12.5], [100, 17.5], [141.3, 29.5], [177.8, 38], [195, 42]] as const;
/** The light of a lamp at full voltage. */
const LAMP = 0.66;
const STOP = TRAVEL[TRAVEL.length - 1][0];

function angleOf(percent: number): number {
  let i = 1;
  while (i < TRAVEL.length - 1 && percent > TRAVEL[i][0]) i++;
  const [p0, a0] = TRAVEL[i - 1], [p1, a1] = TRAVEL[i];
  return mix(a0, a1, clamp((percent - p0) / (p1 - p0))) * Math.PI / 180;
}

// --- the print ------------------------------------------------------------------------------------

/** Wide, square letters: strokes in a box one high, with the radius of the corners. */
type Stroke = readonly [radius: number, ...points: number[]];
const W = 1.22;
const GLYPHS: Record<string, { w: number; s: readonly Stroke[] }> = {
  0: { w: W, s: [[0.24, W / 2, 0, W, 0, W, 1, 0, 1, 0, 0, W / 2, 0]] },
  1: { w: 0.42, s: [[0, 0, 0.3, 0.4, 0, 0.4, 1]] },
  2: { w: W, s: [[0.2, 0, 0.24, 0, 0, W, 0, W, 0.52, 0, 0.52, 0, 1, W, 1]] },
  3: { w: W, s: [[0.2, 0, 0.22, 0, 0, W, 0, W, 0.48, 0.4, 0.48], [0.2, 0.4, 0.48, W, 0.48, W, 1, 0, 1, 0, 0.78]] },
  5: { w: W, s: [[0.02, W, 0, 0.03, 0, 0.03, 0.42, 0.3, 0.42], [0.22, 0.03, 0.42, W, 0.42, W, 1, 0, 1, 0, 0.8]] },
  7: { w: W, s: [[0.03, 0, 0, W, 0, 0.4, 1]] },
  '-': { w: 0.9, s: [[0, 0, 0.5, 0.9, 0.5]] },
  '+': { w: 1.1, s: [[0, 0, 0.5, 1.1, 0.5], [0, 0.55, -0.05, 0.55, 1.05]] },
  E: { w: 1.1, s: [[0, 1.1, 0, 0, 0, 0, 1, 1.1, 1], [0, 0, 0.5, 0.95, 0.5]] },
  F: { w: 1.1, s: [[0, 1.1, 0, 0, 0, 0, 1], [0, 0, 0.5, 0.95, 0.5]] },
  G: { w: W, s: [[0.22, W, 0.22, W, 0, 0, 0, 0, 1, W, 1, W, 0.54, 0.65, 0.54]] },
  H: { w: W, s: [[0, 0, 0, 0, 1], [0, W, 0, W, 1], [0, 0, 0.5, W, 0.5]] },
  I: { w: 0.1, s: [[0, 0.05, 0, 0.05, 1]] },
  L: { w: 1.05, s: [[0, 0, 0, 0, 1, 1.05, 1]] },
  R: { w: W, s: [[0.2, 0, 1, 0, 0, W, 0, W, 0.56, 0, 0.56], [0, 0.65, 0.56, W, 1]] },
  T: { w: 1.15, s: [[0, 0, 0, 1.15, 0], [0, 0.575, 0, 0.575, 1]] },
  U: { w: 1.3, s: [[0.26, 0, 0, 0, 1, 1.3, 1, 1.3, 0]] },
  V: { w: 1.4, s: [[0, 0, 0, 0.62, 1, 0.78, 1, 1.4, 0]] },
};

const SHEET = 2048, DIAL_H = Math.round(SHEET * HALF_H / HALF_W), LABEL_H = 160;

/** The dial (black ink in red, red ink in green) and, below it, the names of the channels. */
function drawPrint(): HTMLCanvasElement {
  const sheet = document.createElement('canvas');
  sheet.width = SHEET;
  sheet.height = DIAL_H + LABEL_H;
  const g = sheet.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, sheet.width, sheet.height);
  const BLACK = '#f00', RED = '#0f0';

  /** Text with its middle at (x, y); `size` is the height of the letters. */
  function text(str: string, x: number, y: number, size: number, weight: number, gap = 0.36) {
    const width = [...str].reduce((n, ch) => n + GLYPHS[ch].w + gap, -gap);
    g.save();
    g.translate(x, y);
    g.scale(size, size);
    g.translate(-width / 2, -0.5);
    g.lineWidth = weight;
    g.lineCap = 'butt';
    g.lineJoin = 'miter';
    for (const ch of str) {
      for (const [r, ...p] of GLYPHS[ch].s) {
        g.beginPath();
        g.moveTo(p[0], p[1]);
        for (let i = 2; i < p.length - 2; i += 2) g.arcTo(p[i], p[i + 1], p[i + 2], p[i + 3], r);
        g.lineTo(p[p.length - 2], p[p.length - 1]);
        g.stroke();
      }
      g.translate(GLYPHS[ch].w + gap, 0);
    }
    g.restore();
  }

  g.save();
  const k = SHEET / (2 * HALF_W);
  g.translate(SHEET / 2, DIAL_H / 2);
  g.scale(k, k); // the units of the meter from here, y down

  /** Where the needle at this angle passes the scale, which is flatter than its own circle. */
  const cy = ARC_TOP - ARC_R;
  const cross = (a: number) => {
    const s = Math.sin(a), c = Math.cos(a), h = PIVOT - cy, b = h * c;
    const t = -b + Math.sqrt(b * b - h * h + ARC_R * ARC_R);
    return { x: s * t, y: PIVOT + c * t, s, c };
  };
  const scale = (from: number, to: number, ink: string) => {
    const a = cross(from), b = cross(to);
    g.strokeStyle = ink;
    g.lineWidth = 0.038;
    g.beginPath();
    g.arc(0, -cy, ARC_R, Math.atan2(-(a.y - cy), a.x), Math.atan2(-(b.y - cy), b.x));
    g.stroke();
  };
  const zero = angleOf(100);
  scale(angleOf(0), zero - 0.018, BLACK);
  scale(zero - 0.006, angleOf(STOP), RED);

  const marks: [string, number][] = [['20', 10], ['10', 31.6], ['7', 44.7], ['5', 56.2], ['3', 70.8], ['1', 89.1], ['0', 100], ['3', 141.3], ['5', 177.8]];
  for (const [label, percent] of marks) {
    const red = percent >= 100, last = percent > 170, p = cross(angleOf(percent)), long = last ? 0.15 : 0.145;
    g.fillStyle = g.strokeStyle = red ? RED : BLACK;
    g.lineWidth = last ? 0.045 : 0.017;
    g.beginPath();
    g.moveTo(p.x, -p.y);
    g.lineTo(p.x + p.s * long, -(p.y + p.c * long));
    g.stroke();
    // the 1 and the 0 are neighbours: they stand a little apart
    const aside = label === '1' ? -0.012 : label === '0' ? 0.03 : 0;
    text(label, p.x + p.s * 0.255 + aside, -(p.y + p.c * 0.255), 0.082, red ? 0.15 : 0.2);
  }
  for (const percent of [0, 30, 50, 70, 100]) {
    const p = cross(angleOf(percent)), n = percent ? 0.125 : 0.14;
    g.strokeStyle = BLACK;
    g.globalAlpha = 0.72;
    text(String(percent), p.x - p.s * n - (percent === 100 ? 0.03 : 0), -(p.y - p.c * n), 0.064, 0.14);
    g.globalAlpha = 1;
  }
  g.strokeStyle = BLACK;
  const minus = cross(angleOf(10)), plus = cross(angleOf(177.8));
  text('-', minus.x - 0.245, -(minus.y + 0.075), 0.085, 0.17);
  g.strokeStyle = RED;
  text('+', plus.x + 0.235, -(plus.y + 0.065), 0.085, 0.16);
  g.strokeStyle = BLACK;
  text('VU', 0, 0.31, 0.125, 0.23, 0.6);
  g.restore();

  g.strokeStyle = '#fff';
  text('LEFT', SHEET / 4, DIAL_H + LABEL_H / 2, 70, 0.15, 0.55);
  text('RIGHT', SHEET * 3 / 4, DIAL_H + LABEL_H / 2, 70, 0.15, 0.55);
  return sheet;
}

// --- the picture ----------------------------------------------------------------------------------

const { glsl, offset, floats, film } = sceneBlock({
  meter: 2, // centre, angle of the needle, how far it moved in this frame
  lamp: 2,  // light, red lamp, free, free
  tint: 4,  // near the lamp, far from it, the red ink, the red lamp
  front: 1, // half width, bottom and top of the front, free
});

const f = (x: number) => x.toFixed(4);
const METER_FS = FS_IO + glsl + /* glsl */ `
uniform sampler2D printT, noiseT;
const vec2 H = vec2(${f(HALF_W)}, ${f(HALF_H)});
const float D = ${f(DEPTH)}, PIVOT = ${f(PIVOT)}, REACH = ${f(REACH)};
const vec2 PEAK = vec2(0.63, -0.115);
const vec2 LABEL = vec2(${f((DIAL_H + LABEL_H / 2) / (DIAL_H + LABEL_H))}, ${f(0.48 * LABEL_H / (DIAL_H + LABEL_H))}); // middle and half height on the sheet
vec2 gradX, gradY; // of a point on the dial, for the print

float box(vec2 p, vec2 h, float r) { vec2 q = abs(p) - h + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }

/** The light of the lamp on the paper. It has one colour: close by, the film turns it into cream. */
vec3 glow(vec2 p, vec4 lamp) {
  vec2 q = (p - vec2(0.14, -0.82)) * vec2(0.62, 1.0);
  float d2 = dot(q, q);
  return mix(u.tint[1].rgb, u.tint[0].rgb, exp(-0.95 * d2)) * lamp.x * (0.50 + 2.5 * exp(-2.1 * d2));
}

/** What passes through black: next to nothing, also where the lamp is brightest. */
vec3 dark(vec3 light) { return light * vec3(0.018, 0.024, 0.036) / (1.0 + 2.5 * max(light.r, max(light.g, light.b))); }

vec2 ink(vec2 p, float blur) {
  vec2 k = vec2(0.5 / H.x, -0.5 / H.y * ${f(DIAL_H / (DIAL_H + LABEL_H))});
  vec2 at = vec2(p.x * k.x + 0.5, clamp(0.5 - p.y * 0.5 / H.y, 0.001, 0.997) * ${f(DIAL_H / (DIAL_H + LABEL_H))});
  return textureGrad(printT, at, (gradX + vec2(blur, 0.0)) * k, (gradY + vec2(0.0, blur)) * k).rg;
}

/** Distance to the line of the needle, and the distance from the pivot. */
vec2 along(vec2 p, float angle) {
  vec2 e = vec2(sin(angle), cos(angle)), q = p - vec2(0.0, PIVOT);
  return vec2(q.x * e.y - q.y * e.x, dot(q, e));
}
/** Coverage of a line that swept over an angle while the shutter was open. */
float swept(vec2 a, float width, float soft, float sweep) {
  float wide = 0.5 * width, reach = 0.5 * abs(sweep) * max(a.y, 0.0);
  float s = soft + reach;
  return smoothstep(wide + s, wide - s * 0.6, abs(a.x)) * min(1.0, (width + soft) / (width + soft + 1.7 * reach));
}

vec3 dial(vec2 p, vec4 meter, vec4 lamp, float px, float blur) {
  vec4 n = texture(noiseT, p * 0.31), fine = texture(noiseT, p * 2.7 + 0.37);
  vec3 light = glow(p, lamp);
  // paper: a little uneven, with dust on it
  vec3 col = light * (0.93 + 0.10 * n.r + 0.035 * (fine.g - 0.5));
  col *= 1.0 - 0.5 * smoothstep(0.93, 0.985, texture(noiseT, p * 1.13 + 0.71).b * (0.62 + 0.38 * fine.a));
  vec2 i = ink(p, blur);
  // the lamp shines through the red ink, hardly through the black
  col = mix(col, light * u.tint[2].rgb, i.g * 0.96);
  col = mix(col, dark(light), i.r);
  // the shadow of the needle runs on where the needle ends
  vec2 a = along(p - vec2(0.012, 0.0), meter.z + 0.012);
  float rise = sat((a.y - 0.7) / 1.2);
  float shade = swept(a, 0.016 + 0.012 * rise, max(px, blur) + 0.007 + 0.020 * rise, meter.w);
  col *= 1.0 - 0.42 * shade * smoothstep(2.12, 1.45, a.y);
  // the red lamp
  float r = length(p - PEAK), w = max(px, blur) + 0.003;
  float disc = smoothstep(0.045 + w, 0.045 - w, r);
  col = mix(col, light * u.tint[2].rgb, disc * 0.96);
  vec3 red = u.tint[3].rgb * lamp.y;
  col = mix(col, red * 3.6 + vec3(0.5, 0.16, 0.05) * lamp.y * exp(-2600.0 * r * r), disc * sat(lamp.y * 1.6));
  col += red * (0.9 * exp(-16.0 * r) + 0.12 * exp(-4.0 * r)) * (1.0 - disc);
  col *= 1.0 - vec3(0.0, 0.55, 0.55) * sat(lamp.y) * exp(-9.0 * r) * (1.0 - disc) * step(u.tint[0].b, u.tint[0].r);
  // the walls keep the light from the edges
  vec2 e = H - abs(p);
  return col * (0.72 + 0.28 * smoothstep(0.0, 0.16, min(e.x, e.y)));
}

/** A window: what a ray sees that enters the box at p. */
vec3 window(vec2 p, vec3 d, vec4 meter, vec4 lamp, float px, float blur) {
  vec2 s = d.xy / -d.z, q = p + s * D, over = abs(q) - H;
  float out1 = max(over.x, over.y);
  vec3 col = vec3(0.0);
  if (out1 < px) col = dial(q, meter, lamp, px, blur);
  if (out1 > -px) {
    // the wall is a brushed mirror: it shows the dial upside down, in streaks
    vec2 m = mix(q, 2.0 * H * sign(q) - q, step(0.0, over));
    bool side = over.x > over.y;
    float hit = side ? (H.x - sign(s.x) * p.x) / max(abs(s.x), 1e-4) : (H.y - sign(s.y) * p.y) / max(abs(s.y), 1e-4);
    float deep = sat(hit / D), run = side ? p.y + s.y * hit : p.x + s.x * hit;
    vec4 streak = texture(noiseT, vec2(run * 0.10, deep * 0.55 + (side ? 0.3 : 0.0)));
    vec3 wall = glow(m, lamp) * (0.30 + 0.75 * streak.r * streak.g + 0.40 * exp(-sq((deep - 0.30) / 0.10)) + 0.25 * exp(-sq((deep - 0.72) / 0.07)));
    wall *= 1.0 - 0.5 * max(ink(m, 0.03).r, 0.0);
    wall *= 0.35 + 0.65 * smoothstep(1.0, 0.9, deep);
    col = mix(col, wall, smoothstep(-px, px, out1));
  }
  // the needle, above the paper
  vec2 n = p + s * (D - 0.09);
  if (max(abs(n.x) - H.x, abs(n.y) - H.y) < 0.0) {
    vec2 a = along(n, meter.z);
    float soft = max(px, blur * 0.7) * 0.9;
    float needle = swept(a, mix(0.022, 0.015, sat(a.y / REACH)), soft, meter.w) * smoothstep(REACH + soft, REACH - soft, a.y);
    col = mix(col, dark(glow(n, lamp)), needle);
  }
  // the cover over the movement stands in front of the lamp
  vec2 c = p + s * (D - 0.2);
  float slope = (abs(c.x) - 0.66 + (c.y + 0.6) * 0.9) * 0.743, top = c.y + 0.6 - 0.006 * texture(noiseT, c * vec2(0.6, 0.0)).r;
  float cover = max(slope, top), soft = max(px, blur) + 0.007;
  vec3 warm = glow(c, lamp);
  vec3 black = dark(warm) * (0.5 + 0.8 * smoothstep(-0.32, 0.0, c.y + 0.6)) + warm * 0.20 * exp(-abs(cover) / 0.010);
  col += warm * 0.35 * exp(-max(cover, 0.0) * 16.0) * smoothstep(-soft, soft, cover);
  col = mix(black, col, smoothstep(-soft, soft, cover));
  return col;
}

/** Two soft boxes in a dark studio, for everything that is polished. */
float studio(vec3 r, float soft) {
  vec2 q = r.xy / max(r.z, 0.05);
  float a = box(q - vec2(-0.75, 1.05), vec2(0.5, 0.20), 0.02), b = box(q - vec2(1.35, 0.55), vec2(0.10, 0.55), 0.02);
  return r.z < 0.05 ? 0.0 : smoothstep(soft, -soft, a) + 0.6 * smoothstep(soft, -soft, b);
}

void main() {
  vec2 s = plane(vUv);
  vec3 o = u.cam.xyz, d = viewRay(s);
  float unit = 2.0 / (u.cam.w * u.res.y), start = 0.0, gloss = 1.0, soft = 0.0;
  bool mirrored = false;

  // the table: a black mirror that gets softer with the distance to what it shows
  float t = d.y < -1e-4 ? (u.front.y - o.y) / d.y : 1e5;
  vec3 table = o + d * t;
  if (table.z > 0.0 && t < 1e4) {
    mirrored = true;
    start = t;
    vec4 n = texture(noiseT, table.xz * 0.23);
    float graze = sat(-normalize(d).y);
    gloss = (0.05 + 0.6 * pow(1.0 - graze, 4.0)) * (0.82 + 0.3 * n.r);
    o = table;
    d.y = -d.y;
    d.x += (n.g - 0.5) * 0.004;
  }
  float k = d.z < -1e-3 ? -o.z / d.z : 1e4;
  vec3 p = o + d * k, v = normalize(d);
  float depth = start + k, px = unit * depth;
  vec2 far = p.xy + d.xy / max(-d.z, 1e-3) * D;
  gradX = dFdx(far); gradY = dFdy(far);
  if (mirrored) soft = 0.006 + 0.11 * max(p.y - u.front.y, 0.0);
  // the edge of the table is a cut in the picture: no derivatives there
  float limit = px * 6.0;
  gradX = clamp(gradX, -limit, limit); gradY = clamp(gradY, -limit, limit);

  int i = distance(p.xy, u.meter[0].xy) < distance(p.xy, u.meter[1].xy) ? 0 : 1;
  vec4 meter = u.meter[i], lamp = u.lamp[i];
  vec2 q = p.xy - meter.xy;
  float e = max(px, soft), w = box(q, H, 0.05);

  // --- the front: black lacquer that catches a little of the light from the window
  vec4 brushed = texture(noiseT, vec2(p.x * 0.05, p.y * 1.3));
  vec2 near = clamp(q, -H, H);
  vec3 edgeLight = glow(near, lamp);
  vec3 r = reflect(v, vec3(0.0, 0.0, 1.0));
  vec3 col = vec3(0.0022) + edgeLight * 0.004 * exp(-1.6 * max(w, 0.0)) * (0.6 + 0.8 * brushed.r);
  col += vec3(1.0, 0.93, 0.85) * 0.010 * studio(r, 0.12);
  // the name of the channel below the window
  vec2 l = (q - vec2(0.0, -H.y - 0.155)) / vec2(0.55, 0.11);
  if (max(abs(l.x), abs(l.y)) < 1.0) {
    vec2 dk = vec2(0.24 / 0.55, -LABEL.y / 0.11);
    vec2 at = vec2(i == 0 ? 0.25 : 0.75, LABEL.x) + l * vec2(0.24, -LABEL.y);
    col += (u.tint[1].rgb * lamp.x * 0.42) * textureGrad(printT, at, (gradX + vec2(soft, 0.0)) * dk, (gradY + vec2(0.0, soft)) * dk).b;
  }
  // the frame of the window: black metal. Only the part above the glass looks down at the lamp
  float sideways = smoothstep(-0.02, 0.02, (abs(q.x) - H.x) - (abs(q.y) - H.y));
  vec4 grain = texture(noiseT, sideways > 0.5 ? vec2(q.y * 0.12, w * 2.6) : vec2(q.x * 0.12, w * 2.6 + 0.5));
  float lip = smoothstep(0.105 + e, 0.105 - e, w), chamfer = smoothstep(0.062 + e, 0.062 - e, w);
  vec3 frame = vec3(0.0035) + vec3(0.02) * exp(-sq((w - 0.1) / (0.003 + e))) * sat(q.y);
  col = mix(col, frame, lip);
  float above = smoothstep(-0.03, 0.03, (q.y - H.y) - (abs(q.x) - H.x)), below = smoothstep(-0.03, 0.03, (-q.y - H.y) - (abs(q.x) - H.x));
  vec3 metal = vec3(0.004) + edgeLight * mix(mix(0.022, 0.006, below), 0.075, above) * (0.35 + 1.3 * grain.r * grain.g);
  col = mix(col, metal, chamfer);

  // --- the window
  float blur = soft + (u.lens.y > 0.0 ? 0.0 : 0.0005);
  if (w < e) {
    vec3 seen = window(q, d, meter, lamp, e, blur);
    // the glass: a sheen, prints of fingers and dust in the light of the lamp
    vec4 smear = texture(noiseT, q * vec2(0.21, 0.27) + float(i) * 0.37), dust = texture(noiseT, q * 3.1 + float(i) * 0.21);
    vec3 n = normalize(vec3((smear.xy - 0.5) * 0.012 + q * 0.012, 1.0));
    float facing = sat(-dot(v, n)), fresnel = 0.045 + 0.955 * pow(1.0 - facing, 5.0);
    seen *= 1.0 - fresnel;
    seen += vec3(1.0, 0.94, 0.87) * studio(reflect(v, n), 0.05) * fresnel * 0.75;
    vec3 veil = glow(q * 0.7, lamp);
    seen += veil * (0.003 + 0.005 * smoothstep(0.45, 1.0, smear.b) + 0.10 * smoothstep(0.955, 1.0, dust.r * (0.7 + 0.3 * smear.a)));
    col = mix(col, seen, smoothstep(e, -e, w));
  }

  // --- the end of the front, and the dark behind it
  vec2 c = vec2(0.0, 0.5 * (u.front.y + u.front.z));
  float body = box(p.xy - c, vec2(u.front.x, u.front.z - c.y), 0.05);
  col += (edgeLight * 0.05 + 0.03) * exp(-sq((body + 0.012) / (0.004 + e))) * step(u.front.y + 0.06, p.y);
  float haze = exp(-1.1 * max(body, 0.0));
  col = mix(col, edgeLight * 0.010 * haze + 0.0006, smoothstep(-e, e, body));
  col *= gloss;
  if (mirrored) col += vec3(0.0010) + u.tint[1].rgb * 0.0035 * lamp.x;

  float coc = u.lens.y > 0.0 ? min(u.lens.y * abs(1.0 - u.lens.x / (depth + D * (w < 0.0 ? 1.0 : 0.0))), 0.03) : 0.0;
  fragColor = vec4(min(col, vec3(30.0)), coc);
}
`;

interface Look { near: V3; far: V3; ink: V3; peak: V3 }
const LOOKS: Record<string, Look> = {
  amber: { near: [1, 0.245, 0.062], far: [1, 0.190, 0.052], ink: [0.70, 0.31, 0.14], peak: [1, 0.05, 0.01] },
  ice: { near: [0.14, 0.44, 1], far: [0.05, 0.26, 1], ink: [2.6, 0.32, 0.34], peak: [1, 0.05, 0.03] },
  mint: { near: [0.26, 1, 0.30], far: [0.10, 0.85, 0.24], ink: [3.2, 0.30, 0.25], peak: [1, 0.06, 0.01] },
  rose: { near: [1, 0.16, 0.22], far: [1, 0.055, 0.14], ink: [0.45, 0.30, 0.95], peak: [1, 0.03, 0.06] },
};

interface Shot {
  name: string;
  /** What it looks at: both meters, or one of them (the other in calm turns). */
  on: 'both' | 0 | 1 | 'any';
  /** The eye around that, in units of the meter, and the point it aims at. */
  eye: V3; aim: [number, number];
  /** Width that stays in the picture. */
  span: number;
  aperture?: number; roll?: number; sway?: number;
}
const SHOTS: readonly Shot[] = [
  { name: 'pair', on: 'both', eye: [0, 0.22, 9], aim: [0, -0.1], span: 6.15, sway: 0.5 },
  { name: 'slant', on: 'both', eye: [-3.9, 0.75, 5.6], aim: [-0.35, -0.12], span: 6.3, aperture: 0.03, roll: -0.02, sway: 0.5 },
  { name: 'low', on: 'both', eye: [2.7, -0.72, 5.4], aim: [0.3, -0.12], span: 6.3, aperture: 0.028, sway: 0.6 },
  { name: 'left', on: 0, eye: [0.25, 0.12, 6], aim: [0, -0.02], span: 3.55, sway: 0.4 },
  { name: 'right', on: 1, eye: [-0.25, 0.12, 6], aim: [0, -0.02], span: 3.55, sway: 0.4 },
  { name: 'macro', on: 'any', eye: [0.1, -0.05, 4.6], aim: [0.26, -0.1], span: 2.55, sway: 0.3 },
];

const VUMeter3D: VisualizerFactory = async ({ container }) => {
  const app = await startGL(container, 'vumeter3d', { ...film, meter: { fs: METER_FS, textures: ['printT', 'noiseT'] } }, floats);
  if (!app.ok) return app.notice;
  const { gl, canvas, prog, ubo, passes } = app;
  const U = ubo.data;
  const noise = noiseTexture(gl);
  const cinema = createCinema(gl, canvas, passes, prog, { scales: SCALES });

  const printT = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, printT);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, drawPrint());
  gl.generateMipmap(gl.TEXTURE_2D);
  setSampling(gl, 'trilinear');
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);

  const params = new URLSearchParams(window.location.search);
  const cuts = createCuts(SHOTS, params, { beats: 32, seconds: 20, drop: ['pair', 'pair', 'slant'] });
  const { look } = createLooks(LOOKS, params);
  const score = new Score();
  const rest = angleOf(0);
  const channels = [0, 1].map(() => ({ needle: new VuNeedle(STOP), angle: rest, red: 0 }));
  let sweep = Math.random() * 100, side = 0, sag = 0, usual = 0;

  const set = (name: keyof typeof offset, a: number, b: number, c: number, d: number, at = 0) => { U.set([a, b, c, d], offset[name] + at * 4); };

  return app.instance({
    camera: cuts.views,
    resize: cinema.resize,

    frame({ audio, settings, dt, time }) {
      const s = score;
      cinema.adapt(dt, time);
      s.update(audio, dt, settings.sensitivity, settings.speed, false);
      if (cuts.advance(s)) side = 1 - side;
      const shot = cuts.shot;

      const stereo = audio.stereo();
      let both = 0;
      channels.forEach((c, i) => {
        const percent = c.needle.update(i ? stereo.right : stereo.left, audio.silent ? 0 : settings.sensitivity, settings.speed * 0.85, dt);
        const angle = angleOf(percent), moved = angle - c.angle;
        c.angle = angle;
        const loud = clamp(percent / 100);
        both += 0.5 * percent;
        c.red = Math.max(clamp((percent - 104) / 14), s.strike > 0.3 ? s.strike * clamp(loud * 1.4) : 0, c.red * Math.exp(-dt / 0.12));
        // the shutter is open for half a frame of film: 1/90 s
        const sweepAngle = clamp(moved / Math.max(dt, 0.001) / 90, -0.2, 0.2);
        U[offset.meter + i * 4 + 2] = angle;
        U[offset.meter + i * 4 + 3] = sweepAngle;
      });
      // Needles that push up into the red pull the voltage down at once; then the supply catches up,
      // so loud music keeps dipping on every push instead of staying dim.
      usual += (both - usual) * (1 - Math.exp(-dt / 1.2));
      const load = smooth((both - 80) / 60) * (0.35 + 0.65 * clamp((both - usual) / 22 + 0.15));
      sag += (load - sag) * (1 - Math.exp(-dt / (load > sag ? 0.05 : 0.16)));
      channels.forEach((c, i) => set('lamp', LAMP * (1 - 0.42 * sag), c.red, 0, 0, i));

      // --- side by side, or one above the other on a tall screen
      const aspect = canvas.width / canvas.height, tall = aspect < 1;
      const gapX = tall ? 0 : HALF_W + 0.17, gapY = tall ? HALF_H + 0.26 : 0;
      U.set([-gapX, gapY], offset.meter);
      U.set([gapX, -gapY], offset.meter + 4);
      set('front', gapX + HALF_W + 0.22, -gapY - HALF_H - 0.27, gapY + HALF_H + 0.2, 0);

      // --- the camera
      sweep += s.step * (0.2 + 0.12 * s.level);
      const one = shot.on === 'both' ? -1 : shot.on === 'any' ? side : shot.on;
      const cx = one < 0 ? 0 : one ? gapX : -gapX, cy = one < 0 ? 0 : one ? -gapY : gapY;
      const sway = shot.sway ?? 0;
      const eye: V3 = [cx + shot.eye[0] + sway * Math.sin(sweep), cy + shot.eye[1] + 0.22 * sway * Math.sin(sweep * 0.73 + 1), shot.eye[2] * (one < 0 && tall ? 0.8 : 1)];
      const aim: V3 = [cx + shot.aim[0] + 0.05 * sway * Math.sin(sweep * 0.9), cy + shot.aim[1], 0];
      const far = Math.hypot(eye[0] - aim[0], eye[1] - aim[1], eye[2]);
      const width = one < 0 && tall ? 3.3 : shot.span, height = one < 0 ? (tall ? 4.6 : 2.6) : width * 0.58;
      const focal = 2 * far * Math.min(aspect / width, 1 / height);
      const zoom = settings.scale < 1 ? settings.scale : 1 + (settings.scale - 1) * 0.6;
      setCamera(U, offset, { eye, aim, focal: focal * zoom, roll: (shot.roll ?? 0) + 0.006 * Math.sin(sweep * 0.6) });

      // --- colours and film
      const warm = ([r, g, b]: V3): V3 => [r, g * (1 - 0.15 * sag), b * (1 - 0.25 * sag)];
      const tone = (c: V3) => hueRotate(c, settings.hueShift);
      set('res', canvas.width, canvas.height, aspect, time % 1000);
      U.set([1, 1, 1, 1.75], offset.colA);
      U.set([1, 1, 1, 0.025], offset.colB);
      set('lens', far, shot.aperture ?? 0, 0.02, 0.035);
      set('fx', 0, 0, 1, 0);
      set('jit', 0, 0, 0, time % 61);
      // the ink is a filter on the light, so it needs no shift of its own
      [warm(tone(look.near)), warm(tone(look.far)), look.ink, tone(look.peak)].forEach((c, i) => U.set([...c, 1], offset.tint + i * 4));
      ubo.upload();
      passes.draw(cinema.pic, prog.meter, [printT, noise]);
      cinema.finish(!!shot.aperture);
    },

    dispose() {
      cinema.dispose();
      gl.deleteTexture(printT);
      gl.deleteTexture(noise);
    },
  });
};

export default VUMeter3D;

export const options = [
  choice('look', 'Look', Object.keys(LOOKS), { standard: Object.keys(LOOKS)[0] }),
];
