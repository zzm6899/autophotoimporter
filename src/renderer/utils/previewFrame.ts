import type { MediaFile } from '../../shared/types';

/** Width of the main-process `detail` variant; wider sources need `full`. */
export const DETAIL_PREVIEW_WIDTH = 3840;

export interface FrameSize { width: number; height: number }
export type LoadedPreview = { src: string } & FrameSize;

const MAX_FRAMES = 4000;
const frameByPath = new Map<string, FrameSize>();
const frameByCamera = new Map<string, FrameSize>();

type FrameFile = Pick<MediaFile, 'path' | 'extension' | 'cameraMake' | 'cameraModel'>;

function cameraKey(file: FrameFile): string {
  return `${file.cameraMake ?? ''}|${file.cameraModel ?? ''}|${file.extension}`;
}

/**
 * Previews are measured in the sensor's stored axes. A camera JPEG served as-is
 * keeps its EXIF rotation, which the browser applies to naturalWidth/Height
 * even though it is painted unrotated, so turn those sizes back.
 */
export function inStoredAxes(size: FrameSize, reference: FrameSize | undefined): FrameSize {
  if (!reference || (size.width > size.height) === (reference.width > reference.height)) return size;
  return { width: size.height, height: size.width };
}

export function rememberFrameSize(file: FrameFile, size: FrameSize): void {
  if (size.width <= 0 || size.height <= 0) return;
  frameByPath.set(file.path, size);
  frameByCamera.set(cameraKey(file), size);
  if (frameByPath.size > MAX_FRAMES) frameByPath.delete(frameByPath.keys().next().value as string);
}

/**
 * Shape to lay a photo out in before its preview is decoded. Cameras letterbox
 * 3:2 frames into a 160x120 EXIF thumbnail, so trusting the thumbnail made the
 * photo change size when the preview arrived. Any other thumbnail shape is
 * real (an in-camera crop) and wins over the camera's usual frame.
 */
export function predictFrameSize(file: FrameFile, thumbnail: FrameSize | null): FrameSize | null {
  const known = frameByPath.get(file.path);
  if (known) return known;
  const usual = frameByCamera.get(cameraKey(file));
  if (!thumbnail) return usual ?? null;
  const shape = thumbnail.width / thumbnail.height;
  const letterboxShape = Math.abs(shape - 4 / 3) < 0.02;
  // 320x213 is the same frame as 1920x1280 apart from rounding.
  const sameShape = !!usual && Math.abs(shape - usual.width / usual.height) < 0.02;
  return letterboxShape || sameShape ? usual ?? thumbnail : thumbnail;
}

/** Which higher-resolution pass, if any, the displayed pixels call for. */
export function neededVariant(
  physicalWidth: number,
  preview: FrameSize | undefined,
  detail: FrameSize | undefined,
): 'detail' | 'full' | null {
  if (detail) {
    // A narrower detail means the source itself had no more pixels to give.
    return detail.width >= DETAIL_PREVIEW_WIDTH && physicalWidth > detail.width * 1.05 ? 'full' : null;
  }
  return preview && physicalWidth > preview.width * 1.05 ? 'detail' : null;
}

const RAPID_NAVIGATION_MS = 120;
const RAPID_NAVIGATION_DELAY_MS = 80;
let lastFocusChangeAt = Number.NEGATIVE_INFINITY;

/**
 * Delay before asking for an uncached preview. A single press starts at once;
 * key-repeat waits until the photo stops changing so that passed frames do not
 * queue decodes ahead of the one the photographer lands on.
 */
export function focusLoadDelay(now: number): number {
  const rapid = now - lastFocusChangeAt < RAPID_NAVIGATION_MS;
  lastFocusChangeAt = now;
  return rapid ? RAPID_NAVIGATION_DELAY_MS : 0;
}
