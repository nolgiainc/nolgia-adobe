// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Cameras and recorders lined up by what they heard (the `sync` command
// kind). Nothing here talks to an app: the host writes each audio track as a
// WAV, this file finds where each clip's sound sits in the others', plans
// where every clip goes, and the host moves the clips on a copy.
//
// Two microphones in one room hear the same words at the same moment, at
// other levels and with other noise. So a clip is found in two steps:
//
//  1. Roughly. The rise and fall of the level, 100 times a second, is slid
//     along the other sound. Real matches stand far above every other place.
//  2. Exactly. Short passages of the sound itself are compared around that
//     place. Each gives its own answer, and they have to agree: that is the
//     proof, and how they drift from start to end is the two clocks' drift.
//
// A clip that does not pass both is left where it is and named. Times are in
// seconds unless a name says frames.

"use strict";

const fs = require("fs");
const { parseWavHeader, sampleReader } = require("./silence");

const WINDOW = 0.01; // seconds one level covers
const TARGET_RATE = 8000; // samples a second kept for the exact step: speech is under 4 kHz
const LOW = 150; // Hz: rumble and handling noise under this are not listened to
const FLAT = 1.5; // seconds: changes of level slower than this are not compared
const MIN_OVERLAP = 2.5; // seconds two clips must share
const HIGH = 3200; // Hz: and over this a far microphone hears mostly noise
const PASSAGE = 6; // seconds of one passage in the exact step
const PASSAGES = 16; // and how many vote, at the most
const SEARCH = 0.08; // seconds around the rough place the exact step looks in
const MAX_DRIFT = 200e-6; // two clocks run further apart than this only when something is wrong
const CHUNK = 1024 * 1024;

class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = "SyncError";
  }
}

// --------------------------------------------------------------- numbers

// An in-place FFT of 2^n points (radix 2), with its tables made once a size.
const tables = new Map();
function fft(re, im, inverse = false) {
  const n = re.length;
  let t = tables.get(n);
  if (!t) {
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / n);
      sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    t = { cos, sin };
    if (tables.size > 6) tables.clear();
    tables.set(n, t);
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let x = re[i];
      re[i] = re[j];
      re[j] = x;
      x = im[i];
      im[i] = im[j];
      im[j] = x;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let at = 0; at < n; at += size) {
      for (let k = 0; k < half; k++) {
        const wr = t.cos[k * step];
        const wi = sign * t.sin[k * step];
        const a = at + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function power2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function median(list) {
  if (!list.length) return 0;
  const s = Float64Array.from(list).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// The sum of a[i] * b[i - lag] for every lag from -(b.length - 1) to
// a.length - 1. `out[lag + b.length - 1]` is the sum at that lag.
function slide(a, b) {
  const n = power2(a.length + b.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  // Both in one transform: a real, b imaginary.
  re.set(a);
  im.set(b);
  fft(re, im);
  const pr = new Float64Array(n);
  const pi = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (n - i) % n;
    const ar = (re[i] + re[j]) / 2;
    const ai = (im[i] - im[j]) / 2;
    const br = (im[i] + im[j]) / 2;
    const bi = (re[j] - re[i]) / 2;
    pr[i] = ar * br + ai * bi;
    pi[i] = ai * br - ar * bi;
  }
  fft(pr, pi, true);
  const out = new Float64Array(a.length + b.length - 1);
  for (let lag = -(b.length - 1); lag < a.length; lag++) out[lag + b.length - 1] = pr[(lag + n) % n];
  return out;
}

// ------------------------------------------------------------- the sound

function biquad(kind, hz, rate, q) {
  const w = (2 * Math.PI * Math.min(hz, rate * 0.45)) / rate;
  const alpha = Math.sin(w) / (2 * q);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const high = kind === "high";
  const edge = high ? (1 + cos) / 2 : (1 - cos) / 2;
  return { b0: edge / a0, b1: (high ? -2 : 2) * (edge / a0), b2: edge / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
}

function through(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1;
  f.x1 = x;
  f.y2 = f.y1;
  f.y1 = y;
  return y;
}

// A WAV file as what the two steps need: `levels` in dB, 100 a second, and
// the sound itself at about 8 kHz, one channel, in the file `out` (16 bit).
// An hour is 58 MB there, in place of 690. Resolves null when cancelled.
async function prepare(file, out, { chunk = CHUNK, cancelled = () => false } = {}) {
  const handle = await fs.promises.open(file, "r");
  let target = null;
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    await handle.read(head, 0, head.length, 0);
    const format = parseWavHeader(head, size);
    const read = sampleReader(format);
    const width = format.bits / 8;
    const every = Math.max(1, Math.floor(format.rate / TARGET_RATE));
    const rate = format.rate / every;
    const perWindow = Math.round(rate * WINDOW);
    const samples = Math.floor(format.bytes / format.align / every);
    const levels = new Float32Array(Math.floor(samples / perWindow));
    const filters = [biquad("high", LOW, format.rate, Math.SQRT1_2)];
    // Two in a row make a steep edge, so nothing above half the new rate folds back.
    if (every > 1) filters.push(biquad("low", rate * 0.42, format.rate, 0.541), biquad("low", rate * 0.42, format.rate, 1.307));
    target = await fs.promises.open(out, "w");
    const step = Math.max(format.align, chunk - (chunk % format.align));
    const buffer = Buffer.alloc(Math.min(step, format.bytes || format.align));
    let phase = 0;
    let sum = 0;
    let inWindow = 0;
    let n = 0;
    for (let done = 0; done < format.bytes; ) {
      if (cancelled()) return null;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, format.bytes - done), format.start + done);
      const whole = bytesRead - (bytesRead % format.align);
      if (!whole) break;
      const kept = Buffer.alloc((Math.ceil(whole / format.align / every) + 1) * 2);
      let k = 0;
      for (let at = 0; at < whole; at += format.align) {
        let x = 0;
        for (let c = 0; c < format.channels; c++) x += read(buffer, at + c * width);
        x /= format.channels;
        for (let f = 0; f < filters.length; f++) x = through(filters[f], x);
        if (phase === 0) {
          kept.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x * 32767))), k);
          k += 2;
          sum += x * x;
          if (++inWindow === perWindow) {
            if (n < levels.length) levels[n++] = sum > 0 ? 10 * Math.log10(sum / perWindow) : -120;
            sum = 0;
            inWindow = 0;
          }
        }
        if (++phase === every) phase = 0;
      }
      await target.write(kept, 0, k);
      done += whole;
    }
    return { file: out, rate, levels: levels.subarray(0, n), seconds: samples / rate };
  } finally {
    await handle.close();
    if (target) await target.close();
  }
}

// What the rough step compares: how the level rises and falls, without how
// loud it is (two microphones differ) and without slow changes. Levels far
// under the voice all count as quiet, so two kinds of noise floor look alike.
function shape(levels) {
  const n = levels.length;
  const sorted = Float32Array.from(levels).sort();
  const loud = sorted[Math.floor(n * 0.95)] || -120;
  const room = sorted[Math.floor(n * 0.1)] || -120;
  const floor = Math.max(room, loud - 40);
  const out = new Float64Array(n);
  if (loud < -90 || loud - floor < 1) return { values: out, heard: false };
  for (let i = 0; i < n; i++) out[i] = Math.max(0, Math.min(loud + 6, levels[i]) - floor);
  // Take away the mean of the seconds around each moment.
  const half = Math.round(FLAT / WINDOW / 2);
  const sums = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sums[i + 1] = sums[i] + out[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(n, i + half + 1);
    out[i] = out[i] - (sums[b] - sums[a]) / (b - a);
  }
  return { values: out, heard: true };
}

// ---------------------------------------------------------- the rough step

// Where sound `b` starts in sound `a`, in windows (may be under 0), from
// their shapes. The likeness at each place counts for more the longer the two
// overlap there. `stands` is how far the best place is above the spread of
// all places, `next` the best other place against it. Up to `count` places.
function roughly(a, b, { count = 3 } = {}) {
  const least = Math.min(Math.round(MIN_OVERLAP / WINDOW), b.length, a.length);
  const sums = slide(a, b);
  const squares = (v) => {
    const s = new Float64Array(v.length + 1);
    for (let i = 0; i < v.length; i++) s[i + 1] = s[i] + v[i] * v[i];
    return s;
  };
  const sa = squares(a);
  const sb = squares(b);
  const score = new Float64Array(sums.length);
  const some = [];
  for (let i = 0; i < sums.length; i++) {
    const lag = i - (b.length - 1);
    const from = Math.max(0, lag);
    const to = Math.min(a.length, lag + b.length);
    if (to - from < least) continue;
    const e = (sa[to] - sa[from]) * (sb[to - lag] - sb[from - lag]);
    if (e <= 1e-9) continue;
    score[i] = (sums[i] / Math.sqrt(e)) * Math.sqrt(to - from);
    if (i % 7 === 0) some.push(Math.abs(score[i]));
  }
  const spread = median(some) * 1.4826 || 1;
  const places = [];
  const apart = Math.round(0.3 / WINDOW);
  const open = Float64Array.from(score);
  for (let k = 0; k < count; k++) {
    let best = -1;
    for (let i = 0; i < open.length; i++) if (open[i] > 0 && (best < 0 || open[i] > open[best])) best = i;
    if (best < 0) break;
    const lag = best - (b.length - 1);
    const overlap = Math.min(a.length, lag + b.length) - Math.max(0, lag);
    places.push({ lag, stands: score[best] / spread, like: score[best] / Math.sqrt(overlap), overlap: overlap * WINDOW });
    for (let i = Math.max(0, best - apart); i <= Math.min(open.length - 1, best + apart); i++) open[i] = 0;
  }
  return places;
}

// ---------------------------------------------------------- the exact step

async function samples(sound, from, count) {
  const out = new Float64Array(count);
  const first = Math.round(from * sound.rate);
  const skip = Math.max(0, -first);
  const handle = await fs.promises.open(sound.file, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, count - skip) * 2);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, first) * 2);
    for (let i = 0; i + 1 < bytesRead; i += 2) out[skip + i / 2] = buffer.readInt16LE(i) / 32768;
  } finally {
    await handle.close();
  }
  return { values: out, from: first / sound.rate };
}

// How alike two passages are at each shift from -reach to +reach samples
// (`b` later than `a` counts up), from the phase of the two sounds: every
// pitch counts nearly the same, so an echo or a microphone's color does not
// pull the answer. In units of the curve's own spread, and two samples wide
// at the least, so passages whose answers are a sample apart still meet.
function likeness(a, b, rate, reach) {
  const n = power2(Math.max(a.length * 2, a.length + reach * 2));
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  for (let i = 0; i < a.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (a.length - 1));
    ar[i] = a[i] * w;
    ai[i] = b[i] * w;
  }
  fft(ar, ai);
  const pr = new Float64Array(n);
  const pi = new Float64Array(n);
  const lowest = Math.round((LOW * n) / rate);
  const highest = Math.round((Math.min(HIGH, rate * 0.4) * n) / rate);
  for (let i = lowest; i <= highest; i++) {
    const j = n - i;
    const xr = (ar[i] + ar[j]) / 2;
    const xi = (ai[i] - ai[j]) / 2;
    const yr = (ai[i] + ai[j]) / 2;
    const yi = (ar[j] - ar[i]) / 2;
    const re = yr * xr + yi * xi;
    const im = yi * xr - yr * xi;
    const size = re * re + im * im;
    if (size <= 1e-40) continue;
    // A little of the loudness stays, so pitches with only noise weigh less.
    const weight = Math.pow(size, -0.425);
    pr[i] = re * weight;
    pi[i] = im * weight;
    pr[j] = pr[i];
    pi[j] = -pi[i];
  }
  fft(pr, pi, true);
  const out = new Float64Array(2 * reach + 1);
  for (let k = -reach; k <= reach; k++) out[k + reach] = 0.25 * pr[(k - 1 + n) % n] + 0.5 * pr[(k + n) % n] + 0.25 * pr[(k + 1 + n) % n];
  const spread = spreadOf(out);
  for (let i = 0; i < out.length; i++) out[i] /= spread;
  return out;
}

function spreadOf(curve) {
  const some = [];
  const every = Math.max(1, Math.floor(curve.length / 2000));
  for (let i = 0; i < curve.length; i += every) some.push(Math.abs(curve[i]));
  return median(some) * 1.4826 || 1;
}

// The top of the curve around index i, between samples: [index, height].
function topNear(curve, i, within) {
  let best = Math.max(0, Math.min(curve.length - 1, i));
  for (let k = Math.max(0, i - within); k <= Math.min(curve.length - 1, i + within); k++) if (curve[k] > curve[best]) best = k;
  const [a, b, c] = [curve[best - 1] || 0, curve[best], curve[best + 1] || 0];
  const bend = a - 2 * b + c;
  return [best + (bend < 0 ? Math.max(-0.5, Math.min(0.5, (a - c) / (2 * bend))) : 0), b];
}

// Where clip `b` starts in clip `a`'s time, to well under a millisecond, near
// `lag` windows. `a` and `b` are parts of prepared sounds: {sound, from, to,
// shape}. Passages from all along what they share vote together, for the
// place and for how the two clocks drift apart. `sure` is how far the winner
// stands above the spread of all places it could have been. Null when there
// is nothing to compare.
async function exactly(a, b, lag, { most = PASSAGES, drift = null, within = SEARCH } = {}) {
  const shift = lag * WINDOW;
  const start = Math.max(0, shift);
  const end = Math.min(a.to - a.from, shift + (b.to - b.from));
  const length = end - start;
  if (length < MIN_OVERLAP - 2 * WINDOW) return null;
  const rate = a.sound.rate;
  if (Math.abs(b.sound.rate - rate) > 1e-6) throw new SyncError("The sounds were not written at the same rate.");
  const passage = Math.min(PASSAGE, length);
  const count = Math.max(1, Math.min(most, Math.floor(length / passage)));
  const windows = Math.floor(passage / WINDOW);
  // In each stretch, the passage in which both hear the most.
  const chosen = [];
  for (let i = 0; i < count; i++) {
    const from = Math.round((start + (length * i) / count) / WINDOW);
    const to = Math.max(from, Math.round((start + (length * (i + 1)) / count) / WINDOW) - windows);
    let best = null;
    const stride = Math.max(1, Math.round((to - from) / 12));
    for (let at = from; at <= to; at += stride) {
      let both = 0;
      for (let k = 0; k < windows; k += 5) {
        const least = Math.min(a.shape[at + k] || 0, b.shape[at + k - lag] || 0);
        if (least > 0) both += least;
      }
      if (!best || both > best.both) best = { at, both };
    }
    if (best && best.both > 0) chosen.push(best.at * WINDOW);
  }
  if (!chosen.length) return null;
  const middle = (start + end) / 2;
  const far = Math.max(...chosen.map((t) => Math.abs(t + passage / 2 - middle)));
  // As far as the clocks can be apart at the ends, in samples. One or two
  // passages cannot tell a drift from a place.
  const turn = drift === null && chosen.length > 2 ? Math.ceil(MAX_DRIFT * far * rate) : 0;
  const known = (t) => (drift ? Math.round(drift * t * rate) : 0);
  const reach = Math.round(within * rate) + Math.max(turn, Math.abs(known(far)));
  const n = Math.floor(passage * rate);
  const votes = [];
  for (const at of chosen) {
    const x = await samples(a.sound, a.from + at, n);
    const y = await samples(b.sound, b.from + at - shift, n);
    votes.push({
      t: at + passage / 2 - middle,
      // What rounding to whole samples left of each.
      left: x.from - (a.from + at) - (y.from - (b.from + at - shift)),
      curve: likeness(x.values, y.values, rate, reach),
    });
  }
  const side = Math.round(within * rate);
  const total = new Float64Array(2 * side + 1);
  let win = null;
  const all = [];
  for (let k = -turn; k <= turn; k++) {
    total.fill(0);
    for (const v of votes) {
      const move = reach - side + (k ? Math.round((k * v.t) / far) : known(v.t));
      for (let i = 0; i < total.length; i++) total[i] += v.curve[i + move];
    }
    for (let i = 0; i < total.length; i++) if (!win || total[i] > win.height) win = { height: total[i], i, k };
    if (k % 8 === 0) all.push(spreadOf(total));
  }
  let next = 0;
  for (let i = 0; i < total.length; i++) {
    if (Math.abs(i - win.i) < 0.01 * rate) continue;
    let sum = 0;
    for (const v of votes) sum += v.curve[i + reach - side + (win.k ? Math.round((win.k * v.t) / far) : known(v.t))];
    next = Math.max(next, sum);
  }
  const slope0 = win.k ? win.k / far / rate : drift || 0;
  // Each passage's own top next to the winning line, for the last decimals.
  const points = [];
  for (const v of votes) {
    const near = win.i + reach - side + (win.k ? Math.round((win.k * v.t) / far) : known(v.t));
    const [i, height] = topNear(v.curve, near, 3);
    if (height > 2) points.push([v.t, (i - reach) / rate - v.left, height]);
  }
  let value = (win.i - side) / rate;
  let slope = slope0;
  if (points.length) {
    const sum = (f) => points.reduce((s, p) => s + p[2] * f(p), 0);
    const w = sum(() => 1);
    const mt = sum((p) => p[0]) / w;
    const mv = sum((p) => p[1]) / w;
    const tt = sum((p) => (p[0] - mt) * (p[0] - mt));
    const wide = Math.max(...points.map((p) => p[0])) - Math.min(...points.map((p) => p[0]));
    if (drift === null && points.length > 2 && wide > 60) slope = sum((p) => (p[0] - mt) * (p[1] - mv)) / tt;
    value = mv - slope * mt;
  }
  return {
    // `b` is heard this much later than the rough place says, so it starts earlier.
    start: shift - value,
    drift: slope,
    passages: votes.length,
    agree: points.length,
    sure: win.height / median(all),
    // How near another place in the same search comes, such as the next beat.
    next: next / win.height,
  };
}

// How clearly a clip must hold what only one of two places has, and how much
// more clearly than what only the other has. Measured on takes filmed to five
// songs, most of them made of loops: a wrong place scored 14 at the most, and
// that only in takes where the right one scored over 28.
const TELLS = 12;
const TWICE = 2;

// Two places in `a` that both fit `b`, such as a beat that comes back under
// other words. Only what one place has and the other has not can tell them
// apart: each is taken out of the other, band by band, and the rest is looked
// for in `b`. Answers how clearly `b` holds what only `p` has, and what only
// `q` has, both about 0 (give or take 1) when it is not there.
const PIECE = 16384; // samples compared at once: 2 s
const BAND = 100; // bins that share one gain: about 50 Hz
async function only(a, b, p, q) {
  const rate = a.sound.rate;
  const long = b.to - b.from;
  const size = PIECE / rate;
  // Clip seconds that lie inside `a` at both places.
  const from = Math.max(0, -p.start, -q.start) + 0.05;
  const to = Math.min(long, a.to - a.from - p.start, a.to - a.from - q.start) - 0.05;
  const count = Math.min(24, Math.floor((to - from) / size));
  if (count < 1) return [0, 0];
  const lowest = Math.round((LOW * PIECE) / rate);
  const highest = Math.round((Math.min(HIGH, rate * 0.4) * PIECE) / rate);
  const spectrum = async (part, at) => {
    const { values, from: real } = await samples(part.sound, part.from + at, PIECE);
    const im = new Float64Array(PIECE);
    for (let i = 0; i < PIECE; i++) values[i] *= 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (PIECE - 1));
    fft(values, im);
    // Turn back what rounding to a whole sample did.
    const late = (2 * Math.PI * (real - part.from - at) * rate) / PIECE;
    for (let i = lowest; i <= highest; i++) {
      const [c, s] = [Math.cos(late * i), Math.sin(late * i)];
      [values[i], im[i]] = [values[i] * c - im[i] * s, values[i] * s + im[i] * c];
    }
    return [values, im];
  };
  const total = [0, 0];
  const so = (n) => total.map((x) => x / Math.sqrt(n));
  // In an order that is spread over the clip wherever it stops.
  const step = [7, 5, 3, 1].find((x) => x < count && count % x) || 1;
  for (let n = 0; n < count; n++) {
    if (n >= 4) {
      const [x, y] = so(n);
      if (Math.max(x, y) > 2 * TELLS && Math.max(x, y) > 2 * TWICE * Math.min(x, y)) return [x, y];
    }
    const k = (n * step) % count;
    const at = count === 1 ? (from + to - size) / 2 : from + ((to - from - size) * k) / (count - 1);
    const t = at + size / 2 - long / 2;
    const y = await spectrum(b, at);
    const x = [await spectrum(a, at + p.start - p.drift * t), await spectrum(a, at + q.start - q.drift * t)];
    for (const side of [0, 1]) {
      const [ur, ui] = x[side];
      const [vr, vi] = x[1 - side];
      let sum = 0;
      let squares = 0;
      for (let low = lowest; low <= highest; low += BAND) {
        const top = Math.min(highest + 1, low + BAND);
        let gr = 0;
        let gi = 0;
        let e = 1e-30;
        for (let i = low; i < top; i++) {
          gr += ur[i] * vr[i] + ui[i] * vi[i];
          gi += ui[i] * vr[i] - ur[i] * vi[i];
          e += vr[i] * vr[i] + vi[i] * vi[i];
        }
        gr /= e;
        gi /= e;
        for (let i = low; i < top; i++) {
          const dr = ur[i] - gr * vr[i] + gi * vi[i];
          const di = ui[i] - gr * vi[i] - gi * vr[i];
          const size2 = (dr * dr + di * di) * (y[0][i] * y[0][i] + y[1][i] * y[1][i]);
          if (size2 <= 1e-40) continue;
          const w = Math.pow(size2, -0.35);
          sum += (y[0][i] * dr + y[1][i] * di) * w;
          squares += size2 * w * w;
        }
      }
      // Half of it is in phase by chance; the window ties neighbors together.
      if (squares) total[side] += sum / Math.sqrt(squares * 0.5 * 1.94);
    }
  }
  return so(count);
}

// ------------------------------------------------------------- the answer

// What counts as found. Measured on thousands of pairs made from two people's
// recorded readings through six microphones, from a lavalier to a phone in an
// echoing room, with 4 to 120 s in the clip (2026-12-31).
const SURE = 6.5; // the passages settle it
// A few seconds are like something else by chance more often: of 4,529
// strangers the most certain one reached 9.8 at 3 s, 7.9 at 4 s, 7.2 at 6 s.
const sureFrom = (overlap) => Math.max(SURE, 5 + 16 / overlap);
// And this without any likeness: strangers stay under 8, but one long vowel of
// the same voice at the same pitch reached 14.6 in a clip of 4 s.
const certainFrom = (overlap) => Math.max(12, 8 + 48 / overlap);
// Or the rough place does. `alike` is how far its likeness has to be over the
// least one: the music and the noise of a set bring strangers to 0.08.
const PLACE = { stands: 6, next: 1.5, alike: 0.12 };
const CLOSE = 4.5; // from here the passages still tell the decimals

// The least likeness of the two levels for a match. By chance, short sounds
// are more alike than long ones: 0.6 at 4 s, 0.46 at 10 s, 0.32 at a minute.
function leastLike(overlap) {
  return 0.22 + 0.75 / Math.sqrt(overlap);
}

// From here a place stands so far above all others that the likeness does not
// matter: over hours, two clocks that run apart blur it. Strangers stood 6.5
// at the most in 4,870 tries.
const ALONE = 16;
const RIVAL = 0.6; // of how far the first place stands out
const RIVALS = 12; // places looked at when a sound comes back again and again

// The line through points {at, origin}, which one that was heard wrong does
// not pull: {at, origin, slope, points}. Null when fewer than two agree.
function lineThrough(points) {
  const own = points.slice();
  while (own.length > 1) {
    const n = own.length;
    const at = own.reduce((x, p) => x + p.at, 0) / n;
    const origin = own.reduce((x, p) => x + p.origin, 0) / n;
    const wide = own.reduce((x, p) => x + (p.at - at) ** 2, 0);
    if (!wide) return null;
    const slope = own.reduce((x, p) => x + (p.at - at) * (p.origin - origin), 0) / wide;
    const off = (p) => Math.abs(p.origin - origin - slope * (p.at - at));
    const worst = own.reduce((x, p) => (off(p) > off(x) ? p : x));
    if (Math.abs(slope) <= MAX_DRIFT && off(worst) < 0.012) return { at, origin, slope, points: n };
    own.splice(own.indexOf(worst), 1);
  }
  return null;
}

// Two long recordings: over hours their clocks run up to a second apart,
// which smears the rough place. So stretches of `b` are found one by one
// around it, and their places have to lie on a line. Null when they do not,
// or when another place comes near.
const LONG = 900; // seconds shared
const STRETCH = 120;
const STRETCHES = 12; // over the whole, so some may be silent
async function findLong(a, b, places) {
  const [first] = places;
  const from = Math.max(0, -first.lag * WINDOW);
  const away = (MAX_DRIFT * first.overlap) / 2;
  if (places.some((p) => Math.abs(p.lag - first.lag) * WINDOW > 1 + away && p.stands > first.stands / 2)) return null;
  const points = [];
  let sure = 0;
  for (let k = 0; k < STRETCHES; k++) {
    const at = Math.round((from + ((first.overlap - STRETCH) * k) / (STRETCHES - 1)) / WINDOW);
    const part = { sound: b.sound, from: b.from + at * WINDOW, to: b.from + at * WINDOW + STRETCH, shape: b.shape.subarray(at, at + Math.round(STRETCH / WINDOW)) };
    const e = await exactly(a, part, first.lag + at, { most: 6, within: 0.1 + away });
    if (!e || e.sure < SURE || e.next > 0.75) continue;
    points.push({ at: at * WINDOW + STRETCH / 2, origin: e.start - at * WINDOW });
    sure = Math.max(sure, e.sure);
  }
  const line = lineThrough(points);
  if (!line || line.points < 4) return null;
  return { start: line.origin + line.slope * (from + first.overlap / 2 - line.at), exact: true, sure, like: first.like, drift: -line.slope, overlap: first.overlap };
}

// Where clip `b` starts in clip `a`'s time, in seconds, or null, or {several}
// when it fits two places equally well. `exact` is false when only the rough
// step settled it: then it can be 30 ms off, which happens with two far
// microphones and a short clip.
async function findIn(a, b) {
  const rough = roughly(a.shape, b.shape, { count: RIVALS });
  const long = rough.length && rough[0].overlap >= LONG && rough[0].stands >= 8 ? await findLong(a, b, rough) : null;
  if (long) return long;
  const alike = (p) => p.like >= leastLike(p.overlap) || p.stands >= ALONE;
  let first = rough.find(alike);
  if (!first && rough.length) {
    // A voice near one microphone and noise near the other: their levels do
    // not look alike, and the sound itself can still be certain.
    const e = await exactly(a, b, rough[0].lag, { most: 4 });
    if (e && e.sure >= certainFrom(rough[0].overlap)) first = rough[0];
  }
  if (!first) return null;
  // One that stands out nearly as far gets the same hearing as the first,
  // alike or not: music on a set comes back with every bar. The others get a
  // short one, and the ones far behind none, after the first three.
  const isNear = (p) => p.stands >= RIVAL * first.stands;
  const places = [first, ...rough.filter((p) => p !== first && (alike(p) || isNear(p)))];
  const tried = [];
  for (const place of places) {
    const near = isNear(place);
    if (tried.length > 2 && !near && place.like < 0.7 * first.like) continue;
    const e = await exactly(a, b, place.lag, !tried.length ? {} : near ? { drift: tried[0].drift } : { most: 2, drift: tried[0].drift });
    if (e) tried.push(Object.assign({ place }, e));
    // Nothing else comes near: the other places are not worth the time.
    if (place === first && place.stands > PLACE.stands && (!places[1] || place.stands > 2 * places[1].stands)) break;
  }
  tried.sort((x, y) => y.sure - x.sure);
  const answer = (place, start, exact, e) => ({ start, exact, sure: e ? e.sure : 0, like: place.like, drift: exact && e.passages > 2 ? e.drift : 0, overlap: place.overlap });
  const fits = tried.filter((t) => t.sure >= Math.min(SURE, Math.max(CLOSE, tried[0].sure / 2)));
  // That they share a sound takes a place that is alike, or a certain one. The
  // others only say which place it is, or that nobody can tell.
  if (fits.some((t) => t.sure >= (alike(t.place) ? sureFrom : certainFrom)(t.place.overlap))) {
    // The same sound more than once, such as a chorus that comes back: the
    // place has to win from every other one by what only it has.
    let [best] = fits;
    const beaten = new Set(); // by `best`
    for (let turn = 0; turn < 2; turn++) {
      for (const other of fits) {
        if (other === best) continue;
        if (turn && beaten.has(other)) continue;
        const [own, its] = await only(a, b, best, other);
        if (own >= TELLS && own >= TWICE * its) beaten.add(other);
        else if (turn === 0 && its >= TELLS && its >= TWICE * own) {
          best = other;
          beaten.clear();
        } else return { several: [best.start, other.start] };
      }
    }
    if (best.place !== first) best = Object.assign({ place: best.place }, (await exactly(a, b, best.place.lag)) || best);
    return answer(best.place, best.start, true, best);
  }
  const second = rough.find((p) => p !== first);
  if (first.like >= leastLike(first.overlap) + PLACE.alike && first.stands >= PLACE.stands && (!second || first.stands >= PLACE.next * second.stands)) {
    const own = tried.find((t) => t.place === first);
    const near = own && own.sure >= CLOSE && Math.abs(own.start - first.lag * WINDOW) < 0.035;
    return answer(first, near ? own.start : first.lag * WINDOW, false, own);
  }
  return null;
}

// ------------------------------------------------------------- the clips
//
// A clip, as the host reads it: {id, track, name, start, end, speed, enabled,
// links}. `start` and `end` are in frames of the sequence, with decimals: a
// sound may start inside a frame.

const isVideo = (clip) => clip.track[0] === "V";

// Whether it runs at the speed it was recorded.
const natural = (clip) => clip.speed === undefined || Math.abs(clip.speed - 1) < 1e-6;

// What keeps a group from being heard, but not from moving along when another
// piece of the same recording was found.
const FOLLOWS = ["no_sound", "off", "short", "silent"];

// The clips that move as one: a camera's picture with its own sound (linked,
// or one file that lies there in step with itself), and the tracks a recorder
// wrote side by side: sound only, the same start, end and first moment, and
// files of the same length (`media`), which two machines never write. `why`
// says why a group is not synced, when it is not:
//   left      on a track that stays as it is (music, effects), or linked to one
//   locked    on a locked track
//   speed     at another speed than it was recorded
//   off       its sound is switched off
//   no_sound  a picture without sound, a title
function groupsOf(clips, { locked = [], left = [] } = {}) {
  const parent = clips.map((_, i) => i);
  const top = (i) => (parent[i] === i ? i : (parent[i] = top(parent[i])));
  const join = (i, j) => (parent[top(j)] = top(i));
  const stays = (c) => left.includes(c.track);
  const origin = (c) => c.start - (c.in || 0);
  const byId = new Map(clips.map((c, i) => [c.id, i]));
  clips.forEach((c, i) => {
    for (const id of c.links || []) if (byId.has(id)) join(i, byId.get(id));
  });
  const files = new Map();
  clips.forEach((c, i) => {
    if (!c.item || !natural(c) || stays(c)) return;
    if (!files.has(c.item)) files.set(c.item, []);
    files.get(c.item).push(i);
  });
  for (const own of files.values()) {
    for (const i of own) {
      if (!isVideo(clips[i])) continue;
      for (const j of own) {
        const [c, d] = [clips[i], clips[j]];
        if (!isVideo(d) && Math.abs(origin(c) - origin(d)) < 0.5 && d.start < c.end && d.end > c.start) join(i, j);
      }
    }
  }
  const alone = clips.map((c, i) => !clips.some((d, j) => j !== i && top(i) === top(j)));
  const same = new Map();
  clips.forEach((c, i) => {
    if (isVideo(c) || !alone[i] || stays(c) || !(c.media || c.item)) return;
    const key = [c.start, c.end, c.in || 0].map((x) => x.toFixed(2)).join("|") + "|" + (c.media || c.item);
    if (same.has(key) && clips[same.get(key)].track !== c.track) join(same.get(key), i);
    else same.set(key, i);
  });
  const groups = new Map();
  clips.forEach((c, i) => {
    const t = top(i);
    if (!groups.has(t)) groups.set(t, { clips: [] });
    groups.get(t).clips.push(i);
  });
  return [...groups.values()].map((g) => {
    const own = g.clips.map((i) => clips[i]);
    const first = own.find(isVideo) || own[0];
    const sounds = g.clips.filter((i) => !isVideo(clips[i]) && clips[i].enabled !== false);
    let why = null;
    if (own.some((c) => locked.includes(c.track))) why = "locked";
    else if (own.some(stays)) why = "left";
    else if (!own.every(natural)) why = "speed";
    else if (!sounds.length) why = own.every(isVideo) ? "no_sound" : "off";
    return {
      clips: g.clips,
      // What it was cut from, and where that recording would start, in frames.
      item: own.every((c) => c.item) ? [...new Set(own.map((c) => c.item))].sort().join("+") : null,
      origin: origin(first),
      from: Math.min(...own.map((c) => c.start)),
      to: Math.max(...own.map((c) => c.end)),
      name: first.name,
      tracks: own.map((c) => c.track),
      picture: own.some(isVideo),
      sounds,
      why,
    };
  });
}

// Lets timers run, so the panel answers and a cancel arrives.
function breathing() {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < 40) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    last = Date.now();
  };
}

// Where each group belongs. Groups carry `parts`, the sounds to compare:
// [{sound, from, to, shape, at}], `at` the second of the sequence the part
// starts at now, and `from`, `to`, `origin` in seconds of the sequence.
//
// Pieces cut from one recording (the same `item`) go back to where they were
// recorded, those without a sound of their own too. The recording with the
// longest piece stays where it is; each other one is looked for in it, and
// then in those already found, so two cameras that never ran at the same time
// still meet through a recorder. What is left starts again from the longest
// of it: another scene, or something that belongs to nothing here.
//
// Gives each group it placed `shift` (seconds), `island` (the scene) and
// `drift` (seconds its clock is off over its length), and leaves them out
// for the others.
async function findAll(groups, { cancelled = () => false, progress = () => {} } = {}) {
  const breathe = breathing();
  const length = (p) => p.to - p.from;
  const long = (x) => Math.max(...x.parts.map(length));
  const recordings = new Map();
  for (const g of groups) {
    const parts = g.parts || [];
    if (g.why && !FOLLOWS.includes(g.why)) continue;
    const key = g.item === undefined || g.item === null ? g : g.item;
    if (!recordings.has(key)) recordings.set(key, { groups: [], parts: [] });
    const r = recordings.get(key);
    r.groups.push(g);
    // `own` is the second of the recording the part starts at.
    for (const p of parts) r.parts.push(Object.assign({}, p, { group: g, own: p.at - (g.origin || 0) }));
  }
  const order = [...recordings.values()].filter((r) => r.parts.length).sort((x, y) => long(y) - long(x));
  if (!order.length) return null;
  for (const r of order) r.parts.sort((x, y) => length(y) - length(x));
  const now = (p) => p.at + p.group.shift; // where a placed part starts
  const waiting = order.slice();
  const islands = [];
  let compared = 0;
  while (waiting.length) {
    const first = waiting.shift();
    const island = { recordings: [first], reference: first.parts[0].group };
    put(first, { at: 0, origin: island.reference.origin || 0, slope: 0 }, null, null);
    const asked = new Set();
    for (let again = true; again && waiting.length; ) {
      again = false;
      for (const r of waiting.slice()) {
        for (const base of island.recordings) {
          const key = order.indexOf(r) + ">" + order.indexOf(base);
          if (asked.has(key)) continue;
          asked.add(key);
          progress(order.length - waiting.length, order.length, ++compared);
          let best = null;
          search: for (const b of r.parts) {
            for (const a of base.parts) {
              await breathe();
              if (cancelled()) return null;
              const found = await findIn(a, b);
              if (found && found.several) {
                r.several = true;
                continue;
              }
              if (found && (!best || (found.exact && !best.found.exact) || (found.exact === best.found.exact && found.sure > best.found.sure))) best = { found, a, b };
              if (best && best.found.exact && best.found.sure > 2 * SURE) break search;
            }
          }
          if (!best) continue;
          put(r, await clockOf(r, base, best, now, breathe), best.found, base);
          island.recordings.push(r);
          waiting.splice(waiting.indexOf(r), 1);
          again = true;
          break;
        }
      }
    }
    islands.push(island);
  }
  const scenes = islands.filter((x) => x.recordings.length > 1);
  scenes.forEach((x, k) => {
    x.reference.reference = true;
    for (const g of x.recordings.flatMap((r) => r.groups)) Object.assign(g, { island: k, why: null });
  });
  for (const x of islands) {
    if (scenes.includes(x)) continue;
    const [r] = x.recordings;
    for (const g of r.groups) {
      for (const key of ["shift", "found", "drift"]) delete g[key];
      if (r.several && !g.why) g.why = "several";
    }
  }
  return { scenes: scenes.map((x) => x.reference), recordings: scenes.reduce((n, x) => n + x.recordings.length, 0) };
}

// Put the pieces of a recording where they belong: `clock` says at which
// second of the sequence the recording started, as told at its second `at`,
// and how that slides along it (`slope`). Pieces with a gap between them each
// go by the clock in their own middle. Those without move as one, so no seam
// opens; such a run is right in the middle of what it shares with `base`.
const SEAM = 0.1; // seconds
function put(r, clock, found, base) {
  const end = (g, side) => (g[side] === undefined ? g.parts.map((p) => p.at + (side === "to" ? p.to - p.from : 0)).sort((x, y) => (side === "to" ? y - x : x - y))[0] : g[side]) - (g.origin || 0);
  const all = r.groups.map((g) => ({ g, from: end(g, "from"), to: end(g, "to") })).sort((x, y) => x.from - y.from);
  const runs = [];
  for (const x of all) {
    const run = runs[runs.length - 1];
    if (run && x.from < run.to + SEAM) {
      run.to = Math.max(run.to, x.to);
      run.groups.push(x.g);
    } else runs.push({ from: x.from, to: x.to, groups: [x.g] });
  }
  const shared = base ? base.parts.map((p) => [p.at + p.group.shift - clock.origin, p.at + p.group.shift + p.to - p.from - clock.origin]) : [];
  for (const run of runs) {
    const common = shared.map(([from, to]) => [Math.max(from, run.from), Math.min(to, run.to)]).filter(([from, to]) => to > from);
    const middle = common.length ? (Math.min(...common.map((x) => x[0])) + Math.max(...common.map((x) => x[1]))) / 2 : (run.from + run.to) / 2;
    const origin = clock.origin + clock.slope * (middle - clock.at);
    for (const g of run.groups) {
      g.shift = origin - (g.origin || 0);
      g.found = found;
      g.drift = -clock.slope * (run.to - run.from) || 0;
    }
  }
}

// The clock of a recording found in `base` by one piece. Over an hour two
// clocks run a tenth of a second apart, so pieces far from that one are
// looked for too, near where they should be, and the clock is the line
// through all of them.
const FAR = 60; // seconds between two pieces that say something about a clock
async function clockOf(r, base, { found, a, b }, now, breathe) {
  const told = (a_, b_, e) => {
    const from = Math.max(0, e.start);
    const to = Math.min(a_.to - a_.from, e.start + b_.to - b_.from);
    return { at: b_.own + (from + to) / 2 - e.start, origin: now(a_) + e.start - b_.own };
  };
  const points = [told(a, b, found)];
  const [p0] = points;
  const middle = (p) => p.own + (p.to - p.from) / 2;
  const others = found.exact ? r.parts.filter((p) => p !== b && Math.abs(middle(p) - p0.at) > FAR).sort((x, y) => middle(x) - middle(y)) : [];
  const picks = new Set([0, 0.25, 0.5, 0.75, 1].map((f) => others[Math.round(f * (others.length - 1))]));
  for (const p of picks) {
    if (!p) continue;
    await breathe();
    const at = p0.origin + p.own;
    const shares = (q) => Math.min(now(q) + q.to - q.from, at + p.to - p.from) - Math.max(now(q), at);
    const q = base.parts.reduce((x, y) => (shares(y) > shares(x) ? y : x));
    if (shares(q) < MIN_OVERLAP) continue;
    const away = MAX_DRIFT * Math.abs(middle(p) - p0.at);
    const e = await exactly(q, p, Math.round((at - now(q)) / WINDOW), { within: 0.02 + away });
    if (e && e.sure >= sureFrom(Math.min(p.to - p.from, q.to - q.from)) && e.next < 0.75) points.push(told(q, p, e));
  }
  return lineThrough(points) || { at: p0.at, origin: p0.origin, slope: -found.drift || 0 };
}

// Where every clip goes: [{track, start}] in the order of `clips`, in frames.
// A group with a picture moves by whole frames, a sound alone exactly (the
// one the others go by too, by less than a frame). When something would start
// before the sequence does, everything moves right. A clip whose place is
// taken on its own track goes to the next free one above (pictures) or below
// (sounds), or to a new track; `tracks` says how many there are then.
function layout(clips, groups, { fps, tracks, closed = [] }) {
  const taken = new Map();
  const free = (track, from, to) => !(taken.get(track) || []).some(([a, b]) => a < to - 0.01 && b > from + 0.01);
  const take = (track, from, to) => {
    if (!taken.has(track)) taken.set(track, []);
    taken.get(track).push([from, to]);
  };
  const placed = (g) => g.shift !== undefined;
  for (const g of groups) if (!placed(g)) for (const i of g.clips) take(clips[i].track, clips[i].start, clips[i].end);

  // Pictures only land on whole frames. Rounding each one alone can put two
  // cameras a frame apart, so all of a scene first move by the one part of a
  // frame that leaves the least to round. A recorder the others go by moves
  // by it too: not to before the sequence, and not onto its neighbor.
  const stays = (g) => placed(g) && Math.abs(g.shift) < 1e-9;
  const alone = new Map(); // the sounds that stay, by scene, where they are so far
  for (const g of groups) {
    if (!stays(g) || g.picture) continue;
    alone.set(g.island, (alone.get(g.island) || []).concat(g.clips.map((i) => clips[i])));
  }
  const parts = new Map();
  for (const scene of new Set(groups.filter(placed).map((g) => g.island))) {
    const own = groups.filter((g) => placed(g) && g.island === scene);
    let x = 0;
    let y = 0;
    for (const g of own) {
      if (!g.picture) continue;
      x += Math.cos(2 * Math.PI * g.shift * fps);
      y += Math.sin(2 * Math.PI * g.shift * fps);
    }
    const part = Math.hypot(x, y) > 1e-6 ? -Math.atan2(y, x) / (2 * Math.PI) : 0;
    const still = alone.get(scene) || [];
    const others = [...alone].filter(([k]) => k !== scene).flatMap(([, list]) => list);
    const fits = (by) =>
      still.every((c) => c.start + by > -1e-6 && free(c.track, c.start + by, c.end + by) && !others.some((d) => d.track === c.track && d.start < c.end + by - 0.01 && d.end > c.start + by + 0.01));
    // A small part is not worth moving a recorder by nearly a frame.
    let by = Math.abs(part) < 0.05 ? 0 : (Math.abs(part) < 0.25 ? [part, 0] : [part, part + 1, part - 1]).find(fits);
    if (by === undefined || own.some((g) => g.reference && g.picture && Math.round(by))) by = 0;
    alone.set(scene, still.map((c) => ({ track: c.track, start: c.start + by, end: c.end + by })));
    parts.set(scene, by);
  }
  // Pieces of one recording keep to the same frame, however close to the edge
  // of it, until its clock has run off by most of one.
  const kept = new Map(); // where each recording starts, in whole frames
  const shifts = groups.map((g) => {
    if (!placed(g)) return 0;
    const to = g.shift * fps + parts.get(g.island);
    if (!g.picture) return to;
    const clip = clips[g.clips.find((i) => isVideo(clips[i]))];
    const from = clip.start - (clip.in || 0);
    const same = g.item && kept.has(g.item) ? Math.round(kept.get(g.item) - from) : NaN;
    const by = Math.abs(same - to) < 0.75 ? same : Math.round(to);
    kept.set(g.item, from + by);
    return by;
  });
  let first = 0;
  groups.forEach((g, k) => g.clips.forEach((i) => (first = Math.min(first, clips[i].start + shifts[k]))));
  const all = Math.ceil(-first - 1e-6) || 0;
  const out = clips.map((c) => ({ track: c.track, start: c.start + all }));
  // From here on `taken` is in the places before everything moves right.
  const counts = { V: 0, A: 0 };
  for (const t of tracks) counts[t[0]] = Math.max(counts[t[0]], Number(t.slice(1)));
  const turn = groups.map((g, k) => [g, k]).filter(([g]) => placed(g));
  turn.sort(([x], [y]) => stays(y) - stays(x) || y.to - y.from - (x.to - x.from));
  for (const [g, k] of turn) {
    for (const i of g.clips) {
      const clip = clips[i];
      const start = clip.start + shifts[k];
      const end = start + clip.end - clip.start;
      const kind = clip.track[0];
      let track = clip.track;
      for (let n = Number(track.slice(1)); !free(track, start, end) || (track !== clip.track && closed.includes(track)); ) track = kind + ++n;
      if (Number(track.slice(1)) > counts[kind]) counts[kind] = Number(track.slice(1));
      take(track, start, end);
      out[i] = { track, start: start + all };
    }
  }
  return { places: out, all, tracks: counts };
}

// The first clip that is not where the plan put it, in words, or null. Places
// are in ticks; `links` are the ids of the clips it is linked to.
function misplaced(want, have, perFrame) {
  if (want.length !== have.length) return have.length + " clips where there should be " + want.length;
  const byId = new Map(have.map((c) => [c.id, c]));
  for (const w of want) {
    const c = byId.get(w.id);
    if (!c) return w.name + " is gone";
    if (c.track !== w.track || Math.abs(Number(c.start) - w.start) > 100 || Math.abs(Number(c.end) - w.end) > 100) {
      return w.name + " is on " + c.track + " at frame " + Number((Number(c.start) / perFrame).toFixed(2)) + ", not on " + w.track + " at frame " + Number((w.start / perFrame).toFixed(2));
    }
    if (c.links.slice().sort().join() !== w.links.slice().sort().join()) return w.name + " on " + w.track + " lost the link to its sound";
  }
  return null;
}

module.exports = { SyncError, WINDOW, MIN_OVERLAP, FOLLOWS, fft, slide, prepare, shape, roughly, exactly, only, findIn, groupsOf, findAll, layout, misplaced, median };
