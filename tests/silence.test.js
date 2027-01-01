// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// core/silence.js on made up recordings whose pauses are known.

"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const silence = require("../core/silence");

const db = (v) => Math.pow(10, v / 20);

// A repeatable noise source, so a failure is the same failure every time.
function noise(seed = 1) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return (s / 1073741824 - 1) * 1;
  };
}

// A recording: `talk` is [[start, end, level dB], ...] of a made up voice
// over a room at `room` dB, with an optional hum.
function recording({ seconds, talk, room = -62, hum = null, rate = 16000, channels = 1, bits = 16, voiceChannel = null }) {
  const total = Math.round(seconds * rate);
  const align = (channels * bits) / 8;
  const data = Buffer.alloc(total * align);
  const hiss = noise(7);
  const grain = noise(3);
  for (let i = 0; i < total; i++) {
    const t = i / rate;
    let voice = 0;
    for (const [a, b, level = -20] of talk) {
      if (t < a || t >= b) continue;
      // Syllables: the level dips four times a second, never to nothing.
      const shape = 0.45 + 0.55 * Math.abs(Math.sin(Math.PI * 4 * (t - a)));
      voice = db(level) * shape * (Math.sin(2 * Math.PI * 180 * t) + 0.6 * Math.sin(2 * Math.PI * 900 * t) + 0.3 * grain());
    }
    const base = db(room) * hiss() + (hum === null ? 0 : db(hum) * Math.sin(2 * Math.PI * 50 * t));
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-1, Math.min(0.9999, base + (voiceChannel === null || voiceChannel === c ? voice : 0)));
      const at = i * align + (c * bits) / 8;
      if (bits === 16) data.writeInt16LE(Math.round(v * 32767), at);
      else if (bits === 24) data.writeIntLE(Math.round(v * 8388607), at, 3);
      else data.writeFloatLE(v, at);
    }
  }
  return wav(data, { rate, channels, bits, code: bits === 32 ? 3 : 1 });
}

function wav(data, { rate, channels, bits, code = 1, extra = Buffer.alloc(0), dataSize = data.length }) {
  const head = Buffer.alloc(36);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE((36 + extra.length + data.length) >>> 0, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(code, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE((rate * channels * bits) / 8, 28);
  head.writeUInt16LE((channels * bits) / 8, 32);
  head.writeUInt16LE(bits, 34);
  const tag = Buffer.alloc(8);
  tag.write("data", 0, "latin1");
  tag.writeUInt32LE(dataSize, 4);
  return Buffer.concat([head, extra, tag, data]);
}

async function listen(buffer, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-silence-"));
  const file = path.join(dir, "voice.wav");
  fs.writeFileSync(file, buffer);
  try {
    const heard = await silence.levelsOfFile(file, options);
    if (!heard) return null;
    const level = silence.threshold(heard.levels);
    return Object.assign(heard, { level, spans: silence.speech(heard.levels, heard.window, level.level, level.voice) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const near = (actual, expected, slack, what) =>
  assert.ok(Math.abs(actual - expected) <= slack, what + ": " + actual + " is not within " + slack + " of " + expected);

const TALK = [
  [0.5, 2.0],
  [3.5, 5.0],
  [5.3, 6.0],
  [8.0, 9.5],
];

test("the spoken parts of a recording are found to a hundredth of a second or two", async () => {
  const { spans, level, seconds } = await listen(recording({ seconds: 10, talk: TALK }));
  assert.strictEqual(seconds, 10);
  assert.strictEqual(level.clear, true);
  assert.strictEqual(spans.length, 4);
  spans.forEach(([a, b], i) => {
    near(a, TALK[i][0], 0.02, "start " + i);
    near(b, TALK[i][1], 0.02, "end " + i);
  });
});

test("16, 24 and 32 bit files and every channel layout read the same", async () => {
  const plain = (await listen(recording({ seconds: 10, talk: TALK }))).spans;
  for (const shape of [{ bits: 24 }, { bits: 32 }, { channels: 2 }, { channels: 2, voiceChannel: 1 }, { rate: 48000 }]) {
    const { spans } = await listen(recording(Object.assign({ seconds: 10, talk: TALK }, shape)));
    assert.strictEqual(spans.length, plain.length, JSON.stringify(shape));
    spans.forEach((s, i) => near(s[0], plain[i][0], 0.02, JSON.stringify(shape)));
  }
});

test("reading in small pieces changes nothing", async () => {
  const sound = recording({ seconds: 10, talk: TALK, bits: 24, channels: 2 });
  const whole = await listen(sound);
  const pieces = await listen(sound, { chunk: 1000 });
  assert.deepStrictEqual(Array.from(pieces.levels), Array.from(whole.levels));
});

test("a cancelled job stops listening", async () => {
  assert.strictEqual(await listen(recording({ seconds: 2, talk: [] }), { cancelled: () => true }), null);
});

test("a low hum does not hide the pauses", async () => {
  const { spans, level } = await listen(recording({ seconds: 10, talk: TALK, hum: -34 }));
  assert.strictEqual(level.clear, true);
  assert.strictEqual(spans.length, 4);
});

test("a quiet speaker beside a loud one still counts as speech", async () => {
  const talk = [[0.5, 2.0, -16], [3.5, 5.0, -36], [7.0, 9.0, -16]];
  const { spans } = await listen(recording({ seconds: 10, talk, room: -75 }));
  assert.strictEqual(spans.length, 3);
});

test("steady sound under the voice is reported, not guessed at", async () => {
  const { level } = await listen(recording({ seconds: 10, talk: TALK, room: -28 }));
  assert.strictEqual(level.clear, false);
});

test("a recording with nothing in it has no voice", async () => {
  const { level, spans } = await listen(wav(Buffer.alloc(32000), { rate: 16000, channels: 1, bits: 16 }));
  assert.strictEqual(level.clear, false);
  assert.ok(spans.length <= 1);
});

test("a click in a pause does not split it, and a short gap in a word is not a pause", () => {
  const levels = new Float64Array(300).fill(-70);
  levels.fill(-20, 20, 60); // a word
  levels.fill(-20, 68, 90); // its end, after a stop consonant of 80 ms
  levels.fill(-20, 150, 154); // a click of 40 ms
  levels.fill(-20, 220, 260);
  const spans = silence.speech(levels, 0.01, -50);
  assert.deepStrictEqual(spans.map((s) => s.map((v) => Math.round(v * 100))), [[20, 90], [220, 260]]);
});

test("a breath in a pause goes with the pause; a quiet word and a quiet sentence stay", async () => {
  const talk = [
    [0.5, 2.0],
    [2.6, 3.0, -50], // a breath, 30 dB under the voice
    [3.6, 5.0],
    [6.5, 6.9, -38], // one quiet word, 18 dB under
    [8.4, 9.6, -46], // somebody far from the microphone
  ];
  const { spans } = await listen(recording({ seconds: 11, talk, room: -75 }));
  assert.deepStrictEqual(spans.map((s) => s.map((v) => Math.round(v * 10) / 10)), [[0.5, 2], [3.6, 5], [6.5, 6.9], [8.4, 9.6]]);
});

test("each pause over the limit is shortened to what is kept, on whole frames", () => {
  const spans = [[0.5, 2.0], [3.5, 5.0], [5.3, 6.0], [8.0, 9.5]];
  const cuts = silence.planCuts(spans, { fps: 25, frames: 250 });
  // 2.0 to 3.5 keeps 0.15 s on each side: 2.15 to 3.35 is frames 53.75 to
  // 83.75, rounded inward. 5.0 to 5.3 is shorter than the limit.
  assert.deepStrictEqual(cuts, [[54, 83], [154, 196]]);
  for (const [a, b] of cuts) assert.ok(Number.isInteger(a) && Number.isInteger(b));
});

test("rounding never takes a frame of speech, at any frame rate", () => {
  const random = noise(11);
  for (const fps of [23.976023976, 24, 25, 29.97002997, 30, 50, 59.94005994, 60]) {
    const spans = [];
    let t = 0.3;
    for (let i = 0; i < 40; i++) {
      const end = t + 0.5 + Math.abs(random()) * 2;
      spans.push([t, end]);
      t = end + 0.1 + Math.abs(random()) * 2;
    }
    const frames = Math.ceil(t * fps);
    for (const trimEnds of [false, true]) {
      const cuts = silence.planCuts(spans, { fps, frames, trimEnds });
      let last = 0;
      for (const [a, b] of cuts) {
        assert.ok(a >= last && b > a && b <= frames, fps + ": cuts are in order");
        last = b;
        for (const [s, e] of spans) {
          assert.ok(b / fps <= s - 0.149 || a / fps >= e + 0.149, fps + ": a cut comes within 0.15 s of speech");
        }
      }
    }
  }
});

test("the quiet at both ends stays unless it is asked for", () => {
  const spans = [[2, 3], [5, 6]];
  assert.deepStrictEqual(silence.planCuts(spans, { fps: 25, frames: 250 }), [[79, 121]]);
  assert.deepStrictEqual(silence.planCuts(spans, { fps: 25, frames: 250, trimEnds: true }), [[0, 42], [79, 121], [158, 250]]);
});

test("nobody speaking means nothing is cut", () => {
  assert.deepStrictEqual(silence.planCuts([], { fps: 25, frames: 250, trimEnds: true }), []);
});

const CUTS = [[50, 80], [150, 190]];

test("a clip under two cuts becomes three pieces that touch", () => {
  const got = silence.expectedClips([{ track: "V1", name: "A", start: 0, end: 250 }], CUTS);
  assert.deepStrictEqual(got.map((c) => [c.start, c.end, c.from]), [[0, 50, 0], [50, 120, 80], [120, 180, 190]]);
});

test("a clip inside a cut goes, one that starts in a cut loses its head, one after it moves up", () => {
  const clips = [
    { track: "V2", name: "gone", start: 55, end: 75 },
    { track: "V2", name: "head", start: 76, end: 100 },
    { track: "V2", name: "tail", start: 140, end: 160 },
    { track: "V2", name: "after", start: 200, end: 210 },
  ];
  const got = silence.expectedClips(clips, CUTS);
  assert.deepStrictEqual(got.map((c) => [c.name, c.start, c.end, c.from]), [
    ["head", 50, 70, 4],
    ["tail", 110, 120, 0],
    ["after", 130, 140, 0],
  ]);
});

test("clips that meet a cut's edge exactly are not split", () => {
  const clips = [{ track: "V1", name: "a", start: 0, end: 50 }, { track: "V1", name: "b", start: 80, end: 150 }];
  const got = silence.expectedClips(clips, CUTS);
  assert.deepStrictEqual(got.map((c) => [c.name, c.start, c.end]), [["a", 0, 50], ["b", 50, 120]]);
});

test("a track that is left alone keeps its clips where they were", () => {
  const clips = [{ track: "A3", name: "song", start: 0, end: 250 }];
  assert.deepStrictEqual(silence.expectedClips(clips, CUTS, ["A3"]), [{ track: "A3", name: "song", start: 0, end: 250, from: 0 }]);
});

test("picture and sound cut together keep the same pieces, so they stay in step", () => {
  const clips = ["V1", "A1", "A2"].map((track) => ({ track, name: track, start: 10, end: 240 }));
  const got = silence.expectedClips(clips, CUTS);
  const of = (track) => got.filter((c) => c.track === track).map((c) => [c.start, c.end, c.from]);
  assert.deepStrictEqual(of("A1"), of("V1"));
  assert.deepStrictEqual(of("A2"), of("V1"));
});

test("the copy is compared with the plan, clip by clip", () => {
  const plan = silence.expectedClips([{ track: "V1", name: "A", start: 0, end: 250 }], CUTS);
  const copy = plan.map((c) => ({ track: c.track, name: c.name, start: c.start, end: c.end }));
  assert.strictEqual(silence.difference(plan, copy.slice().reverse()), null);
  assert.match(silence.difference(plan, copy.slice(1)), /V1 has 2 clips where it should have 3/);
  copy[2] = Object.assign({}, copy[2], { start: 121, end: 181 });
  assert.match(silence.difference(plan, copy), /A on V1 runs from frame 121 to 181 where it should run from 120 to 180/);
  assert.match(silence.difference(plan, plan.concat([{ track: "V2", name: "B", start: 0, end: 4 }])), /V2 has 1 clip where it should have 0/);
});

test("the answer adds up", () => {
  const spans = [[0.5, 2.0], [3.5, 5.0], [8.0, 9.5]];
  const cuts = silence.planCuts(spans, { fps: 25, frames: 250 });
  const s = silence.summary(spans, cuts, { fps: 25, frames: 250 });
  assert.strictEqual(s.pauses, 2);
  assert.strictEqual(s.length_before, 10);
  assert.strictEqual(Math.round((s.length_after + s.removed_seconds) * 100), 1000);
  assert.ok(s.longest[0].seconds >= s.longest[1].seconds);
  assert.strictEqual(s.quiet_before_first_word, 0.5);
  assert.strictEqual(s.quiet_after_last_word, 0.5);
});

test("a file that is not a WAV, or in a format nobody reads, says so", () => {
  assert.throws(() => silence.parseWavHeader(Buffer.from("not a wav file at all"), 21), /did not write a WAV/);
  const eight = wav(Buffer.alloc(8), { rate: 8000, channels: 1, bits: 8 });
  assert.throws(() => silence.parseWavHeader(eight, eight.length), /not one NOLGIA reads/);
});

test("extra chunks are stepped over, and a data size that is too big ends at the file's end", () => {
  const list = Buffer.from("LIST\x05\x00\x00\x00hello\x00", "latin1");
  const sound = wav(Buffer.alloc(3200), { rate: 16000, channels: 1, bits: 16, extra: list, dataSize: 0xffffffff });
  const h = silence.parseWavHeader(sound, sound.length);
  assert.strictEqual(h.bytes, 3200);
  assert.strictEqual(h.start, 36 + list.length + 8);
});
