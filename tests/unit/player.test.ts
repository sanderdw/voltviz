import { describe, expect, it } from 'vitest';
import { DEFAULT_DETECTION, type AnalyzerEvent } from '../../src/audio/core/Analyzer';
import { TimelineCursor } from '../../src/audio/offline';
import { parsePlaylist, stationUrl } from '../../src/audio/sources/radio';

describe('radio station selection', () => {
  it('resolves relative M3U entries against the playlist and keeps their titles', () => {
    expect(parsePlaylist('\uFEFF#EXTM3U\r\n#EXTINF:-1,Kick FM\r\n../live\r\nhttps://next.example',
      'https://radio.example/lists/rock.m3u')).toEqual([
      { name: 'Kick FM', url: 'https://radio.example/live' },
      { name: 'next.example', url: 'https://next.example/' },
    ]);
  });
  it('pairs PLS titles by index and skips local paths and embedded credentials', () => {
    expect(parsePlaylist('[playlist]\nFile1=file:///song.mp3\nFile2=https://a.example/live\nTitle2=Station\nFile3=http://user:pass@b.example')).toEqual([
      { name: 'Station', url: 'https://a.example/live' },
    ]);
    expect(() => stationUrl('data:audio/wav;base64,')).toThrow();
    expect(() => parsePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:5\nhttps://a.example/part.ts')).toThrow('HLS');
  });
});

it('delivers prepared hits once, observes the frame lead, and skips stale events on seek and pause', () => {
  const events = [1, 2, 3].map(time => ({ type: 'kick' as const, time, strength: 1 }));
  const cursor = new TimelineCursor({ bpm: 120, events, pulses: [], profile: { ...DEFAULT_DETECTION, style: 'auto' } });
  const queue: AnalyzerEvent[] = [];
  cursor.reset({ start: 5, offset: 0 });
  cursor.read(0.98, 0.01, queue);
  expect(queue).toEqual([]);
  cursor.read(0.995, 0.01, queue);
  cursor.read(1.02, 0.01, queue);
  expect(queue).toEqual([events[0]]);
  cursor.reset({ start: 6, offset: 3 });
  cursor.read(3, 0, queue);
  expect(queue).toEqual([events[0], events[2]]);
  cursor.reset({ start: 7, offset: 1.1 });
  cursor.read(2, 0, queue);
  cursor.reset(null);
  cursor.read(5, 0, queue);
  expect(queue).toEqual([events[0], events[2], events[1]]);
});
