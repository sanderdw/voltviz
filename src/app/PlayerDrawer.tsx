import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { SkinDefinition } from '../skins';

// Whether the bar is slid down stays with this browser. Storage can be unavailable (private
// mode, blocked site data): then the bar just starts shown.
function readHidden(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function storeHidden(key: string, hidden: boolean): void {
  try {
    if (hidden) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch { /* not remembered */ }
}

interface PlayerDrawerProps {
  source: 'sendspin' | 'file' | 'radio';
  skin: SkinDefinition;
  title?: string | null;
  panel?: ReactNode;
  onCollapse?(): void;
  children: ReactNode;
}

export default function PlayerDrawer({ source, skin, title, panel, onCollapse, children }: PlayerDrawerProps) {
  const key = `voltviz:${source}BarHidden`;
  const [hidden, setHidden] = useState(() => readHidden(key));
  const controlsId = `${source}-controls`;
  const width = source === 'file' ? 'w-full max-w-4xl' : source === 'radio' ? 'w-full max-w-lg' : 'max-w-full';

  const toggleHidden = () => {
    const next = !hidden;
    if (next) onCollapse?.();
    setHidden(next);
    storeHidden(key, next);
  };

  return (
    <div className="fixed bottom-0 left-0 right-0 z-50 flex flex-col items-center pointer-events-none">
      {panel}
      {/* A drawer: hidden, it slides down until only its handle (h-7) is left on screen */}
      <div
        className={`flex flex-col items-center ${width} transition-transform duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none ${hidden ? 'translate-y-[calc(100%-1.75rem)]' : ''}`}
        data-testid={`${source}-drawer`}
      >
        <button
          onClick={toggleHidden}
          // Above the bar, so the tab covers the bar's top border and looks attached
          className={`${skin.sendspinHandle} relative z-10 h-7`}
          title={hidden ? 'Show player' : 'Hide player'}
          aria-label={hidden ? 'Show player' : 'Hide player'}
          aria-expanded={!hidden}
          aria-controls={controlsId}
          data-testid={`${source}-toggle`}
        >
          <ChevronDown size={14} className={`flex-shrink-0 transition-transform duration-500 motion-reduce:transition-none ${hidden ? 'rotate-180' : ''}`} />
          {/* What is playing, while the bar is down */}
          <span
            className={`overflow-hidden transition-[max-width,opacity] duration-500 motion-reduce:transition-none ${hidden && title ? 'max-w-[60vw] sm:max-w-80 opacity-100' : 'max-w-0 opacity-0'}`}
            aria-hidden="true"
          >
            <span className="block pl-1.5 truncate">{hidden && title}</span>
          </span>
        </button>

        <div
          id={controlsId}
          className={`${skin.sendspinBar} ${source === 'sendspin' ? '' : 'w-full'} transition-opacity duration-500 motion-reduce:transition-none ${hidden ? 'opacity-0' : ''}`}
          inert={hidden}
          data-testid={controlsId}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
