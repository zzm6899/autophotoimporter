// Load benchmark for the work a photographer waits on: walking a card, decoding
// and resizing previews, and copying to a destination. Uses generated JPEGs so
// the numbers are comparable between Windows, macOS, and Linux runners.
//
//   node scripts/bench-pipeline.mjs [--images 24] [--megapixels 24] [--concurrency 1,2,4,8] [--json out.json]
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const images = Math.max(1, Number(option('images', 24)) || 24);
const megapixels = Math.max(1, Number(option('megapixels', 24)) || 24);
const lanes = String(option('concurrency', '1,2,4,8')).split(',').map(Number).filter((value) => value > 0);
const round = (value, digits = 1) => Number(value.toFixed(digits));

async function pool(items, concurrency, task) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  }));
}

async function walk(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await walk(full));
    else found.push(full);
  }
  return found;
}

const tasks = {
  scan: async (files) => {
    const dir = path.dirname(path.dirname(files[0]));
    return async () => { for (const file of await walk(dir)) await stat(file); };
  },
  // Same shape as Keptra's preview and grid renditions.
  preview: async () => {
    const sharp = (await import('sharp')).default;
    return (file) => sharp(file, { failOn: 'none' }).rotate().resize({ width: 1920, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  },
  thumb: async () => {
    const sharp = (await import('sharp')).default;
    return (file) => sharp(file, { failOn: 'none' }).rotate().resize({ width: 320 }).jpeg({ quality: 70 }).toBuffer();
  },
  // Same shape as the import engine: temp copy, flush, rename.
  copy: async (_files, out) => async (file) => {
    const target = path.join(out, path.basename(file));
    await copyFile(file, `${target}.tmp`);
    const handle = await open(`${target}.tmp`, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(`${target}.tmp`, target);
  },
};

// Each measurement runs in its own process, so peak RSS and CPU time belong to it.
async function child() {
  const { kind, concurrency, root } = JSON.parse(process.env.KEPTRA_BENCH_TASK);
  const files = await walk(path.join(root, 'card'));
  const out = await mkdtemp(path.join(root, 'out-'));
  const run = await tasks[kind](files, out);
  if (kind === 'preview' || kind === 'thumb') await run(files[0]); // load libvips first
  const items = kind === 'scan' ? Array.from({ length: 20 }) : files;
  // Sampled, because the OS peak counter is inherited from the parent on Linux.
  let peakRss = process.memoryUsage.rss();
  const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 20);
  const cpu = process.cpuUsage();
  const latencies = [];
  const started = performance.now();
  await pool(items, concurrency, async (item) => {
    const at = performance.now();
    await run(item);
    latencies.push(performance.now() - at);
  });
  const wallMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  clearInterval(sampler);
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
  await rm(out, { recursive: true, force: true });
  latencies.sort((a, b) => a - b);
  const count = kind === 'scan' ? items.length * files.length : items.length;
  console.log(JSON.stringify({
    kind,
    concurrency,
    perSecond: round(count / (wallMs / 1000), 2),
    p50Ms: round(latencies[Math.floor((latencies.length - 1) * 0.5)]),
    p95Ms: round(latencies[Math.ceil((latencies.length - 1) * 0.95)]),
    cpuMsPerItem: round((used.user + used.system) / 1000 / count, 2),
    peakRssMB: Math.round(peakRss / 1024 ** 2),
  }));
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keptra-bench-'));
  try {
    const sharp = (await import('sharp')).default;
    const width = Math.round(Math.sqrt(megapixels * 1e6 * 1.5));
    const height = Math.round(width / 1.5);
    // Smoothed noise: compresses to a camera-like size and keeps the decoder busy.
    const noise = await sharp({
      create: { width: Math.round(width / 2), height: Math.round(height / 2), channels: 3, background: '#777', noise: { type: 'gaussian', mean: 128, sigma: 45 } },
    }).resize(width, height, { fit: 'fill' }).withMetadata({ orientation: 6 }).jpeg({ quality: 92 }).toBuffer();
    const card = path.join(root, 'card', '100KEPTRA');
    await mkdir(card, { recursive: true });
    // Trailing bytes make each file distinct without re-encoding it.
    await pool(Array.from({ length: images }, (_, index) => index), 4, (index) =>
      writeFile(path.join(card, `IMG_${String(index).padStart(4, '0')}.JPG`), Buffer.concat([noise, Buffer.from(`#${index}`)])));

    const results = [];
    for (const kind of ['scan', 'thumb', 'preview', 'copy']) {
      for (const concurrency of kind === 'scan' ? [1] : lanes) {
        const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
          env: { ...process.env, KEPTRA_BENCH_TASK: JSON.stringify({ kind, concurrency, root }) },
          encoding: 'utf8',
          timeout: 180_000,
        });
        if (run.status !== 0) {
          console.error(`[bench-pipeline] ${kind} x${concurrency} failed: ${(run.stderr || run.error?.message || '').trim().slice(-400)}`);
          process.exitCode = 1;
          continue;
        }
        results.push(JSON.parse(run.stdout.trim().split('\n').at(-1)));
      }
    }

    const cpu = os.cpus();
    const report = {
      at: new Date().toISOString(),
      platform: `${process.platform}-${process.arch}`,
      cpu: cpu[0]?.model?.trim() ?? 'unknown',
      threads: cpu.length,
      memoryGB: round(os.totalmem() / 1024 ** 3),
      ioThreads: Number(process.env.UV_THREADPOOL_SIZE) || 4,
      images,
      megapixels,
      fileMB: round(noise.length / 1024 ** 2),
      results,
    };
    const json = option('json', '');
    if (json) {
      await mkdir(path.dirname(path.resolve(json)), { recursive: true });
      await writeFile(json, `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(`### Pipeline load: ${report.platform}, ${report.cpu}, ${report.threads} threads, ${report.memoryGB} GB`);
    console.log(`${images} JPEGs, ${megapixels} MP, ${report.fileMB} MB each, ${report.ioThreads} I/O threads\n`);
    console.log('| Work | Parallel | Files/s | p50 ms | p95 ms | CPU ms/file | Peak RSS MB |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of results) {
      console.log(`| ${row.kind} | ${row.concurrency} | ${row.perSecond} | ${row.p50Ms} | ${row.p95Ms} | ${row.cpuMsPerItem} | ${row.peakRssMB} |`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await (process.env.KEPTRA_BENCH_TASK ? child() : main());
