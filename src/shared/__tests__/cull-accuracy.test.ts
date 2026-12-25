import { afterEach, describe, expect, it } from 'vitest';
import { buildAutoCullProposal, configureReviewProfile, rankBestShots, scoreReview } from '../review';
import type { EventMode, MediaFile } from '../types';

/**
 * Labelled synthetic bursts. Each frame starts from what really happened (how
 * soft, whose eyes were shut, how blown) and is turned into the noisy signals
 * the analysis pipeline would report. The sharpness response to blur and the
 * absolute range follow Laplacian measurements of real photos downsampled to
 * the 160px analysis preview (median ~1700; blur keeps 75% / 37% / 8%).
 */

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Truth {
  good: boolean;
  /** Share of sharpness left after blur. */
  focus?: number;
  closed?: number[];
  highlightClipping?: number;
  medianLuma?: number;
  strangers?: number;
  /** Combat contact: gap between the two athletes. */
  contactGap?: number;
}

const SLIGHT_BLUR = 0.75;
const SOFT = 0.37;
const MISSED = 0.08;

interface Scene { people: number; eventMode?: EventMode; frames: Truth[] }

function renderScene(scene: Scene, id: string, random: () => number): Array<{ file: MediaFile; good: boolean }> {
  const noise = (spread: number) => 1 + (random() * 2 - 1) * spread;
  // Dim hall to daylight.
  const level = 120 * 2 ** (random() * 4.5);
  const eyeDetail = 0.45 + random() * 0.4;
  const faceWidth = scene.people === 1 ? 0.2 : 0.09;
  const order = scene.frames.map((truth, index) => ({ truth, key: random(), index })).sort((a, b) => a.key - b.key);
  return order.map(({ truth }, index) => {
    const focus = truth.focus ?? 1;
    const subject = Math.round(level * focus * noise(0.07));
    const faces: NonNullable<MediaFile['faceBoxes']> = Array.from({ length: scene.people }, (_, person) => {
      const closed = truth.closed?.includes(person) ?? false;
      // 86% of verdicts are right, 4% are wrong and 10% come back unknown. Closed
      // lids and lashes still carry texture, so eye detail barely moves.
      const roll = random();
      const known = roll < 0.9;
      const looksClosed = roll < 0.04 ? !closed : closed;
      return {
        x: 0.5 + (person - (scene.people - 1) / 2) * faceWidth * 1.5 - faceWidth / 2,
        y: 0.25, width: faceWidth, height: faceWidth * 1.25,
        score: 0.9 * noise(0.05),
        eyeSharpness: Math.min(1, eyeDetail * Math.sqrt(focus) * noise(0.1)),
        eyeScore: eyeDetail * Math.sqrt(focus) > 0.34 ? 2 : 0,
        eyeState: known ? looksClosed ? 'closed' : 'open' : 'unknown',
        eyeOpenConfidence: known ? looksClosed ? 0.08 + random() * 0.15 : 0.77 + random() * 0.2 : undefined,
      };
    });
    for (let i = 0; i < (truth.strangers ?? 0); i++) {
      faces.push({ x: 0.03 + i * 0.05, y: 0.05, width: 0.022, height: 0.028, score: 0.7, eyeSharpness: 0.1, eyeState: 'closed', eyeOpenConfidence: 0.1 });
    }
    const gap = truth.contactGap;
    const persons = gap === undefined
      ? faces.slice(0, scene.people).map((face) => ({ x: face.x - 0.03, y: 0.22, width: face.width + 0.06, height: 0.7, score: 0.9 }))
      : [{ x: 0.24 - gap / 2, y: 0.2, width: 0.26, height: 0.7, score: 0.9 }, { x: 0.5 + gap / 2, y: 0.2, width: 0.26, height: 0.7, score: 0.9 }];
    const raw: MediaFile = {
      path: `/${id}/${index}.jpg`, name: `${index}.jpg`, size: 1, type: 'photo', extension: '.jpg',
      burstId: id, burstIndex: index + 1, burstSize: scene.frames.length,
      sharpnessScore: Math.round(level * 1.6 * (0.45 + focus * 0.55) * noise(0.05)),
      subjectSharpnessScore: subject,
      faceCount: faces.length, faceBoxes: faces, faceDetection: 'native',
      personCount: persons.length, personBoxes: persons,
      reviewAnalysisStage: 'subjects',
      sceneAnalysis: {
        kind: 'people', confidence: 1, subjectSharpnessScore: subject, subjectFocusConfidence: 0.85,
        highlightClipping: (truth.highlightClipping ?? 0.01) * noise(0.2), shadowClipping: 0.02,
        medianLuma: (truth.medianLuma ?? 115) * noise(0.05),
      },
    };
    const review = scoreReview(raw);
    return { good: truth.good, file: { ...raw, reviewScore: review.score, blurRisk: review.blurRisk, reviewReasons: review.reasons } };
  });
}

const SCENES: Record<string, Scene> = {
  'portrait blink': { people: 1, frames: [{ good: true }, { good: false, closed: [0] }, { good: false, closed: [0] }, { good: false, focus: SOFT }] },
  'portrait focus': { people: 1, frames: [{ good: true }, { good: false, focus: SLIGHT_BLUR }, { good: false, focus: SOFT }, { good: false, focus: MISSED }] },
  'group of five blinking': { people: 5, frames: [{ good: true }, { good: false, closed: [1] }, { good: false, closed: [0, 3] }, { good: false, closed: [2, 4] }, { good: false, focus: SOFT }] },
  'group with closed-eyed strangers': { people: 4, frames: [{ good: true, strangers: 3 }, { good: false, closed: [1] }, { good: false, closed: [0, 2], strangers: 1 }] },
  'group, strangers inflate the face count': { people: 3, frames: [{ good: true }, { good: false, focus: SOFT, strangers: 4 }, { good: false, closed: [1], strangers: 3 }] },
  'blown highlights': { people: 1, frames: [{ good: true }, { good: false, highlightClipping: 0.24 }, { good: false, highlightClipping: 0.3 }] },
  'flash misfire': { people: 2, frames: [{ good: true }, { good: true }, { good: false, medianLuma: 35 }] },
  'open but soft versus sharp blink-free': { people: 1, frames: [{ good: true }, { good: false, focus: MISSED }, { good: false, closed: [0], focus: SLIGHT_BLUR }] },
  'combat peak with eyes shut': { people: 2, eventMode: 'taekwondo', frames: [{ good: true, closed: [0, 1], contactGap: -0.06 }, { good: false, contactGap: 0.2 }, { good: false, contactGap: 0.25 }, { good: false, contactGap: -0.06, focus: SOFT }] },
};

const RUNS = 200;

function evaluate(name: string) {
  const scene = SCENES[name];
  const random = prng([...name].reduce((sum, char) => sum * 31 + char.charCodeAt(0) | 0, 7));
  let top = 0;
  let goodRejected = 0;
  let goodTotal = 0;
  let bad = 0;
  let badRejected = 0;
  let emptied = 0;
  for (let run = 0; run < RUNS; run++) {
    const frames = renderScene(scene, `${name}-${run}`, random);
    const files = frames.map((frame) => frame.file);
    const good = new Set(frames.filter((frame) => frame.good).map((frame) => frame.file.path));
    configureReviewProfile(scene.eventMode ?? 'general');
    if (good.has(rankBestShots(files)[0].path)) top++;
    const proposal = buildAutoCullProposal(files, { eventMode: scene.eventMode ?? 'general' });
    goodTotal += good.size;
    bad += files.length - good.size;
    for (const path of proposal.reject) {
      if (good.has(path)) goodRejected++;
      else badRejected++;
    }
    if (proposal.reject.length > 0 && proposal.keep.length === 0) emptied++;
  }
  return { top: top / RUNS, goodRejected: goodRejected / goodTotal, badRejected: badRejected / bad, emptied };
}

afterEach(() => configureReviewProfile('general'));

describe('culling accuracy on labelled bursts', () => {
  for (const name of Object.keys(SCENES)) {
    it(name, () => {
      const result = evaluate(name);
      if (process.env.CULL_EVAL) {
        console.log(`EVAL ${name.padEnd(42)} top1 ${(result.top * 100).toFixed(1)}%  good rejected ${(result.goodRejected * 100).toFixed(1)}%  bad rejected ${(result.badRejected * 100).toFixed(1)}%`);
      }
      expect(result.top).toBeGreaterThanOrEqual(0.75);
      expect(result.goodRejected).toBeLessThanOrEqual(0.02);
      expect(result.emptied).toBe(0);
    });
  }
});
