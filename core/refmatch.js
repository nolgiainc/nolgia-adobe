// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Match clips in Premiere Pro to one or more reference pictures (NOL-2899),
// on Lumetri Color's Basic Correction.
//
// The measure is NOLGIA for DaVinci Resolve's (grading/refmatch.py: stats,
// numbers and gap; grading/measure.py: the grid, the bars left out), read here
// in Rec. 709 display code with Rec. 709 luma: in Premiere's default working
// space a log clip is converted and tone mapped before any effect, so its
// frames, like the pictures, are read as they show.
//
//   tone:  luma's and each channel's black, mid and white (2nd, 50th and 98th
//          percentile), and luma's 25th and 75th for the fit;
//   color: chroma u = b - y and v = r - y, its mean and spread in three soft
//          bands of luma (shadows, mids, highlights), the band edges at the
//          reference's own 33rd and 67th luma percentiles, and how strong the
//          chroma is overall.
//
// Several pictures are pooled as one sample, each the same weight.
//
// Resolve lays the match on nodes of its own; Premiere's scripting has no
// such node, so the match is the nine values of Basic Correction (CONTROLS).
// Adobe does not publish what each one does to a pixel, so NOLGIA does not
// model it: it sets values, has Premiere render the clip's frame, measures it
// and moves toward the reference from what it measured (fitClip). The first
// clip is probed one control at a time to learn how each moves the numbers;
// then a few damped least squares steps, each measured, the estimate of how
// the controls move the numbers corrected after every step (Broyden). The
// values that measured closest are kept, the clip's own included, so a clip
// is never left further from the reference than it was.

"use strict";

const fs = require("fs");
const path = require("path");

const GRID = [160, 90];
const PCTS = [0.02, 0.5, 0.98];
const TONE = [0.02, 0.25, 0.5, 0.75, 0.98];
const BANDS = ["shadows", "mids", "highlights"];
const EDGES = [1 / 3, 2 / 3];
const SOFT = 0.03;
const MIN_SHARE = 0.02;
const CLIPPED = 0.995;
const WR = 0.2126;
const WG = 0.7152;
const WB = 0.0722;

// The pictures the panel's canvas decodes. TIFF, EXR and camera raw it does
// not: the person saves the picture as JPEG or PNG.
const KINDS = [".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"];
const MAX_PICTURES = 12;
// Bars baked into a JPEG carry its noise: a picture's edge rows and columns
// count as a bar within this much of one value. A frame Premiere wrote has
// bars of exactly one value.
const PICTURE_BAR_TOLERANCE = 3 / 255;

// Basic Correction, in the order the fit uses. name: as Lumetri shows it (the
// first property of that name in the Lumetri Color component is Basic
// Correction's); min and max: the slider; zero: its default; step: how far a
// probe moves it; move: the most a match moves it from where it was; scale:
// one unit of move for the fit; penalty: how much the fit prefers to leave it
// (Highlights, Shadows, Whites and Blacks hold a highlight or a shadow, as the
// Log grade workflow says, so they cost more); places: decimals kept. The
// moves are held about where NOLGIA for DaVinci Resolve holds its match: two
// stops of exposure, and Temperature and Tint about as far as Resolve's
// largest chroma shift (MAX_SHIFT).
const CONTROLS = [
  { name: "Exposure", min: -5, max: 5, zero: 0, step: 0.5, move: 2, scale: 1, penalty: 1, places: 2 },
  { name: "Contrast", min: -100, max: 100, zero: 0, step: 20, move: 50, scale: 30, penalty: 1, places: 1 },
  { name: "Highlights", min: -100, max: 100, zero: 0, step: 30, move: 40, scale: 40, penalty: 4, places: 1 },
  { name: "Shadows", min: -100, max: 100, zero: 0, step: 30, move: 40, scale: 40, penalty: 4, places: 1 },
  { name: "Whites", min: -100, max: 100, zero: 0, step: 30, move: 40, scale: 40, penalty: 4, places: 1 },
  { name: "Blacks", min: -100, max: 100, zero: 0, step: 30, move: 40, scale: 40, penalty: 4, places: 1 },
  { name: "Temperature", min: -100, max: 100, zero: 0, step: 20, move: 40, scale: 30, penalty: 1, places: 1 },
  { name: "Tint", min: -100, max: 100, zero: 0, step: 20, move: 40, scale: 30, penalty: 1, places: 1 },
  { name: "Saturation", min: 0, max: 200, zero: 100, step: 20, move: 50, scale: 30, penalty: 1, places: 1 },
];
const NAMES = CONTROLS.map((c) => c.name);

// How much a move of one scale unit must buy in the numbers (squared). Tried
// on a stand-in Lumetri (tests/refmatch.test.js): smaller let the fit reach
// the same numbers through extreme Highlights, Shadows, Whites and Blacks;
// larger stopped short of a reference it could reach.
const LAMBDA = 1e-3;
const MAX_STEPS = 6;
const SETTLED = 0.02; // a step that takes less than 2% off the distance ends the fit
const SMALLEST_STEP = 0.02; // in scale units

// ------------------------------------------------------------------ small math

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const k = (sorted.length - 1) * q;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

function luma(p) {
  return WR * p[0] + WG * p[1] + WB * p[2];
}

function smooth(t) {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
}

// The share of shadows, mids and highlights a pixel of luma y takes (they add to 1).
function weights(y, edges) {
  const [e1, e2] = edges;
  const h = Math.max(1e-4, Math.min(SOFT, (e2 - e1) / 3));
  const shadows = 1 - smooth((y - (e1 - h)) / (2 * h));
  const highs = smooth((y - (e2 - h)) / (2 * h));
  return [shadows, Math.max(0, 1 - shadows - highs), highs];
}

const r4 = (x) => Math.round(x * 1e4) / 1e4;

// ------------------------------------------------------------------ reading a picture

// (x0, y0, x1, y1) in pixels: the picture without the even bars a picture of
// another shape is shown between (rows and columns at the edges where every
// pixel read is the same within `tolerance`), a little inside them; null when
// the whole picture is one even color. pixel(x, y) gives [r, g, b] 0..1.
// As measure.content_box.
function contentBox(pixel, width, height, options) {
  const opts = options || {};
  const samples = opts.samples || 256;
  const inset = opts.inset === undefined ? 0.01 : opts.inset;
  const tolerance = opts.tolerance || 0;
  const same = (a, b) => Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance && Math.abs(a[2] - b[2]) <= tolerance;
  const evenRow = (y) => {
    const first = pixel(0, y);
    for (let i = 0; i < samples; i++) if (!same(pixel(Math.floor(((i + 0.5) * width) / samples), y), first)) return false;
    return true;
  };
  const evenColumn = (x) => {
    const first = pixel(x, 0);
    for (let j = 0; j < samples; j++) if (!same(pixel(x, Math.floor(((j + 0.5) * height) / samples)), first)) return false;
    return true;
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
  const dx = Math.floor((x1 - x0) * inset);
  const dy = Math.floor((y1 - y0) * inset);
  return [x0 + dx, y0 + dy, Math.max(x0 + dx + 1, x1 - dx), Math.max(y0 + dy + 1, y1 - dy)];
}

// [r, g, b] 0..1 on a cols x rows grid of the box, each the pixel at its
// cell's centre. As measure.grid_of.
function gridOf(pixel, box, cols = GRID[0], rows = GRID[1]) {
  const [x0, y0, x1, y1] = box;
  const out = [];
  for (let j = 0; j < rows; j++) {
    const y = y0 + Math.floor(((j + 0.5) * (y1 - y0)) / rows);
    for (let i = 0; i < cols; i++) out.push(pixel(x0 + Math.floor(((i + 0.5) * (x1 - x0)) / cols), y));
  }
  return out;
}

// pixel(x, y) of RGBA bytes, as a canvas gives them.
function rgbaPixel(picture) {
  const { width, data } = picture;
  return (x, y) => {
    const at = (y * width + x) * 4;
    return [data[at] / 255, data[at + 1] / 255, data[at + 2] / 255];
  };
}

// The `reference` paths that are pictures on this computer the panel reads:
// [good paths, [[path, why not]]].
function checkPictures(given) {
  const good = [];
  const refused = [];
  for (const raw of given) {
    const text = String(raw || "").trim().replace(/^["']|["']$/g, "").trim();
    if (!text) continue;
    const file = path.resolve(text.replace(/^~(?=$|[\\/])/, require("os").homedir()));
    let isFile = false;
    try {
      isFile = fs.statSync(file).isFile();
    } catch (e) {
      isFile = false;
    }
    if (!isFile) refused.push([file, "there is no such file on this computer"]);
    else if (!KINDS.includes(path.extname(file).toLowerCase())) {
      refused.push([file, "NOLGIA for Premiere Pro reads " + KINDS.join(", ") + " (save it as a JPEG or a PNG)"]);
    } else if (!good.some((g) => path.normalize(g).toLowerCase() === path.normalize(file).toLowerCase())) good.push(file);
  }
  return [good, refused];
}

// ------------------------------------------------------------------ measuring

// The reference numbers of one picture or several pooled (grids of the same
// size, each weighted equally). edges: the band edges in luma (default: the
// picture's own 33rd and 67th luma percentiles). As refmatch.stats, without
// skin (Basic Correction cannot reach it), plus `tone` (luma's 2nd, 25th,
// 50th, 75th and 98th percentile) and `chroma_rms` for the fit.
function stats(grids, edges) {
  const pixels = [];
  for (const g of grids) for (const p of g) pixels.push(p);
  if (pixels.length < 50) return { ok: false, why: "the picture is too small to read" };
  const channels = [0, 1, 2].map((k) => {
    const values = Float64Array.from(pixels, (p) => p[k]).sort();
    return PCTS.map((q) => percentile(values, q));
  });
  const ys = Float64Array.from(pixels, luma).sort();
  if (!edges) {
    edges = [percentile(ys, EDGES[0]), percentile(ys, EDGES[1])];
    if (edges[1] - edges[0] < 0.02) {
      const mid = 0.5 * (edges[0] + edges[1]);
      edges = [mid - 0.01, mid + 0.01];
    }
  }
  const acc = BANDS.map(() => [0, 0, 0, 0, 0, 0]); // weight, sum u, sum v, sum uu, sum uv, sum vv
  let used = 0;
  let squares = 0;
  for (const p of pixels) {
    if (Math.max(p[0], p[1], p[2]) >= CLIPPED) continue;
    const y = luma(p);
    const u = p[2] - y;
    const v = p[0] - y;
    used += 1;
    squares += u * u + v * v;
    const ws = weights(y, edges);
    for (let b = 0; b < 3; b++) {
      const w = ws[b];
      if (!w) continue;
      const a = acc[b];
      a[0] += w;
      a[1] += w * u;
      a[2] += w * v;
      a[3] += w * u * u;
      a[4] += w * u * v;
      a[5] += w * v * v;
    }
  }
  const bands = acc.map((a) => {
    const n = a[0];
    if (n <= 0) return { share: 0, mean: [0, 0], cov: [0, 0, 0] };
    const mu = a[1] / n;
    const mv = a[2] / n;
    return { share: n / Math.max(used, 1), mean: [mu, mv], cov: [a[3] / n - mu * mu, a[4] / n - mu * mv, a[5] / n - mv * mv] };
  });
  return {
    ok: true,
    channels,
    luma: PCTS.map((q) => percentile(ys, q)),
    edges: [edges[0], edges[1]],
    bands,
    samples: pixels.length,
    pictures: grids.length,
    tone: TONE.map((q) => percentile(ys, q)),
    chroma_rms: used ? Math.sqrt(squares / used) : 0,
  };
}

// A measurement as the answer gives it: black, mid and white per channel
// (r, g, b) and of luma, the luma band edges, and the chroma (u = b - y,
// v = r - y) mean per band. Rec. 709 display code values. As refmatch.numbers.
function numbers(st) {
  if (!st.ok) return { read: false, why: st.why };
  const chroma = {};
  BANDS.forEach((name, b) => {
    chroma[name] = st.bands[b].mean.map(r4);
  });
  return {
    black: st.channels.map((c) => r4(c[0])),
    mid: st.channels.map((c) => r4(c[1])),
    white: st.channels.map((c) => r4(c[2])),
    luma: st.luma.map(r4),
    band_edges: st.edges.map(r4),
    chroma,
  };
}

// How far a measurement is from the reference: tone, the largest difference
// in luma's black, mid or white; chroma, the largest chroma mean difference
// over the bands. As refmatch.gap.
function gap(st, ref) {
  if (!(st.ok && ref.ok)) return null;
  const tone = Math.max(...st.luma.map((x, i) => Math.abs(x - ref.luma[i])));
  const chroma = Math.max(...st.bands.map((b, i) => Math.hypot(b.mean[0] - ref.bands[i].mean[0], b.mean[1] - ref.bands[i].mean[1])));
  return { tone: r4(tone), chroma: r4(chroma) };
}

// ------------------------------------------------------------------ the fit

// The numbers the fit moves toward the reference's: luma at five points, the
// chroma mean of each band, and the chroma's strength.
function features(st) {
  const out = st.tone.slice();
  for (const b of st.bands) out.push(b.mean[0], b.mean[1]);
  out.push(st.chroma_rms);
  return out;
}

// How much each of those counts: a band either picture has almost none of
// counts for nothing. A cast is as visible as about half that difference in
// tone, so chroma counts twice.
function featureWeights(clip, ref) {
  const w = [1, 1, 1, 1, 1];
  for (let b = 0; b < 3; b++) {
    const on = clip.bands[b].share >= MIN_SHARE && ref.bands[b].share >= MIN_SHARE ? 2 : 0;
    w.push(on, on);
  }
  w.push(1);
  return w;
}

function distance(f, target, w) {
  let sum = 0;
  for (let i = 0; i < f.length; i++) sum += w[i] * (f[i] - target[i]) ** 2;
  return sum;
}

function roundValue(control, value) {
  const k = 10 ** control.places;
  return Math.round(value * k) / k;
}

// The nine values as given, a missing one at its default.
function fullValues(values) {
  const out = {};
  for (const c of CONTROLS) out[c.name] = values && Number.isFinite(values[c.name]) ? values[c.name] : c.zero;
  return out;
}

// The controls whose value is off its slider: Premiere reads it on another
// scale than NOLGIA knows, so NOLGIA does not set it.
function offSlider(values) {
  return CONTROLS.filter((c) => values && Number.isFinite(values[c.name]) && (values[c.name] < c.min || values[c.name] > c.max)).map(
    (c) => c.name + " " + values[c.name]
  );
}

// Where a control may go in a match that started at `start`.
function bounds(control, start) {
  return [Math.max(control.min, start[control.name] - control.move), Math.min(control.max, start[control.name] + control.move)];
}

// Solve a small square system (Gaussian elimination, partial pivoting).
function solve(a, b) {
  const n = b.length;
  const m = a.map((row, i) => row.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-15) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = c + 1; r < n; r++) {
      const k = m[r][c] / m[c][c];
      for (let j = c; j <= n; j++) m[r][j] -= k * m[c][j];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r][n];
    for (let j = r + 1; j < n; j++) s -= m[r][j] * x[j];
    x[r] = s / m[r][r];
  }
  return x;
}

// One damped least squares step from `from` (values) toward the reference:
// jacobian[i][j] is how far number i moves for one scale unit of control j;
// residual: the reference's numbers minus the clip's. A control that would
// leave its bounds is held there and the others solved again.
// {values, held: names held at a bound}.
function stepFrom(from, residual, jacobian, w, start, lambda) {
  const n = CONTROLS.length;
  const fixed = new Array(n).fill(null);
  const r = residual.slice();
  for (let round = 0; round <= n; round++) {
    const free = [];
    for (let j = 0; j < n; j++) if (fixed[j] === null) free.push(j);
    if (!free.length) break;
    const a = free.map((j) =>
      free.map((k) => {
        let s = 0;
        for (let i = 0; i < r.length; i++) s += w[i] * jacobian[i][j] * jacobian[i][k];
        return s + (j === k ? lambda * CONTROLS[j].penalty ** 2 : 0);
      })
    );
    const b = free.map((j) => {
      let s = 0;
      for (let i = 0; i < r.length; i++) s += w[i] * jacobian[i][j] * r[i];
      return s;
    });
    const x = solve(a, b) || new Array(free.length).fill(0);
    let out = false;
    free.forEach((j, f) => {
      const c = CONTROLS[j];
      const [lo, hi] = bounds(c, start);
      const v = from[c.name] + x[f] * c.scale;
      if (v < lo || v > hi) {
        fixed[j] = v < lo ? lo : hi;
        out = true;
        const ds = (fixed[j] - from[c.name]) / c.scale;
        for (let i = 0; i < r.length; i++) r[i] -= jacobian[i][j] * ds;
      }
    });
    if (!out) {
      const values = {};
      CONTROLS.forEach((c, j) => {
        values[c.name] = roundValue(c, fixed[j] !== null ? fixed[j] : from[c.name] + x[free.indexOf(j)] * c.scale);
      });
      return { values, held: CONTROLS.filter((c, j) => fixed[j] !== null).map((c) => c.name) };
    }
  }
  const values = {};
  CONTROLS.forEach((c, j) => {
    values[c.name] = roundValue(c, fixed[j] !== null ? fixed[j] : from[c.name]);
  });
  return { values, held: CONTROLS.filter((c, j) => fixed[j] !== null).map((c) => c.name) };
}

// Move the estimate to agree with what one measured step did (Broyden).
function broyden(jacobian, df, ds) {
  const dot = ds.reduce((s, x) => s + x * x, 0);
  if (dot < 1e-12) return;
  for (let i = 0; i < jacobian.length; i++) {
    let predicted = 0;
    for (let j = 0; j < ds.length; j++) predicted += jacobian[i][j] * ds[j];
    const k = (df[i] - predicted) / dot;
    for (let j = 0; j < ds.length; j++) jacobian[i][j] += k * ds[j];
  }
}

function scaledMove(a, b) {
  return CONTROLS.map((c) => (a[c.name] - b[c.name]) / c.scale);
}

// Match one clip. before: {values, stats} as the clip is now; ref: the
// reference's stats; measure(values): sets the values in Premiere, renders
// and reads the frame, resolves {values (as Premiere reads them back), stats};
// room(): whether there is time for one more measurement; jacobian: how the
// controls moved the numbers on an earlier clip (null: probe this one).
// Resolves {best: {values, stats, distance}, before, measured, jacobian,
// probed, out_of_time}. Premiere is left at whatever values were measured
// last: the caller sets best.values.
async function fitClip({ before, ref, measure, room, jacobian, lambda: damping }) {
  const target = features(ref);
  const w = featureWeights(before.stats, ref);
  const start = fullValues(before.values);
  const point = (values, st) => {
    const f = features(st);
    return { values: fullValues(values), stats: st, f, distance: distance(f, target, w) };
  };
  const first = point(start, before.stats);
  const tried = [first];
  const best = () => tried.reduce((a, b) => (b.distance < a.distance ? b : a));
  let J = jacobian ? jacobian.map((row) => row.slice()) : null;
  let outOfTime = false;
  const probed = !J;
  if (!J) {
    J = target.map(() => new Array(CONTROLS.length).fill(0));
    for (let j = 0; j < CONTROLS.length; j++) {
      if (!room()) {
        outOfTime = true;
        break;
      }
      const c = CONTROLS[j];
      const [lo, hi] = bounds(c, start);
      const values = Object.assign({}, start);
      values[c.name] = start[c.name] + c.step <= hi ? start[c.name] + c.step : Math.max(lo, start[c.name] - c.step);
      const got = await measure(values);
      const p = point(got.values, got.stats);
      tried.push(p);
      const ds = (p.values[c.name] - start[c.name]) / c.scale;
      if (Math.abs(ds) > 1e-9) for (let i = 0; i < target.length; i++) J[i][j] = (p.f[i] - first.f[i]) / ds;
    }
  }
  const base = damping || LAMBDA;
  let lambda = base;
  for (let s = 0; s < MAX_STEPS && !outOfTime; s++) {
    if (!room()) {
      outOfTime = true;
      break;
    }
    const from = best();
    const residual = target.map((t, i) => t - from.f[i]);
    const { values } = stepFrom(from.values, residual, J, w, start, lambda);
    if (Math.max(...scaledMove(values, from.values).map(Math.abs)) < SMALLEST_STEP) break;
    const got = await measure(values);
    const p = point(got.values, got.stats);
    tried.push(p);
    broyden(J, p.f.map((x, i) => x - from.f[i]), scaledMove(p.values, from.values));
    if (p.distance >= from.distance) {
      lambda *= 4;
    } else {
      lambda = Math.max(base, lambda / 2);
      if (from.distance - p.distance < SETTLED * from.distance) break;
    }
  }
  return { best: best(), before: first, measured: tried.length - 1, jacobian: J, probed, out_of_time: outOfTime };
}

// The values a match moved to, at `strength` (0..1) of the way from `start`.
function atStrength(start, matched, strength) {
  const out = {};
  for (const c of CONTROLS) out[c.name] = roundValue(c, start[c.name] + (matched[c.name] - start[c.name]) * strength);
  return out;
}

// A clip's own values plus the change the hero's match made, on the sliders.
function withChange(own, heroStart, heroMatched, strength) {
  const out = {};
  for (const c of CONTROLS) {
    const v = own[c.name] + (heroMatched[c.name] - heroStart[c.name]) * strength;
    out[c.name] = roundValue(c, Math.min(c.max, Math.max(c.min, v)));
  }
  return out;
}

// The controls a match left at the most it may move them, or at the slider's end.
function held(start, values) {
  return CONTROLS.filter((c) => {
    const [lo, hi] = bounds(c, start);
    const v = values[c.name];
    return v !== start[c.name] && (Math.abs(v - lo) < 1e-6 || Math.abs(v - hi) < 1e-6);
  }).map((c) => c.name);
}

// The controls whose value differs, as the answer gives them.
function changed(before, after) {
  const out = {};
  for (const c of CONTROLS) if (Math.abs(after[c.name] - before[c.name]) > 1e-9) out[c.name] = [before[c.name], after[c.name]];
  return out;
}

module.exports = {
  GRID,
  KINDS,
  MAX_PICTURES,
  PICTURE_BAR_TOLERANCE,
  CONTROLS,
  NAMES,
  BANDS,
  luma,
  weights,
  percentile,
  contentBox,
  gridOf,
  rgbaPixel,
  checkPictures,
  stats,
  numbers,
  gap,
  features,
  featureWeights,
  distance,
  fullValues,
  offSlider,
  bounds,
  solve,
  stepFrom,
  broyden,
  fitClip,
  atStrength,
  withChange,
  held,
  changed,
};
