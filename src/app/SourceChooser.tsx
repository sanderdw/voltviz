import { useRef } from 'react';
import { ArrowRight, FileMusic, Mic, MonitorUp, Radio, X } from 'lucide-react';
import logo from '../images/sendspin-logo.svg';
import type { SkinDefinition } from '../skins';
import type { AudioSource } from './analytics';
import ModalDialog from './ModalDialog';

export const sources = {
  system: { name: 'System Audio', icon: MonitorUp, detail: 'Share audio from a tab or screen' },
  sendspin: { name: 'Sendspin', icon: () => <img src={logo} className="sendspin-mark" width="21" alt=""/>, detail: 'Music Assistant or another Sendspin server' },
  file: { name: 'Local File', icon: FileMusic },
  radio: { name: 'Radio', icon: Radio },
  microphone: { name: 'Microphone', icon: Mic },
  test: { name: 'Test audio', icon: FileMusic },
};

export default function SourceChooser({ skin, current, onFile, onChoose, onClose, stop }: {
  onFile(file: File): void;
  skin: SkinDefinition; current?: AudioSource; onChoose(source: AudioSource): void; onClose(): void; stop(): void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const choice = (id: AudioSource) => {
    const source = sources[id];
    return <button key={id} className={skin.buttonSecondary} aria-label={source.name}
      onClick={() => {
        if (id === 'file') fileInput.current?.click();
        else if (current === id && id !== 'radio') onClose();
        else onChoose(id);
      }}>
      <source.icon size={17} strokeWidth={1.6}/>
      <strong>{source.name}</strong>
      {'detail' in source && <><small>{source.detail}</small><ArrowRight className="go" size={18}/></>}
    </button>;
  };
  const chooser = <div className="source-chooser">
      <input hidden ref={fileInput} type="file" aria-label="Local music file"
        accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aac,.opus" onChange={e => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}/>
    <h2 className={skin.heroTitle} id="sources-heading">{current ? 'Change audio source' : 'Choose an audio source'}</h2>
    <div className="primary-sources">{choice('system')}{choice('sendspin')}</div>
    <div className="other-sources">{choice('file')}{choice('radio')}{choice('microphone')}</div>
    {current && <button className={`mt-6 mx-auto ${skin.buttonDanger}`} onClick={stop}>
      {current === 'sendspin' ? 'Disconnect from Sendspin' : `Stop ${sources[current].name}`}
    </button>}
  </div>;
  if (!current) return chooser;
  return <ModalDialog skin={skin} onClose={onClose} labelledBy="sources-heading" panelClassName={`${skin.dialog} source-modal`}>
    <button className={`absolute top-3 right-3 ${skin.dialogClose}`} aria-label="Close" onClick={onClose}><X size={18}/></button>
    {chooser}
  </ModalDialog>;
}
