import { useState } from 'react';
import { ListPlus, Sparkles, Trash2, X } from 'lucide-react';
import type { SkinDefinition } from '../skins';
import { artistNames, maApi, pickImage, type MaPlayerQueue, type MaQueueItem, type MusicAssistantApi } from '../audio/sources/musicAssistant';
import { formatTime } from './sendspinView';
import { errorText, useMaQueueItems } from './useMusicAssistant';
import SendspinMediaRow from './SendspinMediaRow';

interface QueueModes {
  autoplay: boolean;
  crossfade: boolean;
  hasAutoplay: boolean;
  hasCrossfade: boolean;
  toggleAutoplay: () => void;
  toggleCrossfade: () => void;
}

interface SendspinQueuePanelProps {
  skin: SkinDefinition;
  ma: MusicAssistantApi;
  queue: MaPlayerQueue | null | undefined;
  canControl?: boolean;
  modes?: QueueModes;
  onAddMusic: () => void;
  onClose: () => void;
}

/** The current and upcoming tracks of the Music Assistant queue; tap one to play it. */
export default function SendspinQueuePanel({ skin, ma, queue, canControl = true, modes, onAddMusic, onClose }: SendspinQueuePanelProps) {
  const { items, error, reload } = useMaQueueItems(ma, queue, true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const currentId = queue?.current_item?.queue_item_id ?? null;
  const empty = queue !== null && queue !== undefined && (queue.items === 0 || items?.length === 0);

  const play = async (item: MaQueueItem) => {
    if (!queue || !canControl) return;
    setBusyId(item.queue_item_id);
    setActionError(null);
    try {
      await maApi.playIndex(ma, queue.queue_id, item.queue_item_id);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (item: MaQueueItem) => {
    if (!queue || !canControl) return;
    setBusyId(item.queue_item_id);
    setActionError(null);
    try {
      await maApi.deleteQueueItem(ma, queue.queue_id, item.queue_item_id);
      reload();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const clear = async () => {
    if (!queue || !canControl) return;
    setClearing(true);
    setActionError(null);
    try {
      await maApi.clearQueue(ma, queue.queue_id);
      reload();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setClearing(false);
    }
  };

  const busy = busyId !== null || clearing;

  return (
    <div className={skin.sendspinPanel} role="dialog" aria-label="Queue" data-testid="sendspin-queue-panel">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className={skin.sendspinPanelTitle}>Up next{queue && queue.items > 0 ? ` · ${queue.items}` : ''}</h3>
        <div className="flex items-center gap-1.5 flex-wrap">
          {modes?.hasAutoplay && (
            <button
              onClick={modes.toggleAutoplay}
              className={`${modes.autoplay ? skin.sendspinTabActive : skin.sendspinTab} flex items-center gap-1`}
              aria-pressed={modes.autoplay}
              title={modes.autoplay ? 'Autoplay: on' : 'Autoplay: off'}
              data-testid="sendspin-autoplay"
            >
              <Sparkles size={12} /> Autoplay
            </button>
          )}
          {modes?.hasCrossfade && (
            <button
              onClick={modes.toggleCrossfade}
              className={modes.crossfade ? skin.sendspinTabActive : skin.sendspinTab}
              aria-pressed={modes.crossfade}
              title={modes.crossfade ? 'Crossfade: on' : 'Crossfade: off'}
              data-testid="sendspin-crossfade"
            >
              Crossfade
            </button>
          )}
          {canControl && queue && queue.items > 0 && (
            <button
              onClick={clear}
              disabled={busy}
              className={`${skin.sendspinTab} flex items-center gap-1`}
              title="Clear queue"
              aria-label="Clear queue"
              data-testid="sendspin-queue-clear"
            >
              <Trash2 size={12} /> Clear
            </button>
          )}
          {canControl && (
            <button onClick={onAddMusic} className={`${skin.sendspinTab} flex items-center gap-1`} data-testid="sendspin-add-music">
              <ListPlus size={14} /> Add music
            </button>
          )}
          <button onClick={onClose} className={skin.pickerClose} aria-label="Close queue" title="Close">
            <X size={18} />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {empty ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <p className={skin.sendspinListMeta}>The queue is empty</p>
            {canControl && (
              <button onClick={onAddMusic} className={`${skin.sendspinTab} flex items-center gap-1`}>
                <ListPlus size={14} /> Pick something to play
              </button>
            )}
          </div>
        ) : items ? (
          <ul data-testid="sendspin-queue-items">
            {items.map(item => {
              const isCurrent = item.queue_item_id === currentId;
              return (
                <SendspinMediaRow
                  key={item.queue_item_id}
                  skin={skin}
                  imageUrl={ma.imageUrl(pickImage(item), 80)}
                  title={item.media_item?.name ?? item.name}
                  subtitle={artistNames(item.media_item) || undefined}
                  trailing={item.duration ? <span className={skin.sendspinListMeta}>{formatTime(item.duration * 1000)}</span> : undefined}
                  action={canControl && !isCurrent ? (
                    <button
                      onClick={() => remove(item)}
                      disabled={busy}
                      className={skin.sendspinButton}
                      title="Remove from queue"
                      aria-label={`Remove ${item.media_item?.name ?? item.name} from queue`}
                      data-testid="sendspin-queue-remove"
                    >
                      <X size={14} />
                    </button>
                  ) : undefined}
                  active={isCurrent}
                  busy={busyId === item.queue_item_id}
                  disabled={!canControl || busy || item.available === false}
                  onClick={() => play(item)}
                  testId="sendspin-queue-item"
                />
              );
            })}
          </ul>
        ) : !error ? (
          <p className={`${skin.sendspinListMeta} py-4 text-center`}>Loading…</p>
        ) : null}
        {(actionError ?? error) && <p className={`${skin.sendspinListMeta} pt-2`} role="alert">{actionError ?? error}</p>}
      </div>
    </div>
  );
}
