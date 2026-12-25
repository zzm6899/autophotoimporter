import os from 'node:os';

/**
 * File I/O and sharp share libuv's pool, which defaults to 4 threads on every
 * machine. During an import, 8-12 long copies fill it and the preview you just
 * clicked waits behind a 45 MB RAW. Widen the pool, and always leave room in it.
 *
 * Imported for its side effect before anything touches the pool; libuv reads the
 * variable once, on first use.
 */
const LIBUV_DEFAULT_THREADS = 4;
const requested = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? '', 10);

function preferredThreads(): number {
  const cores = Math.max(1, os.cpus()?.length ?? 1);
  const memoryGB = os.totalmem() / 1024 ** 3;
  // Each decoding thread can hold a full-size frame, so follow memory as well.
  return Math.max(6, Math.min(12, cores, Math.floor(memoryGB)));
}

function configureThreads(): number {
  if (requested > 0) return requested;
  // libuv before 1.52 (Electron 40 has 1.51) reads the C runtime's copy of the
  // environment, which on Windows ignores changes made after launch.
  if (process.platform === 'win32') return LIBUV_DEFAULT_THREADS;
  const threads = preferredThreads();
  process.env.UV_THREADPOOL_SIZE = String(threads);
  return threads;
}

export const IO_THREADS = configureThreads();

/** Most copies that may run at once while still leaving a thread for previews. */
export const MAX_COPY_LANES = Math.max(1, IO_THREADS - (IO_THREADS > LIBUV_DEFAULT_THREADS ? 2 : 1));
