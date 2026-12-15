import dummyCover from '../../../images/dummycover.jpg';
import type { TrackMetadata } from '../../types';

/**
 * Cover for display-only renderers. Like the Sendspin bar, these can show remote images
 * without CORS permission. Pixel-reading renderers need anonymous CORS instead.
 */
export function coverImage(initial: TrackMetadata | null, show: (image: HTMLImageElement) => void) {
  let artwork = initial?.artwork_url?.trim() || null;
  let artworkFailed = false;
  let upload: string | null = null;
  let requested: string | null = null;
  let pending: HTMLImageElement | null = null;

  function cancel() {
    if (pending) pending.onload = pending.onerror = null;
    pending = null;
  }

  function load() {
    const url = upload ?? (artworkFailed ? null : artwork) ?? dummyCover;
    if (url === requested) return;
    cancel();
    requested = url;
    const image = new Image();
    pending = image;
    image.onload = () => {
      cancel();
      show(image);
    };
    image.onerror = () => {
      cancel();
      if (url === dummyCover) return;
      if (upload) upload = null;
      else artworkFailed = true;
      load();
    };
    image.src = url;
  }

  load();
  return {
    metadata(m: TrackMetadata | null) {
      const next = m?.artwork_url?.trim() || null;
      if (next === artwork) return;
      artwork = next;
      artworkFailed = false;
      load();
    },
    setImage(url: string) {
      upload = url;
      load();
    },
    dispose: cancel,
  };
}
