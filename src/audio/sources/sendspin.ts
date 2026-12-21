/**
 * Sendspin (Music Assistant) audio source: activation handshake, activation timeout,
 * reconnects, the prefixed identity storage, authenticated Ingress proxy transport, and the
 * Music Assistant API connection that comes with it inside the Home Assistant add-on.
 */
import { loadSendspinClientIdentity, SendspinPlayer } from '@sendspin/sendspin-js';
import type { ControllerCommand, ControllerCommands, SendspinPlayerConfig, SendspinStorage } from '@sendspin/sendspin-js';
import {
  configurePlayerInMA,
  discoverMusicAssistant,
  MusicAssistantClient,
  pairWebPlayerInMA,
  type MaEndpoint,
  type MusicAssistantApi,
} from './musicAssistant';
import { isAddonProxyUrl, MaSendspinProxySocket } from './maSendspinSocket';
import {
  initialSendspinState,
  mapSdkState,
  SENDSPIN_RECONNECT_ATTEMPTS,
  sendspinWebSocketUrl,
  type SendspinSession,
  type SendspinPreferences,
  type SendspinState,
  type TrackProgress,
} from './sendspinState';
import { splitPlayerOutput } from './sendspinOutput';

// The Sendspin SDK persists its identity keypair (whose public key is the
// client id, which Music Assistant uses as the player id) under bare
// localStorage keys such as `sendspin-identity-sk`. Music Assistant's own
// frontend uses the same SDK with the same defaults, and under Home Assistant
// Ingress both apps are same-origin, so without a prefix they share one
// identity and collapse into a single MA player whose name flips between
// "VoltViz" and MA's web player on every (re)connect. Prefixing every key
// gives VoltViz its own, still persistent, identity. Access is guarded so a
// throwing localStorage (sandboxed iframe, private mode, quota) degrades to a
// per-session identity instead of failing player construction.
const SENDSPIN_STORAGE_PREFIX = 'voltviz:';
const sendspinStorage: SendspinStorage = {
  getItem: (key) => {
    try {
      return window.localStorage.getItem(SENDSPIN_STORAGE_PREFIX + key);
    } catch (err) {
      console.warn('VoltViz: localStorage unavailable, Sendspin identity will not persist', err);
      return null;
    }
  },
  setItem: (key, value) => {
    try {
      window.localStorage.setItem(SENDSPIN_STORAGE_PREFIX + key, value);
    } catch (err) {
      console.warn('VoltViz: localStorage unavailable, Sendspin identity will not persist', err);
    }
  },
};

export interface SendspinCallbacks {
  /** The audio stream to visualize (may be called repeatedly with the same stream). */
  onStream(stream: MediaStream): void;
  onState(patch: Partial<SendspinState>): void;
  onError(message: string | null): void;
  onConnecting(connecting: boolean): void;
  /** The server activated the player: the connect dialog can close. */
  onActivated(): void;
  /** Initial connection failure or a session that can no longer authenticate. */
  onClosed(): void;
  /** Music Assistant's API became available (inside the Home Assistant add-on), or went away. */
  onMusicAssistant?(ma: MusicAssistantApi | null): void;
}

export class SendspinController implements SendspinSession {
  private player: SendspinPlayer | null = null;
  private proxySocket: MaSendspinProxySocket | null = null;
  private audio: HTMLAudioElement | null = null;
  private output: ReturnType<typeof splitPlayerOutput> | null = null;
  private pairing = false;
  private recovering = false;
  private watchdog: number | null = null;
  private graceUntil = 0;
  private activated = false;
  private activationTimeout: number | null = null;
  private ma: MusicAssistantClient | null = null;
  /** Bumped by cleanup() so async lookups/fallbacks still under way are dropped. */
  private sessionSeq = 0;
  private readonly cb: SendspinCallbacks;

  constructor(callbacks: SendspinCallbacks, private preferences: SendspinPreferences) {
    this.cb = callbacks;
  }

  get connected(): boolean {
    return this.player !== null;
  }

  async connect(serverUrl: string, prediscoveredMa?: MaEndpoint | null): Promise<void> {
    const cb = this.cb;
    const seq = ++this.sessionSeq;
    try {
      const audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      (audioEl as any).playsInline = true;
      this.audio = audioEl;

      const identity = loadSendspinClientIdentity(sendspinStorage);
      const useMaProxy = !!(
        prediscoveredMa?.sendspinUrl
        && prediscoveredMa.ingressClientKey
        && isAddonProxyUrl(serverUrl)
      );

      cb.onConnecting(true);
      const directUrl = sendspinWebSocketUrl(serverUrl, window.location.href);
      const endpoint = useMaProxy ? prediscoveredMa : null;
      const socket = new MaSendspinProxySocket(endpoint?.sendspinUrl ?? directUrl, {
        ingressClientKey: endpoint?.ingressClientKey,
        fallbackUrl: endpoint ? directUrl : undefined,
        clientId: identity.clientId,
        maxAttempts: SENDSPIN_RECONNECT_ATTEMPTS,
        onReconnecting: attempt => {
          this.recovering = true;
          this.pairing = false;
          cb.onState({ pairing: null, pairingCode: null });
          this.clearActivationTimeout();
          cb.onState({ reconnectAttempt: attempt, retryPaused: false });
        },
        onReconnected: () => this.armActivationTimeout(seq),
        onProtocolClose: () => {
          // Let the SDK finish handling the frame before destroying its player.
          queueMicrotask(() => {
            if (seq !== this.sessionSeq || socket !== this.proxySocket) return;
            cb.onError('Sendspin ended the session. Check the server and pairing settings, then reconnect.');
            this.cleanup();
            cb.onClosed();
          });
        },
        onExhausted: () => {
          if (socket.authDenied || !this.activated) {
            cb.onError(socket.authDenied ? 'Music Assistant denied Sendspin access.' : 'Sendspin could not connect.');
            this.cleanup();
            cb.onClosed();
            return;
          }
          cb.onState({ retryPaused: true, reconnectAttempt: SENDSPIN_RECONNECT_ATTEMPTS });
        },
      });
      this.proxySocket = socket;
      const player = this.createPlayer(audioEl, socket);
      this.player = player;
      // Unlock synchronously in the gesture, then split before any packets can arrive.
      const unlocked = player.unlock();
      const maPromise = isAddonProxyUrl(serverUrl) ? this.startMusicAssistant(seq, prediscoveredMa) : Promise.resolve(null);
      await unlocked;
      if (seq !== this.sessionSeq) return;
      this.output = splitPlayerOutput(player, this.preferences.silent);
      this.output.setVolume(player.volume, player.muted);
      cb.onState({ delayMs: this.output.syncDelayMs });
      // Adopt before opening so even synchronous construction failures reach the SDK.
      const opening = player.connect();
      socket.start();
      try {
        await opening;
      } catch {
        throw new Error(socket.authDenied
          ? 'Music Assistant denied Sendspin access for this session.'
          : 'Could not reach Sendspin. Check your server address and network connection.');
      }
      if (seq !== this.sessionSeq || !this.player) return;
      window.addEventListener('online', this.wake);
      document.addEventListener('visibilitychange', this.wake);
      this.watchdog = window.setInterval(() => {
        if (!document.hidden && Date.now() >= this.graceUntil && this.activated && !this.recovering && !this.pairing) {
          this.proxySocket?.checkConnection();
        }
      }, 15000);

      // Kick-start playback on mobile where autoplay may be blocked
      audioEl.play().catch(() => {});
      cb.onError(null);

      // Pair the web player over MA 2.11's API once connected (idempotent, works for all roles).
      const activePlayer = this.player;
      void maPromise.then(ma => {
        if (!ma || seq !== this.sessionSeq || this.player !== activePlayer) return;
        const token = activePlayer.pairingToken;
        if (token) void pairWebPlayerInMA(ma, token);
      });

      if (!this.pairing && !this.activated) this.armActivationTimeout(seq);
    } catch (err: any) {
      if (seq !== this.sessionSeq) return;
      cb.onError(err?.message || 'Failed to connect to Sendspin server');
      this.cleanup();
      cb.onClosed();
    }
  }

  private createPlayer(audioEl: HTMLAudioElement, proxySocket: MaSendspinProxySocket): SendspinPlayer {
    const cb = this.cb;
    const seq = this.sessionSeq;
    const baseConfig: SendspinPlayerConfig = {
      audioElement: audioEl,
      webSocket: proxySocket as unknown as WebSocket,
      clientName: this.preferences.name.trim() || 'VoltViz',
      softwareVersion: __APP_VERSION__,
      useHardwareVolume: true,
      onDelayCommand: ms => this.applyDelay(ms),
      // Music Assistant only treats a client as a standalone web player when
      // product_name is one of its known web/app values ("Web Browser",
      // "Web Player", "Mobile Application", "PWA"). Anything else is
      // classified as a PROTOCOL endpoint and wrapped in a hidden
      // auto-created "universal player", making VoltViz unusable in MA.
      productName: 'Web Player',
      // Own key namespace so VoltViz never shares its Sendspin identity (and
      // thus its MA player id) with the Music Assistant web player when both
      // run same-origin under HA Ingress. See sendspinStorage above.
      storage: sendspinStorage,
      correctionMode: this.preferences.sync ? 'sync' : 'quality-local',
      onPairingCode: code => {
        if (seq === this.sessionSeq) cb.onState({ pairingCode: code });
      },
      onPairing: (event, reason) => {
        if (seq !== this.sessionSeq) return;
        this.pairing = event === 'started' || event === 'pending';
        if (event === 'started' || event === 'pending') {
          this.clearActivationTimeout();
          cb.onError(null);
          cb.onState({ pairing: event });
        } else {
          cb.onState({ pairing: null, pairingCode: null });
          if (event === 'aborted' && reason !== 'user_cancelled' && reason !== 'superseded') {
            cb.onError(reason === 'attempt_timeout' ? 'Pairing timed out. Try again on your server.'
              : 'Pairing failed. Check the code and try again on your server.');
          }
          if (!this.activated || this.recovering) this.armActivationTimeout(seq);
        }
      },
      onStateChange: state => {
        if (seq !== this.sessionSeq || proxySocket !== this.proxySocket) return;
        this.output?.setVolume(state.volume, state.muted);
        const local = { localVolume: state.volume, localMuted: state.muted };
        if (this.activated && !this.player?.isConnected) {
          cb.onState(this.recovering ? local : { ...local, reconnectAttempt: 1 });
          this.recovering = true;
          return;
        }
        const ready = !!state.serverState && Object.keys(state.serverState).length > 0;
        // A player-only server can report its group with no controller or metadata.
        const registered = ready || !!state.groupState?.group_id;
        if (this.recovering && !registered) {
          cb.onState(local);
          return;
        }
        if (registered && (!this.activated || this.recovering)) {
          this.recovering = false;
          this.clearActivationTimeout();
          proxySocket.activated();
          cb.onState({ reconnectAttempt: 0, retryPaused: false });
        }
        if (registered && !this.activated) {
          this.activated = true;
          this.clearActivationTimeout();
          cb.onConnecting(false);
          cb.onError(null);
          const clientId = this.player?.clientId ?? null;
          cb.onState({ active: true, playerId: clientId });
          cb.onActivated();
          if (this.output) cb.onStream(this.output.stream);
          if (this.ma && clientId) void configurePlayerInMA(this.ma, clientId);
        }
        cb.onState(mapSdkState(state));
        if (state.isPlaying && audioEl.paused) audioEl.play().catch(() => {});
      },
    };
    return new SendspinPlayer(baseConfig);
  }

  private armActivationTimeout(seq: number): void {
    this.clearActivationTimeout();
    // A handshake failure after the socket opens closes it again without any
    // callback, so give the server a bounded window to activate the player.
    this.activationTimeout = window.setTimeout(() => {
      this.activationTimeout = null;
      if (seq !== this.sessionSeq || this.pairing) return;
      if (this.recovering) {
        this.proxySocket?.restart();
      } else if (!this.activated) {
        this.cb.onError('The Sendspin server did not activate this player. Check the address and pairing settings.');
        this.cleanup();
        this.cb.onClosed();
      }
    }, 10000);
  }

  command<T extends ControllerCommand>(command: T, params?: ControllerCommands[T]): boolean {
    if (!this.player || this.recovering) return false;
    try {
      // Throws when the server does not list the command as supported
      this.player.sendCommand(command, params as never);
      return true;
    } catch (err) {
      console.warn(`VoltViz: Sendspin command '${command}' failed`, err);
      return false;
    }
  }

  seek(positionMs: number): boolean {
    return this.command('seek', { position_ms: Math.max(0, Math.round(positionMs)) });
  }

  seekRelative(offsetMs: number): boolean {
    return this.command('seek_relative', { offset_ms: Math.round(offsetMs) });
  }

  setLocalVolume(volume: number): void {
    this.player?.setVolume(Math.max(0, Math.min(100, Math.round(volume))));
  }

  setLocalMuted(muted: boolean): void {
    this.player?.setMuted(muted);
  }

  get trackProgress(): TrackProgress | null {
    // Before the clock is synced the SDK's extrapolation is meaningless
    if (!this.player || !this.activated || this.recovering || !this.player.timeSyncInfo.synced) return null;
    return this.player.trackProgress;
  }

  private wake = () => {
    if (!this.activated || document.hidden || this.pairing) return;
    // Allow a full clock exchange after the browser unthrottles timers.
    this.graceUntil = Date.now() + 12000;
    this.proxySocket?.retry();
  };

  retry() { this.proxySocket?.retry(); }

  setSilent(silent: boolean) {
    this.preferences = { ...this.preferences, silent };
    this.output?.setSilent(silent);
  }

  setSync(sync: boolean) {
    this.preferences = { ...this.preferences, sync };
    this.player?.setCorrectionMode(sync ? 'sync' : 'quality-local');
  }

  private applyDelay(ms: number) {
    this.output?.setDelay(ms);
    this.cb.onState({ delayMs: ms });
  }

  setDelay(ms: number) {
    if (!Number.isFinite(ms)) return;
    const value = Math.max(0, Math.min(5000, Math.round(ms)));
    this.player?.setSyncDelay(value);
    this.applyDelay(value);
  }

  leaveGroup() { this.player?.leaveGroup(); }
  allowPairing() {
    this.player?.releasePairingHold();
    this.player?.openPairingWindow();
  }
  cancelPairing() { this.player?.cancelPairing(); }

  diagnostics() {
    if (!this.player?.isConnected || this.recovering) return null;
    const f = this.player.currentFormat;
    const { syncErrorMs, outputLatencyMs, resyncCount } = this.player.syncInfo;
    return {
      format: f ? [f.codec.toUpperCase(), (f.sample_rate / 1000) + ' kHz', f.channels + ' ch', f.bit_depth + ' bit'].join(' · ') : 'No stream',
      synced: this.player.timeSyncInfo.synced,
      syncErrorMs, outputLatencyMs, resyncCount,
    };
  }

  private async startMusicAssistant(seq: number, prediscovered?: MaEndpoint | null): Promise<MusicAssistantClient | null> {
    const endpoint = prediscovered !== undefined ? prediscovered : await discoverMusicAssistant();
    if (!endpoint || seq !== this.sessionSeq || !this.player) return null;
    const ma = new MusicAssistantClient(endpoint);
    this.ma = ma;
    ma.connect();
    this.cb.onMusicAssistant?.(ma);
    if (this.activated && this.player.clientId) {
      void configurePlayerInMA(ma, this.player.clientId);
    }
    return ma;
  }

  private clearActivationTimeout(): void {
    if (this.activationTimeout !== null) {
      window.clearTimeout(this.activationTimeout);
      this.activationTimeout = null;
    }
  }

  /** Disconnect and release everything (idempotent). */
  cleanup(): void {
    this.clearActivationTimeout();
    this.activated = false;
    this.cb.onConnecting(false);
    this.sessionSeq++;
    window.removeEventListener('online', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    if (this.watchdog !== null) window.clearInterval(this.watchdog);
    this.watchdog = null;
    this.recovering = false;
    this.pairing = false;
    this.output?.close();
    this.output = null;
    if (this.ma) {
      this.ma.close();
      this.ma = null;
      this.cb.onMusicAssistant?.(null);
    }
    if (this.proxySocket) {
      this.proxySocket.shutdown();
      this.proxySocket = null;
    }
    if (this.player) {
      // destroy, not disconnect: the player is dropped, so its AudioContext has to go too
      this.player.destroy('user_request');
      this.player = null;
    }
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    this.cb.onState(initialSendspinState);
  }
}
