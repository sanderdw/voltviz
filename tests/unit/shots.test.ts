import { describe, expect, it, vi } from 'vitest';
import { createCamera, pickDropShot } from '../../src/visualizers/lib/shots';

describe('camera selection', () => {
  it('uses the renderer’s shot order and reports its live view while on Auto', () => {
    let active = 'stage';
    const change = vi.fn();
    const camera = createCamera([{ name: 'stage' }, { name: 'rim' }], 'missing', () => active, change);
    expect(camera.views).toEqual(['stage', 'rim']);
    expect(camera.held).toBeUndefined();
    expect(camera.index).toBe(-1);
    active = 'rim';
    expect(camera.current).toBe('rim');
    expect(change).not.toHaveBeenCalled();
  });

  it('applies a shared view once and makes the new lock visible before each cut', () => {
    const changes: (string | undefined)[] = [];
    let active = 'low';
    const camera = createCamera(['stage', 'low'], 'low', () => active, (index, name) => {
      expect(camera.index).toBe(index);
      changes.push(camera.held);
      if (name) active = name;
    });
    expect(camera.index).toBe(1);
    camera.select('low');
    expect(changes).toEqual([]);
    camera.select('stage');
    camera.select('stage');
    expect(camera.current).toBe('stage');
    camera.select(null);
    camera.select(null);
    expect(changes).toEqual(['stage', undefined]);
    expect(camera.current).toBe('stage');
    expect(camera.held).toBeUndefined();
  });
});

describe('drop cameras', () => {
  const shots = ['top', 'near', 'tilt', 'skim', 'under'].map(name => ({ name }));
  const names = ['top', 'tilt', 'under'];

  it('uses a single random choice even when the camera is last in the list', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.9).mockReturnValue(0);
    try {
      expect(pickDropShot(shots, names, 1)).toBe(4);
      expect(random).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
    }
  });

  it('maps each choice to the index in the full shot list', () => {
    expect([0, 0.5, 0.999].map(roll => pickDropShot(shots, names, 1, roll))).toEqual([0, 2, 4]);
    const mirrors = [{ name: 'stage' }, { name: 'plan' }];
    expect(pickDropShot(mirrors, ['stage', 'plan'], 0, 0.5)).toBe(1);
  });

  it('retains the active camera if a requested shot is unavailable', () => {
    expect(pickDropShot(shots, ['missing'], 3)).toBe(3);
  });
});
