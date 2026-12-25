import { afterEach, describe, expect, it } from 'vitest';
import { groupBursts } from '../burst';
import { summarizeEyeState } from '../eye-state';
import { autoCullGroup, bestInGroup, buildAutoCullProposal, configureReviewProfile, rankBestShots, selectKeepersToTarget } from '../review';
import { findExposureBrackets, findRawJpegPartners, splitBurstByScene } from '../shot-groups';
import type { MediaFile } from '../types';

type Face = NonNullable<MediaFile['faceBoxes']>[number];

const face = (eyeState?: Face['eyeState'], overrides: Partial<Face> = {}): Face => ({
  x: 0.4, y: 0.2, width: 0.2, height: 0.25, score: 0.95, eyeSharpness: 0.7, eyeScore: 2, eyeState,
  eyeOpenConfidence: eyeState === 'open' ? 0.95 : eyeState === 'closed' ? 0.05 : undefined,
  ...overrides,
});

const row = (states: Array<Face['eyeState']>): Face[] =>
  states.map((state, index) => face(state, { x: 0.1 + index * 0.16, width: 0.09, height: 0.12 }));

function shot(path: string, overrides: Partial<MediaFile> & { focus?: number } = {}): MediaFile {
  const { focus = 1200, ...rest } = overrides;
  return {
    path, name: path.split('/').pop()!, size: 1, type: 'photo', extension: path.slice(path.lastIndexOf('.')),
    sharpnessScore: 1500, subjectSharpnessScore: focus, reviewScore: 80, blurRisk: 'low',
    reviewAnalysisStage: 'subjects', faceDetection: 'native',
    sceneAnalysis: { kind: 'people', confidence: 1, subjectSharpnessScore: focus, subjectFocusConfidence: 0.9 },
    ...rest,
  };
}

const portrait = (path: string, eyeState: Face['eyeState'], overrides: Parameters<typeof shot>[1] = {}) =>
  shot(path, { faceBoxes: [face(eyeState)], faceCount: 1, personCount: 1, personBoxes: [{ x: 0.3, y: 0.15, width: 0.4, height: 0.8, score: 0.9 }], ...overrides });

const burst = (files: MediaFile[], id = 'b'): MediaFile[] =>
  files.map((file, index) => ({ ...file, burstId: id, burstIndex: index + 1, burstSize: files.length }));

afterEach(() => configureReviewProfile('general'));

describe('closed eyes', () => {
  it('prefers open eyes and says why the other frame lost', () => {
    const files = burst([portrait('/closed.jpg', 'closed'), portrait('/open.jpg', 'open')]);
    const proposal = buildAutoCullProposal(files);
    expect(proposal.keep).toEqual(['/open.jpg']);
    // The classifier misreads some smiles and narrow eyes, so it never rejects alone.
    expect(proposal.reject).toEqual([]);
    expect(autoCullGroup(files).reasons['/closed.jpg']).toEqual(['eyes closed']);
  });

  it.each(['balanced', 'aggressive'] as const)('needs a second, independent defect to reject a blink (%s)', (confidence) => {
    for (const mode of ['general', 'cosplay', 'hyrox-endurance'] as const) {
      configureReviewProfile(mode);
      const open = portrait('/open.jpg', 'open');
      expect(autoCullGroup(burst([portrait('/closed.jpg', 'closed'), open]), { confidence }).reject).toEqual([]);
    }
    configureReviewProfile('general');
    const blurred = portrait('/closed.jpg', 'closed', { focus: 150, sharpnessScore: 200, blurRisk: 'high' });
    expect(autoCullGroup(burst([blurred, portrait('/open.jpg', 'open')]), { confidence }).reject).toEqual(['/closed.jpg']);
  });

  it('keeps the sharper finish-line frame in HYROX even when the eyes read closed', () => {
    configureReviewProfile('hyrox-endurance');
    const files = burst([portrait('/peak.jpg', 'closed'), portrait('/soft.jpg', 'open', { focus: 800 })]);
    expect(rankBestShots(files)[0].path).toBe('/peak.jpg');
  });

  it('never proposes a lone closed-eye frame, or one whose alternatives are not better, as a reject', () => {
    expect(buildAutoCullProposal([portrait('/lone.jpg', 'closed')]).reject).toEqual([]);
    expect(buildAutoCullProposal(burst([portrait('/a.jpg', 'closed'), portrait('/b.jpg', 'closed')])).reject).toEqual([]);
    expect(buildAutoCullProposal(burst([portrait('/a.jpg', 'closed'), portrait('/b.jpg', 'unknown')])).reject).toEqual([]);
    const softer = buildAutoCullProposal(burst([portrait('/closed.jpg', 'closed'), portrait('/soft.jpg', 'open', { focus: 700 })]));
    expect(softer.reject).not.toContain('/closed.jpg');
  });

  it('treats unknown and missing eye state identically, whatever the eye texture', () => {
    for (const eyeState of ['unknown', undefined] as const) {
      expect(summarizeEyeState({ faceBoxes: [face(eyeState, { eyeScore: 0, eyeSharpness: 0.05 })] }))
        .toMatchObject({ people: 1, open: 0, closed: 0, closedShare: 0 });
    }
  });

  it('counts blinkers among the people in the photo, not background strangers', () => {
    const strangers = [0.05, 0.9].map((x) => face('closed', { x, width: 0.03, height: 0.04 }));
    const everyoneOpen = shot('/open.jpg', { faceBoxes: [...row(['open', 'open', 'open', 'open', 'open']), ...strangers], faceCount: 7 });
    const twoBlink = shot('/blink.jpg', { faceBoxes: row(['open', 'closed', 'open', 'closed', 'open']), faceCount: 5 });
    const files = burst([twoBlink, everyoneOpen]);
    expect(rankBestShots(files)[0].path).toBe('/open.jpg');
    const decision = autoCullGroup(files, { confidence: 'aggressive' });
    expect(decision.reasons['/blink.jpg']).toContain('2 of 5 people blinking');
  });

  it('lets sharpness beat a blink in action genres', () => {
    const files = burst([portrait('/peak.jpg', 'closed'), portrait('/soft.jpg', 'open', { focus: 800 })]);
    configureReviewProfile('taekwondo');
    expect(rankBestShots(files)[0].path).toBe('/peak.jpg');
    configureReviewProfile('general');
    expect(rankBestShots(files)[0].path).toBe('/soft.jpg');
  });
});

describe('shots that must not be culled against each other', () => {
  it('never splits a RAW from its JPEG', () => {
    const pair = burst([portrait('/c/IMG_1.CR3', 'open', { focus: 900 }), portrait('/c/IMG_1.JPG', 'open', { focus: 1400 })]);
    const single = buildAutoCullProposal(pair);
    expect(single.reject).toEqual([]);

    const soft = { focus: 150, sharpnessScore: 200, blurRisk: 'high' } as const;
    const files = burst([...pair, portrait('/c/IMG_2.CR3', 'closed', soft), portrait('/c/IMG_2.JPG', 'closed', soft)]);
    const proposal = buildAutoCullProposal(files);
    expect(proposal.keep.sort()).toEqual(['/c/IMG_1.CR3', '/c/IMG_1.JPG']);
    expect(proposal.reject.sort()).toEqual(['/c/IMG_2.CR3', '/c/IMG_2.JPG']);
    const decision = autoCullGroup(files);
    expect(decision.keep.sort()).toEqual(['/c/IMG_1.CR3', '/c/IMG_1.JPG']);
    expect(decision.reject.sort()).toEqual(['/c/IMG_2.CR3', '/c/IMG_2.JPG']);

    const target = selectKeepersToTarget(files, { target: 1 });
    expect(target.kept).toBe(1);
    expect(target.keep.sort()).toEqual(['/c/IMG_1.CR3', '/c/IMG_1.JPG']);
  });

  it('respects a manual mark on one half of a pair', () => {
    const files = burst([portrait('/IMG_1.CR3', 'open'), portrait('/IMG_1.JPG', 'open', { pick: 'rejected' })]);
    const rejectedJpeg = buildAutoCullProposal(files);
    expect(rejectedJpeg.reject).toEqual(['/IMG_1.JPG']);
    const picked = buildAutoCullProposal(burst([portrait('/IMG_1.CR3', 'open'), portrait('/IMG_1.JPG', 'open', { pick: 'selected' })]));
    expect(picked.keep).toEqual(['/IMG_1.JPG']);
    expect(picked.uncertain).toEqual(['/IMG_1.CR3']);
  });

  it('pairs across memory cards only when time and camera agree', () => {
    const raw = shot('/slot1/DSC_1.NEF', { dateTaken: '2026-01-01T00:00:00.000Z', cameraModel: 'Z8' });
    const jpeg = shot('/slot2/DSC_1.JPG', { dateTaken: '2026-01-01T00:00:00.000Z', cameraModel: 'Z8' });
    const later = shot('/slot2/DSC_1.JPG', { dateTaken: '2026-02-01T00:00:00.000Z', cameraModel: 'Z8' });
    expect(findRawJpegPartners([raw, jpeg]).get(raw.path)?.path).toBe(jpeg.path);
    expect(findRawJpegPartners([raw, later]).size).toBe(0);
  });

  it('leaves an exposure bracket alone', () => {
    const files = burst([-1.3, 0, 1.3].map((ev, index) => shot(`/hdr${index}.jpg`, {
      iso: 100, exposureValue: 10 + ev, focus: [1200, 1300, 300][index], blurRisk: index === 2 ? 'high' : 'low',
      visualHash: '0123456789abcdef',
    })));
    expect(findExposureBrackets(files).size).toBe(3);
    expect(buildAutoCullProposal(files, { confidence: 'aggressive' }).reject).toEqual([]);
    expect(autoCullGroup(files, { confidence: 'aggressive' }).reject).toEqual([]);
    const drifting = burst([10, 10.1, 11.2].map((exposureValue, index) => shot(`/ae${index}.jpg`, { iso: 100, exposureValue })));
    expect(findExposureBrackets(drifting).size).toBe(0);
  });

  it('judges a burst that chained across subjects scene by scene', () => {
    const first = ['0000000000000000', '0000000000000003'];
    const second = ['ffffffff00000000', 'fffffff000000000'];
    const files = burst([
      portrait('/a1.jpg', 'open', { visualHash: first[0] }),
      portrait('/a2.jpg', 'closed', { visualHash: first[1] }),
      portrait('/b1.jpg', 'closed', { visualHash: second[0], focus: 500 }),
      portrait('/b2.jpg', 'open', { visualHash: second[1], focus: 500 }),
    ]);
    expect(splitBurstByScene(files).map((scene) => scene.length)).toEqual([2, 2]);
    expect(buildAutoCullProposal(files).keep.sort()).toEqual(['/a1.jpg', '/b2.jpg']);
    expect(autoCullGroup(files).keep.sort()).toEqual(['/a1.jpg', '/b2.jpg']);
    // Each scene is represented before either gets a second frame.
    expect(selectKeepersToTarget(files, { target: 2 }).keep.sort()).toEqual(['/a1.jpg', '/b2.jpg']);
  });

  it('does not call matching compositions hours apart duplicates when filling a target', () => {
    const at = (path: string, dateTaken: string, focus: number) =>
      shot(path, { dateTaken, focus, visualHash: '00ff00ff00ff00ff' });
    const files = [
      at('/booth-morning.jpg', '2026-01-01T09:00:00.000Z', 1500),
      at('/booth-morning-repeat.jpg', '2026-01-01T09:00:04.000Z', 1400),
      at('/booth-evening.jpg', '2026-01-01T17:00:00.000Z', 900),
    ];
    expect(selectKeepersToTarget(files, { target: 2 }).keep.sort()).toEqual(['/booth-evening.jpg', '/booth-morning.jpg']);
  });
});

describe('group decisions', () => {
  it('still rejects a blurred frame when the two best frames are a tie', () => {
    const files = burst([portrait('/a.jpg', 'open'), portrait('/b.jpg', 'open'), portrait('/blur.jpg', 'open', { focus: 90, blurRisk: 'high' })]);
    const proposal = buildAutoCullProposal(files);
    expect(proposal.reject).toEqual(['/blur.jpg']);
    expect(proposal.keep).toHaveLength(1);
  });

  it('is independent of input order and never empties a group', () => {
    const files = burst([
      portrait('/x/IMG_10.jpg', 'open'), portrait('/x/IMG_9.jpg', 'open'), portrait('/y/IMG_9.jpg', 'open'),
      portrait('/x/IMG_8.jpg', 'closed'), portrait('/x/IMG_7.jpg', 'open', { focus: 60, blurRisk: 'high' }),
    ]).map((file) => ({ ...file, burstIndex: undefined }));
    const reference = rankBestShots(files).map((file) => file.path);
    for (let shift = 1; shift < files.length; shift++) {
      const rotated = [...files.slice(shift), ...files.slice(0, shift)];
      expect(rankBestShots(rotated).map((file) => file.path)).toEqual(reference);
    }
    for (const confidence of ['conservative', 'balanced', 'aggressive'] as const) {
      const decision = autoCullGroup(files, { confidence });
      expect(decision.keep.length).toBeGreaterThan(0);
      expect(decision.keep.filter((path) => decision.reject.includes(path))).toEqual([]);
    }
  });

  it('proposes nothing for rejection when every frame is unusable', () => {
    const files = burst([portrait('/a.jpg', 'closed', { focus: 20, blurRisk: 'high' }), portrait('/b.jpg', 'open', { focus: 22, blurRisk: 'high' })]);
    expect(bestInGroup(files)).toBeNull();
    expect(buildAutoCullProposal(files).reject).toEqual([]);
  });

  it('keeps protected, rated and picked frames whatever their quality', () => {
    const files = burst([
      portrait('/best.jpg', 'open'),
      portrait('/protected.jpg', 'closed', { isProtected: true, focus: 20, blurRisk: 'high' }),
      portrait('/rated.jpg', 'closed', { rating: 1, focus: 20, blurRisk: 'high' }),
      portrait('/picked.jpg', 'closed', { pick: 'selected', focus: 20, blurRisk: 'high' }),
    ]);
    const proposal = buildAutoCullProposal(files, { confidence: 'aggressive' });
    expect(proposal.reject).toEqual([]);
    expect(proposal.keep).toEqual(expect.arrayContaining(['/protected.jpg', '/rated.jpg', '/picked.jpg']));
  });
});

describe('burst order', () => {
  const at = (name: string, overrides: Partial<MediaFile> = {}) => shot(`/dcim/${name}`, {
    cameraMake: 'Canon', cameraModel: 'R5', dateTaken: '2026-04-22T10:00:00.000Z', ...overrides,
  });

  it('follows the file counter through a rollover inside one second', () => {
    const grouped = groupBursts(['IMG_0001.JPG', 'IMG_9999.JPG', 'IMG_0002.JPG', 'IMG_9998.JPG'].map((name) => at(name)), { windowSec: 2 });
    expect(grouped.slice().sort((a, b) => a.burstIndex! - b.burstIndex!).map((file) => file.name))
      .toEqual(['IMG_9998.JPG', 'IMG_9999.JPG', 'IMG_0001.JPG', 'IMG_0002.JPG']);
  });

  it('keeps two photographers on the same camera model apart', () => {
    const grouped = groupBursts([
      at('A_1.JPG', { photographerCode: 'A' }), at('B_1.JPG', { photographerCode: 'B' }),
      at('A_2.JPG', { photographerCode: 'A' }), at('B_2.JPG', { photographerCode: 'B' }),
    ], { windowSec: 2 });
    expect(grouped[0].burstId).toBe(grouped[2].burstId);
    expect(grouped[0].burstId).not.toBe(grouped[1].burstId);
  });
});
