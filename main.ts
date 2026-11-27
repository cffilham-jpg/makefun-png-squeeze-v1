import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as Z } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function decodePng(bytes) {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error('bad PNG signature');
  let at = 8;
  let header;
  let palette = null;
  let transparency = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('truncated PNG chunk');
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > bytes.length) throw new Error('truncated PNG data');
    const type = bytes.toString('ascii', at + 4, at + 8);
    if (crc32(bytes, at + 4, at + 8 + length) !== bytes.readUInt32BE(at + 8 + length)) throw new Error('bad PNG CRC');
    const data = bytes.subarray(at + 8, at + 8 + length);
    at = end;
    if (type === 'IHDR') {
      const w = data.readUInt32BE(0);
      const h = data.readUInt32BE(4);
      const depth = data[8];
      const color = data[9];
      if (depth !== 8 || !CHANNELS[color] || data[10] || data[11] || data[12]) throw new Error('unsupported PNG header');
      header = { width: w, height: h, color };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') transparency = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      ended = true;
      break;
    } else throw new Error('unsupported input PNG chunk: ' + type);
  }
  if (!ended || !header || !idat.length) throw new Error('incomplete PNG');
  const { width, height, color } = header;
  const bpp = CHANNELS[color];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error('unexpected inflated image size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const filter = raw[src - 1];
    if (filter > 4) throw new Error('invalid PNG row filter');
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[dst + i - bpp] : 0;
      const b = y ? samples[dst + i - stride] : 0;
      const c = y && i >= bpp ? samples[dst + i - stride - bpp] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >> 1;
      else if (filter === 4) predictor = paeth(a, b, c);
      samples[dst + i] = (raw[src + i] + predictor) & 255;
    }
  }
  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  if (color === 6) rgba.set(samples);
  else if (color === 4) {
    for (let s = 0, d = 0; s < samples.length; s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (color === 2) {
    const key = transparency ? (transparency[1] << 16) | (transparency[3] << 8) | transparency[5] : -1;
    for (let s = 0, d = 0; s < samples.length; s += 3, d += 4) {
      const r = samples[s], g = samples[s + 1], b = samples[s + 2];
      rgba[d] = r; rgba[d + 1] = g; rgba[d + 2] = b;
      rgba[d + 3] = ((r << 16) | (g << 8) | b) === key ? 0 : 255;
    }
  } else if (color === 0) {
    const key = transparency ? transparency[1] : -1;
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      const g = samples[s];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else {
    if (!palette || palette.length % 3) throw new Error('invalid palette');
    const count = palette.length / 3;
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      const e = samples[s];
      if (e >= count) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = transparency && e < transparency.length ? transparency[e] : 255;
    }
  }
  return { width, height, rgba };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function analyse(rgba) {
  const counts = new Map();
  let grey = true;
  let opaque = true;
  let tooMany = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!tooMany) {
      const key = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const old = counts.get(key);
      if (old) old.count++;
      else if (counts.size < 256) counts.set(key, { key, count: 1 });
      else { counts.clear(); tooMany = true; }
    }
  }
  return { grey, opaque, colors: tooMany ? null : [...counts.values()] };
}

function makePalette(rgba, colors, mode) {
  const entries = colors.slice();
  if (mode === 'frequency') entries.sort((a, b) => b.count - a.count || a.key - b.key);
  else entries.sort((a, b) => luminance(a.key) - luminance(b.key) || a.key - b.key);
  const lookup = new Map();
  const plte = Buffer.alloc(entries.length * 3);
  let lastAlpha = -1;
  for (let i = 0; i < entries.length; i++) {
    const key = entries[i].key;
    lookup.set(key, i);
    plte[i * 3] = key & 255;
    plte[i * 3 + 1] = (key >>> 8) & 255;
    plte[i * 3 + 2] = (key >>> 16) & 255;
    if ((key >>> 24) !== 255) lastAlpha = i;
  }
  let trns = null;
  if (lastAlpha >= 0) {
    trns = Buffer.alloc(lastAlpha + 1);
    for (let i = 0; i <= lastAlpha; i++) trns[i] = entries[i].key >>> 24;
  }
  const indices = new Uint8Array(rgba.length / 4);
  for (let p = 0, s = 0; p < indices.length; p++, s += 4) {
    const key = (rgba[s] | (rgba[s + 1] << 8) | (rgba[s + 2] << 16) | (rgba[s + 3] << 24)) >>> 0;
    indices[p] = lookup.get(key);
  }
  return { samples: indices, bpp: 1, color: 3, plte, trns };
}

function luminance(key) {
  return 299 * (key & 255) + 587 * ((key >>> 8) & 255) + 114 * ((key >>> 16) & 255);
}

function makeSamples(rgba, kind) {
  if (kind === 6) return { samples: rgba, bpp: 4, color: 6 };
  const pixels = rgba.length / 4;
  const bpp = kind === 0 ? 1 : kind === 2 ? 3 : 2;
  const samples = new Uint8Array(pixels * bpp);
  if (kind === 0) {
    for (let p = 0, s = 0; p < pixels; p++, s += 4) samples[p] = rgba[s];
  } else if (kind === 4) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 4, d += 2) {
      samples[d] = rgba[s]; samples[d + 1] = rgba[s + 3];
    }
  } else {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 4, d += 3) {
      samples[d] = rgba[s]; samples[d + 1] = rgba[s + 1]; samples[d + 2] = rgba[s + 2];
    }
  }
  return { samples, bpp, color: kind };
}

function filtered(samples, width, height, bpp, adaptive) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const rows = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const offset = y * stride;
    const prev = y ? offset - stride : -1;
    let bestType = 4;
    let bestCost = Infinity;
    const first = adaptive ? 0 : 4;
    const last = adaptive ? 5 : 5;
    for (let type = first; type < last; type++) {
      const row = rows[type];
      let cost = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[offset + i - bpp] : 0;
        const b = prev >= 0 ? samples[prev + i] : 0;
        const c = prev >= 0 && i >= bpp ? samples[prev + i - bpp] : 0;
        let predictor = 0;
        if (type === 1) predictor = a;
        else if (type === 2) predictor = b;
        else if (type === 3) predictor = (a + b) >> 1;
        else if (type === 4) predictor = paeth(a, b, c);
        const value = (samples[offset + i] - predictor) & 255;
        row[i] = value;
        if (adaptive) cost += value < 128 ? value : 256 - value;
      }
      if (!adaptive) bestType = 4;
      else if (cost < bestCost) { bestCost = cost; bestType = type; }
    }
    const out = y * (stride + 1);
    raw[out] = bestType;
    raw.set(rows[bestType], out + 1);
  }
  return raw;
}

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function encode(width, height, rgba) {
  const info = analyse(rgba);
  const candidates = [];
  if (info.colors) {
    candidates.push(makePalette(rgba, info.colors, 'frequency'));
    if (info.colors.length > 16) candidates.push(makePalette(rgba, info.colors, 'luminance'));
  }
  if (info.grey && info.opaque) candidates.push(makeSamples(rgba, 0));
  if (info.grey) candidates.push(makeSamples(rgba, 4));
  if (info.opaque) candidates.push(makeSamples(rgba, 2));
  candidates.push(makeSamples(rgba, 6));

  let best = null;
  for (const candidate of candidates) {
    for (const adaptive of [true, false]) {
      const raw = filtered(candidate.samples, width, height, candidate.bpp, adaptive);
      const compressed = deflateSync(raw, { level: 9, memLevel: 9 });
      const overhead = 57 + (candidate.plte ? 12 + candidate.plte.length : 0) + (candidate.trns ? 12 + candidate.trns.length : 0);
      const size = compressed.length + overhead;
      if (!best || size < best.size) best = { candidate, raw, compressed, size };
    }
  }
  const rgbaPaeth = filtered(rgba, width, height, 4, false);
  const baselineCompatible = deflateSync(rgbaPaeth, { level: 9, strategy: Z.Z_DEFAULT_STRATEGY });
  if (baselineCompatible.length + 57 < best.size) {
    best = { candidate: makeSamples(rgba, 6), raw: rgbaPaeth, compressed: baselineCompatible, size: baselineCompatible.length + 57 };
  }
  const filteredDeflate = deflateSync(best.raw, { level: 9, memLevel: 9, strategy: Z.Z_FILTERED });
  if (filteredDeflate.length < best.compressed.length) best.compressed = filteredDeflate;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = best.candidate.color;
  const chunks = [chunk('IHDR', ihdr)];
  if (best.candidate.plte) chunks.push(chunk('PLTE', best.candidate.plte));
  if (best.candidate.trns) chunks.push(chunk('tRNS', best.candidate.trns));
  chunks.push(chunk('IDAT', best.compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([SIGNATURE, ...chunks]);
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(inputDir).sort()) {
  const input = readFileSync(join(inputDir, id, 'image.png'));
  const image = decodePng(input);
  const output = encode(image.width, image.height, image.rgba);
  const dir = join(outputDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), output);
}
