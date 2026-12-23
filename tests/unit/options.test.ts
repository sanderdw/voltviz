import { expect, it } from 'vitest';
import { accepts, choice, toggle } from '../../src/visualizers/lib/options';
import { loadVisualizer } from '../../src/visualizers/modules';
import { visualizers } from '../../src/visualizers/registry';

/** Parameters of the app itself, and those that only serve tests: a setting may not take one over. */
const TAKEN = ['viz', 'shot', 'sensitivity', 'speed', 'hueShift', 'scale', 'skin', 'shuffle', 'shuffleTime', 'shufflePool',
  'transition', 'artwork', 'agc', 'aibeat', 'style', 'sendspin', 'probe', 'drop', 'seed', 'time', 'quality'];

it.each(visualizers.map(v => [v.id, v] as const))('%s declares settings the panel can show', async (_, entry) => {
  const { options = [] } = await loadVisualizer(entry);
  const keys = options.map(o => o.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.filter(k => TAKEN.includes(k))).toEqual([]);
  for (const o of options) {
    if (o.kind !== 'choice') continue;
    const values = o.values.map(([value]) => value);
    expect(values.length, o.key).toBeGreaterThan(1);
    expect(new Set(values).size, o.key).toBe(values.length);
    expect(values, o.key).not.toContain('');
    if (o.standard !== undefined) expect(values, o.key).toContain(o.standard);
  }
}, 20000);

it('takes from a link what the setting offers, and any step on a scale', () => {
  const look = choice('look', 'Look', ['neon', 'gold']), rain = choice('rain', 'Rain', [['0', 'Dry'], ['1', 'Wet']]);
  expect(['neon', 'silver', ''].map(v => accepts(look, v))).toEqual([true, false, false]);
  expect(['0.3', 'wet', ''].map(v => accepts(rain, v))).toEqual([true, false, false]);
  expect(['1', '0'].map(v => accepts(toggle('neon', 'Neon'), v))).toEqual([true, false]);
});
