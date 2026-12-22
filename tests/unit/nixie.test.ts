import { describe, expect, it } from 'vitest';
import { announcement, DESIGNS, isRead, lineOf, Program, segments, type Design } from '../../src/visualizers/lib/nixie';

describe('Nixie letters', () => {
  it('says what plays: title and artist, else the tempo, else nothing', () => {
    expect(announcement({ title: 'One More Time', artist: 'Daft Punk' }, 123)).toBe('ONE MORE TIME - DAFT PUNK');
    expect(announcement({ title: 'Déjà Vu (Live)' }, 0)).toBe('DEJA VU LIVE');
    expect(announcement({ title: 'Midnight Drive.mp3' }, 0)).toBe('MIDNIGHT DRIVE');
    expect(announcement(null, 127.6)).toBe('128BPM');
    expect(announcement({}, 90)).toBe('90 BPM');
    expect(announcement(null, 0)).toBe('');
  });

  it('falls back to the tempo when the tubes have none of the characters', () => {
    expect(announcement({ title: '夜に駆ける' }, 130)).toBe('130BPM');
  });

  it('has a different shape for every letter and digit', () => {
    const shapes = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].map(segments);
    expect(shapes.every(Boolean)).toBe(true);
    expect(new Set(shapes).size).toBe(shapes.length);
    expect(segments(' ')).toBe(0);
  });

  it('centres a short text and runs a long one through to its end', () => {
    expect(lineOf('HEY', 6, 50)).toBe(' HEY  ');
    const text = 'ONE MORE TIME', seen = Array.from({ length: text.length + 3 }, (_, i) => lineOf(text, 6, i));
    expect(isRead(text, 6, text.length + 2)).toBe(false);
    expect(isRead(text, 6, text.length + 3)).toBe(true);
    expect(lineOf(text, 6, text.length + 3).trim()).toBe('');
    expect(seen[0]).toBe('ONE MO');
    expect(seen.every(line => line.length === 6)).toBe(true);
    expect(seen.some(line => line.startsWith('TIME'))).toBe(true);
    expect(seen.at(-1)).toBe('E     ');
  });
});

describe('Nixie program', () => {
  const tick = { step: 0.5, strong: false, dropped: false };
  function play(program: Program, seconds: number, text = '', song = '') {
    const seen: Design[] = [program.design];
    for (let t = 0; t < seconds; t += tick.step) if (program.update(tick, text, song)) seen.push(program.design);
    return seen;
  }

  it('shows every design by itself and returns to the time after two', () => {
    const seen = play(new Program(), 600, '128BPM');
    expect(new Set(seen)).toEqual(new Set(DESIGNS));
    seen.forEach((d, i) => expect(d === 'clock').toBe(i % 3 === 0));
  });

  it('leaves the letters out while there is nothing to say', () => {
    expect(play(new Program(), 600)).not.toContain('letters');
  });

  it('announces a new song at once, and only once', () => {
    const program = new Program();
    program.update(tick, 'A - B', 'A');
    expect(program.design).toBe('letters');
    expect(play(program, 8, 'A - B', 'A').at(-1)).not.toBe('letters');
    program.update(tick, 'C', 'C');
    expect(program.design).toBe('letters');
  });

  it('waits until a long title has been read', () => {
    const program = new Program();
    for (let i = 0; i < 60; i++) program.update(tick, 'A LONG TITLE', 'A long title', false);
    expect(program.design).toBe('letters');
  });

  it('answers a drop with another design, but stays on a held one', () => {
    const program = new Program(), drop = { ...tick, dropped: true };
    program.update(drop, '', '');
    expect(['plasma', 'bars', 'coil']).toContain(program.design);
    program.held = 'eye';
    program.update(drop, '', '');
    program.update(drop, 'X', 'X');
    expect(program.design).toBe('eye');
  });
});
