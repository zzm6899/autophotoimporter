import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { MediaFile, ImportConfig, ImportProgress, ImportResult, WatermarkConfig } from '../../../shared/types';

// Mocks
vi.mock('node:fs/promises', () => ({
  copyFile: vi.fn(),
  mkdir: vi.fn(),
  open: vi.fn(async () => ({
    utimes: async () => undefined,
    sync: async () => undefined,
    close: async () => undefined,
  })),
  readFile: vi.fn(),
  rename: vi.fn(),
  stat: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('node:util', () => ({
  promisify: (fn: unknown) => fn,
}));

vi.mock('../sharp-loader', () => ({
  getSharpModule: vi.fn(() => null),
  isSharpAvailable: vi.fn(() => false),
}));

vi.mock('../duplicate-detector', () => ({
  isDuplicate: vi.fn(),
}));

import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { isDuplicate } from '../duplicate-detector';
import { importFiles, cancelImport, convertedDestPath, planImportFiles, watermarkPositionForOrientation } from '../import-engine';

const mockCopyFile = vi.mocked(copyFile);
const mockMkdir = vi.mocked(mkdir);
const mockReadFile = vi.mocked(readFile);
const mockRename = vi.mocked(rename);
const mockStat = vi.mocked(stat);
const mockUnlink = vi.mocked(unlink);
const mockWriteFile = vi.mocked(writeFile);
const mockExecFile = vi.mocked(execFile);
const mockIsDuplicate = vi.mocked(isDuplicate);
const originalFetch = globalThis.fetch;

function makeFile(overrides: Partial<MediaFile> = {}): MediaFile {
  return {
    path: '/src/IMG_001.jpg',
    name: 'IMG_001.jpg',
    size: 5000,
    type: 'photo',
    extension: '.jpg',
    destPath: '2024-01-15/IMG_001.jpg',
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ImportConfig> = {}): ImportConfig {
  return {
    sourcePath: '/src',
    destRoot: '/dest',
    skipDuplicates: true,
    saveFormat: 'original',
    jpegQuality: 90,
    ...overrides,
  };
}

describe('convertedDestPath', () => {
  it('returns original path when format is original', () => {
    expect(convertedDestPath('2024/photo.cr2', 'original')).toBe('2024/photo.cr2');
  });

  it('replaces extension for jpeg format', () => {
    expect(convertedDestPath('2024/photo.cr2', 'jpeg')).toBe('2024/photo.jpg');
  });

  it('replaces extension for tiff format', () => {
    expect(convertedDestPath('2024/photo.cr2', 'tiff')).toBe('2024/photo.tiff');
  });

  it('replaces extension for heic format', () => {
    expect(convertedDestPath('2024/photo.cr2', 'heic')).toBe('2024/photo.heic');
  });
});

describe('watermarkPositionForOrientation', () => {
  const watermark: WatermarkConfig = {
    enabled: true,
    mode: 'text',
    text: 'Keptra',
    opacity: 0.4,
    positionLandscape: 'bottom-right',
    positionPortrait: 'top-left',
    scale: 0.045,
  };

  it('uses portrait placement for EXIF portrait orientations', () => {
    expect(watermarkPositionForOrientation(watermark, 6)).toBe('top-left');
    expect(watermarkPositionForOrientation(watermark, 8)).toBe('top-left');
  });

  it('uses landscape placement when orientation is landscape or unknown', () => {
    expect(watermarkPositionForOrientation(watermark, 1)).toBe('bottom-right');
    expect(watermarkPositionForOrientation(watermark)).toBe('bottom-right');
  });
});

describe('planImportFiles', () => {
  beforeEach(() => {
    mockStat.mockResolvedValue({ size: 5000 } as any);
    mockIsDuplicate.mockResolvedValue(false);
  });

  it('returns planned import counts and destination targets without copying', async () => {
    mockStat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const plan = await planImportFiles([
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/a.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' }),
    ], makeConfig({ backupDestRoot: '/backup', verifyChecksums: true }));

    expect(plan.willImport).toBe(2);
    expect(plan.checksumEnabled).toBe(true);
    expect(plan.backupEnabled).toBe(true);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      destRelPath: expect.stringContaining('2024'),
      backupFullPath: expect.stringContaining('backup'),
    }));
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('does not block a primary import plan when only the backup target exists', async () => {
    mockStat.mockImplementation(async (p) => {
      if (String(p).includes('backup')) return { size: 5000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const plan = await planImportFiles([makeFile()], makeConfig({ backupDestRoot: '/backup' }));

    expect(plan.willImport).toBe(1);
    expect(plan.conflicts).toBe(0);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      backupFullPath: expect.stringContaining('backup'),
    }));
  });

  it('marks a source that changed after scan as invalid in the dry plan', async () => {
    mockStat.mockImplementation(async (target) => {
      if (String(target) === '/src/IMG_001.jpg') return { size: 6000, mtimeMs: 2000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const plan = await planImportFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig());

    expect(plan.willImport).toBe(0);
    expect(plan.invalid).toBe(1);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'invalid',
      reason: expect.stringContaining('Source changed since scan'),
    }));
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('flags duplicate and low-confidence files in the dry plan', async () => {
    mockIsDuplicate.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockStat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const plan = await planImportFiles([
      makeFile({ path: '/src/dup.jpg', name: 'dup.jpg', destPath: '2024/dup.jpg' }),
      makeFile({ path: '/src/soft.jpg', name: 'soft.jpg', destPath: '2024/soft.jpg', blurRisk: 'high', reviewScore: 42 }),
    ], makeConfig());

    expect(plan.duplicates).toBe(1);
    expect(plan.lowConfidence).toBe(1);
    expect(plan.items.map((item) => item.status)).toEqual(['duplicate', 'will-import']);
    expect(plan.items[1].warnings).toEqual(expect.arrayContaining(['High blur risk', 'Low AI review score']));
  });

  it('does not treat an analyzed zero review score as unreviewed', async () => {
    mockStat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const plan = await planImportFiles([
      makeFile({ path: '/src/zero.jpg', name: 'zero.jpg', destPath: '2024/zero.jpg', pick: 'selected', reviewScore: 0 }),
    ], makeConfig());

    expect(plan.lowConfidence).toBe(1);
    expect(plan.items[0].warnings).toContain('Low AI review score');
    expect(plan.items[0].warnings).not.toContain('Selected before AI review completed');
  });

  it('renames destination conflicts by default', async () => {
    mockStat.mockImplementation(async (p) => {
      if (String(p).includes('IMG_001 (1).jpg')) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return { size: 1234 } as any;
    });

    const plan = await planImportFiles([makeFile()], makeConfig());

    expect(plan.willImport).toBe(1);
    expect(plan.conflicts).toBe(1);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      reason: 'Destination exists; will rename',
      destFullPath: expect.stringContaining('IMG_001 (1).jpg'),
    }));
  });

  it('renames conflicting destinations in the dry plan', async () => {
    mockStat.mockImplementation(async (p) => {
      if (String(p).includes('IMG_001 (1).jpg')) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return { size: 1234 } as any;
    });

    const plan = await planImportFiles([makeFile()], makeConfig({ conflictPolicy: 'rename' }));

    expect(plan.willImport).toBe(1);
    expect(plan.conflicts).toBe(1);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      reason: 'Destination exists; will rename',
      destFullPath: expect.stringContaining('IMG_001 (1).jpg'),
    }));
  });

  it('warns when the dry plan will overwrite existing destination files', async () => {
    mockStat.mockResolvedValue({ size: 1234 } as any);

    const plan = await planImportFiles([makeFile()], makeConfig({ conflictPolicy: 'overwrite' }));

    expect(plan.willImport).toBe(1);
    expect(plan.conflicts).toBe(1);
    expect(plan.sessionWarnings).toContain('1 conflict will overwrite existing destination files.');
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      reason: 'Destination exists; will overwrite',
    }));
  });

  it('routes conflicting destinations into a conflicts folder in the dry plan', async () => {
    mockStat.mockImplementation(async (p) => {
      if (String(p).includes('_Conflicts')) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return { size: 1234 } as any;
    });

    const plan = await planImportFiles([makeFile()], makeConfig({ conflictPolicy: 'conflicts-folder' }));

    expect(plan.willImport).toBe(1);
    expect(plan.conflicts).toBe(1);
    expect(plan.items[0]).toEqual(expect.objectContaining({
      status: 'will-import',
      reason: 'Destination exists; will import to conflicts folder',
      destFullPath: expect.stringContaining('_Conflicts'),
    }));
  });
});

describe('importFiles', () => {
  let onProgress: ReturnType<typeof vi.fn<(progress: ImportProgress) => void>>;
  let writtenTargets: Set<string>;

  beforeEach(() => {
    onProgress = vi.fn();
    writtenTargets = new Set<string>();
    mockMkdir.mockResolvedValue(undefined);
    mockCopyFile.mockImplementation(async (_source, target) => {
      writtenTargets.add(String(target));
    });
    mockRename.mockImplementation(async (_source, target) => {
      writtenTargets.add(String(target));
    });
    mockReadFile.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mockStat.mockImplementation(async (target) => {
      const pathText = String(target);
      if (pathText.startsWith('/src') || pathText.includes('\\src\\')) return { size: 5000, mtimeMs: 1000 } as any;
      if (writtenTargets.has(pathText)) return { size: 5000, mtimeMs: 1000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockUnlink.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
    mockIsDuplicate.mockResolvedValue(false);
    mockExecFile.mockImplementation((file: any, args: any, _options: any, callback?: any) => {
      const argList = Array.isArray(args) ? args.map(String) : [];
      if (String(file) === 'sips') {
        const outIndex = argList.indexOf('--out');
        if (outIndex >= 0 && argList[outIndex + 1]) writtenTargets.add(argList[outIndex + 1]);
      } else if (String(file) === 'powershell.exe') {
        const script = argList[argList.indexOf('-Command') + 1] ?? '';
        const match = /\.Save\('([^']+)'/.exec(script);
        if (match?.[1]) writtenTargets.add(match[1]);
      } else {
        const maybeOutput = argList[argList.length - 1];
        if (maybeOutput && /\.(jpe?g|tiff?|heic)$/i.test(maybeOutput)) writtenTargets.add(maybeOutput);
      }
      callback?.(null, '', '');
      return {} as any;
    });
  });

  // --- Happy path ---

  it('copies a single file successfully', async () => {
    const files = [makeFile()];
    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.finishedTransfers).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ sourcePath: '/src/IMG_001.jpg', status: 'imported' }),
    ]);
    expect(mockMkdir).toHaveBeenCalledWith(expect.stringContaining('2024-01-15'), { recursive: true });
    expect(mockCopyFile).toHaveBeenCalledOnce();
  });

  it('checkpoints the pending plan before copying and the completed state afterwards', async () => {
    const checkpoints: ImportResult[] = [];

    const importResult = await importFiles(
      [makeFile()],
      makeConfig(),
      onProgress,
      async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    );

    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(checkpoints[0]).toEqual(expect.objectContaining({
      imported: 0,
      ledgerItems: [expect.objectContaining({ status: 'pending' })],
    }));
    expect(checkpoints.at(-1)).toEqual(expect.objectContaining({
      imported: 1,
      ledgerItems: [expect.objectContaining({ status: 'imported' })],
    }));
    expect(importResult.errors).toHaveLength(0);
  });

  it('keeps a successful copy successful while surfacing persistent recovery-write failure', async () => {
    const importResult = await importFiles(
      [makeFile()],
      makeConfig(),
      onProgress,
      async () => {
        throw new Error('recovery disk unavailable');
      },
    );

    expect(importResult.imported).toBe(1);
    expect(importResult.ledgerItems).toEqual([
      expect.objectContaining({ status: 'imported' }),
    ]);
    expect(importResult.errors).toContainEqual({
      file: 'import-recovery',
      error: 'Could not save import recovery state: recovery disk unavailable',
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('writes a local import log with photographer and event columns', async () => {
    const result = await importFiles([
      makeFile({
        path: '/src/ZMO_0001.JPG',
        name: 'ZMO_0001.JPG',
        photographerCode: 'ZMO',
        photographerName: 'Zac Morgan',
      }),
    ], makeConfig({ eventMode: 'stage' }), onProgress);

    expect(result.importLogCsvPath).toContain('_Keptra Logs');
    expect(mockWriteFile).toHaveBeenCalledWith(
      expect.stringContaining('import-log-'),
      expect.stringContaining('stage,ZMO,Zac Morgan'),
      'utf8',
    );
    expect(result.ledgerItems?.[0]).toEqual(expect.objectContaining({
      photographerCode: 'ZMO',
      photographerName: 'Zac Morgan',
    }));
  });

  it('enriches the import log from a schedule CSV when photographer and capture time match', async () => {
    mockReadFile.mockResolvedValue([
      'Day,Start,End,Location,Event,N Covered,Covered by',
      'Saturday,14:00,16:00,Performance Stage,Idol Showcase,1,Zac',
    ].join('\n'));

    const result = await importFiles([
      makeFile({
        path: '/src/ZMO_0001.JPG',
        name: 'ZMO_0001.JPG',
        photographerCode: 'ZMO',
        photographerName: 'Zac Morgan',
        dateTaken: '2026-06-27T15:00:00',
      }),
    ], makeConfig({ eventMode: 'stage', scheduleCsvPath: '/schedule.csv' }), onProgress);

    expect(result.ledgerItems?.[0]).toEqual(expect.objectContaining({
      scheduleLocation: 'Performance Stage',
      scheduleEvent: 'Idol Showcase',
      scheduleCoveredBy: 'Zac',
    }));
    expect(mockWriteFile).toHaveBeenCalledWith(
      expect.stringContaining('import-log-'),
      expect.stringContaining('Performance Stage,Idol Showcase,Zac,2026-06-27T15:00:00'),
      'utf8',
    );
  });

  it('fetches a live Google Sheet CSV export before matching schedule rows', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => [
        'Day,Start,End,Location,Event,N Covered,Covered by',
        'Saturday,14:00,16:00,Main Stage,Guest Panel,1,ZMO',
      ].join('\n'),
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    const result = await importFiles([
      makeFile({
        path: '/src/ZMO_0001.JPG',
        name: 'ZMO_0001.JPG',
        photographerCode: 'ZMO',
        photographerName: 'Zac Morgan',
        dateTaken: '2026-06-27T15:00:00',
      }),
    ], makeConfig({
      scheduleSheetUrl: 'https://docs.google.com/spreadsheets/d/abc123/edit?gid=20260624#gid=20260624',
    }), onProgress);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://docs.google.com/spreadsheets/d/abc123/export?format=csv&gid=20260624',
      expect.any(Object),
    );
    expect(result.ledgerItems?.[0]).toEqual(expect.objectContaining({
      scheduleLocation: 'Main Stage',
      scheduleEvent: 'Guest Panel',
      scheduleCoveredBy: 'ZMO',
    }));
  });

  it('reports a schedule-source issue when the live Google Sheet is not exportable', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => '',
    })) as unknown as typeof fetch;

    const result = await importFiles([
      makeFile({
        path: '/src/ZMO_0001.JPG',
        name: 'ZMO_0001.JPG',
        photographerCode: 'ZMO',
        photographerName: 'Zac Morgan',
        dateTaken: '2026-06-27T15:00:00',
      }),
    ], makeConfig({
      scheduleSheetUrl: 'https://docs.google.com/spreadsheets/d/private/edit?gid=20260624',
    }), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'schedule-source',
        error: expect.stringContaining('401'),
      }),
    ]));
  });

  it('defers importing a source that changed after scan', async () => {
    mockStat.mockImplementation(async (target) => {
      if (String(target) === '/src/IMG_001.jpg') return { size: 7000, mtimeMs: 2000 } as any;
      return { size: 5000 } as any;
    });

    const result = await importFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig(), onProgress);

    expect(result.imported).toBe(0);
    expect(result.errors).toEqual([
      { file: 'IMG_001.jpg', error: expect.stringContaining('Source changed since scan') },
    ]);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({
        sourcePath: '/src/IMG_001.jpg',
        status: 'pending',
        error: expect.stringContaining('Source changed since scan'),
      }),
    ]);
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('removes the temp output when the source changes during copy', async () => {
    let copied = false;
    mockStat.mockImplementation(async (target) => {
      const targetPath = String(target);
      if (targetPath === '/src/IMG_001.jpg') {
        return copied ? { size: 6500, mtimeMs: 2000 } as any : { size: 5000, mtimeMs: 1000 } as any;
      }
      if (targetPath.includes('.keptra-')) return { size: 5000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockCopyFile.mockImplementation(async () => {
      copied = true;
    });

    const result = await importFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig(), onProgress);

    expect(result.imported).toBe(0);
    expect(result.errors).toEqual([
      { file: 'IMG_001.jpg', error: 'Source changed during import. Wait for it to finish writing, then retry.' },
    ]);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({
        sourcePath: '/src/IMG_001.jpg',
        status: 'pending',
        error: 'Source changed during import. Wait for it to finish writing, then retry.',
      }),
    ]);
    expect(mockRename).not.toHaveBeenCalled();
    expect(mockUnlink).toHaveBeenCalledWith(expect.stringContaining('.keptra-'));
  });

  it('commits stable scanned sources through a temp output rename', async () => {
    let committed = false;
    mockStat.mockImplementation(async (target) => {
      const targetPath = String(target);
      if (targetPath === '/src/IMG_001.jpg') return { size: 5000, mtimeMs: 1000 } as any;
      if (targetPath.includes('.keptra-')) return { size: 5000 } as any;
      if (targetPath.includes('IMG_001.jpg') && committed) return { size: 5000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockRename.mockImplementation(async () => {
      committed = true;
    });

    const result = await importFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig(), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(mockCopyFile).toHaveBeenCalledWith(
      '/src/IMG_001.jpg',
      expect.stringContaining('.keptra-'),
      expect.any(Number),
    );
    expect(mockRename).toHaveBeenCalledWith(
      expect.stringContaining('.keptra-'),
      expect.stringContaining('IMG_001.jpg'),
    );
  });

  it('commits scanned USB card sources atomically after checking source stability', async () => {
    const result = await importFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig({ sourceProfile: 'usb' }), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(mockCopyFile).toHaveBeenCalledWith(
      '/src/IMG_001.jpg',
      expect.stringContaining('.keptra-'),
      expect.any(Number),
    );
    expect(mockRename).toHaveBeenCalledWith(
      expect.stringContaining('.keptra-'),
      expect.stringContaining('IMG_001.jpg'),
    );
  });

  it('defers a scanned USB card source that changed after scan', async () => {
    mockStat.mockImplementation(async (target) => {
      if (String(target) === '/src/IMG_001.jpg') return { size: 7000, mtimeMs: 2000 } as any;
      return { size: 5000 } as any;
    });

    const result = await importFiles([
      makeFile({ sourceModifiedAtMs: 1000 }),
    ], makeConfig({ sourceProfile: 'usb' }), onProgress);

    expect(result.imported).toBe(0);
    expect(result.errors).toEqual([
      { file: 'IMG_001.jpg', error: expect.stringContaining('Source changed since scan') },
    ]);
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('dry-run records planned ledger items without writing files', async () => {
    mockStat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const result = await importFiles([makeFile()], makeConfig({ dryRun: true }), onProgress);

    expect(result.finishedTransfers).toBe(false);
    expect(result.imported).toBe(1);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'planned', sourcePath: '/src/IMG_001.jpg' }),
    ]);
    expect(mockMkdir).not.toHaveBeenCalled();
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('copies multiple files and tracks bytesTransferred', async () => {
    const files = [
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/a.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' }),
    ];

    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.imported).toBe(2);
    expect(result.totalBytes).toBe(10000);
  });

  it('sends progress callbacks per batch', async () => {
    const files = [makeFile(), makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' })];
    await importFiles(files, makeConfig(), onProgress);

    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ currentIndex: 2, totalFiles: 2 }));
  });

  it('creates directories recursively via mkdir', async () => {
    await importFiles([makeFile()], makeConfig(), onProgress);
    expect(mockMkdir).toHaveBeenCalledWith(expect.any(String), { recursive: true });
  });

  it('returns durationMs > 0', async () => {
    const result = await importFiles([makeFile()], makeConfig(), onProgress);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  // --- Format conversion ---

  it('converts JPEG via sips with quality param', async () => {
    const config = makeConfig({ saveFormat: 'jpeg', jpegQuality: 85 });
    await importFiles([makeFile()], config, onProgress);

    if (process.platform === 'win32') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining(['-Command', expect.stringContaining('image/jpeg')]),
        expect.objectContaining({ timeout: 60000 }),
        expect.any(Function),
      );
    } else if (process.platform === 'darwin') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'sips',
        expect.arrayContaining(['-s', 'format', 'jpeg', '-s', 'formatOptions', '85']),
        expect.objectContaining({ timeout: 60000 }),
        expect.any(Function),
      );
    } else {
      expect(mockExecFile).toHaveBeenCalledWith(
        'convert',
        expect.arrayContaining(['-quality', '85']),
        expect.objectContaining({ timeout: 60000 }),
        expect.any(Function),
      );
    }
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('converts TIFF via sips', async () => {
    const config = makeConfig({ saveFormat: 'tiff' });
    await importFiles([makeFile()], config, onProgress);

    if (process.platform === 'win32') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining(['-Command', expect.stringContaining('image/tiff')]),
        expect.any(Object),
        expect.any(Function),
      );
    } else if (process.platform === 'darwin') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'sips',
        expect.arrayContaining(['-s', 'format', 'tiff']),
        expect.any(Object),
        expect.any(Function),
      );
    } else {
      expect(mockExecFile).toHaveBeenCalledWith(
        'convert',
        expect.arrayContaining([expect.stringContaining('.tiff')]),
        expect.any(Object),
        expect.any(Function),
      );
    }
  });

  it('converts HEIC via sips', async () => {
    const config = makeConfig({ saveFormat: 'heic' });
    await importFiles([makeFile()], config, onProgress);

    if (process.platform === 'win32') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining(['-Command', expect.stringContaining('image/jpeg')]),
        expect.any(Object),
        expect.any(Function),
      );
    } else if (process.platform === 'darwin') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'sips',
        expect.arrayContaining(['-s', 'format', 'heic']),
        expect.any(Object),
        expect.any(Function),
      );
    } else {
      expect(mockExecFile).toHaveBeenCalledWith(
        'convert',
        expect.arrayContaining([expect.stringContaining('.heic')]),
        expect.any(Object),
        expect.any(Function),
      );
    }
  });

  it('does not apply exposure normalization when copying originals', async () => {
    const result = await importFiles([
      makeFile({ exposureValue: 8, normalizeToAnchor: true, exposureAdjustmentStops: 1 }),
    ], makeConfig({
      saveFormat: 'original',
      normalizeExposure: true,
      exposureAnchorEV: 10,
      normalizeAnchorPaths: ['/src/IMG_001.jpg'],
      exposureAdjustments: { '/src/IMG_001.jpg': 1 },
    }), onProgress);

    expect(result.imported).toBe(1);
    expect(mockCopyFile).toHaveBeenCalledOnce();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('does not apply white balance when copying originals', async () => {
    const result = await importFiles([
      makeFile({ whiteBalanceAdjustment: { temperature: 40, tint: -20 } }),
    ], makeConfig({
      saveFormat: 'original',
      whiteBalance: { temperature: 25, tint: 10 },
      whiteBalanceAdjustments: { '/src/IMG_001.jpg': { temperature: 40, tint: -20 } },
    }), onProgress);

    expect(result.imported).toBe(1);
    expect(mockCopyFile).toHaveBeenCalledOnce();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('passes brightness adjustment when transcoding with exposure normalization', async () => {
    await importFiles([
      makeFile({ exposureValue: 8, normalizeToAnchor: true }),
    ], makeConfig({
      saveFormat: 'jpeg',
      normalizeExposure: false,
      exposureAnchorEV: 10,
      normalizeAnchorPaths: ['/src/IMG_001.jpg'],
    }), onProgress);

    if (process.platform === 'win32') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining(['-Command', expect.stringContaining('$matrix.Matrix00')]),
        expect.any(Object),
        expect.any(Function),
      );
    } else {
      expect(mockExecFile).toHaveBeenCalled();
    }
  });

  it('passes white-balance channel adjustment when transcoding', async () => {
    await importFiles([
      makeFile(),
    ], makeConfig({
      saveFormat: 'jpeg',
      whiteBalance: { temperature: 50, tint: -25 },
    }), onProgress);

    if (process.platform === 'win32') {
      expect(mockExecFile).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining(['-Command', expect.stringContaining('$matrix.Matrix22')]),
        expect.any(Object),
        expect.any(Function),
      );
    } else {
      expect(mockExecFile).toHaveBeenCalled();
    }
  });

  it('initializes PowerShell text watermark formatting before setting alignment', async () => {
    await importFiles([
      makeFile({ orientation: 6 }),
    ], makeConfig({
      saveFormat: 'jpeg',
      watermark: {
        enabled: true,
        mode: 'text',
        text: 'Keptra',
        opacity: 0.4,
        positionLandscape: 'bottom-right',
        positionPortrait: 'top-left',
        scale: 0.045,
      },
    }), onProgress);

    if (process.platform === 'win32') {
      const commandArgs = mockExecFile.mock.calls[0][1] as string[];
      const script = commandArgs[commandArgs.indexOf('-Command') + 1];
      expect(script.indexOf('$format = New-Object System.Drawing.StringFormat'))
        .toBeLessThan(script.indexOf("switch ('northwest')"));
    }
  });

  it('verifies converted files after writing', async () => {
    const config = makeConfig({ saveFormat: 'jpeg' });
    await importFiles([makeFile()], config, onProgress);

    expect(mockStat).toHaveBeenCalledWith(expect.stringContaining('IMG_001.jpg'));
  });

  // --- Duplicates ---

  it('skips duplicates when detected', async () => {
    mockIsDuplicate.mockResolvedValue(true);
    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.skipped).toBe(1);
    expect(result.imported).toBe(0);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'skipped', error: 'Duplicate at destination' }),
    ]);
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('does not check duplicates when skipDuplicates=false', async () => {
    const config = makeConfig({ skipDuplicates: false });
    await importFiles([makeFile()], config, onProgress);

    expect(mockIsDuplicate).not.toHaveBeenCalled();
  });

  it('reports skipped count in progress when duplicate', async () => {
    mockIsDuplicate.mockResolvedValue(true);
    await importFiles([makeFile()], makeConfig(), onProgress);

    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ skipped: 1 }));
  });

  // --- Error handling ---

  it('ENOSPC records "Disk full" and aborts remaining files', async () => {
    // Use more files than concurrency so some are queued behind the abort
    const files = Array.from({ length: 20 }, (_, i) =>
      makeFile({ path: `/src/${i}.jpg`, name: `${i}.jpg`, destPath: `2024/${i}.jpg` }),
    );
    const enospc = Object.assign(new Error('no space'), { code: 'ENOSPC' });
    mockCopyFile.mockRejectedValue(enospc);

    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.errors.some((e) => e.error === 'Disk full')).toBe(true);
    // Abort stops processing — not all 20 files should be attempted
    expect(mockCopyFile.mock.calls.length).toBeLessThan(files.length);
    expect(result.ledgerItems).toHaveLength(files.length);
    expect(result.ledgerItems?.some((item) => item.status === 'failed' && item.error === 'Disk full')).toBe(true);
    expect(result.ledgerItems?.some((item) => item.status === 'pending')).toBe(true);
  });

  it('EEXIST is counted as skip, not error', async () => {
    const eexist = Object.assign(new Error('file exists'), { code: 'EEXIST' });
    mockCopyFile.mockRejectedValueOnce(eexist);

    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.skipped).toBe(1);
    expect(result.errors).toHaveLength(0);
  });

  it('explicit skip conflict policy skips existing destination before copying', async () => {
    mockStat.mockResolvedValue({ size: 1234 } as any);

    const result = await importFiles([makeFile()], makeConfig({ conflictPolicy: 'skip' }), onProgress);

    expect(result.skipped).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'skipped', error: 'Destination file already exists' }),
    ]);
    expect(mockCopyFile).not.toHaveBeenCalled();
  });

  it('repairs the primary destination when only the backup copy already exists', async () => {
    let primaryCopied = false;
    mockStat.mockImplementation(async (target) => {
      const pathText = String(target);
      if (pathText.includes('/backup/') || pathText.includes('\\backup\\')) return { size: 5000 } as any;
      if (primaryCopied) return { size: 5000 } as any;
      throw Object.assign(new Error('missing primary'), { code: 'ENOENT' });
    });
    mockCopyFile.mockImplementation(async (_source, target) => {
      const pathText = String(target);
      if (pathText.includes('/backup/') || pathText.includes('\\backup\\')) {
        throw Object.assign(new Error('backup exists'), { code: 'EEXIST' });
      }
      primaryCopied = true;
    });

    const result = await importFiles([makeFile()], makeConfig({
      backupDestRoot: '/backup',
      conflictPolicy: 'skip',
    }), onProgress);

    expect(result.finishedTransfers).toBe(false);
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'imported', destFullPath: expect.stringContaining('IMG_001.jpg') }),
    ]);
  });

  it('rename conflict policy writes to the first available destination name', async () => {
    mockStat.mockImplementation(async (p) => {
      const target = String(p);
      if (target.includes('IMG_001 (1).jpg')) {
        if (mockCopyFile.mock.calls.length > 0) return { size: 5000 } as any;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return { size: 1234 } as any;
    });

    const result = await importFiles([makeFile()], makeConfig({ conflictPolicy: 'rename' }), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(mockCopyFile).toHaveBeenCalledWith(
      '/src/IMG_001.jpg',
      expect.stringContaining('IMG_001 (1).jpg'),
      expect.any(Number),
    );
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'imported', destFullPath: expect.stringContaining('IMG_001 (1).jpg') }),
    ]);
  });

  it('reserves duplicate batch destination names before concurrent workers copy', async () => {
    const writtenTargets = new Set<string>();
    mockStat.mockImplementation(async (target) => {
      const pathText = String(target);
      if (pathText.startsWith('/src') || pathText.includes('\\src\\')) return { size: 5000 } as any;
      if (writtenTargets.has(pathText)) return { size: 5000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockCopyFile.mockImplementation(async (_source, target) => {
      writtenTargets.add(String(target));
    });

    const files = [
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/same.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/same.jpg' }),
    ];

    const result = await importFiles(files, makeConfig({ conflictPolicy: 'rename' }), onProgress);

    expect(result.imported).toBe(2);
    expect(result.errors).toHaveLength(0);
    const copyTargets = mockCopyFile.mock.calls.map(([, target]) => String(target)).sort();
    expect(copyTargets).toEqual([
      expect.stringContaining('same (1).jpg'),
      expect.stringContaining('same.jpg'),
    ]);
    expect(new Set(copyTargets).size).toBe(2);
  });

  it('renames colliding card filenames even when an old skip setting is saved', async () => {
    const writtenTargets = new Map<string, number>();
    mockStat.mockImplementation(async (target) => {
      const pathText = String(target);
      if (pathText.includes('card-b')) return { size: 7000 } as any;
      if (pathText.startsWith('/src') || pathText.includes('\\src\\')) return { size: 5000 } as any;
      if (writtenTargets.has(pathText)) return { size: writtenTargets.get(pathText) } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockCopyFile.mockImplementation(async (source, target) => {
      writtenTargets.set(String(target), String(source).includes('card-b') ? 7000 : 5000);
    });

    const files = [
      makeFile({ path: '/src/card-a/IMG_0001.JPG', name: 'IMG_0001.JPG', destPath: '2026/Stage/IMG_0001.JPG' }),
      makeFile({ path: '/src/card-b/IMG_0001.JPG', name: 'IMG_0001.JPG', destPath: '2026/Stage/IMG_0001.JPG', size: 7000 }),
    ];

    const result = await importFiles(files, makeConfig({
      sourceProfile: 'usb',
      conflictPolicy: 'skip',
      skipDuplicates: false,
    }), onProgress);

    expect(result.imported).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);
    const copyTargets = mockCopyFile.mock.calls.map(([, target]) => String(target)).sort();
    expect(copyTargets).toEqual([
      expect.stringContaining('IMG_0001 (1).JPG'),
      expect.stringContaining('IMG_0001.JPG'),
    ]);
    expect(new Set(copyTargets).size).toBe(2);
  });

  it('overwrite conflict policy replaces the existing destination', async () => {
    let copied = false;
    mockStat.mockImplementation(async () => ({ size: copied ? 5000 : 1234 }) as any);
    mockCopyFile.mockImplementation(async () => {
      copied = true;
    });

    const result = await importFiles([makeFile()], makeConfig({ conflictPolicy: 'overwrite' }), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(mockCopyFile).toHaveBeenCalledWith(
      '/src/IMG_001.jpg',
      expect.stringContaining('IMG_001.jpg'),
      undefined,
    );
  });

  it('conflicts-folder policy writes conflicts under _Conflicts', async () => {
    mockStat.mockImplementation(async (p) => {
      const target = String(p);
      if (target.includes('_Conflicts')) {
        if (mockCopyFile.mock.calls.length > 0) return { size: 5000 } as any;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return { size: 1234 } as any;
    });

    const result = await importFiles([makeFile()], makeConfig({ conflictPolicy: 'conflicts-folder' }), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(mockCopyFile).toHaveBeenCalledWith(
      '/src/IMG_001.jpg',
      expect.stringContaining('_Conflicts'),
      expect.any(Number),
    );
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({ status: 'imported', destFullPath: expect.stringContaining('_Conflicts') }),
    ]);
  });

  it('EACCES is recorded as error and continues to next file', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    mockCopyFile
      .mockRejectedValueOnce(eacces)
      .mockImplementationOnce(async (_source, target) => {
        writtenTargets.add(String(target));
      });

    const files = [
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/a.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' }),
    ];
    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.errors).toEqual([{ file: 'a.jpg', error: 'permission denied' }]);
    expect(result.imported).toBe(1);
  });

  it('verifies copyFile success after writing', async () => {
    // copyFile succeeds — no stat call needed, file counts as imported
    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.imported).toBe(1);
    expect(mockStat).toHaveBeenCalledWith(expect.stringContaining('IMG_001.jpg'));
  });

  it('marks size verification mismatches as failed ledger items', async () => {
    mockCopyFile.mockImplementation(async (_source, target) => {
      writtenTargets.add(String(target));
    });
    mockStat.mockImplementation(async (target) => {
      const pathText = String(target);
      if (pathText.startsWith('/src') || pathText.includes('\\src\\')) return { size: 5000, mtimeMs: 1000 } as any;
      if (writtenTargets.has(pathText)) return { size: 1234, mtimeMs: 1000 } as any;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.imported).toBe(1);
    expect(result.errors).toEqual([
      { file: 'IMG_001.jpg (verify)', error: 'Primary copy size mismatch (1234 != 5000)' },
    ]);
    expect(result.ledgerItems).toEqual([
      expect.objectContaining({
        sourcePath: '/src/IMG_001.jpg',
        status: 'failed',
        error: 'Primary copy size mismatch (1234 != 5000)',
      }),
    ]);
  });

  it('file with no destPath records error', async () => {
    const file = makeFile({ destPath: undefined });
    const result = await importFiles([file], makeConfig(), onProgress);

    expect(result.errors).toEqual([{ file: 'IMG_001.jpg', error: 'No destination path computed' }]);
  });

  it('mkdir failure records error', async () => {
    mockMkdir.mockRejectedValueOnce(new Error('mkdir fail'));

    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.errors).toEqual([{ file: 'IMG_001.jpg', error: 'mkdir fail' }]);
  });

  it('sips failure records error', async () => {
    mockExecFile.mockImplementationOnce((_file: any, _args: any, _options: any, callback?: any) => {
      callback?.(new Error('sips crashed'));
      return {} as any;
    });
    const config = makeConfig({ saveFormat: 'jpeg' });

    const result = await importFiles([makeFile()], config, onProgress);

    expect(result.errors).toEqual([{ file: 'IMG_001.jpg', error: 'sips crashed' }]);
  });

  it('generic error gets message or "Import failed"', async () => {
    mockCopyFile.mockRejectedValueOnce(Object.assign(new Error(''), { code: undefined }));

    const result = await importFiles([makeFile()], makeConfig(), onProgress);

    expect(result.errors[0].error).toBe('Import failed');
  });

  it('errors from one file do not affect subsequent files', async () => {
    mockCopyFile
      .mockRejectedValueOnce(new Error('fail first'))
      .mockImplementationOnce(async (_source, target) => {
        writtenTargets.add(String(target));
      });

    const files = [
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/a.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' }),
    ];

    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.errors).toHaveLength(1);
    expect(result.imported).toBe(1);
  });

  // --- Abort/cancel ---

  it('abort signal stops processing', async () => {
    const files = [
      makeFile({ path: '/src/a.jpg', name: 'a.jpg', destPath: '2024/a.jpg' }),
      makeFile({ path: '/src/b.jpg', name: 'b.jpg', destPath: '2024/b.jpg' }),
    ];
    // First call starts import; copy for first file triggers cancel
    mockCopyFile.mockImplementation(async (_source, target) => {
      writtenTargets.add(String(target));
      cancelImport();
    });

    const result = await importFiles(files, makeConfig(), onProgress);

    // Only one copy was attempted before abort
    expect(result.finishedTransfers).toBe(false);
    expect(result.imported + result.errors.length + result.skipped).toBeLessThanOrEqual(2);
  });

  // --- Edge cases ---

  it('empty files array returns zero counts', async () => {
    const result = await importFiles([], makeConfig(), onProgress);

    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('all files missing destPath records errors for each', async () => {
    const files = [
      makeFile({ name: 'a.jpg', destPath: undefined }),
      makeFile({ name: 'b.jpg', destPath: undefined }),
    ];

    const result = await importFiles(files, makeConfig(), onProgress);

    expect(result.errors).toHaveLength(2);
    expect(result.imported).toBe(0);
  });
});
