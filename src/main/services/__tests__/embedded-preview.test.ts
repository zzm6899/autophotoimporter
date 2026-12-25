import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { readEmbeddedJpeg } from '../embedded-preview';
import { tagUntaggedAdobeRgb } from '../jpeg-colour';

const dir = mkdtempSync(path.join(os.tmpdir(), 'keptra-embedded-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const entry = (tag: number, type: number, count: number, value: number) =>
  Buffer.concat([u16(tag), u16(type), u32(count), u32(value)]);
const ifd = (entries: Buffer[], next = 0) => Buffer.concat([u16(entries.length), ...entries, u32(next)]);
const jpeg = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#357' } }).jpeg().toBuffer();

let small: Buffer;
let full: Buffer;
beforeAll(async () => {
  small = await jpeg(1620, 1080);
  full = await jpeg(4200, 2800);
});

// IFD0 -> two SubIFDs: preview near the start, full-size JPEG after 13MB of
// sensor data, beyond the reach of the old 12MB marker scan.
function nef(fullLength = full.length): string {
  const sensorBytes = 13 * 1024 * 1024;
  const sub1 = 8 + 2 + 12 + 4;
  const subLength = 2 + 3 * 12 + 4;
  const list = sub1 + subLength * 2;
  const smallAt = list + 8;
  const fullAt = smallAt + small.length + sensorBytes;
  const sub = (offset: number, length: number) =>
    ifd([entry(0x0103, 3, 1, 6), entry(0x0201, 4, 1, offset), entry(0x0202, 4, 1, length)]);
  const file = path.join(dir, `frame-${fullLength}.nef`);
  writeFileSync(file, Buffer.concat([
    Buffer.from('II'), u16(42), u32(8),
    ifd([entry(0x014a, 4, 2, list)]),
    sub(fullAt, fullLength), sub(smallAt, small.length),
    u32(sub1), u32(sub1 + subLength),
    small, Buffer.alloc(sensorBytes, 0x11), full,
  ]));
  return file;
}

describe('readEmbeddedJpeg', () => {
  it('finds a full-size JPEG stored behind the sensor data', async () => {
    const result = await readEmbeddedJpeg(nef(), 3000);
    expect(result).toMatchObject({ width: 4200, height: 2800 });
    expect(result!.data.equals(full)).toBe(true);
  });

  it('prefers the small preview when it is large enough', async () => {
    expect(await readEmbeddedJpeg(nef(), 1600)).toMatchObject({ width: 1620, height: 1080 });
  });

  it('ignores an entry that points past the end of a truncated file', async () => {
    expect(await readEmbeddedJpeg(nef(full.length + 1000), 3000)).toMatchObject({ width: 1620 });
  });

  it('reads a CR2-style strip but never lossless sensor data', async () => {
    const lossless = Buffer.from(small);
    lossless[lossless.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc3;
    const at = 8 + 2 + 3 * 12 + 4;
    const strip = (offset: number, length: number, next = 0) =>
      ifd([entry(0x0103, 3, 1, 6), entry(0x0111, 4, 1, offset), entry(0x0117, 4, 1, length)], next);
    const body = 8 + 2 * (at - 8);
    const file = path.join(dir, 'frame.cr2');
    writeFileSync(file, Buffer.concat([
      Buffer.from('II'), u16(42), u32(8),
      strip(body, small.length, at), strip(body + small.length, lossless.length),
      small, lossless,
    ]));
    const result = await readEmbeddedJpeg(file, Infinity);
    expect(result!.data.equals(small)).toBe(true);
  });

  it('returns undefined for unknown or looping containers', async () => {
    const junk = path.join(dir, 'junk.raw');
    writeFileSync(junk, Buffer.alloc(4096, 7));
    expect(await readEmbeddedJpeg(junk, 1600)).toBeUndefined();
    const loop = path.join(dir, 'loop.nef');
    writeFileSync(loop, Buffer.concat([Buffer.from('II'), u16(42), u32(8), ifd([entry(1, 3, 1, 1)], 8), Buffer.alloc(64)]));
    expect(await readEmbeddedJpeg(loop, 1600)).toBeUndefined();
  });
});

describe('tagUntaggedAdobeRgb', () => {
  it('makes saturated Adobe RGB colour render as intended instead of flat', async () => {
    const untagged = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 60, b: 60 } } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
    const [red, green] = await sharp(tagUntaggedAdobeRgb(untagged)).toColourspace('srgb').raw().toBuffer();
    // Adobe RGB (200,60,60) is about sRGB (231,56,57).
    expect(red).toBeGreaterThan(224);
    expect(red).toBeLessThan(238);
    expect(Math.abs(green - 57)).toBeLessThan(8);
  });

  it('leaves neutral greys neutral and existing profiles alone', async () => {
    const grey = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#808080' } }).jpeg({ quality: 100 }).toBuffer();
    const [r, g, b] = await sharp(tagUntaggedAdobeRgb(grey)).toColourspace('srgb').raw().toBuffer();
    expect(Math.max(Math.abs(r - 128), Math.abs(g - 128), Math.abs(b - 128))).toBeLessThanOrEqual(2);
    const tagged = await sharp(grey).withIccProfile('p3').jpeg().toBuffer();
    expect(tagUntaggedAdobeRgb(tagged)).toBe(tagged);
  });
});
