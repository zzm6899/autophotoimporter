import type { MediaFile } from './types';

type FaceBox = NonNullable<MediaFile['faceBoxes']>[number];

const area = (box: FaceBox): number => Math.max(0, box.width) * Math.max(0, box.height);

/**
 * The people a photo is about. Faces under a fifth of the largest face's area
 * (under ~45% of its width) are background strangers: they must not decide who
 * is blinking, who is missing, or which frame of a group shot wins.
 */
export function prominentFaces(boxes: readonly FaceBox[] | undefined): FaceBox[] {
  if (!boxes || boxes.length === 0) return [];
  const largest = boxes.reduce((best, box) => Math.max(best, area(box)), 0);
  return boxes.filter((box) => area(box) >= largest * 0.2);
}

/** How decisive the classifier was, 0..1. 0.5 is a coin toss from either side. */
function verdictStrength(box: FaceBox): number {
  if (box.eyeState !== 'open' && box.eyeState !== 'closed') return 0;
  if (typeof box.eyeOpenConfidence !== 'number' || !Number.isFinite(box.eyeOpenConfidence)) return 0.7;
  return Math.max(0, Math.min(1, Math.abs(box.eyeOpenConfidence - 0.5) * 2));
}

export interface EyeStateSummary {
  /** Prominent faces, including those whose eyes could not be judged. */
  people: number;
  open: number;
  closed: number;
  /** Share of the frame's subject weight confidently known to have closed eyes, 0..1. */
  closedShare: number;
}

const MIN_VERDICT = 0.3;

/**
 * Measured open/closed eyes among the prominent faces. Relies only on the
 * classifier's `eyeState`; `eyeScore`/`eyeSharpness` describe focus and never
 * imply a blink. Unknown faces count as people but never as blinking.
 */
export function summarizeEyeState(file: Pick<MediaFile, 'faceBoxes'>): EyeStateSummary {
  const faces = prominentFaces(file.faceBoxes);
  const summary: EyeStateSummary = { people: faces.length, open: 0, closed: 0, closedShare: 0 };
  if (faces.length === 0) return summary;
  const largest = Math.max(...faces.map(area), 1e-6);
  const sharpest = Math.max(...faces.map((box) => box.eyeSharpness ?? 0));
  let total = 0;
  let closed = 0;
  for (const box of faces) {
    const offCentre = Math.min(1, Math.abs(box.x + box.width / 2 - 0.5) * 2);
    const focus = sharpest > 0 && typeof box.eyeSharpness === 'number' ? box.eyeSharpness / sharpest : 1;
    const weight = Math.sqrt(area(box) / largest) * (1 - offCentre * 0.3) * (0.5 + focus * 0.5);
    const strength = verdictStrength(box);
    total += weight;
    if (strength < MIN_VERDICT) continue;
    if (box.eyeState === 'closed') {
      summary.closed++;
      closed += weight * strength;
    } else {
      summary.open++;
    }
  }
  summary.closedShare = total > 0 ? closed / total : 0;
  return summary;
}

/** "eyes closed" / "2 of 5 people blinking", or undefined when nobody is known to be. */
export function describeClosedEyes(summary: EyeStateSummary): string | undefined {
  if (summary.closed === 0) return undefined;
  return summary.people === 1 ? 'eyes closed' : `${summary.closed} of ${summary.people} people blinking`;
}
