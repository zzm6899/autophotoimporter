// Drives the real built app through a folder with synthetic key presses and
// measures keypress -> preview on screen.
//   node scripts/bench-preview-build.mjs
//   xvfb-run -a -s "-screen 0 3840x2160x24" npx electron --no-sandbox \
//     scripts/bench-preview-nav.cjs --corpus=<dir> --out=<json> [--dpr=2] [--keep-ai]
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app, dialog, BrowserWindow } = require('electron');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return hit ? (hit.includes('=') ? hit.slice(name.length + 3) : true) : fallback;
};
const corpus = path.resolve(arg('corpus'));
const out = path.resolve(arg('out', 'bench-preview-nav.json'));
const dpr = Number(arg('dpr', 1));
const build = path.resolve(arg('build', path.join(__dirname, '..', '.vite', 'build', 'main.js')));
const scenarios = String(arg('scenarios', 'step,flick,hold,back,zoom')).split(',');
if (dpr !== 1) app.commandLine.appendSwitch('force-device-scale-factor', String(dpr));
app.setAppPath(path.dirname(path.dirname(path.dirname(build))));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'keptra-nav-'));
for (const name of ['userData', 'temp']) {
  fs.mkdirSync(path.join(work, name));
  app.setPath(name, path.join(work, name));
}
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [corpus] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (e) => { console.error(e); cleanup(); app.exit(1); };
const cleanup = () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
setTimeout(() => fail(new Error('bench timeout')), Number(arg('timeout', 240)) * 1000);

const PROBE = `(() => {
  const S = window.__bench = { keys: [], paints: [], frames: [], alt: () => main()?.alt };
  addEventListener('keydown', (e) => { if (e.key.startsWith('Arrow')) S.keys.push(e.timeStamp); }, true);
  const main = () => {
    let best = null, area = 0;
    for (const img of document.images) {
      if (img.closest('button,[data-index]')) continue;
      const r = img.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = img; }
    }
    return area > 40000 ? best : null;
  };
  const describe = (src) => {
    try { const u = new URL(src); return { file: (u.searchParams.get('path') || '').split('/').pop(), variant: u.searchParams.get('variant') }; }
    catch { return { file: '', variant: src ? 'data' : 'none' }; }
  };
  let last = '';
  // A paint is counted at the frame after the image is complete in the DOM, so
  // any decode Chromium still defers to raster is not included.
  let pending = null;
  const seen = new Set();
  const tick = () => {
    const t = performance.now();
    if (pending) { S.paints.push({ t, ...pending }); pending = null; }
    const img = main();
    const r = img && img.getBoundingClientRect();
    const d = img ? describe(img.currentSrc || img.src) : { file: '', variant: 'none' };
    const f = { alt: img ? img.alt : '', ...d, cssW: r ? Math.round(r.width) : 0, cssH: r ? Math.round(r.height) : 0, nw: img ? img.naturalWidth : 0, nh: img ? img.naturalHeight : 0 };
    const k = JSON.stringify(f);
    if (k !== last) { S.frames.push({ t, ...f }); last = k; }
    const id = S.keys.length + f.alt + f.variant;
    if (img && img.complete && f.nw && f.alt === f.file && !seen.has(id)) { seen.add(id); pending = { file: f.file, variant: f.variant, w: f.nw }; }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})()`;

const quantile = (v, q) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]) : null; };

app.whenReady().then(async () => {
  let win;
  for (let i = 0; i < 100 && !(win = BrowserWindow.getAllWindows()[0]); i++) await sleep(100);
  const wc = win.webContents;
  if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
  win.setBounds({ x: 0, y: 0, width: Number(arg('width', 1920)), height: Number(arg('height', 1080)) });
  const js = (code) => wc.executeJavaScript(code, true);
  const click = (re) => js(`(() => { const b = [...document.querySelectorAll('button')].find((x) => ${re}.test((x.innerText || '') + ' ' + (x.title || '') + ' ' + (x.getAttribute('aria-label') || ''))); b?.click(); return !!b; })()`);
  await sleep(1500);
  for (const re of ['/Dismiss performance setup/i', '/Got it/i', '/Skip/i', '/Later/i', '/Continue trial|Not now/i']) { await click(re); await sleep(150); }
  const clicked = await click('/Choose Folder/i');
  const expected = fs.readdirSync(corpus).length;
  for (let i = 0; i < 300; i++) {
    await sleep(200);
    if (await js(`document.body.innerText.includes('${expected}') && document.images.length > 5`)) break;
  }
  await sleep(1500);
  if (!arg('keep-ai', false)) await click('/Pause AI|Pause review/i');
  await sleep(500);
  await js(PROBE);
  const key = (keyCode) => { wc.sendInputEvent({ type: 'keyDown', keyCode }); wc.sendInputEvent({ type: 'keyUp', keyCode }); };
  wc.focus();
  key('Right'); await sleep(300); key('Return'); await sleep(2500);
  if (arg('shot', '')) fs.writeFileSync(arg('shot'), (await wc.capturePage()).toPNG());
  const results = {};
  const run = async (name, keyCode, presses, interval, settle = 2500) => {
    const before = await js('__bench.alt()');
    await js('__bench.keys.length = __bench.paints.length = __bench.frames.length = 0');
    for (let i = 0; i < presses; i++) { key(keyCode); await sleep(interval); }
    await sleep(settle);
    const s = await js('({ keys: __bench.keys, paints: __bench.paints, frames: __bench.frames, dpr: devicePixelRatio, now: performance.now() })');
    const names = fs.readdirSync(corpus).sort();
    const first = names.indexOf(s.frames.find((f) => f.t > s.keys[0] && f.alt && f.alt !== before)?.alt);
    const rows = s.keys.map((t, i) => {
      const end = s.keys[i + 1] ?? Infinity;
      const file = names[first + (keyCode === 'Left' ? -i : i)];
      const paints = s.paints.filter((p) => p.file === file && p.t >= t);
      const frame = [...s.frames].reverse().find((f) => f.alt === file && f.cssW);
      const swaps = frame && (frame.cssH > frame.cssW) !== (frame.nh > frame.nw);
      const need = frame ? Math.round((swaps ? frame.cssH : frame.cssW) * s.dpr) : 0;
      const preview = paints.find((p) => p.variant !== 'thumb');
      const sharp = paints.find((p) => p.variant !== 'thumb' && p.w >= need * 0.98);
      return { file, need, end: end - t,
        any: paints[0] ? paints[0].t - t : NaN,
        preview: preview ? preview.t - t : NaN,
        sharp: sharp ? sharp.t - t : NaN,
        finalW: paints.at(-1)?.w ?? 0 };
    });
    const wrong = s.frames.filter((f) => f.alt && f.file && f.alt !== f.file).length;
    const boxes = {};
    for (const f of s.frames) if (f.alt && f.cssW && f.alt === f.file) (boxes[f.alt] ??= []).push(f.cssW + f.cssH);
    const last = rows.at(-1);
    results[name] = {
      presses, interval, need: last?.need,
      previewP50: quantile(rows.map((r) => r.preview), 0.5), previewP90: quantile(rows.map((r) => r.preview), 0.9),
      sharpP50: quantile(rows.map((r) => r.sharp), 0.5), sharpP90: quantile(rows.map((r) => r.sharp), 0.9),
      sharpBeforeNextKey: rows.filter((r) => r.sharp < r.end).length, previewBeforeNextKey: rows.filter((r) => r.preview < r.end).length, rows: rows.length,
      lastPreview: Math.round(last?.preview), lastSharp: Math.round(last?.sharp),
      blankFrames: s.frames.filter((f) => !f.alt).length, wrongImageFrames: wrong,
      layoutJumps: Object.values(boxes).filter((b) => Math.max(...b) - Math.min(...b) > 8).length,
      raw: arg('verbose', false) ? { rows, frames: s.frames.slice(0, 200), paints: s.paints } : undefined,
    };
    const mem = app.getAppMetrics().map((m) => `${m.type}:${Math.round(m.memory.workingSetSize / 1024)}`).join(' ');
    results[name].memMB = mem;
    console.log(name, JSON.stringify({ ...results[name], raw: undefined }));
  };
  if (scenarios.includes('step')) await run('step', 'Right', 12, 1000);
  if (scenarios.includes('flick')) await run('flick', 'Right', 15, 250);
  if (scenarios.includes('hold')) await run('hold', 'Right', 24, 33, 3000);
  if (scenarios.includes('back')) await run('back', 'Left', 20, 250);
  if (scenarios.includes('zoom')) {
    // Double-click, then wheel in: how long until true source pixels show.
    const box = await js('(() => { const i = [...document.images].sort((a, b) => b.width - a.width)[0].getBoundingClientRect(); return { x: Math.round(i.x + i.width / 3), y: Math.round(i.y + i.height / 3) }; })()');
    const t0 = await js('performance.now()');
    for (const clickCount of [1, 2]) for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...box, button: 'left', clickCount });
    for (let i = 0; i < 6; i++) { await sleep(40); wc.sendInputEvent({ type: 'mouseWheel', ...box, deltaX: 0, deltaY: 100, canScroll: true }); }
    await sleep(3500);
    results.zoom = await js(`__bench.paints.filter((p) => p.t > ${t0}).map((p) => p.variant + ':' + p.w + '@' + Math.round(p.t - ${t0}) + 'ms')`);
    results.zoomLabel = await js(`(document.body.innerText.match(/\\d+%[^\\n]*actual pixels/) || document.body.innerText.match(/\\d+%/) || [''])[0]`);
    console.log('zoom', JSON.stringify(results.zoom), results.zoomLabel);
    if (arg('shot', '')) fs.writeFileSync(arg('shot') + '.zoom.png', (await wc.capturePage()).toPNG());
  }
  fs.writeFileSync(out, JSON.stringify({ corpus, dpr, clicked, results }, null, 2));
  cleanup();
  app.exit(0);
}).catch(fail);

require(build);
