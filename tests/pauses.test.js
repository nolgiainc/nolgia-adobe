// SPDX-License-Identifier: GPL-3.0-or-later
// Cutting pauses in Premiere Pro (`pauses`): the arguments, which tracks are
// listened to and left alone, and the whole command against a stand-in
// Premiere Pro that cuts its own little timeline. The real app is driven by
// e2e_adobe.py.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const support = require("./support");
const c = require("../core/commands");
const { APPS } = require("../core/index");
const { Controller } = require("../core/controller");

const PR = APPS.PPRO;
const FPS = 25;

test("pauses arguments", () => {
  assert.deepEqual(c.validate(PR, "pauses", {}), {
    action: "find", sequence: null, voice_tracks: null, leave_tracks: null,
    min_pause: null, keep: null, trim_ends: false, leave_pauses: [],
  });
  const cut = c.validate(PR, "pauses", { action: "cut", voice_tracks: ["a3", "A3"], leave_tracks: ["V3"], min_pause: 1, keep: 0.4, leave_pauses: [120] });
  assert.deepEqual(cut.voice_tracks, ["A3"]);
  assert.deepEqual([cut.leave_tracks, cut.min_pause, cut.keep, cut.leave_pauses], [["V3"], 1, 0.4, [120]]);
  assert.deepEqual(c.validate(PR, "pauses", { action: "status", job_id: "pc-1" }), { action: "status", job_id: "pc-1" });
  for (const bad of [
    { action: "delete" }, { action: "cancel" }, { voice_tracks: "A1" }, { voice_tracks: ["V1"] }, { leave_tracks: ["Music"] },
    { min_pause: 0.1 }, { min_pause: "1" }, { keep: 0.8 }, { min_pause: 0.3 }, { leave_pauses: [1.5] }, { leave_pauses: [-1] }, { trim_ends: "yes" },
  ]) {
    assert.throws(() => c.validate(PR, "pauses", bad), c.CommandError, JSON.stringify(bad));
  }
  assert.ok(c.capabilitiesFor(PR).includes("pauses"));
  assert.throws(() => c.validate(APPS.AEFT, "pauses", {}), /cannot do "pauses"/);
});

// Talk from 0 to 2 s, 3.5 to 6 s and 8 to 10 s: two pauses, 1.5 s and 2 s.
const TALK = [[0, 2], [3.5, 6], [8, 10]];

function wav(file, talk, { seconds = 10, bed = 0.0002 } = {}) {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds * 2);
  for (let i = 0; i < rate * seconds; i++) {
    const t = i / rate;
    const on = talk.some(([a, b]) => t >= a && t < b);
    data.writeInt16LE(Math.round(32767 * (on ? 0.3 : bed) * Math.sin(2 * Math.PI * 300 * t)), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

const CLIPS = [
  { track: "V1", name: "A.mp4", start: 0, end: 250 },
  { track: "V2", name: "B.mp4", start: 30, end: 250 },
  { track: "A1", name: "A.mp4", start: 0, end: 250 },
  { track: "A2", name: "B.mp4", start: 30, end: 250 },
  { track: "A3", name: "Bright song.wav", start: 0, end: 250 },
];

// A Premiere Pro with one sequence. Its Extract is written the long way, one
// frame at a time, so it does not share the code it checks.
function premiere({ talk = TALK, bed, clips = CLIPS, muted = [], slip = null, edit = null, markers = 0 } = {}) {
  const calls = [];
  let source = clips.map((x) => Object.assign({}, x));
  let copy = null;
  const host = {
    calls,
    get copy() {
      return copy;
    },
    get source() {
      return source;
    },
    async call(kind, args) {
      calls.push([kind, args]);
      const ok = (result) => ({ ok: true, result });
      if (kind === "pauses_look") {
        const tracks = ["V1", "V2", "A1", "A2", "A3", "A4"].map((t) => {
          const on = source.filter((x) => x.track === t);
          return { track: t, name: t, video: t[0] === "V", clips: on.length, clip_names: on.map((x) => x.name), muted: muted.includes(t), locked: false };
        });
        return ok({ sequence_id: "s1", sequence: "Talk", fps: FPS, frames: 250, tracks, clips: source });
      }
      if (kind === "pauses_sound") {
        const file = path.join(args.folder, "voice.wav");
        wav(file, talk, { bed });
        if (edit) source = edit(source);
        return ok({ path: file });
      }
      if (kind === "pauses_begin") {
        copy = { name: args.name, leave: args.leave, clips: source.map((x) => Object.assign({}, x)), markers };
        return ok({ copy_id: "c1", copy: copy.name, source, clips: copy.clips, markers, was: [], display: null });
      }
      if (kind === "pauses_cut") {
        const cuts = args.cuts.slice(0, 1); // one a call
        for (const [a, b] of cuts) {
          const next = [];
          for (const clip of copy.clips) {
            if (copy.leave.includes(clip.track)) {
              next.push(clip);
              continue;
            }
            let run = null;
            for (let f = clip.start; f <= clip.end; f++) {
              const stays = f < clip.end && (f < a || f >= b);
              const at = f >= b ? f - (b - a) : f;
              if (stays && run && f === b) {
                next.push(Object.assign({}, clip, run));
                run = null;
              }
              if (stays) run = run ? { start: run.start, end: at + 1 } : { start: at, end: at + 1 };
              else if (run) {
                next.push(Object.assign({}, clip, run));
                run = null;
              }
            }
          }
          copy.clips = next;
          if (copy.markers) copy.markers--;
        }
        return ok({ done: cuts.length });
      }
      if (kind === "pauses_end") {
        if (slip) slip(copy.clips);
        return ok({ clips: copy.clips, markers: copy.markers, frames: 0, source });
      }
      if (kind === "pauses_drop") {
        copy = null;
        return ok({ removed: true });
      }
      return { ok: false, error: "no handler for " + kind };
    },
    hostId: "PPRO",
    userData: path.join(support.tempDir(), "userData"),
    documents: support.tempDir(),
    async convertImage() {},
    openURL() {},
    openPanel() {},
    broadcast() {},
    log() {},
  };
  return host;
}

function start(host) {
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  const run = (args, remaining = 60) =>
    ctl.do_pauses({ args: c.validate(PR, "pauses", args), requester: "Your agent", remaining: () => remaining, deadline: null, timeout: 60 });
  return { ctl, run };
}

const kinds = (host) => host.calls.map(([k]) => k);

test("pauses find: listens to the talk, leaves the music out, and changes nothing", async () => {
  const host = premiere();
  const { ctl, run } = start(host);
  try {
    const res = await run({});
    assert.equal(res.changed, false);
    assert.deepEqual([res.voice_tracks, res.left_alone], [["A1", "A2"], ["A3"]]);
    assert.equal(res.pauses, 2);
    assert.ok(Math.abs(res.removed_seconds - 2.9) < 0.15, String(res.removed_seconds));
    assert.equal(res.longest.length, 2);
    assert.ok(res.longest[0].seconds > res.longest[1].seconds);
    assert.match(res.note, /Nothing was changed/);
    assert.deepEqual(kinds(host), ["pauses_look", "pauses_sound"]);
    assert.ok(!fs.existsSync(host.calls[1][1].folder), "the sound is removed from this computer again");
  } finally {
    ctl.shutdown();
  }
});

test("pauses cut: on a copy, every clip checked, the person's sequence as it was", async () => {
  const host = premiere({ markers: 1 });
  const { ctl, run } = start(host);
  try {
    const res = await run({ action: "cut" });
    assert.equal(res.changed, true);
    assert.equal(res.copy, "Talk, pauses cut");
    assert.equal(res.clips_checked, 13, "four tracks in three pieces, and the song whole");
    assert.deepEqual(host.source, CLIPS);
    const cuts = host.calls.filter(([k]) => k === "pauses_cut").map(([, a]) => a.cuts);
    assert.ok(cuts[0][0][0] > cuts[0][1][0], "the last pause is cut first");
    assert.deepEqual(host.copy.clips.filter((x) => x.track === "A3"), [CLIPS[4]]);
    assert.match(res.note, /Talk is as it was/);
    assert.match(res.note, /A3 was left whole, so it runs 2\.\d s past the end of the talk/);
    assert.match(res.note, /1 marker inside a cut pause went with it/);
  } finally {
    ctl.shutdown();
  }
});

test("pauses cut: a pause the person wants stays", async () => {
  const host = premiere();
  const { ctl, run } = start(host);
  try {
    const res = await run({ action: "cut", leave_pauses: [70] }); // inside the first pause, 2 to 3.5 s
    assert.deepEqual([res.pauses, res.pauses_left], [1, 1]);
    assert.ok(res.longest[0].start_frame > 150);
  } finally {
    ctl.shutdown();
  }
});

test("pauses cut: a copy that is not as planned is removed and said", async () => {
  const host = premiere({
    slip: (clips) => {
      clips.find((x) => x.track === "V2" && x.start > 30).start += 1;
    },
  });
  const { ctl, run } = start(host);
  try {
    await assert.rejects(run({ action: "cut" }), /did not cut the copy as planned \(B\.mp4 on V2 runs from .*NOLGIA removed it\. Talk was not changed\./);
    assert.equal(host.copy, null);
  } finally {
    ctl.shutdown();
  }
});

test("pauses cut: a timeline edited while NOLGIA listens is not cut", async () => {
  const host = premiere({ edit: (clips) => clips.map((x) => Object.assign({}, x, { end: 240 })) });
  const { ctl, run } = start(host);
  try {
    await assert.rejects(run({ action: "cut" }), /The timeline changed while NOLGIA was listening/);
    assert.ok(!kinds(host).includes("pauses_cut"));
    assert.equal(host.copy, null);
  } finally {
    ctl.shutdown();
  }
});

test("pauses: sound it cannot read is said, with what to do", async () => {
  for (const [options, args, words] of [
    [{ bed: 0.1 }, {}, /cannot tell the pauses from the talking on A1, A2.*Name only the microphone tracks/],
    [{ talk: [], bed: 0 }, {}, /hears no voice on A1, A2/],
    [{ muted: ["A1", "A2"] }, {}, /There is no voice to listen to on Talk: name the tracks/],
    [{ clips: CLIPS.slice(0, 2) }, {}, /it has no sound/],
    [{}, { voice_tracks: ["A9"] }, /There is no track A9 on Talk/],
    [{}, { voice_tracks: ["A1"], leave_tracks: ["A1"] }, /A1 cannot be both/],
  ]) {
    const host = premiere(options);
    const { ctl, run } = start(host);
    try {
      await assert.rejects(run(args), words);
      assert.ok(!kinds(host).includes("pauses_begin"));
    } finally {
      ctl.shutdown();
    }
  }
});

test("pauses: no pause long enough makes no copy", async () => {
  const host = premiere();
  const { ctl, run } = start(host);
  try {
    const res = await run({ action: "cut", min_pause: 5 });
    assert.deepEqual([res.changed, res.pauses], [false, 0]);
    assert.match(res.note, /No pause is longer than 5 s/);
    assert.ok(!kinds(host).includes("pauses_begin"));
  } finally {
    ctl.shutdown();
  }
});

test("pauses: a long cut is a job to follow, one at a time, and a cancelled one leaves no copy", async () => {
  const host = premiere();
  let go;
  const gate = new Promise((resolve) => (go = resolve));
  const plain = host.call;
  host.call = async function (kind, args) {
    if (kind === "pauses_cut") await gate;
    return plain.call(this, kind, args);
  };
  const { ctl, run } = start(host);
  try {
    const first = await run({ action: "cut" }, 5.3);
    assert.equal(first.running, true);
    assert.match(first.job_id, /^pc-/);
    assert.match(first.progress, /Cutting pauses on the copy: 0 of 2/);
    await assert.rejects(run({}), /already working on pauses/);
    const stop = await run({ action: "cancel", job_id: first.job_id });
    assert.match(stop.note, /Your sequence was not changed/);
    go();
    await support.until(() => ctl.pauseJobs.jobs.get(first.job_id).finished, 5, "stopped");
    const end = await run({ action: "status", job_id: first.job_id });
    assert.deepEqual([end.running, end.cancelled, end.changed], [false, true, false]);
    assert.equal(host.copy, null);
    await assert.rejects(run({ action: "status", job_id: "pc-none" }), /No pause job pc-none/);
  } finally {
    ctl.shutdown();
  }
});
