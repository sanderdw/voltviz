import { useEffect, useMemo, useState } from 'react';
import { X, Minimize } from 'lucide-react';
import { skins } from '../skins';
import { useAudioSource } from './useAudioSource';
import SourceChooser from './SourceChooser';
import VinylBackground from './VinylBackground';
import RadioDialog from './RadioDialog';
import PlayerBar from './PlayerBar';
import ModalDialog from './ModalDialog';
import { reportUsage, type AudioSource } from './analytics';
import Header from './Header';
import SendspinBar from './SendspinBar';
import SendspinDialog, { PairingPrompt } from './SendspinDialog';
import SettingsPanel from './SettingsPanel';
import VisualizerPicker from './VisualizerPicker';
import VisualizerStage from './VisualizerStage';
import { useAppState } from './useAppState';
import { useAudioEngine } from './useAudioEngine';
import { useTrackChange } from './useSendspin';
import { useShuffle } from './useShuffle';

export default function App() {
  const appVersion = __APP_VERSION__;
  const {
    activeVisualizer, setActiveVisualizer, shuffleEnabled, setShuffleEnabled, shuffleInterval, setShuffleInterval,
    shufflePool, setShufflePool, transitionMode, setTransitionMode, settings, setSettings, activeSkin,
    autoGain, setAutoGain, aiBeat, setAiBeat, musicStyle, setMusicStyle,
    sendspinArtwork, setSendspinArtwork,
    shots, shot, setShot, visualizerReady, cameraViews, options, optionValues, setOption, resetOptions, uploads, revision,
  } = useAppState();
  const [showPicker, setShowPicker] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [visualDelayMs, setVisualDelayMs] = useState(0);
  const skin = skins[activeSkin];
  const sources = useAudioSource(musicStyle, aiBeat);
  const { session, dialog, setDialog, sendspin, player, error, setError, close, stop } = sources;
  const running = !!session;
  const audio = useAudioEngine(session?.input ?? null, { autoGain, neural: aiBeat, style: musicStyle, visualDelayMs },
    message => { stop(); setError(message); });
  useEffect(() => {
    if (!running) { setShowControls(true); setShowSettings(false); }
  }, [running]);

  useEffect(() => {
    if (!player?.timeline || !audio) return;
    const fallback = window.setTimeout(() => player.startPrepared(), 2500);
    return () => clearTimeout(fallback);
  }, [player, audio]);

  function choose(source: AudioSource) {
    setError(null);
    if (source === 'radio' || source === 'sendspin') setDialog(source);
    else if (source === 'system' || source === 'microphone') void sources.capture(source);
  }

  // Keep the full track for the player. Visualizers still receive song changes without the cover.
  const track = sendspin.state.metadata;
  const visualizerMetadata = useMemo(() => {
    if (player) return { title: player.title };
    if (sendspinArtwork || !track?.artwork_url) return track;
    return { ...track, artwork_url: undefined };
  }, [sendspinArtwork, track, player]);

  // Let the beat tracking start over on the new song instead of detecting the change from the audio
  useTrackChange(sendspin.state, () => audio?.engine.notifySongChange());

  useShuffle({ enabled: shuffleEnabled, intervalS: shuffleInterval, pool: shufflePool, running, setActiveVisualizer });

  function changeShuffle(enabled: boolean) {
    if (!enabled) {
      setShufflePool([]);
    } else if (shufflePool.length && !shufflePool.includes(activeVisualizer)) {
      setActiveVisualizer(shufflePool[0]);
    }
    setShuffleEnabled(enabled);
  }

  // File and radio sessions can be loading or blocked. Wait for the first playing event.
  const { startedSource } = sources;
  useEffect(() => {
    if (startedSource) reportUsage({ visualizer: activeVisualizer, source: startedSource, trigger: 'start', shuffle: shuffleEnabled });
  }, [startedSource, player]);

  useEffect(() => {
    // Allow layout to settle, then notify listeners of the size change
    const id = requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
    });
    return () => cancelAnimationFrame(id);
  }, [showControls]);

  return (
    <div className={skin.root} onDragOver={e => {
      if (e.dataTransfer.types.includes('Files')) e.preventDefault();
    }} onDrop={e => {
      // A file dropped on an upload setting belongs to that setting
      if (e.defaultPrevented || (e.target as Element).matches('input[type=file]')) return;
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file && !dialog && !showPicker && !showSettings && !file.type.startsWith('image/')) void sources.openFile(file);
    }}>
      <div className="relative z-10 flex-1 flex flex-col">
        {showControls && (
          <Header
            skin={skin}
            current={session?.source}
            activeVisualizer={activeVisualizer}
            shuffleEnabled={shuffleEnabled}
            showSettings={showSettings}
            setShowPicker={setShowPicker}
            setShowSettings={setShowSettings}
            setShowControls={setShowControls}
            changeSource={() => { setShowSettings(false); setError(null); setDialog('sources'); }}
            stopStream={stop}
          />
        )}

        <main className={skin.body}>
          {!running && skin.atmosphericBg && <VinylBackground covered={!!dialog || showPicker}/>}
          {!running ? (
            <SourceChooser skin={skin} onFile={sources.openFile} onChoose={choose} onClose={close} stop={stop}/>
          ) : (
            <div className="w-full h-full absolute inset-0">
              {audio && (
                <VisualizerStage
                  host={audio.host}
                  visualizer={activeVisualizer}
                  revision={revision}
                  uploads={uploads}
                  shots={shots}
                  onReady={(id, views, offered) => {
                    visualizerReady(id, views, offered);
                    player?.startPrepared();
                  }}
                  settings={settings}
                  metadata={visualizerMetadata}
                  transition={transitionMode}
                />
              )}
            </div>
          )}

          {!showControls && running && (
            <button
              onClick={() => setShowControls(true)}
              className="absolute top-3 right-3 md:top-6 md:right-6 p-3 rounded-full bg-black/40 backdrop-blur-md border border-white/10 text-white/50 opacity-70 hover:opacity-100 focus-visible:opacity-100 hover:bg-black/60 focus-visible:bg-black/60 hover:text-white focus-visible:text-white transition-all cursor-pointer z-50 group"
              title="Show UI"
            >
              <Minimize size={20} className="group-hover:scale-90 transition-transform" />
            </button>
          )}

          {/* Settings Panel */}
          <SettingsPanel
            skin={skin}
            showSettings={showSettings}
            showControls={showControls}
            setShowSettings={setShowSettings}
            settings={settings}
            setSettings={setSettings}
            sendspinArtwork={sendspinArtwork}
            setSendspinArtwork={setSendspinArtwork}
            visualizer={activeVisualizer}
            options={audio ? options : []}
            optionValues={optionValues}
            setOption={setOption}
            resetOptions={resetOptions}
            cameraViews={audio ? cameraViews : []}
            shot={shot}
            setShot={setShot}
            holdCurrentShot={() => {
              const current = audio?.host.currentShot(activeVisualizer);
              if (current) setShot(current);
            }}
            shuffleEnabled={shuffleEnabled}
            setShuffleEnabled={changeShuffle}
            shuffleInterval={shuffleInterval}
            setShuffleInterval={setShuffleInterval}
            shufflePool={shufflePool}
            transitionMode={transitionMode}
            setTransitionMode={setTransitionMode}
            autoGain={autoGain}
            setAutoGain={setAutoGain}
            aiBeat={aiBeat}
            setAiBeat={setAiBeat}
            musicStyle={musicStyle}
            setMusicStyle={setMusicStyle}
            engine={audio?.engine ?? null}
            bottomInset={sendspin.state.active || !!player}
            visualDelayMs={visualDelayMs}
            setVisualDelayMs={setVisualDelayMs}
            prepared={sources.prepared}
          />

          {showControls && <div className={skin.versionLabel}>v{appVersion}</div>}
        </main>
      </div>

      {player && showControls && <PlayerBar player={player} skin={skin} prepared={sources.prepared} stop={stop}
        onSeek={() => audio?.engine.notifySongChange()}/>}
      {dialog === 'sources' && running && <SourceChooser skin={skin} onFile={sources.openFile} current={session.source} onChoose={choose} onClose={close} stop={stop}/>}
      {dialog === 'radio' && <RadioDialog skin={skin} onClose={close} onPlay={sources.playStation}/>}
      {dialog === 'file' && <ModalDialog skin={skin} panelClassName={skin.dialog} labelledBy="preparing" onClose={close}>
        <div className={skin.dialogHeader}>
          <h3 id="preparing" className={skin.dialogTitle}>Preparing music</h3>
          <button onClick={close} className={skin.dialogClose} aria-label="Cancel"><X size={18}/></button>
        </div>
        <p className={skin.dialogText}>Finding beats and drum hits on this device. Your file stays private.</p>
        <progress aria-label="Analyzing music" className="w-full" value={sources.progress || undefined} max={1}/>
        <button className={skin.dialogButtonSecondary} onClick={sources.playFile}>Play now with live analysis</button>
      </ModalDialog>}
      {sendspin.state.active && showControls && (
        <SendspinBar
          skin={skin}
          output={sendspin.output}
          sendspin={sendspin.state}
          sendspinCommand={sendspin.command}
          sendspinSeek={sendspin.seek}
          sendspinSeekRelative={sendspin.seekRelative}
          getProgress={sendspin.getProgress}
          updateSendspin={sendspin.update}
          ma={sendspin.ma}
          maReady={sendspin.maReady}
          queue={sendspin.queue}
          maPermissions={sendspin.maPermissions}
        />
      )}

      {error && dialog !== 'sendspin' && (
        <div className={skin.errorBanner}>
          <span>{error}</span>
          <button onClick={() => setError(null)} className="text-red-300 hover:text-white transition-colors cursor-pointer flex-shrink-0">
            <X size={16} />
          </button>
        </div>
      )}

      {showPicker && (
        <VisualizerPicker
          active={activeVisualizer}
          skin={skin}
          shufflePool={shufflePool}
          shuffleEnabled={shuffleEnabled}
          shuffleInterval={shuffleInterval}
          onShuffleInterval={setShuffleInterval}
          onShuffle={changeShuffle}
          onTogglePool={(id) => setShufflePool(pool =>
            pool.includes(id) ? pool.filter(p => p !== id) : [...pool, id]
          )}
          onClose={() => setShowPicker(false)}
          onSelect={(id) => {
            setActiveVisualizer(id);
            if (startedSource && id !== activeVisualizer) {
              reportUsage({ visualizer: id, source: startedSource, trigger: 'select', shuffle: shuffleEnabled });
            }
          }}
        />
      )}

      {dialog !== 'sendspin' && sendspin.state.active && (sendspin.state.pairingCode || sendspin.state.pairing === 'pending') && (
        <ModalDialog skin={skin} panelClassName={skin.dialog} labelledBy="pair-title" onClose={sendspin.output.cancelPairing}>
          <h3 id="pair-title" className={skin.dialogTitle}>Pair with Sendspin</h3>
          <PairingPrompt skin={skin} state={sendspin.state} output={sendspin.output}/>
          <button className={skin.dialogButtonSecondary} onClick={sendspin.output.cancelPairing}>Cancel pairing</button>
        </ModalDialog>
      )}
      {dialog === 'sendspin' && (
        <SendspinDialog
          skin={skin}
          setShowSendspinDialog={close}
          sendspinUrl={sources.sendspinUrl}
          setSendspinUrl={sources.setSendspinUrl}
          output={sendspin.output}
          state={sendspin.state}
          sendspinReady={sendspin.ready}
          sendspinConnecting={sendspin.connecting}
          startSendspin={sources.connect}
          error={error}
        />
      )}
    </div>
  );
}
