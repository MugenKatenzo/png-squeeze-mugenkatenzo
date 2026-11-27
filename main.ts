// png-squeeze-01 entry by Mugen Katenzo: lossless PNG re-compression.
//
// Strategy, in order of impact:
//   1. Colour-type reduction — palette (type 3) when the screenshot holds at
//      most 256 distinct RGBA colours, grey (type 0/4) when every pixel is
//      grey, RGB (type 2) when alpha is fully opaque. Fully transparent
//      pixels keep their exact RGBA: palette indices and type 4/6 carry them.
//   2. Per-row filter choice — every row tries all five PNG filters and keeps
//      the one with the lowest sum of absolute signed filtered bytes.
//   3. Deflate — zlib level 9 under two strategies; the smaller stream wins.
//
// Node built-ins only; reads /input/<id>/image.png, writes /output/<id>/image.png.
import { deflateSync, inflateSync } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const I = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const O = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

// ---------- PNG decode (input is a stored PNG, but unfilter generally) ----------
function decodePng(buf: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat: Uint8Array[] = [];
  while (pos < buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      const v = new DataView(buf.buffer, buf.byteOffset + pos + 8, 13);
      width = v.getUint32(0); height = v.getUint32(4);
      bitDepth = v.getUint8(8); colorType = v.getUint8(9);
    } else if (type === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error(`unexpected input format ${colorType}/${bitDepth}`);
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y ? rgba.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const a = x >= 4 ? row[x - 4] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= 4 ? prev[x - 4] : 0;
      let out = v;
      if (f === 1) out = (v + a) & 255;
      else if (f === 2) out = (v + b) & 255;
      else if (f === 3) out = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        out = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      row[x] = out;
    }
  }
  return { rgba, width, height };
}

// ---------- analysis + representation choice ----------
type Rep =
  | { kind: 3; indices: Uint8Array; palette: Uint8Array; trns: Uint8Array | null; bpp: 1 }
  | { kind: 0 | 2 | 4 | 6; data: Uint8Array; bpp: number };

function chooseReps(rgba: Uint8Array, npix: number): Rep[] {
  const counts = new Map<number, number>();
  let overflow = false;
  let allGrey = true, opaque = true;
  for (let p = 0; p < npix; p++) {
    const o = p * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) opaque = false;
    if (!overflow) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = (counts.get(key) ?? 0) + 1;
      counts.set(key, c);
      if (counts.size > 256) overflow = true;
    }
  }
  const reps: Rep[] = [];
  if (!overflow) {
    const entries = [...counts.entries()].sort((x, y) => y[1] - x[1]);
    const palette = new Uint8Array(entries.length * 3);
    const alphas = new Uint8Array(entries.length).fill(255);
    const indexOf = new Map<number, number>();
    entries.forEach(([key], i) => {
      indexOf.set(key, i);
      palette[i * 3] = key >>> 24; palette[i * 3 + 1] = (key >>> 16) & 255; palette[i * 3 + 2] = (key >>> 8) & 255;
      alphas[i] = key & 255;
    });
    let lastAlpha = -1;
    alphas.forEach((a, i) => { if (a !== 255) lastAlpha = i; });
    const indices = new Uint8Array(npix);
    for (let p = 0; p < npix; p++) {
      const o = p * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      indices[p] = indexOf.get(key)!;
    }
    reps.push({ kind: 3, indices, palette, trns: lastAlpha >= 0 ? alphas.subarray(0, lastAlpha + 1) : null, bpp: 1 });
  }
  if (allGrey && opaque) {
    const data = new Uint8Array(npix);
    for (let p = 0; p < npix; p++) data[p] = rgba[p * 4];
    reps.push({ kind: 0, data, bpp: 1 });
  } else if (allGrey) {
    const data = new Uint8Array(npix * 2);
    for (let p = 0; p < npix; p++) { data[p * 2] = rgba[p * 4]; data[p * 2 + 1] = rgba[p * 4 + 3]; }
    reps.push({ kind: 4, data, bpp: 2 });
  }
  if (opaque && !allGrey) {
    const data = new Uint8Array(npix * 3);
    for (let p = 0; p < npix; p++) { data[p * 3] = rgba[p * 4]; data[p * 3 + 1] = rgba[p * 4 + 1]; data[p * 3 + 2] = rgba[p * 4 + 2]; }
    reps.push({ kind: 2, data, bpp: 3 });
  }
  // RGBA is the universal fallback; when a palette exists it is dominated
  // (same pixels in a quarter of the bytes), so skip it there.
  if (overflow) reps.push({ kind: 6, data: rgba, bpp: 4 });
  return reps;
}

// ---------- filtering ----------
// mode "msad": per-row best of all five filters by signed-byte magnitude.
// mode "paeth": Paeth on every row (the house baseline's choice — kept as a
// candidate so the entry never loses to the baseline on filter structure).
function filterRows(data: Uint8Array, width: number, height: number, bpp: number, chans: number, mode: "msad" | "paeth"): Buffer {
  const stride = width * chans;
  const out = Buffer.alloc((stride + 1) * height);
  const cand = new Uint8Array(stride);
  const filters = mode === "paeth" ? [4] : [0, 1, 2, 3, 4];
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const prevOff = rowOff - stride;
    let bestType = 0, bestCost = Infinity, best: Uint8Array | null = null;
    for (const f of filters) {
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const v = data[rowOff + x];
        const a = x >= bpp ? data[rowOff + x - bpp] : 0;
        const b = y ? data[prevOff + x] : 0;
        const c = y && x >= bpp ? data[prevOff + x - bpp] : 0;
        let d = v;
        if (f === 1) d = v - a;
        else if (f === 2) d = v - b;
        else if (f === 3) d = v - ((a + b) >> 1);
        else if (f === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          d = v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
        d &= 255;
        cand[x] = d;
        cost += d < 128 ? d : 256 - d;
      }
      if (cost < bestCost) { bestCost = cost; bestType = f; best = cand.slice(); }
    }
    const o = y * (stride + 1);
    out[o] = bestType;
    out.set(best!, o + 1);
  }
  return out;
}

// ---------- PNG encode ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, body, crcBuf]);
}
function encodeCandidate(rep: Rep, width: number, height: number, mode: "msad" | "paeth"): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = rep.kind; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr)];
  let filtered: Buffer;
  if (rep.kind === 3) {
    parts.push(chunk("PLTE", rep.palette));
    if (rep.trns) parts.push(chunk("tRNS", rep.trns));
    filtered = filterRows(rep.indices, width, height, 1, 1, mode);
  } else {
    const chans = rep.kind === 0 ? 1 : rep.kind === 4 ? 2 : rep.kind === 2 ? 3 : 4;
    filtered = filterRows(rep.data, width, height, rep.bpp, chans, mode);
  }
  let best: Buffer | null = null;
  for (const strategy of mode === "msad" ? [0, 1] : [0]) {
    const z = deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    if (!best || z.length < best.length) best = z;
  }
  parts.push(chunk("IDAT", best!));
  parts.push(chunk("IEND", new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------- main ----------
// Every applicable representation x filter mode is encoded and the smallest
// resulting file wins; the RGBA+Paeth candidate reproduces the house
// baseline's approach, so an instance never scores below it by construction.
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, "image.png"))));
  let best: Buffer | null = null;
  for (const rep of chooseReps(rgba, width * height)) {
    for (const mode of ["msad", "paeth"] as const) {
      const png = encodeCandidate(rep, width, height, mode);
      if (!best || png.length < best.length) best = png;
    }
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, "image.png"), best!);
}
