import { describe, expect, it } from 'vitest';
import { masonry, SLABS } from '../../src/visualizers/lib/cathedral/masonry';

describe('Fault Cathedral', () => {
  const { mesh, pivots } = masonry();

  it('gives every moving face a valid hinge and keeps all its vertices on the same slab', () => {
    const ids = new Set<number>();
    let split = 0;
    for (let i = 0; i < mesh.idx.length; i += 3) {
      const first = mesh.idx[i] * 4;
      if (mesh.pos[first + 3] > 2) continue;
      const hinge = mesh.nrm[first + 3];
      ids.add(hinge);
      if (mesh.nrm[mesh.idx[i + 1] * 4 + 3] !== hinge || mesh.nrm[mesh.idx[i + 2] * 4 + 3] !== hinge) split++;
    }
    expect(split).toBe(0);
    expect(pivots).toHaveLength(SLABS);
    expect(ids).toEqual(new Set(pivots.keys()));
  });

  it('closes the chiselled front of every slab with a back and sides so only gaps transmit light', () => {
    const edges = new Set<string>();
    for (let i = 0; i < mesh.idx.length; i += 3) {
      if (mesh.pos[mesh.idx[i] * 4 + 3] > 2) continue;
      const corners = mesh.idx.slice(i, i + 3).map(v => {
        const k = v * 4;
        return [mesh.nrm[k + 3], ...mesh.pos.slice(k, k + 3)].join(',');
      });
      // Every outward triangle has a neighbour running each edge in reverse.
      for (let j = 0; j < 3; j++) {
        const a = corners[j], b = corners[(j + 1) % 3];
        if (!edges.delete(b + ':' + a)) edges.add(a + ':' + b);
      }
    }
    expect(edges.size).toBe(0);
  });
});
