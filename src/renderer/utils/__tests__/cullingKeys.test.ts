import { describe, expect, it } from 'vitest';
import { DEFAULT_KEYBINDS } from '../../../shared/types';
import { isAltChord, isForeignChord, isRemappedAwayKey, isRepeatableCullKey, matchesKeybind } from '../cullingKeys';

const event = (key: string, extra: Partial<KeyboardEvent> = {}) =>
  ({ key, code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...extra }) as KeyboardEvent;

describe('culling keys', () => {
  it('leaves Ctrl, Cmd and Alt chords to the system', () => {
    expect(isForeignChord(event('p', { ctrlKey: true }))).toBe(true);
    expect(isForeignChord(event('x', { metaKey: true }))).toBe(true);
    expect(isForeignChord(event('p'))).toBe(false);
    expect(isForeignChord(event('ArrowRight', { ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it('accepts bracket keys that a layout composes with AltGr or Option', () => {
    expect(isForeignChord(event('[', { ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('matches Option+A on macOS, where the key value is not "a"', () => {
    expect(isAltChord(event('å', { altKey: true, code: 'KeyA' }), 'KeyA')).toBe(true);
    expect(isAltChord(event('a', { code: 'KeyA' }), 'KeyA')).toBe(false);
  });

  it('repeats navigation but never a decision', () => {
    expect(isRepeatableCullKey(event('ArrowRight'), DEFAULT_KEYBINDS)).toBe(true);
    expect(isRepeatableCullKey(event('j'), { ...DEFAULT_KEYBINDS, nextPhoto: 'j' })).toBe(true);
    for (const key of ['p', 'x', 'u', '3', 'q']) expect(isRepeatableCullKey(event(key), DEFAULT_KEYBINDS)).toBe(false);
  });

  it('ignores Caps Lock and retires a default key once its action is remapped', () => {
    expect(matchesKeybind(event('P'), 'p')).toBe(true);
    const remapped = { ...DEFAULT_KEYBINDS, pick: 'k' };
    expect(isRemappedAwayKey(event('p'), remapped)).toBe(true);
    expect(isRemappedAwayKey(event('x'), remapped)).toBe(false);
  });
});
