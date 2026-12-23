/**
 * The magnetic liquid of the Ferrofluid visualizer, apart from the picture of it. Over a strong
 * magnet a ferrofluid rises in a mound and breaks up into spikes, because the field pulls hardest at
 * the tips. Every spike here is a mass on a spring that is drawn out by its own part of the spectrum.
 * What the spikes form together follows one of the FIGURES.
 */
import { BandLevels } from './bandLevels';
import { clamp, mix, smooth, type Score } from './kinetic/score';

export const FIGURES = ['crown', 'spiral', 'ring', 'star', 'tide'] as const;
export type Figure = (typeof FIGURES)[number];

export const SPIKES = 96;
/** Edge of the field of spikes on the map of the mound (see `chart` in the shader). */
const EDGE = 0.75;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
export const DROPS = 8;
/** Seconds the magnet is off after a drop of the music. */
export const OFF = 1.1;
/** Slow motion: real drops this small are gone before one sees them. */
const GRAVITY = 46;

export interface Drop { x: number; y: number; z: number; vx: number; vy: number; vz: number; r: number }

export class Magnet {
  /** x and z on the map, height in cm and width in cm of every spike. */
  readonly spikes = new Float32Array(SPIKES * 4);
  readonly drops: Drop[] = [];
  /** 0: the liquid lies flat, 1: the mound is up. */
  pull = 0;
  /** The highest spike. */
  top = 0;
  figure: Figure = 'crown';
  held: Figure | null = null;
  private readonly bands = new BandLevels(24, 0.13, 0.3);
  private readonly speed = new Float32Array(SPIKES);
  private readonly mask = new Float32Array(SPIKES);
  private spin = 0;
  private wave = 9;
  private force = 0;
  private count = 0;
  private burst = false;
  /** The first pull after a drop: every spike at full length for a moment. */
  private lift = 0;

  constructor(private readonly random = Math.random) {
    for (let i = 0; i < SPIKES; i++) {
      const r = EDGE * Math.sqrt((i + 0.5) / SPIKES), a = i * GOLDEN;
      this.spikes.set([r * Math.cos(a), r * Math.sin(a), 0, 0.42], i * 4);
    }
  }

  /** pool: height of the liquid in the dish. splash: a drop falls back into it. */
  update(s: Score, dt: number, pool: number, splash: (x: number, z: number, size: number) => void) {
    const { spikes, speed, mask, bands } = this;
    bands.update(s, 24, dt);
    if (s.strong) this.count++;
    if (this.held) this.figure = this.held;
    else if (s.dropped || (this.count >= 32 && s.strong)) this.next();
    this.spin += s.step * (0.25 + 0.9 * s.level);

    // the magnet: off after a drop, back with a bang
    const off = s.dropAge < OFF;
    if (s.dropped) this.burst = true;
    this.pull += ((off ? 0 : 1) - this.pull) * (1 - Math.exp(-dt / (off ? 0.10 : 0.16)));
    const bang = this.burst && !off;
    this.lift = bang ? 1 : this.lift * Math.exp(-dt / 0.4);
    if (bang) this.burst = false;
    if (s.snap > 0.1) { this.wave = 0; this.force = s.snap; }
    this.wave += s.step * 3.2;

    const swap = 1 - Math.exp(-dt / 0.35), parts = Math.max(1, Math.ceil(dt / 0.004)), h = dt / parts;
    this.top = 0;
    for (let i = 0; i < SPIKES; i++) {
      const x = spikes[i * 4], z = spikes[i * 4 + 1], r = Math.hypot(x, z) / EDGE, a = Math.atan2(z, x);
      const [want, at] = this.shape(r, a);
      mask[i] += (want - mask[i]) * swap;
      const loud = bands.value[Math.round(clamp(at) * 23)];
      // a snare runs outward through the spikes as a ring
      const ring = this.force * Math.exp(-(((r - this.wave) / 0.16) ** 2)) * 0.9;
      const target = this.pull * (0.16 + 0.05 * Math.sin(this.spin * 3 + i * 2.4) + mask[i] * (0.30 * s.level + 2.75 * loud ** 1.25) + ring + 1.9 * this.lift * (1 - 0.4 * r));
      speed[i] += s.strike * 17 * mask[i] * (1 - 0.65 * r) * this.pull;
      if (s.tick > 0.1 && r > 0.6 && this.random() < 0.3) speed[i] += s.tick * 13;
      let y = spikes[i * 4 + 2], v = speed[i];
      for (let k = 0; k < parts; k++) {
        v += ((target - y) * 620 - v * 21) * h;
        y += v * h;
        if (y < 0) { y = 0; v = Math.max(v, 0); }
        if (y > 3.3) { y = 3.3; v = Math.min(v, 0); }
      }
      spikes[i * 4 + 2] = y;
      spikes[i * 4 + 3] = 0.36 + 0.045 * y;
      speed[i] = v;
      this.top = Math.max(this.top, y);
    }
    if (bang) this.throwDrops(pool);
    this.fall(dt, pool, splash);
  }

  /** How strongly a figure draws at this place (0 the middle, 1 the edge), and with which part of the spectrum. */
  private shape(r: number, a: number): [strength: number, band: number] {
    const { spin } = this;
    switch (this.figure) {
      case 'crown': return [1 - 0.35 * r, r];
      case 'spiral': return [0.10 + 0.95 * (0.5 + 0.5 * Math.cos(2 * a - 6.5 * r + spin * 1.6)) ** 2, r * 0.85];
      case 'ring': return [0.06 + 1.05 * Math.exp(-(((r - 0.70) / 0.17) ** 2)), Math.abs(((a + spin * 0.4) / Math.PI % 2 + 2) % 2 - 1)];
      case 'star': return [mix(1, 0.05 + (0.5 + 0.5 * Math.cos(5 * a + spin * 0.8)) ** 2, smooth(r * 2.5)), 0.12 + 0.7 * r];
      case 'tide': {
        const x = r * Math.cos(a - spin * 0.2), z = r * Math.sin(a - spin * 0.2);
        return [0.10 + 0.95 * (0.5 + 0.5 * Math.cos(5.2 * x - spin * 3)) ** 1.5, Math.abs(z)];
      }
    }
  }

  private next() {
    this.count = 0;
    const others = FIGURES.filter(x => x !== this.figure);
    this.figure = others[Math.floor(this.random() * others.length)];
  }

  private throwDrops(pool: number) {
    this.drops.length = 0;
    for (let i = 0; i < DROPS; i++) {
      const a = (i + this.random() * 0.8) / DROPS * 2 * Math.PI, out = 1.4 + 2.6 * this.random();
      this.drops.push({ x: 1.6 * Math.cos(a), y: pool + 2.4, z: 1.6 * Math.sin(a), vx: out * Math.cos(a), vy: 13 + 9 * this.random(), vz: out * Math.sin(a), r: 0.10 + 0.13 * this.random() });
    }
  }

  private fall(dt: number, pool: number, splash: (x: number, z: number, size: number) => void) {
    for (let i = this.drops.length - 1; i >= 0; i--) {
      const d = this.drops[i];
      d.vy -= GRAVITY * dt;
      d.x += d.vx * dt; d.y += d.vy * dt; d.z += d.vz * dt;
      if (d.vy < 0 && d.y < pool) { splash(d.x, d.z, d.r); this.drops.splice(i, 1); }
    }
  }
}
