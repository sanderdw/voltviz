import { Square, Settings2, Maximize, ChevronDown, LayoutGrid, Shuffle } from 'lucide-react';
import githubIcon from '../images/GitHub_Invertocat_White.svg';
import type { SkinDefinition } from '../skins';
import { visualizerNames, type VisualizerType } from '../visualizers/registry';
import type { AudioSource } from './analytics';
import { sources } from './SourceChooser';

interface HeaderProps {
  skin: SkinDefinition;
  current?: AudioSource;
  activeVisualizer: VisualizerType;
  shuffleEnabled: boolean;
  showSettings: boolean;
  setShowPicker: (v: boolean) => void;
  setShowSettings: (v: boolean) => void;
  setShowControls: (v: boolean) => void;
  changeSource: () => void;
  stopStream: () => void;
}

const ICON_ONLY = 'justify-center max-xl:px-2.5 pointer-coarse:min-h-10 pointer-coarse:min-w-10';

export default function Header({ skin, current, activeVisualizer, shuffleEnabled, showSettings, setShowPicker, setShowSettings,
  setShowControls, changeSource, stopStream }: HeaderProps) {
  const source = current && sources[current];
  const SceneIcon = shuffleEnabled ? Shuffle : LayoutGrid;
  return (
    <header className={`${skin.header} app-header ${source ? 'running' : ''}`}>
      <div className="brand min-w-0 mr-auto">
        <h1 className={skin.title}>VoltViz<span className={skin.titleAccent}> Music Visualizer</span></h1>
        <p className={skin.subtitle}>inspired by winamp - created by <a href="https://github.com/sanderdw/voltviz" target="_blank" rel="noopener noreferrer" className={skin.link}>sanderdw</a></p>
      </div>
      <div className="header-pickers">
        {source && <button type="button" className={`${skin.buttonSecondary} source-button`}
          title="Change audio source" aria-label={`Change audio source, ${source.name}`} aria-haspopup="dialog" onClick={changeSource}>
          <source.icon size={16}/><span>{source.name}</span>
        </button>}
        <button onClick={() => setShowPicker(true)} className={`${skin.pickerButton} scene-toggle`}
          data-testid="visualizer-picker-open" aria-haspopup="dialog"
          aria-label={`Choose visualizer, ${visualizerNames[activeVisualizer]}${shuffleEnabled ? ', shuffle on' : ''}`}>
          <SceneIcon size={16} className="shrink-0"/>
          <span className="truncate">{visualizerNames[activeVisualizer]}</span>
          <ChevronDown size={14} className="shrink-0"/>
        </button>
      </div>
      <a href="https://github.com/sanderdw/voltviz" target="_blank" rel="noopener noreferrer"
        className={`shrink-0 inline-flex justify-center items-center ${skin.githubLink}`}
        title="GitHub" aria-label="Open GitHub profile">
        <img src={githubIcon} alt="GitHub" width={20} height={20} className={skin.githubIcon}/>
      </a>
      {source && <>
        <button onClick={() => setShowControls(false)} className={`${skin.buttonGhost} ${ICON_ONLY}`} aria-label="Hide UI" title="Hide UI">
          <Maximize size={16}/><span className="hidden xl:inline">Hide UI</span>
        </button>
        <button onClick={() => setShowSettings(!showSettings)} className={`${skin.buttonGhost} ${ICON_ONLY}`} aria-label="Settings" title="Settings">
          <Settings2 size={16}/><span className="hidden xl:inline">Settings</span>
        </button>
        <button onClick={stopStream} className={`${skin.buttonDanger} ${ICON_ONLY}`} aria-label="Stop" title="Stop">
          <Square size={16}/><span className="hidden xl:inline">Stop</span>
        </button>
      </>}
    </header>
  );
}
