import { describe, expect, it, vi } from 'vitest';
import { pickDropShot } from '../../src/visualizers/lib/shots';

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
