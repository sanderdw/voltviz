import { useId } from 'react';
import { X } from 'lucide-react';
import { normalizeSendspinUrl } from '../audio/sources/sendspinState';
import type { SkinDefinition } from '../skins';
import ModalDialog from './ModalDialog';

import type { SendspinState } from '../audio/sources/sendspinState';
import type { SendspinOutputControls } from './useSendspin';

type PairingProps = { skin: SkinDefinition; state: SendspinState; output: SendspinOutputControls };

export function PairingPrompt({ skin, state, output }: PairingProps) {
  if (state.pairingCode) return <div role="status" className={skin.dialogText}>
    Enter this code on your Sendspin server
    <div className="text-center text-2xl tracking-widest font-mono my-2">{state.pairingCode}</div>
  </div>;
  if (state.pairing === 'pending') return <button className={skin.dialogButtonPrimary} onClick={output.allowPairing}>Allow pairing</button>;
  return state.pairing && <p role="status" className={skin.dialogText}>Pairing with the server…</p>;
}

interface SendspinDialogProps extends PairingProps {
  error: string | null;
  setShowSendspinDialog: (v: boolean) => void;
  sendspinUrl: string;
  setSendspinUrl: (v: string) => void;
  sendspinReady: boolean;
  sendspinConnecting: boolean;
  startSendspin: () => void;
}

export default function SendspinDialog({ skin, state, output, error, setShowSendspinDialog, sendspinUrl, setSendspinUrl, sendspinReady, sendspinConnecting, startSendspin }: SendspinDialogProps) {
  const titleId = useId();
  const inputId = useId();
  const close = () => setShowSendspinDialog(false);
  const canConnect = sendspinReady && !sendspinConnecting && !!sendspinUrl.trim();

  return (
    <ModalDialog skin={skin} panelClassName={skin.dialog} labelledBy={titleId} onClose={close}>
      <div className={skin.dialogHeader}>
        <h3 id={titleId} className={skin.dialogTitle}>Connect to Sendspin</h3>
        <button type="button" onClick={close} aria-label="Close" className={skin.dialogClose}>
          {skin.dialogCloseIcon ? <X className={skin.dialogCloseIcon} /> : 'X'}
        </button>
      </div>
      <label htmlFor={inputId} className={`block ${skin.dialogText}`}>
        Enter your Sendspin server address. Bare hostnames use HTTPS.
      </label>
      <input
        id={inputId}
        type="url"
        disabled={sendspinConnecting}
        value={sendspinUrl}
        onChange={e => setSendspinUrl(e.target.value)}
        onBlur={e => setSendspinUrl(normalizeSendspinUrl(e.target.value))}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && canConnect) {
            startSendspin();
          }
        }}
        placeholder="http://homeassistant.local:8927"
        className={skin.dialogInput}
        autoFocus
      />
      <details className={skin.dialogText}>
        <summary className="cursor-pointer">Player name · {output.preferences.name.trim() || 'VoltViz'}</summary>
        <input aria-label="Player name" className={skin.dialogInput} maxLength={60} disabled={sendspinConnecting}
          placeholder="VoltViz" value={output.preferences.name}
          onChange={e => output.changePreferences({ name: e.target.value })}/>
      </details>
      <label className={`${skin.dialogText} flex items-center gap-2 cursor-pointer`}>
        <input type="checkbox" disabled={sendspinConnecting} checked={output.preferences.silent}
          onChange={e => output.changePreferences({ silent: e.target.checked })}/>
        Visualize only · no sound on this device
      </label>
      <PairingPrompt skin={skin} state={state} output={output}/>
      {error && <p role="alert" className={skin.dialogText}>{error}</p>}
      {!sendspinReady && !error && <p role="status" className={skin.dialogText}>Loading Sendspin…</p>}
      <button type="button" className={skin.dialogButtonSecondary} disabled={sendspinConnecting}
        onClick={() => setSendspinUrl('https://sendspin-demo.voltviz.com')}>Use demo server</button>
      <div className="flex gap-3 justify-end">
        <button
          type="button"
          onClick={close}
          className={skin.dialogButtonSecondary}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => startSendspin()}
          disabled={!canConnect}
          className={skin.dialogButtonPrimary}
        >
          {sendspinConnecting ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </ModalDialog>
  );
}
