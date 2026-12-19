// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Black bars, left out of a clip's frame before it is measured, as NOLGIA for
// DaVinci Resolve leaves them out (grading/measure.py: even_edges and
// clip_box). A clip of another shape than its sequence's, or one whose media
// has bars in it, comes out between black bars, and that black is no
// camera's: read with the picture, it puts the floor at 0 and calls a log
// clip not log. A frame with no bars is read whole, exactly as before.
//
// pixel(x, y) gives [r, g, b] code values 0..1. Two pixels are the same when
// their values are equal, as Resolve compares their bytes.

"use strict";

// A clip's frame: a bar is an even row or column at the frame's edge as dark
// as this or darker (0..1 of the range). Through a clip's effects the bars can
// come out lifted, never bright; an even bright edge (a sky clipped to white)
// is the picture's own and is read. As measure.BAR_DARK.
const BAR_DARK = 0.25;

// [x0, y0, x1, y1] in pixels, x1 and y1 not included: the frame without the
// rows and columns at its edges where every pixel read (`samples` of them, and
// the first) has the same red, green and blue. `dark`: when given, an edge row
// or column counts only while that value's largest channel is at most `dark`.
// `same(a, b)`: when two pixels count as the same (default: equal). null when
// every row is such a row. As measure.even_edges.
function evenEdges(pixel, width, height, options) {
  const opts = options || {};
  const samples = opts.samples || 256;
  const dark = opts.dark === undefined ? null : opts.dark;
  const same = opts.same || ((a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
  const bar = (first) => dark === null || Math.max(first[0], first[1], first[2]) <= dark;
  const evenRow = (y) => {
    const first = pixel(0, y);
    for (let i = 0; i < samples; i++) if (!same(pixel(Math.floor(((i + 0.5) * width) / samples), y), first)) return false;
    return bar(first);
  };
  const evenColumn = (x) => {
    const first = pixel(x, 0);
    for (let j = 0; j < samples; j++) if (!same(pixel(x, Math.floor(((j + 0.5) * height) / samples)), first)) return false;
    return bar(first);
  };
  let y0 = 0;
  while (y0 < height && evenRow(y0)) y0 += 1;
  if (y0 >= height) return null;
  let y1 = height;
  while (y1 > y0 && evenRow(y1 - 1)) y1 -= 1;
  let x0 = 0;
  while (x0 < width && evenColumn(x0)) x0 += 1;
  let x1 = width;
  while (x1 > x0 && evenColumn(x1 - 1)) x1 -= 1;
  return [x0, y0, x1, y1];
}

// The part of a clip's frame to measure: [x0, y0, x1, y1] in pixels without
// the black bars around it, a little inside them; null when there are none,
// and the whole frame is read as it always was. A clip of another shape sits
// in the middle, so its bars are the same on both sides: on each axis the
// part left out is the smaller of the two even, dark edges. A picture's own
// black, crushed to one even value in full rows at one edge only (a night
// sky), is read. A frame all one even color has no bars. As measure.clip_box.
function clipBox(pixel, width, height, options) {
  const opts = options || {};
  const inset = opts.inset === undefined ? 0.01 : opts.inset;
  const edges = evenEdges(pixel, width, height, { samples: opts.samples, dark: BAR_DARK });
  if (!edges) return null;
  const [ex0, ey0, ex1, ey1] = edges;
  const sideX = Math.min(ex0, width - ex1);
  const sideY = Math.min(ey0, height - ey1);
  if (!sideX && !sideY) return null;
  const dx = sideX ? Math.floor((width - 2 * sideX) * inset) : 0;
  const dy = sideY ? Math.floor((height - 2 * sideY) * inset) : 0;
  const x0 = sideX + dx;
  const y0 = sideY + dy;
  return [x0, y0, Math.max(x0 + 1, width - sideX - dx), Math.max(y0 + 1, height - sideY - dy)];
}

module.exports = { BAR_DARK, evenEdges, clipBox };
