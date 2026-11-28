import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  access: vi.fn(),
  list: vi.fn(),
  downloadTo: vi.fn(),
  close: vi.fn(),
  jobInstances: [] as Array<{ start: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; fail: ReturnType<typeof vi.fn> }>,
}));

vi.mock('electron', () => ({ app: { getPath: mocks.getPath } }));
vi.mock('basic-ftp', () => ({ FileType: { File: 1, Directory: 2 }, Client: vi.fn() }));
vi.mock('../exif-parser', () => ({
  parseExifDate: vi.fn(async () => ({})),
  clearThumbnailMemCache: vi.fn(),
}));
vi.mock('../job-controller', () => ({
  JobController: class MockJobController {
    start = vi.fn();
    cancel = vi.fn();
    fail = vi.fn();
    complete = vi.fn();
    progress = vi.fn();
    signal = new AbortController().signal;

    constructor() { mocks.jobInstances.push(this); }
  },
}));

import { Client, FileType } from 'basic-ftp';
import { getFtpStagingDir, mirrorFtp, probeFtp, readFtpMirrorSelection } from '../ftp-source';
import { scanFiles } from '../file-scanner';
import type { FtpConfig, MediaFile } from '../../../shared/types';

const config: FtpConfig = {
  host: 'camera.local', port: 21, user: 'user', password: 'pass', secure: false, remotePath: '/DCIM',
};
const firstTimestamp = new Date('2026-11-02T00:00:00Z');
const secondTimestamp = new Date('2026-11-03T00:00:00Z');
const photo = (name: string, modifiedAt?: Date) => ({ name, type: FileType.File, size: 4, modifiedAt });

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(os.tmpdir(), 'keptra-ftp-test-'));
  mocks.getPath.mockReturnValue(root);
  vi.mocked(Client).mockImplementation(function MockClient() {
    return { access: mocks.access, list: mocks.list, downloadTo: mocks.downloadTo, close: mocks.close } as unknown as Client;
  });
  mocks.access.mockResolvedValue(undefined);
  mocks.list.mockResolvedValue([photo('IMG_001.JPG', firstTimestamp)]);
  mocks.downloadTo.mockImplementation(async (target: string) => writeFile(target, 'abcd'));
  mocks.jobInstances.length = 0;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function scanMirror(stagingDir: string): Promise<string[]> {
  const files: MediaFile[] = [];
  await scanFiles(stagingDir, (batch) => files.push(...batch), vi.fn(), undefined, {
    generateThumbnails: false,
    mirroredFiles: await readFtpMirrorSelection(stagingDir),
  });
  return files.map(({ name }) => name);
}

describe('mirrorFtp', () => {
  it('publishes only fully received files and reports listing or transfer failures', async () => {
    mocks.downloadTo.mockImplementationOnce(async (target: string) => {
      await writeFile(target, 'ab');
      throw new Error('network dropped');
    });
    const onProgress = vi.fn();
    const staging = getFtpStagingDir(config);
    await expect(mirrorFtp(config, onProgress)).rejects.toThrow('FTP mirror failed for 1/1 file(s)');
    await expect(readdir(staging)).resolves.toEqual([]);
    await expect(scanMirror(staging)).rejects.toThrow('No completed FTP mirror');
    expect(onProgress).toHaveBeenCalledWith(1, 1, 'IMG_001.JPG');
    expect(mocks.close).toHaveBeenCalledOnce();

    await expect(mirrorFtp(config, onProgress)).resolves.toBe(staging);
    await expect(scanMirror(staging)).resolves.toEqual(['IMG_001.JPG']);
    await expect(readFile(path.join(staging, 'IMG_001.JPG'), 'utf8')).resolves.toBe('abcd');
  });

  it('does not replace the previous cache until a same-name transfer passed its size check', async () => {
    const staging = await mirrorFtp(config, vi.fn());
    mocks.list.mockResolvedValue([photo('IMG_001.JPG', secondTimestamp)]);
    mocks.downloadTo.mockImplementationOnce(async (target: string) => writeFile(target, 'abc'));
    await expect(mirrorFtp(config, vi.fn())).rejects.toThrow('Transfer size mismatch');
    await expect(readFile(path.join(staging, 'IMG_001.JPG'), 'utf8')).resolves.toBe('abcd');
    await expect(scanMirror(staging)).resolves.toEqual(['IMG_001.JPG']);
    expect(await readdir(staging)).toEqual(expect.arrayContaining(['IMG_001.JPG', '.keptra-ftp-snapshot.json']));
    expect((await readdir(staging)).filter(name => name.endsWith('.part'))).toEqual([]);
  });

  it('reuses matching timestamped files but refreshes changed and unversioned same-sized images', async () => {
    const staging = await mirrorFtp(config, vi.fn());
    await mirrorFtp(config, vi.fn());
    expect(mocks.downloadTo).toHaveBeenCalledTimes(1);

    mocks.list.mockResolvedValue([photo('IMG_001.JPG', secondTimestamp)]);
    mocks.downloadTo.mockImplementationOnce(async (target: string) => writeFile(target, 'efgh'));
    await mirrorFtp(config, vi.fn());
    await expect(readFile(path.join(staging, 'IMG_001.JPG'), 'utf8')).resolves.toBe('efgh');

    mocks.list.mockResolvedValue([photo('IMG_001.JPG')]);
    await mirrorFtp(config, vi.fn());
    await mirrorFtp(config, vi.fn());
    expect(mocks.downloadTo).toHaveBeenCalledTimes(4);
  });

  it('scans only the latest complete snapshot without deleting older staged copies', async () => {
    const staging = await mirrorFtp(config, vi.fn());
    mocks.list.mockResolvedValue([photo('IMG_002.JPG', secondTimestamp)]);
    await mirrorFtp(config, vi.fn());
    await expect(scanMirror(staging)).resolves.toEqual(['IMG_002.JPG']);
    await expect(readFile(path.join(staging, 'IMG_001.JPG'), 'utf8')).resolves.toBe('abcd');

    mocks.list.mockResolvedValue([]);
    await mirrorFtp(config, vi.fn());
    await expect(scanMirror(staging)).resolves.toEqual([]);
  });

  it('fails the scan instead of emitting a partial batch if a listed local file changed', async () => {
    const staging = await mirrorFtp(config, vi.fn());
    await utimes(path.join(staging, 'IMG_001.JPG'), secondTimestamp, secondTimestamp);
    const batch = vi.fn();
    await expect(scanFiles(staging, batch, vi.fn(), undefined, {
      generateThumbnails: false,
      mirroredFiles: await readFtpMirrorSelection(staging),
    })).rejects.toThrow('The local FTP mirror changed or has missing files');
    expect(batch).not.toHaveBeenCalled();
  });

  it('closes the FTP client on in-flight cancellation and leaves no scannable cancelled batch', async () => {
    const abort = new AbortController();
    mocks.downloadTo.mockImplementationOnce(async (target: string) => {
      await writeFile(target, 'abcd');
      abort.abort();
    });
    const staging = getFtpStagingDir(config);
    const progress = vi.fn();
    await expect(mirrorFtp(config, progress, abort.signal)).rejects.toThrow('FTP mirror cancelled');
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalled();
    await expect(readdir(staging)).resolves.toEqual([]);
    await expect(scanMirror(staging)).rejects.toThrow('No completed FTP mirror');
  });

  it('fails on an unavailable subfolder before downloading any file', async () => {
    mocks.list.mockResolvedValueOnce([photo('IMG_001.JPG', firstTimestamp), { name: '102MEDIA', type: FileType.Directory }]);
    mocks.list.mockRejectedValueOnce(new Error('directory unavailable'));
    await expect(mirrorFtp(config, vi.fn())).rejects.toThrow('Could not list FTP folder /DCIM/102MEDIA');
    expect(mocks.downloadTo).not.toHaveBeenCalled();
  });

  it('uses distinct paths for similarly named remote roots and ignores password rotation', () => {
    expect(getFtpStagingDir({ ...config, remotePath: '/A/B' })).not.toBe(getFtpStagingDir({ ...config, remotePath: '/A-B' }));
    expect(getFtpStagingDir(config)).toBe(getFtpStagingDir({ ...config, password: 'rotated' }));
  });
});

describe('probeFtp', () => {
  it('reports a failed listing as an error, not empty success', async () => {
    mocks.list.mockRejectedValueOnce(new Error('folder unavailable'));
    await expect(probeFtp(config)).resolves.toEqual({ ok: false, error: 'Could not list FTP folder /DCIM: folder unavailable' });
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('does not fail the newer probe job when an older probe errors later', async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    mocks.access
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveSecond = resolve; }));
    const first = probeFtp(config);
    const second = probeFtp(config);
    expect(mocks.jobInstances[0].cancel).toHaveBeenCalledOnce();
    resolveSecond();
    await expect(second).resolves.toMatchObject({ ok: true, fileCount: 1, totalBytes: 4 });
    rejectFirst(new Error('old connection failed'));
    await expect(first).resolves.toMatchObject({ ok: false, error: 'old connection failed' });
    expect(mocks.jobInstances[0].fail).toHaveBeenCalledWith('old connection failed');
    expect(mocks.jobInstances[1].fail).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });
});
