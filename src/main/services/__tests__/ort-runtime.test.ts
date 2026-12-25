import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createWorkerOrt } from '../ort-runtime';

// A synchronous stand-in with onnxruntime-node 1.21's blocking behaviour.
const FAKE_ORT = `
const { threadId } = require('node:worker_threads');
class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
exports.Tensor = Tensor;
exports.InferenceSession = { async create(file, options) {
  if (file === 'bad.onnx') throw new Error('bad model');
  return {
    inputNames: ['x'], outputNames: ['y', 'thread'],
    async run(feeds) {
      if (!(feeds.x instanceof Tensor)) throw new Error('not a native tensor');
      const end = Date.now() + (options.blockMs || 0);
      while (Date.now() < end);
      if (feeds.x.data[0] < 0) throw new Error('bad input');
      return {
        y: new Tensor('float32', feeds.x.data.map((value) => value * 2), feeds.x.dims),
        thread: new Tensor('int32', Int32Array.of(threadId), [1]),
      };
    },
    async release() {},
  };
} };
`;

let directory: string;
let modulePath: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'keptra-ort-'));
  modulePath = path.join(directory, 'fake-ort.cjs');
  await writeFile(modulePath, FAKE_ORT);
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const direct = () => { throw new Error('in-process runtime must not load'); };

describe('worker-hosted inference', () => {
  it('runs off the calling thread and leaves the event loop responsive', async () => {
    const ort = createWorkerOrt(modulePath, direct);
    const session = await ort.InferenceSession.create('ok.onnx', { blockMs: 200 });
    expect(session.inputNames).toEqual(['x']);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const input = Float32Array.of(1, 2);
    const result = await session.run({ x: new ort.Tensor('float32', input, [2]) });
    clearInterval(timer);
    expect(Array.from(result.y.data)).toEqual([2, 4]);
    expect(result.y.dims).toEqual([2]);
    expect(result.thread.data[0]).not.toBe(0);
    // The caller's tensor stays usable for retries and fallback models.
    expect(Array.from(input)).toEqual([1, 2]);
    expect(ticks).toBeGreaterThan(8);
    await session.release();
  });

  it('reports model errors without losing the other sessions', async () => {
    const ort = createWorkerOrt(modulePath, direct);
    const session = await ort.InferenceSession.create('ok.onnx', {});
    await expect(ort.InferenceSession.create('bad.onnx', {})).rejects.toThrow('bad model');
    const run = (value: number) => session.run({ x: new ort.Tensor('float32', Float32Array.of(value), [1]) });
    await expect(run(-1)).rejects.toThrow('bad input');
    expect((await run(3)).y.data[0]).toBe(6);
    await session.release();
  });

  it('starts a fresh thread after the last session was released', async () => {
    const ort = createWorkerOrt(modulePath, direct);
    const first = await ort.InferenceSession.create('ok.onnx', {});
    await first.release();
    await expect(first.run({ x: new ort.Tensor('float32', Float32Array.of(1), [1]) })).rejects.toThrow();
    const second = await ort.InferenceSession.create('ok.onnx', {});
    expect((await second.run({ x: new ort.Tensor('float32', Float32Array.of(1), [1]) })).y.data[0]).toBe(2);
    await second.release();
  });

  it('falls back to the in-process runtime when the worker cannot load it', async () => {
    class Tensor { constructor(readonly type: string, readonly data: unknown, readonly dims: number[]) {} }
    const run = vi.fn().mockResolvedValue({ y: 1 });
    const onFallback = vi.fn();
    const ort = createWorkerOrt(path.join(directory, 'missing.cjs'), () => ({
      Tensor,
      InferenceSession: {
        create: async () => ({ inputNames: ['x'], outputNames: ['y'], run, release: async () => undefined }),
      },
    }), onFallback);
    const session = await ort.InferenceSession.create('ok.onnx', {});
    await session.run({ x: new ort.Tensor('float32', Float32Array.of(1), [1]) });
    expect(run.mock.calls[0][0].x).toBeInstanceOf(Tensor);
    expect(onFallback).toHaveBeenCalledOnce();
  });
});
