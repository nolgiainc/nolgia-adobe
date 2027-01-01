// SPDX-License-Identifier: GPL-3.0-or-later
// The shared ExtendScript layer (host/nolgia.jsx) run in Node's vm with the
// few ExtendScript globals it needs, and an ES3 check of every host file.
// The app adapters themselves are tested in the real apps by e2e_adobe.py.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const HOST = path.join(__dirname, "..", "host");

function load() {
  const written = [];
  class File {
    constructor(p) {
      this.fsName = String(p).replace(/\//g, "\\");
      this.name = String(p).split(/[\\/]/).pop();
    }
  }
  class Folder extends File {}
  const ctx = { File, Folder, written };
  ctx.$ = { global: ctx, writeln: (t) => written.push(String(t)), write: (t) => written.push(String(t)) };
  vm.createContext(ctx);
  ctx.$.global = vm.runInContext("this", ctx);
  vm.runInContext(fs.readFileSync(path.join(HOST, "nolgia.jsx"), "utf8"), ctx, { filename: "nolgia.jsx" });
  const N = vm.runInContext("__nolgia", ctx);
  // An adapter made inside the engine, as the app files are.
  vm.runInContext(
    "__nolgia.adapter = {" +
      "echo: function (args) { return { got: args.x }; }," +
      'refuse: function () { __nolgia.fail("There is no composition named X."); },' +
      'crash: function () { throw new Error("bug"); } };',
    ctx
  );
  const call = (kind, args) => JSON.parse(N.call(kind, args || {}));
  return { N, ctx, call, written };
}

test("call answers ASCII JSON, with failures written for people", () => {
  const { call, N } = load();
  assert.deepEqual(call("echo", { x: "caf\u00e9" }), { ok: true, result: { got: "caf\u00e9" } });
  assert.match(N.call("echo", { x: "\u00e9\u2028" }), /^[\x20-\x7e]*$/);
  assert.deepEqual(call("refuse"), { ok: false, error: "There is no composition named X." });
  const crash = call("crash");
  assert.equal(crash.ok, false);
  assert.match(crash.error, /^NOLGIA's app script hit a problem: Error: bug/);
  assert.match(call("render").error, /cannot do render/);
});

test("stringify turns app values into plain JSON", () => {
  const { N, ctx } = load();
  const value = vm.runInContext(
    '({list: [1, "a", true, null], nan: 0/0, when: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), fn: function(){}, ' +
      'file: new File("C:/x/y.aep"), nested: {deep: [[{}]]}})',
    ctx
  );
  assert.deepEqual(JSON.parse(N.stringify(value)), {
    list: [1, "a", true, null],
    nan: "NaN",
    when: "2026-01-02T03:04:05Z",
    file: "C:\\x\\y.aep",
    nested: { deep: [[{}]] },
  });
  class Layer {
    constructor() {
      this.name = "Orange Solid";
    }
  }
  assert.equal(JSON.parse(N.stringify(new Layer())), "Orange Solid");
  assert.equal(N.stringify(undefined), "null");
});

test("run: result, the last expression, a top-level return, and output", () => {
  const { call, written } = load();
  assert.deepEqual(call("run", { code: "var a = 2; result = {a: a * 21};" }).result, {
    value: { a: 42 },
    stdout: "",
    stderr: "",
  });
  assert.equal(call("run", { code: "1 + 2" }).result.value, 3);
  assert.equal(call("run", { code: "if (true) { return 'early'; }\n'late'" }).result.value, "early");
  const out = call("run", {
    code: 'print("a", 1); log({b: 2}); console.log("c"); console.warn("w"); alert("hi"); $.writeln("d");',
  }).result;
  assert.equal(out.stdout, 'a 1\n{"b":2}\nc\nd\n');
  assert.equal(out.stderr, "w\nalert: hi\n");
  assert.deepEqual(written, [], "$.writeln is captured while code runs");
  load().N.run("1"); // a fresh engine is untouched
});

test("run: an error fails with the output so far", () => {
  const { call } = load();
  const res = call("run", { code: 'print("before");\nnull.foo;' });
  assert.equal(res.ok, false);
  assert.match(res.error, /TypeError/);
  assert.deepEqual(res.result, { value: null, stdout: "before\n", stderr: "" });
  const syntax = call("run", { code: "var = ;" });
  assert.equal(syntax.ok, false);
  assert.match(syntax.error, /SyntaxError/);
});

test("run cannot see NOLGIA's own variables", () => {
  const { call } = load();
  const res = call("run", { code: "[typeof out, typeof err, typeof outcome, typeof hooks, typeof code]" });
  assert.deepEqual(res.result.value, ["undefined", "undefined", "undefined", "undefined", "undefined"]);
});

// An adapter with undo groups, as After Effects has: every call is logged.
function withUndo(ctx) {
  vm.runInContext(
    "var undoLog = [];" +
      "__nolgia.adapter = {" +
      'beginUndo: function (name) { undoLog.push("begin " + name); },' +
      'endUndo: function () { undoLog.push("end"); },' +
      'openUndo: function (name) { undoLog.push("open " + name); },' +
      'closeUndo: function () { undoLog.push("close"); } };',
    ctx
  );
  return () => JSON.parse(vm.runInContext("JSON.stringify(undoLog.splice(0, undoLog.length))", ctx));
}

test("run closes the undo groups the code left open, so later steps are not folded into them", () => {
  const { call, ctx } = load();
  const log = withUndo(ctx);
  const failed = call("run", { code: 'app.beginUndoGroup("Key it");\nnull.foo;' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /TypeError/);
  assert.deepEqual(log(), ["begin NOLGIA: run code", "open Key it", "close", "end"]);
  assert.equal(failed.result.stderr, "[NOLGIA] The code left 1 undo group open; NOLGIA closed it.\n");
  // Balanced groups: nothing extra, nothing said.
  const ok = call("run", { code: 'app.beginUndoGroup("a");\napp.endUndoGroup();\n7' });
  assert.equal(ok.result.value, 7);
  assert.equal(ok.result.stderr, "");
  assert.deepEqual(log(), ["begin NOLGIA: run code", "open a", "close", "end"]);
  // An end the code did not begin cannot close NOLGIA's own group.
  call("run", { code: "app.endUndoGroup(); app.endUndoGroup(); 1" });
  assert.deepEqual(log(), ["begin NOLGIA: run code", "end"]);
  // Two left open, one of them in a top-level-return program.
  const two = call("run", { code: 'app.beginUndoGroup("x"); app.beginUndoGroup("y");\nif (true) { return 1; }' });
  assert.equal(two.ok, true);
  assert.deepEqual(log(), ["begin NOLGIA: run code", "open x", "open y", "close", "close", "end"]);
  assert.match(two.result.stderr, /left 2 undo groups open; NOLGIA closed them/);
});

test("only app.beginUndoGroup and app.endUndoGroup calls are counted, line by line", () => {
  const { N } = load();
  assert.equal(N.countUndoGroups("app.beginUndoGroup('a');"), "__nolgia_undo.begin('a');");
  assert.equal(N.countUndoGroups("x = 1;\n  app . endUndoGroup ();"), "x = 1;\n  __nolgia_undo.end();");
  assert.equal(N.countUndoGroups("$.global.app.beginUndoGroup('a')"), "$.global.app.beginUndoGroup('a')");
  assert.equal(N.countUndoGroups("myapp.beginUndoGroup('a')"), "myapp.beginUndoGroup('a')");
  const code = "a();\napp.beginUndoGroup('b');\nc();";
  assert.equal(N.countUndoGroups(code).split("\n").length, 3);
});

test("an app without undo groups runs the code as it is", () => {
  const { call } = load();
  // The test adapter has no openUndo (Premiere Pro and Illustrator have no undo groups).
  const res = call("run", { code: "var app = {beginUndoGroup: function () { return 'its own'; }};\napp.beginUndoGroup('z')" });
  assert.equal(res.result.value, "its own");
});

test("previews render at the lowest resolution that still covers the width asked", () => {
  const { N } = load();
  assert.equal(N.previewFactor(3840, 1280), 3);
  assert.equal(N.previewFactor(3840, null), 3, "1280 when no width is asked");
  assert.equal(N.previewFactor(3840, 768), 5);
  assert.equal(N.previewFactor(3840, 1920), 2);
  assert.equal(N.previewFactor(1920, 640), 3);
  assert.equal(N.previewFactor(1280, 1920), 1, "never above Full");
  assert.equal(N.previewFactor(64, 1280), 1);
  assert.equal(N.previewFactor(100000, 16), 8, "at most an eighth");
});

test("a Premiere Pro sequence through Dynamic Link is recognised by its .prproj", () => {
  const { N } = load();
  assert.equal(N.premiereLinked("Edit.prproj", ""), true);
  assert.equal(N.premiereLinked("", "Sequence 01/Edit.PRPROJ"), true);
  assert.equal(N.premiereLinked("clip.mov", "clip.mov"), false);
  assert.equal(N.premiereLinked(null, undefined), false);
});

// Words ES3 reserves. ExtendScript refuses them as names (V8 does not, so
// only a check like this catches them before a real app does).
const ES3_RESERVED = [
  "abstract", "boolean", "byte", "char", "class", "const", "debugger", "double", "enum", "export", "extends",
  "final", "float", "goto", "implements", "import", "int", "interface", "let", "long", "native", "package",
  "private", "protected", "public", "short", "static", "super", "synchronized", "throws", "transient",
  "volatile", "yield",
];

function stripStringsAndComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[gimy]*/g, "/r/");
}

test("xmpFields reads an XMP packet's and Premiere's own simple fields", () => {
  const { N } = load();
  const xmp =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" tiff:Make="Canon" tiff:Model="EOS R5 C" ' +
    'xmpDM:logComment="shot in C-Log 3 &amp; ISO 800">' +
    "<dc:description><rdf:Alt><rdf:li xml:lang=\"x-default\">Day 1, &lt;wide&gt;</rdf:li></rdf:Alt></dc:description>" +
    "<dc:subject><rdf:Bag><rdf:li>beach</rdf:li><rdf:li>sunset</rdf:li></rdf:Bag></dc:subject>" +
    "<xmpDM:scene>4</xmpDM:scene><xmpDM:shotName> </xmpDM:shotName>" +
    "</rdf:Description></rdf:RDF></x:xmpmeta>";
  const out = JSON.parse(N.stringify(N.xmpFields(xmp)));
  assert.deepEqual(out, {
    "dc:description": "Day 1, <wide>",
    "dc:subject": "beach; sunset",
    "xmpDM:scene": "4",
    "tiff:Make": "Canon",
    "tiff:Model": "EOS R5 C",
    "xmpDM:logComment": "shot in C-Log 3 & ISO 800",
  });
  const own = "<premierePrivateProjectMetaData:Column.PropertyText.Comment>V-Log</premierePrivateProjectMetaData:Column.PropertyText.Comment>";
  assert.deepEqual(JSON.parse(N.stringify(N.xmpFields(own))), { "premierePrivateProjectMetaData:Column.PropertyText.Comment": "V-Log" });
  assert.deepEqual(JSON.parse(N.stringify(N.xmpFields(null))), {});
  assert.equal(Object.keys(JSON.parse(N.stringify(N.xmpFields(xmp, 2)))).length, 2);
  const long = JSON.parse(N.stringify(N.xmpFields('<a:b c:d="' + new Array(400).join("x") + '"/>')));
  assert.equal(long["c:d"].length, 300);
});

// host/ppro.jsx in Node's vm against a stand-in Premiere Pro: a project with
// one sequence, `tracks` a list of video tracks, each a list of clips
// {name, start, end (frames), selected, lumetri (Lumetri Color components),
// muted}. Returns {call, app, seq}.
function premiere(tracks, { name = "Day 1", playhead = 0 } = {}) {
  const { N, ctx } = load();
  const TPF = 8475667200; // ticks per frame at 29.97
  const ProjectItemType = { CLIP: 1, BIN: 2, ROOT: 3, FILE: 4 };
  const collection = (items, count) => Object.assign({ [count]: items.length }, items);
  const videoTracks = tracks.map((list, t) => {
    const clips = list.map((c, i) => ({
      name: c.name,
      start: { ticks: String(c.start * TPF) },
      end: { ticks: String(c.end * TPF) },
      isSelected: () => Boolean(c.selected),
      components: collection(c.components || [], "numItems"),
      projectItem: {
        type: ProjectItemType.CLIP,
        nodeId: "m" + t + i,
        name: c.name,
        isSequence: () => false,
        isAdjustmentLayer: () => false,
        getMediaPath: () => "D:/" + c.name,
        getColorSpace: () => ({ name: "Rec. 709" }),
      },
    }));
    let muted = false;
    return Object.assign(collection([], "numItems"), {
      clips: collection(clips, "numItems"),
      isMuted: () => muted,
      setMute: (on) => {
        muted = Boolean(on);
      },
    });
  });
  const seq = {
    name,
    sequenceID: "seq-1",
    timebase: String(TPF),
    end: String(1000 * TPF),
    videoTracks: collection(videoTracks, "numTracks"),
    getPlayerPosition: () => ({ ticks: String(playhead * TPF) }),
    setPlayerPosition: () => {},
    getSettings: () => ({ workingColorSpace: "Rec. 709" }),
  };
  const exported = [];
  const app = {
    project: { rootItem: {}, path: "D:/day1.prproj", activeSequence: seq, sequences: collection([seq], "numSequences"), openSequence: () => true },
    enableQE: () => true,
  };
  ctx.app = app;
  ctx.ProjectItemType = ProjectItemType;
  ctx.qe = { project: { getActiveSequence: () => ({ CTI: { timecode: "00;00;01;20" }, exportFramePNG: (tc, file) => exported.push([tc, file]) }) } };
  vm.runInContext(fs.readFileSync(path.join(HOST, "ppro.jsx"), "utf8"), ctx, { filename: "ppro.jsx" });
  const call = (kind, args) => JSON.parse(N.call(kind, args || {}));
  return { call, app, seq, exported, ctx };
}

// A Lumetri Color component as Premiere lists its properties: Basic
// Correction's controls, then Creative's and HSL Secondary's, some of the
// same name. `values` set Basic Correction's; `keyframed` names some.
function lumetriColor(values = {}, keyframed = []) {
  const prop = (name, value) => {
    let v = value;
    return {
      displayName: name,
      getValue: () => v,
      setValue: (x) => {
        v = x;
      },
      isTimeVarying: () => keyframed.includes(name),
    };
  };
  const basic = { Exposure: 0, Contrast: 0, Highlights: 0, Shadows: 0, Whites: 0, Blacks: 0, Temperature: 0, Tint: 0, Saturation: 100 };
  const list = [prop("Basic Correction", 0), prop("Input LUT", 0), prop("Intensity", 50)];
  for (const name of ["Temperature", "Tint", "Saturation", "Exposure", "Contrast", "Highlights", "Shadows", "Whites", "Blacks"]) {
    list.push(prop(name, values[name] === undefined ? basic[name] : values[name]));
  }
  for (const [name, value] of [["Look", 0], ["Intensity", 100], ["Saturation", 100], ["Temperature", 0], ["Contrast", 0]]) list.push(prop(name, value));
  return { displayName: "Lumetri Color", properties: Object.assign({ numItems: list.length }, list), list };
}

test("Premiere: clip_colors picks every clip, the selected ones, the one under the playhead or a list", () => {
  const { call } = premiere(
    [
      [{ name: "A.MP4", start: 0, end: 100 }, { name: "B.MP4", start: 100, end: 200, selected: true }],
      [{ name: "C.MP4", start: 50, end: 150 }],
    ],
    { playhead: 120 }
  );
  const picked = (clips) => {
    const out = call("clip_colors", { clips });
    assert.equal(out.ok, true, out.error);
    return out.result.clips.map((c) => [c.clip, c.name, c.track]);
  };
  // In start order, then track: A (0), C (50, V2), B (100).
  const every = [[1, "A.MP4", "V1"], [2, "C.MP4", "V2"], [3, "B.MP4", "V1"]];
  // "all", the default the command sends, is a word, not three clip numbers.
  assert.deepEqual(picked("all"), every);
  assert.deepEqual(picked(undefined), every);
  assert.deepEqual(picked("selected"), [[3, "B.MP4", "V1"]]);
  // Frame 120: B on V1 and C on V2; the higher track is the one seen.
  assert.deepEqual(picked("current"), [[2, "C.MP4", "V2"]]);
  assert.deepEqual(picked([3, 1]), [[3, "B.MP4", "V1"], [1, "A.MP4", "V1"]]);
  assert.match(call("clip_colors", { clips: [4] }).error, /^There is no clip 4 on Day 1: it has 3 video clips with camera media\.$/);
});

test("Premiere: the reference match reads and sets Basic Correction by name, and turns off only the tracks over a clip", () => {
  const motion = { displayName: "Motion", properties: { numItems: 0 } };
  const graded = lumetriColor({ Exposure: 0.4, Temperature: -12, Saturation: 110 });
  const keyed = lumetriColor({}, ["Exposure"]);
  const { call, seq, exported } = premiere([
    [
      { name: "A.MP4", start: 0, end: 100, components: [motion, graded] },
      { name: "B.MP4", start: 100, end: 200, components: [motion] },
      { name: "C.MP4", start: 200, end: 300, components: [motion, keyed] },
      { name: "D.MP4", start: 300, end: 400, components: [lumetriColor(), lumetriColor()] },
    ],
    [{ name: "title.png", start: 0, end: 400 }],
    [],
  ]);
  const ok = (out) => {
    assert.equal(out.ok, true, out.error);
    return out.result;
  };
  const basic = ok(call("lumetri_basic", { clips: "all" }));
  assert.deepEqual([basic.sequence, basic.sequence_id, basic.count], ["Day 1", "seq-1", 5]);
  const by = Object.fromEntries(basic.clips.map((x) => [x.name, x]));
  // The first property of each name is Basic Correction's: Creative's Saturation (100) and HSL's Temperature are not read.
  assert.deepEqual(by["A.MP4"].values, { Exposure: 0.4, Contrast: 0, Highlights: 0, Shadows: 0, Whites: 0, Blacks: 0, Temperature: -12, Tint: 0, Saturation: 110 });
  assert.deepEqual([by["A.MP4"].lumetri, by["A.MP4"].keyframed, by["A.MP4"].missing], [1, [], []]);
  assert.deepEqual([by["B.MP4"].lumetri, by["D.MP4"].lumetri, by["C.MP4"].keyframed], [0, 2, ["Exposure"]]);
  assert.deepEqual([by["A.MP4"].track, by["A.MP4"].start_frame, by["A.MP4"].end_frame], ["V1", 0, 100]);

  // Set by name, every one read back; the repeats further down keep their values.
  const set = ok(call("lumetri_set", { clip: 1, name: "A.MP4", sequence_id: "seq-1", values: { Exposure: 0.9, Saturation: 95, Temperature: 8 } }));
  assert.deepEqual(set.values, { Exposure: 0.9, Contrast: 0, Highlights: 0, Shadows: 0, Whites: 0, Blacks: 0, Temperature: 8, Tint: 0, Saturation: 95 });
  assert.deepEqual(graded.list.slice(-5).map((p) => p.getValue()), [0, 100, 100, 0, 0]);
  // Clip numbers count in start order then track: title.png (V2, frame 0) is clip 2, C.MP4 clip 4, D.MP4 clip 5.
  assert.match(call("lumetri_set", { clip: 4, values: { Exposure: 1 } }).error, /Clip 4's Exposure has keyframes: NOLGIA does not change a keyframed value\./);
  assert.match(call("lumetri_set", { clip: 5, values: { Exposure: 1 } }).error, /^Clip 5 has 2 Lumetri Color effects, not one\.$/);
  assert.match(call("lumetri_set", { clip: 1, name: "Z.MP4", values: {} }).error, /^Clip 1 on Day 1 is now A\.MP4, not Z\.MP4: the sequence changed during the match\.$/);
  assert.match(call("lumetri_set", { clip: 1, sequence_id: "seq-9", values: {} }).error, /not the one the match started on/);

  // Reading clip 1 (V1): V2 is turned off, V3 too; then both back on.
  seq.videoTracks[2].setMute(1); // off already: left alone
  const begin = ok(call("match_begin", { clip: 1, name: "A.MP4", sequence_id: "seq-1", count: 1 }));
  assert.deepEqual([begin.muted, begin.frames], [[1], [49]]);
  assert.deepEqual([0, 1, 2].map((t) => seq.videoTracks[t].isMuted()), [false, true, true]);
  const frame = ok(call("match_frame", { sequence_id: "seq-1", frame: 49, base: "C:/tmp/clip1-1" }));
  assert.equal(frame.path, "C:\\tmp\\clip1-1.png");
  assert.deepEqual(exported, [["00;00;01;20", "C:\\tmp\\clip1-1"]]);
  assert.deepEqual(ok(call("match_done", { sequence_id: "seq-1", muted: begin.muted })), { left_off: [] });
  assert.deepEqual([0, 1, 2].map((t) => seq.videoTracks[t].isMuted()), [false, false, true]);
  // Three frames spread inside the clip; nothing above the top track to turn off.
  const three = ok(call("match_begin", { clip: 2, count: 3 }));
  assert.deepEqual([three.muted, three.frames], [[], [99, 199, 299]]);
});

test("Premiere: nothing that draws or renders starts while Premiere has a window of its own open", () => {
  const { call, exported, ctx } = premiere([[{ name: "a.mp4", start: 0, end: 100 }]]);
  let open = "Initializing GPU";
  ctx.qe.getModalWindowID = () => open;
  const draws = [
    ["preview", { folder: "D:/t" }], ["export", { format: "png", folder: "D:/t", stem: "a" }], ["transcribe_audio", {}], ["camera_frames", {}], ["match_frame", {}], ["pauses_sound", {}],
    ["run", { code: "qe.project.getActiveSequence().exportFramePNG('1', 'a')" }], ["run", { code: "app.project.activeSequence.exportAsMediaDirect('a', 'b', 0)" }],
  ];
  for (const [kind, args] of draws) assert.equal(call(kind, args).window_open, true, kind);
  assert.deepEqual(exported, []);
  // What draws nothing works under it.
  assert.equal(call("run", { code: "1 + 1" }).ok, true);
  open = "";
  assert.equal(call("run", { code: "qe.project.getActiveSequence().exportFramePNG('1', 'a')" }).ok, true);
  assert.equal(exported.length, 1);
});

test("host files are ES3: no reserved words, no modern syntax", () => {
  for (const name of fs.readdirSync(HOST).filter((f) => f.endsWith(".jsx"))) {
    const code = stripStringsAndComments(fs.readFileSync(path.join(HOST, name), "utf8"));
    for (const word of ES3_RESERVED) {
      assert.doesNotMatch(code, new RegExp("\\b" + word + "\\b"), name + " uses the reserved word " + word);
    }
    assert.doesNotMatch(code, /=>|`|\.\.\./, name + " uses syntax newer than ES3");
    assert.doesNotMatch(code, /,\s*[}\]]/, name + " has a trailing comma");
    // After Effects 25.6 evaluates `true ? 4 : x ? y : 1` as 1: a conditional
    // inside a conditional needs parentheses.
    assert.doesNotMatch(code, /\?[^?:;,(){}]*:[^?;,(){}]*\?/, name + " nests a conditional without parentheses");
    assert.doesNotMatch(code, /\?[^?:;,(){}]*\?/, name + " nests a conditional without parentheses");
    new vm.Script(fs.readFileSync(path.join(HOST, name), "utf8"), { filename: name }); // parses at all
  }
});
