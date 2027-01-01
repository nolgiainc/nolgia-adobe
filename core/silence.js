// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The pauses in what people say on a Premiere Pro sequence, and what cutting
// them does to every clip (the `pauses` command kind). Nothing here talks to
// Premiere: the host exports the voice tracks as one WAV, this file listens
// to it and plans the cuts, and the host makes them on a copy.
//
// Times in seconds come from the sound; everything handed to the host is in
// whole frames of the sequence. A cut always rounds inward, so rounding can
// only keep more of the sound, never less.
//
// The rules are the ones NOLGIA's own edits follow (nolgia-agent mixgate.py,
// `tighten`): a voice is cut only where the sound itself is quiet, never at a
// transcript's word times, which run up to 0.15 s late.

"use strict";

const fs = require("fs");

const WINDOW = 0.01; // seconds one level covers
const SILENT = -100; // dB: what digital silence counts as
const MIN_PAUSE = 0.6; // a pause longer than this is cut (seconds)
const KEEP = 0.3; // and this much of it stays, half on each side
const BRIDGE = 0.12; // a gap shorter than this is inside a word
const MIN_SOUND = 0.1; // a sound shorter than this (a click) is not speech
// A breath: short, and never closer than this to the voice. Measured on three
// readings (2026-12-31): breaths peak 29 to 33 dB under the voice, single
// short words 1 to 11 dB over it. A second person further from the microphone
// can be 20 dB and more under it, so only what is as quiet as a breath goes,
// and the answer names every pause that had such a sound in it.
const BREATH = { under: 27, seconds: 0.6 };
const UNDER_VOICE = 34; // dB under the voice: where quiet starts
const OVER_FLOOR = 6; // and at least this far above the room's own noise
const MIN_RANGE = 20; // voice and room closer than this cannot be told apart
const MIN_CUT_FRAMES = 2; // a shorter cut is not worth an edit
const HIGH_PASS = 110; // Hz: rumble and hum under this are not listened to
const CHUNK = 4 * 1024 * 1024;

class SilenceError extends Error {
  constructor(message) {
    super(message);
    this.name = "SilenceError";
  }
}

// ------------------------------------------------------------ the sound

// The format and the place of the samples in a WAV file's first bytes.
// `size` is the file's length: a data chunk that says more (or the 0xffffffff
// of a file over 4 GB) ends where the file does.
function parseWavHeader(head, size) {
  const tag = (at) => head.toString("latin1", at, at + 4);
  if (head.length < 12 || (tag(0) !== "RIFF" && tag(0) !== "RF64") || tag(8) !== "WAVE") {
    throw new SilenceError("Premiere Pro did not write a WAV file.");
  }
  let at = 12;
  let format = null;
  while (at + 8 <= head.length) {
    const id = tag(at);
    const length = head.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= head.length) {
      let code = head.readUInt16LE(body);
      if (code === 0xfffe && length >= 26 && body + 26 <= head.length) code = head.readUInt16LE(body + 24);
      format = {
        code,
        channels: head.readUInt16LE(body + 2),
        rate: head.readUInt32LE(body + 4),
        align: head.readUInt16LE(body + 12),
        bits: head.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      if (!format) break;
      const known =
        (format.code === 1 && [16, 24, 32].includes(format.bits)) || (format.code === 3 && format.bits === 32);
      if (!known || !format.channels || !format.rate || format.align !== (format.channels * format.bits) / 8) {
        throw new SilenceError("This WAV file's format is not one NOLGIA reads (" + format.bits + " bit, code " + format.code + ").");
      }
      const available = Math.max(0, size - body);
      const bytes = length === 0xffffffff || length > available ? available : length;
      return Object.assign(format, { start: body, bytes: bytes - (bytes % format.align) });
    }
    at = body + length + (length % 2);
  }
  throw new SilenceError("This WAV file has no sound in it.");
}

function sampleReader(format) {
  if (format.code === 3) return (b, at) => b.readFloatLE(at);
  if (format.bits === 16) return (b, at) => b.readInt16LE(at) / 32768;
  if (format.bits === 24) return (b, at) => b.readIntLE(at, 3) / 8388608;
  return (b, at) => b.readInt32LE(at) / 2147483648;
}

// A second order high-pass (Butterworth), so an air conditioner does not
// hide a pause. One set of memory per channel.
function highPass(rate) {
  const w = (2 * Math.PI * Math.min(HIGH_PASS, rate / 4)) / rate;
  const alpha = Math.sin(w) / Math.SQRT2;
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cos) / 2 / a0,
    b1: -(1 + cos) / a0,
    b2: (1 + cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

// The level of each WINDOW of a WAV file in dB, the loudest channel's. The
// file is read in pieces: an hour of sound is over half a gigabyte.
async function levelsOfFile(file, { chunk = CHUNK, cancelled = () => false } = {}) {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    await handle.read(head, 0, head.length, 0);
    const format = parseWavHeader(head, size);
    const read = sampleReader(format);
    const width = format.bits / 8;
    const perWindow = Math.max(1, Math.round(format.rate * WINDOW));
    const samples = format.bytes / format.align;
    const levels = new Float64Array(Math.ceil(samples / perWindow));
    const f = highPass(format.rate);
    const memory = Array.from({ length: format.channels }, () => [0, 0, 0, 0]);
    const sums = new Float64Array(format.channels);
    let inWindow = 0;
    let n = 0;
    const close = () => {
      let loudest = 0;
      for (let c = 0; c < sums.length; c++) {
        if (sums[c] > loudest) loudest = sums[c];
        sums[c] = 0;
      }
      levels[n++] = loudest > 0 ? Math.max(SILENT, 10 * Math.log10(loudest / inWindow)) : SILENT;
      inWindow = 0;
    };
    const step = Math.max(format.align, chunk - (chunk % format.align));
    const buffer = Buffer.alloc(Math.min(step, format.bytes || format.align));
    for (let done = 0; done < format.bytes; ) {
      if (cancelled()) return null;
      const want = Math.min(buffer.length, format.bytes - done);
      const { bytesRead } = await handle.read(buffer, 0, want, format.start + done);
      const whole = bytesRead - (bytesRead % format.align);
      if (!whole) break;
      for (let at = 0; at < whole; at += format.align) {
        for (let c = 0; c < format.channels; c++) {
          const x = read(buffer, at + c * width);
          const m = memory[c];
          const y = f.b0 * x + f.b1 * m[0] + f.b2 * m[1] - f.a1 * m[2] - f.a2 * m[3];
          m[1] = m[0];
          m[0] = x;
          m[3] = m[2];
          m[2] = y;
          sums[c] += y * y;
        }
        if (++inWindow === perWindow) close();
      }
      done += whole;
    }
    if (inWindow) close();
    return { levels: levels.subarray(0, n), window: perWindow / format.rate, seconds: samples / format.rate };
  } finally {
    await handle.close();
  }
}

// ----------------------------------------------------------- the pauses

function percentile(sorted, q) {
  if (!sorted.length) return SILENT;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

// Where quiet starts for this recording: how loud the voice is, how loud the
// room is, and the level between them under which nobody speaks. `clear` is
// false when the two are too close to tell apart (music under the voice).
function threshold(levels) {
  const sorted = Float64Array.from(levels).sort();
  const loud = percentile(sorted, 0.98);
  // The voice is the level of the louder half of what is within 30 dB of the
  // loudest: a long recording with little speech still reads the speech.
  const spoken = sorted.filter((v) => v > loud - 30);
  const voice = percentile(spoken, 0.6);
  const floor = percentile(sorted, 0.05);
  const level = Math.min(voice - MIN_RANGE + 2, Math.max(voice - UNDER_VOICE, floor + OVER_FLOOR));
  return {
    voice: round(voice, 1),
    room: round(floor, 1),
    level: round(level, 1),
    clear: voice > -70 && voice - floor >= MIN_RANGE,
  };
}

function round(value, places) {
  const p = Math.pow(10, places);
  return Math.round(value * p) / p;
}

// When somebody speaks: [[start, end], ...] in seconds. Gaps inside words are
// closed first, so the end of a word is never mistaken for a click. With the
// voice's level, a breath standing alone in a pause is part of the pause;
// `soft`, when given, collects those as [start, end, dB under the voice].
function speech(levels, window, level, voice = null, soft = null) {
  const runs = [];
  let start = -1;
  for (let i = 0; i <= levels.length; i++) {
    const on = i < levels.length && levels[i] >= level;
    if (on && start < 0) start = i;
    if (!on && start >= 0) {
      const last = runs[runs.length - 1];
      if (last && (start - last[1]) * window < BRIDGE) last[1] = i;
      else runs.push([start, i]);
      start = -1;
    }
  }
  const spoken = ([a, b]) => {
    const seconds = (b - a) * window;
    if (seconds < MIN_SOUND) return false;
    if (voice === null || seconds > BREATH.seconds) return true;
    let peak = SILENT;
    for (let i = a; i < b; i++) peak = Math.max(peak, levels[i]);
    if (peak > voice - BREATH.under) return true;
    if (soft) soft.push([a * window, b * window, round(voice - peak, 0)]);
    return false;
  };
  return runs.filter(spoken).map(([a, b]) => [a * window, b * window]);
}

// The cuts that shorten each pause over `minPause` seconds to `keep`, as
// whole frames [start, end), end excluded. `trimEnds` also shortens the quiet
// before the first word and after the last one. `endFrame` is the first frame
// after everything on the sequence: a clip may end inside a frame, and the
// last cut takes all of it.
function planCuts(spans, { fps, frames, endFrame = frames, minPause = MIN_PAUSE, keep = KEEP, trimEnds = false }) {
  if (!(fps > 0)) throw new SilenceError("The sequence has no frame rate.");
  const half = keep / 2;
  const cuts = [];
  const add = (from, to) => {
    // A hair of tolerance, so 1.2 s at 25 fps is frame 30 and not 31.
    const start = Math.max(0, Math.ceil(from * fps - 1e-6));
    const end = Math.min(frames, Math.floor(to * fps + 1e-6));
    if (end - start >= MIN_CUT_FRAMES) cuts.push([start, end]);
  };
  if (!spans.length) return cuts;
  if (trimEnds && spans[0][0] > minPause) add(0, spans[0][0] - keep);
  for (let i = 1; i < spans.length; i++) {
    const from = spans[i - 1][1];
    const to = spans[i][0];
    if (to - from > minPause) add(from + half, to - half);
  }
  if (trimEnds && frames / fps - spans[spans.length - 1][1] > minPause) {
    add(spans[spans.length - 1][1] + keep, frames / fps);
    const last = cuts[cuts.length - 1];
    if (last && last[1] === frames) last[1] = Math.max(frames, endFrame);
  }
  return cuts;
}

// The cuts without the pauses the person wants left: a frame anywhere in a
// pause names it, also in the part of it that stays. Answers the cuts, and
// the frames that are in no pause.
function leavePauses(cuts, frames, { fps, keep = KEEP }) {
  const edge = Math.ceil((keep / 2) * fps) + 1;
  const inside = (f, [a, b]) => f >= a - edge && f <= b + edge;
  return {
    cuts: cuts.filter((cut) => !frames.some((f) => inside(f, cut))),
    unmatched: frames.filter((f) => !cuts.some((cut) => inside(f, cut))),
  };
}

// ------------------------------------------------------- what moves where

// Frames cut before `frame`.
function removedBefore(cuts, frame) {
  let out = 0;
  for (const [a, b] of cuts) {
    if (a >= frame) break;
    out += Math.min(b, frame) - a;
  }
  return out;
}

// What must be on the copy afterwards: each clip's pieces, in order, with
// their new start and end and how far into the clip they begin (`from`, in
// sequence frames). `leave` holds the tracks that stay as they are. The host
// reads the copy back and compares it with this, so a cut that went wrong is
// found before the person sees it.
function expectedClips(clips, cuts, leave = []) {
  const out = [];
  for (const clip of clips) {
    if (leave.includes(clip.track)) {
      out.push(Object.assign({}, clip, { from: 0 }));
      continue;
    }
    let at = clip.start;
    const piece = (to) => {
      if (to > at) {
        const start = at - removedBefore(cuts, at);
        out.push(Object.assign({}, clip, { start, end: start + (to - at), from: at - clip.start }));
      }
    };
    for (const [a, b] of cuts) {
      if (b <= at) continue;
      if (a >= clip.end) break;
      piece(Math.min(a, clip.end));
      at = Math.max(at, b);
      if (at >= clip.end) break;
    }
    if (at < clip.end) piece(clip.end);
  }
  return out;
}

// The first way `actual` is not `expected`, in words, or null. Both are lists
// of {track, name, start, end}.
function difference(expected, actual) {
  const byTrack = (list) => {
    const tracks = new Map();
    for (const c of list) {
      if (!tracks.has(c.track)) tracks.set(c.track, []);
      tracks.get(c.track).push(c);
    }
    for (const clips of tracks.values()) clips.sort((x, y) => x.start - y.start || x.end - y.end);
    return tracks;
  };
  const want = byTrack(expected);
  const got = byTrack(actual);
  for (const track of new Set([...want.keys(), ...got.keys()])) {
    const w = want.get(track) || [];
    const g = got.get(track) || [];
    if (w.length !== g.length) {
      return track + " has " + g.length + " clip" + (g.length === 1 ? "" : "s") + " where it should have " + w.length;
    }
    for (let i = 0; i < w.length; i++) {
      if (w[i].start !== g[i].start || w[i].end !== g[i].end) {
        return (
          g[i].name + " on " + track + " runs from frame " + g[i].start + " to " + g[i].end +
          " where it should run from " + w[i].start + " to " + w[i].end
        );
      }
    }
  }
  return null;
}

// Two tracks heard together: at each moment the louder one.
function loudest(a, b) {
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  const out = long.slice();
  for (let i = 0; i < short.length; i++) if (short[i] > out[i]) out[i] = short[i];
  return out;
}

// ------------------------------------------------------------ the answer

// What the cuts add up to, for the person and the agent. `pauses` lists the
// longest first, up to `limit`, `soft_sounds` the quiet sounds the cuts take
// with them, the loudest first.
function summary(spans, cuts, { fps, frames, soft = [], limit = 20 }) {
  const removed = cuts.reduce((sum, [a, b]) => sum + (b - a), 0);
  const list = cuts
    .map(([a, b]) => ({ start_frame: a, end_frame: b, at: round(a / fps, 2), seconds: round((b - a) / fps, 2) }))
    .sort((x, y) => y.seconds - x.seconds || x.start_frame - y.start_frame);
  const gone = soft
    .map(([a, b, under]) => ({ frame: Math.round(((a + b) / 2) * fps), at: round(a, 2), seconds: round(b - a, 2), db_under_voice: under }))
    .filter((s) => cuts.some(([a, b]) => s.frame >= a && s.frame < b))
    .sort((x, y) => x.db_under_voice - y.db_under_voice || x.frame - y.frame);
  return {
    pauses: cuts.length,
    removed_seconds: round(removed / fps, 2),
    length_before: round(frames / fps, 2),
    length_after: round((frames - removed) / fps, 2),
    quiet_before_first_word: spans.length ? round(spans[0][0], 2) : null,
    quiet_after_last_word: spans.length ? round(Math.max(0, frames / fps - spans[spans.length - 1][1]), 2) : null,
    longest: list.slice(0, limit),
    soft_sounds: gone.length ? gone.slice(0, limit) : undefined,
    soft_sounds_count: gone.length || undefined,
  };
}

module.exports = {
  SilenceError,
  WINDOW,
  MIN_PAUSE,
  KEEP,
  parseWavHeader,
  sampleReader,
  levelsOfFile,
  loudest,
  SILENT,
  threshold,
  speech,
  planCuts,
  leavePauses,
  removedBefore,
  expectedClips,
  difference,
  summary,
};
