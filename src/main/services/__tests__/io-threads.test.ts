import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hardware = vi.hoisted(() => ({ cores: 16, memoryGB: 32 }));
vi.mock('node:os', () => ({
  default: {
    cpus: () => Array.from({ length: hardware.cores }, () => ({})),
    totalmem: () => hardware.memoryGB * 1024 ** 3,
  },
}));

async function load(platform: NodeJS.Platform, cores: number, memoryGB: number) {
  Object.assign(hardware, { cores, memoryGB });
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  vi.resetModules();
  return import('../io-threads');
}

describe('io-threads', () => {
  const original = process.env.UV_THREADPOOL_SIZE;
  beforeEach(() => { delete process.env.UV_THREADPOOL_SIZE; });
  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.UV_THREADPOOL_SIZE;
    else process.env.UV_THREADPOOL_SIZE = original;
  });

  it.each([
    ['darwin', 8, 8, 8, 6],
    ['darwin', 4, 8, 6, 4],
    ['darwin', 14, 36, 12, 10],
    ['win32', 16, 32, 4, 3],
  ] as const)('%s with %i cores and %i GB gets %i threads and %i copy lanes', async (platform, cores, memory, threads, lanes) => {
    const module = await load(platform, cores, memory);
    expect([module.IO_THREADS, module.MAX_COPY_LANES]).toEqual([threads, lanes]);
    expect(process.env.UV_THREADPOOL_SIZE).toBe(platform === 'win32' ? undefined : String(threads));
  });

  it('respects a pool size chosen at launch', async () => {
    process.env.UV_THREADPOOL_SIZE = '10';
    expect(await load('win32', 16, 32)).toMatchObject({ IO_THREADS: 10, MAX_COPY_LANES: 8 });
  });
});
