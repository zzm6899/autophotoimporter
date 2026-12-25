/**
 * Load every shipped model on CPU and on this platform's accelerator, check
 * that both agree on the same input, and print one JSON report.
 *
 *   node scripts/bench-providers.mjs [--iterations=20] [--models=<dir>]
 *
 * Exits non-zero only when a model fails on CPU. Accelerator failures are
 * reported as data: the app falls back to CPU for them.
 */
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const iterations = Math.max(3, Math.min(200, Math.round(Number(option('iterations') ?? 20)) || 20));
const modelRoot = path.resolve(option('models') ?? path.join(root, 'models'));

// `scale` is the top of each model's preprocessing range.
const specs = {
  'version-RFB-640.onnx': { type: 'float32', dims: [1, 3, 480, 640], scale: 1 },
  'face_detection_yunet_2023mar.onnx': { type: 'float32', dims: [1, 3, 640, 640], scale: 255 },
  'object_detection_nanodet_2022nov.onnx': { type: 'float32', dims: [1, 3, 416, 416], scale: 1 },
  'face_recognition_sface_2021dec.onnx': { type: 'float32', dims: [1, 3, 112, 112], scale: 255 },
  'ssd_mobilenet_v1_12.onnx': { type: 'uint8', dims: [1, 320, 320, 3], scale: 255 },
  'movenet_thunder.onnx': { type: 'int32', dims: [1, 256, 256, 3], scale: 255 },
  'open_closed_eye_ocec_s.onnx': { type: 'float32', dims: [8, 3, 24, 40], scale: 1 },
  'open_closed_eye_0001.onnx': { type: 'float32', dims: [1, 3, 32, 32], scale: 1 },
};

const accelerators = process.platform === 'win32'
  ? [{ label: 'dml', provider: { name: 'dml' }, extra: { enableMemPattern: false, intraOpNumThreads: 1 } }]
  : process.platform === 'darwin'
    ? [
      // The app uses the ML Program format; the older format is for comparison.
      { label: 'coreml-mlprogram', provider: { name: 'coreml', coreMlFlags: 0x010 }, extra: {} },
      { label: 'coreml-neuralnetwork', provider: { name: 'coreml', coreMlFlags: 0 }, extra: {} },
    ]
    : [];

const round = (value) => Math.round(value * 1000) / 1000;

function probe({ type, dims, scale }) {
  const size = dims.reduce((product, value) => product * value, 1);
  const data = type === 'uint8' ? new Uint8Array(size)
    : type === 'int32' ? new Int32Array(size) : new Float32Array(size);
  let seed = 0x2545f491;
  for (let index = 0; index < size; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const wave = 0.5 + 0.35 * Math.sin(index / 23) * Math.cos(index / 1471);
    data[index] = Math.max(0, Math.min(1, wave + (seed / 0xffffffff - 0.5) * 0.3)) * scale;
  }
  return data;
}

async function measure(ort, file, spec, providers, extra) {
  const loadStarted = performance.now();
  const session = await ort.InferenceSession.create(file, {
    executionProviders: providers,
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    intraOpNumThreads: Math.min(6, os.cpus().length || 1),
    interOpNumThreads: 1,
    logSeverityLevel: 3,
    ...extra,
  });
  const loadMs = performance.now() - loadStarted;
  try {
    const feeds = { [session.inputNames[0]]: new ort.Tensor(spec.type, probe(spec), spec.dims) };
    const firstStarted = performance.now();
    let outputs = await session.run(feeds);
    const firstRunMs = performance.now() - firstStarted;
    const times = [];
    for (let index = 0; index < iterations; index++) {
      const startedAt = performance.now();
      outputs = await session.run(feeds);
      times.push(performance.now() - startedAt);
    }
    times.sort((a, b) => a - b);
    return {
      outputs,
      timings: {
        loadMs: round(loadMs),
        firstRunMs: round(firstRunMs),
        avgMs: round(times.reduce((sum, value) => sum + value, 0) / times.length),
        p50Ms: round(times[Math.floor(times.length / 2)]),
        p95Ms: round(times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)]),
      },
    };
  } finally {
    await session.release();
  }
}

/** Same tolerance as src/main/services/inference-providers.ts. */
function agreement(reference, candidate) {
  let worst = 0;
  for (const name of Object.keys(reference)) {
    const expected = reference[name].data;
    const actual = candidate[name]?.data;
    if (!actual || actual.length !== expected.length) return { agrees: false, reason: `${name}: shape differs` };
    let error = 0;
    let energy = 0;
    for (let index = 0; index < expected.length; index++) {
      const got = Number(actual[index]);
      if (!Number.isFinite(got)) return { agrees: false, reason: `${name}: not finite` };
      error += (got - Number(expected[index])) ** 2;
      energy += Number(expected[index]) ** 2;
    }
    const count = Math.max(1, expected.length);
    worst = Math.max(worst, Math.sqrt(error / count) / (0.002 + Math.sqrt(energy / count) * 0.02));
  }
  return { agrees: worst <= 1, toleranceUsed: round(worst) };
}

const files = [modelRoot, path.join(root, 'third_party')].flatMap((directory) =>
  existsSync(directory)
    ? readdirSync(directory).filter((name) => name.endsWith('.onnx')).sort()
      .map((name) => path.join(directory, name))
    : []);
const report = {
  platform: process.platform,
  arch: process.arch,
  cpu: os.cpus()[0]?.model ?? 'unknown',
  logicalCpus: os.cpus().length,
  node: process.version,
  iterations,
  onnxruntime: null,
  models: [],
};
report.missing = Object.keys(specs).filter((name) => !files.some((file) => path.basename(file) === name));
const noModels = !files.some((file) => path.dirname(file) === modelRoot);
let cpuFailures = noModels ? 1 : 0;
let ort = null;
try {
  ort = require('onnxruntime-node');
  report.onnxruntime = ort.env?.versions?.node ?? require('onnxruntime-node/package.json').version;
} catch (error) {
  cpuFailures++;
  report.error = `onnxruntime-node failed to load: ${error.message}`;
}
if (noModels) report.error = `no models found in ${modelRoot}; run "npm run models"`;

for (const file of ort ? files : []) {
  const name = path.basename(file);
  const spec = specs[name];
  const entry = { model: name };
  report.models.push(entry);
  if (!spec) {
    entry.skipped = 'no input contract recorded for this model';
    continue;
  }
  let cpu;
  try {
    cpu = await measure(ort, file, spec, ['cpu'], {});
    entry.cpu = cpu.timings;
    const invalid = Object.values(cpu.outputs).some((output) =>
      Array.from(output.data).some((value) => !Number.isFinite(Number(value))));
    if (invalid) throw new Error('CPU output is not finite');
  } catch (error) {
    cpuFailures++;
    entry.cpuError = error.message;
    continue;
  }
  for (const accelerator of accelerators) {
    try {
      const result = await measure(ort, file, spec, [accelerator.provider], accelerator.extra);
      entry[accelerator.label] = {
        ...result.timings,
        speedup: round(cpu.timings.avgMs / result.timings.avgMs),
        ...agreement(cpu.outputs, result.outputs),
      };
    } catch (error) {
      entry[accelerator.label] = { error: error.message };
    }
  }
}

console.log(JSON.stringify(report, null, 2));
// Set the code instead of exiting so native teardown and stdout both finish.
process.exitCode = cpuFailures > 0 ? 1 : 0;
