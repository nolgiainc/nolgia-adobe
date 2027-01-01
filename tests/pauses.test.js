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

function wav(file, talk, { seconds = 10, bed = 0.0002, quiet = [] } = {}) {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds * 2);
  for (let i = 0; i < rate * seconds; i++) {
    const t = i / rate;
    const on = talk.some(([a, b]) => t >= a && t < b);
    const soft = quiet.find(([a, b]) => t >= a && t < b);
    data.writeInt16LE(Math.round(32767 * (on ? 0.3 : soft ? 0.3 * Math.pow(10, -soft[2] / 20) : bed) * Math.sin(2 * Math.PI * 300 * t)), i * 2);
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
function premiere({ talk = TALK, bed, clips = CLIPS, muted = [], slip = null, edit = null, markers = 0, stuck = false, quiet = [], silent = [] } = {}) {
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
        if (silent.includes(args.tracks[0])) wav(file, [], { bed: 0 });
        else wav(file, talk, { bed, quiet });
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
        if (stuck) return ok({ removed: false });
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
    assert.deepEqual(kinds(host), ["pauses_look", "pauses_sound", "pauses_sound"]);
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
    // The first and last moments of a pause stay on the timeline, and a frame there names it too.
    assert.equal((await run({ action: "find", leave_pauses: [51] })).pauses, 1);
    const all = await run({ action: "cut", leave_pauses: [51, 170] });
    assert.deepEqual([all.changed, all.pauses, all.pauses_left], [false, 0, 2]);
    assert.match(all.note, /Every pause over 0\.6 s is in leave_pauses/);
    // A frame in no pause: find says so, and cut asks before it takes the pause the person meant.
    const miss = await run({ action: "find", leave_pauses: [70, 120] });
    assert.deepEqual(miss.leave_pauses_unmatched, [120]);
    assert.match(miss.note, /Frame 120 of leave_pauses is in no pause/);
    await assert.rejects(run({ action: "cut", leave_pauses: [120] }), /Frame 120 of leave_pauses is in no pause .*Nothing was cut/);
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
    await assert.rejects(run({ action: "cut" }), /did not cut the copy as planned \(B\.mp4 on V2 runs from .*\)\. NOLGIA removed its copy\. Talk was not changed\./);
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
    await assert.rejects(run({}), new RegExp("working on the pauses in Premiere Pro right now.*Follow job " + first.job_id + " with pauses action status"));
    const stop = await run({ action: "cancel", job_id: first.job_id });
    assert.equal(stop.cancelled, true);
    assert.match(stop.note, /removes its copy\. Your sequence is not changed/);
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

// A job held at its first cut, with what the test wants to do meanwhile.
async function held(host, during) {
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
    await during({ ctl, run, first, go });
  } finally {
    go();
    ctl.shutdown();
  }
}

test("pauses: nothing else touches the timeline while the copy is open", async () => {
  await held(premiere(), async ({ ctl, run, first, go }) => {
    const asked = [];
    for (const kind of ["run", "place", "grade", "grade_ref", "preview", "export", "save", "open", "import"]) {
      ctl["do_" + kind] = async () => asked.push(kind);
    }
    const ask = (kind, args) => ctl.execute({ id: kind, kind, args, requester: "x", remaining: () => 60 }, null, () => false);
    for (const [kind, args] of [["run", { code: "1" }], ["place", { asset_id: "a" }], ["grade", {}], ["save", {}], ["preview", {}]]) {
      await assert.rejects(ask(kind, args), new RegExp("has its own copy open, so this did not start\\. Follow job " + first.job_id));
    }
    assert.deepEqual(asked, []);
    go();
    await support.until(() => ctl.pauseJobs.jobs.get(first.job_id).finished, 5, "done");
    await ask("run", { code: "1" });
    assert.deepEqual(asked, ["run"]);
    // Cancelling what is finished says so, and where the cut is.
    const late = await run({ action: "cancel", job_id: first.job_id });
    assert.equal(late.cancelled, false);
    assert.match(late.note, /already finished\. The cut is on the copy Talk, pauses cut/);
    assert.equal((await run({ action: "status", job_id: first.job_id })).changed, true);
  });
});

test("pauses: a cancel during the last step still removes the copy, and a copy that stays is named", async () => {
  for (const stuck of [false, true]) {
    const host = premiere({ stuck });
    const { ctl, run } = start(host);
    const plain = host.call;
    host.call = async function (kind, args) {
      if (kind === "pauses_end") for (const job of ctl.pauseJobs.jobs.values()) ctl.pauseJobs.cancel(job.id);
      return plain.call(this, kind, args);
    };
    try {
      const res = await run({ action: "cut" });
      assert.deepEqual([res.cancelled, res.changed], [true, false]);
      assert.equal(host.copy === null, !stuck);
      if (stuck) assert.match(res.note, /half cut copy, Talk, pauses cut, is still in the project/);
      else assert.doesNotMatch(res.note, /still in the project/);
    } finally {
      ctl.shutdown();
    }
  }
});

test("pauses: a copy Premiere Pro made after NOLGIA stopped waiting is removed", async () => {
  const host = premiere();
  const { ctl } = start(host);
  try {
    let answer;
    const plain = host.call;
    host.call = async function (kind, args) {
      const out = await plain.call(this, kind, args);
      if (kind === "pauses_begin") await new Promise((resolve) => (answer = resolve));
      return out;
    };
    const seen = [];
    const out = await ctl.callHostTimed("pauses_begin", { name: "Talk, pauses cut", leave: [] }, 0.05, (late) => {
      seen.push(late.result.copy_id);
      return ctl.callHost("pauses_drop", { copy_id: late.result.copy_id });
    });
    assert.match(out.error, /took longer than/);
    assert.ok(ctl.lateCall, "the next command waits for it");
    answer();
    await support.until(() => ctl.lateCall === null, 5, "cleaned up");
    assert.deepEqual(seen, ["c1"]);
    assert.equal(host.copy, null);
  } finally {
    ctl.shutdown();
  }
});

test("pauses: a quiet word is kept, and a sound as quiet as a breath is named", async () => {
  // 22 dB under the voice: somebody further from the microphone.
  const word = premiere({ quiet: [[2.6, 2.9, 22]] });
  const a = start(word);
  try {
    const res = await a.run({});
    assert.ok(res.longest.every((p) => p.end_frame <= 65 || p.start_frame >= 72), JSON.stringify(res.longest));
    assert.equal(res.soft_sounds, undefined);
  } finally {
    a.ctl.shutdown();
  }
  const breath = premiere({ quiet: [[2.6, 2.9, 30]] });
  const b = start(breath);
  try {
    const res = await b.run({});
    assert.equal(res.pauses, 2);
    assert.equal(res.soft_sounds.length, 1);
    assert.ok(Math.abs(res.soft_sounds[0].frame - 69) <= 1 && Math.abs(res.soft_sounds[0].db_under_voice - 30) <= 1, JSON.stringify(res.soft_sounds));
    assert.match(res.note, /1 of these pauses has a short quiet sound in it/);
    assert.equal((await b.run({ leave_pauses: [res.soft_sounds[0].frame] })).pauses, 1);
  } finally {
    b.ctl.shutdown();
  }
});

test("pauses: camera files and people are not taken for effects or music", async () => {
  const on = (clips) => premiere({ clips });
  const pair = (name, n) => [{ track: "V" + n, name, start: 0, end: 250 }, { track: "A" + n, name, start: 0, end: 250 }];
  for (const [clips, left] of [
    [pair("FX3_0012.MP4", 1).concat(pair("A_FX6_0001.MXF", 2)), []],
    [pair("FX3_0012.MP4", 1).concat([{ track: "A3", name: "Jay Song interview.wav", start: 0, end: 250 }]), []],
    [pair("Beat of the city.mp4", 1), []], // its picture is on V1
    [pair("A.mp4", 1).concat([{ track: "A3", name: "FX_door.wav", start: 10, end: 30 }]), ["A3"]],
    [pair("A.mp4", 1).concat([{ track: "A3", name: "Bright song.wav", start: 0, end: 250 }]), ["A3"]],
  ]) {
    const { ctl, run } = start(on(clips));
    try {
      assert.deepEqual((await run({})).left_alone, left, JSON.stringify(clips));
    } finally {
      ctl.shutdown();
    }
  }
});

test("trim_ends takes all of a clip that ends inside the last frame", () => {
  const silence = require("../core/silence");
  const where = { fps: 25, frames: 1000, trimEnds: true };
  assert.deepEqual(silence.planCuts([[1, 30]], where).pop(), [758, 1000]);
  assert.deepEqual(silence.planCuts([[1, 30]], Object.assign({ endFrame: 1001 }, where)).pop(), [758, 1001]);
  assert.deepEqual(silence.planCuts([[1, 39.9]], Object.assign({ endFrame: 1001 }, where)).pop(), [0, 17]);
});

test("pauses: each voice track is heard alone, and one that plays nothing is asked about", async () => {
  const good = premiere();
  const a = start(good);
  try {
    assert.equal((await a.run({})).pauses, 2);
    assert.deepEqual(good.calls.filter(([k]) => k === "pauses_sound").map(([, x]) => x.tracks), [["A1"], ["A2"]]);
  } finally {
    a.ctl.shutdown();
  }
  const solo = premiere({ silent: ["A2"] });
  const b = start(solo);
  try {
    await assert.rejects(b.run({ action: "cut" }), /A2 has clips on Talk but plays no sound at all.*switch solo off.*voice_tracks/);
    assert.ok(!kinds(solo).includes("pauses_begin"));
    assert.equal((await b.run({ voice_tracks: ["A1"] })).pauses, 2);
  } finally {
    b.ctl.shutdown();
  }
});
