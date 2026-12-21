/**
 * Sendspin playback state as the app sees it, and the mapping from the SDK's state. Kept free of
 * the SDK runtime (type imports only) so the unit tests can load it without a browser.
 */
import type { ControllerCommand, ControllerCommands, GroupUpdatePayload, ServerStateMetadata, ServerStatePayload } from '@sendspin/sendspin-js';

// The SDK types the rest of the app uses, so only the Sendspin source modules depend on the SDK
export type { ControllerCommand, ControllerCommands, ServerStateMetadata };

export type RepeatMode = 'off' | 'one' | 'all';

export type SendspinState = {
  delayMs: number;
  pairing: "pending" | "started" | null;
  pairingCode: string | null;
  retryPaused: boolean;
  active: boolean;
  /** The local audio stream is running (stream/start … stream/end), not the group's state. */
  playing: boolean;
  metadata: ServerStateMetadata | null;
  supportedCmds: string[];
  /** Group controller volume (0–100). */
  volume: number;
  /** Group controller mute state. */
  muted: boolean;
  /** This browser player's own volume (0–100), distinct from group volume when grouped. */
  localVolume: number;
  /** This browser player's own mute state. */
  localMuted: boolean;
  repeat: RepeatMode | null;
  shuffle: boolean | null;
  /** The group's playback state. Sendspin has no "paused": a paused group reports 'stopped'. */
  groupPlayback: 'playing' | 'stopped' | null;
  groupName: string | null;
  /** Reconnect attempt in progress, 0 while connected. */
  reconnectAttempt: number;
  /** Furthest position the server accepts for a seek, when it supports seeking. */
  seekMaxMs: number | null;
  /** The Sendspin client id, which Music Assistant uses as player id and queue id. */
  playerId: string | null;
};

export const initialSendspinState: SendspinState = {
  delayMs: 0, pairing: null, pairingCode: null, retryPaused: false,
  active: false,
  playing: false,
  metadata: null,
  supportedCmds: [],
  volume: 100,
  muted: false,
  localVolume: 100,
  localMuted: false,
  repeat: null,
  shuffle: null,
  groupPlayback: null,
  groupName: null,
  reconnectAttempt: 0,
  seekMaxMs: null,
  playerId: null,
};

export const SENDSPIN_RECONNECT_ATTEMPTS = 10;

/** Bare server names default to HTTPS. Keep explicit schemes and add-on proxy paths. */
export function normalizeSendspinUrl(input: string): string {
  const url = input.trim();
  if (!url || /^(?:[a-z][a-z\d+.-]*:\/\/|\.{0,2}\/)/i.test(url)) return url;
  return `https://${url}`;
}

/**
 * The WebSocket URL of a Sendspin server, from what people enter or the Home Assistant add-on
 * configures: an http(s) or ws(s) URL, or a path relative to the page (`./sendspin-proxy/`).
 * The endpoint is `/sendspin` below the given path, unless the path already ends with it.
 */
export function sendspinWebSocketUrl(serverUrl: string, pageUrl: string): string {
  const url = new URL(normalizeSendspinUrl(serverUrl), pageUrl);
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const path = url.pathname.replace(/\/+$/, '');
  return `${secure ? 'wss:' : 'ws:'}//${url.host}${path.endsWith('/sendspin') ? path : `${path}/sendspin`}`;
}

export type TrackProgress ={ positionMs: number; durationMs: number; playbackSpeed: number };

/** What the UI drives: the live Sendspin connection, or the development fake. */
export interface SendspinSession {
  /** Returns false when the command could not be sent (unsupported, not connected). */
  command<T extends ControllerCommand>(command: T, params?: ControllerCommands[T]): boolean;
  seek(positionMs: number): boolean;
  seekRelative(offsetMs: number): boolean;
  setLocalVolume(volume: number): void;
  setLocalMuted(muted: boolean): void;
  setSilent(silent: boolean): void;
  setSync(sync: boolean): void;
  setDelay(ms: number): void;
  leaveGroup(): void;
  retry(): void;
  allowPairing(): void;
  cancelPairing(): void;
  diagnostics(): SendspinDiagnostics | null;
  /** Real-time position of the current track, or null when unknown. */
  readonly trackProgress: TrackProgress | null;
  cleanup(): void;
}

/** The part of the SDK's onStateChange argument the app uses. */
export type SdkState = {
  isPlaying: boolean;
  volume?: number;
  muted?: boolean;
  serverState?: ServerStatePayload;
  groupState?: GroupUpdatePayload;
};

export function mapSdkState(state: SdkState): Partial<SendspinState> {
  const controller = state.serverState?.controller;
  // Always take what is there now: the SDK deletes the keys the server clears, so skipping a
  // missing value would keep the previous track on screen after the queue ends.
  const metadata = state.serverState?.metadata ?? null;
  const patch: Partial<SendspinState> = {
    playing: state.isPlaying,
    metadata,
    supportedCmds: controller?.supported_commands ?? [],
    repeat: controller?.repeat ?? null,
    shuffle: controller?.shuffle ?? null,
    seekMaxMs: typeof controller?.seek_max_ms === 'number' ? controller.seek_max_ms : null,
    groupPlayback: state.groupState?.playback_state ?? null,
    groupName: state.groupState?.group_name ?? null,
  };
  if (controller?.volume !== undefined) patch.volume = controller.volume;
  if (controller?.muted !== undefined) patch.muted = controller.muted;
  if (state.volume !== undefined) patch.localVolume = state.volume;
  if (state.muted !== undefined) patch.localMuted = state.muted;
  return patch;
}

export const hasTrack = (m: ServerStateMetadata | null | undefined): boolean => !!(m?.title || m?.artist);

/** Identifies the current track, or null when nothing is loaded. */
export const trackKey = (m: ServerStateMetadata | null | undefined): string | null =>
  m && hasTrack(m) ? `${m.artist ?? ''}\u0000${m.title ?? ''}` : null;

export type SendspinPreferences = {
  name: string;
  silent: boolean;
  keepAwake: boolean;
  sync: boolean;
};

export function readPreferences(): SendspinPreferences {
  const defaults = { name: 'VoltViz', silent: false, keepAwake: false, sync: true };
  try {
    const data = JSON.parse(localStorage.getItem('voltviz:sendspinOptions') ?? '{}');
    return {
      name: typeof data.name === 'string' ? data.name.slice(0, 60) : defaults.name,
      silent: data.silent === true,
      keepAwake: data.keepAwake === true,
      sync: data.sync !== false,
    };
  } catch { return defaults; }
}

export function lastSendspinServer(): string {
  try { return localStorage.getItem('voltviz:sendspinServer') ?? ''; }
  catch { return ''; }
}

export function rememberServer(address: string) {
  try {
    const url = new URL(normalizeSendspinUrl(address));
    // Keep credentials, query strings and Home Assistant ingress paths out of storage.
    if (!/^(wss?|https?):$/.test(url.protocol) || url.pathname.includes('/hassio_ingress/')) return;
    localStorage.setItem('voltviz:sendspinServer', url.origin + (url.pathname === '/' ? '' : url.pathname));
  } catch { /* Relative add-on URL or unavailable storage. */ }
}

export type SendspinDiagnostics = {
  format: string;
  synced: boolean;
  syncErrorMs: number;
  outputLatencyMs: number;
  resyncCount: number;
};
