/**
 * Open/closed-eye evidence from YuNet landmarks and a tiny patch classifier.
 *
 * Pure geometry, sampling, and decision code: no Electron, Sharp, or ONNX here,
 * so the preprocessing worker, the face engine, and tests share one contract.
 * Classifier: OCEC-S (MIT), RGB 24x40 patches, output = probability of open.
 * Confirmation: open-closed-eye-0001 (Apache-2.0), output = [closed, open].
 * Everything fails towards "unknown". A photographer loses far more from an
 * open-eyed frame called a blink than from a blink that is left for them.
 */

export type EyeState = 'open' | 'closed' | 'unknown';

interface Point { x: number; y: number }

export interface EyePixelSource {
  data: Uint8Array;
  width: number;
  height: number;
  channels: 3 | 4;
  /** True for BGR(A) byte order. */
  bgr: boolean;
}

export const EYE_PATCH_WIDTH = 40;
export const EYE_PATCH_HEIGHT = 24;
export const EYE_PATCH_BYTES = EYE_PATCH_WIDTH * EYE_PATCH_HEIGHT * 3;

/**
 * Crop shapes as fractions of the interocular distance. A single framing calls
 * some open eyes closed; four framings rarely agree on the same mistake.
 */
export const EYE_PATCH_SHAPES: ReadonlyArray<readonly [width: number, height: number]> = [
  [0.5, 0.25], [0.5, 0.32], [0.6, 0.3], [0.6, 0.4],
];
export const EYE_PATCHES_PER_FACE = EYE_PATCH_SHAPES.length * 2;
/** Square crop for the independent second opinion on a suspected blink. */
export const EYE_CONFIRM_SIZE = 32;
export const EYE_CONFIRM_BYTES = EYE_CONFIRM_SIZE * EYE_CONFIRM_SIZE * 3;
const EYE_CONFIRM_SCALE = 0.6;
/** Classifier patches for both eyes followed by one confirmation crop per eye. */
export const FACE_EYE_BYTES = EYE_PATCH_BYTES * EYE_PATCHES_PER_FACE + EYE_CONFIRM_BYTES * 2;

export interface EyeStatePolicy {
  /** Interocular distance, in decoded pixels, below which an eye is unknown. */
  minInterocularPx: number;
  /** Largest tolerated horizontal nose offset from the eye midpoint (0 = frontal). */
  maxYaw: number;
  /** Lowest patch luma deviation that still carries eyelid detail. */
  minContrast: number;
  /** An eye at or above this open probability is open. */
  openThreshold: number;
  /** Every patch of both eyes must be at or below this to suspect a blink. */
  closedThreshold: number;
  /** The second model must not see either eye as open beyond this. */
  confirmClosedThreshold: number;
}

export const EYE_STATE_POLICY: Readonly<EyeStatePolicy> = Object.freeze({
  minInterocularPx: 32,
  maxYaw: 0.35,
  minContrast: 8,
  openThreshold: 0.5,
  closedThreshold: 0.05,
  confirmClosedThreshold: 0.7,
});

export interface EyeGeometry {
  /** Pixel centres of the image-left and image-right eye. */
  eyes: readonly [Point, Point];
  axis: Point;
  interocularPx: number;
  /** Signed nose offset along the eye axis, in half-interocular units. */
  yaw: number;
}

/** Landmarks are normalised to the upright frame, in YuNet's five-point order. */
export function eyeGeometry(
  landmarks: readonly Point[],
  width: number,
  height: number,
): EyeGeometry | null {
  if (landmarks.length < 3 || !(width > 0) || !(height > 0)) return null;
  const points = landmarks.slice(0, 3).map((point) => ({ x: point.x * width, y: point.y * height }));
  if (points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return null;
  const [first, second, nose] = points;
  const [left, right] = first.x <= second.x ? [first, second] : [second, first];
  const dx = right.x - left.x;
  const dy = right.y - left.y;
  const interocularPx = Math.hypot(dx, dy);
  if (interocularPx < 1) return null;
  const axis = { x: dx / interocularPx, y: dy / interocularPx };
  const offset = (nose.x - (left.x + right.x) / 2) * axis.x + (nose.y - (left.y + right.y) / 2) * axis.y;
  return { eyes: [left, right], axis, interocularPx, yaw: offset / (interocularPx / 2) };
}

/**
 * Sample one roll-aligned RGB eye patch. Larger regions are area-averaged so a
 * 200px eye and a 30px eye reach the classifier with comparable detail.
 * Returns null when a meaningful part of the eye lies outside the frame.
 */
export function sampleEyePatch(
  source: EyePixelSource,
  centre: Point,
  axis: Point,
  widthPx: number,
  heightPx: number,
  outputWidth = EYE_PATCH_WIDTH,
  outputHeight = EYE_PATCH_HEIGHT,
): Uint8Array | null {
  const { data, width, height, channels, bgr } = source;
  const reach = widthPx * 0.4;
  if (!(widthPx >= 2) || !(heightPx >= 1) || width < 2 || height < 2 ||
    data.length < width * height * channels ||
    centre.x - reach < 0 || centre.y - reach < 0 ||
    centre.x + reach > width - 1 || centre.y + reach > height - 1) return null;
  const output = new Uint8Array(outputWidth * outputHeight * 3);
  const perPixel = Math.max(1, Math.min(8, Math.ceil(widthPx / outputWidth)));
  const stepX = widthPx / (outputWidth * perPixel);
  const stepY = heightPx / (outputHeight * perPixel);
  const samples = perPixel * perPixel;
  const red = bgr ? 2 : 0;
  const blue = bgr ? 0 : 2;
  for (let row = 0; row < outputHeight; row++) {
    for (let column = 0; column < outputWidth; column++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let subY = 0; subY < perPixel; subY++) {
        const v = (row * perPixel + subY + 0.5) * stepY - heightPx / 2;
        for (let subX = 0; subX < perPixel; subX++) {
          const u = (column * perPixel + subX + 0.5) * stepX - widthPx / 2;
          const x = Math.max(0, Math.min(width - 1.001, centre.x + u * axis.x - v * axis.y));
          const y = Math.max(0, Math.min(height - 1.001, centre.y + u * axis.y + v * axis.x));
          const x0 = Math.floor(x);
          const y0 = Math.floor(y);
          const fx = x - x0;
          const fy = y - y0;
          const topLeft = (y0 * width + x0) * channels;
          const bottomLeft = topLeft + width * channels;
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          r += data[topLeft + red] * w00 + data[topLeft + channels + red] * w10 +
            data[bottomLeft + red] * w01 + data[bottomLeft + channels + red] * w11;
          g += data[topLeft + 1] * w00 + data[topLeft + channels + 1] * w10 +
            data[bottomLeft + 1] * w01 + data[bottomLeft + channels + 1] * w11;
          b += data[topLeft + blue] * w00 + data[topLeft + channels + blue] * w10 +
            data[bottomLeft + blue] * w01 + data[bottomLeft + channels + blue] * w11;
        }
      }
      const target = (row * outputWidth + column) * 3;
      output[target] = Math.round(r / samples);
      output[target + 1] = Math.round(g / samples);
      output[target + 2] = Math.round(b / samples);
    }
  }
  return output;
}

export function eyePatchContrast(patch: Uint8Array): number {
  let sum = 0;
  let squares = 0;
  const count = patch.length / 3;
  for (let offset = 0; offset < patch.length; offset += 3) {
    const luma = patch[offset] * 0.299 + patch[offset + 1] * 0.587 + patch[offset + 2] * 0.114;
    sum += luma;
    squares += luma * luma;
  }
  const mean = sum / count;
  return Math.sqrt(Math.max(0, squares / count - mean * mean));
}

/** Upstream contract: RGB planes, value / 255. */
export function writeEyeTensor(patch: Uint8Array, target: Float32Array, offset = 0): void {
  const plane = EYE_PATCH_WIDTH * EYE_PATCH_HEIGHT;
  for (let pixel = 0; pixel < plane; pixel++) {
    target[offset + pixel] = patch[pixel * 3] / 255;
    target[offset + plane + pixel] = patch[pixel * 3 + 1] / 255;
    target[offset + plane * 2 + pixel] = patch[pixel * 3 + 2] / 255;
  }
}

/** Upstream contract of the confirmation model: BGR planes, (value - 127) / 255. */
export function writeEyeConfirmTensor(patch: Uint8Array, target: Float32Array): void {
  const plane = EYE_CONFIRM_SIZE * EYE_CONFIRM_SIZE;
  for (let pixel = 0; pixel < plane; pixel++) {
    target[pixel] = (patch[pixel * 3 + 2] - 127) / 255;
    target[plane + pixel] = (patch[pixel * 3 + 1] - 127) / 255;
    target[plane * 2 + pixel] = (patch[pixel * 3] - 127) / 255;
  }
}

/**
 * All patches for one face, image-left eye first, or null when the face cannot
 * support a judgement at this resolution.
 */
export function sampleFaceEyePatches(
  source: EyePixelSource,
  landmarks: readonly Point[],
  policy: EyeStatePolicy = EYE_STATE_POLICY,
): Uint8Array | null {
  const geometry = eyeGeometry(landmarks, source.width, source.height);
  if (!geometry || geometry.interocularPx < policy.minInterocularPx ||
    Math.abs(geometry.yaw) > policy.maxYaw) return null;
  const output = new Uint8Array(FACE_EYE_BYTES);
  let offset = 0;
  for (const eye of geometry.eyes) {
    for (const [width, height] of EYE_PATCH_SHAPES) {
      const patch = sampleEyePatch(
        source, eye, geometry.axis, width * geometry.interocularPx, height * geometry.interocularPx,
      );
      if (!patch || eyePatchContrast(patch) < policy.minContrast) return null;
      output.set(patch, offset);
      offset += EYE_PATCH_BYTES;
    }
  }
  const confirmSize = EYE_CONFIRM_SCALE * geometry.interocularPx;
  for (const eye of geometry.eyes) {
    const patch = sampleEyePatch(
      source, eye, geometry.axis, confirmSize, confirmSize, EYE_CONFIRM_SIZE, EYE_CONFIRM_SIZE,
    );
    if (!patch) return null;
    output.set(patch, offset);
    offset += EYE_CONFIRM_BYTES;
  }
  return output;
}

export interface EyeStateResult {
  eyeState: EyeState;
  eyeOpenConfidence?: number;
}

/** Combine one face's per-patch open probabilities (EYE_PATCHES_PER_FACE values). */
export function classifyFaceEyes(
  probabilities: ArrayLike<number>,
  policy: EyeStatePolicy = EYE_STATE_POLICY,
): EyeStateResult {
  const perEye = EYE_PATCH_SHAPES.length;
  if (probabilities.length !== perEye * 2) return { eyeState: 'unknown' };
  let highest = 0;
  const means = [0, 0];
  for (let index = 0; index < perEye * 2; index++) {
    const value = probabilities[index];
    if (!Number.isFinite(value) || value < 0 || value > 1) return { eyeState: 'unknown' };
    highest = Math.max(highest, value);
    means[index < perEye ? 0 : 1] += value / perEye;
  }
  const confidence = Math.round(Math.min(means[0], means[1]) * 1000) / 1000;
  // A blink closes both eyes: every framing of both must agree. A wink, a
  // sunglass reflection, or one shadowed eye stays unknown. The caller must
  // still pass this result through confirmClosedEyes.
  if (highest <= policy.closedThreshold) return { eyeState: 'closed', eyeOpenConfidence: confidence };
  if (Math.min(means[0], means[1]) >= policy.openThreshold) {
    return { eyeState: 'open', eyeOpenConfidence: confidence };
  }
  return { eyeState: 'unknown' };
}

/**
 * Keep `closed` only when a separately trained model agrees. On its own each
 * classifier calls a noticeable share of real open eyes closed, but they rarely
 * make the same mistake.
 */
export function confirmClosedEyes(
  result: EyeStateResult,
  confirmOpenProbabilities: readonly number[],
  policy: EyeStatePolicy = EYE_STATE_POLICY,
): EyeStateResult {
  if (result.eyeState !== 'closed') return result;
  const agreed = confirmOpenProbabilities.length === 2 &&
    confirmOpenProbabilities.every((value) => value >= 0 && value <= policy.confirmClosedThreshold);
  return agreed ? result : { eyeState: 'unknown' };
}

/** Interocular pixels to aim for when a larger decode is worth paying for. */
const TARGET_INTEROCULAR_PX = 36;
export const MAX_EYE_DECODE_DIMENSION = 4096;

/**
 * Long side to decode so small faces reach a judgeable size, or null when the
 * existing surface is sufficient or the file has no useful extra resolution.
 */
export function eyeDecodeDimension(
  interocularsPx: readonly number[],
  surfaceLongSide: number,
  sourceLongSide: number,
  policy: EyeStatePolicy = EYE_STATE_POLICY,
): number | null {
  const available = Math.min(sourceLongSide, MAX_EYE_DECODE_DIMENSION);
  if (!(surfaceLongSide > 0) || available < surfaceLongSide * 1.15) return null;
  let required = 0;
  for (const interocular of interocularsPx) {
    if (interocular >= policy.minInterocularPx) continue;
    // Faces that stay too small even at full resolution must not cost a decode.
    if (interocular * (available / surfaceLongSide) < policy.minInterocularPx) continue;
    required = Math.max(required, surfaceLongSide * TARGET_INTEROCULAR_PX / interocular);
  }
  return required > 0 ? Math.round(Math.min(available, required)) : null;
}
