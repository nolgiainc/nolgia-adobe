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
async function exactly(a, b, lag) {
  const shift = lag * WINDOW;
  const start = Math.max(0, shift);
  const end = Math.min(a.to - a.from, shift + (b.to - b.from));
  const length = end - start;
  if (length < MIN_OVERLAP - 2 * WINDOW) return null;
  const rate = a.sound.rate;
  if (Math.abs(b.sound.rate - rate) > 1e-6) throw new SyncError("The sounds were not written at the same rate.");
  const passage = Math.min(PASSAGE, length);
  const count = Math.max(1, Math.min(PASSAGES, Math.floor(length / passage)));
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
  // As far as the clocks can be apart at the ends, in samples.
  const turn = Math.ceil(MAX_DRIFT * far * rate);
  const reach = Math.round(SEARCH * rate) + turn;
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
  const side = reach - turn;
  const total = new Float64Array(2 * side + 1);
  let win = null;
  const all = [];
  for (let k = -turn; k <= turn; k++) {
    total.fill(0);
    for (const v of votes) {
      const move = turn + (far ? Math.round((k * v.t) / far) : 0);
      for (let i = 0; i < total.length; i++) total[i] += v.curve[i + move];
    }
    for (let i = 0; i < total.length; i++) if (!win || total[i] > win.height) win = { height: total[i], i, k };
    if (k % 8 === 0) all.push(spreadOf(total));
  }
  const slope0 = far ? win.k / far / rate : 0;
  // Each passage's own top next to the winning line, for the last decimals.
  const points = [];
  for (const v of votes) {
    const near = win.i + turn + (far ? Math.round((win.k * v.t) / far) : 0);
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
    if (points.length > 2 && wide > 60) slope = sum((p) => (p[0] - mt) * (p[1] - mv)) / tt;
    value = mv - slope * mt;
  }
  return {
    // `b` is heard this much later than the rough place says, so it starts earlier.
    start: shift - value,
    drift: slope,
    passages: votes.length,
    agree: points.length,
    sure: win.height / median(all),
  };
}

// ------------------------------------------------------------- the answer

// What counts as found. Measured on thousands of pairs made from two people's
// recorded readings through six microphones, from a lavalier to a phone in an
// echoing room, with 4 to 120 s in the clip (2026-12-31).
const SURE = 6.5; // the passages settle it
const PLACE = { stands: 6, next: 1.5 }; // or the rough place does
const CLOSE = 4.5; // from here the passages still tell the decimals

// The least likeness of the two levels for a match. By chance, short sounds
// are more alike than long ones: 0.6 at 4 s, 0.46 at 10 s, 0.32 at a minute.
function leastLike(overlap) {
  return 0.22 + 0.75 / Math.sqrt(overlap);
}

// Where clip `b` starts in clip `a`'s time, in seconds, or null, or {several}
// when it fits two places equally well. `exact` is
// false when only the rough step settled it: then it can be 30 ms off, which
// happens with two far microphones and a short clip.
async function findIn(a, b) {
  const places = roughly(a.shape, b.shape).filter((p) => p.like >= leastLike(p.overlap));
  const tried = [];
  for (const place of places) {
    const e = await exactly(a, b, place.lag);
    if (e) tried.push(Object.assign({ place }, e));
    // Nothing else comes near: the other places are not worth the time.
    if (place === places[0] && place.stands > PLACE.stands && (!places[1] || place.stands > 2 * places[1].stands)) break;
  }
  tried.sort((x, y) => y.sure - x.sure);
  const [best, other] = tried;
  const answer = (place, start, exact, e) => ({ start, exact, sure: e ? e.sure : 0, like: place.like, drift: exact && e.passages > 2 ? e.drift : 0, overlap: place.overlap });
  if (best && best.sure >= SURE) {
    // The same sound twice, such as a chorus that comes back: no telling
    // which one it is.
    if (other && other.sure >= SURE && other.sure * 1.25 >= best.sure) return { several: [best.start, other.start] };
    return answer(best.place, best.start, true, best);
  }
  const [first, second] = places;
  if (first && first.stands >= PLACE.stands && (!second || first.stands >= PLACE.next * second.stands)) {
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

// The clips that move as one: a camera's picture with its own sound (linked),
// and the tracks a recorder wrote side by side (sound only, the same start
// and end). `why` says why a group is not synced, when it is not:
//   left      on a track that stays as it is (music, effects)
//   locked    on a locked track
//   speed     at another speed than it was recorded
//   no_sound  a picture without sound, a title, a clip that is switched off
function groupsOf(clips, { locked = [], left = [] } = {}) {
  const parent = clips.map((_, i) => i);
  const top = (i) => (parent[i] === i ? i : (parent[i] = top(parent[i])));
  const join = (i, j) => (parent[top(j)] = top(i));
  const byId = new Map(clips.map((c, i) => [c.id, i]));
  clips.forEach((c, i) => {
    for (const id of c.links || []) if (byId.has(id)) join(i, byId.get(id));
  });
  const linked = clips.map((c, i) => clips.some((d, j) => j !== i && top(i) === top(j)));
  const same = new Map();
  clips.forEach((c, i) => {
    if (isVideo(c) || linked[i]) return;
    const key = c.start.toFixed(2) + "|" + c.end.toFixed(2);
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
    else if (own.every((c) => left.includes(c.track))) why = "left";
    else if (!sounds.length) why = "no_sound";
    else if (own.some((c) => c.speed !== undefined && Math.abs(c.speed - 1) > 1e-6)) why = "speed";
    return {
      clips: g.clips,
      // What it was cut from, and where that recording would start, in frames.
      item: own.every((c) => c.item) ? [...new Set(own.map((c) => c.item))].sort().join("+") : null,
      origin: first.start - (first.in || 0),
      name: first.name,
      tracks: own.map((c) => c.track),
      picture: own.some(isVideo),
      length: Math.max(...own.map((c) => c.end)) - Math.min(...own.map((c) => c.start)),
      sounds,
      why,
    };
  });
}

// Where each group belongs. `groups` carry `parts`: [{sound, from, to, shape,
// at}], `at` the second of the sequence the part starts at now. Pieces cut
// from one recording (the same `item`) go back to where they were recorded,
// so they are placed as one, by the piece that is heard best. The recording
// with the longest piece stays where it is; each other one is looked for in
// it, and then in those already found, so two cameras that never ran at the
// same time still meet through a recorder. Gives each group `shift`
// (seconds), or leaves it out when it was not found.
async function findAll(groups, { cancelled = () => false, progress = () => {} } = {}) {
  const long = (x) => Math.max(...x.parts.map((p) => p.to - p.from));
  const recordings = new Map();
  for (const g of groups) {
    const key = g.item === undefined || g.item === null ? g : g.item;
    if (!recordings.has(key)) recordings.set(key, { groups: [], parts: [] });
    const r = recordings.get(key);
    r.groups.push(g);
    // `own` is the second of the recording the part starts at.
    for (const p of g.parts) r.parts.push(Object.assign({ own: p.at - (g.origin || 0) }, p));
  }
  const order = [...recordings.values()].filter((r) => r.parts.length).sort((x, y) => long(y) - long(x));
  if (!order.length) return null;
  const placed = [];
  const place = (r, origin, found) => {
    r.origin = origin;
    for (const g of r.groups) Object.assign(g, { shift: origin - (g.origin || 0), found });
    placed.push(r);
  };
  const stays = order[0].groups.filter((g) => g.parts.length).sort((x, y) => long(y) - long(x))[0];
  stays.reference = true;
  place(order[0], stays.origin || 0, null);
  const waiting = order.slice(1);
  const asked = new Set();
  for (let again = true; again && waiting.length; ) {
    again = false;
    for (const r of waiting.slice()) {
      for (const base of placed.slice()) {
        const key = order.indexOf(r) + ">" + order.indexOf(base);
        if (asked.has(key)) continue;
        asked.add(key);
        progress(placed.length, order.length);
        let best = null;
        const longest = (x, y) => y.to - y.from - (x.to - x.from);
        search: for (const b of r.parts.sort(longest)) {
          for (const a of base.parts) {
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
        place(r, base.origin + best.a.own + best.found.start - best.b.own, best.found);
        waiting.splice(waiting.indexOf(r), 1);
        again = true;
        break;
      }
    }
  }
  for (const r of waiting) if (r.several) for (const g of r.groups) g.why = "several";
  const all = (list) => list.flatMap((r) => r.groups);
  return { reference: stays, placed: all(placed), missing: all(waiting), recordings: placed.length };
}

// Where every clip goes: [{track, start}] in the order of `clips`, in frames.
// A group with a picture moves by whole frames, a sound alone exactly (the
// reference too, by less than a frame). When something would start before the
// sequence does, everything moves right. A clip whose place is taken on its
// own track goes to the next free one above (pictures) or below (sounds), or
// to a new track; `tracks` says how many there are then.
function layout(clips, groups, { fps, tracks, closed = [] }) {
  // Pictures only land on whole frames. Rounding each one alone can put two
  // cameras a frame apart, so all of them first move by the one part of a
  // frame that leaves the least to round.
  let x = 0;
  let y = 0;
  for (const g of groups) {
    if (g.shift === undefined || !g.picture) continue;
    x += Math.cos(2 * Math.PI * g.shift * fps);
    y += Math.sin(2 * Math.PI * g.shift * fps);
  }
  const part = Math.hypot(x, y) > 1e-6 ? -Math.atan2(y, x) / (2 * Math.PI) : 0;
  const shifts = groups.map((g) => {
    if (g.shift === undefined) return 0;
    const to = g.shift * fps + part;
    return g.picture ? Math.round(to) : to;
  });
  let first = 0;
  groups.forEach((g, k) => g.clips.forEach((i) => (first = Math.min(first, clips[i].start + shifts[k]))));
  const all = Math.ceil(-first - 1e-6);
  const out = clips.map((c) => ({ track: c.track, start: c.start + all }));
  const taken = new Map();
  const free = (track, from, to) => !(taken.get(track) || []).some(([a, b]) => a < to - 0.01 && b > from + 0.01);
  const take = (track, from, to) => {
    if (!taken.has(track)) taken.set(track, []);
    taken.get(track).push([from, to]);
  };
  const moves = (g) => g.shift !== undefined && !g.reference;
  groups.forEach((g, k) => {
    if (moves(g)) return;
    for (const i of g.clips) {
      out[i].start += shifts[k];
      take(clips[i].track, out[i].start, out[i].start + clips[i].end - clips[i].start);
    }
  });
  const counts = { V: 0, A: 0 };
  for (const t of tracks) counts[t[0]] = Math.max(counts[t[0]], Number(t.slice(1)));
  const turn = groups.map((g, k) => [g, k]).filter(([g]) => moves(g)).sort((x, y) => y[0].length - x[0].length);
  for (const [g, k] of turn) {
    for (const i of g.clips) {
      const clip = clips[i];
      const start = clip.start + shifts[k] + all;
      const end = start + clip.end - clip.start;
      const kind = clip.track[0];
      let track = clip.track;
      for (let n = Number(track.slice(1)); !free(track, start, end) || (track !== clip.track && closed.includes(track)); ) track = kind + ++n;
      if (Number(track.slice(1)) > counts[kind]) counts[kind] = Number(track.slice(1));
      take(track, start, end);
      out[i] = { track, start };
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

module.exports = { SyncError, WINDOW, MIN_OVERLAP, fft, slide, prepare, shape, roughly, exactly, findIn, groupsOf, findAll, layout, misplaced, median };
