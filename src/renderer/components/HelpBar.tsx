import { useEffect, useMemo, useState } from 'react';
import { useAppDispatch, useAppState, useSettledFiles } from '../context/ImportContext';
import { SESSION_PERSISTENCE_STATUS_EVENT, type SessionPersistenceState } from '../hooks/useSessionPersistence';

const isMac = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
const MOD = isMac ? 'Cmd' : 'Ctrl';

function getContextTip(phase: string, fileCount: number, picked: number, queued: number): string {
  if (phase === 'scanning') return 'Scanning your files. Thumbnails will appear shortly.';
  if (fileCount === 0) return 'Select a source on the left to scan for photos.';
  if (queued > 0) return `${queued} file${queued !== 1 ? 's' : ''} queued. Click Import in the right panel when ready.`;
  if (picked > 0) return `${picked} picked. Add them to the queue or import now.`;
  if (fileCount > 0 && picked === 0) return 'Press Enter for detail view, P to pick, X to reject, and Q to queue keepers.';
  return '';
}

export function HelpBar() {
  const {
    phase, scanPaused, filter, viewMode, selectedPaths, queuedPaths,
    focusedIndex, importRunning, importProgress, ftpSyncStatus,
  } = useAppState();
  const files = useSettledFiles();
  const dispatch = useAppDispatch();
  const [showAiStats, setShowAiStats] = useState(true);
  const [sessionPersistence, setSessionPersistence] = useState<{
    state: SessionPersistenceState;
    attempt: number;
    message?: string;
  }>({ state: 'idle', attempt: 0 });

  useEffect(() => {
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<{
        state: SessionPersistenceState;
        attempt?: number;
        message?: string;
      }>).detail;
      if (detail?.state) setSessionPersistence({ ...detail, attempt: detail.attempt ?? 0 });
    };
    window.addEventListener(SESSION_PERSISTENCE_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(SESSION_PERSISTENCE_STATUS_EVENT, onStatus);
  }, []);

  const stats = useMemo(() => {
    let picked = 0;
    let rejected = 0;
    let analyzed = 0;
    let nativeFaceFiles = 0;
    let estimatedFaceFiles = 0;
    let blurRisk = 0;
    let faceFiles = 0;
    let thumbnailReady = 0;
    let totalPhotos = 0;
    const faceGroupIds = new Set<string>();
    for (const file of files) {
      if (file.pick === 'selected') picked++;
      else if (file.pick === 'rejected') rejected++;
      if (file.thumbnail) thumbnailReady++;
      if (file.type === 'photo') {
        totalPhotos++;
        if (typeof file.reviewScore === 'number' || typeof file.subjectSharpnessScore === 'number') analyzed++;
      }
      if ((file.faceCount ?? 0) > 0) {
        faceFiles++;
        if (file.faceDetection === 'native') nativeFaceFiles++;
        if (file.faceDetection === 'estimated') estimatedFaceFiles++;
      }
      if (file.faceGroupId) faceGroupIds.add(file.faceGroupId);
      if (file.blurRisk === 'high' || file.blurRisk === 'medium') blurRisk++;
    }
    return {
      picked,
      rejected,
      analyzed,
      nativeFaceFiles,
      estimatedFaceFiles,
      blurRisk,
      faceFiles,
      faceGroups: faceGroupIds.size,
      thumbnailReady,
      totalThumbnails: files.length,
      totalPhotos,
    };
  }, [files]);
  const { picked, rejected, analyzed, nativeFaceFiles, estimatedFaceFiles, blurRisk, faceFiles, faceGroups, thumbnailReady, totalThumbnails, totalPhotos } = stats;
  const thumbnailPct = totalThumbnails > 0 ? Math.round((thumbnailReady / totalThumbnails) * 100) : 0;
  const reviewPct = totalPhotos > 0 ? Math.round((analyzed / totalPhotos) * 100) : 0;
  const showThumbnailProgress = totalThumbnails > 0 && thumbnailReady < totalThumbnails;
  const showReviewProgress = totalPhotos > 0 && analyzed < totalPhotos;
  const focusedLabel = focusedIndex >= 0 && focusedIndex < files.length
    ? `${focusedIndex + 1} / ${files.length}`
    : `${files.length} photo${files.length !== 1 ? 's' : ''}`;

  const isImporting = importRunning && importProgress;
  const isScanning = phase === 'scanning';
  const tip = getContextTip(phase, files.length, picked, queuedPaths.length);

  const importPct = isImporting
    ? Math.round((importProgress.currentIndex / Math.max(1, importProgress.totalFiles)) * 100)
    : 0;

  return (
    <div className="z-40 shrink-0 border-t border-border bg-surface-alt/95 backdrop-blur-sm">
      {isImporting && (
        <div className="h-0.5 bg-border">
          <div
            className="h-full bg-emerald-500 transition-all duration-300"
            style={{ width: `${importPct}%` }}
          />
        </div>
      )}
      {!isImporting && showAiStats && (showThumbnailProgress || showReviewProgress) && (
        <div className="border-b border-border/60 bg-surface/70 px-3 py-1">
          <div className="flex items-center gap-3 text-[9px] text-text-faint">
            {showThumbnailProgress && (
              <div className="min-w-0 flex-1">
                <div className="mb-0.5 flex items-center justify-between">
                  <span>Thumbnails {thumbnailReady}/{totalThumbnails}</span>
                  <span>{thumbnailPct}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-raised">
                  <div className="h-full w-full origin-left bg-sky-500 transition-transform duration-300" style={{ transform: `scaleX(${thumbnailPct / 100})` }} />
                </div>
              </div>
            )}
            {showReviewProgress && (
              <div className="min-w-0 flex-1">
                <div className="mb-0.5 flex items-center justify-between">
                  <span>AI review {analyzed}/{totalPhotos}</span>
                  <span>{reviewPct}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-raised">
                  <div className="h-full w-full origin-left bg-violet-500 transition-transform duration-300" style={{ transform: `scaleX(${reviewPct / 100})` }} />
                </div>
              </div>
            )}
            <button
              type="button"
              onClick={() => setShowAiStats(false)}
              className="shrink-0 rounded px-1.5 py-0.5 text-text-faint transition-colors hover:bg-surface-raised hover:text-text-secondary"
              title="Hide the thumbnail and AI progress strip"
            >
              x
            </button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-3 overflow-x-auto px-3 py-1.5 text-[10px] text-text-muted">
        <div className="flex shrink-0 items-center gap-1.5">
          {isImporting ? (
            <>
              <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
              <span className="font-medium text-text-secondary">
                Importing {importProgress.currentIndex}/{importProgress.totalFiles}
              </span>
            </>
          ) : isScanning ? (
            <>
              <span className={`h-2 w-2 shrink-0 rounded-full ${scanPaused ? 'bg-yellow-500' : 'animate-pulse bg-blue-500'}`} />
              <span className="font-medium text-text-secondary">{scanPaused ? 'Paused' : 'Scanning...'}</span>
              <span className="text-text-faint">Source panel controls scan pause/resume</span>
            </>
          ) : (
            <>
              <span className={`h-2 w-2 shrink-0 rounded-full ${files.length > 0 ? 'bg-emerald-500' : 'bg-border'}`} />
              <span className="font-medium text-text-secondary">
                {viewMode === 'single' || viewMode === 'split' ? focusedLabel : `${files.length} file${files.length !== 1 ? 's' : ''}`}
              </span>
            </>
          )}
        </div>

        {filter !== 'all' && (
          <span className="flex shrink-0 items-center gap-1">
            <span className="text-text-muted">Filter:</span>
            <span className="text-text-secondary">{filter}</span>
            <button
              onClick={() => dispatch({ type: 'SET_FILTER', filter: 'all' })}
              className="ml-0.5 text-text-faint transition-colors hover:text-text"
              title="Clear filter"
            >
              x
            </button>
          </span>
        )}
        {selectedPaths.length > 0 && <span className="shrink-0 text-blue-700 dark:text-blue-300">{selectedPaths.length} selected</span>}
        {queuedPaths.length > 0 && <span className="shrink-0 text-emerald-700 dark:text-emerald-300">{queuedPaths.length} queued</span>}
        {picked > 0 && <span className="shrink-0 text-amber-700 dark:text-yellow-300">{picked} picked</span>}
        {rejected > 0 && <span className="shrink-0 text-red-700 dark:text-red-300">{rejected} rejected</span>}
        {files.length > 0 && (
          <span
            className="shrink-0 text-text-faint"
            title="Smart review progress: files analyzed for blur risk, subject or facial focus, and keeper score."
          >
            AI review {analyzed}/{totalPhotos}
            {estimatedFaceFiles > 0 ? ` (${nativeFaceFiles} native, ${estimatedFaceFiles} est.)` : ''}
            {faceFiles > 0 ? ` | faces ${faceFiles}` : ''}
            {faceGroups > 0 ? ` | groups ${faceGroups}` : ''}
            {blurRisk > 0 ? ` | blur ${blurRisk}` : ''}
          </span>
        )}
        {files.length > 0 && !showAiStats && (showThumbnailProgress || showReviewProgress) && (
          <button
            type="button"
            onClick={() => setShowAiStats(true)}
            className="shrink-0 rounded bg-surface-raised px-1.5 py-0.5 text-text-faint transition-colors hover:bg-border hover:text-text-secondary"
            title="Show thumbnail and AI progress strip"
          >
            Stats
          </button>
        )}
        {ftpSyncStatus.state === 'running' && (
          <span className="shrink-0 text-blue-700 dark:text-blue-300" title={ftpSyncStatus.message}>
            FTP sync {ftpSyncStatus.done && ftpSyncStatus.total ? `${ftpSyncStatus.done}/${ftpSyncStatus.total}` : 'running'}
          </span>
        )}
        {sessionPersistence.state === 'retrying' && (
          <span className="shrink-0 text-amber-700 dark:text-amber-300" title={sessionPersistence.message}>
            Session save retry {sessionPersistence.attempt}/5
          </span>
        )}
        {sessionPersistence.state === 'failed' && (
          <span className="shrink-0 text-red-700 dark:text-red-300" title={sessionPersistence.message}>
            Session recovery save failed
          </span>
        )}

        {files.length > 0 && (
          <>
            <div className="h-3 w-px shrink-0 bg-border" />
            <span className="hidden shrink-0 sm:inline">P pick</span>
            <span className="hidden shrink-0 sm:inline">X reject</span>
            <span className="hidden shrink-0 md:inline">Q queue</span>
            <span className="hidden shrink-0 md:inline">Shift+B best</span>
            <span className="hidden shrink-0 md:inline">0-5 stars</span>
            <span className="hidden shrink-0 md:inline">{MOD}+Z undo</span>
          </>
        )}

        {tip && <span className="hidden shrink-0 italic text-text-faint lg:inline">{tip}</span>}
      </div>
    </div>
  );
}
