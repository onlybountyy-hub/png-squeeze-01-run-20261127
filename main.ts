// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy (per image, all deterministic, no clock, no randomness):
//  1. Decode the stored input PNG (type 6, unfiltered) to raw RGBA.
//  2. Detect the cheapest colour model from the pixels themselves:
//       - all R==G==B            -> grey (type 0 opaque / type 4 with alpha)
//       - <=256 distinct RGBA    -> indexed (type 3 + PLTE, tRNS when any alpha < 255)
//       - opaque, <=256 distinct RGB -> indexed (type 3, no tRNS)
//       - otherwise              -> truecolour (type 2 opaque / type 6 with alpha)
//     Palette entries are sorted by frequency desc, then RGBA value asc, so the
//     frequent colours get low indices (better Sub deltas and deflate matches).
//     No pixel is ever changed, including fully-transparent RGB.
//  3. Filtering: try a fixed trial list of filter modes and keep the smallest
//     by actual deflate, because on screenshots the proxy scores mislead:
//     per-row MSAD minimises |filtered byte| but filtering breaks the long
//     byte-runs that LZ77 matches best, so whole-image None often beats it,
//     while photo-like patches prefer fixed Paeth/Up or per-row zero-count.
//     Modes tried: None, Sub, Up, Avg, Paeth (whole image), per-row MSAD,
//     per-row zero-count; strategies Z_DEFAULT_STRATEGY and Z_FILTERED.
//     Correct bpp per colour type (0/3 -> 1, 4 -> 2, 2 -> 3, 6 -> 4).
//     10 deflates per image, 80 over the set, ~15 s locally, inside 60 s.
//  4. zlib level 9, windowBits 15, memLevel 8.
//  5. Emit one PNG: bit depth 8, non-interlaced, chunks IHDR/PLTE/tRNS/IDAT/IEND
//     only, a single IDAT chunk holding a single zlib stream, CRC32 everywhere.
//
// Node 22 runs this file as-is (erasable TypeScript: plain JavaScript, built-ins
// only). Input/output dirs come from MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR,
// defaulting to /input and /output as the harness mounts them.

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function bppOf(colorType) {
  if (colorType === 0 || colorType === 3) return 1;
  if (colorType === 4) return 2;
  if (colorType === 2) return 3;
  return 4; // 6
}

function channelsOf(colorType) {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4; // 6
}

// Decode an 8-bit non-interlaced PNG into { width, height, rgba }.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (pos + 8 <= bytes.length) {
    const len = bytes[pos] * 0x1000000 + bytes[pos + 1] * 0x10000 + bytes[pos + 2] * 0x100 + bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data[0] * 0x1000000 + data[1] * 0x10000 + data[2] * 0x100 + data[3];
      height = data[4] * 0x1000000 + data[5] * 0x10000 + data[6] * 0x100 + data[7];
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG: bitDepth ' + bitDepth + ' interlace ' + interlace);
  const channels = channelsOf(colorType);
  const bpp = bppOf(colorType);
  const rowBytes = width * bpp;
  const total = idatParts.reduce((s, p) => s + p.length, 0);
  const compressed = new Uint8Array(total);
  let off = 0;
  for (const p of idatParts) { compressed.set(p, off); off += p.length; }
  const raw = inflateSync(compressed);
  if (raw.length !== (rowBytes + 1) * height) throw new Error('unexpected inflated length ' + raw.length);
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(rowBytes);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + rowBytes);
    src += rowBytes;
    const out = new Uint8Array(rowBytes);
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= bpp ? out[x - bpp] : 0;
      const up = prev[x];
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      out[x] = v;
    }
    prev.set(out);
    // Expand the decoded row to RGBA.
    const dst = y * width * 4;
    if (colorType === 6) {
      rgba.set(out, dst);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = out[x * 3];
        rgba[dst + x * 4 + 1] = out[x * 3 + 1];
        rgba[dst + x * 4 + 2] = out[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = out[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = out[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = out[x * 2 + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = out[x];
        rgba[dst + x * 4] = palette[idx * 3];
        rgba[dst + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[dst + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filtering
// Whole-image filter: every row filtered by the same filter type (0..4).
function filterFixed(packed, width, height, bpp, filterType) {
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const prevStart = y === 0 ? -1 : (y - 1) * rowBytes;
    const outPos = y * (rowBytes + 1);
    out[outPos] = filterType;
    for (let x = 0; x < rowBytes; x++) {
      const v = packed[rowStart + x];
      const left = x >= bpp ? packed[rowStart + x - bpp] : 0;
      const up = prevStart >= 0 ? packed[prevStart + x] : 0;
      const upLeft = prevStart >= 0 && x >= bpp ? packed[prevStart + x - bpp] : 0;
      let f = v;
      if (filterType === 1) f = (v - left) & 0xff;
      else if (filterType === 2) f = (v - up) & 0xff;
      else if (filterType === 3) f = (v - ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) f = (v - paethPredictor(left, up, upLeft)) & 0xff;
      out[outPos + 1 + x] = f;
    }
  }
  return out;
}

// Per-row filter choice over all 5 filters. mode 'msad' scores rows by the sum
// of |signed byte|; mode 'zeros' scores by zero-byte count first, MSAD second.
// Ties prefer the previous row's filter.
function filterPerRow(packed, width, height, bpp, mode) {
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const temps = [];
  for (let f = 0; f < 5; f++) temps.push(new Uint8Array(rowBytes));
  const scores = new Float64Array(5);
  const zeros = new Float64Array(5);
  let prevFilter = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const prevStart = y === 0 ? -1 : (y - 1) * rowBytes;
    scores[0] = 0; scores[1] = 0; scores[2] = 0; scores[3] = 0; scores[4] = 0;
    zeros[0] = 0; zeros[1] = 0; zeros[2] = 0; zeros[3] = 0; zeros[4] = 0;
    for (let x = 0; x < rowBytes; x++) {
      const v = packed[rowStart + x];
      const left = x >= bpp ? packed[rowStart + x - bpp] : 0;
      const up = prevStart >= 0 ? packed[prevStart + x] : 0;
      const upLeft = prevStart >= 0 && x >= bpp ? packed[prevStart + x - bpp] : 0;
      const f0 = v;
      const f1 = (v - left) & 0xff;
      const f2 = (v - up) & 0xff;
      const f3 = (v - ((left + up) >> 1)) & 0xff;
      const f4 = (v - paethPredictor(left, up, upLeft)) & 0xff;
      temps[0][x] = f0; temps[1][x] = f1; temps[2][x] = f2; temps[3][x] = f3; temps[4][x] = f4;
      const s0 = f0 < 128 ? f0 : 256 - f0;
      const s1 = f1 < 128 ? f1 : 256 - f1;
      const s2 = f2 < 128 ? f2 : 256 - f2;
      const s3 = f3 < 128 ? f3 : 256 - f3;
      const s4 = f4 < 128 ? f4 : 256 - f4;
      scores[0] += s0; scores[1] += s1; scores[2] += s2; scores[3] += s3; scores[4] += s4;
      if (f0 === 0) zeros[0]++;
      if (f1 === 0) zeros[1]++;
      if (f2 === 0) zeros[2]++;
      if (f3 === 0) zeros[3]++;
      if (f4 === 0) zeros[4]++;
    }
    let best = prevFilter;
    for (let f = 0; f < 5; f++) {
      if (mode === 'zeros') {
        if (zeros[f] > zeros[best] || (zeros[f] === zeros[best] && scores[f] < scores[best])) best = f;
      } else if (scores[f] < scores[best]) {
        best = f;
      }
    }
    prevFilter = best;
    const outPos = y * (rowBytes + 1);
    out[outPos] = best;
    out.set(temps[best], outPos + 1);
  }
  return out;
}

// ---------------------------------------------------------------- PNG encode
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  out[0] = (data.length >>> 24) & 0xff;
  out[1] = (data.length >>> 16) & 0xff;
  out[2] = (data.length >>> 8) & 0xff;
  out[3] = data.length & 0xff;
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out, 4, 8 + data.length);
  out[8 + data.length] = (crc >>> 24) & 0xff;
  out[9 + data.length] = (crc >>> 16) & 0xff;
  out[10 + data.length] = (crc >>> 8) & 0xff;
  out[11 + data.length] = crc & 0xff;
  return out;
}

function ihdr(width, height, colorType) {
  const d = new Uint8Array(13);
  d[0] = (width >>> 24) & 0xff; d[1] = (width >>> 16) & 0xff; d[2] = (width >>> 8) & 0xff; d[3] = width & 0xff;
  d[4] = (height >>> 24) & 0xff; d[5] = (height >>> 16) & 0xff; d[6] = (height >>> 8) & 0xff; d[7] = height & 0xff;
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace: none
  return d;
}

function assemblePng(width, height, colorType, palette, trns, compressed) {
  const parts = [chunk('IHDR', ihdr(width, height, colorType))];
  if (palette) parts.push(chunk('PLTE', palette));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(8 + total);
  out.set(PNG_SIG, 0);
  let off = 8;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function deflateLevel9(data, strategy) {
  return deflateSync(data, {
    level: 9,
    strategy,
    windowBits: 15,
    memLevel: 8,
  });
}

// Try the fixed filter/strategy trial list on one packed image and return the
// smallest complete PNG. 10 deflates: None/Sub/Up/Avg/Paeth whole-image and
// per-row MSAD with Z_DEFAULT_STRATEGY, plus None/Paeth/per-row-zero-count
// with Z_FILTERED.
function smallestPng(packed, width, height, bpp, colorType, palette, trns) {
  const Z_DEFAULT = zlibConstants.Z_DEFAULT_STRATEGY;
  const Z_FILTERED = zlibConstants.Z_FILTERED;
  let best = null;
  const consider = (filtered, strategy) => {
    const png = assemblePng(width, height, colorType, palette, trns, deflateLevel9(filtered, strategy));
    if (best === null || png.length < best.length) best = png;
  };
  consider(filterFixed(packed, width, height, bpp, 0), Z_DEFAULT);
  consider(filterFixed(packed, width, height, bpp, 0), Z_FILTERED);
  consider(filterFixed(packed, width, height, bpp, 1), Z_DEFAULT);
  consider(filterFixed(packed, width, height, bpp, 2), Z_DEFAULT);
  consider(filterFixed(packed, width, height, bpp, 3), Z_DEFAULT);
  consider(filterFixed(packed, width, height, bpp, 4), Z_DEFAULT);
  consider(filterFixed(packed, width, height, bpp, 4), Z_FILTERED);
  consider(filterPerRow(packed, width, height, bpp, 'msad'), Z_DEFAULT);
  consider(filterPerRow(packed, width, height, bpp, 'zeros'), Z_DEFAULT);
  consider(filterPerRow(packed, width, height, bpp, 'zeros'), Z_FILTERED);
  return best;
}

// ---------------------------------------------------------------- Per image
function encodeImage(rgba, width, height) {
  const pixels = width * height;
  let grey = true;
  let opaque = true;
  const rgbaCounts = new Map();
  const rgbCounts = new Map();
  for (let i = 0; i < pixels; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (rgbaCounts.size <= 256) {
      const key = (r * 0x1000000 + g * 0x10000 + b * 0x100 + a) >>> 0;
      rgbaCounts.set(key, (rgbaCounts.get(key) ?? 0) + 1);
    }
    if (rgbCounts.size <= 256) {
      const key = (r * 0x10000 + g * 0x100 + b) >>> 0;
      rgbCounts.set(key, (rgbCounts.get(key) ?? 0) + 1);
    }
  }
  const distinctRgba = rgbaCounts.size;
  const distinctRgb = rgbCounts.size;

  if (grey) {
    // Grey: type 0 (opaque) or type 4 (with alpha). Pack 1 or 2 bytes/px.
    const colorType = opaque ? 0 : 4;
    const bpp = opaque ? 1 : 2;
    const packed = new Uint8Array(pixels * bpp);
    for (let i = 0; i < pixels; i++) {
      packed[i * bpp] = rgba[i * 4];
      if (!opaque) packed[i * bpp + 1] = rgba[i * 4 + 3];
    }
    return smallestPng(packed, width, height, bpp, colorType, null, null);
  }

  if (distinctRgba <= 256 || (opaque && distinctRgb <= 256)) {
    // Indexed: palette sorted by frequency desc, then RGBA value asc.
    const useRgbaKeys = distinctRgba <= 256;
    const counts = useRgbaKeys ? rgbaCounts : rgbCounts;
    const entries = [...counts.entries()];
    entries.sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0] - b[0];
    });
    const palette = new Uint8Array(entries.length * 3);
    const indexOf = new Map();
    let highestNonOpaque = -1;
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i][0];
      indexOf.set(key, i);
      let r; let g; let b; let a;
      if (useRgbaKeys) {
        r = (key >>> 24) & 0xff; g = (key >>> 16) & 0xff; b = (key >>> 8) & 0xff; a = key & 0xff;
      } else {
        r = (key >>> 16) & 0xff; g = (key >>> 8) & 0xff; b = key & 0xff; a = 255;
      }
      palette[i * 3] = r;
      palette[i * 3 + 1] = g;
      palette[i * 3 + 2] = b;
      if (a !== 255) highestNonOpaque = i;
    }
    const trns = !opaque && useRgbaKeys
      ? (() => {
          const t = new Uint8Array(highestNonOpaque + 1);
          for (let i = 0; i <= highestNonOpaque; i++) {
            const key = entries[i][0];
            t[i] = key & 0xff;
          }
          return t;
        })()
      : null;
    const packed = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      const a = rgba[i * 4 + 3];
      const key = useRgbaKeys
        ? (r * 0x1000000 + g * 0x10000 + b * 0x100 + a) >>> 0
        : (r * 0x10000 + g * 0x100 + b) >>> 0;
      packed[i] = indexOf.get(key);
    }
    return smallestPng(packed, width, height, 1, 3, palette, trns);
  }

  // Truecolour: type 2 (opaque) or type 6 (with alpha).
  const colorType = opaque ? 2 : 6;
  const bpp = opaque ? 3 : 4;
  let packed;
  if (opaque) {
    packed = new Uint8Array(pixels * 3);
    for (let i = 0; i < pixels; i++) {
      packed[i * 3] = rgba[i * 4];
      packed[i * 3 + 1] = rgba[i * 4 + 1];
      packed[i * 3 + 2] = rgba[i * 4 + 2];
    }
  } else {
    packed = rgba;
  }
  return smallestPng(packed, width, height, bpp, colorType, null, null);
}

// ---------------------------------------------------------------- Main
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
