import { constants } from "node:buffer";
import type * as Zlib from "node:zlib";

// The largest buffer this runtime can make: a decoded image past it cannot be
// held at all, so a header that claims more is refused before anything is
// allocated. The RGBA copy takes four bytes a pixel.
export const MAX_BYTES = constants.MAX_LENGTH;
export const MAX_PIXELS = Math.floor(constants.MAX_LENGTH / 4);
export const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// node:zlib loads with the first PNG decoded: every process that imports
// tools.ts imports this file, and zlib costs 2 ms of each start (11-23).
type PngCodec = Pick<typeof Zlib, "crc32" | "inflateSync">;
type AsyncPngCodec = Pick<typeof Zlib, "crc32"> & { inflate: (buf: Buffer, opts: { maxOutputLength: number }) => Promise<Buffer> };
const zlib = (): Promise<PngCodec> => import("node:zlib");
export type Png = { width: number; height: number; depth: number; color: number; channels: number; stride: number; rows: Buffer; palette?: Buffer; transparency?: Buffer };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}
function parsePngChunks(bytes: Buffer, crc32: PngCodec["crc32"]) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error("capture is not a valid PNG");
  let width = 0, height = 0, depth = 0, color = -1, channels = 0;
  let palette: Buffer | undefined, transparency: Buffer | undefined;
  let ended = false, dataEnded = false;
  const parts: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    if (offset + 12 > bytes.length) throw new Error("PNG chunk is truncated");
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error("PNG chunk is truncated");
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw new Error("PNG chunk checksum is invalid");
    const body = bytes.subarray(offset + 8, end - 4);
    if (offset === 8 && type !== "IHDR") throw new Error("PNG must start with IHDR");
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) throw new Error("PNG header is invalid");
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; color = body[9];
      channels = CHANNELS[color] ?? 0;
      const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
      if (!width || !height || width * height > MAX_PIXELS || !channels || !depths.includes(depth) || body[10] !== 0 || body[11] !== 0 || body[12] !== 0) throw new Error("PNG header is invalid or is not a non-interlaced browser capture");
    } else if (type === "PLTE") {
      if (palette || parts.length || !length || length % 3 || length > 768 || color === 0 || color === 4) throw new Error("PNG palette is invalid");
      palette = body;
    } else if (type === "tRNS") {
      if (transparency || parts.length || color === 4 || color === 6 || (color === 0 && length !== 2) || (color === 2 && length !== 6) || (color === 3 && (!palette || !length || length > palette.length / 3))) throw new Error("PNG transparency is invalid");
      transparency = body;
    } else if (type === "IDAT") {
      if (dataEnded || (color === 3 && !palette)) throw new Error("PNG image data is invalid");
      parts.push(body);
    } else if (type === "IEND") {
      if (length || !parts.length || end !== bytes.length) throw new Error("PNG end is invalid");
      ended = true;
    } else if (type[0] === type[0].toUpperCase()) {
      throw new Error("PNG contains an unsupported critical chunk");
    }
    if (parts.length && type !== "IDAT") dataEnded = true;
    offset = end;
  }
  if (!ended) throw new Error("PNG end is missing");
  if (color === 3 && palette && palette.length / 3 > 2 ** depth) throw new Error("PNG palette exceeds its bit depth");
  const stride = Math.ceil(width * channels * depth / 8) + 1;
  const expected = stride * height;
  if (expected > MAX_BYTES) throw new Error("PNG decoded data exceeds the byte limit");
  return { width, height, depth, color, channels, stride, expected, palette, transparency, compressed: parts.length === 1 ? parts[0] : Buffer.concat(parts) };
}
function finishPng(parsed: ReturnType<typeof parsePngChunks>, rows: Buffer, pixels: boolean): Png {
  const { width, height, depth, color, channels, stride, expected, palette, transparency } = parsed;
  if (rows.length !== expected) throw new Error("PNG decoded dimensions do not match its header");
  const unfilter = pixels || color === 3;
  const bpp = Math.max(1, channels * depth / 8);
  for (let y = 0; y < height; y++) {
    const start = y * stride, filter = rows[start];
    if (filter > 4) throw new Error("PNG scanline filter is invalid");
    if (filter === 0 || !unfilter) continue;
    for (let x = 1; x < stride; x++) {
      const left = x > bpp ? rows[start + x - bpp] : 0;
      const up = y > 0 ? rows[start + x - stride] : 0;
      const corner = y > 0 && x > bpp ? rows[start + x - stride - bpp] : 0;
      const predictor = filter === 1 ? left : filter === 2 ? up : filter === 3 ? Math.floor((left + up) / 2) : paeth(left, up, corner);
      rows[start + x] = (rows[start + x] + predictor) & 255;
    }
  }
  const image: Png = { width, height, depth, color, channels, stride, rows, palette, transparency };
  if (color === 3 && palette) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (sample(image, x, y, 0) >= palette.length / 3) throw new Error("PNG palette index is invalid");
    }
  }
  return image;
}
function png(bytes: Buffer, { crc32, inflateSync }: PngCodec, pixels = true): Png {
  const parsed = parsePngChunks(bytes, crc32);
  let rows: Buffer;
  try { rows = inflateSync(parsed.compressed, { maxOutputLength: parsed.expected }); }
  catch { throw new Error("PNG image data cannot be decoded"); }
  return finishPng(parsed, rows, pixels);
}
async function pngAsync(bytes: Buffer, { crc32, inflate }: AsyncPngCodec, pixels = true): Promise<Png> {
  const parsed = parsePngChunks(bytes, crc32);
  let rows: Buffer;
  try { rows = await inflate(parsed.compressed, { maxOutputLength: parsed.expected }); }
  catch { throw new Error("PNG image data cannot be decoded"); }
  return finishPng(parsed, rows, pixels);
}
function sample(image: Png, x: number, y: number, channel: number): number {
  const n = x * image.channels + channel;
  const offset = y * image.stride + 1;
  if (image.depth === 16) return image.rows.readUInt16BE(offset + n * 2);
  if (image.depth === 8) return image.rows[offset + n];
  return (image.rows[offset + Math.floor(n * image.depth / 8)] >>> (8 - image.depth - (n * image.depth % 8))) & ((1 << image.depth) - 1);
}
function rgba(image: Png, x: number, y: number, out: Uint16Array): void {
  const scale = 65535 / (2 ** image.depth - 1);
  const first = sample(image, x, y, 0), trns = image.transparency;
  if (image.color === 3) {
    const palette = image.palette;
    if (!palette) throw new Error("PNG palette is missing");
    out[0] = palette[first * 3] * 257; out[1] = palette[first * 3 + 1] * 257; out[2] = palette[first * 3 + 2] * 257;
    out[3] = (trns?.[first] ?? 255) * 257;
  } else if (image.color === 0 || image.color === 4) {
    out[0] = out[1] = out[2] = first * scale;
    out[3] = image.color === 4 ? sample(image, x, y, 1) * scale : trns && first === trns.readUInt16BE(0) ? 0 : 65535;
  } else {
    const green = sample(image, x, y, 1), blue = sample(image, x, y, 2);
    out[0] = first * scale; out[1] = green * scale; out[2] = blue * scale;
    out[3] = image.color === 6 ? sample(image, x, y, 3) * scale : trns && first === trns.readUInt16BE(0) && green === trns.readUInt16BE(2) && blue === trns.readUInt16BE(4) ? 0 : 65535;
  }
}

export { png, rgba, zlib };

function decodeRgbaBytes(image: Png): { width: number; height: number; data: Uint8ClampedArray } {
  const { width, height, rows, stride } = image;
  const data = new Uint8ClampedArray(width * height * 4);
  if (image.color === 6 && image.depth === 8) {
    for (let y = 0; y < height; y++) {
      const start = y * stride + 1;
      data.set(rows.subarray(start, start + width * 4), y * width * 4);
    }
  } else {
    const pixel = new Uint16Array(4);
    for (let y = 0, at = 0; y < height; y++) for (let x = 0; x < width; x++, at += 4) {
      rgba(image, x, y, pixel);
      for (let channel = 0; channel < 4; channel++) data[at + channel] = pixel[channel] / 257;
    }
  }
  return { width, height, data };
}

export async function rgbaBytesAsync(bytes: Buffer, codec: AsyncPngCodec): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  return decodeRgbaBytes(await pngAsync(bytes, codec));
}
