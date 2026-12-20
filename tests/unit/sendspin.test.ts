import { describe, expect, it } from 'vitest';
import type { ServerStateMetadata } from '@sendspin/sendspin-js';
import { hasTrack, mapSdkState, sendspinWebSocketUrl, trackKey } from '../../src/audio/sources/sendspinState';
import { tapPlayerOutput } from '../../src/audio/sources/sendspinOutput';
import { asRepeatMode, deriveBarStatus, favoritesFirst, formatTime, nextRepeatMode, playOption, seekMode, skipMode, statusLabel, withPending, type PendingChange } from '../../src/app/sendspinView';
import type { MaMediaItem, MaPlayerQueue } from '../../src/audio/sources/musicAssistant';

const track: ServerStateMetadata = {
  timestamp: 0,
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  progress: { track_progress: 61000, track_duration: 185000, playback_speed: 1000 },
};

describe('mapSdkState', () => {
  it('maps metadata, controller and group state', () => {
    const patch = mapSdkState({
      isPlaying: true,
      serverState: { metadata: track, controller: { supported_commands: ['play', 'seek'], volume: 40, muted: true, repeat: 'off', shuffle: false, seek_max_ms: 180000 } },
      groupState: { playback_state: 'playing', group_name: 'Living room' },
    });
    expect(patch).toEqual({
      playing: true,
      metadata: track,
      supportedCmds: ['play', 'seek'],
      seekMaxMs: 180000,
      volume: 40,
      muted: true,
      repeat: 'off',
      shuffle: false,
      groupPlayback: 'playing',
      groupName: 'Living room',
    });
  });

  it('takes repeat and shuffle from the controller', () => {
    const patch = mapSdkState({
      isPlaying: true,
      serverState: { metadata: track, controller: { supported_commands: [], volume: 100, muted: false, repeat: 'all', shuffle: false } },
    });
    expect([patch.repeat, patch.shuffle]).toEqual(['all', false]);
  });

  it('clears the track when the server removed the metadata', () => {
    // The SDK deletes keys the server sets to null, so metadata is simply gone
    const patch = mapSdkState({ isPlaying: false, serverState: { controller: { supported_commands: ['play'] } as never }, groupState: {} });
    expect(patch.metadata).toBeNull();
    expect(patch.groupPlayback).toBeNull();
  });

  it('treats a metadata object without title and artist as no track', () => {
    const patch = mapSdkState({ isPlaying: false, serverState: { metadata: { timestamp: 0, album: 'Album' } } });
    expect(hasTrack(patch.metadata)).toBe(false);
    expect(trackKey(patch.metadata)).toBeNull();
  });

  it('has no supported commands, volume or mute without controller state', () => {
    const patch = mapSdkState({ isPlaying: false, serverState: {} });
    expect(patch.supportedCmds).toEqual([]);
    expect(patch.seekMaxMs).toBeNull();
    expect('volume' in patch).toBe(false);
    expect('muted' in patch).toBe(false);
  });
});

describe('sendspinWebSocketUrl', () => {
  const page = 'https://ha.example/api/hassio_ingress/token/?viz=bars';
  it.each([
    ['http://homeassistant.local:8927', 'ws://homeassistant.local:8927/sendspin'],
    ['https://sendspin-demo.example', 'wss://sendspin-demo.example/sendspin'],
    ['sendspin-demo.voltviz.com', 'wss://sendspin-demo.voltviz.com/sendspin'],
    [' host.local:8927/proxy/ ', 'wss://host.local:8927/proxy/sendspin'],
    ['[::1]:8927', 'wss://[::1]:8927/sendspin'],
    ['/proxy/', 'wss://ha.example/proxy/sendspin'],
    ['https://host/proxy/sendspin/', 'wss://host/proxy/sendspin'],
    ['ws://192.168.1.10:8927/sendspin', 'ws://192.168.1.10:8927/sendspin'],
    ['wss://host:8927', 'wss://host:8927/sendspin'],
    [' http://host:8927 ', 'ws://host:8927/sendspin'],
    // The Home Assistant add-on's default: relative to the ingress page
    ['./sendspin-proxy/', 'wss://ha.example/api/hassio_ingress/token/sendspin-proxy/sendspin'],
  ])('%s -> %s', (input, expected) => {
    expect(sendspinWebSocketUrl(input, page)).toBe(expected);
  });
});

describe('tapPlayerOutput', () => {
  it('streams the output gain node of the player when it plays straight to the speakers (Android)', () => {
    const stream = { id: 'tap' };
    const destination = { stream };
    const connected: unknown[] = [];
    const player = {
      scheduler: {
        audioContext: { createMediaStreamDestination: () => destination },
        gainNode: { connect: (node: unknown) => connected.push(node) },
      },
    };
    expect(tapPlayerOutput(player)).toBe(stream);
    expect(connected).toEqual([destination]);
  });

  it('has nothing before the player has its AudioContext, or on an SDK shaped differently', () => {
    expect(tapPlayerOutput({ scheduler: { audioContext: null, gainNode: null } })).toBeNull();
    expect(tapPlayerOutput({})).toBeNull();
    expect(tapPlayerOutput(null)).toBeNull();
  });
});

describe('trackKey', () => {
  it('identifies a track by artist and title', () => {
    expect(trackKey(track)).toBe('Artist\u0000Song');
    expect(trackKey({ timestamp: 0, title: 'Radio 1' })).toBe('\u0000Radio 1');
    expect(trackKey(null)).toBeNull();
  });
});

describe('formatTime', () => {
  it.each([
    [0, '0:00'],
    [999, '0:00'],
    [61000, '1:01'],
    [185000, '3:05'],
    [3679000, '1:01:19'],
    [-5, '0:00'],
    [Number.NaN, '0:00'],
  ])('%s ms -> %s', (ms, text) => {
    expect(formatTime(ms)).toBe(text);
  });
});

describe('deriveBarStatus', () => {
  const base = { reconnectAttempt: 0, metadata: track, groupPlayback: null, playing: false } as const;
  const paused = { ...track, progress: { track_progress: 61000, track_duration: 185000, playback_speed: 0 } };
  const stopped = { ...track, progress: { track_progress: 0, track_duration: 185000, playback_speed: 0 } };

  it.each([
    ['reconnecting wins', { ...base, reconnectAttempt: 2 }, 'reconnecting'],
    ['no track is idle', { ...base, metadata: null }, 'idle'],
    ['cleared fields are idle', { ...base, metadata: { timestamp: 0 } }, 'idle'],
    ['Music Assistant playing', { ...base, metadata: paused, queueState: 'playing' }, 'playing'],
    ['Music Assistant paused', { ...base, queueState: 'paused' }, 'paused'],
    ['Music Assistant idle is stopped', { ...base, queueState: 'idle' }, 'stopped'],
    ['progress running', base, 'playing'],
    ['progress halted mid-track', { ...base, metadata: paused }, 'paused'],
    ['progress halted at the start', { ...base, metadata: stopped }, 'stopped'],
    ['no progress, group playing', { ...base, metadata: { timestamp: 0, title: 'Song' }, groupPlayback: 'playing' as const }, 'playing'],
    ['no progress, stream playing', { ...base, metadata: { timestamp: 0, title: 'Song' }, playing: true }, 'playing'],
    ['no progress, nothing playing', { ...base, metadata: { timestamp: 0, title: 'Song' }, groupPlayback: 'stopped' as const }, 'stopped'],
  ])('%s', (_name, input, status) => {
    expect(deriveBarStatus(input)).toBe(status);
  });

  it('labels the states that need one', () => {
    expect(statusLabel('reconnecting', 3)).toBe('Reconnecting (3/10)…');
    expect(statusLabel('paused', 0)).toBe('Paused');
    expect(statusLabel('stopped', 0)).toBe('Stopped');
    expect(statusLabel('playing', 0)).toBeNull();
    expect(statusLabel('idle', 0)).toBeNull();
  });
});

describe('seekMode & skipMode', () => {
  it('prefers Sendspin, falls back to the Music Assistant queue, never on live streams', () => {
    expect(seekMode({ supportedCmds: ['seek'], durationMs: 185000, maQueue: true })).toBe('sendspin');
    expect(seekMode({ supportedCmds: ['play'], durationMs: 185000, maQueue: true })).toBe('ma');
    expect(seekMode({ supportedCmds: ['play'], durationMs: 185000, maQueue: false })).toBeNull();
    expect(seekMode({ supportedCmds: ['seek'], durationMs: 0, maQueue: true })).toBeNull();

    expect(skipMode({ supportedCmds: ['seek_relative'], durationMs: 185000, maQueue: true })).toBe('sendspin');
    expect(skipMode({ supportedCmds: ['play'], durationMs: 185000, maQueue: true })).toBe('ma');
    expect(skipMode({ supportedCmds: ['play'], durationMs: 185000, maQueue: false })).toBeNull();
    expect(skipMode({ supportedCmds: ['seek_relative'], durationMs: 0, maQueue: true })).toBeNull();
  });
});

describe('shuffle and repeat', () => {
  it('cycles repeat off → all → one → off', () => {
    expect(nextRepeatMode('off')).toBe('all');
    expect(nextRepeatMode('all')).toBe('one');
    expect(nextRepeatMode('one')).toBe('off');
    expect(asRepeatMode('ALL')).toBe('off');
    expect(asRepeatMode(undefined)).toBe('off');
  });

  it('shows a change until the server sends new state or reports another value', () => {
    const before = { title: 'Song' };
    const pending: PendingChange<boolean> = { value: true, base: false, revision: before };
    // Music Assistant has not sent anything since the click
    expect(withPending(false, before, pending)).toBe(true);
    // The server sent new state: that is what it has now, whatever it is
    expect(withPending(false, { title: 'Next song' }, pending)).toBe(false);
    expect(withPending(true, { title: 'Next song' }, pending)).toBe(true);
    // The server reported a different value on the same state
    const repeat: PendingChange<string> = { value: 'all', base: 'off', revision: before };
    expect(withPending('one', before, repeat)).toBe('one');
    expect(withPending('off', before, null)).toBe('off');
  });
});

describe('playOption', () => {
  const item = { queue_id: 'q', queue_item_id: 'i', name: 'Song' };
  it('avoids destructive replace while unresolved, replaces empty queues, and keeps active queues', () => {
    expect(playOption(undefined)).toBe('play');
    expect(playOption(null)).toBe('replace');
    expect(playOption({ queue_id: 'q', active: true, items: 0 })).toBe('replace');
    expect(playOption({ queue_id: 'q', active: true, items: 3, current_item: null })).toBe('replace');
    expect(playOption({ queue_id: 'q', active: true, items: 3, current_item: item } as MaPlayerQueue)).toBe('play');
  });
});

describe('favoritesFirst', () => {
  const item = (uri: string): MaMediaItem => ({ item_id: uri, provider: 'library', name: uri, uri, media_type: 'playlist' });
  it('lists favorites first and every item once', () => {
    const result = favoritesFirst([item('b')], [item('a'), item('b'), item('c')]);
    expect(result.map(i => i.uri)).toEqual(['b', 'a', 'c']);
  });
});
