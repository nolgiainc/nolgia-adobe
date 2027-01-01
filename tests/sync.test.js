// SPDX-License-Identifier: GPL-3.0-or-later
// Lining cameras up by their sound (`sync`): finding one sound in another,
// what moves together, where it goes, and the whole command against a
// stand-in Premiere Pro that plays made up recordings. The real app is driven
// by e2e_adobe.py.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const support = require("./support");
const c = require("../core/commands");
const sync = require("../core/sync");
const { APPS } = require("../core/index");
const { Controller } = require("../core/controller");

const PR = APPS.PPRO;
const FPS = 25;
const TPF = 254016000000 / FPS;
const RATE = 8000;

// Repeatable chance.
function chance(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Something like talk: syllables of colored noise with pauses between them.
function talk(seconds, seed) {
  const rnd = chance(seed);
  const out = new Float32Array(Math.round(seconds * RATE));
  let i = 0;
  let low = 0;
  while (i < out.length) {
    const long = Math.round((0.08 + 0.2 * rnd()) * RATE);
    const loud = 0.1 + 0.4 * rnd();
    const soft = 0.3 + 0.6 * rnd();
    for (let k = 0; k < long && i < out.length; k++, i++) {
      low = soft * low + (1 - soft) * (2 * rnd() - 1);
      out[i] = loud * Math.sin((Math.PI * k) / long) * low * 3;
    }
    i += Math.round((rnd() < 0.15 ? 0.3 + 0.7 * rnd() : 0.02 + 0.06 * rnd()) * RATE);
  }
  return out;
}

// What a microphone that started at `from` hears of it: an echo, its own
// hiss and a clock that runs `ppm` fast.
function hear(room, from, seconds, { seed = 1, echo = 0.3, hiss = 0.004, ppm = 0 } = {}) {
  const rnd = chance(seed);
  const out = new Float32Array(Math.round(seconds * RATE));
  const at = (x) => {
    const k = Math.floor(x);
    return k < 0 || k + 1 >= room.length ? 0 : room[k] + (x - k) * (room[k + 1] - room[k]);
  };
  for (let i = 0; i < out.length; i++) {
    const x = from * RATE + i / (1 + ppm / 1e6);
    out[i] = at(x) + echo * at(x - 190) + echo * 0.6 * at(x - 410) + hiss * (2 * rnd() - 1);
  }
  return out;
}

function wav(file, sound) {
  const data = Buffer.alloc(sound.length * 2);
  for (let i = 0; i < sound.length; i++) data.writeInt16LE(Math.round(32767 * Math.max(-1, Math.min(1, sound[i]))), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

const ROOM = talk(90, 11);
const OTHER = talk(40, 99);

// ---------------------------------------------------------------- arguments

test("sync arguments", () => {
  assert.deepEqual(c.validate(PR, "sync", {}), { action: "find", sequence: null, leave_tracks: null });
  assert.deepEqual(c.validate(PR, "sync", { action: "sync", sequence: "Shoot", leave_tracks: ["a4", "V2"] }), { action: "sync", sequence: "Shoot", leave_tracks: ["A4", "V2"] });
  assert.deepEqual(c.validate(PR, "sync", { action: "status", job_id: "sy-1" }), { action: "status", job_id: "sy-1" });
  for (const bad of [{ action: "apply" }, { action: "cancel" }, { leave_tracks: "A1" }, { leave_tracks: ["Music"] }]) {
    assert.throws(() => c.validate(PR, "sync", bad), c.CommandError, JSON.stringify(bad));
  }
  assert.ok(c.capabilitiesFor(PR).includes("sync"));
  assert.throws(() => c.validate(APPS.AEFT, "sync", {}), /cannot do "sync"/);
});

// ------------------------------------------------------------ the matching

async function heard(sounds, run) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-"));
  try {
    const out = [];
    for (const [i, s] of sounds.entries()) {
      wav(path.join(folder, i + ".wav"), s);
      const sound = await sync.prepare(path.join(folder, i + ".wav"), path.join(folder, i + ".pcm"));
      out.push({ sound, from: 0, to: sound.levels.length * sync.WINDOW, at: 0, shape: sync.shape(sound.levels).values });
    }
    return await run(out);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test("sync: a clip is found in a longer recording to a fraction of a millisecond, and a stranger is not", async () => {
  await heard(
    [hear(ROOM, 5, 70), hear(ROOM, 31.2345, 20, { seed: 2, echo: 0.5, hiss: 0.02 }), hear(OTHER, 3, 30, { seed: 3 }), hear(ROOM, 0, 12, { seed: 4 })],
    async ([long, clip, stranger, early]) => {
      const found = await sync.findIn(long, clip);
      assert.ok(Math.abs(found.start - 26.2345) < 0.0005, "off by " + (found.start - 26.2345));
      assert.equal(found.exact, true);
      assert.equal(await sync.findIn(long, stranger), null);
      // It began before the long one did: a place before 0.
      assert.ok(Math.abs((await sync.findIn(long, early)).start + 5) < 0.0005);
    }
  );
});

test("sync: a sound that comes back is not guessed at", async () => {
  const twice = new Float32Array(60 * RATE);
  twice.set(ROOM.subarray(0, 28 * RATE), 0);
  twice.set(ROOM.subarray(0, 28 * RATE), 30 * RATE);
  await heard([hear(twice, 0, 60), hear(ROOM, 5, 10, { seed: 7 })], async ([song, clip]) => {
    const { several } = await sync.findIn(song, clip);
    assert.deepEqual(several.map((x) => Math.round(x)).sort((a, b) => a - b), [5, 35]);
    const groups = [{ parts: [song] }, { parts: [clip] }];
    await sync.findAll(groups);
    assert.deepEqual([groups[1].shift, groups[1].why], [undefined, "several"]);
  });
});

test("sync: a clock that runs fast is measured, and the clip is right in its middle", async () => {
  await heard([hear(ROOM, 0, 85), hear(ROOM, 10, 70, { seed: 5, ppm: 100 })], async ([long, clip]) => {
    const found = await sync.findIn(long, clip);
    assert.ok(Math.abs(Math.abs(found.drift) - 1e-4) < 2e-5, "drift " + found.drift);
    const middle = found.start + 35;
    assert.ok(Math.abs(middle - (10 + 35 / 1.0001)) < 0.0005, "middle at " + middle);
  });
});

// ------------------------------------------------- what moves, and where to

const clip = (id, track, start, end, more = {}) => Object.assign({ id, track, name: id, start, end, speed: 1, enabled: true, links: [], item: id, in: 0 }, more);

test("sync: a picture moves with its sound, a recorder's tracks move together, and what cannot move says why", () => {
  const clips = [
    clip("v", "V1", 0, 100, { links: ["v", "a"] }),
    clip("a", "A1", 0, 100, { links: ["v", "a"] }),
    clip("l1", "A2", 10, 200),
    clip("l2", "A3", 10, 200),
    clip("slow", "A4", 0, 90, { speed: 0.5 }),
    clip("title", "V2", 0, 50),
    clip("off", "A5", 0, 70, { enabled: false }),
    clip("lock", "A6", 0, 60),
    clip("song", "A7", 0, 500),
  ];
  const groups = sync.groupsOf(clips, { locked: ["A6"], left: ["A7"] });
  assert.deepEqual(groups.map((g) => [g.tracks.join("+"), g.why, g.sounds.length]), [
    ["V1+A1", null, 1], ["A2+A3", null, 2], ["A4", "speed", 1], ["V2", "no_sound", 0], ["A5", "no_sound", 0], ["A6", "locked", 1], ["A7", "left", 1],
  ]);
});

test("sync: clips that would lie on each other go to a free track, and nothing starts before the sequence", () => {
  const clips = [
    clip("v1", "V1", 0, 100, { links: ["v1", "a1"] }), clip("a1", "A1", 0, 100, { links: ["v1", "a1"] }),
    clip("v2", "V1", 100, 160, { links: ["v2", "a2"] }), clip("a2", "A1", 100, 160, { links: ["v2", "a2"] }),
    clip("v3", "V1", 160, 200, { links: ["v3", "a3"] }), clip("a3", "A1", 160, 200, { links: ["v3", "a3"] }),
  ];
  const groups = sync.groupsOf(clips);
  Object.assign(groups[0], { shift: 0, reference: true });
  groups[1].shift = -110 / FPS; // starts 10 frames before the first
  groups[2].shift = -140 / FPS; // over both
  const plan = sync.layout(clips, groups, { fps: FPS, tracks: ["V1", "V2", "V3", "A1", "A2"], closed: ["V2"] });
  assert.equal(plan.all, 10);
  assert.deepEqual(plan.places.map((p) => p.track + "@" + p.start), ["V1@10", "A1@10", "V3@0", "A2@0", "V4@30", "A3@30"]);
  assert.deepEqual(plan.tracks, { V: 4, A: 3 });
});

test("sync: cameras share the part of a frame that leaves the least to round", () => {
  const clips = [clip("rec", "A1", 0, 500), clip("v1", "V1", 0, 100), clip("v2", "V2", 0, 100)];
  const groups = sync.groupsOf(clips);
  Object.assign(groups[0], { shift: 0, reference: true });
  // 10.45 and 20.55 frames: rounded alone they would be 11 frames apart.
  groups[1].shift = 10.45 / FPS;
  groups[2].shift = 20.55 / FPS;
  const { places } = sync.layout(clips, groups, { fps: FPS, tracks: ["V1", "V2", "A1"] });
  assert.equal(places[2].start - places[1].start, 10);
  assert.ok(Math.abs(places[1].start - places[0].start - 10.45) < 0.51);
});

test("sync: pieces of one recording go by the piece that is heard, and meet again without a gap", async () => {
  await heard([hear(ROOM, 0, 80), hear(ROOM, 20, 15, { seed: 6 }), new Float32Array(RATE * 5)], async ([long, piece]) => {
    const groups = [
      { parts: [Object.assign({}, long, { at: 3 })], item: "rec", origin: 3 },
      { parts: [Object.assign({}, piece, { at: 50 })], item: "cam", origin: 48 }, // 2 s into the recording
      { parts: [], item: "cam", origin: 70 }, // silent
    ];
    const all = await sync.findAll(groups);
    assert.equal(all.recordings, 2);
    assert.equal(groups[0].shift, 0);
    assert.ok(Math.abs(50 + groups[1].shift - 23) < 0.001);
    assert.ok(Math.abs(48 + groups[1].shift - (70 + groups[2].shift)) < 1e-9);
  });
});

// ------------------------------------------------------- the whole command

// A Premiere Pro with one sequence of made up recordings. `sounds` is what
// each file holds; a track plays what its clips show of them.
function premiere({ clips, sounds, tracks = ["V1", "V2", "V3", "A1", "A2", "A3", "A4"], locked = [], names = {}, edit = null, slip = null, apart = false, transitions = 0 }) {
  const calls = [];
  const host = (x) => Object.assign({}, x, { start: String(Math.round(x.start * TPF)), end: String(Math.round(x.end * TPF)), in: String(Math.round(x.in * TPF)) });
  let source = clips.map(host);
  let copy = null;
  let more = 0;
  return {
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
      if (kind === "sync_look") {
        const list = tracks.map((t) => {
          const on = source.filter((x) => x.track === t);
          return { track: t, name: names[t] || t, video: t[0] === "V", clips: on.length, clip_names: on.map((x) => x.name), muted: false, locked: locked.includes(t) };
        });
        return ok({ sequence_id: "s1", sequence: "Shoot", fps: FPS, ticks_per_frame: TPF, tracks: list, clips: source });
      }
      if (kind === "pauses_sound") {
        const own = source.filter((x) => x.track === args.tracks[0]);
        const out = new Float32Array(Math.round((Math.max(...source.map((x) => Number(x.end))) / TPF / FPS) * RATE));
        for (const x of own) {
          const sound = sounds[x.item] || [];
          const at = Math.round((Number(x.start) / TPF / FPS) * RATE);
          const from = Math.round((Number(x.in) / TPF / FPS) * RATE);
          const long = Math.round(((Number(x.end) - Number(x.start)) / TPF / FPS) * RATE);
          for (let i = 0; i < long; i++) out[at + i] = sound[from + i] || 0;
        }
        const file = path.join(args.folder, "voice.wav");
        wav(file, out);
        if (edit) source = edit(source);
        return ok({ path: file });
      }
      if (kind === "sync_begin") {
        const id = (x) => "c" + x;
        copy = { name: args.name, tracks: null, clips: source.map((x) => Object.assign({}, x, { id: id(x.id), links: x.links.map(id) })) };
        return ok({ copy_id: "c1", copy: copy.name, open_id: "s1", source, clips: copy.clips.map((x) => Object.assign({}, x)) });
      }
      if (kind === "sync_move") {
        copy.tracks = args.tracks;
        const [group] = args.moves; // one a call
        for (const m of group) {
          const x = copy.clips.find((y) => y.id === m.id);
          assert.equal(x.track, m.from);
          const long = Number(x.end) - Number(x.start);
          Object.assign(x, { track: m.to, start: m.start, end: String(Number(m.start) + long) });
        }
        if (apart) for (const x of copy.clips) x.links = [];
        const t = more ? 0 : transitions;
        more++;
        return ok({ done: 1, transitions: t });
      }
      if (kind === "sync_end") {
        if (slip) slip(copy.clips);
        return ok({ relinked: 0, clips: copy.clips, source });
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
}

function start(host) {
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  const ask = (kind, args, remaining = 60) => {
    const command = { kind, args: c.validate(PR, kind, args), requester: "Your agent", remaining: () => remaining, deadline: null, timeout: 60 };
    ctl.refuseDuringCopyJobs(command);
    return ctl["do_" + kind](command);
  };
  return { ctl, ask: async (kind, args, remaining) => ask(kind, args, remaining), run: async (args, remaining) => ask("sync", args, remaining) };
}

// A camera's picture and sound.
const camera = (name, n, start, seconds, more = {}) => {
  const links = ["v" + name, "a" + name];
  const own = Object.assign({ name: name + ".mp4", item: name, links }, more);
  return [clip("v" + name, "V" + n, start, start + seconds * FPS, own), clip("a" + name, "A" + n, start, start + seconds * FPS, own)];
};

// The recorder ran from 4 s, camera A from 10 s, camera B from 40 s.
const SHOOT = {
  clips: [...camera("A", 1, 0, 40), ...camera("B", 1, 40 * FPS, 20), clip("rec", "A3", 50, 50 + 70 * FPS, { name: "rec.wav" }), clip("song", "A4", 0, 30 * FPS, { name: "Bright song.wav" })],
  sounds: { A: hear(ROOM, 10, 40, { seed: 21 }), B: hear(ROOM, 40, 20, { seed: 22, echo: 0.5 }), rec: hear(ROOM, 4, 70, { seed: 23, echo: 0 }), song: OTHER },
};
const at = (list, id) => {
  const x = list.find((y) => y.id === id);
  return x.track + "@" + Number((Number(x.start) / TPF).toFixed(1));
};

test("sync: find says what belongs where and changes nothing", async () => {
  const host = premiere(SHOOT);
  const { ctl, run } = start(host);
  try {
    const res = await run({});
    assert.equal(res.changed, false);
    assert.equal(res.reference, "rec.wav");
    assert.equal(res.synced, 2);
    assert.deepEqual(res.clips.map((x) => [x.name, x.status]), [["A.mp4", "synced"], ["B.mp4", "synced"], ["rec.wav", "reference"]]);
    // The recorder starts at 2 s here, so camera A belongs at 8 s, B at 38 s.
    assert.deepEqual(res.clips.slice(0, 2).map((x) => x.moved_seconds), [8, -2]);
    assert.match(res.note, /action sync moves the clips on a copy of Shoot\..*A4 was left as it is\./);
    assert.ok(!host.calls.some(([k]) => k === "sync_begin"));
  } finally {
    ctl.shutdown();
  }
});

test("sync: the clips move on a copy, with their sound, to a free track where they overlap", async () => {
  const host = premiere(Object.assign({ transitions: 2 }, SHOOT));
  const { ctl, run } = start(host);
  try {
    const res = await run({ action: "sync" });
    assert.equal(res.changed, true);
    assert.equal(res.copy, "Shoot, synced");
    assert.equal(res.clips_checked, 6);
    assert.deepEqual(["cvA", "caA", "cvB", "caB", "crec", "csong"].map((id) => at(host.copy.clips, id)), ["V1@200", "A1@200", "V2@950", "A2@950", "A3@50", "A4@0"]);
    assert.deepEqual(res.clips[1].to_tracks, ["V2", "A2"]);
    assert.equal(res.transitions_removed, 2);
    assert.match(res.note, /on a copy, Shoot, synced, which is open now\. Shoot is as it was\..*2 transitions were taken off/);
    assert.deepEqual(["vA", "aA", "vB", "aB"].map((id) => at(host.source, id)), ["V1@0", "A1@0", "V1@1000", "A1@1000"]);
    // Linked clips go in one move.
    const moves = host.calls.filter(([k]) => k === "sync_move").flatMap(([, a]) => a.moves);
    assert.ok(moves.some((m) => m.length === 2 && m[0].id === "cvB" && m[1].id === "caB"));
  } finally {
    ctl.shutdown();
  }
});

test("sync: a timeline that is in sync stays as it is, and a stranger is named and left", async () => {
  const clips = [...camera("A", 1, 200, 40), ...camera("X", 2, 0, 25), clip("rec", "A3", 50, 50 + 70 * FPS, { name: "rec.wav" })];
  const host = premiere({ clips, sounds: Object.assign({ X: hear(OTHER, 2, 25, { seed: 31 }) }, SHOOT.sounds) });
  const { ctl, run } = start(host);
  try {
    const res = await run({ action: "sync" });
    assert.equal(res.changed, false);
    assert.match(res.note, /in sync already\. Nothing was changed\. Not synced, because its sound is in none of the others: X\.mp4\./);
    assert.ok(!host.calls.some(([k]) => k === "sync_begin"));
  } finally {
    ctl.shutdown();
  }
});

test("sync: nothing in common, one source, or an unknown track changes nothing and says so", async () => {
  const clips = [...camera("A", 1, 0, 40), ...camera("X", 2, 0, 25)];
  const sounds = Object.assign({ X: hear(OTHER, 2, 25, { seed: 31 }) }, SHOOT.sounds);
  let { ctl, run } = start(premiere({ clips, sounds }));
  try {
    const res = await run({ action: "sync" });
    assert.deepEqual([res.changed, res.synced], [false, 0]);
    assert.match(res.note, /found no two clips here that heard the same thing/);
    await assert.rejects(run({ leave_tracks: ["A9"] }), /There is no track A9 on Shoot/);
  } finally {
    ctl.shutdown();
  }
  ({ ctl, run } = start(premiere({ clips: clips.slice(0, 2), sounds })));
  try {
    await assert.rejects(run({}), /needs at least two cameras or recorders with sound on Shoot/);
  } finally {
    ctl.shutdown();
  }
  ({ ctl, run } = start(premiere({ clips, sounds: { A: sounds.A } })));
  try {
    await assert.rejects(run({}), /hears only A\.mp4\. Put each one on the timeline with its sound\. If a track is soloed/);
  } finally {
    ctl.shutdown();
  }
  ({ ctl, run } = start(premiere({ clips, sounds, locked: ["A2"] })));
  try {
    await assert.rejects(run({}), /Clips on locked tracks are not moved/);
  } finally {
    ctl.shutdown();
  }
});

test("sync: a copy that is not as planned is removed again", async () => {
  for (const [wrong, says] of [
    [{ slip: (list) => (list[0].start = String(Number(list[0].start) + TPF)) }, /A\.mp4 is on V1 at frame 201, not on V1 at frame 200/],
    [{ apart: true }, /A\.mp4 on V1 lost the link to its sound/],
    [{ slip: (list) => list.pop() }, /5 clips where there should be 6/],
    [{ edit: (list) => list.map((x) => (x.id === "vA" ? Object.assign({}, x, { start: String(TPF) }) : x)) }, /changed while NOLGIA was listening/],
  ]) {
    const host = premiere(Object.assign({}, SHOOT, wrong));
    const { ctl, run } = start(host);
    try {
      await assert.rejects(run({ action: "sync" }), (e) => says.test(e.message) && /NOLGIA removed its copy\. Shoot was not changed\./.test(e.message));
      assert.equal(host.copy, null);
    } finally {
      ctl.shutdown();
    }
  }
});

test("sync: a long one is a job, other commands wait for it, and a cancelled one leaves no copy", async () => {
  const host = premiere(SHOOT);
  let go;
  const gate = new Promise((resolve) => (go = resolve));
  const plain = host.call;
  host.call = async function (kind, args) {
    if (kind === "sync_move") await gate;
    return plain.call(this, kind, args);
  };
  const { ctl, ask, run } = start(host);
  try {
    let first = await run({ action: "sync" }, 6);
    assert.equal(first.running, true);
    assert.match(first.job_id, /^sy-/);
    await support.until(() => host.copy, 20, "the copy");
    await assert.rejects(run({}), new RegExp("syncing the cameras in Premiere Pro right now.*Follow job " + first.job_id + " with sync action status"));
    await assert.rejects(ask("pauses", {}), /syncing the cameras/);
    first = await run({ action: "status", job_id: first.job_id });
    assert.match(first.progress, /Moving the clips on the copy: 0 of 2/);
    assert.match((await run({ action: "cancel", job_id: first.job_id })).note, /removes its copy\. Your sequence is not changed/);
    go();
    await support.until(() => ctl.syncJobs.jobs.get(first.job_id).finished, 10, "stopped");
    const end = await run({ action: "status", job_id: first.job_id });
    assert.deepEqual([end.running, end.cancelled, end.changed], [false, true, false]);
    assert.equal(host.copy, null);
  } finally {
    go();
    ctl.shutdown();
  }
});
