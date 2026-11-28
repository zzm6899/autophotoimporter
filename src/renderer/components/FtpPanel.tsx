import { useEffect, useRef, useState } from 'react';
import { useAppDispatch, useAppState } from '../context/ImportContext';
import { useFileScanner } from '../hooks/useFileScanner';
import { formatSize } from '../utils/formatters';

export function FtpPanel() {
  const { ftpConfig, ftpStatus, ftpMessage, ftpProgress, phase, importRunning } = useAppState();
  const dispatch = useAppDispatch();
  const { startScan } = useFileScanner();
  const [cancelling, setCancelling] = useState(false);
  const activeRequest = useRef(false);

  useEffect(() => {
    const unsub = window.electronAPI.onFtpMirrorProgress((p) => {
      dispatch({ type: 'SET_FTP_PROGRESS', progress: p });
    });
    return () => {
      unsub();
    };
  }, [dispatch]);

  const setField = (field: keyof typeof ftpConfig, value: string | number | boolean) => {
    const next = { ...ftpConfig, [field]: value };
    dispatch({ type: 'SET_FTP_CONFIG', config: { [field]: value } as Partial<typeof ftpConfig> });
    void window.electronAPI.setSettings({ ftpConfig: next });
  };

  const testConnection = async () => {
    if (activeRequest.current) return;
    activeRequest.current = true;
    dispatch({ type: 'SET_FTP_STATUS', status: 'probing', message: 'Checking the FTP source…' });
    try {
      const result = await window.electronAPI.probeFtp(ftpConfig);
      if (!result.ok) throw new Error(result.error ?? result.message ?? 'Connection failed.');
      const count = result.fileCount ?? 0;
      dispatch({
        type: 'SET_FTP_STATUS',
        status: 'idle',
        message: count > 0
          ? `Found ${count.toLocaleString()} ${count === 1 ? 'file' : 'files'} (${formatSize(result.totalBytes ?? 0)}).`
          : 'Connected. No supported photos or videos in this folder.',
      });
    } catch (error) {
      dispatch({ type: 'SET_FTP_STATUS', status: 'error', message: error instanceof Error ? error.message : 'Connection failed.' });
    } finally {
      activeRequest.current = false;
    }
  };

  const startMirror = async () => {
    if (activeRequest.current) return;
    activeRequest.current = true;
    dispatch({ type: 'SET_FTP_STATUS', status: 'mirroring', message: 'Checking the remote files…' });
    dispatch({ type: 'SET_FTP_PROGRESS', progress: { done: 0, total: 0, name: '' } });
    try {
      const result = await window.electronAPI.mirrorFtp(ftpConfig);
      if (result.cancelled) {
        dispatch({ type: 'SET_FTP_STATUS', status: 'idle', message: 'Mirror cancelled. No scan started.' });
        return;
      }
      if (!result.ok || !result.stagingDir) throw new Error(result.error ?? result.message ?? 'Mirror failed.');
      dispatch({ type: 'SET_FTP_STATUS', status: 'idle', message: 'Mirror complete. Scanning the finished transfer.' });
      dispatch({ type: 'SELECT_SOURCE', path: result.stagingDir });
      await startScan(result.stagingDir);
    } catch (error) {
      dispatch({ type: 'SET_FTP_STATUS', status: 'error', message: error instanceof Error ? error.message : 'Mirror failed.' });
    } finally {
      activeRequest.current = false;
      setCancelling(false);
      dispatch({ type: 'SET_FTP_PROGRESS', progress: null });
    }
  };

  const cancelMirror = async () => {
    setCancelling(true);
    try {
      await window.electronAPI.cancelFtpMirror();
    } catch {
      setCancelling(false);
    }
  };

  const mirroring = ftpStatus === 'mirroring';
  const probing = ftpStatus === 'probing';
  const canConnect = phase !== 'scanning' && !importRunning && !!(ftpConfig.host.trim() && ftpConfig.user.trim() && ftpConfig.remotePath.trim())
    && Number.isInteger(ftpConfig.port) && ftpConfig.port > 0 && ftpConfig.port <= 65535;

  return (
    <div className="px-2.5 py-2 space-y-1.5">
      <div>
        <h3 className="text-[10px] font-semibold text-text-secondary uppercase tracking-wider">FTP Source</h3>
        <p className="mt-0.5 text-[10px] text-text-muted">Connect, test, then mirror into a local staging folder for review.</p>
      </div>

      <fieldset disabled={probing || mirroring} className="space-y-1.5 text-[11px] disabled:opacity-70">
          <label className="block">
            <span className="text-[10px] text-text-muted">Host</span>
            <input
              type="text"
              value={ftpConfig.host}
              onChange={(e) => setField('host', e.target.value)}
              placeholder="192.168.0.10"
              className="w-full px-1.5 py-1 bg-surface-raised border border-border rounded text-[11px] text-text focus:outline-none focus:border-blue-500"
            />
          </label>
          <div className="grid grid-cols-[1fr_auto] gap-1">
            <label>
              <span className="text-[10px] text-text-muted">Port</span>
              <input
                type="number"
                value={ftpConfig.port}
                onChange={(e) => setField('port', Number(e.target.value) || 21)}
                className="w-full px-1.5 py-1 bg-surface-raised border border-border rounded text-[11px] text-text focus:outline-none focus:border-blue-500"
              />
            </label>
            <label className="flex items-end gap-1 text-[10px] text-text-muted pb-1">
              <input
                type="checkbox"
                checked={ftpConfig.secure}
                onChange={(e) => setField('secure', e.target.checked)}
              />
              FTPS
            </label>
          </div>
          <div className="grid grid-cols-2 gap-1">
            <label className="block">
              <span className="text-[10px] text-text-muted">User</span>
              <input
                type="text"
                value={ftpConfig.user}
                onChange={(e) => setField('user', e.target.value)}
                autoComplete="off"
                className="w-full px-1.5 py-1 bg-surface-raised border border-border rounded text-[11px] text-text focus:outline-none focus:border-blue-500"
              />
            </label>
            <label className="block">
              <span className="text-[10px] text-text-muted">Password</span>
              <input
                type="password"
                value={ftpConfig.password}
                onChange={(e) => setField('password', e.target.value)}
                autoComplete="off"
                className="w-full px-1.5 py-1 bg-surface-raised border border-border rounded text-[11px] text-text focus:outline-none focus:border-blue-500"
              />
            </label>
          </div>
          <label className="block">
            <span className="text-[10px] text-text-muted">Remote path</span>
            <input
              type="text"
              value={ftpConfig.remotePath}
              onChange={(e) => setField('remotePath', e.target.value)}
              placeholder="/DCIM"
              className="w-full px-1.5 py-1 bg-surface-raised border border-border rounded text-[11px] text-text focus:outline-none focus:border-blue-500"
            />
          </label>
      </fieldset>

      <div className="grid grid-cols-2 gap-1 pt-1">
          <button
            onClick={testConnection}
            disabled={probing || mirroring || !canConnect}
            className="px-2 py-1 text-[11px] bg-surface-raised hover:bg-border rounded text-text disabled:opacity-40"
          >
            {probing ? 'Testing...' : 'Check source'}
          </button>
          {mirroring ? (
            <button
              onClick={cancelMirror}
              disabled={cancelling}
              className="px-2 py-1 text-[11px] bg-red-500/20 hover:bg-red-500/30 rounded text-red-300"
            >
              {cancelling ? 'Cancelling…' : 'Cancel mirror'}
            </button>
          ) : (
            <button
              onClick={startMirror}
              disabled={probing || !canConnect}
              className="px-2 py-1 text-[11px] bg-blue-500/20 hover:bg-blue-500/30 rounded text-blue-300 disabled:opacity-40"
            >
              Mirror and scan
            </button>
          )}
      </div>

      {ftpProgress && ftpProgress.total > 0 && (
        <div className="pt-1">
          <div role="progressbar" aria-label="FTP files checked" aria-valuemin={0} aria-valuemax={ftpProgress.total} aria-valuenow={ftpProgress.done} className="h-1.5 bg-surface-raised rounded overflow-hidden">
            <div
              className="h-full bg-blue-500 transition-all"
              style={{ width: `${(ftpProgress.done / ftpProgress.total) * 100}%` }}
            />
          </div>
          <div className="mt-1 flex justify-between gap-2 text-[10px] text-text-muted">
            <span className="truncate">{ftpProgress.name || 'Preparing mirror...'}</span>
            <span className="font-mono shrink-0">{ftpProgress.done}/{ftpProgress.total}</span>
          </div>
        </div>
      )}

      {ftpMessage && (!ftpProgress || ftpProgress.total === 0) && (
        <p role={ftpStatus === 'error' ? 'alert' : 'status'} className={`text-[10px] pt-1 ${ftpStatus === 'error' ? 'text-red-400' : 'text-text-muted'}`}>
          {ftpMessage}
        </p>
      )}
    </div>
  );
}
