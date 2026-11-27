// png-squeeze-01 entry: rewrite each 1280x720 RGBA screenshot as the smallest lossless PNG we can make.
//
// How it works, per image:
//   1. Decode the stored input PNG to RGBA (own decoder below).
//   2. Analyse the pixels: all-opaque? all-grey? at most 256 colours? one fully transparent colour?
//   3. Build every exact representation ("form"): palette (three deterministic orderings) when the image has
//      at most 256 colours, grey / grey+alpha, RGB / RGBA, and the tRNS-key forms (one transparent colour
//      keyed instead of an alpha channel) when they hold the image exactly.
//   4. Screen each form against filter choices (fixed 0-4, per-row minimum-sum, per-row fewest-pairs) with
//      zlib level 6; keep the best forms.
//   5. For the best forms, choose each row's filter by brute force: every filter's row is deflated after the
//      32 KiB written before it and the smallest is kept.
//   6. Compress the finalists with zlib level 9 and with an own optimal-parsing deflate (LZ77 hash chains,
//      dynamic-programming parse under iterated Huffman costs, length-limited Huffman by package-merge,
//      per-block dynamic/fixed choice) and keep the smallest stream overall. The zlib-9 stream is always a
//      candidate, so the result is never worse than zlib 9 on the best filtered data found.
//
// Deterministic by construction: no clock, no randomness, no environment reads; the search budgets are fixed
// functions of the input size, so two runs on the same set write byte-identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- checksums ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode (bit depth 8, colour types 0/2/3/4/6, no interlace) ----------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilterRow(type, row, prev, bpp, out) {
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
    let v = row[i];
    if (type === 1) v += left;
    else if (type === 2) v += up;
    else if (type === 3) v += (left + up) >> 1;
    else if (type === 4) v += paeth(left, up, upLeft);
    out[i] = v & 0xff;
  }
}

function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idatParts));
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(raw[rowAt], raw.subarray(rowAt + 1, rowAt + 1 + stride), prev, ch, out);
    prev = out;
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? null : [trns[1], trns[3], trns[5]];
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key !== null && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // palette
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------- PNG encode ----------

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOfForm(width, height, form, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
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

// ---------- filters ----------

function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
    let v = cur[i];
    if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else if (type === 4) v -= paeth(left, up, upLeft);
    out[i] = v & 0xff;
  }
}

/** The PNG spec's minimum-sum cost: sum of absolute values of bytes read as signed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] < 128 ? row[i] : 256 - row[i];
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/** Filtered raw data (each row behind its filter byte) for a fixed type or a per-row heuristic. */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = choice === 'minsum' ? signedSum(trial[t].subarray(1)) : pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** Per-row brute force: each filter's row deflated after the rows written before it; the smallest is kept. */
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const dictBytes = Math.min(32768, 4 * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - dictBytes), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- image analysis and forms ----------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(c, 1);
          firstSeen.set(c, i);
        }
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: firstSeen.get(c) };
      });
  return { opaque, grey, colours };
}

/** The single fully-transparent colour keyable by tRNS (all other pixels opaque), or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
    if (!grey && colours.length <= 200) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- optimal-parsing deflate ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSymbol(len) {
  let s = 28;
  while (s > 0 && LEN_BASE[s] > len) s--;
  return s;
}

function distSymbol(dist) {
  let s = 29;
  while (s > 0 && DIST_BASE[s] > dist) s--;
  return s;
}

/** Length-limited Huffman code lengths by package-merge. freqs: array-like; returns Uint8Array of lengths. */
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const leaves = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) leaves.push({ f: freqs[i], sym: i, pack: null });
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].sym] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.f - b.f || a.sym - b.sym);
  let level = leaves;
  const levels = [leaves];
  for (let d = 1; d < maxBits; d++) {
    const packages = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      packages.push({ f: level[i].f + level[i + 1].f, sym: -1, pack: [level[i], level[i + 1]] });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packages.length || b < leaves.length) {
      if (b >= leaves.length || (a < packages.length && packages[a].f <= leaves[b].f)) merged.push(packages[a++]);
      else merged.push(leaves[b++]);
    }
    levels.push(merged);
    level = merged;
  }
  const take = 2 * (leaves.length - 1);
  const count = (node) => {
    if (node.pack === null) lengths[node.sym]++;
    else {
      count(node.pack[0]);
      count(node.pack[1]);
    }
  };
  for (let i = 0; i < take && i < level.length; i++) count(level[i]);
  return lengths;
}

/** Canonical Huffman codes from lengths: returns {codes: Uint32Array (bit-reversed for LSB writing), lengths}. */
function canonicalCodes(lengths) {
  const maxBits = 15;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] === 0) continue;
    let c = nextCode[lengths[i]]++;
    // reverse bits for LSB-first writing
    let r = 0;
    for (let b = 0; b < lengths[i]; b++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    codes[i] = r;
  }
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, bits) {
    this.acc |= value << this.nbits;
    this.nbits += bits;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Precompute LZ77 match candidates for every position with hash chains.
 * Returns {len: Int32Array (longest match length, 0 if <3), dist: Int32Array,
 *          len2: Int32Array (length of the nearest match), dist2: Int32Array}.
 */
function findMatches(data, maxChain) {
  const n = data.length;
  const len = new Int32Array(n);
  const dist = new Int32Array(n);
  const len2 = new Int32Array(n);
  const dist2 = new Int32Array(n);
  if (n < 3) return { len, dist, len2, dist2 };
  const HASH_BITS = 16;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dv = new DataView(data.buffer, data.byteOffset, data.length);
  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1);
  let prevLen = 0;
  let prevDist = 0;
  for (let i = 0; i + 2 < n; i++) {
    const h = hashAt(i);
    let cand = head[h];
    // Match inheritance: a match of length L at i-1 with distance d gives a match of length L-1 at i
    // with the same distance, so the chain only has to beat that.
    let bestLen = prevLen > 0 ? prevLen - 1 : 0;
    let bestDist = bestLen >= 3 ? prevDist : 0;
    if (bestLen < 3) bestLen = 0;
    let nearLen = 0;
    let nearDist = 0;
    let chain = maxChain;
    const maxLen = Math.min(258, n - i);
    if (bestLen > maxLen) bestLen = maxLen;
    while (cand >= 0 && chain-- > 0) {
      const d = i - cand;
      if (d > 32768) break;
      // quick reject: byte at bestLen must match (skipped while the nearest match is still unknown)
      if (nearLen === 0 || bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        let l = 0;
        while (l + 4 <= maxLen && dv.getUint32(cand + l, true) === dv.getUint32(i + l, true)) l += 4;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          if (nearLen === 0) {
            nearLen = l;
            nearDist = d;
          }
          if (l > bestLen) {
            bestLen = l;
            bestDist = d;
            if (l >= maxLen) break;
            if (l >= 128) chain = Math.min(chain, 4);
            else if (l >= 64) chain = Math.min(chain, 8);
            else if (l >= 32) chain = Math.min(chain, 16);
            else if (l >= 16) chain = Math.min(chain, 32);
          }
        }
      }
      cand = prev[cand];
    }
    len[i] = bestLen;
    dist[i] = bestDist;
    len2[i] = nearLen;
    dist2[i] = nearDist;
    prevLen = bestLen;
    prevDist = bestDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist, len2, dist2 };
}

/**
 * Optimal parse under the given per-symbol bit costs.
 * litCost: Float64Array(288) bit cost of each litlen symbol (incl. extra bits handled separately),
 * distCost: Float64Array(30). Returns symbol arrays {sym, sdist, slen} where sym is a literal byte or
 * a length symbol 257..285, sdist the distance symbol (or -1), slen the match length.
 */
function optimalParse(data, matches, litCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n);
  const choiceDist = new Int32Array(n);
  // cost of a match of length L with distance symbol ds (excluding cost[i+L])
  const lenCostOf = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymbol(L);
    lenCostOf[L] = litCost[257 + s] + LEN_EXTRA[s];
  }
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0;
    let bd = 0;
    const ml = matches.len[i];
    if (ml >= 3) {
      const d1 = matches.dist[i];
      const dc1 = distCost[distSymbol(d1)] + DIST_EXTRA[distSymbol(d1)];
      const top = Math.min(ml, n - i);
      // Every length up to 16, then only length-symbol boundaries and the full length: past 16 the
      // length cost changes only at those boundaries, so the skipped lengths are near-duplicates.
      const small = Math.min(top, 16);
      for (let L = 3; L <= small; L++) {
        const c = lenCostOf[L] + dc1 + cost[i + L];
        if (c < best) {
          best = c;
          bl = L;
          bd = d1;
        }
      }
      if (top > 16) {
        for (let s = 0; s < 29; s++) {
          const L = LEN_BASE[s];
          if (L <= 16 || L >= top) continue;
          const c = lenCostOf[L] + dc1 + cost[i + L];
          if (c < best) {
            best = c;
            bl = L;
            bd = d1;
          }
        }
        const c = lenCostOf[top] + dc1 + cost[i + top];
        if (c < best) {
          best = c;
          bl = top;
          bd = d1;
        }
      }
      const nl = matches.len2[i];
      const d2 = matches.dist2[i];
      if (nl >= 3 && d2 !== d1) {
        const dc2 = distCost[distSymbol(d2)] + DIST_EXTRA[distSymbol(d2)];
        if (dc2 < dc1) {
          const top2 = Math.min(nl, n - i);
          const small2 = Math.min(top2, 16);
          for (let L = 3; L <= small2; L++) {
            const c = lenCostOf[L] + dc2 + cost[i + L];
            if (c < best) {
              best = c;
              bl = L;
              bd = d2;
            }
          }
          if (top2 > 16) {
            const c = lenCostOf[top2] + dc2 + cost[i + top2];
            if (c < best) {
              best = c;
              bl = top2;
              bd = d2;
            }
          }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  const sym = [];
  const sdist = [];
  const slen = [];
  for (let i = 0; i < n; ) {
    const L = choiceLen[i];
    if (L === 0) {
      sym.push(data[i]);
      sdist.push(-1);
      slen.push(0);
      i++;
    } else {
      sym.push(257 + lenSymbol(L));
      sdist.push(distSymbol(choiceDist[i]));
      slen.push(L);
      // store the raw distance in a parallel way: reuse sdist slot sign trick is ugly; keep separate array below
      i += L;
    }
  }
  // second pass to recover raw distances in order
  const rawDist = new Int32Array(sym.length);
  let k = 0;
  for (let i = 0; i < n; ) {
    const L = choiceLen[i];
    rawDist[k++] = L === 0 ? 0 : choiceDist[i];
    i += L === 0 ? 1 : L;
  }
  return { sym: Int32Array.from(sym), sdist: Int32Array.from(sdist), slen: Int32Array.from(slen), rawDist };
}

function fixedLitLengths() {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}

function fixedDistLengths() {
  return new Uint8Array(32).fill(5);
}

/** Exact bit size of a dynamic-Huffman header for the given code lengths, plus the RLE plan. */
function dynamicHeader(litLen, distLen) {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // RLE
  const rle = []; // {sym, extra, ebits}
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(138, left);
        rle.push({ sym: 18, extra: take - 11, ebits: 7 });
        left -= take;
      }
      if (left >= 3) {
        rle.push({ sym: 17, extra: left - 3, ebits: 3 });
        left = 0;
      }
      while (left-- > 0) rle.push({ sym: 0, extra: 0, ebits: 0 });
    } else {
      rle.push({ sym: v, extra: 0, ebits: 0 });
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(6, left);
        rle.push({ sym: 16, extra: take - 3, ebits: 2 });
        left -= take;
      }
      while (left-- > 0) rle.push({ sym: v, extra: 0, ebits: 0 });
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const r of rle) bits += clLen[r.sym] + r.ebits;
  return { hlit, hdist, hclen, rle, clLen, bits };
}

/** Bit size of one block's symbols under the given code lengths (data only, no header). */
function blockDataBits(parsed, from, to, litLen, distLen) {
  let bits = litLen[256];
  for (let k = from; k < to; k++) {
    const s = parsed.sym[k];
    bits += litLen[s];
    if (s >= 257) {
      bits += LEN_EXTRA[s - 257];
      const ds = parsed.sdist[k];
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  return bits;
}

function writeBlock(bw, parsed, from, to, isFinal, litLen, distLen, header) {
  if (header === null) {
    // fixed Huffman
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(1, 2);
  } else {
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2);
    bw.write(header.hlit - 257, 5);
    bw.write(header.hdist - 1, 5);
    bw.write(header.hclen - 4, 4);
    for (let i = 0; i < header.hclen; i++) bw.write(header.clLen[CL_ORDER[i]], 3);
    const clCodes = canonicalCodes(header.clLen);
    for (const r of header.rle) {
      bw.write(clCodes[r.sym], header.clLen[r.sym]);
      if (r.ebits > 0) bw.write(r.extra, r.ebits);
    }
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  for (let k = from; k < to; k++) {
    const s = parsed.sym[k];
    bw.write(litCodes[s], litLen[s]);
    if (s >= 257) {
      const li = s - 257;
      if (LEN_EXTRA[li] > 0) bw.write(parsed.slen[k] - LEN_BASE[li], LEN_EXTRA[li]);
      const ds = parsed.sdist[k];
      bw.write(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(parsed.rawDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.write(litCodes[256], litLen[256]);
}

/**
 * Own deflate: optimal parse iterated under Huffman costs, then blocks split by raw size with the
 * cheaper of dynamic/fixed Huffman per block. Returns a complete zlib stream.
 */
/** Symbol frequencies of a lazy greedy parse: a cheap first estimate of the Huffman costs. */
function greedyFreq(data, matches) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  const n = data.length;
  for (let i = 0; i < n; ) {
    const ml = matches.len[i];
    if (ml >= 3 && (i + 1 >= n || matches.len[i + 1] <= ml)) {
      const L = Math.min(ml, n - i);
      litFreq[257 + lenSymbol(L)]++;
      distFreq[distSymbol(matches.dist[i])]++;
      i += L;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

function ownDeflate(data) {
  const n = data.length;
  if (n === 0) return deflateSync(data, { level: 9 });
  const maxChain = n > 2000000 ? 32 : n > 1000000 ? 48 : 128;
  const iterations = n > 1000000 ? 1 : 4;
  const matches = findMatches(data, maxChain);
  // initial costs from a greedy parse's frequencies, then optimal-parse iterations refine them
  const g = greedyFreq(data, matches);
  let litLen = huffmanLengths(g.litFreq, 15);
  let distLen = huffmanLengths(g.distFreq, 15);
  if (litLen[256] === 0) litLen[256] = 1;
  let parsed = null;
  for (let it = 0; it < iterations; it++) {
    const litCost = new Float64Array(288);
    for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? 32 : litLen[i];
    const distCost = new Float64Array(30);
    for (let i = 0; i < 30; i++) distCost[i] = distLen[i] === 0 ? 32 : distLen[i];
    parsed = optimalParse(data, matches, litCost, distCost);
    const litFreq = new Float64Array(288);
    const distFreq = new Float64Array(32);
    for (let k = 0; k < parsed.sym.length; k++) {
      litFreq[parsed.sym[k]]++;
      if (parsed.sdist[k] >= 0) distFreq[parsed.sdist[k]]++;
    }
    litFreq[256]++;
    litLen = huffmanLengths(litFreq, 15);
    distLen = huffmanLengths(distFreq, 15);
    if (litLen[256] === 0) litLen[256] = 1;
  }
  // Split symbols into blocks by raw bytes covered; try a few block sizes, keep the smallest total.
  const totalSyms = parsed.sym.length;
  const rawOf = new Int32Array(totalSyms + 1);
  for (let k = 0; k < totalSyms; k++) rawOf[k + 1] = rawOf[k] + (parsed.slen[k] === 0 ? 1 : parsed.slen[k]);
  const fixedLit = fixedLitLengths();
  const fixedDist = fixedDistLengths();
  let bestStream = null;
  for (const blockRaw of [Infinity, 262144, 65536]) {
    // block boundaries (symbol indices)
    const bounds = [0];
    let acc = 0;
    for (let k = 0; k < totalSyms; k++) {
      acc += parsed.slen[k] === 0 ? 1 : parsed.slen[k];
      if (acc >= blockRaw && k + 1 < totalSyms) {
        bounds.push(k + 1);
        acc = 0;
      }
    }
    bounds.push(totalSyms);
    const bw = new BitWriter();
    for (let b = 0; b + 1 < bounds.length; b++) {
      const from = bounds[b];
      const to = bounds[b + 1];
      const isFinal = b + 2 === bounds.length;
      // per-block frequencies for dynamic
      const litFreq = new Float64Array(288);
      const distFreq = new Float64Array(32);
      for (let k = from; k < to; k++) {
        litFreq[parsed.sym[k]]++;
        if (parsed.sdist[k] >= 0) distFreq[parsed.sdist[k]]++;
      }
      litFreq[256]++;
      const dLit = huffmanLengths(litFreq, 15);
      const dDist = huffmanLengths(distFreq, 15);
      const header = dynamicHeader(dLit, dDist);
      const dynBits = 3 + header.bits + blockDataBits(parsed, from, to, dLit, dDist);
      const fixBits = 3 + blockDataBits(parsed, from, to, fixedLit, fixedDist);
      if (dynBits <= fixBits) writeBlock(bw, parsed, from, to, isFinal, dLit, dDist, header);
      else writeBlock(bw, parsed, from, to, isFinal, fixedLit, fixedDist, null);
    }
    const deflated = bw.finish();
    const stream = new Uint8Array(2 + deflated.length + 4);
    stream[0] = 0x78;
    stream[1] = 0xda;
    stream.set(deflated, 2);
    new DataView(stream.buffer).setUint32(2 + deflated.length, adler32(data));
    if (bestStream === null || stream.length < bestStream.length) bestStream = stream;
  }
  return bestStream;
}

// ---------- the squeeze ----------

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const Z9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };

function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every form against filter choices at zlib level 6.
  const screened = []; // {form, data, bytes}
  for (const form of forms) {
    const choices = [0, 'pairs'];
    let formBest = null;
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes(form);
      if (formBest === null || bytes < formBest.bytes) formBest = { form, data, bytes };
    }
    screened.push(formBest);
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  // Finalists: the best screened data of the top two forms, plus brute-force-filtered data for those forms.
  const finalists = [];
  const topForms = screened.slice(0, 2);
  for (const s of topForms) {
    finalists.push({ form: s.form, data: s.data });
    finalists.push({ form: s.form, data: bruteFiltered(s.form.samples, width, height, s.form.bpp) });
  }
  let best = null; // {form, stream, bytes}
  const consider = (form, stream) => {
    const bytes = stream.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) best = { form, stream, bytes };
  };
  // Rank the finalists at screening level, then spend the expensive searches on the winner:
  // zlib 9 as a safety candidate and the own optimal-parsing deflate. The runner-up gets the own
  // deflate too when it is small enough that the extra search is cheap.
  const ranked = finalists
    .map((f) => ({ form: f.form, data: f.data, bytes: deflateSync(f.data, SCREEN).length + chunkBytes(f.form) }))
    .sort((a, b) => a.bytes - b.bytes);
  consider(ranked[0].form, deflateSync(ranked[0].data, Z9));
  consider(ranked[0].form, ownDeflate(ranked[0].data));
  if (ranked.length > 1 && ranked[1].data.length <= 1200000) {
    consider(ranked[1].form, ownDeflate(ranked[1].data));
  }
  return pngOfForm(width, height, best.form, best.stream);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
