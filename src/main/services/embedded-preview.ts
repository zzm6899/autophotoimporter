// Locates every JPEG a camera embedded in a RAW container by following the
// container's own offsets, instead of byte-scanning the first few megabytes.
// Scanning misses full-size previews stored behind the sensor data (NEF, ARW,
// DNG), which left RAW frames stuck on a soft ~1620px preview at any zoom.
import { open, type FileHandle } from 'node:fs/promises';

export interface EmbeddedJpeg {
  offset: number;
  length: number;
  width: number;
  height: number;
}

const MAX_IFDS = 24;
const MAX_IFD_ENTRIES = 512;
const MAX_EMBEDDED_JPEG_BYTES = 96 * 1024 * 1024;
const JPEG_HEAD_BYTES = 64 * 1024;

const TAG_COMPRESSION = 0x0103;
const TAG_STRIP_OFFSETS = 0x0111;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_SUB_IFDS = 0x014a;
const TAG_JPEG_OFFSET = 0x0201;
const TAG_JPEG_LENGTH = 0x0202;
const TAG_RW2_JPG_FROM_RAW = 0x002e;

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
}

/**
 * Frame size of a JPEG Chromium and libvips can decode. Lossless JPEG (SOF3)
 * is how several formats store the sensor data itself, so it is rejected.
 */
function displayableJpegSize(head: Buffer): { width: number; height: number } | undefined {
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 9 < head.length) {
    if (head[at] !== 0xff) return undefined;
    const marker = head[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = head.readUInt16BE(at + 5);
      const width = head.readUInt16BE(at + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (marker === 0xda || marker === 0xd9 || (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc)) {
      return undefined;
    }
    at += 2 + head.readUInt16BE(at + 2);
  }
  return undefined;
}

type Range = { offset: number; length: number };

async function tiffJpegRanges(handle: FileHandle, header: Buffer): Promise<Range[]> {
  const little = header[0] === 0x49;
  const u16 = (b: Buffer, at: number) => (little ? b.readUInt16LE(at) : b.readUInt16BE(at));
  const u32 = (b: Buffer, at: number) => (little ? b.readUInt32LE(at) : b.readUInt32BE(at));
  const ranges: Range[] = [];
  const queue = [u32(header, 4)];
  const seen = new Set<number>();

  while (queue.length > 0 && seen.size < MAX_IFDS) {
    const at = queue.shift()!;
    if (at < 8 || seen.has(at)) continue;
    seen.add(at);
    const countBuffer = await readAt(handle, at, 2);
    if (countBuffer.length < 2) continue;
    const count = u16(countBuffer, 0);
    if (count === 0 || count > MAX_IFD_ENTRIES) continue;
    const ifd = await readAt(handle, at + 2, count * 12 + 4);
    if (ifd.length < count * 12) continue;

    const values = new Map<number, number>();
    let subIfds: { count: number; value: number } | undefined;
    for (let i = 0; i < count; i++) {
      const entry = i * 12;
      const tag = u16(ifd, entry);
      const type = u16(ifd, entry + 2);
      const valueCount = u32(ifd, entry + 4);
      const value = type === 3 ? u16(ifd, entry + 8) : u32(ifd, entry + 8);
      if (tag === TAG_SUB_IFDS) subIfds = { count: valueCount, value };
      else if (tag === TAG_RW2_JPG_FROM_RAW) ranges.push({ offset: value, length: valueCount });
      else if (valueCount === 1) values.set(tag, value);
    }

    const jpegOffset = values.get(TAG_JPEG_OFFSET);
    const jpegLength = values.get(TAG_JPEG_LENGTH);
    if (jpegOffset && jpegLength) ranges.push({ offset: jpegOffset, length: jpegLength });
    // CR2 IFD0 and DNG previews store the JPEG as a single strip.
    const compression = values.get(TAG_COMPRESSION);
    const stripOffset = values.get(TAG_STRIP_OFFSETS);
    const stripLength = values.get(TAG_STRIP_BYTE_COUNTS);
    if ((compression === 6 || compression === 7) && stripOffset && stripLength) {
      ranges.push({ offset: stripOffset, length: stripLength });
    }

    if (subIfds?.count === 1) queue.push(subIfds.value);
    else if (subIfds && subIfds.count <= MAX_IFDS) {
      const list = await readAt(handle, subIfds.value, subIfds.count * 4);
      for (let i = 0; i + 4 <= list.length; i += 4) queue.push(u32(list, i));
    }
    if (ifd.length >= count * 12 + 4) queue.push(u32(ifd, count * 12));
  }
  return ranges;
}

/** Displayable embedded JPEGs, smallest first. Empty when the layout is unknown. */
export async function listEmbeddedJpegs(handle: FileHandle, fileSize: number): Promise<EmbeddedJpeg[]> {
  const header = await readAt(handle, 0, 96);
  if (header.length < 16) return [];
  let ranges: Range[] = [];
  const order = header.toString('latin1', 0, 2);
  if (order === 'II' || order === 'MM') {
    ranges = await tiffJpegRanges(handle, header);
  } else if (header.toString('latin1', 0, 15) === 'FUJIFILMCCD-RAW' && header.length >= 92) {
    ranges = [{ offset: header.readUInt32BE(84), length: header.readUInt32BE(88) }];
  }

  const found = new Map<number, EmbeddedJpeg>();
  for (const { offset, length } of ranges) {
    if (length < 128 || length > MAX_EMBEDDED_JPEG_BYTES || offset + length > fileSize || found.has(offset)) continue;
    const size = displayableJpegSize(await readAt(handle, offset, Math.min(length, JPEG_HEAD_BYTES)));
    if (size) found.set(offset, { offset, length, ...size });
  }
  return [...found.values()].sort((a, b) => a.width * a.height - b.width * b.height);
}

/**
 * Reads the smallest embedded JPEG whose long edge reaches `minLongEdge`, or
 * the largest one available. Never reads the sensor data.
 */
export async function readEmbeddedJpeg(
  filePath: string,
  minLongEdge: number,
): Promise<{ data: Buffer; width: number; height: number } | undefined> {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const candidates = await listEmbeddedJpegs(handle, size);
    const chosen = candidates.find((c) => Math.max(c.width, c.height) >= minLongEdge) ?? candidates.at(-1);
    if (!chosen) return undefined;
    const data = await readAt(handle, chosen.offset, chosen.length);
    if (data.length !== chosen.length) return undefined;
    return { data, width: chosen.width, height: chosen.height };
  } finally {
    await handle.close();
  }
}
