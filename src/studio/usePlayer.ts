import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type Region = [number, number];

/** Playback uses the same decoded samples and clock as the offline analysis. */
export function usePlayer(audio: AudioBuffer) {
  const ctx = useRef<AudioContext | null>(null);
  const source = useRef<AudioBufferSourceNode | null>(null);
  const gain = useRef<GainNode | null>(null);
  const start = useRef(0);
  const paused = useRef(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(0.75);
  const [loop, setLoop] = useState<Region | null>(null);

  function stop() {
    const node = source.current;
    if (node) {
      node.onended = null;
      node.stop();
      node.disconnect();
      source.current = null;
    }
  }
  // Keep the first audible time with the playhead. A seek or loop must not
  // light up a marker that was just before the start of the new passage.
  const playhead = useCallback(() => {
    if (!source.current || !ctx.current) return { time: paused.current, from: paused.current };
    const t = ctx.current.currentTime - start.current;
    if (loop && t >= loop[1]) {
      return { time: loop[0] + (t - loop[0]) % (loop[1] - loop[0]), from: loop[0] };
    }
    return { time: Math.min(t, audio.duration), from: paused.current };
  }, [loop, audio]);
  const position = useCallback(() => playhead().time, [playhead]);
  function play(at: number, repeat = loop) {
    stop();
    const context = ctx.current ??= new AudioContext();
    if (!gain.current) {
      gain.current = context.createGain();
      gain.current.connect(context.destination);
    }
    gain.current.gain.value = volume;
    void context.resume();
    const node = context.createBufferSource();
    node.buffer = audio;
    node.connect(gain.current);
    if (repeat) {
      node.loop = true;
      [node.loopStart, node.loopEnd] = repeat;
      if (at < repeat[0] || at >= repeat[1]) at = repeat[0];
    } else if (at >= audio.duration) at = 0;
    paused.current = at;
    source.current = node;
    start.current = context.currentTime - at;
    node.onended = () => {
      if (source.current !== node) return;
      source.current = null;
      node.disconnect();
      setPlaying(false);
      setTime(paused.current = audio.duration);
    };
    node.start(0, at);
    setPlaying(true);
  }
  function toggle() {
    if (!source.current) play(paused.current);
    else {
      setTime(paused.current = position());
      stop();
      setPlaying(false);
    }
  }
  function seek(t: number) {
    const at = Math.max(0, Math.min(t, audio.duration));
    const repeat = loop && at >= loop[0] && at < loop[1] ? loop : null;
    if (!repeat) setLoop(null);
    setTime(paused.current = at);
    if (source.current) {
      if (at === audio.duration) { stop(); setPlaying(false); }
      else play(at, repeat);
    }
  }
  function repeat(range: Region | null) {
    const at = position();
    setLoop(range);
    const next = range && (at < range[0] || at >= range[1]) ? range[0] : at;
    setTime(paused.current = next);
    if (source.current) play(next, range);
  }
  useEffect(() => {
    stop();
    setTime(paused.current = 0);
    setLoop(null);
    setPlaying(false);
  }, [audio]);
  useEffect(() => () => { stop(); void ctx.current?.close(); }, []);
  return {
    time, position, playhead, playing, toggle, seek, loop, repeat, volume,
    adjust(v: number) {
      if (gain.current) gain.current.gain.value = v;
      setVolume(v);
    },
  };
}

// Only the playhead and the transport need a frame clock. Leave the event
// table and tuning form alone throughout playback.
export function usePlayhead({ playing, time, playhead }: ReturnType<typeof usePlayer>) {
  const [clock, setClock] = useState(playhead);
  useLayoutEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      setClock(playhead());
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [playing, playhead, time]);
  return playing ? clock : { time, from: time };
}
