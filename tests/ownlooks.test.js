// SPDX-License-Identifier: GPL-3.0-or-later
// The person's own looks (core/ownlooks.js, NOL-2892): each .cube checked
// whole by NOLGIA for DaVinci Resolve's rules and words, Made for read from
// the file, the copy into the folder Lumetri Color reads under the file's own
// name and never over a file NOLGIA did not copy there, the record, and
// Remove, end to end through the controller against the mock API, and the
// panel's Import a look and Remove.
//
// Every LUT here is MADE UP (identity tables and tints) and written by this
// file into its own temporary folders, which it deletes at the end.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const support = require("./support");
const ownlooks = require("../core/ownlooks");
const { validate } = require("../core/commands");
const { appInfo } = require("../core/index");
const { Controller } = require("../core/controller");

const temps = [];
function temp() {
  const dir = support.tempDir("nolgia-ownlooks-");
  temps.push(dir);
  return dir;
}
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

// A made-up 3D LUT: identity times a tint, red fastest.
function cube({ title = null, points = 3, tint = [1, 1, 1], rows = null, head = "" } = {}) {
  let text = (title ? 'TITLE "' + title + '"\n' : "") + head + "LUT_3D_SIZE " + points + "\n";
  const n = rows === null ? points ** 3 : rows;
  for (let i = 0; i < n; i++) {
    const r = (i % points) / (points - 1);
    const g = (Math.floor(i / points) % points) / (points - 1);
    const b = (Math.floor(i / points / points) % points) / (points - 1);
    text += (r * tint[0]).toFixed(6) + " " + (g * tint[1]).toFixed(6) + " " + (b * tint[2]).toFixed(6) + "\n";
  }
  return Buffer.from(text, "utf8");
}

const why = (data) => ownlooks.checkCube(Buffer.isBuffer(data) ? data : Buffer.from(data)).why;

// ------------------------------------------------------------ the check

test("each .cube is read whole: a good 3D LUT passes, and every bad kind is refused with the Resolve plugin's words", () => {
  const good = ownlooks.checkCube(cube({ title: "TEST NOLGIA Warm", points: 3, head: "# made up\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n" }));
  assert.equal(good.why, undefined);
  assert.equal(good.facts.points, 3);
  assert.equal(good.facts.rows, 27);
  assert.equal(good.facts.title, "TEST NOLGIA Warm");
  assert.deepEqual(good.facts.domain, [[0, 0, 0], [1, 1, 1]]);
  // Windows line ends, a blank line and exponents read too.
  assert.equal(why(cube({ points: 2 }).toString().replace(/\n/g, "\r\n") + "\r\n"), undefined);
  assert.equal(why("LUT_3D_SIZE 2\n" + "1e-3 0 0\n".repeat(8)), undefined);

  assert.equal(
    why(cube({ points: 17, rows: 4912 })),
    "it has 4912 rows of numbers where a 17 point 3D LUT has 4913"
  );
  assert.equal(
    why("LUT_1D_SIZE 4\n0 0 0\n0.3 0.3 0.3\n0.6 0.6 0.6\n1 1 1\n"),
    "it is a 1D LUT (LUT_1D_SIZE 4): one curve for each channel. The look list takes 3D LUTs (LUT_3D_SIZE)"
  );
  assert.equal(
    why("LUT_1D_SIZE 2\nLUT_3D_SIZE 2\n" + "0 0 0\n".repeat(10)),
    "it is a 3D LUT with a 1D shaper LUT before it, which NOLGIA does not read yet"
  );
  assert.equal(why('TITLE "x"\n0 0 0\n'), "it has no LUT_3D_SIZE line, so it is not a 3D LUT in the .cube format");
  assert.equal(why("LUT_3D_SIZE 1\n0 0 0\n"), "its LUT_3D_SIZE is 1: NOLGIA reads 2 to 129 points a side");
  assert.equal(why("LUT_3D_SIZE 130\n"), "its LUT_3D_SIZE is 130: NOLGIA reads 2 to 129 points a side");
  assert.equal(why("LUT_3D_SIZE 2\n0 0 0\n0 0\n"), "line 3 has 2 numbers where a LUT row has 3");
  assert.equal(why("LUT_3D_SIZE 2\n0 0 0\n1.0 abc 0\n"), "line 3 is not three numbers");
  assert.equal(why("LUT_3D_SIZE 2\n0 0 0\n1e999 0 0\n"), "line 3 has a number that is not finite");
  assert.equal(why("LUT_3D_SIZE two\n"), "its LUT_3D_SIZE line (line 1) does not hold what a .cube needs there");
  assert.equal(why("LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 x\n"), "its DOMAIN_MIN line (line 2) does not hold what a .cube needs there");
  assert.equal(why("LUT_3D_SIZE 2\nDOMAIN_MIN 1 1 1\nDOMAIN_MAX 1 1 1\n" + "0 0 0\n".repeat(8)), "its DOMAIN_MAX is not above its DOMAIN_MIN");
  assert.equal(why("LUT_3D_SIZE 2\n0 0\0 0\n"), "it is not a text file");
});

test("Made for is read from the header, the title or the file name, the way the Resolve plugin reads it", () => {
  const of = (name, head) => ownlooks.madeForOf(name, head);
  assert.deepEqual(of("TEST.cube", 'TITLE "Sony S-Log3 to Rec709"'), { made_for: "log", input: "slog3", found_by: "its title" });
  assert.deepEqual(of("TEST LogC3 to Rec709.cube", ""), { made_for: "log", input: "logc3", found_by: "its file name" });
  assert.deepEqual(of("TEST.cube", "# Input: Cineon\n"), { made_for: "log", input: "cineon", found_by: "its header" });
  assert.deepEqual(of("TEST Teal Rec709.cube", ""), { made_for: "rec709", input: "rec709", found_by: "its file name" });
  // Only the part before " to " names the input.
  assert.deepEqual(of("TEST Rec709 to S-Log3 look.cube", ""), { made_for: "rec709", input: "rec709", found_by: "its file name" });
  // A log NOLGIA has no name for is still a log here.
  assert.equal(of("TEST L-Log Warm.cube", "").made_for, "log");
  const none = of("TEST Warm.cube", 'TITLE "TEST Warm"');
  assert.equal(none.made_for, "rec709");
  assert.match(none.found_by, /^assumed/);
});

test("the file's own name is kept, unless a LUT folder cannot hold it", () => {
  for (const ok of ["TEST NOLGIA Warm.cube", "Teal & Orange (v2).CUBE", "Look #2.cube", "Café look.cube", "a..b.cube"]) {
    assert.equal(ownlooks.nameProblem(ok), null, ok);
  }
  assert.match(ownlooks.nameProblem("Warm.txt"), /not a \.cube file/);
  assert.match(ownlooks.nameProblem(".cube"), /no name before \.cube/);
  assert.match(ownlooks.nameProblem("Warm: v2.cube"), /has :, which a LUT folder cannot hold/);
  assert.match(ownlooks.nameProblem(".hidden.cube"), /starts with a dot/);
  assert.match(ownlooks.nameProblem("Warm .cube"), /ends in a space or a dot/);
  assert.match(ownlooks.nameProblem("Warm..cube"), /ends in a space or a dot/);
  for (const device of ["CON.cube", "nul.cube", "COM1.v2.cube", "LPT9.cube", "aux .x.cube"]) {
    assert.match(ownlooks.nameProblem(device), /one Windows keeps for a device/, device);
  }
  assert.match(ownlooks.nameProblem("x".repeat(150) + ".cube"), /longer than 150/);
});

test("import_asset's lut_path and remove_lut: what is taken, and what is refused before anything runs", () => {
  const premiere = appInfo("PPRO");
  const v = (args, app = premiere) => validate(app, "import_asset", args);
  assert.deepEqual(v({ lut_path: "/x/TEST.cube" }), { asset_id: null, lut_path: "/x/TEST.cube", made_for: null, apply_to: null, as: null });
  assert.deepEqual(v({ lut_path: ["/x/a.cube", "/x/b.cube"], made_for: "log" }).lut_path, ["/x/a.cube", "/x/b.cube"]);
  assert.equal(v({ remove_lut: " TEST Warm " }).remove_lut, "TEST Warm");
  assert.ok(v({ lut_path: "/x/TEST.cube" }, appInfo("AEFT")));
  assert.throws(() => v({ lut_path: "/x/TEST.cube" }, appInfo("ILST")), /Illustrator has no LUT folder to import a look into/);
  assert.throws(() => v({ lut_path: "/x/TEST.cube", film_look: "all" }), /Pass one of `asset_id`, `color_preset`, `film_look`, `lut_path` or `remove_lut`/);
  assert.throws(() => v({ lut_path: "/x/TEST.cube", asset_id: "a1" }), /Pass one of/);
  assert.throws(() => v({ lut_path: "/x/TEST.cube", remove_lut: "x" }), /not both/);
  assert.throws(() => v({ lut_path: "/x/TEST.cube", made_for: "slog3" }), /`made_for` must be one of: rec709, log/);
  assert.throws(() => v({ lut_path: [] }), /a list of at most 50/);
  assert.throws(() => v({ lut_path: new Array(51).fill("/x/a.cube") }), /a list of at most 50/);
  assert.throws(() => v({ lut_path: [7] }), /Each `lut_path` must be the path/);
  assert.throws(() => v({ remove_lut: "   " }), /`remove_lut` is "all", or the name/);
  assert.throws(() => v({}), /`asset_id` is required, or `color_preset`.*or `lut_path` for a \.cube LUT on this computer/);
});

// ------------------------------------------------------------ end to end

function fakeHost(hostId = "PPRO") {
  const root = temp();
  const host = {
    hostId,
    userData: path.join(root, "userData"),
    documents: path.join(root, "Documents"),
    root,
    calls: [],
    logged: [],
    async call(kind, args) {
      this.calls.push([kind, args]);
      if (kind === "snapshot") return { ok: true, result: { document: { name: "" }, dirty: false, app_version: "25.6x101" } };
      return { ok: false, error: "no handler for " + kind };
    },
    async convertImage() {
      throw new Error("not used");
    },
    openURL() {},
    openPanel() {},
    broadcast() {},
    log(text) {
      this.logged.push(String(text));
    },
  };
  fs.mkdirSync(host.documents, { recursive: true });
  return host;
}

let server;
test.before(async () => {
  server = await support.startMock();
});
test.after(async () => {
  server.stop();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(async () => {
  await support.reset(server);
});

async function connected(host) {
  const ctl = new Controller(host, {
    environ: { NOLGIA_TOKEN: support.TOKEN, NOLGIA_API_URL: server.base, NOLGIA_BRIDGE_AUTOCONNECT: "1", NOLGIA_TRANSCRIPTS: "0", NOLGIA_LUT_DIR: path.join(host.root, "LUTs") },
  });
  ctl.start();
  await support.until(() => ctl.worker && ctl.worker.state === "connected", 10, "connected");
  return ctl;
}

async function finish(ctl) {
  const worker = ctl.worker;
  ctl.disconnect();
  if (worker) await worker.finished.wait(10);
}

async function command(args, app = "premiere") {
  const id = await support.enqueue(server, app, "import_asset", args);
  for (;;) {
    const cmd = await support.waitCommand(server, id, 10);
    if (cmd.status !== "queued" && cmd.status !== "running") return cmd;
  }
}

const folder = (host, name) => path.join(host.root, "LUTs", name);
const listed = (host, name) => (fs.existsSync(folder(host, name)) ? fs.readdirSync(folder(host, name)).sort() : []);
const recordOf = (host) => {
  const file = path.join(host.userData, "NOLGIA", "adobe", "own-looks.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).files : {};
};
// The person's own files, somewhere on their computer.
function mine(host, name, data) {
  const dir = path.join(host.root, "My LUTs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), data);
  return path.join(dir, name);
}

test("a look and a camera log LUT land in Creative and Technical under their own names, recorded by SHA-256; the originals stay", async () => {
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    const warm = mine(host, "TEST NOLGIA Warm.cube", cube({ title: "TEST NOLGIA Warm", tint: [1, 0.9, 0.8] }));
    const log = mine(host, "TEST camera.cube", cube({ title: "TEST Sony S-Log3 to Rec709", points: 5 }));
    const done = await command({ lut_path: [warm, '"' + log + '"'] });
    assert.equal(done.status, "succeeded", done.error);
    const r = done.result;
    assert.deepEqual(r.imported, ["TEST NOLGIA Warm", "TEST camera"]);
    assert.deepEqual(listed(host, "Creative"), ["TEST NOLGIA Warm.cube"]);
    assert.deepEqual(listed(host, "Technical"), ["TEST camera.cube"]);
    assert.equal(r.written[0].menu, "Lumetri Color > Creative > Look");
    assert.match(r.written[0].made_for_found_by, /^assumed/);
    assert.equal(r.written[1].menu, "Lumetri Color > Basic Correction > Input LUT");
    assert.equal(r.written[1].made_for, "log");
    assert.equal(r.written[1].input, "slog3");
    assert.equal(r.written[1].made_for_found_by, "its title");
    assert.equal(r.written[1].points, 5);
    assert.equal(r.relaunch_needed, true);
    assert.match(r.note, /save, quit and reopen it, then pick TEST NOLGIA Warm in Lumetri Color > Creative > Look, TEST camera in Lumetri Color > Basic Correction > Input LUT/);
    assert.deepEqual(r.refused, []);
    // Byte for byte, recorded by the SHA-256 of what was written; the person's files are where they were.
    assert.deepEqual(fs.readFileSync(path.join(folder(host, "Creative"), "TEST NOLGIA Warm.cube")), fs.readFileSync(warm));
    const rec = recordOf(host);
    assert.equal(rec[path.join(folder(host, "Creative"), "TEST NOLGIA Warm.cube")].cube_sha256, sha(fs.readFileSync(warm)));
    assert.equal(rec[path.join(folder(host, "Technical"), "TEST camera.cube")].made_for, "log");
    assert.ok(fs.existsSync(warm) && fs.existsSync(log));
    // An install changes no project: nothing is saved after it.
    assert.ok(!host.calls.some(([kind]) => kind === "save"));
    // The Activity list names the file.
    const item = ctl.activity.list().find((i) => i.kind === "import_asset");
    assert.equal(item.what, "TEST NOLGIA Warm.cube and 1 more");
  } finally {
    await finish(ctl);
  }
});

test("never over a file NOLGIA did not copy there; NOLGIA's own copy is replaced, the same bytes are already there, and Made for moves it", async () => {
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    // The person's own LUT already in the folder, and one of NOLGIA's shared film looks.
    fs.mkdirSync(folder(host, "Creative"), { recursive: true });
    fs.writeFileSync(path.join(folder(host, "Creative"), "TEST Mine.cube"), "TITLE \"not NOLGIA's\"\n");
    const theirs = mine(host, "TEST Mine.cube", cube({ title: "TEST Mine" }));
    const refused = await command({ lut_path: theirs });
    assert.equal(refused.status, "failed");
    assert.match(refused.error, /^Nothing was imported\. TEST Mine\.cube: a file named TEST Mine\.cube is already in Creative, and NOLGIA did not copy it there, so it was left as it is\. Rename your file, then import it again\.$/);
    assert.equal(fs.readFileSync(path.join(folder(host, "Creative"), "TEST Mine.cube"), "utf8"), "TITLE \"not NOLGIA's\"\n");
    assert.deepEqual(recordOf(host), {});

    // NOLGIA's own copy: a changed original replaces it.
    const look = mine(host, "TEST Look.cube", cube({ title: "TEST Look" }));
    assert.equal((await command({ lut_path: look })).status, "succeeded");
    fs.writeFileSync(look, cube({ title: "TEST Look", tint: [0.9, 1, 1] }));
    const again = await command({ lut_path: look });
    assert.equal(again.status, "succeeded", again.error);
    assert.equal(again.result.written[0].status, "replaced");
    assert.deepEqual(fs.readFileSync(path.join(folder(host, "Creative"), "TEST Look.cube")), fs.readFileSync(look));
    // The same bytes: already there, nothing written.
    const same = await command({ lut_path: look });
    assert.equal(same.status, "succeeded", same.error);
    assert.deepEqual(same.result.written, []);
    assert.deepEqual(same.result.already_there.map((p) => p.lut), ["TEST Look"]);
    assert.equal(same.result.relaunch_needed, false);
    assert.match(same.result.note, /^Pick TEST Look in Lumetri Color > Creative > Look\./);

    // Made for, given: the same file as an Input LUT moves NOLGIA's copy.
    const moved = await command({ lut_path: look, made_for: "log" });
    assert.equal(moved.status, "succeeded", moved.error);
    assert.equal(moved.result.written[0].made_for_found_by, "your choice");
    assert.equal(moved.result.written[0].moved_from, "Look");
    assert.deepEqual(listed(host, "Creative"), ["TEST Mine.cube"]);
    assert.deepEqual(listed(host, "Technical"), ["TEST Look.cube"]);
    assert.deepEqual(Object.keys(recordOf(host)), [path.join(folder(host, "Technical"), "TEST Look.cube")]);

    // One bad file among good ones: the good one lands, the bad one says why by name.
    const short = mine(host, "TEST NOLGIA cut short.cube", cube({ points: 17, rows: 4912 }));
    const oneD = mine(host, "TEST 1D.cube", "LUT_1D_SIZE 2\n0 0 0\n1 1 1\n");
    const good = mine(host, "TEST Good.cube", cube({ title: "TEST Good" }));
    const mixed = await command({ lut_path: [short, good, oneD, path.join(host.root, "nowhere.cube"), path.join(host.root, "notes.txt"), "relative.cube"] });
    assert.equal(mixed.status, "succeeded", mixed.error);
    assert.deepEqual(mixed.result.imported, ["TEST Good"]);
    assert.deepEqual(mixed.result.refused.map((x) => x.reason), [
      "TEST NOLGIA cut short.cube: it has 4912 rows of numbers where a 17 point 3D LUT has 4913.",
      "TEST 1D.cube: it is a 1D LUT (LUT_1D_SIZE 2): one curve for each channel. The look list takes 3D LUTs (LUT_3D_SIZE).",
      "nowhere.cube: there is no such file on this computer.",
      "notes.txt: it is not a .cube file.",
      "relative.cube: give the file's whole path, from the drive or the top folder.",
    ]);
    assert.match(mixed.result.refused_note, /^5 files were not imported/);
    assert.ok(!listed(host, "Creative").includes("TEST NOLGIA cut short.cube"));
  } finally {
    await finish(ctl);
  }
});

test("remove takes out only NOLGIA's copy: never the person's original, a copy changed since, or a path the record merely names", async () => {
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    const a = mine(host, "TEST A.cube", cube({ title: "TEST A" }));
    const b = mine(host, "TEST B.cube", cube({ title: "TEST B", tint: [1, 1, 0.9] }));
    const c = mine(host, "TEST C LogC3.cube", cube({ title: "TEST C" }));
    assert.equal((await command({ lut_path: [a, b, c] })).status, "succeeded");
    // B changed by hand after NOLGIA copied it.
    fs.appendFileSync(path.join(folder(host, "Creative"), "TEST B.cube"), "# changed by hand\n");

    const one = await command({ remove_lut: "test a" });
    assert.equal(one.status, "succeeded", one.error);
    assert.deepEqual(one.result.removed.map((x) => x.lut), ["TEST A"]);
    assert.match(one.result.note, /Only NOLGIA's copies were removed; your own files stay where they are/);
    assert.ok(fs.existsSync(a), "the person's own file stays");

    const unknown = await command({ remove_lut: "TEST Z" });
    assert.equal(unknown.status, "failed");
    assert.equal(unknown.error, "NOLGIA has not imported a look called TEST Z. The looks NOLGIA imported: TEST B, TEST C LogC3.");

    // A record entry outside the LUT folders, its hash beside it: left, never read, taken out of the record.
    const record = path.join(host.userData, "NOLGIA", "adobe", "own-looks.json");
    const kept = JSON.parse(fs.readFileSync(record, "utf8"));
    const elsewhere = mine(host, "TEST Keep.cube", "TITLE \"TEST Keep\"\n");
    kept.files[elsewhere] = { file: "TEST Keep.cube", made_for: "rec709", cube_sha256: sha(fs.readFileSync(elsewhere)) };
    fs.writeFileSync(record, JSON.stringify(kept));

    const all = await command({ remove_lut: "all" });
    assert.equal(all.status, "succeeded", all.error);
    assert.deepEqual(all.result.removed.map((x) => x.lut), ["TEST C LogC3"]);
    assert.deepEqual(all.result.left.map((x) => x.reason).sort(), [
      "TEST B.cube changed since NOLGIA copied it, so it was left as it is.",
      "TEST Keep.cube is not in Lumetri's LUT folders, so it was left as it is.",
    ]);
    assert.ok(fs.existsSync(elsewhere) && fs.existsSync(path.join(folder(host, "Creative"), "TEST B.cube")));
    assert.deepEqual(listed(host, "Technical"), []);
    assert.deepEqual(recordOf(host), {});
    const twice = await command({ remove_lut: "all" });
    assert.equal(twice.status, "succeeded", twice.error);
    assert.equal(twice.result.note, "There is no look NOLGIA imported in the LUT folders to remove.");
  } finally {
    await finish(ctl);
  }
});

test("the panel: Import a look lists each look with where it shows in Lumetri, says why a file was refused, and Remove takes NOLGIA's copy out", async () => {
  const host = fakeHost("AEFT");
  const ctl = await connected(host);
  try {
    assert.deepEqual(ctl.state().own_looks, { looks: [], message: null });
    const warm = mine(host, "TEST Warm.cube", cube({ title: "TEST Warm Rec709" }));
    const log = mine(host, "TEST VLog.cube", cube({ title: "TEST" }));
    const bad = mine(host, "TEST Bad.cube", "LUT_3D_SIZE 2\n0 0 0\n");
    ctl.action({ action: "import_looks", paths: [warm, log, bad] });
    let o = ctl.state().own_looks;
    assert.deepEqual(o.looks.map((l) => [l.lut, l.menu]), [["TEST VLog", "Input LUT"], ["TEST Warm", "Look"]]);
    assert.equal(o.message.problem, false);
    assert.equal(
      o.message.text,
      "Imported. Save, quit and reopen After Effects to see it in Lumetri Color. " +
        "TEST Warm: Look, since its title says Rec.709. TEST VLog: Input LUT, since its file name says it takes a camera log."
    );
    assert.deepEqual(o.message.refused, ["TEST Bad.cube: it has 1 rows of numbers where a 2 point 3D LUT has 8."]);

    ctl.action({ action: "import_looks", paths: [] });
    assert.deepEqual(ctl.state().own_looks.message, { text: "Nothing was imported: no file was picked.", problem: false });
    ctl.action({ action: "import_looks", paths: [], no_dialog: true });
    assert.match(ctl.state().own_looks.message.text, /did not open a file dialog here\. Ask NOLGIA Agent to import the look by its path\./);
    ctl.action({ action: "import_looks", paths: [], dialog_error: 3 });
    assert.match(ctl.state().own_looks.message.text, /^The file dialog did not open \(error 3\)/);

    ctl.action({ action: "remove_look", lut: "TEST Warm" });
    o = ctl.state().own_looks;
    assert.deepEqual(o.looks.map((l) => l.lut), ["TEST VLog"]);
    assert.equal(o.message.text, "Removed NOLGIA's copy of TEST Warm. It leaves Lumetri Color when After Effects reopens. Your own file stays where it is.");
    assert.ok(fs.existsSync(warm));
    // Illustrator has no Lumetri: no Your looks there.
    const ilst = new Controller(fakeHost("ILST"), { environ: { NOLGIA_TRANSCRIPTS: "0" } });
    assert.equal(ilst.state().own_looks, null);
  } finally {
    await finish(ctl);
  }
});
