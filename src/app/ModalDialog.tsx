import { useEffect, useRef, type ReactNode } from 'react';
import type { SkinDefinition } from '../skins';

interface ModalDialogProps {
  skin: SkinDefinition;
  panelClassName: string;
  labelledBy: string;
  onClose: () => void;
  testId?: string;
  children: ReactNode;
}

/**
 * Native modal <dialog> with top-layer rendering, inert background, focus containment,
 * Escape / back-gesture dismissal, and light-dismiss via closedby="any" (plus pointer
 * fallback where closedBy is not yet supported).
 */
export default function ModalDialog({ skin, panelClassName, labelledBy, onClose, testId, children }: ModalDialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    // The browser queues the native `close` event asynchronously, so under React StrictMode
    // a cleanup close() can deliver its event after the remount's showModal() has reopened it.
    const handleClose = () => {
      if (!dialog.open) onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);

    let cleanupBackdrop: (() => void) | undefined;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => { pressedOutside = outside(e); };
      const onPointerUp = (e: PointerEvent) => { if (pressedOutside && outside(e)) dialog.close(); };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupBackdrop = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    if (!dialog.open) dialog.showModal();

    return () => {
      dialog.removeEventListener('close', handleClose);
      cleanupBackdrop?.();
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={`${skin.dialogOverlay} ${panelClassName}`}
      aria-labelledby={labelledBy}
      data-testid={testId}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      {children}
    </dialog>
  );
}
