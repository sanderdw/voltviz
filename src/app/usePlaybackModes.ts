/**
 * Shuffle, repeat, autoplay and crossfade for the Sendspin bar. Inside the Home Assistant
 * add-on Music Assistant's queue is the source and changes go through its API, which says when
 * it refuses one; elsewhere shuffle and repeat go over Sendspin. Either way a change shows
 * right away (see withPending).
 */
import { useState } from 'react';
import { maApi, type MaPlayerQueue, type MusicAssistantApi } from '../audio/sources/musicAssistant';
import type { SendspinState, ControllerCommand } from '../audio/sources/sendspinState';
import { asRepeatMode, nextRepeatMode, withPending, type PendingChange } from './sendspinView';
import { errorText } from './useMusicAssistant';

/** `send` returns false when the command could not be sent, or a promise that rejects when it is refused. */
type Send = () => boolean | Promise<unknown>;

function usePendingChange<T>(server: T, revision: unknown, onError?: (message: string) => void) {
  const [pending, setPending] = useState<PendingChange<T> | null>(null);
  const change = (value: T, send: Send) => {
    const sent = send();
    if (sent === false) return;
    const next: PendingChange<T> = { value, base: server, revision };
    setPending(next);
    if (sent instanceof Promise) {
      sent.catch(err => {
        console.warn('VoltViz: Music Assistant refused playback mode change', err);
        setPending(p => (p === next ? null : p));
        onError?.(errorText(err));
      });
    }
  };
  return [withPending(server, revision, pending), change] as const;
}

export function usePlaybackModes({ sendspin, command, ma, queue, canControl = true, onError }: {
  sendspin: SendspinState;
  command: (command: ControllerCommand) => boolean;
  ma: MusicAssistantApi | null;
  queue: MaPlayerQueue | null | undefined;
  canControl?: boolean;
  onError?: (message: string) => void;
}) {
  const maQueue = ma && queue ? { ma, queue } : null;
  const revision = maQueue ? maQueue.queue : sendspin.metadata;
  const [shuffle, changeShuffle] = usePendingChange(maQueue ? !!maQueue.queue.shuffle_enabled : !!sendspin.shuffle, revision, onError);
  const [repeat, changeRepeat] = usePendingChange(asRepeatMode(maQueue ? maQueue.queue.repeat_mode : sendspin.repeat), revision, onError);
  const [autoplay, changeAutoplay] = usePendingChange(!!maQueue?.queue.autoplay_enabled, revision, onError);
  const [crossfade, changeCrossfade] = usePendingChange(!!maQueue?.queue.crossfade_enabled, revision, onError);
  let nextRepeat = nextRepeatMode(repeat);
  if (!maQueue && !sendspin.supportedCmds.includes(`repeat_${nextRepeat}`)) {
    nextRepeat = nextRepeatMode(nextRepeat);
  }
  const shuffleCommand = shuffle ? 'unshuffle' : 'shuffle';
  const repeatCommand = `repeat_${nextRepeat}` as const;
  // Music Assistant refuses shuffle/repeat on a dynamic queue, a smart mix it keeps filling itself
  const locked = !!maQueue?.queue.is_dynamic;

  return {
    shuffle,
    repeat,
    autoplay,
    crossfade,
    canShuffle: canControl && (maQueue ? !locked : sendspin.supportedCmds.includes(shuffleCommand)),
    canRepeat: canControl && (maQueue ? !locked : sendspin.supportedCmds.includes(repeatCommand)),
    hasAutoplay: canControl && maQueue !== null && maQueue.queue.autoplay_enabled !== undefined,
    hasCrossfade: canControl && maQueue !== null && !!maQueue.queue.crossfade_available,
    toggleShuffle: () => changeShuffle(!shuffle, () =>
      (maQueue ? maApi.setShuffle(maQueue.ma, maQueue.queue.queue_id, !shuffle) : command(shuffleCommand))),
    cycleRepeat: () => changeRepeat(nextRepeat, () =>
      (maQueue ? maApi.setRepeat(maQueue.ma, maQueue.queue.queue_id, nextRepeat) : command(repeatCommand))),
    toggleAutoplay: () => {
      if (!maQueue) return;
      changeAutoplay(!autoplay, () => maApi.setAutoplay(maQueue.ma, maQueue.queue.queue_id, !autoplay));
    },
    toggleCrossfade: () => {
      if (!maQueue) return;
      changeCrossfade(!crossfade, () => maApi.setCrossfade(maQueue.ma, maQueue.queue.queue_id, !crossfade));
    },
  };
}
