/**
 * sendspin-js 6.1.0 has no public pre-volume stream. Keep the SDK's decoder,
 * clock and scheduler, and use its external-volume mode (unity gain). Insert
 * our own speaker gain before the SDK's original sink, before connecting to
 * the server. Android plays directly, other browsers play a MediaStream.
 * Fail closed on an SDK layout change rather than playing at full volume.
 */
interface Scheduler {
  audioContext: AudioContext;
  gainNode: GainNode;
  streamDestination?: MediaStreamAudioDestinationNode;
  syncDelayMs: number;
  isAndroid: boolean;
}

export function splitPlayerOutput(player: unknown, silent: boolean) {
  const scheduler = (player as { scheduler?: Scheduler })?.scheduler;
  if (!scheduler?.audioContext || !scheduler.gainNode || !Number.isFinite(scheduler.syncDelayMs)) {
    throw new Error('Cannot initialize Sendspin audio output.');
  }
  const { audioContext: context, gainNode: source, streamDestination, syncDelayMs } = scheduler;
  const sink = streamDestination ?? (scheduler.isAndroid ? context.destination : null);
  if (!sink) throw new Error('Cannot find the Sendspin audio destination.');

  const speakers = context.createGain();
  const analysis = context.createMediaStreamDestination();
  // The scheduler advances playback for an external device's delay. Put
  // that time back only on the analysis branch so the visuals follow it.
  const delay = context.createDelay(5);
  delay.delayTime.value = syncDelayMs / 1000;
  speakers.gain.value = 0;
  source.disconnect(sink);
  source.connect(speakers).connect(sink);
  source.connect(delay).connect(analysis);

  let level = 0;
  let previous = 0;
  const apply = () => {
    const target = silent ? 0 : level;
    if (target === previous) return;
    previous = target;
    const gain = speakers.gain;
    const now = context.currentTime;
    const current = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(current, now);
    // Short fade to exact silence without a click. A remote unmute
    // while silent leaves the target unchanged and cannot restart the ramp.
    if (!target) gain.linearRampToValueAtTime(0, now + 0.008);
    else gain.setTargetAtTime(target, now, 0.015);
  };
  return {
    stream: analysis.stream,
    syncDelayMs,
    setVolume(volume: number, muted: boolean) {
      // Same perceptual curve as sendspin-js. Remote volume changes must
      // never clear the browser's independent visualize-only setting.
      level = muted ? 0 : (volume / 100) ** 1.5;
      apply();
    },
    setSilent(value: boolean) { silent = value; apply(); },
    setDelay(ms: number) { delay.delayTime.value = ms / 1000; },
    close() {
      speakers.disconnect();
      delay.disconnect();
      analysis.stream.getTracks().forEach(track => track.stop());
    },
  };
}
