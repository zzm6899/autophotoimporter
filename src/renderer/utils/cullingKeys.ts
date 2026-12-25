import { DEFAULT_KEYBINDS, type KeybindMap } from '../../shared/types';

export const isMacPlatform = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
/** Modifier name as printed on the user's own keyboard. */
export const MOD_LABEL = isMacPlatform ? 'Cmd' : 'Ctrl';

type KeyInfo = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat'>;

/** Caps Lock must not disable single-letter bindings. */
export function normalizeCullKey(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

export function matchesKeybind(event: Pick<KeyInfo, 'key'>, binding: string): boolean {
  return normalizeCullKey(event.key) === normalizeCullKey(binding);
}

/** Only navigation and small EV nudges may auto-repeat. A held P or X would otherwise mark a run of photos. */
export function isRepeatableCullKey(event: Pick<KeyInfo, 'key'>, keybinds: KeybindMap): boolean {
  return event.key.startsWith('Arrow') || event.key === '[' || event.key === ']' ||
    matchesKeybind(event, keybinds.nextPhoto) || matchesKeybind(event, keybinds.prevPhoto);
}

/** Option+A reports "å" on macOS, so Alt chords are matched by physical key. */
export function isAltChord(event: Pick<KeyInfo, 'altKey' | 'code' | 'metaKey' | 'ctrlKey'>, code: string): boolean {
  return event.altKey && !event.metaKey && !event.ctrlKey && event.code === code;
}

// Several European layouts type these with AltGr (Ctrl+Alt) or Option.
const COMPOSED_KEYS = new Set(['[', ']', '\\', '?']);

/** Ctrl/Cmd and Alt chords belong to the OS or the app menu, never to a plain-key cull action. */
export function isForeignChord(event: Pick<KeyInfo, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>): boolean {
  if (event.key.startsWith('Arrow') || event.key === 'Escape' || COMPOSED_KEYS.has(event.key)) return false;
  return event.metaKey || event.ctrlKey || event.altKey;
}

/** A default key whose action the user moved elsewhere must stop performing that action. */
export function isRemappedAwayKey(event: Pick<KeyInfo, 'key'>, keybinds: KeybindMap): boolean {
  if (event.key.startsWith('Arrow')) return false;
  return (Object.keys(DEFAULT_KEYBINDS) as (keyof KeybindMap)[]).some((action) =>
    matchesKeybind(event, DEFAULT_KEYBINDS[action]) && !matchesKeybind(event, keybinds[action]));
}

/**
 * Enter, Space and Tab belong to a control the user reached with the keyboard.
 * Mouse-clicked buttons keep DOM focus but are not :focus-visible, so culling
 * keys still work straight after a toolbar click.
 */
export function controlOwnsKey(event: Pick<KeyInfo, 'key'>, target: EventTarget | null): boolean {
  if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Tab') return false;
  if (!(target instanceof HTMLElement) || target.closest('[data-photo-card]')) return false;
  return target.matches('button:focus-visible, a[href]:focus-visible, [role="button"]:focus-visible');
}

/** True while a modal is on screen, whichever component owns it. */
export function isModalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null;
}
