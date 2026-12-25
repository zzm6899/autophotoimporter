/**
 * Shared access to onnxruntime-node.
 *
 * onnxruntime-node 1.21 executes `run()` and session creation synchronously on
 * the calling JavaScript thread; its Promise only defers the start. Called from
 * Electron's main thread, every inference therefore freezes IPC, the preview
 * protocol, and window input. Production routes all sessions through one worker
 * thread behind the same small API. If that thread cannot start, inference
 * falls back to the previous in-process path instead of becoming unavailable.
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

export type OrtTensorData = Float32Array | Uint8Array | Int32Array | BigInt64Array;
export interface OrtTensorLike { type: string; data: OrtTensorData; dims: readonly number[] }
export interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames?: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, any>>;
  release?(): Promise<void>;
}
export interface OrtModule {
  InferenceSession: {
    create(modelPath: string, options: Record<string, unknown>): Promise<any>;
  };
  Tensor: new (type: any, data: any, dims: any) => any;
}

const requireFromHere = createRequire(
  typeof import.meta.url === 'string' && import.meta.url
    ? import.meta.url
    : path.join(process.cwd(), 'package.json'),
);

/** Packaged builds keep the native addon outside ASAR under resources/. */
export function resolveOrtModulePath(): string {
  const { app } = requireFromHere('electron') as typeof import('electron');
  if (!app?.isPackaged) return requireFromHere.resolve('onnxruntime-node');
  const packaged = path.join(process.resourcesPath, 'onnxruntime-node', 'dist', 'index.js');
  if (!existsSync(packaged)) {
    throw new Error(`onnxruntime-node not found at expected resource path.\nTried: ${packaged}`);
  }
  return packaged;
}

// Self-contained on purpose: an eval worker needs no second loose bundle, ASAR
// exception, or integrity check, and it only ever loads the addon path above.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const ort = require(workerData.modulePath);
const sessions = new Map();
async function handle(message) {
  if (message.op === 'create') {
    const session = await ort.InferenceSession.create(message.modelPath, message.options);
    sessions.set(message.session, session);
    return { inputNames: [...session.inputNames], outputNames: [...session.outputNames] };
  }
  const session = sessions.get(message.session);
  if (message.op === 'release') {
    sessions.delete(message.session);
    if (session) await session.release();
    return null;
  }
  if (!session) throw new Error('inference session is no longer loaded');
  const feeds = {};
  for (const name of Object.keys(message.feeds)) {
    const feed = message.feeds[name];
    feeds[name] = new ort.Tensor(feed.type, feed.data, feed.dims);
  }
  const startedAt = performance.now();
  const results = await session.run(feeds);
  const nativeMs = performance.now() - startedAt;
  const outputs = {};
  for (const name of Object.keys(results)) {
    const output = results[name];
    outputs[name] = { type: output.type, data: output.data, dims: [...output.dims] };
  }
  return { outputs, nativeMs };
}
async function serve(message) {
  if (message.op === 'shutdown') {
    for (const session of sessions.values()) await Promise.resolve(session.release()).catch(() => undefined);
    sessions.clear();
    parentPort.close();
    return;
  }
  try {
    parentPort.postMessage({ id: message.id, value: await handle(message) });
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: String((error && error.message) || error) });
  }
}
let tail = Promise.resolve();
parentPort.on('message', (message) => { tail = tail.then(() => serve(message)); });
parentPort.postMessage({ ready: true });
`;

interface WorkerCall {
  id: number;
  op: 'create' | 'run' | 'release';
  payload: Record<string, unknown>;
  resolve(value: any): void;
  reject(error: Error): void;
  startedAt: number;
}

const WORKER_STARTUP_TIMEOUT_MS = 15_000;
/** Longer than any engine deadline or accelerator compile we are willing to wait for. */
const WORKER_STALL_MS = 45_000;
/** Threads still finishing a native call while their replacement already runs. */
const MAX_RETIRING_WORKERS = 2;

const retiring = new Set<OrtWorker>();
const nativeRunTimes = new WeakMap<object, number>();
let activeWorker: OrtWorker | null = null;
let shuttingDown = false;

/** Time inside the native call, without waiting behind other models' work. */
export function nativeRunMs(result: object): number | undefined {
  return nativeRunTimes.get(result);
}

/**
 * Extra time a deadline should allow because the single inference thread is
 * still making progress on some call. Zero when idle, stuck, or in-process, so
 * a hung native call still trips its caller.
 */
export function inferenceGraceMs(timeoutMs: number, createLimitMs = WORKER_STALL_MS): number {
  return activeWorker?.graceMs(timeoutMs, createLimitMs) ?? 0;
}

/**
 * One generation of the inference thread and the sessions that live in it.
 *
 * The thread is never terminated: tearing it down inside a native call aborts
 * the whole process. Calls are sent one at a time, so retiring it drops queued
 * work at once and lets the thread leave after the call it is in.
 */
class OrtWorker {
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  dead = false;
  /** Retired by a reset, so whoever is still loading on it should give up. */
  superseded = false;
  private readonly worker: Worker;
  private readonly queue: WorkerCall[] = [];
  private active: WorkerCall | null = null;
  private readonly sessions = new Set<number>();
  private nextId = 1;

  constructor(modulePath: string) {
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true, workerData: { modulePath }, name: 'keptra-inference',
    });
    // Never keep the application alive for an idle inference thread.
    this.worker.unref();
    this.exited = new Promise<void>((resolve) => this.worker.once('exit', () => {
      retiring.delete(this);
      resolve();
    }));
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('inference worker did not start'));
        this.retire('inference worker did not start');
      }, WORKER_STARTUP_TIMEOUT_MS);
      this.worker.on('message', (message) => {
        if (message.ready) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const call = this.active;
        if (!call || call.id !== message.id) return;
        this.active = null;
        if (message.error !== undefined) call.reject(new Error(message.error));
        else call.resolve(message.value);
        this.pump();
      });
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
        this.retire(error.message);
      };
      this.worker.on('error', fail);
      this.worker.on('exit', (code) => fail(new Error(`inference worker exited with code ${code}`)));
    });
    this.ready.catch(() => undefined);
  }

  /** A call this old means a stuck driver; queued calls are not on the clock. */
  stalled(now = Date.now()): boolean {
    return !!this.active && now - this.active.startedAt > WORKER_STALL_MS;
  }

  graceMs(timeoutMs: number, createLimitMs: number, now = Date.now()): number {
    if (!this.active) return 0;
    const limit = this.active.op === 'create' ? createLimitMs : timeoutMs;
    return Math.max(0, limit - (now - this.active.startedAt));
  }

  retire(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    if (activeWorker === this) activeWorker = null;
    const calls = [...(this.active ? [this.active] : []), ...this.queue.splice(0)];
    this.active = null;
    this.sessions.clear();
    retiring.add(this);
    void this.exited.then(() => retiring.delete(this));
    // Handled after the current native call, which cannot be interrupted.
    this.worker.postMessage({ op: 'shutdown' });
    for (const call of calls) call.reject(new Error(reason));
  }

  async createSession(modelPath: string, options: Record<string, unknown>): Promise<OrtSessionLike> {
    const session = this.nextId++;
    this.sessions.add(session);
    let names: { inputNames: string[]; outputNames: string[] };
    try {
      names = await this.call('create', { session, modelPath, options });
    } catch (error) {
      this.sessions.delete(session);
      this.stopWhenIdle();
      throw error;
    }
    return {
      ...names,
      run: (feeds) => {
        const plain: Record<string, OrtTensorLike> = {};
        for (const [name, value] of Object.entries(feeds as Record<string, OrtTensorLike>)) {
          plain[name] = { type: value.type, data: value.data, dims: value.dims };
        }
        return this.call('run', { session, feeds: plain }).then(({ outputs, nativeMs }) => {
          nativeRunTimes.set(outputs, nativeMs);
          return outputs;
        });
      },
      release: async () => {
        if (this.dead || !this.sessions.delete(session)) return;
        try {
          await this.call('release', { session });
        } finally {
          this.stopWhenIdle();
        }
      },
    };
  }

  private call(op: WorkerCall['op'], payload: Record<string, unknown>): Promise<any> {
    if (this.dead) return Promise.reject(new Error('inference worker is not running'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, op, payload, resolve, reject, startedAt: 0 });
      this.pump();
    });
  }

  private pump(): void {
    while (!this.dead && !this.active) {
      const call = this.queue.shift();
      if (!call) return;
      call.startedAt = Date.now();
      this.active = call;
      try {
        this.worker.postMessage({ id: call.id, op: call.op, ...call.payload });
      } catch (error) {
        this.active = null;
        call.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  /** With every session released, end the thread so quit has no native state left. */
  private stopWhenIdle(): void {
    if (this.sessions.size === 0 && !this.active && this.queue.length === 0) this.retire('inference worker stopped');
  }
}

/** Data-only tensor: the native Tensor is constructed inside the worker. */
class WorkerTensor implements OrtTensorLike {
  constructor(readonly type: string, readonly data: OrtTensorData, readonly dims: readonly number[]) {}
}

export function createWorkerOrt(
  modulePath: string,
  loadInProcess: () => OrtModule,
  onFallback: (reason: string) => void = () => undefined,
): OrtModule {
  let unavailable = false;
  return {
    Tensor: WorkerTensor,
    InferenceSession: {
      async create(modelPath, options) {
        if (!unavailable) {
          if (shuttingDown) throw new Error('inference is shutting down');
          if (activeWorker?.stalled()) activeWorker.retire('inference worker stopped responding');
          if (!activeWorker && retiring.size >= MAX_RETIRING_WORKERS) {
            // Rapid resets must not stack up model loads; a hung one cannot block forever.
            await settledWithin(Promise.race([...retiring].map((worker) => worker.exited)), WORKER_STARTUP_TIMEOUT_MS);
            if (shuttingDown) throw new Error('inference is shutting down');
          }
          const worker = activeWorker ??= new OrtWorker(modulePath);
          let started = false;
          try {
            await worker.ready;
            started = true;
          } catch (error) {
            unavailable = true;
            onFallback(error instanceof Error ? error.message : String(error));
          }
          if (started) {
            // The last session of this generation can retire the thread while a
            // caller waits for readiness; join its replacement instead.
            if (worker.superseded) throw new Error('inference session load was superseded');
            if (worker.dead) return this.create(modelPath, options);
            return worker.createSession(modelPath, options);
          }
        }
        const direct = loadInProcess();
        const session = await direct.InferenceSession.create(modelPath, options);
        return {
          inputNames: session.inputNames,
          outputNames: session.outputNames,
          release: () => session.release(),
          run: (feeds: Record<string, OrtTensorLike>) => session.run(Object.fromEntries(
            Object.entries(feeds).map(([name, value]) =>
              [name, new direct.Tensor(value.type, value.data, value.dims)]),
          )),
        };
      },
    },
  };
}

async function settledWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Drop every session and all queued work now. Loads and benchmarks of a
 * superseded engine generation fail fast instead of delaying the next one.
 */
export function retireOrtWorker(reason: string): void {
  if (!activeWorker) return;
  activeWorker.superseded = true;
  activeWorker.retire(reason);
}

/** Quit path: false means a native call is still running after `timeoutMs`. */
export async function shutdownOrtRuntime(timeoutMs = 2_000): Promise<boolean> {
  shuttingDown = true;
  retireOrtWorker('application is quitting');
  return settledWithin(Promise.all([...retiring].map((worker) => worker.exited)), timeoutMs);
}

/** Leaving normally in this state would abort the process and look like a crash. */
export function inferenceStillRunning(): boolean {
  return retiring.size > 0;
}

let shared: OrtModule | null = null;
let sharedMode: 'worker' | 'in-process' | null = null;
let fallbackReason: string | undefined;

/** The process-wide runtime used by face, person, eye, identity, and pose models. */
export function getOrtRuntime(): OrtModule {
  if (shared) return shared;
  const modulePath = resolveOrtModulePath();
  const loadInProcess = () => requireFromHere(modulePath) as OrtModule;
  const useWorker = (process as typeof process & { type?: string }).type === 'browser' &&
    process.env.KEPTRA_INFERENCE_WORKER !== '0';
  sharedMode = useWorker ? 'worker' : 'in-process';
  shared = useWorker
    ? createWorkerOrt(modulePath, loadInProcess, (reason) => {
      sharedMode = 'in-process';
      fallbackReason = reason;
    })
    : loadInProcess();
  return shared;
}

export function getOrtRuntimeDiagnostics() {
  return { mode: sharedMode, fallbackReason };
}
