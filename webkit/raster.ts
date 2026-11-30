// The image calls background.js makes for a screenshot, which a Safari
// background page has and Bun does not: createImageBitmap of a PNG,
// OffscreenCanvas with unscaled drawImage and a solid fillRect (the
// privacy masks), convertToBlob to PNG, and FileReader.readAsDataURL.

import { crc32, deflateSync, inflateSync } from "node:zlib";
import { rgbaBytes, SIGNATURE } from "../daemon/png.ts";

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

function encodePng(width: number, height: number, data: Uint8ClampedArray): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}

type Pixels = { width: number; height: number; data: Uint8ClampedArray };

export class ImageBitmap implements Pixels {
  constructor(readonly width: number, readonly height: number, readonly data: Uint8ClampedArray) {}
  close() {}
}

export async function createImageBitmap(blob: Blob): Promise<ImageBitmap> {
  const { width, height, data } = rgbaBytes(Buffer.from(await blob.arrayBuffer()), { crc32, inflateSync });
  return new ImageBitmap(width, height, data);
}

class Context2D {
  fillStyle = "#000";
  constructor(private readonly canvas: OffscreenCanvas) {}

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
    const hex = this.fillStyle.replace(/^#/, "");
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`fillStyle ${this.fillStyle} is not supported`);
    const rgba = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(255);
    const dst = this.canvas;
    for (let row = Math.max(0, y); row < Math.min(dst.height, y + h); row++) {
      for (let col = Math.max(0, x); col < Math.min(dst.width, x + w); col++) dst.data.set(rgba, (row * dst.width + col) * 4);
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
    return new Blob([encodePng(this.width, this.height, this.data)], { type: "image/png" });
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
