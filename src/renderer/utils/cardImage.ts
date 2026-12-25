import { PREVIEW_PROTOCOL_SCHEME } from '../../shared/types';

// Scan thumbnails are 320px at most; allow slight upscaling before paying for more.
const SHARP_ENOUGH_CARD_PIXELS = 360;

/** URL of the 720px card image, or undefined when the thumbnail is enough. */
export function cardImageUrl(thumbnailSrc: string, physicalWidth: number): string | undefined {
  if (physicalWidth <= SHARP_ENOUGH_CARD_PIXELS) return undefined;
  if (!thumbnailSrc.startsWith(`${PREVIEW_PROTOCOL_SCHEME}:`)) return undefined;
  const url = new URL(thumbnailSrc);
  if (url.searchParams.get('variant') !== 'thumb') return undefined;
  url.searchParams.set('variant', 'card');
  return url.toString();
}
