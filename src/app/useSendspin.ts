/**
 * The Sendspin connection as the app uses it: the session and its state, the Music Assistant
 * API (and active queue) that comes with it inside the Home Assistant add-on, browser media
 * session wiring, and the commands of the Sendspin bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  hasTrack,
  readPreferences,
  rememberServer,
  type SendspinPreferences,
  initialSendspinState,
  trackKey,
  type ControllerCommand,
  type ControllerCommands,
  type SendspinSession,
  type SendspinState,
} from '../audio/sources/sendspinState';
import { discoverMusicAssistant, pickImage, type MaEndpoint, type MusicAssistantApi } from '../audio/sources/musicAssistant';
import { removeUrlParam } from './useAppState';
import { useMaPermissions, useMaQueue, useMaStatus } from './useMusicAssistant';

interface SendspinEvents {
  /** The audio to visualize; null when the connection is gone for good. */
  onStream(stream: MediaStream | null): void;
  onError(message: string | null): void;
  /** The server activated the player: the connect dialog can close. */
  onActivated(): void;
}

export function useSendspin(dialogOpen: boolean, events: SendspinEvents) {
  const [client, setClient] = useState<typeof import('../audio/sources/sendspin') | null>(null);
  const [state, setState] = useState<SendspinState>(initialSendspinState);
  const [preferences, setPreferences] = useState(readPreferences);
  const [connecting, setConnecting] = useState(false);
  // Music Assistant's API, only inside the Home Assistant add-on
  const [ma, setMa] = useState<MusicAssistantApi | null>(null);
  const maStatus = useMaStatus(ma);
  const maEndpointRef = useRef<MaEndpoint | null | undefined>(undefined);
  const sessionRef = useRef<SendspinSession | null>(null);
  const eventsRef = useRef(events);
  eventsRef.current = events;

  const update = useCallback((patch: Partial<SendspinState>) => setState(prev => ({ ...prev, ...patch })), []);

  // Load Sendspin and pre-discover ma-config.json before Connect so player.unlock() stays
  // synchronous inside the click handler on mobile browsers.
  useEffect(() => {
    if (!dialogOpen) return;
    let active = true;
    if (!client) {
      import('../audio/sources/sendspin').then(module => {
        if (active) setClient(module);
      }, () => {
        if (active) eventsRef.current.onError('Could not load Sendspin. Check your connection and reload VoltViz.');
      });
    }
    if (maEndpointRef.current === undefined) {
      void discoverMusicAssistant().then(endpoint => {
        if (active) maEndpointRef.current = endpoint;
      });
    }
    return () => { active = false; };
  }, [dialogOpen, client]);

  // development / tests only: window.__voltvizSendspin drives the Sendspin bar without a server
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    import('./sendspinDev').then(m => {
      if (!cancelled) dispose = m.installSendspinDevApi({ sendspinRef: sessionRef, setSendspin: setState, setMa });
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  useEffect(() => () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    session?.cleanup();
  }, []);

  const reset = () => {
    setConnecting(false);
    setState(initialSendspinState);
    setMa(null);
    removeUrlParam('sendspin');
  };

  /** Disconnect (idempotent). The stream that was being visualized is left to the caller. */
  const disconnect = () => {
    sessionRef.current?.cleanup();
    sessionRef.current = null;
    reset();
  };

  const connect = async (serverUrl: string) => {
    if (!client) return;
    if (sessionRef.current) {
      sessionRef.current.cleanup();
      sessionRef.current = null;
      setMa(null);
      setState(initialSendspinState);
      eventsRef.current.onStream(null);
    }
    const controller = new client.SendspinController({
      onStream: stream => { if (sessionRef.current === controller) eventsRef.current.onStream(stream); },
      onState: patch => { if (sessionRef.current === controller) update(patch); },
      onError: message => { if (sessionRef.current === controller) eventsRef.current.onError(message); },
      onConnecting: value => { if (sessionRef.current === controller) setConnecting(value); },
      onActivated: () => {
        if (sessionRef.current !== controller) return;
        rememberServer(serverUrl);
        eventsRef.current.onActivated();
      },
      onClosed: () => {
        // A newer source (or controller) has already taken over: leave its stream alone
        if (sessionRef.current !== controller) return;
        sessionRef.current = null;
        reset();
        // The connection is gone for good: back to the source selection instead of a dead stream
        eventsRef.current.onStream(null);
      },
      onMusicAssistant: maClient => {
        if (sessionRef.current === controller) setMa(maClient);
      },
    }, preferences);
    sessionRef.current = controller;
    await controller.connect(serverUrl, maEndpointRef.current);
  };

  const command = useCallback(<T extends ControllerCommand>(name: T, params?: ControllerCommands[T]) =>
    sessionRef.current?.command(name, params) ?? false, []);
  const seek = useCallback((positionMs: number) => sessionRef.current?.seek(positionMs) ?? false, []);
  const seekRelative = useCallback((offsetMs: number) => sessionRef.current?.seekRelative(offsetMs) ?? false, []);
  const changePreferences = (patch: Partial<SendspinPreferences>) => {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    if (patch.silent !== undefined) sessionRef.current?.setSilent(patch.silent);
    if (patch.sync !== undefined) sessionRef.current?.setSync(patch.sync);
    try { localStorage.setItem('voltviz:sendspinOptions', JSON.stringify(next)); }
    catch { /* Session-only settings if storage is blocked. */ }
  };
  const diagnostics = useCallback(() => sessionRef.current?.diagnostics() ?? null, []);
  const wakeStatus = useScreenWakeLock(state.active && preferences.keepAwake);
  const output = {
    preferences, changePreferences, diagnostics, wakeStatus,
    setLocalVolume: (volume: number) => sessionRef.current?.setLocalVolume(volume),
    setLocalMuted: (muted: boolean) => sessionRef.current?.setLocalMuted(muted),
    setDelay: (ms: number) => sessionRef.current?.setDelay(ms),
    leaveGroup: () => sessionRef.current?.leaveGroup(),
    retry: () => sessionRef.current?.retry(),
    allowPairing: () => sessionRef.current?.allowPairing(),
    cancelPairing: () => sessionRef.current?.cancelPairing(),
  };
  // Stable, so the progress bar's timer isn't restarted on every render
  const getProgress = useCallback(() => sessionRef.current?.trackProgress ?? null, []);

  // Lifted here so both SendspinBar and the artwork fallback (all visualizers) share one queue subscription
  const refreshKey = `${trackKey(state.metadata) ?? ''}\u0000${state.groupName ?? ''}`;
  const { queue, ready: maReady } = useMaQueue(ma, state.playerId, { refreshKey });
  const maPermissions = useMaPermissions(ma);

  // Music Assistant's artwork URLs point at its own port (http://<host>:8095), which an https://
  // page can't load and a phone away from home can't reach: rewrite through ingress. Also fall
  // back to the MA queue item's image when Sendspin omits `artwork_url` (Sendspin/spec#388).
  const metadata = useMemo(() => {
    if (!state.metadata || !ma) return state.metadata;
    const artwork = state.metadata.artwork_url;
    if (artwork) {
      const local = ma.localImageUrl(artwork);
      return local === artwork ? state.metadata : { ...state.metadata, artwork_url: local };
    }
    if (!hasTrack(state.metadata) || !queue?.current_item) return state.metadata;
    const fallback = ma.imageUrl(pickImage(queue.current_item), 512);
    return fallback ? { ...state.metadata, artwork_url: fallback } : state.metadata;
    // maStatus: the rewrite needs Music Assistant's base_url from its handshake
  }, [state.metadata, ma, maStatus, queue?.current_item]);
  const shown = useMemo(() => (metadata === state.metadata ? state : { ...state, metadata }), [state, metadata]);

  // Update the OS timeline on a new position, and once clock sync catches up.
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms?.setPositionState || !shown.active) return;
    const publish = () => {
      const p = shown.reconnectAttempt ? null : getProgress();
      try {
        if (!p || p.durationMs <= 0) ms.setPositionState();
        else {
          ms.playbackState = p.playbackSpeed > 0 ? 'playing' : 'paused';
          ms.setPositionState({
            duration: p.durationMs / 1000, playbackRate: p.playbackSpeed || 1,
            position: Math.min(p.durationMs, Math.max(0, p.positionMs)) / 1000,
          });
        }
      } catch { /* Some browsers implement only part of Media Session. */ }
    };
    publish();
    const timer = window.setInterval(publish, 5000);
    return () => {
      window.clearInterval(timer);
      try { ms.setPositionState(); } catch { /* unsupported */ }
    };
  }, [shown.active, shown.metadata, shown.reconnectAttempt, getProgress]);

  // Wire browser MediaSession metadata & hardware media keys while Sendspin is active
  useEffect(() => {
    const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined;
    if (!ms || !shown.active) return;
    if (typeof MediaMetadata !== 'undefined' && shown.metadata && hasTrack(shown.metadata)) {
      ms.metadata = new MediaMetadata({
        title: shown.metadata.title ?? '',
        artist: shown.metadata.artist ?? '',
        album: shown.metadata.album ?? '',
        artwork: shown.metadata.artwork_url ? [{ src: shown.metadata.artwork_url }] : [],
      });
    } else {
      ms.metadata = null;
    }
    const setHandler = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, fn); } catch { /* unsupported action in this browser */ }
    };
    const cmds = shown.reconnectAttempt ? [] : shown.supportedCmds;
    setHandler('play', cmds.includes('play') ? () => { command('play'); } : null);
    setHandler('pause', cmds.includes('pause') ? () => { command('pause'); } : null);
    setHandler('stop', cmds.includes('stop') ? () => { command('stop'); } : null);
    setHandler('previoustrack', cmds.includes('previous') ? () => { command('previous'); } : null);
    setHandler('nexttrack', cmds.includes('next') ? () => { command('next'); } : null);
    setHandler('seekbackward', cmds.includes('seek_relative') ? (d) => { seekRelative(-((d.seekOffset ?? 15) * 1000)); } : null);
    setHandler('seekforward', cmds.includes('seek_relative') ? (d) => { seekRelative((d.seekOffset ?? 15) * 1000); } : null);
    setHandler('seekto', cmds.includes('seek') ? (d) => { if (typeof d.seekTime === 'number') seek(Math.min(d.seekTime * 1000, shown.seekMaxMs ?? Infinity)); } : null);
    return () => {
      for (const action of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]) {
        setHandler(action, null);
      }
    };
  }, [shown.active, shown.metadata, shown.supportedCmds, shown.reconnectAttempt, shown.seekMaxMs, command, seek, seekRelative]);

  return {
    state: shown,
    ready: !!client,
    connecting,
    ma,
    maReady,
    queue,
    maPermissions,
    connect,
    disconnect,
    command,
    seek,
    seekRelative,
    output,
    getProgress,
    update,
  };
}

/**
 * Calls `onChange` when Sendspin (Music Assistant) reports another track, which is exact where
 * detecting the change from the audio is not. A cleared track (queue ended, stopped) is not a
 * change: A → nothing → B counts once.
 */
export function useTrackChange(state: SendspinState, onChange: () => void): void {
  const track = trackKey(state.metadata);
  const lastTrack = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (!state.active) {
      lastTrack.current = null;
      return;
    }
    if (!track) return;
    if (lastTrack.current !== null && track !== lastTrack.current) onChangeRef.current();
    lastTrack.current = track;
  }, [track, state.active]);
}

export type SendspinOutputControls = ReturnType<typeof useSendspin>['output'];

function useScreenWakeLock(enabled: boolean) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!enabled || !navigator.wakeLock) return;
    let lock: WakeLockSentinel | undefined;
    let cancelled = false;
    let pending = false;
    const request = async () => {
      if (document.hidden || pending || (lock && !lock.released)) return;
      pending = true;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (cancelled || document.hidden) { await next.release(); return; }
        lock = next;
        setHeld(true);
        next.addEventListener('release', () => {
          if (!cancelled && lock === next) setHeld(false);
        }, { once: true });
      } catch { if (!cancelled) setHeld(false); }
      finally { pending = false; }
    };
    void request();
    document.addEventListener('visibilitychange', request);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', request);
      void lock?.release().catch(() => {});
      setHeld(false);
    };
  }, [enabled]);
  return !navigator.wakeLock ? 'unsupported' : held ? 'active' : 'inactive';
}
