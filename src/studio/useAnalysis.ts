import { useEffect, useRef, useState } from 'react';
import { mono } from './audio';
import { defaults, sameProfile, type Analysis, type Profile, type Reply, type Request } from './model';

export function useAnalysis(audio: AudioBuffer, profile: Profile) {
  const worker = useRef<Worker | null>(null);
  const seq = useRef(0);
  const [baseline, setBaseline] = useState<Analysis>();
  const [tuned, setTuned] = useState<Analysis>();
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState(false);

  useEffect(() => {
    setError(false);
    setBaseline(undefined);
    setTuned(undefined);
    setProgress(0);
    const w = worker.current = new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' });
    const samples = mono(audio);
    w.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (worker.current !== w || data.id !== seq.current) return;
      if ('progress' in data) setProgress(data.progress);
      else {
        if (sameProfile(data.result.profile, defaults)) setBaseline(data.result);
        else setTuned(data.result);
        setProgress(1);
      }
    };
    w.onerror = () => setError(true);
    w.postMessage({ samples, rate: audio.sampleRate } satisfies Request, [samples.buffer]);
    w.postMessage({ profile: defaults, id: ++seq.current } satisfies Request);
    return () => { w.terminate(); worker.current = null; };
  }, [audio]);

  const original = sameProfile(profile, defaults);
  const current = original ? baseline : tuned;
  const pending = !current || !sameProfile(current.profile, profile);
  useEffect(() => {
    if (!baseline || !pending || original) return;
    const id = ++seq.current;
    setProgress(0);
    const timer = setTimeout(() => worker.current?.postMessage({ profile, id } satisfies Request), 180);
    return () => {
      clearTimeout(timer);
      // Reverting to a cached profile needs no new request, but still
      // invalidate a response for the profile we just left.
      if (id === seq.current) seq.current++;
    };
  }, [baseline, pending, original, profile]);
  return { baseline, current: current ?? baseline, progress, pending, error };
}
