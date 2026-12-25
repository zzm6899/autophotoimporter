import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  nativeImage: {},
  utilityProcess: {},
}));

import { mergeTileFaces, shouldTileFaceDetection, yuNetTileTensor } from '../face-engine';

const face = (x: number, size: number, score = 0.9) => ({ x, y: 0.4, width: size, height: size, score });
const landmarks = Array.from({ length: 5 }, () => ({ x: 0.5, y: 0.5 })) as any;

describe('closer look at group faces', () => {
  it('runs only for a real group with small faces', () => {
    const small = [face(0.1, 0.03), face(0.3, 0.03), face(0.5, 0.03)];
    expect(shouldTileFaceDetection(small, 1024, 683)).toBe(true);
    expect(shouldTileFaceDetection(small.slice(0, 2), 1024, 683)).toBe(false);
    expect(shouldTileFaceDetection([face(0.1, 0.2), face(0.4, 0.2), face(0.7, 0.2)], 1024, 683)).toBe(false);
    expect(shouldTileFaceDetection(small, 640, 427)).toBe(false);
    expect(shouldTileFaceDetection(Array(30).fill(small[0]), 1024, 683)).toBe(false);
  });

  it('adds new faces in frame coordinates and keeps existing boxes', () => {
    const base = { boxes: [face(0.1, 0.1)], landmarks: [landmarks] };
    const merged = mergeTileFaces(base, [{
      left: 400, top: 0, width: 600, height: 600,
      detections: [
        { x: 0.5, y: 0.5, width: 0.1, height: 0.1, score: 0.8, landmarks },
        // Cut by the tile's interior left edge: the neighbouring tile owns it.
        { x: 0, y: 0.2, width: 0.1, height: 0.1, score: 0.95, landmarks },
      ],
    }, {
      left: 0, top: 0, width: 600, height: 600,
      detections: [{ x: 0.1 / 0.6, y: 0.4 / 0.6, width: 0.1 / 0.6, height: 0.1 / 0.6, score: 0.99, landmarks }],
    }], 1000, 1000);
    expect(merged.boxes).toHaveLength(2);
    expect(merged.boxes[0]).toBe(base.boxes[0]);
    expect(merged.boxes[1].x).toBeCloseTo(0.7);
    expect(merged.boxes[1].width).toBeCloseTo(0.06);
    expect(merged.landmarks[1]![0].x).toBeCloseTo(0.7);
  });

  it('packs platform BGRA pixels into the BGR planes YuNet expects', () => {
    const bitmap = new Uint8Array(100 * 50 * 4);
    for (let offset = 0; offset < bitmap.length; offset += 4) bitmap.set([10, 20, 30, 255], offset);
    const tensor = yuNetTileTensor(bitmap, 100, { left: 20, top: 0, width: 60, height: 30 }, true);
    const plane = 640 * 640;
    const centre = 320 * 640 + 320;
    expect([tensor.data[centre], tensor.data[plane + centre], tensor.data[plane * 2 + centre]])
      .toEqual([10, 20, 30]);
    expect(tensor.data[0]).toBe(0);
    expect(tensor.transform).toMatchObject({ resizedWidth: 640, resizedHeight: 320, padTop: 160 });
  });
});
