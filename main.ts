// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For every instance in the input directory it reads image.png, decodes it to
// RGBA, and writes the same image back as the smallest PNG it can build with
// Node's zlib alone:
//   - the cheapest colour type that holds the image exactly (palette when the
//     image has at most 256 colours, grey / grey+alpha when every pixel is
//     grey, RGB when every pixel is opaque, a tRNS key when exactly one colour
//     is transparent and the rest are opaque, RGBA otherwise), with the
//     palette tried in more than one order;
//   - per-row filters chosen by two different cost models (the PNG spec's
//     minimum-sum-of-absolute-differences, and the filtered row's byte
//     entropy), plus fixed-filter passes;
//   - every candidate actually deflated at zlib level 9 under more than one
//     strategy, the smallest finished file kept.
// The candidate list depends only on the image's own features (never on the
// clock), so two runs over the same set produce byte-identical output.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ PNG out */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngFile(width, height, colourType, extraChunks, zlibStream) {
  const parts = [SIGNATURE, chunk('IHDR', ihdr(width, height, colourType)), ...extraChunks, chunk('IDAT', zlibStream), chunk('IEND', new Uint8Array(0))];
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/* ----------------------------------------------------------------- PNG in */

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any PNG the contest format allows into an RGBA buffer. */
function decodePng(bytes) {
  let pos = 8;
  let width = 0, height = 0, colourType = 6;
  let palette = null, trns = null;
  const idat = [];
  while (pos < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos).getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(bytes.buffer, bytes.byteOffset + pos + 8);
      width = v.getUint32(0); height = v.getUint32(4); colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const zdata = new Uint8Array(total);
  let at = 0;
  for (const d of idat) { zdata.set(d, at); at += d.length; }
  const raw = inflateSync(zdata);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const off = y * (stride + 1);
    const f = raw[off];
    for (let i = 0; i < stride; i++) {
      const x = raw[off + 1 + i];
      const a = i >= ch ? row[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let val;
      if (f === 0) val = x;
      else if (f === 1) val = x + a;
      else if (f === 2) val = x + b;
      else if (f === 3) val = x + ((a + b) >> 1);
      else val = x + paeth(a, b, c);
      row[i] = val & 0xff;
    }
    for (let px = 0; px < width; px++) {
      const s = px * ch, d = (y * width + px) * 4;
      if (colourType === 6) { rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = row[s + 3]; }
      else if (colourType === 2) { rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = 255; }
      else if (colourType === 0) {
        const g = row[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
        rgba[d + 3] = trns && g === (trns[0] * 256 + trns[1]) ? 0 : 255;
        if (trns && g === trns[1] && trns[0] === 0) rgba[d + 3] = 0;
      } else if (colourType === 4) { const g = row[s]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = row[s + 1]; }
      else if (colourType === 3) {
        const idx = row[s];
        rgba[d] = palette[idx * 3]; rgba[d + 1] = palette[idx * 3 + 1]; rgba[d + 2] = palette[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(row);
  }
  return { rgba, width, height };
}

/* ---------------------------------------------------------------- filters */

/** Filter one row. out receives the filtered bytes (without the filter byte). */
function filterRowInto(kind, row, prev, bpp, out) {
  const n = row.length;
  if (kind === 0) { out.set(row); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred;
    if (kind === 1) pred = a;
    else if (kind === 2) pred = b;
    else if (kind === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
}

const LOG2 = new Float64Array(4096);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);

/** Cost of a filtered row under the entropy model: maximise sum count*log2(count). */
function entropyScore(buf) {
  const counts = new Int32Array(256);
  for (let i = 0; i < buf.length; i++) counts[buf[i]]++;
  let s = 0;
  for (let b = 0; b < 256; b++) { const c = counts[b]; if (c > 1) s += c * LOG2[c]; }
  return s;
}

/** Cost under the PNG spec's minimum-sum heuristic (signed bytes). */
function msadScore(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) { const b = buf[i]; s += b < 128 ? b : 256 - b; }
  return s;
}

/** Cost under the pairs model: fewer distinct adjacent byte pairs is better. */
function pairsScore(buf) {
  const seen = new Uint8Array(65536);
  let distinct = 0;
  for (let i = 0; i + 1 < buf.length; i++) {
    const k = buf[i] * 256 + buf[i + 1];
    if (!seen[k]) { seen[k] = 1; distinct++; }
  }
  return -distinct;
}

/**
 * Build the filtered stream for a whole image whose rows are `rows`
 * (height Uint8Arrays of stride bytes), choosing each row's filter by `mode`:
 * 'msad' | 'entropy' | 'pairs' | a fixed filter number 0..4.
 */
function filteredStream(rows, bpp, mode) {
  const height = rows.length;
  const stride = rows[0].length;
  const out = new Uint8Array(height * (stride + 1));
  const scratch = new Uint8Array(stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    const off = y * (stride + 1);
    let kind;
    if (typeof mode === 'number') kind = mode;
    else {
      let best = -Infinity, bestKind = 0;
      for (let f = 0; f <= 4; f++) {
        filterRowInto(f, row, prev, bpp, scratch);
        const score = mode === 'entropy' ? entropyScore(scratch) : mode === 'pairs' ? pairsScore(scratch) : -msadScore(scratch);
        if (score > best) { best = score; bestKind = f; }
      }
      kind = bestKind;
    }
    out[off] = kind;
    filterRowInto(kind, row, prev, bpp, out.subarray(off + 1, off + 1 + stride));
    prev = row;
  }
  return out;
}

/* -------------------------------------------------------------- candidates */

function splitRows(data, width, height, ch) {
  const stride = width * ch;
  const rows = [];
  for (let y = 0; y < height; y++) rows.push(data.subarray(y * stride, (y + 1) * stride));
  return rows;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = (rgba[d] * 256 + rgba[d + 1]) * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let transparentColours = 0, transparentKey = -1;
  if (!many) {
    for (const key of counts.keys()) {
      if (key % 256 !== 255) { transparentColours++; transparentKey = key; }
    }
  }
  /* A tRNS key is only safe when no other colour shares the transparent
     colour's RGB with a different alpha (tRNS would hide those pixels too). */
  let trnsSafe = false;
  if (transparentColours === 1 && transparentKey % 256 === 0) {
    const rgbOfKey = (transparentKey - (transparentKey % 256)) / 256;
    trnsSafe = true;
    for (const key of counts.keys()) {
      if (key !== transparentKey && (key - (key % 256)) / 256 === rgbOfKey) { trnsSafe = false; break; }
    }
  }
  return { opaque, grey, counts: many ? null : counts, transparentColours, transparentKey, trnsSafe, pixels: n };
}

function deflate(data, strategy) {
  return deflateSync(data, { level: 9, memLevel: 9, strategy });
}

function tryCandidate(best, width, height, colourType, extraChunks, stream, strategies) {
  for (const strategy of strategies) {
    const z = deflate(stream, strategy);
    const file = pngFile(width, height, colourType, extraChunks, z);
    if (!best || file.length < best.length) best = file;
  }
  return best;
}

/**
 * Merge filtered streams of the SAME pixel encoding block by block: for each
 * block of rows, keep the block from the stream whose bytes deflate smallest
 * on their own. Filters are per-row, so blocks from different streams combine
 * into one valid stream; the final deflate then runs over the merged whole.
 * (A context-carrying variant of this merge was tried and measured worse on
 * the practice set, so the plain block cost is what ships.)
 */
function blockMerge(streams, stride) {
  const rowBytes = stride + 1;
  const totalRows = streams[0].length / rowBytes;
  const BLOCK = 45;
  const out = new Uint8Array(streams[0].length);
  for (let y0 = 0; y0 < totalRows; y0 += BLOCK) {
    const rowsHere = Math.min(BLOCK, totalRows - y0);
    let bestStream = streams[0], bestCost = Infinity;
    for (const s of streams) {
      const block = s.subarray(y0 * rowBytes, (y0 + rowsHere) * rowBytes);
      const cost = deflateSync(block, { level: 9, memLevel: 9 }).length;
      if (cost < bestCost) { bestCost = cost; bestStream = s; }
    }
    out.set(bestStream.subarray(y0 * rowBytes, (y0 + rowsHere) * rowBytes), y0 * rowBytes);
  }
  return out;
}

/**
 * Screen one pixel encoding: one filtered stream per mode, each deflated
 * under `strategies`, plus the block-merged stream when there are several.
 */
function screenStreams(best, width, height, colourType, extraChunks, rows, bpp, modes, strategies) {
  const streams = modes.map((m) => filteredStream(rows, bpp, m));
  for (const s of streams) best = tryCandidate(best, width, height, colourType, extraChunks, s, strategies);
  if (streams.length >= 2) {
    const merged = blockMerge(streams, rows[0].length);
    best = tryCandidate(best, width, height, colourType, extraChunks, merged, [constants.Z_DEFAULT_STRATEGY]);
  }
  return best;
}

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const DEF = constants.Z_DEFAULT_STRATEGY, FILT = constants.Z_FILTERED, RLE = constants.Z_RLE;
  let best = null;

  const rowsCache = {};
  const rowsOf = (ch, data) => splitRows(data, width, height, ch);

  /* Palette path (at most 256 colours). */
  if (info.counts) {
    const entries = [...info.counts.entries()]; // [key, count]
    const lumOf = (key) => {
      const rgb = (key - (key % 256)) / 256;
      return 0.299 * Math.floor(rgb / 65536) + 0.587 * (Math.floor(rgb / 256) % 256) + 0.114 * (rgb % 256);
    };
    const orders = {
      freq: [...entries].sort((a, b) => (a[0] % 256) - (b[0] % 256) || b[1] - a[1]),
      seen: entries,
      lum: [...entries].sort((a, b) => (a[0] % 256) - (b[0] % 256) || lumOf(a[0]) - lumOf(b[0]))
    };
    const orderModes = { freq: ['entropy', 'msad', 'pairs', 0], seen: ['entropy', 'pairs'], lum: ['entropy', 0] };
    for (const orderName of ['freq', 'seen', 'lum']) {
      const order = orders[orderName];
      const indexOf = new Map();
      order.forEach(([key], i) => indexOf.set(key, i));
      const plte = new Uint8Array(order.length * 3);
      const alphas = [];
      order.forEach(([key], i) => {
        const a = key % 256;
        const rgb = (key - a) / 256;
        const b = rgb % 256, g = Math.floor(rgb / 256) % 256, r = Math.floor(rgb / 65536);
        plte[i * 3] = r; plte[i * 3 + 1] = g; plte[i * 3 + 2] = b;
        alphas.push(a);
      });
      let lastAlpha = alphas.length - 1;
      while (lastAlpha >= 0 && alphas[lastAlpha] === 255) lastAlpha--;
      const extra = [chunk('PLTE', plte)];
      if (lastAlpha >= 0) extra.push(chunk('tRNS', Uint8Array.from(alphas.slice(0, lastAlpha + 1))));
      const idx = new Uint8Array(info.pixels);
      for (let p = 0, d = 0; p < info.pixels; p++, d += 4) {
        const key = (rgba[d] * 256 + rgba[d + 1]) * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
        idx[p] = indexOf.get(key);
      }
      const rows = rowsOf(1, idx);
      best = screenStreams(best, width, height, 3, extra, rows, 1, orderModes[orderName], [DEF]);
      if (orderName === 'freq') {
        best = tryCandidate(best, width, height, 3, extra, filteredStream(rows, 1, 0), [RLE]);
      }
    }
  }

  /* Grey paths. */
  if (info.grey) {
    const g = new Uint8Array(info.pixels);
    for (let p = 0, d = 0; p < info.pixels; p++, d += 4) g[p] = rgba[d];
    if (info.opaque || (info.counts && info.transparentColours === 1 && info.trnsSafe)) {
      const extra = [];
      if (info.counts && info.transparentColours === 1) {
        const key = info.transparentKey;
        const a = key % 256;
        if (a === 0) {
          const rgb = (key - a) / 256;
          const gv = Math.floor(rgb / 65536);
          const t = new Uint8Array(2);
          t[0] = 0; t[1] = gv;
          extra.push(chunk('tRNS', t));
        }
      }
      const rows = rowsOf(1, g);
      best = screenStreams(best, width, height, 0, extra, rows, 1, ['entropy', 'msad', 'pairs', 0, 2, 4], [DEF]);
      best = tryCandidate(best, width, height, 0, extra, filteredStream(rows, 1, 'entropy'), [FILT]);
    }
    if (!info.opaque && !(info.counts && info.transparentColours === 1 && info.trnsSafe)) {
      const ga = new Uint8Array(info.pixels * 2);
      for (let p = 0, d = 0; p < info.pixels; p++, d += 4) { ga[p * 2] = rgba[d]; ga[p * 2 + 1] = rgba[d + 3]; }
      const rows = rowsOf(2, ga);
      best = screenStreams(best, width, height, 4, [], rows, 2, ['entropy', 'msad', 'pairs', 4], [DEF]);
    }
  }

  /* RGB / RGBA paths (skipped when a palette can hold the image: palette is
     never worse in raw size and the screen above already covers it). */
  if (!info.counts) {
    if (info.opaque) {
      const rgb = new Uint8Array(info.pixels * 3);
      for (let p = 0, d = 0; p < info.pixels; p++, d += 4) { rgb[p * 3] = rgba[d]; rgb[p * 3 + 1] = rgba[d + 1]; rgb[p * 3 + 2] = rgba[d + 2]; }
      const rows = rowsOf(3, rgb);
      best = screenStreams(best, width, height, 2, [], rows, 3, ['entropy', 'msad', 'pairs', 0, 4], [DEF]);
      best = tryCandidate(best, width, height, 2, [], filteredStream(rows, 3, 'entropy'), [FILT]);
    } else if (info.counts === null) {
      const rows = rowsOf(4, rgba);
      best = screenStreams(best, width, height, 6, [], rows, 4, ['entropy', 'msad', 'pairs', 0, 4], [DEF]);
      best = tryCandidate(best, width, height, 6, [], filteredStream(rows, 4, 'entropy'), [FILT]);
    }
  }

  /* RGB + tRNS: exactly one transparent colour, everything else opaque, and
     too many colours for a palette is impossible here (counts non-null), so
     this path complements the palette screen for colour images. */
  if (info.counts && info.transparentColours === 1 && info.trnsSafe && !info.grey) {
    const key = info.transparentKey;
    const a = key % 256;
    if (a === 0) {
      const rgb = new Uint8Array(info.pixels * 3);
      for (let p = 0, d = 0; p < info.pixels; p++, d += 4) { rgb[p * 3] = rgba[d]; rgb[p * 3 + 1] = rgba[d + 1]; rgb[p * 3 + 2] = rgba[d + 2]; }
      const rgbKey = (key - a) / 256;
      const b = rgbKey % 256, gch = Math.floor(rgbKey / 256) % 256, r = Math.floor(rgbKey / 65536);
      const t = new Uint8Array(6);
      t[1] = r; t[3] = gch; t[5] = b;
      const rows = rowsOf(3, rgb);
      best = tryCandidate(best, width, height, 2, [chunk('tRNS', t)], filteredStream(rows, 3, 'entropy'), [DEF]);
    }
  }

  if (!best) {
    /* Fallback (cannot happen for valid inputs): RGBA, Paeth everywhere. */
    const rows = rowsOf(4, rgba);
    best = tryCandidate(null, width, height, 6, [], filteredStream(rows, 4, 4), [DEF]);
  }
  return best;
}

/* -------------------------------------------------------------------- main */

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(readFileSync(join(I, id, 'image.png')));
  const out = squeeze(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
