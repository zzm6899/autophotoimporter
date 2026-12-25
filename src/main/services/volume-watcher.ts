import { execFile } from 'node:child_process';
import { watch, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Volume } from '../../shared/types';

const execFileAsync = promisify(execFile);

// Cross-platform constants
const MAC_VOLUMES_DIR = '/Volumes';
const LINUX_MEDIA_DIRS = ['/media', '/run/media', '/mnt'];
const DEBOUNCE_MS = 500;
const WIN_POLL_MS = 2500;
// Each full Windows listing starts powershell.exe (a process launch plus a
// Defender scan). Probe drive letters in-process every tick and only list when
// one changes, or this often to refresh labels and free space.
const WIN_FULL_REFRESH_MS = 60_000;
const DISKUTIL_TIMEOUT_MS = 10_000;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let fsWatcher: ReturnType<typeof watch> | null = null;
let fsWatchers: ReturnType<typeof watch>[] = [];
let winPollTimer: ReturnType<typeof setInterval> | null = null;
let lastWinSignature = '';
let winNetworkLetters = new Set<string>();
let changeCallback: ((volumes: Volume[]) => void) | null = null;

// --------------------------------------------------------------
// macOS
// --------------------------------------------------------------

function plistBoolean(plist: string, key: string): boolean {
  const pattern = new RegExp(`<key>${key}</key>\\s*<true\\s*/>`, 'i');
  return pattern.test(plist);
}

function plistInteger(plist: string, key: string): number | undefined {
  const pattern = new RegExp(`<key>${key}</key>\\s*<integer>(\\d+)</integer>`, 'i');
  const match = plist.match(pattern);
  return match ? Number(match[1]) : undefined;
}

export function parseDiskutilVolumeInfo(plist: string): Pick<Volume, 'isRemovable' | 'isExternal' | 'totalSize' | 'freeSpace'> & { isNetwork: boolean } {
  return {
    isRemovable: plistBoolean(plist, 'Removable') || plistBoolean(plist, 'RemovableMedia'),
    isExternal: plistBoolean(plist, 'Internal') ? false : /<key>Internal<\/key>\s*<false\s*\/>/i.test(plist),
    isNetwork: plistBoolean(plist, 'Network'),
    totalSize: plistInteger(plist, 'TotalSize'),
    freeSpace:
      plistInteger(plist, 'ContainerFree') ??
      plistInteger(plist, 'APFSContainerFree') ??
      plistInteger(plist, 'FreeSpace'),
  };
}

async function getMacVolumeInfo(volumePath: string): Promise<Volume | null> {
  try {
    const { stdout } = await execFileAsync('diskutil', ['info', '-plist', volumePath], { timeout: DISKUTIL_TIMEOUT_MS });
    const { isRemovable, isExternal, isNetwork, totalSize, freeSpace } = parseDiskutilVolumeInfo(stdout);

    if (isNetwork) return null;

    const hasDcim = await detectDcim(volumePath);

    return {
      name: path.basename(volumePath),
      path: volumePath,
      isRemovable,
      isExternal,
      totalSize,
      freeSpace,
      hasDcim,
    };
  } catch {
    return null;
  }
}

async function listMacVolumes(): Promise<Volume[]> {
  if (!existsSync(MAC_VOLUMES_DIR)) return [];
  const entries = await readdir(MAC_VOLUMES_DIR);
  const volumes: Volume[] = [];
  for (const entry of entries) {
    if (entry === 'Macintosh HD' || entry === 'Macintosh HD - Data') continue;
    const volumePath = path.join(MAC_VOLUMES_DIR, entry);
    const info = await getMacVolumeInfo(volumePath);
    if (info && (info.isExternal || info.isRemovable)) {
      volumes.push(info);
    }
  }
  return volumes;
}

// --------------------------------------------------------------
// Windows
// --------------------------------------------------------------

// Uses PowerShell Get-CimInstance Win32_LogicalDisk.
// DriveType: 2=Removable, 3=Fixed, 4=Network, 5=CD-ROM, 6=RAMDisk.
// Properties: DeviceID ("E:"), VolumeName, Size, FreeSpace, DriveType.
// Returns null when the query itself failed, which is not the same as "no drives".
async function queryWinVolumes(): Promise<Volume[] | null> {
  try {
    const script =
      "Get-CimInstance Win32_LogicalDisk | " +
      "Where-Object { $_.DriveType -eq 2 -or $_.DriveType -eq 3 -or $_.DriveType -eq 4 } | " +
      "Select-Object DeviceID,VolumeName,Size,FreeSpace,DriveType | " +
      "ConvertTo-Json -Compress";

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 10000, windowsHide: true },
    );

    const raw = stdout.trim();
    if (!raw) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const rows: Array<{
      DeviceID?: string;
      VolumeName?: string;
      Size?: number | string;
      FreeSpace?: number | string;
      DriveType?: number;
    }> = Array.isArray(parsed) ? parsed : [parsed as Record<string, unknown>];

    winNetworkLetters = new Set(rows
      .filter((row) => row.DriveType === 4 && row.DeviceID)
      .map((row) => String(row.DeviceID)[0].toUpperCase()));

    const volumes: Volume[] = [];
    for (const row of rows) {
      if (!row.DeviceID || row.DriveType === 4) continue;
      const driveLetter = row.DeviceID.endsWith('\\') ? row.DeviceID : `${row.DeviceID}\\`;

      // Skip drives that aren't actually mounted (e.g. empty card reader slot)
      if (!existsSync(driveLetter)) continue;

      const isRemovable = row.DriveType === 2;
      const totalSize = row.Size != null ? Number(row.Size) : undefined;
      const freeSpace = row.FreeSpace != null ? Number(row.FreeSpace) : undefined;

      // On Windows, a friendly "name" prefers volume label, then drive letter
      const name = row.VolumeName && row.VolumeName.trim().length > 0
        ? `${row.VolumeName} (${row.DeviceID})`
        : row.DeviceID;

      const hasDcim = await detectDcim(driveLetter);

      // Only surface non-system fixed drives if they have a DCIM folder.
      // Removable drives are always shown (card readers may be empty but still useful).
      const isSystem = driveLetter.toUpperCase().startsWith('C:');
      if (!isRemovable && (isSystem || !hasDcim)) continue;

      volumes.push({
        name,
        path: driveLetter,
        isRemovable,
        isExternal: !isRemovable && !isSystem,
        totalSize,
        freeSpace,
        hasDcim,
      });
    }
    return volumes;
  } catch {
    return null;
  }
}

// Cheap signature so the poll only fires callback on real changes.
function winSignature(vols: Volume[]): string {
  return vols.map((v) => `${v.path}|${v.totalSize}|${v.freeSpace}|${v.hasDcim ? 1 : 0}`).join(';');
}

/**
 * In-process fingerprint of the mounted local drives. The root's `dev` is the
 * volume serial number on Windows, so swapping cards in the same reader shows
 * up even though the letter stays. Mapped network letters are left out: a
 * disconnected share can block a filesystem thread for many seconds.
 */
async function probeWinDrives(): Promise<string> {
  const letters = Array.from({ length: 23 }, (_, index) => String.fromCharCode(68 + index)) // D-Z
    .filter((letter) => !winNetworkLetters.has(letter));
  const found = await Promise.all(letters.map(async (letter) => {
    try {
      const root = await stat(`${letter}:\\`);
      const hasDcim = await stat(`${letter}:\\DCIM`).then(() => 1, () => 0);
      return `${letter}:${root.dev}:${hasDcim}`;
    } catch {
      return '';
    }
  }));
  return found.filter(Boolean).join('|');
}

// --------------------------------------------------------------
// Linux
// --------------------------------------------------------------

async function listLinuxVolumes(): Promise<Volume[]> {
  const volumes: Volume[] = [];
  for (const base of LINUX_MEDIA_DIRS) {
    if (!existsSync(base)) continue;
    let entries: string[] = [];
    try {
      entries = await readdir(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = path.join(base, entry);
      try {
        const s = await stat(p);
        if (!s.isDirectory()) continue;
        // /media/<user> wraps per-user mounts — descend one level.
        if (base === '/media' && entry.match(/^[a-z_][a-z0-9_-]*$/i)) {
          const sub = await readdir(p).catch(() => []);
          for (const child of sub) {
            const childPath = path.join(p, child);
            const hasDcim = await detectDcim(childPath);
            volumes.push({
              name: child,
              path: childPath,
              isRemovable: true,
              isExternal: true,
              hasDcim,
            });
          }
          continue;
        }
        const hasDcim = await detectDcim(p);
        volumes.push({
          name: entry,
          path: p,
          isRemovable: true,
          isExternal: true,
          hasDcim,
        });
      } catch {
        // ignore
      }
    }
  }
  return volumes;
}

// --------------------------------------------------------------
// Shared
// --------------------------------------------------------------

async function detectDcim(volumePath: string): Promise<boolean> {
  try {
    const entries = await readdir(volumePath);
    return entries.some((e) => e.toUpperCase() === 'DCIM');
  } catch {
    return false;
  }
}

export async function listVolumes(): Promise<Volume[]> {
  if (process.platform === 'darwin') return listMacVolumes();
  if (process.platform === 'win32') return (await queryWinVolumes()) ?? [];
  return listLinuxVolumes();
}

export function startWatching(onChange: (volumes: Volume[]) => void): void {
  changeCallback = onChange;

  if (process.platform === 'darwin') {
    if (!existsSync(MAC_VOLUMES_DIR)) return;
    fsWatcher = watch(MAC_VOLUMES_DIR, () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        const vols = await listVolumes();
        changeCallback?.(vols);
      }, DEBOUNCE_MS);
    });
    return;
  }

  if (process.platform === 'win32') {
    // Windows has no /Volumes-style dir to fs.watch — poll drive letters.
    let ticking = false;
    let lastProbe: string | null = null;
    let lastFullListAt = 0;
    const tick = async () => {
      if (ticking) return; // a slow listing must not stack up more processes
      ticking = true;
      try {
        // Until the first listing we don't know which letters are network shares.
        const probe = lastFullListAt === 0 ? null : await probeWinDrives();
        if (probe !== null && probe === lastProbe && Date.now() - lastFullListAt < WIN_FULL_REFRESH_MS) return;
        const vols = await queryWinVolumes();
        // A timed-out query must not look like every card being pulled: the next
        // good one would then "insert" them all and start auto-import again.
        if (!vols) return;
        lastFullListAt = Date.now();
        lastProbe = probe ?? await probeWinDrives();
        const sig = winSignature(vols);
        if (sig !== lastWinSignature) {
          lastWinSignature = sig;
          changeCallback?.(vols);
        }
      } finally {
        ticking = false;
      }
    };
    void tick();
    winPollTimer = setInterval(tick, WIN_POLL_MS);
    return;
  }

  // Linux — watch each mount root that exists
  fsWatchers = [];
  for (const base of LINUX_MEDIA_DIRS) {
    if (!existsSync(base)) continue;
    try {
      const w = watch(base, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          const vols = await listVolumes();
          changeCallback?.(vols);
        }, DEBOUNCE_MS);
      });
      fsWatchers.push(w);
    } catch {
      // ignore — some mount roots aren't watchable
    }
  }
  fsWatcher = fsWatchers[0] ?? null;
}

export function stopWatching(): void {
  // Linux populates fsWatchers[] (and aliases fsWatcher → fsWatchers[0]).
  // macOS/Windows set only fsWatcher. Close each set exactly once.
  const inArray = new Set(fsWatchers);
  for (const w of fsWatchers) w.close();
  fsWatchers = [];
  if (fsWatcher && !inArray.has(fsWatcher)) {
    fsWatcher.close();
  }
  fsWatcher = null;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  if (winPollTimer) clearInterval(winPollTimer);
  winPollTimer = null;
  lastWinSignature = '';
  changeCallback = null;
}
