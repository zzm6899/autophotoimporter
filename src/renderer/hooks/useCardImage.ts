import { useEffect, useState, type RefObject } from 'react';
import { cardImageUrl } from '../utils/cardImage';

const CARD_DWELL_MS = 200;

/**
 * Upgrades a grid thumbnail to a 720px image when the card has more physical
 * pixels than the thumbnail. The thumbnail stays up until the replacement is
 * decoded, and cards that scroll straight past never ask for one.
 */
export function useCardImage(
  containerRef: RefObject<HTMLElement | null>,
  thumbnailSrc: string | undefined,
): string | undefined {
  const [upgraded, setUpgraded] = useState<{ from: string; image: HTMLImageElement } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !thumbnailSrc) return;
    let started = false;
    let cancelled = false;
    let timer: number | undefined;
    const check = () => {
      if (started) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const thumbnailWidth = el.querySelector('img')?.naturalWidth || 320;
        const url = cardImageUrl(thumbnailSrc, el.clientWidth * (window.devicePixelRatio || 1), thumbnailWidth);
        if (!url) return;
        started = true;
        const image = new Image();
        image.src = url;
        // Holding the element keeps its bytes, so the visible <img> swaps at once.
        image.decode()
          .then(() => { if (!cancelled) setUpgraded({ from: thumbnailSrc, image }); })
          .catch(() => undefined);
      }, CARD_DWELL_MS);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [containerRef, thumbnailSrc]);

  return thumbnailSrc && upgraded?.from === thumbnailSrc ? upgraded.image.src : thumbnailSrc;
}
