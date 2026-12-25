import { useMemo, useEffect, useCallback, useRef, useState, useDeferredValue } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertTriangle, ClipboardCheck, Copy, Download, Eye, Gauge, ListChecks, MoreHorizontal, Pause, Play, RefreshCw, ShieldCheck, Sparkles, Trash2, Users, Wand2 } from 'lucide-react';
// Main grid / single / split view orchestrator.
import { collectReviewGroups, queueBestPaths, useAppState, useAppDispatch, useMergedFiles, useReviewScoreOverlay, useSettledFiles } from '../context/ImportContext';
import type { FilterMode } from '../context/ImportContext';
import { useFileScanner } from '../hooks/useFileScanner';
import { useImport } from '../hooks/useImport';
import { isPeopleFirstEventMode, isSportsEventMode, type CatalogFaceSearchResult, type EventMode, type MediaFile, type SceneAnalysisKind, type WhiteBalanceAdjustment } from '../../shared/types';
import { ThumbnailCard } from './ThumbnailCard';
import { SingleView } from './SingleView';
import { CompareView } from './CompareView';
import { EmptyState } from './EmptyState';
import { SettingsPage } from './SettingsPage';
import { ShortcutsOverlay } from './ShortcutsOverlay';
import { BestOfSelectionPanel, rankBestOfSelection } from './BestOfSelectionPanel';
import { REVIEW_COMMAND_EVENT } from './CommandPalette';
import { ActionButton, ToolbarGroup } from './ui';
import { applyCanvasSafeCrossOrigin, getCachedPreview, getPreviewCacheStats, setBackgroundPreviewPaused, warmPreviews } from '../utils/previewCache';
import { controlOwnsKey, isAltChord, isForeignChord, isMacPlatform, isModalOpen, isRemappedAwayKey, isRepeatableCullKey, matchesKeybind, MOD_LABEL } from '../utils/cullingKeys';
import { getCataloguePathIndex } from '../utils/catalogueDelta';
import { getSourceFolderLabel, isPathInsideSourceRoot } from '../utils/sourcePath';
import { clampStops, getEffectiveExposureStops, getNormalizedExposureStops, normalizeExposureStops } from '../../shared/exposure';
import { buildAutoCullProposal, cosineSimilarity, deserializeEmbedding, FACE_GROUP_EMBEDDING_THRESHOLD, faceSignalConfidence, focusQuality, hasCullingAnalysis, humanMomentQuality, isAutoCullBulkDecisionEligible, isUsablyFocused, type FaceIdentityGroup } from '../../shared/review';
import { findRawJpegPartners } from '../../shared/shot-groups';
import { needsSecondPass } from '../../shared/review-lane';
import { useFaceIdentityWorker } from '../hooks/useFaceIdentityWorker';
import { analyzeSceneFromImage } from '../utils/sceneAnalysis';
import { needsReviewCanvasAnalysis, selectSuperSpeedProfile, type ReviewAnalysisProfile } from '../utils/reviewSuperSpeed';
import { useBulkAiPreview, type BulkAiDecisionItem } from '../context/BulkAiPreviewContext';

const SIMPLE_FILTERS = new Set<string>([
  'all',
  'unmarked',
  'picked',
  'rejected',
  'queue',
  'protected',
  'unrated',
  'duplicates',
  'outside-source',
  'best',
  'photos',
  'videos',
  'jpeg',
  'raw',
]);

function isSimpleFilterMode(filter: FilterMode): boolean {
  return SIMPLE_FILTERS.has(filter) || filter.startsWith('rating-');
}

const JPEG_FAMILY_EXTENSIONS = new Set(['.jpg', '.jpeg', '.jpe', '.hif']);
const NON_RAW_PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.jpe', '.png', '.heic', '.heif', '.hif', '.webp', '.avif']);

export function isJpegFamilyPhoto(file: Pick<MediaFile, 'type' | 'extension'>): boolean {
  return file.type === 'photo' && JPEG_FAMILY_EXTENSIONS.has(file.extension.toLowerCase());
}

export function isRawFilterPhoto(file: Pick<MediaFile, 'type' | 'extension'>): boolean {
  return file.type === 'photo' && !NON_RAW_PHOTO_EXTENSIONS.has(file.extension.toLowerCase());
}

/** Only a photo with a usable thumbnail can still produce a visual hash. */
export function hasPendingVisualHashInput(
  files: readonly MediaFile[],
  visualDuplicatesEnabled: boolean,
  resolveFile: (file: MediaFile) => MediaFile = (file) => file,
): boolean {
  return visualDuplicatesEnabled && files.some((file) => {
    const working = resolveFile(file);
    return working.type === 'photo' &&
      !!working.thumbnail &&
      !working.reviewAnalysisUnavailable &&
      !working.visualHash;
  });
}

export interface TerminalReviewGroupingEvidence {
  reviewGeneration: number;
  evidenceRevision: number;
  faceMatching: boolean;
  visualDuplicates: boolean;
  faceEmbeddingThreshold: number;
  faceSignatureThreshold: number;
  visualThreshold: number;
}

export function terminalReviewGroupingKey(evidence: TerminalReviewGroupingEvidence): string {
  return [
    evidence.reviewGeneration,
    evidence.evidenceRevision,
    Number(evidence.faceMatching),
    Number(evidence.visualDuplicates),
    evidence.faceEmbeddingThreshold,
    evidence.faceSignatureThreshold,
    evidence.visualThreshold,
  ].join(':');
}

export function planTerminalReviewGrouping(
  lastFinalizedKey: string,
  evidence: TerminalReviewGroupingEvidence,
): { key: string; shouldFinalize: boolean } {
  const key = terminalReviewGroupingKey(evidence);
  return { key, shouldFinalize: key !== lastFinalizedKey };
}

// ── Laplacian sharpness-based subject detector ────────────────────────────
// Uses focus sharpness (Laplacian variance) instead of colour/skin tone so it
// works for helmeted fighters, animals, objects — anything that is in-focus.
// Gaussian center-weighting suppresses sharp background elements (windows,
// text banners) that are near the frame edges.

interface SubjectBox { x: number; y: number; w: number; h: number; score: number }

type ExposureClipboard = {
  manualStops: number;
  normalizeToAnchor: boolean;
  anchorPath: string | null;
  whiteBalanceAdjustment?: WhiteBalanceAdjustment;
};

export interface FastDetectorProviderStatus {
  state: 'unchecked' | 'active' | 'legacy-fallback';
  active: boolean;
  faceProvider?: string;
  personProvider?: string;
  personRuns: number;
  ssdFallbackRate: number | null;
}

function formatSsdFallbackRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return 'SSD fallback not measured';
  const percent = Math.max(0, Math.min(100, rate * 100));
  const formatted = percent > 0 && percent < 1
    ? percent.toFixed(1)
    : Math.round(percent).toString();
  return `SSD fallback ${formatted}%`;
}

export function formatFaceProviderSummary(
  models: Array<{ model: string; provider: string }> | undefined,
  ep?: string | null,
  fastDetectors?: FastDetectorProviderStatus,
): string {
  if (fastDetectors?.active && fastDetectors.faceProvider && fastDetectors.personProvider) {
    return [
      `YuNet ${fastDetectors.faceProvider.toUpperCase()}`,
      `NanoDet ${fastDetectors.personProvider.toUpperCase()}`,
      formatSsdFallbackRate(fastDetectors.personRuns > 0
        ? fastDetectors.ssdFallbackRate
        : null),
    ].join(' · ');
  }

  if (!models?.length) {
    if (fastDetectors?.state === 'legacy-fallback') return 'YuNet/NanoDet unavailable · using verified fallback';
    return ep ? `Provider ${ep.toUpperCase()}` : 'Face engine warming';
  }
  const labels: Record<string, string> = {
    detector: 'UltraFace',
    embedder: 'SFace',
    person: 'SSD',
  };
  const legacy = models
    .map((model) => `${labels[model.model] ?? model.model} ${model.provider.toUpperCase()}`)
    .join(' · ');
  if (fastDetectors?.state === 'legacy-fallback') {
    return `${legacy} · YuNet/NanoDet unavailable`;
  }
  if (fastDetectors?.state === 'unchecked') return `${legacy} · YuNet/NanoDet pending`;
  return legacy;
}

function formatEtaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'under 1s';
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded < 60) return `${rounded}s`;
  if (rounded < 3600) {
    const minutes = Math.floor(rounded / 60);
    const remainder = rounded % 60;
    return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
  }
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.round((rounded % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatFaceScanRate(ratePerSecond: number): string {
  if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) return 'estimating speed';
  const perMinute = ratePerSecond * 60;
  return `${perMinute >= 10 ? Math.round(perMinute) : perMinute.toFixed(1)}/min`;
}

export interface ReviewFlowNextStepSummary {
  nextStep: string;
  nextStepTitle?: string;
}

type ReviewHealthTargetFilter = 'blur-risk' | 'catalog-duplicates' | 'group-photos' | 'face-gallery' | null;

export interface ReviewFlowHealthSummary {
  label: string;
  title: string;
  targetFilter: ReviewHealthTargetFilter;
}

export const BEST_OF_BATCH_PAGE_SIZE = 120;

export interface BestOfBatchPageSummary {
  pageStart: number;
  pageEnd: number;
  currentPage: number;
  totalPages: number;
  canPrev: boolean;
  canNext: boolean;
  subtitle: string;
}

export interface BestOfBatchPathPage extends BestOfBatchPageSummary {
  paths: string[];
}

function queuedLabel(count: number): string {
  return `${count} queued`;
}

export function alignBestOfBatchOffset(offset: number, totalCount: number, pageSize = BEST_OF_BATCH_PAGE_SIZE): number {
  if (totalCount <= 0 || pageSize <= 0) return 0;
  const safeOffset = Math.max(0, Math.floor(offset));
  const lastPageStart = Math.floor((totalCount - 1) / pageSize) * pageSize;
  const pageStart = Math.floor(safeOffset / pageSize) * pageSize;
  return Math.min(pageStart, lastPageStart);
}

export function summarizeBestOfBatchPage(
  offset: number,
  totalCount: number,
  pageSize = BEST_OF_BATCH_PAGE_SIZE,
): BestOfBatchPageSummary {
  const safeTotal = Math.max(0, Math.floor(totalCount));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const pageStart = alignBestOfBatchOffset(offset, safeTotal, safePageSize);
  const pageEnd = safeTotal > 0 ? Math.min(safeTotal, pageStart + safePageSize) : 0;
  const totalPages = safeTotal > 0 ? Math.ceil(safeTotal / safePageSize) : 0;
  const currentPage = totalPages > 0 ? Math.floor(pageStart / safePageSize) + 1 : 0;
  const noun = safeTotal === 1 ? 'photo' : 'photos';

  return {
    pageStart,
    pageEnd,
    currentPage,
    totalPages,
    canPrev: pageStart > 0,
    canNext: pageEnd < safeTotal,
    subtitle: totalPages > 1
      ? `Page ${currentPage}/${totalPages} · photos ${pageStart + 1}-${pageEnd} of ${safeTotal}`
      : `${safeTotal} visible ${noun} ranked together`,
  };
}

export function sliceBestOfBatchPathPage(
  batchPaths: string[],
  offset: number,
  pageSize = BEST_OF_BATCH_PAGE_SIZE,
): BestOfBatchPathPage {
  const page = summarizeBestOfBatchPage(offset, batchPaths.length, pageSize);
  return {
    ...page,
    paths: batchPaths.slice(page.pageStart, page.pageEnd),
  };
}

export function shouldQueueVisibleImportablePaths(paths: readonly string[]): boolean {
  return paths.length > 0;
}

export function shouldOpenBestOfSelectionPanel(paths: readonly string[]): boolean {
  return paths.length > 0;
}

export function getReviewStartTarget(
  files: readonly Pick<MediaFile, 'path' | 'pick'>[],
  currentFocusedPath?: string | null,
): { filter: FilterMode; path: string; index: number } | null {
  if (files.length === 0) return null;
  const unmarked = files.filter((file) => !file.pick);
  const candidates = unmarked.length > 0 ? unmarked : files;
  const filter: FilterMode = unmarked.length > 0 ? 'unmarked' : 'all';
  const focusedCandidate = currentFocusedPath
    ? candidates.find((file) => file.path === currentFocusedPath)
    : undefined;
  const path = focusedCandidate?.path ?? candidates[0]?.path;
  if (!path) return null;
  const index = candidates.findIndex((file) => file.path === path);
  return { filter, path, index: Math.max(0, index) };
}

export function getSelectedReviewStartTarget(
  files: readonly Pick<MediaFile, 'path'>[],
  selectedPaths: readonly string[],
  currentFocusedPath?: string | null,
): { path: string; index: number } | null {
  if (files.length === 0 || selectedPaths.length === 0) return null;
  const selected = new Set(selectedPaths);
  const focusedIndex = currentFocusedPath && selected.has(currentFocusedPath)
    ? files.findIndex((file) => file.path === currentFocusedPath)
    : -1;
  if (focusedIndex >= 0) return { path: files[focusedIndex].path, index: focusedIndex };
  const index = files.findIndex((file) => selected.has(file.path));
  return index >= 0 ? { path: files[index].path, index } : null;
}

export function summarizeReviewFlowHealth({
  blurCount,
  catalogMatchCount,
  groupPhotosCount,
  faceGroupsCount,
}: {
  blurCount: number;
  catalogMatchCount: number;
  groupPhotosCount: number;
  faceGroupsCount: number;
}): ReviewFlowHealthSummary {
  if (blurCount > 0) {
    return { label: `${blurCount} blur risk`, title: 'Show blur-risk photos.', targetFilter: 'blur-risk' };
  }
  if (catalogMatchCount > 0) {
    return { label: `${catalogMatchCount} catalog matches`, title: 'Show catalog matches.', targetFilter: 'catalog-duplicates' };
  }
  if (groupPhotosCount > 0) {
    return { label: `${groupPhotosCount} group photos`, title: 'Show group photos.', targetFilter: 'group-photos' };
  }
  if (faceGroupsCount > 0) {
    return { label: `${faceGroupsCount} face groups`, title: 'Show face groups.', targetFilter: 'face-gallery' };
  }
  return {
    label: 'No review issues',
    title: 'No blur risk, catalog matches, group photos, or face groups need attention.',
    targetFilter: null,
  };
}

export function summarizeReviewFlowNextStep({
  queuedCount,
  queuedImportableCount,
  hasDestination,
  pendingCount,
}: {
  queuedCount: number;
  queuedImportableCount: number;
  hasDestination: boolean;
  pendingCount: number;
}): ReviewFlowNextStepSummary {
  if (queuedCount > 0) {
    const importableCount = Math.max(0, Math.min(queuedImportableCount, queuedCount));
    if (!hasDestination) {
      return {
        nextStep: `Choose destination for ${queuedLabel(queuedCount)}`,
        nextStepTitle: 'Choose a destination folder before importing queued files.',
      };
    }
    if (importableCount === queuedCount) {
      return { nextStep: `Import ${queuedLabel(queuedCount)}` };
    }
    const blockedCount = queuedCount - importableCount;
    const blockedReason = `${blockedCount} queued ${blockedCount === 1 ? 'file will not import' : 'files will not import'} because ${blockedCount === 1 ? 'it is' : 'they are'} rejected, duplicates, or missing destination paths.`;
    if (importableCount > 0) {
      return {
        nextStep: `Import ${importableCount}/${queuedCount} queued`,
        nextStepTitle: blockedReason,
      };
    }
    return {
      nextStep: `Fix ${queuedLabel(queuedCount)}`,
      nextStepTitle: blockedReason,
    };
  }

  if (pendingCount > 0) return { nextStep: `${pendingCount} left to decide` };
  return { nextStep: hasDestination ? 'Ready to import' : 'Choose destination' };
}

type MediaFaceBox = NonNullable<MediaFile['faceBoxes']>[number];

const FACE_GROUP_SENSITIVITY_OPTIONS = [
  { id: 'strict', label: 'Strict', threshold: 0.68, hint: 'Most cautious grouping; fewer false matches, more split people.' },
  { id: 'balanced', label: 'Balanced', threshold: 0.6, hint: 'Default identity grouping with fewer accidental merges.' },
  { id: 'loose', label: 'Event', threshold: 0.52, hint: 'Stacks more angle/blur variants for hard shoots; check results.' },
] as const;

type FaceGroupSensitivity = typeof FACE_GROUP_SENSITIVITY_OPTIONS[number]['id'];

type ManualFaceGroup = FaceIdentityGroup & { manual?: true; sourceIds: string[] };

type FaceCatalogSearchState = {
  status: 'loading' | 'done' | 'error';
  groupId: string;
  groupLabel: string;
  result?: CatalogFaceSearchResult;
  message?: string;
};

type FaceCoverOverride = { path: string; embeddingIndex: number };

type FaceSampleQuality = {
  score: number;
  label: string;
  tone: string;
  sizeLabel: string;
  sharpnessLabel: string;
  matchLabel: string;
  title: string;
};

const FACE_GALLERY_INITIAL_CARD_LIMIT = 96;
const FACE_GALLERY_CARD_PAGE_SIZE = 96;
const FACE_CROP_THUMB_SIZE = 224;
const FACE_CROP_DETAIL_SIZE = 320;
const FACE_CROP_BUILD_CONCURRENCY = 2;
const FACE_SOFT_MERGE_REP_LIMIT = 6;
const FACE_SOFT_MERGE_TIME_BUDGET_MS = 36;
const FACE_SOFT_MERGE_LARGE_GROUP_LIMIT = 120;
const FACE_SOFT_MERGE_LARGE_COMPARISON_LIMIT = 5200;
const RESTORE_THUMBNAIL_HYDRATE_LIMIT = 28;

function stablePathId(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

let mediaDateSortCache = new WeakMap<MediaFile, { date?: string; ms: number }>();
const mediaSearchTextCache = new Map<string, { fingerprint: string; text: string }>();
const MEDIA_DERIVED_CACHE_LIMIT = 50000;

function mediaDateSortMs(file: MediaFile): number {
  const cached = mediaDateSortCache.get(file);
  if (cached && cached.date === file.dateTaken) return cached.ms;
  const ms = file.dateTaken ? Date.parse(file.dateTaken) || 0 : 0;
  mediaDateSortCache.set(file, { date: file.dateTaken, ms });
  return ms;
}

const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/**
 * Catalogue positions in display order. Ties fall back to capture time, burst
 * sequence, then discovery order, so multi-folder shoots stay predictable.
 */
export function sortedCataloguePositions(
  files: readonly MediaFile[],
  order: 'capture-asc' | 'capture-desc' | 'name-asc',
): number[] {
  const times = files.map(mediaDateSortMs);
  const direction = order === 'capture-desc' ? -1 : 1;
  return files.map((_, position) => position).sort((a, b) =>
    (order === 'name-asc' ? nameCollator.compare(files[a].name, files[b].name) : 0) ||
    (times[a] - times[b]) * direction ||
    (files[a].burstIndex ?? 0) - (files[b].burstIndex ?? 0) ||
    a - b);
}

function mediaSearchText(file: MediaFile): string {
  const fingerprint = [
    file.name,
    file.path,
    file.extension,
    file.cameraMake,
    file.cameraModel,
    file.lensModel,
    file.dateTaken?.slice(0, 10),
    file.sceneBucket,
    file.locationName,
  ].join('\u001f');
  const cached = mediaSearchTextCache.get(file.path);
  if (cached?.fingerprint === fingerprint) return cached.text;
  if (mediaSearchTextCache.size > MEDIA_DERIVED_CACHE_LIMIT) mediaSearchTextCache.clear();
  const text = fingerprint.replace(/\u001f/g, ' ').toLowerCase();
  mediaSearchTextCache.set(file.path, { fingerprint, text });
  return text;
}

function catalogFaceFileFingerprint(file: MediaFile): string {
  return [
    file.path,
    file.faceEmbedding ? 1 : 0,
    file.faceEmbeddings?.length ?? 0,
    file.faceEmbeddingBoxes?.length ?? 0,
    file.faceBoxes?.length ?? file.faceCount ?? 0,
    file.personBoxes?.length ?? file.personCount ?? 0,
    file.faceDetection,
  ].join(':');
}

function catalogFaceFingerprint(files: MediaFile[]): string {
  let count = 0;
  let hash = 2166136261;
  const append = (value: string) => {
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  for (const file of files) {
    if (!hasFaceMatchData(file)) continue;
    count++;
    append(catalogFaceFileFingerprint(file));
  }
  return `${count}:${(hash >>> 0).toString(36)}`;
}

function faceGroupThresholdFor(sensitivity: FaceGroupSensitivity): number {
  return FACE_GROUP_SENSITIVITY_OPTIONS.find((option) => option.id === sensitivity)?.threshold ?? FACE_GROUP_EMBEDDING_THRESHOLD;
}

function hasFaceMatchData(file: MediaFile): boolean {
  return !!file.faceEmbedding || (file.faceEmbeddings?.length ?? 0) > 0;
}

// A bad decode, missing model, or unavailable source must not keep a review
// session running forever. Retain a few attempts for transient startup errors,
// then record an empty terminal result so the rest of the review can complete.
export function shouldFinalizeFaceAnalysisFailure(attempts: number): boolean {
  return attempts >= 3;
}

/** Pure optional-stage retry transition used by eye-detail enrichment. */
export function nextOptionalReviewFeatureFailure(
  previousAttempts: number,
  incomplete: boolean,
): { attempts: number; unavailable: boolean } {
  const attempts = incomplete ? previousAttempts + 1 : 0;
  return {
    attempts,
    unavailable: incomplete && shouldFinalizeFaceAnalysisFailure(attempts),
  };
}

type OptionalReviewFeature = keyof NonNullable<MediaFile['reviewAnalysisUnavailableFeatures']>;

/** Clear stale optional-stage terminal markers when a later retry succeeds. */
export function reconcileOptionalReviewFeatureAvailability(
  previous: MediaFile['reviewAnalysisUnavailableFeatures'],
  completed: Partial<Record<OptionalReviewFeature, boolean>>,
  newlyUnavailable: Partial<Record<OptionalReviewFeature, boolean>>,
): NonNullable<MediaFile['reviewAnalysisUnavailableFeatures']> {
  const next = { ...previous, ...newlyUnavailable };
  for (const feature of Object.keys(completed) as OptionalReviewFeature[]) {
    if (completed[feature]) delete next[feature];
  }
  return next;
}

function isManualKeeper(file: MediaFile): boolean {
  return file.pick !== 'rejected' && (!!file.isProtected || (file.rating ?? 0) > 0 || file.pick === 'selected');
}

/**
 * Photos a "keep this one, reject the rest" decision must not reject: the
 * winner, everything the photographer already chose, and the other half of
 * each of those RAW+JPEG pairs. An explicit manual reject still wins.
 */
export function comparisonKeepPaths(files: MediaFile[], winnerPath: string): Set<string> {
  const keep = new Set(files
    .filter((file) => file.path === winnerPath || isManualKeeper(file))
    .map((file) => file.path));
  return withPairPartners(files, keep);
}

export function withPairPartners(files: MediaFile[], keep: ReadonlySet<string>): Set<string> {
  const result = new Set(keep);
  for (const [path, partner] of findRawJpegPartners(files)) {
    if (keep.has(path) && partner.pick !== 'rejected') result.add(partner.path);
  }
  return result;
}

export function bestOfAutomaticDecision(
  files: MediaFile[],
  eventMode: EventMode,
): MediaFile | null {
  return rankBestOfSelection(files.filter((file) =>
    isAutoCullBulkDecisionEligible(file, eventMode),
  ))[0] ?? null;
}

export function shouldRunOnnxForReview(
  file: MediaFile,
  options: {
    reviewFaceAnalysis: boolean;
    reviewFaceMatching: boolean;
    reviewPersonDetection: boolean;
    reviewPoseAnalysis?: boolean;
    reviewSportsSafeguards?: boolean;
  },
): boolean {
  if (!options.reviewFaceAnalysis) return false;
  // A whole native request can fail before it returns per-feature completion
  // flags. The review loop marks that file terminal after three attempts; do
  // not let an older native face box immediately re-enter the eye/matching
  // route and turn the bounded failure into an infinite retry.
  if (file.reviewAnalysisUnavailable) return false;
  if (file.faceBoxes === undefined) return true;
  if (options.reviewPersonDetection && file.personBoxes === undefined && file.personCount === undefined) return true;
  const faceCount = file.faceBoxes?.length ?? file.faceCount ?? 0;
  if (
    file.faceDetection === 'native' &&
    faceCount > 0 &&
    file.reviewAnalysisFeatures?.eyeDetail !== true &&
    file.reviewAnalysisUnavailableFeatures?.eyeDetail !== true
  ) return true;
  if (
    options.reviewPoseAnalysis &&
    (file.personBoxes?.length ?? file.personCount ?? 0) > 0 &&
    file.reviewAnalysisFeatures?.poseAnalysis !== true &&
    file.reviewAnalysisUnavailableFeatures?.poseAnalysis !== true
  ) return true;
  if (
    options.reviewSportsSafeguards &&
    options.reviewPersonDetection &&
    file.reviewAnalysisFeatures?.sportsSafeguards !== true &&
    file.reviewAnalysisUnavailableFeatures?.sportsSafeguards !== true
  ) return true;
  if (!options.reviewFaceMatching) return false;
  return file.faceDetection === 'native' &&
    faceCount > 0 &&
    file.reviewAnalysisFeatures?.faceMatching !== true &&
    file.reviewAnalysisUnavailableFeatures?.faceMatching !== true &&
    !hasFaceMatchData(file);
}

function faceMatchFingerprint(files: MediaFile[], enabled: boolean): string {
  if (!enabled) return '';
  let count = 0;
  let hash = 2166136261;
  const append = (value: string | number | undefined) => {
    const text = String(value ?? '');
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  for (const file of files) {
    const embeddings = serializedFaceEmbeddings(file);
    if (embeddings.length === 0) continue;
    count++;
    const first = embeddings[0] ?? '';
    const last = embeddings[embeddings.length - 1] ?? '';
    append(file.path);
    append(embeddings.length);
    append(first.length);
    append(first.slice(0, 24));
    append(last.slice(-24));
    append(file.faceCount ?? file.faceBoxes?.length ?? 0);
    append(file.faceDetection);
    append(Math.round(faceSignalConfidence(file) * 1000));
  }
  return `${count}:${(hash >>> 0).toString(36)}`;
}

/** Copies the engine's face evidence, dropping empty boxes and malformed eye verdicts. */
export function normalizeFaceEngineBoxes(boxes: ReadonlyArray<MediaFaceBox> | undefined): MediaFaceBox[] {
  return (boxes ?? [])
    .filter((box) => box.width > 0 && box.height > 0)
    .map((box) => {
      const next: MediaFaceBox = {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        score: box.score,
        eyeScore: box.eyeScore,
        eyeSharpness: box.eyeSharpness,
      };
      if (box.eyeState === 'open' || box.eyeState === 'closed' || box.eyeState === 'unknown') {
        next.eyeState = box.eyeState;
        const confidence = box.eyeOpenConfidence;
        if (typeof confidence === 'number' && confidence >= 0 && confidence <= 1) next.eyeOpenConfidence = confidence;
      }
      return next;
    });
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function largestFaceBox(boxes: MediaFaceBox[] | undefined): MediaFaceBox | undefined {
  return boxes?.slice().sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
}

function sampleFaceBox(file: MediaFile, group: FaceIdentityGroup): MediaFaceBox | undefined {
  return file.faceEmbeddingBoxes?.[group.sampleEmbeddingIndex] ??
    file.faceBoxes?.[group.sampleEmbeddingIndex] ??
    largestFaceBox(file.faceBoxes);
}

function faceBoxArea(box?: MediaFaceBox): number {
  return box ? Math.max(0, box.width) * Math.max(0, box.height) : 0;
}

function faceSharpnessSignal(file: MediaFile): number {
  if (file.blurRisk === 'high') return 0.12;
  if (file.blurRisk === 'medium') return 0.42;
  if (file.blurRisk === 'low') return 0.78;
  const score = file.subjectSharpnessScore ?? file.sharpnessScore;
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0.5;
  return Math.max(0.15, Math.min(1, score / 900));
}

function faceSampleQuality(file: MediaFile, group: FaceIdentityGroup, box?: MediaFaceBox): FaceSampleQuality {
  const area = faceBoxArea(box);
  const cropSignal = Math.min(1, area / 0.035);
  const confidence = Math.max(faceSignalConfidence(file), group.confidence, box?.score ?? 0);
  const sharpness = faceSharpnessSignal(file);
  const score = Math.round((confidence * 0.42 + cropSignal * 0.34 + sharpness * 0.24) * 100);
  const sizeLabel = area >= 0.028 ? 'large face' : area >= 0.012 ? 'usable face' : area > 0 ? 'tiny face' : 'no box';
  const sharpnessLabel = sharpness >= 0.68 ? 'sharp' : sharpness >= 0.38 ? 'check sharpness' : 'soft';
  const matchLabel = confidence >= 0.72 ? 'strong match' : confidence >= 0.52 ? 'check match' : 'weak match';
  const label = score >= 76 ? 'good cover' : score >= 52 ? 'usable cover' : 'weak cover';
  const tone = score >= 76 ? 'text-emerald-300' : score >= 52 ? 'text-yellow-300' : 'text-orange-300';
  return {
    score,
    label,
    tone,
    sizeLabel,
    sharpnessLabel,
    matchLabel,
    title: `${label}: ${matchLabel}, ${sizeLabel}, ${sharpnessLabel}.`,
  };
}

function mediaFaceCount(file: MediaFile): number {
  return file.faceBoxes?.length ?? file.faceCount ?? 0;
}

function mediaPersonCount(file: MediaFile): number {
  return file.personBoxes?.length ?? file.personCount ?? 0;
}

function groupPhotoSubjectCount(file: MediaFile): number {
  return Math.max(mediaFaceCount(file), mediaPersonCount(file));
}

function isGroupPhotoCandidate(file: MediaFile): boolean {
  return file.type === 'photo' && groupPhotoSubjectCount(file) >= 2;
}

function groupPhotoReviewScore(file: MediaFile): number {
  if (!isGroupPhotoCandidate(file)) return 0;
  const subjectCount = groupPhotoSubjectCount(file);
  const faceCount = mediaFaceCount(file);
  const humanSignal = clampUnit(humanMomentQuality(file) / 120);
  const faceSignal = faceCount > 0 ? faceSignalConfidence(file) : 0.45;
  const coverageSignal = clampUnit(subjectCount / 6);
  const sharpSignal = focusQuality(file);
  const blurPenalty = file.blurRisk === 'high' ? 0.34 : file.blurRisk === 'medium' ? 0.16 : 0;
  const focusPenalty = isUsablyFocused(file) ? 0 : 0.24;
  const score = humanSignal * 0.34 + faceSignal * 0.2 + coverageSignal * 0.16 + sharpSignal * 0.3 - blurPenalty - focusPenalty;
  return Math.round(clampUnit(score) * 100);
}

function serializedFaceEmbeddings(file: MediaFile): string[] {
  if (file.faceEmbeddings?.length) return file.faceEmbeddings;
  return file.faceEmbedding ? [file.faceEmbedding] : [];
}

function faceEmbeddingAt(file: MediaFile | undefined, index = 0): Float32Array | null {
  if (!file) return null;
  const serialized = serializedFaceEmbeddings(file)[index] ?? serializedFaceEmbeddings(file)[0];
  return serialized ? deserializeEmbedding(serialized) : null;
}

function maxFaceSimilarityToSample(file: MediaFile | undefined, sampleEmbedding: Float32Array | null): number {
  if (!file || !sampleEmbedding) return 0;
  let best = 0;
  for (const serialized of serializedFaceEmbeddings(file)) {
    const embedding = deserializeEmbedding(serialized);
    if (embedding) best = Math.max(best, cosineSimilarity(sampleEmbedding, embedding));
  }
  return best;
}

/** Path lookup over the catalogue's shared index, so a pick never rebuilds a 20k-entry Map. */
type MediaFileLookup = { get(path: string): MediaFile | undefined };

function faceGroupSampleEmbedding(group: FaceIdentityGroup, filesByPath: MediaFileLookup): Float32Array | null {
  return faceEmbeddingAt(filesByPath.get(group.samplePath), group.sampleEmbeddingIndex);
}

function faceGroupRepresentativeEmbeddings(
  group: FaceIdentityGroup,
  filesByPath: MediaFileLookup,
  limit = FACE_SOFT_MERGE_REP_LIMIT,
): Float32Array[] {
  const reps: Float32Array[] = [];
  const sample = faceGroupSampleEmbedding(group, filesByPath);
  if (sample) reps.push(sample);
  for (const path of group.paths) {
    const file = filesByPath.get(path);
    if (!file) continue;
    const embeddings = serializedFaceEmbeddings(file);
    for (let index = 0; index < embeddings.length; index++) {
      if (path === group.samplePath && index === group.sampleEmbeddingIndex) continue;
      const embedding = deserializeEmbedding(embeddings[index]);
      if (!embedding) continue;
      if (!sample || cosineSimilarity(sample, embedding) >= 0.38) reps.push(embedding);
      if (reps.length >= limit) return reps;
    }
  }
  return reps;
}

function faceGroupBestSimilarityFromReps(aReps: Float32Array[], bReps: Float32Array[]): number {
  let best = 0;
  for (const left of aReps) {
    for (const right of bReps) {
      best = Math.max(best, cosineSimilarity(left, right));
    }
  }
  return best;
}

function chooseFaceGroupCover(
  groups: FaceIdentityGroup[],
  filesByPath: MediaFileLookup,
): { samplePath: string; sampleEmbeddingIndex: number; confidence: number } {
  let best = groups[0];
  let bestScore = -1;
  for (const group of groups) {
    const file = filesByPath.get(group.samplePath);
    const quality = file ? faceSampleQuality(file, group, sampleFaceBox(file, group)).score : 0;
    const score = quality + group.confidence * 35 + Math.min(20, group.embeddingCount);
    if (score > bestScore) {
      best = group;
      bestScore = score;
    }
  }
  return {
    samplePath: best.samplePath,
    sampleEmbeddingIndex: best.sampleEmbeddingIndex,
    confidence: Math.max(...groups.map((group) => group.confidence)),
  };
}

function coalesceNearbyFaceGroups(
  groups: FaceIdentityGroup[],
  filesByPath: MediaFileLookup,
  order: Map<string, number>,
  sensitivity: FaceGroupSensitivity,
): FaceIdentityGroup[] {
  if (groups.length < 2) return groups;
  if (sensitivity !== 'loose') return groups;
  const mergeThreshold = 0.58;
  const clusters = groups.map((group) => ({ groups: [group], paths: new Set(group.paths), manual: 'manual' in group }));
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const comparisonLimit = groups.length > FACE_SOFT_MERGE_LARGE_GROUP_LIMIT
    ? FACE_SOFT_MERGE_LARGE_COMPARISON_LIMIT
    : Number.POSITIVE_INFINITY;
  let comparisons = 0;
  const repCache = new Map<string, Float32Array[]>();
  const pairSimilarityCache = new Map<string, number>();

  const repsFor = (group: FaceIdentityGroup) => {
    let cached = repCache.get(group.id);
    if (!cached) {
      cached = faceGroupRepresentativeEmbeddings(group, filesByPath);
      repCache.set(group.id, cached);
    }
    return cached;
  };

  const bestSimilarity = (left: FaceIdentityGroup, right: FaceIdentityGroup) => {
    const key = left.id < right.id ? `${left.id}|${right.id}` : `${right.id}|${left.id}`;
    const cached = pairSimilarityCache.get(key);
    if (cached !== undefined) return cached;
    const similarity = faceGroupBestSimilarityFromReps(repsFor(left), repsFor(right));
    pairSimilarityCache.set(key, similarity);
    return similarity;
  };

  const overBudget = () => {
    comparisons++;
    if (comparisons > comparisonLimit) return true;
    if ((comparisons & 63) !== 0) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return now - startedAt > FACE_SOFT_MERGE_TIME_BUDGET_MS;
  };

  const finalizeClusters = () => clusters.map((cluster) => {
    if (cluster.groups.length === 1) return cluster.groups[0];
    const paths = Array.from(cluster.paths).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const cover = chooseFaceGroupCover(cluster.groups, filesByPath);
    return {
      id: `face-soft-${cluster.groups.map((group) => group.id).join('-')}`,
      paths,
      size: paths.length,
      embeddingCount: cluster.groups.reduce((sum, group) => sum + group.embeddingCount, 0),
      samplePath: cover.samplePath,
      sampleEmbeddingIndex: cover.sampleEmbeddingIndex,
      confidence: cover.confidence,
    };
  });

  let changed = true;
  while (changed) {
    changed = false;
    outer:
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (clusters[i].manual || clusters[j].manual) continue;
        let similarity = 0;
        let confidentEnough = false;
        for (const left of clusters[i].groups) {
          for (const right of clusters[j].groups) {
            if (overBudget()) return finalizeClusters();
            similarity = Math.max(similarity, bestSimilarity(left, right));
            confidentEnough = confidentEnough ||
              Math.max(left.confidence, right.confidence) >= 0.62 ||
              left.size > 1 ||
              right.size > 1;
          }
        }
        if (!confidentEnough || similarity < mergeThreshold) continue;
        clusters[i].groups.push(...clusters[j].groups);
        for (const path of clusters[j].paths) clusters[i].paths.add(path);
        clusters.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }

  return finalizeClusters();
}

const faceCropPreviewCache = new Map<string, string>();
let activeFaceCropBuilds = 0;
const faceCropBuildQueue: Array<() => void> = [];

function scheduleFaceCropBuild(task: () => Promise<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeFaceCropBuilds++;
      task()
        .then(resolve, reject)
        .finally(() => {
          activeFaceCropBuilds = Math.max(0, activeFaceCropBuilds - 1);
          faceCropBuildQueue.shift()?.();
        });
    };
    if (activeFaceCropBuilds < FACE_CROP_BUILD_CONCURRENCY) run();
    else faceCropBuildQueue.push(run);
  });
}

function releaseFaceCrop(value: string | undefined): void {
  if (value?.startsWith('blob:')) URL.revokeObjectURL(value);
}

function rememberFaceCrop(key: string, value: string): void {
  if (faceCropPreviewCache.has(key)) {
    releaseFaceCrop(faceCropPreviewCache.get(key));
    faceCropPreviewCache.delete(key);
  }
  faceCropPreviewCache.set(key, value);
  while (faceCropPreviewCache.size > 420) {
    const oldest = faceCropPreviewCache.keys().next().value as string | undefined;
    if (!oldest) break;
    releaseFaceCrop(faceCropPreviewCache.get(oldest));
    faceCropPreviewCache.delete(oldest);
  }
}

function faceCropKey(filePath: string, box: MediaFaceBox | undefined, source: string, size: number): string {
  const boxKey = box
    ? `${box.x.toFixed(4)}:${box.y.toFixed(4)}:${box.width.toFixed(4)}:${box.height.toFixed(4)}`
    : 'full';
  return `${filePath}|${boxKey}|${source.length}|${size}`;
}

function canvasToPreviewUrl(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  if (typeof canvas.toBlob !== 'function') {
    return Promise.resolve(canvas.toDataURL('image/jpeg', quality));
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/jpeg', quality));
    }, 'image/jpeg', quality);
  });
}

async function buildFaceCropImage(source: string, box: MediaFaceBox | undefined, size = 360): Promise<string> {
  const img = new Image();
  applyCanvasSafeCrossOrigin(img, source);
  img.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('face crop image load failed'));
  });
  img.src = source;
  await loaded;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return source;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (!box) {
    ctx.drawImage(img, 0, 0, size, size);
    return canvasToPreviewUrl(canvas, 0.84);
  }
  const cropW = Math.min(1, Math.max(0.12, box.width * 2.35));
  const cropH = Math.min(1, Math.max(0.12, box.height * 2.7));
  const centerX = clampUnit(box.x + box.width / 2);
  const centerY = clampUnit(box.y + box.height / 2);
  const cropX = Math.max(0, Math.min(1 - cropW, centerX - cropW / 2));
  const cropY = Math.max(0, Math.min(1 - cropH, centerY - cropH / 2));
  ctx.drawImage(
    img,
    cropX * img.naturalWidth,
    cropY * img.naturalHeight,
    cropW * img.naturalWidth,
    cropH * img.naturalHeight,
    0,
    0,
    size,
    size,
  );
  return canvasToPreviewUrl(canvas, 0.86);
}

function FaceCrop({ file, box }: { file: MediaFile; box?: MediaFaceBox }) {
  const cropRef = useRef<HTMLDivElement>(null);
  const [shouldLoadDetail, setShouldLoadDetail] = useState(false);
  const [detailRequested, setDetailRequested] = useState(false);
  const [detailPreview, setDetailPreview] = useState<string | undefined>();
  const [cropPreview, setCropPreview] = useState<string | undefined>();
  const boxKey = box ? `${box.x}:${box.y}:${box.width}:${box.height}` : 'none';
  const requestDetail = useCallback(() => setDetailRequested(true), []);
  const needsPreview = !file.thumbnail || detailRequested;

  useEffect(() => {
    const node = cropRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setShouldLoadDetail(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setShouldLoadDetail(true);
        observer.disconnect();
      }
    }, { rootMargin: '360px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDetailPreview(undefined);
    if (file.type !== 'photo' || !shouldLoadDetail || !needsPreview) return () => { cancelled = true; };
    void getCachedPreview(file.path, 'detail', 'normal')
      .then((preview) => {
        if (!cancelled) setDetailPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setDetailPreview(undefined);
      });
    return () => { cancelled = true; };
  }, [box, boxKey, file.path, file.type, needsPreview, shouldLoadDetail]);

  useEffect(() => {
    let cancelled = false;
    setCropPreview(undefined);
    const source = detailPreview;
    if (!source || !shouldLoadDetail || !needsPreview) return () => { cancelled = true; };
    const cropSize = FACE_CROP_DETAIL_SIZE;
    const key = faceCropKey(file.path, box, source, cropSize);
    const cached = faceCropPreviewCache.get(key);
    if (cached) {
      setCropPreview(cached);
      return () => { cancelled = true; };
    }
    void scheduleFaceCropBuild(() => buildFaceCropImage(source, box, cropSize))
      .then((preview) => {
        rememberFaceCrop(key, preview);
        if (!cancelled) setCropPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setCropPreview(undefined);
      });
    return () => { cancelled = true; };
  }, [box, boxKey, detailPreview, file.path, needsPreview, shouldLoadDetail]);

  if (cropPreview) {
    return (
      <div
        ref={cropRef}
        className="h-full w-full overflow-hidden bg-black"
        onPointerEnter={requestDetail}
        onFocusCapture={requestDetail}
      >
        <img src={cropPreview} alt="" className="h-full w-full object-cover" draggable={false} decoding="async" />
      </div>
    );
  }

  const source = file.thumbnail ?? detailPreview;
  if (!source) {
    return (
      <div
        ref={cropRef}
        className="flex h-full w-full items-center justify-center bg-surface-raised text-[10px] text-text-muted"
        onPointerEnter={requestDetail}
        onFocusCapture={requestDetail}
      >
        Loading
      </div>
    );
  }

  if (!box) {
    return (
      <div
        ref={cropRef}
        className="h-full w-full overflow-hidden bg-black"
        onPointerEnter={requestDetail}
        onFocusCapture={requestDetail}
      >
        <img src={source} alt="" className="h-full w-full object-cover" draggable={false} decoding="async" />
      </div>
    );
  }

  const centerX = clampUnit(box.x + box.width / 2);
  const centerY = clampUnit(box.y + box.height / 2);
  const cropW = Math.min(1, Math.max(0.16, box.width * 2.35));
  const cropH = Math.min(1, Math.max(0.16, box.height * 2.7));
  const cropX = Math.max(0, Math.min(1 - cropW, centerX - cropW / 2));
  const cropY = Math.max(0, Math.min(1 - cropH, centerY - cropH / 2));

  return (
    <div
      ref={cropRef}
      className="h-full w-full overflow-hidden bg-black"
      onPointerEnter={requestDetail}
      onFocusCapture={requestDetail}
    >
      <img
        src={source}
        alt=""
        draggable={false}
        decoding="async"
        className="max-w-none select-none"
        style={{
          width: `${100 / cropW}%`,
          height: `${100 / cropH}%`,
          transform: `translate(${-cropX * 100}%, ${-cropY * 100}%)`,
          transformOrigin: 'top left',
        }}
      />
    </div>
  );
}

function FaceThresholdSlider({
  value,
  title,
  onCommit,
}: {
  value: number;
  title: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = useCallback(() => onCommit(draft), [draft, onCommit]);
  return (
    <input
      type="range"
      min={0.5}
      max={0.78}
      step={0.01}
      value={draft}
      onChange={(event) => setDraft(Number(event.target.value))}
      onPointerUp={commit}
      onKeyUp={commit}
      onBlur={commit}
      className="w-full h-1 bg-surface-raised rounded appearance-none cursor-pointer accent-violet-400"
      title={title}
    />
  );
}

function FaceIdentityGallery({
  groups,
  filesByPath,
  sensitivity,
  selectedGroupIds,
  manualCorrectionCount,
  catalogSearch,
  faceGroupThreshold,
  thresholdOverrides,
  coverOverrides,
  tuningCount,
  showSingletonFaces,
  onSensitivityChange,
  onToggleSingletonFaces,
  onOpenGroup,
  onToggleGroupSelection,
  onMergeSelected,
  onSplitSelected,
  onNotSameFace,
  onResetManualCorrections,
  onFindInCatalog,
  onGroupThresholdChange,
  onChooseBestCover,
  onResetFaceTuning,
  onBuildGroups,
}: {
  groups: FaceIdentityGroup[];
  filesByPath: MediaFileLookup;
  sensitivity: FaceGroupSensitivity;
  selectedGroupIds: Set<string>;
  manualCorrectionCount: number;
  catalogSearch: FaceCatalogSearchState | null;
  faceGroupThreshold: number;
  thresholdOverrides: Record<string, number>;
  coverOverrides: Record<string, FaceCoverOverride>;
  tuningCount: number;
  showSingletonFaces: boolean;
  onSensitivityChange: (sensitivity: FaceGroupSensitivity) => void;
  onToggleSingletonFaces: () => void;
  onOpenGroup: (group: FaceIdentityGroup) => void;
  onToggleGroupSelection: (group: FaceIdentityGroup) => void;
  onMergeSelected: () => void;
  onSplitSelected: () => void;
  onNotSameFace: () => void;
  onResetManualCorrections: () => void;
  onFindInCatalog: (group: FaceIdentityGroup, label: string) => void;
  onGroupThresholdChange: (group: FaceIdentityGroup, threshold: number) => void;
  onChooseBestCover: (group: FaceIdentityGroup) => void;
  onResetFaceTuning: () => void;
  onBuildGroups: () => void;
}) {
  const [visibleCardLimit, setVisibleCardLimit] = useState(FACE_GALLERY_INITIAL_CARD_LIMIT);
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const allCards = useMemo(() => groups
    .map((group) => {
      const override = coverOverrides[group.id];
      const samplePath = override?.path && group.paths.includes(override.path) ? override.path : group.samplePath;
      const sample = filesByPath.get(samplePath) ?? group.paths.map((path) => filesByPath.get(path)).find((file): file is MediaFile => !!file);
      const sampleGroup = override?.path && sample
        ? { ...group, samplePath: sample.path, sampleEmbeddingIndex: override.embeddingIndex }
        : group;
      return sample ? { group: sampleGroup, sample } : null;
    })
    .filter((item): item is { group: FaceIdentityGroup; sample: MediaFile } => !!item), [coverOverrides, filesByPath, groups]);
  const cards = allCards;
  const singletonCount = useMemo(
    () => allCards.filter(({ group }) => group.size <= 1 && group.embeddingCount <= 1).length,
    [allCards],
  );
  const cardFingerprint = `${showSingletonFaces ? 1 : 0}:${cards.length}:${cards[0]?.group.id ?? ''}:${cards[cards.length - 1]?.group.id ?? ''}`;
  useEffect(() => {
    setVisibleCardLimit(FACE_GALLERY_INITIAL_CARD_LIMIT);
    setExpandedGroupId(null);
  }, [cardFingerprint]);
  const visibleCards = cards.slice(0, visibleCardLimit);
  const hiddenCardCount = Math.max(0, cards.length - visibleCards.length);
  const selectedCount = selectedGroupIds.size;

  return (
    <div className="flex flex-col gap-3">
      <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 border-b border-border bg-surface/95 py-2">
        <Users size={15} className="text-violet-300" />
        <span className="text-xs font-medium text-text-secondary">Face gallery</span>
        <span className="text-[11px] text-text-muted">
          {cards.length} visible person/face stack{cards.length === 1 ? '' : 's'}{hiddenCardCount > 0 ? ` · showing ${visibleCards.length}` : ''}{!showSingletonFaces ? ' · singles hidden' : singletonCount > 0 ? ` · ${singletonCount} single${singletonCount === 1 ? '' : 's'}` : ''}
        </span>
        {selectedCount > 0 && (
          <div className="flex items-center gap-1 rounded border border-violet-500/20 bg-violet-500/10 px-1 py-0.5">
            <span className="px-1 text-[10px] text-violet-200">{selectedCount} selected</span>
          <button
            type="button"
            onClick={onMergeSelected}
            disabled={selectedCount < 2}
              className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:text-violet-200 disabled:cursor-not-allowed disabled:opacity-40"
            title={selectedCount < 2 ? 'Select at least two face groups to merge them into one person.' : 'Merge selected face groups into one person for this session.'}
          >
              Merge
          </button>
          <button
            type="button"
            onClick={onSplitSelected}
            disabled={selectedCount < 1}
              className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:text-violet-200 disabled:cursor-not-allowed disabled:opacity-40"
            title={selectedCount < 1 ? 'Select a face group to split it into individual face cards.' : 'Split selected people/groups into individual face cards for this session.'}
          >
              Split
          </button>
          <button
            type="button"
            onClick={onNotSameFace}
            disabled={selectedCount < 1}
              className="rounded bg-orange-500/10 px-2 py-1 text-[10px] text-orange-300 hover:bg-orange-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            title={selectedCount < 1 ? 'Select a mistaken group first.' : 'Mark selected groups as not the same face by splitting them apart.'}
          >
              Not same
          </button>
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          {manualCorrectionCount > 0 && (
            <button
              type="button"
              onClick={onResetManualCorrections}
              className="rounded border border-border bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:border-red-500/35 hover:text-red-300"
              title="Clear manual face merge/split corrections for this session."
            >
              Reset
            </button>
          )}
          {tuningCount > 0 && (
            <button
              type="button"
              onClick={onResetFaceTuning}
              className="rounded border border-border bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:border-violet-500/35 hover:text-violet-200"
              title="Clear per-person strictness sliders and chosen face thumbnails for this session."
            >
              Reset tuning
            </button>
          )}
        <select
          value={sensitivity}
          onChange={(e) => onSensitivityChange(e.target.value as FaceGroupSensitivity)}
            className="rounded border border-border bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:border-violet-500/35 hover:text-violet-200 focus:outline-none focus:border-violet-400"
          title={FACE_GROUP_SENSITIVITY_OPTIONS.find((option) => option.id === sensitivity)?.hint}
        >
          {FACE_GROUP_SENSITIVITY_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>{option.label}</option>
          ))}
        </select>
          <button
            type="button"
            onClick={onToggleSingletonFaces}
            className="rounded border border-border bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:border-violet-500/35 hover:text-violet-200"
            title={showSingletonFaces ? 'Hide one-photo face crops so stacked people load faster.' : 'Include one-photo face crops. This can be slower on large shoots.'}
          >
            {showSingletonFaces ? 'Hide singles' : 'Show singles'}
          </button>
        <button
          type="button"
          onClick={onBuildGroups}
          className="rounded border border-violet-500/25 bg-violet-500/10 px-2 py-1 text-[10px] text-violet-300 hover:bg-violet-500/20"
        >
          Rebuild
        </button>
        </div>
      </div>

      {catalogSearch && (
        <div className={`rounded border px-3 py-2 ${
          catalogSearch.status === 'error'
            ? 'border-red-500/25 bg-red-500/10'
            : 'border-violet-500/25 bg-violet-500/10'
        }`}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] font-medium text-text-secondary">
              Find in catalog: {catalogSearch.groupLabel}
            </div>
            {catalogSearch.status === 'loading' && (
              <span className="text-[10px] text-blue-300">Searching older saved face embeddings...</span>
            )}
          </div>
          {catalogSearch.status === 'error' && (
            <p className="mt-1 text-[10px] text-red-300">{catalogSearch.message ?? 'Catalog face search failed.'}</p>
          )}
          {catalogSearch.status === 'done' && catalogSearch.result && (
            <div className="mt-1">
              <div className="text-[10px] text-text-muted">
                {catalogSearch.result.matches.length > 0
                  ? `${catalogSearch.result.matches.length} match${catalogSearch.result.matches.length === 1 ? '' : 'es'} above ${Math.round(catalogSearch.result.threshold * 100)}% from ${catalogSearch.result.totalCandidates} saved face embedding${catalogSearch.result.totalCandidates === 1 ? '' : 's'}.`
                  : `No older catalog matches above ${Math.round(catalogSearch.result.threshold * 100)}% yet. New face scans are saved locally as they finish.`}
              </div>
              {catalogSearch.result.matches.length > 0 && (
                <div className="mt-1 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-1">
                  {catalogSearch.result.matches.slice(0, 12).map((match) => (
                    <button
                      key={`${match.sourcePath}:${match.faceIndex}`}
                      type="button"
                      onClick={() => { void window.electronAPI.openPath(match.destFullPath ?? match.backupFullPath ?? match.sourcePath); }}
                      className="min-w-0 rounded border border-border bg-surface-alt px-2 py-1 text-left hover:border-violet-500/35 hover:bg-violet-500/10"
                      title={match.destFullPath ?? match.backupFullPath ?? match.sourcePath}
                    >
                      <div className="truncate text-[10px] text-text-secondary">{match.name}</div>
                      <div className="truncate text-[9px] text-text-muted">
                        {Math.round(match.similarity * 100)}% match{match.imported ? ' · imported' : ' · seen'}{match.cameraModel ? ` · ${match.cameraModel}` : ''}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {cards.length === 0 ? (
        <div className="flex min-h-[240px] flex-col items-center justify-center gap-2 rounded border border-border bg-surface-alt/30 text-center">
          <p className="text-sm text-text-secondary">No similar-face groups yet.</p>
          <p className="max-w-md text-xs text-text-muted">
            Keep AI face scanning running until photos show as match-ready, then rebuild groups.
          </p>
          <button
            type="button"
            onClick={onBuildGroups}
            className="rounded border border-violet-500/25 bg-violet-500/10 px-3 py-1 text-xs text-violet-300 hover:bg-violet-500/20"
          >
            Group faces
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(154px,1fr))] gap-3">
          {visibleCards.map(({ group, sample }, index) => {
            const label = `${'manual' in group || group.size > 1 ? 'Person' : 'Face'} ${index + 1}`;
            const selected = selectedGroupIds.has(group.id);
            const expanded = expandedGroupId === group.id;
            const box = sampleFaceBox(sample, group);
            const quality = faceSampleQuality(sample, group, box);
            const groupThreshold = thresholdOverrides[group.id] ?? faceGroupThreshold;
            const faceAreaPct = Math.round(faceBoxArea(box) * 10000) / 100;
            const thresholdPercent = Math.round(groupThreshold * 100);
            const manualGroup = 'manual' in group;
            const hasCoverOverride = !!coverOverrides[group.id];
            return (
              <div
                key={group.id}
                className={`group overflow-hidden rounded border bg-surface-alt text-left transition-colors ${
                  selected
                    ? 'border-violet-400/80 bg-violet-500/15 ring-1 ring-violet-400/35'
                    : 'border-border hover:border-violet-400/60 hover:bg-violet-500/10'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onOpenGroup(group)}
                  className="block aspect-square w-full focus:outline-none focus:ring-2 focus:ring-violet-400/50"
                  title={`Show ${group.size} photo${group.size === 1 ? '' : 's'} containing this similar face`}
                >
                  <FaceCrop file={sample} box={box} />
                </button>
                <div className="space-y-1.5 p-2">
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate text-[11px] font-medium text-text-secondary">{label}</span>
                    <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] text-violet-200">{group.size}</span>
                  </div>
                  <div className="flex items-center justify-between gap-1 text-[10px] text-text-muted" title={sample.name}>
                    <span className="truncate">{group.size} photo{group.size === 1 ? '' : 's'} · {group.embeddingCount} match{group.embeddingCount === 1 ? '' : 'es'}</span>
                    <span className={quality.tone} title={quality.title}>{quality.score}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 pt-1">
                    <button
                      type="button"
                      onClick={() => onToggleGroupSelection(group)}
                      className={`rounded px-1.5 py-0.5 text-[10px] ${
                        selected
                          ? 'bg-violet-500/25 text-violet-100'
                          : 'bg-surface-raised text-text-muted hover:bg-violet-500/15 hover:text-violet-200'
                      }`}
                      title={selected ? 'Remove this face group from the manual correction selection.' : 'Select this face group for merge/split correction.'}
                    >
                      {selected ? 'Selected' : 'Select'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpandedGroupId((value) => value === group.id ? null : group.id)}
                      className="rounded bg-surface-raised px-1.5 py-0.5 text-[10px] text-text-muted hover:bg-violet-500/15 hover:text-violet-200"
                      title={expanded ? 'Hide face tools for this card.' : 'Show confidence and catalog tools for this card.'}
                    >
                      {expanded ? 'Hide tools' : 'Tools'}
                    </button>
                  </div>
                  {(expanded || selected) && (
                    <div className="space-y-1 rounded border border-border/80 bg-surface/45 p-1.5">
                      <div className="flex flex-wrap gap-1">
                        {[quality.matchLabel, quality.sizeLabel, quality.sharpnessLabel].map((badge) => (
                          <span key={badge} className="rounded bg-surface-raised px-1 py-0.5 text-[9px] text-text-muted" title={quality.title}>
                            {badge}
                          </span>
                        ))}
                      </div>
                      {!manualGroup ? (
                        <>
                          <div className="flex items-center justify-between gap-2 text-[9px] text-text-muted">
                            <span title="Minimum similarity used for this person's card. Lower can pull in more faces; higher splits uncertain faces out.">match {thresholdPercent}%</span>
                            <span title={box ? `Face box covers ${faceAreaPct}% of the image.` : 'No face box was available.'}>{box ? `${faceAreaPct}% face` : 'no box'}</span>
                          </div>
                          <FaceThresholdSlider
                            value={groupThreshold}
                            onCommit={(value) => onGroupThresholdChange(group, value)}
                            title="Per-person grouping strictness. Move right to split questionable matches; left to pull in more possible matches."
                          />
                        </>
                      ) : (
                        <div className="text-[9px] text-text-muted">
                          Manual group · {box ? `${faceAreaPct}% face` : 'no box'}
                        </div>
                      )}
                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          onClick={() => onFindInCatalog(group, label)}
                          className="rounded bg-surface-raised px-1.5 py-0.5 text-[10px] text-text-muted hover:bg-violet-500/15 hover:text-violet-200"
                          title="Find this face in older locally saved catalog entries."
                        >
                          Find older
                        </button>
                        <button
                          type="button"
                          onClick={() => onChooseBestCover(group)}
                          className={`rounded px-1.5 py-0.5 text-[10px] hover:bg-emerald-500/15 hover:text-emerald-200 ${
                            hasCoverOverride ? 'bg-emerald-500/10 text-emerald-300' : 'bg-surface-raised text-text-muted'
                          }`}
                          title="Pick the sharpest/largest face crop in this group as the thumbnail cover."
                        >
                          Best cover
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          {hiddenCardCount > 0 && (
            <div className="col-span-full flex items-center justify-center gap-2 border-t border-border/70 py-4">
              <span className="text-[11px] text-text-muted">
                Showing {visibleCards.length} of {cards.length}
              </span>
              <button
                type="button"
                onClick={() => setVisibleCardLimit((value) => Math.min(cards.length, value + FACE_GALLERY_CARD_PAGE_SIZE))}
                className="rounded border border-violet-500/25 bg-violet-500/10 px-3 py-1 text-[11px] text-violet-200 hover:bg-violet-500/20"
              >
                Load more faces
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Detect subject regions by finding the sharpest (in-focus) areas of the image.
 * Algorithm:
 *  1. Divide image into CELLxCELL blocks; compute Laplacian variance per block.
 *  2. Weight each block by a Gaussian centred on the image (σ = 0.38) so that
 *     edge/corner blocks (background windows, signs) are suppressed.
 *  3. Threshold the weighted sharpness map; BFS flood-fill into connected blobs.
 *  4. Filter blobs smaller than minFraction of the image area.
 *  5. Sort by total weighted sharpness; NMS; return top 3 boxes.
 */
function detectSubjectBoxes(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  minFraction = 0.008,
): SubjectBox[] {
  const CELL = 16; // pixel block size — coarse enough to be fast, fine enough to localise
  const cols = Math.ceil(width  / CELL);
  const rows = Math.ceil(height / CELL);
  const minCellArea = (width * height * minFraction) / (CELL * CELL);
  const SIGMA = 0.38; // Gaussian half-width in normalised coords (0-1)
  const twoSigSq = 2 * SIGMA * SIGMA;

  // ── Step 1: per-cell Laplacian variance ─────────────────────────────────
  const lapMap = new Float32Array(cols * rows);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const x0 = cx * CELL, y0 = cy * CELL;
      const x1 = Math.min(x0 + CELL, width  - 1);
      const y1 = Math.min(y0 + CELL, height - 1);
      let sum = 0, sumSq = 0, n = 0;
      for (let py = Math.max(1, y0); py < y1; py++) {
        for (let px = Math.max(1, x0); px < x1; px++) {
          const i = (py * width + px) * 4;
          const g = (v: number) => data[v] * 0.299 + data[v + 1] * 0.587 + data[v + 2] * 0.114;
          const lap = Math.abs(
            g(i - width * 4) + g(i + width * 4) + g(i - 4) + g(i + 4) - 4 * g(i),
          );
          sum += lap; sumSq += lap * lap; n++;
        }
      }
      const mean = n > 0 ? sum / n : 0;
      lapMap[cy * cols + cx] = n > 0 ? (sumSq / n - mean * mean) : 0;
    }
  }

  // ── Step 2: Gaussian center-weight ──────────────────────────────────────
  const weightedMap = new Float32Array(cols * rows);
  let globalMax = 0;
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const nx = (cx + 0.5) / cols - 0.5; // normalised, centred at 0
      const ny = (cy + 0.5) / rows - 0.5;
      const gauss = Math.exp(-(nx * nx + ny * ny) / twoSigSq);
      const w = lapMap[cy * cols + cx] * gauss;
      weightedMap[cy * cols + cx] = w;
      if (w > globalMax) globalMax = w;
    }
  }

  if (globalMax === 0) return [];

  // Threshold: cells must be at least 18 % of the peak weighted sharpness
  const THRESH = globalMax * 0.18;

  // ── Step 3: BFS flood-fill into connected blobs ──────────────────────────
  const visited = new Uint8Array(cols * rows);
  const boxes: SubjectBox[] = [];

  for (let startY = 0; startY < rows; startY++) {
    for (let startX = 0; startX < cols; startX++) {
      const idx = startY * cols + startX;
      if (visited[idx] || weightedMap[idx] < THRESH) continue;

      const queue: number[] = [idx];
      visited[idx] = 1;
      let minX = startX, maxX = startX, minY = startY, maxY = startY;
      let cellCount = 0, totalSharp = 0;

      while (queue.length > 0) {
        const cur = queue.pop()!;
        const cy = Math.floor(cur / cols);
        const cx = cur % cols;
        cellCount++;
        totalSharp += weightedMap[cur];
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        for (const n of [cur - 1, cur + 1, cur - cols, cur + cols]) {
          if (n < 0 || n >= cols * rows) continue;
          const nx2 = n % cols;
          const cx2 = cur % cols;
          if (Math.abs(nx2 - cx2) > 1) continue; // prevent row-wrap
          if (visited[n] || weightedMap[n] < THRESH) continue;
          visited[n] = 1;
          queue.push(n);
        }
      }

      // ── Step 4: filter small blobs ───────────────────────────────────────
      if (cellCount < minCellArea) continue;

      const bx = minX * CELL, by = minY * CELL;
      const bw = (maxX - minX + 1) * CELL, bh = (maxY - minY + 1) * CELL;

      // Loose aspect ratio guard (very wide/tall strips are probably artefacts)
      const aspect = bw / bh;
      if (aspect < 0.15 || aspect > 6.0) continue;

      boxes.push({ x: bx, y: by, w: bw, h: bh, score: totalSharp * cellCount });
    }
  }

  // ── Step 5: sort, NMS, return top 3 ─────────────────────────────────────
  boxes.sort((a, b) => b.score - a.score);

  const kept: SubjectBox[] = [];
  for (const box of boxes.slice(0, 8)) {
    let dominated = false;
    for (const k of kept) {
      const ix = Math.max(box.x, k.x);
      const iy = Math.max(box.y, k.y);
      const iw = Math.min(box.x + box.w, k.x + k.w) - ix;
      const ih = Math.min(box.y + box.h, k.y + k.h) - iy;
      if (iw <= 0 || ih <= 0) continue;
      const inter = iw * ih;
      const uni = box.w * box.h + k.w * k.h - inter;
      if (inter / uni > 0.45) { dominated = true; break; }
    }
    if (!dominated) kept.push(box);
    if (kept.length >= 3) break;
  }
  return kept;
}

async function scoreSharpness(src: string): Promise<number> {
  const img = new Image();
  applyCanvasSafeCrossOrigin(img, src);
  img.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('image load failed'));
  });
  img.src = src;
  await loaded;
  const canvas = document.createElement('canvas');
  const size = 96;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  const gray = (idx: number) => data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114;
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = (y * size + x) * 4;
      const lap = Math.abs(
        gray(i - size * 4) + gray(i + size * 4) + gray(i - 4) + gray(i + 4) - 4 * gray(i),
      );
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = sum / Math.max(1, count);
  return Math.round(Math.max(0, sumSq / Math.max(1, count) - mean * mean));
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index], index);
      if (index % 2 === 1) await yieldToBrowser();
    }
  }));

  return results;
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: 80 });
      return;
    }
    window.setTimeout(resolve, 0);
  });
}

function regionSharpness(data: Uint8ClampedArray, width: number, height: number, region?: { x: number; y: number; w: number; h: number }): number {
  const left = Math.max(1, Math.floor(region?.x ?? 1));
  const top = Math.max(1, Math.floor(region?.y ?? 1));
  const right = Math.min(width - 1, Math.ceil((region?.x ?? 0) + (region?.w ?? width - 2)));
  const bottom = Math.min(height - 1, Math.ceil((region?.y ?? 0) + (region?.h ?? height - 2)));
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  const gray = (idx: number) => data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4;
      const lap = Math.abs(gray(i - width * 4) + gray(i + width * 4) + gray(i - 4) + gray(i + 4) - 4 * gray(i));
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = sum / Math.max(1, count);
  return Math.round(Math.max(0, sumSq / Math.max(1, count) - mean * mean));
}

type ThumbnailSignals = {
  sharpnessScore?: number;
  visualHash?: string;
  sceneAnalysis?: MediaFile['sceneAnalysis'];
  subject?: {
    subjectSharpnessScore: number;
    faceCount: number;
    faceBoxes: Array<{ x: number; y: number; width: number; height: number; eyeScore?: number }>;
    faceDetection?: 'native' | 'estimated';
    faceSignature?: string;
    subjectReasons: string[];
  };
};

function loadReviewImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  applyCanvasSafeCrossOrigin(img, src);
  img.decoding = 'async';
  const loaded = new Promise<HTMLImageElement>((resolve, reject) => {
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image load failed'));
  });
  img.src = src;
  return loaded;
}

function scoreSharpnessFromImage(img: HTMLImageElement): number {
  const canvas = document.createElement('canvas');
  const size = 96;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  const gray = (idx: number) => data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114;
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = (y * size + x) * 4;
      const lap = Math.abs(
        gray(i - size * 4) + gray(i + size * 4) + gray(i - 4) + gray(i + 4) - 4 * gray(i),
      );
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = sum / Math.max(1, count);
  return Math.round(Math.max(0, sumSq / Math.max(1, count) - mean * mean));
}

function visualHashFromImage(img: HTMLImageElement): string {
  const canvas = document.createElement('canvas');
  const size = 8;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '0000000000000000';
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const luma: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    luma.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
  }
  const sorted = luma.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  let bits = '';
  for (const v of luma) bits += v >= median ? '1' : '0';
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.padStart(16, '0');
}

function analyzeSubjectFromImage(img: HTMLImageElement): NonNullable<ThumbnailSignals['subject']> {
  const canvas = document.createElement('canvas');
  const width = Math.min(img.naturalWidth, 480);
  const height = Math.round(width * img.naturalHeight / img.naturalWidth);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { subjectSharpnessScore: 0, faceCount: 0, faceBoxes: [], subjectReasons: [] };
  ctx.drawImage(img, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  const center = regionSharpness(data, width, height, {
    x: width * 0.2, y: height * 0.1, w: width * 0.6, h: height * 0.8,
  });
  const subjects = detectSubjectBoxes(data, width, height, 0.008);
  const scored = subjects.map((box) => ({
    ...box,
    sharpness: regionSharpness(data, width, height, { x: box.x, y: box.y, w: box.w, h: box.h }),
  }));
  const bestSharp = Math.max(center, ...scored.map((s) => s.sharpness));
  return {
    subjectSharpnessScore: bestSharp,
    faceCount: 0,
    faceBoxes: [],
    faceDetection: undefined,
    faceSignature: undefined,
    subjectReasons: [
      scored.length > 0
        ? (scored.length > 1 ? `${scored.length} subject zones` : 'subject focus')
        : 'center subject',
    ],
  };
}

async function analyzeThumbnailSignals(
  src: string,
  needs: {
    sharpness?: boolean;
    visualHash?: boolean;
    subject?: boolean;
    scene?: boolean;
    preferredSceneKind?: SceneAnalysisKind;
    hasPeople?: boolean;
    orientation?: number;
    faceBoxes?: MediaFile['faceBoxes'];
    personBoxes?: MediaFile['personBoxes'];
  },
): Promise<ThumbnailSignals> {
  if (!needs.sharpness && !needs.visualHash && !needs.subject && !needs.scene) return {};
  const img = await loadReviewImage(src);
  const result: ThumbnailSignals = {};
  if (needs.sharpness) result.sharpnessScore = scoreSharpnessFromImage(img);
  if (needs.visualHash) result.visualHash = visualHashFromImage(img);
  if (needs.subject) result.subject = analyzeSubjectFromImage(img);
  if (needs.scene) {
    result.sceneAnalysis = analyzeSceneFromImage(img, {
      preferredKind: needs.preferredSceneKind,
      hasPeople: needs.hasPeople,
      orientation: needs.orientation,
      boxCoordinateSpace: 'stored',
      faceBoxes: needs.faceBoxes,
      personBoxes: needs.personBoxes,
    });
  }
  return result;
}

function preferredSceneKindForEventMode(eventMode: EventMode): SceneAnalysisKind | undefined {
  if (eventMode === 'landscape' || eventMode === 'architecture' || eventMode === 'interior') return eventMode;
  return undefined;
}

function faceCropSignature(
  ctx: CanvasRenderingContext2D,
  sourceWidth: number,
  sourceHeight: number,
  face: { x: number; y: number; w: number; h: number },
): string {
  const size = 8;
  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = size;
  cropCanvas.height = size;
  const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });
  if (!cropCtx) return '0000000000000000';
  const padX = face.w * 0.18;
  const padY = face.h * 0.12;
  const sx = Math.max(0, face.x - padX);
  const sy = Math.max(0, face.y - padY);
  const sw = Math.min(sourceWidth - sx, face.w + padX * 2);
  const sh = Math.min(sourceHeight - sy, face.h + padY * 2);
  cropCtx.drawImage(ctx.canvas, sx, sy, sw, sh, 0, 0, size, size);
  const data = cropCtx.getImageData(0, 0, size, size).data;
  const luma: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    luma.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
  }
  const avg = luma.reduce((sum, v) => sum + v, 0) / Math.max(1, luma.length);
  let bits = '';
  for (const v of luma) bits += v >= avg ? '1' : '0';
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.padStart(16, '0');
}

function looksLikeSkin(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  const rgbRule = r > 45 && g > 30 && b > 20 && max - min > 12 && r > b && r >= g * 0.78;
  const ycbcrRule = y > 38 && cb >= 72 && cb <= 150 && cr >= 125 && cr <= 190;
  return rgbRule && ycbcrRule;
}

function detectFaceLikeRegions(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Array<{ x: number; y: number; w: number; h: number; confidence: number }> {
  const CELL = 4;
  const cols = Math.ceil(width / CELL);
  const rows = Math.ceil(height / CELL);
  const mask = new Uint8Array(cols * rows);

  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      let skin = 0;
      let total = 0;
      const x0 = cx * CELL;
      const y0 = cy * CELL;
      const x1 = Math.min(width, x0 + CELL);
      const y1 = Math.min(height, y0 + CELL);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          if (looksLikeSkin(data[i], data[i + 1], data[i + 2])) skin++;
          total++;
        }
      }
      if (skin / Math.max(1, total) >= 0.30) mask[cy * cols + cx] = 1;
    }
  }

  const visited = new Uint8Array(mask.length);
  const regions: Array<{ x: number; y: number; w: number; h: number; confidence: number }> = [];
  const imageArea = width * height;
  const isWideFrame = width > height * 1.12;

  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    const queue = [start];
    visited[start] = 1;
    let minX = start % cols;
    let maxX = minX;
    let minY = Math.floor(start / cols);
    let maxY = minY;
    let cells = 0;

    while (queue.length) {
      const cur = queue.pop()!;
      const x = cur % cols;
      const y = Math.floor(cur / cols);
      cells++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const neighbors = [cur - 1, cur + 1, cur - cols, cur + cols];
      for (const n of neighbors) {
        if (n < 0 || n >= mask.length || visited[n] || !mask[n]) continue;
        const nx = n % cols;
        if (Math.abs(nx - x) > 1) continue;
        visited[n] = 1;
        queue.push(n);
      }
    }

    const x = minX * CELL;
    const y = minY * CELL;
    const w = Math.min(width - x, (maxX - minX + 1) * CELL);
    const h = Math.min(height - y, (maxY - minY + 1) * CELL);
    const area = w * h;
    const areaRatio = area / imageArea;
    const aspect = w / Math.max(1, h);
    if (w < 14 || h < 14) continue;
    if (areaRatio < 0.0012 || areaRatio > (isWideFrame ? 0.055 : 0.085)) continue;
    if (aspect < 0.45 || aspect > 1.45) continue;

    const fill = cells / Math.max(1, (w * h) / (CELL * CELL));
    const sharp = regionSharpness(data, width, height, { x, y, w, h });
    const confidence = fill * 60 + Math.min(45, sharp / 4) + Math.min(20, areaRatio * 600);
    if (confidence < 40) continue;

    const padX = w * 0.18;
    const padTop = h * 0.28;
    const padBottom = h * 0.18;
    regions.push({
      x: Math.max(0, x - padX),
      y: Math.max(0, y - padTop),
      w: Math.min(width - Math.max(0, x - padX), w + padX * 2),
      h: Math.min(height - Math.max(0, y - padTop), h + padTop + padBottom),
      confidence,
    });
  }

  regions.sort((a, b) => b.confidence - a.confidence);
  const kept: typeof regions = [];
  for (const box of regions) {
    let overlaps = false;
    for (const existing of kept) {
      const ix = Math.max(box.x, existing.x);
      const iy = Math.max(box.y, existing.y);
      const iw = Math.min(box.x + box.w, existing.x + existing.w) - ix;
      const ih = Math.min(box.y + box.h, existing.y + existing.h) - iy;
      if (iw <= 0 || ih <= 0) continue;
      const inter = iw * ih;
      const uni = box.w * box.h + existing.w * existing.h - inter;
      if (inter / uni > 0.35) { overlaps = true; break; }
    }
    if (!overlaps) kept.push(box);
    if (kept.length >= 4) break;
  }
  return kept;
}

function regionSkinRatio(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  region: { x: number; y: number; w: number; h: number },
): number {
  const left = Math.max(0, Math.floor(region.x));
  const top = Math.max(0, Math.floor(region.y));
  const right = Math.min(width, Math.ceil(region.x + region.w));
  const bottom = Math.min(height, Math.ceil(region.y + region.h));
  let skin = 0;
  let total = 0;
  for (let y = top; y < bottom; y += 2) {
    for (let x = left; x < right; x += 2) {
      const i = (y * width + x) * 4;
      if (looksLikeSkin(data[i], data[i + 1], data[i + 2])) skin++;
      total++;
    }
  }
  return skin / Math.max(1, total);
}

function estimateHeadRegionsFromSubjects(
  subjects: Array<SubjectBox & { sharpness: number }>,
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Array<{ x: number; y: number; w: number; h: number; confidence: number }> {
  const regions: Array<{ x: number; y: number; w: number; h: number; confidence: number }> = [];
  for (const subject of subjects.slice(0, 5)) {
    const headW = Math.max(16, Math.min(70, subject.w * 0.32));
    const headH = Math.max(16, Math.min(78, subject.h * 0.22));
    const candidates = [
      { x: subject.x + subject.w * 0.5 - headW * 0.5, y: subject.y + subject.h * 0.04, w: headW, h: headH },
      { x: subject.x + subject.w * 0.35 - headW * 0.5, y: subject.y + subject.h * 0.08, w: headW, h: headH },
      { x: subject.x + subject.w * 0.65 - headW * 0.5, y: subject.y + subject.h * 0.08, w: headW, h: headH },
    ];
    for (const candidate of candidates) {
      const box = {
        x: Math.max(0, Math.min(width - headW, candidate.x)),
        y: Math.max(0, Math.min(height - headH, candidate.y)),
        w: Math.min(headW, width - Math.max(0, candidate.x)),
        h: Math.min(headH, height - Math.max(0, candidate.y)),
      };
      if (box.w < 14 || box.h < 14) continue;
      const skinRatio = regionSkinRatio(data, width, height, box);
      if (skinRatio < 0.08) continue;
      const sharpness = regionSharpness(data, width, height, box);
      const confidence = skinRatio * 90 + Math.min(55, sharpness / 3) + Math.min(24, subject.sharpness / 8);
      if (confidence < 45) continue;
      regions.push({ ...box, confidence });
    }
  }
  regions.sort((a, b) => b.confidence - a.confidence);
  const kept: typeof regions = [];
  for (const box of regions) {
    let overlaps = false;
    for (const existing of kept) {
      const ix = Math.max(box.x, existing.x);
      const iy = Math.max(box.y, existing.y);
      const iw = Math.min(box.x + box.w, existing.x + existing.w) - ix;
      const ih = Math.min(box.y + box.h, existing.y + existing.h) - iy;
      if (iw <= 0 || ih <= 0) continue;
      const inter = iw * ih;
      const uni = box.w * box.h + existing.w * existing.h - inter;
      if (inter / uni > 0.25) { overlaps = true; break; }
    }
    if (!overlaps) kept.push(box);
    if (kept.length >= 4) break;
  }
  return kept;
}

async function analyzeSubject(src: string): Promise<{
  subjectSharpnessScore: number;
  faceCount: number;
  faceBoxes: Array<{ x: number; y: number; width: number; height: number; eyeScore?: number }>;
  faceDetection?: 'native' | 'estimated';
  faceSignature?: string;
  subjectReasons: string[];
}> {
  const img = new Image();
  applyCanvasSafeCrossOrigin(img, src);
  img.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('image load failed'));
  });
  img.src = src;
  await loaded;
  // Use the full thumbnail resolution (up to 480px wide) for better face detection accuracy.
  const canvas = document.createElement('canvas');
  const width = Math.min(img.naturalWidth, 480);
  const height = Math.round(width * img.naturalHeight / img.naturalWidth);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { subjectSharpnessScore: 0, faceCount: 0, faceBoxes: [], subjectReasons: [] };
  ctx.drawImage(img, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;

  // Broad center-region sharpness as baseline (works even with helmets/masks)
  const center = regionSharpness(data, width, height, {
    x: width * 0.2, y: height * 0.1, w: width * 0.6, h: height * 0.8,
  });

  // Detect main subjects — use a looser minFraction so partially-visible
  // or helmeted subjects are found, while very distant background people
  // (who occupy <0.8% of the frame) are filtered.
  const subjects = detectSubjectBoxes(data, width, height, 0.008);

  // Score each detected subject by sharpness inside its bounding box.
  const scored = subjects.map((box) => {
    const sharp = regionSharpness(data, width, height, { x: box.x, y: box.y, w: box.w, h: box.h });
    return { ...box, sharpness: sharp };
  });

  const bestSharp = Math.max(center, ...scored.map((s) => s.sharpness));

  return {
    subjectSharpnessScore: bestSharp,
    faceCount: 0,
    faceBoxes: [],
    faceDetection: undefined,
    faceSignature: undefined,
    subjectReasons: [
      scored.length > 0
        ? (scored.length > 1 ? `${scored.length} subject zones` : 'subject focus')
        : 'center subject',
    ],
  };
}

async function visualHash(src: string): Promise<string> {
  const img = new Image();
  applyCanvasSafeCrossOrigin(img, src);
  img.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('image load failed'));
  });
  img.src = src;
  await loaded;
  const canvas = document.createElement('canvas');
  const size = 8;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '0000000000000000';
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const luma: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    luma.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
  }
  const sorted = luma.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  let bits = '';
  for (const v of luma) bits += v >= median ? '1' : '0';
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.padStart(16, '0');
}

/** Polls in its own leaf so the 750 ms refresh never re-renders the whole grid. */
function PreviewCacheBadge() {
  const [cacheStats, setCacheStats] = useState(getPreviewCacheStats);
  useEffect(() => {
    const id = window.setInterval(() => setCacheStats(getPreviewCacheStats()), 750);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-md border border-border bg-surface-raised px-2 py-1 text-[10px] text-text-faint"
      title={`Preview cache: ${cacheStats.cached} cached, ${cacheStats.decoded} decoded, ${cacheStats.inflight} in-flight, ${cacheStats.queued} queued.`}
    >
      Cache {cacheStats.cached}
    </span>
  );
}

/**
 * Where focus lands when the focused photo leaves the visible list (it was
 * picked under "Unmarked", rated under "Unrated", hidden by a filter change…).
 * Stay in place: the next surviving photo in the previous order, then the
 * nearest one before it. Falls back to the first photo.
 */
export function nearestVisibleIndex(
  previousPaths: readonly string[],
  focusedPath: string,
  visibleIndex: ReadonlyMap<string, number>,
): number {
  const from = previousPaths.indexOf(focusedPath);
  if (from < 0) return 0;
  for (let i = from + 1; i < previousPaths.length; i++) {
    const index = visibleIndex.get(previousPaths[i]);
    if (index !== undefined) return index;
  }
  for (let i = from - 1; i >= 0; i--) {
    const index = visibleIndex.get(previousPaths[i]);
    if (index !== undefined) return index;
  }
  return 0;
}

export function ThumbnailGrid() {
  const { phase, importRunning, selectedSource, scanError, focusedIndex, focusedPath, viewMode, filter, gridSortOrder, thumbnailSize, importFailedPaths, cullMode, collapsedBursts, exposureAnchorPath, exposureMaxStops, exposureAdjustmentStep, saveFormat, burstGrouping, normalizeExposure, selectedPaths, queuedPaths, selectionSets, scanPaused, fastKeeperMode, aiReviewEnabled, autoSpeedMode, superSpeedMode, faceConcurrency, gpuFaceAcceleration, reviewFaceAnalysis, reviewFaceMatching, reviewPersonDetection, reviewVisualDuplicates, keybinds, metadataKeywords, whiteBalanceTemperature, whiteBalanceTint, destination, activeScanId, skipDuplicates, licenseStatus, ftpDestEnabled, ftpDestConfig, experienceMode, eventMode, cullConfidence, groupPhotoEveryoneGood, keeperQuota } = useAppState();
  const isPro = experienceMode === 'pro';
  // useMergedFiles() overlays face/review scores without re-running the full
  // reducer map — O(n) only when scores.size > 0, otherwise returns the same array.
  const files = useMergedFiles();
  const reviewScoreOverlay = useReviewScoreOverlay();
  const { startScan } = useFileScanner();
  const { startImport } = useImport();
  const dispatch = useAppDispatch();
  const { openBulkAiPreview } = useBulkAiPreview();
  const queueActionsDisabled = phase === 'scanning';
  const gridRef = useRef<HTMLDivElement>(null);
  const flatScrollRef = useRef<HTMLDivElement>(null);
  const splitScrollRef = useRef<HTMLDivElement>(null);
  const splitGridRef = useRef<HTMLDivElement>(null);
  const [searchText, setSearchText] = useState('');
  const deferredSearchText = useDeferredValue(searchText);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showBestOfSelection, setShowBestOfSelection] = useState(false);
  const [bestScope, setBestScope] = useState<{
    paths: string[];
    title: string;
    subtitle?: string;
    batchPaths?: string[];
    canPrevBatch?: boolean;
    canNextBatch?: boolean;
  } | null>(null);
  const [batchOffset, setBatchOffset] = useState(0); // for Best of Batch page navigation
  const [reviewPaused, setReviewPaused] = useState(false);
  const [backgroundLoadingPaused, setBackgroundLoadingPaused] = useState(false);
  const [exposureClipboard, setExposureClipboard] = useState<ExposureClipboard | null>(null);
  const [groupByFolder, setGroupByFolder] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  const [showAdvancedTools, setShowAdvancedTools] = useState(false);
  const [toolbarPos, setToolbarPos] = useState<{ x: number; y: number } | null>(null);
  const [reviewLoopTick, setReviewLoopTick] = useState(0);
  const [multiClickSelect, setMultiClickSelect] = useState(false);
  const [faceScanEtaTick, setFaceScanEtaTick] = useState(0);
  // Multi-select tag bar
  const [tagInput, setTagInput] = useState('');
  const [sessionTags, setSessionTags] = useState<string[]>([]);
  const [showTagSuggestions, setShowTagSuggestions] = useState(false);
  const [faceProviderSummary, setFaceProviderSummary] = useState<string>('Face engine warming');
  const [showAiReviewStrip, setShowAiReviewStrip] = useState(false);
  const [faceGroupSensitivity, setFaceGroupSensitivity] = useState<FaceGroupSensitivity>('balanced');
  const [faceGalleryShowSingles, setFaceGalleryShowSingles] = useState(false);
  const [selectedFaceGroupIds, setSelectedFaceGroupIds] = useState<Set<string>>(new Set());
  const [manualFaceGroups, setManualFaceGroups] = useState<ManualFaceGroup[]>([]);
  const [manualFaceSplitPaths, setManualFaceSplitPaths] = useState<Set<string>>(new Set());
  const [catalogFaceSearch, setCatalogFaceSearch] = useState<FaceCatalogSearchState | null>(null);
  const [faceCoverOverrides, setFaceCoverOverrides] = useState<Record<string, FaceCoverOverride>>({});
  const [faceThresholdOverrides, setFaceThresholdOverrides] = useState<Record<string, number>>({});
  const [reviewSprintMode, setReviewSprintMode] = useState(false);
  const [flatGridWidth, setFlatGridWidth] = useState(0);
  const [duplicateRefreshPending, setDuplicateRefreshPending] = useState(false);
  useEffect(() => {
    if (isPro) return;
    if (!isSimpleFilterMode(filter)) {
      dispatch({ type: 'SET_FILTER', filter: 'all' });
    }
    if (viewMode === 'compare') {
      dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
    }
    setShowAdvancedTools(false);
    setShowAiReviewStrip(false);
  }, [dispatch, filter, isPro, viewMode]);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarDragState = useRef<{ startMouseX: number; startMouseY: number; startLeft: number; startTop: number } | null>(null);
  const lastClickedPathRef = useRef<string | null>(null);
  const lastExposureTapRef = useRef(0);
  const sharpnessInFlightRef = useRef(false);
  const faceAnalysisFailureCountRef = useRef<Map<string, number>>(new Map());
  const optionalFeatureFailureCountRef = useRef<Map<string, {
    faceMatching: number;
    poseAnalysis: number;
    eyeDetail: number;
    sportsSafeguards: number;
  }>>(new Map());
  const panelPriorityPathsRef = useRef<Set<string>>(new Set());
  const previewPendingUntilRef = useRef<Map<string, number>>(new Map());
  const previewPendingRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reviewGenerationRef = useRef(0);
  const reviewLoopScheduleTokenRef = useRef(0);
  const reviewEvidenceRevisionRef = useRef(0);
  const lastFinalizedReviewGroupingKeyRef = useRef('');
  const reviewGroupingCascadeKeyRef = useRef('');
  // Read the mutable overlay directly between intentionally infrequent UI
  // flushes so million-photo jobs advance without duplicating all patch data.
  const liveReviewFile = useCallback((file: MediaFile): MediaFile => {
    const patch = reviewScoreOverlay.get(file.path);
    return patch ? { ...file, ...patch } : file;
  }, [reviewScoreOverlay]);
  const faceScanEtaRef = useRef<{ source: string | null; total: number; startedAt: number; startedScanned: number } | null>(null);
  const lastCatalogFacePersistRef = useRef('');
  const lastCatalogFaceFileFingerprintsRef = useRef<Map<string, string>>(new Map());
  const catalogFacePersistGenerationRef = useRef(0);
  const catalogFacePersistBlockedRef = useRef(false);
  // Stable refs so the review loop effect doesn't need files/sortedFiles as deps.
  // Without these, every SET_REVIEW_SCORES dispatch (one per analyzed image) triggers
  // a new files reference → effect cleanup + re-run mid-flight → concurrent ONNX batches
  // race each other, ref resets cancel in-flight work, and the loop stalls after 1 image.
  const filesRef = useRef(files);
  const sortedFilesRef = useRef<typeof files>([]);
  // Last visible order that contained the focused photo.
  const focusOrderRef = useRef<typeof files>([]);
  const phaseRef = useRef(phase);
  const refreshDuplicates = useCallback(async () => {
    if (!destination || files.length === 0 || duplicateRefreshPending) return;
    setDuplicateRefreshPending(true);
    dispatch({ type: 'CLEAR_DUPLICATES' });
    try {
      await window.electronAPI.checkDuplicates(destination, activeScanId ?? undefined);
    } finally {
      setDuplicateRefreshPending(false);
    }
  }, [activeScanId, destination, dispatch, duplicateRefreshPending, files.length]);
  const multiClickSelectRef = useRef(false);
  const reviewPausedRef = useRef(false);
  const reviewWaitingRef = useRef(false);
  const fastKeeperModeRef = useRef(fastKeeperMode);
  const aiReviewEnabledRef = useRef(aiReviewEnabled);
  const superSpeedModeRef = useRef(superSpeedMode);
  // Timestamp of the user's last focus/navigation event. The review loop
  // stays quiet for a short window after navigation so ONNX + canvas scoring
  // never competes with preview loading while the user is actively culling.
  const lastNavAtRef = useRef(0);
  const navRetryTimerRef = useRef<number | null>(null);
  const faceConcurrencyRef = useRef(faceConcurrency);
  const gpuFaceAccelerationRef = useRef(gpuFaceAcceleration);
  const reviewFaceAnalysisRef = useRef(reviewFaceAnalysis);
  const reviewFaceMatchingRef = useRef(reviewFaceMatching);
  const reviewPersonDetectionRef = useRef(reviewPersonDetection);
  const reviewVisualDuplicatesRef = useRef(reviewVisualDuplicates);
  const eventModeRef = useRef(eventMode);
  const faceGroupEmbeddingThresholdRef = useRef(FACE_GROUP_EMBEDDING_THRESHOLD);
  const importPausedReviewRef = useRef(false);
  const autoSpeedTriggeredRef = useRef(false);
  const reviewScanCursorRef = useRef(0);
  const reviewAdaptiveRef = useRef({
    avgMsPerFile: 0,
    pipelineLimit: Math.max(4, faceConcurrency),
    canvasLimit: 3,
  });
  const canvasReviewGateRef = useRef<{ active: number; queue: Array<() => void> }>({ active: 0, queue: [] });
  const collapsedSet = useMemo(() => new Set(collapsedBursts), [collapsedBursts]);
  const queuedSet = useMemo(() => new Set(queuedPaths), [queuedPaths]);
  const importFailedSet = useMemo(() => new Set(importFailedPaths), [importFailedPaths]);
  // Toolbar counts, filter menus and AI statistics each walk the catalogue.
  // Read them from the settled snapshot so a pick, rating or arrow key paints
  // first; anything that decides what gets marked or imported keeps reading
  // `files`.
  const settledFiles = useSettledFiles();
  const { totalPhotoCount, readyThumbnailCount, thumbCount } = useMemo(() => {
    let photos = 0;
    let readyPhotos = 0;
    let ready = 0;
    for (const file of settledFiles) {
      if (file.thumbnail) ready++;
      if (file.type !== 'photo') continue;
      photos++;
      if (file.thumbnail) readyPhotos++;
    }
    return { totalPhotoCount: photos, readyThumbnailCount: readyPhotos, thumbCount: ready };
  }, [settledFiles]);
  const reviewWaitingForThumbnails = totalPhotoCount > 0 && readyThumbnailCount === 0;
  const pathArraysEqual = useCallback((a: string[], b: string[]) => {
    if (a.length !== b.length) return false;
    return a.every((value, index) => value === b[index]);
  }, []);

  const faceGroupingSuspended = phase === 'importing' || phase === 'scanning';
  const shouldBuildFaceIdentityGroups = !faceGroupingSuspended && (filter === 'face-gallery' || filter === 'face-groups' || filter.startsWith('face:'));
  const includeFaceIdentitySingletons = filter.startsWith('face:') || (filter === 'face-gallery' && faceGalleryShowSingles);
  const faceGroupEmbeddingThreshold = faceGroupThresholdFor(faceGroupSensitivity);
  useEffect(() => { faceGroupEmbeddingThresholdRef.current = faceGroupEmbeddingThreshold; }, [faceGroupEmbeddingThreshold]);
  const faceIdentityFingerprint = useMemo(
    () => faceMatchFingerprint(files, shouldBuildFaceIdentityGroups),
    [files, shouldBuildFaceIdentityGroups],
  );
  const faceIdentityGroups = useFaceIdentityWorker(
    files,
    faceIdentityFingerprint,
    faceGroupEmbeddingThreshold,
    includeFaceIdentitySingletons,
    shouldBuildFaceIdentityGroups,
  );
  const filesByPath = useMemo<MediaFileLookup>(() => {
    const index = getCataloguePathIndex(files);
    return {
      get: (path) => {
        const position = index.get(path);
        return position === undefined ? undefined : files[position];
      },
    };
  }, [files]);
  const orderCacheRef = useRef<{ index: ReadonlyMap<string, number>; order: string; positions: number[] } | null>(null);
  const orderedFiles = useMemo(() => {
    // Discovery is streamed and capture metadata is still arriving during a
    // scan. Preserve discovery order until completion instead of re-sorting an
    // ever-growing million-row array for every batch.
    if (phase === 'scanning' && gridSortOrder === 'capture-asc') return files;
    // Smart score changes as AI evidence arrives, so it is sorted after filtering.
    if (gridSortOrder === 'score-desc') return files;
    // Capture time and name never change for a catalogue whose path index is
    // unchanged. Reuse the permutation instead of re-sorting on every pick.
    const index = getCataloguePathIndex(files);
    const cached = orderCacheRef.current;
    if (phase !== 'scanning' && cached?.index === index && cached.order === gridSortOrder) {
      return cached.positions.map((position) => files[position]);
    }
    const positions = sortedCataloguePositions(files, gridSortOrder);
    orderCacheRef.current = phase === 'scanning' ? null : { index, order: gridSortOrder, positions };
    return positions.map((position) => files[position]);
  }, [files, gridSortOrder, phase]);
  const displayFaceIdentityGroups = useMemo(() => {
    if (faceIdentityGroups.length === 0 && manualFaceGroups.length === 0) return [];
    const order = new Map(files.map((file, index) => [file.path, index]));
    const matchCandidateFiles = files.filter((file) => file.type === 'photo' && hasFaceMatchData(file));
    const thresholdAdjustedGroups = faceIdentityGroups.map((group) => {
      const override = faceThresholdOverrides[group.id];
      if (typeof override !== 'number' || !Number.isFinite(override)) return group;
      const sampleEmbedding = faceEmbeddingAt(filesByPath.get(group.samplePath), group.sampleEmbeddingIndex);
      if (!sampleEmbedding) return group;
      const candidateFiles = override < faceGroupEmbeddingThreshold
        ? matchCandidateFiles
        : group.paths.map((path) => filesByPath.get(path)).filter((file): file is MediaFile => !!file);
      const paths = candidateFiles
        .filter((file) => file.path === group.samplePath || maxFaceSimilarityToSample(file, sampleEmbedding) >= override)
        .map((file) => file.path);
      const uniquePaths = [...new Set(paths)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
      if (uniquePaths.length === 0) return group;
      const samplePath = uniquePaths.includes(group.samplePath) ? group.samplePath : uniquePaths[0];
      const embeddingCount = uniquePaths.reduce((sum, path) => {
        const file = filesByPath.get(path);
        return sum + (file?.faceEmbeddings?.length ?? (file?.faceEmbedding ? 1 : 0));
      }, 0);
      return {
        ...group,
        paths: uniquePaths,
        size: uniquePaths.length,
        embeddingCount: Math.max(1, embeddingCount),
        samplePath,
        sampleEmbeddingIndex: samplePath === group.samplePath ? group.sampleEmbeddingIndex : 0,
      };
    });
    const autoMergedGroups = manualFaceGroups.length === 0 && manualFaceSplitPaths.size === 0
      ? coalesceNearbyFaceGroups(thresholdAdjustedGroups, filesByPath, order, faceGroupSensitivity)
      : thresholdAdjustedGroups;
    const splitPaths = manualFaceSplitPaths;
    const retainedManual = manualFaceGroups.filter((group) => !group.paths.some((path) => splitPaths.has(path)));
    const manualPaths = new Set<string>();
    for (const group of retainedManual) {
      for (const path of group.paths) manualPaths.add(path);
    }
    const next: FaceIdentityGroup[] = [...retainedManual];
    let splitIndex = 1;
    for (const group of autoMergedGroups) {
      const remainingPaths = group.paths.filter((path) => !manualPaths.has(path));
      if (remainingPaths.length === 0) continue;
      const shouldSplit = remainingPaths.some((path) => splitPaths.has(path));
      if (shouldSplit) {
        for (const path of remainingPaths) {
          next.push({
            id: `split-${group.id}-${stablePathId(path)}-${splitIndex++}`,
            paths: [path],
            size: 1,
            embeddingCount: 1,
            samplePath: path,
            sampleEmbeddingIndex: path === group.samplePath ? group.sampleEmbeddingIndex : 0,
            confidence: group.confidence,
          });
        }
        continue;
      }
      if (remainingPaths.length === group.paths.length) {
        next.push(group);
      } else {
        const samplePath = remainingPaths.includes(group.samplePath) ? group.samplePath : remainingPaths[0];
        next.push({
          ...group,
          paths: remainingPaths,
          size: remainingPaths.length,
          samplePath,
          sampleEmbeddingIndex: samplePath === group.samplePath ? group.sampleEmbeddingIndex : 0,
        });
      }
    }
    return next.sort((a, b) =>
      b.size - a.size ||
      b.embeddingCount - a.embeddingCount ||
      b.confidence - a.confidence ||
      a.samplePath.localeCompare(b.samplePath),
    );
  }, [faceGroupEmbeddingThreshold, faceGroupSensitivity, faceIdentityGroups, faceThresholdOverrides, files, filesByPath, manualFaceGroups, manualFaceSplitPaths]);
  const faceIdentityPathMap = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const group of displayFaceIdentityGroups) {
      map.set(group.id, new Set(group.paths));
    }
    return map;
  }, [displayFaceIdentityGroups]);
  const faceIdentityGroupedPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const group of displayFaceIdentityGroups) {
      for (const path of group.paths) paths.add(path);
    }
    return paths;
  }, [displayFaceIdentityGroups]);
  useEffect(() => {
    if (selectedFaceGroupIds.size === 0) return;
    const validIds = new Set(displayFaceIdentityGroups.map((group) => group.id));
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedFaceGroupIds) {
      if (validIds.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setSelectedFaceGroupIds(next);
  }, [displayFaceIdentityGroups, selectedFaceGroupIds]);

  // Date/time sorts are pure chronological orders: capture time first, then
  // burst sequence and filename. This makes multi-folder shoots predictable.
  const sortedFiles = useMemo(() => {
    if (files.length === 0) return [];
    if (filter === 'face-gallery') return [];
    const query = deferredSearchText.trim().toLowerCase();
    const filtered = !query && filter === 'all' ? orderedFiles : orderedFiles.filter((f) => {
      if (query) {
        if (!mediaSearchText(f).includes(query)) return false;
      }
      if (filter.startsWith('camera:')) return (f.cameraModel || 'Unknown camera') === decodeURIComponent(filter.slice(7));
      if (filter.startsWith('lens:')) return (f.lensModel || 'Unknown lens') === decodeURIComponent(filter.slice(5));
      if (filter.startsWith('date:')) return (f.dateTaken ? f.dateTaken.slice(0, 10) : 'Undated') === decodeURIComponent(filter.slice(5));
      if (filter.startsWith('ext:')) return f.extension.toLowerCase() === decodeURIComponent(filter.slice(4));
      if (filter.startsWith('scene:')) {
        const scene = f.sceneBucket?.trim();
        return !!scene && scene.toLowerCase() !== 'scene' && scene.toLowerCase() !== 'general' && scene === decodeURIComponent(filter.slice(6));
      }
      if (filter.startsWith('burst:')) return f.burstId === decodeURIComponent(filter.slice(6));
      if (filter.startsWith('face:')) {
        const faceGroupId = decodeURIComponent(filter.slice(5));
        return faceIdentityPathMap.get(faceGroupId)?.has(f.path) ?? f.faceGroupId === faceGroupId;
      }
      switch (filter) {
        case 'protected': return f.isProtected;
        case 'picked': return f.pick === 'selected';
        case 'rejected': return f.pick === 'rejected';
        case 'unrated': return !f.rating || f.rating === 0;
        case 'duplicates': return f.duplicate;
        case 'catalog-duplicates': return !!f.duplicateMemory;
        case 'outside-source': return !isPathInsideSourceRoot(selectedSource, f.path);
        case 'queue': return queuedSet.has(f.path);
        case 'import-failures': return importFailedSet.has(f.path);
        case 'color-red': return f.colorLabel === 'red';
        case 'color-yellow': return f.colorLabel === 'yellow';
        case 'color-green': return f.colorLabel === 'green';
        case 'color-blue': return f.colorLabel === 'blue';
        case 'color-purple': return f.colorLabel === 'purple';
        case 'unmarked': return !f.pick;
        case 'best': return (f.reviewScore ?? 0) >= 70;
        case 'faces': return mediaFaceCount(f) > 0;
        case 'face-groups': return !!f.faceGroupId || faceIdentityGroupedPaths.has(f.path);
        case 'group-photos': return isGroupPhotoCandidate(f);
        case 'blur-risk': return f.blurRisk === 'high' || f.blurRisk === 'medium';
        case 'near-duplicates': return !!f.visualGroupId;
        case 'review-needed': return needsSecondPass(f);
        case 'needs-exposure': return typeof f.exposureValue === 'number' && !!exposureAnchorPath && !f.normalizeToAnchor;
        case 'normalized': return !!f.normalizeToAnchor;
        case 'adjusted': return typeof f.exposureAdjustmentStops === 'number' && Math.abs(f.exposureAdjustmentStops) >= 0.01;
        case 'photos': return f.type === 'photo';
        case 'videos': return f.type === 'video';
        case 'jpeg': return isJpegFamilyPhoto(f);
        case 'raw': return isRawFilterPhoto(f);
        case 'rating-1':
        case 'rating-2':
        case 'rating-3':
        case 'rating-4':
        case 'rating-5':
          return (f.rating ?? 0) >= Number(filter.slice(-1));
        case 'all':
        default: return true;
      }
    });
    const sorted = gridSortOrder !== 'score-desc'
      ? filtered
      : [...filtered].sort((a, b) =>
          (b.reviewScore ?? 0) - (a.reviewScore ?? 0) ||
          mediaDateSortMs(a) - mediaDateSortMs(b) ||
          (a.burstIndex ?? 0) - (b.burstIndex ?? 0));
    // Apply collapse: when a burst is collapsed we only show its "leader"
    // (highest-rated shot, or the first by burstIndex). The leader surfaces
    // the total count so the user can expand it.
    if (collapsedSet.size === 0) return sorted;
    const seenCollapsedLeader = new Set<string>();
    return sorted.filter((f) => {
      if (!f.burstId || !collapsedSet.has(f.burstId)) return true;
      if (seenCollapsedLeader.has(f.burstId)) return false;
      seenCollapsedLeader.add(f.burstId);
      return true;
    });
  }, [orderedFiles, files.length, filter, gridSortOrder, collapsedSet, exposureAnchorPath, deferredSearchText, queuedSet, importFailedSet, faceIdentityPathMap, faceIdentityGroupedPaths, selectedSource]);
  const flatGridContentWidth = Math.max(0, flatGridWidth - 32);
  const virtualGridColumns = Math.max(1, Math.floor((flatGridContentWidth + 12) / (thumbnailSize + 12)));
  const virtualGridEnabled = viewMode === 'grid' && filter !== 'face-gallery' && !groupByFolder && sortedFiles.length > 300;
  const virtualRowCount = Math.ceil(sortedFiles.length / virtualGridColumns);
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: virtualGridEnabled ? virtualRowCount : 0,
    getScrollElement: () => flatScrollRef.current,
    estimateSize: () => Math.round(thumbnailSize * 1.55),
    overscan: 6,
  });
  const splitVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: viewMode === 'split' ? sortedFiles.length : 0,
    getScrollElement: () => splitScrollRef.current,
    estimateSize: () => 184,
    overscan: 8,
  });

  const metadataFilters = useMemo(() => {
    const cameras = new Set<string>();
    const lenses = new Set<string>();
    const dates = new Set<string>();
    const exts = new Set<string>();
    const scenes = new Set<string>();
    for (const f of settledFiles) {
      cameras.add(f.cameraModel || 'Unknown camera');
      if (f.type === 'photo') lenses.add(f.lensModel || 'Unknown lens');
      dates.add(f.dateTaken ? f.dateTaken.slice(0, 10) : 'Undated');
      exts.add(f.extension.toLowerCase());
      if (f.sceneBucket && !['scene', 'general'].includes(f.sceneBucket.trim().toLowerCase())) scenes.add(f.sceneBucket);
    }
    return {
      cameras: [...cameras].sort(),
      lenses: [...lenses].sort(),
      dates: [...dates].sort().reverse(),
      exts: [...exts].sort(),
      scenes: [...scenes].sort(),
    };
  }, [settledFiles]);
  const activeFaceGroupId = filter.startsWith('face:') ? decodeURIComponent(filter.slice(5)) : null;
  const activeFaceGroup = useMemo(() => {
    if (!activeFaceGroupId) return null;
    const identityGroup = displayFaceIdentityGroups.find((group) => group.id === activeFaceGroupId);
    const groupFiles = identityGroup
      ? identityGroup.paths.map((path) => filesByPath.get(path)).filter((file): file is MediaFile => !!file)
      : files.filter((file) => file.faceGroupId === activeFaceGroupId);
    if (groupFiles.length === 0) return null;
    return {
      id: activeFaceGroupId,
      photos: groupFiles.length,
      faces: groupFiles.reduce((sum, file) => sum + (file.faceBoxes?.length ?? file.faceCount ?? 0), 0),
      people: groupFiles.reduce((sum, file) => sum + (file.personBoxes?.length ?? file.personCount ?? 0), 0),
    };
  }, [activeFaceGroupId, displayFaceIdentityGroups, files, filesByPath]);

  const selectedFaceGroups = useMemo(
    () => displayFaceIdentityGroups.filter((group) => selectedFaceGroupIds.has(group.id)),
    [displayFaceIdentityGroups, selectedFaceGroupIds],
  );
  const manualFaceCorrectionCount = manualFaceGroups.length + manualFaceSplitPaths.size;
  const toggleFaceGroupSelection = useCallback((group: FaceIdentityGroup) => {
    setSelectedFaceGroupIds((previous) => {
      const next = new Set(previous);
      if (next.has(group.id)) next.delete(group.id);
      else next.add(group.id);
      return next;
    });
  }, []);
  const mergeSelectedFaceGroups = useCallback(() => {
    if (selectedFaceGroups.length < 2) return;
    const order = new Map(files.map((file, index) => [file.path, index]));
    const pathSet = new Set<string>();
    const sourceIds: string[] = [];
    let embeddingCount = 0;
    let confidence = 0;
    let samplePath = selectedFaceGroups[0].samplePath;
    let sampleEmbeddingIndex = selectedFaceGroups[0].sampleEmbeddingIndex;
    for (const group of selectedFaceGroups) {
      sourceIds.push(...('sourceIds' in group ? (group as ManualFaceGroup).sourceIds : [group.id]));
      embeddingCount += group.embeddingCount;
      if (group.confidence >= confidence) {
        confidence = group.confidence;
        samplePath = group.samplePath;
        sampleEmbeddingIndex = group.sampleEmbeddingIndex;
      }
      for (const path of group.paths) pathSet.add(path);
    }
    const paths = Array.from(pathSet).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const merged: ManualFaceGroup = {
      id: `manual-face-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      paths,
      size: paths.length,
      embeddingCount,
      samplePath,
      sampleEmbeddingIndex,
      confidence,
      sourceIds: Array.from(new Set(sourceIds)),
      manual: true,
    };
    setManualFaceGroups((previous) => [
      ...previous.filter((group) => !group.paths.some((path) => pathSet.has(path))),
      merged,
    ]);
    setManualFaceSplitPaths((previous) => {
      const next = new Set(previous);
      for (const path of pathSet) next.delete(path);
      return next;
    });
    setSelectedFaceGroupIds(new Set([merged.id]));
  }, [files, selectedFaceGroups]);
  const splitSelectedFaceGroups = useCallback(() => {
    if (selectedFaceGroups.length === 0) return;
    const splitPaths = new Set(selectedFaceGroups.flatMap((group) => group.paths));
    const selectedIds = new Set(selectedFaceGroups.map((group) => group.id));
    setManualFaceSplitPaths((previous) => new Set([...previous, ...splitPaths]));
    setManualFaceGroups((previous) => previous.filter((group) =>
      !selectedIds.has(group.id) && !group.paths.some((path) => splitPaths.has(path)),
    ));
    setSelectedFaceGroupIds(new Set());
  }, [selectedFaceGroups]);
  const resetManualFaceCorrections = useCallback(() => {
    setManualFaceGroups([]);
    setManualFaceSplitPaths(new Set());
    setSelectedFaceGroupIds(new Set());
  }, []);
  const sampleEmbeddingForGroup = useCallback((group: FaceIdentityGroup): string | null => {
    const sample = filesByPath.get(group.samplePath);
    const sampleEmbedding = sample?.faceEmbeddings?.[group.sampleEmbeddingIndex] ?? sample?.faceEmbedding;
    if (sampleEmbedding) return sampleEmbedding;
    for (const path of group.paths) {
      const file = filesByPath.get(path);
      const embedding = file?.faceEmbeddings?.[0] ?? file?.faceEmbedding;
      if (embedding) return embedding;
    }
    return null;
  }, [filesByPath]);
  const findFaceInCatalog = useCallback((group: FaceIdentityGroup, label: string) => {
    const embedding = sampleEmbeddingForGroup(group);
    if (!embedding) {
      setCatalogFaceSearch({
        status: 'error',
        groupId: group.id,
        groupLabel: label,
        message: 'This face has not produced a matching embedding yet. Let face scanning finish, then try again.',
      });
      return;
    }
    setCatalogFaceSearch({ status: 'loading', groupId: group.id, groupLabel: label });
    void window.electronAPI.searchCatalogFaces({
      embedding,
      threshold: Math.max(0.52, faceGroupEmbeddingThreshold - 0.03),
      limit: 48,
      excludePaths: group.paths,
    }).then((result) => {
      setCatalogFaceSearch({ status: 'done', groupId: group.id, groupLabel: label, result });
    }).catch((error) => {
      setCatalogFaceSearch({
        status: 'error',
        groupId: group.id,
        groupLabel: label,
        message: error instanceof Error ? error.message : 'Catalog face search failed.',
      });
    });
  }, [faceGroupEmbeddingThreshold, sampleEmbeddingForGroup]);
  const chooseBestFaceCover = useCallback((group: FaceIdentityGroup) => {
    let best: { path: string; embeddingIndex: number; score: number } | null = null;
    for (const path of group.paths) {
      const file = filesByPath.get(path);
      if (!file) continue;
      const embeddings = serializedFaceEmbeddings(file);
      const count = Math.max(1, embeddings.length, file.faceEmbeddingBoxes?.length ?? 0, file.faceBoxes?.length ?? 0);
      for (let embeddingIndex = 0; embeddingIndex < count; embeddingIndex++) {
        const candidateGroup = { ...group, samplePath: path, sampleEmbeddingIndex: embeddingIndex };
        const box = sampleFaceBox(file, candidateGroup);
        const quality = faceSampleQuality(file, candidateGroup, box);
        if (!best || quality.score > best.score) {
          best = { path, embeddingIndex, score: quality.score };
        }
      }
    }
    if (!best) return;
    setFaceCoverOverrides((previous) => ({
      ...previous,
      [group.id]: { path: best.path, embeddingIndex: best.embeddingIndex },
    }));
  }, [filesByPath]);
  const changeFaceGroupThreshold = useCallback((group: FaceIdentityGroup, threshold: number) => {
    const rounded = Math.max(0.42, Math.min(0.72, Math.round(threshold * 100) / 100));
    setFaceThresholdOverrides((previous) => {
      const next = { ...previous };
      if (Math.abs(rounded - faceGroupEmbeddingThreshold) < 0.005) delete next[group.id];
      else next[group.id] = rounded;
      return next;
    });
  }, [faceGroupEmbeddingThreshold]);
  const resetFaceTuning = useCallback(() => {
    setFaceCoverOverrides({});
    setFaceThresholdOverrides({});
  }, []);
  const faceTuningCount = Object.keys(faceCoverOverrides).length + Object.keys(faceThresholdOverrides).length;

  const selectedIndices = useMemo(() => {
    if (selectedPaths.length === 0) return new Set<number>();
    const pathSet = new Set(selectedPaths);
    const next = new Set<number>();
    sortedFiles.forEach((file, index) => {
      if (pathSet.has(file.path)) next.add(index);
    });
    return next;
  }, [selectedPaths, sortedFiles]);

  // Keep a ref so click handlers always read the latest selection, even when
  // the user clicks again before React has flushed effects from the last click.
  const selectedPathsRef = useRef(selectedPaths);
  const selectedPathSetRef = useRef(new Set(selectedPaths));
  const queuedPathSetRef = useRef(new Set(queuedPaths));
  useEffect(() => {
    selectedPathsRef.current = selectedPaths;
    selectedPathSetRef.current = new Set(selectedPaths);
  }, [selectedPaths]);
  useEffect(() => {
    queuedPathSetRef.current = new Set(queuedPaths);
  }, [queuedPaths]);

  const normalizeSelectedPaths = useCallback((paths: string[]) => {
    const known = getCataloguePathIndex(filesRef.current);
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const path of paths) {
      if (!known.has(path) || seen.has(path)) continue;
      seen.add(path);
      normalized.push(path);
    }
    return normalized;
  }, []);

  const applySelectedPaths = useCallback((paths: string[]) => {
    const normalized = normalizeSelectedPaths(paths);
    const previous = selectedPathsRef.current;
    selectedPathsRef.current = normalized;
    selectedPathSetRef.current = new Set(normalized);
    if (!pathArraysEqual(normalized, previous)) {
      dispatch({ type: 'SET_SELECTED_PATHS', paths: normalized });
    }
  }, [dispatch, normalizeSelectedPaths, pathArraysEqual]);

  const setSelectedIndices = useCallback((next: Set<number>) => {
    const paths = Array.from(next)
      .filter((i) => i >= 0 && i < sortedFiles.length)
      .map((i) => sortedFiles[i].path);
    applySelectedPaths(paths);
  }, [applySelectedPaths, sortedFiles]);

  const selectAllVisible = useCallback(() => {
    if (sortedFiles.length === 0) return;
    const next = new Set<number>();
    for (let i = 0; i < sortedFiles.length; i++) next.add(i);
    setSelectedIndices(next);
    if (focusedIndex < 0) dispatch({ type: 'SET_FOCUSED', index: 0, path: sortedFiles[0]?.path });
  }, [dispatch, focusedIndex, setSelectedIndices, sortedFiles]);

  const clearSelection = useCallback(() => {
    applySelectedPaths([]);
  }, [applySelectedPaths]);

  // Keep stable refs in sync so the review loop can read current values without
  // having them as deps (which would restart the loop on every score update).
  useEffect(() => { filesRef.current = files; });
  useEffect(() => { sortedFilesRef.current = sortedFiles; });
  useEffect(() => { phaseRef.current = phase; }, [phase]);
  useEffect(() => {
    if (sortedFiles.length === 0) {
      if (focusedIndex !== -1 || focusedPath) dispatch({ type: 'SET_FOCUSED', index: -1, path: null });
      return;
    }
    if (!focusedPath) {
      if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
        dispatch({ type: 'SET_FOCUSED', index: focusedIndex, path: sortedFiles[focusedIndex].path });
      }
      return;
    }
    if (sortedFiles[focusedIndex]?.path === focusedPath) {
      focusOrderRef.current = sortedFiles;
      return;
    }
    const visibleIndex = getCataloguePathIndex(sortedFiles);
    const nextIndex = visibleIndex.get(focusedPath);
    if (nextIndex !== undefined) {
      focusOrderRef.current = sortedFiles;
      dispatch({ type: 'SET_FOCUSED', index: nextIndex, path: focusedPath });
      return;
    }
    const fallback = nearestVisibleIndex(focusOrderRef.current.map((file) => file.path), focusedPath, visibleIndex);
    dispatch({ type: 'SET_FOCUSED', index: fallback, path: sortedFiles[fallback].path });
  }, [dispatch, focusedIndex, focusedPath, sortedFiles]);
  useEffect(() => { multiClickSelectRef.current = multiClickSelect; }, [multiClickSelect]);
  useEffect(() => {
    if (phase !== 'importing') return;
    if (viewMode !== 'grid') dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
    if (filter === 'face-gallery' || filter === 'face-groups' || filter.startsWith('face:')) {
      dispatch({ type: 'SET_FILTER', filter: 'all' });
    }
    if (!multiClickSelect) {
      multiClickSelectRef.current = true;
      setMultiClickSelect(true);
    }
  }, [dispatch, filter, multiClickSelect, phase, viewMode]);
  useEffect(() => {
    if (phase === 'scanning') {
      reviewGenerationRef.current++;
      faceAnalysisFailureCountRef.current.clear();
      optionalFeatureFailureCountRef.current.clear();
      previewPendingUntilRef.current.clear();
      if (previewPendingRetryTimerRef.current) {
        clearTimeout(previewPendingRetryTimerRef.current);
        previewPendingRetryTimerRef.current = null;
      }
      sharpnessInFlightRef.current = false;
      void window.electronAPI.cancelFaceAnalysis?.().catch(() => undefined);
    } else if (phase === 'importing') {
      importPausedReviewRef.current = true;
      reviewGenerationRef.current++;
      sharpnessInFlightRef.current = false;
      setBackgroundLoadingPaused(true);
      void window.electronAPI.cancelFaceAnalysis?.().catch(() => undefined);
    } else if (!reviewPaused) {
      setBackgroundLoadingPaused(false);
      if (importPausedReviewRef.current) {
        importPausedReviewRef.current = false;
        setReviewLoopTick((value) => value + 1);
      }
    } else {
      importPausedReviewRef.current = false;
    }
  }, [phase, reviewPaused]);
  useEffect(() => { reviewPausedRef.current = reviewPaused; }, [reviewPaused]);
  useEffect(() => { reviewWaitingRef.current = reviewWaitingForThumbnails; }, [reviewWaitingForThumbnails]);
  useEffect(() => { fastKeeperModeRef.current = fastKeeperMode; }, [fastKeeperMode]);
  useEffect(() => { aiReviewEnabledRef.current = aiReviewEnabled; }, [aiReviewEnabled]);
  useEffect(() => { superSpeedModeRef.current = superSpeedMode; }, [superSpeedMode]);
  useEffect(() => { faceConcurrencyRef.current = faceConcurrency; }, [faceConcurrency]);
  useEffect(() => { gpuFaceAccelerationRef.current = gpuFaceAcceleration; }, [gpuFaceAcceleration]);
  useEffect(() => { reviewFaceAnalysisRef.current = reviewFaceAnalysis; }, [reviewFaceAnalysis]);
  useEffect(() => { reviewFaceMatchingRef.current = reviewFaceMatching; }, [reviewFaceMatching]);
  useEffect(() => { reviewPersonDetectionRef.current = reviewPersonDetection; }, [reviewPersonDetection]);
  useEffect(() => { reviewVisualDuplicatesRef.current = reviewVisualDuplicates; }, [reviewVisualDuplicates]);
  useEffect(() => { eventModeRef.current = eventMode; }, [eventMode]);
  useEffect(() => {
    reviewGroupingCascadeKeyRef.current = '';
    lastFinalizedReviewGroupingKeyRef.current = '';
    if (!sharpnessInFlightRef.current) setReviewLoopTick((value) => value + 1);
  }, [aiReviewEnabled, eventMode, fastKeeperMode, reviewFaceAnalysis, reviewFaceMatching, reviewPersonDetection, reviewVisualDuplicates, superSpeedMode]);
  useEffect(() => {
    const stopBackgroundReview = () => {
      reviewGenerationRef.current++;
      sharpnessInFlightRef.current = false;
      previewPendingUntilRef.current.clear();
      if (previewPendingRetryTimerRef.current) {
        clearTimeout(previewPendingRetryTimerRef.current);
        previewPendingRetryTimerRef.current = null;
      }
      void window.electronAPI.cancelFaceAnalysis?.().catch(() => undefined);
    };
    window.addEventListener('pagehide', stopBackgroundReview);
    window.addEventListener('beforeunload', stopBackgroundReview);
    return () => {
      window.removeEventListener('pagehide', stopBackgroundReview);
      window.removeEventListener('beforeunload', stopBackgroundReview);
      stopBackgroundReview();
    };
  }, []);
  useEffect(() => {
    const element = flatScrollRef.current;
    if (!element) return;
    const updateWidth = () => setFlatGridWidth(element.clientWidth);
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewMode]);
  useEffect(() => {
    catalogFacePersistBlockedRef.current = false;
    reviewGenerationRef.current++;
    sharpnessInFlightRef.current = false;
    faceAnalysisFailureCountRef.current.clear();
    optionalFeatureFailureCountRef.current.clear();
    previewPendingUntilRef.current.clear();
    if (previewPendingRetryTimerRef.current) {
      clearTimeout(previewPendingRetryTimerRef.current);
      previewPendingRetryTimerRef.current = null;
    }
    setSelectedFaceGroupIds(new Set());
    setManualFaceGroups([]);
    setManualFaceSplitPaths(new Set());
    setCatalogFaceSearch(null);
    setFaceCoverOverrides({});
    setFaceThresholdOverrides({});
    lastCatalogFacePersistRef.current = '';
    lastCatalogFaceFileFingerprintsRef.current.clear();
    reviewScanCursorRef.current = 0;
    mediaDateSortCache = new WeakMap();
    orderCacheRef.current = null;
    mediaSearchTextCache.clear();
  }, [selectedSource]);
  useEffect(() => {
    let cancelled = false;
    const update = async () => {
      try {
        const info = await window.electronAPI.getExecutionProvider?.();
        if (cancelled || !info) return;
        setFaceProviderSummary(formatFaceProviderSummary(
          info.models,
          info.ep,
          info.productionFastDetectors,
        ));
      } catch { /* ignore */ }
    };
    void update();
    const timer = window.setInterval(update, 6000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const catalogFacePersistFingerprint = useMemo(() => catalogFaceFingerprint(settledFiles), [settledFiles]);

  useEffect(() => {
    if (!catalogFacePersistFingerprint || !selectedSource) return;
    const timer = window.setTimeout(() => {
      if (catalogFacePersistBlockedRef.current) return;
      if (lastCatalogFacePersistRef.current === catalogFacePersistFingerprint) return;
      const sentFingerprints = lastCatalogFaceFileFingerprintsRef.current;
      const changedFaceFiles: MediaFile[] = [];
      const pendingFingerprints = new Map<string, string>();
      for (const file of filesRef.current) {
        if (!hasFaceMatchData(file)) continue;
        const fingerprint = catalogFaceFileFingerprint(file);
        if (sentFingerprints.get(file.path) === fingerprint) continue;
        pendingFingerprints.set(file.path, fingerprint);
        changedFaceFiles.push((() => {
          const { thumbnail: _thumbnail, ...metadata } = file;
          return metadata as MediaFile;
        })());
      }
      if (changedFaceFiles.length === 0) {
        lastCatalogFacePersistRef.current = catalogFacePersistFingerprint;
        return;
      }
      void (async () => {
        const persistGeneration = catalogFacePersistGenerationRef.current;
        for (let i = 0; i < changedFaceFiles.length; i += 100) {
          if (catalogFacePersistBlockedRef.current || persistGeneration !== catalogFacePersistGenerationRef.current) return;
          await window.electronAPI.upsertCatalogFaceMetadata(changedFaceFiles.slice(i, i + 100), selectedSource);
        }
        if (persistGeneration !== catalogFacePersistGenerationRef.current) return;
        for (const [path, fingerprint] of pendingFingerprints) {
          sentFingerprints.set(path, fingerprint);
        }
        lastCatalogFacePersistRef.current = catalogFacePersistFingerprint;
      })().catch((error) => console.warn('[catalog] face metadata persist failed', error));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [catalogFacePersistFingerprint, selectedSource]);

  // Also kick the review loop when new thumbnails arrive (so it picks up files
  // that were waiting on thumbnails) — but throttled to avoid per-thumbnail spam.
  const thumbnailKickRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (readyThumbnailCount === 0) return;
    if (thumbnailKickRef.current) return; // already scheduled
    thumbnailKickRef.current = setTimeout(() => {
      thumbnailKickRef.current = null;
      if (!sharpnessInFlightRef.current) {
        setReviewLoopTick((v) => v + 1);
      }
    }, 500);
    return () => {
      if (thumbnailKickRef.current) { clearTimeout(thumbnailKickRef.current); thumbnailKickRef.current = null; }
    };
  }, [readyThumbnailCount]);

  useEffect(() => {
    // Every rerun invalidates an older terminal idle callback. Once navigation
    // becomes quiet its retry tick schedules a fresh, valid callback.
    const reviewLoopScheduleToken = ++reviewLoopScheduleTokenRef.current;
    if (sharpnessInFlightRef.current) return;
    if (reviewPausedRef.current) return;
    if (!aiReviewEnabledRef.current) return;
    if (phaseRef.current === 'importing') return;
    // Navigation quiet window: while the user is flipping through images,
    // defer analysis batches entirely and retry once input goes idle.
    const NAV_QUIET_MS = 1200;
    const sinceNav = Date.now() - lastNavAtRef.current;
    if (lastNavAtRef.current > 0 && sinceNav < NAV_QUIET_MS) {
      if (navRetryTimerRef.current == null) {
        navRetryTimerRef.current = window.setTimeout(() => {
          navRetryTimerRef.current = null;
          setReviewLoopTick((value) => value + 1);
        }, NAV_QUIET_MS - sinceNav + 50);
      }
      return;
    }
    // Don't start analysis until at least one thumbnail is ready — the candidate
    // filter requires f.thumbnail to be truthy. If we bail with 0 candidates here
    // the sharpnessInFlightRef is NOT set, so the loop will re-fire correctly once
    // thumbnails land (via the thumbnail kick above).
    if (reviewWaitingRef.current) return;
    // Read all volatile values from refs — avoids having files/sortedFiles/etc
    // as effect deps, which would cancel + restart the loop on every score update
    // (one per analyzed image) causing concurrent ONNX batches and stalling after 1.
    const currentFiles = filesRef.current;
    const currentSortedFiles = sortedFilesRef.current;
    const currentFastKeeperMode = fastKeeperModeRef.current;
    const currentFaceConcurrency = faceConcurrencyRef.current;
    const currentGpuAccel = gpuFaceAccelerationRef.current;
    const currentReviewFaceAnalysis = reviewFaceAnalysisRef.current && !currentFastKeeperMode;
    const currentReviewFaceMatching = reviewFaceMatchingRef.current && currentReviewFaceAnalysis;
    const currentReviewVisualDuplicates = reviewVisualDuplicatesRef.current;
    const currentSuperSpeedMode = superSpeedModeRef.current;
    const selectedPathSet = selectedPathSetRef.current;
    const queuedPathSet = queuedPathSetRef.current;
    const reviewGeneration = reviewGenerationRef.current;
    const adaptive = reviewAdaptiveRef.current;
    const withWorkingReview = (file: MediaFile): MediaFile => {
      const patch = reviewScoreOverlay.get(file.path);
      return patch ? { ...file, ...patch } : file;
    };
    // With the streaming per-file IPC approach, batchSize controls how many
    // files are queued into the main-process semaphore at once. Larger = more
    // pipelining (canvas work overlaps with ONNX), but also more memory for
    // in-flight canvas ImageData. 16 is a good balance: keeps ONNX busy across
    // the ~50–200ms round-trip without overwhelming the renderer.
    const batchSize = currentFastKeeperMode ? 8 : Math.min(96, Math.max(16, currentFaceConcurrency * 4));
    const focusedPath = focusedIndex >= 0 && focusedIndex < currentSortedFiles.length ? currentSortedFiles[focusedIndex].path : null;
    const visibleRank = new Map<string, number>();
    currentSortedFiles.slice(0, 240).forEach((f, index) => visibleRank.set(f.path, index));
    const rankedCandidates: Array<{ file: MediaFile; rank: number }> = [];
    const rankedCandidatePaths = new Set<string>();
    const rankCandidate = (f: MediaFile) => {
      const focus = focusedPath && f.path === focusedPath ? -1000 : 0;
      const panel = panelPriorityPathsRef.current.has(f.path) ? -900 : 0;
      const queue = queuedPathSet.has(f.path) ? -800 : 0;
      const selected = selectedPathSet.has(f.path) ? -700 : 0;
      const pick = f.pick === 'selected' ? -500 : f.pick === 'rejected' ? 500 : 0;
      const missingFace = f.faceBoxes === undefined ? -200 : 0;
      const visible = visibleRank.get(f.path) ?? 9999;
      return focus + panel + queue + selected + pick + missingFace + visible;
    };
    const offerCandidate = (file: MediaFile) => {
      if (rankedCandidatePaths.has(file.path)) return;
      const rank = rankCandidate(file);
      if (rankedCandidates.length < batchSize) {
        rankedCandidates.push({ file, rank });
        rankedCandidatePaths.add(file.path);
        return;
      }
      let worstIndex = 0;
      for (let i = 1; i < rankedCandidates.length; i++) {
        if (rankedCandidates[i].rank > rankedCandidates[worstIndex].rank) worstIndex = i;
      }
      if (rank < rankedCandidates[worstIndex].rank) {
        rankedCandidatePaths.delete(rankedCandidates[worstIndex].file.path);
        rankedCandidates[worstIndex] = { file, rank };
        rankedCandidatePaths.add(file.path);
      }
    };
    const requestedProfileFor = (f: MediaFile): ReviewAnalysisProfile | null => {
      if (!currentReviewFaceAnalysis) return null;
      const previewRetryAt = previewPendingUntilRef.current.get(f.path);
      if (previewRetryAt !== undefined) {
        if (previewRetryAt > Date.now()) return null;
        previewPendingUntilRef.current.delete(f.path);
      }
      if (currentSuperSpeedMode) {
        return selectSuperSpeedProfile(f, {
          eventMode: eventModeRef.current,
          faceMatching: currentReviewFaceMatching,
          personDetection: reviewPersonDetectionRef.current,
          poseAnalysis: isSportsEventMode(eventModeRef.current),
          priority: selectedPathSet.has(f.path) || queuedPathSet.has(f.path),
        });
      }
      return shouldRunOnnxForReview(f, {
        reviewFaceAnalysis: currentReviewFaceAnalysis,
        reviewFaceMatching: currentReviewFaceMatching,
        reviewPersonDetection: reviewPersonDetectionRef.current,
        reviewPoseAnalysis: isSportsEventMode(eventModeRef.current),
        reviewSportsSafeguards: (isSportsEventMode(eventModeRef.current) ||
          isPeopleFirstEventMode(eventModeRef.current)) &&
          reviewPersonDetectionRef.current,
      }) ? 'full' : null;
    };
    const offerIfNeeded = (f: MediaFile) => {
      if (f.type !== 'photo') return;
      // ONNX face/person analysis decodes from the file PATH in the main process,
      // so it does not need the renderer-held thumbnail. Letting it run ahead of
      // thumbnail generation is what stops the "stuck at ~11k" stall on large
      // imports: thumbnails are intentionally windowed (holding 23k base64
      // thumbnails would exhaust renderer memory), but the GPU can churn every
      // file by path. Canvas-derived signals (sharpness, hash, subject) still
      // require the thumbnail.
      const needsOnnx = requestedProfileFor(f) !== null;
      const needsCanvas = needsReviewCanvasAnalysis(f, {
        fastKeeperMode: currentFastKeeperMode,
        faceAnalysis: currentReviewFaceAnalysis,
        visualDuplicates: currentReviewVisualDuplicates,
        superSpeedMode: currentSuperSpeedMode,
      });
      if (!needsOnnx && !needsCanvas) return;
      offerCandidate(f);
    };
    const visibleCandidates = currentSortedFiles.slice(0, 240).map(withWorkingReview);
    for (const f of visibleCandidates) offerIfNeeded(f);
    const scanCount = currentFiles.length;
    const scanLimit = Math.min(scanCount, Math.max(batchSize * 32, batchSize + visibleCandidates.length));
    let inspected = 0;
    // Normally inspect only a bounded window. If that window is already fully
    // analysed, keep walking the stable cursor until we find one candidate or
    // prove the entire catalogue complete. This avoids both the old million-file
    // stall and hundreds of React re-renders just to advance an empty cursor.
    while (inspected < scanCount && scanCount > 0 && (inspected < scanLimit || rankedCandidates.length === 0)) {
      const index = reviewScanCursorRef.current % scanCount;
      offerIfNeeded(withWorkingReview(currentFiles[index]));
      reviewScanCursorRef.current = (index + 1) % scanCount;
      inspected++;
    }
    const candidates = rankedCandidates
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.file);
    if (candidates.length === 0) {
      const now = Date.now();
      const deferredNativeReview = [...previewPendingUntilRef.current.values()]
        .some((retryAt) => retryAt > now);
      const missingVisualInputs = hasPendingVisualHashInput(
        currentFiles,
        currentReviewVisualDuplicates,
        withWorkingReview,
      );
      if (deferredNativeReview || missingVisualInputs) {
        // Persist completed overlay rows, but do not freeze partial group ids
        // while a preview/native retry can still change membership.
        dispatch({ type: 'COMMIT_REVIEW_SCORES' });
        return;
      }
      const groupingEnabled = currentReviewFaceMatching || currentReviewVisualDuplicates;
      if (!groupingEnabled) {
        dispatch({ type: 'COMMIT_REVIEW_SCORES' });
        return;
      }
      const groupingPlan = planTerminalReviewGrouping(
        lastFinalizedReviewGroupingKeyRef.current,
        {
          reviewGeneration,
          evidenceRevision: reviewEvidenceRevisionRef.current,
          faceMatching: currentReviewFaceMatching,
          visualDuplicates: currentReviewVisualDuplicates,
          faceSignatureThreshold: 10,
          faceEmbeddingThreshold: faceGroupEmbeddingThresholdRef.current,
          visualThreshold: 8,
        },
      );
      // A focus/navigation tick after review completion must not rebuild face
      // and visual indexes over the whole catalogue when no evidence changed.
      if (!groupingPlan.shouldFinalize) return;
      // Grouping is a full-catalogue calculation. Doing it every 15 seconds on
      // an active 22k-photo sweep forced repeated 68MB checkpoints and could
      // block shutdown long enough to look like a crash. Finalize once, after
      // the scheduler has proved there are no analysis candidates remaining.
      const finalize = () => {
        if (
          reviewGeneration !== reviewGenerationRef.current ||
          reviewLoopScheduleToken !== reviewLoopScheduleTokenRef.current ||
          phaseRef.current === 'importing' ||
          phaseRef.current === 'scanning'
        ) return;
        const cascadeKey = `${reviewGeneration}:${Number(currentSuperSpeedMode)}:${Number(currentReviewVisualDuplicates)}`;
        const wakeSuperSpeedCascade = currentSuperSpeedMode && currentReviewVisualDuplicates &&
          reviewGroupingCascadeKeyRef.current !== cascadeKey;
        if (wakeSuperSpeedCascade) reviewGroupingCascadeKeyRef.current = cascadeKey;
        dispatch({
          type: 'COMMIT_REVIEW_SCORES',
          finalizeGroups: {
            faceMatching: currentReviewFaceMatching,
            visualDuplicates: currentReviewVisualDuplicates,
            faceSignatureThreshold: 10,
            faceEmbeddingThreshold: faceGroupEmbeddingThresholdRef.current,
            visualThreshold: 8,
          },
        });
        lastFinalizedReviewGroupingKeyRef.current = groupingPlan.key;
        // Super Speed deliberately screens standalone frames with canvas-only
        // evidence. A completed visual grouping can reveal comparison frames;
        // run exactly one follow-up pass so those receive native safeguards.
        if (wakeSuperSpeedCascade) {
          window.setTimeout(() => setReviewLoopTick((value) => value + 1), 0);
        }
      };
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(finalize, { timeout: 1200 });
      } else {
        window.setTimeout(finalize, 250);
      }
      return;
    }
    const run = () => {
      // Mark in-flight NOW, inside the scheduler callback, so that if the
      // effect cleanup fires before this runs (e.g. a tick bump while the
      // idle is pending) the cleanup can safely reset the ref to false and
      // the stuck-forever deadlock is avoided.
      sharpnessInFlightRef.current = true;
      // ── Staged, batched pipeline ───────────────────────────────────────────────
      // Group paths by the minimum analysis depth they need and send short IPC
      // batches. The main process still streams work through its bounded native
      // gates, while the renderer avoids one invoke/result envelope per photo.
      // Short batches preserve responsive visible-result updates and overlap the
      // independent canvas pass with decode/inference.
      const runStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      void (async () => {
      const reviewPipelineConcurrency = currentFastKeeperMode ? 1 : Math.min(16, Math.max(4, adaptive.pipelineLimit, currentFaceConcurrency));
      const canvasConcurrency = currentFastKeeperMode ? 1 : Math.min(4, Math.max(2, adaptive.canvasLimit));
      const withCanvasSlot = async <T,>(task: () => Promise<T>): Promise<T> => {
        const gate = canvasReviewGateRef.current;
        if (gate.active >= canvasConcurrency) {
          await new Promise<void>((resolve) => gate.queue.push(resolve));
        }
        gate.active++;
        try {
          return await task();
        } finally {
          gate.active = Math.max(0, gate.active - 1);
          gate.queue.shift()?.();
        }
      };
      type NativeAnalysisBatch = Awaited<ReturnType<typeof window.electronAPI.analyzeFaces>>;
      const profileByPath = new Map<string, ReviewAnalysisProfile>();
      const candidateByPath = new Map(candidates.map((file) => [file.path, file]));
      const pathsByProfile = new Map<ReviewAnalysisProfile, string[]>([
        ['detect', []],
        ['subjects', []],
        ['full', []],
      ]);
      for (const file of candidates) {
        const profile = requestedProfileFor(file);
        if (!profile) continue;
        profileByPath.set(file.path, profile);
        pathsByProfile.get(profile)?.push(file.path);
      }
      const nativeAnalysisByPath = new Map<string, Promise<NativeAnalysisBatch>>();
      const nativeIpcBatchSize = 16;
      for (const [profile, profilePaths] of pathsByProfile) {
        for (let offset = 0; offset < profilePaths.length; offset += nativeIpcBatchSize) {
          const chunk = profilePaths.slice(offset, offset + nativeIpcBatchSize);
          const orientations = chunk.map((filePath) => candidateByPath.get(filePath)?.orientation);
          const hasCompleteOrientations = orientations.every((value) =>
            Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 8);
          const identities = chunk.map((filePath) => {
            const file = candidateByPath.get(filePath);
            return file && Number.isFinite(file.sourceModifiedAtMs)
              ? { size: file.size, mtimeMs: file.sourceModifiedAtMs as number }
              : undefined;
          });
          const hasCompleteIdentities = identities.every((value) => value !== undefined);
          const request: Promise<NativeAnalysisBatch> = window.electronAPI
            .analyzeFaces(chunk, {
              profile,
              sportsMode: isSportsEventMode(eventModeRef.current) || isPeopleFirstEventMode(eventModeRef.current),
              ...(profile === 'full' && currentReviewFaceMatching ? {
                embeddingLimit: chunk.some((filePath) => {
                  const file = candidateByPath.get(filePath);
                  return Math.max(file?.faceCount ?? 0, file?.faceBoxes?.length ?? 0) >= 3;
                }) ? 6 : 2,
              } : {}),
              ...(hasCompleteOrientations
                ? { orientations: orientations as Array<1 | 2 | 3 | 4 | 5 | 6 | 7 | 8> }
                : {}),
              ...(hasCompleteIdentities
                ? { identities: identities as Array<{ size: number; mtimeMs: number }> }
                : {}),
            })
            .catch((error: unknown) => chunk.map((filePath) => ({
              path: filePath,
              boxes: [],
              personBoxes: [],
              embeddings: [],
              embeddingBoxes: [],
              faceCount: 0,
              personCount: 0,
              error: error instanceof Error ? error.message : String(error),
            })));
          chunk.forEach((filePath, index) => {
            nativeAnalysisByPath.set(filePath, request.then((results) => {
              const result = results[index] ?? results.find((item) => item.path === filePath);
              return result ? [result] : [];
            }));
          });
        }
      }
      const entries = await mapWithConcurrency(candidates, reviewPipelineConcurrency, async (f): Promise<[string, Partial<MediaFile>]> => {
        if (reviewGeneration !== reviewGenerationRef.current) return [f.path, {}];
        const thumbnail = f.thumbnail as string;
        const hasThumbnail = typeof thumbnail === 'string' && thumbnail.length > 0;
        const failureTag = `analysis-failed:${f.path}`;
        try {
          // Canvas-derived signals require the thumbnail; ONNX does not. When a
          // file is being analysed ahead of its thumbnail (large-import fast
          // path) we run ONNX only and leave sharpness/hash/subject for the
          // later pass once the thumbnail lands.
          const needsSharpness = hasThumbnail && typeof f.sharpnessScore !== 'number';
          const needsVisualHash = hasThumbnail && currentReviewVisualDuplicates && !f.visualHash;
          const needsSubject = hasThumbnail && currentReviewFaceAnalysis && !currentSuperSpeedMode && !(typeof f.subjectSharpnessScore === 'number' && f.faceBoxes !== undefined);
          const hasStoredSubjectBoxes = (f.faceBoxes?.length ?? 0) > 0 || (f.personBoxes?.length ?? 0) > 0;
          const needsScene = hasThumbnail && (
            f.sceneAnalysis === undefined ||
            (hasStoredSubjectBoxes && typeof f.sceneAnalysis.subjectFocusConfidence !== 'number')
          );
          const requestedProfile = profileByPath.get(f.path) ?? null;
          const needsOnnx = requestedProfile !== null;
          // Kick off ONNX IPC and one shared thumbnail canvas pass in parallel.
          // Native work is bounded by stage-aware main-process gates; renderer
          // canvas work proceeds independently while its short batch completes.
          let onnxInvocationError: string | undefined;
          const [onnxArr, thumbnailSignals] = await Promise.all([
            !needsOnnx
              ? Promise.resolve([] as Awaited<ReturnType<typeof window.electronAPI.analyzeFaces>>)
              : (nativeAnalysisByPath.get(f.path) ?? window.electronAPI.analyzeFaces(f.path, {
                profile: requestedProfile ?? 'full',
                  sportsMode: isSportsEventMode(eventModeRef.current) || isPeopleFirstEventMode(eventModeRef.current),
                  ...(requestedProfile === 'full' && currentReviewFaceMatching
                    ? { embeddingLimit: Math.max(f.faceCount ?? 0, f.faceBoxes?.length ?? 0) >= 3 ? 6 : 2 }
                    : {}),
                  ...(Number.isInteger(f.orientation) && Number(f.orientation) >= 1 && Number(f.orientation) <= 8
                    ? { orientation: f.orientation as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 }
                    : {}),
                  ...(Number.isFinite(f.sourceModifiedAtMs)
                    ? { identity: { size: f.size, mtimeMs: f.sourceModifiedAtMs as number } }
                    : {}),
                })).catch((error: unknown) => {
                  onnxInvocationError = error instanceof Error ? error.message : String(error);
                  return [] as Awaited<ReturnType<typeof window.electronAPI.analyzeFaces>>;
                }),
            (!needsSharpness && !needsVisualHash && !needsSubject && !needsScene)
              ? Promise.resolve({} as ThumbnailSignals)
              : withCanvasSlot(() => analyzeThumbnailSignals(thumbnail, {
                  sharpness: needsSharpness,
                  visualHash: needsVisualHash,
                  subject: needsSubject,
                  scene: needsScene,
                  preferredSceneKind: preferredSceneKindForEventMode(eventModeRef.current),
                  hasPeople:
                    (f.faceCount ?? f.faceBoxes?.length ?? 0) > 0 ||
                    (f.personCount ?? f.personBoxes?.length ?? 0) > 0,
                  orientation: f.orientation,
                  faceBoxes: f.faceBoxes,
                  personBoxes: f.personBoxes,
                })),
          ]);
          const sharpnessScore = needsSharpness
            ? thumbnailSignals.sharpnessScore ?? 0
            : f.sharpnessScore;
          const hash = needsVisualHash
            ? thumbnailSignals.visualHash
            : f.visualHash;
          const subject = needsSubject
            ? thumbnailSignals.subject ?? {
                subjectSharpnessScore: 0,
                faceCount: 0,
                faceBoxes: [],
                subjectReasons: [],
              }
            : {
                subjectSharpnessScore: f.subjectSharpnessScore,
                faceCount: f.faceCount,
                faceBoxes: f.faceBoxes,
                faceDetection: f.faceDetection,
                faceSignature: f.faceSignature,
                subjectReasons: f.subjectReasons ?? [],
              };

          const onnx = onnxArr[0];
          // onnx.error covers: models not downloaded yet (new device first run),
          // a stale/cancelled job from a source switch, a decode failure, or an
          // inference timeout. None of these mean "this photo has zero faces" —
          // treat them the same as "onnx didn't run this round" so the file
          // stays a retry candidate instead of being locked in as "confirmed:
          // no faces" forever.
          const onnxError = onnxInvocationError ?? onnx?.error;
          const previewPending = onnx?.errorCode === 'PREVIEW_PENDING';
          if (onnxError) {
            console.warn(`[review-loop] face analysis failed for ${f.path}: ${onnxError}`);
          }
          if (previewPending) {
            previewPendingUntilRef.current.set(f.path, Date.now() + 5_000);
            if (!previewPendingRetryTimerRef.current) {
              previewPendingRetryTimerRef.current = setTimeout(() => {
                previewPendingRetryTimerRef.current = null;
                setReviewLoopTick((value) => value + 1);
              }, 5_100);
            }
          }
          const onnxOk = !!onnx && !onnxError;
          const failureAttempts = onnxError && !previewPending
            ? (faceAnalysisFailureCountRef.current.get(f.path) ?? 0) + 1
            : faceAnalysisFailureCountRef.current.get(f.path) ?? 0;
          if (onnxError && !previewPending) {
            faceAnalysisFailureCountRef.current.set(f.path, failureAttempts);
          } else if (!onnxError && needsOnnx) {
            faceAnalysisFailureCountRef.current.delete(f.path);
          }
          const terminalOnnxFailure = !!onnxError && !previewPending && shouldFinalizeFaceAnalysisFailure(failureAttempts);
          const onnxFaceBoxes = normalizeFaceEngineBoxes(onnxOk ? onnx.boxes : undefined);
          const onnxEmbeddingBoxes = normalizeFaceEngineBoxes(onnxOk ? onnx.embeddingBoxes : undefined);
          const onnxPersonBoxes = normalizeFaceEngineBoxes(onnxOk ? onnx.personBoxes : undefined);
          const explicitSceneKind = preferredSceneKindForEventMode(eventModeRef.current);
          const detectedPeople = onnxFaceBoxes.length > 0 || onnxPersonBoxes.length > 0;
          const sceneAnalysis = thumbnailSignals.sceneAnalysis ?? f.sceneAnalysis;
          const mergedReasons = [
            ...(subject.subjectReasons ?? []).filter((reason) => ![
              'face matching unavailable',
              'pose analysis unavailable',
              'eye detail unavailable',
              'sports safeguards unavailable',
            ].includes(reason)),
            ...(onnxFaceBoxes.length > 0 ? ['onnx faces'] : []),
            ...(onnxPersonBoxes.length > 0 ? ['person detected'] : []),
          ];

          const resolvedFaceBoxes = onnxOk
            ? onnxFaceBoxes
            : subject.faceBoxes;

          // Dispatch this single result immediately so the UI updates in real time
          // rather than waiting for every file in the batch to complete. Build
          // the patch sparsely: review-score overlays are merged with object
          // spread, so undefined fields would erase existing metadata.
          const patch: Partial<MediaFile> = {};
          if (onnxOk && requestedProfile) {
            patch.reviewAnalysisStage = requestedProfile === 'detect'
              ? 'screened'
              : requestedProfile === 'subjects'
                ? 'subjects'
                : 'full';
            // Main returns a seed-enriched, canonical result. Trust its feature
            // vector atomically with the boxes/landmarks from that same route;
            // independently OR-ing old fast flags could claim NanoDet/YuNet
            // provenance for boxes that a later legacy rerun replaced.
            patch.reviewAnalysisFeatures = {
              faceDetection: onnx.features?.faceDetection ?? true,
              personDetection: onnx.features?.personDetection ?? false,
              faceMatching: onnx.features?.faceMatching ?? false,
              poseAnalysis: onnx.features?.poseAnalysis ?? false,
              eyeDetail: onnx.features?.eyeDetail ?? false,
              personFallback: onnx.features?.personFallback ?? false,
              personFallbackExecuted: onnx.features?.personFallbackExecuted ?? false,
              personFallbackCorroborated: onnx.features?.personFallbackCorroborated ?? false,
              sportsSafeguards: onnx.features?.sportsSafeguards ?? false,
              fastFaceDetection: onnx.features?.fastFaceDetection ?? false,
              fastPersonDetection: onnx.features?.fastPersonDetection ?? false,
              faceLandmarks: onnx.features?.faceLandmarks ?? false,
              faceDetectorId: onnx.features?.faceDetectorId,
              personDetectorId: onnx.features?.personDetectorId,
              detectorPipelineFingerprint: onnx.features?.detectorPipelineFingerprint,
            };
            patch.faceLandmarks = onnx.faceLandmarks ?? [];

            const previousOptionalFailures = optionalFeatureFailureCountRef.current.get(f.path) ?? {
              faceMatching: 0,
              poseAnalysis: 0,
              eyeDetail: 0,
              sportsSafeguards: 0,
            };
            const matchingRequested = requestedProfile === 'full' && currentReviewFaceMatching && onnxFaceBoxes.length > 0;
            const poseRequested = requestedProfile === 'full' &&
              isSportsEventMode(eventModeRef.current) && onnxPersonBoxes.length > 0;
            const eyeDetailRequested = requestedProfile !== 'detect' && onnxFaceBoxes.length > 0;
            const sportsSafeguardsRequested = requestedProfile !== 'detect' &&
              (isSportsEventMode(eventModeRef.current) || isPeopleFirstEventMode(eventModeRef.current)) &&
              reviewPersonDetectionRef.current;
            const matchingIncomplete = matchingRequested && !(onnx.features?.faceMatching ?? false);
            const poseIncomplete = poseRequested && !(onnx.features?.poseAnalysis ?? false);
            const eyeDetailIncomplete = eyeDetailRequested && !(onnx.features?.eyeDetail ?? false);
            const sportsSafeguardsIncomplete = sportsSafeguardsRequested &&
              !(onnx.features?.sportsSafeguards ?? false);
            const eyeDetailFailure = nextOptionalReviewFeatureFailure(
              previousOptionalFailures.eyeDetail,
              eyeDetailIncomplete,
            );
            const nextOptionalFailures = {
              faceMatching: matchingIncomplete ? previousOptionalFailures.faceMatching + 1 : 0,
              poseAnalysis: poseIncomplete ? previousOptionalFailures.poseAnalysis + 1 : 0,
              eyeDetail: eyeDetailFailure.attempts,
              sportsSafeguards: sportsSafeguardsIncomplete
                ? previousOptionalFailures.sportsSafeguards + 1
                : 0,
            };
            if (matchingIncomplete || poseIncomplete || eyeDetailIncomplete || sportsSafeguardsIncomplete) {
              optionalFeatureFailureCountRef.current.set(f.path, nextOptionalFailures);
            } else {
              optionalFeatureFailureCountRef.current.delete(f.path);
            }
            const unavailableFeatures = reconcileOptionalReviewFeatureAvailability(
              f.reviewAnalysisUnavailableFeatures,
              {
                faceMatching: onnx.features?.faceMatching === true,
                poseAnalysis: onnx.features?.poseAnalysis === true,
                eyeDetail: onnx.features?.eyeDetail === true,
                sportsSafeguards: onnx.features?.sportsSafeguards === true,
              },
              {
                ...(matchingIncomplete && shouldFinalizeFaceAnalysisFailure(nextOptionalFailures.faceMatching)
                ? { faceMatching: true }
                : {}),
                ...(poseIncomplete && (
                onnx.features?.poseAnalysisAvailable === false ||
                shouldFinalizeFaceAnalysisFailure(nextOptionalFailures.poseAnalysis)
              ) ? { poseAnalysis: true } : {}),
                ...(eyeDetailFailure.unavailable
                ? { eyeDetail: true }
                : {}),
                ...(sportsSafeguardsIncomplete &&
                shouldFinalizeFaceAnalysisFailure(nextOptionalFailures.sportsSafeguards)
                ? { sportsSafeguards: true }
                : {}),
              },
            );
            // An explicit empty map is meaningful: it clears terminal markers
            // retained by the sparse review overlay after a successful retry.
            if (f.reviewAnalysisUnavailableFeatures || Object.keys(unavailableFeatures).length > 0) {
              patch.reviewAnalysisUnavailableFeatures = unavailableFeatures;
            }
          }
          if (hash !== undefined) patch.visualHash = hash;
          if (sharpnessScore !== undefined) patch.sharpnessScore = sharpnessScore;
          if (sceneAnalysis !== undefined) {
            patch.sceneAnalysis = detectedPeople && !explicitSceneKind
              ? { ...sceneAnalysis, kind: 'people', confidence: 1 }
              : sceneAnalysis;
          }
          const roiSubjectSharpness = sceneAnalysis?.subjectSharpnessScore;
          const roiSubjectConfidence = sceneAnalysis?.subjectFocusConfidence ?? 0;
          if (typeof roiSubjectSharpness === 'number' && roiSubjectConfidence >= 0.2) {
            patch.subjectSharpnessScore = roiSubjectSharpness;
          } else if (subject.subjectSharpnessScore !== undefined) {
            patch.subjectSharpnessScore = subject.subjectSharpnessScore;
          }
          if (subject.faceSignature !== undefined) patch.faceSignature = subject.faceSignature;
          if (resolvedFaceBoxes !== undefined) {
            patch.faceCount = resolvedFaceBoxes.length;
            patch.faceBoxes = resolvedFaceBoxes;
          } else if (subject.faceCount !== undefined) {
            patch.faceCount = subject.faceCount;
          }
          if (terminalOnnxFailure) {
            // The main process has retried this file enough times. Mark the
            // unavailable ONNX stages complete without pretending it had a
            // successful native detection; an explicit re-scan clears this.
            patch.faceCount = resolvedFaceBoxes?.length ?? subject.faceCount ?? 0;
            patch.faceBoxes = resolvedFaceBoxes ?? subject.faceBoxes ?? [];
            if (reviewPersonDetectionRef.current) {
              patch.personCount = f.personCount ?? 0;
              patch.personBoxes = f.personBoxes ?? [];
            }
            patch.reviewAnalysisUnavailable = true;
          }
          if (onnxFaceBoxes.length > 0) patch.faceDetection = 'native';
          else if (!onnxOk && subject.faceDetection !== undefined) patch.faceDetection = subject.faceDetection;
          if (onnxOk && requestedProfile === 'full' && onnx?.embeddings?.[0]) patch.faceEmbedding = onnx.embeddings[0];
          if (onnxOk && requestedProfile === 'full' && onnx?.embeddings?.length) patch.faceEmbeddings = onnx.embeddings;
          if (requestedProfile === 'full' && onnxEmbeddingBoxes.length > 0) patch.faceEmbeddingBoxes = onnxEmbeddingBoxes;
          if (onnxOk && requestedProfile !== 'detect') {
            patch.personCount = onnxPersonBoxes.length;
            patch.personBoxes = onnxPersonBoxes;
          } else {
            if (f.personCount !== undefined) patch.personCount = f.personCount;
            if (f.personBoxes !== undefined) patch.personBoxes = f.personBoxes;
          }
          if (onnxOk && requestedProfile === 'full') {
            // Pose arrays are aligned to the current person boxes. An empty
            // successful result must clear an older athlete's pose rather than
            // silently preserving stale action evidence after a rescan.
            patch.poses = onnx?.poses ?? [];
          } else if (f.poses !== undefined) patch.poses = f.poses;
          patch.subjectReasons = [...new Set([
            ...mergedReasons,
            ...(sceneAnalysis?.subjectReasons ?? []),
            ...(terminalOnnxFailure ? ['face analysis unavailable'] : []),
            ...(patch.reviewAnalysisUnavailableFeatures?.faceMatching ? ['face matching unavailable'] : []),
            ...(patch.reviewAnalysisUnavailableFeatures?.poseAnalysis ? ['pose analysis unavailable'] : []),
            ...(patch.reviewAnalysisUnavailableFeatures?.eyeDetail ? ['eye detail unavailable'] : []),
            ...(patch.reviewAnalysisUnavailableFeatures?.sportsSafeguards ? ['sports safeguards unavailable'] : []),
          ])];
          if (reviewGeneration === reviewGenerationRef.current) {
            dispatch({ type: 'SET_REVIEW_SCORES', scores: { [f.path]: patch } });
          }
          panelPriorityPathsRef.current.delete(f.path);
          return [f.path, patch];
        } catch (err) {
          console.error(`[review-loop] file error: ${f.path}`, err);
          // On failure dispatch what we have so the file exits the candidate pool.
          // Re-scan AI clears face data explicitly, so it can still retry later.
          const patch: Partial<MediaFile> = {
            reviewAnalysisUnavailable: true,
            sharpnessScore: f.sharpnessScore ?? 0,
            subjectSharpnessScore: f.subjectSharpnessScore ?? 0,
            visualHash: f.visualHash ?? failureTag,
            faceCount: f.faceCount ?? 0,
            faceBoxes: f.faceBoxes ?? [],
            faceDetection: f.faceDetection,
            faceSignature: f.faceSignature ?? ((f.faceCount ?? 0) > 0 ? failureTag : undefined),
            personCount: f.personCount ?? 0,
            personBoxes: f.personBoxes,
            subjectReasons: [...new Set([...(f.subjectReasons ?? []), 'analysis failed'])],
          };
          if (reviewGeneration === reviewGenerationRef.current) {
            dispatch({ type: 'SET_REVIEW_SCORES', scores: { [f.path]: patch } });
          }
          panelPriorityPathsRef.current.delete(f.path);
          return [f.path, patch];
        }
      });

      return entries;
    })()
      .then((entries) => {
        if (reviewGeneration !== reviewGenerationRef.current) return;
        if (entries.length > 0) reviewEvidenceRevisionRef.current++;
        const elapsed = Math.max(1, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - runStartedAt);
        const msPerFile = elapsed / Math.max(1, entries.length);
        const nextAvg = adaptive.avgMsPerFile > 0 ? adaptive.avgMsPerFile * 0.75 + msPerFile * 0.25 : msPerFile;
        adaptive.avgMsPerFile = nextAvg;
        if (!currentFastKeeperMode) {
          if (nextAvg > 650) {
            adaptive.pipelineLimit = Math.max(4, Math.floor(adaptive.pipelineLimit * 0.75));
            adaptive.canvasLimit = Math.max(1, adaptive.canvasLimit - 1);
          } else if (nextAvg < 220) {
            adaptive.pipelineLimit = Math.min(16, Math.max(adaptive.pipelineLimit + 2, currentFaceConcurrency));
            adaptive.canvasLimit = Math.min(4, adaptive.canvasLimit + 1);
          }
        }
      })
      .catch((err) => { console.error('[review-loop] batch error:', err); })
      .finally(() => {
        sharpnessInFlightRef.current = false;
        if (reviewGeneration !== reviewGenerationRef.current) return;
        setReviewLoopTick((value) => value + 1);
      });
    };
    const hasIdle = typeof window.requestIdleCallback === 'function';
    const idle: number = hasIdle
      ? window.requestIdleCallback(run, { timeout: 400 })
      : window.setTimeout(run, 250);
    return () => {
      // Cancel the pending scheduler. Because sharpnessInFlightRef is now set
      // INSIDE run() (not before scheduling it), if cleanup fires before the
      // idle/timeout callback executes, the ref is still false — safe to leave.
      // If run() already started, the ref is true and the async work is genuinely
      // in-flight; its .finally() will reset it. We must NOT reset the ref here
      // in that case — doing so was the original concurrent-batch race condition.
      if (hasIdle) {
        window.cancelIdleCallback(idle);
      } else {
        clearTimeout(idle as unknown as number);
      }
    };
  // Intentionally minimal deps — files/sortedFiles/settings are read via refs to avoid
  // restarting (and racing) the loop on every SET_REVIEW_SCORES dispatch.
  // The loop advances itself via setReviewLoopTick in .finally().
  // focusedIndex is kept so the focused image is always prioritised in the sort.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch, reviewLoopTick, focusedIndex]);

  useEffect(() => {
    setBackgroundPreviewPaused(backgroundLoadingPaused);
  }, [backgroundLoadingPaused]);

  const resumeAiReview = useCallback(() => {
    setReviewPaused(false);
    reviewPausedRef.current = false;
    sharpnessInFlightRef.current = false;
    setBackgroundLoadingPaused(false);
    setReviewLoopTick((value) => value + 1);
  }, []);

  const resetFaceReviewAttempts = useCallback(() => {
    reviewGenerationRef.current++;
    faceAnalysisFailureCountRef.current.clear();
    optionalFeatureFailureCountRef.current.clear();
    previewPendingUntilRef.current.clear();
    if (previewPendingRetryTimerRef.current) {
      clearTimeout(previewPendingRetryTimerRef.current);
      previewPendingRetryTimerRef.current = null;
    }
    sharpnessInFlightRef.current = false;
    void window.electronAPI.cancelFaceAnalysis?.().catch(() => undefined);
  }, []);

  const rerunFaceScan = useCallback(() => {
    resetFaceReviewAttempts();
    dispatch({ type: 'CLEAR_FACE_DATA' });
    resumeAiReview();
  }, [dispatch, resetFaceReviewAttempts, resumeAiReview]);

  const pauseAiReview = useCallback(() => {
    setReviewPaused(true);
    reviewPausedRef.current = true;
    setBackgroundLoadingPaused(true);
    reviewGenerationRef.current++;
    void window.electronAPI.cancelFaceAnalysis?.().catch(() => undefined);
  }, []);

  useEffect(() => {
    // Settings dispatches CLEAR_FACE_DATA before this event. Reset the retry
    // maps too so a deliberate rescan always receives a fresh attempt budget.
    const resume = () => {
      catalogFacePersistBlockedRef.current = false;
      catalogFacePersistGenerationRef.current++;
      lastCatalogFacePersistRef.current = '';
      lastCatalogFaceFileFingerprintsRef.current.clear();
      resetFaceReviewAttempts();
      resumeAiReview();
    };
    const purge = () => {
      catalogFacePersistBlockedRef.current = true;
      catalogFacePersistGenerationRef.current++;
      lastCatalogFacePersistRef.current = '';
      lastCatalogFaceFileFingerprintsRef.current.clear();
      // CLEAR_FACE_DATA scrubs the catalogue/overlay. These component-local
      // structures also encode identity relationships or catalog matches and
      // must not survive the user-facing "clear from memory" boundary.
      setSelectedFaceGroupIds(new Set());
      setManualFaceGroups([]);
      setManualFaceSplitPaths(new Set());
      setCatalogFaceSearch(null);
      setFaceCoverOverrides({});
      setFaceThresholdOverrides({});
      resetFaceReviewAttempts();
      setReviewPaused(true);
      reviewPausedRef.current = true;
      setBackgroundLoadingPaused(true);
    };
    window.addEventListener('photo-importer:resume-ai', resume);
    window.addEventListener('photo-importer:purge-face-data', purge);
    return () => {
      window.removeEventListener('photo-importer:resume-ai', resume);
      window.removeEventListener('photo-importer:purge-face-data', purge);
    };
  }, [resetFaceReviewAttempts, resumeAiReview]);

  const getColumnsCount = useCallback(() => {
    const grid = gridRef.current;
    if (!grid) return 1;
    return getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  }, []);

  // Card callbacks must keep their identity across picks, ratings, thumbnail
  // batches and AI flushes: a new closure defeats ThumbnailCard's memo and
  // re-renders every mounted card on each keystroke.
  const setFocused = useCallback((index: number, pathOverride?: string | null) => {
    dispatch({ type: 'SET_FOCUSED', index, path: pathOverride !== undefined ? pathOverride : index >= 0 ? sortedFilesRef.current[index]?.path ?? null : null });
  }, [dispatch]);

  const openSelectedReview = useCallback(() => {
    const target = getSelectedReviewStartTarget(sortedFiles, selectedPaths, focusedPath);
    if (!target) return;
    clearSelection();
    multiClickSelectRef.current = false;
    setMultiClickSelect(false);
    setReviewSprintMode(true);
    dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
    setFocused(target.index, target.path);
  }, [clearSelection, dispatch, focusedPath, selectedPaths, setFocused, sortedFiles]);

  const cyclePick = useCallback((index: number) => {
    if (index < 0 || index >= sortedFiles.length) return;
    const file = sortedFiles[index];
    const next = file.pick === undefined ? 'selected'
      : file.pick === 'selected' ? 'rejected'
      : undefined;
    dispatch({ type: 'SET_PICK', filePath: file.path, pick: next });
  }, [sortedFiles, dispatch]);

  const pickFile = useCallback((pick: 'selected' | 'rejected' | undefined, advance: boolean) => {
    // Batch mode: apply to all selected files
    if (selectedPaths.length > 0) {
      dispatch({ type: 'SET_PICK_BATCH', filePaths: selectedPaths, pick });
      return;
    }
    // Single mode
    if (focusedIndex < 0 || focusedIndex >= sortedFiles.length) return;
    const file = sortedFiles[focusedIndex];
    const newPick = file.pick === pick ? undefined : pick;
    dispatch({ type: 'SET_PICK', filePath: file.path, pick: newPick });
    if (advance && newPick !== undefined && focusedIndex < sortedFiles.length - 1) {
      setFocused(focusedIndex + 1);
    }
  }, [focusedIndex, selectedPaths, sortedFiles, dispatch, setFocused]);

  const queuePaths = useCallback((paths: string[], options?: { preserveFilter?: boolean }) => {
    if (queueActionsDisabled) return false;
    dispatch({ type: 'QUEUE_ADD_PATHS', paths, preserveFilter: options?.preserveFilter });
    return true;
  }, [dispatch, queueActionsDisabled]);

  const visiblePaths = useMemo(() => sortedFiles.map((file) => file.path), [sortedFiles]);
  const isImportableFile = useCallback((file: MediaFile) =>
    !!file.destPath && file.pick !== 'rejected' && (!skipDuplicates || !file.duplicate),
  [skipDuplicates]);
  const visibleImportablePaths = useMemo(
    () => sortedFiles.filter(isImportableFile).map((file) => file.path),
    [isImportableFile, sortedFiles],
  );
  const queuedImportablePaths = useMemo(
    () => queuedPaths.filter((path) => {
      const file = filesByPath.get(path);
      return !!file && isImportableFile(file);
    }),
    [filesByPath, isImportableFile, queuedPaths],
  );
  const bulkPickVisible = useCallback((pick: 'selected' | 'rejected' | undefined) => {
    if (visiblePaths.length === 0) return;
    dispatch({ type: 'SET_PICK_BATCH', filePaths: visiblePaths, pick });
  }, [dispatch, visiblePaths]);
  const confirmBulkAction = useCallback((label: string, count: number): boolean => {
    if (count < 20) return true;
    return window.confirm(`${label} ${count} visible files?`);
  }, []);
  const handleBulkPickVisible = useCallback((pick: 'selected' | 'rejected' | undefined) => {
    const label = pick === 'selected'
      ? 'Pick'
      : pick === 'rejected'
        ? 'Reject'
        : 'Clear flags on';
    if (!confirmBulkAction(label, visiblePaths.length)) return;
    bulkPickVisible(pick);
  }, [bulkPickVisible, confirmBulkAction, visiblePaths.length]);
  const decisionReasons = useCallback((file: MediaFile, fallback: string): string[] => {
    const sceneReasons = file.sceneAnalysis?.subjectReasons ?? file.sceneAnalysis?.reasons ?? [];
    const focusEvidence = typeof file.sceneAnalysis?.subjectSharpnessScore === 'number'
      ? [`subject sharpness ${Math.round(file.sceneAnalysis.subjectSharpnessScore)}`]
      : typeof file.subjectSharpnessScore === 'number'
        ? [`subject sharpness ${Math.round(file.subjectSharpnessScore)}`]
        : [];
    const areaEvidence = typeof file.sceneAnalysis?.subjectArea === 'number'
      ? [`subject covers ${Math.round(file.sceneAnalysis.subjectArea * 100)}% of frame`]
      : [];
    return [...new Set([
      ...(file.reviewReasons ?? []),
      ...(file.subjectReasons ?? []),
      ...sceneReasons,
      ...focusEvidence,
      ...areaEvidence,
      fallback,
    ])].slice(0, 8);
  }, []);
  const openDecisionPreview = useCallback((options: {
    id: string;
    title: string;
    summary: string;
    items: BulkAiDecisionItem[];
    unchangedCount?: number;
    warnings?: string[];
    applyLabel?: string;
    onApply: (items: BulkAiDecisionItem[]) => void;
  }) => {
    if (options.items.length === 0) return;
    openBulkAiPreview(options);
  }, [openBulkAiPreview]);
  const openAutoCullProposal = useCallback((scopeFiles: MediaFile[] = files) => {
    const proposal = buildAutoCullProposal(scopeFiles, {
      eventMode,
      confidence: cullConfidence,
      groupPhotoEveryoneGood,
      keeperQuota,
      skipDuplicates,
    });
    const byPath = new Map(scopeFiles.map((file) => [file.path, file]));
    const itemByPath = new Map(proposal.groups.flatMap((group) => group.items.map((item) => [item.path, { group, item }] as const)));
    const items: BulkAiDecisionItem[] = [
      ...proposal.keep.map((path): BulkAiDecisionItem => {
        const file = byPath.get(path);
        const entry = itemByPath.get(path);
        return {
          path,
          outcome: 'keep',
          score: entry?.item.score ?? file?.reviewScore,
          confidence: entry?.group.confidence ?? 'medium',
          groupLabel: entry ? `${entry.group.kind} · ${entry.group.paths.length} photos` : undefined,
          reasons: entry?.item.reasons ?? (file ? decisionReasons(file, 'strongest comparison in group') : ['strongest comparison in group']),
        };
      }),
      ...proposal.reject.map((path): BulkAiDecisionItem => {
        const file = byPath.get(path);
        const entry = itemByPath.get(path);
        return {
          path,
          outcome: 'reject',
          score: entry?.item.score ?? file?.reviewScore,
          confidence: entry?.group.confidence ?? 'medium',
          groupLabel: entry ? `${entry.group.kind} · ${entry.group.paths.length} photos` : undefined,
          reasons: entry?.item.reasons ?? (file ? decisionReasons(file, 'weaker alternate in a comparable group') : ['weaker alternate in a comparable group']),
        };
      }),
    ];
    openDecisionPreview({
      id: `safe-cull:${Date.now()}`,
      title: 'Preview safe cull decisions',
      summary: `${proposal.genre} scoring proposes ${proposal.keep.length} picks and ${proposal.reject.length} rejects. Nothing changes until you review and apply the checked rows.`,
      items,
      unchangedCount: proposal.uncertain.length + proposal.unanalysed.length,
      warnings: ['Uncertain and unanalysed photos stay unchanged. Source files are never deleted.'],
      applyLabel: 'Apply culling decisions',
      onApply: (selected) => dispatch({
        type: 'APPLY_AUTO_CULL_PROPOSAL',
        keep: selected.filter((item) => item.outcome === 'keep').map((item) => item.path),
        reject: selected.filter((item) => item.outcome === 'reject').map((item) => item.path),
      }),
    });
  }, [cullConfidence, decisionReasons, dispatch, eventMode, files, groupPhotoEveryoneGood, keeperQuota, openDecisionPreview, skipDuplicates]);
  const toolbarFtpReady = !ftpDestEnabled || (!!ftpDestConfig.host && !!ftpDestConfig.remotePath);
  const toolbarImportDisabled =
    queuedImportablePaths.length === 0 ||
    !destination ||
    !licenseStatus?.valid ||
    !toolbarFtpReady ||
    phase !== 'ready';
  const toolbarImportTitle = !destination
    ? 'Choose a destination folder in the output panel first.'
    : !licenseStatus?.valid
      ? 'Activate a valid license before importing.'
      : !toolbarFtpReady
        ? 'Finish FTP output settings before importing.'
        : queuedPaths.length === 0
          ? 'Queue files before importing.'
          : queuedImportablePaths.length === 0
            ? 'Queued files are rejected, duplicates, or missing destination paths.'
          : phase === 'scanning'
            ? 'Wait for scanning to finish before importing.'
          : importRunning
            ? 'Queue all queued files to import after the current export finishes.'
            : 'Import all queued files to the destination folder set in the output panel.';
  const importVisibleDisabled =
    visibleImportablePaths.length === 0 ||
    !destination ||
    !licenseStatus?.valid ||
    !toolbarFtpReady ||
    phase !== 'ready';
  const importVisible = useCallback(() => {
    if (importVisibleDisabled) return;
    dispatch({ type: 'QUEUE_ADD_PATHS', paths: visibleImportablePaths });
    void startImport({ selectedPathsOverride: visibleImportablePaths });
  }, [dispatch, importVisibleDisabled, startImport, visibleImportablePaths]);

  const enterQueueKeepersMode = useCallback(() => {
    if (queueActionsDisabled) return;
    const proposed = queueBestPaths(files, {
      eventMode,
      cullConfidence,
      groupPhotoEveryoneGood,
      keeperQuota,
      skipDuplicates,
    });
    const existing = new Set(queuedPaths);
    const additions = proposed.filter((path) => !existing.has(path));
    const byPath = new Map(files.map((file) => [file.path, file]));
    openDecisionPreview({
      id: `queue-keepers:${Date.now()}`,
      title: 'Preview keeper queue',
      summary: `${additions.length} AI-ranked keeper${additions.length === 1 ? '' : 's'} will be added. Existing manually queued files are preserved.`,
      items: additions.map((path): BulkAiDecisionItem => {
        const file = byPath.get(path);
        return {
          path,
          outcome: 'queue',
          score: file?.reviewScore,
          confidence: typeof file?.reviewScore === 'number' ? 'medium' : 'low',
          groupLabel: file?.burstId ? 'burst keeper' : file?.visualGroupId ? 'similar-set keeper' : 'standalone keeper',
          reasons: file ? decisionReasons(file, 'highest-ranked importable keeper') : ['highest-ranked importable keeper'],
        };
      }),
      unchangedCount: files.length - additions.length,
      warnings: ['This adds to the queue; it does not remove manual queue choices or change pick/reject flags.'],
      applyLabel: 'Add reviewed keepers',
      onApply: (selected) => {
        dispatch({ type: 'QUEUE_ADD_PATHS', paths: selected.map((item) => item.path) });
        dispatch({ type: 'SET_FILTER', filter: 'queue' });
        dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
        multiClickSelectRef.current = true;
        setMultiClickSelect(true);
        setReviewSprintMode(false);
      },
    });
  }, [cullConfidence, decisionReasons, dispatch, files, groupPhotoEveryoneGood, keeperQuota, openDecisionPreview, queueActionsDisabled, queuedPaths, skipDuplicates]);

  const openPickBestGroupsPreview = useCallback(() => {
    const groups = collectReviewGroups(files);
    const groupedPaths = new Set<string>();
    const winners = new Set<string>();
    const labels = new Map<string, Set<string>>();
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const groupType = key.split(':', 1)[0];
      for (const file of group) {
        const reliableAnalysis = isAutoCullBulkDecisionEligible(file, eventMode);
        const manualKeeper = isManualKeeper(file);
        if (file.pick !== 'rejected' && (reliableAnalysis || manualKeeper)) groupedPaths.add(file.path);
        const current = labels.get(file.path) ?? new Set<string>();
        current.add(`${groupType} · ${group.length} photos`);
        labels.set(file.path, current);
        // An explicit reject is the photographer's latest decision and must win
        // over older protection/rating metadata.
        if (manualKeeper) winners.add(file.path);
      }
      const winner = rankBestOfSelection(group.filter((file) => {
        if (file.pick === 'rejected') return false;
        return isAutoCullBulkDecisionEligible(file, eventMode);
      }))[0];
      if (winner) winners.add(winner.path);
    }
    const keep = withPairPartners(files, winners);
    const affected = files.filter((file) => groupedPaths.has(file.path));
    openDecisionPreview({
      id: `group-best:${Date.now()}`,
      title: 'Preview group keeper decisions',
      summary: `Review the proposed best frames across ${groups.size} burst and similar-photo groups. Similar-face matches can add keeper coverage elsewhere, but never create reject groups. Pending or low-confidence subject analysis stays unchanged.`,
      items: affected.map((file): BulkAiDecisionItem => ({
        path: file.path,
        outcome: keep.has(file.path) ? 'keep' : 'reject',
        score: file.reviewScore,
        confidence: typeof file.reviewScore === 'number' ? 'medium' : 'low',
        groupLabel: [...(labels.get(file.path) ?? [])].join(' · '),
        reasons: decisionReasons(file, keep.has(file.path) ? 'best or protected frame in group' : 'weaker alternate in group'),
      })),
      unchangedCount: Math.max(0, files.length - affected.length),
      warnings: ['Every proposed pick and reject is listed. Protected, rated and manually picked photos remain keepers; explicit manual rejects remain rejected. Source files are never deleted.'],
      applyLabel: 'Apply group decisions',
      onApply: (selected) => dispatch({
        type: 'APPLY_AUTO_CULL_PROPOSAL',
        keep: selected.filter((item) => item.outcome === 'keep').map((item) => item.path),
        reject: selected.filter((item) => item.outcome === 'reject').map((item) => item.path),
      }),
    });
  }, [decisionReasons, dispatch, eventMode, files, openDecisionPreview]);

  const openBlurRejectPreview = useCallback(() => {
    const protectedCount = files.filter((file) =>
      file.blurRisk === 'high' && (file.isProtected || (file.rating ?? 0) > 0 || file.pick === 'selected'),
    ).length;
    const candidates = files.filter((file) =>
      file.blurRisk === 'high' &&
      !file.isProtected &&
      (file.rating ?? 0) === 0 &&
      file.pick !== 'selected' &&
      isAutoCullBulkDecisionEligible(file, eventMode),
    );
    const safetyExcludedCount = files.filter((file) =>
      file.blurRisk === 'high' &&
      !file.isProtected &&
      (file.rating ?? 0) === 0 &&
      file.pick !== 'selected' &&
      !isAutoCullBulkDecisionEligible(file, eventMode),
    ).length;
    openDecisionPreview({
      id: `blur-reject:${Date.now()}`,
      title: 'Preview high-blur rejects',
      summary: `${candidates.length} high-blur candidate${candidates.length === 1 ? '' : 's'} can be rejected after review.`,
      items: candidates.map((file): BulkAiDecisionItem => ({
        path: file.path,
        outcome: 'reject',
        score: file.reviewScore,
        confidence: typeof file.sceneAnalysis?.subjectFocusConfidence === 'number' && file.sceneAnalysis.subjectFocusConfidence >= 0.65 ? 'high' : 'medium',
        groupLabel: file.sceneAnalysis?.kind,
        reasons: decisionReasons(file, 'high blur risk'),
      })),
      unchangedCount: files.length - candidates.length,
      warnings: [
        `${protectedCount} protected, rated or manually picked high-blur photo${protectedCount === 1 ? ' was' : 's were'} excluded.`,
        `${safetyExcludedCount} photo${safetyExcludedCount === 1 ? ' remains' : 's remain'} unchanged because subject analysis is pending, unavailable, or unsafe for an automatic sports decision.`,
        'A sharp background is not used to excuse a soft detected subject.',
      ],
      applyLabel: 'Reject reviewed blur candidates',
      onApply: (selected) => dispatch({
        type: 'APPLY_AUTO_CULL_PROPOSAL',
        keep: [],
        reject: selected.map((item) => item.path),
      }),
    });
  }, [decisionReasons, dispatch, eventMode, files, openDecisionPreview]);

  const handleCardClick = useCallback((index: number, e: React.MouseEvent) => {
    const currentSortedFiles = sortedFilesRef.current;
    const clickedFile = currentSortedFiles[index];
    if (!clickedFile) return;
    const clickedPath = clickedFile.path;
    const sel = selectedPathSetRef.current;
    const metaKey = e.metaKey || e.ctrlKey;
    const multiSelectEnabled = multiClickSelectRef.current;

    if (e.shiftKey && lastClickedPathRef.current) {
      const anchorIndex = currentSortedFiles.findIndex((file) => file.path === lastClickedPathRef.current);
      if (anchorIndex >= 0) {
        const start = Math.min(anchorIndex, index);
        const end = Math.max(anchorIndex, index);
        const rangePaths = currentSortedFiles.slice(start, end + 1).map((file) => file.path);
        if (metaKey) {
          const next = [...selectedPathsRef.current];
          for (const path of rangePaths) {
            if (!sel.has(path)) next.push(path);
          }
          applySelectedPaths(next);
        } else {
          applySelectedPaths(rangePaths);
        }
      } else {
        applySelectedPaths([clickedPath]);
      }
      setFocused(index);
      lastClickedPathRef.current = clickedPath;
    } else if (metaKey) {
      const next = new Set(sel);
      if (next.has(clickedPath)) { next.delete(clickedPath); } else { next.add(clickedPath); }
      const ordered = selectedPathsRef.current.filter((path) => next.has(path));
      if (!sel.has(clickedPath)) ordered.push(clickedPath);
      applySelectedPaths(ordered);
      setFocused(index);
      lastClickedPathRef.current = clickedPath;
    } else {
      if (multiSelectEnabled) {
        if (sel.size === 0) {
          applySelectedPaths([clickedPath]);
        } else if (!sel.has(clickedPath)) {
          applySelectedPaths([...selectedPathsRef.current, clickedPath]);
        }
      } else if (sel.size === 0) {
        clearSelection();
      } else {
        clearSelection();
      }
      setFocused(index);
      lastClickedPathRef.current = clickedPath;
    }
  }, [applySelectedPaths, clearSelection, setFocused]); // stable — reads selected selection via refs

  const handleMultiToggle = useCallback(() => {
    const nextMultiSelect = !multiClickSelect;
    multiClickSelectRef.current = nextMultiSelect;
    setMultiClickSelect(nextMultiSelect);
    if (nextMultiSelect && viewMode !== 'grid') {
      dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
    }
    if (!nextMultiSelect) clearSelection();
  }, [clearSelection, dispatch, multiClickSelect, viewMode]);

  const handleGridDoubleClick = useCallback((index: number) => {
    setFocused(index);
    dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
  }, [setFocused, dispatch]);

  const handleBurstToggle = useCallback((burstId: string) => {
    if (filter === 'queue' || filter.startsWith('burst:')) {
      dispatch({ type: 'SET_FILTER', filter: `burst:${encodeURIComponent(burstId)}` as FilterMode });
      if (collapsedSet.has(burstId)) dispatch({ type: 'TOGGLE_BURST_COLLAPSE', burstId });
      setFocused(0);
      return;
    }
    dispatch({ type: 'TOGGLE_BURST_COLLAPSE', burstId });
  }, [collapsedSet, dispatch, filter, setFocused]);

  const handleFaceGroupFilter = useCallback((faceGroupId: string, filePath?: string) => {
    dispatch({ type: 'SET_FILTER', filter: `face:${encodeURIComponent(faceGroupId)}` as FilterMode });
    dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
    setSearchText('');
    setFocused(0, filePath ?? null);
  }, [dispatch, setFocused]);

  const canGoBack = viewMode !== 'grid' || filter !== 'all' || searchText.trim().length > 0;
  const handleBackToMain = useCallback(() => {
    if (filter.startsWith('burst:')) {
      dispatch({ type: 'SET_FILTER', filter: queuedPaths.length > 0 ? 'queue' : 'all' });
      setSearchText('');
      if (!focusedPath) setFocused(0);
      return;
    }
    if (searchText.trim()) {
      setSearchText('');
      return;
    }
    if (filter !== 'all') {
      dispatch({ type: 'SET_FILTER', filter: 'all' });
      if (!focusedPath) setFocused(0);
      return;
    }
    if (viewMode !== 'grid') {
      dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
    }
  }, [dispatch, filter, focusedPath, queuedPaths.length, searchText, setFocused, viewMode]);

  // Prioritise panel photos in the single staged review orchestrator. Direct
  // FACE_ANALYZE calls here used to race background analysis, omit event/
  // orientation provenance, and repeat decode + ONNX work.
  const scanUnscannedPanelFiles = useCallback((paths: string[]) => {
    if (!aiReviewEnabledRef.current) return;
    if (!reviewFaceAnalysisRef.current || fastKeeperModeRef.current) return;
    let added = false;
    for (const filePath of paths) {
      if (panelPriorityPathsRef.current.has(filePath)) continue;
      panelPriorityPathsRef.current.add(filePath);
      added = true;
    }
    if (added) setReviewLoopTick((value) => value + 1);
  }, []);

  const openBestOfSelection = useCallback(() => {
    const focused = focusedIndex >= 0 && focusedIndex < sortedFiles.length ? sortedFiles[focusedIndex] : null;
    let panelPaths: string[] = [];
    if (selectedPaths.length >= 2) {
      panelPaths = selectedPaths;
      setBestScope({ paths: panelPaths, title: 'Best of Selection' });
    } else if (focused?.burstId) {
      const burstFiles = files
        .filter((f) => f.burstId === focused.burstId)
        .sort((a, b) => (a.burstIndex ?? 0) - (b.burstIndex ?? 0));
      panelPaths = burstFiles.map((f) => f.path);
      setBestScope({
        paths: panelPaths,
        title: 'Best of Burst',
        subtitle: `Burst ${focused.burstIndex ?? 1}/${focused.burstSize ?? burstFiles.length}`,
      });
    } else if (focused?.faceGroupId && focused.faceGroupSize && focused.faceGroupSize > 1) {
      const faceFiles = files
        .filter((f) => f.faceGroupId === focused.faceGroupId)
        .sort((a, b) => mediaDateSortMs(a) - mediaDateSortMs(b));
      panelPaths = faceFiles.map((f) => f.path);
      setBestScope({ paths: panelPaths, title: 'Best Face Group', subtitle: `${faceFiles.length} similar face shots` });
    } else if (sortedFiles.length > 0) {
      const start = Math.max(0, focusedIndex);
      const windowFiles = sortedFiles.slice(start, Math.min(sortedFiles.length, start + 8));
      panelPaths = windowFiles.map((f) => f.path);
      setBestScope({ paths: panelPaths, title: 'Best Nearby', subtitle: 'No burst found' });
    }
    if (!shouldOpenBestOfSelectionPanel(panelPaths)) {
      setBestScope(null);
      setShowBestOfSelection(false);
      return;
    }
    scanUnscannedPanelFiles(panelPaths);
    setShowBestOfSelection(true);
  }, [files, focusedIndex, selectedPaths, sortedFiles, scanUnscannedPanelFiles]);

  const openBestOfBatch = useCallback((offset = 0, existingBatchPaths?: string[]) => {
    const batchPaths = existingBatchPaths ?? sortedFiles
      .filter((f) => f.type === 'photo' && f.pick !== 'rejected' && (!skipDuplicates || !f.duplicate))
      .map((f) => f.path);
    if (batchPaths.length === 0) return;
    const page = sliceBestOfBatchPathPage(batchPaths, offset);
    if (page.paths.length === 0) return;
    setBatchOffset(page.pageStart);
    setBestScope({
      paths: page.paths,
      title: 'Best of Batch',
      subtitle: page.subtitle,
      batchPaths,
      canPrevBatch: page.canPrev,
      canNextBatch: page.canNext,
    });
    scanUnscannedPanelFiles(page.paths);
    setShowBestOfSelection(true);
  }, [skipDuplicates, sortedFiles, scanUnscannedPanelFiles]);

  const openAdjacentBatch = useCallback((direction: 1 | -1) => {
    const batchPaths = bestScope?.title === 'Best of Batch' && bestScope.batchPaths?.length
      ? bestScope.batchPaths
      : sortedFiles
          .filter((f) => f.type === 'photo' && f.pick !== 'rejected' && (!skipDuplicates || !f.duplicate))
          .map((f) => f.path);
    const newOffset = batchOffset + direction * BEST_OF_BATCH_PAGE_SIZE;
    const clamped = alignBestOfBatchOffset(newOffset, batchPaths.length);
    openBestOfBatch(clamped, batchPaths);
  }, [batchOffset, bestScope?.batchPaths, bestScope?.title, openBestOfBatch, skipDuplicates, sortedFiles]);

  const openAdjacentBurst = useCallback((direction: 1 | -1) => {
    if (files.length === 0) return;
    const burstIdsInOrder: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (file.burstId && !seen.has(file.burstId)) {
        seen.add(file.burstId);
        burstIdsInOrder.push(file.burstId);
      }
    }
    if (burstIdsInOrder.length === 0) return;
    const current = bestScope?.paths
      .map((p) => files.find((f) => f.path === p)?.burstId)
      .find(Boolean)
      ?? (focusedIndex >= 0 ? sortedFiles[focusedIndex]?.burstId : undefined);
    const currentIndex = current ? burstIdsInOrder.indexOf(current) : -1;
    const nextIndex = currentIndex >= 0
      ? (currentIndex + direction + burstIdsInOrder.length) % burstIdsInOrder.length
      : direction > 0 ? 0 : burstIdsInOrder.length - 1;
    const burstId = burstIdsInOrder[nextIndex];
    const burstFiles = files
      .filter((f) => f.burstId === burstId)
      .sort((a, b) => (a.burstIndex ?? 0) - (b.burstIndex ?? 0));
    const firstVisibleIndex = sortedFiles.findIndex((f) => f.burstId === burstId);
    if (firstVisibleIndex >= 0) setFocused(firstVisibleIndex);
    const burstPathList = burstFiles.map((f) => f.path);
    setBestScope({
      paths: burstPathList,
      title: 'Best of Burst',
      subtitle: `Burst ${nextIndex + 1}/${burstIdsInOrder.length}`,
    });
    scanUnscannedPanelFiles(burstPathList);
    setShowBestOfSelection(true);
  }, [bestScope?.paths, files, focusedIndex, setFocused, sortedFiles, scanUnscannedPanelFiles]);

  useEffect(() => {
    const onCommand = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (!id) return;
      switch (id) {
        case 'view.single':
          dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
          if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0);
          return;
        case 'view.split':
          dispatch({ type: 'SET_VIEW_MODE', mode: 'split' });
          if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0);
          return;
        case 'view.compare':
          dispatch({ type: 'SET_VIEW_MODE', mode: 'compare' });
          if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0);
          return;
        case 'view.back':
          handleBackToMain();
          return;
        case 'filter.clear-search':
          setSearchText('');
          dispatch({ type: 'SET_FILTER', filter: 'all' });
          if (!focusedPath) setFocused(0);
          return;
        case 'review.start':
          setReviewSprintMode(true);
          dispatch({ type: 'SET_FILTER', filter: 'unmarked' });
          dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
          if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0);
          return;
        case 'review.pick':
          pickFile('selected', false);
          return;
        case 'review.reject':
          pickFile('rejected', false);
          return;
        case 'review.clear':
          pickFile(undefined, false);
          return;
        case 'review.sync-edits':
          dispatch({
            type: 'SYNC_EDITS_FROM_FOCUSED',
            filePath: focusedIndex >= 0 && focusedIndex < sortedFiles.length ? sortedFiles[focusedIndex].path : undefined,
          });
          return;
        case 'selection.select-visible':
          selectAllVisible();
          return;
        case 'selection.clear':
          clearSelection();
          return;
        case 'queue.keepers':
          enterQueueKeepersMode();
          return;
        case 'queue.visible':
          if (!shouldQueueVisibleImportablePaths(visibleImportablePaths)) return;
          queuePaths(visibleImportablePaths);
          dispatch({ type: 'SET_FILTER', filter: 'queue' });
          dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
          multiClickSelectRef.current = true;
          setMultiClickSelect(true);
          return;
        case 'import.visible':
          importVisible();
          return;
        case 'ai.toggle':
          if (!aiReviewEnabledRef.current) return;
          if (reviewPaused) resumeAiReview();
          else pauseAiReview();
          return;
        case 'ai.overview':
          if (!aiReviewEnabledRef.current) return;
          setShowAiReviewStrip(true);
          return;
        case 'best.burst':
          openBestOfSelection();
          return;
        case 'best.batch':
          openBestOfBatch(0);
          return;
        case 'bulk.safe-cull':
          openAutoCullProposal();
          return;
        case 'bulk.pick-burst-best':
          openPickBestGroupsPreview();
          return;
        case 'bulk.pick-visible':
          bulkPickVisible('selected');
          return;
        case 'bulk.reject-visible':
          bulkPickVisible('rejected');
          return;
        case 'bulk.clear-visible':
          bulkPickVisible(undefined);
          return;
        case 'bulk.reject-blur': {
          openBlurRejectPreview();
          return;
        }
        default:
          if (id.startsWith('review.rating-')) {
            const rating = Number(id.replace('review.rating-', ''));
            const targets = selectedPaths.length > 0
              ? selectedPaths
              : focusedIndex >= 0 && focusedIndex < sortedFiles.length
                ? [sortedFiles[focusedIndex].path]
                : [];
            if (targets.length > 0) dispatch({ type: 'SET_RATING_BATCH', filePaths: targets, rating });
          }
      }
    };
    window.addEventListener(REVIEW_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(REVIEW_COMMAND_EVENT, onCommand);
  }, [
    bulkPickVisible,
    clearSelection,
    dispatch,
    enterQueueKeepersMode,
    files,
    focusedIndex,
    focusedPath,
    handleBackToMain,
    importVisible,
    openAutoCullProposal,
    openBlurRejectPreview,
    openPickBestGroupsPreview,
    openBestOfBatch,
    openBestOfSelection,
    pauseAiReview,
    pickFile,
    queuePaths,
    resumeAiReview,
    reviewPaused,
    selectAllVisible,
    selectedPaths,
    setFocused,
    setSearchText,
    sortedFiles,
    visibleImportablePaths,
    visiblePaths,
  ]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && (target.isContentEditable || target.closest('[contenteditable="true"]')))
      ) return;
      if (showShortcuts) {
        if (e.key === 'Escape' || e.key === '?') {
          e.preventDefault();
          setShowShortcuts(false);
        }
        return;
      }
      if (showBestOfSelection) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowBestOfSelection(false);
          return;
        }
        if (e.shiftKey && (e.metaKey || e.ctrlKey) && e.key === 'ArrowRight' && bestScope?.title === 'Best of Batch') {
          e.preventDefault();
          if (bestScope.canNextBatch) openAdjacentBatch(1);
          return;
        }
        if (e.shiftKey && (e.metaKey || e.ctrlKey) && e.key === 'ArrowLeft' && bestScope?.title === 'Best of Batch') {
          e.preventDefault();
          if (bestScope.canPrevBatch) openAdjacentBatch(-1);
          return;
        }
        if (e.shiftKey && !e.metaKey && !e.ctrlKey && e.key === 'ArrowRight' && bestScope?.title === 'Best of Burst') {
          e.preventDefault();
          openAdjacentBurst(1);
          return;
        }
        if (e.shiftKey && !e.metaKey && !e.ctrlKey && e.key === 'ArrowLeft' && bestScope?.title === 'Best of Burst') {
          e.preventDefault();
          openAdjacentBurst(-1);
          return;
        }
        return;
      }
      // The photo behind Settings or a dialog must never be marked by keys the
      // user meant for that surface.
      if (isModalOpen()) return;
      if (viewMode === 'settings') {
        if (e.key === 'Escape') {
          e.preventDefault();
          dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
        } else if (e.key === '?') {
          e.preventDefault();
          setShowShortcuts(true);
        }
        return;
      }
      if (controlOwnsKey(e, target)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        dispatch({ type: 'UNDO_FILE_EDIT' });
        return;
      }
      if (sortedFiles.length === 0) return;

      const cols = viewMode === 'single' || viewMode === 'split' || viewMode === 'compare'
        ? 1
        : virtualGridEnabled ? virtualGridColumns : getColumnsCount();

      // Cmd/Ctrl+A: select all
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && viewMode !== 'single') {
        e.preventDefault();
        selectAllVisible();
        return;
      }

      // Ctrl+C: copy exposure recipe from focused file
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const source = focusedFile ?? selectedFiles[0];
        if (source) {
          e.preventDefault();
          setExposureClipboard({
            manualStops: source.exposureAdjustmentStops ?? 0,
            normalizeToAnchor: !!source.normalizeToAnchor,
            anchorPath: exposureAnchorPath,
            whiteBalanceAdjustment: source.whiteBalanceAdjustment,
          });
          return;
        }
      }

      // Ctrl+V: paste exposure recipe to selected/focused
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') {
        if (exposureClipboard !== null) {
          e.preventDefault();
          const targets = selectedPaths.length > 0
            ? selectedPaths
            : focusedIndex >= 0 ? [sortedFiles[focusedIndex].path] : [];
          if (targets.length > 0) {
            if (
              exposureClipboard.normalizeToAnchor &&
              exposureClipboard.anchorPath &&
              files.some((file) => file.path === exposureClipboard.anchorPath)
            ) {
              dispatch({ type: 'SET_EXPOSURE_ANCHOR', path: exposureClipboard.anchorPath });
              dispatch({
                type: 'SET_NORMALIZE_TO_ANCHOR',
                filePaths: targets,
                value: true,
              });
            } else {
              dispatch({
                type: 'SET_NORMALIZE_TO_ANCHOR',
                filePaths: targets,
                value: false,
              });
            }
            dispatch({
              type: 'SET_EXPOSURE_ADJUSTMENT',
              filePaths: targets,
              stops: exposureClipboard.manualStops,
            });
            dispatch({
              type: 'SET_WHITE_BALANCE_ADJUSTMENT',
              filePaths: targets,
              temperature: exposureClipboard.whiteBalanceAdjustment?.temperature ?? 0,
              tint: exposureClipboard.whiteBalanceAdjustment?.tint ?? 0,
            });
            return;
          }
        }
      }

      if (isAltChord(e, 'KeyA')) {
        e.preventDefault();
        if (selectedPaths.length >= 2) {
          dispatch({ type: 'NORMALIZE_SELECTION_TO_MEDIAN', filePaths: selectedPaths });
        }
        return;
      }
      if (isForeignChord(e)) return;
      if (e.repeat && !isRepeatableCullKey(e, keybinds)) {
        e.preventDefault();
        return;
      }

      // ── Remappable keybind actions ────────────────────────────────────
      // Check each customisable binding before falling through to the static
      // switch. Modifier keys (Shift, Ctrl, Meta) still work as before for
      // the bulk-pick shortcuts — we only intercept the plain key.
      if (!e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (matchesKeybind(e, keybinds.pick)) {
          e.preventDefault();
          pickFile('selected', true);
          return;
        }
        if (matchesKeybind(e, keybinds.reject)) {
          e.preventDefault();
          pickFile('rejected', true);
          return;
        }
        if (matchesKeybind(e, keybinds.unflag)) {
          e.preventDefault();
          pickFile(undefined, false);
          return;
        }
        if (matchesKeybind(e, keybinds.compareMode)) {
          e.preventDefault();
          dispatch({ type: 'TOGGLE_CULL_MODE' });
          return;
        }
        if (matchesKeybind(e, keybinds.queuePhoto)) {
          e.preventDefault();
          const targets = selectedPaths.length > 0
            ? selectedPaths
            : focusedIndex >= 0 && focusedIndex < sortedFiles.length
              ? [sortedFiles[focusedIndex].path]
              : [];
          if (targets.length > 0) queuePaths(targets);
          return;
        }
        if (matchesKeybind(e, keybinds.nextPhoto)) {
          e.preventDefault();
          if (selectedPaths.length > 0) {
            const anchor = focusedIndex >= 0 ? focusedIndex : Math.min(...selectedIndices);
            setFocused(Math.min(anchor + 1, sortedFiles.length - 1));
          } else {
            setFocused(Math.min(focusedIndex + 1, sortedFiles.length - 1));
          }
          return;
        }
        if (matchesKeybind(e, keybinds.prevPhoto)) {
          e.preventDefault();
          if (selectedPaths.length > 0) {
            const anchor = focusedIndex >= 0 ? focusedIndex : Math.min(...selectedIndices);
            setFocused(Math.max(anchor - 1, 0));
          } else {
            setFocused(Math.max(focusedIndex - 1, 0));
          }
          return;
        }
        if (matchesKeybind(e, keybinds.burstSelect)) {
          e.preventDefault();
          if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            const focused = sortedFiles[focusedIndex];
            if (focused.burstId) {
              const next = new Set<number>();
              sortedFiles.forEach((f, i) => { if (f.burstId === focused.burstId) next.add(i); });
              setSelectedIndices(next);
            }
          }
          return;
        }
        if (matchesKeybind(e, keybinds.burstCollapse)) {
          e.preventDefault();
          if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            const focused = sortedFiles[focusedIndex];
            if (focused.burstId) dispatch({ type: 'TOGGLE_BURST_COLLAPSE', burstId: focused.burstId });
          }
          return;
        }
        if (matchesKeybind(e, keybinds.jumpUnreviewed)) {
          e.preventDefault();
          const startIdx = focusedIndex >= 0 ? focusedIndex + 1 : 0;
          const nextUnreviewed = sortedFiles.findIndex(
            (f, i) => i >= startIdx && f.pick === undefined,
          );
          if (nextUnreviewed >= 0) setFocused(nextUnreviewed);
          return;
        }
        if (matchesKeybind(e, keybinds.batchRejectBurst) && (viewMode === 'single' || viewMode === 'split')) {
          e.preventDefault();
          if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            const focused = sortedFiles[focusedIndex];
            if (focused.burstId) {
              const paths = sortedFiles.filter((f) => f.burstId === focused.burstId).map((f) => f.path);
              dispatch({ type: 'SET_PICK_BATCH', filePaths: paths, pick: 'rejected' });
            } else {
              pickFile('rejected', true);
            }
          }
          return;
        }
        // Star rating keys (remappable)
        const ratingKeys: (keyof typeof keybinds)[] = ['clearRating', 'rateOne', 'rateTwo', 'rateThree', 'rateFour', 'rateFive'];
        const ratingValues = [0, 1, 2, 3, 4, 5];
        const ratingIdx = ratingKeys.findIndex((k) => matchesKeybind(e, keybinds[k]));
        if (ratingIdx >= 0) {
          e.preventDefault();
          const rating = ratingValues[ratingIdx];
          if (selectedPaths.length > 0) {
            dispatch({ type: 'SET_RATING_BATCH', filePaths: selectedPaths, rating });
          } else if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            dispatch({ type: 'SET_RATING', filePath: sortedFiles[focusedIndex].path, rating });
            if (cullMode && focusedIndex < sortedFiles.length - 1) setFocused(focusedIndex + 1);
          }
          return;
        }
        // Color label keys (6=red 7=yellow 8=green 9=blue — same key clears)
        const colorLabelMap: Record<string, MediaFile['colorLabel']> = { '6': 'red', '7': 'yellow', '8': 'green', '9': 'blue' };
        const colorLabel = colorLabelMap[e.key];
        if (colorLabel !== undefined) {
          e.preventDefault();
          if (selectedPaths.length > 0) {
            const anyUnset = selectedPaths.some((p) => filesByPath.get(p)?.colorLabel !== colorLabel);
            dispatch({ type: 'SET_COLOR_LABEL_BATCH', filePaths: selectedPaths, label: anyUnset ? colorLabel : undefined });
          } else if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            const focused = sortedFiles[focusedIndex];
            dispatch({ type: 'SET_COLOR_LABEL', filePath: focused.path, label: focused.colorLabel === colorLabel ? undefined : colorLabel });
          }
          return;
        }
        if (isRemappedAwayKey(e, keybinds)) return;
      }

      // ── Shift-modified bulk pick shortcuts (non-remappable, keep as-is) ──
      if (e.shiftKey && !e.metaKey && !e.ctrlKey) {
        if (e.key.toLowerCase() === keybinds.pick.toLowerCase() && focusedIndex >= 0 && lastClickedPathRef.current) {
          const anchorIndex = sortedFiles.findIndex((file) => file.path === lastClickedPathRef.current);
          if (anchorIndex >= 0) {
            e.preventDefault();
            const start = Math.min(focusedIndex, anchorIndex);
            const end = Math.max(focusedIndex, anchorIndex);
            const paths = sortedFiles.slice(start, end + 1).map((f) => f.path);
            dispatch({ type: 'SET_PICK_BATCH', filePaths: paths, pick: 'selected' });
            setSelectedIndices(new Set(paths.map((_, offset) => start + offset)));
            return;
          }
        }
        if (e.key.toLowerCase() === keybinds.reject.toLowerCase() && focusedIndex >= 0 && lastClickedPathRef.current) {
          const anchorIndex = sortedFiles.findIndex((file) => file.path === lastClickedPathRef.current);
          if (anchorIndex >= 0) {
            e.preventDefault();
            const start = Math.min(focusedIndex, anchorIndex);
            const end = Math.max(focusedIndex, anchorIndex);
            const paths = sortedFiles.slice(start, end + 1).map((f) => f.path);
            dispatch({ type: 'SET_PICK_BATCH', filePaths: paths, pick: 'rejected' });
            setSelectedIndices(new Set(paths.map((_, offset) => start + offset)));
            return;
          }
        }
      }

      switch (e.key) {
        case 'ArrowRight':
          e.preventDefault();
          if (e.shiftKey && (e.metaKey || e.ctrlKey)) {
            // Ctrl/Cmd+Shift+→: next batch page (when batch panel is open)
            if (showBestOfSelection) openAdjacentBatch(1);
          } else if (e.shiftKey) {
            openAdjacentBurst(1);
          } else if (selectedPaths.length > 0) {
            const anchor = focusedIndex >= 0 ? focusedIndex : Math.min(...selectedIndices);
            const nextIndex = Math.min(anchor + 1, sortedFiles.length - 1);
            setFocused(nextIndex);
          } else {
            setFocused(Math.min(focusedIndex + 1, sortedFiles.length - 1));
          }
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (e.shiftKey && (e.metaKey || e.ctrlKey)) {
            // Ctrl/Cmd+Shift+←: prev batch page (when batch panel is open)
            if (showBestOfSelection) openAdjacentBatch(-1);
          } else if (e.shiftKey) {
            openAdjacentBurst(-1);
          } else if (selectedPaths.length > 0) {
            const anchor = focusedIndex >= 0 ? focusedIndex : Math.min(...selectedIndices);
            const nextIndex = Math.max(anchor - 1, 0);
            setFocused(nextIndex);
          } else {
            setFocused(Math.max(focusedIndex - 1, 0));
          }
          break;
        case 'ArrowDown':
          e.preventDefault();
          if (viewMode === 'single' || viewMode === 'split') {
            setFocused(Math.min(focusedIndex + 1, sortedFiles.length - 1));
          } else {
            setFocused(Math.min(focusedIndex + cols, sortedFiles.length - 1));
          }
          break;
        case 'ArrowUp':
          e.preventDefault();
          if (viewMode === 'single' || viewMode === 'split') {
            setFocused(Math.max(focusedIndex - 1, 0));
          } else {
            setFocused(Math.max(focusedIndex - cols, 0));
          }
          break;
        case 'p':
        case 'P':
          e.preventDefault();
          if (e.shiftKey && focusedIndex >= 0 && lastClickedPathRef.current) {
            const anchorIndex = sortedFiles.findIndex((file) => file.path === lastClickedPathRef.current);
            if (anchorIndex >= 0) {
              const start = Math.min(focusedIndex, anchorIndex);
              const end = Math.max(focusedIndex, anchorIndex);
              const paths = sortedFiles.slice(start, end + 1).map((f) => f.path);
              dispatch({ type: 'SET_PICK_BATCH', filePaths: paths, pick: 'selected' });
              setSelectedIndices(new Set(paths.map((_, offset) => start + offset)));
              break;
            }
          }
          pickFile('selected', true);
          break;
        case 'x':
        case 'X':
          e.preventDefault();
          if (e.shiftKey && focusedIndex >= 0 && lastClickedPathRef.current) {
            const anchorIndex = sortedFiles.findIndex((file) => file.path === lastClickedPathRef.current);
            if (anchorIndex >= 0) {
              const start = Math.min(focusedIndex, anchorIndex);
              const end = Math.max(focusedIndex, anchorIndex);
              const paths = sortedFiles.slice(start, end + 1).map((f) => f.path);
              dispatch({ type: 'SET_PICK_BATCH', filePaths: paths, pick: 'rejected' });
              setSelectedIndices(new Set(paths.map((_, offset) => start + offset)));
              break;
            }
          }
          pickFile('rejected', true);
          break;
        case 'u':
        case 'U':
          e.preventDefault();
          pickFile(undefined, false);
          break;
        case '0':
        case '1':
        case '2':
        case '3':
        case '4':
        case '5': {
          e.preventDefault();
          const rating = parseInt(e.key, 10);
          if (selectedPaths.length > 0) {
            dispatch({ type: 'SET_RATING_BATCH', filePaths: selectedPaths, rating });
          } else if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            dispatch({ type: 'SET_RATING', filePath: sortedFiles[focusedIndex].path, rating });
            if (cullMode && focusedIndex < sortedFiles.length - 1) {
              setFocused(focusedIndex + 1);
            }
          }
          break;
        }
        case 'c':
        case 'C':
          if (!(e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            dispatch({ type: 'TOGGLE_CULL_MODE' });
          }
          break;
        case 'q':
        case 'Q': {
          if (e.metaKey || e.ctrlKey) break;
          e.preventDefault();
          const targets = selectedPaths.length > 0
            ? selectedPaths
            : focusedIndex >= 0 && focusedIndex < sortedFiles.length
              ? [sortedFiles[focusedIndex].path]
              : [];
          if (targets.length > 0) queuePaths(targets);
          break;
        }
        case 'Enter':
          if (focusedIndex >= 0 && focusedIndex < sortedFiles.length && viewMode === 'grid') {
            e.preventDefault();
            dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
          }
          break;
        case 'b':
        case 'B': {
          if (e.shiftKey) {
            e.preventDefault();
            openBestOfSelection();
            break;
          }
          // Select every shot in the focused file's burst. Great for batch
          // picking or rejecting a whole burst with Shift+P / Shift+X.
          if (e.metaKey || e.ctrlKey) break;
          e.preventDefault();
          if (focusedIndex < 0 || focusedIndex >= sortedFiles.length) break;
          const focused = sortedFiles[focusedIndex];
          if (!focused.burstId) break;
          const next = new Set<number>();
          sortedFiles.forEach((f, i) => {
            if (f.burstId === focused.burstId) next.add(i);
          });
          setSelectedIndices(next);
          break;
        }
        case 'g':
        case 'G': {
          // Toggle burst collapse on the focused file's burst.
          if (e.metaKey || e.ctrlKey) break;
          e.preventDefault();
          if (focusedIndex < 0 || focusedIndex >= sortedFiles.length) break;
          const focused = sortedFiles[focusedIndex];
          if (!focused.burstId) break;
          dispatch({ type: 'TOGGLE_BURST_COLLAPSE', burstId: focused.burstId });
          break;
        }
        case 'a':
        case 'A': {
          e.preventDefault();
          // Shift+A: select all photos in the focused file's burst/visual group
          if (e.shiftKey) {
            if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
              const focused = sortedFiles[focusedIndex];
              const next = new Set<number>();
              if (focused.burstId) {
                sortedFiles.forEach((f, i) => { if (f.burstId === focused.burstId) next.add(i); });
              } else if (focused.visualGroupId) {
                sortedFiles.forEach((f, i) => { if (f.visualGroupId === focused.visualGroupId) next.add(i); });
              } else if (focused.faceGroupId) {
                sortedFiles.forEach((f, i) => { if (f.faceGroupId === focused.faceGroupId) next.add(i); });
              } else {
                next.add(focusedIndex);
              }
              setSelectedIndices(next);
            }
            break;
          }
          const targets = selectedPaths.length > 0
            ? selectedPaths
            : focusedIndex >= 0 && focusedIndex < sortedFiles.length
              ? [sortedFiles[focusedIndex].path]
              : [];
          if (targets.length === 0) break;
          if (focusedIndex >= 0 && focusedIndex < sortedFiles.length) {
            dispatch({ type: 'NORMALIZE_SELECTION_TO_FOCUSED', filePaths: targets, anchorPath: sortedFiles[focusedIndex].path });
          }
          break;
        }
        case '[':
        case ']':
          e.preventDefault();
          {
            const targets = selectedPaths.length > 0
              ? selectedPaths
              : focusedIndex >= 0 && focusedIndex < sortedFiles.length ? [sortedFiles[focusedIndex].path] : [];
            dispatch({ type: 'NUDGE_EXPOSURE_ADJUSTMENT', filePaths: targets, delta: e.key === '[' ? -exposureAdjustmentStep : exposureAdjustmentStep });
          }
          break;
        case '\\':
          e.preventDefault();
          {
            const targets = selectedPaths.length > 0
              ? selectedPaths
              : focusedIndex >= 0 && focusedIndex < sortedFiles.length ? [sortedFiles[focusedIndex].path] : [];
            dispatch({ type: 'SET_EXPOSURE_ADJUSTMENT', filePaths: targets, stops: 0 });
          }
          break;
        case 'Escape':
          if (selectedPaths.length > 0) {
            e.preventDefault();
            clearSelection();
          } else if (filter.startsWith('burst:')) {
            e.preventDefault();
            dispatch({ type: 'SET_FILTER', filter: queuedPaths.length > 0 ? 'queue' : 'all' });
            if (!focusedPath) setFocused(0);
          } else if (searchText.trim()) {
            e.preventDefault();
            setSearchText('');
          } else if (filter !== 'all') {
            e.preventDefault();
            dispatch({ type: 'SET_FILTER', filter: 'all' });
            if (!focusedPath) setFocused(0);
          } else if (viewMode === 'single' || viewMode === 'split' || viewMode === 'compare') {
            e.preventDefault();
            dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
          }
          break;
        case '?':
          e.preventDefault();
          setShowShortcuts(true);
          break;
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [focusedIndex, sortedFiles, viewMode, virtualGridColumns, virtualGridEnabled, getColumnsCount, setFocused, pickFile, dispatch, selectedIndices, selectedPaths, cullMode, files, openBestOfSelection, openAdjacentBatch, openAdjacentBurst, queuePaths, showBestOfSelection, showShortcuts, bestScope?.title, bestScope?.canPrevBatch, bestScope?.canNextBatch, selectAllVisible, clearSelection, keybinds, filter, focusedPath, queuedPaths.length, searchText, exposureClipboard, exposureAnchorPath, exposureAdjustmentStep, filesByPath, setSelectedIndices]);

  useEffect(() => {
    const open = () => setShowShortcuts(true);
    window.addEventListener('photo-importer:shortcuts', open);
    return () => window.removeEventListener('photo-importer:shortcuts', open);
  }, []);

  // Ctrl/Cmd+scroll to resize thumbnails
  useEffect(() => {
    const el = flatScrollRef.current ?? gridRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? -16 : 16;
      dispatch({ type: 'SET_THUMBNAIL_SIZE', size: Math.max(80, Math.min(320, thumbnailSize + delta)) });
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [dispatch, thumbnailSize]);

  useEffect(() => {
    setShowBestOfSelection(false);
    setBestScope(null);
    setShowTagSuggestions(false);
    setToolbarPos(null);
    if (viewMode !== 'grid') setShowAdvancedTools(false);
  }, [viewMode]);

  // Clicking a card gives it DOM focus. Once the arrows move on, release it so
  // Enter and Space act on the highlighted photo instead of the clicked one.
  useEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.matches('[data-photo-card]')) return;
    if (active.dataset.photoCard !== focusedPath) active.blur();
  }, [focusedPath]);

  useEffect(() => {
    if (focusedIndex < 0) return;
    if (viewMode === 'grid' && virtualGridEnabled) {
      rowVirtualizer.scrollToIndex(Math.floor(focusedIndex / virtualGridColumns), { align: 'auto' });
    } else if (viewMode === 'grid' && gridRef.current) {
      const card = gridRef.current.children[focusedIndex] as HTMLElement | undefined;
      card?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    } else if (viewMode === 'split') {
      splitVirtualizer.scrollToIndex(focusedIndex, { align: 'auto' });
    }
  }, [focusedIndex, rowVirtualizer, splitVirtualizer, viewMode, virtualGridColumns, virtualGridEnabled]);

  // Record navigation so the review loop yields to preview loading.
  useEffect(() => {
    lastNavAtRef.current = Date.now();
  }, [focusedIndex]);
  useEffect(() => () => {
    if (navRetryTimerRef.current != null) window.clearTimeout(navRetryTimerRef.current);
  }, []);

  // Preload adjacent photos so SingleView navigation feels instant.
  // Fire-and-forget: generatePreview deduplicates in-flight requests.
  // Uses setTimeout to defer requests so they don't block the current render.
  useEffect(() => {
    if (viewMode !== 'single' && viewMode !== 'split') return;
    if (focusedIndex < 0 || sortedFiles.length === 0) return;
    const focusedFile = sortedFiles[focusedIndex];
    const isRawFocused = !!focusedFile && /\.(nef|nrw|cr2|cr3|arw|raf|rw2|orf|dng|pef|srw)$/i.test(focusedFile.name || focusedFile.extension);
    const neighbors = isRawFocused
      ? [focusedIndex + 1]
      : [
          focusedIndex + 1, focusedIndex + 2, focusedIndex + 3,
          focusedIndex - 1,
        ];
    const id = setTimeout(() => {
      const immediate: string[] = [];
      const background: string[] = [];
      for (const i of neighbors) {
        if (i < 0 || i >= sortedFiles.length) continue;
        const candidate = sortedFiles[i];
        const isRawCandidate = /\.(nef|nrw|cr2|cr3|arw|raf|rw2|orf|dng|pef|srw)$/i.test(candidate.name || candidate.extension);
        if (i === focusedIndex + 1) immediate.push(candidate.path);
        else if (!isRawFocused && !isRawCandidate) background.push(candidate.path);
      }
      warmPreviews(immediate, 'normal', isRawFocused ? 1 : 2);
      if (!isRawFocused) warmPreviews(background, 'low', 3);
    }, isRawFocused ? 180 : 50);
    return () => clearTimeout(id);
  }, [focusedIndex, viewMode, sortedFiles]);

  useEffect(() => {
    if (viewMode !== 'grid' || backgroundLoadingPaused || sortedFiles.length === 0) return;
    const start = Math.max(0, focusedIndex >= 0 ? focusedIndex : 0);
    const limit = fastKeeperMode ? 8 : 18;
    const paths = sortedFiles.slice(start, start + limit).map((file) => file.path);
    const id = window.setTimeout(() => warmPreviews(paths, 'low', limit), 120);
    return () => window.clearTimeout(id);
  }, [backgroundLoadingPaused, fastKeeperMode, focusedIndex, sortedFiles, viewMode]);

  useEffect(() => {
    if (phase !== 'ready' || viewMode !== 'grid' || backgroundLoadingPaused || sortedFiles.length === 0) return;
    const start = Math.max(0, focusedIndex >= 0 ? focusedIndex : 0);
    const limit = fastKeeperMode ? 12 : RESTORE_THUMBNAIL_HYDRATE_LIMIT;
    const candidates = sortedFiles
      .slice(start, start + limit * 3)
      .filter((file) => file.type === 'photo' && !file.thumbnail)
      .slice(0, limit);
    if (candidates.length === 0) return;

    let cancelled = false;
    let pending = candidates.length;
    let updateCount = 0;
    const updates: Record<string, string> = {};
    const flush = () => {
      if (cancelled || updateCount === 0) return;
      const batch = { ...updates };
      for (const key of Object.keys(updates)) delete updates[key];
      updateCount = 0;
      dispatch({ type: 'SET_THUMBNAILS', thumbnails: batch });
    };

    const id = window.setTimeout(() => {
      for (const file of candidates) {
        void getCachedPreview(file.path, 'thumb', 'low')
          .then((preview) => {
            if (cancelled || !preview) return;
            updates[file.path] = preview;
            updateCount++;
            if (updateCount >= 6) flush();
          })
          .catch(() => undefined)
          .finally(() => {
            pending--;
            if (pending === 0) flush();
          });
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [backgroundLoadingPaused, dispatch, fastKeeperMode, focusedIndex, phase, sortedFiles, viewMode]);

  // Expose-normalize button state (computed before early returns so the
  // handleNormalizeToggle useCallback is always called unconditionally).
  const focusedFile = focusedIndex >= 0 && focusedIndex < sortedFiles.length ? sortedFiles[focusedIndex] : null;
  const focusedSourceFolder = focusedFile ? getSourceFolderLabel(selectedSource, focusedFile.path) : null;
  const selectedFiles = useMemo(() => (
    selectedPaths
      .map((path) => filesByPath.get(path))
      .filter((file): file is NonNullable<typeof file> => !!file)
  ), [filesByPath, selectedPaths]);
  const hasBatchSelection = selectedPaths.length > 0;
  const anchorFile = exposureAnchorPath ? filesByPath.get(exposureAnchorPath) ?? null : null;
  const anchorHasEV = typeof anchorFile?.exposureValue === 'number';
  const canNormalize = anchorHasEV && saveFormat !== 'original';
  const getThumbnailExposureStops = useCallback((file: typeof files[number]): number => {
    if (!file.normalizeToAnchor || !anchorHasEV) return 0;
    return getNormalizedExposureStops(
      file.exposureValue,
      anchorFile?.exposureValue,
      exposureMaxStops,
    );
  }, [anchorFile?.exposureValue, anchorHasEV, exposureMaxStops]);
  const getThumbnailWhiteBalance = useCallback((file: typeof files[number]) => {
    if (saveFormat === 'original') return undefined;
    if (file.whiteBalanceAdjustment) return file.whiteBalanceAdjustment;
    const temperature = whiteBalanceTemperature ?? 0;
    const tint = whiteBalanceTint ?? 0;
    return Math.abs(temperature) >= 0.5 || Math.abs(tint) >= 0.5
      ? { temperature, tint }
      : undefined;
  }, [saveFormat, whiteBalanceTemperature, whiteBalanceTint]);
  const normalizeTargetPaths = hasBatchSelection
    ? selectedPaths
    : focusedFile ? [focusedFile.path] : [];
  const compareFiles = (hasBatchSelection
    ? selectedFiles
    : focusedFile ? [focusedFile] : []
  ).slice(0, 4);
  const compareDisplayFiles = compareFiles.length >= 2
    ? compareFiles
    : sortedFiles.slice(Math.max(0, focusedIndex), Math.max(0, focusedIndex) + 2);
  const comparePreviewStopsByPath = useMemo(() => (
    Object.fromEntries(
      compareDisplayFiles.map((file) => [
        file.path,
        clampStops((file.exposureAdjustmentStops ?? 0) + getThumbnailExposureStops(file), exposureMaxStops),
      ]),
    )
  ), [compareDisplayFiles, exposureMaxStops, getThumbnailExposureStops]);
  const comparePreviewWhiteBalanceByPath = useMemo(() => (
    Object.fromEntries(
      compareDisplayFiles.map((file) => [file.path, getThumbnailWhiteBalance(file)]),
    )
  ), [compareDisplayFiles, getThumbnailWhiteBalance]);
  const handleCompareWinner = useCallback((winner: MediaFile) => {
    const keep = comparisonKeepPaths(compareDisplayFiles, winner.path);
    openDecisionPreview({
      id: `compare-winner:${Date.now()}`,
      title: 'Preview comparison winner',
      summary: `Review the pick/reject result for all ${compareDisplayFiles.length} compared photos before applying it.`,
      items: compareDisplayFiles.map((file): BulkAiDecisionItem => ({
        path: file.path,
        outcome: keep.has(file.path) ? 'keep' : 'reject',
        score: file.reviewScore,
        confidence: file.path === winner.path ? 'manual' : typeof file.reviewScore === 'number' ? 'medium' : 'low',
        groupLabel: 'comparison',
        reasons: decisionReasons(file, file.path === winner.path
          ? 'chosen comparison winner'
          : keep.has(file.path)
            ? 'protected, rated, manually picked or paired RAW/JPEG'
            : 'other compared candidate'),
      })),
      unchangedCount: Math.max(0, files.length - compareDisplayFiles.length),
      warnings: ['Every pick and reject is listed. The selected winner is queued only after these decisions are applied.'],
      applyLabel: 'Apply comparison decisions',
      onApply: (selected) => {
        dispatch({
          type: 'APPLY_AUTO_CULL_PROPOSAL',
          keep: selected.filter((item) => item.outcome === 'keep').map((item) => item.path),
          reject: selected.filter((item) => item.outcome === 'reject').map((item) => item.path),
        });
        if (selected.some((item) => item.path === winner.path && item.outcome === 'keep')) {
          dispatch({ type: 'QUEUE_ADD_PATHS', paths: [winner.path], preserveFilter: true });
        }
      },
    });
  }, [compareDisplayFiles, decisionReasons, dispatch, files.length, openDecisionPreview]);
  const handleCompareReject = useCallback((file: MediaFile) => {
    dispatch({ type: 'SET_PICK', filePath: file.path, pick: 'rejected' });
  }, [dispatch]);
  const handleCompareQueue = useCallback((file: MediaFile) => {
    queuePaths([file.path]);
  }, [queuePaths]);
  const handleCompareFocus = useCallback((file: MediaFile) => {
    const index = sortedFiles.findIndex((entry) => entry.path === file.path);
    if (index >= 0) {
      setFocused(index);
      dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
    }
  }, [dispatch, setFocused, sortedFiles]);
  const bestPanelFiles = useMemo(() => {
    if (!bestScope) return selectedFiles;
    const byPath = new Map(files.map((f) => [f.path, f]));
    return bestScope.paths.map((p) => byPath.get(p)).filter((f): f is NonNullable<typeof f> => !!f);
  }, [bestScope, files, selectedFiles]);
  const bestOfSelection = bestPanelFiles.length > 0
    ? bestOfAutomaticDecision(bestPanelFiles, eventMode)
    : null;
  const rejectBestPanelRest = useCallback((best: MediaFile, advanceAfterApply = false) => {
    const keep = comparisonKeepPaths(bestPanelFiles, best.path);
    const decisionFiles = bestPanelFiles.filter((file) =>
      keep.has(file.path) || isAutoCullBulkDecisionEligible(file, eventMode),
    );
    const safetyExcludedCount = bestPanelFiles.length - decisionFiles.length;
    openDecisionPreview({
      id: `best-of:${Date.now()}`,
      title: `Preview ${bestScope?.title ?? 'Best Of'} decisions`,
      summary: `${decisionFiles.length} proposed pick/reject decision${decisionFiles.length === 1 ? '' : 's'} are listed. ${safetyExcludedCount} pending or unsafe photo${safetyExcludedCount === 1 ? ' stays' : 's stay'} unchanged.`,
      items: decisionFiles.map((file): BulkAiDecisionItem => ({
        path: file.path,
        outcome: keep.has(file.path) ? 'keep' : 'reject',
        score: file.reviewScore,
        confidence: typeof file.reviewScore === 'number' ? 'medium' : 'low',
        groupLabel: bestScope?.subtitle ?? bestScope?.title,
        reasons: decisionReasons(file, file.path === best.path
          ? 'top-ranked candidate in this comparison'
          : keep.has(file.path)
            ? 'protected, rated, manually picked or paired RAW/JPEG'
            : 'lower-ranked comparable frame'),
      })),
      unchangedCount: Math.max(0, files.length - decisionFiles.length),
      warnings: [
        'Protected, rated and manually picked alternatives remain keepers. The source is never deleted.',
        `${safetyExcludedCount} photo${safetyExcludedCount === 1 ? ' was' : 's were'} excluded from automatic rejection because analysis is pending, unavailable, or unsafe for a sports decision.`,
      ],
      applyLabel: 'Apply Best Of decisions',
      onApply: (selected) => {
        dispatch({
          type: 'APPLY_AUTO_CULL_PROPOSAL',
          keep: selected.filter((item) => item.outcome === 'keep').map((item) => item.path),
          reject: selected.filter((item) => item.outcome === 'reject').map((item) => item.path),
        });
        if (advanceAfterApply && bestScope?.canNextBatch) openAdjacentBatch(1);
      },
    });
  }, [bestPanelFiles, bestScope, decisionReasons, dispatch, eventMode, files.length, openAdjacentBatch, openDecisionPreview]);
  const forceVisibleThumbnails = useCallback((index: number, filePath: string) => {
    if (selectedIndices.has(index) || queuedSet.has(filePath) || index === focusedIndex) return true;
    if (sortedFiles.length <= 72) return true;
    if (viewMode === 'split') return focusedIndex < 0 ? index < 56 : Math.abs(index - focusedIndex) <= 28;
    if (viewMode === 'single' || viewMode === 'compare') return focusedIndex < 0 ? index < 24 : Math.abs(index - focusedIndex) <= 12;
    if (filter !== 'all' || searchText.trim()) return index < 96;
    return index < 40 || (focusedIndex >= 0 && Math.abs(index - focusedIndex) <= 24);
  }, [filter, focusedIndex, queuedSet, searchText, selectedIndices, sortedFiles.length, viewMode]);

  // Map path → index in sortedFiles so the folder-group render doesn't
  // have to call indexOf() for every card.
  const pathToSortedIndex = useMemo(
    () => groupByFolder ? getCataloguePathIndex(sortedFiles) : new Map<string, number>(),
    [groupByFolder, sortedFiles],
  );

  // Folder groups preserve the grid's selected order. Previously this view
  // silently re-sorted each folder by rating/date, so Capture time and Name
  // sorting appeared broken as soon as folder grouping was enabled.
  const folderGroups = useMemo(() => {
    if (!groupByFolder || !selectedSource) return null;
    const groups = new Map<string, typeof sortedFiles>();
    for (const file of sortedFiles) {
      const folder = getSourceFolderLabel(selectedSource, file.path);
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder)!.push(file);
    }
    // Sort folder names alphabetically
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [groupByFolder, selectedSource, sortedFiles]);

  useEffect(() => {
    setCollapsedFolders(new Set());
  }, [selectedSource, groupByFolder]);

  const reviewStats = useMemo(() => {
    let total = 0;
    let analyzed = 0;
    let faces = 0;
    let faceBoxes = 0;
    let faceScanned = 0;
    let embeddings = 0;
    let groupPhotos = 0;
    let groupPhotosStrong = 0;
    let lowConfidenceFaces = 0;
    let nativeFaces = 0;
    let blur = 0;
    let highBlur = 0;
    let picked = 0;
    let rejected = 0;
    let pending = 0;
    let strongCandidates = 0;
    let duplicates = 0;
    const faceGroupIds = new Set<string>();

    for (const file of settledFiles) {
      if (file.type !== 'photo') continue;
      total++;
      const hasEmbeddings = hasFaceMatchData(file);
      if (
        typeof file.sharpnessScore === 'number' ||
        typeof file.subjectSharpnessScore === 'number' ||
        typeof file.reviewScore === 'number' ||
        file.faceBoxes !== undefined ||
        hasEmbeddings
      ) {
        analyzed++;
      }
      const fileFaceCount = file.faceBoxes?.length ?? file.faceCount ?? 0;
      if (fileFaceCount > 0) {
        faces++;
        faceBoxes += fileFaceCount;
        if (file.faceGroupId) faceGroupIds.add(file.faceGroupId);
        if (faceSignalConfidence(file) < 0.55) lowConfidenceFaces++;
        if (file.faceDetection === 'native') nativeFaces++;
      }
      if (file.faceBoxes !== undefined) faceScanned++;
      if (hasEmbeddings) embeddings++;
      if (isGroupPhotoCandidate(file)) {
        groupPhotos++;
        if (groupPhotoReviewScore(file) >= 72) groupPhotosStrong++;
      }
      if (file.blurRisk === 'high' || file.blurRisk === 'medium') blur++;
      if (file.blurRisk === 'high') highBlur++;
      if (file.pick === 'selected') picked++;
      else if (file.pick === 'rejected') rejected++;
      else pending++;
      if (
        (file.reviewScore ?? 0) >= 70 &&
        file.blurRisk !== 'high' &&
        file.pick !== 'rejected' &&
        !file.duplicate
      ) {
        strongCandidates++;
      }
      if (file.duplicate) duplicates++;
    }
    const faceGroups = displayFaceIdentityGroups.length || faceGroupIds.size;
    return {
      total,
      analyzed,
      faces,
      faceBoxes,
      faceGroups,
      faceScanned,
      embeddings,
      groupPhotos,
      groupPhotosStrong,
      lowConfidenceFaces,
      nativeFaces,
      blur,
      highBlur,
      picked,
      rejected,
      pending,
      queued: queuedPaths.length,
      strongCandidates,
      duplicates,
    };
  }, [displayFaceIdentityGroups.length, settledFiles, queuedPaths.length]);
  const faceScanEtaActive =
    reviewStats.total > 0 &&
    reviewStats.faceScanned < reviewStats.total &&
    !reviewWaitingForThumbnails &&
    !reviewPaused &&
    !fastKeeperMode &&
    reviewFaceAnalysis;
  const aiOverview = useMemo(() => {
    const tracker = faceScanEtaRef.current;
    const faceScanEta = (() => {
      if (!faceScanEtaActive || !tracker) return null;
      const processed = Math.max(0, reviewStats.faceScanned - tracker.startedScanned);
      const elapsedSeconds = Math.max(0, (Date.now() - tracker.startedAt) / 1000);
      const remaining = Math.max(0, reviewStats.total - reviewStats.faceScanned);
      if (remaining <= 0) return null;
      if (processed < 2 || elapsedSeconds < 3) {
        return {
          label: 'estimating',
          detail: `ETA estimating · ${remaining} left`,
          ratePerMinute: undefined,
        };
      }
      const rate = processed / elapsedSeconds;
      const remainingSeconds = remaining / Math.max(rate, 0.001);
      return {
        label: formatEtaDuration(remainingSeconds),
        detail: `ETA ${formatEtaDuration(remainingSeconds)} · ${remaining} left · ${formatFaceScanRate(rate)}`,
        ratePerMinute: rate * 60,
      };
    })();
    const ready = reviewStats.total > 0 && reviewStats.analyzed >= reviewStats.total;
    const status = reviewWaitingForThumbnails
      ? `Waiting for thumbnails ${readyThumbnailCount}/${reviewStats.total}`
      : reviewPaused
        ? `Paused at ${reviewStats.analyzed}/${reviewStats.total}`
        : ready
          ? `Ready ${reviewStats.analyzed}/${reviewStats.total}`
          : `Analyzing ${reviewStats.analyzed}/${reviewStats.total}${faceScanEta ? ` · face ETA ${faceScanEta.label}` : ''}`;
    const disabledStages = [
      !reviewFaceAnalysis ? 'face scan off' : null,
      reviewFaceAnalysis && !reviewFaceMatching ? 'face matching off' : null,
      reviewFaceAnalysis && !reviewPersonDetection ? 'person scan off' : null,
      !reviewVisualDuplicates ? 'similar photos off' : null,
    ].filter((item): item is string => !!item);
    const mode = fastKeeperMode
      ? 'Fast Keeper mode'
      : disabledStages.length > 0
        ? `${faceProviderSummary} · ${disabledStages.join(' · ')}`
        : faceProviderSummary;
    const items = [
      `${reviewStats.faces} face photo${reviewStats.faces === 1 ? '' : 's'}`,
      `${reviewStats.faceBoxes} box${reviewStats.faceBoxes === 1 ? '' : 'es'}`,
      `${reviewStats.faceGroups} face group${reviewStats.faceGroups === 1 ? '' : 's'}`,
      `${reviewStats.groupPhotos} group photo${reviewStats.groupPhotos === 1 ? '' : 's'}`,
      `${reviewStats.faceScanned} face-scanned`,
      `${reviewStats.embeddings} match-ready`,
      `${reviewStats.nativeFaces} model-scanned`,
      `${reviewStats.strongCandidates} strong candidate${reviewStats.strongCandidates === 1 ? '' : 's'}`,
      `${reviewStats.queued} queued`,
    ];
    const attention = [
      reviewStats.lowConfidenceFaces > 0 ? `${reviewStats.lowConfidenceFaces} face check${reviewStats.lowConfidenceFaces === 1 ? '' : 's'}` : null,
      reviewStats.blur > 0 ? `${reviewStats.blur} blur risk${reviewStats.highBlur > 0 ? ` (${reviewStats.highBlur} high)` : ''}` : null,
      reviewStats.duplicates > 0 ? `${reviewStats.duplicates} duplicate${reviewStats.duplicates === 1 ? '' : 's'}` : null,
    ].filter((item): item is string => !!item);
    return { status, mode, items, attention, ready, faceScanEta };
  }, [
    faceScanEtaTick,
    faceScanEtaActive,
    faceProviderSummary,
    fastKeeperMode,
    readyThumbnailCount,
    reviewFaceAnalysis,
    reviewFaceMatching,
    reviewPaused,
    reviewPersonDetection,
    reviewStats,
    reviewVisualDuplicates,
    reviewWaitingForThumbnails,
  ]);
  useEffect(() => {
    if (!faceScanEtaActive) {
      faceScanEtaRef.current = null;
      return;
    }
    const current = faceScanEtaRef.current;
    const shouldReset =
      !current ||
      current.source !== selectedSource ||
      current.total !== reviewStats.total ||
      reviewStats.faceScanned < current.startedScanned;
    if (shouldReset) {
      faceScanEtaRef.current = {
        source: selectedSource,
        total: reviewStats.total,
        startedAt: Date.now(),
        startedScanned: reviewStats.faceScanned,
      };
      setFaceScanEtaTick((value) => value + 1);
    }
  }, [faceScanEtaActive, reviewStats.faceScanned, reviewStats.total, selectedSource]);
  useEffect(() => {
    if (!faceScanEtaActive) return undefined;
    const timer = window.setInterval(() => setFaceScanEtaTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [faceScanEtaActive]);
  const applyLowEndSpeed = useCallback((autoTriggered = false) => {
    if (autoTriggered) {
      // Preserve analysis reliability: a slow device now enables the cascaded
      // route instead of silently disabling face/person/duplicate evidence.
      dispatch({ type: 'SET_SUPER_SPEED_MODE', enabled: true });
      dispatch({ type: 'SET_AUTO_SPEED_MODE', enabled: false });
      void window.electronAPI.setSettings({ superSpeedMode: true, autoSpeedMode: false });
      return;
    }
    dispatch({ type: 'SET_PERF_TIER', tier: 'low' });
    void window.electronAPI.setSettings({
      perfTier: 'low',
      fastKeeperMode: true,
      previewConcurrency: 1,
      faceConcurrency: 1,
      rawPreviewQuality: 60,
      reviewFaceAnalysis: false,
      reviewFaceMatching: false,
      reviewPersonDetection: false,
      reviewVisualDuplicates: false,
      autoSpeedMode,
    });
    void window.electronAPI.setFaceAnalysisConcurrency?.(1);
  }, [autoSpeedMode, dispatch]);
  useEffect(() => {
    if (!autoSpeedMode || autoSpeedTriggeredRef.current || !faceScanEtaActive) return;
    const ratePerMinute = aiOverview.faceScanEta?.ratePerMinute;
    if (!ratePerMinute || reviewStats.total < 500 || reviewStats.faceScanned < 60) return;
    if (ratePerMinute >= 90) return;
    autoSpeedTriggeredRef.current = true;
    applyLowEndSpeed(true);
  }, [aiOverview.faceScanEta, applyLowEndSpeed, autoSpeedMode, faceScanEtaActive, reviewStats.faceScanned, reviewStats.total]);
  useEffect(() => {
    if (autoSpeedMode) autoSpeedTriggeredRef.current = false;
  }, [autoSpeedMode, selectedSource]);
  const handleAutoSpeedToggle = useCallback(() => {
    const next = !autoSpeedMode;
    dispatch({ type: 'SET_AUTO_SPEED_MODE', enabled: next });
    void window.electronAPI.setSettings({ autoSpeedMode: next });
  }, [autoSpeedMode, dispatch]);
  const handleSuperSpeedToggle = useCallback(() => {
    const next = !superSpeedMode;
    dispatch({ type: 'SET_SUPER_SPEED_MODE', enabled: next });
    void window.electronAPI.setSettings({ superSpeedMode: next });
  }, [dispatch, superSpeedMode]);
  const sprintRemaining = useMemo(() => {
    if (!reviewSprintMode) return 0;
    let count = 0;
    for (const file of sortedFiles) {
      if (
        file.type === 'photo' &&
        !file.pick &&
        (typeof file.reviewScore !== 'number' || file.blurRisk === 'high' || !!file.visualGroupId || !!file.burstId)
      ) {
        count++;
      }
    }
    return count;
  }, [reviewSprintMode, sortedFiles]);
  const visibleThumbStats = useMemo(() => {
    const total = sortedFiles.length;
    let ready = 0;
    for (const file of sortedFiles) if (file.thumbnail) ready++;
    return { total, ready };
  }, [sortedFiles]);
  const allTargetsNormalized = normalizeTargetPaths.length > 0 &&
    normalizeTargetPaths.every((p) => filesByPath.get(p)?.normalizeToAnchor);
  const duplicateCount = useMemo(
    () => settledFiles.reduce((count, file) => count + (file.visualGroupId ? 1 : 0), 0),
    [settledFiles],
  );
  const catalogMatchCount = useMemo(() => {
    let count = 0;
    for (const file of settledFiles) if (file.duplicateMemory) count++;
    return count;
  }, [settledFiles]);
  const groupedDecisionCount = useMemo(() => {
    let count = 0;
    for (const file of settledFiles) {
      if (
        (file.burstId && file.burstSize && file.burstSize > 1) ||
        (file.visualGroupId && file.visualGroupSize && file.visualGroupSize > 1) ||
        (file.faceGroupId && file.faceGroupSize && file.faceGroupSize > 1)
      ) {
        count++;
      }
    }
    return count;
  }, [settledFiles]);
  const avgManualStops = normalizeTargetPaths.length > 0
    ? normalizeTargetPaths.reduce((sum, p) => sum + (filesByPath.get(p)?.exposureAdjustmentStops ?? 0), 0) / normalizeTargetPaths.length
    : 0;
  const avgEffectiveStops = normalizeTargetPaths.length > 0
    ? normalizeTargetPaths.reduce((sum, p) => {
      const file = filesByPath.get(p);
      return sum + (file
        ? getEffectiveExposureStops(
            file.exposureAdjustmentStops,
            file.exposureValue,
            anchorFile?.exposureValue,
            file.normalizeToAnchor,
            exposureMaxStops,
          )
        : 0);
    }, 0) / normalizeTargetPaths.length
    : 0;

  // Burst collapse/expand state (useMemo must be before early returns to
  // satisfy the Rules of Hooks).
  const burstIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of settledFiles) if (f.burstId && f.burstSize && f.burstSize > 1) ids.add(f.burstId);
    return ids;
  }, [settledFiles]);
  const reviewFlow = useMemo(() => {
    const filterLabel = filter.startsWith('face:')
      ? 'Similar face'
      : filter.startsWith('burst:')
        ? 'Burst'
        : filter === 'face-gallery'
          ? 'Face gallery'
          : filter === 'face-groups'
            ? 'Face groups'
            : filter === 'group-photos'
              ? 'Group photos'
              : filter === 'near-duplicates'
                ? 'Similar photos'
                : filter === 'catalog-duplicates'
                  ? 'Catalog matches'
                  : filter === 'outside-source'
                    ? 'Outside source'
                    : filter === 'queue'
                      ? 'Queue'
                      : filter === 'review-needed'
                        ? 'Second pass'
                        : filter === 'unmarked'
                          ? 'Unmarked'
                          : filter === 'all'
                            ? 'All photos'
                            : filter;
    const nextStep = summarizeReviewFlowNextStep({
      queuedCount: queuedPaths.length,
      queuedImportableCount: queuedImportablePaths.length,
      hasDestination: !!destination,
      pendingCount: reviewStats.pending,
    });
    const health = summarizeReviewFlowHealth({
      blurCount: reviewStats.blur,
      catalogMatchCount,
      groupPhotosCount: reviewStats.groupPhotos,
      faceGroupsCount: reviewStats.faceGroups,
    });
    return { filterLabel, nextStep: nextStep.nextStep, nextStepTitle: nextStep.nextStepTitle, health };
  }, [catalogMatchCount, destination, filter, queuedImportablePaths.length, queuedPaths.length, reviewStats.blur, reviewStats.faceGroups, reviewStats.groupPhotos, reviewStats.pending]);

  const handleNormalizeToggle = useCallback(() => {
    if (normalizeTargetPaths.length === 0) return;
    if (focusedFile && hasBatchSelection) {
      dispatch({ type: 'NORMALIZE_SELECTION_TO_FOCUSED', filePaths: normalizeTargetPaths, anchorPath: focusedFile.path });
    } else {
      dispatch({ type: 'SET_NORMALIZE_TO_ANCHOR', filePaths: normalizeTargetPaths, value: !allTargetsNormalized });
    }
  }, [dispatch, normalizeTargetPaths, allTargetsNormalized, focusedFile, hasBatchSelection]);

  // "Match" picks the median-exposure shot in the selection as the anchor and
  // flags the rest for normalization. Median (not mean) because the goal is
  // the smallest total adjustment — picking either extreme would force every
  // other shot to move farther. Needs 2+ files with EV to be meaningful.
  const handleMatchToMedian = useCallback(() => {
    if (normalizeTargetPaths.length < 2) return;
    dispatch({ type: 'NORMALIZE_SELECTION_TO_MEDIAN', filePaths: normalizeTargetPaths });
  }, [dispatch, normalizeTargetPaths]);

  const clearExposureAdjustments = useCallback(() => {
    if (normalizeTargetPaths.length === 0) return;
    dispatch({ type: 'SET_NORMALIZE_TO_ANCHOR', filePaths: normalizeTargetPaths, value: false });
    dispatch({ type: 'SET_EXPOSURE_ADJUSTMENT', filePaths: normalizeTargetPaths, stops: 0 });
  }, [dispatch, normalizeTargetPaths]);

  const copyExposureAdjustment = useCallback(() => {
    const source = focusedFile ?? selectedFiles[0];
    if (!source) return;
    setExposureClipboard({
      manualStops: source.exposureAdjustmentStops ?? 0,
      normalizeToAnchor: !!source.normalizeToAnchor,
      anchorPath: exposureAnchorPath,
      whiteBalanceAdjustment: source.whiteBalanceAdjustment,
    });
  }, [exposureAnchorPath, focusedFile, selectedFiles]);

  const pasteExposureAdjustment = useCallback(() => {
    if (exposureClipboard === null || normalizeTargetPaths.length === 0) return;
    if (
      exposureClipboard.normalizeToAnchor &&
      exposureClipboard.anchorPath &&
      files.some((file) => file.path === exposureClipboard.anchorPath)
    ) {
      dispatch({ type: 'SET_EXPOSURE_ANCHOR', path: exposureClipboard.anchorPath });
      dispatch({ type: 'SET_NORMALIZE_TO_ANCHOR', filePaths: normalizeTargetPaths, value: true });
    } else {
      dispatch({ type: 'SET_NORMALIZE_TO_ANCHOR', filePaths: normalizeTargetPaths, value: false });
    }
    dispatch({
      type: 'SET_EXPOSURE_ADJUSTMENT',
      filePaths: normalizeTargetPaths,
      stops: exposureClipboard.manualStops,
    });
    dispatch({
      type: 'SET_WHITE_BALANCE_ADJUSTMENT',
      filePaths: normalizeTargetPaths,
      temperature: exposureClipboard.whiteBalanceAdjustment?.temperature ?? 0,
      tint: exposureClipboard.whiteBalanceAdjustment?.tint ?? 0,
    });
  }, [dispatch, exposureClipboard, files, normalizeTargetPaths]);

  const openCustomExposureEditor = useCallback(() => {
    if (saveFormat === 'original' || normalizeTargetPaths.length === 0) return;
    const defaultValue = normalizeExposureStops(avgManualStops, 0.01).toFixed(2);
    const subjectLabel = normalizeTargetPaths.length === 1
      ? (focusedFile?.name ?? 'this photo')
      : `${normalizeTargetPaths.length} selected photos`;
    const input = window.prompt(`Set custom exposure adjustment (EV) for ${subjectLabel}`, defaultValue);
    if (input === null) return;
    const cleaned = input.trim().replace(/\s*ev$/i, '');
    if (!cleaned) {
      dispatch({ type: 'SET_EXPOSURE_ADJUSTMENT', filePaths: normalizeTargetPaths, stops: 0 });
      return;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) {
      window.alert('Enter a valid EV number, for example 0, 0.33, or -0.67.');
      return;
    }
    dispatch({ type: 'SET_EXPOSURE_ADJUSTMENT', filePaths: normalizeTargetPaths, stops: parsed });
  }, [avgManualStops, dispatch, focusedFile?.name, normalizeTargetPaths, saveFormat]);

  const handleExposureValueTap = useCallback(() => {
    if (saveFormat === 'original') return;
    const now = Date.now();
    if (now - lastExposureTapRef.current <= 360) {
      lastExposureTapRef.current = 0;
      openCustomExposureEditor();
      return;
    }
    lastExposureTapRef.current = now;
  }, [openCustomExposureEditor, saveFormat]);

  const handleToolbarDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const el = toolbarRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const elRect = el.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    toolbarDragState.current = {
      startMouseX: e.clientX,
      startMouseY: e.clientY,
      startLeft: elRect.left - parentRect.left,
      startTop: elRect.top - parentRect.top,
    };
    const onMove = (ev: MouseEvent) => {
      const s = toolbarDragState.current;
      if (!s) return;
      setToolbarPos({
        x: s.startLeft + (ev.clientX - s.startMouseX),
        y: s.startTop + (ev.clientY - s.startMouseY),
      });
    };
    const onUp = () => {
      toolbarDragState.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const saveSelectionSet = useCallback(() => {
    const paths = normalizeTargetPaths;
    if (paths.length === 0) return;
    const name = window.prompt('Selection set name');
    if (!name?.trim()) return;
    const next = [
      ...selectionSets.filter((s) => s.name !== name.trim()),
      { name: name.trim(), paths, createdAt: new Date().toISOString() },
    ];
    dispatch({ type: 'SET_SELECTION_SETS', sets: next });
    void window.electronAPI.setSettings({ selectionSets: next });
  }, [dispatch, normalizeTargetPaths, selectionSets]);

  const applySelectionSet = useCallback((name: string) => {
    const set = selectionSets.find((s) => s.name === name);
    if (!set) return;
    dispatch({ type: 'SELECTION_SET_APPLY', name });
    const firstVisibleIndex = sortedFiles.findIndex((file) => set.paths.includes(file.path));
    if (firstVisibleIndex >= 0) setFocused(firstVisibleIndex);
  }, [dispatch, selectionSets, setFocused, sortedFiles]);

  const deleteSelectionSet = useCallback((name: string) => {
    const next = selectionSets.filter((s) => s.name !== name);
    dispatch({ type: 'SET_SELECTION_SETS', sets: next });
    void window.electronAPI.setSettings({ selectionSets: next });
  }, [dispatch, selectionSets]);

  // Batch EV stats — spread across the current selection, used to decide
  // whether normalization would actually help. Under ~1/3 stop is already
  // within one-bin quantization for most renderers so we color-code the
  // chip to hint at "this batch is fine" vs "this batch will benefit".
  const batchEVStats = useMemo(() => {
    if (normalizeTargetPaths.length < 2) return null;
    const targetSet = new Set(normalizeTargetPaths);
    const evs: number[] = [];
    for (const f of files) {
      if (targetSet.has(f.path) && typeof f.exposureValue === 'number') {
        evs.push(f.exposureValue);
      }
    }
    if (evs.length < 2) return null;
    let min = evs[0];
    let max = evs[0];
    for (const v of evs) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { count: evs.length, min, max, range: max - min };
  }, [files, normalizeTargetPaths]);

  const shortcutsOverlay = showShortcuts
    ? <ShortcutsOverlay onClose={() => setShowShortcuts(false)} />
    : null;

  if (viewMode === 'settings') {
    return (
      <div className="h-full flex flex-col relative">
        {shortcutsOverlay}
        <SettingsPage
          inline
          onClose={() => dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' })}
        />
      </div>
    );
  }

  if (!selectedSource) {
    return (
      <div className="h-full relative">
        {shortcutsOverlay}
        <EmptyState />
      </div>
    );
  }

  if (phase === 'scanning' && files.length === 0) {
    return (
      <div className="h-full relative">
        {shortcutsOverlay}
        <div className="h-full flex flex-col items-center justify-center gap-3">
          <div className={`w-8 h-8 border-2 border-text-muted border-t-text rounded-full ${scanPaused ? '' : 'animate-spin'}`} />
          <p className="text-sm text-text-secondary">{scanPaused ? 'Scan paused' : 'Scanning files...'}</p>
          <p className="text-[11px] text-text-muted">Use the Source panel or command palette to pause or resume.</p>
        </div>
      </div>
    );
  }

  if (files.length === 0 && phase !== 'scanning') {
    return (
      <div className="h-full relative">
        {shortcutsOverlay}
        <div className="h-full flex flex-col items-center justify-center gap-2">
          {scanError ? (
            <p className="text-sm text-red-400">{scanError}</p>
          ) : (
            <>
              <p className="text-sm text-text-secondary">No supported files found</p>
              <p className="text-xs text-text-muted">Supports JPG, HIF, RAW, HEIC, MOV, MP4</p>
            </>
          )}
          <button
            onClick={() => startScan()}
            className="mt-2 px-3 py-1 text-xs bg-surface-raised hover:bg-border rounded text-text-secondary transition-colors"
          >
            Rescan
          </button>
        </div>
      </div>
    );
  }

  const thumbsLoading = phase === 'scanning' && files.length > 0 && thumbCount < files.length;
  const isSingle = (viewMode === 'single' || viewMode === 'split') && focusedFile;
  const allBurstsCollapsed = burstIds.size > 0 && burstIds.size === collapsedBursts.length;

  const floatingToolbar = (focusedFile || hasBatchSelection) ? (
    <div
      ref={toolbarRef}
      className="flex items-center gap-px bg-surface-alt/95 backdrop-blur-sm border border-border rounded-lg shadow-lg z-20"
      style={toolbarPos
        ? { position: 'absolute', left: toolbarPos.x, top: toolbarPos.y }
        : { position: 'absolute', bottom: '0.75rem', left: '50%', transform: 'translateX(-50%)' }
      }
    >
      <div
        className="px-1.5 py-1.5 text-text-faint hover:text-text-secondary cursor-grab active:cursor-grabbing select-none"
        onMouseDown={handleToolbarDragStart}
        title="Drag to move toolbar"
      >
        <svg className="w-2.5 h-3" viewBox="0 0 8 12" fill="currentColor">
          <circle cx="2" cy="2" r="1.1"/><circle cx="6" cy="2" r="1.1"/>
          <circle cx="2" cy="6" r="1.1"/><circle cx="6" cy="6" r="1.1"/>
          <circle cx="2" cy="10" r="1.1"/><circle cx="6" cy="10" r="1.1"/>
        </svg>
      </div>
      <div className="w-px h-4 bg-border" />
      {!hasBatchSelection && (
        <>
          <button
            onClick={() => setFocused(Math.max(focusedIndex - 1, 0))}
            disabled={focusedIndex <= 0}
            className="px-2 py-1.5 text-text-secondary hover:text-text hover:bg-surface-raised transition-colors disabled:opacity-25"
            title="Previous"
          >
            <svg className="w-3 h-3" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" />
            </svg>
          </button>
          <div className="w-px h-4 bg-border" />
        </>
      )}
      {hasBatchSelection && (
        <>
          <span className="px-2.5 py-1.5 text-[11px] text-blue-400 font-medium">{selectedPaths.length}</span>
          <button
            onClick={openSelectedReview}
            className="px-3 py-1.5 text-[11px] text-text-secondary hover:text-blue-300 hover:bg-blue-500/10 transition-colors"
            title="Open the selected photos in individual review. Pick/reject will affect one photo at a time."
          >
            Review
          </button>
          <div className="w-px h-4 bg-border" />
        </>
      )}
      <button
        onClick={() => pickFile('selected', false)}
        className={`px-3 py-1.5 text-[11px] transition-colors ${
          !hasBatchSelection && focusedFile?.pick === 'selected'
            ? 'bg-yellow-400/20 text-yellow-400'
            : 'text-text-secondary hover:text-text hover:bg-surface-raised'
        }`}
        title="Select (P)"
      >
        Select
      </button>
      <div className="w-px h-4 bg-border" />
      <button
        onClick={() => pickFile('rejected', false)}
        className={`px-3 py-1.5 text-[11px] transition-colors ${
          !hasBatchSelection && focusedFile?.pick === 'rejected'
            ? 'bg-red-500/20 text-red-400'
            : 'text-text-secondary hover:text-text hover:bg-surface-raised'
        }`}
        title="Reject (X)"
      >
        Reject
      </button>
      <div className="w-px h-4 bg-border" />
      <button
        onClick={() => pickFile(undefined, false)}
        className={`px-3 py-1.5 text-[11px] transition-colors ${
          !hasBatchSelection && focusedFile?.pick === undefined
            ? 'text-text-muted'
            : 'text-text-secondary hover:text-text hover:bg-surface-raised'
        }`}
        title="Clear (U)"
      >
        Clear
      </button>
      {canNormalize && normalizeTargetPaths.length > 0 && (
        <>
          <div className="w-px h-4 bg-border" />
          <button
            onClick={handleNormalizeToggle}
            className={`px-3 py-1.5 text-[11px] transition-colors ${
              allTargetsNormalized
                ? 'bg-orange-500/20 text-orange-400 hover:bg-orange-500/30'
                : 'text-text-secondary hover:text-orange-400 hover:bg-orange-500/10'
            }`}
            title={allTargetsNormalized
              ? 'Remove exposure normalization from these files'
              : `Normalize exposure to anchor (${anchorFile?.name}) on import`}
          >
            {allTargetsNormalized ? '⊖ Anchor' : '⊕ Anchor'}
          </button>
        </>
      )}
      {!canNormalize && normalizeTargetPaths.length > 0 && anchorHasEV && saveFormat === 'original' && (
        <>
          <div className="w-px h-4 bg-border" />
          <button
            disabled
            className="whitespace-nowrap px-3 py-1.5 text-[11px] text-text-faint opacity-40 cursor-not-allowed"
            title="Exposure normalization requires a non-original save format (JPEG / TIFF / HEIC)"
          >
            ⊕ Anchor
          </button>
        </>
      )}
      {normalizeTargetPaths.length > 0 && saveFormat !== 'original' && (
        <>
          <div className="w-px h-4 bg-border" />
          <button
            onClick={() => dispatch({ type: 'NUDGE_EXPOSURE_ADJUSTMENT', filePaths: normalizeTargetPaths, delta: -exposureAdjustmentStep })}
            className="px-2 py-1.5 text-[11px] text-text-secondary hover:text-sky-300 hover:bg-sky-500/10 transition-colors"
            title={`Darken selection by ${exposureAdjustmentStep.toFixed(2)} EV ([)`}
          >
            -
          </button>
          <button
            type="button"
            onClick={handleExposureValueTap}
            onDoubleClick={openCustomExposureEditor}
            className="rounded px-2 py-1.5 text-[10px] font-mono text-sky-300 transition-colors hover:bg-sky-500/10 hover:text-sky-200"
            title="Average final exposure change for the current target. Double-click or double-tap to type a custom manual EV."
          >
            {avgEffectiveStops >= 0 ? '+' : ''}{avgEffectiveStops.toFixed(2)}
          </button>
          <button
            onClick={() => dispatch({ type: 'NUDGE_EXPOSURE_ADJUSTMENT', filePaths: normalizeTargetPaths, delta: exposureAdjustmentStep })}
            className="px-2 py-1.5 text-[11px] text-text-secondary hover:text-sky-300 hover:bg-sky-500/10 transition-colors"
            title={`Brighten selection by ${exposureAdjustmentStep.toFixed(2)} EV (])`}
          >
            +
          </button>
          <button
            onClick={clearExposureAdjustments}
            className="px-2 py-1.5 text-[11px] text-text-muted hover:text-text hover:bg-surface-raised transition-colors"
            title="Reset exposure recipe for current target (clear manual EV and auto-normalize)"
          >
            0
          </button>
          <button
            onClick={copyExposureAdjustment}
            className="px-2 py-1.5 text-[11px] text-text-muted hover:text-sky-300 hover:bg-sky-500/10 transition-colors"
            title="Copy the focused photo's exposure and per-photo white balance recipe"
          >
            Copy Edit
          </button>
          <button
            onClick={pasteExposureAdjustment}
            disabled={exposureClipboard === null}
            className="px-2 py-1.5 text-[11px] text-text-muted hover:text-sky-300 hover:bg-sky-500/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
            title={exposureClipboard === null
              ? 'Copy an edit recipe first'
              : `Paste ${exposureClipboard.manualStops >= 0 ? '+' : ''}${exposureClipboard.manualStops.toFixed(2)} EV${exposureClipboard.normalizeToAnchor ? ' with auto-normalize' : ''}${exposureClipboard.whiteBalanceAdjustment ? ' and WB' : ''} to current target`}
          >
            Paste
          </button>
        </>
      )}
      {hasBatchSelection && saveFormat !== 'original' && batchEVStats && (
        <>
          <div className="w-px h-4 bg-border" />
          <span
            className={`px-2 py-1.5 text-[10px] font-mono ${
              batchEVStats.range < 0.34
                ? 'text-emerald-400'
                : batchEVStats.range < 1
                  ? 'text-yellow-400'
                  : 'text-red-400'
            }`}
            title={`${batchEVStats.count} files with EV · spread ${batchEVStats.range.toFixed(2)} stops (EV ${batchEVStats.min.toFixed(2)} → ${batchEVStats.max.toFixed(2)})`}
          >
            Δ{batchEVStats.range.toFixed(1)}
          </span>
          {normalizeTargetPaths.length >= 2 && (
            <button
              onClick={handleMatchToMedian}
              className="whitespace-nowrap px-3 py-1.5 text-[11px] text-text-secondary hover:text-orange-400 hover:bg-orange-500/10 transition-colors"
              title={`Auto-normalize this batch by picking the median-exposure shot as the anchor and flagging the rest for normalization (${isMacPlatform ? 'Option' : 'Alt'}+A)`}
            >
              Auto-norm
            </button>
          )}
        </>
      )}
      {hasBatchSelection && batchEVStats && normalizeTargetPaths.length >= 2 && saveFormat === 'original' && (
        <>
          <div className="w-px h-4 bg-border" />
          <button
            disabled
            className="whitespace-nowrap px-3 py-1.5 text-[11px] text-text-faint opacity-40 cursor-not-allowed"
            title="Auto-normalize batch requires a non-original save format (JPEG / TIFF / HEIC)"
          >
            Auto-norm
          </button>
        </>
      )}
      {!hasBatchSelection && (
        <>
          <div className="w-px h-4 bg-border" />
          <button
            onClick={() => setFocused(Math.min(focusedIndex + 1, sortedFiles.length - 1))}
            disabled={focusedIndex >= sortedFiles.length - 1}
            className="px-2 py-1.5 text-text-secondary hover:text-text hover:bg-surface-raised transition-colors disabled:opacity-25"
            title="Next"
          >
            <svg className="w-3 h-3" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
            </svg>
          </button>
        </>
      )}
    </div>
  ) : null;

  const nextActionToolbar = files.length > 0 ? (
    <div className="shrink-0 border-b border-border bg-surface-alt/70 px-3 py-1.5">
      <div className="flex items-center gap-2 overflow-x-auto">
        <ToolbarGroup>
          <ActionButton
            icon={ListChecks}
            onClick={() => {
              const target = getReviewStartTarget(sortedFiles, focusedPath);
              if (!target) return;
              setReviewSprintMode(true);
              dispatch({ type: 'SET_FILTER', filter: target.filter });
              dispatch({ type: 'SET_VIEW_MODE', mode: 'single' });
              setFocused(target.index, target.path);
            }}
            title="Open single-photo review. Uses unmarked files when available, otherwise opens the visible set. Use P to pick, X to reject, arrows to navigate."
          >
            Review
          </ActionButton>
          <ActionButton
            icon={ClipboardCheck}
            tone="warning"
            onClick={enterQueueKeepersMode}
            disabled={queueActionsDisabled}
            title={queueActionsDisabled
              ? 'Wait for the current scan/import to finish before changing the import queue.'
              : `Queue the best keeper from each burst/similar group, plus standalone keepable photos. AI done: ${reviewStats.analyzed}/${reviewStats.total}.`}
          >
            Queue Keepers
          </ActionButton>
          {queuedPaths.length > 0 ? (
            <ActionButton
              icon={Download}
              tone="success"
              onClick={() => {
                if (!toolbarImportDisabled) void startImport({ selectedPathsOverride: queuedImportablePaths });
              }}
              disabled={toolbarImportDisabled}
              title={toolbarImportTitle}
            >
              Import ({queuedImportablePaths.length})
            </ActionButton>
          ) : (
            showAdvancedTools && (
              <ActionButton
                icon={ClipboardCheck}
                tone="success"
                onClick={() => queuePaths(visibleImportablePaths)}
                disabled={queueActionsDisabled || visibleImportablePaths.length === 0}
                title={queueActionsDisabled
                  ? 'Wait for the current scan/import to finish before changing the import queue.'
                  : visibleImportablePaths.length === 0
                    ? 'No visible files are importable with the current duplicate/reject settings.'
                  : `Queue every importable visible file. Thumbnails ready: ${visibleThumbStats.ready}/${visibleThumbStats.total}.`}
              >
                Queue Visible
              </ActionButton>
            )
          )}
          <ActionButton
            icon={Wand2}
            tone="warning"
            onClick={openBestOfSelection}
            title="Compare shots in the focused burst side-by-side and pick the best one. Shortcut: Shift+B."
          >
            Best
          </ActionButton>
          {isPro && reviewStats.groupPhotos > 0 && (
            <ActionButton
              icon={Users}
              tone={filter === 'group-photos' ? 'primary' : 'neutral'}
              onClick={() => {
                dispatch({ type: 'SET_FILTER', filter: 'group-photos' });
                dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
              }}
              title={`Review ${reviewStats.groupPhotos} photo${reviewStats.groupPhotos === 1 ? '' : 's'} with multiple detected faces/people. Strong candidates: ${reviewStats.groupPhotosStrong}.`}
            >
              Groups ({reviewStats.groupPhotos})
            </ActionButton>
          )}
        </ToolbarGroup>

        {isPro && (
        <ToolbarGroup>
          <ActionButton
            icon={MoreHorizontal}
            tone={showAdvancedTools ? 'primary' : 'neutral'}
            onClick={() => setShowAdvancedTools((v) => !v)}
            title={`Show extra tools. Use ${MOD_LABEL}+K for the full command palette.`}
          >
            {showAdvancedTools ? 'Less' : 'More'}
          </ActionButton>
          {queuedPaths.length > 0 && (
            <ActionButton
              icon={Trash2}
              tone="danger"
              onClick={() => {
                if (
                  !queueActionsDisabled &&
                  window.confirm(`Remove all ${queuedPaths.length} files from the import queue?\n\nPick, reject, and star ratings will be kept.`)
                ) {
                  dispatch({ type: 'QUEUE_CLEAR' });
                }
              }}
              disabled={queueActionsDisabled}
              title={queueActionsDisabled
                ? 'Wait for the current scan/import to finish before changing the import queue.'
                : `Remove all ${queuedPaths.length} queued files from the queue. Does not clear pick/reject flags.`}
            >
              Clear Queue
            </ActionButton>
          )}
        </ToolbarGroup>
        )}

        <select
          value={gridSortOrder}
          onChange={(e) => dispatch({ type: 'SET_GRID_SORT_ORDER', order: e.target.value as typeof gridSortOrder })}
          className="shrink-0 rounded border border-border bg-surface-raised px-1.5 py-0.5 text-[10px] text-text-muted focus:outline-none focus:border-blue-500/50 cursor-pointer"
          aria-label="Sort photos"
          title="Sort by capture date/time, AI score, or filename"
        >
          <option value="capture-asc">Capture time · oldest</option>
          <option value="capture-desc">Capture time · newest</option>
          <option value="score-desc">AI score · highest</option>
          <option value="name-asc">Filename · A–Z</option>
        </select>
        {destination && files.length > 0 && (
          <ActionButton
            icon={RefreshCw}
            tone="neutral"
            onClick={() => void refreshDuplicates()}
            disabled={duplicateRefreshPending}
            title={duplicateRefreshPending
              ? 'Refreshing output-folder duplicate status…'
              : 'Recheck the selected output folder for existing files. Catalog history remains informational.'}
          >
            {duplicateRefreshPending ? 'Checking…' : 'Recheck output'}
          </ActionButton>
        )}
        {reviewStats.total > 0 && (
          <span
            className="shrink-0 rounded border border-border bg-surface-raised px-2 py-1 text-[10px] font-mono text-text-muted"
            title="Persistent culling progress for the current scan"
          >
            <span className="text-yellow-300">{reviewStats.picked} kept</span>
            <span className="text-text-faint"> · </span>
            <span className="text-red-300">{reviewStats.rejected} rejected</span>
            <span className="text-text-faint"> · </span>
            <span>{reviewStats.pending} open</span>
          </span>
        )}
        <div className="shrink-0 flex items-center gap-1" title={`Thumbnail size: ${thumbnailSize}px. Use the slider or ${MOD_LABEL}+scroll in the grid.`}>
          <span className="text-[9px] text-text-faint">S</span>
          <input
            type="range"
            min={80}
            max={320}
            step={8}
            value={thumbnailSize}
            onChange={(e) => dispatch({ type: 'SET_THUMBNAIL_SIZE', size: Number(e.target.value) })}
            className="w-16 accent-blue-500 cursor-pointer"
          />
          <span className="text-[9px] text-text-faint">L</span>
        </div>
        <span className="shrink-0 text-[10px] text-text-faint">
          {isPro ? `${MOD_LABEL}+K for all commands` : 'Simple mode'}
        </span>
        {isPro && aiReviewEnabled && totalPhotoCount > 0 && (
          <button
            type="button"
            onClick={handleSuperSpeedToggle}
            className={`shrink-0 rounded border px-2 py-1 text-[10px] transition-colors ${
              superSpeedMode
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-border bg-surface-raised text-text-muted hover:border-emerald-500/35 hover:text-emerald-300'
            }`}
            title={superSpeedMode
              ? 'Cascaded review is active: cheap screening first, deep subject analysis only where it changes a decision.'
              : 'Run full configured AI depth on every frame.'}
          >
            Super Speed {superSpeedMode ? 'On' : 'Off'}
          </button>
        )}
        {isPro && aiReviewEnabled && totalPhotoCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAiReviewStrip((value) => !value)}
            className={`shrink-0 rounded border px-2 py-1 text-[10px] transition-colors ${
              showAiReviewStrip
                ? 'border-blue-500/35 bg-blue-500/15 text-blue-300'
                : 'border-border bg-surface-raised text-text-muted hover:border-blue-500/35 hover:text-blue-300'
            }`}
            title={`${aiOverview.status}${aiOverview.faceScanEta ? `. ${aiOverview.faceScanEta.detail}` : ''}. Click to ${showAiReviewStrip ? 'hide' : 'show'} the detailed AI overview.`}
          >
            AI {reviewStats.analyzed}/{reviewStats.total}{aiOverview.faceScanEta ? ` ETA ${aiOverview.faceScanEta.label}` : ''}
          </button>
        )}
        {isPro && aiReviewEnabled && totalPhotoCount > 0 && (
          <button
            type="button"
            onClick={handleAutoSpeedToggle}
            className={`shrink-0 rounded border px-2 py-1 text-[10px] transition-colors ${
              autoSpeedMode
                ? 'border-yellow-500/40 bg-yellow-500/15 text-yellow-300'
                : 'border-border bg-surface-raised text-text-muted hover:border-yellow-500/35 hover:text-yellow-300'
            }`}
            title={autoSpeedMode
              ? 'Auto speed is watching throughput and will enable cascaded Super Speed if this card is too slow.'
              : 'Watch throughput and enable cascaded Super Speed automatically without turning off review evidence.'}
          >
            Auto speed {autoSpeedMode ? 'On' : 'Off'}
          </button>
        )}

        {showAdvancedTools && (
          <ToolbarGroup className="ml-1">
            <ActionButton
              icon={Gauge}
              tone="warning"
              onClick={() => applyLowEndSpeed(false)}
              title="Switch to low-end speed now: Fast Keeper, one preview worker, one face worker, lower RAW preview quality, and optional AI stages off."
            >
              Low-end now
            </ActionButton>
            <ActionButton
              icon={Eye}
              tone={reviewSprintMode ? 'primary' : 'neutral'}
              onClick={() => {
                const next = !reviewSprintMode;
                setReviewSprintMode(next);
                dispatch({ type: 'SET_FILTER', filter: next ? 'review-needed' : 'all' });
                dispatch({ type: 'SET_VIEW_MODE', mode: next ? 'split' : 'grid' });
                if (next && focusedIndex < 0 && sortedFiles.length > 0) setFocused(0);
              }}
              title="Focus Review opens a faster review lane for photos that still need a decision."
            >
              {reviewSprintMode ? `Focus ${sprintRemaining}` : 'Focus'}
            </ActionButton>
            {aiReviewEnabled && (
              <ActionButton
                icon={Wand2}
                onClick={() => openBestOfBatch(0)}
                title={`Rank eligible visible photos one page at a time, up to ${BEST_OF_BATCH_PAGE_SIZE} per page; actions affect the current page. AI: ${reviewStats.analyzed}/${reviewStats.total}, faces: ${reviewStats.faces}.`}
              >
                Best Page
              </ActionButton>
            )}
            <ActionButton
              icon={ListChecks}
              onClick={() => {
                dispatch({ type: 'GROUP_SCENE_BUCKETS' });
                dispatch({ type: 'SET_FILTER', filter: 'review-needed' });
              }}
              title="Rebuild scene buckets, then show low-confidence and unreviewed decisions."
            >
              Needs Review
            </ActionButton>
            {aiReviewEnabled && (
              <ActionButton
                icon={reviewPaused ? Play : Pause}
                tone={reviewPaused ? 'warning' : 'neutral'}
                onClick={() => {
                  if (reviewWaitingForThumbnails) return;
                  if (reviewPaused) resumeAiReview();
                  else pauseAiReview();
                }}
                title={reviewWaitingForThumbnails
                  ? `AI review starts once the first thumbnails are ready. Ready: ${readyThumbnailCount}/${totalPhotoCount}.`
                  : reviewPaused
                    ? `Resume AI analysis and preview loading. Done ${reviewStats.analyzed}/${reviewStats.total}.`
                    : `Pause AI analysis and preview loading. Done ${reviewStats.analyzed}/${reviewStats.total}.`}
              >
                {reviewWaitingForThumbnails
                  ? `AI waiting ${readyThumbnailCount}/${totalPhotoCount}`
                  : reviewPaused
                    ? `Resume AI ${reviewStats.analyzed}/${reviewStats.total}`
                    : `Pause AI ${reviewStats.analyzed}/${reviewStats.total}`}
              </ActionButton>
            )}
            <ActionButton
              icon={AlertTriangle}
              onClick={() => dispatch({ type: 'SET_FILTER', filter: 'blur-risk' })}
              title={`Filter to photos with medium/high blur risk. ${reviewStats.blur} found.`}
            >
              Blur {reviewStats.blur > 0 ? reviewStats.blur : ''}
            </ActionButton>
            {duplicateCount > 0 && (
              <ActionButton
                icon={Copy}
                onClick={() => {
                  dispatch({ type: 'SET_FILTER', filter: 'near-duplicates' });
                  dispatch({ type: 'SET_VIEW_MODE', mode: 'compare' });
                }}
                title="Compare near-duplicate photos side-by-side to keep one and reject the rest."
              >
                Dupes ({duplicateCount})
              </ActionButton>
            )}
          </ToolbarGroup>
        )}

        {showAdvancedTools && (
          <ToolbarGroup className="ml-1">
            <ActionButton
              icon={ShieldCheck}
              tone="danger"
              onClick={() => openAutoCullProposal()}
              disabled={groupedDecisionCount === 0}
              title="Preview proposed keepers, clear rejects, uncertain photos, and unfinished analysis before applying any pick/reject changes. Source files are never deleted."
            >
              Cull Preview
            </ActionButton>
            {groupedDecisionCount > 0 && (
              <ActionButton
                icon={Sparkles}
                tone="warning"
                onClick={openPickBestGroupsPreview}
                title="Preview every proposed best-frame pick and alternate reject before applying the group decisions."
              >
                Pick Best
              </ActionButton>
            )}
            <ActionButton
              icon={Download}
              tone="success"
              onClick={importVisible}
              disabled={importVisibleDisabled}
              title="Queue the current filtered set and immediately start import when the output panel is ready."
            >
              Import Visible
            </ActionButton>
            <PreviewCacheBadge />
          </ToolbarGroup>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="h-full flex flex-col relative">
      {showShortcuts && <ShortcutsOverlay onClose={() => setShowShortcuts(false)} />}
      {showBestOfSelection && bestPanelFiles.length > 0 && (
        <BestOfSelectionPanel
          files={bestPanelFiles}
          title={bestScope?.title}
          subtitle={bestScope?.subtitle}
          isBurst={bestScope?.title === 'Best of Burst'}
          onPrevBurst={() => openAdjacentBurst(-1)}
          onNextBurst={() => openAdjacentBurst(1)}
          isBatch={bestScope?.title === 'Best of Batch'}
          canPrevBatch={Boolean(bestScope?.canPrevBatch)}
          canNextBatch={Boolean(bestScope?.canNextBatch)}
          onPrevBatch={() => openAdjacentBatch(-1)}
          onNextBatch={() => openAdjacentBatch(1)}
          queuedPaths={queuedPaths}
          onClose={() => {
            setShowBestOfSelection(false);
            setBestScope(null);
          }}
          onPickFile={(file, pick) => dispatch({ type: 'SET_PICK', filePath: file.path, pick })}
          onPickBest={(file) => {
            dispatch({ type: 'SET_PICK', filePath: file.path, pick: 'selected' });
            setFocused(sortedFiles.findIndex((f) => f.path === file.path));
          }}
          onQueueBest={(file) => queuePaths([file.path])}
          onQueueBestAndNext={(file) => {
            if (queuePaths([file.path], { preserveFilter: true }) && bestScope?.canNextBatch) {
              openAdjacentBatch(1);
            }
          }}
          onRejectRest={(best) => rejectBestPanelRest(best, false)}
          onRejectRestAndNext={(best) => {
            rejectBestPanelRest(best, true);
          }}
          rejectRestBestPath={bestOfSelection?.path ?? null}
        />
      )}
      {/* Unified header */}
      <div className="shrink-0 px-2 py-1 flex flex-wrap items-center gap-1 border-b border-border">
        {canGoBack && (
          <button
            type="button"
            onClick={handleBackToMain}
            className="shrink-0 rounded bg-surface-raised px-2 py-0.5 text-[11px] text-text-secondary transition-colors hover:bg-border hover:text-text"
            title="Go back one step: close burst review, clear search/filter, or return to grid."
          >
            Back
          </button>
        )}

        {/* File count / selection label */}
        <div className="flex items-center gap-1.5 min-w-0 shrink-0">
          {hasBatchSelection ? (
            <span className="text-xs text-blue-400 font-medium">{selectedPaths.length} selected</span>
          ) : isSingle ? (
            <>
              <span className="min-w-0 max-w-[min(360px,36vw)]" title={focusedFile.path}>
                <span className="block truncate text-xs font-mono text-text">{focusedFile.name}</span>
                {focusedSourceFolder && (
                  <span className="block truncate text-[10px] font-mono text-text-muted">{focusedSourceFolder}</span>
                )}
              </span>
              <span className="text-[10px] text-text-muted font-mono shrink-0">{focusedIndex + 1}/{sortedFiles.length}</span>
            </>
          ) : (
            <>
              <span className="text-xs text-text-secondary">{files.length} photo{files.length !== 1 ? 's' : ''}</span>
              {thumbsLoading && (
                <div className="flex items-center gap-1">
                  <div className="w-2.5 h-2.5 border border-text-muted border-t-text rounded-full animate-spin" />
                  <span className="text-[9px] text-text-faint">{thumbCount}/{files.length}</span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Pick actions — batch vs single */}
        {sortedFiles.length > 0 && phase !== 'scanning' && (
          <div className="flex items-center gap-px ml-2 shrink-0">
            {focusedFile && (
              <>
                <button
                  onClick={handleMultiToggle}
                  title={multiClickSelect ? 'Plain clicks add more photos to the current selection' : 'Plain clicks keep just one photo selected'}
                  className={`px-2 py-0.5 text-[11px] rounded border transition-colors ${
                    multiClickSelect
                      ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                      : 'border-border/80 text-text-muted hover:text-text hover:bg-surface-raised'
                  }`}
                >Multi {multiClickSelect ? 'On' : 'Off'}</button>
                <button
                  onClick={clearSelection}
                  title="Deselect all (Esc)"
                  className="px-2 py-0.5 text-[11px] text-text-muted hover:text-text hover:bg-surface-raised rounded transition-colors"
                >Clear</button>
                <div className="w-px h-3 bg-border mx-1" />
              </>
            )}
            {hasBatchSelection ? (
              <>
                <button onClick={() => pickFile('selected', false)} title="Pick selected (P)" className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-yellow-400 hover:bg-yellow-400/10 rounded transition-colors">Pick</button>
                <button onClick={() => pickFile('rejected', false)} title="Reject selected (X)" className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-red-400 hover:bg-red-500/10 rounded transition-colors">Reject</button>
                <button onClick={() => pickFile(undefined, false)} title="Clear flags (U)" className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-text hover:bg-surface-raised rounded transition-colors">Unflag</button>
                <button
                  onClick={() => queuePaths(normalizeTargetPaths)}
                  disabled={queueActionsDisabled}
                  title={queueActionsDisabled ? 'Wait for the current scan/import to finish before changing the import queue.' : 'Add selected to import queue'}
                  className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-emerald-400 hover:bg-emerald-500/10 rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-secondary"
                >Queue</button>
                <button onClick={openBestOfSelection} title="If the focused photo is in a burst, rank that whole burst. Otherwise rank the selected candidates. Shortcut: Shift+B." className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-yellow-300 hover:bg-yellow-500/10 rounded transition-colors">Best</button>
                <div className="w-px h-3 bg-border mx-1" />
                <button onClick={selectAllVisible} title={`Select all visible files (${MOD_LABEL}+A)`} className="px-2 py-0.5 text-[11px] text-text-secondary hover:text-blue-300 hover:bg-blue-500/10 rounded transition-colors">Select all</button>
              </>
            ) : null}
          </div>
        )}

        {/* Spacer pushes filters to the right */}
        <div className="flex-1 min-w-0" />

        {/* Search + filter pills + consolidated filter dropdown */}
        {(sortedFiles.length > 0 || filter !== 'all') && (
          <div className="flex items-center gap-0.5 shrink-0">
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search…"
              className="w-24 px-1.5 py-0.5 text-[10px] bg-surface border border-border rounded text-text placeholder-text-muted focus:outline-none focus:border-text-secondary"
              title="Search by filename, camera, lens, date or file type"
            />

            {filter.startsWith('burst:') && (
              <button
                onClick={handleBackToMain}
                className="px-1.5 py-0.5 text-[10px] rounded bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 transition-colors"
                title="Showing every photo in the opened burst. Click to return to Queue."
              >
                Burst Review
              </button>
            )}
            {activeFaceGroup && (
              <button
                onClick={handleBackToMain}
                className="px-1.5 py-0.5 text-[10px] rounded bg-violet-500/10 text-violet-300 hover:bg-violet-500/20 transition-colors"
                title="Showing only photos from this similar-face group. Click to clear the filter."
              >
                Face: {activeFaceGroup.photos} photo{activeFaceGroup.photos === 1 ? '' : 's'} · {activeFaceGroup.faces} face{activeFaceGroup.faces === 1 ? '' : 's'}{activeFaceGroup.people > 0 ? ` · ${activeFaceGroup.people} people` : ''}
              </button>
            )}
            {filter === 'face-gallery' && (
              <button
                onClick={handleBackToMain}
                className="px-1.5 py-0.5 text-[10px] rounded bg-violet-500/10 text-violet-300 hover:bg-violet-500/20 transition-colors"
                title="Showing one tile per similar face/person group. Click to clear the filter."
              >
                Face gallery: {displayFaceIdentityGroups.length} group{displayFaceIdentityGroups.length === 1 ? '' : 's'}
              </button>
            )}
            {filter === 'group-photos' && (
              <button
                onClick={handleBackToMain}
                className="px-1.5 py-0.5 text-[10px] rounded bg-violet-500/10 text-violet-300 hover:bg-violet-500/20 transition-colors"
                title="Showing photos with two or more detected faces/people. Click to clear the filter."
              >
                Group photos: {sortedFiles.length} candidate{sortedFiles.length === 1 ? '' : 's'}
              </button>
            )}

            <select
              value={filter.startsWith('burst:') || filter.startsWith('face:') ? '' : filter}
              onChange={(e) => {
                if (!e.target.value) return;
                const nextFilter = e.target.value as typeof filter;
                if (nextFilter === 'face-groups' || nextFilter === 'face-gallery') dispatch({ type: 'GROUP_FACE_SIMILAR', threshold: 10, embeddingThreshold: faceGroupEmbeddingThreshold });
                if (nextFilter === 'near-duplicates') dispatch({ type: 'GROUP_VISUAL_DUPLICATES', threshold: 8 });
                dispatch({ type: 'SET_FILTER', filter: nextFilter });
              }}
              className="px-1 py-0.5 text-[10px] bg-surface border border-border rounded text-text-muted hover:text-text focus:outline-none focus:border-text cursor-pointer"
              title={filter.startsWith('face:') ? 'Individual faces are selected from Face gallery.' : filter === 'all' ? 'Filter photos' : `Active filter: ${filter}`}
            >
              <option value="" disabled>{filter.startsWith('face:') ? 'Face selected' : filter.startsWith('burst:') ? 'Burst selected' : 'Choose filter'}</option>
              <optgroup label="Review">
                <option value="all">All photos</option>
                <option value="unmarked">Unmarked</option>
                <option value="picked">Picked</option>
                <option value="rejected">Rejected</option>
                <option value="queue">Queue{queuedPaths.length > 0 ? ` (${queuedPaths.length})` : ''}</option>
              </optgroup>
              <optgroup label="Status">
                <option value="protected">Protected</option>
                <option value="unrated">Unrated</option>
                <option value="duplicates">Duplicates</option>
                <option value="outside-source">Outside source</option>
                <option value="best">Best shots</option>
                {isPro && <option value="catalog-duplicates">Catalog matches</option>}
                {isPro && <option value="faces">Faces detected</option>}
                {isPro && <option value="face-groups">Face groups</option>}
                {isPro && <option value="face-gallery">Face gallery</option>}
                {isPro && <option value="group-photos">Group photos</option>}
                {isPro && <option value="blur-risk">Blur risk</option>}
                {isPro && <option value="near-duplicates">Similar photos</option>}
                {isPro && <option value="review-needed">Second pass</option>}
              </optgroup>
              <optgroup label="Type">
                <option value="photos">Photos only</option>
                <option value="videos">Videos only</option>
                <option value="jpeg">JPEG / HIF files</option>
                <option value="raw">RAW files</option>
              </optgroup>
              <optgroup label="Stars">
                <option value="rating-5">★★★★★ only</option>
                <option value="rating-4">★★★★ and up</option>
                <option value="rating-3">★★★ and up</option>
                <option value="rating-2">★★ and up</option>
                <option value="rating-1">★ and up</option>
              </optgroup>
              {isPro && metadataFilters.cameras.length > 1 && (
                <optgroup label="Camera">
                  {metadataFilters.cameras.map((v) => <option key={v} value={`camera:${encodeURIComponent(v)}`}>{v}</option>)}
                </optgroup>
              )}
              {isPro && metadataFilters.lenses.length > 1 && (
                <optgroup label="Lens">
                  {metadataFilters.lenses.map((v) => <option key={v} value={`lens:${encodeURIComponent(v)}`}>{v}</option>)}
                </optgroup>
              )}
              {isPro && metadataFilters.dates.length > 0 && (
                <optgroup label="Date">
                  {metadataFilters.dates.map((v) => <option key={v} value={`date:${encodeURIComponent(v)}`}>{v}</option>)}
                </optgroup>
              )}
              {isPro && metadataFilters.scenes.length > 0 && (
                <optgroup label="Scene">
                  {metadataFilters.scenes.map((v) => <option key={v} value={`scene:${encodeURIComponent(v)}`}>{v}</option>)}
                </optgroup>
              )}
              {isPro && metadataFilters.exts.length > 1 && (
                <optgroup label="File type">
                  {metadataFilters.exts.map((v) => <option key={v} value={`ext:${encodeURIComponent(v)}`}>{v}</option>)}
                </optgroup>
              )}
            </select>

            {/* Clear active filter */}
            {(filter !== 'all' || searchText.trim()) && (
              <button
                onClick={() => { setSearchText(''); dispatch({ type: 'SET_FILTER', filter: 'all' }); }}
                className="px-1 py-0.5 text-[10px] text-text-faint hover:text-text rounded transition-colors"
                title="Clear filter"
              >✕</button>
            )}
          </div>
        )}

        <div className="w-px h-3 bg-border mx-1 shrink-0" />

        {/* View mode toggles */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button onClick={() => dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' })} className={`p-0.5 rounded transition-colors ${viewMode === 'grid' ? 'text-text bg-surface-raised' : 'text-text-muted hover:text-text'}`} title="Grid view">
            <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M4.25 2A2.25 2.25 0 002 4.25v2.5A2.25 2.25 0 004.25 9h2.5A2.25 2.25 0 009 6.75v-2.5A2.25 2.25 0 006.75 2h-2.5zm0 9A2.25 2.25 0 002 13.25v2.5A2.25 2.25 0 004.25 18h2.5A2.25 2.25 0 009 15.75v-2.5A2.25 2.25 0 006.75 11h-2.5zm9-9A2.25 2.25 0 0011 4.25v2.5A2.25 2.25 0 0013.25 9h2.5A2.25 2.25 0 0018 6.75v-2.5A2.25 2.25 0 0015.75 2h-2.5zm0 9A2.25 2.25 0 0011 13.25v2.5A2.25 2.25 0 0013.25 18h2.5A2.25 2.25 0 0018 15.75v-2.5A2.25 2.25 0 0015.75 11h-2.5z" clipRule="evenodd" /></svg>
          </button>
          <button onClick={() => { dispatch({ type: 'SET_VIEW_MODE', mode: 'split' }); if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0); }} className={`p-0.5 rounded transition-colors ${viewMode === 'split' ? 'text-text bg-surface-raised' : 'text-text-muted hover:text-text'}`} title="Split view (filmstrip + detail)">
            <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M2 4.75C2 3.784 2.784 3 3.75 3h4.836c.464 0 .914.184 1.244.513l.17.169V16.318l-.17-.169a1.76 1.76 0 00-1.244-.513H3.75A1.75 1.75 0 012 13.886V4.75zm1.5 0a.25.25 0 01.25-.25h4.836a.25.25 0 01.177.073L9 4.81v10.38l-.237-.237a.25.25 0 00-.177-.073H3.75a.25.25 0 01-.25-.25V4.75z" clipRule="evenodd" /><path fillRule="evenodd" d="M18 4.75c0-.966-.784-1.75-1.75-1.75h-4.836a1.76 1.76 0 00-1.244.513L10 3.682V15.68l.17-.169a1.76 1.76 0 011.244-.513h4.836A1.75 1.75 0 0018 13.25V4.75zm-1.5 0a.25.25 0 00-.25-.25h-4.836a.25.25 0 00-.177.073L11 4.81v10.38l.237-.237a.25.25 0 01.177-.073h4.836a.25.25 0 00.25-.25V4.75z" clipRule="evenodd" /></svg>
          </button>
          <button onClick={() => { dispatch({ type: 'SET_VIEW_MODE', mode: 'single' }); if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0); }} className={`p-0.5 rounded transition-colors ${viewMode === 'single' ? 'text-text bg-surface-raised' : 'text-text-muted hover:text-text'}`} title="Detail view (double-click a photo)">
            <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M1 4.75C1 3.784 1.784 3 2.75 3h14.5c.966 0 1.75.784 1.75 1.75v10.515a1.75 1.75 0 01-1.75 1.75H2.75A1.75 1.75 0 011 15.265V4.75zm1.5 0a.25.25 0 01.25-.25h14.5a.25.25 0 01.25.25v10.515a.25.25 0 01-.25.25H2.75a.25.25 0 01-.25-.25V4.75z" clipRule="evenodd" /></svg>
          </button>
          {isPro && (
            <>
              <button onClick={() => { dispatch({ type: 'SET_VIEW_MODE', mode: 'compare' }); if (focusedIndex < 0 && sortedFiles.length > 0) setFocused(0); }} className={`p-0.5 rounded transition-colors ${viewMode === 'compare' ? 'text-text bg-surface-raised' : 'text-text-muted hover:text-text'}`} title="Compare view (select 2+ photos, shows up to 4 at once)">
                <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path d="M2 4.5A2.5 2.5 0 014.5 2h4A2.5 2.5 0 0111 4.5v11A2.5 2.5 0 018.5 18h-4A2.5 2.5 0 012 15.5v-11zM12 4.5A2.5 2.5 0 0114.5 2h1A2.5 2.5 0 0118 4.5v11a2.5 2.5 0 01-2.5 2.5h-1a2.5 2.5 0 01-2.5-2.5v-11z" /></svg>
              </button>
            </>
          )}
          <button
            onClick={() => {
              setGroupByFolder((v) => !v);
              if (viewMode !== 'grid') dispatch({ type: 'SET_VIEW_MODE', mode: 'grid' });
            }}
            aria-pressed={groupByFolder}
            className={`p-0.5 rounded transition-colors ${groupByFolder ? 'text-text bg-surface-raised' : 'text-text-muted hover:text-text'}`}
            title="Group files by source subfolder. Keeps the selected sort order."
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M2 6a2 2 0 012-2h4l2 2h4a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" clipRule="evenodd" />
            </svg>
          </button>
        </div>

      </div>

      {/* ── Multi-select tag bar ─────────────────────────────────────── */}
      {hasBatchSelection && (
        <div className="shrink-0 px-3 py-1.5 flex items-center gap-2 border-b border-border bg-blue-500/5">
          <span className="text-[10px] text-blue-300 font-medium shrink-0">Tag {selectedPaths.length} photos:</span>
          <div className="relative flex-1">
            <input
              type="text"
              value={tagInput}
              onChange={(e) => {
                setTagInput(e.target.value);
                setShowTagSuggestions(e.target.value.trim().length > 0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && tagInput.trim()) {
                  e.preventDefault();
                  const newTags = tagInput.split(',').map((t) => t.trim()).filter(Boolean);
                  // Merge into session memory
                  setSessionTags((prev) => {
                    const merged = [...prev];
                    newTags.forEach((t) => { if (!merged.includes(t)) merged.push(t); });
                    return merged;
                  });
                  // Append to global metadataKeywords setting
                  const existing = metadataKeywords ?? '';
                  const existingArr = existing ? existing.split(',').map((t: string) => t.trim()).filter(Boolean) : [];
                  const merged = [...new Set([...existingArr, ...newTags])].join(', ');
                  dispatch({ type: 'SET_WORKFLOW_STRING', key: 'metadataKeywords', value: merged });
                  void window.electronAPI.setSettings({ metadataKeywords: merged });
                  setTagInput('');
                  setShowTagSuggestions(false);
                }
                if (e.key === 'Escape') {
                  setTagInput('');
                  setShowTagSuggestions(false);
                }
              }}
              onFocus={() => setShowTagSuggestions(tagInput.trim().length > 0 || sessionTags.length > 0)}
              onBlur={() => setTimeout(() => setShowTagSuggestions(false), 150)}
              placeholder="Add keywords (comma-separated), Enter to apply"
              className="w-full px-2 py-0.5 text-[11px] bg-surface border border-border rounded text-text placeholder-text-muted focus:outline-none focus:border-blue-500/50"
            />
            {showTagSuggestions && sessionTags.length > 0 && (
              <div className="absolute top-full left-0 z-50 mt-0.5 bg-surface border border-border rounded shadow-lg max-h-32 overflow-y-auto min-w-full">
                {sessionTags
                  .filter((t) => tagInput.trim() === '' || t.toLowerCase().includes(tagInput.toLowerCase()))
                  .map((tag) => (
                    <button
                      key={tag}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setTagInput((prev) => {
                          const parts = prev.split(',').map((p) => p.trim()).filter(Boolean);
                          if (!parts.includes(tag)) parts.push(tag);
                          return parts.join(', ');
                        });
                      }}
                      className="w-full text-left px-2 py-1 text-[11px] text-text-secondary hover:bg-surface-raised hover:text-text transition-colors"
                    >
                      {tag}
                    </button>
                  ))}
              </div>
            )}
          </div>
          {sessionTags.length > 0 && (
            <div className="flex flex-wrap gap-1 shrink-0">
              {sessionTags.slice(-5).map((tag) => (
                <button
                  key={tag}
                  onClick={() => {
                    const newTags = [tag];
                    const existing = metadataKeywords ?? '';
                    const existingArr = existing ? existing.split(',').map((t) => t.trim()).filter(Boolean) : [];
                    const merged = [...new Set([...existingArr, ...newTags])].join(', ');
                    dispatch({ type: 'SET_WORKFLOW_STRING', key: 'metadataKeywords', value: merged });
                    void window.electronAPI.setSettings({ metadataKeywords: merged });
                  }}
                  className="px-1.5 py-0.5 text-[10px] bg-blue-500/15 text-blue-300 rounded border border-blue-500/25 hover:bg-blue-500/25 transition-colors"
                  title={`Apply "${tag}" to selected photos`}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {nextActionToolbar}

      {files.length > 0 && (
        <div className="shrink-0 border-b border-border bg-surface/75 px-3 py-1">
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-text-muted">
            <button
              type="button"
              onClick={handleBackToMain}
              disabled={!canGoBack}
              className="rounded border border-border bg-surface-raised px-2 py-0.5 text-text-secondary hover:border-blue-500/35 hover:text-blue-300 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:border-border disabled:hover:text-text-secondary"
              title="Return from the current filtered/review view."
            >
              Back
            </button>
            <span className="text-text-faint">Review</span>
            <span className="text-text-secondary">/</span>
            <span className="rounded bg-surface-raised px-1.5 py-0.5 text-text-secondary">{reviewFlow.filterLabel}</span>
            {searchText.trim() && <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-blue-300">search</span>}
            <span className="text-text-secondary">/</span>
            <span className="text-text-secondary" title={reviewFlow.nextStepTitle}>{reviewFlow.nextStep}</span>
            {reviewFlow.health.targetFilter ? (
              <button
                type="button"
                onClick={() => dispatch({ type: 'SET_FILTER', filter: reviewFlow.health.targetFilter! })}
                className="rounded border border-border bg-surface-raised px-2 py-0.5 text-text-muted hover:border-yellow-500/35 hover:text-yellow-300"
                title={reviewFlow.health.title}
              >
                {reviewFlow.health.label}
              </button>
            ) : (
              <span
                className="rounded border border-border bg-surface-raised px-2 py-0.5 text-text-muted"
                title={reviewFlow.health.title}
              >
                {reviewFlow.health.label}
              </span>
            )}
          </div>
        </div>
      )}

      {aiReviewEnabled && totalPhotoCount > 0 && showAiReviewStrip && (
        <div className="shrink-0 border-b border-border bg-surface-alt/55 px-3 py-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-text-muted">
            <span className="font-semibold uppercase tracking-wide text-text-secondary">AI Overview</span>
            <span className={aiOverview.ready ? 'text-emerald-300' : reviewPaused ? 'text-yellow-300' : 'text-blue-300'}>
              {aiOverview.status}
            </span>
            {aiOverview.faceScanEta && (
              <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-blue-300" title="Estimated time until face analysis finishes for the current scan.">
                {aiOverview.faceScanEta.detail}
              </span>
            )}
            {aiOverview.items.map((item) => (
              <span key={item} className="rounded bg-surface-raised px-1.5 py-0.5 text-text-secondary">
                {item}
              </span>
            ))}
            {aiOverview.attention.map((item) => (
              <span key={item} className="rounded bg-yellow-500/10 px-1.5 py-0.5 text-yellow-300">
                {item}
              </span>
            ))}
            {reviewPaused ? (
              <button
                type="button"
                onClick={resumeAiReview}
                className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300 hover:bg-emerald-500/20 hover:text-emerald-200"
                title="Resume the background AI review loop."
              >
                Resume AI review
              </button>
            ) : (
              <button
                type="button"
                onClick={rerunFaceScan}
                className="rounded border border-blue-500/30 bg-blue-500/10 px-1.5 py-0.5 text-blue-300 hover:bg-blue-500/20 hover:text-blue-200"
                title="Clear current face results and run face scanning again for this gallery."
              >
                Rerun face scan
              </button>
            )}
            {reviewStats.embeddings > 1 && (
              <button
                type="button"
                onClick={() => dispatch({ type: 'GROUP_FACE_SIMILAR', threshold: 10, embeddingThreshold: faceGroupEmbeddingThreshold })}
                className="rounded border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 text-violet-300 hover:bg-violet-500/20 hover:text-violet-200"
                title="Rebuild similar-face groups from match-ready faces."
              >
                {reviewStats.faceGroups > 0 ? 'Regroup faces' : 'Group faces'}
              </button>
            )}
            {reviewStats.groupPhotos > 0 && (
              <button
                type="button"
                onClick={() => dispatch({ type: 'SET_FILTER', filter: 'group-photos' })}
                className="rounded border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 text-violet-300 hover:bg-violet-500/20 hover:text-violet-200"
                title="Show photos with multiple detected faces/people, sorted by group-photo quality."
              >
                Review groups ({reviewStats.groupPhotosStrong}/{reviewStats.groupPhotos} strong)
              </button>
            )}
            {reviewSprintMode && (
              <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-blue-300">
                focus {reviewStats.picked} kept / {reviewStats.rejected} rejected / {reviewStats.pending} open
              </span>
            )}
            <span className="text-text-faint">{aiOverview.mode}</span>
            <button
              type="button"
              onClick={() => setShowAiReviewStrip(false)}
              className="ml-auto rounded px-1 text-[10px] text-text-muted hover:bg-surface-raised hover:text-text"
              title="Hide AI status strip"
            >
              Hide
            </button>
          </div>
        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-h-0">
        {viewMode === 'compare' ? (
          <div className="h-full relative" data-media-surface="">
            <CompareView
              files={compareDisplayFiles.map(liveReviewFile)}
              previewStopsByPath={comparePreviewStopsByPath}
              previewWhiteBalanceByPath={comparePreviewWhiteBalanceByPath}
              selectionCount={compareFiles.length >= 2 ? selectedPaths.length : 0}
              queuedPaths={queuedPaths}
              onPickWinner={handleCompareWinner}
              onRejectFile={handleCompareReject}
              onQueueFile={handleCompareQueue}
              onFocusFile={handleCompareFocus}
            />
            {floatingToolbar}
          </div>
        ) : viewMode === 'single' && focusedFile ? (
          <div className="h-full relative" data-media-surface="">
            <SingleView
              file={liveReviewFile(focusedFile)}
              files={files}
              index={focusedIndex}
              total={sortedFiles.length}
              aiPaused={reviewPaused}
            />
            {floatingToolbar}
          </div>
        ) : viewMode === 'split' ? (
          <div className="h-full flex">
            <div ref={splitScrollRef} className="w-[200px] shrink-0 border-r border-border overflow-y-auto px-2 pt-1 pb-16">
              <div
                ref={splitGridRef}
                className="relative"
                style={{ height: `${splitVirtualizer.getTotalSize()}px` }}
              >
                {splitVirtualizer.getVirtualItems().map((virtualItem) => {
                  const i = virtualItem.index;
                  const baseFile = sortedFiles[i];
                  if (!baseFile) return null;
                  const file = liveReviewFile(baseFile);
                  return (
                    <div
                      key={virtualItem.key}
                      ref={splitVirtualizer.measureElement}
                      data-index={i}
                      className="absolute left-0 top-0 w-full pb-1"
                      style={{ transform: `translateY(${virtualItem.start}px)` }}
                    >
                      <ThumbnailCard
                        index={i}
                        file={file}
                        focused={i === focusedIndex}
                        selected={selectedIndices.has(i)}
                        queued={queuedSet.has(file.path)}
                        forceLoad={forceVisibleThumbnails(i, file.path)}
                        exposurePreviewStops={getThumbnailExposureStops(file)}
                        whiteBalancePreview={getThumbnailWhiteBalance(file)}
                        isBurstBest={false}
                        compact
                        frameNumber={i + 1}
                        burstCollapsed={!!file.burstId && collapsedSet.has(file.burstId)}
                        onBurstToggle={handleBurstToggle}
                        onFaceGroupClick={handleFaceGroupFilter}
                        onClickCard={handleCardClick}
                        onDoubleClickCard={setFocused}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="flex-1 min-w-0 relative" data-media-surface="">
              {focusedFile ? (
                <SingleView
                  file={liveReviewFile(focusedFile)}
                  files={files}
                  index={focusedIndex}
                  total={sortedFiles.length}
                  aiPaused={reviewPaused}
                />
              ) : (
                <div className="h-full flex items-center justify-center">
                  <p className="text-sm text-text-muted">Select a photo to preview</p>
                </div>
              )}
              {floatingToolbar}
            </div>
          </div>
        ) : (
          <div className="h-full relative">
            <div ref={flatScrollRef} className="h-full overflow-y-auto px-4 pt-3 pb-16">
              {filter === 'group-photos' && (
                <div className="sticky top-0 z-20 mb-3 flex flex-wrap items-center gap-2 border-b border-border bg-surface/95 py-2 text-[10px] text-text-muted">
                  <Users size={15} className="text-violet-300" />
                  <span className="font-medium text-text-secondary">Group photo review</span>
                  <span>{sortedFiles.length} multi-person candidate{sortedFiles.length === 1 ? '' : 's'}</span>
                  <span className="rounded bg-violet-500/10 px-1.5 py-0.5 text-violet-300">
                    {reviewStats.groupPhotosStrong} strong
                  </span>
                  <span className="text-text-faint">
                    Sorted by group quality: face confidence, subject sharpness, people count, and blur risk.
                  </span>
                </div>
              )}
              {filter === 'face-gallery' ? (
                <FaceIdentityGallery
                  groups={displayFaceIdentityGroups}
                  filesByPath={filesByPath}
                  sensitivity={faceGroupSensitivity}
                  selectedGroupIds={selectedFaceGroupIds}
                  manualCorrectionCount={manualFaceCorrectionCount}
                  catalogSearch={catalogFaceSearch}
                  faceGroupThreshold={faceGroupEmbeddingThreshold}
                  thresholdOverrides={faceThresholdOverrides}
                  coverOverrides={faceCoverOverrides}
                  tuningCount={faceTuningCount}
                  showSingletonFaces={faceGalleryShowSingles}
                  onSensitivityChange={setFaceGroupSensitivity}
                  onToggleSingletonFaces={() => {
                    setFaceGalleryShowSingles((value) => !value);
                    setSelectedFaceGroupIds(new Set());
                  }}
                  onOpenGroup={(group) => handleFaceGroupFilter(group.id, group.samplePath)}
                  onToggleGroupSelection={toggleFaceGroupSelection}
                  onMergeSelected={mergeSelectedFaceGroups}
                  onSplitSelected={splitSelectedFaceGroups}
                  onNotSameFace={splitSelectedFaceGroups}
                  onResetManualCorrections={resetManualFaceCorrections}
                  onFindInCatalog={findFaceInCatalog}
                  onGroupThresholdChange={changeFaceGroupThreshold}
                  onChooseBestCover={chooseBestFaceCover}
                  onResetFaceTuning={resetFaceTuning}
                  onBuildGroups={() => dispatch({ type: 'GROUP_FACE_SIMILAR', threshold: 10, embeddingThreshold: faceGroupEmbeddingThreshold })}
                />
              ) : folderGroups ? (
                /* Folder view: one section per sub-directory, ranked by star */
                <div className="flex flex-col gap-8">
                  {folderGroups.length > 1 && (
                    <div className="sticky top-0 z-20 -mb-4 flex items-center gap-2 border-b border-border bg-surface/95 py-2">
                      <span className="text-[11px] text-text-secondary">{folderGroups.length} folders</span>
                      <button
                        onClick={() => setCollapsedFolders(new Set(folderGroups.map(([folder]) => folder)))}
                        className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:text-text"
                      >
                        Collapse all
                      </button>
                      <button
                        onClick={() => setCollapsedFolders(new Set())}
                        className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-muted hover:text-text"
                      >
                        Expand all
                      </button>
                    </div>
                  )}
                  {folderGroups.map(([folder, folderFiles]) => {
                    const collapsed = collapsedFolders.has(folder);
                    const ratedFiles = folderFiles.filter((f) => (f.rating ?? 0) > 0);
                    const avgRating = ratedFiles.length > 0
                      ? ratedFiles.reduce((s, f) => s + (f.rating ?? 0), 0) / ratedFiles.length
                      : 0;
                    const maxRating = ratedFiles.length > 0
                      ? Math.max(...ratedFiles.map((f) => f.rating ?? 0))
                      : 0;
                    return (
                      <div key={folder}>
                        <button
                          type="button"
                          onClick={() => {
                            setCollapsedFolders((prev) => {
                              const next = new Set(prev);
                              if (next.has(folder)) next.delete(folder);
                              else next.add(folder);
                              return next;
                            });
                          }}
                          className="flex w-full items-center gap-2 mb-2 pb-1 border-b border-border sticky top-0 bg-surface z-10 pt-1 text-left hover:bg-surface-alt/40"
                          title={collapsed ? 'Expand folder' : 'Collapse folder'}
                        >
                          <svg className={`w-3 h-3 text-text-muted shrink-0 transition-transform ${collapsed ? '-rotate-90' : ''}`} viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                          </svg>
                          <svg className="w-3.5 h-3.5 text-text-muted shrink-0" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M2 6a2 2 0 012-2h4l2 2h4a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" clipRule="evenodd" />
                          </svg>
                          <span className="text-xs font-medium text-text-secondary font-mono truncate" title={folder}>
                            {folder || '(root)'}
                          </span>
                          <span className="text-[10px] text-text-muted shrink-0">
                            {folderFiles.length} file{folderFiles.length !== 1 ? 's' : ''}
                          </span>
                          {ratedFiles.length > 0 && (
                            <span
                              className="text-[10px] text-yellow-400 shrink-0"
                              title={`${ratedFiles.length} rated · avg ${avgRating.toFixed(1)} · best ${maxRating}`}
                            >
                              {'\u2605'.repeat(maxRating)}{'\u2606'.repeat(5 - maxRating)} best · avg {avgRating.toFixed(1)}
                            </span>
                          )}
                        </button>
                        {!collapsed && (
                        <div className="thumbnail-grid grid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${thumbnailSize}px, 1fr))`, gap: '12px' }}>
                          {folderFiles.map((file) => {
                            const i = pathToSortedIndex.get(file.path) ?? -1;
                            const liveFile = liveReviewFile(file);
                            return (
                              <ThumbnailCard
                                key={file.path}
                                index={i}
                                file={liveFile}
                                focused={i === focusedIndex}
                                selected={selectedIndices.has(i)}
                                queued={queuedSet.has(liveFile.path)}
                                forceLoad={forceVisibleThumbnails(i, liveFile.path)}
                                exposurePreviewStops={getThumbnailExposureStops(liveFile)}
                                whiteBalancePreview={getThumbnailWhiteBalance(liveFile)}
                                isBurstBest={false}
                                burstCollapsed={!!liveFile.burstId && collapsedSet.has(liveFile.burstId)}
                                onBurstToggle={handleBurstToggle}
                                onFaceGroupClick={handleFaceGroupFilter}
                                onClickCard={handleCardClick}
                                onDoubleClickCard={handleGridDoubleClick}
                              />
                            );
                          })}
                        </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : virtualGridEnabled ? (
                <div
                  ref={gridRef}
                  className="relative"
                  style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
                >
                  {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                    const startIndex = virtualRow.index * virtualGridColumns;
                    const rowFiles = sortedFiles.slice(startIndex, startIndex + virtualGridColumns);
                    return (
                      <div
                        key={virtualRow.key}
                        ref={rowVirtualizer.measureElement}
                        data-index={virtualRow.index}
                        className="absolute left-0 top-0 grid w-full gap-3 pb-3"
                        style={{
                          transform: `translateY(${virtualRow.start}px)`,
                          gridTemplateColumns: `repeat(${virtualGridColumns}, minmax(0, 1fr))`,
                        }}
                      >
                        {rowFiles.map((file, offset) => {
                          const i = startIndex + offset;
                          const liveFile = liveReviewFile(file);
                          return (
                            <ThumbnailCard
                              key={file.path}
                              index={i}
                              file={liveFile}
                              focused={i === focusedIndex}
                              selected={selectedIndices.has(i)}
                              queued={queuedSet.has(liveFile.path)}
                              forceLoad={forceVisibleThumbnails(i, liveFile.path)}
                              exposurePreviewStops={getThumbnailExposureStops(liveFile)}
                              whiteBalancePreview={getThumbnailWhiteBalance(liveFile)}
                              isBurstBest={false}
                              burstCollapsed={!!liveFile.burstId && collapsedSet.has(liveFile.burstId)}
                              onBurstToggle={handleBurstToggle}
                              onFaceGroupClick={handleFaceGroupFilter}
                              onClickCard={handleCardClick}
                              onDoubleClickCard={handleGridDoubleClick}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ) : (
                /* Normal flat grid */
                <div
                  ref={gridRef}
                  className="thumbnail-grid grid"
                  style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${thumbnailSize}px, 1fr))`, gap: '12px' }}
                >
                  {sortedFiles.map((file, i) => {
                    const liveFile = liveReviewFile(file);
                    return <ThumbnailCard
                      key={file.path}
                      index={i}
                      file={liveFile}
                      focused={i === focusedIndex}
                      selected={selectedIndices.has(i)}
                      queued={queuedSet.has(liveFile.path)}
                      forceLoad={forceVisibleThumbnails(i, liveFile.path)}
                      exposurePreviewStops={getThumbnailExposureStops(liveFile)}
                      whiteBalancePreview={getThumbnailWhiteBalance(liveFile)}
                      isBurstBest={false}
                      burstCollapsed={!!liveFile.burstId && collapsedSet.has(liveFile.burstId)}
                      onBurstToggle={handleBurstToggle}
                      onFaceGroupClick={handleFaceGroupFilter}
                      onClickCard={handleCardClick}
                      onDoubleClickCard={handleGridDoubleClick}
                    />;
                  })}
                </div>
              )}
            </div>
            {floatingToolbar}
          </div>
        )}
      </div>
    </div>
  );
}
