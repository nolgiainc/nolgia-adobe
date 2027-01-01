// SPDX-License-Identifier: GPL-3.0-or-later
// What a picture file is, read from its own header: the frame size, and for
// an MP4 or QuickTime file whether it has a sound track. Used before a title
// goes on a timeline (`place`): its size decides if it is fitted to the
// frame, and a file with sound is not placed.
"use strict";

const fs = require("fs");
const path = require("path");

const MAX_BOXES = 4096;

/** {kind: "image" | "video", width, height, sound}; a value that is not in the file is null. */
function read(file) {
  const ext = path.extname(String(file)).toLowerCase();
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const at = (from, n) => {
      const buf = Buffer.alloc(n);
      return buf.subarray(0, fs.readSync(fd, buf, 0, n, from));
    };
    if (ext === ".mov" || ext === ".mp4") return movie(at, size);
    if (ext === ".png") {
      const head = at(0, 24);
      const ok = head.length === 24 && head.toString("latin1", 12, 16) === "IHDR";
      return { kind: "image", width: ok ? head.readUInt32BE(16) : null, height: ok ? head.readUInt32BE(20) : null, sound: false };
    }
    if (ext === ".jpg" || ext === ".jpeg") return jpeg(at, size);
    return { kind: "image", width: null, height: null, sound: false };
  } finally {
    fs.closeSync(fd);
  }
}

// The size is in the first start of frame segment (FFC0 to FFCF, without
// DHT, JPG and DAC).
function jpeg(at, size) {
  let from = 2;
  for (let n = 0; n < MAX_BOXES && from + 9 < size; n++) {
    const head = at(from, 9);
    if (head.length < 9 || head[0] !== 0xff) break;
    const mark = head[1];
    if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) {
      return { kind: "image", width: head.readUInt16BE(7), height: head.readUInt16BE(5), sound: false };
    }
    from += mark === 0xff ? 1 : 2 + head.readUInt16BE(2);
  }
  return { kind: "image", width: null, height: null, sound: false };
}

// `sound` is null when the file has no readable list of tracks.
function movie(at, size) {
  const out = { kind: "video", width: null, height: null, sound: null };
  let left = MAX_BOXES;
  function each(from, to, fn) {
    while (from + 8 <= to && left-- > 0) {
      const head = at(from, 16);
      if (head.length < 8) return;
      let length = head.readUInt32BE(0);
      let skip = 8;
      if (length === 1 && head.length === 16) {
        length = Number(head.readBigUInt64BE(8));
        skip = 16;
      } else if (length === 0) length = to - from;
      if (length < skip || from + length > to) return;
      fn(head.toString("latin1", 4, 8), from + skip, from + length);
      from += length;
    }
  }
  each(0, size, (kind, a, b) => {
    if (kind !== "moov") return;
    each(a, b, (sub, c, d) => {
      if (sub !== "trak") return;
      let handler = "";
      let frame = null;
      each(c, d, (part, e, f) => {
        if (part === "tkhd" && f - e >= 8) {
          const wh = at(f - 8, 8);
          frame = [Math.round(wh.readUInt32BE(0) / 65536), Math.round(wh.readUInt32BE(4) / 65536)];
        } else if (part === "mdia") {
          each(e, f, (leaf, g) => {
            if (leaf === "hdlr") handler = at(g + 8, 4).toString("latin1");
          });
        }
      });
      if (handler === "soun") out.sound = true;
      else if (handler === "vide") {
        if (out.sound === null) out.sound = false;
        if (out.width === null && frame && frame[0] && frame[1]) [out.width, out.height] = frame;
      }
    });
  });
  return out;
}

module.exports = { read };
