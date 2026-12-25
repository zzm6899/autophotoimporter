import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportConfig, ImportResult, MediaFile } from '../../../shared/types';

// Real-filesystem coverage: the main import-engine suite mocks fs, which hides
// partial files, timestamps, and rename behaviour.
const faults = vi.hoisted(() => ({
  copy: undefined as undefined | ((source: string, target: string) => Promise<void> | void),
  synced: 0,
  sync: undefined as undefined | (() => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: async (source: string, target: string, mode?: number) => {
      await faults.copy?.(source, target);
      return actual.copyFile(source, target, mode);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { faults.synced++; faults.sync?.(); await sync(); };
      return handle;
    },
  };
});

import { importFiles } from '../import-engine';

let root: string;
const SHOT_AT = Date.parse('2026-05-01T10:00:00.000Z');

async function source(relPath: string, content: string, destPath = path.basename(relPath), shotAt = SHOT_AT): Promise<MediaFile> {
  const filePath = path.join(root, 'card', relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  await utimes(filePath, shotAt / 1000, shotAt / 1000);
  const info = await stat(filePath);
  return {
    path: filePath,
    name: path.basename(relPath),
    size: info.size,
    sourceModifiedAtMs: info.mtimeMs,
    type: 'photo',
    extension: path.extname(relPath).toLowerCase(),
    destPath,
  };
}

function run(files: MediaFile[], overrides: Partial<ImportConfig> = {}, onCheckpoint?: (result: ImportResult) => Promise<void>) {
  return importFiles(files, {
    sourcePath: path.join(root, 'card'),
    destRoot: path.join(root, 'out'),
    skipDuplicates: true,
    saveFormat: 'original',
    jpegQuality: 90,
    conflictPolicy: 'rename',
    ...overrides,
  }, () => undefined, onCheckpoint);
}

const listing = async (dir: string) => (await readdir(path.join(root, dir)).catch(() => [])).filter((name) => name !== '_Keptra Logs').sort();

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'keptra-import-'));
  faults.copy = undefined;
  faults.synced = 0;
  faults.sync = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('importFiles on a real filesystem', () => {
  it.each([false, true])('keeps the capture mtime and recognises a re-import (verify=%s)', async (verifyChecksums) => {
    const file = await source('IMG_1.JPG', 'pixels');
    await run([file], { verifyChecksums });
    expect((await stat(path.join(root, 'out/IMG_1.JPG'))).mtimeMs).toBe(SHOT_AT);

    const again = await run([file], { verifyChecksums });
    expect(again).toMatchObject({ imported: 0, skipped: 1 });
    expect(await listing('out')).toEqual(['IMG_1.JPG']);
  });

  it('flushes the primary and the backup before reporting them imported', async () => {
    const result = await run([await source('IMG_1.JPG', 'pixels')], { backupDestRoot: path.join(root, 'backup') });
    expect(result.errors).toEqual([]);
    expect(faults.synced).toBe(2);
    expect((await stat(path.join(root, 'backup/IMG_1.JPG'))).mtimeMs).toBe(SHOT_AT);
  });

  it('imports a camera-locked read-only photo', async () => {
    const file = await source('IMG_1.JPG', 'pixels');
    await chmod(file.path, 0o444);
    const result = await run([file]);
    expect(result.errors).toEqual([]);
    expect(await listing('out')).toEqual(['IMG_1.JPG']);
  });

  it.each([['EISDIR', 1], ['EIO', 0]])('treats a volume that cannot flush (%s) as imported=%i', async (code, imported) => {
    faults.sync = () => { throw Object.assign(new Error(code), { code }); };
    expect((await run([await source('IMG_1.JPG', 'pixels')])).imported).toBe(imported);
  });

  it('never skips a different photo that only shares size and time with a renamed copy', async () => {
    const out = path.join(root, 'out');
    await run([await source('a/IMG_1.JPG', 'pixel1')]);
    await run([await source('b/IMG_1.JPG', 'pixel2', 'IMG_1.JPG', SHOT_AT + 60_000)]);
    const third = await source('c/IMG_1.JPG', 'pixel3', 'IMG_1.JPG', SHOT_AT + 61_000);
    expect(await run([third])).toMatchObject({ imported: 1, skipped: 0 });
    expect(await readFile(path.join(out, 'IMG_1 (2).JPG'), 'utf8')).toBe('pixel3');
  });

  it('restores a missing backup for a photo already imported under a renamed copy', async () => {
    const backupDestRoot = path.join(root, 'backup');
    await run([await source('a/IMG_1.JPG', 'pixel1')]);
    const second = await source('b/IMG_1.JPG', 'pixel2', 'IMG_1.JPG', SHOT_AT + 60_000);
    await run([second]);
    expect(await run([second], { backupDestRoot })).toMatchObject({ imported: 0, skipped: 1 });
    expect(await readFile(path.join(backupDestRoot, 'IMG_1 (1).JPG'), 'utf8')).toBe('pixel2');
  });

  it('leaves no partial backup when the backup drive fills, and a retry completes it', async () => {
    const file = await source('IMG_1.JPG', 'pixels');
    const backupDestRoot = path.join(root, 'backup');
    faults.copy = async (_source, target) => {
      if (!target.startsWith(backupDestRoot)) return;
      await writeFile(target, 'pix');
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    };
    const failed = await run([file], { backupDestRoot });
    expect(failed.ledgerItems?.[0].status).toBe('failed');
    expect(await listing('backup')).toEqual([]);

    faults.copy = undefined;
    const retried = await run([file], { backupDestRoot });
    expect(retried.errors).toEqual([]);
    expect(await readFile(path.join(backupDestRoot, 'IMG_1.JPG'), 'utf8')).toBe('pixels');
    expect(await listing('out')).toEqual(['IMG_1.JPG']);
  });

  it('reports a same-size but different photo already holding the backup name', async () => {
    const backupDestRoot = path.join(root, 'backup');
    await mkdir(backupDestRoot);
    await writeFile(path.join(backupDestRoot, 'IMG_1.JPG'), 'PIXELS');
    const result = await run([await source('IMG_1.JPG', 'pixels')], { backupDestRoot });
    expect(result.errors).toEqual([expect.objectContaining({ file: 'IMG_1.JPG (backup)' })]);
    expect(await readFile(path.join(backupDestRoot, 'IMG_1.JPG'), 'utf8')).toBe('PIXELS');
  });

  it('removes a partial primary when the card disappears mid-copy, with or without a scan snapshot', async () => {
    const scanned = await source('IMG_1.JPG', 'pixels');
    const { sourceModifiedAtMs: _mtime, ...legacy } = await source('IMG_2.JPG', 'pixels');
    faults.copy = async (_source, target) => {
      await writeFile(target, 'pix');
      throw Object.assign(new Error('i/o error'), { code: 'EIO' });
    };
    const result = await run([scanned, legacy]);
    expect(result.imported).toBe(0);
    expect(await listing('out')).toEqual([]);
  });

  it('imports both photos when two card folders reuse a name under the skip policy', async () => {
    const files = [
      await source('100CANON/IMG_0001.JPG', 'first!'),
      await source('101CANON/IMG_0001.JPG', 'second'),
    ];
    const result = await run(files, { conflictPolicy: 'skip' });
    expect(result).toMatchObject({ imported: 2, skipped: 0 });
    expect(await listing('out')).toEqual(['IMG_0001 (1).JPG', 'IMG_0001.JPG']);

    const again = await run(files, { conflictPolicy: 'rename' });
    expect(again.imported).toBe(0);
    expect(await listing('out')).toEqual(['IMG_0001 (1).JPG', 'IMG_0001.JPG']);
  });

  it.each(['darwin', 'win32'] as const)('treats names differing only in case as one destination on %s', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const result = await run([
      await source('a/IMG_1.JPG', 'first!'),
      await source('b/img_1.jpg', 'second'),
    ]);
    expect(result.imported).toBe(2);
    expect((await listing('out')).filter((name) => name.includes('(1)'))).toHaveLength(1);
  });

  it('treats NFC and NFD spellings as one destination on macOS', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const result = await run([
      await source('a/1.JPG', 'first!', 'Zoe\u0308.JPG'),
      await source('b/2.JPG', 'second', 'Zo\u00eb.JPG'),
    ]);
    expect(result.imported).toBe(2);
    expect((await listing('out')).filter((name) => name.includes('(1)'))).toHaveLength(1);
  });

  it('keeps an existing Lightroom sidecar when the JPEG half arrives later', async () => {
    await mkdir(path.join(root, 'out'));
    await writeFile(path.join(root, 'out/IMG_1.xmp'), 'develop edits');
    const result = await run([{ ...await source('IMG_1.JPG', 'pixels'), rating: 4 }]);
    expect(result.imported).toBe(1);
    expect(await readFile(path.join(root, 'out/IMG_1.xmp'), 'utf8')).toBe('develop edits');
    expect(result.errors).toEqual([expect.objectContaining({ file: 'metadata-sidecar' })]);
  });

  it('writes one shared sidecar for a RAW+JPEG pair to both destinations', async () => {
    const result = await run([
      { ...await source('IMG_1.CR3', 'raw'), rating: 4 },
      { ...await source('IMG_1.JPG', 'jpeg'), rating: 4 },
    ], { backupDestRoot: path.join(root, 'backup') });
    expect(result.errors).toEqual([]);
    expect(result.finishedTransfers).toBe(true);
    expect(await listing('backup')).toEqual(['IMG_1.CR3', 'IMG_1.JPG', 'IMG_1.xmp']);
  });

  it('takes one ledger snapshot per write instead of one per photo', async () => {
    const files = await Promise.all(Array.from({ length: 60 }, (_, index) => source(`IMG_${index}.JPG`, `p${index}`)));
    const checkpoints: ImportResult[] = [];
    await run(files, {}, async (checkpoint) => { checkpoints.push(checkpoint); });
    expect(checkpoints.length).toBeLessThan(20);
    expect(checkpoints[0].ledgerItems?.every((item) => item.status === 'pending')).toBe(true);
    expect(checkpoints.at(-1)?.ledgerItems?.every((item) => item.status === 'imported')).toBe(true);
  });
});
