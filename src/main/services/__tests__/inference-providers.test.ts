import { describe, expect, it, vi } from 'vitest';
import {
  coreMlCandidate,
  cpuThreadCount,
  createCoreMlGatedSession,
  outputMismatch,
  probeTensorData,
} from '../inference-providers';

class Tensor {
  constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {}
}

function session(output: number[], delayMs: number) {
  return {
    inputNames: ['input'],
    run: vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { out: { data: Float32Array.from(output), dims: [output.length] } };
    }),
    release: vi.fn().mockResolvedValue(undefined),
  };
}

const probe = { type: 'float32' as const, dims: [1, 4], scale: 1 };

function gate(cpu: ReturnType<typeof session>, coreml: ReturnType<typeof session> | Error) {
  const create = vi.fn(async (_path: string, options: Record<string, unknown>) => {
    if ((options.executionProviders as unknown[])[0] === 'cpu') return cpu;
    if (coreml instanceof Error) throw coreml;
    return coreml;
  });
  return createCoreMlGatedSession(
    { InferenceSession: { create }, Tensor }, 'model.onnx', { executionProviders: ['cpu'] }, probe,
  );
}

describe('CoreML selection', () => {
  it('is offered only on Apple Silicon with GPU acceleration enabled', () => {
    expect(coreMlCandidate(true, 'darwin', 'arm64')).toBe(true);
    expect(coreMlCandidate(false, 'darwin', 'arm64')).toBe(false);
    expect(coreMlCandidate(true, 'darwin', 'x64')).toBe(false);
    expect(coreMlCandidate(true, 'win32', 'arm64')).toBe(false);
  });

  it('is used when it agrees with CPU and is clearly faster, releasing CPU', async () => {
    const cpu = session([1, 2, 3], 25);
    const coreml = session([1, 2, 3.01], 1);
    const result = await gate(cpu, coreml);
    expect(result).toMatchObject({ provider: 'coreml', session: coreml });
    expect(cpu.release).toHaveBeenCalledOnce();
    expect(coreml.release).not.toHaveBeenCalled();
  });

  it.each([
    ['slower', [1, 2, 3], 30, /not meaningfully faster/],
    ['wrong', [1, 2, 9], 1, /differs from CPU/],
    ['non-finite', [1, Number.NaN, 3], 1, /not finite/],
  ])('falls back to CPU when its output is %s', async (_label, output, delayMs, reason) => {
    const cpu = session([1, 2, 3], 10);
    const coreml = session(output, delayMs);
    const result = await gate(cpu, coreml);
    expect(result).toMatchObject({ provider: 'cpu', session: cpu });
    expect(result.fallbackReason).toMatch(reason);
    expect(cpu.release).not.toHaveBeenCalled();
    expect(coreml.release).toHaveBeenCalledOnce();
  });

  it('falls back to CPU when the session cannot be created', async () => {
    const cpu = session([1], 1);
    const result = await gate(cpu, new Error('unsupported model'));
    expect(result).toMatchObject({ provider: 'cpu', session: cpu });
    expect(result.fallbackReason).toContain('unsupported model');
  });
});

describe('provider helpers', () => {
  it('compares shape as well as values', () => {
    expect(outputMismatch({ a: { data: [1, 2] } }, { a: { data: [1] } })).toMatch(/shape/);
    expect(outputMismatch({ a: { data: [1, 2] } }, {})).toMatch(/shape/);
    expect(outputMismatch({ a: { data: [1, 2] } }, { a: { data: [1, 2] } })).toBeNull();
  });

  it('probes with varied in-range content', () => {
    const data = probeTensorData({ type: 'uint8', dims: [1, 64, 64, 3], scale: 255 });
    expect(new Set(data).size).toBeGreaterThan(50);
  });

  it('never schedules CPU work onto Apple efficiency cores', () => {
    expect(cpuThreadCount(8, 4)).toBe(4);
    expect(cpuThreadCount(24, null)).toBe(6);
    expect(cpuThreadCount(2, null)).toBe(2);
    expect(cpuThreadCount(0, null)).toBe(1);
  });
});
