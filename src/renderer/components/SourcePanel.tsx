import { useState, useCallback, useEffect, useMemo } from 'react';
import type { LucideIcon } from 'lucide-react';
import { FolderClock, FolderOpen, HardDrive, Server } from 'lucide-react';
import { useAppState, useAppDispatch, useSettledFiles } from '../context/ImportContext';
import { useFileScanner } from '../hooks/useFileScanner';
import { VolumeItem } from './VolumeItem';
import { FtpPanel } from './FtpPanel';
import { formatSize } from '../utils/formatters';
import type { CatalogStats, WatchFolder } from '../../shared/types';
import { getCataloguePathIndex } from '../utils/catalogueDelta';
import { countPathsOutsideSource } from '../utils/sourcePath';

const isMac = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
const MOD = isMac ? '\u2318' : 'Ctrl';

function SourceCard({
  icon: Icon,
  title,
  description,
  status,
  active,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  status: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`w-full rounded-md border px-2 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
        active
          ? 'border-emerald-500/35 bg-emerald-500/10'
          : 'border-border bg-surface-alt hover:border-text-muted hover:bg-surface-raised'
      }`}
    >
      <span className="flex items-start gap-2">
        <span className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
          active ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-border bg-surface text-text-muted'
        }`}>
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-text">{title}</span>
            <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] ${
              active ? 'border-emerald-500/25 text-emerald-300' : 'border-border text-text-muted'
            }`}>
              {status}
            </span>
          </span>
          <span className="mt-0.5 block text-[10px] leading-snug text-text-muted">{description}</span>
        </span>
      </span>
    </button>
  );
}

export function SourcePanel() {
  const { volumes, selectedSource, scanDiagnostics, phase, sourceKind, scanPaused, volumeImportQueue, experienceMode, importRunning, ftpStatus } = useAppState();
  const dispatch = useAppDispatch();
  const { startScan, cancelScan, pauseScan, resumeScan } = useFileScanner();
  const isPro = experienceMode === 'pro';

  const [dragOver, setDragOver] = useState(false);
  const [showQuickHelp, setShowQuickHelp] = useState(false);
  const [catalogStats, setCatalogStats] = useState<CatalogStats | null>(null);
  const [watchFolders, setWatchFolders] = useState<WatchFolder[]>([]);
  const [watchNotice, setWatchNotice] = useState<string | null>(null);
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);
  const [scanStopping, setScanStopping] = useState(false);
  const ftpBusy = ftpStatus === 'probing' || ftpStatus === 'mirroring';
  const sourceChangeLocked = phase === 'scanning' || importRunning || ftpBusy;
  const sourceBusyTitle = importRunning
    ? 'Import is running. Wait for it to finish before changing source.'
    : ftpBusy ? 'Wait for the FTP check or mirror to finish before changing source.'
      : 'Scan is running. Stop it before changing source.';

  useEffect(() => {
    if (!isPro && sourceKind === 'ftp') {
      dispatch({ type: 'SET_SOURCE_KIND', kind: 'volume' });
    }
  }, [dispatch, isPro, sourceKind]);

  useEffect(() => {
    const openFtpSource = () => {
      if (isPro && !sourceChangeLocked) dispatch({ type: 'SET_SOURCE_KIND', kind: 'ftp' });
    };
    window.addEventListener('photo-importer:open-ftp-source', openFtpSource);
    return () => window.removeEventListener('photo-importer:open-ftp-source', openFtpSource);
  }, [dispatch, isPro, sourceChangeLocked]);

  useEffect(() => {
    if (!isPro) {
      setCatalogStats(null);
      setWatchFolders([]);
      setWatchNotice(null);
      return;
    }
    let cancelled = false;
    void Promise.all([
      window.electronAPI.getCatalogStats?.().catch(() => null),
      window.electronAPI.getWatchFolders?.().catch(() => []),
    ]).then(([stats, folders]) => {
      if (cancelled) return;
      setCatalogStats(stats);
      setWatchFolders(folders);
    });
    return () => {
      cancelled = true;
    };
  }, [isPro]);

  useEffect(() => {
    if (!isPro) return undefined;
    let noticeTimer: number | null = null;
    const unsub = window.electronAPI.onWatchFolderTriggered?.((trigger) => {
      const label = trigger.folder.label ?? trigger.folder.path;
      const dest = trigger.folder.destination ?? trigger.folder.destRoot ?? '';
      if (noticeTimer != null) window.clearTimeout(noticeTimer);
      if (trigger.folder.autoImport) {
        setWatchNotice(`${label} queued for import`);
      } else if (trigger.folder.autoScan && phase !== 'scanning') {
        dispatch({ type: 'SET_SOURCE_KIND', kind: 'volume' });
        dispatch({ type: 'SELECT_SOURCE', path: trigger.folder.path });
        if (dest) dispatch({ type: 'SET_DESTINATION', path: dest });
        void startScan(trigger.folder.path);
        setWatchNotice(`${label} scanning`);
      } else {
        setWatchNotice(`${label} changed`);
      }
      noticeTimer = window.setTimeout(() => setWatchNotice(null), 4000);
    });
    return () => {
      if (noticeTimer != null) window.clearTimeout(noticeTimer);
      unsub?.();
    };
  }, [dispatch, isPro, phase, startScan]);

  const handleSelectVolume = (volumePath: string) => {
    if (sourceChangeLocked) return;
    dispatch({ type: 'SELECT_SOURCE', path: volumePath });
    startScan(volumePath);
  };

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (sourceChangeLocked) return;
    const items = Array.from(e.dataTransfer.files);
    if (items.length === 0) return;
    const folderPath = (items[0] as { path?: string }).path;
    if (!folderPath) return;
    dispatch({ type: 'SET_SOURCE_KIND', kind: 'volume' });
    dispatch({ type: 'SELECT_SOURCE', path: folderPath });
    startScan(folderPath);
  }, [dispatch, sourceChangeLocked, startScan]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (sourceChangeLocked) return;
    setDragOver(true);
  }, [sourceChangeLocked]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
  }, []);

  const handleImportAllCards = () => {
    if (sourceChangeLocked) return;
    const dcimVolumes = [...volumes]
      .filter((v) => v.hasDcim)
      .sort((a, b) => Number(b.hasDcim ?? false) - Number(a.hasDcim ?? false));
    if (dcimVolumes.length === 0) return;
    dispatch({ type: 'SET_VOLUME_IMPORT_QUEUE', paths: dcimVolumes.map((v) => v.path) });
    dispatch({ type: 'SELECT_SOURCE', path: dcimVolumes[0].path });
    startScan(dcimVolumes[0].path);
  };

  const handleChooseFolder = async () => {
    if (sourceChangeLocked) return;
    const folder = await window.electronAPI.selectFolder('Select Source Folder');
    if (folder) {
      dispatch({ type: 'SELECT_SOURCE', path: folder });
      startScan(folder);
    }
  };

  const handleStopScan = async () => {
    if (scanStopping) return;
    setScanStopping(true);
    try {
      await cancelScan();
    } finally {
      setScanStopping(false);
    }
  };

  const handleClearCatalogMemory = async () => {
    if (!selectedSource || !window.confirm('Clear catalog memory for the current source? This only removes local catalog memory for this source path. It does not delete photos.')) return;
    const result = await window.electronAPI.clearCatalogSource(selectedSource);
    dispatch({ type: 'CLEAR_CATALOG_MEMORY_FOR_SOURCE', sourcePath: selectedSource });
    const stats = await window.electronAPI.getCatalogStats?.().catch(() => null);
    if (stats) setCatalogStats(stats);
    setCatalogNotice(`Cleared ${result.removedMediaFiles + result.removedImportOutcomes} catalog record${result.removedMediaFiles + result.removedImportOutcomes === 1 ? '' : 's'}`);
    window.setTimeout(() => setCatalogNotice(null), 4000);
  };

  // This panel re-renders on every focus change, so its catalogue totals must
  // not be recounted per arrow key, and may trail a pick briefly.
  const settledFiles = useSettledFiles();
  const { photoCount, videoCount, pickedCount, rejectedCount, duplicateCount, memoryDuplicateCount, protectedCount, totalSize } = useMemo(() => {
    const totals = { photoCount: 0, videoCount: 0, pickedCount: 0, rejectedCount: 0, duplicateCount: 0, memoryDuplicateCount: 0, protectedCount: 0, totalSize: 0 };
    for (const file of settledFiles) {
      if (file.type === 'photo') totals.photoCount++;
      else if (file.type === 'video') totals.videoCount++;
      if (file.pick === 'selected') totals.pickedCount++;
      else if (file.pick === 'rejected') totals.rejectedCount++;
      if (file.duplicate) totals.duplicateCount++;
      if (file.duplicateMemory) totals.memoryDuplicateCount++;
      if (file.isProtected) totals.protectedCount++;
      totals.totalSize += file.size;
    }
    return totals;
  }, [settledFiles]);
  // Path containment depends only on which files exist; the shared path index
  // keeps its identity across picks, ratings, thumbnails and AI updates.
  const catalogueIndex = getCataloguePathIndex(settledFiles);
  const outsideSourceCount = useMemo(
    () => countPathsOutsideSource(selectedSource, catalogueIndex.keys()),
    [catalogueIndex, selectedSource],
  );
  const enabledWatchCount = watchFolders.filter((folder) => folder.enabled).length;
  const dcimVolumeCount = volumes.filter((v) => v.hasDcim).length;
  const sourceLabel = sourceKind === 'ftp' ? 'FTP' : selectedSource ? 'Local source' : 'Choose source';

  return (
    <div
      className={`flex flex-col h-full transition-colors ${dragOver ? 'bg-accent/10 ring-1 ring-inset ring-accent/40' : ''}`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <div className="px-2.5 py-2 flex items-center justify-between">
        <h2 className="text-[10px] font-semibold text-text-secondary uppercase tracking-wider">Source</h2>
        <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-[9px] text-text-muted">{sourceLabel}</span>
      </div>

      <div className="px-2.5 pb-2 space-y-1.5">
        <SourceCard
          icon={HardDrive}
          title="SD card / drive"
          description={dcimVolumeCount > 0 ? `${dcimVolumeCount} camera source${dcimVolumeCount === 1 ? '' : 's'} detected.` : 'Plug in a card or external drive.'}
          status={dcimVolumeCount > 0 ? 'detected' : sourceKind === 'volume' ? 'ready' : 'local'}
          active={sourceKind === 'volume' && (!selectedSource || volumes.some((volume) => volume.path === selectedSource))}
          disabled={sourceChangeLocked}
          onClick={() => dispatch({ type: 'SET_SOURCE_KIND', kind: 'volume' })}
        />
        <SourceCard
          icon={FolderOpen}
          title="Folder"
          description="Pick any folder and scan it as a local source."
          status={selectedSource && sourceKind === 'volume' && !volumes.some((v) => v.path === selectedSource) ? 'selected' : 'choose'}
          active={!!selectedSource && sourceKind === 'volume' && !volumes.some((v) => v.path === selectedSource)}
          disabled={sourceChangeLocked}
          onClick={() => { void handleChooseFolder(); }}
        />
        {isPro ? (
          <>
            <SourceCard
              icon={Server}
              title="FTP"
              description="Mirror from a camera or remote drop folder."
              status={sourceKind === 'ftp' ? 'ready' : 'pro'}
              active={sourceKind === 'ftp'}
              disabled={sourceChangeLocked}
              onClick={() => dispatch({ type: 'SET_SOURCE_KIND', kind: 'ftp' })}
            />
            <SourceCard
              icon={FolderClock}
              title="Watch folder"
              description={enabledWatchCount > 0 ? `${enabledWatchCount} active folder${enabledWatchCount === 1 ? '' : 's'}.` : 'Configure staged auto-scan folders.'}
              status={enabledWatchCount > 0 ? 'watched' : 'setup'}
              disabled={sourceChangeLocked}
              onClick={() => dispatch({ type: 'SET_VIEW_MODE', mode: 'settings' })}
            />
          </>
        ) : (
          <button
            type="button"
            onClick={() => {
              dispatch({ type: 'SET_EXPERIENCE_MODE', mode: 'pro' });
              void window.electronAPI.setSettings({ experienceMode: 'pro' });
            }}
            className="w-full rounded-md border border-border bg-surface-alt px-2 py-1.5 text-left text-[10px] text-text-muted hover:text-text-secondary"
          >
            Switch to Pro for FTP, watch folders, diagnostics, and catalog tools.
          </button>
        )}
      </div>

      {sourceKind === 'volume' && (
        <>
          {/* Detected volumes */}
          {volumes.length > 0 && (
            <div className="border-b border-border">
              <div className="flex flex-wrap items-center justify-between gap-1 px-2.5 pb-1.5">
                <span className="text-[10px] text-text-secondary">Detected Devices</span>
                {isPro && volumes.filter((v) => v.hasDcim).length >= 2 ? (
                  <button
                    onClick={handleImportAllCards}
                    disabled={sourceChangeLocked}
                    className="block w-full rounded bg-emerald-600/15 px-2 py-1.5 text-left text-[11px] font-medium text-emerald-300 hover:bg-emerald-600/25 disabled:opacity-40 transition-colors"
                    title={`Import all ${volumes.filter((v) => v.hasDcim).length} cards sequentially, one after another.`}
                  >
                    {volumeImportQueue.length > 1
                      ? `Importing ${volumeImportQueue.length} cards…`
                      : `Import every SD card (${volumes.filter((v) => v.hasDcim).length})`}
                  </button>
                ) : (
                  <span className="text-[9px] text-text-muted">DCIM first</span>
                )}
              </div>
              {[...volumes]
                .sort((a, b) => Number(b.hasDcim ?? false) - Number(a.hasDcim ?? false))
                .map((volume) => (
                  <VolumeItem
                    key={volume.path}
                    volume={volume}
                    isSelected={selectedSource === volume.path}
                    onSelect={handleSelectVolume}
                    disabled={sourceChangeLocked}
                  />
                ))}
            </div>
          )}

          {/* Choose folder / drop zone */}
          <div className="px-2.5 py-1.5 space-y-1.5">
            <button
              onClick={handleChooseFolder}
              disabled={sourceChangeLocked}
              className="w-full px-2 py-1 text-xs bg-surface-raised hover:bg-border rounded text-text transition-colors text-left cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-surface-raised"
              title={sourceChangeLocked ? sourceBusyTitle : 'Choose a source folder'}
            >
              Choose Folder…
            </button>
            {!selectedSource && (
              <div className={`flex flex-col items-center justify-center gap-1 rounded border border-dashed py-4 transition-colors ${
                dragOver ? 'border-accent/60 bg-accent/10 text-accent' : 'border-border text-text-muted'
              }`}>
                <svg className="w-5 h-5 opacity-50" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                </svg>
                <span className="text-[10px]">Drop folder here</span>
              </div>
            )}
          </div>
        </>
      )}

      {isPro && sourceKind === 'ftp' && <FtpPanel />}

      {isPro && (catalogStats || enabledWatchCount > 0 || watchNotice) && (
        <div className="mx-2.5 mb-2 rounded border border-border bg-surface-alt px-2 py-1.5 text-[10px] text-text-muted">
          <div className="flex items-center justify-between gap-2">
            <span>Local catalog</span>
            <span className="font-mono text-text-secondary">
              {catalogStats ? `${catalogStats.totalFiles} seen` : 'warming'}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5">
            {catalogStats && <span>{catalogStats.importedFiles} imported memory</span>}
            {enabledWatchCount > 0 && <span>{enabledWatchCount} watch folder{enabledWatchCount === 1 ? '' : 's'}</span>}
            {watchNotice && <span className="text-emerald-400">{watchNotice}</span>}
          </div>
        </div>
      )}

      {/* Selected source */}
      {selectedSource && (
        <div className="px-2.5 pt-1 pb-2 border-b border-border">
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1 text-[10px] text-text-muted truncate" title={selectedSource}>
              {selectedSource}
            </div>
            <button
              type="button"
              onClick={() => outsideSourceCount > 0 && dispatch({ type: 'SET_FILTER', filter: 'outside-source' })}
              disabled={outsideSourceCount === 0}
              className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] disabled:cursor-default ${
                outsideSourceCount > 0
                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-300 hover:bg-amber-500/15'
                  : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
              }`}
              title={outsideSourceCount > 0 ? 'Show files whose paths are outside the selected source root' : 'All visible file paths are inside this source root'}
            >
              {outsideSourceCount > 0 ? `${outsideSourceCount} outside source` : 'current source only'}
            </button>
          </div>
          <div className="mt-1 flex items-center gap-2">
            {phase === 'ready' && (
              <button
                onClick={() => startScan()}
                className="text-[10px] text-text-secondary hover:text-text transition-colors"
              >
                Rescan
              </button>
            )}
            {/* Eject is best-effort. Only show for removable volumes that
                are actually in the detected list (Choose Folder... sources
                can't be ejected) */}
            {(() => {
              const vol = volumes.find((v) => v.path === selectedSource);
              if (!vol?.isRemovable) return null;
              return (
                <button
                  onClick={async () => {
                    if (sourceChangeLocked) return;
                    const res = await window.electronAPI.ejectVolume(selectedSource);
                    if (!res.ok) {
                      // Soft fail: surface the reason but don't crash the UI.
                      alert(`Couldn't eject: ${res.error ?? 'unknown error'}`);
                    }
                  }}
                  disabled={sourceChangeLocked}
                  className="text-[10px] text-text-secondary hover:text-text transition-colors disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-text-secondary"
                  title={sourceChangeLocked ? 'Wait for the current scan/import before ejecting this volume.' : 'Safely eject this volume'}
                >
                  Eject
                </button>
              );
            })()}
          </div>
          {outsideSourceCount > 0 && (
            <div className="mt-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-1 text-[10px] leading-snug text-amber-200">
              Some visible files are outside this source. Use the badge to isolate them.
            </div>
          )}
        </div>
      )}

      {isPro && scanDiagnostics && (
        <div className="mx-2.5 mt-2 rounded border border-border bg-surface-alt px-2 py-1.5 text-[10px] text-text-muted">
          <div className="flex items-center justify-between gap-2">
            <span>Scan diagnostics</span>
            <span className="font-mono text-text-secondary">{scanDiagnostics.filesFound} found</span>
          </div>
          <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5">
            <span>stale ignored</span>
            <span className="text-right font-mono text-text-secondary">{scanDiagnostics.staleEventsIgnored}</span>
            <span>catalog marked</span>
            <span className="text-right font-mono text-cyan-300">{scanDiagnostics.catalogDuplicatesMarked}</span>
            <span>hidden/system skipped</span>
            <span className="text-right font-mono text-text-secondary">{scanDiagnostics.hiddenOrSystemEntriesSkipped}</span>
            <span>scan skips</span>
            <span className="text-right font-mono text-text-secondary">{scanDiagnostics.inaccessibleDirectories + scanDiagnostics.statFailures}</span>
            <span>starred photos</span>
            <span className="text-right font-mono text-amber-300">{scanDiagnostics.ratedFiles}</span>
            <span>protected photos</span>
            <span className="text-right font-mono text-emerald-300">{scanDiagnostics.protectedFiles}</span>
          </div>
        </div>
      )}

      {/* File stats */}
      {settledFiles.length > 0 && (
        <div className="px-2.5 py-2 space-y-1.5">
          <h3 className="text-[10px] font-semibold text-text-secondary uppercase tracking-wider">Library</h3>
          <div className="space-y-0.5 text-[11px]">
            <div className="flex justify-between">
              <span className="text-text-secondary">Photos</span>
              <span className="text-text font-mono">{photoCount}</span>
            </div>
            {videoCount > 0 && (
              <div className="flex justify-between">
                <span className="text-text-secondary">Videos</span>
                <span className="text-text font-mono">{videoCount}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-text-secondary">Total size</span>
              <span className="text-text font-mono">{formatSize(totalSize)}</span>
            </div>
          </div>

          {(pickedCount > 0 || rejectedCount > 0 || duplicateCount > 0 || protectedCount > 0) && (
            <div className="pt-1.5 border-t border-border space-y-0.5 text-[11px]">
              {protectedCount > 0 && (
                <div className="flex justify-between">
                  <span className="text-text-secondary">Protected</span>
                  <span className="text-emerald-400 font-mono">{protectedCount}</span>
                </div>
              )}
              {pickedCount > 0 && (
                <div className="flex justify-between">
                  <span className="text-text-secondary">Selected</span>
                  <span className="text-yellow-400 font-mono">{pickedCount}</span>
                </div>
              )}
              {rejectedCount > 0 && (
                <div className="flex justify-between">
                  <span className="text-text-secondary">Rejected</span>
                  <span className="text-red-400 font-mono">{rejectedCount}</span>
                </div>
              )}
              {duplicateCount > 0 && (
                <div className="flex justify-between">
                  <span className="text-text-secondary">Duplicates</span>
                  <span className="text-text-muted font-mono">{duplicateCount}</span>
                </div>
              )}
              {memoryDuplicateCount > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: 'SET_FILTER', filter: 'catalog-duplicates' })}
                    className="flex w-full justify-between rounded px-1 py-0.5 text-left transition-colors hover:bg-surface-raised"
                    title="Show files remembered by the local catalog from previous sessions"
                  >
                    <span className="text-text-secondary">From catalog</span>
                    <span className="text-cyan-300 font-mono">{memoryDuplicateCount}</span>
                  </button>
                  {isPro && selectedSource && (
                    <button
                      type="button"
                      onClick={() => { void handleClearCatalogMemory(); }}
                      className="w-full rounded px-1 py-0.5 text-left text-[10px] text-text-muted transition-colors hover:bg-surface-raised hover:text-text-secondary"
                      title="Clear local catalog duplicate memory for this selected source"
                    >
                      Clear catalog memory for this source
                    </button>
                  )}
                </>
              )}
              {catalogNotice && <div className="px-1 text-[10px] text-emerald-300">{catalogNotice}</div>}
            </div>
          )}
        </div>
      )}

      {/* Scanning indicator */}
      {phase === 'scanning' && (
        <div className="flex items-center gap-1.5 px-2.5 py-2">
          <div className={`w-3 h-3 border-[1.5px] border-text-muted border-t-text rounded-full ${scanPaused ? '' : 'animate-spin'}`} />
          <span className="text-[10px] text-text-muted">{scanPaused ? 'Scan paused' : 'Scanning...'}</span>
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => scanPaused ? resumeScan() : pauseScan()}
              disabled={scanStopping}
              className="rounded px-2 py-1 text-[10px] text-text-secondary hover:bg-surface-raised hover:text-text disabled:opacity-40"
            >
              {scanPaused ? 'Resume' : 'Pause'}
            </button>
            <button
              type="button"
              onClick={() => { void handleStopScan(); }}
              disabled={scanStopping}
              className="rounded border border-red-500/25 bg-red-500/10 px-2 py-1 text-[10px] text-red-700 hover:bg-red-500/20 disabled:opacity-40 dark:text-red-300"
              title="Stop scanning and review any files found so far"
            >
              {scanStopping ? 'Stopping' : 'Stop'}
            </button>
          </div>
        </div>
      )}

      {/* Help section — onboarding when empty, shortcuts when files loaded */}
      <div className="mt-auto px-2.5 py-2 border-t border-border">
        {settledFiles.length === 0 ? (
          <>
            <h3 className="text-[10px] text-text-muted uppercase tracking-wider mb-1.5">How it works</h3>
            <div className="space-y-1.5 text-[10px] text-text-muted">
              <div className="flex gap-2">
                <span className="text-text-secondary font-medium shrink-0">1.</span>
                <span>Insert an SD card or choose a folder — photos are scanned automatically.</span>
              </div>
              <div className="flex gap-2">
                <span className="text-text-secondary font-medium shrink-0">2.</span>
                <span>AI review runs in the background: blur detection, face recognition, and keeper scoring.</span>
              </div>
              <div className="flex gap-2">
                <span className="text-text-secondary font-medium shrink-0">3.</span>
                <span>Pick keepers with <kbd className="bg-surface-raised px-0.5 rounded">P</kbd>, reject with <kbd className="bg-surface-raised px-0.5 rounded">X</kbd>, then set a destination and import.</span>
              </div>
              <div className="flex gap-2">
                <span className="text-text-secondary font-medium shrink-0">4.</span>
                <span>Use <strong className="text-text-secondary">Cull Preview</strong> or <strong className="text-text-secondary">Best</strong> to inspect every AI suggestion before applying it.</span>
              </div>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setShowQuickHelp((value) => !value)}
              className="flex w-full items-center justify-between text-[10px] uppercase tracking-wider text-text-muted hover:text-text-secondary"
            >
              <span>Quick Help</span>
              <span>{showQuickHelp ? 'Hide' : 'Show'}</span>
            </button>
            {showQuickHelp && (
              <div className="mt-1 space-y-0.5 text-[10px] text-text-muted">
                <div className="flex justify-between">
                  <span>Open photo</span>
                  <span className="text-text-secondary">Double-click</span>
                </div>
                <div className="flex justify-between">
                  <span>Pick / Reject / Clear</span>
                  <span className="text-text-secondary">P / X / U</span>
                </div>
                <div className="flex justify-between">
                  <span>Star rating</span>
                  <span className="text-text-secondary">1-5</span>
                </div>
                <div className="flex justify-between">
                  <span>Range select</span>
                  <span className="text-text-secondary">Shift+Click</span>
                </div>
                <div className="flex justify-between">
                  <span>Select all</span>
                  <span className="text-text-secondary">{MOD}+A</span>
                </div>
                <div className="flex justify-between">
                  <span>Navigate</span>
                  <span className="text-text-secondary">Arrows</span>
                </div>
                <div className="flex justify-between">
                  <span>Deselect / Back</span>
                  <span className="text-text-secondary">Esc</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
