// SPDX-License-Identifier: GPL-3.0-or-later
// A title on the timeline in Premiere Pro (`place`): the arguments, what the
// file's header says, the command end to end, and the app side of it
// (host/ppro.jsx in Node's vm) against a stand-in sequence. The real app is
// driven by e2e_adobe.py.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const support = require("./support");
const c = require("../core/commands");
const picture = require("../core/picture");
const { APPS } = require("../core/index");
const { ApiClient } = require("../core/api");
const { Controller } = require("../core/controller");

const PR = APPS.PPRO;
const HOST = path.join(__dirname, "..", "host");

test("place arguments", () => {
  assert.deepEqual(c.validate(PR, "place", { asset_id: "a" }), { asset_id: "a", sequence: null, at: null, frame: null, seconds: null, track: null });
  const all = c.validate(PR, "place", { asset_id: "a", at: 12.5, seconds: 4, track: "v3", sequence: "Talk" });
  assert.deepEqual([all.at, all.seconds, all.track, all.sequence], [12.5, 4, "V3", "Talk"]);
  for (const bad of [{}, { asset_id: "a", at: 1, frame: 24 }, { asset_id: "a", at: -1 }, { asset_id: "a", at: "12" }, { asset_id: "a", frame: 1.5 }, { asset_id: "a", track: "A1" }, { asset_id: "a", seconds: 0 }]) {
    assert.throws(() => c.validate(PR, "place", bad), c.CommandError, JSON.stringify(bad));
  }
  assert.ok(c.capabilitiesFor(PR).includes("place"));
  assert.throws(() => c.validate(APPS.AEFT, "place", { asset_id: "a" }), /cannot do "place"/);
});

// An MP4 or QuickTime file with these tracks and no media.
function box(kind, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(kind, 4, "latin1");
  return Buffer.concat([head, body]);
}

function movie(...tracks) {
  const trak = ([handler, width = 0, height = 0]) => {
    const tkhd = Buffer.alloc(84);
    tkhd.writeUInt32BE(width * 65536, 76);
    tkhd.writeUInt32BE(height * 65536, 80);
    const hdlr = Buffer.alloc(24);
    hdlr.write(handler, 8, "latin1");
    return box("trak", box("tkhd", tkhd), box("mdia", box("mdhd", Buffer.alloc(24)), box("hdlr", hdlr)));
  };
  return Buffer.concat([box("ftyp", Buffer.from("qt  ")), box("mdat", Buffer.alloc(900)), box("moov", box("mvhd", Buffer.alloc(100)), ...tracks.map(trak))]);
}

test("a file's own header gives its size and whether it has sound", () => {
  const dir = support.tempDir();
  const facts = (name, bytes) => {
    fs.writeFileSync(path.join(dir, name), bytes);
    const f = picture.read(path.join(dir, name));
    return [f.kind, f.width, f.height, f.sound];
  };
  assert.deepEqual(facts("title.mov", movie(["vide", 1920, 1080], ["tmcd"])), ["video", 1920, 1080, false]);
  assert.deepEqual(facts("broll.mp4", movie(["soun"], ["vide", 3840, 2160])), ["video", 3840, 2160, true]);
  assert.deepEqual(facts("cut.mov", Buffer.from("not a movie at all")), ["video", null, null, null]);
  assert.deepEqual(facts("logo.png", support.png(40, 20)), ["image", 40, 20, false]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 11, 8, 4, 56, 7, 128, 1, 1, 0x11, 0]);
  assert.deepEqual(facts("still.jpg", jpg), ["image", 1920, 1080, false]);
});

// ---- the app side

const TICKS = 254016000000;

// A Premiere Pro with one sequence of `tracks` ([{name, start, end}] in
// frames each). A file is `length` seconds long at `rate` frames a second,
// and Premiere rounds its out point down to the file's own frames.
function premiere(tracks, { tpf = 10594584000, playhead = 0, length = 4, rate = 30, slip = 0, push = false, locked = [], hidden = [], up = false } = {}) {
  const asked = [];
  const ctx = vm.createContext({ $: { global: {}, os: "Windows" } });
  ctx.$.global = ctx;
  ctx.File = class {
    constructor(p) {
      this.fsName = String(p);
      this.name = String(p).split("/").pop();
      this.exists = true;
    }
  };
  ctx.Folder = ctx.File;
  ctx.Time = class {
    constructor() {
      this.ticks = "0";
    }
  };
  ctx.ProjectItemType = { CLIP: 1, BIN: 2, ROOT: 3, FILE: 4 };
  const time = (ticks) => ({ ticks: String(ticks) });
  const counted = (list, count) =>
    new Proxy(list, { get: (t, k) => (k === count ? t.length : t[k]) });
  const makeTrack = (list, t) => {
    const clips = [];
    const add = (name, a, b) => {
      const clip = { name, start: time(a), end: time(b), remove: () => clips.splice(clips.indexOf(clip), 1) };
      clips.push(clip);
      clips.sort((x, y) => Number(x.start.ticks) - Number(y.start.ticks));
      return clip;
    };
    for (const x of list) add(x.name, x.start * tpf, x.end * tpf);
    return {
      clips: counted(clips, "numItems"),
      isLocked: () => locked.includes("V" + (t + 1)),
      isMuted: () => hidden.includes("V" + (t + 1)),
      overwriteClip: (item, at) => {
        asked.push(at.ticks);
        const a = Number(at.ticks) + slip * tpf;
        const whole = (Number(item.getOutPoint(4).ticks) - Number(item.getInPoint(4).ticks)) / tpf;
        const span = (up ? Math.ceil(whole - 0.01) : Math.floor(whole + 0.01)) * tpf;
        for (const x of clips.slice()) {
          assert.ok(Number(x.end.ticks) <= a || Number(x.start.ticks) >= a + span, "written over " + x.name);
        }
        add(item.name, a, a + span);
        if (push) clips[0].start = time(Number(clips[0].start.ticks) + tpf);
      },
    };
  };
  const video = tracks.map(makeTrack);
  const end = Math.max(...tracks.flat().map((x) => x.end));
  const seq = {
    name: "Talk", sequenceID: "s1", timebase: String(tpf), end: String(end * tpf), frameSizeHorizontal: 1920, frameSizeVertical: 1080,
    videoTracks: counted(video, "numTracks"), audioTracks: counted([], "numTracks"), getPlayerPosition: () => time(playhead * tpf),
  };
  const fitted = [];
  const children = [];
  const bin = { type: 2, name: "NOLGIA imports", children: counted(children, "numItems") };
  const root = { type: 3, children: counted([bin], "numItems"), createBin: () => bin };
  ctx.app = {
    version: "27.0", path: "C:/Premiere/", enableQE() {}, project: {
      rootItem: root, sequences: counted([seq], "numSequences"), activeSequence: seq, openSequence() {},
      importFiles: (files) => {
        const src = TICKS / rate;
        let out = length * TICKS;
        children.push({
          name: files[0].split("/").pop(), getMediaPath: () => files[0], getInPoint: () => time(0), getOutPoint: () => time(out),
          setOutPoint: (t) => {
            out = Math.floor(Number(t.ticks) / src + 1e-6) * src;
          },
          getFootageInterpretation: () => ({ frameRate: rate }), setScaleToFrameSize: () => fitted.push(files[0]),
        });
        return true;
      },
    },
  };
  ctx.qe = { project: { getActiveSequence: () => ({ guid: "s1", addTracks: () => video.push(makeTrack([], video.length)) }) } };
  for (const f of ["nolgia.jsx", "ppro.jsx"]) vm.runInContext(fs.readFileSync(path.join(HOST, f), "utf8"), ctx, { filename: f });
  const place = (args) => JSON.parse(ctx.__nolgia.call("place", Object.assign({ path: "C:/t/title.mov", kind: "video", width: 1920, height: 1080 }, args)));
  const on = (i) => video[i].clips.map((x) => [x.name, Number(x.start.ticks) / tpf, Number(x.end.ticks) / tpf]);
  return { place, on, video, fitted, asked };
}

const TALK = [[{ name: "A.mp4", start: 0, end: 1000 }], [{ name: "B.mp4", start: 300, end: 1000 }], [{ name: "Old title", start: 240, end: 360 }]];

test("a title goes above the picture, on the frame asked for, on empty track only", () => {
  const p = premiere(TALK);
  const first = p.place({ at: 2 }).result;
  assert.deepEqual([first.track, first.start_frame, first.end_frame, first.new_track, first.clips_checked], ["V2", 48, 143, false, 3]);
  const second = p.place({ frame: 300 }).result;
  assert.deepEqual([second.track, second.start_frame, second.new_track], ["V4", 300, true], "V3 has a title there, so a new track on top");
  assert.deepEqual(p.on(2), [["Old title", 240, 360]]);
  const head = premiere(TALK, { playhead: 500 }).place({}).result;
  assert.deepEqual([head.track, head.start_frame], ["V3", 500], "at the playhead when no place is named");
});

test("a length is kept to the frame, and a file is never stretched", () => {
  for (const tpf of [10594584000, 10160640000, 8475667200, 4237833600]) {
    const p = premiere(TALK, { tpf });
    for (const [at, seconds] of [[8, 1.5], [12, 2.3], [15.1, 0.7]]) {
      const r = p.place({ frame: Math.round((at * TICKS) / tpf), seconds });
      assert.ok(r.ok, r.error);
      assert.equal(r.result.end_frame - r.result.start_frame, Math.round((seconds * TICKS) / tpf));
    }
    const long = p.place({ frame: 900, seconds: 9 }).result;
    assert.equal(long.own_length_only, true);
    assert.equal(long.end_frame - long.start_frame, Math.floor((4 * TICKS) / tpf + 0.01));
  }
  const still = premiere(TALK, { length: 5 }).place({ path: "C:/t/card.png", kind: "image", frame: 400, seconds: 12 }).result;
  assert.equal(still.end_frame - still.start_frame, 288);
});

test("a named track is used only when it is free", () => {
  const p = premiere(TALK, { locked: ["V3"] });
  assert.match(p.place({ frame: 400, track: "V2" }).error, /B\.mp4 is already on V2 there, and NOLGIA never covers a clip/);
  assert.match(p.place({ frame: 400, track: "V7" }).error, /has no track V7/);
  assert.match(p.place({ frame: 400, track: "V3" }).error, /V3 is locked/);
  assert.equal(p.place({ frame: 10, track: "V2" }).result.track, "V2");
  assert.match(p.place({ frame: 1001 }).error, /past the end of Talk/);
  assert.equal(p.place({ frame: 400 }).result.track, "V4", "a locked track is passed over");
  assert.equal(premiere(TALK, { hidden: ["V3"] }).place({ frame: 400 }).result.track, "V4", "and so is one that is switched off");
});

test("when anything else moved, the title is taken out again", () => {
  const slipped = premiere(TALK, { slip: 1 });
  assert.match(slipped.place({ frame: 400 }).error, /did not land where it should .*took it out again\. Your clips are where they were\./);
  assert.deepEqual(slipped.on(2), [["Old title", 240, 360]]);
  const pushed = premiere(TALK, { push: true });
  assert.match(pushed.place({ frame: 400 }).error, /A clip on the timeline changed: undo in Premiere Pro/);
});

test("a title that lands far away is found and taken out", () => {
  const far = premiere(TALK, { slip: 700 });
  const before = far.on(2);
  assert.match(far.place({ frame: 400 }).error, /did not put title\.mov at frame 400 of Talk.*Your clips are where they were\./);
  assert.deepEqual(far.on(2), before);
});

test("the frame a file's own length only partly fills has to be free too", () => {
  // 5 s is 149.85 frames at 29.97, and the next clip starts on frame 149.
  const tpf = 8475667200;
  const tight = [[{ name: "A.mp4", start: 0, end: 900 }], [{ name: "Next", start: 549, end: 600 }]];
  const p = premiere(tight, { tpf, length: 5, up: true });
  const r = p.place({ frame: 400 }).result;
  assert.equal(r.track, "V3");
  assert.deepEqual(p.on(1), [["Next", 549, 600]]);
});

test("ticks past an hour are written in full", () => {
  const p = premiere([[{ name: "A.mp4", start: 0, end: 400000 }]]);
  const r = p.place({ frame: 300000 }).result; // 3.18e15 ticks
  assert.deepEqual([r.start_frame, r.track], [300000, "V2"]);
  assert.match(p.asked[0], /^3178375200000000$/);
});

test("a file of another size is fitted, and a small logo keeps its size", () => {
  const fit = (args) => {
    const p = premiere(TALK);
    const r = p.place(Object.assign({ frame: 400 }, args)).result;
    assert.equal(Boolean(r.fitted_to_frame), p.fitted.length === 1);
    return p.fitted.length === 1;
  };
  assert.equal(fit({}), false);
  assert.equal(fit({ width: 3840, height: 2160 }), true);
  assert.equal(fit({ width: 1280, height: 720 }), true);
  assert.equal(fit({ path: "C:/t/logo.png", kind: "image", width: 400, height: 400 }), false);
  assert.equal(fit({ path: "C:/t/tall.png", kind: "image", width: 1080, height: 1920 }), true);
});

// ---- the command

test("place brings the file in and refuses one with sound", async () => {
  const server = await support.startMock();
  try {
    const root = support.tempDir();
    const calls = [];
    const host = {
      hostId: "PPRO", userData: path.join(root, "userData"), documents: path.join(root, "Documents"), states: [],
      async call(kind, args) {
        if (kind === "snapshot") return { ok: true, result: { document: { name: "cut.prproj", path: path.join(root, "cut.prproj") }, dirty: false, app_version: "27.0" } };
        calls.push([kind, args]);
        return { ok: true, result: { sequence: "Talk", track: "V3", start_frame: 300, end_frame: 396 } };
      },
      openURL() {}, openPanel() {}, broadcast() {}, log() {},
    };
    fs.mkdirSync(host.documents, { recursive: true });
    const ctl = new Controller(host, { environ: { NOLGIA_TOKEN: support.TOKEN, NOLGIA_API_URL: server.base } });
    const api = new ApiClient({ baseUrl: server.base, token: support.TOKEN });
    const command = (args) => ({ kind: "place", args: c.validate(PR, "place", args), remaining: () => 60, cancelled: () => false });
    const title = await support.seedAsset(server, "Name title.mov", "video/quicktime", movie(["vide", 1920, 1080]));
    const done = await ctl.do_place(command({ asset_id: title.id, at: 12.5 }), api);
    assert.equal(done.track, "V3");
    assert.equal(path.basename(done.path), "Name title.mov");
    assert.deepEqual([calls[0][0], calls[0][1].at, calls[0][1].width, calls[0][1].kind], ["place", 12.5, 1920, "video"]);
    // Windows does not let go of a file Premiere Pro has open: the same title
    // is placed again from it, another file of that name gets a number.
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (fs.existsSync(to)) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      rename(from, to);
    };
    try {
      assert.equal((await ctl.do_place(command({ asset_id: title.id, at: 20 }), api)).path, done.path);
      fs.appendFileSync(done.path, "changed by someone");
      const second = await ctl.do_place(command({ asset_id: title.id, at: 20 }), api);
      assert.equal(path.basename(second.path), "Name title (2).mov");
      assert.deepEqual(fs.readdirSync(path.dirname(done.path)).sort(), ["Name title (2).mov", "Name title.mov"], "no half download is left");
    } finally {
      fs.renameSync = rename;
    }
    calls.length = 1;
    const broll = await support.seedAsset(server, "broll.mp4", "video/mp4", movie(["vide", 1920, 1080], ["soun"]));
    await assert.rejects(ctl.do_place(command({ asset_id: broll.id }), api), /broll has sound, and Premiere Pro would write that over an audio track/);
    const song = await support.seedAsset(server, "song.wav", "audio/wav", Buffer.from("RIFF\0\0\0\0WAVEfmt "));
    await assert.rejects(ctl.do_place(command({ asset_id: song.id }), api), /MOV, MP4 and picture files, not \.wav/);
    assert.equal(calls.length, 1, "nothing refused reaches Premiere Pro");
    if (ctl.stop) await ctl.stop();
  } finally {
    server.stop();
  }
});
