import { useEffect, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import './VinylBackground.css';

export default function VinylBackground({ covered }: { covered: boolean }) {
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const update = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const action = paused ? 'Resume background animation' : 'Pause background animation';
  return <>
    <div className="vinyl-backdrop" aria-hidden="true" data-paused={paused || covered || hidden}>
      <div className="vinyl-disc">
        <div className="vinyl-reflection" />
        <div className="vinyl-label">VoltViz</div>
      </div>
    </div>
    <button type="button" className="vinyl-motion" aria-label={action} title={action}
      onClick={() => setPaused(!paused)}>
      {paused ? <Play size={14}/> : <Pause size={14}/>}
    </button>
  </>;
}
