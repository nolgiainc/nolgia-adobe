// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The reference match in Premiere Pro (core/refmatch.js, grade_ref): the
// measure against NOLGIA for DaVinci Resolve's own numbers, the bars, the
// fit against a stand-in Lumetri Color, and the command against a stand-in
// Premiere Pro.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const support = require("./support");
const R = require("../core/refmatch");
const c = require("../core/commands");
const { APPS } = require("../core/index");
const { Controller } = require("../core/controller");

// Made by NOLGIA for DaVinci Resolve's grading/refmatch.py (stats, numbers,
// gap) with Rec. 709 luma, on 8-bit pictures 48 by 27.
const FIXTURE = require("./fixtures/refmatch-pictures.json");
const GRIDS = FIXTURE.rgb8.map((hex) => {
  const out = [];
  for (let i = 0; i < hex.length; i += 6) out.push([0, 2, 4].map((k) => parseInt(hex.substr(i + k, 2), 16) / 255));
  return out;
});

// A stand-in for Lumetri's Basic Correction in display code: not Adobe's
// math (NOLGIA does not model it), only the same directions at about the
// same size, for the fit to learn as it learns Premiere's.
function lumetri(p, values) {
  const v = R.fullValues(values);
  const sm = (e0, e1, x) => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  let [r, g, b] = p;
  r *= Math.exp(0.0026 * v.Temperature);
  b *= Math.exp(-0.0026 * v.Temperature);
  g *= Math.exp(-0.002 * v.Tint);
  const k = 2 ** v.Exposure;
  [r, g, b] = [r, g, b].map((x) => {
    const y = Math.max(0, x) ** 2.4 * k;
    return (y / (1 + 0.15 * Math.max(0, y - 1))) ** (1 / 2.4);
  });
  const tone = (x) => {
    x = 0.5 + (x - 0.5) * (1 + v.Contrast / 150);
    x += (v.Highlights / 100) * 0.18 * sm(0.45, 0.85, x) * (1 - x);
    x += (v.Shadows / 100) * 0.18 * (1 - sm(0.15, 0.55, x)) * x;
    x += (v.Whites / 100) * 0.12 * x ** 3;
    x += (v.Blacks / 100) * 0.1 * (1 - x) ** 3;
    return x;
  };
  [r, g, b] = [r, g, b].map(tone);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const s = v.Saturation / 100;
  return [y + (r - y) * s, y + (g - y) * s, y + (b - y) * s].map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255) / 255);
}

const render = (grid, values) => grid.map((p) => lumetri(p, values));
const TRUTH = { Exposure: 0.6, Temperature: 25, Tint: -10, Contrast: 15, Saturation: 120 };

// ------------------------------------------------------------ the measure

test("the measure gives NOLGIA for DaVinci Resolve's numbers on the same pictures", () => {
  const close = (a, b, where) => {
    if (Array.isArray(a)) return a.forEach((x, i) => close(x, b[i], where + "[" + i + "]"));
    if (a && typeof a === "object") return Object.keys(a).forEach((k) => close(a[k], b[k], where + "." + k));
    if (typeof a === "number") return assert.ok(Math.abs(a - b) <= 1e-12, where + ": " + a + " != " + b);
    assert.equal(b, a, where);
  };
  for (const one of FIXTURE.cases) {
    const st = R.stats(one.pictures.map((i) => GRIDS[i]));
    close(one.stats, st, "stats " + one.pictures);
    close(one.numbers, R.numbers(st), "numbers " + one.pictures);
  }
  const ref = R.stats(FIXTURE.reference.map((i) => GRIDS[i]));
  for (const one of FIXTURE.with_reference_edges) {
    const st = R.stats([GRIDS[one.picture]], ref.edges);
    close(one.stats, st, "with the reference's edges " + one.picture);
    close(one.gap, R.gap(st, ref), "gap " + one.picture);
  }
  assert.deepEqual(R.stats([GRIDS[0].slice(0, 40)]), FIXTURE.too_small);
  assert.deepEqual(R.numbers(FIXTURE.too_small), { read: false, why: "the picture is too small to read" });
  // What the fit reads besides: luma at five points, and the chroma's strength.
  const st = R.stats([GRIDS[0]]);
  assert.deepEqual([st.tone[0], st.tone[2], st.tone[4]], st.luma);
  assert.ok(st.chroma_rms > 0.03 && st.chroma_rms < 0.2, String(st.chroma_rms));
  assert.equal(R.stats([GRIDS[4]]).chroma_rms < 0.02, true, "a grey picture has almost no chroma");
});

test("bars are left out: even rows and columns at the edges, a JPEG's noise in them allowed for pictures", () => {
  // 40 by 30, the picture at x 4..35, y 3..26, black bars around it.
  const w = 40;
  const h = 30;
  const inside = (x, y) => x >= 4 && x < 36 && y >= 3 && y < 27;
  const picture = (x, y) => [((x * 7 + y * 3) % 200) / 255 + 0.1, ((x * 2 + y * 5) % 180) / 255 + 0.1, 0.4];
  const exact = (x, y) => (inside(x, y) ? picture(x, y) : [0, 0, 0]);
  assert.deepEqual(R.contentBox(exact, w, h, { inset: 0 }), [4, 3, 36, 27]);
  // A little inside them by default (1% of 32 and of 24 is 0 pixels; of 400 it is 4).
  assert.deepEqual(R.contentBox(exact, w, h), [4, 3, 36, 27]);
  // Noise of 2 in 255 in the bars: a frame's exact rule keeps them, a picture's tolerance leaves them out.
  const noisy = (x, y) => (inside(x, y) ? picture(x, y) : [((x + y) % 3) / 255, 0, ((x * y) % 2) / 255]);
  assert.deepEqual(R.contentBox(noisy, w, h, { inset: 0 }), [0, 0, 40, 30]);
  assert.deepEqual(R.contentBox(noisy, w, h, { inset: 0, tolerance: R.PICTURE_BAR_TOLERANCE }), [4, 3, 36, 27]);
  // One even color: nothing to read.
  assert.equal(R.contentBox(() => [0.5, 0.5, 0.5], w, h), null);
  // A clip's frame is read with Resolve's clip rule instead (bars.clipBox): only dark bars, the smaller on each
  // axis, inset only where there were bars. White edges are a picture's own there, and a full frame has no inset.
  const bars = require("../core/bars");
  assert.deepEqual(bars.clipBox(exact, w, h), [4, 3, 36, 27]);
  const white = (x, y) => (inside(x, y) ? picture(x, y) : [0.9, 0.9, 0.9]);
  assert.deepEqual(R.contentBox(white, w, h, { inset: 0 }), [4, 3, 36, 27]);
  assert.equal(bars.clipBox(white, w, h), null);
  assert.equal(bars.clipBox(picture, w, h), null);
  // The grid reads each cell's centre inside the box, as measure.grid_of.
  const grid = R.gridOf(exact, [4, 3, 36, 27], 8, 6);
  assert.equal(grid.length, 48);
  assert.deepEqual(grid[0], picture(4 + 2, 3 + 2));
  assert.deepEqual(grid[47], picture(4 + 30, 3 + 22));
  // RGBA bytes, as the canvas gives them.
  const data = new Uint8ClampedArray([10, 20, 30, 255, 200, 100, 0, 255]);
  assert.deepEqual(R.rgbaPixel({ width: 2, height: 1, data })(1, 0), [200 / 255, 100 / 255, 0]);
});

test("reference pictures: on this computer, a kind the panel reads, each once", () => {
  const dir = support.tempDir();
  const jpg = path.join(dir, "Still 01.JPG");
  const tif = path.join(dir, "grade.tif");
  fs.writeFileSync(jpg, "x");
  fs.writeFileSync(tif, "x");
  const [good, refused] = R.checkPictures(['"' + jpg + '"', jpg, tif, path.join(dir, "gone.png"), "  "]);
  assert.deepEqual(good, [jpg]);
  assert.deepEqual(refused.map(([p, why]) => [path.basename(p), why.split(" (")[0]]), [
    ["grade.tif", "NOLGIA for Premiere Pro reads .jpg, .jpeg, .png, .webp, .bmp, .gif"],
    ["gone.png", "there is no such file on this computer"],
  ]);
});

// ------------------------------------------------------------ the fit

async function fitOn(grid, ref, startValues = {}, { jacobian = null, room = () => true } = {}) {
  let reads = 0;
  const start = R.fullValues(startValues);
  const out = await R.fitClip({
    before: { values: start, stats: R.stats([render(grid, start)], ref.edges) },
    ref,
    jacobian,
    room,
    measure: async (values) => {
      reads += 1;
      return { values: R.fullValues(values), stats: R.stats([render(grid, values)], ref.edges) };
    },
  });
  const after = R.stats([render(grid, out.best.values)], ref.edges);
  return { out, reads, start, before: R.gap(R.stats([render(grid, start)], ref.edges), ref), after: R.gap(after, ref) };
}

test("the fit reaches a reference Basic Correction can reach, learning the controls from the frames it reads", async () => {
  for (let i = 0; i < GRIDS.length; i++) {
    const ref = R.stats([render(GRIDS[i], TRUTH)]);
    const { out, reads, before, after } = await fitOn(GRIDS[i], ref);
    assert.equal(out.probed, true);
    // Nine probes, then a few steps.
    assert.ok(reads >= 10 && reads <= 9 + 6, "reads " + reads);
    assert.ok(before.tone > 0.02 || before.chroma > 0.05, JSON.stringify(before));
    assert.ok(after.tone <= 0.006 && after.chroma <= 0.012, "picture " + i + ": " + JSON.stringify(after));
    // Through Exposure, Contrast, Temperature, Tint and Saturation, not the four that hold a highlight or a shadow.
    const v = out.best.values;
    assert.ok(Math.abs(v.Exposure - TRUTH.Exposure) < 0.15 && Math.abs(v.Temperature - TRUTH.Temperature) < 8, JSON.stringify(v));
    for (const name of ["Highlights", "Shadows", "Whites", "Blacks"]) assert.ok(Math.abs(v[name]) <= 12, name + " " + v[name]);
  }
  // From values a clip already has.
  const ref = R.stats([render(GRIDS[3], { Exposure: 1.5, Tint: 30, Saturation: 70 })]);
  const { after } = await fitOn(GRIDS[3], ref, { Temperature: 20 });
  assert.ok(after.tone < 0.01 && after.chroma < 0.01, JSON.stringify(after));
});

test("the fit never leaves a clip further from the pictures, nor past the moves it allows", async () => {
  const pairs = [[0, 1], [2, 5], [4, 0], [3, 2]];
  for (const [clip, picture] of pairs) {
    const ref = R.stats([GRIDS[picture]]);
    const { out, start } = await fitOn(GRIDS[clip], ref);
    assert.ok(out.best.distance <= out.before.distance, clip + " to " + picture);
    for (const control of R.CONTROLS) {
      const [lo, hi] = R.bounds(control, start);
      assert.ok(out.best.values[control.name] >= lo - 1e-9 && out.best.values[control.name] <= hi + 1e-9, control.name);
    }
  }
  // Already there: nothing better to find, the clip keeps its values.
  const same = R.stats([render(GRIDS[1], { Exposure: 0.3 })]);
  const { out } = await fitOn(GRIDS[1], same, { Exposure: 0.3 });
  assert.ok(out.best.distance <= out.before.distance);
  assert.ok(Math.abs(out.best.values.Exposure - 0.3) < 0.1);
});

test("a later clip starts from an earlier clip's probe; with no time, nothing is read", async () => {
  const ref = R.stats([render(GRIDS[0], TRUTH)]);
  const first = await fitOn(GRIDS[0], ref);
  const later = await fitOn(GRIDS[1], R.stats([render(GRIDS[1], TRUTH)]), {}, { jacobian: first.out.jacobian });
  assert.equal(later.out.probed, false);
  assert.ok(later.reads <= 6, "reads " + later.reads);
  assert.ok(later.after.tone < 0.03 && later.after.chroma < 0.03, JSON.stringify(later.after));
  const none = await fitOn(GRIDS[0], ref, {}, { room: () => false });
  assert.equal(none.reads, 0);
  assert.equal(none.out.out_of_time, true);
  assert.equal(none.out.best, none.out.before);
});

test("strength, the hero's change on another clip, and what the answer names", () => {
  const start = R.fullValues({ Exposure: 0.5, Saturation: 110 });
  const matched = R.fullValues({ Exposure: 1.5, Temperature: 20, Saturation: 90 });
  assert.deepEqual(R.atStrength(start, matched, 0.5), R.fullValues({ Exposure: 1, Temperature: 10, Saturation: 100 }));
  // Another clip keeps its own values and gets the same change, on the sliders.
  const own = R.fullValues({ Exposure: 4.5, Temperature: -95, Saturation: 150 });
  assert.deepEqual(R.withChange(own, start, matched, 1), R.fullValues({ Exposure: 5, Temperature: -75, Saturation: 130 }));
  assert.deepEqual(R.changed(start, matched), { Exposure: [0.5, 1.5], Temperature: [0, 20], Saturation: [110, 90] });
  assert.deepEqual(R.held(R.fullValues({}), R.fullValues({ Exposure: 2, Tint: 40, Contrast: 10 })), ["Exposure", "Tint"]);
  assert.deepEqual(R.offSlider({ Temperature: 6500, Exposure: 1 }), ["Temperature 6500"]);
});

// ------------------------------------------------------------ the arguments

test("grade_ref: pictures, clips, the hero, strength and frames, checked as Resolve checks them", () => {
  const v = (args) => c.validate(APPS.PPRO, "grade_ref", args);
  assert.ok(c.capabilitiesFor(APPS.PPRO).includes("grade_ref"));
  assert.ok(!c.capabilitiesFor(APPS.AE).includes("grade_ref"));
  assert.deepEqual(v({ reference: " C:/refs/a.jpg " }), { action: "apply", reference: ["C:/refs/a.jpg"], clips: "all", match: null, strength: 1, frames: 1 });
  // The hero joins the clips named; a percent is a strength.
  assert.deepEqual(v({ reference: ["a.jpg", "b.png"], clips: [3, 4], match: 2, strength: 60, frames: 2 }), {
    action: "apply",
    reference: ["a.jpg", "b.png"],
    clips: [2, 3, 4],
    match: 2,
    strength: 0.6,
    frames: 2,
  });
  assert.equal(v({ reference: "a.jpg", action: "inspect", strength: 0.25 }).strength, 0.25);
  for (const [args, words] of [
    [{}, /`reference` is the full path of a picture/],
    [{ reference: [] }, /`reference` is the full path/],
    [{ reference: new Array(13).fill("a.jpg") }, /up to 12/],
    [{ reference: ["a.jpg", ""] }, /`reference` is the full path/],
    [{ reference: "a.jpg", action: "look" }, /a match to reference pictures is action apply/],
    [{ reference: "a.jpg", match: 0.5 }, /`match` is the number of the hero clip/],
    [{ reference: "a.jpg", match: true }, /`match` is the number of the hero clip/],
    [{ reference: "a.jpg", strength: 140 }, /`strength` is how much of the match/],
    [{ reference: "a.jpg", strength: "60" }, /`strength` is how much of the match/],
    [{ reference: "a.jpg", frames: 4 }, /frames/],
    [{ reference: "a.jpg", clips: "timeline" }, /`clips` must be/],
  ]) {
    assert.throws(() => v(args), words, JSON.stringify(args));
  }
  assert.equal(c.commandWhat("grade_ref", { reference: ["a", "b"], action: "apply" }), "match to 2 pictures");
  assert.equal(c.commandWhat("grade_ref", { reference: "a", action: "inspect" }), "read 1 picture");
});

// ------------------------------------------------------------ the command

// A stand-in Premiere Pro: `clips` on one sequence, each a picture (a grid of
// 48 by 27) shown between black bars 4 rows high, through the stand-in
// Lumetri at its values. Tracks above a clip are on unless `muted`.
function premiereHost(clips, pictures, { tracks = 3, muted = [], refuse = null, perRead = 0 } = {}) {
  const dir = support.tempDir();
  const on = new Array(tracks).fill(true).map((x, t) => !muted.includes(t));
  const host = {
    hostId: "PPRO",
    userData: dir,
    documents: dir,
    calls: [],
    on,
    clock: 0,
    async call(kind, args) {
      this.calls.push([kind, JSON.parse(JSON.stringify(args))]);
      const byNumber = (n) => clips.find((x) => x.clip === n);
      if (kind === "snapshot") return { ok: true, result: { document: { name: "Day 1.prproj" }, app_version: "26.2" } };
      if (kind === "lumetri_basic") {
        const picked = Array.isArray(args.clips) ? args.clips.map(byNumber) : clips;
        return {
          ok: true,
          result: {
            sequence: "Day 1",
            sequence_id: "seq-1",
            count: clips.length,
            clips: picked.map((x) => ({
              clip: x.clip,
              name: x.name,
              track: "V" + (x.track + 1),
              start_frame: x.clip * 100,
              end_frame: x.clip * 100 + 100,
              lumetri: x.lumetri === undefined ? 1 : x.lumetri,
              values: Object.assign({}, x.values),
              keyframed: x.keyframed || [],
              missing: [],
            })),
          },
        };
      }
      if (kind === "match_begin") {
        const x = byNumber(args.clip);
        const turned = [];
        for (let t = x.track + 1; t < tracks; t++) if (on[t]) {
          on[t] = false;
          turned.push(t);
        }
        return { ok: true, result: { sequence_id: "seq-1", muted: turned, frames: [args.clip * 100 + 50] } };
      }
      if (kind === "match_done") {
        for (const t of args.muted) on[t] = true;
        return { ok: true, result: { left_off: [] } };
      }
      if (kind === "lumetri_set") {
        const x = byNumber(args.clip);
        for (const [name, value] of Object.entries(args.values)) {
          if (refuse && name === refuse.name) continue; // Premiere keeps its own value
          x.values[name] = value;
        }
        return { ok: true, result: { values: R.fullValues(x.values) } };
      }
      if (kind === "match_frame") {
        const frame = args.frame;
        const x = clips.find((y) => y.clip * 100 + 50 === frame);
        assert.ok(x, "a frame inside a clip");
        // Every track above the clip is off while it is read.
        for (let t = x.track + 1; t < tracks; t++) assert.equal(on[t], false, "V" + (t + 1) + " is off");
        this.clock += perRead;
        const grid = render(pictures[x.picture], x.values);
        const rows = [];
        for (let y = 0; y < 35; y++) {
          const row = Buffer.alloc(48 * 3);
          if (y >= 4 && y < 31) {
            for (let i = 0; i < 48; i++) grid[(y - 4) * 48 + i].forEach((v, k) => (row[i * 3 + k] = Math.round(v * 255)));
          }
          rows.push(row);
        }
        const file = args.base + ".png";
        fs.writeFileSync(file, support.encodePng(48, 35, 8, 2, rows));
        return { ok: true, result: { path: file } };
      }
      return { ok: false, error: "no handler for " + kind };
    },
    async readPixels(src) {
      const picture = host.references[path.basename(src)];
      if (!picture) throw new Error("the image could not be read");
      return picture;
    },
    references: {},
    async convertImage() {},
    openURL() {},
    openPanel() {},
    broadcast() {},
    log() {},
  };
  return host;
}

// A reference picture as the canvas gives it: RGBA, with black bars baked in
// that carry a JPEG's noise.
function referenceFile(host, dir, name, grid) {
  const width = 48;
  const height = 33;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const p = y >= 3 && y < 30 ? grid[(y - 3) * width + x].map((v) => Math.round(v * 255)) : [(x + y) % 3, (x * y) % 2, 1];
      data.set([p[0], p[1], p[2], 255], at);
    }
  }
  host.references[name] = { width, height, data };
  const file = path.join(dir, name);
  fs.writeFileSync(file, "picture");
  return file;
}

function refCommand(args, { seconds = 600, host = null, id = "cmd-1" } = {}) {
  const start = c.monotonic();
  return {
    id,
    args: c.validate(APPS.PPRO, "grade_ref", args),
    requester: "NOLGIA Agent",
    timeout: seconds,
    deadline: start + seconds,
    remaining: () => start + seconds - c.monotonic() - (host ? host.clock : 0),
  };
}

const sceneClips = () => [
  { clip: 1, name: "A001.MP4", track: 0, picture: 0, values: { Exposure: 0, Saturation: 100 } },
  { clip: 2, name: "A002.MP4", track: 0, picture: 1, values: { Exposure: 0.2, Temperature: -5, Saturation: 100 } },
  { clip: 3, name: "B001.MP4", track: 1, picture: 3, values: {}, lumetri: 0 },
  { clip: 4, name: "A003.MP4", track: 0, picture: 2, values: { Exposure: 0, Saturation: 100 } },
];

test("grade_ref: the hero is matched to the pictures and every other clip gets the hero's change", async () => {
  const dir = support.tempDir();
  const clips = sceneClips();
  const host = premiereHost(clips, GRIDS, { muted: [2] });
  const ref = referenceFile(host, dir, "warm still.jpg", render(GRIDS[0], TRUTH));
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade_ref(refCommand({ reference: ref, match: 1 }));
    assert.equal(out.sequence, "Day 1");
    assert.deepEqual(out.reference.pictures, ["warm still.jpg"]);
    assert.equal(out.hero, 1);
    const by = Object.fromEntries(out.clips.map((x) => [x.clip, x]));
    // The hero: read, probed, stepped, and left at the values that measured closest.
    assert.equal(by[1].hero, true);
    assert.equal(by[1].probed, true);
    assert.equal(by[1].closer, true);
    assert.ok(by[1].after.gap.tone < 0.01 && by[1].after.gap.chroma < 0.015, JSON.stringify(by[1].after.gap));
    assert.ok(by[1].before.gap.chroma > 0.1);
    assert.deepEqual(clips[0].values, by[1].after.values, "Premiere holds the values the answer gives");
    assert.ok(Math.abs(by[1].after.values.Temperature - 25) < 8);
    // Clip 2 (and 4): its own values plus the hero's change, read once before and once after.
    const change = (name) => by[1].after.values[name] - by[1].before.values[name];
    assert.ok(Math.abs(by[2].after.values.Exposure - (0.2 + change("Exposure"))) < 0.011);
    assert.ok(Math.abs(by[2].after.values.Temperature - (-5 + change("Temperature"))) < 0.11);
    assert.equal(by[2].reads, 2);
    assert.match(by[2].note, /The hero's change, on this clip's own values/);
    assert.deepEqual(Object.keys(by[2].changed).sort(), Object.keys(by[1].changed).sort());
    assert.ok(by[4]);
    // Clip 3 has no Lumetri Color: skipped, with what to do.
    assert.deepEqual(out.skipped, [{ clip: 3, name: "B001.MP4", why: "it has no Lumetri Color: add one first (the Log grade workflow adds one to each clip)" }]);
    assert.equal(host.calls.filter(([k, a]) => k === "lumetri_set" && a.clip === 3).length, 0);
    // Every track turned off came back on; V3, off before, stays off.
    assert.deepEqual(host.on, [true, true, false]);
    const begins = host.calls.filter(([k]) => k === "match_begin").length;
    assert.equal(host.calls.filter(([k]) => k === "match_done").length, begins);
    assert.equal(out.tracks_left_off, undefined);
    assert.match(out.note, /^Numbers are Rec\. 709 display code/);
    // Nothing is left in the temporary folder.
    const frame = host.calls.find(([k]) => k === "match_frame")[1].base;
    assert.equal(fs.existsSync(path.dirname(frame)), false);
  } finally {
    ctl.shutdown();
  }
});

test("grade_ref: without a hero each clip is matched on its own; strength takes part of the way", async () => {
  const dir = support.tempDir();
  const clips = sceneClips().filter((x) => x.clip !== 3);
  const host = premiereHost(clips, GRIDS);
  const ref = referenceFile(host, dir, "ref.png", render(GRIDS[0], TRUTH));
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade_ref(refCommand({ reference: [ref], clips: [1, 2] }));
    assert.deepEqual(out.clips.map((x) => [x.clip, x.probed, x.closer]), [[1, true, true], [2, true, true]]);
    assert.equal(out.hero, undefined);
    const half = await ctl.do_grade_ref(refCommand({ reference: [ref], clips: [4], strength: 50 }));
    const one = half.clips[0];
    // Half way, from the clip's own values, read after.
    const full = await (async () => {
      clips.find((x) => x.clip === 4).values = Object.assign({}, one.before.values);
      return (await ctl.do_grade_ref(refCommand({ reference: [ref], clips: [4] }))).clips[0];
    })();
    assert.ok(Math.abs(one.after.values.Exposure - full.after.values.Exposure / 2) < 0.06, one.after.values.Exposure + " " + full.after.values.Exposure);
    assert.ok(one.after.gap);
  } finally {
    ctl.shutdown();
  }
});

test("grade_ref inspect: the pictures' numbers and each clip's, nothing set", async () => {
  const dir = support.tempDir();
  const host = premiereHost(sceneClips(), GRIDS);
  const ref = referenceFile(host, dir, "ref.jpg", render(GRIDS[0], TRUTH));
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade_ref(refCommand({ reference: ref, action: "inspect" }));
    assert.equal(host.calls.filter(([k]) => k === "lumetri_set").length, 0);
    assert.deepEqual(Object.keys(out.reference.numbers), ["black", "mid", "white", "luma", "band_edges", "chroma"]);
    assert.equal(out.clips.length, 4);
    const three = out.clips.find((x) => x.clip === 3);
    assert.match(three.cannot_match, /no Lumetri Color/);
    assert.ok(three.gap, "a clip without Lumetri is still read");
    assert.deepEqual(out.clips[0].values, R.fullValues({}));
    // The pictures are numbers of the pictures, not the bars around them.
    assert.ok(out.reference.numbers.black[1] > 0.02, JSON.stringify(out.reference.numbers.black));
  } finally {
    ctl.shutdown();
  }
});

test("grade_ref: asks first when Ask before running is on; Deny sets nothing", async () => {
  const dir = support.tempDir();
  const host = premiereHost(sceneClips(), GRIDS);
  const ref = referenceFile(host, dir, "ref.jpg", render(GRIDS[0], TRUTH));
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  ctl.settings.set({ ask_before_run: true }); // the panel's switch
  try {
    const denied = ctl.do_grade_ref(refCommand({ reference: ref, match: 1 }, { id: "ask-1" }));
    await support.until(() => ctl.approvals.length, 5, "the approval");
    const asked = ctl.state().approvals[0];
    assert.equal(asked.title, "NOLGIA Agent wants to match 3 clips on Day 1 to 1 reference picture");
    assert.equal(asked.approve_label, "Match clips");
    assert.match(asked.lines.join("\n"), /Clip 1 is matched to the pictures; the other clips get the same change\./);
    assert.match(asked.lines.join("\n"), /the video tracks above it are turned off, then on again/);
    ctl.action({ action: "deny", id: "ask-1" });
    await assert.rejects(denied, /clicked Deny/);
    assert.equal(host.calls.filter(([k]) => k === "lumetri_set").length, 0);
    const approved = ctl.do_grade_ref(refCommand({ reference: ref, clips: [1] }, { id: "ask-2" }));
    await support.until(() => ctl.approvals.length, 5, "the approval");
    ctl.action({ action: "approve", id: "ask-2" });
    assert.equal((await approved).clips[0].closer, true);
  } finally {
    ctl.shutdown();
  }
});

test("grade_ref: a value Premiere does not take puts the clip back; blockers are named; time running out is said", async () => {
  const dir = support.tempDir();
  const clips = sceneClips();
  clips.push({ clip: 5, name: "C001.MP4", track: 0, picture: 4, values: { Temperature: 6500 } });
  clips.push({ clip: 6, name: "C002.MP4", track: 0, picture: 4, values: {}, keyframed: ["Exposure"] });
  clips.push({ clip: 7, name: "C003.MP4", track: 0, picture: 4, values: {}, lumetri: 2 });
  const host = premiereHost(clips, GRIDS, { refuse: { name: "Saturation" } });
  const ref = referenceFile(host, dir, "ref.jpg", render(GRIDS[0], TRUTH));
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade_ref(refCommand({ reference: ref, clips: [1, 5, 6, 7] }));
    const one = out.clips[0];
    assert.match(one.problem, /^Premiere Pro did not take Saturation 1\d\d(\.\d)? on clip 1: it reads 100\. Its values are back as they were$/);
    assert.deepEqual(clips[0].values, Object.assign(R.fullValues({}), { Exposure: 0, Saturation: 100 }));
    assert.equal(one.closer, false);
    assert.deepEqual(out.skipped.map((x) => [x.clip, x.why]), [
      [5, "Premiere Pro reads its Temperature 6500, off Basic Correction's sliders, so NOLGIA does not know that scale"],
      [6, "its Exposure has keyframes"],
      [7, "it has 2 Lumetri Color effects, and NOLGIA sets Basic Correction on a clip's only one"],
    ]);
    // A hero that cannot be matched stops the command before anything is set.
    await assert.rejects(ctl.do_grade_ref(refCommand({ reference: ref, match: 3 })), /^CommandError: Clip 3 \(B001\.MP4\), the hero, cannot be matched: it has no Lumetri Color/);
    await assert.rejects(ctl.do_grade_ref(refCommand({ reference: ref, match: 9, clips: "all" })), /Clip 9, the hero, is not among the clips picked/);
    await assert.rejects(ctl.do_grade_ref(refCommand({ reference: path.join(dir, "none.jpg") })), /there is no such file on this computer/);
  } finally {
    ctl.shutdown();
  }
  // Each read takes 20 s of a 120 s call: the hero is matched as far as time allows and the others wait.
  const slow = premiereHost(sceneClips(), GRIDS, { perRead: 20 });
  const ref2 = referenceFile(slow, dir, "ref2.jpg", render(GRIDS[0], TRUTH));
  const ctl2 = new Controller(slow, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl2.do_grade_ref(refCommand({ reference: ref2, match: 1 }, { seconds: 120, host: slow }));
    assert.match(out.clips[0].note, /Time ran out during this clip's match/);
    assert.ok(out.clips[0].after.values);
    assert.match(out.not_matched, /^Time ran out before clips 2, 4 were matched\. Ask again with `clips` naming them\.$/);
    assert.deepEqual(slow.on, [true, true, true]);
  } finally {
    ctl2.shutdown();
  }
});
