import { Client, FileType } from 'basic-ftp';
import { app } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FtpConfig, MediaFile } from '../../shared/types';
import { PHOTO_EXTENSIONS, VIDEO_EXTENSIONS } from '../../shared/types';
import { JobController } from './job-controller';

// FTP source: pulls the remote DCIM tree down to a local staging directory,
// then the rest of the pipeline (scan → import) runs against that staging
// directory as if it were a plain folder. This keeps the scanner, EXIF
// reader, and import engine on the same local workflow. A scan sees only
// the files verified in the latest complete remote listing.

let ftpJob: JobController | null = null;
const activeStagingDirectories = new Set<string>();
const MIRROR_MANIFEST = '.keptra-ftp-snapshot.json';

interface MirroredFile {
  relPath: string;
  size: number;
  localModifiedAtMs: number;
  remoteModifiedAtMs?: number;
}

export type FtpMirrorSelection = ReadonlyMap<string, { size: number; modifiedAtMs: number }>;

function ftpCacheRoot(): string {
  return path.join(app.getPath('userData'), 'ftp-cache', 'verified-v1');
}

function isPortablePathSegment(name: string): boolean {
  return !!name && !name.startsWith('.') && !/[\\/:*?"<>|\x00-\x1F]/.test(name)
    && !/[. ]$/.test(name) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name);
}

function validRelativePath(relPath: string): boolean {
  return relPath.split('/').every(isPortablePathSegment);
}

async function readMirrorManifest(stagingDir: string): Promise<MirroredFile[] | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(stagingDir, MIRROR_MANIFEST), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('The local FTP mirror index is invalid. Mirror the source again to rebuild it.');
    throw error;
  }
  if (!Array.isArray(raw) || !raw.every((entry) => entry && typeof entry === 'object'
    && typeof entry.relPath === 'string' && validRelativePath(entry.relPath)
    && Number.isSafeInteger(entry.size) && entry.size > 0
    && Number.isFinite(entry.localModifiedAtMs)
    && (entry.remoteModifiedAtMs === undefined || Number.isFinite(entry.remoteModifiedAtMs)))) {
    throw new Error('The local FTP mirror index is invalid. Mirror the source again to rebuild it.');
  }
  return raw;
}

/** Restrict scans of our staging roots to the last completed remote listing. */
export async function readFtpMirrorSelection(sourcePath: string): Promise<FtpMirrorSelection | undefined> {
  const stagingDir = path.resolve(sourcePath);
  if (path.dirname(stagingDir) !== path.resolve(ftpCacheRoot()) || !/^[0-9a-f]{64}$/.test(path.basename(stagingDir))) {
    return undefined;
  }
  const files = await readMirrorManifest(stagingDir);
  if (!files) throw new Error('No completed FTP mirror is available. Mirror the source again before scanning.');
  return new Map(files.map((file) => [path.join(stagingDir, ...file.relPath.split('/')).normalize('NFC'), {
    size: file.size,
    modifiedAtMs: file.localModifiedAtMs,
  }]));
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('FTP mirror cancelled.');
}

function temporarySibling(destination: string): string {
  return path.join(path.dirname(destination), `.keptra-${randomUUID()}.part`);
}

function getFileType(ext: string): 'photo' | 'video' | null {
  if (PHOTO_EXTENSIONS.has(ext)) return 'photo';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  return null;
}

/** Stable, non-colliding staging identity. The password is never included. */
export function getFtpStagingDir(config: FtpConfig): string {
  const key = JSON.stringify([config.host.toLowerCase(), config.port, config.secure, config.user, config.remotePath]);
  return path.join(ftpCacheRoot(), createHash('sha256').update(key).digest('hex'));
}

async function connectClient(client: Client, config: FtpConfig): Promise<void> {
  await client.access({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    secure: config.secure,
  });
}

/**
 * Test the credentials & path without transferring anything. Returns the
 * count of media files found under `remotePath` and free bytes estimate.
 */
export async function probeFtp(config: FtpConfig): Promise<{
  ok: boolean;
  error?: string;
  fileCount?: number;
  totalBytes?: number;
}> {
  ftpJob?.cancel();
  const job = new JobController('ftp-mirror');
  ftpJob = job;
  job.start();
  const client = new Client(30_000);
  try {
    await connectClient(client, config);
    const entries = await listMediaRecursive(client, config.remotePath);
    job.complete({ total: entries.length });
    return {
      ok: true,
      fileCount: entries.length,
      totalBytes: entries.reduce((sum, e) => sum + e.size, 0),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'FTP connection failed';
    job.fail(message);
    return { ok: false, error: message };
  } finally {
    client.close();
    if (ftpJob === job) ftpJob = null;
  }
}

interface RemoteEntry {
  remotePath: string; // full path on the server
  relPath: string; // path relative to config.remotePath
  name: string;
  size: number;
  type: 'photo' | 'video';
  extension: string;
  modifiedAtMs?: number;
}

async function listMediaRecursive(client: Client, root: string, signal?: AbortSignal): Promise<RemoteEntry[]> {
  const results: RemoteEntry[] = [];
  const directories = [{ remotePath: root, relPath: '' }];
  for (let i = 0; i < directories.length; i++) {
    assertNotCancelled(signal);
    const { remotePath: here, relPath } = directories[i];
    let entries;
    try {
      entries = await client.list(here);
    } catch (error) {
      assertNotCancelled(signal);
      const reason = error instanceof Error ? error.message : 'listing failed';
      throw new Error(`Could not list FTP folder ${here}: ${reason}`);
    }
    const names = new Set<string>();
    for (const entry of entries) {
      assertNotCancelled(signal);
      if (entry.name.startsWith('.') || (entry.type !== FileType.Directory && entry.type !== FileType.File)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const type = getFileType(ext);
      if (entry.type === FileType.File && !type) continue;

      // The same mirror must be safe to use on case-insensitive macOS and Windows volumes.
      const canonicalName = entry.name.normalize('NFC').toLowerCase();
      if (!isPortablePathSegment(entry.name) || names.has(canonicalName)) {
        throw new Error(`FTP folder ${here} contains a name that cannot be mirrored unambiguously: ${entry.name}`);
      }
      names.add(canonicalName);
      const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
      const childAbs = `${here.replace(/\/+$/, '')}/${entry.name}`;
      if (entry.type === FileType.Directory) {
        directories.push({ remotePath: childAbs, relPath: childRel });
      } else if (type) {
        if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
          throw new Error(`FTP file ${childAbs} has no usable size. Wait for the source to finish writing, then retry.`);
        }
        const modifiedAtMs = entry.modifiedAt?.getTime();
        results.push({
          remotePath: childAbs,
          relPath: childRel,
          name: entry.name,
          size: entry.size,
          type,
          extension: ext,
          modifiedAtMs: Number.isFinite(modifiedAtMs) ? modifiedAtMs : undefined,
        });
      }
    }
  }
  return results;
}

/** Stage and size-check every new transfer before exposing it to a scan. */
export async function mirrorFtp(
  config: FtpConfig,
  onProgress: (done: number, total: number, currentName: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  assertNotCancelled(signal);
  const stagingDir = getFtpStagingDir(config);
  if (activeStagingDirectories.has(stagingDir)) throw new Error('A mirror for this FTP source is already running.');
  const client = new Client(60_000);
  activeStagingDirectories.add(stagingDir);
  const closeOnAbort = () => client.close();
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  try {
    await mkdir(stagingDir, { recursive: true });
    assertNotCancelled(signal);
    await connectClient(client, config);
    const entries = await listMediaRecursive(client, config.remotePath, signal);
    // A fresh complete listing is authoritative. A corrupt cache index need not
    // prevent rebuilding it, but never qualifies old files for reuse.
    const previous = new Map((await readMirrorManifest(stagingDir).catch(() => null) ?? [])
      .map((file) => [file.relPath, file]));
    const snapshot: MirroredFile[] = [];
    const failures: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      assertNotCancelled(signal);
      const entry = entries[i];
      const destination = path.join(stagingDir, ...entry.relPath.split('/'));
      let temporary: string | undefined;
      try {
        const cached = previous.get(entry.relPath);
        const local = cached && entry.modifiedAtMs !== undefined && cached.remoteModifiedAtMs === entry.modifiedAtMs
          && cached.size === entry.size ? await lstat(destination).catch(() => null) : null;
        if (cached && local?.isFile() && local.size === cached.size && local.mtimeMs === cached.localModifiedAtMs) {
          snapshot.push(cached);
        } else {
          await mkdir(path.dirname(destination), { recursive: true });
          temporary = temporarySibling(destination);
          assertNotCancelled(signal);
          await client.downloadTo(temporary, entry.remotePath);
          assertNotCancelled(signal);
          const staged = await lstat(temporary);
          if (!staged.isFile() || staged.size !== entry.size) {
            throw new Error(`Transfer size mismatch (${staged.size} received, ${entry.size} expected). The source may still be writing.`);
          }
          assertNotCancelled(signal);
          await rename(temporary, destination);
          temporary = undefined;
          snapshot.push({
            relPath: entry.relPath,
            size: entry.size,
            localModifiedAtMs: staged.mtimeMs,
            remoteModifiedAtMs: entry.modifiedAtMs,
          });
        }
      } catch (error) {
        assertNotCancelled(signal);
        failures.push(`${entry.remotePath}: ${error instanceof Error ? error.message : 'download failed'}`);
      } finally {
        if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
      }
      assertNotCancelled(signal);
      onProgress(i + 1, entries.length, entry.name);
    }
    if (failures.length) {
      throw new Error(`FTP mirror failed for ${failures.length}/${entries.length} file(s): ${failures.slice(0, 3).join('; ')}`);
    }

    const manifestPath = path.join(stagingDir, MIRROR_MANIFEST);
    const temporaryManifest = temporarySibling(manifestPath);
    try {
      await writeFile(temporaryManifest, JSON.stringify(snapshot), { flag: 'wx', flush: true });
      assertNotCancelled(signal);
      await rename(temporaryManifest, manifestPath);
    } finally {
      await rm(temporaryManifest, { force: true }).catch(() => undefined);
    }
    return stagingDir;
  } catch (error) {
    assertNotCancelled(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
    if (!signal?.aborted) client.close();
    activeStagingDirectories.delete(stagingDir);
  }
}

/**
 * Fetch just the media manifest (paths + sizes) without downloading bytes.
 * Useful if the UI wants to offer "preview on-demand" instead of full mirror.
 */
export async function listFtpMedia(config: FtpConfig): Promise<MediaFile[]> {
  const client = new Client(30_000);
  try {
    await connectClient(client, config);
    const entries = await listMediaRecursive(client, config.remotePath);
    const stagingDir = getFtpStagingDir(config);
    return entries.map<MediaFile>((e) => ({
      path: path.join(stagingDir, e.relPath.replace(/\//g, path.sep)),
      name: e.name,
      size: e.size,
      type: e.type,
      extension: e.extension,
    }));
  } finally {
    client.close();
  }
}
