import { useEffect, useId, useRef } from 'react';
import { X, ImageOff, Shuffle, Check, ChevronDown } from 'lucide-react';
import { visualizers } from '../visualizers/registry';
import type { VisualizerType } from '../visualizers/registry';
import type { SkinDefinition } from '../skins';
import ModalDialog from './ModalDialog';
import { SHUFFLE_PRESETS } from './useAppState';

// Only the hashed asset URLs are inlined here; the images themselves load
// lazily as cards scroll into view.
const previewUrls = import.meta.glob<string>('../images/previews/*.jpg', {
  eager: true,
  import: 'default',
  query: '?url',
});

const previewFor = (id: string): string | undefined =>
  previewUrls[`../images/previews/${id}.jpg`];

interface VisualizerPickerProps {
  active: VisualizerType;
  skin: SkinDefinition;
  shufflePool: readonly VisualizerType[];
  shuffleEnabled: boolean;
  shuffleInterval: number;
  onShuffleInterval: (seconds: number) => void;
  onShuffle: (enabled: boolean) => void;
  onTogglePool: (id: VisualizerType) => void;
  onSelect: (id: VisualizerType) => void;
  onClose: () => void;
}

export default function VisualizerPicker({ active, skin, shufflePool, shuffleEnabled, shuffleInterval,
  onShuffleInterval, onShuffle, onTogglePool, onSelect, onClose }: VisualizerPickerProps) {
  const titleId = useId();
  const count = shufflePool.length;
  const activeCardRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeCardRef.current?.focus();
    activeCardRef.current?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <ModalDialog
      skin={skin}
      panelClassName={skin.pickerPanel}
      labelledBy={titleId}
      onClose={onClose}
      testId="visualizer-picker"
    >
      <div className="flex justify-between items-center mb-4 flex-shrink-0">
        <h3 id={titleId} className={skin.pickerTitle}>Visualizers</h3>
        <button type="button" onClick={onClose} className={`p-2 -m-2 ${skin.pickerClose}`} aria-label="Close">
          <X size={20} />
        </button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4 overflow-y-auto overscroll-contain p-1 pr-2">
        {visualizers.map(v => {
          const url = previewFor(v.id);
          const isActive = v.id === active;
          const inPool = shufflePool.includes(v.id);
          return (
            // Cards and shuffle badges are sibling buttons (nesting them is invalid HTML)
            <div key={v.id} className="relative">
              <button
                type="button"
                onClick={() => onTogglePool(v.id)}
                className={`absolute top-2 right-2 z-10 ${inPool ? skin.pickerBadgeActive : skin.pickerBadge}`}
                aria-pressed={inPool}
                aria-label={`Include ${v.name} in shuffle`}
                title={inPool ? 'Remove from shuffle' : 'Include in shuffle'}
                data-testid={`viz-pool-${v.id}`}
              >
                <Shuffle size={12} />
                {inPool && <Check size={12} />}
              </button>
              <button
                type="button"
                ref={isActive ? activeCardRef : undefined}
                onClick={() => {
                  onSelect(v.id);
                  onClose();
                }}
                className={`w-full ${skin.pickerCard} ${isActive ? skin.pickerCardActive : ''}`}
                aria-pressed={isActive}
                data-testid={`viz-card-${v.id}`}
              >
                {/* The aspect box lives on a plain div, and the card button must not be
                    overflow-hidden: either way an aspect-sized lazy image contributes no
                    height during grid row sizing, collapsing the rows on first open. */}
                <div className="relative w-full aspect-video overflow-hidden rounded-t-[inherit]">
                  {url ? (
                    <img src={url} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-black/40 to-black/10">
                      <ImageOff size={24} className="opacity-40" />
                    </div>
                  )}
                </div>
                <span className={skin.pickerCardLabel}>{v.name}</span>
              </button>
            </div>
          );
        })}
      </div>
      {(count > 0 || shuffleEnabled) && (
        <div className="flex flex-wrap shrink-0 items-center justify-between gap-2 mt-3 pt-3 border-t border-current/15">
          <p aria-live="polite" className="flex-1 text-sm">
            {count === 1 ? 'Select one more visualizer to shuffle.' : count ? `${count} selected` : 'All visualizers'}
          </p>
          {count !== 1 && (
            <div className="relative max-sm:order-last max-sm:w-full">
              <select aria-label="Shuffle interval" className={`${skin.select} w-full`}
                value={shuffleInterval} onChange={e => onShuffleInterval(Number(e.target.value))}>
                {SHUFFLE_PRESETS.map(p => (
                  <option key={p.value} value={p.value} className={skin.selectOption}>
                    {p.value === 60 ? 'Every minute' : `Every ${p.label}`}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"/>
            </div>
          )}
          {(count >= 2 || shuffleEnabled) && (
            <button type="button" className={`flex items-center justify-center gap-2 ${shuffleEnabled ? skin.dialogButtonSecondary : skin.dialogButtonPrimary}`}
              onClick={() => {
                onShuffle(!shuffleEnabled);
                if (!shuffleEnabled) onClose();
              }}>
              <Shuffle size={16}/>
              {shuffleEnabled ? 'Stop shuffle' : 'Start shuffle'}
            </button>
          )}
        </div>
      )}
    </ModalDialog>
  );
}
