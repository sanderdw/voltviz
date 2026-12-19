import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { visualizers } from '../../src/visualizers/registry';

describe('visualizer registry', () => {
  it('has unique ids and a module file for every entry', () => {
    const ids = visualizers.map(v => v.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const v of visualizers) {
      const base = `src/visualizers/impl/${v.module}`;
      expect(existsSync(`${base}.ts`) || existsSync(`${base}.tsx`), `${v.id} -> ${base}`).toBe(true);
    }
  });

  it('every module in impl/ is registered', () => {
    const modules = readdirSync('src/visualizers/impl').map(f => f.replace(/\.tsx?$/, ''));
    const registered = new Set<string>(visualizers.map(v => v.module));
    expect(modules.filter(m => !registered.has(m))).toEqual([]);
  });

  it('only bundles picker thumbnails for registered visualizers', () => {
    // The picker imports every JPG in this directory, even if a card never requests it.
    const previews = readdirSync('src/images/previews').filter(f => f.endsWith('.jpg'));
    const registered = new Set(visualizers.map(v => `${v.id}.jpg`));
    expect(previews.filter(f => !registered.has(f))).toEqual([]);
  });
});
