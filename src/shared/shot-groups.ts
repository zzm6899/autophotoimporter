import type { MediaFile } from './types';

/**
 * Structure of a shoot that is independent of image quality: which files are
 * one shutter press (RAW+JPEG), what order frames were taken in, where one
 * long burst actually changes scene, and which frames are a deliberate
 * exposure bracket. Pure functions; nothing here decides keep or reject.
 */

const RAW_EXTENSIONS = new Set([
  '.nef', '.nrw', '.cr2', '.cr3', '.crw', '.arw', '.srf', '.sr2', '.raf', '.rw2', '.orf',
  '.dng', '.pef', '.srw', '.rwl', '.x3f', '.3fr', '.fff', '.iiq', '.gpr', '.mrw', '.erf',
]);
const RENDERED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.jpe', '.heic', '.heif', '.hif']);

export function isRawFile(file: MediaFile): boolean {
  return RAW_EXTENSIONS.has(splitFileName(file).extension);
}

function splitFileName(file: MediaFile): { dir: string; stem: string; extension: string } {
  const slash = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\'));
  const base = file.path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return {
    dir: file.path.slice(0, slash + 1).toLowerCase(),
    stem: (dot > 0 ? base.slice(0, dot) : base).toLowerCase(),
    extension: (dot > 0 ? base.slice(dot) : file.extension).toLowerCase(),
  };
}

/**
 * RAW and JPEG/HEIF files written by one shutter press, keyed both ways. Pairs
 * match on folder + file name, or, for cameras recording RAW and JPEG to
 * separate cards, on file name + capture time + camera model.
 */
export function findRawJpegPartners(files: readonly MediaFile[]): Map<string, MediaFile> {
  const raws = new Map<string, MediaFile>();
  const rendered: Array<{ file: MediaFile; keys: string[] }> = [];
  for (const file of files) {
    if (file.type !== 'photo') continue;
    const { dir, stem, extension } = splitFileName(file);
    const isRaw = RAW_EXTENSIONS.has(extension);
    if (!isRaw && !RENDERED_EXTENSIONS.has(extension)) continue;
    const keys = [`dir|${dir}|${stem}`];
    if (file.dateTaken && file.cameraModel) keys.push(`shot|${stem}|${file.dateTaken}|${file.cameraModel}`);
    if (isRaw) {
      for (const key of keys) if (!raws.has(key)) raws.set(key, file);
    } else {
      rendered.push({ file, keys });
    }
  }
  const partners = new Map<string, MediaFile>();
  if (raws.size === 0) return partners;
  for (const { file, keys } of rendered) {
    const raw = keys.map((key) => raws.get(key)).find((candidate) => candidate && !partners.has(candidate.path));
    if (!raw) continue;
    partners.set(file.path, raw);
    partners.set(raw.path, file);
  }
  return partners;
}

function trailingNumber(file: MediaFile): number | undefined {
  const match = /(\d{1,9})$/.exec(splitFileName(file).stem);
  return match ? Number(match[1]) : undefined;
}

const naturalOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Total, locale-independent file order: natural file name, then path. */
export function compareFileNames(a: MediaFile, b: MediaFile): number {
  return naturalOrder.compare(a.name, b.name) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * Order frames that share one capture timestamp. EXIF time is often whole
 * seconds, so a 20 fps burst is ordered by file number alone, including across
 * the camera counter rolling over from 9999 to 0001.
 */
export function orderSameInstant<T extends { file: MediaFile }>(entries: T[]): T[] {
  if (entries.length < 2) return entries;
  const numbers = entries.map((entry) => trailingNumber(entry.file));
  const known = numbers.filter((value): value is number => value !== undefined);
  const rolledOver = known.length === entries.length &&
    known.every((value) => value <= 9999) && Math.max(...known) >= 9000 && Math.min(...known) <= 1000;
  if (!rolledOver) return entries.sort((a, b) => compareFileNames(a.file, b.file));
  const sequence = new Map(entries.map((entry, index) => [entry, known[index] <= 1000 ? known[index] + 10_000 : known[index]]));
  return entries.sort((a, b) => sequence.get(a)! - sequence.get(b)! || compareFileNames(a.file, b.file));
}

function popcount32(value: number): number {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  v = (v + (v >>> 4)) & 0x0f0f0f0f;
  return (v * 0x01010101) >>> 24;
}

/** Hamming distance between two 64-bit perceptual hashes, or undefined when either is missing. */
export function visualHashDistance(a: string | undefined, b: string | undefined): number | undefined {
  if (!a || !b || a.length !== 16 || b.length !== 16) return undefined;
  const hi = parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16);
  const lo = parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16);
  return popcount32(hi) + popcount32(lo);
}

/**
 * Hash distance above which two burst neighbours show different scenes. On a
 * 60-image sample, unrelated photos sat at a median of 31 bits (10th percentile
 * 19) and the same scene panned by 8% of the frame at a median of 14 (90th
 * percentile 22). Splitting too eagerly only costs an extra keeper.
 */
const SCENE_CHANGE_DISTANCE = 20;
const SCENE_LOOKBACK = 4;
/** Same bound as visual groups: one frame never stands in for more than this. */
const MAX_COMPARISON_SIZE = 64;

/**
 * A burst only says "taken within a couple of seconds of the previous frame",
 * so steady event shooting chains many subjects into one. Split it wherever the
 * picture changes; only frames of the same scene may compete with each other.
 * Frames without a hash stay with their predecessor.
 */
export function splitBurstByScene(
  files: readonly MediaFile[],
  isDifferentSubject: (a: MediaFile, b: MediaFile) => boolean = () => false,
): MediaFile[][] {
  const ordered = files
    .map((file, index) => ({ file, index }))
    .sort((a, b) => (a.file.burstIndex ?? 0) - (b.file.burstIndex ?? 0) || a.index - b.index)
    .map((entry) => entry.file);
  const segments: MediaFile[][] = [];
  const recent: Array<{ file: MediaFile; segment: MediaFile[] }> = [];
  for (const file of ordered) {
    let match: MediaFile[] | undefined;
    let nearest = Number.POSITIVE_INFINITY;
    for (let i = recent.length - 1; i >= 0; i--) {
      const candidate = recent[i];
      if (isDifferentSubject(candidate.file, file)) continue;
      const distance = visualHashDistance(candidate.file.visualHash, file.visualHash) ?? SCENE_CHANGE_DISTANCE;
      if (distance <= SCENE_CHANGE_DISTANCE && distance < nearest) {
        nearest = distance;
        match = candidate.segment;
      }
    }
    if (!match || match.length >= MAX_COMPARISON_SIZE) {
      match = [];
      segments.push(match);
    }
    match.push(file);
    recent.push({ file, segment: match });
    if (recent.length > SCENE_LOOKBACK) recent.shift();
  }
  return segments;
}

const BRACKET_MIN_STEP_EV = 0.3;

/**
 * Paths that belong to an exposure bracket (HDR / AEB) inside one comparison
 * group, mapped to the bracket's size. A bracket is 3+ consecutive frames at a
 * fixed ISO whose exposures are all distinct and evenly stepped. Auto-exposure
 * drift does not produce equal steps.
 */
export function findExposureBrackets(files: readonly MediaFile[]): Map<string, number> {
  const members = new Map<string, number>();
  const ordered = files.slice().sort((a, b) => (a.burstIndex ?? 0) - (b.burstIndex ?? 0));
  const isBracket = (run: MediaFile[]): boolean => {
    if (run.some((file) => typeof file.exposureValue !== 'number' || file.iso !== run[0].iso)) return false;
    const values = run.map((file) => file.exposureValue!).sort((a, b) => a - b);
    const step = (values[values.length - 1] - values[0]) / (values.length - 1);
    if (step < BRACKET_MIN_STEP_EV) return false;
    return values.every((value, index) => index === 0 || Math.abs(value - values[index - 1] - step) <= Math.max(0.12, step * 0.2));
  };
  let start = 0;
  while (start + 3 <= ordered.length) {
    const size = [9, 7, 5, 3].find((length) => start + length <= ordered.length && isBracket(ordered.slice(start, start + length)));
    if (!size) {
      start++;
      continue;
    }
    for (const file of ordered.slice(start, start + size)) members.set(file.path, size);
    start += size;
  }
  return members;
}
