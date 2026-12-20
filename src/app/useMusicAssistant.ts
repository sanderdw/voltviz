/**
 * React side of the Music Assistant API: its connection status, user permissions, the queue
 * that plays on the VoltViz player, the upcoming items and the like/dislike state of the
 * current track.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  isPermissionError,
  isUnknownCommandError,
  maApi,
  type MaFavoriteUpdate,
  type MaMediaItem,
  type MaPlayerQueue,
  type MaQueueItem,
  type MaStatus,
  type MusicAssistantApi,
} from '../audio/sources/musicAssistant';

const noSubscription = () => () => {};

export function useMaStatus(ma: MusicAssistantApi | null): MaStatus {
  const subscribe = useCallback((onChange: () => void) => (ma ? ma.onStatus(onChange) : noSubscription()), [ma]);
  return useSyncExternalStore(subscribe, () => ma?.status ?? 'unavailable');
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface MaPermissions {
  canControl: boolean;
  canWriteLibrary: boolean;
  isGuest: boolean;
}

const DEFAULT_PERMISSIONS: MaPermissions = { canControl: true, canWriteLibrary: true, isGuest: false };

/**
 * Checks whether the signed-in MA 2.11 user is a read-only Guest so write controls can be
 * hidden upfront instead of failing on click. Defaults to permissive on MA 2.10 or fakes.
 */
export function useMaPermissions(ma: MusicAssistantApi | null): MaPermissions {
  const status = useMaStatus(ma);
  const ready = status === 'connected' && ma !== null;
  const [perms, setPerms] = useState<MaPermissions>(DEFAULT_PERMISSIONS);

  useEffect(() => {
    if (!ready || !ma) {
      setPerms(DEFAULT_PERMISSIONS);
      return;
    }
    let cancelled = false;
    maApi.currentUser(ma)
      .then(user => {
        if (cancelled || !user) return;
        const isGuest = user.role === 'guest';
        const scopes = Array.isArray(user.permissions) ? user.permissions : null;
        const canControl = isGuest ? false : scopes ? (scopes.includes('*') || scopes.includes('queues.control') || scopes.includes('players.control')) : true;
        const canWriteLibrary = isGuest ? false : scopes ? (scopes.includes('*') || scopes.includes('library.write')) : true;
        setPerms({ canControl, canWriteLibrary, isGuest });
      })
      .catch(() => {
        if (!cancelled) setPerms(DEFAULT_PERMISSIONS);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, ma]);

  return perms;
}

/**
 * The player's active queue. Fetched on connect, on track/group/topology changes and on wake,
 * then kept current by queue_updated events (strictly for the active queue id so a local
 * inactive queue event never overwrites a group leader's queue).
 */
export function useMaQueue(ma: MusicAssistantApi | null, playerId: string | null, { refreshKey }: { refreshKey: string }) {
  const status = useMaStatus(ma);
  const ready = status === 'connected' && ma !== null && playerId !== null;
  // undefined = still loading; null = resolved and no active queue
  const [queue, setQueue] = useState<MaPlayerQueue | null | undefined>(undefined);
  const queueId = useRef<string | null>(null);
  const resolved = useRef(false);
  const playerTopology = useRef<string | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(() => {
    if (!ma || !playerId || ma.status !== 'connected') return;
    const n = ++seq.current;
    maApi.activeQueue(ma, playerId)
      .then(q => {
        if (n !== seq.current) return;
        resolved.current = true;
        queueId.current = q?.queue_id ?? null;
        setQueue(q ?? null);
      })
      .catch(err => console.warn('VoltViz: could not load the Music Assistant queue', err));
  }, [ma, playerId]);

  useEffect(() => {
    if (ready) {
      refresh();
    } else {
      resolved.current = false;
      queueId.current = null;
      playerTopology.current = null;
      setQueue(undefined);
    }
  }, [ready, refresh, refreshKey]);

  useEffect(() => {
    if (!ready || !ma || !playerId) return;
    return ma.onEvent(event => {
      // Re-resolve active queue when this player joins/leaves a group or switches active source
      if (event.event === 'player_updated' && event.object_id === playerId && event.data && typeof event.data === 'object') {
        const p = event.data as { synced_to?: string | null; active_source?: string | null; active_group?: string | null };
        const nextTopology = `${p.synced_to ?? ''}\u0000${p.active_group ?? ''}\u0000${p.active_source ?? ''}`;
        if (playerTopology.current !== null && playerTopology.current !== nextTopology) {
          refresh();
        }
        playerTopology.current = nextTopology;
        return;
      }
      if (event.event !== 'queue_updated' && event.event !== 'queue_added') return;
      if (!event.object_id || !event.data || typeof event.data !== 'object') return;
      // Once we know the active queue (which may belong to a group leader), ignore events for
      // other queues — including our own inactive local playerId queue.
      const targetId = queueId.current;
      if (targetId !== null) {
        if (event.object_id !== targetId) return;
      } else if (event.object_id !== playerId) {
        return;
      }
      seq.current++;
      resolved.current = true;
      queueId.current = (event.data as MaPlayerQueue).queue_id ?? queueId.current;
      setQueue(event.data as MaPlayerQueue);
    });
  }, [ready, ma, playerId, refresh]);

  useEffect(() => {
    if (!ready) return;
    // Back from the background or offline: the queue may have moved on, and the request finds
    // out whether the connection survived (see MusicAssistantClient's liveness check)
    const onWake = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('online', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('online', onWake);
    };
  }, [ready, refresh]);

  return { queue: ready ? queue : undefined, ready };
}

/** The current and upcoming queue items, while `open`. */
export function useMaQueueItems(ma: MusicAssistantApi | null, queue: MaPlayerQueue | null | undefined, open: boolean) {
  const [items, setItems] = useState<MaQueueItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queueId = queue?.queue_id ?? null;
  const offset = Math.max(0, queue?.current_index ?? 0);
  const count = queue?.items ?? 0;
  const seq = useRef(0);

  const load = useCallback(() => {
    if (!ma || !queueId || ma.status !== 'connected') return;
    const n = ++seq.current;
    maApi.queueItems(ma, queueId, offset, 50)
      .then(result => {
        if (n !== seq.current) return;
        setItems(result ?? []);
        setError(null);
      })
      .catch(err => {
        if (n === seq.current) setError(errorText(err));
      });
  }, [ma, queueId, offset]);

  useEffect(() => {
    if (open) load();
  }, [open, load, count]);

  useEffect(() => {
    if (!open || !ma || !queueId) return;
    return ma.onEvent(event => {
      if (event.event === 'queue_items_updated' && event.object_id === queueId) load();
    });
  }, [open, ma, queueId, load]);

  useEffect(() => {
    if (!queueId) setItems(null);
  }, [queueId]);

  return { items: open && queueId ? items : null, error, reload: load };
}

const FAVORITABLE = new Set(['track', 'radio']);

type FavoriteValue = boolean | null;
type FavoriteState = { uri: string; favorite: FavoriteValue; libraryItemId: string | null };

const normalizeFavorite = (value: unknown): FavoriteValue =>
  value === true ? true : value === false ? false : null;

async function resolveFavorite(ma: MusicAssistantApi, item: MaMediaItem): Promise<FavoriteState> {
  if (item.provider === 'library') {
    // MA 2.10 uses false for "not favorite"; MA 2.11 uses true/false/null (where false = disliked,
    // though MA 2.10 tracks report boolean false). Keep boolean | null as reported.
    return { uri: item.uri, favorite: item.favorite === true ? true : null, libraryItemId: item.item_id };
  }
  try {
    const libraryItem = await maApi.libraryItem(ma, item.media_type, item.item_id, item.provider);
    return {
      uri: item.uri,
      favorite: libraryItem ? (libraryItem.favorite === true ? true : null) : null,
      libraryItemId: libraryItem?.item_id ?? null,
    };
  } catch {
    // Not in the library (yet): adding it as a favorite puts it there
    return { uri: item.uri, favorite: null, libraryItemId: null };
  }
}

/**
 * Tri-state favorite/dislike for the current track or radio station:
 * - Uses MA 2.11's single `music/favorites/set_item` command (true = like, false = dislike, null = clear)
 * - Falls back seamlessly to `add_item` / `remove_item` on MA 2.10
 * - Stays in sync with MA 2.11 `favorite_updated` events
 */
export function useFavorite(ma: MusicAssistantApi | null, item: MaMediaItem | null | undefined, { enabled = true }: { enabled?: boolean } = {}) {
  const [state, setState] = useState<FavoriteState | null>(null);
  const [busy, setBusy] = useState(false);
  /** False once MA reports `music/favorites/set_item` is unknown (MA 2.10). */
  const [supportsTriState, setSupportsTriState] = useState(true);
  /** Items the toggle failed for (e.g. a user without library write access): hide controls. */
  const [failed, setFailed] = useState<string | null>(null);
  const itemRef = useRef(item);
  itemRef.current = item;
  const uri = enabled && item && FAVORITABLE.has(item.media_type) ? item.uri : null;

  useEffect(() => {
    setSupportsTriState(true);
  }, [ma]);

  useEffect(() => {
    setState(prev => (prev?.uri === uri ? prev : null));
    const current = itemRef.current;
    if (!ma || !uri || !current) return;
    let cancelled = false;
    resolveFavorite(ma, current).then(s => {
      if (!cancelled) setState(s);
    });
    return () => {
      cancelled = true;
    };
  }, [ma, uri]);

  useEffect(() => {
    if (!ma || !uri) return;
    return ma.onEvent(event => {
      if (event.event !== 'favorite_updated') return;
      const data = event.data as MaFavoriteUpdate | undefined;
      const eventUri = data?.uri ?? event.object_id;
      if (eventUri !== uri) return;
      setState(prev => (prev && prev.uri === uri ? { ...prev, favorite: normalizeFavorite(data?.favorite) } : prev));
    });
  }, [ma, uri]);

  const setTo = async (next: FavoriteValue) => {
    const current = itemRef.current;
    if (!ma || !current || !state || state.uri !== current.uri || busy) return;
    const previous = state;
    setState({ ...state, favorite: next });
    setBusy(true);
    try {
      if (supportsTriState) {
        try {
          await maApi.setFavorite(ma, current.uri, next);
          return;
        } catch (err) {
          if (!isUnknownCommandError(err)) throw err;
          // MA 2.10: fall back to legacy add_item / remove_item
          setSupportsTriState(false);
          if (next === false) {
            setState(previous);
            return;
          }
        }
      }
      if (next === true) {
        await maApi.addFavorite(ma, current.uri);
        const libraryItemId = current.provider === 'library'
          ? current.item_id
          : (await maApi.libraryItem(ma, current.media_type, current.item_id, current.provider).catch(() => null))?.item_id ?? null;
        setState({ uri: current.uri, favorite: true, libraryItemId });
      } else {
        if (!previous.libraryItemId) throw new Error('Not in the library');
        await maApi.removeFavorite(ma, current.media_type, previous.libraryItemId);
      }
    } catch (err) {
      console.warn('VoltViz: could not change the favorite', err);
      setState(previous);
      if (isPermissionError(err) || next !== false) setFailed(current.uri);
    } finally {
      setBusy(false);
    }
  };

  const available = enabled && state !== null && uri !== null && state.uri === uri && failed !== uri;
  return {
    available,
    favorite: available && state.favorite === true,
    disliked: available && state.favorite === false,
    canDislike: available && supportsTriState && item?.media_type === 'track',
    busy,
    toggle: () => setTo(state?.favorite === true ? null : true),
    toggleDislike: () => setTo(state?.favorite === false ? null : false),
  };
}
