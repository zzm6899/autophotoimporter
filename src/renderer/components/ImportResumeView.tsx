import { useEffect, useMemo, useRef, useState } from 'react';
import { useAppDispatch, useAppState } from '../context/ImportContext';
import { useFileScanner } from '../hooks/useFileScanner';
import { useImport } from '../hooks/useImport';
import { formatDuration, formatSize } from '../utils/formatters';
import type { AppSession, AppSessionSummary, ImportLedger, ImportLedgerItem, ImportLedgerStatus, SessionRestoreAbortRequest } from '../../shared/types';

type ResumeTone = 'panel' | 'settings';

interface ImportResumeViewProps {
  tone?: ResumeTone;
}

const STATUS_LABELS: Record<ImportLedgerStatus, string> = {
  planned: 'Planned',
  imported: 'Imported',
  skipped: 'Skipped',
  failed: 'Failed',
  verified: 'Verified',
  pending: 'Pending',
};

const STATUS_CLASS: Record<ImportLedgerStatus, string> = {
  planned: 'text-blue-300',
  imported: 'text-emerald-400',
  skipped: 'text-yellow-400',
  failed: 'text-red-400',
  verified: 'text-cyan-300',
  pending: 'text-orange-300',
};

const SESSION_RESTORE_PAGE_SIZE = 2_000;
let sessionRestoreSequence = 0;

export function summarizeImportLedger(ledger: ImportLedger | null) {
  if (!ledger) {
    return {
      actionableCount: 0,
      failedCount: 0,
      pendingCount: 0,
      retryBytes: 0,
      nextRecoveryTarget: null,
      recoveryWorkloadLabel: 'No retry workload.',
      completionPercent: 0,
      statusMessage: 'No import history has been written yet.',
      recoveryMessage: 'Run an import to create a recovery ledger.',
      orderedItems: [] as ImportLedgerItem[],
    };
  }
  const failedCount = ledger.items.filter((item) => item.status === 'failed').length;
  const pendingCount = ledger.items.filter((item) => item.status === 'pending').length;
  const retryBytes = ledger.items
    .filter((item) => item.status === 'failed' || item.status === 'pending')
    .reduce((total, item) => total + item.size, 0);
  const actionableCount = failedCount + pendingCount;
  const completed = ledger.items.length > 0
    ? ledger.items.filter((item) => item.status === 'imported' || item.status === 'verified' || item.status === 'skipped').length
    : ledger.imported + ledger.skipped;
  const completionPercent = ledger.totalFiles > 0
    ? Math.min(100, Math.round((completed / ledger.totalFiles) * 100))
    : 0;
  const rank: Record<ImportLedgerStatus, number> = {
    failed: 0,
    pending: 1,
    imported: 2,
    verified: 3,
    skipped: 4,
    planned: 5,
  };
  const orderedItems = [...ledger.items].sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  const nextRecoveryTarget = summarizeRecoveryTarget(
    orderedItems.find((item) => item.status === 'failed' || item.status === 'pending'),
    ledger.destRoot,
  );
  return {
    actionableCount,
    failedCount,
    pendingCount,
    retryBytes,
    completedCount: completed,
    nextRecoveryTarget,
    recoveryWorkloadLabel: actionableCount > 0
      ? `${actionableCount} ${actionableCount === 1 ? 'file' : 'files'} (${formatRecoveryBytes(retryBytes)}) left to retry.`
      : 'No retry workload.',
    completionPercent,
    statusMessage: actionableCount > 0
      ? `${completed} of ${ledger.totalFiles} ${ledger.totalFiles === 1 ? 'file is' : 'files are'} accounted for.`
      : `Last import completed cleanly in ${formatDuration(ledger.durationMs)}.`,
    recoveryMessage: actionableCount > 0
      ? pendingCount > 0
        ? 'Retry resumes pending files and re-attempts failed copies from this ledger.'
        : 'Retry re-attempts only the failed copies from this ledger.'
      : 'No failed or pending files need attention.',
    orderedItems,
  };
}

function summarizeRecoveryTarget(item: ImportLedgerItem | undefined, fallbackDestRoot: string) {
  if (!item) return null;

  const openTarget = item.destFullPath || item.sourcePath || fallbackDestRoot;
  const openTargetLabel = item.destFullPath ? 'destination copy' : item.sourcePath ? 'source file' : 'destination folder';
  const detailPrefix = item.status === 'pending'
    ? 'Waiting for retry'
    : item.error || 'Failed copy needs retry';

  return {
    name: item.name,
    status: item.status,
    statusLabel: STATUS_LABELS[item.status],
    detail: `${detailPrefix} · ${formatRecoveryBytes(item.size)}.`,
    openTarget,
    openTargetLabel,
    openButtonLabel: `Open ${item.name}`,
  };
}

function formatLedgerDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function basename(pathValue?: string): string {
  if (!pathValue) return '';
  const parts = pathValue.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || pathValue;
}

function formatRecoveryBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  return formatSize(bytes);
}

export function ImportResumeView({ tone = 'panel' }: ImportResumeViewProps) {
  const dispatch = useAppDispatch();
  const { selectedSource, destination, saveFormat, phase, importRunning } = useAppState();
  const { startScan } = useFileScanner();
  const { startImport } = useImport();
  const [ledger, setLedger] = useState<ImportLedger | null>(null);
  const [reviewSession, setReviewSession] = useState<AppSessionSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [restoringReview, setRestoringReview] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const activeRestoreRef = useRef<SessionRestoreAbortRequest | null>(null);

  const summary = useMemo(() => summarizeImportLedger(ledger), [ledger]);
  const currentSessionMatches = !!ledger && selectedSource === ledger.sourcePath && destination === ledger.destRoot && saveFormat === ledger.saveFormat;
  const retryDisabled = !currentSessionMatches || summary.actionableCount === 0 || importRunning || phase === 'importing' || phase === 'scanning';
  const compact = tone === 'panel';

  const refreshLedger = async () => {
    setLoading(true);
    try {
      const [nextLedger, nextSession] = await Promise.all([
        window.electronAPI.getLatestImportLedger(),
        window.electronAPI.getLatestSessionSummary(),
      ]);
      setLedger(nextLedger);
      setReviewSession(nextSession);
      setMessage(null);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not read import history.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshLedger();
  }, []);

  useEffect(() => () => {
    const active = activeRestoreRef.current;
    activeRestoreRef.current = null;
    if (active) void window.electronAPI.abortSessionRestore(active).catch(() => undefined);
  }, []);

  const handleRestoreSession = async () => {
    if (!ledger) return;
    dispatch({ type: 'SELECT_SOURCE', path: ledger.sourcePath });
    dispatch({ type: 'SET_DESTINATION', path: ledger.destRoot });
    dispatch({ type: 'SET_SAVE_FORMAT', format: ledger.saveFormat });
    setMessage('Scanning the previous source before retry.');
    await startScan(ledger.sourcePath);
  };

  const handleRestoreReviewSession = async () => {
    if (!reviewSession || restoringReview || activeRestoreRef.current) return;
    // Re-arm main-process preview serving for the restored file set BEFORE
    // the grid mounts and starts requesting thumbnails, otherwise every
    // preview request is rejected by the scan-set path guard.
    setRestoringReview(true);
    setMessage(`Preparing ${reviewSession.stats.totalFiles.toLocaleString()} files…`);
    const restoreRequest: SessionRestoreAbortRequest = {
      sessionId: reviewSession.id,
      generation: `restore-${Date.now().toString(36)}-${(++sessionRestoreSequence).toString(36)}`,
    };
    activeRestoreRef.current = restoreRequest;
    try {
      const files: AppSession['files'] = [];
      const selectedPaths: string[] = [];
      const queuedPaths: string[] = [];
      let offset = 0;
      let durableSummary = reviewSession;
      for (;;) {
        const page = await window.electronAPI.getSessionRestorePage({
          ...restoreRequest,
          offset,
          limit: SESSION_RESTORE_PAGE_SIZE,
        });
        if (page.generation !== restoreRequest.generation || page.offset !== offset || page.summary.id !== reviewSession.id) {
          throw new Error('Session restore page identity changed unexpectedly.');
        }
        durableSummary = page.summary;
        files.push(...page.files);
        selectedPaths.push(...page.selectedPaths);
        queuedPaths.push(...page.queuedPaths);
        setMessage(`Preparing ${Math.min(files.length, durableSummary.stats.totalFiles).toLocaleString()} of ${durableSummary.stats.totalFiles.toLocaleString()} files…`);
        if (page.complete) break;
        if (page.files.length !== SESSION_RESTORE_PAGE_SIZE) {
          throw new Error('Session restore stopped before the next complete page.');
        }
        offset += page.files.length;
      }
      // Main has already validated global file-path uniqueness while building
      // its authority Map. Avoid another million-entry Set (and a temporary
      // million-string map array) in the renderer at completion.
      if (files.length !== durableSummary.stats.totalFiles
        || selectedPaths.length > files.length
        || queuedPaths.length > files.length) {
        throw new Error('Session restore failed catalogue integrity checks.');
      }
      const session: AppSession = {
        ...durableSummary,
        files,
        selectedPaths,
        queuedPaths,
      };
      activeRestoreRef.current = null;
      dispatch({ type: 'RESTORE_SESSION', session });
      setMessage('Restored the last review session.');
    } catch (error) {
      if (activeRestoreRef.current?.generation === restoreRequest.generation) {
        activeRestoreRef.current = null;
        await window.electronAPI.abortSessionRestore(restoreRequest).catch(() => false);
      }
      setMessage(error instanceof Error ? error.message : 'Could not prepare the saved review session.');
    } finally {
      setRestoringReview(false);
    }
  };

  const handleRetry = async () => {
    if (retryDisabled || !ledger) return;
    setMessage('Retrying failed and pending files.');
    await startImport({ retryFailed: true, expectedRecoveryLedgerId: ledger.id });
    await refreshLedger();
  };

  const handleOpenDestination = () => {
    if (ledger?.destRoot) void window.electronAPI.openPath(ledger.destRoot);
  };

  const handleOpenFirstFailure = () => {
    const target = summary.nextRecoveryTarget?.openTarget || ledger?.destRoot;
    if (target) void window.electronAPI.openPath(target);
  };

  if (loading) {
    return (
      <div className="rounded border border-border bg-surface-alt px-2 py-2 text-[10px] text-text-muted" aria-live="polite">
        Loading import history...
      </div>
    );
  }

  if (!ledger) {
    return (
      <div className="rounded border border-border bg-surface-alt px-2 py-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[10px] font-semibold uppercase tracking-wider text-text-secondary">Import history</h3>
          <button onClick={refreshLedger} className="text-[10px] text-text-muted hover:text-text">Refresh</button>
        </div>
        <p className="mt-1 text-[10px] text-text-muted">No import ledger has been written yet.</p>
        {reviewSession && (
          <button disabled={restoringReview} onClick={handleRestoreReviewSession} className="mt-2 rounded bg-surface-raised px-2 py-1 text-[10px] text-text-secondary hover:bg-border disabled:cursor-not-allowed disabled:opacity-50">
            {restoringReview ? 'Preparing Review…' : 'Restore Last Review'}
          </button>
        )}
        {message && <p className="mt-1 text-[10px] text-red-400">{message}</p>}
      </div>
    );
  }

  return (
    <div className="rounded border border-border bg-surface-alt px-2 py-2" aria-live="polite">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[10px] font-semibold uppercase tracking-wider text-text-secondary">Import resume</h3>
          <div className="mt-0.5 truncate text-[10px] text-text-muted" title={ledger.sourcePath}>
            {formatLedgerDate(ledger.createdAt)} · {basename(ledger.sourcePath)} to {basename(ledger.destRoot)}
          </div>
        </div>
        <button onClick={refreshLedger} className="shrink-0 text-[10px] text-text-muted hover:text-text">Refresh</button>
      </div>

      <div className="mt-2 h-1 overflow-hidden rounded bg-surface-raised">
        <div className="h-full bg-accent transition-[width] duration-300" style={{ width: `${summary.completionPercent}%` }} />
      </div>

      <div className={`mt-2 grid gap-1 text-[10px] ${compact ? 'grid-cols-2' : 'grid-cols-4'}`}>
        <div className="rounded bg-surface-raised px-1.5 py-1 text-text-secondary">Imported <span className="text-emerald-400">{ledger.imported}</span></div>
        <div className="rounded bg-surface-raised px-1.5 py-1 text-text-secondary">Failed <span className="text-red-400">{ledger.failed}</span></div>
        <div className="rounded bg-surface-raised px-1.5 py-1 text-text-secondary">Pending <span className="text-orange-300">{ledger.pending}</span></div>
        <div className="rounded bg-surface-raised px-1.5 py-1 text-text-secondary">Size <span className="text-text">{formatSize(ledger.totalBytes)}</span></div>
      </div>

      <div className="mt-2 rounded border border-border bg-surface-raised px-2 py-1.5">
        <p className="text-[10px] text-text-secondary">{summary.statusMessage}</p>
        <p className="mt-0.5 text-[10px] text-text-muted">{summary.recoveryMessage}</p>
        {summary.actionableCount > 0 && (
          <p className="mt-0.5 text-[10px] text-orange-200">{summary.recoveryWorkloadLabel}</p>
        )}
        {summary.nextRecoveryTarget && (
          <div className="mt-1.5 border-t border-border pt-1.5">
            <div className="flex items-center gap-1.5 text-[10px]">
              <span className={STATUS_CLASS[summary.nextRecoveryTarget.status]}>
                {summary.nextRecoveryTarget.statusLabel}
              </span>
              <span className="min-w-0 truncate text-text" title={summary.nextRecoveryTarget.name}>
                {summary.nextRecoveryTarget.name}
              </span>
            </div>
            <p className="mt-0.5 text-[10px] text-text-muted">{summary.nextRecoveryTarget.detail}</p>
            <p className="mt-0.5 truncate text-[10px] text-text-muted" title={summary.nextRecoveryTarget.openTarget}>
              Opens {summary.nextRecoveryTarget.openTargetLabel}: {basename(summary.nextRecoveryTarget.openTarget)}
            </p>
          </div>
        )}
      </div>

      {!currentSessionMatches && summary.actionableCount > 0 && (
        <p className="mt-2 text-[10px] text-yellow-500">
          Restore this source, destination and output format before retrying.
        </p>
      )}
      {summary.actionableCount === 0 && (
        <p className="mt-2 text-[10px] text-text-muted">
          Verification count: {ledger.checksumVerified ?? ledger.verified ?? 0}.
        </p>
      )}
      {message && <p className="mt-2 text-[10px] text-text-muted">{message}</p>}

      <div className="mt-2 flex flex-wrap gap-1">
        {reviewSession && (
          <button
            onClick={handleRestoreReviewSession}
            disabled={restoringReview}
            className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-secondary hover:bg-border disabled:cursor-not-allowed disabled:opacity-50"
            title={`${reviewSession.stats.picked} picked, ${reviewSession.stats.queued} queued, ${reviewSession.stats.reviewed}/${reviewSession.stats.totalFiles} reviewed.`}
          >
            {restoringReview ? 'Preparing Review…' : 'Restore Review'}
          </button>
        )}
        <button
          onClick={handleRestoreSession}
          disabled={importRunning || phase === 'importing' || phase === 'scanning'}
          className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-secondary hover:bg-border disabled:cursor-not-allowed disabled:opacity-50"
        >
          Restore Session
        </button>
        <button
          onClick={handleRetry}
          disabled={retryDisabled}
          className="rounded bg-surface-raised px-2 py-1 text-[10px] text-red-300 hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50"
          title={currentSessionMatches ? summary.recoveryMessage : 'Restore the matching source, destination and output format before retrying.'}
        >
          Retry Failed/Pending
        </button>
        <button
          onClick={handleOpenDestination}
          className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-secondary hover:bg-border"
        >
          Open Destination
        </button>
        {summary.actionableCount > 0 && (
          <button
            onClick={handleOpenFirstFailure}
            className="rounded bg-surface-raised px-2 py-1 text-[10px] text-text-secondary hover:bg-border"
            title={summary.nextRecoveryTarget
              ? `${summary.nextRecoveryTarget.openTargetLabel}: ${summary.nextRecoveryTarget.openTarget}`
              : 'Open the first failed or pending file.'}
          >
            {summary.nextRecoveryTarget?.openButtonLabel ?? 'Open First Issue'}
          </button>
        )}
      </div>

      {summary.orderedItems.length > 0 && (
        <div className={`mt-2 space-y-1 overflow-y-auto ${compact ? 'max-h-28' : 'max-h-44'}`}>
          {summary.orderedItems.slice(0, compact ? 8 : 14).map((item) => (
            <div key={`${item.sourcePath}-${item.destRelPath ?? item.name}`} className="grid grid-cols-[4.25rem_1fr] gap-2 text-[10px]">
              <span className={STATUS_CLASS[item.status]}>{STATUS_LABELS[item.status]}</span>
              <span
                className="truncate text-text-muted"
                title={`${item.sourcePath}${item.error ? `: ${item.error}` : item.status === 'pending' ? ': Waiting for retry' : ''}`}
              >
                {item.name}{item.error ? ` · ${item.error}` : ''}
                {!item.error && item.status === 'pending' ? ' · Waiting for retry' : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
