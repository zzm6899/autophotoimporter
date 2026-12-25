import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EYE_STATE_MODEL_IDENTITIES } from '../face-model-manifest';
import {
  classifyFaceEyes,
  confirmClosedEyes,
  eyeDecodeDimension,
  eyeGeometry,
  FACE_EYE_BYTES,
  EYE_PATCH_HEIGHT,
  EYE_PATCH_WIDTH,
  sampleEyePatch,
  sampleFaceEyePatches,
  writeEyeConfirmTensor,
  writeEyeTensor,
} from '../eye-state';

const all = (left: number, right = left) => [...Array(4).fill(left), ...Array(4).fill(right)];

function texture(width: number, height: number, bgr: boolean) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const value = ((x >> 2) + (y >> 2)) % 2 ? 210 : 40;
      data[offset + (bgr ? 2 : 0)] = value;
      data[offset + 1] = value / 2;
      data[offset + (bgr ? 0 : 2)] = value / 4;
      data[offset + 3] = 255;
    }
  }
  return { data, width, height, channels: 4 as const, bgr };
}

const frontal = [
  { x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.5, y: 0.5 }, { x: 0.43, y: 0.6 }, { x: 0.57, y: 0.6 },
];

describe('bundled eye-state models', () => {
  it.each(Object.values(EYE_STATE_MODEL_IDENTITIES))('$fileName matches its pinned digest', (identity) => {
    const bytes = readFileSync(path.join(process.cwd(), 'third_party', identity.fileName));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(identity.sha256);
  });
});

describe('eye-state decisions', () => {
  it('reports closed only when every framing of both eyes agrees', () => {
    expect(classifyFaceEyes(all(0.01))).toEqual({ eyeState: 'closed', eyeOpenConfidence: 0.01 });
    expect(classifyFaceEyes([0.01, 0.01, 0.2, 0.01, ...Array(4).fill(0.01)]).eyeState).toBe('unknown');
  });

  it('treats a wink, partial evidence, and invalid output as unknown', () => {
    expect(classifyFaceEyes(all(0.99, 0.01))).toEqual({ eyeState: 'unknown' });
    expect(classifyFaceEyes(all(0.3))).toEqual({ eyeState: 'unknown' });
    expect(classifyFaceEyes(all(Number.NaN))).toEqual({ eyeState: 'unknown' });
    expect(classifyFaceEyes([0.01])).toEqual({ eyeState: 'unknown' });
  });

  it('uses the less open eye as the confidence', () => {
    expect(classifyFaceEyes(all(0.95, 0.6))).toEqual({ eyeState: 'open', eyeOpenConfidence: 0.6 });
  });

  it('drops an unconfirmed closed result but leaves open results alone', () => {
    const closed = classifyFaceEyes(all(0.01));
    expect(confirmClosedEyes(closed, [0.1, 0.2])).toBe(closed);
    expect(confirmClosedEyes(closed, [0.1, 0.99])).toEqual({ eyeState: 'unknown' });
    expect(confirmClosedEyes(closed, [0.1])).toEqual({ eyeState: 'unknown' });
    expect(confirmClosedEyes(closed, [Number.NaN, 0.1])).toEqual({ eyeState: 'unknown' });
    const open = classifyFaceEyes(all(0.9));
    expect(confirmClosedEyes(open, [])).toBe(open);
  });
});

describe('eye patch sampling', () => {
  it('measures roll and yaw from landmarks regardless of eye order', () => {
    const rolled = eyeGeometry([{ x: 0.6, y: 0.6 }, { x: 0.4, y: 0.4 }, { x: 0.45, y: 0.55 }], 100, 100)!;
    expect(rolled.axis.x).toBeCloseTo(Math.SQRT1_2);
    expect(rolled.axis.y).toBeCloseTo(Math.SQRT1_2);
    expect(rolled.interocularPx).toBeCloseTo(28.28, 1);
    expect(rolled.yaw).toBeCloseTo(0);
  });

  it('rejects tiny, turned, cropped, and featureless faces', () => {
    const source = texture(400, 400, false);
    expect(sampleFaceEyePatches(source, frontal)).toHaveLength(FACE_EYE_BYTES);
    expect(sampleFaceEyePatches(texture(120, 120, false), frontal)).toBeNull();
    expect(sampleFaceEyePatches(source, [frontal[0], frontal[1], { x: 0.58, y: 0.5 }])).toBeNull();
    expect(sampleFaceEyePatches(source, frontal.map((point) => ({ x: point.x - 0.39, y: point.y })))).toBeNull();
    expect(sampleFaceEyePatches({ ...source, data: new Uint8Array(source.data.length).fill(90) }, frontal)).toBeNull();
  });

  it('produces the same RGB patch from Windows/macOS BGRA and RGBA bitmaps', () => {
    expect(sampleFaceEyePatches(texture(400, 400, true), frontal))
      .toEqual(sampleFaceEyePatches(texture(400, 400, false), frontal));
  });

  it('rotates the crop with the eye line', () => {
    const size = 200;
    const data = new Uint8Array(size * size * 3);
    // A bright bar along the 45 degree eye line must come out horizontal.
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (Math.abs(x - y) <= 4) data.fill(255, (y * size + x) * 3, (y * size + x) * 3 + 3);
    }
    const patch = sampleEyePatch(
      { data, width: size, height: size, channels: 3, bgr: false },
      { x: 100, y: 100 }, { x: Math.SQRT1_2, y: Math.SQRT1_2 }, 80, 48,
    )!;
    const at = (x: number, y: number) => patch[(y * EYE_PATCH_WIDTH + x) * 3];
    expect(at(2, EYE_PATCH_HEIGHT / 2)).toBeGreaterThan(200);
    expect(at(EYE_PATCH_WIDTH - 3, EYE_PATCH_HEIGHT / 2)).toBeGreaterThan(200);
    expect(at(EYE_PATCH_WIDTH / 2, 2)).toBe(0);
  });

  it('writes each model its own channel order and range', () => {
    const patch = new Uint8Array(EYE_PATCH_WIDTH * EYE_PATCH_HEIGHT * 3);
    patch.set([255, 0, 0]);
    const rgb = new Float32Array(patch.length);
    writeEyeTensor(patch, rgb);
    expect([rgb[0], rgb[960], rgb[1920]]).toEqual([1, 0, 0]);
    const square = new Uint8Array(32 * 32 * 3);
    square.set([255, 0, 0]);
    const bgr = new Float32Array(square.length);
    writeEyeConfirmTensor(square, bgr);
    expect(bgr[2048]).toBeCloseTo(128 / 255);
    expect(bgr[0]).toBeCloseTo(-127 / 255);
  });
});

describe('detailed eye decode', () => {
  it('is skipped when the surface suffices or the file has no more detail', () => {
    expect(eyeDecodeDimension([40, 60], 1024, 6000)).toBeNull();
    expect(eyeDecodeDimension([20], 1024, 1100)).toBeNull();
    expect(eyeDecodeDimension([4], 1024, 6000)).toBeNull();
    expect(eyeDecodeDimension([], 1024, 6000)).toBeNull();
  });

  it('asks only for the scale the smallest usable face needs, within the cap', () => {
    expect(eyeDecodeDimension([24, 50], 1024, 6000)).toBe(1536);
    expect(eyeDecodeDimension([24, 4], 1024, 6000)).toBe(1536);
    expect(eyeDecodeDimension([8.5], 1024, 8000)).toBe(4096);
  });
});
