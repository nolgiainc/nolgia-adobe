// SPDX-License-Identifier: GPL-3.0-or-later
// Each clip's camera in Premiere Pro (core/camera.js, NOL-2895): NOLGIA for
// DaVinci Resolve's rules (its tests/test_camera.py, ported with the same
// cases and words), Premiere's own signals in front of them, the PNG reader
// a frame is measured with, the `grade` command's checks, and `inspect` end
// to end against a stand-in Premiere. The made pictures and the numbers they
// measure come from Resolve's own Python (fixtures/camera-pictures.json).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const support = require("./support");
const K = require("../core/camera");
const png = require("../core/png");
const c = require("../core/commands");
const { APPS } = require("../core/index");
const { Controller } = require("../core/controller");

const PICTURES = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "camera-pictures.json"), "utf8"));

// ------------------------------------------------------------ made files

function box(kind, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  Buffer.from(kind, "latin1").copy(head, 4);
  return Buffer.concat([head, payload]);
}

function full(kind, payload = Buffer.alloc(0)) {
  return box(kind, Buffer.concat([Buffer.alloc(4), payload]));
}

function u32(...values) {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
}

// A QuickTime user data text (16-bit length, 16-bit language, the text).
function qtText(kind, text) {
  const data = Buffer.from(text, "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt16BE(data.length, 0);
  head.writeUInt16BE(0x55c4, 2);
  return box(kind, Buffer.concat([head, data]));
}

// An MP4 writer's user data text: a data box inside.
function mp4Text(kind, text) {
  return box(kind, box("data", Buffer.concat([u32(1, 0), Buffer.from(text, "utf8")])));
}

// moov/meta with Apple's metadata keys (QuickTime style: no version before the children).
function appleKeys(pairs) {
  const hdlr = full("hdlr", Buffer.concat([Buffer.alloc(4), Buffer.from("mdta"), Buffer.alloc(13)]));
  const keys = full("keys", Buffer.concat([u32(pairs.length)].concat(pairs.map(([k]) => {
    const name = Buffer.from(k, "utf8");
    return Buffer.concat([u32(8 + name.length), Buffer.from("mdta"), name]);
  }))));
  const ilst = box("ilst", Buffer.concat(pairs.map(([, v], i) => {
    const index = Buffer.alloc(4);
    index.writeUInt32BE(i + 1, 0);
    return box(index.toString("latin1"), box("data", Buffer.concat([u32(1, 0), Buffer.from(v, "utf8")])));
  })));
  return box("meta", Buffer.concat([hdlr, keys, ilst]));
}

function sonyXmlText(gamma = "s-log3-cine", primaries = "S-Gamut3.Cine", model = "ILME-FX3") {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:' +
    'nonRealTimeMeta:ver.2.20">\n<Device manufacturer="Sony" modelName="' + model + '" serialNo="0000000"/>\n' +
    '<AcquisitionRecord><Group name="CameraUnitMetadataSet">\n' +
    '<Item name="CaptureGammaEquation" value="' + gamma + '"/>\n<Item name="CaptureColorPrimaries" value="' + primaries + '"/>\n' +
    "</Group></AcquisitionRecord>\n</NonRealTimeMeta>\n";
}

// moov/meta (an ISO full box) with a handler and the XML in an xml box, as Sony's files carry it.
function sonyBox(xml) {
  return full("meta", Buffer.concat([full("hdlr", Buffer.concat([Buffer.alloc(4), Buffer.from("nrtm"), Buffer.alloc(13)])), full("xml ", Buffer.from(xml, "utf8"))]));
}

// A tiny file: ftyp, a media box of `media` bytes, then the boxes.
function madeFile(dir, name, boxes = [], media = 4096) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1")), box("mdat", Buffer.alloc(media))].concat(boxes)));
  return file;
}

// ------------------------------------------------------------ words

test("logs named in text, as NOLGIA for DaVinci Resolve reads them", () => {
  const cases = [
    ["D-Log M", "dlogm"], ["DJI D-Log M to Rec709", "dlogm"], ["dlogm", "dlogm"], ["D-Log", "dlog"], ["D-LOG / D-Gamut", "dlog"],
    ["S-Log3", "slog3"], ["S-Log3/S-Gamut3.Cine", "slog3"], ["SLog3SGamut3", "slog3sg3"], ["S-Log3 S-Gamut3", "slog3sg3"],
    ["Log3G10", "log3g10"], ["REDWideGamutRGB Log3G10", "log3g10"], ["LogC4", "logc4"], ["Log C3", "logc3"], ["ARRI LogC", "logc3"],
    ["Canon Log 3", "clog3"], ["C-Log2", "clog2"], ["F-Log2 C", "flog2c"], ["F-Log2", "flog2"], ["F-Log", "flog"], ["V-Log", "vlog"],
    ["N-Log", "nlog"], ["Apple Log", "applelog"], ["Blackmagic Design Film Gen 5", "bmdfilm5"], ["OM-Log400", "omlog400"],
    ["A001_C002_SLOG3.MXF", "slog3"],
    // Premiere Pro's own names for them (its Override Media Color Space list).
    ["Canon Log3/Cinema Gamut", "clog3"], ["Sony S-Log3/S-Gamut3.Cine", "slog3"], ["Sony S-Log3/S-Gamut3", "slog3sg3"],
    ["Panasonic V-Log/V-Gamut", "vlog"], ["ARRI LogC3/Wide Gamut3", "logc3"],
  ];
  for (const [text, want] of cases) assert.deepEqual(K.logInText(text), ["camera", want], text);
  for (const [text, want] of [["S-Log2", "Sony S-Log2"], ["L-Log", "Leica L-Log"], ["Samsung Log", "Samsung Log"], ["HLG", "HLG"],
    ["Canon Log", "Canon Log"], ["canonlog", "Canon Log"], ["REDlogFilm", "REDlogFilm"], ["Rec. 2100 HLG", "HLG"]]) {
    assert.deepEqual(K.logInText(text), ["unmapped", want], text);
  }
  for (const text of ["interview.mov", "", "Rec.709", "Rec. 709", "dialog take 3", "C0077.MP4", "DJI_0001.MP4", "logcat", "Fred log"]) {
    assert.deepEqual(K.logInText(text), [null, null], text);
  }
});

test("makers and file names say the maker, never the log", () => {
  assert.equal(K.makerOf("DJI")[0], "DJI");
  assert.equal(K.makerOf("SONY")[0], "Sony");
  assert.equal(K.makerOf("OM Digital Solutions")[0], "OM System");
  assert.equal(K.makerOf("Redmond")[0], null); // a word that starts like a maker is not one
  for (const [name, maker] of [["DJI_0001.MP4", "DJI"], ["DJI_20250101120000_0001_D.MP4", "DJI"], ["C0077.MP4", "Sony"],
    ["clip.braw", "Blackmagic Design"], ["A001_C002.R3D", "RED"], ["interview.mov", null]]) {
    assert.equal(K.nameHint("/media/" + name)[0], maker, name);
  }
  assert.equal(K.nameHint("C:\\media\\DJI_0001.MP4")[0], "DJI");
  const [maker, words] = K.nameHint("/media/A001C002_250101_R1AB.mov");
  assert.equal(maker, null);
  assert.match(words, /cinema camera/);
});

test("Sony's XML names the gamma and the primaries", () => {
  const facts = K.sonyXml(sonyXmlText());
  assert.deepEqual([facts.make, facts.model, facts.gamma, facts.primaries], ["Sony", "ILME-FX3", "s-log3-cine", "S-Gamut3.Cine"]);
  assert.equal(K.sonyCamera(facts)[0], "slog3");
  assert.equal(K.sonyCamera(K.sonyXml(sonyXmlText("s-log3", "S-Gamut3")))[0], "slog3sg3");
  assert.deepEqual(K.sonyCamera(K.sonyXml(sonyXmlText("s-log2", "S-Gamut")))[0], ["unmapped", "Sony S-Log2"]);
  assert.equal(K.sonyCamera(K.sonyXml(sonyXmlText("rec709", "rec709")))[0], "rec709");
  assert.equal(K.sonyCamera(K.sonyXml(sonyXmlText("s-cinetone", "rec709")))[0], "rec709");
  assert.deepEqual(K.sonyCamera({}), [null, null]);
});

// ------------------------------------------------------------ the file's own boxes

test("the file's own boxes: QuickTime and MP4 user data, Apple's keys, Sony's XML", () => {
  const dir = support.tempDir();
  let facts = K.containerFacts(madeFile(dir, "A.MOV", [box("moov", box("udta", Buffer.concat([qtText("\u00a9mak", "DJI"), qtText("\u00a9mod", "OSMO POCKET 3")])))]));
  assert.deepEqual([facts.make, facts.model], ["DJI", "OSMO POCKET 3"]);
  assert.equal(K.containerFacts(madeFile(dir, "B.MP4", [box("moov", box("udta", mp4Text("\u00a9mak", "Panasonic")))])).make, "Panasonic");
  facts = K.containerFacts(madeFile(dir, "C.MOV", [box("moov", appleKeys([["com.apple.quicktime.make", "RED"], ["com.apple.quicktime.model", "KOMODO"], ["com.apple.quicktime.camera.gamma", "Log3G10"]]))]));
  assert.deepEqual([facts.make, facts.model], ["RED", "KOMODO"]);
  assert.equal(facts.keys["com.apple.quicktime.camera.gamma"], "Log3G10");
  facts = K.containerFacts(madeFile(dir, "C0001.MP4", [box("moov", Buffer.concat([full("mvhd", Buffer.alloc(96)), sonyBox(sonyXmlText())]))]));
  assert.match(facts.xml, /CaptureGammaEquation/);
  assert.equal(facts.make, "Sony");
});

test("only the metadata is read, within a limit, and a broken file says so", () => {
  const dir = support.tempDir();
  const file = madeFile(dir, "D.MOV", [box("moov", box("udta", qtText("\u00a9mak", "Sony")))], 1024 * 1024);
  const facts = K.containerFacts(file);
  assert.equal(facts.make, "Sony");
  assert.ok(facts.read < 200, "read " + facts.read + " bytes");
  assert.equal(K.containerFacts(file, 10).make, null);
  const broken = path.join(dir, "broken.mov");
  fs.writeFileSync(broken, Buffer.concat([u32(99999), Buffer.from("moov"), Buffer.from("\u00a9mak", "latin1")]));
  assert.equal(K.containerFacts(broken).make, null);
  assert.ok("error" in K.containerFacts(path.join(dir, "missing.mov")));
});

// ------------------------------------------------------------ one clip's answer

function clip(dir, facts) {
  const file = facts.path || path.join(dir, facts.name || "clip.mov");
  return K.identifyPremiere(Object.assign({ name: path.basename(file), path: file }, facts));
}

test("Premiere's color space: a log it reads or a person set is sure; its Rec. 709 says nothing", () => {
  const dir = support.tempDir();
  let a = clip(dir, { color_space: { name: "Sony S-Log3/S-Gamut3.Cine" }, original_color_space: { name: "Sony S-Log3/S-Gamut3.Cine" } });
  assert.deepEqual([a.camera, a.sure, a.found_by], ["slog3", true, "Premiere reads the clip's color space as Sony S-Log3/S-Gamut3.Cine"]);
  a = clip(dir, { color_space: { name: "Canon Log3/Cinema Gamut" }, original_color_space: { name: "Rec. 709" } });
  assert.deepEqual([a.camera, a.sure], ["clog3", true]);
  assert.equal(a.found_by, "Premiere's Override Media Color Space on this clip: Canon Log3/Cinema Gamut (the file's own: Rec. 709)");
  a = clip(dir, { color_space: { name: "Rec. 709" }, original_color_space: { name: "Sony S-Log3/S-Gamut3.Cine" } });
  assert.deepEqual([a.camera, a.sure], ["rec709", true]);
  // Premiere says Rec. 709 for any file whose log it does not read: the picture must say.
  a = clip(dir, { name: "MVI_0001.MP4", color_space: { name: "Rec. 709" }, original_color_space: { name: "Rec. 709" } });
  assert.deepEqual([a.camera, a.sure, a.measure, a.choices], [null, false, true, ["rec709"]]);
  // HDR: refused by name, never taken for a log.
  a = clip(dir, { color_space: { name: "Rec. 2100 HLG" } });
  assert.deepEqual([a.camera, a.sure, a.unmapped], [null, false, "HLG"]);
});

test("XMP: the camera's own fields name the maker and are sure for a log; typed fields are hints", () => {
  const dir = support.tempDir();
  let a = clip(dir, { name: "MVI_0002.MP4", xmp: { "tiff:Make": "Canon", "tiff:Model": "Canon EOS R5 C", "xmp:CreatorTool": "Canon" } });
  assert.deepEqual([a.camera, a.sure, a.maker, a.model, a.choices], [null, false, "Canon", "Canon EOS R5 C", ["clog3", "clog2", "rec709"]]);
  assert.equal(a.found_by, "a Canon camera (Canon EOS R5 C) by the XMP field tiff:Make Canon; no log named in its metadata");
  a = clip(dir, { xmp: { "tiff:Make": "Panasonic", "exif:ColorSpace": "V-Log" } });
  assert.deepEqual([a.camera, a.sure], ["vlog", true]);
  assert.equal(a.found_by, "the XMP field exif:ColorSpace: V-Log");
  a = clip(dir, { name: "take 4.mov", xmp: { "xmpDM:logComment": "shot in S-Log3" } });
  assert.deepEqual([a.camera, a.sure, a.choices], ["slog3", false, ["slog3", "rec709"]]);
  assert.equal(a.found_by, 'the XMP field xmpDM:logComment "shot in S-Log3" names Sony S-Log3 / S-Gamut3.Cine');
  a = clip(dir, { name: "take 5.mov", project_metadata: { "premierePrivateProjectMetaData:Column.PropertyText.Comment": "V-Log, ISO 640" } });
  assert.match(a.found_by, /^Premiere's Comment "V-Log, ISO 640" names Panasonic V-Log/);
  // A path or a date never names a camera, whatever its folder is called.
  a = clip(dir, { name: "take 6.mov", project_metadata: { "premierePrivateProjectMetaData:Column.Intrinsic.MediaPath": "D:/SLOG3/take 6.mov" } });
  assert.equal(a.hint, false);
});

test("the file's own boxes, a Sony sidecar, and the file name", () => {
  const dir = support.tempDir();
  let a = clip(dir, { path: madeFile(dir, "C0001.MP4", [box("moov", sonyBox(sonyXmlText()))]) });
  assert.deepEqual([a.camera, a.sure, a.maker, a.model], ["slog3", true, "Sony", "ILME-FX3"]);
  assert.match(a.found_by, /the file's own XML \(Sony\): CaptureGammaEquation s-log3-cine/);
  a = clip(dir, { path: madeFile(dir, "A001.MOV", [box("moov", appleKeys([["com.apple.quicktime.make", "RED"], ["com.apple.quicktime.camera.gamma", "Log3G10"]]))]) });
  assert.deepEqual([a.camera, a.sure, a.maker], ["log3g10", true, "RED"]);
  fs.writeFileSync(path.join(dir, "C0002M01.XML"), sonyXmlText("s-log3", "S-Gamut3"));
  a = clip(dir, { path: path.join(dir, "C0002.MP4") });
  assert.deepEqual([a.camera, a.sure], ["slog3sg3", true]);
  assert.match(a.found_by, /sidecar/);
  a = clip(dir, { name: "A_SLOG3.mov" });
  assert.deepEqual([a.camera, a.sure, a.choices], ["slog3", false, ["slog3", "rec709"]]);
  a = clip(dir, { name: "DJI_0003.MP4" });
  assert.deepEqual([a.camera, a.sure, a.maker], [null, false, "DJI"]);
});

test("a maker without a log named needs the picture, and the picture decides or asks", () => {
  const dir = support.tempDir();
  const a = clip(dir, { path: madeFile(dir, "DJI_0004.MP4", [box("moov", box("udta", Buffer.concat([qtText("\u00a9mak", "DJI"), qtText("\u00a9mod", "FC3582")])))]) });
  assert.deepEqual([a.camera, a.sure, a.measure, a.choices], [null, false, true, ["dlogm", "dlog", "rec709"]]);
  assert.match(a.found_by, /a DJI camera \(FC3582\)/);
  const notLog = K.decide(a, "not log", "deep blacks");
  assert.deepEqual([notLog.camera, notLog.sure], ["rec709", true]);
  const log = K.decide(a, "log", "lifted blacks");
  assert.deepEqual([log.sure, log.choices], [false, ["dlogm", "dlog"]]);
  assert.equal(log.ask, "Which is this clip: DJI D-Log M (dlogm) or DJI D-Log / D-Gamut (dlog)?");
  assert.equal(K.askWords(Object.assign({}, log, { name: "DJI_0004.MP4" }), 2), "Which is clip 2 (DJI_0004.MP4): DJI D-Log M (dlogm) or DJI D-Log / D-Gamut (dlog)?");
  const unclear = K.decide(a, "unclear", "could be either");
  assert.deepEqual([unclear.sure, unclear.choices], [false, ["dlogm", "dlog", "rec709"]]);
  // A DJI Osmo records D-Log M: log is sure.
  const osmo = clip(dir, { path: madeFile(dir, "DJI_0002.MP4", [box("moov", box("udta", Buffer.concat([qtText("\u00a9mak", "DJI"), qtText("\u00a9mod", "OSMO POCKET 3")])))]) });
  assert.deepEqual([osmo.camera, osmo.sure, osmo.choices], ["dlogm", false, ["dlogm", "rec709"]]);
  assert.deepEqual([K.decide(osmo, "log", "lifted").camera, K.decide(osmo, "log", "lifted").sure], ["dlogm", true]);
  // A name that says log, a picture that is not: it asks.
  const named = clip(dir, { name: "A_SLOG3.mov" });
  assert.equal(K.decide(named, "not log", "deep blacks").sure, false);
  assert.deepEqual([K.decide(named, "log", "lifted").camera, K.decide(named, "log", "lifted").sure], ["slog3", true]);
  // Nothing known and a log picture: every log is a choice.
  const nothing = clip(dir, { name: "interview.mov" });
  assert.deepEqual(K.decide(nothing, "log", "lifted").choices, Object.keys(K.CAMERAS).concat(Object.keys(K.MAKER_LUTS)));
});

test("the entry of Premiere's own list for a camera", () => {
  const names = ["Rec. 709", "Rec. 2100 HLG", "Canon Log3/Cinema Gamut", "Sony S-Log3/S-Gamut3.Cine", "Sony S-Log3/S-Gamut3",
    "Panasonic V-Log/V-Gamut", "ARRI LogC3/Wide Gamut3"];
  assert.equal(K.overrideFor("clog3", names), "Canon Log3/Cinema Gamut");
  assert.equal(K.overrideFor("slog3", names), "Sony S-Log3/S-Gamut3.Cine");
  assert.equal(K.overrideFor("slog3sg3", names), "Sony S-Log3/S-Gamut3");
  assert.equal(K.overrideFor("logc3", names), "ARRI LogC3/Wide Gamut3");
  assert.equal(K.overrideFor("dlogm", names), null);
  assert.equal(K.overrideFor("rec709", names), "Rec. 709");
});

// ------------------------------------------------------------ the picture: log or not

test("the rule calls every made picture as Resolve's Python does, and none the wrong kind", () => {
  const counts = {};
  for (const [how, form, scene, stops, stats, truth, verdict] of PICTURES.rule) {
    const got = K.logVerdict(stats)[0];
    assert.equal(got, verdict, [how, form, scene, stops].join(" "));
    assert.ok(got === "unclear" || got === truth, "called wrong: " + [how, form, scene, stops].join(" "));
    counts[truth + " " + got] = (counts[truth + " " + got] || 0) + 1;
  }
  assert.ok(counts["log log"] > 150 && counts["not log not log"] > 15, JSON.stringify(counts));
});

test("an 8-bit frame measures to Resolve's numbers and words", () => {
  for (const p of PICTURES.pictures) {
    const pixels = [];
    for (let i = 0; i < p.rgb8.length; i += 3) pixels.push([p.rgb8[i] / 255, p.rgb8[i + 1] / 255, p.rgb8[i + 2] / 255]);
    const stats = K.pictureStats(pixels);
    for (const key of ["floor", "top", "chroma", "contrast", "median", "pixels"]) {
      assert.ok(Math.abs(stats[key] - p.stats[key]) < 1e-9, p.scene + " " + p.recorded + " " + key + ": " + stats[key] + " vs " + p.stats[key]);
    }
    assert.deepEqual(K.logVerdict(stats), [p.verdict, p.why], p.scene + " " + p.recorded);
  }
});

// ------------------------------------------------------------ PNG

function crc32(buf) {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), body])), 0);
  return Buffer.concat([head, body, crc]);
}

// A PNG of `rows` (each a Buffer of raw samples), each row with its own filter.
function encodePng(width, height, bits, colorType, rows, { palette = null, filters = [0, 1, 2, 3, 4] } = {}) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const bpp = channels * (bits / 8);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bits;
  ihdr[9] = colorType;
  const parts = [];
  let prev = Buffer.alloc(width * bpp);
  rows.forEach((row, y) => {
    const f = filters[y % filters.length];
    const out = Buffer.alloc(row.length);
    for (let x = 0; x < row.length; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev[x];
      const ul = x >= bpp ? prev[x - bpp] : 0;
      const p = left + up - ul;
      const pred = f === 0 ? 0 : f === 1 ? left : f === 2 ? up : f === 3 ? (left + up) >> 1
        : Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - ul) ? left : Math.abs(p - up) <= Math.abs(p - ul) ? up : ul;
      out[x] = (row[x] - pred) & 0xff;
    }
    parts.push(Buffer.from([f]), out);
    prev = row;
  });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr),
    palette ? chunk("PLTE", palette) : Buffer.alloc(0), chunk("IDAT", zlib.deflateSync(Buffer.concat(parts))), chunk("IEND", Buffer.alloc(0))]);
}

test("PNG: every row filter, RGB and RGBA, 8 and 16 bits, gray and palettes", () => {
  const w = 7;
  const h = 6;
  const value = (x, y, k) => (x * 37 + y * 91 + k * 53) % 256;
  const rgbRows = [];
  const rgbaRows = [];
  const deepRows = [];
  for (let y = 0; y < h; y++) {
    const rgb = Buffer.alloc(w * 3);
    const rgba = Buffer.alloc(w * 4);
    const deep = Buffer.alloc(w * 6);
    for (let x = 0; x < w; x++) {
      for (let k = 0; k < 3; k++) {
        rgb[x * 3 + k] = value(x, y, k);
        rgba[x * 4 + k] = value(x, y, k);
        deep.writeUInt16BE(value(x, y, k) * 256 + 1, (x * 3 + k) * 2);
      }
      rgba[x * 4 + 3] = 255;
    }
    rgbRows.push(rgb);
    rgbaRows.push(rgba);
    deepRows.push(deep);
  }
  for (const [bits, type, rows] of [[8, 2, rgbRows], [8, 6, rgbaRows], [16, 2, deepRows]]) {
    const img = png.readPng(encodePng(w, h, bits, type, rows));
    assert.deepEqual([img.width, img.height], [w, h]);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const got = png.pixelAt(img, x, y);
        for (let k = 0; k < 3; k++) {
          const want = bits === 16 ? (value(x, y, k) * 256 + 1) / 65535 : value(x, y, k) / 255;
          assert.ok(Math.abs(got[k] - want) < 1e-12, bits + "-bit type " + type + " at " + x + "," + y);
        }
      }
    }
  }
  const gray = png.readPng(encodePng(2, 1, 8, 0, [Buffer.from([0, 255])]));
  assert.deepEqual(png.pixelAt(gray, 1, 0), [1, 1, 1]);
  const pal = png.readPng(encodePng(2, 1, 8, 3, [Buffer.from([1, 0])], { palette: Buffer.from([10, 20, 30, 255, 128, 0]) }));
  assert.deepEqual(png.pixelAt(pal, 0, 0), [1, 128 / 255, 0]);
  // The grid takes the pixel at each cell's centre, as Resolve's TIFF grid does.
  const img = png.readPng(encodePng(w, h, 8, 2, rgbRows));
  const grid = png.gridOf(img, 2, 2);
  assert.deepEqual(grid[0], png.pixelAt(img, 1, 1));
  assert.deepEqual(grid[3], png.pixelAt(img, 5, 4));
  assert.throws(() => png.readPng(Buffer.from("not a png")), png.PngError);
  const interlaced = encodePng(1, 1, 8, 2, [Buffer.from([1, 2, 3])]);
  interlaced[8 + 8 + 12] = 1; // IHDR's interlace byte (the CRC no longer matches; NOLGIA does not check it)
  assert.throws(() => png.readPng(interlaced), /interlaced/);
});

// ------------------------------------------------------------ the command

test("grade in Premiere Pro: inspect only, which clips, how many frames", () => {
  const PR = APPS.PPRO;
  assert.deepEqual(c.validate(PR, "grade", {}), { action: "inspect", clips: "all", frames: 3 });
  assert.deepEqual(c.validate(PR, "grade", { action: "inspect", clips: [3, 1, 3], frames: 1 }), { action: "inspect", clips: [3, 1], frames: 1 });
  assert.equal(c.validate(PR, "grade", { clips: "selected" }).clips, "selected");
  assert.throws(() => c.validate(PR, "grade", { action: "apply" }), /reads each clip's camera \(action inspect\) and changes nothing\. It does not grade here/);
  assert.throws(() => c.validate(PR, "grade", { action: "looks" }), /It does not list looks here/);
  for (const bad of [{ clips: "some" }, { clips: [] }, { clips: [0] }, { clips: ["A.mp4"] }, { frames: 9 }, { action: "paint" }]) {
    assert.throws(() => c.validate(PR, "grade", bad), c.CommandError, JSON.stringify(bad));
  }
  assert.throws(() => c.validate(APPS.AEFT, "grade", {}), /cannot do "grade"/);
  assert.ok(c.capabilitiesFor(PR).includes("grade"));
  assert.equal(c.commandWhat("grade", { action: "inspect" }), "inspect");
});

// A PNG of a made picture from the fixture, at its own size.
function pictureFile(file, p) {
  const rows = [];
  for (let y = 0; y < p.height; y++) rows.push(Buffer.from(p.rgb8.slice(y * p.width * 3, (y + 1) * p.width * 3)));
  fs.writeFileSync(file, encodePng(p.width, p.height, 8, 2, rows));
}

// Premiere Pro as the host calls see it: a sequence of clips, their media's facts, and frames that are made pictures.
function premiereHost(clips, media, frames) {
  const root = support.tempDir();
  return {
    hostId: "PPRO",
    userData: path.join(root, "userData"),
    documents: path.join(root, "Documents"),
    calls: [],
    temporary: 0,
    async call(kind, args) {
      this.calls.push([kind, args]);
      if (kind === "snapshot") return { ok: true, result: { document: { name: "" }, dirty: false, app_version: "26.2.0" } };
      if (kind === "clip_colors") {
        const picked = Array.isArray(args.clips) ? clips.filter((x) => args.clips.includes(x.clip)) : clips;
        const used = {};
        for (const x of picked) used[x.media] = media[x.media];
        return {
          ok: true,
          result: { sequence: "Day 1", clips: picked, media: used, count: clips.length, working_color_space: "Rec. 709",
            override_list: ["Rec. 709", "Canon Log3/Cinema Gamut", "Sony S-Log3/S-Gamut3.Cine", "Panasonic V-Log/V-Gamut"] },
        };
      }
      if (kind === "camera_frames") {
        this.temporary += 1;
        const paths = [];
        for (let k = 0; k < args.count; k++) {
          const file = path.join(args.folder, "camera" + k + ".png");
          pictureFile(file, frames[args.media]);
          paths.push(file);
        }
        return { ok: true, result: { paths, frames: [10, 20, 30].slice(0, args.count), width: 48, height: 27, sequence_id: "tmp-" + args.media, before_id: "seq-1" } };
      }
      if (kind === "camera_frames_done") {
        this.temporary -= 1;
        return { ok: true, result: { removed: true } };
      }
      return { ok: false, error: "no handler for " + kind };
    },
    async convertImage() {},
    openURL() {},
    openPanel() {},
    broadcast() {},
    log() {},
  };
}

function inspectCommand(args, seconds = 60) {
  const start = c.monotonic();
  return {
    args: c.validate(APPS.PPRO, "grade", args),
    requester: "Your agent",
    timeout: seconds,
    deadline: start + seconds,
    remaining: () => start + seconds - c.monotonic(),
  };
}

test("inspect: each clip's camera, sure or asked, with the picture read only where nothing names the log", async () => {
  const dir = support.tempDir();
  const byName = (name) => PICTURES.pictures.find((p) => p.scene + " " + p.recorded === name);
  const clips = [
    { clip: 1, name: "C0001.MP4", track: "V1", start_frame: 0, end_frame: 100, media: "m1", lumetri: 0 },
    { clip: 2, name: "MVI_0002.MP4", track: "V1", start_frame: 100, end_frame: 200, media: "m2", lumetri: 1 },
    { clip: 3, name: "phone.mov", track: "V1", start_frame: 200, end_frame: 300, media: "m3", lumetri: 0 },
    { clip: 4, name: "MVI_0002.MP4", track: "V2", start_frame: 250, end_frame: 280, media: "m2", lumetri: 0 },
    { clip: 5, name: "fog.mov", track: "V1", start_frame: 300, end_frame: 400, media: "m5", lumetri: 0 },
    { clip: 6, name: "gone.mov", track: "V1", start_frame: 400, end_frame: 500, media: "m6", lumetri: 0 },
  ];
  const media = {
    m1: { name: "C0001.MP4", path: path.join(dir, "C0001.MP4"), color_space: { name: "Sony S-Log3/S-Gamut3.Cine" }, original_color_space: { name: "Sony S-Log3/S-Gamut3.Cine" } },
    m2: { name: "MVI_0002.MP4", path: path.join(dir, "MVI_0002.MP4"), color_space: { name: "Rec. 709" }, original_color_space: { name: "Rec. 709" }, xmp: { "tiff:Make": "Canon", "tiff:Model": "EOS R5 C" } },
    m3: { name: "phone.mov", path: path.join(dir, "phone.mov"), color_space: { name: "Rec. 709" }, original_color_space: { name: "Rec. 709" } },
    m5: { name: "fog.mov", path: path.join(dir, "fog.mov"), color_space: { name: "Rec. 709" } },
    m6: { name: "gone.mov", path: path.join(dir, "gone.mov"), offline: true },
  };
  // m2 is a Canon in log (the night street in V-Log stands in for a log picture: log is all the rule reads).
  const frames = { m2: byName("night vlog"), m3: byName("interior bt709"), m5: byName("fog slog3") };
  const host = premiereHost(clips, media, frames);
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade(inspectCommand({}));
    assert.equal(out.sequence, "Day 1");
    const by = Object.fromEntries(out.clips.map((x) => [x.clip, x]));
    // 1: Premiere converts it already, nothing measured.
    assert.deepEqual([by[1].camera, by[1].camera_sure, by[1].camera_converted, by[1].color_space], ["slog3", true, true, "Sony S-Log3/S-Gamut3.Cine"]);
    // 2 and 4 share one media: measured once, a Canon whose picture is log leaves two of Canon's logs, so it asks.
    assert.deepEqual([by[2].camera_sure, by[2].camera_choices, by[2].camera_maker], [false, ["clog3", "clog2"], "Canon"]);
    assert.equal(by[2].camera_ask, "Which is clip 2 (MVI_0002.MP4): Canon Log 3 / Cinema Gamut (clog3) or Canon Log 2 / Cinema Gamut (clog2)?");
    assert.equal(by[4].camera_ask, "Which is clip 4 (MVI_0002.MP4): Canon Log 3 / Cinema Gamut (clog3) or Canon Log 2 / Cinema Gamut (clog2)?");
    assert.equal(by[2].camera_measured.verdict, "log");
    assert.equal(by[2].lumetri, 1);
    // 3: deep blacks, so not log, and sure.
    assert.deepEqual([by[3].camera, by[3].camera_sure, by[3].camera_measured.verdict], ["rec709", true, "not log"]);
    assert.match(by[3].camera_found_by, /the picture measures as not log: its darkest pixels reach/);
    // 5: fog cannot be told; it asks with every choice the metadata left.
    assert.deepEqual([by[5].camera_sure, by[5].camera_choices, by[5].camera_measured.verdict], [false, ["rec709"], "unclear"]);
    // 6: offline media is never measured.
    assert.match(by[6].camera_found_by, /not measured: its media is offline/);
    // Three media were measured, each on its own temporary sequence, and every one was removed.
    assert.equal(host.calls.filter(([k]) => k === "camera_frames").length, 3);
    assert.equal(host.calls.filter(([k]) => k === "camera_frames_done").length, 3);
    assert.equal(host.temporary, 0);
    assert.deepEqual(host.calls.find(([k]) => k === "camera_frames_done")[1], { sequence_id: "tmp-m2", before_id: "seq-1" });
    assert.match(out.cameras_note, /Ask the person only about clips where it is false/);
    assert.equal(out.override_list.length, 4);
  } finally {
    ctl.shutdown();
  }
});

test("inspect: a log Premiere does not convert yet gets the entry of its own list to set", async () => {
  const dir = support.tempDir();
  const clips = [{ clip: 1, name: "A_CLOG3.MP4", track: "V1", start_frame: 0, end_frame: 50, media: "m1", lumetri: 0 }];
  const file = path.join(dir, "A_CLOG3.MP4");
  const media = { m1: { name: "A_CLOG3.MP4", path: file, color_space: { name: "Rec. 709" }, original_color_space: { name: "Rec. 709" } } };
  const host = premiereHost(clips, media, { m1: PICTURES.pictures.find((p) => p.scene === "interior" && p.recorded === "slog3") });
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade(inspectCommand({ clips: [1] }));
    const one = out.clips[0];
    // The name says Canon Log 3, the picture measures as log: sure, and Premiere's entry for it.
    assert.deepEqual([one.camera, one.camera_sure, one.camera_override], ["clog3", true, "Canon Log3/Cinema Gamut"]);
    assert.match(one.camera_found_by, /^the file name A_CLOG3\.MP4 names Canon Log 3 \/ Cinema Gamut; the picture measures as log/);
    // With no time left, nothing is measured and the answer says so.
    const late = await ctl.do_grade(inspectCommand({ clips: [1] }, 5));
    assert.equal(late.clips[0].camera_sure, false);
    assert.match(late.not_measured, /^Time ran out before the picture of clip 1 was read\. Ask again with `clips` naming it\.$/);
  } finally {
    ctl.shutdown();
  }
});

// ------------------------------------------------------------ black bars (NOL-2901)

const bars = require("../core/bars");
const { isDeepStrictEqual } = require("util");

const BLACK = [0, 0, 0];

// A picture of w x h pixels ([r, g, b] 0..1, row by row) with bars around it:
// {width, height, pixel(x, y)}.
function framed(w, h, pixels, { left = 0, right = 0, top = 0, bottom = 0, bar = BLACK } = {}) {
  const width = w + left + right;
  const height = h + top + bottom;
  const pixel = (x, y) => (y >= top && y < top + h && x >= left && x < left + w ? pixels[(y - top) * w + (x - left)] : bar);
  return { width, height, pixel };
}

// A picture of seeded noise, no row or column of it even.
function noise(w, h, seed) {
  let s = seed;
  const next = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return (s % 1000) / 1000;
  };
  const out = [];
  for (let i = 0; i < w * h; i++) out.push([next(), next(), next()]);
  return out;
}

const fixturePixels = (p) => {
  const out = [];
  for (let i = 0; i < p.width * p.height; i++) out.push([0, 1, 2].map((k) => p.rgb8[i * 3 + k] / 255));
  return out;
};

const boxOf = (f) => bars.clipBox(f.pixel, f.width, f.height);

// A framed picture as a PNG, read back as the camera check reads a frame.
function asPng(f) {
  const rows = [];
  for (let y = 0; y < f.height; y++) {
    const row = Buffer.alloc(f.width * 3);
    for (let x = 0; x < f.width; x++) f.pixel(x, y).forEach((v, k) => (row[x * 3 + k] = Math.round(v * 255)));
    rows.push(row);
  }
  return png.readPng(encodePng(f.width, f.height, 8, 2, rows));
}

test("black bars: a frame without them is read whole, exactly as before", () => {
  for (const p of PICTURES.pictures) {
    const f = framed(p.width, p.height, fixturePixels(p));
    assert.equal(boxOf(f), null, p.scene + " " + p.recorded);
    const picture = asPng(f);
    assert.ok(isDeepStrictEqual(png.gridOf(picture, 160, 90, null), png.gridOf(picture)));
  }
  assert.equal(boxOf(framed(192, 108, noise(192, 108, 7))), null);
  // A picture's own black in full rows at one edge, a band inside, or dark rows that are not even: the picture's.
  const night = noise(192, 108, 3).map((p) => p.map((v) => v * 0.2));
  const top = night.map((p, i) => (i < 192 * 30 ? BLACK : p));
  const middle = night.map((p, i) => (i >= 192 * 40 && i < 192 * 60 ? BLACK : p));
  const grainy = night.map((p, i) => (i < 192 * 15 || i >= 192 * 93 ? [(i % 7) / 1000, 0, 0] : p));
  for (const pixels of [top, middle, grainy]) assert.equal(boxOf(framed(192, 108, pixels)), null);
  // White edges are the picture's own (a sky clipped to white), and a frame all one color has no bars.
  const white = night.map((p, i) => (i < 192 * 12 || i >= 192 * 96 ? [1, 1, 1] : p));
  assert.equal(boxOf(framed(192, 108, white)), null);
  assert.equal(boxOf(framed(100, 100, noise(100, 100, 5), { left: 46, right: 46, bar: [0.9, 0.9, 0.9] })), null);
  for (const color of [BLACK, [0.2, 0.2, 0.2]]) assert.equal(boxOf(framed(32, 18, new Array(32 * 18).fill(color))), null);
});

test("black bars: left out at the sides, top and bottom, lifted, and only as far as both sides have them", () => {
  // A 9:16 clip on a 16:9 sequence: 1% of the picture's width inside each bar. Resolve's numbers.
  assert.deepEqual(boxOf(framed(152, 270, noise(152, 270, 1), { left: 164, right: 164 })), [165, 0, 315, 270]);
  // A scope clip (2.4:1) letterboxed.
  assert.deepEqual(boxOf(framed(480, 200, noise(480, 200, 2), { top: 35, bottom: 35 })), [0, 37, 480, 233]);
  // Through a clip's effects the bars come out lifted: still even and dark.
  const lifted = framed(64, 36, noise(64, 36, 4), { left: 16, right: 16, bar: [0.06, 0.06, 0.06] });
  assert.deepEqual(boxOf(lifted), [16, 0, 80, 36]);
  assert.ok(isDeepStrictEqual(png.gridOf(asPng(lifted), 64, 36, boxOf(lifted)), png.gridOf(asPng(framed(64, 36, noise(64, 36, 4))), 64, 36)), "the picture alone, pixel for pixel");
  // Bars of two sizes: the smaller is left out, and a crushed band beside the other bar is read.
  const crushed = noise(192, 80, 6).map((p, i) => (i < 192 * 10 ? BLACK : p));
  assert.deepEqual(boxOf(framed(192, 80, crushed, { top: 14, bottom: 14 })), [0, 14, 192, 94]);
});

test("black bars: a picture read between them says what it says alone; a log clip no longer reads as not log", () => {
  let wasNotLog = 0;
  for (const p of PICTURES.pictures) {
    for (const sides of [{ top: 6, bottom: 6 }, { left: 29, right: 29 }]) {
      const f = framed(p.width, p.height, fixturePixels(p), sides);
      const picture = asPng(f);
      const now = K.logVerdict(K.pictureStats(png.gridOf(picture, p.width, p.height, boxOf(f))))[0];
      assert.equal(now, p.verdict, p.scene + " " + p.recorded + " " + JSON.stringify(sides));
      const was = K.logVerdict(K.pictureStats(png.gridOf(picture, f.width, f.height)))[0];
      if (p.verdict === "log" && was === "not log") wasNotLog += 1;
    }
  }
  assert.ok(wasNotLog > 0, "the bars made a log picture read as not log before");
});

test("black bars: log from the picture alone then never settles a camera; a name that names the log still does", () => {
  const dir = support.tempDir();
  const osmo = clip(dir, { path: madeFile(dir, "DJI_0002.MP4", [box("moov", box("udta", Buffer.concat([qtText("\u00a9mak", "DJI"), qtText("\u00a9mod", "OSMO POCKET 3")])))]) });
  assert.deepEqual(K.decide(osmo, "log", "lifted"), K.decide(osmo, "log", "lifted", false));
  const b = K.decide(osmo, "log", "lifted", true);
  assert.deepEqual([b.camera, b.sure, b.choices], ["dlogm", false, ["dlogm", "rec709"]]);
  assert.equal(b.ask, "Which is this clip: DJI D-Log M (dlogm) or Rec.709 (not log) (rec709)?");
  assert.match(b.found_by, /but black bars were left out of it/);
  assert.deepEqual(K.decide(osmo, "not log", "deep", true), K.decide(osmo, "not log", "deep"));
  const named = clip(dir, { name: "A_SLOG3.mov" });
  assert.deepEqual(K.decide(named, "log", "lifted", true), K.decide(named, "log", "lifted"));
  assert.equal(K.decide(named, "log", "lifted", true).sure, true);
});

test("inspect: a clip's frames between black bars are read without them, and then asked", async () => {
  const dir = support.tempDir();
  const osmoFile = (name) => madeFile(dir, name, [box("moov", box("udta", Buffer.concat([qtText("\u00a9mak", "DJI"), qtText("\u00a9mod", "OSMO POCKET 3")])))]);
  const log = PICTURES.pictures.find((p) => p.verdict === "log");
  const between = framed(log.width, log.height, fixturePixels(log), { top: 6, bottom: 6 });
  const barredPicture = { width: between.width, height: between.height, rgb8: [] };
  for (let y = 0; y < between.height; y++) for (let x = 0; x < between.width; x++) between.pixel(x, y).forEach((v) => barredPicture.rgb8.push(Math.round(v * 255)));
  const clips = [
    { clip: 1, name: "DJI_0001.MP4", track: "V1", start_frame: 0, end_frame: 100, media: "m1", lumetri: 0 },
    { clip: 2, name: "DJI_0002.MP4", track: "V1", start_frame: 100, end_frame: 200, media: "m2", lumetri: 0 },
  ];
  const media = {
    m1: { name: "DJI_0001.MP4", path: osmoFile("DJI_0001.MP4"), color_space: { name: "Rec. 709" } },
    m2: { name: "DJI_0002.MP4", path: osmoFile("DJI_0002.MP4"), color_space: { name: "Rec. 709" } },
  };
  const host = premiereHost(clips, media, { m1: log, m2: barredPicture });
  const ctl = new Controller(host, { environ: { NOLGIA_TRANSCRIPTS: "0" } });
  try {
    const out = await ctl.do_grade(inspectCommand({}));
    const [whole, barred] = out.clips;
    assert.deepEqual([whole.camera, whole.camera_sure, whole.camera_measured.verdict], ["dlogm", true, "log"]);
    // The bars put no floor at 0: it still measures as log, and is asked, Rec.709 among the choices.
    assert.deepEqual([barred.camera_sure, barred.camera_choices, barred.camera_measured.verdict], [false, ["dlogm", "rec709"], "log"]);
    assert.match(barred.camera_found_by, /but black bars were left out of it, so the picture alone does not settle it/);
    assert.equal(barred.camera_ask, "Which is clip 2 (DJI_0002.MP4): DJI D-Log M (dlogm) or Rec.709 (not log) (rec709)?");
  } finally {
    ctl.shutdown();
  }
});
