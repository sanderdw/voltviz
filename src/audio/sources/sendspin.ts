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
  type SendspinState,
  type TrackProgress,
} from './sendspinState';
import { tapPlayerOutput } from './sendspinOutput';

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
  /** The connection is gone for good (reconnects exhausted, activation timeout). */
  onClosed(): void;
  /** Music Assistant's API became available (inside the Home Assistant add-on), or went away. */
  onMusicAssistant?(ma: MusicAssistantApi | null): void;
}

export class SendspinController implements SendspinSession {
  private player: SendspinPlayer | null = null;
  private proxySocket: MaSendspinProxySocket | null = null;
  private audio: HTMLAudioElement | null = null;
  /** What is visualized when the SDK does not play through the audio element (Android). */
  private outputTap: MediaStream | null = null;
  private activated = false;
  private activationTimeout: number | null = null;
  private ma: MusicAssistantClient | null = null;
  /** Bumped by cleanup() so async lookups/fallbacks still under way are dropped. */
  private sessionSeq = 0;
  private readonly cb: SendspinCallbacks;

  constructor(callbacks: SendspinCallbacks) {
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

      audioEl.addEventListener('playing', () => {
        // Don't start the visualizer before the server has activated the
        // player: the element plays the SDK's (still silent) MediaStream as
        // soon as connect() resolves, even when the handshake later fails.
        const stream = this.activated ? this.visualizerStream() : null;
        if (stream) cb.onStream(stream);
      });

      const identity = loadSendspinClientIdentity(sendspinStorage);
      const useMaProxy = !!(
        prediscoveredMa?.sendspinUrl
        && prediscoveredMa.ingressClientKey
        && isAddonProxyUrl(serverUrl)
      );

      let proxySocket: MaSendspinProxySocket | null = null;
      if (useMaProxy && prediscoveredMa?.sendspinUrl && prediscoveredMa.ingressClientKey) {
        proxySocket = new MaSendspinProxySocket(prediscoveredMa.sendspinUrl, {
          ingressClientKey: prediscoveredMa.ingressClientKey,
          clientId: identity.clientId,
          maxAttempts: SENDSPIN_RECONNECT_ATTEMPTS,
          onReconnecting: (attempt) => cb.onState({ reconnectAttempt: attempt }),
          onReconnected: () => {
            cb.onState({ reconnectAttempt: 0 });
            cb.onError(null);
          },
          onExhausted: () => {
            cb.onError('Sendspin connection lost — could not reconnect');
            this.cleanup();
            cb.onClosed();
          },
        });
        this.proxySocket = proxySocket;
      }

      const player = this.createPlayer(audioEl, serverUrl, proxySocket);
      this.player = player;
      this.activated = false;
      cb.onConnecting(true);

      // Unlock audio synchronously inside the click gesture before any network await.
      await player.unlock();
      if (seq !== this.sessionSeq) return;

      // Start Music Assistant's API in parallel so ingress_client_key binding, base_url artwork
      // rewriting and web-player pairing are ready before/during Sendspin activation.
      const maPromise = this.startMusicAssistant(seq, prediscoveredMa);

      if (proxySocket) {
        proxySocket.start();
        try {
          await player.connect();
        } catch (proxyErr) {
          if (seq !== this.sessionSeq) return;
          if (proxySocket.authDenied) {
            throw new Error('Music Assistant denied Sendspin access for this session');
          }
          // Older Music Assistant (< 2.11) or custom proxy without /sendspin: fall back to serverUrl.
          this.proxySocket = null;
          proxySocket.close();
          player.destroy('user_request');
          const fallback = this.createPlayer(audioEl, serverUrl, null);
          this.player = fallback;
          await fallback.unlock();
          if (seq !== this.sessionSeq) return;
          await fallback.connect();
          void proxyErr;
        }
      } else {
        await player.connect();
      }
      if (seq !== this.sessionSeq || !this.player) return;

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

      this.armActivationTimeout(seq);
    } catch (err: any) {
      if (seq !== this.sessionSeq) return;
      cb.onError(err?.message || 'Failed to connect to Sendspin server');
      this.cleanup();
      cb.onClosed();
    }
  }

  private createPlayer(audioEl: HTMLAudioElement, serverUrl: string, proxySocket: MaSendspinProxySocket | null): SendspinPlayer {
    const cb = this.cb;
    const seq = this.sessionSeq;
    const baseConfig: SendspinPlayerConfig = {
      audioElement: audioEl,
      clientName: 'VoltViz',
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
      correctionMode: 'quality-local',
      onPairing: (event) => {
        if (seq !== this.sessionSeq) return;
        // Pause the activation timeout while an active pairing handshake runs.
        if (event === 'started' || event === 'pending') this.clearActivationTimeout();
        else if (event === 'aborted' && !this.activated) this.armActivationTimeout(seq);
      },
      onStateChange: (state) => {
        if (seq !== this.sessionSeq) return;
        // A non-empty serverState is the first proof the player is actually
        // registered: the SDK initializes it to {} and only merges content
        // into it from server/state messages, which the server sends only
        // after activation. The socket opening alone proves nothing.
        if (state.serverState && Object.keys(state.serverState).length > 0 && !this.activated) {
          this.activated = true;
          this.clearActivationTimeout();
          cb.onConnecting(false);
          cb.onError(null);
          const clientId = this.player?.clientId ?? null;
          cb.onState({ active: true, playerId: clientId });
          cb.onActivated();
          // The audio element usually started playing before activation, so
          // the 'playing' listener has already come and gone — pick up the
          // stream here.
          const activeStream = this.visualizerStream();
          if (activeStream) cb.onStream(activeStream);
          if (this.ma && clientId) void configurePlayerInMA(this.ma, clientId);
        }
        cb.onState(mapSdkState(state));
        const stream = state.isPlaying ? this.visualizerStream() : null;
        if (stream) {
          cb.onStream(stream);
          // Ensure playback on mobile where autoplay may be blocked
          if (audioEl.paused) {
            audioEl.play().catch(() => {});
          }
        }
      },
    };

    if (proxySocket) {
      baseConfig.webSocket = proxySocket as unknown as WebSocket;
    } else {
      // The SDK only takes an absolute ws(s) URL; people enter (and the add-on configures) http(s) or relative ones
      baseConfig.url = sendspinWebSocketUrl(serverUrl, window.location.href);
      baseConfig.reconnect = {
        maxAttempts: SENDSPIN_RECONNECT_ATTEMPTS,
        // The bar shows the attempts; the banner only reports it when they run out
        onReconnecting: (attempt) => cb.onState({ reconnectAttempt: attempt }),
        onReconnected: () => {
          cb.onState({ reconnectAttempt: 0 });
          cb.onError(null);
        },
        onExhausted: () => {
          cb.onError('Sendspin connection lost — could not reconnect');
          this.cleanup();
          cb.onClosed();
        },
      };
    }

    return new SendspinPlayer(baseConfig);
  }

  private armActivationTimeout(seq: number): void {
    this.clearActivationTimeout();
    // A handshake failure after the socket opens closes it again without any
    // callback, so give the server a bounded window to activate the player.
    this.activationTimeout = window.setTimeout(() => {
      this.activationTimeout = null;
      if (seq === this.sessionSeq && !this.activated) {
        this.cb.onError('Connected, but the server never activated the player — check that Music Assistant is 2.10.7 or newer and its Sendspin pairing settings.');
        this.cleanup();
        this.cb.onClosed();
      }
    }, 10000);
  }

  command<T extends ControllerCommand>(command: T, params?: ControllerCommands[T]): boolean {
    if (!this.player) return false;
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
    if (!this.player || !this.activated || !this.player.timeSyncInfo.synced) return null;
    return this.player.trackProgress;
  }

  /**
   * The audio to visualize: the MediaStream the SDK plays through our audio element, or on
   * Android, where it plays straight to the speakers, a tap on its output (see sendspinOutput).
   */
  private visualizerStream(): MediaStream | null {
    if (this.audio?.srcObject instanceof MediaStream) return this.audio.srcObject;
    this.outputTap ??= tapPlayerOutput(this.player);
    return this.outputTap;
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
    if (this.ma) {
      this.ma.close();
      this.ma = null;
      this.cb.onMusicAssistant?.(null);
    }
    if (this.proxySocket) {
      this.proxySocket.close();
      this.proxySocket = null;
    }
    if (this.player) {
      // destroy, not disconnect: the player is dropped, so its AudioContext has to go too
      this.player.destroy('user_request');
      this.player = null;
    }
    // Its AudioContext closed with the player
    this.outputTap = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    this.cb.onState(initialSendspinState);
  }
}
