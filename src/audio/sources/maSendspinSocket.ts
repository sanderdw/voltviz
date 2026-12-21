/**
 * Reconnectable Sendspin socket, optionally authenticated via Music Assistant ingress.
 *
 * Kept free of the Sendspin SDK runtime so Vitest unit tests can run it without a browser.
 * Implements the WebSocket subset that sendspin-js's `WebSocketManager.adopt()` uses, while
 * owning the `{ type: "auth" }` -> `{ type: "auth_ok" }` handshake and exponential-backoff
 * reconnection so the player's AudioContext stays intact across disconnects.
 */

export interface MaSendspinProxySocketOptions {
  ingressClientKey?: string;
  fallbackUrl?: string;
  clientId?: string;
  WebSocketImpl?: typeof WebSocket;
  authTimeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  onReconnecting?: (attempt: number) => void;
  onReconnected?: () => void;
  onExhausted?: () => void;
  onProtocolClose?: () => void;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

/** Close code Music Assistant's SendspinProxyHandler uses for explicit auth rejection. */
export const MA_PROXY_AUTH_DENIED_CODE = 4001;

/**
 * True when the Sendspin address points at the Home Assistant add-on's relative nginx proxy
 * (the default `?sendspin=./sendspin-proxy/`). Explicit external URLs such as the demo server
 * or a standalone Sendspin host are left untouched.
 */
export function isAddonProxyUrl(input: string): boolean {
  const trimmed = input.trim().replace(/\/+$/, '');
  return trimmed === './sendspin-proxy' || trimmed === '/sendspin-proxy' || trimmed === 'sendspin-proxy';
}

export class MaSendspinProxySocket {
  private url: string;
  private ingressClientKey?: string;
  private everActivated = false;
  private readonly opts: MaSendspinProxySocketOptions;
  private raw: WebSocket | null = null;
  private _readyState = WS_CONNECTING;
  private _binaryType: BinaryType = 'arraybuffer';
  private authenticated = false;
  private everAuthenticated = false;
  private closedByUser = false;
  private attempt = 0;
  private lastFrame = 0;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when the server explicitly denied authentication (close code 4001). */
  authDenied = false;

  /** A wake/network event can shorten backoff. Never bypass an ingress refusal. */
  retry(): void {
    if (this.closedByUser || this.authDenied || !this.everActivated || this.raw) return;
    this.clearTimers();
    this.opts.onReconnecting?.(this.attempt || 1);
    this.openUnderlying(true);
  }

  restart(): void {
    this.drop(4008, 'Sendspin timed out');
  }

  checkConnection(): void {
    // Even idle Sendspin players exchange clock frames every nine seconds.
    if (this.authenticated && Date.now() - this.lastFrame > 35000) {
      this.drop(4008, 'No Sendspin frames');
    } else if (!this.raw) this.retry();
  }

  /** Only a fully activated session resets the retry budget. */
  activated(): void {
    this.everActivated = true;
    this.attempt = 0;
  }

  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(url: string, options: MaSendspinProxySocketOptions) {
    this.url = url;
    this.opts = options;
    this.ingressClientKey = options.ingressClientKey;
  }

  get readyState(): number {
    return this._readyState;
  }

  get binaryType(): BinaryType {
    return this._binaryType;
  }

  set binaryType(value: BinaryType) {
    this._binaryType = value;
    if (this.raw) this.raw.binaryType = value;
  }

  /** Open the underlying proxy connection. Call once before or as Sendspin adopts this socket. */
  start(): void {
    if (this.closedByUser || this.raw) return;
    this.openUnderlying(false);
  }

  send(data: Parameters<WebSocket['send']>[0]): void {
    if (this.authenticated && this.raw && this.raw.readyState === WS_OPEN) {
      this.raw.send(data);
    }
  }

  // The SDK drops an adopted socket on a fatal protocol error. Its
  // WebSocketManager no longer owns this socket, so retrying it cannot work.
  close(code?: number, reason?: string): void {
    if (this.closedByUser) return;
    this.shutdown(code, reason);
    this.opts.onProtocolClose?.();
  }

  shutdown(code?: number, reason?: string): void {
    if (this.closedByUser) return;
    this.closedByUser = true;
    this._readyState = WS_CLOSED;
    this.clearTimers();
    this.authenticated = false;
    this.detach(code, reason);
  }

  private detach(code?: number, reason?: string): void {
    const raw = this.raw;
    this.raw = null;
    if (raw) {
      raw.onopen = null;
      raw.onmessage = null;
      raw.onerror = null;
      raw.onclose = null;
      try { raw.close(code, reason); } catch { /* already closed */ }
    }
  }

  // A blackholed connection may never deliver a close event. Detach first
  // so even a late close can't tear down the new session.
  private drop(code: number, reason: string): void {
    if (!this.raw) return;
    this.detach(code, reason);
    this.handleUnderlyingClose({ code, reason } as CloseEvent);
  }

  private openUnderlying(isReconnect: boolean): void {
    const WebSocketImpl = this.opts.WebSocketImpl ?? WebSocket;
    this.authenticated = false;
    this._readyState = WS_CONNECTING;

    let raw: WebSocket;
    try {
      raw = new WebSocketImpl(this.url);
    } catch {
      this.handleUnderlyingClose({ code: 1006, reason: 'Failed to open WebSocket' } as CloseEvent);
      return;
    }

    this.raw = raw;
    raw.binaryType = this._binaryType;

    const authTimeoutMs = this.opts.authTimeoutMs ?? 10000;
    this.authTimer = setTimeout(() => {
      this.authTimer = null;
      if (this.raw === raw && !this.authenticated) {
        this.drop(4008, 'Connection timed out');
      }
    }, authTimeoutMs);

    raw.onopen = () => {
      if (this.raw !== raw || this.closedByUser) return;
      if (!this.ingressClientKey) {
        this.clearAuthTimer();
        this.opened(isReconnect);
        return;
      }
      const payload: Record<string, string> = {
        type: 'auth',
        ingress_client_key: this.ingressClientKey,
      };
      if (this.opts.clientId) payload.client_id = this.opts.clientId;
      try {
        raw.send(JSON.stringify(payload));
      } catch {
        this.drop(4008, 'Authentication interrupted');
      }
    };

    raw.onmessage = event => {
      if (this.raw !== raw || this.closedByUser) return;
      if (!this.authenticated) {
        this.handleAuthMessage(event.data, isReconnect);
        return;
      }
      this.lastFrame = Date.now();
      this.onmessage?.(event);
    };

    raw.onerror = event => {
      if (this.raw !== raw || this.closedByUser) return;
      if (this.authenticated) this.onerror?.(event);
    };

    raw.onclose = event => {
      if (this.raw !== raw) return;
      this.raw = null;
      this.handleUnderlyingClose(event);
    };
  }

  private handleAuthMessage(data: unknown, isReconnect: boolean): void {
    this.clearAuthTimer();
    let parsed: { type?: unknown } | null = null;
    try {
      if (typeof data === 'string') parsed = JSON.parse(data) as { type?: unknown };
    } catch {
      parsed = null;
    }
    if (parsed?.type !== 'auth_ok') {
      this.drop(MA_PROXY_AUTH_DENIED_CODE, 'Unexpected auth response');
      return;
    }
    this.opened(isReconnect);
  }

  private opened(isReconnect: boolean): void {
    this.lastFrame = Date.now();
    this.authenticated = true;
    this.everAuthenticated = true;
    this._readyState = WS_OPEN;
    if (isReconnect) this.opts.onReconnected?.();
    this.onopen?.(typeof Event === 'function' ? new Event('open') : ({ type: 'open' } as Event));
  }

  private handleUnderlyingClose(event: CloseEvent): void {
    this.clearAuthTimer();
    const wasAuthenticated = this.authenticated;
    this.authenticated = false;
    this._readyState = WS_CLOSED;
    if (this.closedByUser) return;

    this.authDenied = !!this.ingressClientKey && event.code === MA_PROXY_AUTH_DENIED_CODE;
    if (!this.everAuthenticated) {
      // Older versions have no ingress endpoint. Keep the same unlocked
      // player, never send ingress credentials to the direct connection.
      if (this.ingressClientKey && this.opts.fallbackUrl && !this.authDenied && event.code === 1006) {
        this.ingressClientKey = undefined;
        this.url = this.opts.fallbackUrl;
        this.openUnderlying(false);
        return;
      }
      this.onclose?.(event);
      return;
    }

    if (wasAuthenticated) this.onclose?.(event);
    if (this.closedByUser) return;
    if (this.authDenied || !this.everActivated) {
      this.opts.onExhausted?.();
      return;
    }

    const maxAttempts = this.opts.maxAttempts ?? 10;
    const nextAttempt = this.attempt + 1;
    if (nextAttempt > maxAttempts) {
      this.attempt = 0;
      this.opts.onExhausted?.();
      return;
    }
    this.attempt = nextAttempt;
    const baseDelay = Math.max(0, this.opts.baseDelayMs ?? 1000);
    const maxDelay = Math.max(baseDelay, this.opts.maxDelayMs ?? 15000);
    const delay = Math.min(baseDelay * 2 ** (nextAttempt - 1), maxDelay);
    this.opts.onReconnecting?.(nextAttempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      this.openUnderlying(true);
    }, delay);
  }

  private clearAuthTimer(): void {
    if (this.authTimer !== null) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearAuthTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
