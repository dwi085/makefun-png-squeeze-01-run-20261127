// png-squeeze-01-run-20261127 — a lossless PNG re-encoder that writes each
// 1280x720 RGBA screenshot as the smallest PNG it can, byte for byte exact.
//
// How it squeezes, in order of payoff:
//   1. Colour-type reduction: a palette (type 3) when the image holds at most
//      256 colours, grey (type 0) or grey+alpha (type 4) when every pixel is
//      grey, RGB (type 2) when every pixel is opaque, and a tRNS key when the
//      only non-opaque pixels are one exact colour at alpha 0. A palette
//      image is written in a third of the bytes of its RGBA form or less.
//   2. Per-row filter choice by brute force: for each row, every one of the
//      five PNG filters is weighed by a level-6 zlib run of the row alone,
//      with the 32 KiB written before it as a preset dictionary, and the
//      cheapest is kept. A minimum-sum-of-absolute-values choice and the
//      unfiltered form are also built, and the smaller final file wins —
//      unfiltered sometimes wins outright on smooth photo-like patches.
//   3. zlib level 9 (memLevel 9) for the final stream, with the default and
//      filtered strategies tried on the winner (plus RLE for small streams).
//
// Everything is a fixed amount of work per image: no clock, no randomness,
// no environment reads beyond the input/output directories, so two runs
// produce byte-identical output. Node builtins only; no dependencies.

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32 ---

// PNG's CRC-32 (ISO 3309), table built once at startup.
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------- PNG decode ---

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a bit-depth-8, non-interlaced PNG (colour types 0, 2, 3, 4, 6) to RGBA. */
function decodePng(bytes: Uint8Array): DecodedImage {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
    at += 12 + len;
  }
  const compressed = new Uint8Array(idatLen);
  let off = 0;
  for (const chunk of idat) {
    compressed.set(chunk, off);
    off += chunk.length;
  }
  const raw = inflateSync(compressed);
  const bpp = CHANNELS[colourType];
  const rowBytes = width * bpp;
  if (raw.length !== height * (rowBytes + 1)) throw new Error('IDAT length mismatch');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const row = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    const out = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      out[i] = v;
    }
    prev.set(out);
    // Expand the row's samples to RGBA.
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(out, dst);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = out[x * 3];
        rgba[dst + x * 4 + 1] = out[x * 3 + 1];
        rgba[dst + x * 4 + 2] = out[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = out[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = out[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = out[x * 2 + 1];
      }
    } else {
      // Palette: expand through PLTE, with tRNS alpha where present.
      if (!plte) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = out[x];
        rgba[dst + x * 4] = plte[idx * 3];
        rgba[dst + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[dst + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// -------------------------------------------------------------- analysis ---

interface Analysis {
  opaque: boolean;
  grey: boolean;
  /** Distinct RGBA colours when at most 256, else null. Each entry: [r, g, b, a, count]. */
  colours: Array<[number, number, number, number, number]> | null;
  /** The single transparent value (grey sample, or 0xRRGGBB) when every
   *  non-opaque pixel is that exact colour at alpha 0 and no opaque pixel
   *  shares it; else null. */
  transparentKey: number | null;
  transparentKeyGrey: boolean;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours: Analysis['colours'] = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push([(key >>> 24) & 0xff, (key >>> 16) & 0xff, (key >>> 8) & 0xff, key & 0xff, count]);
    }
  }
  // Transparent key: every non-opaque pixel alpha 0 with one shared value.
  let transparentKey: number | null = null;
  let transparentKeyGrey = false;
  let key = -1;
  let keyIsGrey = true;
  let bad = false;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) {
      bad = true;
      break;
    }
    const v = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) {
      key = v;
      keyIsGrey = rgba[d] === rgba[d + 1] && rgba[d] === rgba[d + 2];
    } else if (key !== v) {
      bad = true;
      break;
    }
  }
  if (!bad && key !== -1) {
    // No opaque pixel may share the key value.
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) {
        bad = true;
        break;
      }
    }
  }
  if (!bad && key !== -1) {
    transparentKey = grey && keyIsGrey ? (key >> 16) & 0xff : key;
    transparentKeyGrey = grey && keyIsGrey;
  }
  return { opaque, grey, colours, transparentKey, transparentKeyGrey };
}

// --------------------------------------------------------------- filters ---

/** Filter one row (bpp bytes per pixel) with the given filter type. */
function filterRow(row: Uint8Array, prev: Uint8Array, bpp: number, filter: number, out: Uint8Array): void {
  const n = row.length;
  if (filter === 0) {
    out.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
}

/** Sum of absolute values of the signed bytes: the PNG spec's filter heuristic. */
function signedSum(bytes: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- planes ---

interface Plane {
  colourType: number;
  bpp: number;
  /** height rows of width*bpp samples, unfiltered. */
  data: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function luminance(r: number, g: number, b: number): number {
  return (r * 299 + g * 587 + b * 114) / 1000;
}

/** A palette plane. `byLuminance` orders entries by luminance, otherwise by
 *  count; fully transparent entries always come first so tRNS stays short. */
function palettePlane(
  width: number,
  height: number,
  rgba: Uint8Array,
  colours: Array<[number, number, number, number, number]>,
  byLuminance: boolean,
): Plane {
  const ordered = colours.slice();
  ordered.sort((p, q) => {
    const pt = p[3] === 0 ? 0 : 1;
    const qt = q[3] === 0 ? 0 : 1;
    if (pt !== qt) return pt - qt;
    if (byLuminance) return luminance(p[0], p[1], p[2]) - luminance(q[0], q[1], q[2]);
    return q[4] - p[4];
  });
  const index = new Map<number, number>();
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    index.set((((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3]) >>> 0), i);
  }
  const data = new Uint8Array(width * height);
  for (let i = 0, d = 0; i < width * height; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    data[i] = index.get(key) as number;
  }
  const plte = new Uint8Array(ordered.length * 3);
  const trnsFull = new Uint8Array(ordered.length);
  for (let i = 0; i < ordered.length; i++) {
    plte[i * 3] = ordered[i][0];
    plte[i * 3 + 1] = ordered[i][1];
    plte[i * 3 + 2] = ordered[i][2];
    trnsFull[i] = ordered[i][3];
  }
  // Trim trailing opaque entries from tRNS.
  let trnsLen = trnsFull.length;
  while (trnsLen > 0 && trnsFull[trnsLen - 1] === 255) trnsLen--;
  const trns = trnsLen > 0 ? trnsFull.subarray(0, trnsLen) : null;
  return { colourType: 3, bpp: 1, data, plte, trns };
}

function greyPlane(width: number, height: number, rgba: Uint8Array, opaque: boolean): Plane {
  const n = width * height;
  if (opaque) {
    const data = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) data[i] = rgba[d];
    return { colourType: 0, bpp: 1, data, plte: null, trns: null };
  }
  const data = new Uint8Array(n * 2);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    data[i * 2] = rgba[d];
    data[i * 2 + 1] = rgba[d + 3];
  }
  return { colourType: 4, bpp: 2, data, plte: null, trns: null };
}

function rgbPlane(
  width: number,
  height: number,
  rgba: Uint8Array,
  opaque: boolean,
  key: number | null,
  keyGrey: boolean,
): Plane {
  const n = width * height;
  if (key !== null && !keyGrey) {
    // One transparent colour: type 2 plus a tRNS key, no alpha channel.
    const data = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      data[i * 3] = rgba[d];
      data[i * 3 + 1] = rgba[d + 1];
      data[i * 3 + 2] = rgba[d + 2];
    }
    const trns = new Uint8Array(6);
    trns[0] = 0;
    trns[1] = (key >> 16) & 0xff;
    trns[2] = 0;
    trns[3] = (key >> 8) & 0xff;
    trns[4] = 0;
    trns[5] = key & 0xff;
    return { colourType: 2, bpp: 3, data, plte: null, trns };
  }
  if (opaque) {
    const data = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      data[i * 3] = rgba[d];
      data[i * 3 + 1] = rgba[d + 1];
      data[i * 3 + 2] = rgba[d + 2];
    }
    return { colourType: 2, bpp: 3, data, plte: null, trns: null };
  }
  const data = new Uint8Array(n * 4);
  data.set(rgba);
  return { colourType: 6, bpp: 4, data, plte: null, trns: null };
}

function greyKeyPlane(width: number, height: number, rgba: Uint8Array, key: number): Plane {
  const n = width * height;
  const data = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) data[i] = rgba[d];
  const trns = new Uint8Array(2);
  trns[0] = 0;
  trns[1] = key & 0xff;
  return { colourType: 0, bpp: 1, data, plte: null, trns };
}

// ------------------------------------------------------ filter selection ---

/** Filter every row of a plane. `mode` is 'minsum' or 'brute'. */
function filterPlane(plane: Plane, width: number, height: number, mode: string): Uint8Array {
  const rowBytes = width * plane.bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const prev = new Uint8Array(rowBytes);
  const scratch: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  // Brute force weighs each filter by a level-1 zlib run over the 32 KiB
  // written before the row; the history is the chosen data so far.
  const TAIL = 32768;
  const history = new Uint8Array(height * (rowBytes + 1));
  let histLen = 0;
  for (let y = 0; y < height; y++) {
    const row = plane.data.subarray(y * rowBytes, (y + 1) * rowBytes);
    let best = 0;
    if (mode === 'brute') {
      for (let f = 0; f < 5; f++) filterRow(row, prev, plane.bpp, f, scratch[f]);
      // Weigh each filter by a level-6 zlib run of the row alone, with the
      // 32 KiB written before it as a preset dictionary: the marginal cost
      // of the row given its history, without recompressing the history.
      const dict = history.subarray(Math.max(0, histLen - TAIL), histLen);
      let bestCost = Infinity;
      const cand = new Uint8Array(rowBytes + 1);
      for (let f = 0; f < 5; f++) {
        cand[0] = f;
        cand.set(scratch[f], 1);
        const cost = deflateSync(cand, { level: 6, dictionary: dict }).length;
        if (cost < bestCost) {
          bestCost = cost;
          best = f;
        }
      }
    } else {
      // Minimum-sum heuristic.
      let bestSum = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(row, prev, plane.bpp, f, scratch[f]);
        const s = signedSum(scratch[f]);
        if (s < bestSum) {
          bestSum = s;
          best = f;
        }
      }
    }
    const at = y * (rowBytes + 1);
    out[at] = best;
    out.set(scratch[best], at + 1);
    history.set(out.subarray(at, at + rowBytes + 1), histLen);
    histLen += rowBytes + 1;
    prev.set(row);
  }
  return out;
}

// ------------------------------------------------------------ PNG writing ---

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writePng(plane: Plane, width: number, height: number, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = plane.colourType;
  const parts: Uint8Array[] = [Uint8Array.from(PNG_SIGNATURE), chunk('IHDR', ihdr)];
  if (plane.plte) parts.push(chunk('PLTE', plane.plte));
  if (plane.trns) parts.push(chunk('tRNS', plane.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------- encode one ---

/** Encode one decoded screenshot; returns the smallest PNG found. */
function encodeImage(img: DecodedImage): Uint8Array {
  const { width, height, rgba } = img;
  const a = analyse(rgba);
  const planes: Plane[] = [];
  if (a.colours) {
    planes.push(palettePlane(width, height, rgba, a.colours, false));
    planes.push(palettePlane(width, height, rgba, a.colours, true));
    if (a.grey) planes.push(greyPlane(width, height, rgba, a.opaque));
  } else if (a.grey) {
    if (a.transparentKey !== null && a.transparentKeyGrey) {
      planes.push(greyKeyPlane(width, height, rgba, a.transparentKey));
    }
    planes.push(greyPlane(width, height, rgba, a.opaque));
  } else {
    planes.push(rgbPlane(width, height, rgba, a.opaque, a.transparentKey, a.transparentKeyGrey));
  }

  let best: Uint8Array | null = null;
  let bestSize = Infinity;
  let bestPlane: Plane | null = null;
  let bestFiltered: Uint8Array | null = null;
  for (const plane of planes) {
    // Candidate filtered forms: brute force, minimum-sum, and unfiltered.
    // Unfiltered sometimes wins outright (smooth photo-like patches), so it
    // is tried for every plane, not only small ones.
    const modes: string[] = ['brute', 'minsum', 'none'];
    for (const mode of modes) {
      let filtered: Uint8Array;
      if (mode === 'none') {
        const rowBytes = width * plane.bpp;
        filtered = new Uint8Array(height * (rowBytes + 1));
        for (let y = 0; y < height; y++) {
          filtered[y * (rowBytes + 1)] = 0;
          filtered.set(plane.data.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
        }
      } else {
        filtered = filterPlane(plane, width, height, mode);
      }
      const overhead = 8 + 25 + (plane.plte ? 12 + plane.plte.length : 0) + (plane.trns ? 12 + plane.trns.length : 0) + 12;
      const compressed = deflateSync(filtered, { level: 9, memLevel: 9 });
      const size = overhead + 12 + compressed.length;
      if (size < bestSize) {
        bestSize = size;
        best = writePng(plane, width, height, compressed);
        bestPlane = plane;
        bestFiltered = filtered;
      }
    }
  }
  if (!best || !bestPlane || !bestFiltered) throw new Error('no encoding produced');
  // Retry the winning filtered stream with the filtered and RLE strategies;
  // keep whichever is smallest. Small streams try both, large ones only
  // filtered, to bound the work.
  const strategies = [zlibConstants.Z_FILTERED];
  if (bestFiltered.length <= 512 * 1024) strategies.push(zlibConstants.Z_RLE);
  for (const strategy of strategies) {
    const compressed = deflateSync(bestFiltered, { level: 9, memLevel: 9, strategy });
    const overhead = 8 + 25 + (bestPlane.plte ? 12 + bestPlane.plte.length : 0) + (bestPlane.trns ? 12 + bestPlane.trns.length : 0) + 12;
    const size = overhead + 12 + compressed.length;
    if (size < bestSize) {
      bestSize = size;
      best = writePng(bestPlane, width, height, compressed);
    }
  }
  return best;
}

// ------------------------------------------------------------------- main ---

for (const id of readdirSync(INPUT_DIR).sort()) {
  try {
    const img = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    const png = encodeImage(img);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
  } catch (err) {
    console.error(id + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}
