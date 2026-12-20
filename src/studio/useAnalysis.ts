import { useEffect, useRef, useState } from 'react';
import { mono, type Reply, type Request } from '../audio/offline';
import { defaults, sameProfile, type Analysis, type Comparison, type Profile } from './model';

// Share the default analysis between views until a control changes.
function slot(profile: Profile): Comparison {
  return sameProfile(profile, defaults) ? 'Original' : 'Tuned';
}

export function useAnalysis(audio: AudioBuffer, profile: Profile) {
  const worker = useRef<Worker | null>(null);
  const seq = useRef(0);
  const [cache, setCache] = useState<Partial<Record<Comparison, Analysis>>>({});
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState(false);

  useEffect(() => {
    setError(false);
    setCache({});
    setProgress(0);
    const w = worker.current = new Worker(new URL('../audio/analyze.worker.ts', import.meta.url), { type: 'module' });
    const samples = mono(audio);
    w.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (worker.current !== w || data.id !== seq.current) return;
      if ('progress' in data) setProgress(data.progress);
      else {
        setCache(prev => ({ ...prev, [slot(data.result.profile)]: data.result }));
        setProgress(1);
      }
    };
    w.onerror = () => setError(true);
    w.postMessage({ samples, rate: audio.sampleRate } satisfies Request, [samples.buffer]);
    return () => { w.terminate(); worker.current = null; };
  }, [audio]);

  const key = slot(profile);
  const cached = cache[key];
  const current = cached && sameProfile(cached.profile, profile) ? cached : undefined;
  useEffect(() => {
    if (current) return;
    const id = ++seq.current;
    setProgress(0);
    const timer = setTimeout(() => worker.current?.postMessage({ profile, id } satisfies Request), key === 'Tuned' ? 180 : 0);
    return () => {
      clearTimeout(timer);
      // Reverting to a cached profile needs no new request, but still
      // invalidate a response for the profile we just left.
      if (id === seq.current) seq.current++;
    };
  }, [audio, current, key, profile]);
  return { current, progress, error };
}
