import { PREVIEW_PROTOCOL_SCHEME } from '../../shared/types';

// Camera JPEGs carry 160px thumbnails and generated ones are 320px. Allow slight
// upscaling before paying for more.
const MAX_UPSCALE = 1.25;

/** URL of the 720px card image, or undefined when the thumbnail is enough. */
export function cardImageUrl(
  thumbnailSrc: string,
  physicalWidth: number,
  thumbnailWidth: number,
): string | undefined {
  if (physicalWidth <= thumbnailWidth * MAX_UPSCALE) return undefined;
  if (!thumbnailSrc.startsWith(`${PREVIEW_PROTOCOL_SCHEME}:`)) return undefined;
  const url = new URL(thumbnailSrc);
  if (url.searchParams.get('variant') !== 'thumb') return undefined;
  url.searchParams.set('variant', 'card');
  return url.toString();
}
