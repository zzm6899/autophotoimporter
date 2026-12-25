import './services/io-threads'; // first: sizes libuv's pool before anything uses it
import { ipcMain, dialog, shell, app, BrowserWindow, autoUpdater, protocol } from 'electron';
import { readFile, writeFile, mkdir, open, rm, rename, statfs, readdir, stat, copyFile, chmod } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { DEFAULT_VIEW_OVERLAY_PREFERENCES, IPC, PHOTO_EXTENSIONS, PREVIEW_PROTOCOL_SCHEME, isSportsEventMode } from '../shared/types';
import { configurePoseAnalysis, poseModelAvailable } from './services/pose-engine';
import type { ImportConfig, ImportResult, ImportBenchmarkQuery, ImportBenchmarkResult, AppSettings, MediaFile, FtpConfig, FtpSyncStatus, Volume, UpdateState, ImportLedger, ImportHealthSummary, MacFirstRunDoctor, AppDiagnosticsSnapshot, UpdateRepairResult, AppSession, AppSessionSummary, WatchFolder, CatalogBrowserQuery, CatalogFaceSearchQuery, ScanDiagnostics, SessionFileRegistrationRequest, SessionFileRegistrationResult, SessionRestoreAbortRequest, SessionRestoreAbortResult, SessionRestorePage, SessionRestorePageRequest } from '../shared/types';
import { getSessionDeltaDescriptor, hasSessionDeltaField, MAX_SESSION_FILE_COUNT } from '../shared/session-delta';
import { stripLocalFaceAndSubjectData } from '../shared/face-data';
import { psQuote } from './services/powershell-quote';
import { listVolumes, startWatching, stopWatching } from './services/volume-watcher';
import { scanFiles, cancelScan, drainFileScannerBackground, pauseScan, resumeScan, type FileScanDiagnostics } from './services/file-scanner';
import { importFiles, cancelImport, planImportFiles } from './services/import-engine';
import { canAutoEjectAfterImport } from './services/auto-eject';
import { writeLightroomHandoff } from './services/lightroom-handoff';
import { ImportLedgerWriter, readLatestImportLedger as readLatestImportLedgerFile } from './services/import-ledger';
import { isDuplicate } from './services/duplicate-detector';
import { generatePreview, generatePreviewPayload, getFullResolutionPayload, getPreviewWidthSetting, getThumbnailPayload, peekPreviewFile, getPreviewCacheDirectory, getRawPreviewQualitySetting, isSharpAvailable } from './services/exif-parser';
import { checkForUpdate, fetchUpdateHistory, readLastKnownGoodUpdateMetadata } from './services/update-checker';
import { probeFtp, mirrorFtp, readFtpMirrorSelection } from './services/ftp-source';
import { activateLicenseInput, checkHostedLicenseStatus, validateLicenseKey } from './services/license';
import { shutdownOrtRuntime } from './services/ort-runtime';
import { analyzeFaces, cancelActiveFacePreprocessing, disposeFaceEngine, faceModelsAvailable, serializeEmbedding, isGpuAvailable, getActualExecutionProvider, getFaceFeatureOptions, getFaceProviderDiagnostics, getProductionFastDetectorRuntimeStatus, configureGpuAcceleration, configureGpuDevice, configureCpuOptimization, configureFaceFeatureOptions, configureFaceThroughput, clearImageDecodeCache, diagnoseFaceEngine, runFaceGpuStressTest, isNanoDetSportsFallbackActive } from './services/face-engine';
import type { ExifOrientation, FaceAnalysisProfile } from './services/face-engine';
import { PRODUCTION_FAST_DETECTOR_FINGERPRINT } from './services/detector-model-manifest';
import { getBestCachedFaceResult, getCachedFaceResult, setCachedFaceResult, clearFaceCache, closeFaceCache } from './services/face-cache';
import type { FaceCacheIdentityHint } from './services/face-cache';
import { FaceJobScheduler } from './services/face-job-scheduler';
import { detectDeviceTier } from './services/device-tier';
import { getRawPreviewCacheDiagnostics, setRawPreviewCache, setRawPreviewQuality } from './services/exif-parser';
import { openCatalog, type CatalogService } from './services/catalog';
import { openSessionStore, type SessionStoreService } from './services/session-store';
import { normalizeWatchFolders, WatchFolderManager, type WatchFolderTrigger } from './services/watch-folders';
import { registerSettingsHandlers } from './ipc/settings-handlers';
import { registerScanHandlers } from './ipc/scan-handlers';
import { registerImportHandlers } from './ipc/import-handlers';
import { registerUpdateHandlers } from './ipc/update-handlers';
import { registerFtpHandlers } from './ipc/ftp-handlers';
import { registerLicenseHandlers } from './ipc/license-handlers';
import { registerFaceHandlers } from './ipc/face-handlers';
import { maintainPreviewCache, type CacheLifecycleReport } from './services/cache-lifecycle';
import { getPerformanceMetrics, measurePerformance } from './services/performance-metrics';
import { writeManifestFile } from './services/manifest-export';
import { log } from './logger';



type IpcErrorResponse = { ok: false; code: string; message: string };

function ipcError(code: string, message: string): IpcErrorResponse {
  return { ok: false, code, message };
}

function isDuplicateMemoryMatch(memory?: MediaFile['duplicateMemory']): boolean {
  return memory?.kind === 'previous-import' || memory?.kind === 'same-visual';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFtpConfig(value: unknown): value is FtpConfig {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.host)
    && isNumber(value.port)
    && value.port >= 1
    && value.port <= 65535
    && isNonEmptyString(value.user)
    && typeof value.password === 'string'
    && isBoolean(value.secure)
    && isNonEmptyString(value.remotePath);
}

function isViewOverlayPreferencesPatch(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of ['photoStats', 'histogram', 'faceBoxes', 'peopleBoxes', 'aiReasons']) {
    if (value[key] != null && !isBoolean(value[key])) return false;
  }
  return true;
}

function isImportConfig(value: unknown): value is ImportConfig {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.sourcePath)
    && isNonEmptyString(value.destRoot)
    && isBoolean(value.skipDuplicates)
    && (value.conflictPolicy == null || value.conflictPolicy === 'skip' || value.conflictPolicy === 'rename' || value.conflictPolicy === 'overwrite' || value.conflictPolicy === 'conflicts-folder')
    && (value.conflictFolderName == null || typeof value.conflictFolderName === 'string')
    && (value.saveFormat === 'original' || value.saveFormat === 'jpeg' || value.saveFormat === 'tiff' || value.saveFormat === 'heic')
    && isNumber(value.jpegQuality);
}

function isImportBenchmarkQuery(value: unknown): value is ImportBenchmarkQuery {
  if (!isRecord(value)) return false;
  if (!isSafePath(value.destRoot)) return false;
  const normalized = path.normalize(value.destRoot);
  return path.isAbsolute(normalized)
    && isNumber(value.totalBytes)
    && value.totalBytes >= 0
    && value.totalBytes <= 20 * 1024 * 1024 * 1024
    && isNumber(value.fileCount)
    && value.fileCount >= 0
    && value.fileCount <= 1_000_000;
}

function isSafeHttpUrl(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSafePath(value: unknown): value is string {
  return isNonEmptyString(value) && !value.includes('\0');
}

const BLOCKED_SHELL_OPEN_EXTENSIONS = new Set([
  '.app',
  '.bat',
  '.cmd',
  '.com',
  '.cpl',
  '.exe',
  '.hta',
  '.jar',
  '.js',
  '.jse',
  '.lnk',
  '.msi',
  '.msp',
  '.ps1',
  '.scr',
  '.sh',
  '.url',
  '.vb',
  '.vbe',
  '.vbs',
  '.wsf',
]);

function isSafeOpenPath(value: unknown): value is string {
  if (!isSafePath(value)) return false;
  const normalized = path.normalize(value);
  if (!path.isAbsolute(normalized)) return false;
  return !BLOCKED_SHELL_OPEN_EXTENSIONS.has(path.extname(normalized).toLowerCase());
}

const MAX_FACE_ANALYSIS_BATCH = 256;

function isFaceAnalysisPath(value: unknown): value is string {
  if (!isSafePath(value)) return false;
  const normalized = path.normalize(value);
  return path.isAbsolute(normalized) && PHOTO_EXTENSIONS.has(path.extname(normalized).toLowerCase());
}

function isFaceAnalysisInput(value: unknown): value is string | string[] {
  const paths = Array.isArray(value) ? value : [value];
  return paths.length > 0
    && paths.length <= MAX_FACE_ANALYSIS_BATCH
    && paths.every(isFaceAnalysisPath);
}

function isFaceAnalysisProfile(value: unknown): value is FaceAnalysisProfile {
  return value === 'detect' || value === 'subjects' || value === 'full';
}

function isExifOrientation(value: unknown): value is number {
  return isNumber(value) && Number.isInteger(value) && value >= 1 && value <= 8;
}

/**
 * Renderer orientation is only a scheduling hint and must never define cached
 * detector coordinates. The main-owned scan/restore record is the authority;
 * when it has no valid orientation the face engine reads EXIF itself.
 */
export function resolveTrustedFaceOrientation(
  registeredFile: Pick<MediaFile, 'orientation'> | undefined,
  _rendererHint?: number,
): ExifOrientation | undefined {
  return isExifOrientation(registeredFile?.orientation)
    ? registeredFile.orientation as ExifOrientation
    : undefined;
}

function isFaceCacheIdentityHint(value: unknown): value is FaceCacheIdentityHint {
  return isRecord(value)
    && isNumber(value.size)
    && Number.isSafeInteger(value.size)
    && value.size >= 0
    && isNumber(value.mtimeMs)
    && value.mtimeMs >= 0;
}

function isFaceAnalysisOptions(value: unknown): value is {
  profile?: FaceAnalysisProfile;
  orientation?: number;
  orientations?: number[];
  identity?: FaceCacheIdentityHint;
  identities?: FaceCacheIdentityHint[];
  sportsMode?: boolean;
  embeddingLimit?: number;
} {
  return value == null || (isRecord(value)
    && (value.profile == null || isFaceAnalysisProfile(value.profile))
    && (value.orientation == null || isExifOrientation(value.orientation))
    && (value.orientations == null || (Array.isArray(value.orientations)
      && value.orientations.every(isExifOrientation)))
    && (value.identity == null || isFaceCacheIdentityHint(value.identity))
    && (value.identities == null || (Array.isArray(value.identities)
      && value.identities.every(isFaceCacheIdentityHint)))
    && (value.sportsMode == null || isBoolean(value.sportsMode))
    && (value.embeddingLimit == null || (
      Number.isInteger(value.embeddingLimit) && Number(value.embeddingLimit) >= 1 && Number(value.embeddingLimit) <= 16
    )));
}

function isOptionalBoundedNumber(value: unknown, min: number, max: number): boolean {
  return value == null || (isNumber(value) && value >= min && value <= max);
}

function isSettingsPatch(value: unknown): value is Partial<AppSettings> {
  if (!isRecord(value)) return false;
  if (value.ftpConfig != null && !isFtpConfig(value.ftpConfig)) return false;
  if (value.ftpDestConfig != null && !isFtpConfig(value.ftpDestConfig)) return false;
  if (value.viewOverlayPreferences != null && !isViewOverlayPreferencesPatch(value.viewOverlayPreferences)) return false;
  if (value.lastDestination != null && typeof value.lastDestination !== 'string') return false;
  if (value.experienceMode != null && !['simple', 'pro'].includes(String(value.experienceMode))) return false;
  if (value.firstRunWizardSeen != null && typeof value.firstRunWizardSeen !== 'boolean') return false;
  if (value.aiReviewEnabled != null && typeof value.aiReviewEnabled !== 'boolean') return false;
  if (value.faceMatchingConsentVersion != null &&
      !['', 'local-similarity-v1'].includes(String(value.faceMatchingConsentVersion))) return false;
  if (value.superSpeedMode != null && typeof value.superSpeedMode !== 'boolean') return false;
  if (value.sourceProfile != null && !['auto', 'ssd', 'usb', 'nas'].includes(String(value.sourceProfile))) return false;
  if (value.defaultConflictPolicy != null && !['skip', 'rename', 'overwrite', 'conflicts-folder'].includes(String(value.defaultConflictPolicy))) return false;
  if (value.conflictFolderName != null && typeof value.conflictFolderName !== 'string') return false;
  if (value.watchFolders != null && !Array.isArray(value.watchFolders)) return false;
  if (value.previewConcurrency != null && !isNumber(value.previewConcurrency)) return false;
  if (value.faceConcurrency != null && !isNumber(value.faceConcurrency)) return false;
  if (value.rawPreviewQuality != null && !isNumber(value.rawPreviewQuality)) return false;
  if (value.gpuStressStreams != null && !isNumber(value.gpuStressStreams)) return false;
  if (value.gpuDeviceId != null && !isNumber(value.gpuDeviceId)) return false;
  return true;
}

const MAX_SESSION_STRING_LENGTH = 32_768;
const MAX_SESSION_NAME_LENGTH = 4_096;
const MAX_SESSION_FILTER_LENGTH = 512;
const MAX_SESSION_REGISTRATION_CHUNK = 10_000;
const MAX_SESSION_RESTORE_PAGE = 5_000;
const MAX_SESSION_GENERATION_LENGTH = 128;
export const SESSION_RESTORE_LEASE_MS = 30_000;

function isBoundedString(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string'
    && value.length <= maxLength
    && (allowEmpty || value.trim().length > 0);
}

function isPersistedPoseArray(value: unknown): boolean {
  if (value == null) return true;
  if (!Array.isArray(value) || value.length > 256) return false;
  return value.every((pose) => {
    if (!isRecord(pose) || !Array.isArray(pose.keypoints)) return false;
    if (pose.keypoints.length !== 0 && pose.keypoints.length !== 17) return false;
    if (pose.score != null && !isNumber(pose.score)) return false;
    return pose.keypoints.every((point) => isRecord(point) &&
      isNumber(point.x) && Number(point.x) >= 0 && Number(point.x) <= 1 &&
      isNumber(point.y) && Number(point.y) >= 0 && Number(point.y) <= 1 &&
      isNumber(point.score) && Number(point.score) >= 0 && Number(point.score) <= 1);
  });
}

function isMediaFileBasic(value: unknown): value is MediaFile {
  if (!isRecord(value)) return false;
  return isBoundedString(value.path, MAX_SESSION_STRING_LENGTH)
    && isBoundedString(value.name, MAX_SESSION_NAME_LENGTH)
    && Number.isSafeInteger(value.size)
    && Number(value.size) >= 0
    && (value.type === 'photo' || value.type === 'video')
    && isBoundedString(value.extension, 64, true)
    && isPersistedPoseArray(value.poses)
    && (value.sourceModifiedAtMs == null || (isNumber(value.sourceModifiedAtMs) && value.sourceModifiedAtMs >= 0));
}

function isUniqueBoundedStringArray(value: unknown, maxItems: number): value is string[] {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  const unique = new Set<string>();
  for (const item of value) {
    if (!isBoundedString(item, MAX_SESSION_STRING_LENGTH) || unique.has(item)) return false;
    unique.add(item);
  }
  return true;
}

function isSaneSessionStats(value: unknown, totalFiles: number): value is AppSession['stats'] {
  if (!isRecord(value)) return false;
  const counters = [value.totalFiles, value.picked, value.rejected, value.queued, value.reviewed];
  if (!counters.every((counter) => Number.isSafeInteger(counter) && Number(counter) >= 0 && Number(counter) <= totalFiles)) return false;
  return value.totalFiles === totalFiles
    && Number(value.picked) + Number(value.rejected) <= totalFiles
    && Number(value.reviewed) >= Number(value.picked) + Number(value.rejected);
}

function isAppSession(value: unknown): value is AppSession {
  if (!isRecord(value)
    || !isBoundedString(value.id, 256)
    || !/^[A-Za-z0-9._-]+$/.test(value.id)
    || !isBoundedString(value.updatedAt, 128)
    || !Number.isFinite(Date.parse(value.updatedAt))
    || !(value.sourcePath === null || isBoundedString(value.sourcePath, MAX_SESSION_STRING_LENGTH))
    || !(value.destRoot === null || isBoundedString(value.destRoot, MAX_SESSION_STRING_LENGTH))
    || !Array.isArray(value.files)
    || value.files.length > MAX_SESSION_FILE_COUNT
    || !value.files.every(isMediaFileBasic)
    || !isUniqueBoundedStringArray(value.selectedPaths, MAX_SESSION_FILE_COUNT)
    || !isUniqueBoundedStringArray(value.queuedPaths, MAX_SESSION_FILE_COUNT)
    || !isBoundedString(value.filter, MAX_SESSION_FILTER_LENGTH, true)
    || !(value.focusedPath == null || isBoundedString(value.focusedPath, MAX_SESSION_STRING_LENGTH))
    || !(value.importLedgerId == null || isBoundedString(value.importLedgerId, 512))) return false;

  const session = value as unknown as AppSession;
  const delta = getSessionDeltaDescriptor(session);
  if (hasSessionDeltaField(session) && !delta) return false;
  const totalFiles = delta?.totalFileCount ?? session.files.length;
  if (session.selectedPaths.length > totalFiles || session.queuedPaths.length > totalFiles) return false;
  if (!isSaneSessionStats(session.stats, totalFiles)) return false;
  if (session.stats.queued !== session.queuedPaths.length && (!delta || delta.queuedPathsChanged)) return false;

  const filePaths = new Set<string>();
  for (const file of session.files) {
    if (filePaths.has(file.path)) return false;
    filePaths.add(file.path);
  }
  if (!delta) {
    if (!session.selectedPaths.every((filePath) => filePaths.has(filePath))) return false;
    if (!session.queuedPaths.every((filePath) => filePaths.has(filePath))) return false;
    if (session.focusedPath && !filePaths.has(session.focusedPath)) return false;
  }
  return true;
}

function mediaPathBelongsToSessionSource(filePath: string, sourcePath: string | null, totalFiles: number): boolean {
  const sourceRoot = sourcePath ? path.resolve(sourcePath) : null;
  if (!sourceRoot || !path.isAbsolute(filePath)) return totalFiles === 0;
  const relative = path.relative(sourceRoot, path.resolve(filePath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function sessionUsesRegisteredMedia(session: AppSession): boolean {
  const delta = getSessionDeltaDescriptor(session);
  const totalFiles = delta?.totalFileCount ?? session.files.length;
  if (totalFiles !== scannedFilesByPath.size) return false;
  if (totalFiles > 0 && !session.sourcePath) return false;
  for (const file of session.files) {
    if (!scannedFilesByPath.has(file.path)
      || !mediaPathBelongsToSessionSource(file.path, session.sourcePath, totalFiles)) return false;
  }
  for (const filePath of session.selectedPaths) {
    if (!scannedFilesByPath.has(filePath)) return false;
  }
  for (const filePath of session.queuedPaths) {
    if (!scannedFilesByPath.has(filePath)) return false;
  }
  return !session.focusedPath || scannedFilesByPath.has(session.focusedPath);
}

function isMediaFileArray(value: unknown): value is MediaFile[] {
  return Array.isArray(value) && value.every(isMediaFileBasic);
}

function isSessionFileRegistrationRequest(value: unknown): value is SessionFileRegistrationRequest {
  if (!isRecord(value)
    || !isBoundedString(value.generation, MAX_SESSION_GENERATION_LENGTH)
    || !['begin', 'append', 'finalize'].includes(String(value.action))) return false;
  if (value.action === 'begin') {
    return Number.isSafeInteger(value.totalFiles)
      && Number(value.totalFiles) >= 0
      && Number(value.totalFiles) <= MAX_SESSION_FILE_COUNT
      && (value.restoreSessionId == null || isBoundedString(value.restoreSessionId, 256));
  }
  if (value.action === 'append') {
    return Number.isSafeInteger(value.offset)
      && Number(value.offset) >= 0
      && Array.isArray(value.files)
      && value.files.length > 0
      && value.files.length <= MAX_SESSION_REGISTRATION_CHUNK
      && value.files.every(isMediaFileBasic);
  }
  return true;
}

function isSessionRestorePageRequest(value: unknown): value is SessionRestorePageRequest {
  return isRecord(value)
    && isBoundedString(value.sessionId, 256)
    && /^[A-Za-z0-9._-]+$/.test(value.sessionId)
    && isBoundedString(value.generation, MAX_SESSION_GENERATION_LENGTH)
    && Number.isSafeInteger(value.offset)
    && Number(value.offset) >= 0
    && Number(value.offset) <= MAX_SESSION_FILE_COUNT
    && Number.isSafeInteger(value.limit)
    && Number(value.limit) >= 1
    && Number(value.limit) <= MAX_SESSION_RESTORE_PAGE;
}

function isSessionRestoreAbortRequest(value: unknown): value is SessionRestoreAbortRequest {
  return isRecord(value)
    && isBoundedString(value.sessionId, 256)
    && /^[A-Za-z0-9._-]+$/.test(value.sessionId)
    && isBoundedString(value.generation, MAX_SESSION_GENERATION_LENGTH);
}

function isCatalogBrowserQuery(value: unknown): value is CatalogBrowserQuery {
  if (value == null) return true;
  if (!isRecord(value)) return false;
  if (value.search != null && typeof value.search !== 'string') return false;
  if (value.sourcePath != null && typeof value.sourcePath !== 'string') return false;
  if (value.destinationPath != null && typeof value.destinationPath !== 'string') return false;
  if (value.camera != null && typeof value.camera !== 'string') return false;
  if (value.lens != null && typeof value.lens !== 'string') return false;
  if (value.visualHash != null && typeof value.visualHash !== 'string') return false;
  if (value.imported != null && !['any', 'imported', 'not-imported'].includes(String(value.imported))) return false;
  if (value.limit != null && !isNumber(value.limit)) return false;
  if (value.offset != null && !isNumber(value.offset)) return false;
  if (value.sortBy != null && !['lastSeenAt', 'lastImportedAt', 'name', 'size'].includes(String(value.sortBy))) return false;
  if (value.sortDirection != null && !['asc', 'desc'].includes(String(value.sortDirection))) return false;
  return true;
}

function isCatalogFaceSearchQuery(value: unknown): value is CatalogFaceSearchQuery {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.embedding)) return false;
  if (value.embedding.length > 32768 || value.embedding.length % 2 !== 0) return false;
  if (value.threshold != null && !isOptionalBoundedNumber(value.threshold, 0.1, 0.99)) return false;
  if (value.limit != null && !isOptionalBoundedNumber(value.limit, 1, 200)) return false;
  if (value.excludePaths != null && (!Array.isArray(value.excludePaths) || value.excludePaths.length > 1000 || !value.excludePaths.every((item) => typeof item === 'string'))) return false;
  return true;
}

function isFaceMetadataWritePayload(files: unknown, sessionId: unknown): files is MediaFile[] {
  return isMediaFileArray(files)
    && files.length <= 1000
    && files.every((file) => !!file.faceEmbedding || (file.faceEmbeddings?.length ?? 0) > 0)
    && (sessionId == null || typeof sessionId === 'string');
}

type IpcValidator = (args: unknown[]) => IpcErrorResponse | null;

function handleIpc(channel: string, handler: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown | Promise<unknown>, validator?: IpcValidator): void {
  ipcMain.handle(channel, async (event, ...args) => {
    const invalid = validator?.(args);
    if (invalid) return invalid;
    try {
      return await handler(event, ...args);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected IPC failure';
      log.error(`[ipc:${channel}]`, error);
      return ipcError('INTERNAL_ERROR', message);
    }
  });
}

function buildImportMetadata(settings: AppSettings): ImportConfig['metadata'] {
  const keywords = settings.metadataKeywords
    ?.split(/[\n,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const title = settings.metadataTitle?.trim();
  const caption = settings.metadataCaption?.trim();
  const creator = settings.metadataCreator?.trim();
  const copyright = settings.metadataCopyright?.trim();
  if (!keywords?.length && !title && !caption && !creator && !copyright) {
    return undefined;
  }
  return {
    keywords: keywords && keywords.length > 0 ? keywords : undefined,
    title: title || undefined,
    caption: caption || undefined,
    creator: creator || undefined,
    copyright: copyright || undefined,
  };
}

function buildWatermarkConfig(settings: AppSettings): ImportConfig['watermark'] {
  const mode = settings.watermarkMode ?? 'text';
  const text = settings.watermarkText?.trim();
  const imagePath = settings.watermarkImagePath?.trim();
  if (!settings.watermarkEnabled) return undefined;
  if (mode === 'image' && !imagePath) return undefined;
  if (mode === 'text' && !text) return undefined;
  return {
    enabled: true,
    mode,
    text: mode === 'text' ? text : undefined,
    imagePath: mode === 'image' ? imagePath : undefined,
    opacity: settings.watermarkOpacity ?? 0.3,
    positionLandscape: settings.watermarkPositionLandscape ?? 'bottom-right',
    positionPortrait: settings.watermarkPositionPortrait ?? settings.watermarkPositionLandscape ?? 'bottom-right',
    scale: settings.watermarkScale ?? 0.045,
  };
}

function conflictPolicyForSettings(settings: AppSettings): NonNullable<ImportConfig['conflictPolicy']> {
  if ((settings.sourceProfile === 'usb' || settings.sourceProfile === 'ssd') && settings.defaultConflictPolicy === 'skip') {
    return 'rename';
  }
  return settings.defaultConflictPolicy ?? 'rename';
}

function execFileAsync(
  file: string,
  args: string[],
  options: Parameters<typeof execFile>[2] = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

let scannedFiles: MediaFile[] = [];
let scannedFilesByPath = new Map<string, MediaFile>();
let latestRestorableSession: {
  id: string;
  sourcePath: string | null;
  files: MediaFile[];
  filesByPath: Map<string, MediaFile>;
} | null = null;
let latestRestorableSummary: AppSessionSummary | null = null;
let pendingSessionRegistration: {
  generation: string;
  totalFiles: number;
  nextOffset: number;
  restoreSessionId: string;
} | null = null;
interface PendingSessionRestore {
  generation: string;
  sessionId: string;
  updatedAt: string;
  totalFiles: number;
  nextOffset: number;
  files: MediaFile[];
  filesByPath: Map<string, MediaFile>;
  ownerWebContents: Electron.WebContents;
  ownerWebContentsId: number;
  ownerDestroyedListener: () => void;
  inFlight: boolean;
  leaseExpiresAt: number;
  leaseTimer: NodeJS.Timeout | null;
}
let pendingSessionRestore: PendingSessionRestore | null = null;

function clearPendingSessionRestore(
  expected?: PendingSessionRestore,
  preserveCatalogue = false,
): boolean {
  const pending = pendingSessionRestore;
  if (!pending || (expected && pending !== expected)) return false;
  pendingSessionRestore = null;
  if (pending.leaseTimer) {
    clearTimeout(pending.leaseTimer);
    pending.leaseTimer = null;
  }
  pending.ownerWebContents.removeListener('destroyed', pending.ownerDestroyedListener);
  if (!preserveCatalogue) {
    pending.files.length = 0;
    pending.filesByPath.clear();
  }
  return true;
}

function refreshPendingSessionRestoreLease(pending: PendingSessionRestore): boolean {
  if (pendingSessionRestore !== pending || pending.inFlight) return false;
  if (pending.leaseTimer) clearTimeout(pending.leaseTimer);
  pending.leaseExpiresAt = Date.now() + SESSION_RESTORE_LEASE_MS;
  pending.leaseTimer = setTimeout(() => {
    if (pendingSessionRestore === pending && Date.now() >= pending.leaseExpiresAt) {
      clearPendingSessionRestore(pending);
    }
  }, SESSION_RESTORE_LEASE_MS);
  pending.leaseTimer.unref?.();
  return true;
}

function currentPendingSessionRestore(): PendingSessionRestore | null {
  const pending = pendingSessionRestore;
  if (pending && !pending.inFlight && Date.now() >= pending.leaseExpiresAt) {
    clearPendingSessionRestore(pending);
    return null;
  }
  return pending;
}

function beginPendingSessionRestoreRead(pending: PendingSessionRestore): boolean {
  if (pendingSessionRestore !== pending || pending.inFlight) return false;
  pending.inFlight = true;
  pending.leaseExpiresAt = Number.POSITIVE_INFINITY;
  if (pending.leaseTimer) {
    clearTimeout(pending.leaseTimer);
    pending.leaseTimer = null;
  }
  return true;
}

function beginPendingSessionRestore(
  sender: Electron.WebContents,
  request: SessionRestorePageRequest,
  authority: AppSessionSummary,
): PendingSessionRestore {
  const pending: PendingSessionRestore = {
    generation: request.generation,
    sessionId: request.sessionId,
    updatedAt: authority.updatedAt,
    totalFiles: authority.stats.totalFiles,
    nextOffset: 0,
    files: [],
    filesByPath: new Map<string, MediaFile>(),
    ownerWebContents: sender,
    ownerWebContentsId: sender.id,
    ownerDestroyedListener: () => undefined,
    inFlight: false,
    leaseExpiresAt: 0,
    leaseTimer: null,
  };
  pending.ownerDestroyedListener = () => {
    clearPendingSessionRestore(pending);
  };
  pendingSessionRestore = pending;
  sender.once('destroyed', pending.ownerDestroyedListener);
  refreshPendingSessionRestoreLease(pending);
  return pending;
}

function sessionRestoreSender(event: Electron.IpcMainInvokeEvent): Electron.WebContents | null {
  const sender = event.sender;
  return Number.isSafeInteger(sender?.id) && !sender.isDestroyed() ? sender : null;
}
export interface RendererSessionFlushResult {
  acknowledged: boolean;
  success: boolean;
  message?: string;
}

const pendingSessionFlushAcks = new Map<string, (result: RendererSessionFlushResult) => void>();
let sessionFlushSequence = 0;
let scanEventGeneration = 0;
let knownVolumePaths = new Set<string>();
type QueuedAutoImport = {
  volume: Volume;
  destRoot?: string;
  requireGlobalAutoImport?: boolean;
  autoEject?: boolean;
};

let autoImportQueue: QueuedAutoImport[] = [];
let autoImportRunning = false;
let currentAutoImportPath: string | null = null;
let lastUpdateState: UpdateState | null = null;
let configuredFeedUrl: string | null = null;
let autoUpdaterReady = false;
let downloadedInstallerPath: string | null = null;
let downloadedInstallerVersion: string | null = null;
let downloadedUpdateKind: 'installer' | 'native' | null = null;
let ftpSyncAbort: AbortController | null = null;
let ftpSyncRunning = false;
let ftpSyncTimer: NodeJS.Timeout | null = null;
let lastFtpSyncStatus: FtpSyncStatus = {
  state: 'idle',
  stage: 'idle',
  message: 'FTP sync is idle.',
};
let watchFolderManager: WatchFolderManager | null = null;
let catalogService: Promise<CatalogService> | null = null;
let sessionStoreService: Promise<SessionStoreService> | null = null;
let catalogFaceMetadataWriteChain: Promise<unknown> = Promise.resolve();
// A user-requested privacy purge is a durable boundary, not just a one-shot
// delete. Renderer work that was already debounced or structured-cloned can
// arrive after the purge completes, so keep subject/face persistence closed
// until the user explicitly starts a new scan or a valid face-analysis request
// recreates that data.
let localFaceDataPersistenceBlocked = false;
let localFaceDataPurgeBarrier: Promise<void> | null = null;

async function reopenLocalFaceDataPersistence(): Promise<void> {
  // More than one Clear request may be serialized. Follow the live barrier,
  // not just the one observed on entry, so a scan/analysis cannot reopen in
  // the gap between two consecutive purge transactions.
  while (localFaceDataPurgeBarrier) {
    await localFaceDataPurgeBarrier;
  }
  localFaceDataPersistenceBlocked = false;
}
let previewCacheLifecycle: CacheLifecycleReport | null = null;
let persistentServicesClosed = false;
let persistentShutdownInProgress = false;

export function isPersistentShutdownInProgress(): boolean {
  return persistentShutdownInProgress;
}

async function closePersistentServices(): Promise<void> {
  if (persistentServicesClosed) return;
  persistentServicesClosed = true;
  clearPendingSessionRestore();
  const closeTasks: Array<Promise<void>> = [];
  if (catalogService) closeTasks.push(catalogService.then((service) => service.close()));
  if (sessionStoreService) closeTasks.push(sessionStoreService.then((service) => service.close()));
  closeTasks.push(closeFaceCache());
  closeTasks.push(disposeFaceEngine());
  closeTasks.push(drainFileScannerBackground());
  await Promise.allSettled(closeTasks);
  await shutdownOrtRuntime();
  catalogService = null;
  sessionStoreService = null;
}

async function runPreviewCacheMaintenance(): Promise<CacheLifecycleReport> {
  previewCacheLifecycle = await maintainPreviewCache(await getPreviewCacheDirectory());
  return previewCacheLifecycle;
}

function getCatalogService(): Promise<CatalogService> {
  catalogService ??= openCatalog(path.join(app.getPath('userData'), 'catalog'));
  return catalogService;
}

function getSessionStoreService(): Promise<SessionStoreService> {
  sessionStoreService ??= openSessionStore(getSessionsDir());
  return sessionStoreService;
}

const UPDATE_ALLOWED_HOSTS = new Set([
  'keptra.z2hs.au',
  'updates.keptra.z2hs.au',
  'admin.keptra.z2hs.au',
  'github.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const UPDATE_ALLOWED_SCHEMES = new Set(['https:']);
const UPDATE_DIAGNOSTIC_ENDPOINTS: AppDiagnosticsSnapshot['endpoints'] = [
  { url: 'https://keptra.z2hs.au/api/v1/app/update', role: 'primary' },
  { url: 'https://updates.keptra.z2hs.au/api/v1/app/update', role: 'fallback' },
  { url: 'https://culler.z2hs.au/api/v1/app/update', role: 'legacy' },
  { url: 'https://updates.culler.z2hs.au/api/v1/app/update', role: 'legacy' },
];

function logUpdateDiagnostic(event: string, details: Record<string, unknown>) {
  console.info('[updates-ipc]', JSON.stringify({ event, ...details }));
}

function isAllowlistedUpdateUrl(value?: unknown): boolean {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    if (!UPDATE_ALLOWED_SCHEMES.has(parsed.protocol) || !UPDATE_ALLOWED_HOSTS.has(parsed.hostname)) {
      return false;
    }
    if (parsed.hostname === 'github.com') {
      return /^\/[^/]+\/[^/]+\/releases\/download\//.test(parsed.pathname);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveRedirectUrl(currentUrl: string, location: string | null): string | null {
  if (!location) return null;
  try {
    return new URL(location, currentUrl).toString();
  } catch {
    return null;
  }
}

function getSettingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function getLegacySettingsPath(): string {
  return path.join(app.getPath('appData'), 'Photo Importer', 'settings.json');
}

function getLedgersDir(): string {
  return path.join(app.getPath('userData'), 'import-ledgers');
}

function getSessionsDir(): string {
  return path.join(app.getPath('userData'), 'sessions');
}

function getUpdateMetadataPath(): string {
  return path.join(app.getPath('userData'), 'update-metadata.json');
}

function getUpdatesCachePath(): string {
  return path.join(app.getPath('userData'), 'updates');
}

function getDiagnosticsDir(): string {
  return path.join(app.getPath('userData'), 'diagnostics');
}

function getBenchmarkOutputDir(): string {
  return path.resolve(process.cwd(), 'artifacts', 'benchmarks');
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

async function walkFiles(dirPath: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkFiles(entryPath));
      return;
    }
    if (entry.isFile()) files.push(entryPath);
  }));
  return files;
}

async function runSmokeBenchmark(): Promise<{ ok: boolean; outPath: string; files: number; bytes: number; records: number; error?: string }> {
  const fixtureDir = path.resolve(process.cwd(), 'fixtures', 'smoke');
  const outDir = getBenchmarkOutputDir();
  const outPath = path.join(outDir, 'smoke.jsonl');
  await mkdir(outDir, { recursive: true });

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const records: Array<Record<string, unknown>> = [];
  const mark = (phase: string, status: string, extra: Record<string, unknown> = {}) => {
    records.push({
      at: new Date().toISOString(),
      runId,
      suite: 'smoke-fixtures',
      phase,
      status,
      ...extra,
    });
  };

  try {
    mark('run', 'started');
    const discoverStart = performance.now();
    const files = await Promise.all((await walkFiles(fixtureDir)).map(async (filePath) => {
      const info = await stat(filePath);
      return {
        path: path.relative(process.cwd(), filePath),
        bytes: info.size,
        ext: path.extname(filePath).toLowerCase() || '(none)',
      };
    }));
    mark('discover', 'completed', {
      files: files.length,
      wallMs: roundMs(performance.now() - discoverStart),
    });

    const aggregateStart = performance.now();
    const extensionMix = Object.fromEntries(
      [...new Set(files.map((file) => file.ext))].sort().map((ext) => [
        ext,
        files.filter((file) => file.ext === ext).length,
      ]),
    );
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    mark('aggregate', 'completed', {
      bytes,
      extensionMix,
      wallMs: roundMs(performance.now() - aggregateStart),
    });

    const wallMs = roundMs(performance.now() - start);
    const summary = {
      at: startedAt,
      runId,
      suite: 'smoke-fixtures',
      phase: 'summary',
      status: 'completed',
      files: files.length,
      bytes,
      extensionMix,
      wallMs,
      p50Ms: wallMs,
      p95Ms: wallMs,
      cacheHitRate: null,
      provider: getActualExecutionProvider(),
      faceConcurrency: faceSemaphoreSlots,
      previewConcurrency: previewConcurrencyByVariant.preview,
    };
    mark('run', 'completed', { files: files.length, bytes, wallMs });
    const outputRecords = [...records, summary];
    await writeFile(outPath, outputRecords.map((record) => JSON.stringify(record)).join('\n') + '\n', { encoding: 'utf8', flag: 'a' });
    return { ok: true, outPath, files: files.length, bytes, records: outputRecords.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Smoke benchmark failed.';
    mark('run', 'failed', { error: message, wallMs: roundMs(performance.now() - start) });
    await writeFile(outPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n', { encoding: 'utf8', flag: 'a' });
    return { ok: false, outPath, files: 0, bytes: 0, records: records.length, error: message };
  }
}

async function runImportDiskBenchmark(query: ImportBenchmarkQuery): Promise<ImportBenchmarkResult> {
  const destRoot = path.resolve(path.normalize(query.destRoot));
  const minimumSampleBytes = 4 * 1024 * 1024;
  const maximumSampleBytes = 64 * 1024 * 1024;
  const sampleBytes = Math.round(Math.max(
    minimumSampleBytes,
    Math.min(maximumSampleBytes, Math.max(query.totalBytes * 0.02, 16 * 1024 * 1024)),
  ));
  const tempDir = path.join(app.getPath('temp'), 'keptra-import-benchmark');
  const sourcePath = path.join(tempDir, `sample-${process.pid}-${Date.now()}.bin`);
  const destPath = path.join(destRoot, `.keptra-benchmark-${process.pid}-${Date.now()}.bin`);
  const chunk = Buffer.alloc(1024 * 1024, 0xa5);
  if (!destPath.startsWith(destRoot.endsWith(path.sep) ? destRoot : `${destRoot}${path.sep}`)) {
    return {
      ok: false,
      destRoot,
      sampleBytes,
      wallMs: 0,
      measuredMbps: 0,
      rawCopyEtaSeconds: 0,
      error: 'Benchmark destination resolved outside the selected folder.',
    };
  }

  try {
    await mkdir(tempDir, { recursive: true });
    await mkdir(destRoot, { recursive: true });
    const handle = await open(sourcePath, 'w');
    try {
      let remaining = sampleBytes;
      while (remaining > 0) {
        const writeSize = Math.min(chunk.length, remaining);
        await handle.write(chunk, 0, writeSize);
        remaining -= writeSize;
      }
    } finally {
      await handle.close();
    }

    const start = performance.now();
    await copyFile(sourcePath, destPath);
    const wallMs = Math.max(0.01, roundMs(performance.now() - start));
    const info = await stat(destPath);
    const measuredMbps = roundMs((info.size / (1024 * 1024)) / (wallMs / 1000));
    const rawCopyEtaSeconds = measuredMbps > 0
      ? roundMs(query.totalBytes / (measuredMbps * 1024 * 1024))
      : 0;

    return {
      ok: true,
      destRoot,
      sampleBytes: info.size,
      wallMs,
      measuredMbps,
      rawCopyEtaSeconds,
    };
  } catch (error) {
    return {
      ok: false,
      destRoot,
      sampleBytes,
      wallMs: 0,
      measuredMbps: 0,
      rawCopyEtaSeconds: 0,
      error: error instanceof Error ? error.message : 'Import benchmark failed.',
    };
  } finally {
    await rm(destPath, { force: true }).catch(() => undefined);
    await rm(sourcePath, { force: true }).catch(() => undefined);
  }
}

async function getDirectoryStats(dirPath: string): Promise<{ files: number; bytes: number; missing?: boolean }> {
  let files = 0;
  let bytes = 0;
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        return;
      }
      if (entry.isFile()) {
        files++;
        const info = await stat(entryPath);
        bytes += info.size;
      }
    }));
  }
  try {
    await walk(dirPath);
  } catch {
    return { files: 0, bytes: 0, missing: true };
  }
  return { files, bytes };
}

async function getModelResourceStatus(): Promise<MacFirstRunDoctor['resources']> {
  const resourcesPath = process.resourcesPath;
  const models = ['version-RFB-640.onnx', 'face_recognition_sface_2021dec.onnx', 'ssd_mobilenet_v1_12.onnx'];
  return {
    resourcesPath,
    onnxRuntimeNode: await stat(path.join(resourcesPath, 'onnxruntime-node', 'dist', 'index.js')).then(() => true).catch(() => false),
    models: await Promise.all(models.map(async (name) => {
      const modelPath = path.join(resourcesPath, 'models', name);
      const info = await stat(modelPath).catch(() => null);
      return { name, exists: !!info, bytes: info?.size };
    })),
  };
}

async function persistImportLedger(
  config: ImportConfig,
  result: ImportResult,
  writer = new ImportLedgerWriter(getLedgersDir(), config),
): Promise<ImportLedger> {
  return writer.finalize(result);
}

async function readLatestImportLedger(): Promise<ImportLedger | null> {
  return readLatestImportLedgerFile(getLedgersDir());
}

async function writePostImportLightroomHandoff(config: ImportConfig, ledger: ImportLedger): Promise<ImportResult['lightroomHandoff'] | undefined> {
  const settings = await loadSettings();
  if (!settings.autoLightroomHandoff || !scannedFiles.length) return undefined;
  return writeLightroomHandoff(scannedFiles, {
    config,
    ledger,
    outputRoot: config.destRoot,
    source: 'post-import',
  });
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readCatalogStatsForHealth(): Promise<ImportHealthSummary['catalog']> {
  try {
    return (await getCatalogService()).getStats();
  } catch (error) {
    log.warn('[health] catalog stats unavailable', error);
    return null;
  }
}

async function buildImportHealthSummary(): Promise<ImportHealthSummary> {
  const [settings, latestLedger, catalog] = await Promise.all([
    loadSettings(),
    readLatestImportLedger(),
    readCatalogStatsForHealth(),
  ]);
  const retryableItems = latestLedger?.items.filter((item) => item.status === 'failed' || item.status === 'pending') ?? [];
  const failed = latestLedger?.failed ?? latestLedger?.items.filter((item) => item.status === 'failed').length ?? 0;
  const pending = latestLedger?.pending ?? latestLedger?.items.filter((item) => item.status === 'pending').length ?? 0;
  const imported = latestLedger?.imported ?? 0;
  const lastImportState: ImportHealthSummary['lastImport']['state'] = !latestLedger
    ? 'none'
    : failed > 0 && imported === 0
      ? 'failed'
      : failed + pending > 0
        ? 'attention'
        : 'healthy';

  const checksumVerified = latestLedger?.checksumVerified ?? 0;
  const checksumExpected = latestLedger?.imported ?? 0;
  const checksumAvailable = typeof latestLedger?.checksumVerified === 'number';
  const checksumEnabled = !!settings.verifyChecksums || checksumAvailable;
  const checksumStatus: ImportHealthSummary['checksum']['status'] = !checksumEnabled
    ? 'disabled'
    : !latestLedger
      ? 'unavailable'
      : checksumExpected === 0
        ? 'missing'
        : checksumVerified >= checksumExpected
          ? 'verified'
          : checksumVerified > 0
            ? 'partial'
            : 'missing';

  const backupTargets = latestLedger?.items.filter((item) => item.backupFullPath) ?? [];
  const copiedBackups = backupTargets.filter((item) => item.status === 'imported' || item.status === 'verified').length;
  const failedBackups = backupTargets.filter((item) => item.status === 'failed' && /backup/i.test(item.error ?? '')).length;
  const backupEnabled = !!settings.backupDestRoot || backupTargets.length > 0;
  const backupStatus: ImportHealthSummary['backup']['status'] = !backupEnabled
    ? 'disabled'
    : !latestLedger
      ? 'unavailable'
      : failedBackups > 0
        ? 'attention'
        : backupTargets.length > 0 && copiedBackups < backupTargets.length
          ? 'partial'
          : 'ok';

  const ftpEnabled = !!settings.ftpDestEnabled || !!settings.ftpSync?.enabled;
  const normalizedWatchFolders = normalizeWatchFolders(settings.watchFolders ?? []);
  const watchFolderStatuses = await Promise.all(normalizedWatchFolders.map(async (folder) => {
    const exists = folder.enabled ? await pathExists(folder.path) : false;
    const needsDestination = folder.enabled && folder.autoImport && !(folder.destination || folder.destRoot);
    const status: ImportHealthSummary['watchFolders']['folders'][number]['status'] = !folder.enabled
      ? 'disabled'
      : !exists
        ? 'missing'
        : needsDestination
          ? 'needs-destination'
          : 'ready';
    return {
      id: folder.id,
      label: folder.label,
      path: folder.path,
      enabled: folder.enabled,
      autoScan: folder.autoScan,
      autoImport: folder.autoImport,
      exists,
      status,
      lastTriggeredAt: folder.lastTriggeredAt,
      lastImportedAt: folder.lastImportedAt,
    };
  }));
  const triggeredDates = watchFolderStatuses
    .map((folder) => folder.lastTriggeredAt)
    .filter((value): value is string => !!value)
    .sort();

  return {
    generatedAt: new Date().toISOString(),
    latestLedger,
    lastImport: {
      state: lastImportState,
      createdAt: latestLedger?.createdAt,
      sourcePath: latestLedger?.sourcePath,
      destRoot: latestLedger?.destRoot,
      totalFiles: latestLedger?.totalFiles ?? 0,
      imported,
      skipped: latestLedger?.skipped ?? 0,
      failed,
      pending,
      totalBytes: latestLedger?.totalBytes ?? 0,
      durationMs: latestLedger?.durationMs ?? 0,
    },
    retryableItems,
    checksum: {
      enabled: checksumEnabled,
      status: checksumStatus,
      verified: checksumVerified,
      expected: checksumExpected,
    },
    backup: {
      enabled: backupEnabled,
      status: backupStatus,
      targetRoot: settings.backupDestRoot || undefined,
      copied: copiedBackups,
      failed: failedBackups,
      totalTargets: backupTargets.length,
    },
    ftp: {
      enabled: ftpEnabled,
      status: ftpEnabled ? lastFtpSyncStatus.state : 'disabled',
      stage: lastFtpSyncStatus.stage,
      message: ftpEnabled ? lastFtpSyncStatus.message : 'FTP workflow is disabled.',
      lastRunAt: lastFtpSyncStatus.lastRunAt,
      lastSuccessAt: lastFtpSyncStatus.lastSuccessAt,
      imported: lastFtpSyncStatus.imported,
      skipped: lastFtpSyncStatus.skipped,
      errors: lastFtpSyncStatus.errors,
    },
    catalog,
    watchFolders: {
      total: watchFolderStatuses.length,
      enabled: watchFolderStatuses.filter((folder) => folder.enabled).length,
      active: watchFolderStatuses.filter((folder) => folder.enabled && (folder.autoScan || folder.autoImport)).length,
      autoScan: watchFolderStatuses.filter((folder) => folder.enabled && folder.autoScan).length,
      autoImport: watchFolderStatuses.filter((folder) => folder.enabled && folder.autoImport).length,
      missing: watchFolderStatuses.filter((folder) => folder.status === 'missing').length,
      needsDestination: watchFolderStatuses.filter((folder) => folder.status === 'needs-destination').length,
      lastTriggeredAt: triggeredDates.at(-1),
      folders: watchFolderStatuses,
    },
  };
}

async function applyCatalogScanMemory(sourcePath: string, scanId: string): Promise<number> {
  catalogService ??= openCatalog(path.join(app.getPath('userData'), 'catalog'));
  const db = await catalogService;
  const { duplicateCandidates } = await db.upsertMediaFiles(scannedFiles, sourcePath);
  const byPath = new Map(duplicateCandidates.map((candidate) => [candidate.sourcePath, candidate]));
  let marked = 0;
  for (const file of scannedFiles) {
    const candidate = byPath.get(file.path);
    if (!candidate) continue;
    marked++;
    // Catalog matches are history, not a collision in the currently selected
    // output folder. The renderer keeps the catalog badge but leaves the file
    // eligible for a different destination.
    file.duplicate = false;
    file.duplicateMemory = {
      kind: candidate.importedCount > 0 ? 'previous-import' : 'same-visual',
      matchedPath: candidate.matchedPaths[0] ?? file.path,
      importedAt: candidate.lastImportedAt,
    };
    sendToRenderer(IPC.SCAN_DUPLICATE, scanId, file.path, file.duplicateMemory);
  }
  return marked;
}

async function recordCatalogImport(config: ImportConfig, result: ImportResult): Promise<void> {
  if (!result.ledgerId || !result.ledgerItems?.length) return;
  catalogService ??= openCatalog(path.join(app.getPath('userData'), 'catalog'));
  const db = await catalogService;
  await db.recordImportLedgerItems(result.ledgerId, result.ledgerItems, { sessionId: config.sourcePath });
}

let lastSavedSessionIdSetting = '';

async function persistAppSession(session: AppSession): Promise<AppSession> {
  const store = await getSessionStoreService();
  const saved = await store.save(session);
  if (lastSavedSessionIdSetting !== session.id) {
    await saveSettings({ lastSessionId: session.id });
    lastSavedSessionIdSetting = session.id;
  }
  return saved;
}

async function readLatestAppSession(): Promise<AppSession | null> {
  const store = await getSessionStoreService();
  const session = await store.readLatest();
  latestRestorableSummary = session ? {
    id: session.id,
    updatedAt: session.updatedAt,
    sourcePath: session.sourcePath,
    destRoot: session.destRoot,
    filter: session.filter,
    focusedPath: session.focusedPath,
    importLedgerId: session.importLedgerId,
    stats: session.stats,
  } : null;
  latestRestorableSession = session ? {
    id: session.id,
    sourcePath: session.sourcePath,
    files: session.files,
    filesByPath: new Map(session.files.map((file) => [file.path, file])),
  } : null;
  return session;
}

async function readLatestAppSessionSummary(): Promise<AppSessionSummary | null> {
  const summary = await (await getSessionStoreService()).readLatestSummary();
  if (!summary || latestRestorableSummary?.id !== summary.id || latestRestorableSummary.updatedAt !== summary.updatedAt) {
    latestRestorableSession = null;
    clearPendingSessionRestore();
  }
  latestRestorableSummary = summary;
  return summary;
}

async function readSettingsData(): Promise<string> {
  const currentPath = getSettingsPath();
  try {
    return await readFile(currentPath, 'utf-8');
  } catch (currentError) {
    const legacyPath = getLegacySettingsPath();
    if (legacyPath !== currentPath) {
      try {
        return await readFile(legacyPath, 'utf-8');
      } catch {
        // Fall through to the original error so first-run behavior stays the same.
      }
    }
    throw currentError;
  }
}

const DEFAULT_SETTINGS: AppSettings = {
  lastDestination: '',
  skipDuplicates: true,
  saveFormat: 'original',
  jpegQuality: 90,
  folderPreset: 'date-flat',
  customPattern: '{YYYY}-{MM}-{DD}/{filename}',
  theme: 'dark',
  experienceMode: 'simple',
  separateProtected: false,
  protectedFolderName: '_Protected',
  backupDestRoot: '',
  ftpConfig: {
    host: '',
    port: 21,
    user: '',
    password: '',
    secure: false,
    remotePath: '/DCIM',
  },
  ftpDestEnabled: false,
  ftpDestConfig: {
    host: '',
    port: 21,
    user: '',
    password: '',
    secure: false,
    remotePath: '/Keptra',
  },
  ftpSync: {
    enabled: false,
    runOnLaunch: true,
    intervalMinutes: 15,
    localDestRoot: '',
    reuploadToFtpDest: false,
  },
  autoEject: false,
  playSoundOnComplete: false,
  completeSoundPath: '',
  openFolderOnComplete: false,
  autoLightroomHandoff: false,
  verifyChecksums: false,
  sourceProfile: 'auto',
  watchFolders: [],
  lastSessionId: '',
  defaultConflictPolicy: 'rename',
  conflictFolderName: '_Conflicts',
  autoImport: false,
  autoImportDestRoot: '',
  autoImportPromptSeen: false,
  firstRunWizardSeen: false,
  burstGrouping: true,
  burstWindowSec: 2,
  normalizeExposure: false,
  exposureMaxStops: 2,
  exposureAdjustmentStep: 0.33,
  whiteBalanceTemperature: 0,
  whiteBalanceTint: 0,
  eventMode: 'general',
  scheduleCsvPath: '',
  scheduleSheetUrl: '',
  cullConfidence: 'balanced',
  groupPhotoEveryoneGood: false,
  keeperQuota: 'best-1',
  metadataKeywords: '',
  metadataTitle: '',
  metadataCaption: '',
  metadataCreator: '',
  metadataCopyright: '',
  watermarkEnabled: false,
  watermarkMode: 'text',
  watermarkText: '',
  watermarkImagePath: '',
  watermarkOpacity: 0.3,
  watermarkPositionLandscape: 'bottom-right',
  watermarkPositionPortrait: 'bottom-right',
  watermarkScale: 0.045,
  autoStraighten: true,
  // Performance optimizations
  gpuFaceAcceleration: true,    // Enable GPU by default if available
  gpuDeviceId: -1,              // -1 = DirectML default adapter
  gpuStressStreams: 8,
  rawPreviewCache: true,        // Cache RAW previews by default
  cpuOptimization: false,       // Disabled by default (only enable for older CPUs)
  rawPreviewQuality: 70,        // 70% JPEG quality for RAW previews
  reviewFaceAnalysis: true,
  // Similar-face embeddings remain opt-in: they are local and purgeable, but
  // the exact SFace weight does not publish sufficiently precise training-set
  // lineage to justify silently enabling biometric grouping for new users.
  reviewFaceMatching: false,
  faceMatchingConsentVersion: '',
  reviewPersonDetection: true,
  reviewVisualDuplicates: true,
  jobPresets: [],
  selectionSets: [],
  licenseKey: '',
  licenseActivationCode: '',
  licenseStatus: { valid: false, message: 'No license activated.' },
  perfTier: 'auto',
  performancePromptSeenVersion: '',
  fastKeeperMode: false,
  autoSpeedMode: false,
  superSpeedMode: true,
  aiReviewEnabled: true,
  previewConcurrency: 3,
  faceConcurrency: 2,
  viewOverlayPreferences: { ...DEFAULT_VIEW_OVERLAY_PREFERENCES },
};

// ---------------------------------------------------------------------------
// Face analysis semaphore — module-level so loadSettings can initialise it
// ---------------------------------------------------------------------------
let faceSemaphoreSlots = 1;
const faceJobScheduler = new FaceJobScheduler(faceSemaphoreSlots);
// Beyond 16 whole-photo jobs the CPU decode/person stages are oversubscribed
// and measured throughput falls even on a fast DirectML GPU.
const FACE_CONCURRENCY_HARD_MAX = 16;

// Incremented on every SCAN_START so in-flight semaphore waiters from the
// previous source can detect they've been superseded and bail out early.
let faceQueueGeneration = 0;

/** Call on SCAN_START to immediately drain all queued (not yet running) face jobs. */
function cancelPendingFaceJobs(): void {
  faceQueueGeneration++;
  faceJobScheduler.cancelQueuedBeforeGeneration(faceQueueGeneration, STALE_FACE_JOB);
  cancelActiveFacePreprocessing();
  // Active jobs may already be inside ORT after leaving the killable decode
  // worker. Resetting the engine rejects their generation-scoped circuits
  // immediately, releases scheduler leases in their `finally`, and prevents an
  // old-source native failure from poisoning the new source's session. Native
  // release itself is bounded and stale loaders are generation-guarded.
  void disposeFaceEngine().catch((error) => {
    log.warn('[face-analysis] active generation reset failed', error);
  });
}

const STALE_FACE_JOB = 'stale-face-job';

function clampFaceConcurrency(n: unknown, max: unknown = FACE_CONCURRENCY_HARD_MAX): number {
  const maxValue = isNumber(max) ? max : FACE_CONCURRENCY_HARD_MAX;
  const safeMax = Math.max(1, Math.min(FACE_CONCURRENCY_HARD_MAX, Math.round(maxValue)));
  const requested = isNumber(n) ? n : safeMax;
  return Math.max(1, Math.min(safeMax, Math.round(requested)));
}

function resolveFaceConcurrency(settings: Pick<AppSettings, 'perfTier' | 'faceConcurrency'>, profile = detectDeviceTier(
  settings.perfTier && settings.perfTier !== 'auto' ? settings.perfTier : undefined,
)): number {
  const requested = isNumber(settings.faceConcurrency) ? settings.faceConcurrency : undefined;
  const profileMax = profile.faceConcurrency;
  if ((!settings.perfTier || settings.perfTier === 'auto') && (requested ?? 0) <= 1) {
    return clampFaceConcurrency(profileMax, profileMax);
  }
  return clampFaceConcurrency(requested ?? profileMax, profileMax);
}

function setFaceConcurrency(n: number): void {
  faceSemaphoreSlots = clampFaceConcurrency(n);
  faceJobScheduler.setSlots(faceSemaphoreSlots);
  configureFaceThroughput(faceSemaphoreSlots);
}

async function acquireFaceSemaphore(gen: number, profile: FaceAnalysisProfile): Promise<() => void> {
  if (gen !== faceQueueGeneration) throw new Error(STALE_FACE_JOB);
  const release = await faceJobScheduler.acquire(profile, gen);
  if (gen !== faceQueueGeneration) {
    release();
    throw new Error(STALE_FACE_JOB);
  }
  return release;
}

// Preview generation can read RAW files and return large base64 strings over
// IPC. Keep detail previews single-file and thumbnail previews bounded so UI
// clicks, progress, and settings IPC are not starved by a preview burst.
const previewActiveByVariant: Record<'preview' | 'detail', number> = { preview: 0, detail: 0 };
type QueuedPreview = { background: boolean; start: () => void };
const previewQueueByVariant: Record<'preview' | 'detail', QueuedPreview[]> = { preview: [], detail: [] };

function takeQueuedPreview(variant: 'preview' | 'detail'): (() => void) | undefined {
  const queue = previewQueueByVariant[variant];
  const wanted = queue.findIndex((entry) => !entry.background);
  return queue.splice(Math.max(0, wanted), 1)[0]?.start;
}

const PREVIEW_CONCURRENCY_HARD_MAX = 12;
// With sharp, detail decodes run on libvips worker threads instead of a
// per-file process spawn, so a second in-flight detail preview no longer
// risks starving UI IPC.
const previewConcurrencyByVariant: Record<'preview' | 'detail', number> = {
  preview: 3,
  detail: isSharpAvailable() ? 2 : 1,
};

function clampPreviewConcurrency(n: unknown, fallback = 1): number {
  const requested = isNumber(n) ? n : fallback;
  return Math.max(1, Math.min(PREVIEW_CONCURRENCY_HARD_MAX, Math.round(requested)));
}

function clampRawPreviewQuality(n: unknown, fallback = DEFAULT_SETTINGS.rawPreviewQuality ?? 70): number {
  const requested = isNumber(n) ? n : fallback;
  return Math.max(30, Math.min(100, Math.round(requested)));
}

/**
 * Win32_VideoController/WMI enumeration order is not the DirectML/DXGI device
 * order. Until the runtime exposes a stable LUID mapping, a persisted display
 * index must never be forwarded as an ONNX DirectML deviceId. The driver's
 * default adapter is both safe and benchmarked by the face engine at startup.
 */
function safeGpuDeviceId(): -1 {
  return -1;
}

function applyRuntimeSettings(settings: AppSettings): void {
  configureGpuAcceleration(settings.gpuFaceAcceleration ?? true);
  configureGpuDevice(undefined);
  configureCpuOptimization(settings.cpuOptimization ?? false);
  configureFaceFeatureOptions({
    faceMatching: settings.reviewFaceMatching === true &&
      settings.faceMatchingConsentVersion === 'local-similarity-v1',
    personDetection: settings.reviewPersonDetection ?? true,
  });
  setRawPreviewQuality(clampRawPreviewQuality(settings.rawPreviewQuality));
  setRawPreviewCache(settings.rawPreviewCache ?? true);
  setFaceConcurrency(settings.faceConcurrency ?? 1);
  setPreviewConcurrency(settings.previewConcurrency ?? 2);
  // Pose estimation auto-enables for sports event modes; the engine is still a
  // no-op unless the optional MoveNet model is installed (isPoseAnalysisEnabled).
  configurePoseAnalysis(isSportsEventMode(settings.eventMode));
}

function resolvePreviewConcurrency(
  settings: Pick<AppSettings, 'perfTier' | 'previewConcurrency'>,
  profile = detectDeviceTier(settings.perfTier && settings.perfTier !== 'auto' ? settings.perfTier : undefined),
): number {
  return clampPreviewConcurrency(settings.previewConcurrency, profile.previewConcurrency);
}

function releasePreviewSlot(variant: 'preview' | 'detail'): void {
  previewActiveByVariant[variant] = Math.max(0, previewActiveByVariant[variant] - 1);
  if (previewQueueByVariant[variant].length > 0 && previewActiveByVariant[variant] < previewConcurrencyByVariant[variant]) {
    previewActiveByVariant[variant]++;
    takeQueuedPreview(variant)?.();
  }
}

function setPreviewConcurrency(n: number): void {
  previewConcurrencyByVariant.preview = clampPreviewConcurrency(n);
  while (
    previewQueueByVariant.preview.length > 0 &&
    previewActiveByVariant.preview < previewConcurrencyByVariant.preview
  ) {
    previewActiveByVariant.preview++;
    takeQueuedPreview('preview')?.();
  }
}

function getPreviewQueueDiagnostics(): AppDiagnosticsSnapshot['performance']['previewQueue'] {
  return {
    preview: {
      active: previewActiveByVariant.preview,
      queued: previewQueueByVariant.preview.length,
      slots: previewConcurrencyByVariant.preview,
    },
    detail: {
      active: previewActiveByVariant.detail,
      queued: previewQueueByVariant.detail.length,
      slots: previewConcurrencyByVariant.detail,
    },
  };
}

async function acquirePreviewSlot(variant: 'preview' | 'detail', background: boolean): Promise<void> {
  if (previewActiveByVariant[variant] < previewConcurrencyByVariant[variant]) {
    previewActiveByVariant[variant]++;
    return;
  }
  await new Promise<void>((resolve) => previewQueueByVariant[variant].push({ background, start: resolve }));
}

// URL served by the keptra-preview protocol. `v` embeds source identity and
// the current preview quality so Chromium's HTTP cache naturally invalidates
// when the file or quality changes.
function previewProtocolUrl(filePath: string, variant: 'preview' | 'detail' | 'full' | 'thumb'): string {
  const file = scannedFilesByPath.get(filePath);
  const version = `${file?.size ?? 0}-${file?.sourceModifiedAtMs ?? 0}-q${getRawPreviewQualitySetting()}${variant === 'preview' ? `-w${getPreviewWidthSetting()}` : ''}`;
  return `${PREVIEW_PROTOCOL_SCHEME}://media/?path=${encodeURIComponent(filePath)}&variant=${variant}&v=${encodeURIComponent(version)}`;
}

// Streams preview JPEGs to <img> tags without base64 or IPC payloads. The
// renderer holds only URL strings; Chromium fetches, caches, and decodes the
// bytes off the main thread. ACAO lets canvas readback (histograms, face
// crops) work with crossOrigin="anonymous" images.
function registerPreviewProtocol(): void {
  protocol.handle(PREVIEW_PROTOCOL_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      const filePath = url.searchParams.get('path') ?? '';
      const variantParam = url.searchParams.get('variant');
      if (!filePath || !scannedFilesByPath.has(filePath)) {
        return new Response('Not found', { status: 404 });
      }
      const headers = {
        'Content-Type': 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, max-age=3600',
      };
      if (variantParam === 'thumb') {
        // Grid thumbnails: mem-cache/disk-cache hit in the common case; a
        // bounded lane in exif-parser guards regeneration stampedes.
        const payload = await getThumbnailPayload(filePath);
        if (!payload) return new Response('Thumbnail unavailable', { status: 404 });
        const body = payload.kind === 'buffer' ? payload.buffer : await readFile(payload.diskPath);
        return new Response(new Uint8Array(body), { headers });
      }
      if (variantParam === 'full') {
        const payload = await getFullResolutionPayload(filePath);
        if (!payload) return new Response('Full resolution unavailable', { status: 404 });
        const body = payload.kind === 'buffer' ? payload.buffer : await readFile(payload.diskPath);
        // Tens of megabytes per frame: do not let Chromium keep a copy.
        return new Response(body as Uint8Array<ArrayBuffer>, { headers: { ...headers, 'Cache-Control': 'no-store' } });
      }
      const variant = variantParam === 'detail' || variantParam === 'card' ? variantParam : 'preview';
      // Cached on disk: serve immediately without taking a generation slot.
      const cachedPath = await peekPreviewFile(filePath, variant);
      if (cachedPath) {
        return new Response(new Uint8Array(await readFile(cachedPath)), { headers });
      }
      const payload = variant === 'card'
        ? await withPreviewSlot('preview', () => generatePreviewPayload(filePath, variant), true)
        : await withPreviewSlot(variant, () => generatePreviewPayload(filePath, variant));
      if (!payload) return new Response('Preview unavailable', { status: 404 });
      const body = payload.kind === 'buffer' ? payload.buffer : await readFile(payload.diskPath);
      return new Response(new Uint8Array(body), { headers });
    } catch (error) {
      log.warn('[preview-protocol] request failed', error);
      return new Response('Preview error', { status: 500 });
    }
  });
}

async function withPreviewSlot<T>(
  variant: 'preview' | 'detail',
  task: () => Promise<T>,
  background = false,
): Promise<T> {
  await acquirePreviewSlot(variant, background);
  try {
    return await task();
  } finally {
    releasePreviewSlot(variant);
  }
}

async function listWindowsGpus(): Promise<Array<{ id: number; name: string; adapterCompatibility?: string; videoMemoryMB?: number }>> {
  if (process.platform !== 'win32') return [];
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    'Get-CimInstance Win32_VideoController | ForEach-Object -Begin {$i=0} -Process {',
    '  [PSCustomObject]@{ id=$i; name=$_.Name; adapterCompatibility=$_.AdapterCompatibility; videoMemoryMB=[math]::Round(($_.AdapterRAM / 1MB),0) }',
    '  $i++',
    '} | ConvertTo-Json -Compress',
  ].join('; ');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout: 8000, windowsHide: true },
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .map((item, index) => {
      const record = item as Record<string, unknown>;
      return {
        id: Number(record.id ?? index),
        name: String(record.name ?? `GPU ${index}`),
        adapterCompatibility: typeof record.adapterCompatibility === 'string' ? record.adapterCompatibility : undefined,
        videoMemoryMB: typeof record.videoMemoryMB === 'number' ? record.videoMemoryMB : undefined,
      };
    })
    .filter((gpu) => Number.isFinite(gpu.id) && gpu.name.trim().length > 0);
}

async function loadSettings(): Promise<AppSettings> {
  try {
    const data = await readSettingsData();
    const parsed = JSON.parse(data) as Partial<AppSettings>;
    const merged = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      watchFolders: normalizeWatchFolders(parsed.watchFolders),
      viewOverlayPreferences: {
        ...DEFAULT_VIEW_OVERLAY_PREFERENCES,
        ...(isRecord(parsed.viewOverlayPreferences) ? parsed.viewOverlayPreferences : {}),
      },
    };
    const storedActivationCode = merged.licenseActivationCode?.trim();
    const licenseStatus = merged.licenseKey
      ? {
          ...validateLicenseKey(merged.licenseKey),
          activationCode: storedActivationCode || undefined,
          activatedAt: merged.licenseStatus?.activatedAt,
          expiresAt: merged.licenseStatus?.expiresAt,
          entitlement: merged.licenseStatus?.entitlement,
        }
      : { valid: false, message: 'No license activated.', status: 'unknown' as const };
    
    const profile = detectDeviceTier(
      merged.perfTier && merged.perfTier !== 'auto' ? merged.perfTier : undefined
    );
    const faceSettings = Object.prototype.hasOwnProperty.call(parsed, 'faceConcurrency')
      ? merged
      : { ...merged, faceConcurrency: undefined };
    const resolvedFaceConcurrency = resolveFaceConcurrency(faceSettings, profile);
    const previewSettings = Object.prototype.hasOwnProperty.call(parsed, 'previewConcurrency')
      ? merged
      : { ...merged, previewConcurrency: undefined };
    const resolvedPreviewConcurrency = resolvePreviewConcurrency(previewSettings, profile);
    const resolvedRawPreviewQuality = clampRawPreviewQuality(merged.rawPreviewQuality);

    const manualPerformanceOverrides = {
      ...(Object.prototype.hasOwnProperty.call(parsed, 'cpuOptimization') ? { cpuOptimization: merged.cpuOptimization } : {}),
      ...(isNumber(parsed.rawPreviewQuality) ? { rawPreviewQuality: resolvedRawPreviewQuality } : {}),
    };

    const resolvedSettings = {
      ...merged,
      // Older releases enabled similarity embeddings by default. Require a
      // positive consent marker before carrying that historic setting forward.
      reviewFaceMatching: parsed.reviewFaceMatching === true &&
        parsed.faceMatchingConsentVersion === 'local-similarity-v1',
      // Migrate legacy WMI display indices to DirectML Auto. WMI index N does
      // not identify DirectML adapter N and could silently bind an iGPU.
      gpuDeviceId: safeGpuDeviceId(),
      cpuOptimization: manualPerformanceOverrides.cpuOptimization ?? profile.cpuOptimization,
      rawPreviewQuality: manualPerformanceOverrides.rawPreviewQuality ?? profile.rawPreviewQuality,
      previewConcurrency: resolvedPreviewConcurrency,
      faceConcurrency: resolvedFaceConcurrency,
      licenseStatus,
    };
    applyRuntimeSettings(resolvedSettings);
    return resolvedSettings;
  } catch {
    const profile = detectDeviceTier();
    const resolvedPreviewConcurrency = resolvePreviewConcurrency({ ...DEFAULT_SETTINGS, previewConcurrency: undefined }, profile);
    const resolvedFaceConcurrency = resolveFaceConcurrency({ ...DEFAULT_SETTINGS, faceConcurrency: undefined }, profile);
    const resolvedSettings = {
      ...DEFAULT_SETTINGS,
      gpuDeviceId: safeGpuDeviceId(),
      cpuOptimization: profile.cpuOptimization,
      rawPreviewQuality: profile.rawPreviewQuality,
      previewConcurrency: resolvedPreviewConcurrency,
      faceConcurrency: resolvedFaceConcurrency,
    };
    applyRuntimeSettings(resolvedSettings);
    return resolvedSettings;
  }
}

let settingsSaveQueue: Promise<void> = Promise.resolve();

async function writeSettingsFile(settings: AppSettings): Promise<void> {
  const settingsPath = getSettingsPath();
  const dir = path.dirname(settingsPath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tempPath, settingsPath);
  await chmod(settingsPath, 0o600).catch(() => undefined);
}

async function saveSettings(settings: Partial<AppSettings>): Promise<void> {
  const write = async (): Promise<void> => {
  const current = await loadSettings();
  const merged: AppSettings = {
    ...current,
    ...settings,
    watchFolders: settings.watchFolders != null ? normalizeWatchFolders(settings.watchFolders) : current.watchFolders,
    licenseStatus: settings.licenseStatus ?? current.licenseStatus,
  };
  const profile = detectDeviceTier(merged.perfTier && merged.perfTier !== 'auto' ? merged.perfTier : undefined);
  const previewSettings = Object.prototype.hasOwnProperty.call(settings, 'previewConcurrency')
    ? merged
    : Object.prototype.hasOwnProperty.call(settings, 'perfTier')
      ? { ...merged, previewConcurrency: undefined }
      : merged;
  const faceSettings = Object.prototype.hasOwnProperty.call(settings, 'faceConcurrency')
    ? merged
    : Object.prototype.hasOwnProperty.call(settings, 'perfTier')
      ? { ...merged, faceConcurrency: undefined }
      : merged;
  const tierPerformanceDefaults = Object.prototype.hasOwnProperty.call(settings, 'perfTier')
    ? {
        cpuOptimization: Object.prototype.hasOwnProperty.call(settings, 'cpuOptimization')
          ? merged.cpuOptimization
          : profile.cpuOptimization,
        rawPreviewQuality: Object.prototype.hasOwnProperty.call(settings, 'rawPreviewQuality')
          ? clampRawPreviewQuality(merged.rawPreviewQuality)
          : profile.rawPreviewQuality,
      }
    : {
        cpuOptimization: merged.cpuOptimization,
        rawPreviewQuality: clampRawPreviewQuality(merged.rawPreviewQuality),
      };
  const normalized: AppSettings = {
    ...merged,
    // This is an enforcement boundary, not merely a renderer preference.
    // Presets or a compromised renderer cannot enable persistent local face
    // vectors unless the explicit consent marker accompanies the setting.
    reviewFaceMatching: merged.reviewFaceMatching === true &&
      merged.faceMatchingConsentVersion === 'local-similarity-v1',
    gpuDeviceId: safeGpuDeviceId(),
    cpuOptimization: tierPerformanceDefaults.cpuOptimization,
    rawPreviewQuality: tierPerformanceDefaults.rawPreviewQuality,
    previewConcurrency: resolvePreviewConcurrency(previewSettings, profile),
    faceConcurrency: resolveFaceConcurrency(faceSettings, profile),
  };
  await writeSettingsFile(normalized);
  
  // Reapply settings to running services
  applyRuntimeSettings(normalized);
  watchFolderManager?.update(normalized.watchFolders ?? []);
  };

  const nextSave = settingsSaveQueue.then(write, write);
  settingsSaveQueue = nextSave.catch(() => undefined);
  return nextSave;
}

function publishFtpSyncStatus(status: FtpSyncStatus): FtpSyncStatus {
  lastFtpSyncStatus = status;
  sendToRenderer(IPC.FTP_SYNC_STATUS, status);
  return status;
}

function clearFtpSyncTimer(): void {
  if (ftpSyncTimer) {
    clearTimeout(ftpSyncTimer);
    ftpSyncTimer = null;
  }
}

async function scheduleFtpSync(settings?: AppSettings): Promise<void> {
  clearFtpSyncTimer();
  const resolved = settings ?? await loadSettings();
  if (!resolved.ftpSync?.enabled) return;
  const intervalMinutes = Math.max(5, resolved.ftpSync.intervalMinutes || 15);
  ftpSyncTimer = setTimeout(() => {
    void runAutomatedFtpSync('interval');
  }, intervalMinutes * 60 * 1000);
}

async function runAutomatedFtpSync(trigger: 'manual' | 'launch' | 'interval'): Promise<FtpSyncStatus> {
  if (ftpSyncRunning) {
    return publishFtpSyncStatus({
      ...lastFtpSyncStatus,
      message: 'FTP sync is already running.',
    });
  }

  const settings = await loadSettings();
  const sync = settings.ftpSync;
  if (!sync) {
    return publishFtpSyncStatus({
      state: 'error',
      stage: 'idle',
      trigger,
      message: 'FTP sync settings are missing.',
      lastRunAt: new Date().toISOString(),
    });
  }

  if (!settings.ftpConfig.host || !settings.ftpConfig.remotePath) {
    return publishFtpSyncStatus({
      state: 'error',
      stage: 'probing',
      trigger,
      message: 'FTP source needs a host and remote path.',
      lastRunAt: new Date().toISOString(),
    });
  }

  if (!sync.localDestRoot) {
    return publishFtpSyncStatus({
      state: 'error',
      stage: 'idle',
      trigger,
      message: 'Choose a local destination for automated FTP sync.',
      lastRunAt: new Date().toISOString(),
    });
  }

  const licenseStatus = await getLicenseStatus();
  if (!licenseStatus.valid) {
    return publishFtpSyncStatus({
      state: 'error',
      stage: 'idle',
      trigger,
      message: licenseStatus.message || 'A valid license is required for automated FTP sync.',
      lastRunAt: new Date().toISOString(),
    });
  }

  ftpSyncRunning = true;
  ftpSyncAbort?.abort();
  ftpSyncAbort = new AbortController();
  const startedAt = new Date().toISOString();
  const publish = (status: Omit<FtpSyncStatus, 'trigger' | 'startedAt' | 'lastRunAt'>) =>
    publishFtpSyncStatus({
      trigger,
      startedAt,
      lastRunAt: startedAt,
      ...status,
    });

  try {
    publish({
      state: 'running',
      stage: 'probing',
      message: 'Checking FTP source...',
    });

    const stagingDir = await mirrorFtp(
      settings.ftpConfig,
      (done, total, name) => {
        publish({
          state: 'running',
          stage: 'mirroring',
          message: total > 0 ? `Mirroring ${done}/${total} files...` : 'Mirroring FTP source...',
          done,
          total,
          currentFile: name,
        });
      },
      ftpSyncAbort.signal,
    );

    publish({
      state: 'running',
      stage: 'scanning',
      message: 'Indexing mirrored files...',
    });

    const scanned: MediaFile[] = [];
    const pattern = settings.folderPreset === 'custom' ? settings.customPattern : undefined;
    const mirroredFiles = await readFtpMirrorSelection(stagingDir);
    if (!mirroredFiles) throw new Error('The FTP mirror did not supply a completed file listing.');
    await scanFiles(
      stagingDir,
      (batch) => {
        scanned.push(...batch);
      },
      () => undefined,
      pattern,
      { generateThumbnails: false, mirroredFiles },
    );
    if (ftpSyncAbort.signal.aborted || scanned.length !== mirroredFiles.size) {
      throw new Error('FTP sync was interrupted before the mirrored files could be indexed.');
    }

    const importConfig: ImportConfig = {
      sourcePath: stagingDir,
      sourceProfile: settings.sourceProfile,
      destRoot: sync.localDestRoot,
      skipDuplicates: settings.skipDuplicates,
      saveFormat: settings.saveFormat,
      jpegQuality: settings.jpegQuality,
      conflictPolicy: conflictPolicyForSettings(settings),
      conflictFolderName: settings.conflictFolderName,
      separateProtected: settings.separateProtected,
      protectedFolderName: settings.protectedFolderName,
      backupDestRoot: settings.backupDestRoot || undefined,
      ftpDestEnabled: sync.reuploadToFtpDest && settings.ftpDestEnabled,
      ftpDestConfig: sync.reuploadToFtpDest ? settings.ftpDestConfig : undefined,
      verifyChecksums: settings.verifyChecksums,
      normalizeExposure: settings.normalizeExposure,
      eventMode: settings.eventMode,
      scheduleCsvPath: settings.scheduleCsvPath || undefined,
      scheduleSheetUrl: settings.scheduleSheetUrl || undefined,
      exposureMaxStops: settings.exposureMaxStops,
      metadata: buildImportMetadata(settings),
      metadataExportFlags: settings.metadataExport,
      watermark: buildWatermarkConfig(settings),
      autoStraighten: settings.autoStraighten,
    };

    const filesToImport = filterFilesForImport(scanned, importConfig);
    if (filesToImport.length === 0) {
      return publish({
        state: 'success',
        stage: 'complete',
        message: 'FTP sync checked for changes. No new files were needed.',
        total: scanned.length,
        imported: 0,
        skipped: 0,
        errors: 0,
        lastSuccessAt: new Date().toISOString(),
      });
    }

    const ledgerWriter = new ImportLedgerWriter(getLedgersDir(), importConfig);
    const result = await importFiles(filesToImport, importConfig, (progress) => {
      publish({
        state: 'running',
        stage: 'importing',
        message: `Importing ${progress.currentIndex}/${progress.totalFiles} files...`,
        done: progress.currentIndex,
        total: progress.totalFiles,
        currentFile: progress.currentFile,
        skipped: progress.skipped,
        errors: progress.errors,
      });
    }, (checkpoint) => ledgerWriter.checkpoint(checkpoint).then(() => undefined));
    await persistImportLedger(importConfig, result, ledgerWriter);
    await recordCatalogImport(importConfig, result).catch((error) => log.warn('[catalog] FTP import record failed', error));

    return publish({
      state: result.errors.length > 0 ? 'error' : 'success',
      stage: 'complete',
      message: result.errors.length > 0
        ? `FTP sync finished with ${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}.`
        : `FTP sync finished. Imported ${result.imported} file${result.imported === 1 ? '' : 's'}.`,
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors.length,
      total: filesToImport.length,
      lastSuccessAt: result.errors.length > 0 ? lastFtpSyncStatus.lastSuccessAt : new Date().toISOString(),
    });
  } catch (err) {
    return publish({
      state: 'error',
      stage: 'complete',
      message: err instanceof Error ? err.message : 'FTP sync failed.',
    });
  } finally {
    ftpSyncRunning = false;
    ftpSyncAbort = null;
    await scheduleFtpSync(settings).catch(() => undefined);
  }
}

async function getLicenseStatus() {
  const settings = await loadSettings();
  const storedActivationCode = settings.licenseActivationCode?.trim();
  const storedKey = settings.licenseKey?.trim();
  if (!storedActivationCode && !storedKey) {
    return settings.licenseStatus ?? { valid: false, message: 'No license activated.', status: 'unknown' as const };
  }

  let status = storedActivationCode
    ? await activateLicenseInput(storedActivationCode)
    : await checkHostedLicenseStatus(storedKey!, settings.licenseStatus ?? undefined);
  if (!status.valid && status.status === 'unknown' && storedKey) {
    status = await checkHostedLicenseStatus(storedKey, settings.licenseStatus ?? undefined);
  }

  await saveSettings({
    licenseKey: status.key?.trim() || storedKey || '',
    licenseActivationCode: status.activationCode?.trim() || storedActivationCode || '',
    licenseStatus: status,
  });
  return status;
}

async function getStoredLicenseKey() {
  const status = await getLicenseStatus();
  return status.valid ? status.key?.trim() || undefined : undefined;
}

async function buildDiagnosticsSnapshot(): Promise<AppDiagnosticsSnapshot> {
  const [settings, cachedUpdate] = await Promise.all([
    loadSettings().catch(() => null),
    readLastKnownGoodUpdateMetadata().catch(() => null),
  ]);
  const license = settings?.licenseStatus;
  const update = lastUpdateState;
  return {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    userDataPath: app.getPath('userData'),
    settingsPath: getSettingsPath(),
    legacySettingsPath: getLegacySettingsPath(),
    updateMetadataPath: getUpdateMetadataPath(),
    updatesCachePath: getUpdatesCachePath(),
    license: {
      valid: !!license?.valid,
      status: license?.status,
      message: license?.message,
      hasStoredKey: !!settings?.licenseKey?.trim(),
      hasActivationCode: !!settings?.licenseActivationCode?.trim(),
      activationCode: settings?.licenseActivationCode?.trim() || license?.activationCode,
    },
    update: {
      status: update?.status ?? 'unknown',
      currentVersion: update?.currentVersion ?? app.getVersion(),
      latestVersion: update?.latestVersion,
      lastCheckedAt: update?.lastCheckedAt,
      message: update?.message,
      releaseUrl: update?.releaseUrl,
      downloadUrl: update?.downloadUrl,
      feedUrl: update?.feedUrl,
      cachedLatestVersion: cachedUpdate?.latestVersion,
      cachedAt: cachedUpdate?.savedAt,
    },
    endpoints: UPDATE_DIAGNOSTIC_ENDPOINTS,
    performance: {
      provider: getActualExecutionProvider(),
      faceQueue: {
        active: faceJobScheduler.activeCount,
        queued: faceJobScheduler.queuedCount,
        slots: faceSemaphoreSlots,
      },
      previewQueue: getPreviewQueueDiagnostics(),
      rawPreviewCache: getRawPreviewCacheDiagnostics(),
      cacheLifecycle: previewCacheLifecycle,
      metrics: getPerformanceMetrics(),
    },
  };
}

function userSafeUpdateMessage(message?: string): string {
  const text = String(message || '').trim();
  const lower = text.toLowerCase();
  if (
    lower.includes('err_ssl_protocol_error') ||
    lower.includes('ssl') ||
    lower.includes('tls') ||
    lower.includes('cert')
  ) {
    return 'Keptra could not make a secure update connection. This is usually temporary; use Repair updates or try again shortly.';
  }
  if (lower.includes('fetch failed') || lower.includes('network') || lower.includes('timeout') || lower.includes('aborted')) {
    return 'Keptra could not reach the update service. Check your connection, then try again.';
  }
  if (lower.includes('json') || lower.includes('metadata')) {
    return 'The update service answered with unexpected metadata. Keptra will keep using the last trusted update information if available.';
  }
  return text || 'Keptra could not check for updates. Try again in a moment.';
}

async function repairUpdates(): Promise<UpdateRepairResult> {
  const cleared: string[] = [];
  const metadataPath = getUpdateMetadataPath();
  const cachePath = getUpdatesCachePath();
  await rm(metadataPath, { force: true }).then(() => cleared.push(metadataPath)).catch(() => undefined);
  await rm(cachePath, { force: true, recursive: true }).then(() => cleared.push(cachePath)).catch(() => undefined);
  downloadedInstallerPath = null;
  downloadedInstallerVersion = null;
  downloadedUpdateKind = null;
  const updateState = await refreshUpdateState();
  const diagnostics = await buildDiagnosticsSnapshot();
  return {
    ok: updateState.status !== 'error',
    cleared,
    updateState,
    diagnostics,
    message: updateState.status === 'error'
      ? userSafeUpdateMessage(updateState.message)
      : 'Update cache repaired and Keptra checked the update service again.',
  };
}

async function refreshUpdateState() {
  sendToRenderer(IPC.UPDATE_STATUS, {
    status: 'checking',
    currentVersion: app.getVersion(),
    lastCheckedAt: new Date().toISOString(),
  } satisfies UpdateState);

  const licenseKey = await getStoredLicenseKey();
  const update = await checkForUpdate(licenseKey);
  const history = update.status !== 'error'
    ? await fetchUpdateHistory(licenseKey).catch(() => [])
    : [];
  lastUpdateState = {
    ...update,
    history,
    installMode: process.platform === 'darwin' ? 'manual-dmg' : update.downloadUrl ? 'installer' : canUseNativeUpdater() ? 'native' : undefined,
  };
  if (update.status === 'error') {
    const fallback = await readLastKnownGoodUpdateMetadata();
    if (fallback) {
      lastUpdateState = {
        ...lastUpdateState,
        latestVersion: fallback.latestVersion,
        releaseName: fallback.releaseName,
        releaseDate: fallback.releaseDate,
        releaseUrl: fallback.releaseUrl,
        downloadUrl: fallback.downloadUrl,
        feedUrl: fallback.feedUrl,
        installMode: process.platform === 'darwin' ? 'manual-dmg' : fallback.downloadUrl ? 'installer' : canUseNativeUpdater() ? 'native' : undefined,
        message: `${update.message ?? 'Update check failed.'} Using last known update metadata from ${fallback.savedAt}.`,
      };
      logUpdateDiagnostic('fallback-last-known-good', { fallbackVersion: fallback.latestVersion, savedAt: fallback.savedAt });
    }
  }
  if (lastUpdateState.status === 'error') {
    lastUpdateState = {
      ...lastUpdateState,
      message: userSafeUpdateMessage(lastUpdateState.message),
    };
  }
  sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
  return lastUpdateState;
}

function canUseNativeUpdater() {
  return process.platform === 'win32' && app.isPackaged;
}

function ensureAutoUpdaterConfigured(feedUrl?: string) {
  if (!feedUrl || !canUseNativeUpdater()) return;
  if (!isAllowlistedUpdateUrl(feedUrl)) {
    throw new Error('Feed URL failed allowlist trust checks.');
  }

  if (!autoUpdaterReady) {
    const updater = autoUpdater as unknown as {
      on: (event: string, listener: (...args: any[]) => void) => void;
      setFeedURL: (options: { url: string }) => void;
      checkForUpdates: () => void;
      quitAndInstall: () => void;
    };

    updater.on('error', (_event, error) => {
      lastUpdateState = {
        ...(lastUpdateState ?? { currentVersion: app.getVersion() }),
        status: 'error',
        message: error?.message || 'Could not download the update.',
      };
      sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
    });

    updater.on('update-available', () => {
      lastUpdateState = {
        ...(lastUpdateState ?? { currentVersion: app.getVersion() }),
        status: 'downloading',
        message: 'Downloading the latest update...',
      };
      sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
    });

    updater.on('update-not-available', () => {
      lastUpdateState = {
        ...(lastUpdateState ?? { currentVersion: app.getVersion() }),
        status: 'up-to-date',
        latestVersion: lastUpdateState?.latestVersion ?? app.getVersion(),
        message: 'You already have the latest version.',
      };
      sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
    });

    updater.on('update-downloaded', (_event, releaseNotes, releaseName) => {
      lastUpdateState = {
        ...(lastUpdateState ?? { currentVersion: app.getVersion() }),
        status: 'ready',
        releaseName: releaseName || lastUpdateState?.releaseName,
        releaseNotes: releaseNotes || lastUpdateState?.releaseNotes,
        message: 'Update ready. Restart the app to install it.',
      };
      sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
    });

    autoUpdaterReady = true;
  }

  if (configuredFeedUrl !== feedUrl) {
    (autoUpdater as unknown as { setFeedURL: (options: { url: string }) => void }).setFeedURL({ url: feedUrl });
    configuredFeedUrl = feedUrl;
  }
}

function sendToRenderer(channel: string, ...args: unknown[]): void {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(channel, ...args);
  }
}

/** Ask one renderer to start and acknowledge its final durable session save. */
export function requestRendererSessionFlush(
  win: BrowserWindow,
  timeoutMs = 10_000,
): Promise<RendererSessionFlushResult> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) {
    return Promise.resolve({ acknowledged: false, success: false, message: 'Renderer is unavailable.' });
  }
  const token = `flush-${Date.now().toString(36)}-${(++sessionFlushSequence).toString(36)}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RendererSessionFlushResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      pendingSessionFlushAcks.delete(token);
      resolve(result);
    };
    const timeout = setTimeout(() => finish({
      acknowledged: false,
      success: false,
      message: 'Timed out waiting for the final session save.',
    }), Math.max(250, Math.min(timeoutMs, 10_000)));
    pendingSessionFlushAcks.set(token, finish);
    try {
      win.webContents.send(IPC.SESSION_FLUSH_REQUEST, token);
    } catch {
      finish({ acknowledged: false, success: false, message: 'Could not request the final session save.' });
    }
  });
}

function sanitizeDownloadName(value: string) {
  return value.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').trim() || 'Keptra-Update';
}

function installerExtensionForPlatform(downloadUrl: string) {
  const ext = path.extname(new URL(downloadUrl).pathname || '').toLowerCase();
  if (ext) return ext;
  if (process.platform === 'darwin') return '.dmg';
  if (process.platform === 'win32') return '.exe';
  return '.zip';
}

function parseContentDispositionFilename(header: string | null) {
  if (!header) return null;
  const utfMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utfMatch?.[1]) return decodeURIComponent(utfMatch[1].trim().replace(/^"|"$/g, ''));
  const plainMatch = header.match(/filename\s*=\s*("?)([^";]+)\1/i);
  if (plainMatch?.[2]) return plainMatch[2].trim();
  return null;
}

async function downloadInstallerAsset(downloadUrl: string, versionLabel: string) {
  // Follow redirects manually so every hop stays inside the update allowlist.
  let fileNameFromHeader: string | null = null;
  let currentUrl = downloadUrl;
  let response: Response | null = null;

  for (let hop = 0; hop < 5; hop += 1) {
    if (!isAllowlistedUpdateUrl(currentUrl)) {
      throw new Error('Update download redirect failed trust checks.');
    }
    response = await fetch(currentUrl, { redirect: 'manual' });
    fileNameFromHeader ??= parseContentDispositionFilename(response.headers.get('content-disposition'));

    if (response.status >= 300 && response.status < 400) {
      const nextUrl = resolveRedirectUrl(currentUrl, response.headers.get('location'));
      if (!nextUrl || !isAllowlistedUpdateUrl(nextUrl)) {
        throw new Error('Update download redirect failed trust checks.');
      }
      currentUrl = nextUrl;
      continue;
    }

    break;
  }

  if (!response || response.status >= 300 && response.status < 400) {
    throw new Error('Update download redirected too many times.');
  }
  if (!response.ok || !response.body) {
    throw new Error(`Download failed with status ${response.status}`);
  }

  const updatesDir = path.join(app.getPath('userData'), 'updates');
  await mkdir(updatesDir, { recursive: true });

  if (!fileNameFromHeader) {
    fileNameFromHeader = parseContentDispositionFilename(response.headers.get('content-disposition'));
  }
  const fallbackName = `Keptra-${versionLabel}${installerExtensionForPlatform(currentUrl)}`;
  const fileName = sanitizeDownloadName(fileNameFromHeader || path.basename(new URL(currentUrl).pathname) || fallbackName);
  if (process.platform === 'darwin' && process.arch === 'x64' && !app.runningUnderARM64Translation && /arm64/i.test(fileName)) {
    // The hosted feed carries one Mac DMG, and an Apple Silicon build cannot
    // launch on an Intel Mac. Say so instead of handing over a dead installer.
    await response.body.cancel().catch(() => undefined);
    throw new Error('This download is for Apple Silicon Macs. Get the Intel (x64) build from the Keptra releases page.');
  }
  const targetPath = path.join(updatesDir, fileName);
  const tempPath = `${targetPath}.partial`;
  const totalBytes = Number(response.headers.get('content-length') || 0);

  await rm(tempPath, { force: true });

  const file = await open(tempPath, 'w');
  let writtenBytes = 0;

  try {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      await file.write(value);
      writtenBytes += value.byteLength;

      const progress = totalBytes > 0 ? Math.min(99, Math.round((writtenBytes / totalBytes) * 100)) : null;
      sendToRenderer(IPC.UPDATE_STATUS, {
        ...(lastUpdateState ?? { currentVersion: app.getVersion() }),
        status: 'downloading',
        message: progress == null
          ? 'Downloading installer inside Keptra...'
          : `Downloading installer inside Keptra... ${progress}%`,
      } satisfies UpdateState);
    }
  } catch (error) {
    await file.close();
    await rm(tempPath, { force: true });
    throw error;
  }

  // Flush before the rename: a power cut must not leave a truncated installer
  // under its final name.
  await file.sync().catch(() => undefined);
  await file.close();
  if (writtenBytes === 0 || (totalBytes > 0 && !response.headers.get('content-encoding') && writtenBytes !== totalBytes)) {
    await rm(tempPath, { force: true });
    throw new Error('The update download was incomplete. Try again in a moment.');
  }
  await rm(targetPath, { force: true });
  await rename(tempPath, targetPath);
  return targetPath;
}

async function launchDownloadedInstaller(installerPath: string) {
  if (process.platform === 'win32') {
    const child = spawn(installerPath, [], {
      detached: true,
      windowsHide: false,
    });
    child.unref();
    app.quit();
    return;
  }

  const openResult = await shell.openPath(installerPath);
  if (openResult) {
    throw new Error(openResult);
  }
}

/** diskutil only ejects a mount point, but people import from CARD/DCIM/100CANON. */
export function macVolumeRoot(sourcePath: string): string {
  const match = /^\/Volumes\/[^/]+/.exec(path.posix.normalize(sourcePath));
  return match ? match[0] : sourcePath;
}

// Attempt to eject the given volume. Best-effort — returns ok=false if the
// platform tool doesn't know about the path, or if the volume is busy.
async function ejectVolume(volumePath: string): Promise<{ ok: boolean; error?: string }> {
  if (!path.isAbsolute(volumePath)) return { ok: false, error: 'Volume path must be absolute.' };
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('diskutil', ['eject', macVolumeRoot(volumePath)], { timeout: 15000 });
      return { ok: true };
    }
    if (process.platform === 'win32') {
      // PowerShell via Shell.Application verb — works on most removable drives.
      // InvokeVerb is asynchronous and dies with the process, so stay alive
      // until the drive is gone and never call a card safe to pull before then.
      const parsed = path.parse(path.resolve(volumePath));
      const drive = parsed.root || volumePath;
      const script = `
        $drive = ${psQuote(drive)}
        $sa = New-Object -comObject Shell.Application
        $drv = $sa.Namespace(17).ParseName($drive)
        if (-not $drv) { throw 'Drive not found' }
        $drv.InvokeVerb('Eject')
        for ($i = 0; $i -lt 40; $i++) {
          Start-Sleep -Milliseconds 250
          if (-not (Test-Path -LiteralPath $drive)) { exit 0 }
        }
        throw 'Windows has not released the drive. Close anything using it, then eject it from Explorer.'
      `.trim();
      await execFileAsync('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { timeout: 20000, windowsHide: true });
      return { ok: true };
    }
    // Linux
    await execFileAsync('umount', [volumePath], { timeout: 15000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Eject failed' };
  }
}

async function getFreeSpace(dirPath: string): Promise<number | null> {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) return null;
  try {
    const stats = await statfs(dirPath);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    return [
      'keptra.z2hs.au',
      'updates.keptra.z2hs.au',
      'admin.keptra.z2hs.au',
      'github.com',
      'checkout.stripe.com',
    ].includes(url.hostname);
  } catch {
    return false;
  }
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function contactSheetHtml(files: MediaFile[]): string {
  const cards = files.slice(0, 500).map((f) => {
    const stars = f.rating ? '★'.repeat(Math.min(5, f.rating)) : '';
    const badge = f.isProtected ? 'Protected' : (f.pick === 'selected' ? 'Picked' : '');
    return `
      <article>
        ${f.thumbnail ? `<img src="${escapeHtml(f.thumbnail)}" />` : '<div class="empty">No preview</div>'}
        <strong>${escapeHtml(f.name)}</strong>
        <span>${escapeHtml([stars, badge, f.dateTaken?.slice(0, 10)].filter(Boolean).join(' · '))}</span>
      </article>
    `;
  }).join('');
  return `<!doctype html>
    <html>
      <head>
        <meta charset="utf-8" />
        <style>
          body { margin: 24px; font: 10px system-ui, sans-serif; color: #111; }
          h1 { font-size: 18px; margin: 0 0 14px; }
          main { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
          article { break-inside: avoid; border: 1px solid #ddd; padding: 7px; }
          img, .empty { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; background: #eee; display: flex; align-items: center; justify-content: center; }
          strong { display: block; margin-top: 5px; overflow-wrap: anywhere; }
          span { color: #555; }
        </style>
      </head>
      <body>
        <h1>Import contact sheet · ${files.length} files</h1>
        <main>${cards}</main>
      </body>
    </html>`;
}

async function contactSheetFiles(files: MediaFile[]): Promise<MediaFile[]> {
  const sheetFiles = files.slice(0, 500);
  // Hydrate missing previews with bounded parallelism instead of one at a
  // time — a 500-file sheet of RAW files was previously fully sequential.
  const CONTACT_SHEET_CONCURRENCY = 6;
  const hydrated: MediaFile[] = new Array(sheetFiles.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < sheetFiles.length) {
      const index = cursor++;
      const file = sheetFiles[index];
      if (file.thumbnail || file.type !== 'photo') {
        hydrated[index] = file;
        continue;
      }
      try {
        hydrated[index] = { ...file, thumbnail: await generatePreview(file.path) };
      } catch {
        hydrated[index] = file;
      }
    }
  };
  await Promise.all(Array.from({ length: CONTACT_SHEET_CONCURRENCY }, () => worker()));
  return hydrated;
}

export function registerIpcHandlers(): void {
  // Composition root: domain modules are registered here.
  registerPreviewProtocol();
  registerSettingsHandlers();
  registerScanHandlers();
  registerImportHandlers();
  registerUpdateHandlers();
  registerFtpHandlers();
  registerLicenseHandlers();
  registerFaceHandlers();
  watchFolderManager ??= new WatchFolderManager((trigger: WatchFolderTrigger) => {
    log.info('[watch-folder]', {
      id: trigger.folder.id,
      path: trigger.folder.path,
      eventType: trigger.eventType,
      filename: trigger.filename,
      autoImport: trigger.folder.autoImport,
    });
    sendToRenderer(IPC.WATCH_FOLDER_TRIGGERED, trigger);
    void (async () => {
      const settings = await loadSettings();
      const triggeredAt = trigger.triggeredAt;
      const watchFolders = normalizeWatchFolders(settings.watchFolders ?? []).map((folder) =>
        folder.id === trigger.folder.id
          ? { ...folder, lastTriggeredAt: triggeredAt, updatedAt: triggeredAt }
          : folder,
      );
      await saveSettings({ watchFolders });
      const watchDestRoot = trigger.folder.destination || trigger.folder.destRoot || '';
      if (!trigger.folder.autoImport || !watchDestRoot || !settings.licenseStatus?.valid) return;
      queueAutoImport({
        name: trigger.folder.label ?? path.basename(trigger.folder.path),
        path: trigger.folder.path,
        isRemovable: false,
        isExternal: true,
        hasDcim: true,
      }, {
        destRoot: watchDestRoot,
        requireGlobalAutoImport: false,
        autoEject: false,
      });
    })().catch((error) => log.warn('[watch-folder] trigger failed', error));
  });
  // Volumes
  handleIpc(IPC.VOLUMES_LIST, async () => {
    return listVolumes();
  });

  // Watch for mounts. On volume change, diff against the known set to find
  // "new" volumes — a freshly inserted card — and route through the auto-
  // import pipeline when the setting is enabled.
  let volumesSeeded = false;
  startWatching((volumes) => {
    sendToRenderer(IPC.VOLUMES_CHANGED, volumes);

    const currentPaths = new Set(volumes.map((v) => v.path));
    if (!volumesSeeded) {
      // The Windows watcher reports once at startup, and that can beat the seed
      // below. Cards already mounted at launch were not just inserted.
      volumesSeeded = true;
      knownVolumePaths = currentPaths;
      return;
    }
    const newlyInserted = volumes.filter((v) => !knownVolumePaths.has(v.path));
    knownVolumePaths = currentPaths;

    for (const vol of newlyInserted) {
      // Only auto-act on actual camera cards (DCIM present).
      if (!vol.hasDcim) continue;
      sendToRenderer(IPC.DEVICE_INSERTED, vol);
      queueAutoImport(vol);
    }
  });

  // Seed the "known volumes" set so the first listing on app launch doesn't
  // fire a flood of "new device" events for already-mounted drives.
  void Promise.resolve(listVolumes()).then((vols) => {
    if (Array.isArray(vols) && !volumesSeeded) {
      volumesSeeded = true;
      knownVolumePaths = new Set(vols.map((v) => v.path));
    }
  }).catch(() => undefined);

  void loadSettings().then((settings) => {
    watchFolderManager?.update(settings.watchFolders ?? []);
    void scheduleFtpSync(settings);
    if (settings.ftpSync?.enabled && settings.ftpSync.runOnLaunch) {
      setTimeout(() => {
        void runAutomatedFtpSync('launch');
      }, 2500);
    }
  }).catch(() => undefined);

  app.on('before-quit', (event) => {
    cancelPendingFaceJobs();
    clearImageDecodeCache();
    stopWatching();
    watchFolderManager?.stop();
    clearFtpSyncTimer();
    ftpSyncAbort?.abort();
    if (!persistentServicesClosed && !persistentShutdownInProgress) {
      event.preventDefault();
      persistentShutdownInProgress = true;
      const windows = BrowserWindow.getAllWindows();
      void Promise.allSettled(windows.map((win) => requestRendererSessionFlush(win)))
        .then((results) => {
          for (const result of results) {
            if (result.status === 'fulfilled' && !result.value.success) {
              log.warn('[session] final renderer flush was not durable', result.value);
            }
          }
        })
        .then(() => closePersistentServices())
        .finally(() => app.quit());
    }
  });

  // Scanning
  handleIpc(IPC.SCAN_START, async (_event, sourcePath: string, folderPattern?: string, requestScanId?: string) => {
    await reopenLocalFaceDataPersistence();
    console.log(`[scan] Starting scan of: ${sourcePath}`);
    pendingSessionRegistration = null;
    clearPendingSessionRestore();
    latestRestorableSession = null;
    latestRestorableSummary = null;
    scannedFiles = [];
    scannedFilesByPath = new Map();
    const scanGeneration = ++scanEventGeneration;
    const scanId = requestScanId || `main-${scanGeneration}-${Date.now().toString(36)}`;
    clearImageDecodeCache(); // flush stale RAW decodes from previous source
    cancelPendingFaceJobs(); // drain queued face jobs from old source so they don't compete with new scan
    const thumbnailBuffer = new Map<string, string>();
    let thumbnailFlushTimer: NodeJS.Timeout | null = null;
    const flushThumbnailBuffer = () => {
      if (thumbnailFlushTimer) {
        clearTimeout(thumbnailFlushTimer);
        thumbnailFlushTimer = null;
      }
      if (scanGeneration !== scanEventGeneration) {
        thumbnailBuffer.clear();
        return;
      }
      if (thumbnailBuffer.size === 0) return;
      const batch = Array.from(thumbnailBuffer.entries());
      thumbnailBuffer.clear();
      for (const [filePath, thumbnail] of batch) {
        sendToRenderer(IPC.SCAN_THUMBNAIL, scanId, filePath, thumbnail);
      }
    };
    const scheduleThumbnailFlush = () => {
      if (thumbnailBuffer.size >= 32) {
        flushThumbnailBuffer();
        return;
      }
      if (!thumbnailFlushTimer) {
        thumbnailFlushTimer = setTimeout(flushThumbnailBuffer, 120);
      }
    };
    let fileDiagnostics: FileScanDiagnostics = {
      filesFound: 0,
      hiddenOrSystemEntriesSkipped: 0,
      inaccessibleDirectories: 0,
      statFailures: 0,
      ratedFiles: 0,
      protectedFiles: 0,
    };
    try {
      const mirroredFiles = await readFtpMirrorSelection(sourcePath);
      if (scanGeneration !== scanEventGeneration) return;
      const total = await measurePerformance('scan.total', () => scanFiles(
        sourcePath,
        (batch) => {
          if (scanGeneration !== scanEventGeneration) return;
          scannedFiles.push(...batch);
          for (const file of batch) scannedFilesByPath.set(file.path, file);
          sendToRenderer(IPC.SCAN_BATCH, scanId, batch);
        },
        (filePath) => {
          if (scanGeneration !== scanEventGeneration) return;
          const file = scannedFilesByPath.get(filePath);
          if (!file) return;
          // The scanner cached the thumbnail bytes (memory or disk); ship
          // only a protocol URL — no base64 over IPC, no giant renderer
          // strings on 10k+ file scans.
          const url = previewProtocolUrl(filePath, 'thumb');
          file.thumbnail = url;
          thumbnailBuffer.set(filePath, url);
          scheduleThumbnailFlush();
        },
        folderPattern,
        {
          mirroredFiles,
          onDiagnostics: (diagnostics) => {
            fileDiagnostics = diagnostics;
          },
        },
      ));
      console.log(`[scan] Complete: ${total} files`);
      const catalogDuplicatesMarked = await applyCatalogScanMemory(sourcePath, scanId).catch((error) => {
        log.warn('[catalog] scan memory failed', error);
        return 0;
      });
      if (scanGeneration !== scanEventGeneration) return;
      const diagnostics: ScanDiagnostics = {
        scanId,
        sourcePath,
        filesFound: total,
        hiddenOrSystemEntriesSkipped: fileDiagnostics.hiddenOrSystemEntriesSkipped,
        inaccessibleDirectories: fileDiagnostics.inaccessibleDirectories,
        statFailures: fileDiagnostics.statFailures,
        ratedFiles: fileDiagnostics.ratedFiles,
        protectedFiles: fileDiagnostics.protectedFiles,
        catalogDuplicatesMarked,
        staleEventsIgnored: 0,
      };
      sendToRenderer(IPC.SCAN_DIAGNOSTICS, scanId, diagnostics);
      sendToRenderer(IPC.SCAN_COMPLETE, scanId, total);
    } catch (err) {
      console.error('[scan] Error:', err);
      if (scanGeneration !== scanEventGeneration) return;
      const diagnostics: ScanDiagnostics = {
        scanId,
        sourcePath,
        filesFound: 0,
        hiddenOrSystemEntriesSkipped: fileDiagnostics.hiddenOrSystemEntriesSkipped,
        inaccessibleDirectories: fileDiagnostics.inaccessibleDirectories,
        statFailures: fileDiagnostics.statFailures,
        ratedFiles: fileDiagnostics.ratedFiles,
        protectedFiles: fileDiagnostics.protectedFiles,
        catalogDuplicatesMarked: 0,
        staleEventsIgnored: 0,
      };
      sendToRenderer(IPC.SCAN_DIAGNOSTICS, scanId, diagnostics);
      return ipcError('SCAN_FAILED', err instanceof Error ? err.message : 'Scan failed.');
    } finally {
      flushThumbnailBuffer();
    }
  });

  handleIpc(IPC.SCAN_CHECK_DUPLICATES, async (_event, destRoot: string, requestScanId?: string) => {
    const scanId = requestScanId || `duplicate-${scanEventGeneration}-${Date.now().toString(36)}`;
    // Use the same path composition as the import pipeline so protected files
    // land in _Protected/ and are matched there (otherwise they look like new
    // files forever because we'd check `destRoot/destPath` while they're
    // actually at `destRoot/_Protected/destPath`).
    const settings = await loadSettings();
    const sep = settings.separateProtected;
    const folder = (settings.protectedFolderName || '_Protected').replace(/^[/\\]+|[/\\]+$/g, '');
    for (const file of scannedFiles) {
      if (!file.destPath) continue;
      const relPath = file.isProtected && sep
        ? path.join(folder, file.destPath)
        : file.destPath;
      const dup = await isDuplicate(destRoot, relPath, file.size, file.sourceModifiedAtMs);
      if (dup) {
        file.duplicate = true;
        sendToRenderer(IPC.SCAN_DUPLICATE, scanId, file.path);
      } else {
        file.duplicate = false;
        sendToRenderer(IPC.SCAN_DUPLICATE, scanId, file.path, undefined, false);
      }
    }
  });

  handleIpc(IPC.SCAN_PREVIEW, async (_event, filePath: string, variant?: 'preview' | 'detail' | 'full' | 'thumb', priority?: string) => {
    if (typeof filePath !== 'string') return undefined;
    if (variant !== undefined && variant !== 'preview' && variant !== 'detail' && variant !== 'full' && variant !== 'thumb') return undefined;
    if (!scannedFilesByPath.has(filePath)) return undefined;
    if (variant === 'thumb') {
      // Grid-cell hydration: ensure the (cheap, embedded) thumbnail bytes are
      // cached, then let the protocol serve them — much lighter than a full
      // 1920px preview per cell on restored 10k+ file sessions.
      const payload = await getThumbnailPayload(filePath);
      if (!payload) return undefined;
      return { src: previewProtocolUrl(filePath, 'thumb') };
    }
    if (variant === 'full') {
      // The protocol reads the source on demand; formats without a full-size
      // image answer 404 and the renderer keeps the detail preview.
      return { src: previewProtocolUrl(filePath, 'full') };
    }
    const requestedVariant = variant ?? 'preview';
    // Fast path: already cached on disk — hand back a protocol URL without
    // waiting for a generation slot or shipping bytes over IPC.
    const cached = await peekPreviewFile(filePath, requestedVariant);
    if (cached) return { src: previewProtocolUrl(filePath, requestedVariant) };
    // Focused-image requests bypass the generation lane entirely so culling
    // navigation never waits behind queued background warms. generatePreview
    // deduplicates in flight, so overcommit is bounded by navigation speed.
    const payload = await measurePerformance(`preview.${requestedVariant}`, () => priority === 'high'
      ? generatePreviewPayload(filePath, requestedVariant, true)
      : withPreviewSlot(requestedVariant, () => generatePreviewPayload(filePath, requestedVariant), priority === 'low'));
    if (!payload) return undefined;
    if (payload.kind === 'file' || payload.persisted) {
      return { src: previewProtocolUrl(filePath, requestedVariant) };
    }
    // Transient (RAW preview cache disabled): nothing stays on disk for the
    // protocol to serve later, so ship the bytes directly as before.
    return { src: `data:image/jpeg;base64,${payload.buffer.toString('base64')}` };
  });

  handleIpc(IPC.SCAN_CANCEL, async () => {
    scanEventGeneration++;
    cancelScan();
  });

  handleIpc(IPC.SCAN_PAUSE, async () => {
    pauseScan();
  });

  handleIpc(IPC.SCAN_RESUME, async () => {
    resumeScan();
  });

  // Import
  handleIpc(IPC.IMPORT_PREFLIGHT, async (_event, config: ImportConfig) => {
    const filesToImport = filterFilesForImport(scannedFiles, config);
    const [plan, ledger] = await Promise.all([
      planImportFiles(filesToImport, config),
      readLatestImportLedger(),
    ]);
    const recoveryAvailable = !!ledger?.items?.some((item) => item.status === 'failed' || item.status === 'pending');
    return {
      ...plan,
      recoveryAvailable,
      sessionWarnings: [
        ...plan.sessionWarnings,
        ...(recoveryAvailable ? ['A previous failed/pending import can be retried from the recovery ledger.'] : []),
      ],
    };
  }, ([config]) => isImportConfig(config) ? null : ipcError('VALIDATION_ERROR', 'Invalid import config payload.'));

  handleIpc(IPC.IMPORT_BENCHMARK, async (_event, query: ImportBenchmarkQuery) => {
    return runImportDiskBenchmark(query);
  }, ([query]) => isImportBenchmarkQuery(query) ? null : ipcError('VALIDATION_ERROR', 'Invalid import benchmark payload.'));

  handleIpc(IPC.IMPORT_LEDGER_LATEST, async () => {
    return readLatestImportLedger();
  });

  handleIpc(IPC.IMPORT_HEALTH_SUMMARY, async () => {
    return buildImportHealthSummary();
  });

  handleIpc(IPC.CATALOG_STATS, async () => {
    return (await getCatalogService()).getStats();
  });

  handleIpc(IPC.CATALOG_BROWSE, async (_event, query: CatalogBrowserQuery = {}) => {
    return measurePerformance('catalog.browse', async () => (await getCatalogService()).browse(query));
  }, ([query]) => isCatalogBrowserQuery(query) ? null : ipcError('VALIDATION_ERROR', 'Invalid catalog query payload.'));

  handleIpc(IPC.CATALOG_SEARCH_FACES, async (_event, query: CatalogFaceSearchQuery) => {
    return measurePerformance('catalog.face-search', async () => (await getCatalogService()).searchFaces(query));
  }, ([query]) => isCatalogFaceSearchQuery(query) ? null : ipcError('VALIDATION_ERROR', 'Invalid face search payload.'));

  handleIpc(IPC.CATALOG_UPSERT_FACE_METADATA, async (_event, files: MediaFile[], sessionId?: string) => {
    const faceFiles = files.filter((file) => !!file.faceEmbedding || (file.faceEmbeddings?.length ?? 0) > 0);
    const blockedWhenRequested = localFaceDataPersistenceBlocked;
    const operation = catalogFaceMetadataWriteChain.then(async () => {
      // Check both the state captured when IPC arrived and the state at commit.
      // This closes both sides of a purge racing an already-queued write.
      if (blockedWhenRequested || localFaceDataPersistenceBlocked) {
        return { upserted: 0, faceFiles: 0, embeddings: 0 };
      }
      const result = await (await getCatalogService()).upsertMediaFiles(faceFiles, sessionId);
      return {
        upserted: result.upserted,
        faceFiles: faceFiles.length,
        embeddings: faceFiles.reduce((sum, file) => sum + (file.faceEmbeddings?.length ?? (file.faceEmbedding ? 1 : 0)), 0),
      };
    });
    catalogFaceMetadataWriteChain = operation.catch(() => undefined);
    return operation;
  }, ([files, sessionId]) => isFaceMetadataWritePayload(files, sessionId) ? null : ipcError('VALIDATION_ERROR', 'Invalid face metadata payload.'));

  handleIpc(IPC.CATALOG_VERIFY_MISSING, async () => {
    return (await getCatalogService()).verifyMissingPaths();
  });

  handleIpc(IPC.CATALOG_PRUNE_MISSING, async () => {
    return (await getCatalogService()).pruneMissingEntries();
  });

  handleIpc(IPC.CATALOG_CLEAR_SOURCE, async (_event, sourcePath: string) => {
    return (await getCatalogService()).clearSource(sourcePath);
  }, ([sourcePath]) => isNonEmptyString(sourcePath) ? null : ipcError('VALIDATION_ERROR', 'Invalid source path.'));

  handleIpc(IPC.CATALOG_EXPORT_BACKUP, async () => {
    const defaultPath = path.join(
      app.getPath('documents'),
      `keptra-catalog-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
    );
    const result = await dialog.showSaveDialog({
      title: 'Export Catalog Backup',
      defaultPath,
      filters: [{ name: 'JSON backup', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return null;
    return (await getCatalogService()).exportBackup(result.filePath);
  });

  handleIpc(IPC.SESSION_SAVE, async (_event, session: AppSession) => {
    // A renderer may persist review metadata only for media that the main
    // process already discovered or restored. Otherwise a crafted session
    // could bootstrap arbitrary local paths into preview/biometric APIs.
    if (!sessionUsesRegisteredMedia(session)) {
      return ipcError('REGISTRATION_CONFLICT', 'Session contains media outside the active main-owned source set.');
    }
    const durableSession = localFaceDataPersistenceBlocked
      ? {
          ...session,
          files: session.files.map(stripLocalFaceAndSubjectData),
          // `reviewed` includes AI reviewScore rows. The durable purge resets
          // that evidence to the remaining manual picks/rejects, so a delayed
          // delta must use the same aggregate or SQLite will (correctly)
          // reject it as inconsistent with the scrubbed baseline.
          stats: {
            ...session.stats,
            reviewed: session.stats.picked + session.stats.rejected,
          },
        }
      : session;
    return persistAppSession(durableSession);
  }, ([session]) => isAppSession(session) ? null : ipcError('VALIDATION_ERROR', 'Invalid session payload.'));

  handleIpc(IPC.SESSION_LATEST, async () => {
    return readLatestAppSession();
  });

  handleIpc(IPC.SESSION_LATEST_SUMMARY, async () => {
    return readLatestAppSessionSummary();
  });

  handleIpc(IPC.SESSION_RESTORE_PAGE, async (
    event,
    request: SessionRestorePageRequest,
  ): Promise<SessionRestorePage | IpcErrorResponse> => {
    const sender = sessionRestoreSender(event);
    if (!sender) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore sender is unavailable.');
    }
    const authority = latestRestorableSummary;
    if (!authority || authority.id !== request.sessionId) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore token is stale or missing.');
    }

    let pending = currentPendingSessionRestore();
    if (request.offset === 0) {
      if (pending) {
        if (pending.ownerWebContentsId !== sender.id) {
          return ipcError('REGISTRATION_CONFLICT', 'Session restore is owned by another renderer.');
        }
        if (pending.generation === request.generation && pending.sessionId === request.sessionId) {
          return ipcError('REGISTRATION_CONFLICT', 'Session restore page is stale or out of order.');
        }
        // The owning renderer may replace its own abandoned generation. Other
        // renderers must wait for abort, destruction, or lease expiry.
        clearPendingSessionRestore(pending);
      }
      pending = beginPendingSessionRestore(sender, request, authority);
    } else if (!pending
      || pending.ownerWebContentsId !== sender.id
      || pending.generation !== request.generation
      || pending.sessionId !== request.sessionId
      || pending.nextOffset !== request.offset
      || pending.inFlight) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore page is stale, foreign, expired, or out of order.');
    }
    if (!beginPendingSessionRestoreRead(pending)) {
      return ipcError('REGISTRATION_CONFLICT', 'A session restore page is already in progress.');
    }

    let page: Awaited<ReturnType<SessionStoreService['readRestorePage']>>;
    try {
      page = await (await getSessionStoreService()).readRestorePage(
        request.sessionId,
        request.offset,
        request.limit,
      );
    } catch (error) {
      clearPendingSessionRestore(pending);
      throw error;
    }
    // Abort, owner destruction, lease expiry, or a same-owner replacement can
    // all happen while storage is reading. Never append into a superseded
    // transaction or clear the replacement that superseded it.
    if (pendingSessionRestore !== pending) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore expired or was aborted while reading a page.');
    }
    pending.inFlight = false;
    if (!page || page.summary.id !== request.sessionId || page.summary.updatedAt !== pending.updatedAt) {
      clearPendingSessionRestore(pending);
      return ipcError('REGISTRATION_CONFLICT', 'The durable session changed while it was being restored.');
    }
    const totalFiles = page.summary.stats.totalFiles;
    const expectedRows = Math.min(request.limit, Math.max(0, totalFiles - request.offset));
    if (!Number.isSafeInteger(totalFiles)
      || totalFiles < 0
      || totalFiles > MAX_SESSION_FILE_COUNT
      || !isSaneSessionStats(page.summary.stats, totalFiles)
      || page.offset !== request.offset
      || page.files.length !== expectedRows
      || !page.files.every(isMediaFileBasic)
      || !isUniqueBoundedStringArray(page.selectedPaths, request.limit)
      || !isUniqueBoundedStringArray(page.queuedPaths, request.limit)) {
      clearPendingSessionRestore(pending);
      return ipcError('SESSION_INTEGRITY', 'Durable session page failed integrity validation.');
    }

    if (request.offset === 0) {
      pending.totalFiles = totalFiles;
      latestRestorableSummary = page.summary;
    }
    if (pending.nextOffset !== request.offset || pending.totalFiles !== totalFiles) {
      clearPendingSessionRestore(pending);
      return ipcError('REGISTRATION_CONFLICT', 'Session restore page no longer matches its main-owned generation.');
    }
    for (const file of page.files) {
      if (pending.filesByPath.has(file.path)
        || !mediaPathBelongsToSessionSource(file.path, page.summary.sourcePath, totalFiles)) {
        clearPendingSessionRestore(pending);
        return ipcError('SESSION_INTEGRITY', 'Durable session contains duplicate or out-of-source media.');
      }
      pending.files.push(file);
      pending.filesByPath.set(file.path, file);
    }
    pending.nextOffset += page.files.length;
    const complete = pending.nextOffset === totalFiles;
    if (page.complete !== complete) {
      clearPendingSessionRestore(pending);
      return ipcError('SESSION_INTEGRITY', 'Durable session page completion marker is inconsistent.');
    }
    if (complete) {
      scanEventGeneration++;
      cancelScan();
      pendingSessionRegistration = null;
      scannedFiles = pending.files;
      scannedFilesByPath = pending.filesByPath;
      latestRestorableSession = {
        id: page.summary.id,
        sourcePath: page.summary.sourcePath,
        files: pending.files,
        filesByPath: pending.filesByPath,
      };
      // The completed arrays/Map are now the active main-owned preview
      // authority, so detach lease resources without clearing that catalogue.
      clearPendingSessionRestore(pending, true);
    } else {
      refreshPendingSessionRestoreLease(pending);
    }
    return { ...page, generation: request.generation, complete };
  }, ([request]) => isSessionRestorePageRequest(request)
    ? null
    : ipcError('VALIDATION_ERROR', 'Invalid session restore page request.'));

  handleIpc(IPC.SESSION_RESTORE_ABORT, async (
    event,
    request: SessionRestoreAbortRequest,
  ): Promise<SessionRestoreAbortResult | IpcErrorResponse> => {
    const sender = sessionRestoreSender(event);
    if (!sender) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore sender is unavailable.');
    }
    const pending = currentPendingSessionRestore();
    if (!pending) return { generation: request.generation, aborted: false };
    if (pending.ownerWebContentsId !== sender.id) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore is owned by another renderer.');
    }
    if (pending.generation !== request.generation || pending.sessionId !== request.sessionId) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore abort token is stale.');
    }
    return {
      generation: request.generation,
      aborted: clearPendingSessionRestore(pending),
    };
  }, ([request]) => isSessionRestoreAbortRequest(request)
    ? null
    : ipcError('VALIDATION_ERROR', 'Invalid session restore abort request.'));

  handleIpc(IPC.SESSION_FLUSH_ACK, async (_event, token: string, success: boolean, message?: string) => {
    pendingSessionFlushAcks.get(token)?.({ acknowledged: true, success, message });
  }, ([token, success, message]) => isBoundedString(token, 128)
      && typeof success === 'boolean'
      && (message == null || isBoundedString(message, 2_048, true))
    ? null
    : ipcError('VALIDATION_ERROR', 'Invalid session flush acknowledgement.'));

  // Re-arms the main process after a renderer session restore. The preview
  // protocol and SCAN_PREVIEW only serve paths in the active scan set; after
  // an app restart that set is empty, which left restored review sessions
  // with blank thumbnails and previews (every request 404'd the path guard).
  handleIpc(IPC.SESSION_REGISTER_FILES, async (
    _event,
    request: SessionFileRegistrationRequest | MediaFile[],
  ): Promise<SessionFileRegistrationResult | IpcErrorResponse> => {
    // Backward-compatible, deliberately bounded path for older renderers and
    // integration tests. It may only replay the exact latest session that the
    // main process read; renderer-provided paths never establish authority.
    if (Array.isArray(request)) {
      const requestPaths = new Set(request.map((file) => file.path));
      if (requestPaths.size !== request.length) {
        return ipcError('VALIDATION_ERROR', 'Session registration contains duplicate paths.');
      }
      if (!latestRestorableSession || request.length !== latestRestorableSession.filesByPath.size ||
        request.some((file) => !latestRestorableSession?.filesByPath.has(file.path))) {
        return ipcError('REGISTRATION_CONFLICT', 'Session registration is not the latest main-owned restore set.');
      }
      scanEventGeneration++;
      cancelScan();
      pendingSessionRegistration = null;
      scannedFiles = latestRestorableSession.files;
      scannedFilesByPath = latestRestorableSession.filesByPath;
      return { generation: 'legacy', registered: request.length, complete: true };
    }

    if (request.action === 'begin') {
      const restore = latestRestorableSession;
      if (!request.restoreSessionId || !restore || request.restoreSessionId !== restore.id ||
        request.totalFiles !== restore.filesByPath.size) {
        return ipcError('REGISTRATION_CONFLICT', 'Session restore token is stale or missing.');
      }
      pendingSessionRegistration = {
        generation: request.generation,
        totalFiles: request.totalFiles,
        nextOffset: 0,
        restoreSessionId: request.restoreSessionId,
      };
      return { generation: request.generation, registered: 0, complete: false };
    }

    const pending = pendingSessionRegistration;
    if (!pending || pending.generation !== request.generation) {
      return ipcError('REGISTRATION_CONFLICT', 'Session registration generation is stale or missing.');
    }
    if (request.action === 'append') {
      if (request.offset !== pending.nextOffset
        || pending.nextOffset + request.files.length > pending.totalFiles) {
        return ipcError('REGISTRATION_CONFLICT', 'Session registration chunk is out of order or exceeds its declared size.');
      }
      const restorable = latestRestorableSession;
      const restore = restorable?.id === pending.restoreSessionId
        ? restorable
        : null;
      if (!restore) {
        return ipcError('REGISTRATION_CONFLICT', 'Session restore token changed before registration completed.');
      }
      for (let index = 0; index < request.files.length; index++) {
        const expected = restore.files[request.offset + index];
        if (!expected || request.files[index].path !== expected.path) {
          return ipcError('REGISTRATION_CONFLICT', 'Session registration order/path differs from the main-owned restore snapshot.');
        }
      }
      pending.nextOffset += request.files.length;
      return {
        generation: request.generation,
        registered: pending.nextOffset,
        complete: false,
      };
    }

    if (pending.nextOffset !== pending.totalFiles) {
      return ipcError('REGISTRATION_INCOMPLETE', 'Session registration cannot finalize before every declared file arrives.');
    }
    const restore = latestRestorableSession?.id === pending.restoreSessionId
      ? latestRestorableSession
      : null;
    if (!restore || restore.files.length !== pending.totalFiles) {
      return ipcError('REGISTRATION_CONFLICT', 'Session restore token changed before registration finalized.');
    }
    scanEventGeneration++;
    cancelScan(); // drop stale thumbnail work only once the replacement is complete
    scannedFiles = restore.files;
    scannedFilesByPath = restore.filesByPath;
    pendingSessionRegistration = null;
    return { generation: request.generation, registered: scannedFiles.length, complete: true };
  }, ([request]) => {
    const legacyValid = Array.isArray(request)
      && request.length <= MAX_SESSION_REGISTRATION_CHUNK
      && request.every(isMediaFileBasic);
    return legacyValid || isSessionFileRegistrationRequest(request)
      ? null
      : ipcError('VALIDATION_ERROR', 'Invalid session file registration payload.');
  });

  handleIpc(IPC.IMPORT_START, async (_event, config: ImportConfig) => {
    try {
      const licenseStatus = await getLicenseStatus();
      if (!licenseStatus.valid) {
        return {
          imported: 0,
          skipped: 0,
          verified: 0,
          errors: [{ file: 'license', error: licenseStatus.message || 'A valid license is required to import.' }],
          totalBytes: 0,
          durationMs: 0,
        } satisfies ImportResult;
      }
      const filesToImport = filterFilesForImport(scannedFiles, config);
      const ledgerWriter = new ImportLedgerWriter(getLedgersDir(), config);
      const result = await importFiles(filesToImport, config, (progress) => {
        sendToRenderer(IPC.IMPORT_PROGRESS, progress);
      }, (checkpoint) => ledgerWriter.checkpoint(checkpoint).then(() => undefined));
      const ledger = await persistImportLedger(config, result, ledgerWriter);
      result.importLogCsvPath = ledger.importLogCsvPath ?? result.importLogCsvPath;
      result.lightroomHandoff = await writePostImportLightroomHandoff(config, ledger)
        .catch((error) => {
          log.warn('[lightroom-handoff] post-import handoff failed', error);
          result.errors.push({
            file: 'lightroom-handoff',
            error: error instanceof Error ? error.message : 'Could not write Lightroom handoff artifacts',
          });
          return undefined;
        });
      await recordCatalogImport(config, result).catch((error) => log.warn('[catalog] import record failed', error));
      if (canAutoEjectAfterImport(config, result)) {
        const eject = await ejectVolume(config.sourcePath);
        if (!eject.ok) {
          result.errors.push({
            file: 'source-eject',
            error: eject.error || 'Could not eject source volume',
          });
        }
      }
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown import error';
      return {
        imported: 0,
        skipped: 0,
        verified: 0,
        errors: [{ file: 'system', error: message }],
        totalBytes: 0,
        durationMs: 0,
      } satisfies ImportResult;
    }
  }, ([config]) => isImportConfig(config) ? null : ipcError('VALIDATION_ERROR', 'Invalid import config payload.'));

  handleIpc(IPC.IMPORT_RETRY_FAILED, async (_event, config: ImportConfig, expectedLedgerId?: string) => {
    const licenseStatus = await getLicenseStatus();
    if (!licenseStatus.valid) {
      return {
        imported: 0,
        skipped: 0,
        verified: 0,
        errors: [{ file: 'license', error: licenseStatus.message || 'A valid license is required to retry import recovery.' }],
        totalBytes: 0,
        durationMs: 0,
      } satisfies ImportResult;
    }
    const latest = await readLatestImportLedger();
    if (!latest) {
      return {
        imported: 0,
        skipped: 0,
        verified: 0,
        errors: [{ file: 'ledger', error: 'No previous import ledger found.' }],
        totalBytes: 0,
        durationMs: 0,
      } satisfies ImportResult;
    }
    const retryPaths = [...new Set(latest.items
      .filter((item) => item.status === 'failed' || item.status === 'pending')
      .map((item) => item.sourcePath))];
    const recoveryBlocked = (message: string): ImportResult => ({
      imported: 0,
      skipped: 0,
      verified: 0,
      errors: [{ file: 'recovery', error: message }],
      totalBytes: 0,
      durationMs: 0,
      recoveryCount: retryPaths.length,
    });
    if (expectedLedgerId && expectedLedgerId !== latest.id) {
      return recoveryBlocked('Import history changed. Refresh it and confirm the files to retry.');
    }
    if (path.resolve(config.sourcePath) !== path.resolve(latest.sourcePath)
      || path.resolve(config.destRoot) !== path.resolve(latest.destRoot)
      || config.saveFormat !== latest.saveFormat) {
      return recoveryBlocked('Restore the previous source, destination and output format before retrying.');
    }
    if (retryPaths.length === 0) {
      return {
        imported: 0,
        skipped: 0,
        verified: 0,
        errors: [],
        totalBytes: 0,
        durationMs: 0,
        recoveryCount: 0,
      } satisfies ImportResult;
    }
    const retryConfig: ImportConfig = { ...config, selectedPaths: retryPaths };
    const filesToImport = filterFilesForImport(scannedFiles, retryConfig);
    if (filesToImport.length !== retryPaths.length) {
      // Replacing latest.json with a partial retry would drop the unresolved
      // items from the next recovery screen. Keep the current ledger intact.
      return recoveryBlocked(filesToImport.length === 0
        ? 'Retry needs the previous source to be scanned first so failed and pending files can be matched.'
        : `Only ${filesToImport.length} of ${retryPaths.length} recovery files are eligible in this scan. Reconnect the source and check your import settings, then retry. Nothing was copied.`);
    }
    const ledgerWriter = new ImportLedgerWriter(getLedgersDir(), retryConfig);
    const result = await importFiles(filesToImport, retryConfig, (progress) => {
      sendToRenderer(IPC.IMPORT_PROGRESS, progress);
    }, (checkpoint) => ledgerWriter.checkpoint(checkpoint).then(() => undefined));
    const ledger = await persistImportLedger(retryConfig, result, ledgerWriter);
    result.recoveryCount = retryPaths.length;
    result.importLogCsvPath = ledger.importLogCsvPath ?? result.importLogCsvPath;
    result.lightroomHandoff = await writePostImportLightroomHandoff(retryConfig, ledger)
      .catch((error) => {
        log.warn('[lightroom-handoff] retry handoff failed', error);
        result.errors.push({
          file: 'lightroom-handoff',
          error: error instanceof Error ? error.message : 'Could not write Lightroom handoff artifacts',
        });
        return undefined;
      });
    await recordCatalogImport(retryConfig, result).catch((error) => log.warn('[catalog] retry record failed', error));
    return result;
  }, ([config, expectedLedgerId]) => isImportConfig(config) && (expectedLedgerId === undefined || isNonEmptyString(expectedLedgerId))
    ? null : ipcError('VALIDATION_ERROR', 'Invalid import recovery payload.'));

  handleIpc(IPC.IMPORT_CANCEL, async () => {
    cancelImport();
  });

  // Dialogs
  handleIpc(IPC.DIALOG_SELECT_FOLDER, async (_event, title: string) => {
    const result = await dialog.showOpenDialog({
      title,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  handleIpc(IPC.DIALOG_SELECT_FILE, async (_event, title: string, filters?: Electron.FileFilter[]) => {
    const result = await dialog.showOpenDialog({
      title,
      properties: ['openFile'],
      filters,
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  handleIpc(IPC.DIALOG_OPEN_PATH, async (_event, filePath: string) => {
    const error = await shell.openPath(filePath);
    if (!error) return;
    const targetStat = await stat(filePath).catch(() => null);
    if (targetStat?.isFile()) {
      shell.showItemInFolder(filePath);
    }
    throw new Error(`Could not open path: ${error}`);
  }, ([filePath]) => isSafeOpenPath(filePath) ? null : ipcError('VALIDATION_ERROR', 'Invalid path payload.'));

  handleIpc(IPC.BENCHMARK_SMOKE_RUN, async () => {
    return runSmokeBenchmark();
  });

  handleIpc(IPC.BENCHMARK_OPEN_OUTPUT, async () => {
    const dir = getBenchmarkOutputDir();
    await mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
    return dir;
  });

  handleIpc(IPC.DIAGNOSTICS_EXPORT, async () => {
    const dir = path.join(getDiagnosticsDir(), new Date().toISOString().replace(/[:.]/g, '-'));
    await mkdir(dir, { recursive: true });
    const [settings, ledger] = await Promise.all([
      loadSettings().catch(() => null),
      readLatestImportLedger(),
    ]);
    const device = detectDeviceTier(settings?.perfTier && settings.perfTier !== 'auto' ? settings.perfTier : undefined);
    const provider = {
      ep: getActualExecutionProvider(),
      models: getFaceProviderDiagnostics(),
    };
    const cacheStats = {
      face: await getDirectoryStats(path.join(app.getPath('userData'), 'face-cache')),
      thumbnails: await getDirectoryStats(path.join(app.getPath('temp'), 'photo-importer-thumbs')),
      importLedgers: await getDirectoryStats(getLedgersDir()),
    };
    const benchmarkDir = getBenchmarkOutputDir();
    const benchmarkSummaries: Array<{ name: string; bytes: number }> = [];
    try {
      const outputDir = path.join(dir, 'benchmarks');
      await mkdir(outputDir, { recursive: true });
      for (const entry of await readdir(benchmarkDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const source = path.join(benchmarkDir, entry.name);
        const info = await stat(source);
        benchmarkSummaries.push({ name: entry.name, bytes: info.size });
        await copyFile(source, path.join(outputDir, entry.name));
      }
    } catch {
      // Benchmark output is optional and often absent on end-user machines.
    }
    await writeFile(path.join(dir, 'diagnostics.json'), JSON.stringify({
      exportedAt: new Date().toISOString(),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      device,
      provider,
      cacheStats,
      benchmarkSummaries,
      latestLedger: ledger,
      scannedFiles: scannedFiles.length,
      performance: {
        provider: provider.ep,
        faceQueue: {
          active: faceJobScheduler.activeCount,
          queued: faceJobScheduler.queuedCount,
          slots: faceSemaphoreSlots,
        },
        previewQueue: getPreviewQueueDiagnostics(),
        rawPreviewCache: getRawPreviewCacheDiagnostics(),
      },
      faceQueue: {
        active: faceJobScheduler.activeCount,
        queued: faceJobScheduler.queuedCount,
        slots: faceSemaphoreSlots,
      },
      previewQueue: getPreviewQueueDiagnostics(),
    }, null, 2), 'utf8');
    if (settings) {
      const redacted = {
        ...settings,
        licenseKey: settings.licenseKey ? '[redacted]' : '',
        licenseActivationCode: settings.licenseActivationCode ? '[redacted]' : '',
        ftpConfig: { ...settings.ftpConfig, password: settings.ftpConfig.password ? '[redacted]' : '' },
        ftpDestConfig: { ...settings.ftpDestConfig, password: settings.ftpDestConfig.password ? '[redacted]' : '' },
      };
      await writeFile(path.join(dir, 'settings-redacted.json'), JSON.stringify(redacted, null, 2), 'utf8');
    }
    try {
      const file = log.transports.file.getFile();
      if (file?.path) await copyFile(file.path, path.join(dir, 'keptra.log'));
    } catch {
      // Log export is best-effort; diagnostics JSON is still useful.
    }
    return dir;
  });

  handleIpc(IPC.DIAGNOSTICS_SNAPSHOT, async () => {
    return buildDiagnosticsSnapshot();
  });

  handleIpc(IPC.MAC_FIRST_RUN_DOCTOR, async (): Promise<MacFirstRunDoctor> => {
    const resources = await getModelResourceStatus();
    const checks: MacFirstRunDoctor['checks'] = [
      {
        id: 'manual-dmg',
        label: 'Manual DMG updates',
        ok: process.platform === 'darwin',
        detail: process.platform === 'darwin'
          ? 'macOS updates are presented as DMG downloads and manual drag-to-Applications installs.'
          : 'This doctor is intended for macOS release checks.',
      },
      {
        id: 'onnx-runtime',
        label: 'ONNX runtime resource',
        ok: resources.onnxRuntimeNode,
        detail: resources.onnxRuntimeNode ? 'Packaged onnxruntime-node resource found.' : 'Missing packaged onnxruntime-node resource.',
      },
      {
        id: 'models',
        label: 'Face model resources',
        ok: resources.models.every((model) => model.exists && (model.bytes ?? 0) > 0),
        detail: resources.models.map((model) => `${model.name}:${model.exists ? `${model.bytes ?? 0} bytes` : 'missing'}`).join(', '),
      },
    ];

    if (process.platform === 'darwin') {
      const appPath = app.getPath('exe');
      const quarantine = await execFileAsync('xattr', ['-p', 'com.apple.quarantine', appPath], { timeout: 5000 })
        .then((result) => result.stdout.trim())
        .catch(() => '');
      checks.push({
        id: 'quarantine',
        label: 'Quarantine flag',
        ok: quarantine.length === 0,
        detail: quarantine ? `Quarantine attribute present: ${quarantine}` : 'No quarantine attribute reported on the executable.',
      });
      const spctl = await execFileAsync('spctl', ['--assess', '--type', 'execute', '--verbose=2', appPath], { timeout: 10000 })
        .then((result) => result.stderr.trim() || result.stdout.trim())
        .catch((error) => error instanceof Error ? error.message : String(error));
      checks.push({
        id: 'gatekeeper',
        label: 'Gatekeeper assessment',
        ok: /accepted/i.test(spctl),
        detail: spctl || 'No Gatekeeper output.',
      });
    }

    return {
      platform: process.platform,
      arch: process.arch,
      supported: process.platform === 'darwin',
      appVersion: app.getVersion(),
      updateMode: process.platform === 'darwin' ? 'manual-dmg' : 'installer',
      resources,
      checks,
    };
  });

  // Settings
  handleIpc(IPC.SETTINGS_GET, async () => {
    return loadSettings();
  });

  handleIpc(IPC.SETTINGS_SET, async (_event, settings: Partial<AppSettings>) => {
    await saveSettings(settings);
    const merged = await loadSettings();
    await scheduleFtpSync(merged);
  }, ([settings]) => isSettingsPatch(settings) ? null : ipcError('VALIDATION_ERROR', 'Invalid settings patch payload.'));

  handleIpc(IPC.WATCH_FOLDERS_GET, async () => {
    const settings = await loadSettings();
    return settings.watchFolders ?? [];
  });

  handleIpc(IPC.WATCH_FOLDERS_SET, async (_event, folders: WatchFolder[]) => {
    const watchFolders = normalizeWatchFolders(folders);
    await saveSettings({ watchFolders });
    return watchFolders;
  }, ([folders]) => Array.isArray(folders) ? null : ipcError('VALIDATION_ERROR', 'Invalid watch folders payload.'));

  handleIpc(IPC.LICENSE_ACTIVATE, async (_event, key: string) => {
    const existing = await loadSettings();
    const status = await activateLicenseInput(key);
    if (status.valid && status.key) {
      await saveSettings({
        licenseKey: status.key,
        licenseActivationCode: status.activationCode ?? '',
        licenseStatus: status,
      });
      const settings = await loadSettings();
      return settings.licenseStatus ?? status;
    }
    if (!status.valid && !existing.licenseKey?.trim() && !existing.licenseActivationCode?.trim()) {
      await saveSettings({ licenseKey: '', licenseActivationCode: '', licenseStatus: status });
    }
    return status;
  });

  handleIpc(IPC.LICENSE_CLEAR, async () => {
    await saveSettings({
      licenseKey: '',
      licenseActivationCode: '',
      licenseStatus: { valid: false, message: 'License removed.', status: 'unknown' as const },
    });
    return { valid: false, message: 'License removed.', status: 'unknown' as const };
  });

  handleIpc(IPC.OPEN_EXTERNAL, async (_event, url: string) => {
    await shell.openExternal(url);
  }, ([url]) => isSafeHttpsUrl(url) ? null : ipcError('VALIDATION_ERROR', 'Invalid URL payload.'));

  // Updates
  handleIpc(IPC.UPDATE_OPEN_RELEASE, async (_event, url: string) => {
    await shell.openExternal(url);
  }, ([url]) => isAllowlistedUpdateUrl(url) ? null : ipcError('VALIDATION_ERROR', 'Release URL failed allowlist trust checks.'));

  handleIpc(IPC.UPDATE_CHECK_NOW, async () => {
    return refreshUpdateState();
  });

  handleIpc(IPC.UPDATE_REPAIR, async () => {
    return repairUpdates();
  });

  handleIpc(IPC.UPDATE_FETCH_HISTORY, async () => {
    const licenseKey = await getStoredLicenseKey();
    return fetchUpdateHistory(licenseKey);
  });

  handleIpc(IPC.UPDATE_DOWNLOAD, async () => {
    const latest = lastUpdateState ?? await refreshUpdateState();
    const downloadUrl = latest.downloadUrl;

    // Prefer the hosted installer/package link. It's more reliable than the
    // legacy native updater feed and works for both Windows and macOS builds.
    if (downloadUrl) {
      if (!isAllowlistedUpdateUrl(downloadUrl)) {
        logUpdateDiagnostic('blocked-download-url', { latestVersion: latest.latestVersion });
        return { ok: false as const, message: 'Update download URL failed trust checks.' };
      }
      if (downloadedInstallerPath && downloadedInstallerVersion === latest.latestVersion) {
        lastUpdateState = {
          ...latest,
          status: 'ready',
          installMode: process.platform === 'darwin' ? 'manual-dmg' : 'installer',
          message: process.platform === 'darwin'
            ? 'DMG already downloaded. Open it and drag Keptra to Applications.'
            : 'Installer already downloaded. Install update when you are ready.',
        };
        sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
        return { ok: true as const };
      }

      lastUpdateState = {
        ...latest,
        status: 'downloading',
        installMode: process.platform === 'darwin' ? 'manual-dmg' : 'installer',
        message: process.platform === 'darwin' ? 'Downloading DMG inside Keptra...' : 'Downloading installer inside Keptra...',
      };
      sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);

      try {
        const versionLabel = latest.latestVersion || latest.releaseName || app.getVersion();
        const localInstaller = await downloadInstallerAsset(downloadUrl, versionLabel);
        downloadedInstallerPath = localInstaller;
        downloadedInstallerVersion = latest.latestVersion || versionLabel;
        downloadedUpdateKind = 'installer';

        lastUpdateState = {
          ...latest,
          status: 'ready',
          installMode: process.platform === 'darwin' ? 'manual-dmg' : 'installer',
          message: process.platform === 'darwin'
            ? 'DMG downloaded. Open it and drag Keptra to Applications.'
            : 'Installer downloaded. Install update to finish switching versions.',
        };
        sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
        return { ok: true as const };
      } catch (error) {
        lastUpdateState = {
          ...latest,
          status: 'error',
          message: error instanceof Error
            ? error.message
            : 'Could not download the installer inside Keptra.',
        };
        sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
        return {
          ok: false as const,
          message: lastUpdateState.message,
        };
      }
    }

    if (latest.releaseUrl) {
      if (!isAllowlistedUpdateUrl(latest.releaseUrl)) {
        logUpdateDiagnostic('blocked-release-url', { latestVersion: latest.latestVersion });
        return { ok: false as const, message: 'Release URL failed trust checks.' };
      }
      return {
        ok: false as const,
        message: 'This release only has notes right now. Add a hosted installer package to download inside the app.',
      };
    }

    if (latest.feedUrl && canUseNativeUpdater()) {
      try {
        ensureAutoUpdaterConfigured(latest.feedUrl);
        downloadedUpdateKind = 'native';
        downloadedInstallerPath = null;
        downloadedInstallerVersion = latest.latestVersion ?? null;
        lastUpdateState = {
          ...latest,
          status: 'downloading',
          message: 'Downloading the latest update...',
        };
        sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
        (autoUpdater as unknown as { checkForUpdates: () => void }).checkForUpdates();
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, message: error instanceof Error ? error.message : 'Could not start the updater.' };
      }
    }

    return { ok: false as const, message: 'No download is available for this release yet.' };
  });

  handleIpc(IPC.UPDATE_INSTALL, async () => {
    if (downloadedInstallerPath && downloadedUpdateKind === 'installer') {
      // Verify the file still exists — it may have been cleared since download
      const { existsSync } = await import('node:fs');
      if (!existsSync(downloadedInstallerPath)) {
        downloadedInstallerPath = null;
        downloadedInstallerVersion = null;
        downloadedUpdateKind = null;
        lastUpdateState = { ...(lastUpdateState ?? { currentVersion: app.getVersion() }), status: 'available' };
        sendToRenderer(IPC.UPDATE_STATUS, lastUpdateState);
        return { ok: false as const, message: 'Installer file was removed. Please download the update again.' };
      }
      try {
        await launchDownloadedInstaller(downloadedInstallerPath);
        return { ok: true as const };
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : 'Could not launch the installer.',
        };
      }
    }

    if (canUseNativeUpdater() && downloadedUpdateKind === 'native') {
      try {
        (autoUpdater as unknown as { quitAndInstall: () => void }).quitAndInstall();
        return { ok: true as const };
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : 'Could not apply the downloaded update.',
        };
      }
    }

    if (!canUseNativeUpdater()) {
      return { ok: false as const, message: 'No downloaded installer is ready yet.' };
    }
    if (lastUpdateState?.status !== 'ready') {
      return { ok: false as const, message: 'No downloaded update is ready to install yet.' };
    }
    (autoUpdater as unknown as { quitAndInstall: () => void }).quitAndInstall();
    return { ok: true as const };
  });

  // FTP source
  handleIpc(IPC.FTP_PROBE, async (_event, config: FtpConfig) => {
    return probeFtp(config);
  }, ([config]) => isFtpConfig(config) ? null : ipcError('VALIDATION_ERROR', 'Invalid FTP config payload.'));

  let ftpAbort: AbortController | null = null;
  handleIpc(IPC.FTP_MIRROR_START, async (_event, config: FtpConfig) => {
    if (ftpAbort) return { ok: false as const, error: 'An FTP mirror is still running.' };
    const controller = new AbortController();
    ftpAbort = controller;
    try {
      const stagingDir = await mirrorFtp(
        config,
        (done, total, name) => {
          if (!controller.signal.aborted) sendToRenderer(IPC.FTP_MIRROR_PROGRESS, { done, total, name });
        },
        controller.signal,
      );
      if (controller.signal.aborted) return { ok: false as const, cancelled: true };
      return { ok: true as const, stagingDir };
    } catch (err) {
      if (controller.signal.aborted) return { ok: false as const, cancelled: true };
      const message = err instanceof Error ? err.message : 'FTP mirror failed';
      return { ok: false as const, error: message };
    } finally {
      ftpAbort = null;
    }
  }, ([config]) => isFtpConfig(config) ? null : ipcError('VALIDATION_ERROR', 'Invalid FTP config payload.'));

  handleIpc(IPC.FTP_MIRROR_CANCEL, async () => {
    ftpAbort?.abort();
  });

  handleIpc(IPC.FTP_SYNC_RUN, async () => {
    const status = await runAutomatedFtpSync('manual');
    return { ok: status.state !== 'error', status };
  });

  // Eject
  handleIpc(IPC.EJECT_VOLUME, async (_event, volumePath: string) => {
    return ejectVolume(volumePath);
  }, ([volumePath]) => isSafePath(volumePath) ? null : ipcError('VALIDATION_ERROR', 'Invalid volume path payload.'));

  // Free space
  handleIpc(IPC.DISK_FREE_SPACE, async (_event, dirPath: string) => {
    return getFreeSpace(dirPath);
  }, ([dirPath]) => isSafePath(dirPath) ? null : ipcError('VALIDATION_ERROR', 'Invalid directory path payload.'));

  // Workflow — manifest export (CSV/JSON of the current scan list)
  handleIpc(IPC.EXPORT_MANIFEST, async (_event, format: 'csv' | 'json') => {
    const result = await dialog.showSaveDialog({
      title: 'Export import manifest',
      defaultPath: `import-manifest.${format}`,
      filters: [
        format === 'csv'
          ? { name: 'CSV', extensions: ['csv'] }
          : { name: 'JSON', extensions: ['json'] },
      ],
    });
    if (result.canceled || !result.filePath) return null;

    await measurePerformance('export.manifest', () => writeManifestFile(result.filePath!, scannedFiles, format));
    return result.filePath;
  });

  handleIpc(IPC.EXPORT_LIGHTROOM_HANDOFF, async (_event, files?: MediaFile[]) => {
    const handoffFiles = Array.isArray(files) && files.length > 0 ? files : scannedFiles;
    const result = await dialog.showOpenDialog({
      title: 'Choose Lightroom handoff folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const latestLedger = await readLatestImportLedger();
    const sourcePaths = new Set(handoffFiles.map((file) => file.path));
    const matchingLedger = latestLedger
      ? {
          ...latestLedger,
          items: latestLedger.items.filter((item) => sourcePaths.has(item.sourcePath)),
        }
      : undefined;
    return writeLightroomHandoff(handoffFiles, {
      ledger: matchingLedger && matchingLedger.items.length > 0 ? matchingLedger : undefined,
      outputRoot: result.filePaths[0],
      source: 'current-session',
    });
  }, ([files]) => files == null || isMediaFileArray(files) ? null : ipcError('VALIDATION_ERROR', 'Invalid Lightroom handoff file payload.'));

  handleIpc(IPC.EXPORT_CONTACT_SHEET, async (_event, files: MediaFile[]) => {
    const result = await dialog.showSaveDialog({
      title: 'Export contact sheet',
      defaultPath: 'import-contact-sheet.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePath) return null;

    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    try {
      const selectedFiles = Array.isArray(files) && files.length > 0 ? files : scannedFiles;
      const html = contactSheetHtml(await contactSheetFiles(selectedFiles));
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      await win.webContents.executeJavaScript(`
        Promise.all(Array.from(document.images).map((img) => {
          if (img.complete) return true;
          return new Promise((resolve) => {
            img.onload = img.onerror = resolve;
          });
        }))
      `);
      const pdf = await win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { marginType: 'default' },
      });
      await writeFile(result.filePath, pdf);
      return result.filePath;
    } finally {
      win.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // Face analysis (onnxruntime-node)
  // ---------------------------------------------------------------------------

  /**
   * Returns true when the ONNX face models are present on disk.
   * The renderer uses this to show/hide face-related UI affordances.
   */
  handleIpc(IPC.FACE_EXECUTION_PROVIDER, () => {
    return {
      ep: getActualExecutionProvider(),
      models: getFaceProviderDiagnostics(),
      productionFastDetectors: getProductionFastDetectorRuntimeStatus(),
    };
  });

  // Diagnostic: run a quick benchmark and return timing + EP info
  handleIpc('face:diagnose', async () => {
    return diagnoseFaceEngine();
  });

  handleIpc(IPC.FACE_MODELS_AVAILABLE, () => {
    return faceModelsAvailable();
  });

  /**
   * Returns GPU availability status (null = not yet determined, true/false after first analysis).
   * The renderer can show this in UI or logging for diagnostics.
   */
  handleIpc(IPC.FACE_GPU_AVAILABLE, () => {
    return isGpuAvailable();
  });

  handleIpc(IPC.FACE_CANCEL_QUEUE, () => {
    cancelPendingFaceJobs();
    return { ok: true };
  });

  handleIpc(IPC.FACE_GPU_STRESS_TEST, async (_event, durationMs?: number, streams?: number) => {
    return runFaceGpuStressTest(durationMs, streams);
  }, ([durationMs, streams]) =>
    isOptionalBoundedNumber(durationMs, 2000, 30000) && isOptionalBoundedNumber(streams, 1, 32)
      ? null
      : ipcError('VALIDATION_ERROR', 'Invalid face GPU stress-test payload.'));

  handleIpc(IPC.GPU_LIST, async () => {
    return listWindowsGpus().catch(() => []);
  });

  /**
   * Analyse faces in one or more image files.
   *
   * Input:  string | string[]  — absolute path(s) to image files
   * Output: Array<{
   *   path: string,
   *   boxes: FaceBox[],
   *   personBoxes: FaceBox[],
   *   embeddings: string[],   // hex-serialised Float32Array per face
   *   faceCount: number,
   *   personCount: number,
   * }>
   *
   * Errors per file are returned as { path, error } rather than throwing, so
   * one bad file doesn't abort the whole batch.
   */
  // Semaphore is now module-level (see top of file) so loadSettings can init it.

  handleIpc(IPC.FACE_ANALYZE, async (
    _event,
    input: string | string[],
    options?: {
      profile?: FaceAnalysisProfile;
      orientation?: number;
      orientations?: number[];
      identity?: FaceCacheIdentityHint;
      identities?: FaceCacheIdentityHint[];
      sportsMode?: boolean;
      embeddingLimit?: number;
    },
  ) => {
    // Validation (including main-owned path registration) runs before this
    // callback. Entering it is therefore an explicit, bounded recreation of
    // local face/subject data after a privacy purge.
    await reopenLocalFaceDataPersistence();
    const paths = Array.isArray(input) ? input : [input];
    const profile = options?.profile ?? 'full';
    const orientationsByPath = new Map(paths.map((filePath, index) => [
      filePath,
      (paths.length === 1 ? options?.orientation : options?.orientations?.[index]) as
        1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | undefined,
    ]));
    const identitiesByPath = new Map(paths.map((filePath, index) => [
      filePath,
      paths.length === 1 ? options?.identity : options?.identities?.[index],
    ]));
    // Capture before any cache/model availability awaits. A source switch
    // during those reads must not let an old request inherit the new
    // generation and enter native preprocessing as if it were current.
    const requestGeneration = faceQueueGeneration;

    const task = async (): Promise<object[]> => {
      // ── Phase 1: parallel cache lookup (no semaphore — pure disk reads) ──
      const faceOptions = getFaceFeatureOptions(profile);
      const fastDetectorPairActive = await isNanoDetSportsFallbackActive();
      const sportsFallbackActive = options?.sportsMode === true && faceOptions.personDetection && fastDetectorPairActive;
      const cacheResults = await Promise.all(paths.map(async (filePath) => {
        const registeredFile = scannedFilesByPath.get(filePath);
        if (!registeredFile) return { filePath, cached: null, identity: undefined };
        // Renderer hints are never cache authority. Re-stat once here, then
        // reuse the verified identity for cache get/set so a modified source
        // cannot receive a stale result and an untrusted renderer cannot spoof
        // another file version.
        const currentStat = await stat(filePath).catch(() => null);
        const identity = currentStat
          ? { size: currentStat.size, mtimeMs: currentStat.mtimeMs }
          : undefined;
        const suppliedIdentity = identitiesByPath.get(filePath);
        if (suppliedIdentity && identity && (
          suppliedIdentity.size !== identity.size || suppliedIdentity.mtimeMs !== identity.mtimeMs
        )) {
          log.warn(`[face-analysis] ignored stale renderer identity for registered path: ${filePath}`);
        }
        let cached = await getCachedFaceResult(filePath, {
          ...faceOptions,
          eyeDetail: profile !== 'detect',
          sportsSafeguards: options?.sportsMode === true && faceOptions.personDetection,
          fastFaceDetection: fastDetectorPairActive,
          fastPersonDetection: fastDetectorPairActive && profile !== 'detect' && faceOptions.personDetection,
          detectorPipelineFingerprint: fastDetectorPairActive
            ? PRODUCTION_FAST_DETECTOR_FINGERPRINT
            : undefined,
          embeddingLimit: profile === 'full' && faceOptions.faceMatching
            ? Math.min(faceOptions.embeddingLimit, options?.embeddingLimit ?? faceOptions.embeddingLimit)
            : faceOptions.embeddingLimit,
          analysisDepth: profile,
          identity,
        }).catch(() => null);
        // Installing and explicitly enabling the evaluated sports fallback is
        // a feature upgrade only for the disagreement cohort. Preserve normal
        // person-positive hits, but enrich face-positive/body-zero cache rows.
        if (
          sportsFallbackActive && cached &&
          cached.result.personBoxes.length === 0 &&
          cached.result.features?.personFallback !== true
        ) {
          cached = null;
        }
        return { filePath, cached, identity };
      }));

      const verifiedIdentitiesByPath = new Map(cacheResults.map(({ filePath, identity }) => [filePath, identity]));

      const hits: object[] = [];
      const misses: string[] = [];
      for (const { filePath, cached } of cacheResults) {
        if (cached) {
          const personBoxes = profile !== 'detect' && faceOptions.personDetection ? cached.result.personBoxes : [];
          const embeddings = profile === 'full' && faceOptions.faceMatching ? cached.hexEmbeddings : [];
          const embeddingBoxes = profile === 'full' && faceOptions.faceMatching ? cached.result.embeddingBoxes ?? [] : [];
          hits.push({
            path: filePath,
            boxes: cached.result.boxes,
            personBoxes,
            embeddings,
            embeddingBoxes,
            faceLandmarks: cached.result.faceLandmarks,
            poses: profile === 'full' && faceOptions.poseAnalysis ? cached.result.poses ?? [] : [],
            faceCount: cached.result.boxes.length,
            personCount: personBoxes.length,
            features: {
              faceDetection: true,
              personDetection: cached.result.features?.personDetection ?? false,
              faceMatching: cached.result.features?.faceMatching ?? false,
              poseAnalysis: cached.result.features?.poseAnalysis ?? false,
              poseAnalysisAvailable: poseModelAvailable(),
              personFallback: cached.result.features?.personFallback ?? false,
              personFallbackExecuted: cached.result.features?.personFallbackExecuted ?? false,
              personFallbackCorroborated: cached.result.features?.personFallbackCorroborated ?? false,
              eyeDetail: cached.result.features?.eyeDetail ?? false,
              sportsSafeguards: cached.result.features?.sportsSafeguards ?? false,
              fastFaceDetection: cached.result.features?.fastFaceDetection ?? false,
              fastPersonDetection: cached.result.features?.fastPersonDetection ?? false,
              faceLandmarks: cached.result.features?.faceLandmarks ?? false,
              faceDetectorId: cached.result.features?.faceDetectorId,
              personDetectorId: cached.result.features?.personDetectorId,
              detectorPipelineFingerprint: cached.result.features?.detectorPipelineFingerprint,
            },
          });
        } else {
          misses.push(filePath);
        }
      }
      if (requestGeneration !== faceQueueGeneration) {
        return paths.map((filePath) => ({
          path: filePath,
          boxes: [],
          personBoxes: [],
          embeddings: [],
          embeddingBoxes: [],
          faceCount: 0,
          personCount: 0,
          error: STALE_FACE_JOB,
        }));
      }
      if (misses.length === 0) return hits;

      // ── Phase 2: ONNX inference for cache misses (semaphore-limited) ──
      // Capture generation before any awaits so stale jobs from a previous
      // source can be detected and dropped without running ONNX inference.
      const capturedGen = requestGeneration;
      const onnxResults = await Promise.all(misses.map(async (filePath) => {
        let releaseFaceSlot: (() => void) | undefined;
        try {
          releaseFaceSlot = await acquireFaceSemaphore(capturedGen, profile);
        } catch (err: unknown) {
          // Stale job (scan source changed) — the file was never actually analysed.
          // Mark it with `error` (not a bare empty result) so callers don't confuse
          // "cancelled before running" with "ran and found zero faces" — the renderer
          // relies on that distinction to decide whether the file is retryable.
          if ((err as Error).message === STALE_FACE_JOB) {
            return { path: filePath, boxes: [], personBoxes: [], embeddings: [], embeddingBoxes: [], faceCount: 0, personCount: 0, error: STALE_FACE_JOB };
          }
          throw err;
        }
        try {
          const orientation = resolveTrustedFaceOrientation(
            scannedFilesByPath.get(filePath),
            orientationsByPath.get(filePath),
          );
          // A cache miss can mean “richer features required”, not “no prior
          // analysis”. Seed enrichment from the best shallower record so a
          // subjects→full transition does not decode and detect everything a
          // second time.
          // A detector-only record may have been produced from a compact
          // scanner thumbnail. Never carry those face boxes into eye/identity
          // or subject analysis: deeper profiles must run on their 1024px
          // analysis surface. A subjects record remains a safe seed for full
          // pose/embedding enrichment without repeating detection.
          const cachedSeed = profile === 'detect'
            ? undefined
            : (await getBestCachedFaceResult(
                filePath,
                verifiedIdentitiesByPath.get(filePath),
                'subjects',
              ).catch(() => null))?.result;
          // A legacy result is useful only while the promoted pair is absent.
          // Once the verified fast route is active, seeding from legacy boxes
          // would tell the resume planner that detection was already complete
          // and permanently prevent the YuNet/NanoDet upgrade.
          const seed = fastDetectorPairActive && cachedSeed && !(
            cachedSeed.features?.fastFaceDetection === true &&
            cachedSeed.features?.detectorPipelineFingerprint === PRODUCTION_FAST_DETECTOR_FINGERPRINT &&
            (profile === 'detect' || !faceOptions.personDetection ||
              cachedSeed.features?.fastPersonDetection === true)
          ) ? undefined : cachedSeed;
          const { boxes, personBoxes, embeddings, embeddingBoxes, faceLandmarks, poses, features } = await analyzeFaces(filePath, {
            profile,
            orientation,
            seed,
            sportsMode: options?.sportsMode === true,
            embeddingLimit: options?.embeddingLimit,
          });
          if (capturedGen !== faceQueueGeneration) {
            return { path: filePath, boxes: [], personBoxes: [], embeddings: [], embeddingBoxes: [], poses: [], faceCount: 0, personCount: 0, error: STALE_FACE_JOB };
          }
          // Cache identity is established before the job enters the scheduler,
          // but a large queue leaves ample time for removable media or a live
          // source file to be replaced. Re-stat after inference and refuse both
          // the result and cache write unless the bytes still have the exact
          // identity that was analysed. Renderer hints are deliberately not
          // involved in this decision.
          const expectedIdentity = verifiedIdentitiesByPath.get(filePath);
          const completedStat = await stat(filePath).catch(() => null);
          if (
            !expectedIdentity || !completedStat ||
            completedStat.size !== expectedIdentity.size ||
            completedStat.mtimeMs !== expectedIdentity.mtimeMs
          ) {
            return {
              path: filePath,
              boxes: [],
              personBoxes: [],
              embeddings: [],
              embeddingBoxes: [],
              poses: [],
              faceCount: 0,
              personCount: 0,
              error: 'Source changed while AI analysis was running; retrying with the current file.',
              errorCode: 'SOURCE_CHANGED',
            };
          }
          const hexEmbeddings = embeddings.map(serializeEmbedding);
          await setCachedFaceResult(
            filePath,
            { boxes, personBoxes, embeddings, embeddingBoxes, faceLandmarks, poses, features },
            hexEmbeddings,
            profile,
            expectedIdentity,
          ).catch(() => undefined);
          await new Promise<void>((resolve) => setImmediate(resolve));
          return {
            path: filePath,
            boxes,
            personBoxes,
            embeddings: hexEmbeddings,
            embeddingBoxes: embeddingBoxes ?? [],
            faceLandmarks,
            poses: poses ?? [],
            faceCount: boxes.length,
            personCount: personBoxes.length,
            features: {
              faceDetection: true,
              personDetection: features?.personDetection ?? false,
              faceMatching: features?.faceMatching ?? false,
              poseAnalysis: features?.poseAnalysis ?? false,
              poseAnalysisAvailable: poseModelAvailable(),
              personFallback: features?.personFallback ?? false,
              personFallbackExecuted: features?.personFallbackExecuted ?? false,
              personFallbackCorroborated: features?.personFallbackCorroborated ?? false,
              eyeDetail: features?.eyeDetail ?? false,
              sportsSafeguards: features?.sportsSafeguards ?? false,
              fastFaceDetection: features?.fastFaceDetection ?? false,
              fastPersonDetection: features?.fastPersonDetection ?? false,
              faceLandmarks: features?.faceLandmarks ?? false,
              faceDetectorId: features?.faceDetectorId,
              personDetectorId: features?.personDetectorId,
              detectorPipelineFingerprint: features?.detectorPipelineFingerprint,
            },
          };
        } catch (err: unknown) {
          const errorCode = isRecord(err) && typeof err.code === 'string' ? err.code : undefined;
          return {
            path: filePath,
            boxes: [] as object[],
            personBoxes: [] as object[],
            embeddings: [] as string[],
            embeddingBoxes: [] as object[],
            faceCount: 0,
            personCount: 0,
            error: (err as Error).message,
            ...(errorCode ? { errorCode } : {}),
          };
        } finally {
          releaseFaceSlot?.();
        }
      }));

      // Merge hits + misses in original path order
      const allByPath = new Map<string, object>();
      for (const r of [...hits, ...onnxResults]) {
        allByPath.set((r as { path: string }).path, r);
      }
      return paths.map((p) => allByPath.get(p) ?? {
        path: p, boxes: [], personBoxes: [], embeddings: [], embeddingBoxes: [], faceCount: 0, personCount: 0,
        error: 'result missing',
      });
    };

    return task();
  }, ([input, options]) => isFaceAnalysisInput(input) && isFaceAnalysisOptions(options)
    && (Array.isArray(input) ? input : [input]).every((filePath) => scannedFilesByPath.has(filePath))
    && !(Array.isArray(input) && input.length > 1 && isRecord(options) && options.orientation != null)
    && !(Array.isArray(input) && input.length > 1 && isRecord(options) && options.identity != null)
    && !(isRecord(options) && options.orientations != null
      && (!Array.isArray(input) || options.orientations.length !== input.length))
    && !(isRecord(options) && options.identities != null
      && (!Array.isArray(input) || options.identities.length !== input.length))
    ? null
    : ipcError('VALIDATION_ERROR', 'Invalid face analysis payload.'));

  // Allow renderer to update face concurrency at runtime
  handleIpc('face:set-concurrency', (_event, n: number) => {
    setFaceConcurrency(n);
  }, ([n]) => isNumber(n) && n >= 1 && n <= FACE_CONCURRENCY_HARD_MAX ? null : ipcError('VALIDATION_ERROR', 'Invalid face concurrency payload.'));

  // Clear the on-disk thumbnail/preview cache (temp folder).
  handleIpc(IPC.CACHE_CLEAR, async () => {
    try {
      const tmpDir = path.join(app.getPath('temp'), 'photo-importer-thumbs');
      await rm(tmpDir, { recursive: true, force: true });
      await mkdir(tmpDir, { recursive: true });
      await runPreviewCacheMaintenance();
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  });

  void runPreviewCacheMaintenance().catch((error) => log.warn('[cache] startup maintenance failed', error));

  // One privacy boundary: clear reconstructible inference cache and remove
  // face/body regions, pose keypoints, embeddings, and derived review evidence
  // from every durable session and catalog row. Photos/import history remain.
  handleIpc(IPC.FACE_CACHE_CLEAR, async () => {
    // Set the barrier before the first await so later stale renderer saves or
    // catalog batches cannot recreate the data after this purge transaction.
    localFaceDataPersistenceBlocked = true;
    if (localFaceDataPurgeBarrier) await localFaceDataPurgeBarrier;
    // A second concurrent clear may have completed while we waited; start a
    // fresh barrier and reassert the block before touching any store.
    localFaceDataPersistenceBlocked = true;
    let releaseBarrier: (() => void) | undefined;
    const purgeBarrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    localFaceDataPurgeBarrier = purgeBarrier;
    try {
      cancelPendingFaceJobs();
      clearPendingSessionRestore();
      clearImageDecodeCache();
      scannedFiles = scannedFiles.map(stripLocalFaceAndSubjectData);
      scannedFilesByPath = new Map(scannedFiles.map((file) => [file.path, file]));
      if (latestRestorableSession) {
        const files = latestRestorableSession.files.map(stripLocalFaceAndSubjectData);
        latestRestorableSession = {
          ...latestRestorableSession,
          files,
          filesByPath: new Map(files.map((file) => [file.path, file])),
        };
      }
      // Renderer IPC is ordered. Drain every earlier catalog embedding write
      // before the purge so a slow JSON commit cannot resurrect stale data.
      await catalogFaceMetadataWriteChain.catch(() => undefined);
      const [cacheResult, sessionResult, catalogResult] = await Promise.allSettled([
        clearFaceCache(),
        getSessionStoreService().then((store) => store.purgeFaceData()),
        getCatalogService().then((catalog) => catalog.purgeFaceData()),
      ]);
      if (sessionResult.status === 'fulfilled') {
        latestRestorableSession = null;
        latestRestorableSummary = null;
      }
      const failures = [cacheResult, sessionResult, catalogResult]
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
      return {
        success: failures.length === 0,
        cacheCleared: cacheResult.status === 'fulfilled',
        sessionFilesPurged: sessionResult.status === 'fulfilled' ? sessionResult.value.sessionFilesPurged : 0,
        catalogFilesPurged: catalogResult.status === 'fulfilled' ? catalogResult.value.catalogFilesPurged : 0,
        ...(failures.length > 0 ? { error: failures.join('; ') } : {}),
      };
    } finally {
      releaseBarrier?.();
      if (localFaceDataPurgeBarrier === purgeBarrier) localFaceDataPurgeBarrier = null;
    }
  });

  // Return the detected device performance tier profile
  handleIpc(IPC.DEVICE_TIER_GET, async () => {
    const settings = await loadSettings();
    return detectDeviceTier(
      settings.perfTier && settings.perfTier !== 'auto' ? settings.perfTier : undefined
    );
  });

  // Prewarm ONNX face engine 5s after startup so first analysis is fast
  setTimeout(() => {
    void (async () => {
      try {
        const { prewarmFaceEngine } = await import('./services/face-engine');
        await prewarmFaceEngine();
      } catch { /* non-fatal */ }
    })();
  }, 5000);

  setTimeout(() => {
    void refreshUpdateState();
  }, 3000);
}

/**
 * Apply the renderer's intent to the current scan.
 *
 *   1. If config.selectedPaths is an array, keep only those files — this is
 *      the "I Cmd+clicked 40 thumbnails and hit Import" case — while still
 *      respecting duplicate skipping when enabled. An empty array is an
 *      explicit empty scope, not a request to fall back to every file.
 *   2. Else, drop rejected files. If skipDuplicates, also drop known dupes.
 *
 * Files with no destPath computed are always dropped (date parse failed).
 */
function filterFilesForImport(all: MediaFile[], config: ImportConfig): MediaFile[] {
  const selected = Array.isArray(config.selectedPaths)
    ? new Set(config.selectedPaths)
    : null;
  return all.filter((f) => {
    if (!f.destPath) return false;
    if (selected && !selected.has(f.path)) return false;
    if (!config.includeRejected && f.pick === 'rejected') return false;
    if (config.skipDuplicates && f.duplicate) return false;
    return true;
  });
}

function autoImportQueueKey(item: QueuedAutoImport): string {
  return `${item.volume.path}\0${item.destRoot ?? ''}`;
}

function queueAutoImport(volume: Volume, options: Omit<QueuedAutoImport, 'volume'> = {}): void {
  const item: QueuedAutoImport = { volume, ...options };
  const key = autoImportQueueKey(item);
  if (currentAutoImportPath === key) return;
  if (autoImportQueue.some((queued) => autoImportQueueKey(queued) === key)) return;
  autoImportQueue.push(item);
  void processAutoImportQueue();
}

async function processAutoImportQueue(): Promise<void> {
  if (autoImportRunning) return;
  autoImportRunning = true;
  try {
    while (autoImportQueue.length > 0) {
      const item = autoImportQueue.shift();
      if (item) {
        currentAutoImportPath = autoImportQueueKey(item);
        await runAutoImport(item.volume, item);
        currentAutoImportPath = null;
      }
    }
  } finally {
    currentAutoImportPath = null;
    autoImportRunning = false;
  }
}

// Auto-import worker. Runs one volume at a time because the scan/import
// services share process-level state and importFiles aborts a previous run.
async function runAutoImport(volume: Volume, options: Omit<QueuedAutoImport, 'volume'> = {}): Promise<void> {
  const settings = await loadSettings();
  if (options.requireGlobalAutoImport !== false && !settings.autoImport) return;
  const destRoot = (options.destRoot || settings.autoImportDestRoot || '').trim();
  if (!destRoot) return;
  if (!settings.licenseStatus?.valid) return;
  const autoEject = options.autoEject ?? settings.autoEject;

  sendToRenderer(IPC.AUTO_IMPORT_STARTED, {
    volumePath: volume.path,
    destRoot,
  });

  try {
    latestRestorableSession = null;
    latestRestorableSummary = null;
    pendingSessionRegistration = null;
    clearPendingSessionRestore();
    scannedFiles = [];
    scannedFilesByPath = new Map();
    const scanGeneration = ++scanEventGeneration;
    const scanId = `auto-${scanGeneration}-${Date.now().toString(36)}`;
    const thumbnailBuffer = new Map<string, string>();
    let thumbnailFlushTimer: NodeJS.Timeout | null = null;
    const flushThumbnailBuffer = () => {
      if (thumbnailFlushTimer) {
        clearTimeout(thumbnailFlushTimer);
        thumbnailFlushTimer = null;
      }
      if (scanGeneration !== scanEventGeneration) {
        thumbnailBuffer.clear();
        return;
      }
      if (thumbnailBuffer.size === 0) return;
      const batch = Array.from(thumbnailBuffer.entries());
      thumbnailBuffer.clear();
      for (const [filePath, thumbnail] of batch) {
        sendToRenderer(IPC.SCAN_THUMBNAIL, scanId, filePath, thumbnail);
      }
    };
    const scheduleThumbnailFlush = () => {
      if (thumbnailBuffer.size >= 32) {
        flushThumbnailBuffer();
        return;
      }
      if (!thumbnailFlushTimer) thumbnailFlushTimer = setTimeout(flushThumbnailBuffer, 120);
    };
    const pattern = settings.folderPreset === 'custom'
      ? settings.customPattern
      : undefined; // main-process default is '{YYYY}-{MM}-{DD}/{filename}'
    const total = await scanFiles(
      volume.path,
      (batch) => {
        if (scanGeneration !== scanEventGeneration) return;
        scannedFiles.push(...batch);
        for (const file of batch) scannedFilesByPath.set(file.path, file);
        sendToRenderer(IPC.SCAN_BATCH, scanId, batch);
      },
      (filePath) => {
        if (scanGeneration !== scanEventGeneration) return;
        const file = scannedFilesByPath.get(filePath);
        if (!file) return;
        const url = previewProtocolUrl(filePath, 'thumb');
        file.thumbnail = url;
        thumbnailBuffer.set(filePath, url);
        scheduleThumbnailFlush();
      },
      pattern,
    );
    await applyCatalogScanMemory(volume.path, scanId).catch((error) => log.warn('[catalog] auto scan memory failed', error));
    if (scanGeneration !== scanEventGeneration) return;
    sendToRenderer(IPC.SCAN_COMPLETE, scanId, total);
    flushThumbnailBuffer();

    const importConfig: ImportConfig = {
      sourcePath: volume.path,
      sourceProfile: settings.sourceProfile,
      destRoot,
      skipDuplicates: settings.skipDuplicates,
      saveFormat: settings.saveFormat,
      jpegQuality: settings.jpegQuality,
      conflictPolicy: conflictPolicyForSettings(settings),
      conflictFolderName: settings.conflictFolderName,
      eventMode: settings.eventMode,
      scheduleCsvPath: settings.scheduleCsvPath || undefined,
      scheduleSheetUrl: settings.scheduleSheetUrl || undefined,
      separateProtected: settings.separateProtected,
      protectedFolderName: settings.protectedFolderName,
      backupDestRoot: settings.backupDestRoot || undefined,
      autoEject,
      verifyChecksums: settings.verifyChecksums,
      metadata: buildImportMetadata(settings),
      metadataExportFlags: settings.metadataExport,
      watermark: buildWatermarkConfig(settings),
      autoStraighten: settings.autoStraighten,
    };

    const filesToImport = filterFilesForImport(scannedFiles, importConfig);
    sendToRenderer(IPC.IMPORT_PROGRESS, {
      currentFile: filesToImport.length > 0 ? 'Preparing import...' : 'No files to import',
      currentIndex: 0,
      totalFiles: filesToImport.length,
      bytesTransferred: 0,
      totalBytes: filesToImport.reduce((sum, f) => sum + f.size, 0),
      skipped: 0,
      errors: 0,
    });
    const ledgerWriter = new ImportLedgerWriter(getLedgersDir(), importConfig);
    const result = await importFiles(filesToImport, importConfig, (progress) => {
      sendToRenderer(IPC.IMPORT_PROGRESS, progress);
    }, (checkpoint) => ledgerWriter.checkpoint(checkpoint).then(() => undefined));
    const ledger = await persistImportLedger(importConfig, result, ledgerWriter);
    result.importLogCsvPath = ledger.importLogCsvPath ?? result.importLogCsvPath;
    result.lightroomHandoff = await writePostImportLightroomHandoff(importConfig, ledger)
      .catch((error) => {
        log.warn('[lightroom-handoff] auto import handoff failed', error);
        result.errors.push({
          file: 'lightroom-handoff',
          error: error instanceof Error ? error.message : 'Could not write Lightroom handoff artifacts',
        });
        return undefined;
      });
    await recordCatalogImport(importConfig, result).catch((error) => log.warn('[catalog] auto import record failed', error));

    if (canAutoEjectAfterImport(importConfig, result)) {
      const eject = await ejectVolume(volume.path);
      if (!eject.ok) result.errors.push({ file: 'source-eject', error: eject.error || 'Could not eject source volume' });
    }
    sendToRenderer(IPC.AUTO_IMPORT_COMPLETE, result);
  } catch (err) {
    scanEventGeneration++;
    console.error('[auto-import] failed:', err);
    const message = err instanceof Error ? err.message : 'Auto-import failed';
    sendToRenderer(IPC.AUTO_IMPORT_COMPLETE, {
      imported: 0,
      skipped: 0,
      verified: 0,
      errors: [{ file: 'auto-import', error: message }],
      totalBytes: 0,
      durationMs: 0,
    } satisfies ImportResult);
  }
}
