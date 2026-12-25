import { describe, expect, it } from 'vitest';
import { focusLoadDelay, neededVariant, predictFrameSize, rememberFrameSize } from '../previewFrame';

const file = (path: string, cameraModel = 'Z 8') => ({ path, extension: '.jpg', cameraMake: 'Nikon', cameraModel });

describe('predictFrameSize', () => {
  it('lays out a letterboxed EXIF thumbnail in the camera frame', () => {
    rememberFrameSize(file('a.jpg'), { width: 1920, height: 1280 });
    expect(predictFrameSize(file('b.jpg'), { width: 160, height: 120 })).toEqual({ width: 1920, height: 1280 });
    expect(predictFrameSize(file('b.jpg'), null)).toEqual({ width: 1920, height: 1280 });
  });

  it('trusts an in-camera crop, a known photo and an unseen camera', () => {
    expect(predictFrameSize(file('c.jpg'), { width: 160, height: 160 })).toEqual({ width: 160, height: 160 });
    rememberFrameSize(file('d.jpg', 'X'), { width: 1000, height: 1000 });
    expect(predictFrameSize(file('d.jpg', 'X'), { width: 160, height: 120 })).toEqual({ width: 1000, height: 1000 });
    expect(predictFrameSize(file('e.jpg', 'new'), { width: 160, height: 120 })).toEqual({ width: 160, height: 120 });
  });
});

describe('neededVariant', () => {
  const preview = { width: 1920, height: 1280 };
  it('loads more pixels only when the screen can show them', () => {
    expect(neededVariant(1133, preview, undefined)).toBeNull();
    expect(neededVariant(2266, preview, undefined)).toBe('detail');
    expect(neededVariant(2266, preview, { width: 3840, height: 2560 })).toBeNull();
    expect(neededVariant(6000, preview, { width: 3840, height: 2560 })).toBe('full');
  });

  it('stops when the source has no more pixels', () => {
    expect(neededVariant(6000, preview, { width: 2400, height: 1600 })).toBeNull();
    expect(neededVariant(6000, undefined, undefined)).toBeNull();
  });
});

it('starts a single press at once and holds back during key repeat', () => {
  expect(focusLoadDelay(1000)).toBe(0);
  expect(focusLoadDelay(1033)).toBeGreaterThan(0);
  expect(focusLoadDelay(1066)).toBeGreaterThan(0);
  expect(focusLoadDelay(1400)).toBe(0);
});
