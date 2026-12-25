import { beforeEach, describe, expect, it, vi } from 'vitest';

type PreviewCacheModule = typeof import('../previewCache');

async function loadPreviewCache(): Promise<PreviewCacheModule> {
  vi.resetModules();
  return import('../previewCache');
}

function installPreviewMock(
  implementation: (filePath: string, variant: 'preview' | 'detail') => Promise<string | undefined>,
): void {
  vi.stubGlobal('window', {
    electronAPI: {
      getPreview: vi.fn(implementation),
    },
  });
}

describe('previewCache scheduler', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('settles queued low-priority preview requests when background loading is paused', async () => {
    installPreviewMock(() => new Promise<string | undefined>(() => undefined));
    const { getCachedPreview, setBackgroundPreviewPaused } = await loadPreviewCache();

    for (let i = 0; i < 6; i++) {
      void getCachedPreview(`active-${i}.jpg`, 'preview', 'normal');
    }

    const queuedLowPriority = getCachedPreview('queued-low.jpg', 'preview', 'low');
    setBackgroundPreviewPaused(true);

    await expect(queuedLowPriority).resolves.toBeUndefined();
  });

  it('starts queued high-priority preview requests before normal and low work', async () => {
    const activeResolvers: Array<(value: string | undefined) => void> = [];
    const requestedPaths: string[] = [];
    installPreviewMock((filePath) => {
      requestedPaths.push(filePath);
      return new Promise<string | undefined>((resolve) => {
        activeResolvers.push(resolve);
      });
    });
    const { getCachedPreview } = await loadPreviewCache();

    for (let i = 0; i < 6; i++) {
      void getCachedPreview(`active-${i}.jpg`, 'preview', 'normal');
    }
    void getCachedPreview('queued-low.jpg', 'preview', 'low');
    void getCachedPreview('queued-normal.jpg', 'preview', 'normal');
    const highPriority = getCachedPreview('queued-high.jpg', 'preview', 'high');

    activeResolvers[0]('done');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestedPaths).toContain('queued-high.jpg');
    expect(requestedPaths).not.toContain('queued-normal.jpg');
    expect(requestedPaths).not.toContain('queued-low.jpg');

    activeResolvers[6]('high-done');
    await expect(highPriority).resolves.toBe('high-done');
  });

  it('reuses and promotes a queued low-priority warmup for a later high-priority request', async () => {
    const activeResolvers: Array<(value: string | undefined) => void> = [];
    const requestedPaths: string[] = [];
    installPreviewMock((filePath) => {
      requestedPaths.push(filePath);
      return new Promise<string | undefined>((resolve) => {
        activeResolvers.push(resolve);
      });
    });
    const { getCachedPreview } = await loadPreviewCache();

    for (let i = 0; i < 6; i++) {
      void getCachedPreview(`active-${i}.jpg`, 'preview', 'normal');
    }

    const lowPriority = getCachedPreview('same-file.jpg', 'preview', 'low');
    void getCachedPreview('queued-normal.jpg', 'preview', 'normal');
    const highPriority = getCachedPreview('same-file.jpg', 'preview', 'high');

    activeResolvers[0]('done');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestedPaths).toContain('same-file.jpg');
    expect(requestedPaths[6]).toBe('same-file.jpg');
    expect(requestedPaths).not.toContain('queued-normal.jpg');

    activeResolvers[6]('focused-preview');
    await expect(highPriority).resolves.toBe('focused-preview');
    await expect(lowPriority).resolves.toBe('focused-preview');
    expect(lowPriority).toBe(highPriority);
  });

  it('reschedules a focused preview when an earlier low-priority warmup was cancelled', async () => {
    const activeResolvers: Array<(value: string | undefined) => void> = [];
    const requestedPaths: string[] = [];
    installPreviewMock((filePath) => {
      requestedPaths.push(filePath);
      return new Promise<string | undefined>((resolve) => {
        activeResolvers.push(resolve);
      });
    });
    const { getCachedPreview, setBackgroundPreviewPaused } = await loadPreviewCache();

    for (let i = 0; i < 6; i++) {
      void getCachedPreview(`active-${i}.jpg`, 'preview', 'normal');
    }

    const cancelledWarmup = getCachedPreview('same-file.jpg', 'preview', 'low');
    setBackgroundPreviewPaused(true);
    const focusedPreview = getCachedPreview('same-file.jpg', 'preview', 'high');

    expect(focusedPreview).not.toBe(cancelledWarmup);
    await expect(cancelledWarmup).resolves.toBeUndefined();

    activeResolvers[0]('done');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestedPaths[6]).toBe('same-file.jpg');
    activeResolvers[6]('focused-preview');
    await expect(focusedPreview).resolves.toBe('focused-preview');
  });

  it('uses configured preview concurrency to drain queued requests', async () => {
    const activeResolvers: Array<(value: string | undefined) => void> = [];
    const requestedPaths: string[] = [];
    installPreviewMock((filePath) => {
      requestedPaths.push(filePath);
      return new Promise<string | undefined>((resolve) => {
        activeResolvers.push(resolve);
      });
    });
    const { getCachedPreview, setPreviewConcurrency, getPreviewCacheStats } = await loadPreviewCache();

    setPreviewConcurrency(2);
    void getCachedPreview('active-a.jpg', 'preview', 'normal');
    void getCachedPreview('active-b.jpg', 'preview', 'normal');
    void getCachedPreview('queued-a.jpg', 'preview', 'normal');
    void getCachedPreview('queued-b.jpg', 'preview', 'normal');

    expect(getPreviewCacheStats().active).toBe(2);
    expect(requestedPaths).toEqual(['active-a.jpg', 'active-b.jpg']);

    setPreviewConcurrency(4);
    await Promise.resolve();

    expect(getPreviewCacheStats().active).toBe(4);
    expect(requestedPaths).toEqual(['active-a.jpg', 'active-b.jpg', 'queued-a.jpg', 'queued-b.jpg']);

    activeResolvers.forEach((resolve, index) => resolve(`done-${index}`));
  });

  it('bounds queued normal preview work by cancelling the oldest stale normal request', async () => {
    installPreviewMock(() => new Promise<string | undefined>(() => undefined));
    const { getCachedPreview, getPreviewCacheStats, setPreviewConcurrency } = await loadPreviewCache();

    setPreviewConcurrency(1);
    void getCachedPreview('active.jpg', 'preview', 'normal');
    const oldestQueued = getCachedPreview('queued-0.jpg', 'preview', 'normal');
    for (let i = 1; i <= 500; i++) {
      void getCachedPreview(`queued-${i}.jpg`, 'preview', 'normal');
    }

    await expect(oldestQueued).resolves.toBeUndefined();
    expect(getPreviewCacheStats().queued).toBe(500);
  });

  it('re-requests as focused when background work was already sent to main', async () => {
    const calls: Array<string | undefined> = [];
    vi.stubGlobal('window', { electronAPI: { getPreview: vi.fn((_path: string, _variant: string, priority?: string) => {
      calls.push(priority);
      return priority === 'high' ? Promise.resolve('focused') : new Promise(() => undefined);
    }) } });
    const { getCachedPreview } = await loadPreviewCache();

    void getCachedPreview('same.jpg', 'preview', 'normal');
    await expect(getCachedPreview('same.jpg', 'preview', 'high')).resolves.toBe('focused');
    expect(calls).toEqual(['normal', 'high']);
  });

  it('runs a promoted photo before focus requests for photos already passed', async () => {
    const resolvers: Array<(value: string) => void> = [];
    const requested: string[] = [];
    installPreviewMock((filePath) => {
      requested.push(filePath);
      return new Promise<string | undefined>((resolve) => { resolvers.push(resolve); });
    });
    const { getCachedPreview, setPreviewConcurrency } = await loadPreviewCache();
    setPreviewConcurrency(1);
    void getCachedPreview('a.jpg', 'preview', 'high');
    void getCachedPreview('b.jpg', 'preview', 'high');
    void getCachedPreview('next.jpg', 'preview', 'normal');
    void getCachedPreview('passed.jpg', 'preview', 'high');
    void getCachedPreview('next.jpg', 'preview', 'high');
    resolvers[0]('done');
    await Promise.resolve();
    await Promise.resolve();
    expect(requested[2]).toBe('next.jpg');
  });

  it('drops queued neighbours that leave the prefetch window, even while AI is paused', async () => {
    const requested: string[] = [];
    installPreviewMock((filePath) => {
      requested.push(filePath);
      return new Promise<string | undefined>(() => undefined);
    });
    const { getPreviewCacheStats, prefetchPreviews, setBackgroundPreviewPaused, setPreviewConcurrency } = await loadPreviewCache();
    setBackgroundPreviewPaused(true);
    setPreviewConcurrency(1);
    prefetchPreviews(['1.jpg', '2.jpg', '3.jpg']);
    expect(requested).toEqual(['1.jpg']);
    expect(getPreviewCacheStats().queued).toBe(2);
    prefetchPreviews(['3.jpg', '4.jpg']);
    expect(getPreviewCacheStats().queued).toBe(2);
    setPreviewConcurrency(4);
    expect(requested).toEqual(['1.jpg', '3.jpg', '4.jpg']);
  });

  it('keeps decoded images alive within a pixel-memory budget', async () => {
    let decodes = 0;
    class FakeImage {
      src = '';
      naturalWidth = 6000;
      naturalHeight = 4000;
      async decode() { decodes++; }
    }
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('navigator', { deviceMemory: 8 });
    installPreviewMock(async (filePath) => `keptra-preview://media/?path=${filePath}`);
    const { decodeImage, getCachedPreview, getPreviewCacheStats, peekDecodedPreview } = await loadPreviewCache();

    const src = (await getCachedPreview('a.jpg'))!;
    expect(peekDecodedPreview('a.jpg')).toBeUndefined();
    await Promise.all([decodeImage(src), decodeImage(src)]);
    expect(decodes).toBe(1);
    expect(peekDecodedPreview('a.jpg')).toEqual({ src, width: 6000, height: 4000 });

    await decodeImage('huge', { retain: false });
    for (const next of ['b', 'c', 'd', 'e']) await decodeImage(next);
    const stats = getPreviewCacheStats();
    expect(stats.decodedBytes).toBeLessThanOrEqual(320 * 1024 * 1024);
    expect(stats.decoded).toBe(3);
    expect(peekDecodedPreview('a.jpg')).toBeUndefined();
  });
});
