import { useCallback, useEffect, useRef, useState } from 'react';
import { Square, Play, Pause, SkipBack, SkipForward, Shuffle, Repeat, Repeat1, Volume2, VolumeX, Heart, ThumbsDown, ListMusic, ListPlus, Music, ArrowLeftRight } from 'lucide-react';
import type { SkinDefinition } from '../skins';
import { hasTrack, trackKey, type SendspinState, type TrackProgress, type ControllerCommand, type ControllerCommands } from '../audio/sources/sendspinState';
import { maApi, type MaPlayerQueue, type MusicAssistantApi } from '../audio/sources/musicAssistant';
import { deriveBarStatus, seekMode, skipMode, statusLabel } from './sendspinView';
import { errorText, useFavorite, type MaPermissions } from './useMusicAssistant';
import { usePlaybackModes } from './usePlaybackModes';
import SendspinProgress from './SendspinProgress';
import SendspinQueuePanel from './SendspinQueuePanel';
import SendspinMediaPicker from './SendspinMediaPicker';
import PlayerDrawer from './PlayerDrawer';

interface SendspinBarProps {
  skin: SkinDefinition;
  sendspin: SendspinState;
  sendspinCommand: <T extends ControllerCommand>(command: T, params?: ControllerCommands[T]) => boolean;
  sendspinSeek: (positionMs: number) => boolean;
  sendspinSeekRelative: (offsetMs: number) => boolean;
  getProgress: () => TrackProgress | null;
  updateSendspin: (patch: Partial<SendspinState>) => void;
  /** Music Assistant's API, inside the Home Assistant add-on only. */
  ma: MusicAssistantApi | null;
  maReady: boolean;
  queue: MaPlayerQueue | null | undefined;
  maPermissions: MaPermissions;
}

type Panel = 'queue' | 'picker' | null;

const VOLUME_THROTTLE_MS = 80;
const NOTICE_DURATION_MS = 4000;

export default function SendspinBar({
  skin,
  sendspin,
  sendspinCommand,
  sendspinSeek,
  sendspinSeekRelative,
  getProgress,
  updateSendspin,
  ma,
  maReady,
  queue,
  maPermissions,
}: SendspinBarProps) {
  const [panel, setPanel] = useState<Panel>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const volumeTimer = useRef<number | null>(null);
  const pendingVolume = useRef<number | null>(null);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, NOTICE_DURATION_MS);
  }, []);

  useEffect(() => () => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    if (volumeTimer.current !== null) window.clearTimeout(volumeTimer.current);
  }, []);

  const metadata = sendspin.metadata;
  const idle = !hasTrack(metadata);
  const canControlMa = maReady && maPermissions.canControl;
  const favorite = useFavorite(maReady ? ma : null, queue?.current_item?.media_item, { enabled: maPermissions.canWriteLibrary });
  const modes = usePlaybackModes({
    sendspin,
    command: sendspinCommand,
    ma: maReady ? ma : null,
    queue,
    canControl: maReady ? maPermissions.canControl : true,
    onError: showNotice,
  });

  const status = deriveBarStatus({
    reconnectAttempt: sendspin.reconnectAttempt,
    metadata,
    groupPlayback: sendspin.groupPlayback,
    playing: sendspin.playing,
    queueState: queue?.state,
  });
  const label = notice ?? statusLabel(status, sendspin.reconnectAttempt);
  const reconnecting = status === 'reconnecting';
  const can = (command: string) => !reconnecting && sendspin.supportedCmds.includes(command);
  // Play on an empty queue does nothing: offer something to play instead (for users who can control)
  const emptyQueue = canControlMa && queue !== null && queue !== undefined && queue.items === 0;
  const hasSeekableMaQueue = canControlMa && queue !== null && queue !== undefined && !!queue.current_item;

  const durationMs = metadata?.progress?.track_duration ?? 0;
  const mode = seekMode({ supportedCmds: sendspin.supportedCmds, durationMs, maQueue: hasSeekableMaQueue });
  const onSeek = reconnecting ? null
    : mode === 'sendspin' ? sendspinSeek
      : mode === 'ma' && ma && queue ? (positionMs: number) => {
        maApi.seek(ma, queue.queue_id, positionMs / 1000).catch(err => {
          console.warn('VoltViz: seek failed', err);
          showNotice(errorText(err));
        });
        return true;
      } : null;

  const skipTarget = skipMode({ supportedCmds: sendspin.supportedCmds, durationMs, maQueue: hasSeekableMaQueue });
  const onSkip = reconnecting ? null
    : skipTarget === 'sendspin' ? (offsetMs: number) => { sendspinSeekRelative(offsetMs); }
      : skipTarget === 'ma' && ma && queue ? (offsetMs: number) => {
        maApi.skip(ma, queue.queue_id, offsetMs / 1000).catch(err => {
          console.warn('VoltViz: skip failed', err);
          showNotice(errorText(err));
        });
      } : null;

  // Throttle volume slider drags and flush the final value on release
  const flushVolume = useCallback((vol: number) => {
    if (volumeTimer.current !== null) {
      window.clearTimeout(volumeTimer.current);
      volumeTimer.current = null;
    }
    pendingVolume.current = null;
    sendspinCommand('volume', { volume: vol });
  }, [sendspinCommand]);

  const scheduleVolume = (vol: number) => {
    updateSendspin({ volume: vol });
    if (sendspin.muted && vol > 0 && sendspin.supportedCmds.includes('mute') && sendspinCommand('mute', { mute: false })) {
      updateSendspin({ muted: false });
    }
    pendingVolume.current = vol;
    if (volumeTimer.current === null) {
      sendspinCommand('volume', { volume: vol });
      pendingVolume.current = null;
      volumeTimer.current = window.setTimeout(() => {
        volumeTimer.current = null;
        if (pendingVolume.current !== null) {
          const latest = pendingVolume.current;
          pendingVolume.current = null;
          sendspinCommand('volume', { volume: latest });
        }
      }, VOLUME_THROTTLE_MS);
    }
  };

  const volumeSliderRef = useCallback((el: HTMLInputElement | null) => {
    if (!el) return;
    const onRelease = () => {
      if (pendingVolume.current !== null) flushVolume(pendingVolume.current);
    };
    el.addEventListener('change', onRelease);
    return () => el.removeEventListener('change', onRelease);
  }, [flushVolume]);

  useEffect(() => {
    if (!maReady) setPanel(null);
  }, [maReady]);

  useEffect(() => {
    if (!panel) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPanel(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [panel]);

  const isGrouped = !!sendspin.groupName && sendspin.groupName !== 'VoltViz';
  const volumeLabel = isGrouped ? `Group volume (${sendspin.groupName})` : 'Volume';

  const statusChip = (
    <span className={label ? skin.sendspinStatus : 'sr-only'} aria-live="polite" data-testid="sendspin-status">{label}</span>
  );

  return (
    <PlayerDrawer
      source="sendspin"
      skin={skin}
      title={idle ? undefined : metadata?.title || metadata?.artist}
      onCollapse={() => setPanel(null)}
      panel={<>
        {panel === 'queue' && ma && (
          <SendspinQueuePanel
            skin={skin}
            ma={ma}
            queue={queue}
            canControl={canControlMa}
            modes={modes}
            onAddMusic={() => setPanel('picker')}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === 'picker' && ma && sendspin.playerId && canControlMa && (
          <SendspinMediaPicker skin={skin} ma={ma} queue={queue} playerId={sendspin.playerId} onClose={() => setPanel(null)} />
        )}
      </>}
    >
      <div className={skin.sendspinBarRow}>
        {idle ? (
          <div className="flex items-center gap-3 mr-2 min-w-0 max-sm:basis-full max-sm:justify-center max-sm:mr-0" data-testid="sendspin-idle">
            <div className="w-10 h-10 flex items-center justify-center flex-shrink-0 opacity-50">
              <Music size={20} />
            </div>
            <div className="min-w-0">
              <div className={skin.sendspinTrackTitle}>Nothing playing</div>
              <div className={skin.sendspinTrackArtist}>
                {canControlMa
                  ? 'Pick something to start'
                  : `Start music in Music Assistant on “${sendspin.groupName ?? 'VoltViz'}”`}
              </div>
            </div>
            {statusChip}
            {canControlMa && sendspin.playerId && (
              <button
                onClick={() => setPanel('picker')}
                className={`${skin.sendspinPlayButton} flex items-center gap-1.5 px-3 text-xs whitespace-nowrap`}
                title="Start something"
                data-testid="sendspin-start"
              >
                <ListPlus size={16} /> Start
              </button>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-3 mr-2 min-w-0 max-sm:basis-full max-sm:justify-center max-sm:mr-0" data-testid="sendspin-track">
            {metadata?.artwork_url && (
              <img src={metadata.artwork_url} alt="" className="w-10 h-10 rounded-lg object-cover flex-shrink-0" />
            )}
            <div className="min-w-0">
              <div className={skin.sendspinTrackTitle}>{metadata?.title || metadata?.artist}</div>
              {metadata?.title && metadata.artist && (
                <div className={skin.sendspinTrackArtist}>{metadata.artist}</div>
              )}
              {metadata?.album && (
                <div className={skin.sendspinTrackAlbum} data-testid="sendspin-album">{metadata.album}</div>
              )}
            </div>
            {statusChip}
            {favorite.available && (
              <div className="flex items-center gap-1 flex-shrink-0">
                <button
                  onClick={favorite.toggle}
                  disabled={favorite.busy}
                  className={favorite.favorite ? skin.sendspinButtonOn : skin.sendspinButton}
                  title={favorite.favorite ? 'Remove from favorites' : 'Add to favorites'}
                  aria-label={favorite.favorite ? 'Remove from favorites' : 'Add to favorites'}
                  aria-pressed={favorite.favorite}
                  data-testid="sendspin-favorite"
                >
                  <Heart size={16} fill={favorite.favorite ? 'currentColor' : 'none'} />
                </button>
                {favorite.canDislike && (
                  <button
                    onClick={favorite.toggleDislike}
                    disabled={favorite.busy}
                    className={favorite.disliked ? skin.sendspinButtonOn : skin.sendspinButton}
                    title={favorite.disliked ? 'Remove dislike' : 'Dislike track'}
                    aria-label={favorite.disliked ? 'Remove dislike' : 'Dislike track'}
                    aria-pressed={favorite.disliked}
                    data-testid="sendspin-dislike"
                  >
                    <ThumbsDown size={15} fill={favorite.disliked ? 'currentColor' : 'none'} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Playback controls */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => sendspinCommand('previous')}
            disabled={!can('previous')}
            className={skin.sendspinButton}
            title="Previous"
            aria-label="Previous"
            data-testid="sendspin-previous"
          >
            <SkipBack size={18} />
          </button>
          {status === 'playing' ? (
            <button
              onClick={() => sendspinCommand('pause')}
              disabled={!can('pause')}
              className={skin.sendspinPlayButton}
              title="Pause"
              aria-label="Pause"
              data-testid="sendspin-pause"
            >
              <Pause size={20} />
            </button>
          ) : (
            <button
              onClick={() => (emptyQueue ? setPanel('picker') : sendspinCommand('play'))}
              disabled={emptyQueue ? reconnecting : !can('play')}
              className={skin.sendspinPlayButton}
              title="Play"
              aria-label="Play"
              data-testid="sendspin-play"
            >
              <Play size={20} />
            </button>
          )}
          <button
            onClick={() => sendspinCommand('stop')}
            disabled={!can('stop')}
            className={skin.sendspinButton}
            title="Stop"
            aria-label="Stop"
            data-testid="sendspin-stop"
          >
            <Square size={16} />
          </button>
          <button
            onClick={() => sendspinCommand('next')}
            disabled={!can('next')}
            className={skin.sendspinButton}
            title="Next"
            aria-label="Next"
            data-testid="sendspin-next"
          >
            <SkipForward size={18} />
          </button>
        </div>

        {/* Divider */}
        <div className={skin.sendspinDivider} />

        {/* Volume */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => sendspinCommand('mute', { mute: !sendspin.muted })}
            disabled={!can('mute')}
            className={`${skin.sendspinButton} ${sendspin.muted ? 'text-red-400' : ''}`}
            title={sendspin.muted ? 'Unmute' : 'Mute'}
            aria-label={sendspin.muted ? 'Unmute' : 'Mute'}
            data-testid="sendspin-mute"
          >
            {sendspin.muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          <input
            ref={volumeSliderRef}
            type="range"
            min="0"
            max="100"
            step="1"
            value={sendspin.muted ? 0 : sendspin.volume}
            onChange={e => scheduleVolume(parseInt(e.target.value, 10))}
            disabled={!can('volume')}
            className={skin.sendspinVolumeSlider}
            title={`${volumeLabel}: ${sendspin.volume}%`}
            aria-label={volumeLabel}
            data-testid="sendspin-volume"
          />
        </div>

        {/* Divider */}
        <div className={skin.sendspinDivider} />

        {/* Shuffle, repeat, group switch & queue */}
        <div className="flex items-center gap-1">
          <button
            onClick={modes.toggleShuffle}
            disabled={reconnecting || !modes.canShuffle}
            className={modes.shuffle ? skin.sendspinButtonOn : skin.sendspinButton}
            aria-pressed={modes.shuffle}
            title={modes.shuffle ? 'Shuffle: on' : 'Shuffle: off'}
            aria-label="Shuffle"
            data-testid="sendspin-shuffle"
          >
            <Shuffle size={16} />
          </button>
          <button
            onClick={modes.cycleRepeat}
            disabled={reconnecting || !modes.canRepeat}
            className={modes.repeat !== 'off' ? skin.sendspinButtonOn : skin.sendspinButton}
            title={`Repeat: ${modes.repeat}`}
            aria-label={`Repeat: ${modes.repeat}`}
            data-testid="sendspin-repeat"
          >
            {modes.repeat === 'one' ? <Repeat1 size={16} /> : <Repeat size={16} />}
          </button>
          {can('switch') && (
            <button
              onClick={() => sendspinCommand('switch')}
              className={skin.sendspinButton}
              title="Switch to next playing group"
              aria-label="Switch group"
              data-testid="sendspin-switch"
            >
              <ArrowLeftRight size={16} />
            </button>
          )}
          {maReady && (
            <button
              onClick={() => setPanel(p => (p === 'queue' ? null : 'queue'))}
              className={panel === 'queue' ? skin.sendspinButtonOn : skin.sendspinButton}
              title="Queue"
              aria-label="Queue"
              aria-pressed={panel === 'queue'}
              data-testid="sendspin-queue"
            >
              <ListMusic size={16} />
            </button>
          )}
        </div>
      </div>

      {!idle && (
        <SendspinProgress
          key={trackKey(metadata)}
          skin={skin}
          getProgress={getProgress}
          onSeek={onSeek}
          onSkip={onSkip}
          seekMaxMs={sendspin.seekMaxMs}
        />
      )}
    </PlayerDrawer>
  );
}
