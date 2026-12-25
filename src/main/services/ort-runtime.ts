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
  const results = await session.run(feeds);
  const outputs = {};
  for (const name of Object.keys(results)) {
    const output = results[name];
    outputs[name] = { type: output.type, data: output.data, dims: [...output.dims] };
  }
  return outputs;
}
parentPort.on('message', async (message) => {
  try {
    parentPort.postMessage({ id: message.id, value: await handle(message) });
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: String((error && error.message) || error) });
  }
});
parentPort.postMessage({ ready: true });
`;

interface PendingCall {
  resolve(value: any): void;
  reject(error: Error): void;
  startedAt: number;
}

const WORKER_STARTUP_TIMEOUT_MS = 15_000;
/** Longer than any engine deadline or accelerator compile we are willing to wait for. */
const WORKER_STALL_MS = 45_000;

/** One generation of the inference thread and the sessions that live in it. */
class OrtWorker {
  readonly ready: Promise<void>;
  dead = false;
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingCall>();
  private readonly sessions = new Set<number>();
  private nextId = 1;

  constructor(modulePath: string) {
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true, workerData: { modulePath }, name: 'keptra-inference',
    });
    // Never keep the application alive for an idle inference thread.
    this.worker.unref();
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('inference worker did not start'));
        this.abandon('inference worker did not start');
      }, WORKER_STARTUP_TIMEOUT_MS);
      this.worker.on('message', (message) => {
        if (message.ready) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        if (message.error !== undefined) call.reject(new Error(message.error));
        else call.resolve(message.value);
      });
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
        this.abandon(error.message);
      };
      this.worker.on('error', fail);
      this.worker.on('exit', (code) => fail(new Error(`inference worker exited with code ${code}`)));
    });
    this.ready.catch(() => undefined);
  }

  /** ORT handles one native call at a time, so an old call means a stuck driver. */
  stalled(now = Date.now()): boolean {
    for (const call of this.pending.values()) return now - call.startedAt > WORKER_STALL_MS;
    return false;
  }

  abandon(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    for (const call of this.pending.values()) call.reject(new Error(reason));
    this.pending.clear();
    this.sessions.clear();
    void this.worker.terminate().catch(() => undefined);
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
        return this.call('run', { session, feeds: plain });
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

  private call(op: string, payload: Record<string, unknown>): Promise<any> {
    if (this.dead) return Promise.reject(new Error('inference worker is not running'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, startedAt: Date.now() });
      try {
        this.worker.postMessage({ id, op, ...payload });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** With every session released, end the thread so quit has no native state left. */
  private stopWhenIdle(): void {
    if (this.sessions.size === 0 && this.pending.size === 0) this.abandon('inference worker stopped');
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
  let current: OrtWorker | null = null;
  let unavailable = false;
  return {
    Tensor: WorkerTensor,
    InferenceSession: {
      async create(modelPath, options) {
        if (!unavailable) {
          if (current?.stalled()) current.abandon('inference worker stopped responding');
          if (!current || current.dead) current = new OrtWorker(modulePath);
          const worker = current;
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
