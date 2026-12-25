// Production-mode Vite build of main/preload/worker/renderer without the Forge
// packaging step, for bench-preview-nav. Output goes to the ignored .vite/.
import { build, mergeConfig, loadConfigFromFile } from 'vite';
import { builtinModules } from 'node:module';
import { rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
process.env.NODE_ENV = 'production';
rmSync(path.join(root, '.vite'), { recursive: true, force: true });
const node = ['electron', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

async function nodeBuild(entry, configFile, define = {}) {
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, configFile));
  await build(mergeConfig(loaded?.config ?? {}, {
    root, configFile: false, logLevel: 'warn', mode: 'production', define,
    resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
    build: {
      outDir: '.vite/build', emptyOutDir: false, minify: true, copyPublicDir: false,
      lib: { entry, fileName: () => '[name].js', formats: ['cjs'] },
      rollupOptions: { external: node, output: { inlineDynamicImports: true, entryFileNames: '[name].js' } },
    },
  }));
}
await nodeBuild('src/main/main.ts', 'vite.main.config.ts', {
  MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined', MAIN_WINDOW_VITE_NAME: '"main_window"',
});
await nodeBuild('src/main/preload.ts', 'vite.preload.config.ts');
await nodeBuild('src/main/workers/image-preprocess-worker.ts', 'vite.preprocess-worker.config.ts');
await build({
  root, configFile: path.join(root, 'vite.renderer.config.ts'), mode: 'production', logLevel: 'warn', base: './',
  build: { outDir: '.vite/renderer/main_window', emptyOutDir: true, copyPublicDir: true },
});
