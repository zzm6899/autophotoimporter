// Attaches an Adobe RGB (1998) compatible ICC profile to JPEGs whose camera
// declared that colour space only in EXIF. libvips and Chromium both honour an
// embedded profile, so tagging the bytes is enough to fix preview colour.
const ICC_MARKER = 'ICC_PROFILE\0';

function s15Fixed16(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeInt32BE(Math.round(value * 65536), i * 4));
  return out;
}

function xyzTag(x: number, y: number, z: number): Buffer {
  return Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), s15Fixed16(x, y, z)]);
}

function textDescriptionTag(text: string): Buffer {
  const ascii = Buffer.from(`${text}\0`, 'latin1');
  const out = Buffer.alloc(12 + ascii.length + 78);
  out.write('desc', 0, 'latin1');
  out.writeUInt32BE(ascii.length, 8);
  ascii.copy(out, 12);
  return out;
}

function buildAdobeRgbProfile(): Buffer {
  const gamma = Buffer.alloc(16);
  gamma.write('curv', 0, 'latin1');
  gamma.writeUInt32BE(1, 8);
  gamma.writeUInt16BE(0x0233, 12); // 2.19921875 as u8Fixed8
  const tags: Array<[string, Buffer]> = [
    ['desc', textDescriptionTag('Adobe RGB compatible')],
    ['cprt', Buffer.from('text\0\0\0\0Public domain\0', 'latin1')],
    ['wtpt', xyzTag(0.9505, 1, 1.0891)],
    // D50-adapted primaries.
    ['rXYZ', xyzTag(0.60974, 0.31111, 0.01947)],
    ['gXYZ', xyzTag(0.20528, 0.62567, 0.06087)],
    ['bXYZ', xyzTag(0.14919, 0.06322, 0.74457)],
    ['rTRC', gamma], ['gTRC', gamma], ['bTRC', gamma],
  ];
  const table = Buffer.alloc(4 + tags.length * 12);
  table.writeUInt32BE(tags.length, 0);
  const bodies: Buffer[] = [];
  let offset = 128 + table.length;
  tags.forEach(([signature, body], i) => {
    const padded = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
    table.write(signature, 4 + i * 12, 'latin1');
    table.writeUInt32BE(offset, 8 + i * 12);
    table.writeUInt32BE(body.length, 12 + i * 12);
    bodies.push(padded);
    offset += padded.length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(0x02100000, 8);
  header.write('mntrRGB XYZ ', 12, 'latin1');
  header.writeUInt16BE(2000, 24);
  header.writeUInt16BE(1, 26);
  header.writeUInt16BE(1, 28);
  header.write('acsp', 36, 'latin1');
  s15Fixed16(0.9642, 1, 0.8249).copy(header, 68);
  return Buffer.concat([header, table, ...bodies]);
}

let profileSegment: Buffer | undefined;

function adobeRgbSegment(): Buffer {
  if (!profileSegment) {
    const body = Buffer.concat([Buffer.from(ICC_MARKER, 'latin1'), Buffer.from([1, 1]), buildAdobeRgbProfile()]);
    const marker = Buffer.from([0xff, 0xe2, 0, 0]);
    marker.writeUInt16BE(body.length + 2, 2);
    profileSegment = Buffer.concat([marker, body]);
  }
  return profileSegment;
}

function hasIccProfile(jpeg: Buffer): boolean {
  let at = 2;
  while (at + 4 < jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1];
    if (marker === 0xda) return false;
    if (marker === 0xe2 && jpeg.toString('latin1', at + 4, at + 4 + ICC_MARKER.length) === ICC_MARKER) return true;
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return false;
}

/** Returns the JPEG unchanged when it already carries a profile. */
export function tagUntaggedAdobeRgb(jpeg: Buffer): Buffer {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || hasIccProfile(jpeg)) return jpeg;
  return Buffer.concat([jpeg.subarray(0, 2), adobeRgbSegment(), jpeg.subarray(2)]);
}
