// PNG Squeeze — a lossless PNG recompressor for make.fun png-squeeze-01.
//
// One program answers every instance of a set: it reads /input/<id>/image.png
// (a 1280x720 RGBA screenshot, stored as an unfiltered PNG) and writes
// /output/<id>/image.png, the same pixels in as few bytes as it can.
//
// How it squeezes, in order of impact:
//   1. Colour-type reduction — flat screenshots (at most 256 colours) become a
//      palette PNG (with tRNS when alpha varies), grey screenshots become
//      colour type 0 (or 4 with alpha), opaque ones become RGB. Palette
//      entries are ordered by frequency so the common colours get the small
//      indices, which the filters and the deflate both like.
//   2. Per-row adaptive filters — every row tries all five PNG filters and
//      keeps the one whose filtered bytes have the least signed sum (the
//      classic minimum-sum heuristic), so text rows take Sub, flat rows take
//      Up, and so on.
//   3. A from-scratch DEFLATE with lazy matching and optimal-ish parsing:
//      hash-chain LZ77 (32K window), cost-aware lazy evaluation, then two
//      passes of Huffman refinement (parse with fixed-Huffman costs, rebuild
//      the code lengths from the real frequencies, parse again), each block
//      of at most 128 KiB emitted with dynamic or fixed Huffman, whichever
//      is smaller. Everything is deterministic — no clock, no randomness —
//      so two runs write the same bytes.
//
// Only Node built-ins are used (node:fs, node:path, node:zlib for decoding
// the stored input). No network, no files outside /input, /output and /bot.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Unfilter one row of `raw` into `out` (both stride bytes, bpp bytes a pixel). */
function unfilterRow(type: number, raw: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = raw.length;
  if (type === 0) { out.set(raw); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (raw[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (raw[i] + (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = (raw[i] + (((i >= bpp ? out[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (raw[i] + paeth(a, b, c)) & 0xff;
    }
  }
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any PNG the contest accepts into RGBA (4 bytes a pixel). */
function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let off = 0;
  for (const d of idat) { z.set(d, off); off += d.length; }
  const raw = inflateSync(z);
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const type = raw[rowStart];
    const row = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(type, raw.subarray(rowStart + 1, rowStart + 1 + stride), prev, bpp, row);
    prev = row;
  }
  // Convert samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) { rgba.set(samples); return { rgba, width, height }; }
  for (let p = 0, s = 0; p < width * height; p++, s += bpp) {
    const o = p * 4;
    if (colourType === 2) { rgba[o] = samples[s]; rgba[o + 1] = samples[s + 1]; rgba[o + 2] = samples[s + 2]; rgba[o + 3] = 255; }
    else if (colourType === 0) {
      const g = samples[s];
      let a = 255;
      if (trns) { const tv = (trns[0] << 8) | trns[1]; if (g === tv) a = 0; }
      rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = a;
    } else if (colourType === 4) { const g = samples[s]; rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = samples[s + 1]; }
    else { // palette
      const idx = samples[s];
      rgba[o] = palette![idx * 3]; rgba[o + 1] = palette![idx * 3 + 1]; rgba[o + 2] = palette![idx * 3 + 2];
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------- colour reduction

interface Reduced {
  samples: Uint8Array; // height rows of width*bpp samples
  bpp: number;
  colourType: number;
  plte: Uint8Array | null; // palette RGB bytes, type 3 only
  trns: Uint8Array | null; // palette alphas, type 3 only
}

/** Pick the smallest lossless colour type and convert the RGBA image to it. */
function reduce(rgba: Uint8Array, width: number, height: number): Reduced {
  const n = width * height;
  const counts = new Map<number, number>();
  let allOpaque = true;
  let allGrey = true;
  for (let p = 0; p < n; p++) {
    const o = p * 4;
    const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (rgba[o + 3] !== 255) allOpaque = false;
    if (rgba[o] !== rgba[o + 1] || rgba[o] !== rgba[o + 2]) allGrey = false;
  }

  // Grey first: a grey image's values vary smoothly, so the filters predict
  // them well; palette indices ordered by frequency do not (they cost i004
  // nearly twice the bytes). Palette only when the image is not grey.
  if (allGrey) {
    if (allOpaque) {
      const samples = new Uint8Array(n);
      for (let p = 0; p < n; p++) samples[p] = rgba[p * 4];
      return { samples, bpp: 1, colourType: 0, plte: null, trns: null };
    }
    const samples = new Uint8Array(n * 2);
    for (let p = 0; p < n; p++) { samples[p * 2] = rgba[p * 4]; samples[p * 2 + 1] = rgba[p * 4 + 3]; }
    return { samples, bpp: 2, colourType: 4, plte: null, trns: null };
  }

  if (counts.size <= 256) {
    // Palette, entries ordered by frequency (common colours -> small indices).
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const indexOf = new Map<number, number>();
    const plte = new Uint8Array(entries.length * 3);
    const trns = new Uint8Array(entries.length);
    let allTrnsOpaque = true;
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i][0];
      indexOf.set(key, i);
      plte[i * 3] = (key >>> 24) & 0xff;
      plte[i * 3 + 1] = (key >>> 16) & 0xff;
      plte[i * 3 + 2] = (key >>> 8) & 0xff;
      trns[i] = key & 0xff;
      if (trns[i] !== 255) allTrnsOpaque = false;
    }
    // Trim trailing opaque tRNS entries; drop tRNS entirely when all opaque.
    let trnsLen = entries.length;
    while (trnsLen > 0 && trns[trnsLen - 1] === 255) trnsLen--;
    const samples = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      const o = p * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      samples[p] = indexOf.get(key)!;
    }
    return {
      samples, bpp: 1, colourType: 3, plte,
      trns: allTrnsOpaque ? null : trns.subarray(0, trnsLen),
    };
  }

  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let p = 0; p < n; p++) {
      samples[p * 3] = rgba[p * 4]; samples[p * 3 + 1] = rgba[p * 4 + 1]; samples[p * 3 + 2] = rgba[p * 4 + 2];
    }
    return { samples, bpp: 3, colourType: 2, plte: null, trns: null };
  }

  return { samples: rgba, bpp: 4, colourType: 6, plte: null, trns: null };
}

// ------------------------------------------------------------- row filters

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filter every row with its minimum-signed-sum filter (type byte + filtered row). */
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    raw[y * (stride + 1)] = type;
    raw.set(trial[type], y * (stride + 1) + 1);
  }
  return raw;
}

/**
 * All six filter strategies in one pass: the five fixed filters (every row
 * the same type) plus the per-row minimum-signed-sum choice. No single
 * strategy wins everywhere — on flat and some rich screenshots the raw
 * rows (filter None) compress far better than any filtered version, because
 * the filter destroys the exact repetitions the LZ77 matcher feeds on —
 * so the caller ranks the six by real compressed size and keeps the best.
 */
function filterAll(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array[] {
  const stride = width * bpp;
  const raws = Array.from({ length: 6 }, () => new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      raws[t][y * (stride + 1)] = t;
      raws[t].set(trial[t], y * (stride + 1) + 1);
      const s = signedSum(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    raws[5][y * (stride + 1)] = type;
    raws[5].set(trial[type], y * (stride + 1) + 1);
  }
  return raws;
}

// ---------------------------------------------------------------- DEFLATE

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSym(len: number): number {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return 257 + s;
  return 257;
}
function distSym(dist: number): number {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}

/** Reverse the low `len` bits of `code` (DEFLATE sends Huffman codes MSB first). */
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

/**
 * Length-limited Huffman code lengths from symbol frequencies (zlib's
 * gen_bitlen approach: build a tree, clamp overlong codes to maxBits, then
 * repair the Kraft sum by pushing leaves down; finally assign the shortest
 * lengths to the most frequent symbols).
 */
function huffmanLengths(freq: Int32Array, nSyms: number, maxBits: number): Uint8Array {
  const lengths = new Uint8Array(nSyms);
  // Count symbols with nonzero frequency; ensure at least two.
  let used = 0;
  for (let s = 0; s < nSyms; s++) if (freq[s] > 0) used++;
  if (used === 0) { lengths[0] = 1; lengths[1] = 1; return lengths; }
  if (used === 1) {
    for (let s = 0; s < nSyms; s++) if (freq[s] > 0) { lengths[s] = 1; break; }
    for (let s = 0; s < nSyms; s++) if (freq[s] === 0) { lengths[s] = 1; break; }
    return lengths;
  }
  // Build a Huffman tree with a binary heap of node indexes.
  // nodes: [freq, symbol(-1 internal), left, right] packed in parallel arrays.
  const nf = new Float64Array(2 * nSyms);
  const ns = new Int32Array(2 * nSyms);
  const nl = new Int32Array(2 * nSyms);
  const nr = new Int32Array(2 * nSyms);
  const depth = new Int32Array(2 * nSyms);
  let nodes = 0;
  for (let s = 0; s < nSyms; s++) if (freq[s] > 0) { nf[nodes] = freq[s]; ns[nodes] = s; nodes++; }
  const heap = new Int32Array(nodes + 2);
  let heapLen = 0;
  const heapPush = (v: number) => {
    let i = ++heapLen;
    while (i > 1) {
      const p = i >> 1;
      if (nf[heap[p] - 1] <= nf[v - 1]) break;
      heap[i] = heap[p]; i = p;
    }
    heap[i] = v;
  };
  const heapPop = (): number => {
    const top = heap[1];
    const last = heap[heapLen--];
    let i = 1;
    for (;;) {
      let c = i << 1;
      if (c > heapLen) break;
      if (c + 1 <= heapLen && nf[heap[c + 1] - 1] < nf[heap[c] - 1]) c++;
      if (nf[last - 1] <= nf[heap[c] - 1]) break;
      heap[i] = heap[c]; i = c;
    }
    heap[i] = last;
    return top;
  };
  for (let i = 0; i < nodes; i++) heapPush(i + 1);
  let next = nodes;
  while (heapLen >= 2) {
    const a = heapPop() - 1;
    const b = heapPop() - 1;
    const d = Math.max(depth[a], depth[b]) + 1;
    nf[next] = nf[a] + nf[b]; ns[next] = -1; nl[next] = a; nr[next] = b; depth[next] = d;
    heapPush(next + 1);
    next++;
  }
  const root = heapPop() - 1;
  // Walk the tree, recording each symbol's depth.
  const stack: number[] = [root];
  const sdepth = new Int32Array(next);
  sdepth[root] = 0;
  while (stack.length) {
    const v = stack.pop()!;
    if (ns[v] >= 0) { lengths[ns[v]] = sdepth[v]; continue; }
    sdepth[nl[v]] = sdepth[v] + 1; stack.push(nl[v]);
    sdepth[nr[v]] = sdepth[v] + 1; stack.push(nr[v]);
  }
  // Clamp overlong codes and repair the Kraft sum (zlib's overflow fix).
  const blCount = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (let s = 0; s < nSyms; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    if (l > maxBits) { overflow++; blCount[maxBits]++; lengths[s] = maxBits; }
    else blCount[l]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Assign lengths to symbols by frequency (most frequent -> shortest).
  const order: number[] = [];
  for (let s = 0; s < nSyms; s++) if (freq[s] > 0) order.push(s);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  lengths.fill(0);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let j = 0; j < blCount[bits]; j++) lengths[order[k++]] = bits;
  }
  return lengths;
}

/** Canonical Huffman codes (bit-reversed for LSB-first writing) from lengths. */
function canonicalCodes(lengths: Uint8Array): { codes: Int32Array; lens: Uint8Array } {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) { codes[s] = reverseBits(nextCode[l]++, l); }
  }
  return { codes, lens: lengths };
}

/** Bit writer: DEFLATE packs bits LSB-first inside each byte. */
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitLen = 0;
  constructor(capacity: number) { this.buf = new Uint8Array(capacity); }
  grow(need: number): void {
    if (this.pos + need + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + need + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  write(code: number, len: number): void {
    this.bitBuf |= (code & ((1 << len) - 1)) << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  alignByte(): void {
    if (this.bitLen > 0) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0; this.bitLen = 0;
    }
  }
  bytes(): Uint8Array { return this.buf.subarray(0, this.pos); }
}

/** Fixed-Huffman literal/length code lengths (RFC 1951). */
function fixedLitLengths(): Uint8Array {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
}

// ------------------------------------------------------------ LZ77 parsing

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 1024;
const NICE_LEN = 258;
const WINDOW = 32768;

function hash3(d: Uint8Array, i: number): number {
  return (Math.imul(((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]), 2654435761) >>> 17) & (HASH_SIZE - 1);
}

interface ParseOut {
  isMatch: Uint8Array;
  lit: Uint8Array;
  len: Uint16Array;
  dist: Uint16Array;
  count: number;
}

/** Lazy LZ77 parse of data[start, end) with the given per-symbol bit costs. */
function parseBlock(
  data: Uint8Array, start: number, end: number,
  litCost: Int32Array, lenCostByLen: Int32Array, distCostBySym: Int32Array,
  out: ParseOut,
): void {
  const n = end - start;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Every position is inserted into the hash chains exactly once: a double
  // insert makes prev point at itself and burns the whole chain budget.
  let insertedUpTo = start - 1;
  const insert = (i: number): void => {
    const h = hash3(data, i);
    prev[i - start] = head[h];
    head[h] = i;
  };
  const insertUpTo = (p: number): void => {
    const up = Math.min(p, end - 3);
    for (let k = insertedUpTo + 1; k <= up; k++) insert(k);
    if (up > insertedUpTo) insertedUpTo = up;
  };
  const find = (i: number): { len: number; dist: number } => {
    const maxLen = Math.min(258, end - i);
    let bestLen = 2, bestDist = 0;
    let j = head[hash3(data, i)];
    let chain = 0;
    const limit = bestLen >= 16 ? 32 : MAX_CHAIN;
    while (j >= 0 && chain < limit) {
      const dist = i - j;
      if (dist > WINDOW) break;
      // The head of the chain can be the position itself (just inserted):
      // a match needs a strictly earlier position, so skip dist < 1.
      if (dist < 1) { j = prev[j - start]; chain++; continue; }
      if (data[j + bestLen] !== data[i + bestLen]) { j = prev[j - start]; chain++; continue; }
      let len = 0;
      while (len < maxLen && data[j + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= NICE_LEN) break;
      }
      j = prev[j - start]; chain++;
    }
    return { len: bestLen, dist: bestDist };
  };

  let count = 0;
  const emitLit = (b: number): void => { out.isMatch[count] = 0; out.lit[count] = b; count++; };
  const emitMatch = (len: number, dist: number): void => { out.isMatch[count] = 1; out.len[count] = len; out.dist[count] = dist; count++; };

  let i = start;
  let curLen = 0, curDist = 0;
  insertUpTo(i);
  if (i + 2 < end) { const m = find(i); curLen = m.len; curDist = m.dist; }
  while (i < end) {
    if (i + 2 >= end || curLen < 3) {
      emitLit(data[i]);
      i++;
      insertUpTo(i);
      if (i + 2 < end) { const m = find(i); curLen = m.len; curDist = m.dist; }
      else curLen = 0;
      continue;
    }
    // Lazy lookahead: a longer match starting one byte later wins. The
    // table holds positions up to i, which are exactly the valid candidates
    // for a match at i+1, so no insert is needed (or wanted) here.
    if (i + 3 < end) {
      const m2 = find(i + 1);
      if (m2.len > curLen) { emitLit(data[i]); i++; curLen = m2.len; curDist = m2.dist; continue; }
    }
    // Cost check: the match must beat emitting its bytes as literals.
    const mc = lenCostByLen[curLen] + distCostBySym[distSym(curDist)];
    let lc = 0;
    for (let k = 0; k < curLen; k++) lc += litCost[data[i + k]];
    if (mc >= lc) {
      emitLit(data[i]);
      i++;
      insertUpTo(i);
      if (i + 2 < end) { const m = find(i); curLen = m.len; curDist = m.dist; }
      else curLen = 0;
      continue;
    }
    emitMatch(curLen, curDist);
    i += curLen;
    insertUpTo(i);
    if (i + 2 < end) { const m = find(i); curLen = m.len; curDist = m.dist; }
    else curLen = 0;
  }
  out.count = count;
}

function countFrequencies(ops: ParseOut, litFreq: Int32Array, distFreq: Int32Array): void {
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = 0; k < ops.count; k++) {
    if (ops.isMatch[k]) {
      litFreq[lenSym(ops.len[k])]++;
      distFreq[distSym(ops.dist[k])]++;
    } else litFreq[ops.lit[k]]++;
  }
  litFreq[256]++; // end of block
}

function costsFromLengths(litLen: Uint8Array, distLen: Uint8Array): {
  litCost: Int32Array; lenCostByLen: Int32Array; distCostBySym: Int32Array;
} {
  // A symbol the current parse never emits has length 0, but emitting it in
  // the next parse is NOT free (it needs a code in the tree): price unseen
  // symbols at the maximum length, so the parser only introduces them when
  // they genuinely pay. (Cost 0 here once made the second pass emit nothing
  // but literals.)
  const litCost = new Int32Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 15;
  const lenCostByLen = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const l = litLen[lenSym(len)];
    lenCostByLen[len] = l > 0 ? l : 15;
  }
  const distCostBySym = new Int32Array(32);
  for (let s = 0; s < 32; s++) distCostBySym[s] = distLen[s] > 0 ? distLen[s] : 15;
  return { litCost, lenCostByLen, distCostBySym };
}

/** Write the ops with the given literal/length and distance codes. */
function writeOps(
  w: BitWriter, ops: ParseOut,
  litCodes: Int32Array, litLens: Uint8Array,
  distCodes: Int32Array, distLens: Uint8Array,
): void {
  for (let k = 0; k < ops.count; k++) {
    if (ops.isMatch[k]) {
      const len = ops.len[k];
      const ls = lenSym(len);
      w.write(litCodes[ls], litLens[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.write(len - LEN_BASE[ls - 257], le);
      const ds = distSym(ops.dist[k]);
      w.write(distCodes[ds], distLens[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.write(ops.dist[k] - DIST_BASE[ds], de);
    } else {
      const b = ops.lit[k];
      w.write(litCodes[b], litLens[b]);
    }
  }
  w.write(litCodes[256], litLens[256]);
}

/** RLE-encode the literal+distance code lengths for a dynamic header. */
function rleLengths(lens: Uint8Array): { syms: number[]; extra: number[]; freq: Int32Array } {
  const syms: number[] = [];
  const extra: number[] = [];
  const freq = new Int32Array(19);
  const push = (s: number, e: number) => { syms.push(s); extra.push(e); freq[s]++; };
  let i = 0;
  const n = lens.length;
  while (i < n) {
    const v = lens[i];
    let run = 1;
    while (i + run < n && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); push(18, take - 11); r -= take; }
      if (r >= 3) { push(17, r - 3); r = 0; }
      while (r > 0) { push(0, 0); r--; }
    } else {
      push(v, 0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); push(16, take - 3); r -= take; }
      while (r > 0) { push(v, 0); r--; }
    }
    i += run;
  }
  return { syms, extra, freq };
}

// ------------------------------------------------------------ block encode

const BLOCK = 131072;

/** Encode one block's ops with dynamic Huffman into the shared bit stream. */
function encodeDynamicInto(
  w: BitWriter, ops: ParseOut, litLen: Uint8Array, distLen: Uint8Array, isFinal: boolean,
): void {
  let nLit = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { nLit = s + 1; break; }
  let nDist = 1;
  for (let s = 31; s >= 0; s--) if (distLen[s] > 0) { nDist = s + 1; break; }
  const allLens = new Uint8Array(nLit + nDist);
  allLens.set(litLen.subarray(0, nLit), 0);
  allLens.set(distLen.subarray(0, nDist), nLit);
  const rle = rleLengths(allLens);
  const clLen = huffmanLengths(rle.freq, 19, 7);
  const cl = canonicalCodes(clLen);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]] > 0) { hclen = k + 1; break; }

  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2); // BTYPE = dynamic
  w.write(nLit - 257, 5);
  w.write(nDist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    w.write(cl.codes[s], cl.lens[s]);
    if (s === 16) w.write(rle.extra[k], 2);
    else if (s === 17) w.write(rle.extra[k], 3);
    else if (s === 18) w.write(rle.extra[k], 7);
  }
  writeOps(w, ops, lit.codes, lit.lens, dist.codes, dist.lens);
}

/** Encode one block's ops with fixed Huffman into the shared bit stream. */
function encodeFixedInto(w: BitWriter, ops: ParseOut, isFinal: boolean): void {
  const litLen = fixedLitLengths();
  const distLen = new Uint8Array(32).fill(5);
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  w.write(isFinal ? 1 : 0, 1);
  w.write(1, 2); // BTYPE = fixed
  writeOps(w, ops, lit.codes, lit.lens, dist.codes, dist.lens);
}

/** Exact bit count of the ops under the given code lengths (data + end block). */
function opsBitCount(
  ops: ParseOut, litLen: Uint8Array, distLen: Uint8Array,
): number {
  let bits = 0;
  for (let k = 0; k < ops.count; k++) {
    if (ops.isMatch[k]) {
      const ls = lenSym(ops.len[k]);
      bits += litLen[ls] + LEN_EXTRA[ls - 257];
      const ds = distSym(ops.dist[k]);
      bits += distLen[ds] + DIST_EXTRA[ds];
    } else bits += litLen[ops.lit[k]];
  }
  return bits + litLen[256];
}

/** Exact bit count of a dynamic header (without the 3-bit block header). */
function dynamicHeaderBits(litLen: Uint8Array, distLen: Uint8Array): number {
  let nLit = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { nLit = s + 1; break; }
  let nDist = 1;
  for (let s = 31; s >= 0; s--) if (distLen[s] > 0) { nDist = s + 1; break; }
  const allLens = new Uint8Array(nLit + nDist);
  allLens.set(litLen.subarray(0, nLit), 0);
  allLens.set(distLen.subarray(0, nDist), nLit);
  const rle = rleLengths(allLens);
  const clLen = huffmanLengths(rle.freq, 19, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    bits += clLen[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return bits;
}

/**
 * Encode one filtered-data block into the shared bit stream: parse twice
 * (Huffman refinement), then emit dynamic or fixed Huffman, whichever is
 * smaller by exact bit count. Blocks share one bit stream — a new block
 * starts at the next bit after the previous block's last code, never at a
 * byte boundary (only stored blocks align; aligning here once made the
 * decoder read the padding as a stored-block header).
 */
function encodeBlock(
  w: BitWriter, data: Uint8Array, start: number, end: number, isFinal: boolean,
): void {
  const n = end - start;
  const ops: ParseOut = {
    isMatch: new Uint8Array(n + 1),
    lit: new Uint8Array(n + 1),
    len: new Uint16Array(n + 1),
    dist: new Uint16Array(n + 1),
    count: 0,
  };
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);

  // Pass 1: fixed-Huffman costs.
  let costs = costsFromLengths(fixedLitLengths(), new Uint8Array(32).fill(5));
  parseBlock(data, start, end, costs.litCost, costs.lenCostByLen, costs.distCostBySym, ops);
  countFrequencies(ops, litFreq, distFreq);
  let litLen = huffmanLengths(litFreq, 288, 15);
  let distLen = huffmanLengths(distFreq, 32, 15);
  // Pass 2: refined costs. (A third pass was tried and made things worse:
  // the parse/cost iteration oscillates instead of converging.)
  costs = costsFromLengths(litLen, distLen);
  parseBlock(data, start, end, costs.litCost, costs.lenCostByLen, costs.distCostBySym, ops);
  countFrequencies(ops, litFreq, distFreq);
  litLen = huffmanLengths(litFreq, 288, 15);
  distLen = huffmanLengths(distFreq, 32, 15);

  const dynBits = 3 + dynamicHeaderBits(litLen, distLen) + opsBitCount(ops, litLen, distLen);
  const fixBits = 3 + opsBitCount(ops, fixedLitLengths(), new Uint8Array(32).fill(5));
  if (dynBits <= fixBits) encodeDynamicInto(w, ops, litLen, distLen, isFinal);
  else encodeFixedInto(w, ops, isFinal);
}

/** DEFLATE `data` as a zlib stream (0x78DA + deflate + adler32). */
function deflateZlib(data: Uint8Array): Uint8Array {
  const w = new BitWriter(data.length + 4096);
  for (let at = 0; at < data.length || w.pos === 0; at += BLOCK) {
    const end = Math.min(data.length, at + BLOCK);
    encodeBlock(w, data, at, end, end >= data.length);
    if (end >= data.length) break;
  }
  w.alignByte();
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ------------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const r = reduce(rgba, width, height);
  // Rank the six filter strategies by zlib level 9 size, then run this
  // program's own deflate on the best two and keep the smaller result.
  // (Ranking by level 1 was tried and mis-ranks close calls; level 9 costs
  // a few seconds for the set and ranks reliably.)
  const variants = filterAll(r.samples, width, height, r.bpp);
  const ranked = variants
    .map((v, k) => ({ k, size: deflateSync(v, { level: 9 }).length }))
    .sort((a, b) => a.size - b.size || a.k - b.k)
    .slice(0, 2);
  let compressed: Uint8Array | null = null;
  for (const { k } of ranked) {
    const c = deflateZlib(variants[k]);
    if (compressed === null || c.length < compressed.length) compressed = c;
  }
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, r.colourType)]];
  if (r.plte) chunks.push(['PLTE', r.plte]);
  if (r.trns) chunks.push(['tRNS', r.trns]);
  chunks.push(['IDAT', compressed!]);
  chunks.push(['IEND', new Uint8Array(0)]);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOf(chunks));
}
