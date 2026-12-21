import { useEffect, useRef, useState } from 'react';
import { captureMicrophone, captureSystemAudio } from '../audio/sources/capture';
import { Player } from '../audio/sources/player';
import { lastSendspinServer, normalizeSendspinUrl } from '../audio/sources/sendspinState';
import { startTestAudio, testAudioParams } from '../audio/sources/testFile';
import type { Station } from '../audio/sources/radio';
import type { AudioInput } from '../audio/types';
import type { StyleId } from '../audio/core/styles';
import type { AudioSource } from './analytics';
import { useSendspin } from './useSendspin';

interface Session {
  source: AudioSource;
  input: AudioInput;
  dispose(): void;
}

type Dialog = 'sources' | 'sendspin' | 'radio' | 'file' | null;
const stopTracks = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop());

export function useAudioSource(style: StyleId, neural: boolean) {
  const [session, setSession] = useState<Session | null>(null);
  const [playerStarted, setPlayerStarted] = useState(false);
  const current = useRef<Session | null>(null);
  const preparing = useRef<Player | null>(null);
  const [progress, setProgress] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState<string | null>(null);
  const [sendspinUrl, setSendspinUrl] = useState(lastSendspinServer);
  const request = useRef(0);

  const sendspin = useSendspin(dialog === 'sendspin', {
    onStream: stream => {
      if (stream) {
        // The SDK announces its existing stream again on each playing-state update.
        // Its controller owns the tracks and tears them down on disconnect.
        const input = current.current?.input;
        if (input?.kind === 'stream' && input.stream === stream) return;
        replace({ source: 'sendspin', input: { kind: 'stream', stream }, dispose: () => {} });
      } else if (current.current?.source === 'sendspin') replace(null);
    },
    onError: setError,
    onActivated: () => setDialog(null),
  });

  function replace(next: Session | null) {
    request.current++;
    current.current?.dispose();
    current.current = next;
    setSession(next);
  }

  function cancelPreparation() {
    preparing.current?.dispose();
    preparing.current = null;
  }

  function close() {
    cancelPreparation();
    if (dialog === 'sendspin' && sendspin.connecting) sendspin.disconnect();
    setDialog(null);
  }

  function stop() {
    cancelPreparation();
    sendspin.disconnect();
    replace(null);
    setDialog(null);
  }

  function connect() {
    request.current++;
    setError(null);
    const url = normalizeSendspinUrl(sendspinUrl);
    setSendspinUrl(url);
    void sendspin.connect(url);
  }

  function activatePlayer(player: Player) {
    sendspin.disconnect();
    setPlayerStarted(false);
    player.onFirstPlay = () => setPlayerStarted(true);
    replace({ source: player.kind, input: { kind: 'player', player }, dispose: () => player.dispose() });
    setDialog(null);
  }

  function playStation(station: Station) {
    const player = new Player('radio', station.name);
    activatePlayer(player);
    player.openStation(station.url);
  }

  function playFile() {
    const player = preparing.current;
    if (!player) return;
    preparing.current = null;
    player.skip();
    activatePlayer(player);
    if (!player.timeline) player.play();
  }

  async function openFile(file: File) {
    cancelPreparation();
    request.current++;
    setError(null);
    setProgress(0);
    const player = preparing.current = new Player('file', file.name);
    setDialog('file');
    try {
      await player.prepare(file, style, setProgress);
    } catch {
      // The browser may support streaming playback even when full decoding fails.
      if (preparing.current !== player) return;
      if (player.error) {
        setError(player.error);
        close();
        return;
      }
    }
    if (preparing.current === player) playFile();
  }

  async function capture(source: 'microphone' | 'system') {
    setDialog(null);
    const id = ++request.current;
    try {
      const stream: MediaStream = source === 'microphone' ? await captureMicrophone()
        : await captureSystemAudio(() => {
          if (current.current?.input.kind === 'stream' && current.current.input.stream === stream) replace(null);
        });
      if (request.current !== id) { stopTracks(stream); return; }
      sendspin.disconnect();
      replace({ source, input: { kind: 'stream', stream }, dispose: () => stopTracks(stream) });
    } catch (e) {
      if (request.current === id) setError(e instanceof Error ? e.message : 'Could not capture audio.');
    }
  }

  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get('sendspin');
    if (param) {
      setSendspinUrl(normalizeSendspinUrl(param));
      setDialog('sendspin');
    }
    const test = testAudioParams();
    const id = ++request.current;
    if (test) {
      startTestAudio(test.url, test.start).then(t => {
        if (request.current !== id) { t.stop(); return; }
        (window as unknown as { __voltvizTestAudio?: HTMLMediaElement }).__voltvizTestAudio = t.element;
        replace({ source: 'test', input: { kind: 'stream', stream: t.stream }, dispose: () => t.stop() });
      }).catch(() => { if (request.current === id) setError('Failed to start test audio'); });
    }
    return () => {
      request.current++;
      cancelPreparation();
      current.current?.dispose();
    };
  }, []);

  const player = session?.input.kind === 'player' ? session.input.player : null;
  const startedSource = player && !playerStarted ? undefined : session?.source;
  const prepared = !neural && player?.timeline?.map.profile.style === style;
  return { session, dialog, setDialog, close, stop, sendspin, connect, sendspinUrl, setSendspinUrl, error, setError,
    openFile, progress, playFile, playStation, capture, player, prepared, startedSource };
}
