/**
 * Execution-provider policy shared by every local model.
 *
 * An accelerator is only ever a candidate. It replaces CPU for a model when it
 * loads, returns finite output that matches CPU on the same input, and is
 * meaningfully faster on this machine. Everything else resolves to CPU.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import type { OrtModule, OrtSessionLike } from './ort-runtime';
import { inferenceGraceMs, nativeRunMs } from './ort-runtime';

export type InferenceProvider = 'cpu' | 'dml' | 'coreml';

/** Accelerated run time must be at most this share of CPU run time. */
export const COREML_MAX_CPU_RATIO = 0.85;
/** COREML_FLAG_CREATE_MLPROGRAM; available on every macOS that Electron 40 supports. */
export const COREML_FLAGS = 0x010;

/** Intel Macs stay on CPU: their CoreML route is GPU-only and driver-dependent. */
export function coreMlCandidate(
  gpuEnabled: boolean,
  platform: string = process.platform,
  arch: string = process.arch,
): boolean {
  return gpuEnabled && platform === 'darwin' && arch === 'arm64';
}

export function coreMlSessionOptions(): Record<string, unknown> {
  return {
    // ORT assigns unsupported nodes to its built-in CPU provider.
    executionProviders: [{ name: 'coreml', coreMlFlags: COREML_FLAGS }],
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    intraOpNumThreads: cpuThreadCount(),
    interOpNumThreads: 1,
    logSeverityLevel: 3,
  };
}

let performanceCores: number | null | undefined;

/** ORT splits work evenly, so one efficiency core holds back every fast one. */
function applePerformanceCores(): number | null {
  if (performanceCores !== undefined) return performanceCores;
  performanceCores = null;
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    try {
      const value = Number(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.perflevel0.logicalcpu'], {
        encoding: 'utf8', timeout: 1_000,
      }).trim());
      if (Number.isInteger(value) && value > 0) performanceCores = value;
    } catch {
      // Older kernels lack the key; the general cap below still applies.
    }
  }
  return performanceCores;
}

export function cpuThreadCount(
  logicalCpus = os.cpus().length,
  fastCores: number | null = applePerformanceCores(),
): number {
  return Math.max(1, Math.min(6, logicalCpus || 1, fastCores ?? Number.POSITIVE_INFINITY));
}

export interface ModelProbe {
  type: 'float32' | 'uint8' | 'int32';
  dims: readonly number[];
  /** Largest input value of the model's preprocessing contract. */
  scale: number;
}

/** Deterministic image-like content; all-zero input hides precision faults. */
export function probeTensorData(probe: ModelProbe): Float32Array | Uint8Array | Int32Array {
  const size = probe.dims.reduce((product, value) => product * value, 1);
  const data = probe.type === 'uint8' ? new Uint8Array(size)
    : probe.type === 'int32' ? new Int32Array(size) : new Float32Array(size);
  let seed = 0x2545f491;
  for (let index = 0; index < size; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const wave = 0.5 + 0.35 * Math.sin(index / 23) * Math.cos(index / 1471);
    data[index] = Math.max(0, Math.min(1, wave + (seed / 0xffffffff - 0.5) * 0.3)) * probe.scale;
  }
  return data;
}

type Outputs = Record<string, { data: ArrayLike<number | bigint> }>;

/** Null when equal within half-precision tolerance; otherwise the reason. */
export function outputMismatch(reference: Outputs, candidate: Outputs): string | null {
  for (const name of Object.keys(reference)) {
    const expected = reference[name].data;
    const actual = candidate[name]?.data;
    if (!actual || actual.length !== expected.length) return `output ${name} has a different shape`;
    let error = 0;
    let energy = 0;
    for (let index = 0; index < expected.length; index++) {
      const want = Number(expected[index]);
      const got = Number(actual[index]);
      if (!Number.isFinite(got)) return `output ${name} is not finite`;
      error += (got - want) ** 2;
      energy += want ** 2;
    }
    const count = Math.max(1, expected.length);
    const rmsError = Math.sqrt(error / count);
    const rms = Math.sqrt(energy / count);
    if (rmsError > 0.002 + rms * 0.02) {
      return `output ${name} differs from CPU (rms ${rmsError.toPrecision(3)} of ${rms.toPrecision(3)})`;
    }
  }
  return null;
}

export interface GatedSession {
  session: OrtSessionLike;
  provider: 'cpu' | 'coreml';
  cpuAvgMs: number;
  coremlAvgMs?: number;
  fallbackReason?: string;
}

const PROBE_TIMEOUT_MS = 20_000;

function bounded<T>(work: Promise<T>, label: string, onLate?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const onDeadline = () => {
      const grace = inferenceGraceMs(PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS);
      if (grace > 0) {
        timer = setTimeout(onDeadline, grace);
        return;
      }
      expired = true;
      reject(new Error(`${label} exceeded ${PROBE_TIMEOUT_MS}ms`));
    };
    let timer = setTimeout(onDeadline, PROBE_TIMEOUT_MS);
    work.then(
      (value) => { clearTimeout(timer); if (expired) onLate?.(value); else resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function measure(
  runtime: OrtModule,
  session: OrtSessionLike,
  probe: ModelProbe,
  data: Float32Array | Uint8Array | Int32Array,
): Promise<{ avgMs: number; outputs: Outputs }> {
  const input = session.inputNames[0];
  if (!input) throw new Error('session has no input name');
  let outputs: Outputs = {};
  let total = 0;
  const warmup = 2;
  const runs = 4;
  for (let index = 0; index < warmup + runs; index++) {
    const startedAt = performance.now();
    outputs = await bounded(
      session.run({ [input]: new runtime.Tensor(probe.type, data, probe.dims) }), 'provider probe',
    );
    if (index >= warmup) total += nativeRunMs(outputs) ?? performance.now() - startedAt;
  }
  return { avgMs: total / runs, outputs };
}

/** Benchmark CoreML against CPU and return exactly one live session. */
export async function createCoreMlGatedSession(
  runtime: OrtModule,
  modelPath: string,
  cpuOptions: Record<string, unknown>,
  probe: ModelProbe,
): Promise<GatedSession> {
  const data = probeTensorData(probe);
  const cpu = await runtime.InferenceSession.create(modelPath, cpuOptions) as OrtSessionLike;
  let reference: Awaited<ReturnType<typeof measure>>;
  try {
    reference = await measure(runtime, cpu, probe, data);
  } catch (error) {
    await cpu.release?.().catch(() => undefined);
    throw error;
  }
  let coreml: OrtSessionLike | null = null;
  let coremlAvgMs: number | undefined;
  let fallbackReason: string;
  try {
    coreml = await bounded(
      runtime.InferenceSession.create(modelPath, coreMlSessionOptions()) as Promise<OrtSessionLike>,
      'CoreML compile',
      (late) => { void late.release?.().catch(() => undefined); },
    );
    const measured = await measure(runtime, coreml, probe, data);
    coremlAvgMs = measured.avgMs;
    const mismatch = outputMismatch(reference.outputs, measured.outputs);
    if (!mismatch && coremlAvgMs <= reference.avgMs * COREML_MAX_CPU_RATIO) {
      await cpu.release?.().catch(() => undefined);
      return { session: coreml, provider: 'coreml', cpuAvgMs: reference.avgMs, coremlAvgMs };
    }
    fallbackReason = mismatch
      ? `CoreML ${mismatch}`
      : `CoreML benchmark ${coremlAvgMs.toFixed(1)}ms was not meaningfully faster than CPU ${reference.avgMs.toFixed(1)}ms`;
  } catch (error) {
    fallbackReason = `CoreML unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  void coreml?.release?.().catch(() => undefined);
  return { session: cpu, provider: 'cpu', cpuAvgMs: reference.avgMs, coremlAvgMs, fallbackReason };
}
