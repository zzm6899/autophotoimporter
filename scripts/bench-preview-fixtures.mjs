// Generates a repeatable culling corpus for bench-preview-nav: 24MP and 45MP
// camera-style JPEGs (EXIF orientation + letterboxed 160x120 IFD1 thumbnail)
// and synthetic NEF-style RAWs whose full-size JPEG sits deep in the file.
//   node scripts/bench-preview-fixtures.mjs <outDir> [count] [sourceImage...]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const [outDir, countArg, ...sources] = process.argv.slice(2);
if (!outDir) throw new Error('usage: bench-preview-fixtures.mjs <outDir> [count] [sourceImage...]');
const count = Math.max(3, Number(countArg) || 60);
mkdirSync(outDir, { recursive: true });

const entry = (tag, type, n, value) => {
  const b = Buffer.alloc(12);
  b.writeUInt16LE(tag, 0); b.writeUInt16LE(type, 2); b.writeUInt32LE(n, 4); b.writeUInt32LE(value, 8);
  return b;
};
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const ifd = (entries, next) => Buffer.concat([u16(entries.length), ...entries, u32(next)]);
const TIFF_HEADER = Buffer.concat([Buffer.from('II'), u16(42), u32(8)]);

function exifApp1(orientation, thumb) {
  const ifd1At = 8 + 2 + 12 + 4;
  const thumbAt = ifd1At + 2 + 36 + 4;
  const tiff = Buffer.concat([
    TIFF_HEADER,
    ifd([entry(0x0112, 3, 1, orientation)], ifd1At),
    ifd([entry(0x0103, 3, 1, 6), entry(0x0201, 4, 1, thumbAt), entry(0x0202, 4, 1, thumb.length)], 0),
    thumb,
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
  const len = Buffer.alloc(2); len.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xe1]), len, body]);
}

// TIFF: IFD0 (thumbnail) -> SubIFD preview near the start, full-size JPEG last.
function rawContainer(orientation, preview, full, sensorBytes) {
  const n0 = 5, n1 = 3;
  const sub1At = 8 + 2 + n0 * 12 + 4;
  const sub2At = sub1At + 2 + n1 * 12 + 4;
  const listAt = sub2At + 2 + n1 * 12 + 4;
  const previewAt = listAt + 8;
  const sensorAt = previewAt + preview.length;
  const fullAt = sensorAt + sensorBytes;
  const sensor = Buffer.alloc(sensorBytes);
  for (let i = 0; i < sensor.length; i++) sensor[i] = (i * 2654435761) >>> 24;
  return Buffer.concat([
    TIFF_HEADER,
    ifd([
      entry(0x0100, 4, 1, 160), entry(0x0101, 4, 1, 120), entry(0x0103, 3, 1, 1),
      entry(0x0112, 3, 1, orientation), entry(0x014a, 4, 2, listAt),
    ], 0),
    ifd([entry(0x0103, 3, 1, 6), entry(0x0201, 4, 1, fullAt), entry(0x0202, 4, 1, full.length)], 0),
    ifd([entry(0x0103, 3, 1, 6), entry(0x0201, 4, 1, previewAt), entry(0x0202, 4, 1, preview.length)], 0),
    u32(sub1At), u32(sub2At),
    preview, sensor, full,
  ]);
}

const sizes = [[6000, 4000], [8256, 5504]];
const noise = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 22 } } }).png().toBuffer();
for (let i = 0; i < count; i++) {
  const [width, height] = sizes[i % 2];
  const raw = i % 3 === 2;
  const out = path.join(outDir, `IMG_${String(i + 1).padStart(4, '0')}.${raw ? 'NEF' : 'JPG'}`);
  if (existsSync(out)) continue;
  const label = Buffer.from(`<svg width="${width}" height="${height}"><text x="50%" y="55%" font-size="900" text-anchor="middle" fill="hsl(${(i * 47) % 360},90%,60%)">${i + 1}</text></svg>`);
  const base = sources.length
    ? sharp(sources[i % sources.length]).resize(width, height, { fit: 'cover' })
    : sharp(noise, { limitInputPixels: false }).resize(width, height, { fit: 'fill' });
  const pixels = await base
    .composite([{ input: noise, tile: true, blend: 'soft-light' }, { input: label }])
    .removeAlpha().raw().toBuffer();
  const img = () => sharp(pixels, { raw: { width, height, channels: 3 } });
  const orientation = i % 5 === 3 ? 6 : 1;
  const thumb = await img().resize(160, 120, { fit: 'contain', background: '#000' }).jpeg({ quality: 70 }).toBuffer();
  const full = await img().jpeg({ quality: 93 }).toBuffer();
  if (raw) {
    const preview = await img().resize(1620).jpeg({ quality: 85 }).toBuffer();
    writeFileSync(out, rawContainer(orientation, preview, full, 14 * 1024 * 1024));
  } else {
    writeFileSync(out, Buffer.concat([full.subarray(0, 2), exifApp1(orientation, thumb), full.subarray(2)]));
  }
}
console.log(`${count} fixtures in ${outDir}`);
