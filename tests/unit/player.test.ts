import { describe, expect, it } from 'vitest';
import { DEFAULT_DETECTION, type AnalyzerEvent } from '../../src/audio/core/Analyzer';
import { mixForPlayback, TimelineCursor } from '../../src/audio/offline';
import { parsePlaylist, stationUrl } from '../../src/audio/sources/radio';

describe('radio station selection', () => {
  it('resolves relative M3U entries against the playlist and keeps their titles', () => {
    expect(parsePlaylist('\uFEFF#EXTM3U\r\n#EXTINF:-1,Kick FM\r\n../live\r\nhttps://next.example',
      'https://radio.example/lists/rock.m3u')).toEqual([
      { name: 'Kick FM', url: 'https://radio.example/live' },
      { name: 'next.example', url: 'https://next.example/' },
    ]);
  });
  it('accepts spaced M3U metadata without treating spaced HLS segments as stations', () => {
    expect(parsePlaylist('#EXTM3U\r\n# EXTINF:-1,Omrop Fryslân\r\nhttps://radio.example/fryslan')).toEqual([
      { name: 'Omrop Fryslân', url: 'https://radio.example/fryslan' },
    ]);
    expect(() => parsePlaylist('#EXTM3U\n# EXT-X-TARGETDURATION:5\nhttps://a.example/part.ts')).toThrow('HLS');
  });
  it('pairs PLS titles by index and skips local paths and embedded credentials', () => {
    expect(parsePlaylist('[playlist]\nFile1=file:///song.mp3\nFile2=https://a.example/live\nTitle2=Station\nFile3=http://user:pass@b.example')).toEqual([
      { name: 'Station', url: 'https://a.example/live' },
    ]);
    expect(() => stationUrl('data:audio/wav;base64,')).toThrow();
    expect(() => parsePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:5\nhttps://a.example/part.ts')).toThrow('HLS');
  });
});

it('reuses the first channel for the mono mix and measures peaks from both channels', () => {
  const left = new Float32Array(240);
  const right = new Float32Array(240);
  left[0] = 0.5;
  right[0] = -0.5;
  right[239] = -1;
  const { samples, peaks } = mixForPlayback([left, right]);
  expect(samples).toBe(left);
  expect(samples[0]).toBe(0);
  expect(peaks[0]).toBe(0);
  expect(samples[239]).toBe(-0.5);
  expect(peaks[119]).toBe(0.5);
});

it('holds the latest pulse through gaps without previewing future metrics, even with frame lead', () => {
  const pulses = [1, 2].map(time => ({
    time, bpm: 60 * time, pulseDivisor: 1, pulsePeriod: 1 / time, confidence: 1 / time, beatStrength: time,
  }));
  const cursor = new TimelineCursor({ bpm: 120, events: [], pulses, profile: { ...DEFAULT_DETECTION, style: 'auto' } });
  cursor.reset({ offset: 0 });
  expect(cursor.read(0.99, 0.02, [])).toBeUndefined();
  expect(cursor.read(1, 0, [])).toBe(pulses[0]);
  expect(cursor.read(1.99, 0.02, [])).toBe(pulses[0]);
  expect(cursor.read(2, 0, [])).toBe(pulses[1]);
  expect(cursor.read(3, 0, [])).toBe(pulses[1]);
});

it('delivers prepared hits once, observes the frame lead, and skips stale events on seek and pause', () => {
  const events = [1, 2, 3].map(time => ({ type: 'kick' as const, time, strength: 1 }));
  const cursor = new TimelineCursor({ bpm: 120, events, pulses: [], profile: { ...DEFAULT_DETECTION, style: 'auto' } });
  const queue: AnalyzerEvent[] = [];
  cursor.reset({ offset: 0 });
  cursor.read(0.98, 0.01, queue);
  expect(queue).toEqual([]);
  cursor.read(0.995, 0.01, queue);
  cursor.read(1.02, 0.01, queue);
  expect(queue).toEqual([events[0]]);
  cursor.reset({ offset: 3 });
  cursor.read(3, 0, queue);
  expect(queue).toEqual([events[0], events[2]]);
  cursor.reset({ offset: 1.1 });
  cursor.read(2, 0, queue);
  cursor.reset(null);
  cursor.read(5, 0, queue);
  expect(queue).toEqual([events[0], events[2], events[1]]);
});
