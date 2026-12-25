import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('node:util', () => ({
  promisify: (fn: unknown) => fn,
}));

vi.mock('node:fs', () => ({
  watch: vi.fn(() => ({ close: vi.fn() })),
  existsSync: vi.fn(() => true),
}));

vi.mock('node:fs/promises', () => ({
  readdir: vi.fn(),
  stat: vi.fn(),
}));

import { readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { listVolumes, parseDiskutilVolumeInfo, startWatching, stopWatching } from '../volume-watcher';

const mockReaddir = vi.mocked(readdir);
const mockExistsSync = vi.mocked(existsSync);
const mockExecFile = vi.mocked(execFile);

// These assertions exercise the macOS /Volumes + diskutil code path; on
// Windows/Linux CI runners, listVolumes() takes a different branch that
// doesn't touch any of the mocked primitives. Skip rather than invent a
// brittle process.platform override.
const runOnMac = process.platform === 'darwin' ? describe : describe.skip;

describe('parseDiskutilVolumeInfo', () => {
  it('parses macOS plist booleans regardless of whitespace', () => {
    const info = parseDiskutilVolumeInfo(`
      <plist>
        <dict>
          <key>Internal</key>
          <false/>
          <key>RemovableMedia</key><true />
          <key>Network</key>
          <false/>
          <key>TotalSize</key><integer>64000000000</integer>
          <key>APFSContainerFree</key>
          <integer>32000000000</integer>
        </dict>
      </plist>
    `);

    expect(info).toEqual({
      isRemovable: true,
      isExternal: true,
      isNetwork: false,
      totalSize: 64000000000,
      freeSpace: 32000000000,
    });
  });

  it('treats network volumes as network and internal disks as non-external', () => {
    const info = parseDiskutilVolumeInfo(`
      <key>Internal</key><true/>
      <key>Network</key><true/>
      <key>FreeSpace</key><integer>100</integer>
    `);

    expect(info.isExternal).toBe(false);
    expect(info.isNetwork).toBe(true);
    expect(info.freeSpace).toBe(100);
  });
});

runOnMac('listVolumes (macOS)', () => {
  beforeEach(() => {
    mockExistsSync.mockReturnValue(true);
    // Default detectDcim to a directory that has no DCIM entry. Tests
    // that care about readdir output override this.
    mockReaddir.mockResolvedValue(['not-dcim'] as never);
  });

  it('returns empty array when /Volumes does not exist', async () => {
    mockExistsSync.mockReturnValue(false);
    const result = await listVolumes();
    expect(result).toEqual([]);
  });

  it('filters out system volumes (Macintosh HD)', async () => {
    mockReaddir.mockResolvedValue(['Macintosh HD', 'Macintosh HD - Data', 'SD Card'] as any);
    mockExecFile.mockResolvedValue({
      stdout: '<key>Internal</key>\n\t<false/>\n<key>Removable</key>\n\t<true/>\n<key>Network</key>\n\t<false/>',
      stderr: '',
    } as any);

    const result = await listVolumes();
    // Only SD Card should be checked
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('includes external removable volumes', async () => {
    mockReaddir.mockResolvedValue(['EOS_DIGITAL'] as any);
    mockExecFile.mockResolvedValue({
      stdout: '<key>Internal</key>\n\t<false/>\n<key>Removable</key>\n\t<true/>\n<key>Network</key>\n\t<false/>\n<key>TotalSize</key>\n<integer>32000000000</integer>\n<key>FreeSpace</key>\n<integer>16000000000</integer>',
      stderr: '',
    } as any);

    const result = await listVolumes();
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('EOS_DIGITAL');
    expect(result[0].isExternal).toBe(true);
  });

  it('excludes network volumes', async () => {
    mockReaddir.mockResolvedValue(['NAS_Share'] as any);
    mockExecFile.mockResolvedValue({
      stdout: '<key>Internal</key>\n\t<false/>\n<key>Network</key>\n\t<true/>',
      stderr: '',
    } as any);

    const result = await listVolumes();
    expect(result).toHaveLength(0);
  });

  it('parses diskutil output for size info', async () => {
    mockReaddir.mockResolvedValue(['SD'] as any);
    mockExecFile.mockResolvedValue({
      stdout: '<key>Internal</key>\n\t<false/>\n<key>RemovableMedia</key>\n\t<true/>\n<key>Network</key>\n\t<false/>\n<key>TotalSize</key>\n<integer>64000000000</integer>\n<key>APFSContainerFree</key>\n<integer>32000000000</integer>',
      stderr: '',
    } as any);

    const result = await listVolumes();
    expect(result[0].totalSize).toBe(64000000000);
    expect(result[0].freeSpace).toBe(32000000000);
  });

  it('handles diskutil failure gracefully', async () => {
    mockReaddir.mockResolvedValue(['BadDrive'] as any);
    mockExecFile.mockRejectedValue(new Error('diskutil failed'));

    const result = await listVolumes();
    expect(result).toHaveLength(0);
  });
});

describe('Windows drive polling', () => {
  const mounted = new Map<string, number>();
  const card = { DeviceID: 'E:', VolumeName: 'EOS_DIGITAL', Size: 64e9, FreeSpace: 1e9, DriveType: 2 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mounted.clear();
    mockExecFile.mockReset();
    vi.mocked(stat).mockImplementation(async (target) => {
      const dev = mounted.get(String(target)[0]);
      if (dev === undefined) throw new Error('not ready');
      return { dev } as any;
    });
    mockReaddir.mockResolvedValue(['DCIM'] as any);
    mockExecFile.mockImplementation((async () => ({
      stdout: JSON.stringify([
        { DeviceID: 'Z:', DriveType: 4 },
        ...(mounted.has('E') ? [card] : []),
      ]),
      stderr: '',
    })) as any);
  });

  afterEach(() => {
    stopWatching();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts PowerShell only when a drive changes, and never probes network letters', async () => {
    const onChange = vi.fn();
    startWatching(onChange);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(stat).mock.calls.some(([target]) => String(target).startsWith('Z'))).toBe(false);

    mounted.set('E', 1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ path: 'E:\\', hasDcim: true })]);
    const afterInsert = mockExecFile.mock.calls.length;

    mounted.set('E', 2); // another card in the same reader
    await vi.advanceTimersByTimeAsync(2_500);
    expect(mockExecFile.mock.calls.length).toBe(afterInsert + 1);
  });

  it('keeps the last known drives when a listing fails', async () => {
    mounted.set('E', 1);
    const onChange = vi.fn();
    startWatching(onChange);
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledTimes(1);

    mockExecFile.mockRejectedValueOnce(new Error('timed out'));
    mounted.set('E', 2);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
