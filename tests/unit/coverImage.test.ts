import { afterEach, expect, it, vi } from 'vitest';
import { coverImage } from '../../src/visualizers/lib/coverImage';

function captureImages() {
  const requests: FakeImage[] = [];
  class FakeImage {
    src = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { requests.push(this); }
  }
  vi.stubGlobal('Image', FakeImage);
  return requests;
}

afterEach(() => vi.unstubAllGlobals());

it('loads the track already playing at mount and ignores late results after a switch or disposal', () => {
  const requests = captureImages();
  const shown: string[] = [];
  const cover = coverImage({ artwork_url: 'one' }, image => shown.push(image.src));
  cover.metadata({ artwork_url: 'one', title: 'Updated title' });
  expect(requests.map(image => image.src)).toEqual(['one']);
  cover.metadata({ artwork_url: 'two' });
  requests[1].onload?.();
  requests[0].onload?.();
  requests[0].onerror?.();
  cover.metadata({ artwork_url: 'three' });
  cover.dispose();
  requests[2].onload?.();
  expect(shown).toEqual(['two']);
  expect(requests.map(image => image.src)).toEqual(['one', 'two', 'three']);
});

it('returns to the latest track if an upload fails while the song changes', () => {
  const requests = captureImages();
  const cover = coverImage(null, () => {});
  cover.setImage('upload');
  cover.metadata({ artwork_url: 'next' });
  expect(requests).toHaveLength(2);
  requests[1].onerror?.();
  expect(requests[2].src).toBe('next');
});
