import { useId } from 'react';
import { X } from 'lucide-react';
import { normalizeSendspinUrl } from '../audio/sources/sendspinState';
import type { SkinDefinition } from '../skins';
import ModalDialog from './ModalDialog';

interface SendspinDialogProps {
  skin: SkinDefinition;
  setShowSendspinDialog: (v: boolean) => void;
  sendspinUrl: string;
  setSendspinUrl: (v: string) => void;
  sendspinConnecting: boolean;
  startSendspin: () => void;
}

export default function SendspinDialog({ skin, setShowSendspinDialog, sendspinUrl, setSendspinUrl, sendspinConnecting, startSendspin }: SendspinDialogProps) {
  const titleId = useId();
  const inputId = useId();
  const close = () => setShowSendspinDialog(false);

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
        value={sendspinUrl}
        onChange={e => setSendspinUrl(e.target.value)}
        onBlur={e => setSendspinUrl(normalizeSendspinUrl(e.target.value))}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && sendspinUrl.trim() && !sendspinConnecting) {
            startSendspin();
          }
        }}
        placeholder="http://homeassistant.local:8927"
        className={skin.dialogInput}
        autoFocus
      />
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
          disabled={!sendspinUrl.trim() || sendspinConnecting}
          className={skin.dialogButtonPrimary}
        >
          {sendspinConnecting ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </ModalDialog>
  );
}
