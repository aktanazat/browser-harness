// The image calls background.js makes for a screenshot, which a Safari
// background page has and Bun does not: createImageBitmap of a PNG,
// OffscreenCanvas with unscaled drawImage and a solid fillRect (the
// privacy masks), convertToBlob to PNG, and FileReader.readAsDataURL.

import { endianness } from "node:os";
import { promisify } from "node:util";
import { crc32, deflate, inflate } from "node:zlib";
import { rgbaBytesAsync, SIGNATURE } from "../daemon/png.ts";

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

const compress = promisify(deflate);
const decompress = promisify(inflate) as (buf: Buffer, opts: { maxOutputLength: number }) => Promise<Buffer>;
const littleEndian = endianness() === "LE";

async function encodePng(width: number, height: number, data: Uint8ClampedArray): Promise<Buffer> {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", await compress(raw, { level: 1 })), chunk("IEND", new Uint8Array(0))]);
}

type Pixels = { width: number; height: number; data: Uint8ClampedArray };

export class ImageBitmap implements Pixels {
  constructor(readonly width: number, readonly height: number, readonly data: Uint8ClampedArray) {}
  close() {}
}

export async function createImageBitmap(blob: Blob): Promise<ImageBitmap> {
  const { width, height, data } = await rgbaBytesAsync(Buffer.from(await blob.arrayBuffer()), { crc32, inflate: decompress });
  return new ImageBitmap(width, height, data);
}

class Context2D {
  fillStyle = "#000";
  private readonly pixels: Uint32Array;
  constructor(private readonly canvas: OffscreenCanvas) {
    this.pixels = new Uint32Array(canvas.data.buffer);
  }

  // drawImage(src, dx, dy) or drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh)
  // with dw = sw and dh = sh: background.js never scales.
  drawImage(src: Pixels, ...n: number[]) {
    const [sx, sy, sw, sh, dx, dy, dw, dh] = n.length === 2 ? [0, 0, src.width, src.height, n[0], n[1], src.width, src.height] : n;
    if (n.length !== 2 && n.length !== 8) throw new Error(`drawImage with ${n.length} numbers is not supported`);
    if (dw !== sw || dh !== sh) throw new Error("scaled drawImage is not supported");
    const dst = this.canvas;
    const x0 = Math.max(0, dx, dx - sx), y0 = Math.max(0, dy, dy - sy);
    const x1 = Math.min(dst.width, dx + sw, dx + src.width - sx), y1 = Math.min(dst.height, dy + sh, dy + src.height - sy);
    if (x1 <= x0) return;
    for (let y = y0; y < y1; y++) {
      const from = ((y - dy + sy) * src.width + (x0 - dx + sx)) * 4;
      dst.data.set(src.data.subarray(from, from + (x1 - x0) * 4), (y * dst.width + x0) * 4);
    }
  }

  fillRect(x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    const hex = this.fillStyle.replace(/^#/, "");
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`fillStyle ${this.fillStyle} is not supported`);
    const rgb = parseInt(full, 16);
    const color = littleEndian ? (0xff000000 | ((rgb & 0xff) << 16) | (rgb & 0xff00) | (rgb >>> 16)) : (rgb << 8) | 0xff;
    const { width, height } = this.canvas;
    const left = Math.max(0, Math.floor(x)), right = Math.min(width, Math.ceil(x + w));
    if (left >= right) return;
    for (let row = Math.max(0, Math.floor(y)); row < Math.min(height, Math.ceil(y + h)); row++) {
      this.pixels.fill(color, row * width + left, row * width + right);
    }
  }
}

export class OffscreenCanvas implements Pixels {
  readonly data: Uint8ClampedArray;
  constructor(readonly width: number, readonly height: number) {
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext(kind: string): Context2D {
    if (kind !== "2d") throw new Error(`${kind} context is not supported`);
    return new Context2D(this);
  }
  async convertToBlob(opts: { type?: string } = {}): Promise<Blob> {
    if (opts.type && opts.type !== "image/png") throw new Error(`${opts.type} is not supported`);
    return new Blob([await encodePng(this.width, this.height, this.data)], { type: "image/png" });
  }
}

export class FileReader {
  result: string | null = null;
  error: unknown = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(blob: Blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buf).toString("base64")}`;
      this.onload?.();
    }, (e) => {
      this.error = e;
      this.onerror?.();
    });
  }
}
