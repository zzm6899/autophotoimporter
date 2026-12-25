import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import type { AppSession, ImportConfig, ImportLedger, ImportResult, MediaFile } from '../../shared/types';

// Mocks
const mockHandle = vi.fn();
const mockOn = vi.fn();
const mockGetAllWindows = vi.fn(() => []);
const mockShowOpenDialog = vi.fn();
const mockOpenPath = vi.fn();
const mockShowItemInFolder = vi.fn();
const mockOpenExternal = vi.fn();
const mockGetPath = vi.fn((_name: string) => '/tmp/userData');

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Function) => mockHandle(channel, handler) },
  dialog: { showOpenDialog: (...args: unknown[]) => mockShowOpenDialog(...args) },
  shell: {
    openPath: (...args: unknown[]) => mockOpenPath(...args),
    showItemInFolder: (...args: unknown[]) => mockShowItemInFolder(...args),
    openExternal: (...args: unknown[]) => mockOpenExternal(...args),
  },
  app: { getPath: (name: string) => mockGetPath(name), getVersion: () => '1.1.0', on: (event: string, cb: Function) => mockOn(event, cb) },
  BrowserWindow: { getAllWindows: () => mockGetAllWindows() },
  autoUpdater: {
    on: vi.fn(),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    quitAndInstall: vi.fn(),
  },
  protocol: {
    handle: vi.fn(),
    registerSchemesAsPrivileged: vi.fn(),
  },
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
  writeFile: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  open: vi.fn().mockResolvedValue({
    writeFile: vi.fn().mockResolvedValue(undefined),
    sync: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  }),
  readdir: vi.fn().mockResolvedValue([]),
  unlink: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockRejectedValue(new Error('ENOENT')),
  statfs: vi.fn(),
}));

vi.mock('../services/volume-watcher', () => ({
  listVolumes: vi.fn().mockResolvedValue([]),
  startWatching: vi.fn(),
  stopWatching: vi.fn(),
}));

vi.mock('../services/file-scanner', () => ({
  scanFiles: vi.fn(),
  cancelScan: vi.fn(),
}));

vi.mock('../services/import-engine', () => ({
  importFiles: vi.fn(),
  cancelImport: vi.fn(),
}));

vi.mock('../services/duplicate-detector', () => ({
  isDuplicate: vi.fn(),
}));

vi.mock('../services/exif-parser', () => ({
  generatePreview: vi.fn(),
  generatePreviewPayload: vi.fn(),
  getThumbnailPayload: vi.fn(async () => undefined),
  isSharpAvailable: vi.fn(() => false),
  peekPreviewFile: vi.fn(async () => undefined),
  getPreviewCacheDirectory: vi.fn(async () => '/tmp/photo-importer-thumbs'),
  getRawPreviewQualitySetting: vi.fn(() => 70),
  setRawPreviewQuality: vi.fn(),
  setRawPreviewCache: vi.fn(),
  getRawPreviewCacheDiagnostics: vi.fn(() => ({
    enabled: true,
    quality: 70,
    hits: 0,
    misses: 0,
    transientGenerations: 0,
    embeddedFallbacks: 0,
    platformResizes: 0,
    failures: 0,
    cleanups: 0,
  })),
}));

vi.mock('../services/cache-lifecycle', () => ({
  maintainPreviewCache: vi.fn(async (directory: string) => ({
    directory,
    files: 0,
    bytes: 0,
    removedFiles: 0,
    removedBytes: 0,
    maxBytes: 2 * 1024 * 1024 * 1024,
    reason: 'inspect',
  })),
}));

vi.mock('../services/ftp-source', () => ({
  probeFtp: vi.fn(),
  mirrorFtp: vi.fn(),
  readFtpMirrorSelection: vi.fn(),
}));

vi.mock('../services/update-checker', () => ({
  checkForUpdate: vi.fn().mockResolvedValue({ status: 'up-to-date', currentVersion: '1.1.0', latestVersion: '1.1.0' }),
  fetchUpdateHistory: vi.fn().mockResolvedValue([]),
  readLastKnownGoodUpdateMetadata: vi.fn().mockResolvedValue(null),
}));

vi.mock('../services/license', () => ({
  validateLicenseKey: vi.fn((key: string) =>
    key === 'valid-key'
      ? { valid: true, key, message: 'License active.', entitlement: { product: 'photo-importer', name: 'Test', issuedAt: '2026-04-24', tier: 'Full access' } }
      : { valid: false, key, message: 'Signature check failed.' }),
  activateLicenseInput: vi.fn(async (key: string) =>
    key === 'valid-key'
      ? {
          valid: true,
          key,
          activationCode: 'PIC-TEST-1234-ABCD',
          activatedAt: '2026-04-27',
          expiresAt: '2026-05-27',
          deviceSlotsUsed: 1,
          deviceSlotsTotal: 2,
          currentDeviceRegistered: true,
          message: 'License active until 27-05-2026.',
          entitlement: {
            product: 'photo-importer',
            name: 'Test',
            issuedAt: '2026-04-24',
            activatedAt: '2026-04-27',
            activationExpiresAt: '2026-05-27',
            tier: 'Full access',
            maxDevices: 2,
          },
        }
      : { valid: false, key, message: 'Signature check failed.' }),
  checkHostedLicenseStatus: vi.fn(async (_key: string, existing: any) => existing ?? { valid: false, message: 'No license activated.' }),
}));

import {
  macVolumeRoot,
  registerIpcHandlers,
  requestRendererSessionFlush,
  resolveTrustedFaceOrientation,
  SESSION_RESTORE_LEASE_MS,
} from '../ipc-handlers';
import { importFiles } from '../services/import-engine';
import { scanFiles } from '../services/file-scanner';
import { mirrorFtp, readFtpMirrorSelection } from '../services/ftp-source';
import { isDuplicate } from '../services/duplicate-detector';
import { generatePreview, generatePreviewPayload, setRawPreviewCache, setRawPreviewQuality } from '../services/exif-parser';
import { checkForUpdate, fetchUpdateHistory, readLastKnownGoodUpdateMetadata } from '../services/update-checker';
import { readFile, writeFile, chmod, stat, open, readdir, unlink } from 'node:fs/promises';

const mockImportFiles = vi.mocked(importFiles);
const mockScanFiles = vi.mocked(scanFiles);
const mockIsDuplicate = vi.mocked(isDuplicate);
const mockGeneratePreview = vi.mocked(generatePreview);
const mockGeneratePreviewPayload = vi.mocked(generatePreviewPayload);
const mockSetRawPreviewCache = vi.mocked(setRawPreviewCache);
const mockSetRawPreviewQuality = vi.mocked(setRawPreviewQuality);
const mockReadFile = vi.mocked(readFile);
const mockWriteFile = vi.mocked(writeFile);
const mockChmod = vi.mocked(chmod);
const mockStat = vi.mocked(stat);
const mockOpen = vi.mocked(open);
const mockReaddir = vi.mocked(readdir);
const mockUnlink = vi.mocked(unlink);
const mockCheckForUpdate = vi.mocked(checkForUpdate);
const mockFetchUpdateHistory = vi.mocked(fetchUpdateHistory);
const mockReadLastKnownGoodUpdateMetadata = vi.mocked(readLastKnownGoodUpdateMetadata);

// Helper: register all handlers, then extract the handler function for a given channel
function getHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  registerIpcHandlers();
  const call = mockHandle.mock.calls.find((c: unknown[]) => c[0] === channel);
  if (!call) throw new Error(`No handler registered for ${channel}`);
  return call[1] as (...args: unknown[]) => Promise<unknown>;
}

function makeIpcSender(id: number) {
  const destroyedListeners = new Set<() => void>();
  let destroyed = false;
  const sender = {
    id,
    isDestroyed: () => destroyed,
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'destroyed') destroyedListeners.add(listener);
      return sender;
    }),
    removeListener: vi.fn((event: string, listener: () => void) => {
      if (event === 'destroyed') destroyedListeners.delete(listener);
      return sender;
    }),
    destroyForTest: () => {
      destroyed = true;
      const listeners = [...destroyedListeners];
      destroyedListeners.clear();
      for (const listener of listeners) listener();
    },
  };
  return sender;
}

function ipcEvent(sender: ReturnType<typeof makeIpcSender>) {
  return { sender } as any;
}

describe('trusted face orientation', () => {
  it('uses the main-owned scan orientation and ignores a conflicting renderer hint', () => {
    const registered = {
      path: '/photos/portrait.jpg',
      name: 'portrait.jpg',
      size: 123,
      type: 'photo',
      extension: '.jpg',
      orientation: 6,
    } satisfies MediaFile;

    expect(resolveTrustedFaceOrientation(registered, 1)).toBe(6);
    expect(resolveTrustedFaceOrientation({ ...registered, orientation: 12 }, 8)).toBeUndefined();
  });
});

describe('macVolumeRoot', () => {
  it('ejects the card when the import source was a folder on it', () => {
    expect(macVolumeRoot('/Volumes/EOS_DIGITAL/DCIM/100CANON')).toBe('/Volumes/EOS_DIGITAL');
    expect(macVolumeRoot('/Volumes/EOS_DIGITAL')).toBe('/Volumes/EOS_DIGITAL');
    expect(macVolumeRoot('/Users/zac/Pictures')).toBe('/Users/zac/Pictures');
  });
});

describe('IPC Handlers', () => {
  beforeEach(() => {
    mockHandle.mockClear();
    mockOn.mockClear();
    mockOpenPath.mockClear();
    mockShowItemInFolder.mockClear();
    mockOpenExternal.mockClear();
    mockImportFiles.mockReset();
    mockScanFiles.mockReset();
    mockReadFile.mockReset();
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
    mockWriteFile.mockClear();
    mockChmod.mockReset();
    mockChmod.mockResolvedValue(undefined);
    mockStat.mockReset();
    mockStat.mockRejectedValue(new Error('ENOENT'));
    mockOpen.mockReset();
    mockOpen.mockResolvedValue({
      writeFile: vi.fn().mockResolvedValue(undefined),
      sync: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as any);
    mockReaddir.mockReset();
    mockReaddir.mockResolvedValue([] as any);
    mockUnlink.mockReset();
    mockUnlink.mockResolvedValue(undefined);
    mockCheckForUpdate.mockReset();
    mockCheckForUpdate.mockResolvedValue({ status: 'up-to-date', currentVersion: '1.1.0', latestVersion: '1.1.0' });
    mockFetchUpdateHistory.mockReset();
    mockFetchUpdateHistory.mockResolvedValue([]);
    mockReadLastKnownGoodUpdateMetadata.mockReset();
    mockReadLastKnownGoodUpdateMetadata.mockResolvedValue(null);
    mockIsDuplicate.mockReset();
    mockIsDuplicate.mockResolvedValue(false);
    mockGeneratePreview.mockReset();
    mockGeneratePreview.mockResolvedValue('data:image/jpeg;base64,preview');
    mockSetRawPreviewCache.mockClear();
    mockSetRawPreviewQuality.mockClear();
  });

  describe('UPDATE_DOWNLOAD', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    async function download(fileName: string, declaredBytes: number) {
      mockCheckForUpdate.mockResolvedValue({
        status: 'available', currentVersion: '1.1.0', latestVersion: '9.9.9',
        downloadUrl: 'https://keptra.z2hs.au/api/v1/app/download/1?token=t',
      });
      mockOpen.mockResolvedValue({
        write: vi.fn().mockResolvedValue(undefined),
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      } as any);
      const hops = [
        new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com/${fileName}` } }),
        new Response('12345', { headers: {
          'content-length': String(declaredBytes),
          'content-disposition': `attachment; filename="${fileName}"`,
        } }),
      ];
      globalThis.fetch = vi.fn(async () => hops.shift()!) as any;
      await getHandler('update:check-now')({});
      return getHandler('update:download')({});
    }

    it('rejects a truncated installer', async () => {
      expect(await download('Keptra-9.9.9.exe', 9)).toEqual({ ok: false, message: expect.stringContaining('incomplete') });
    });

    it('does not hand an Apple Silicon DMG to an Intel Mac', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      vi.spyOn(process, 'arch', 'get').mockReturnValue('x64');
      expect(await download('Keptra-9.9.9-arm64.dmg', 5)).toEqual({ ok: false, message: expect.stringContaining('Apple Silicon') });
    });

    it('follows a GitHub release redirect to a complete installer', async () => {
      expect(await download('Keptra-9.9.9.exe', 5)).toEqual({ ok: true });
    });
  });

  describe('IMPORT_START', () => {
    it('catches exceptions and returns ImportResult with error (Bug 1 fix)', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      mockImportFiles.mockRejectedValue(new Error('Unexpected crash'));
      const handler = getHandler('import:start');
      const config: ImportConfig = {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
      };

      const result = (await handler({}, config)) as ImportResult;

      expect(result.imported).toBe(0);
      expect(result.errors).toEqual([{ file: 'system', error: 'Unexpected crash' }]);
      expect(result.totalBytes).toBe(0);
    });

    it('filters files without destPath', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const successResult: ImportResult = { imported: 0, skipped: 0, errors: [], totalBytes: 0, durationMs: 0 };
      mockImportFiles.mockResolvedValue(successResult);
      const handler = getHandler('import:start');

      await handler({}, { sourcePath: '/src', destRoot: '/dest', skipDuplicates: true, saveFormat: 'original', jpegQuality: 90 });

      // importFiles should be called with filtered array (scannedFiles is empty at start)
      expect(mockImportFiles).toHaveBeenCalledWith(
        [],
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('still applies duplicate and reject filters to selected paths', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const files: MediaFile[] = [
        { path: '/src/keep.jpg', name: 'keep.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/keep.jpg' },
        { path: '/src/duplicate.jpg', name: 'duplicate.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/duplicate.jpg', duplicate: true },
        { path: '/src/rejected.jpg', name: 'rejected.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/rejected.jpg', pick: 'rejected' },
      ];
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(files);
        return files.length;
      });
      mockImportFiles.mockResolvedValue({ imported: 1, skipped: 0, errors: [], totalBytes: 100, durationMs: 10 });

      await getHandler('scan:start')({}, '/src');
      await getHandler('import:start')({}, {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
        selectedPaths: files.map((file) => file.path),
      });

      expect(mockImportFiles).toHaveBeenLastCalledWith(
        [files[0]],
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('can include rejected selected paths for all-scanned imports', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const files: MediaFile[] = [
        { path: '/src/keep.jpg', name: 'keep.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/keep.jpg' },
        { path: '/src/duplicate.jpg', name: 'duplicate.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/duplicate.jpg', duplicate: true },
        { path: '/src/rejected.jpg', name: 'rejected.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/rejected.jpg', pick: 'rejected' },
      ];
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(files);
        return files.length;
      });
      mockImportFiles.mockResolvedValue({ imported: 2, skipped: 0, errors: [], totalBytes: 200, durationMs: 10 });

      await getHandler('scan:start')({}, '/src');
      await getHandler('import:start')({}, {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
        selectedPaths: files.map((file) => file.path),
        includeRejected: true,
      });

      expect(mockImportFiles).toHaveBeenLastCalledWith(
        [files[0], files[2]],
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('treats an empty selected path list as an explicit empty import scope', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const files: MediaFile[] = [
        { path: '/src/keep.jpg', name: 'keep.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/keep.jpg' },
        { path: '/src/rejected.jpg', name: 'rejected.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/rejected.jpg', pick: 'rejected' },
      ];
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(files);
        return files.length;
      });
      mockImportFiles.mockResolvedValue({ imported: 1, skipped: 0, errors: [], totalBytes: 100, durationMs: 10 });

      await getHandler('scan:start')({}, '/src');
      await getHandler('import:start')({}, {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
        selectedPaths: [],
      });

      expect(mockImportFiles).toHaveBeenLastCalledWith(
        [],
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('clears destination-only duplicate flags when rechecking a new destination', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const files: MediaFile[] = [
        { path: '/src/keeper.jpg', name: 'keeper.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/keeper.jpg' },
      ];
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(files);
        return files.length;
      });
      mockIsDuplicate.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      mockImportFiles.mockResolvedValue({ imported: 1, skipped: 0, errors: [], totalBytes: 100, durationMs: 10 });

      await getHandler('scan:start')({}, '/src');
      await getHandler('scan:check-duplicates')({}, '/dest-a');
      await getHandler('scan:check-duplicates')({}, '/dest-b');
      await getHandler('import:start')({}, {
        sourcePath: '/src',
        destRoot: '/dest-b',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
      });

      expect(mockImportFiles).toHaveBeenLastCalledWith(
        [expect.objectContaining({ path: '/src/keeper.jpg', duplicate: false })],
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('sends progress events to renderer', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ licenseKey: 'valid-key' }) as any);
      const mockWin = { webContents: { send: vi.fn() } };
      mockGetAllWindows.mockReturnValue([mockWin] as any);

      mockImportFiles.mockImplementation(async (_files, _config, onProgress) => {
        onProgress({ currentFile: 'test.jpg', currentIndex: 1, totalFiles: 1, bytesTransferred: 100, totalBytes: 100, skipped: 0, errors: 0 });
        return { imported: 1, skipped: 0, errors: [], totalBytes: 100, durationMs: 10 };
      });

      const handler = getHandler('import:start');
      await handler({}, { sourcePath: '/src', destRoot: '/dest', skipDuplicates: true, saveFormat: 'original', jpegQuality: 90 });

      expect(mockWin.webContents.send).toHaveBeenCalledWith('import:progress', expect.objectContaining({ currentFile: 'test.jpg' }));
    });

    it('returns an explicit recovery error when retry paths are not in the current scan', async () => {
      const ledger: ImportLedger = {
        id: 'ledger-1',
        createdAt: '2026-05-08T00:00:00.000Z',
        sourcePath: '/src',
        destRoot: '/dest',
        saveFormat: 'original',
        totalFiles: 1,
        imported: 0,
        skipped: 0,
        failed: 1,
        pending: 0,
        totalBytes: 100,
        durationMs: 10,
        items: [
          { sourcePath: '/src/missing.jpg', name: 'missing.jpg', size: 100, status: 'failed', error: 'Disk full' },
        ],
      };
      mockReadFile.mockImplementation(async (filePath) => {
        const value = String(filePath);
        if (value.endsWith('settings.json')) return JSON.stringify({ licenseKey: 'valid-key' }) as any;
        if (value.endsWith('latest.json')) return JSON.stringify(ledger) as any;
        throw new Error('ENOENT');
      });

      const result = await getHandler('import:retry-failed')({}, {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
      }) as ImportResult;

      expect(result.imported).toBe(0);
      expect(result.recoveryCount).toBe(1);
      expect(result.errors[0]).toEqual({
        file: 'recovery',
        error: 'Retry needs the previous source to be scanned first so failed and pending files can be matched.',
      });
      expect(mockImportFiles).not.toHaveBeenCalled();
    });

    it('retries only failed and pending ledger paths from the current scan', async () => {
      const files: MediaFile[] = [
        { path: '/src/failed.jpg', name: 'failed.jpg', size: 100, type: 'photo', extension: '.jpg', destPath: '2026/failed.jpg' },
        { path: '/src/pending.jpg', name: 'pending.jpg', size: 200, type: 'photo', extension: '.jpg', destPath: '2026/pending.jpg' },
        { path: '/src/imported.jpg', name: 'imported.jpg', size: 300, type: 'photo', extension: '.jpg', destPath: '2026/imported.jpg' },
        { path: '/src/skipped.jpg', name: 'skipped.jpg', size: 400, type: 'photo', extension: '.jpg', destPath: '2026/skipped.jpg' },
      ];
      const ledger: ImportLedger = {
        id: 'ledger-1',
        createdAt: '2026-05-08T00:00:00.000Z',
        sourcePath: '/src',
        destRoot: '/dest',
        saveFormat: 'original',
        totalFiles: 4,
        imported: 1,
        skipped: 1,
        failed: 1,
        pending: 1,
        totalBytes: 1000,
        durationMs: 10,
        items: [
          { sourcePath: files[0].path, name: files[0].name, size: files[0].size, status: 'failed', error: 'Disk full' },
          { sourcePath: files[1].path, name: files[1].name, size: files[1].size, status: 'pending' },
          { sourcePath: files[2].path, name: files[2].name, size: files[2].size, status: 'imported' },
          { sourcePath: files[3].path, name: files[3].name, size: files[3].size, status: 'skipped' },
        ],
      };
      mockReadFile.mockImplementation(async (filePath) => {
        const value = String(filePath);
        if (value.endsWith('settings.json')) return JSON.stringify({ licenseKey: 'valid-key' }) as any;
        if (value.endsWith('latest.json')) return JSON.stringify(ledger) as any;
        throw new Error('ENOENT');
      });
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(files);
        return files.length;
      });
      mockImportFiles.mockResolvedValue({
        imported: 2,
        skipped: 0,
        errors: [],
        totalBytes: 300,
        durationMs: 10,
        ledgerItems: [
          { sourcePath: files[0].path, name: files[0].name, size: files[0].size, status: 'imported' },
          { sourcePath: files[1].path, name: files[1].name, size: files[1].size, status: 'imported' },
        ],
      });

      await getHandler('scan:start')({}, '/src');
      const result = await getHandler('import:retry-failed')({}, {
        sourcePath: '/src',
        destRoot: '/dest',
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
      }) as ImportResult;

      expect(result.recoveryCount).toBe(2);
      expect(mockImportFiles).toHaveBeenLastCalledWith(
        [files[0], files[1]],
        expect.objectContaining({ selectedPaths: [files[0].path, files[1].path] }),
        expect.any(Function),
        expect.any(Function),
      );

      const config = { sourcePath: '/src', destRoot: '/dest', skipDuplicates: true, saveFormat: 'original', jpegQuality: 90 };
      mockImportFiles.mockClear();
      const ledgerWriteCount = () => mockWriteFile.mock.calls.filter(([target]) => String(target).includes('import-ledgers')).length;
      const priorLedgerWrites = ledgerWriteCount();
      await expect(getHandler('import:retry-failed')({}, config, 'no-longer-latest')).resolves.toMatchObject({
        errors: [{ file: 'recovery', error: expect.stringContaining('Import history changed') }],
      });
      await expect(getHandler('import:retry-failed')({}, { ...config, saveFormat: 'jpeg' }, 'ledger-1')).resolves.toMatchObject({
        errors: [{ file: 'recovery', error: expect.stringContaining('output format') }],
      });
      mockScanFiles.mockImplementation(async (_path, onBatch) => {
        onBatch([files[0]]);
        return 1;
      });
      await getHandler('scan:start')({}, '/src');
      await expect(getHandler('import:retry-failed')({}, config, 'ledger-1')).resolves.toMatchObject({
        recoveryCount: 2,
        errors: [{ file: 'recovery', error: expect.stringContaining('Only 1 of 2 recovery files') }],
      });
      expect(mockImportFiles).not.toHaveBeenCalled();
      expect(ledgerWriteCount()).toBe(priorLedgerWrites);
    });
  });

  describe('FTP mirror', () => {
    it('returns cancellation without exposing a staging source, even if the mirror resolves', async () => {
      const mockWin = { webContents: { send: vi.fn() } };
      mockGetAllWindows.mockReturnValue([mockWin] as any);
      let finish!: () => void;
      vi.mocked(mirrorFtp).mockImplementationOnce(async (_config, progress, signal) => {
        await new Promise<void>((resolve) => { finish = resolve; });
        expect(signal?.aborted).toBe(true);
        progress(1, 1, 'IMG_0001.JPG');
        return '/staging';
      });
      const start = getHandler('ftp:mirror-start');
      // Registering test handlers repeats registration. Retrieve the paired
      // cancel callback from the same registration as the start callback.
      const cancel = mockHandle.mock.calls.find(([channel]) => channel === 'ftp:mirror-cancel')?.[1];
      const result = start({}, { host: 'camera.local', port: 21, user: 'user', password: '', remotePath: '/DCIM', secure: false });
      await cancel?.({});
      finish();
      await expect(result).resolves.toEqual({ ok: false, cancelled: true });
      expect(mockWin.webContents.send).not.toHaveBeenCalledWith('ftp:mirror-progress', expect.anything());
    });
  });

  describe('SCAN_START', () => {
    it('passes the committed FTP snapshot into a normal scan start', async () => {
      const selection = new Map([['/staging/IMG_0001.JPG', { size: 77, modifiedAtMs: 42 }]]);
      vi.mocked(readFtpMirrorSelection).mockResolvedValueOnce(selection);
      mockScanFiles.mockResolvedValue(1);
      await getHandler('scan:start')({}, '/staging', undefined, 'ftp-scan');
      expect(mockScanFiles).toHaveBeenCalledWith('/staging', expect.any(Function), expect.any(Function), undefined,
        expect.objectContaining({ mirroredFiles: selection }));
    });

    it('reports a scan failure rather than completing as an empty scan', async () => {
      const mockWin = { webContents: { send: vi.fn() } };
      mockGetAllWindows.mockReturnValue([mockWin] as any);
      mockScanFiles.mockRejectedValue(new Error('scan failed'));

      const handler = getHandler('scan:start');
      await expect(handler({}, '/some/path', undefined, 'scan-test')).resolves.toMatchObject({
        ok: false, code: 'SCAN_FAILED', message: 'scan failed',
      });

      expect(mockWin.webContents.send).not.toHaveBeenCalledWith('scan:complete', 'scan-test', 0);
    });

    it('accumulates batches and sends SCAN_COMPLETE with total', async () => {
      const mockWin = { webContents: { send: vi.fn() } };
      mockGetAllWindows.mockReturnValue([mockWin] as any);
      mockScanFiles.mockResolvedValue(5);

      const handler = getHandler('scan:start');
      await handler({}, '/some/path', undefined, 'scan-test');

      expect(mockWin.webContents.send).toHaveBeenCalledWith('scan:complete', 'scan-test', 5);
    });
  });

  describe('SCAN_PREVIEW', () => {
    const previewFiles: MediaFile[] = Array.from({ length: 5 }, (_, index) => ({
      path: `/src/${index}.jpg`,
      name: `${index}.jpg`,
      size: 100,
      type: 'photo',
      extension: '.jpg',
      destPath: `2026/${index}.jpg`,
    }));

    async function loadPreviewFilesWithSettings(settings: Record<string, unknown>) {
      mockReadFile.mockResolvedValue(JSON.stringify(settings) as any);
      await getHandler('settings:get')({});
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch(previewFiles);
        return previewFiles.length;
      });
      await getHandler('scan:start')({}, '/src');
    }

    function mockBlockingPreviewGenerator() {
      let active = 0;
      let maxActive = 0;
      const releases: Array<() => void> = [];
      const waiters: Array<() => void> = [];
      const notify = () => {
        const ready = waiters.splice(0);
        for (const resolve of ready) resolve();
      };
      mockGeneratePreviewPayload.mockImplementation((async (filePath: string, variant?: string) => {
        active++;
        maxActive = Math.max(maxActive, active);
        return await new Promise<{ kind: 'buffer'; buffer: Buffer; persisted: boolean }>((resolve) => {
          releases.push(() => {
            active--;
            resolve({
              kind: 'buffer',
              buffer: Buffer.from(`preview:${variant ?? 'preview'}:${filePath}`),
              persisted: false,
            });
          });
          notify();
        });
      }) as typeof mockGeneratePreviewPayload);
      return {
        releases,
        maxActive: () => maxActive,
        waitForReleaseCount: async (count: number) => {
          while (releases.length < count) {
            await new Promise<void>((resolve) => waiters.push(resolve));
          }
        },
      };
    }

    it('uses saved preview concurrency for preview IPC bursts', async () => {
      await loadPreviewFilesWithSettings({ previewConcurrency: 5 });
      const gate = mockBlockingPreviewGenerator();
      const handler = getHandler('scan:preview');

      const pending = previewFiles.map((file) => handler({}, file.path, 'preview'));
      await gate.waitForReleaseCount(5);

      expect(gate.maxActive()).toBe(5);
      expect(gate.releases).toHaveLength(5);
      gate.releases.splice(0).forEach((release) => release());
      await Promise.all(pending);
    });

    it('keeps detail preview IPC single-file even when preview concurrency is high', async () => {
      await loadPreviewFilesWithSettings({ previewConcurrency: 5 });
      const gate = mockBlockingPreviewGenerator();
      const handler = getHandler('scan:preview');

      const pending = previewFiles.slice(0, 3).map((file) => handler({}, file.path, 'detail'));
      for (let i = 0; i < pending.length; i++) {
        await gate.waitForReleaseCount(1);
        expect(gate.maxActive()).toBe(1);
        const release = gate.releases.shift();
        expect(release).toBeTypeOf('function');
        release?.();
      }

      await Promise.all(pending);
    });
  });

  describe('Settings', () => {
    it('returns defaults when settings file is missing', async () => {
      mockReadFile.mockRejectedValue(new Error('ENOENT'));
      const handler = getHandler('settings:get');
      const settings = await handler({});

      expect(settings).toEqual(expect.objectContaining({
        skipDuplicates: true,
        saveFormat: 'original',
        jpegQuality: 90,
      }));
    });

    it('parses valid JSON settings', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ skipDuplicates: false, theme: 'light' }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.skipDuplicates).toBe(false);
      expect(settings.theme).toBe('light');
    });

    it('migrates legacy display-adapter indices to safe DirectML Auto', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ gpuDeviceId: 1 }) as any);
      const settings = await getHandler('settings:get')({}) as any;

      expect(settings.gpuDeviceId).toBe(-1);
    });

    it('clamps saved face concurrency to a device-safe maximum', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'high', faceConcurrency: 24 }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.faceConcurrency).toBeGreaterThanOrEqual(1);
      expect(settings.faceConcurrency).toBeLessThanOrEqual(24);
    });

    it('uses profile face concurrency when no persisted face override exists', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'high' }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.faceConcurrency).toBeGreaterThanOrEqual(4);
      expect(settings.faceConcurrency).toBeLessThanOrEqual(24);
    });

    it('clamps saved preview concurrency to the renderer-supported maximum', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ previewConcurrency: 24 }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.previewConcurrency).toBe(12);
    });

    it('normalizes malformed persisted performance numbers instead of poisoning runtime queues', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        previewConcurrency: 'bad',
        faceConcurrency: 'bad',
        rawPreviewQuality: 'bad',
      }) as any);
      const handler = getHandler('settings:get');

      const settings = await handler({}) as any;

      expect(Number.isFinite(settings.previewConcurrency)).toBe(true);
      expect(settings.previewConcurrency).toBeGreaterThanOrEqual(1);
      expect(settings.previewConcurrency).toBeLessThanOrEqual(12);
      expect(Number.isFinite(settings.faceConcurrency)).toBe(true);
      expect(settings.faceConcurrency).toBeGreaterThanOrEqual(1);
      expect(settings.faceConcurrency).toBeLessThanOrEqual(24);
      expect(Number.isFinite(settings.rawPreviewQuality)).toBe(true);
      expect(settings.rawPreviewQuality).toBeGreaterThanOrEqual(30);
      expect(settings.rawPreviewQuality).toBeLessThanOrEqual(100);
    });

    it('applies low-tier performance defaults when only perfTier is saved', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'low' }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.cpuOptimization).toBe(true);
      expect(settings.rawPreviewQuality).toBe(55);
      expect(settings.previewConcurrency).toBe(1);
      expect(settings.faceConcurrency).toBe(1);
    });

    it('preserves explicit performance overrides on a saved tier', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'low', cpuOptimization: false, rawPreviewQuality: 70 }) as any);
      const handler = getHandler('settings:get');
      const settings = await handler({}) as any;

      expect(settings.cpuOptimization).toBe(false);
      expect(settings.rawPreviewQuality).toBe(70);
      expect(settings.faceConcurrency).toBe(1);
    });

    it('persists clamped face concurrency when settings are updated', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'high', faceConcurrency: 24 }) as any);
      const handler = getHandler('settings:set');

      await handler({}, { faceConcurrency: 24 });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.faceConcurrency).toBeGreaterThanOrEqual(1);
      expect(written.faceConcurrency).toBeLessThanOrEqual(24);
    });

    it('persists clamped preview concurrency when settings are updated', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ previewConcurrency: 24 }) as any);
      const handler = getHandler('settings:set');

      await handler({}, { previewConcurrency: 24 });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.previewConcurrency).toBe(12);
    });

    it('refuses to enable similar-face matching without the explicit local consent marker', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        reviewFaceMatching: false,
        faceMatchingConsentVersion: '',
      }) as any);

      await getHandler('settings:set')({}, { reviewFaceMatching: true });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.reviewFaceMatching).toBe(false);
      expect(written.faceMatchingConsentVersion).toBe('');
    });

    it('enables similar-face matching only with its versioned consent marker', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        reviewFaceMatching: false,
        faceMatchingConsentVersion: '',
      }) as any);

      await getHandler('settings:set')({}, {
        reviewFaceMatching: true,
        faceMatchingConsentVersion: 'local-similarity-v1',
      });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.reviewFaceMatching).toBe(true);
      expect(written.faceMatchingConsentVersion).toBe('local-similarity-v1');
    });

    it('never persists a WMI display index as a DirectML device id', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ gpuDeviceId: -1 }) as any);

      await getHandler('settings:set')({}, { gpuDeviceId: 2 });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.gpuDeviceId).toBe(-1);
    });

    it('applies tier preview defaults when tier changes without an explicit preview override', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ previewConcurrency: 6 }) as any);
      const handler = getHandler('settings:set');

      await handler({}, { perfTier: 'low' });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.previewConcurrency).toBe(1);
    });

    it('applies tier face and RAW defaults when tier changes without explicit overrides', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({
        perfTier: 'balanced',
        faceConcurrency: 2,
        rawPreviewQuality: 70,
        cpuOptimization: false,
      }) as any);
      const handler = getHandler('settings:set');

      await handler({}, { perfTier: 'low' });
      const written = JSON.parse(String(mockWriteFile.mock.calls[0][1]));

      expect(written.faceConcurrency).toBe(1);
      expect(written.rawPreviewQuality).toBe(55);
      expect(written.cpuOptimization).toBe(true);
    });

    it('applies first-run defaults to runtime queues and RAW preview services', async () => {
      mockReadFile.mockRejectedValue(new Error('ENOENT'));
      const settings = await getHandler('settings:get')({}) as any;

      expect(mockSetRawPreviewQuality).toHaveBeenLastCalledWith(settings.rawPreviewQuality);
      expect(mockSetRawPreviewCache).toHaveBeenLastCalledWith(settings.rawPreviewCache);

      const snapshot = await getHandler('diagnostics:snapshot')({}) as any;

      expect(snapshot.performance.previewQueue.preview.slots).toBe(settings.previewConcurrency);
      expect(snapshot.performance.faceQueue.slots).toBe(settings.faceConcurrency);
    });

    it('returns defaults on JSON parse error', async () => {
      mockReadFile.mockResolvedValue('not-json' as any);
      const handler = getHandler('settings:get');

      // JSON.parse will throw, caught by loadSettings
      const settings = await handler({}) as any;
      expect(settings.skipDuplicates).toBe(true);
    });

    it('rejects an invalid license key', async () => {
      const generate = getHandler('license:activate');
      const result = await generate({}, 'not-a-real-key') as any;
      expect(result.valid).toBe(false);
    });

    it('persists hosted license status metadata on activation', async () => {
      mockReadFile
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(JSON.stringify({
          licenseKey: 'valid-key',
          licenseActivationCode: 'PIC-TEST-1234-ABCD',
          licenseStatus: {
            valid: true,
            key: 'valid-key',
            activationCode: 'PIC-TEST-1234-ABCD',
            activatedAt: '2026-04-27',
            expiresAt: '2026-05-27',
            deviceSlotsUsed: 1,
            deviceSlotsTotal: 2,
            currentDeviceRegistered: true,
            message: 'License active until 27-05-2026.',
            entitlement: {
              product: 'photo-importer',
              name: 'Test',
              issuedAt: '2026-04-24',
              activatedAt: '2026-04-27',
              activationExpiresAt: '2026-05-27',
              tier: 'Full access',
              maxDevices: 2,
            },
          },
        }) as any);

      const activate = getHandler('license:activate');
      const result = await activate({}, 'valid-key') as any;

      expect(mockWriteFile).toHaveBeenCalled();
      const savedJson = String(mockWriteFile.mock.calls.at(-1)?.[1] ?? '');
      const saved = JSON.parse(savedJson);
      expect(saved.licenseStatus).toEqual(expect.objectContaining({
        valid: true,
        key: 'valid-key',
        activationCode: 'PIC-TEST-1234-ABCD',
        activatedAt: '2026-04-27',
        expiresAt: '2026-05-27',
        deviceSlotsUsed: 1,
        deviceSlotsTotal: 2,
      }));
    });
  });

  describe('Diagnostics', () => {
    it('includes live preview and face queue settings in the diagnostics snapshot', async () => {
      mockReadFile.mockResolvedValue(JSON.stringify({ perfTier: 'high', previewConcurrency: 6, faceConcurrency: 4 }) as any);
      const handler = getHandler('diagnostics:snapshot');

      const snapshot = await handler({}) as any;

      expect(snapshot.performance.previewQueue.preview.slots).toBe(6);
      expect(snapshot.performance.previewQueue.detail.slots).toBe(1);
      expect(snapshot.performance.previewQueue.preview.active).toBe(0);
      expect(snapshot.performance.previewQueue.preview.queued).toBe(0);
      expect(snapshot.performance.faceQueue.slots).toBe(4);
      expect(snapshot.performance.rawPreviewCache).toEqual(expect.objectContaining({
        enabled: true,
        quality: 70,
        hits: 0,
        misses: 0,
      }));
    });
  });

  describe('Sessions', () => {
    const makeSession = (): AppSession => {
      const file: MediaFile = {
        path: '/photos/IMG_0001.JPG',
        name: 'IMG_0001.JPG',
        size: 1234,
        type: 'photo',
        extension: '.jpg',
        thumbnail: 'data:image/jpeg;base64,large-preview-payload',
      };
      return {
        id: 'session-1',
        updatedAt: '2026-05-06T00:00:00.000Z',
        sourcePath: '/photos',
        destRoot: '/dest',
        files: [file],
        selectedPaths: [file.path],
        queuedPaths: [],
        filter: 'all',
        focusedPath: file.path,
        stats: { totalFiles: 1, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
      };
    };

    const authorizeSession = async (session: AppSession): Promise<void> => {
      mockReadFile.mockImplementation(async (filePath) => {
        if (String(filePath).includes('latest.json')) return JSON.stringify(session);
        throw new Error('ENOENT');
      });
      await getHandler('session:latest')({});
      await getHandler('session:register-files')({}, session.files);
      mockWriteFile.mockClear();
    };

    const installPagedSession = (
      session: AppSession,
      beforeSessionRead?: () => Promise<void>,
    ): AppSession => {
      const compact = { ...session, files: session.files.map(({ thumbnail: _thumbnail, ...file }) => file) };
      const summary = {
        id: session.id,
        updatedAt: session.updatedAt,
        sourcePath: session.sourcePath,
        destRoot: session.destRoot,
        filter: session.filter,
        focusedPath: session.focusedPath,
        importLedgerId: session.importLedgerId,
        stats: session.stats,
      };
      const checkpoint = {
        id: session.id,
        updatedAt: session.updatedAt,
        totalFiles: session.files.length,
        generation: 7,
        summary,
      };
      const raw = JSON.stringify(compact);
      mockReadFile.mockImplementation(async (filePath) => {
        const target = String(filePath);
        if (target.includes('latest.checkpoint.json')) return JSON.stringify(checkpoint);
        if (target.includes(`${session.id}.json`)) {
          await beforeSessionRead?.();
          return raw;
        }
        if (target.includes('latest.json')) return raw;
        throw new Error('ENOENT');
      });
      mockOpen.mockResolvedValue({
        read: vi.fn(async (buffer: Buffer, offset: number, length: number) => {
          const content = Buffer.from(raw);
          const bytesRead = Math.min(length, content.length);
          content.copy(buffer, offset, 0, bytesRead);
          return { bytesRead, buffer };
        }),
        close: vi.fn().mockResolvedValue(undefined),
      } as any);
      return compact as AppSession;
    };

    it('persists review sessions without thumbnail payloads', async () => {
      const session = makeSession();
      await authorizeSession(session);
      const handler = getHandler('session:save');
      const result = await handler({}, session) as AppSession;

      expect(result.files[0].thumbnail).toBeUndefined();
      const sessionWrites = mockWriteFile.mock.calls.filter(([filePath]) => String(filePath).includes('sessions'));
      expect(sessionWrites.length).toBeGreaterThanOrEqual(2);
      for (const [, content] of sessionWrites) {
        expect(String(content)).not.toContain('large-preview-payload');
        const parsed = JSON.parse(String(content));
        if (Array.isArray(parsed.files)) expect(parsed.files[0].thumbnail).toBeUndefined();
      }
    });

    it('compacts old latest sessions before returning them to the renderer', async () => {
      const session = makeSession();
      mockReadFile.mockImplementation(async (filePath) => {
        if (String(filePath).includes('latest.json')) return JSON.stringify(session);
        throw new Error('ENOENT');
      });
      const handler = getHandler('session:latest');

      const result = await handler({}) as AppSession;

      expect(result.files[0].thumbnail).toBeUndefined();
      const sessionWrites = mockWriteFile.mock.calls.filter(([filePath]) => String(filePath).includes('sessions'));
      expect(sessionWrites.length).toBeGreaterThanOrEqual(2);
      for (const [, content] of sessionWrites) {
        expect(String(content)).not.toContain('large-preview-payload');
      }
    });

    it('returns a summary first, then restores and authorizes main-owned pages without registration replay', async () => {
      const files: MediaFile[] = [
        { path: '/photos/page-a.jpg', name: 'page-a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/page-b.jpg', name: 'page-b.jpg', size: 2, type: 'photo', extension: '.jpg', pick: 'selected' },
      ];
      const session: AppSession = {
        ...makeSession(),
        id: 'paged-restore-session',
        files,
        selectedPaths: [files[1].path],
        queuedPaths: [files[0].path],
        focusedPath: files[1].path,
        stats: { totalFiles: 2, picked: 1, rejected: 0, queued: 1, reviewed: 1 },
      };
      const compact = installPagedSession(session);
      const sender = makeIpcSender(101);

      const startup = await getHandler('session:latest-summary')({}) as Record<string, unknown>;
      expect(startup).toEqual(expect.objectContaining({ id: session.id, stats: expect.objectContaining({ totalFiles: 2 }) }));
      expect(startup).not.toHaveProperty('files');

      const restore = getHandler('session:restore-page');
      const first = await restore(ipcEvent(sender), { sessionId: session.id, generation: 'page-generation', offset: 0, limit: 1 }) as any;
      const second = await restore(ipcEvent(sender), { sessionId: session.id, generation: 'page-generation', offset: 1, limit: 1 }) as any;
      expect(first).toEqual(expect.objectContaining({
        offset: 0, complete: false, files: [expect.objectContaining({ path: files[0].path })],
      }));
      expect(second).toEqual(expect.objectContaining({
        offset: 1, complete: true, files: [expect.objectContaining({ path: files[1].path })],
      }));

      mockWriteFile.mockClear();
      await expect(getHandler('session:save')({}, compact)).resolves.toEqual(expect.objectContaining({ id: session.id }));
      expect(mockWriteFile).toHaveBeenCalled();
    });

    it('rejects cross-sender continuation and replacement until the owner aborts', async () => {
      const files: MediaFile[] = [
        { path: '/photos/owned-a.jpg', name: 'owned-a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/owned-b.jpg', name: 'owned-b.jpg', size: 2, type: 'photo', extension: '.jpg' },
      ];
      const session: AppSession = {
        ...makeSession(),
        id: 'sender-owned-restore',
        files,
        selectedPaths: [],
        queuedPaths: [],
        focusedPath: files[0].path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
      };
      installPagedSession(session);
      await getHandler('session:latest-summary')({});
      const restore = getHandler('session:restore-page');
      const abort = getHandler('session:restore-abort');
      const owner = makeIpcSender(201);
      const intruder = makeIpcSender(202);

      await expect(restore(ipcEvent(owner), {
        sessionId: session.id, generation: 'owner-generation', offset: 0, limit: 1,
      })).resolves.toEqual(expect.objectContaining({ complete: false, offset: 0 }));
      await expect(restore(ipcEvent(intruder), {
        sessionId: session.id, generation: 'owner-generation', offset: 1, limit: 1,
      })).resolves.toEqual(expect.objectContaining({ ok: false, code: 'REGISTRATION_CONFLICT' }));
      await expect(restore(ipcEvent(intruder), {
        sessionId: session.id, generation: 'intruder-generation', offset: 0, limit: 1,
      })).resolves.toEqual(expect.objectContaining({
        ok: false, code: 'REGISTRATION_CONFLICT', message: 'Session restore is owned by another renderer.',
      }));
      await expect(abort(ipcEvent(intruder), {
        sessionId: session.id, generation: 'owner-generation',
      })).resolves.toEqual(expect.objectContaining({ ok: false, code: 'REGISTRATION_CONFLICT' }));
      await expect(abort(ipcEvent(owner), {
        sessionId: session.id, generation: 'owner-generation',
      })).resolves.toEqual({ generation: 'owner-generation', aborted: true });

      await expect(restore(ipcEvent(intruder), {
        sessionId: session.id, generation: 'intruder-generation', offset: 0, limit: 1,
      })).resolves.toEqual(expect.objectContaining({ complete: false, offset: 0 }));
      await expect(abort(ipcEvent(intruder), {
        sessionId: session.id, generation: 'intruder-generation',
      })).resolves.toEqual({ generation: 'intruder-generation', aborted: true });
    });

    it('releases an abandoned restore after its bounded lease expires', async () => {
      const files: MediaFile[] = [
        { path: '/photos/lease-a.jpg', name: 'lease-a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/lease-b.jpg', name: 'lease-b.jpg', size: 2, type: 'photo', extension: '.jpg' },
      ];
      const session: AppSession = {
        ...makeSession(),
        id: 'leased-restore',
        files,
        selectedPaths: [],
        queuedPaths: [],
        focusedPath: files[0].path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
      };
      installPagedSession(session);
      await getHandler('session:latest-summary')({});
      const restore = getHandler('session:restore-page');
      const abort = getHandler('session:restore-abort');
      const firstSender = makeIpcSender(301);
      const replacement = makeIpcSender(302);
      const initialNow = Date.now();
      const now = vi.spyOn(Date, 'now').mockReturnValue(initialNow);
      try {
        await restore(ipcEvent(firstSender), {
          sessionId: session.id, generation: 'expired-generation', offset: 0, limit: 1,
        });
        now.mockReturnValue(initialNow + SESSION_RESTORE_LEASE_MS + 1);
        await expect(restore(ipcEvent(replacement), {
          sessionId: session.id, generation: 'replacement-generation', offset: 0, limit: 1,
        })).resolves.toEqual(expect.objectContaining({ complete: false, offset: 0 }));
        await expect(abort(ipcEvent(replacement), {
          sessionId: session.id, generation: 'replacement-generation',
        })).resolves.toEqual({ generation: 'replacement-generation', aborted: true });
      } finally {
        now.mockRestore();
      }
    });

    it('suspends idle expiry during slow storage I/O and rejects duplicate concurrent pages', async () => {
      const files: MediaFile[] = [
        { path: '/photos/slow-a.jpg', name: 'slow-a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/slow-b.jpg', name: 'slow-b.jpg', size: 2, type: 'photo', extension: '.jpg' },
      ];
      const session: AppSession = {
        ...makeSession(),
        id: 'slow-json-restore',
        files,
        selectedPaths: [],
        queuedPaths: [],
        focusedPath: files[0].path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
      };
      let releaseRead: () => void = () => undefined;
      let markReadStarted: () => void = () => undefined;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
      installPagedSession(session, async () => {
        markReadStarted();
        await readGate;
      });
      await getHandler('session:latest-summary')({});
      const restore = getHandler('session:restore-page');
      const abort = getHandler('session:restore-abort');
      const owner = makeIpcSender(351);
      const intruder = makeIpcSender(352);
      const request = {
        sessionId: session.id, generation: 'slow-generation', offset: 0, limit: 1,
      };
      const initialNow = Date.now();
      const now = vi.spyOn(Date, 'now').mockReturnValue(initialNow);
      const firstPage = restore(ipcEvent(owner), request);
      await readStarted;
      try {
        now.mockReturnValue(initialNow + SESSION_RESTORE_LEASE_MS + 1);
        await expect(restore(ipcEvent(owner), request)).resolves.toEqual(expect.objectContaining({
          ok: false, code: 'REGISTRATION_CONFLICT',
        }));
        await expect(restore(ipcEvent(intruder), {
          ...request, generation: 'foreign-replacement',
        })).resolves.toEqual(expect.objectContaining({
          ok: false, code: 'REGISTRATION_CONFLICT', message: 'Session restore is owned by another renderer.',
        }));
        releaseRead();
        await expect(firstPage).resolves.toEqual(expect.objectContaining({ complete: false, offset: 0 }));
        await expect(abort(ipcEvent(owner), {
          sessionId: session.id, generation: 'slow-generation',
        })).resolves.toEqual({ generation: 'slow-generation', aborted: true });
      } finally {
        releaseRead();
        await firstPage.catch(() => undefined);
        owner.destroyForTest();
        now.mockRestore();
      }
    });

    it('releases an incomplete restore when its owning renderer is destroyed', async () => {
      const files: MediaFile[] = [
        { path: '/photos/gone-a.jpg', name: 'gone-a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/gone-b.jpg', name: 'gone-b.jpg', size: 2, type: 'photo', extension: '.jpg' },
      ];
      const session: AppSession = {
        ...makeSession(),
        id: 'destroyed-owner-restore',
        files,
        selectedPaths: [],
        queuedPaths: [],
        focusedPath: files[0].path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
      };
      installPagedSession(session);
      await getHandler('session:latest-summary')({});
      const restore = getHandler('session:restore-page');
      const abort = getHandler('session:restore-abort');
      const owner = makeIpcSender(401);
      const replacement = makeIpcSender(402);

      await restore(ipcEvent(owner), {
        sessionId: session.id, generation: 'destroyed-generation', offset: 0, limit: 1,
      });
      owner.destroyForTest();
      await expect(restore(ipcEvent(replacement), {
        sessionId: session.id, generation: 'after-destroy-generation', offset: 0, limit: 1,
      })).resolves.toEqual(expect.objectContaining({ complete: false, offset: 0 }));
      await expect(abort(ipcEvent(replacement), {
        sessionId: session.id, generation: 'after-destroy-generation',
      })).resolves.toEqual({ generation: 'after-destroy-generation', aborted: true });
    });

    it('registers restored files through ordered generation chunks', async () => {
      const files: MediaFile[] = [
        { path: '/photos/a.jpg', name: 'a.jpg', size: 1, type: 'photo', extension: '.jpg' },
        { path: '/photos/b.jpg', name: 'b.jpg', size: 2, type: 'photo', extension: '.jpg' },
      ];
      const session = { ...makeSession(), id: 'restore-session-1', files, selectedPaths: [], focusedPath: files[0].path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 } };
      mockReadFile.mockImplementation(async (filePath) => {
        if (String(filePath).includes('latest.json')) return JSON.stringify(session);
        throw new Error('ENOENT');
      });
      await getHandler('session:latest')({});
      const handler = getHandler('session:register-files');

      await expect(handler({}, { action: 'begin', generation: 'restore-1', totalFiles: 2, restoreSessionId: session.id }))
        .resolves.toEqual({ generation: 'restore-1', registered: 0, complete: false });
      await expect(handler({}, { action: 'append', generation: 'restore-1', offset: 0, files: [files[0]] }))
        .resolves.toEqual({ generation: 'restore-1', registered: 1, complete: false });
      await expect(handler({}, { action: 'append', generation: 'restore-1', offset: 1, files: [files[1]] }))
        .resolves.toEqual({ generation: 'restore-1', registered: 2, complete: false });
      await expect(handler({}, { action: 'finalize', generation: 'restore-1' }))
        .resolves.toEqual({ generation: 'restore-1', registered: 2, complete: true });
    });

    it('does not activate incomplete, out-of-order, or duplicate registration chunks', async () => {
      const file: MediaFile = {
        path: '/photos/a.jpg', name: 'a.jpg', size: 1, type: 'photo', extension: '.jpg',
      };
      const second = { ...file, path: '/photos/b.jpg', name: 'b.jpg' };
      const session = { ...makeSession(), id: 'restore-session-2', files: [file, second], selectedPaths: [], focusedPath: file.path,
        stats: { totalFiles: 2, picked: 0, rejected: 0, queued: 0, reviewed: 0 } };
      mockReadFile.mockImplementation(async (filePath) => {
        if (String(filePath).includes('latest.json')) return JSON.stringify(session);
        throw new Error('ENOENT');
      });
      await getHandler('session:latest')({});
      const handler = getHandler('session:register-files');
      await handler({}, { action: 'begin', generation: 'restore-2', totalFiles: 2, restoreSessionId: session.id });
      await expect(handler({}, { action: 'append', generation: 'restore-2', offset: 1, files: [file] }))
        .resolves.toEqual(expect.objectContaining({ ok: false, code: 'REGISTRATION_CONFLICT' }));
      await handler({}, { action: 'append', generation: 'restore-2', offset: 0, files: [file] });
      await expect(handler({}, { action: 'append', generation: 'restore-2', offset: 1, files: [file] }))
        .resolves.toEqual(expect.objectContaining({ ok: false, code: 'REGISTRATION_CONFLICT' }));
      await expect(handler({}, { action: 'finalize', generation: 'restore-2' }))
        .resolves.toEqual(expect.objectContaining({ ok: false, code: 'REGISTRATION_INCOMPLETE' }));
    });

    it('waits for the renderer final-save acknowledgement on normal close', async () => {
      const send = vi.fn();
      const win = {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send },
      } as any;
      const flush = requestRendererSessionFlush(win, 1_000);
      expect(send).toHaveBeenCalledWith('session:flush-request', expect.stringMatching(/^flush-/));
      const token = String(send.mock.calls[0][1]);
      await getHandler('session:flush-ack')({}, token, true);
      await expect(flush).resolves.toEqual({ acknowledged: true, success: true, message: undefined });
    });

    it('cannot bootstrap arbitrary local paths through save, latest, and registration', async () => {
      const legitimate = makeSession();
      await authorizeSession(legitimate);
      const secretPath = 'C:\\Users\\victim\\Pictures\\private.jpg';
      const crafted: AppSession = {
        ...legitimate,
        id: 'crafted-session',
        files: [{
          path: secretPath,
          name: 'private.jpg',
          size: 999,
          type: 'photo',
          extension: '.jpg',
        }],
        selectedPaths: [],
        queuedPaths: [],
        focusedPath: secretPath,
      };

      await expect(getHandler('session:save')({}, crafted)).resolves.toEqual({
        ok: false,
        code: 'REGISTRATION_CONFLICT',
        message: 'Session contains media outside the active main-owned source set.',
      });
      expect(mockWriteFile).not.toHaveBeenCalled();
      await expect(getHandler('session:register-files')({}, crafted.files)).resolves.toEqual(
        expect.objectContaining({ ok: false, code: 'REGISTRATION_CONFLICT' }),
      );
    });

    it('keeps stale session and catalog payloads from resurrecting face data after a privacy purge', async () => {
      const embedding = '0000803f'.repeat(4);
      const faceFile: MediaFile = {
        path: '/photos/privacy.jpg',
        name: 'privacy.jpg',
        size: 321,
        type: 'photo',
        extension: '.jpg',
        faceCount: 1,
        faceBoxes: [{ x: 0.2, y: 0.2, width: 0.2, height: 0.2, score: 0.9 }],
        faceEmbedding: embedding,
        faceEmbeddings: [embedding],
        faceEmbeddingBoxes: [{ x: 0.2, y: 0.2, width: 0.2, height: 0.2, score: 0.9 }],
        reviewScore: 88,
      };
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch([faceFile]);
        return 1;
      });
      await getHandler('scan:start')({}, '/photos');

      const staleSession: AppSession = {
        id: 'privacy-session',
        updatedAt: '2026-08-13T00:00:00.000Z',
        sourcePath: '/photos',
        destRoot: '/dest',
        files: [faceFile],
        selectedPaths: [],
        queuedPaths: [],
        filter: 'all',
        focusedPath: faceFile.path,
        stats: { totalFiles: 1, picked: 0, rejected: 0, queued: 0, reviewed: 1 },
      };

      await expect(getHandler('face-cache:clear')({})).resolves.toEqual(expect.objectContaining({ success: true }));
      mockWriteFile.mockClear();

      const saved = await getHandler('session:save')({}, staleSession) as AppSession;
      expect(saved.files[0]).not.toHaveProperty('faceEmbedding');
      expect(saved.files[0]).not.toHaveProperty('faceEmbeddings');
      expect(saved.files[0]).not.toHaveProperty('faceBoxes');
      expect(saved.files[0]).not.toHaveProperty('reviewScore');
      expect(saved.stats.reviewed).toBe(0);
      const sessionWrites = mockWriteFile.mock.calls
        .filter(([filePath]) => String(filePath).includes('sessions'))
        .map(([, content]) => String(content));
      expect(sessionWrites.length).toBeGreaterThan(0);
      for (const content of sessionWrites) {
        expect(content).not.toContain(embedding);
        expect(content).not.toContain('"faceBoxes"');
      }

      const catalogWrite = getHandler('catalog:upsert-face-metadata');
      await expect(catalogWrite({}, [faceFile], '/photos')).resolves.toEqual({
        upserted: 0,
        faceFiles: 0,
        embeddings: 0,
      });

      // A malformed/unregistered analysis request cannot reopen persistence.
      await expect(getHandler('face:analyze')({}, '/photos/not-registered.jpg'))
        .resolves.toEqual(expect.objectContaining({ ok: false, code: 'VALIDATION_ERROR' }));
      await expect(catalogWrite({}, [faceFile], '/photos')).resolves.toEqual({
        upserted: 0,
        faceFiles: 0,
        embeddings: 0,
      });

      // Starting a fresh scan is an explicit recreation boundary.
      await getHandler('scan:start')({}, '/photos');
      await expect(catalogWrite({}, [faceFile], '/photos')).resolves.toEqual(expect.objectContaining({
        upserted: 1,
        faceFiles: 1,
        embeddings: 1,
      }));
    });

    it('keeps persistence blocked when one of the durable purge stores fails', async () => {
      const embedding = '0000803f'.repeat(4);
      const faceFile: MediaFile = {
        path: '/photos/partial-purge.jpg',
        name: 'partial-purge.jpg',
        size: 222,
        type: 'photo',
        extension: '.jpg',
        faceEmbedding: embedding,
        faceEmbeddings: [embedding],
      };
      mockScanFiles.mockImplementation(async (_sourcePath, onBatch: (batch: MediaFile[]) => void) => {
        onBatch([faceFile]);
        return 1;
      });
      await getHandler('scan:start')({}, '/photos');
      mockReaddir.mockRejectedValue(new Error('session directory unavailable'));

      await expect(getHandler('face-cache:clear')({})).resolves.toEqual(expect.objectContaining({
        success: false,
        error: expect.stringContaining('session directory unavailable'),
      }));
      await expect(getHandler('catalog:upsert-face-metadata')({}, [faceFile], '/photos')).resolves.toEqual({
        upserted: 0,
        faceFiles: 0,
        embeddings: 0,
      });

      mockReaddir.mockReset();
      mockReaddir.mockResolvedValue([] as any);
      await getHandler('scan:start')({}, '/photos');
    });
  });

  describe('Payload validation', () => {
    it('rejects duplicate session paths and inconsistent session statistics', async () => {
      const handler = getHandler('session:save');
      const file: MediaFile = {
        path: '/photos/a.jpg', name: 'a.jpg', size: 1, type: 'photo', extension: '.jpg',
      };
      const base: AppSession = {
        id: 'session-valid',
        updatedAt: '2026-05-06T00:00:00.000Z',
        sourcePath: '/photos',
        destRoot: '/dest',
        files: [file, { ...file }],
        selectedPaths: [],
        queuedPaths: [],
        filter: 'all',
        stats: { totalFiles: 2, picked: 2, rejected: 1, queued: 0, reviewed: 2 },
      };
      await expect(handler({}, base)).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid session payload.',
      });
    });

    it('rejects malformed delta descriptors instead of treating them as full checkpoints', async () => {
      const handler = getHandler('session:save');
      const file: MediaFile = {
        path: '/photos/a.jpg', name: 'a.jpg', size: 1, type: 'photo', extension: '.jpg',
      };
      const malformed = {
        id: 'session-valid',
        updatedAt: '2026-05-06T00:00:00.000Z',
        sourcePath: '/photos',
        destRoot: '/dest',
        files: [file],
        selectedPaths: [],
        queuedPaths: [],
        filter: 'all',
        stats: { totalFiles: 0, picked: 0, rejected: 0, queued: 0, reviewed: 0 },
        __keptraSessionDelta: {
          version: 1,
          mode: 'delta',
          totalFileCount: 0,
          fileIndexes: [],
          removedPaths: [file.path],
          selectedPathsChanged: false,
          queuedPathsChanged: false,
        },
      };
      await expect(handler({}, malformed)).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid session payload.',
      });
    });

    it('rejects malformed import config', async () => {
      const handler = getHandler('import:start');
      const result = await handler({}, { sourcePath: 42 }) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid import config payload.',
      });
    });

    it('rejects malformed performance settings patches before saving', async () => {
      const handler = getHandler('settings:set');

      await expect(handler({}, { previewConcurrency: 'bad' })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings patch payload.',
      });
      await expect(handler({}, { faceConcurrency: 'bad' })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings patch payload.',
      });
      await expect(handler({}, { rawPreviewQuality: Number.NaN })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings patch payload.',
      });
      expect(mockWriteFile).not.toHaveBeenCalled();
    });

    it('rejects malformed FTP config', async () => {
      const handler = getHandler('ftp:probe');
      const result = await handler({}, { host: '', port: '21' }) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid FTP config payload.',
      });
    });

    it('rejects malformed open-external URL', async () => {
      const handler = getHandler('shell:open-external');
      const result = await handler({}, 'javascript:alert(1)') as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid URL payload.',
      });
      expect(mockOpenExternal).not.toHaveBeenCalled();
    });

    it('blocks opening executable paths through shell.openPath', async () => {
      const handler = getHandler('dialog:open-path');
      const result = await handler({}, 'C:\\Windows\\System32\\calc.exe') as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid path payload.',
      });
      expect(mockOpenPath).not.toHaveBeenCalled();
    });

    it('surfaces shell.openPath failures and selects failed files in the folder', async () => {
      mockOpenPath.mockResolvedValue('No application is associated with the specified file.');
      mockStat.mockResolvedValue({ isFile: () => true } as any);
      const handler = getHandler('dialog:open-path');
      const photoPath = path.resolve('test-fixtures/photo.jpg');

      const result = await handler({}, photoPath) as any;

      expect(mockOpenPath).toHaveBeenCalledWith(photoPath);
      expect(mockShowItemInFolder).toHaveBeenCalledWith(photoPath);
      expect(result).toEqual({
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Could not open path: No application is associated with the specified file.',
      });
    });

    it('rejects invalid face analysis paths', async () => {
      const handler = getHandler('face:analyze');
      const result = await handler({}, ['C:\\Users\\test\\photo.jpg', 'C:\\Windows\\System32\\calc.exe']) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
    });

    it('rejects unknown face analysis profiles', async () => {
      const handler = getHandler('face:analyze');
      const result = await handler({}, 'C:\\Users\\test\\photo.jpg', { profile: 'turbo' }) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
    });

    it('rejects a non-boolean sports analysis hint', async () => {
      const handler = getHandler('face:analyze');
      await expect(handler({}, 'C:\\Users\\test\\photo.jpg', {
        profile: 'subjects',
        sportsMode: 'yes',
      })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
    });

    it('rejects invalid or ambiguous orientation hints', async () => {
      const handler = getHandler('face:analyze');
      await expect(handler({}, 'C:\\Users\\test\\photo.jpg', { profile: 'detect', orientation: 9 })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
      await expect(handler({}, ['C:\\Users\\test\\a.jpg', 'C:\\Users\\test\\b.jpg'], { orientation: 6 })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
      await expect(handler({}, ['C:\\Users\\test\\a.jpg', 'C:\\Users\\test\\b.jpg'], { orientations: [6] })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
    });

    it('rejects invalid or misaligned scan identity hints', async () => {
      const handler = getHandler('face:analyze');
      await expect(handler({}, 'C:\\Users\\test\\photo.jpg', {
        profile: 'detect',
        identity: { size: -1, mtimeMs: 1 },
      })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
      await expect(handler({}, ['C:\\Users\\test\\a.jpg', 'C:\\Users\\test\\b.jpg'], {
        identities: [{ size: 10, mtimeMs: 1 }],
      })).resolves.toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face analysis payload.',
      });
    });

    it('rejects invalid face concurrency values', async () => {
      const handler = getHandler('face:set-concurrency');
      const result = await handler({}, 1000) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid face concurrency payload.',
      });
    });

    it('rejects malformed settings patch', async () => {
      const handler = getHandler('settings:set');
      const result = await handler({}, { ftpConfig: { host: 'bad' } }) as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings patch payload.',
      });
    });
  });

  describe('Updates', () => {
    it('blocks non-allowlisted release URLs from renderer', async () => {
      const handler = getHandler('update:open-release');
      const result = await handler({}, 'http://evil.example.com/release') as any;
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Release URL failed allowlist trust checks.',
      });
      expect(mockOpenExternal).not.toHaveBeenCalled();
    });

    it('returns trust-check error when download URL is not allowlisted', async () => {
      mockCheckForUpdate.mockResolvedValue({
        status: 'available',
        currentVersion: '1.1.0',
        latestVersion: '1.2.0',
        downloadUrl: 'http://evil.example.com/update.exe',
      } as any);
      const checkNow = getHandler('update:check-now');
      const download = getHandler('update:download');
      await checkNow({});
      const result = await download({}) as any;
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/trust checks/i);
    });
  });
});
