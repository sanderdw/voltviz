import { useEffect, useReducer, useRef } from 'react';
import { CircleCheck, Pause, Play, Square, Volume2, VolumeX } from 'lucide-react';
import type { Player } from '../audio/sources/player';
import type { SkinDefinition } from '../skins';
import PlayerDrawer from './PlayerDrawer';

function time(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

export default function PlayerBar({ player, skin, prepared, stop, onSeek }: {
  player: Player; skin: SkinDefinition; prepared: boolean; stop(): void; onSeek(): void;
}) {
  const [, refresh] = useReducer(v => v + 1, 0);
  const lastVolume = useRef(0.75);
  const radio = player.kind === 'radio';
  useEffect(() => {
    player.onChange = refresh;
    const id = window.setInterval(() => { if (!radio && player.status === 'playing') refresh(); }, 150);
    refresh();
    return () => { clearInterval(id); player.onChange = undefined; };
  }, [player, radio]);
  const { position, duration, status, peaks, volume } = player;
  const playing = status === 'playing' || status === 'loading';
  const bpm = player.timeline?.map.bpm;
  const message = status === 'error' ? player.error : status === 'loading' ? 'Loading…'
    : status === 'ended' ? 'Ended' : status === 'paused' ? 'Paused' : radio ? 'Live'
    : prepared ? `Analyzed${bpm ? ' · ' + bpm + ' BPM' : ''}` : 'Live analysis';
  return <PlayerDrawer key={player.kind} source={player.kind} skin={skin}
    title={status === 'error' ? 'Playback error' : player.title}>
    <footer aria-label="Audio player" className="flex gap-3 items-center max-sm:flex-wrap py-1">
      {radio && playing ? <button className={skin.sendspinPlayButton} aria-label="Stop radio" onClick={stop}><Square size={20}/></button>
        : <button className={skin.sendspinPlayButton} aria-label={playing ? 'Pause' : 'Play'}
          onClick={() => playing ? player.pause() : player.play()}>
          {playing ? <Pause size={20}/> : <Play size={20}/>}
        </button>}
      <div className={`min-w-0 flex-1 ${radio ? '' : 'sm:max-w-[30%]'}`}>
        <p className={skin.sendspinTrackTitle}>{player.title}</p>
        <p className={`flex gap-1 items-center text-xs ${status === 'error' ? '' : 'opacity-75'}`} role="status">
          {prepared && playing && <CircleCheck size={14}/>}{message}
        </p>
      </div>
      {!radio && <div className="flex items-center flex-1 gap-3 max-sm:order-last max-sm:basis-full tabular-nums text-xs">
        <span>{time(position)}</span>
        <div className="relative flex-1 flex items-center h-9">
          {peaks && <svg className="absolute inset-0 w-full h-full" viewBox="0 0 360 36" preserveAspectRatio="none" aria-hidden="true">
            {peaks.map((p, i) => <rect key={i} x={3*i} y={17 - p*16} width="2" height={2 + p*32}
              fill="currentColor" opacity={i/peaks.length <= position/duration ? 1 : .28}/>)}
          </svg>}
          <input type="range" min="0" max={duration} step="0.01" value={Math.min(position, duration)}
            disabled={!duration} aria-label="Seek" aria-valuetext={time(position)}
            className={peaks ? 'w-full h-full opacity-0 focus-visible:opacity-70 cursor-pointer' : skin.sendspinSeekSlider}
            onChange={e => { player.seek(e.target.valueAsNumber); onSeek(); refresh(); }}/>
        </div>
        <span>{time(duration)}</span>
      </div>}
      <div className="flex items-center ml-auto">
        <button className={skin.sendspinButton} aria-label={volume ? 'Mute' : 'Unmute'} onClick={() => {
          if (volume) lastVolume.current = volume;
          player.volume = volume ? 0 : lastVolume.current;
          refresh();
        }}>{volume ? <Volume2 size={18}/> : <VolumeX size={18}/>}</button>
        <input aria-label="Volume" className={skin.sendspinVolumeSlider} type="range" min="0" max="1" step="0.01"
          value={volume} onChange={e => { player.volume = e.target.valueAsNumber; refresh(); }}/>
      </div>
    </footer>
  </PlayerDrawer>;
}
