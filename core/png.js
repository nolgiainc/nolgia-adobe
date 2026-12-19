// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Read a PNG Premiere Pro exported (QE exportFramePNG) in plain Node, so a
// frame is measured on the exact code values it holds: no canvas, so no
// color management or smoothing between the file and the numbers. Handles
// what PNG writers use for a frame: 8 or 16 bits, gray, RGB, gray with alpha
// and RGBA, and 8-bit palettes, not interlaced.

"use strict";

const zlib = require("zlib");

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const MAX_PIXELS = 100 * 1000 * 1000;

class PngError extends Error {}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// {width, height, bits, colorType, channels, palette, data}: data holds the
// rows unfiltered, `channels` samples a pixel of `bits` each.
function readPng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new PngError("not a PNG file");
  }
  let at = 8;
  let head = null;
  let palette = null;
  const idat = [];
  while (at + 8 <= buf.length) {
    const length = buf.readUInt32BE(at);
    const type = buf.subarray(at + 4, at + 8).toString("latin1");
    const body = buf.subarray(at + 8, at + 8 + length);
    if (body.length < length) throw new PngError("the PNG file is cut short");
    if (type === "IHDR") {
      head = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bits: body[8],
        colorType: body[9],
        interlace: body[12],
      };
    } else if (type === "PLTE") {
      palette = body;
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
    at += 12 + length;
  }
  if (!head) throw new PngError("the PNG file has no header");
  const channels = CHANNELS[head.colorType];
  if (!channels) throw new PngError("PNG color type " + head.colorType + " is not one NOLGIA reads");
  if (head.interlace !== 0) throw new PngError("an interlaced PNG is not one NOLGIA reads");
  if (head.colorType === 3 ? head.bits !== 8 : head.bits !== 8 && head.bits !== 16) {
    throw new PngError(head.bits + "-bit PNG of color type " + head.colorType + " is not one NOLGIA reads");
  }
  if (head.colorType === 3 && !palette) throw new PngError("the PNG file has no palette");
  if (!head.width || !head.height || head.width * head.height > MAX_PIXELS) throw new PngError("the PNG file's size is not one NOLGIA reads");
  const bpp = channels * (head.bits / 8);
  const stride = head.width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < head.height * (stride + 1)) throw new PngError("the PNG file's pixels are cut short");
  const data = Buffer.alloc(head.height * stride);
  for (let y = 0; y < head.height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const left = x >= bpp ? data[row + x - bpp] : 0;
      const up = y > 0 ? data[prev + x] : 0;
      const upLeft = y > 0 && x >= bpp ? data[prev + x - bpp] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else if (filter === 4) out = v + paeth(left, up, upLeft);
      else throw new PngError("PNG row filter " + filter + " is not one NOLGIA reads");
      data[row + x] = out & 0xff;
    }
  }
  return { width: head.width, height: head.height, bits: head.bits, colorType: head.colorType, channels, palette, data };
}

// [r, g, b] code values 0..1 of the pixel at x, y.
function pixelAt(png, x, y) {
  const { width, bits, channels, colorType, palette, data } = png;
  const step = bits / 8;
  const at = (y * width + x) * channels * step;
  const sample = (k) => (step === 2 ? data.readUInt16BE(at + k * 2) / 65535 : data[at + k] / 255);
  if (colorType === 3) {
    const i = data[at] * 3;
    return [palette[i] / 255, palette[i + 1] / 255, palette[i + 2] / 255];
  }
  if (channels <= 2) {
    const v = sample(0);
    return [v, v, v];
  }
  return [sample(0), sample(1), sample(2)];
}

// [r, g, b] code values 0..1 on a cols x rows grid of the frame, each the
// pixel at its cell's centre: the grid NOLGIA for DaVinci Resolve reads its
// stills on (measure.grid_of). box: the part of the frame to read, [x0, y0,
// x1, y1] in pixels, x1 and y1 not included (default: all of it).
function gridOf(png, cols = 160, rows = 90, box = null) {
  const [x0, y0, x1, y1] = box || [0, 0, png.width, png.height];
  const out = [];
  for (let j = 0; j < rows; j++) {
    const y = y0 + Math.floor(((j + 0.5) * (y1 - y0)) / rows);
    for (let i = 0; i < cols; i++) {
      const x = x0 + Math.floor(((i + 0.5) * (x1 - x0)) / cols);
      out.push(pixelAt(png, x, y));
    }
  }
  return out;
}

module.exports = { PngError, readPng, pixelAt, gridOf };
