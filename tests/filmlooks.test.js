// SPDX-License-Identifier: GPL-3.0-or-later
// The shared NOLGIA film looks (core/filmlooks.js): the list's plans, the
// packed file, the fetch and its refusals, and the install into the folders
// Lumetri Color reads, end to end through the controller against the mock
// API and an HTTPS stand-in for NOLGIA's storage.
//
// Every table here is MADE UP (an identity table and tints), packed by this
// file into its own temporary folders, which it deletes at the end. No file
// of NOLGIA's own set is in this repository or fetched by these tests.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");
const zlib = require("zlib");

const support = require("./support");
const filmlooks = require("../core/filmlooks");
const { Controller } = require("../core/controller");
const { ApiClient } = require("../core/api");

const POINTS = 3;
const SECRET = "sig=" + crypto.randomBytes(12).toString("hex");
const temps = [];
function temp() {
  const dir = support.tempDir("nolgia-filmlooks-");
  temps.push(dir);
  return dir;
}

function hasOpenssl() {
  try {
    childProcess.execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}
const NEEDS_TLS = hasOpenssl() ? false : "the HTTPS stand-in for NOLGIA's storage needs openssl to make a test certificate";

// ------------------------------------------------------------ made-up tables

// The .cube text exactly as the Final Cut app and nolgia-api write it.
function cell(v) {
  const m = Math.floor((v * 2000000 + 65535) / 131070);
  return Math.floor(m / 1000000) + "." + String(m % 1000000).padStart(6, "0");
}

function cube(name, points, values) {
  let text = 'TITLE "' + name + '"\n# NOLGIA.\nLUT_3D_SIZE ' + points + "\nDOMAIN_MIN 0.0 0.0 0.0\nDOMAIN_MAX 1.0 1.0 1.0\n";
  for (let i = 0; i < values.length; i += 3) text += cell(values[i]) + " " + cell(values[i + 1]) + " " + cell(values[i + 2]) + "\n";
  return Buffer.from(text, "utf8");
}

// A made-up table: identity times a tint, red fastest.
function table(points, tint = [1, 1, 1]) {
  const values = [];
  for (let b = 0; b < points; b++) {
    for (let g = 0; g < points; g++) {
      for (let r = 0; r < points; r++) {
        [r, g, b].forEach((v, i) => values.push(Math.min(65535, Math.round((v / (points - 1)) * tint[i] * 65535))));
      }
    }
  }
  return values;
}

// The packed file: "NLUT", 1, points, 0, 0, the text's SHA-256, then each
// value as its difference from the same channel one red step before, raw
// DEFLATE.
function pack(name, points, values, { headerSha = null } = {}) {
  const delta = Buffer.alloc(values.length * 2);
  const row = points * 3;
  for (let i = 0; i < values.length; i++) {
    const d = i % row < 3 ? values[i] : (values[i] - values[i - 3]) & 0xffff;
    delta.writeUInt16LE(d, i * 2);
  }
  const head = Buffer.alloc(40);
  head.write("NLUT", 0, "ascii");
  head[4] = 1;
  head[5] = points;
  (headerSha || crypto.createHash("sha256").update(cube(name, points, values)).digest()).copy(head, 8);
  return Buffer.concat([head, zlib.deflateRawSync(delta)]);
}

const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

// A made-up list in the shape of GET /film-looks: three cameras, the look
// `none`, two film stocks and two grades, and every plan. stockStrength: does
// a stock on Rec.709 take a strength (the list since 2026-12-04: yes; before:
// no). sizeOf: each file's points a side by its kind (set 1: all the same);
// listPoints: whether the list also carries a list-wide `points` (set 1 does,
// the next set does not).
function buildSet({ stockStrength = true, strengthMin = 10, strengthMax = 100, sizeOf = () => POINTS, listPoints = true } = {}) {
  const cameras = [
    { id: "rec709", name: "Rec.709 (not log)", input: "Rec.709" },
    { id: "slog3", name: "Sony S-Log3", input: "Sony S-Log3" },
    { id: "logc3", name: "ARRI LogC3", input: "ARRI LogC3" },
  ];
  const looks = [
    { id: "none", name: "None", kind: "none", detail: "Conversion only" },
    { id: "kodak-vision3-250d", name: "Kodak Vision3 250D", kind: "stock", detail: "Daylight negative" },
    { id: "kodak-vision3-500t", name: "Kodak Vision3 500T", kind: "stock", detail: "Tungsten negative, night" },
    { id: "classic", name: "Classic", kind: "grade", detail: "Soft film contrast" },
    { id: "warm", name: "Warm", kind: "grade", detail: "Golden, warm skin" },
  ];
  const files = [];
  const packed = new Map();
  const tables = new Map();
  const add = (file, kind, camera, look) => {
    const n = files.length;
    const points = sizeOf(kind);
    const values = table(points, [1 - 0.02 * n, 1 - 0.01 * (n % 3), 0.9 + 0.01 * n]);
    const name = file.slice(0, -".cube".length);
    const data = pack(name, points, values);
    const entry = {
      file,
      kind,
      input: camera.input,
      camera: camera.id,
      points,
      cube_sha256: sha(cube(name, points, values)),
      nlut_sha256: sha(data),
      nlut_bytes: data.length,
    };
    if (look) entry.look = look.id;
    files.push(entry);
    packed.set(entry.nlut_sha256, data);
    tables.set(file, cube(name, points, values));
    return entry;
  };
  const conversion = {};
  for (const c of cameras.slice(1)) conversion[c.id] = add("NOLGIA " + c.input + " to Rec.709.cube", "conversion", c, null);
  const stockFile = {};
  for (const look of looks.filter((l) => l.kind === "stock")) {
    for (const c of cameras) stockFile[look.id + "/" + c.id] = add("NOLGIA " + look.name + " " + c.input + ".cube", "stock", c, look);
  }
  const gradeFile = {};
  for (const look of looks.filter((l) => l.kind === "grade")) gradeFile[look.id] = add("NOLGIA Grade " + look.name + ".cube", "grade", cameras[0], look);
  const plans = [];
  for (const c of cameras) {
    for (const look of looks) {
      let list = [];
      let takes = false;
      if (look.kind === "none") list = c.id === "rec709" ? [] : [conversion[c.id]];
      if (look.kind === "stock") {
        list = [stockFile[look.id + "/" + c.id]];
        takes = c.id === "rec709" && stockStrength;
      }
      if (look.kind === "grade") {
        list = (c.id === "rec709" ? [] : [conversion[c.id]]).concat([gradeFile[look.id]]);
        takes = true;
      }
      const plan = { camera: c.id, look: look.id, files: list.map((f) => f.nlut_sha256), has_strength: takes };
      if (takes) plan.strength_file = list[list.length - 1].nlut_sha256;
      plans.push(plan);
    }
  }
  const list = { set_version: 1, pack_format: 1, points: POINTS, strength_min: strengthMin, strength_max: strengthMax, cameras, looks, files, plans };
  if (!listPoints) delete list.points;
  const byName = (file) => files.find((f) => f.file === file);
  return { list, packed, tables, byName };
}

// ------------------------------------------------------------ the HTTPS stand-in

function makeCerts(dir) {
  const run = (...args) => childProcess.execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.pem",
    "-days", "2", "-subj", "/CN=NOLGIA test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  run("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=127.0.0.1");
  fs.writeFileSync(path.join(dir, "leaf.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
  const read = (f) => fs.readFileSync(path.join(dir, f));
  return { ca: read("ca.pem"), key: read("leaf.key"), cert: read("leaf.pem") };
}

// NOLGIA's storage as the plugin meets it: /files/<sha>?sig=... serves a
// packed file; /redirect/<sha>?to=<url> sends the download on; /stall/<sha>
// answers and then sends nothing; /drip/<sha> sends a byte every 100 ms.
function startStorage(certs) {
  const storage = { hits: [], bearer: 0, files: new Map() };
  const sockets = new Set();
  const server = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    const url = new URL(req.url, "https://127.0.0.1");
    storage.hits.push(url.pathname);
    if (req.headers.authorization) storage.bearer += 1;
    const [, route, id] = url.pathname.split("/");
    const data = storage.files.get(id);
    if (route === "redirect") {
      res.writeHead(302, { Location: url.searchParams.get("to") });
      res.end();
      return;
    }
    if (!data) {
      res.writeHead(404);
      res.end("no such file");
      return;
    }
    if (route === "files") {
      if (url.search !== "?" + SECRET) {
        res.writeHead(403);
        res.end("bad signature");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      res.end(data);
    } else if (route === "stall") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      res.write(data.slice(0, 10));
    } else if (route === "drip") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      let at = 0;
      const timer = setInterval(() => {
        if (res.destroyed || at >= data.length) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(data.slice(at, at + 1));
        at += 1;
      }, 100);
      res.on("close", () => clearInterval(timer));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      storage.port = server.address().port;
      storage.url = (route, id, host = "127.0.0.1") => "https://" + host + ":" + storage.port + "/" + route + "/" + id;
      storage.link = (id) => storage.url("files", id) + "?" + SECRET;
      storage.stop = () =>
        new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        });
      resolve(storage);
    });
  });
}

// ------------------------------------------------------------ the controller

function fakeHost(hostId = "AEFT") {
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
let storage = null;
let certs = null;

test.before(async () => {
  server = await support.startMock();
  if (!NEEDS_TLS) {
    certs = makeCerts(temp());
    storage = await startStorage(certs);
    filmlooks.net.tls = { ca: certs.ca };
  }
});
test.after(async () => {
  server.stop();
  if (storage) await storage.stop();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(async () => {
  await support.reset(server);
  filmlooks.net.timeout = 10;
  filmlooks.net.fileSeconds = 30;
  if (storage) {
    storage.hits.length = 0;
    storage.files.clear();
  }
});

// Serve a made-up set: the list through the mock API, each packed file from
// the HTTPS stand-in. `links` overrides a file's link answer by its name.
async function serve(set, links = {}) {
  const answers = {};
  for (const f of set.list.files) {
    storage.files.set(f.nlut_sha256, set.packed.get(f.nlut_sha256));
    answers[f.nlut_sha256] = links[f.file] !== undefined ? links[f.file] : { url: storage.link(f.nlut_sha256) };
  }
  for (const name of Object.keys(links)) if (links[name] === null) delete answers[set.byName(name).nlut_sha256];
  const res = await support.call(server, "POST", "/mock/film-looks", { list: set.list, links: answers }, { token: null });
  assert.equal(res.status, 204);
}

async function connected(host, env = {}) {
  const ctl = new Controller(host, {
    environ: Object.assign(
      { NOLGIA_TOKEN: support.TOKEN, NOLGIA_API_URL: server.base, NOLGIA_BRIDGE_AUTOCONNECT: "1", NOLGIA_TRANSCRIPTS: "0", NOLGIA_LUT_DIR: path.join(host.root, "LUTs") },
      env
    ),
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

async function command(args, app = "after_effects") {
  const id = await support.enqueue(server, app, "import_asset", args);
  for (;;) {
    const cmd = await support.waitCommand(server, id, 10);
    if (cmd.status !== "queued" && cmd.status !== "running") return cmd;
  }
}

const luts = (host, folder) => {
  const dir = path.join(host.root, "LUTs", folder);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const lutsOf = (list) => list.map((x) => x.lut).sort();
const fileRequests = async () => (await support.state(server)).requests.filter((r) => r.path.startsWith("/v1/film-looks/files/")).length;

// No link, no signature and no storage address in anything the plugin says,
// keeps or logs.
function assertNoLink(host, ...texts) {
  const record = path.join(host.userData, "NOLGIA", "adobe", "film-looks.json");
  const all = texts.map((t) => JSON.stringify(t)).concat(host.logged);
  if (fs.existsSync(record)) all.push(fs.readFileSync(record, "utf8"));
  for (const text of all) {
    assert.ok(!text.includes(SECRET.slice(4)), "a link's signature leaked: " + text.slice(0, 300));
    assert.ok(!text.includes("/files/") && !text.includes("/stall/") && !text.includes("/drip/"), "a link leaked: " + text.slice(0, 300));
    if (storage) assert.ok(!text.includes(":" + storage.port), "the storage address leaked: " + text.slice(0, 300));
  }
}

// ------------------------------------------------------------ the packed file

test("a packed made-up table unpacks to the .cube text the Final Cut app writes, and a bad one is refused", () => {
  const identity = table(2);
  const text = filmlooks.unpack(pack("NOLGIA Test", 2, identity), "NOLGIA Test", 2).toString("utf8");
  assert.equal(
    text,
    'TITLE "NOLGIA Test"\n# NOLGIA.\nLUT_3D_SIZE 2\nDOMAIN_MIN 0.0 0.0 0.0\nDOMAIN_MAX 1.0 1.0 1.0\n' +
      "0.000000 0.000000 0.000000\n1.000000 0.000000 0.000000\n0.000000 1.000000 0.000000\n1.000000 1.000000 0.000000\n" +
      "0.000000 0.000000 1.000000\n1.000000 0.000000 1.000000\n0.000000 1.000000 1.000000\n1.000000 1.000000 1.000000\n"
  );
  assert.equal(cell(32768), "0.500008");
  const tinted = table(5, [0.93, 1, 1.07]);
  assert.deepEqual(filmlooks.unpack(pack("NOLGIA Tint", 5, tinted), "NOLGIA Tint", 5), cube("NOLGIA Tint", 5, tinted));

  const good = pack("NOLGIA Tint", 5, tinted);
  const notPacked = Buffer.concat([Buffer.from("LUT3"), good.slice(4)]);
  assert.throws(() => filmlooks.unpack(notPacked, "NOLGIA Tint", 5), /not a packed NOLGIA LUT/);
  assert.throws(() => filmlooks.unpack(good, "NOLGIA Tint", 3), /5 points per side, the list says 3/);
  const newer = Buffer.from(good);
  newer[4] = 2;
  assert.throws(() => filmlooks.unpack(newer, "NOLGIA Tint", 5), /format this plugin does not read.*update NOLGIA for Adobe/);
  assert.throws(() => filmlooks.unpack(good.slice(0, good.length - 7), "NOLGIA Tint", 5), /do not unpack/);
  const lying = pack("NOLGIA Tint", 5, tinted, { headerSha: crypto.createHash("sha256").update("another table").digest() });
  assert.throws(() => filmlooks.unpack(lying, "NOLGIA Tint", 5), /does not unpack to the LUT it was made from/);
  // The title is the LUT's name, so the hash checks the name too.
  assert.throws(() => filmlooks.unpack(good, "NOLGIA Other", 5), /does not unpack to the LUT it was made from/);
});

// ------------------------------------------------------------ the list's plans

test("what lands where, from the list's plans: the five cases (point 2)", () => {
  const set = new filmlooks.FilmSet(buildSet().list);
  const where = (camera, look) => {
    const layout = set.layout(set.camera(camera), set.look(look));
    return layout.files.map((f) => f.folder + "/" + f.file);
  };
  // A film stock on Rec.709: the stock's Rec.709 file, under Look.
  assert.deepEqual(where("rec709", "kodak-vision3-250d"), ["Creative/NOLGIA Kodak Vision3 250D Rec.709.cube"]);
  // A film stock on a log camera: that camera's stock file alone, under Look; no Input LUT.
  assert.deepEqual(where("slog3", "Kodak Vision3 250D"), ["Creative/NOLGIA Kodak Vision3 250D Sony S-Log3.cube"]);
  // A grade on Rec.709: the grade alone, under Look.
  assert.deepEqual(where("Rec.709", "warm"), ["Creative/NOLGIA Grade Warm.cube"]);
  // A grade on a log camera: the camera's conversion under Input LUT, then the grade under Look.
  assert.deepEqual(where("Sony S-Log3", "Warm"), ["Technical/NOLGIA Sony S-Log3 to Rec.709.cube", "Creative/NOLGIA Grade Warm.cube"]);
  // The look `none` on a log camera: the conversion alone, under Input LUT.
  assert.deepEqual(where("logc3", "none"), ["Technical/NOLGIA ARRI LogC3 to Rec.709.cube"]);
  // Rec.709 with no look: nothing to install.
  assert.deepEqual(where("rec709", "none"), []);

  const menus = set.layout(set.camera("slog3"), set.look("warm")).files.map((f) => f.menu);
  assert.deepEqual(menus, ["Lumetri Color > Basic Correction > Input LUT", "Lumetri Color > Creative > Look"]);
  assert.equal(set.camera("S-Log3").id, "slog3");
  assert.equal(set.camera("nowhere"), null);
  assert.equal(set.look("Grade nowhere"), null);
});

test("strength comes from the list's plans, never from a rule written here: two stand-in lists (point 3)", () => {
  const now = new filmlooks.FilmSet(buildSet().list); // since 2026-12-04: a stock on Rec.709 takes one
  const before = new filmlooks.FilmSet(buildSet({ stockStrength: false, strengthMin: 20, strengthMax: 90 }).list);
  const strength = (set, camera, look) => set.layout(set.camera(camera), set.look(look)).strength;
  const how = (set, camera, look) => set.layout(set.camera(camera), set.look(look)).how;

  assert.deepEqual(strength(now, "rec709", "kodak-vision3-500t"), { min: 10, max: 100 });
  assert.match(how(now, "rec709", "kodak-vision3-500t"), /Creative > Intensity is its strength, 10 to 100 \(100 is the look whole\)/);
  assert.equal(strength(before, "rec709", "kodak-vision3-500t"), null);
  assert.match(how(before, "rec709", "kodak-vision3-500t"), /meant whole: leave Creative > Intensity at 100/);

  for (const set of [now, before]) {
    // A stock from a camera's log is always whole in both lists.
    assert.equal(strength(set, "slog3", "kodak-vision3-500t"), null);
    assert.match(how(set, "slog3", "kodak-vision3-500t"), /meant whole/);
  }
  // A grade takes one on every camera; the range is the list's.
  assert.deepEqual(strength(now, "slog3", "classic"), { min: 10, max: 100 });
  assert.deepEqual(strength(before, "logc3", "classic"), { min: 20, max: 90 });
  assert.match(how(before, "logc3", "classic"), /Intensity is its strength, 20 to 90 \(90 is the look whole\).*Input LUT stays whole/);
  // No look: no Look, so no Intensity to set.
  assert.equal(strength(now, "slog3", "none"), null);
  assert.doesNotMatch(how(now, "slog3", "none"), /Intensity/);
});

test("a list this plugin cannot lay in Lumetri is refused with words, never guessed", () => {
  const made = buildSet();
  const twoLooks = JSON.parse(JSON.stringify(made.list));
  const plan = twoLooks.plans.find((p) => p.camera === "rec709" && p.look === "warm");
  plan.files = [made.byName("NOLGIA Grade Classic.cube").nlut_sha256, made.byName("NOLGIA Grade Warm.cube").nlut_sha256];
  plan.strength_file = plan.files[1];
  const set = new filmlooks.FilmSet(twoLooks);
  assert.throws(() => set.layout(set.camera("rec709"), set.look("warm")), /grade, then grade.*update NOLGIA for Adobe/);

  const mixesConversion = JSON.parse(JSON.stringify(made.list));
  const p2 = mixesConversion.plans.find((p) => p.camera === "slog3" && p.look === "warm");
  p2.strength_file = p2.files[0];
  const set2 = new filmlooks.FilmSet(mixesConversion);
  assert.throws(() => set2.layout(set2.camera("slog3"), set2.look("warm")), /update NOLGIA for Adobe/);

  const unsafe = JSON.parse(JSON.stringify(made.list));
  unsafe.files[0].file = "..\\..\\evil.cube";
  assert.throws(() => new filmlooks.FilmSet(unsafe), /could not be read.*update NOLGIA for Adobe/i);
  const newer = Object.assign({}, made.list, { pack_format: 2 });
  assert.throws(() => new filmlooks.FilmSet(newer), /newer format.*update NOLGIA for Adobe/);
});

// ------------------------------------------------------------ end to end

test("every look for a log camera lands where Lumetri reads it, and a second install fetches nothing (points 1, 4, 5, 6)", { skip: NEEDS_TLS }, async () => {
  const set = buildSet();
  await serve(set);
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    const all = await command({ film_look: "all", camera: "slog3" });
    assert.equal(all.status, "succeeded", all.error);
    const r = all.result;
    assert.equal(r.kind, "lut");
    assert.equal(r.film_look, "all");
    assert.equal(r.camera, "Sony S-Log3");
    assert.equal(r.relaunch_needed, true);
    assert.deepEqual(r.failed, []);
    assert.deepEqual(r.already_there, []);
    assert.deepEqual(luts(host, "Technical"), ["NOLGIA Sony S-Log3 to Rec.709.cube"]);
    assert.deepEqual(luts(host, "Creative"), [
      "NOLGIA Grade Classic.cube",
      "NOLGIA Grade Warm.cube",
      "NOLGIA Kodak Vision3 250D Sony S-Log3.cube",
      "NOLGIA Kodak Vision3 500T Sony S-Log3.cube",
    ]);
    assert.deepEqual(lutsOf(r.written), [
      "NOLGIA Grade Classic",
      "NOLGIA Grade Warm",
      "NOLGIA Kodak Vision3 250D Sony S-Log3",
      "NOLGIA Kodak Vision3 500T Sony S-Log3",
      "NOLGIA Sony S-Log3 to Rec.709",
    ]);
    assert.deepEqual(r.imported.slice().sort(), lutsOf(r.written));
    const conversion = r.written.find((w) => w.lut === "NOLGIA Sony S-Log3 to Rec.709");
    assert.equal(conversion.menu, "Lumetri Color > Basic Correction > Input LUT");
    assert.equal(conversion.path, path.join(host.root, "LUTs", "Technical", "NOLGIA Sony S-Log3 to Rec.709.cube"));
    assert.equal(r.written.find((w) => w.lut === "NOLGIA Grade Warm").menu, "Lumetri Color > Creative > Look");
    // Byte for byte the made-up table's .cube text, and nothing half-written beside it.
    for (const w of r.written) assert.deepEqual(fs.readFileSync(w.path), set.tables.get(w.lut + ".cube"));
    assert.ok(!luts(host, "Creative").concat(luts(host, "Technical")).some((f) => f.includes(".part")));
    // Every look, with where it sits and its strength.
    assert.deepEqual(r.looks.map((l) => l.id), ["none", "kodak-vision3-250d", "kodak-vision3-500t", "classic", "warm"]);
    const warm = r.looks.find((l) => l.id === "warm");
    assert.equal(warm.input_lut, "NOLGIA Sony S-Log3 to Rec.709");
    assert.equal(warm.look_lut, "NOLGIA Grade Warm");
    assert.deepEqual(warm.strength, { min: 10, max: 100 });
    assert.equal(r.looks.find((l) => l.id === "kodak-vision3-250d").strength, null);
    assert.match(r.note, /reads its LUT folders when it starts: save, quit and reopen it/);
    assert.match(r.note, /not put on any clip/);
    // Installing a LUT is a file in a folder: nothing was asked of the app.
    assert.deepEqual(host.calls.filter(([k]) => k !== "snapshot"), []);
    // Signed storage links only, never with the sign in.
    assert.equal(storage.bearer, 0);
    const fetched = await fileRequests();
    assert.equal(fetched, 5);

    // Again: everything is already there with the list's hash, so nothing is fetched.
    const hits = storage.hits.length;
    const again = await command({ film_look: "all", camera: "Sony S-Log3" });
    assert.equal(again.status, "succeeded", again.error);
    assert.deepEqual(again.result.written, []);
    assert.deepEqual(lutsOf(again.result.already_there), lutsOf(r.written));
    assert.equal(await fileRequests(), fetched, "no link asked for");
    assert.equal(storage.hits.length, hits, "nothing downloaded");

    // One look, on Rec.709: one file, the stock's Rec.709 version, with its strength.
    const one = await command({ film_look: "Kodak Vision3 250D", apply_to: "selected" });
    assert.equal(one.status, "succeeded", one.error);
    // Not applied: the apps' scripting cannot set a LUT on clips, and it says so.
    assert.deepEqual(one.result.applied_to, []);
    assert.match(one.result.apply_note, /installed but not applied/);
    assert.equal(one.result.camera, "Rec.709 (not log)");
    assert.deepEqual(lutsOf(one.result.written), ["NOLGIA Kodak Vision3 250D Rec.709"]);
    assert.deepEqual(one.result.looks.map((l) => [l.id, l.input_lut, l.look_lut]), [["kodak-vision3-250d", null, "NOLGIA Kodak Vision3 250D Rec.709"]]);
    assert.match(one.result.looks[0].how, /Intensity is its strength, 10 to 100/);

    const unknown = await command({ film_look: "Bleach Bypass" });
    assert.equal(unknown.status, "failed");
    assert.match(unknown.error, /no look called Bleach Bypass.*Kodak Vision3 250D, Kodak Vision3 500T, Classic, Warm/);
    const nowhere = await command({ film_look: "all", camera: "Super 8" });
    assert.equal(nowhere.status, "failed");
    assert.match(nowhere.error, /no camera called Super 8.*Rec.709 \(not log\), Sony S-Log3, ARRI LogC3/);
    assertNoLink(host, all, again, one, unknown, nowhere);
  } finally {
    await finish(ctl);
  }
});

test("each refusal of the fetch ends in one sentence with nothing half-written; the other files still land (point 4)", { skip: NEEDS_TLS }, async () => {
  const set = buildSet();
  const warm = set.byName("NOLGIA Grade Warm.cube");
  const classic = set.byName("NOLGIA Grade Classic.cube");
  const stock = set.byName("NOLGIA Kodak Vision3 250D Rec.709.cube");
  const other = set.byName("NOLGIA Kodak Vision3 500T Rec.709.cube");
  const host = fakeHost("PPRO");
  const ctl = await connected(host);
  const creative = () => luts(host, "Creative");
  try {
    // A 409: that file is named with a plain sentence, the other files land.
    await serve(set, { "NOLGIA Grade Warm.cube": null });
    const stored = await command({ film_look: "all" }, "premiere");
    assert.equal(stored.status, "succeeded", stored.error);
    assert.deepEqual(stored.result.failed.map((f) => f.lut), ["NOLGIA Grade Warm"]);
    assert.match(stored.result.failed[0].reason, /NOLGIA Grade Warm\.cube is not in NOLGIA's storage yet.*Try again later/);
    assert.deepEqual(creative(), ["NOLGIA Grade Classic.cube", "NOLGIA Kodak Vision3 250D Rec.709.cube", "NOLGIA Kodak Vision3 500T Rec.709.cube"]);
    assert.match(stored.result.note, /Premiere Pro reads its LUT folders/);
    for (const f of creative()) fs.rmSync(path.join(host.root, "LUTs", "Creative", f));

    const refused = async (look, links, pattern, label) => {
      await serve(set, links);
      const res = await command({ film_look: look }, "premiere");
      assert.equal(res.status, "failed", label + ": " + JSON.stringify(res.result));
      assert.match(res.error, pattern, label);
      assert.deepEqual(creative(), [], label + ": nothing written, nothing half-written");
      assertNoLink(host, res);
      return res;
    };
    // The bytes are not the size the list gives.
    const sized = JSON.parse(JSON.stringify(set.list));
    sized.files.find((f) => f.file === warm.file).nlut_bytes = warm.nlut_bytes + 1;
    await support.call(server, "POST", "/mock/film-looks", { list: sized, links: { [warm.nlut_sha256]: { url: storage.link(warm.nlut_sha256) } } }, { token: null });
    let res = await command({ film_look: "warm" }, "premiere");
    assert.equal(res.status, "failed");
    assert.match(res.error, new RegExp("NOLGIA Grade Warm\\.cube: its size is " + warm.nlut_bytes + " bytes, the list says " + (warm.nlut_bytes + 1)));
    assert.deepEqual(creative(), []);

    // The packed file's SHA-256 is not the list's.
    const shaWrong = JSON.parse(JSON.stringify(set.list));
    const fakeSha = sha(Buffer.from("not this file"));
    const swapped = shaWrong.files.find((f) => f.file === warm.file);
    shaWrong.plans.forEach((p) => {
      p.files = p.files.map((s) => (s === warm.nlut_sha256 ? fakeSha : s));
      if (p.strength_file === warm.nlut_sha256) p.strength_file = fakeSha;
    });
    swapped.nlut_sha256 = fakeSha;
    storage.files.set(fakeSha, set.packed.get(warm.nlut_sha256));
    await support.call(server, "POST", "/mock/film-looks", { list: shaWrong, links: { [fakeSha]: { url: storage.link(fakeSha) } } }, { token: null });
    res = await command({ film_look: "warm" }, "premiere");
    assert.equal(res.status, "failed");
    assert.match(res.error, /NOLGIA Grade Warm\.cube: its SHA-256 is not the one NOLGIA's list gives/);
    assert.deepEqual(creative(), []);

    // The .cube text's SHA-256 is not the list's.
    const cubeWrong = JSON.parse(JSON.stringify(set.list));
    cubeWrong.files.find((f) => f.file === warm.file).cube_sha256 = sha(Buffer.from("another text"));
    await support.call(server, "POST", "/mock/film-looks", { list: cubeWrong, links: { [warm.nlut_sha256]: { url: storage.link(warm.nlut_sha256) } } }, { token: null });
    storage.files.set(warm.nlut_sha256, set.packed.get(warm.nlut_sha256));
    res = await command({ film_look: "warm" }, "premiere");
    assert.equal(res.status, "failed");
    assert.match(res.error, /NOLGIA Grade Warm\.cube: its \.cube text's SHA-256 is not the list's/);
    assert.deepEqual(creative(), []);

    // A redirect to another address is refused; one to the same address is followed.
    const elsewhere = storage.url("redirect", warm.nlut_sha256) + "?to=" + encodeURIComponent(storage.link(warm.nlut_sha256).replace("127.0.0.1", "localhost"));
    await refused("warm", { [warm.file]: { url: elsewhere } }, /NOLGIA Grade Warm\.cube: the download was sent on to another address, which NOLGIA refuses/, "redirect elsewhere");
    const same = storage.url("redirect", classic.nlut_sha256) + "?to=" + encodeURIComponent(storage.link(classic.nlut_sha256));
    await serve(set, { [classic.file]: { url: same } });
    res = await command({ film_look: "classic" }, "premiere");
    assert.equal(res.status, "succeeded", res.error);
    assert.deepEqual(creative(), ["NOLGIA Grade Classic.cube"]);
    fs.rmSync(path.join(host.root, "LUTs", "Creative", "NOLGIA Grade Classic.cube"));

    // Plain http is never fetched.
    const before = storage.hits.length;
    await refused("warm", { [warm.file]: { url: storage.link(warm.nlut_sha256).replace("https:", "http:") } }, /NOLGIA Grade Warm\.cube: NOLGIA's link to it is not an HTTPS address, so it was not fetched/, "plain http");
    assert.equal(storage.hits.length, before, "nothing was asked of the http address");
    // A link that names another file than the list.
    await refused("warm", { [warm.file]: { url: storage.link(warm.nlut_sha256), override: { cube_sha256: other.cube_sha256 } } }, /names another file than its list does/, "link for another file");

    // A server that stops answering, and one too slow to finish: the waits a person can live with.
    filmlooks.net.timeout = 0.5;
    filmlooks.net.fileSeconds = 1.5;
    await refused("warm", { [warm.file]: { url: storage.url("stall", warm.nlut_sha256) } }, /NOLGIA Grade Warm\.cube: the download did not finish \(no answer in 0\.5 s\)/, "stalled");
    await refused("kodak-vision3-250d", { [stock.file]: { url: storage.url("drip", stock.nlut_sha256) } }, /NOLGIA Kodak Vision3 250D Rec\.709\.cube: the download took longer than 1\.5 s, so it was stopped/, "too slow");
    assert.deepEqual(luts(host, "Technical"), []);
    assertNoLink(host, stored);
  } finally {
    await finish(ctl);
  }
});

test("signed out, a sign in NOLGIA refuses, or a list out of reach: one sentence, nothing fetched or written (points 1, 4)", { skip: NEEDS_TLS }, async () => {
  const set = buildSet();
  await serve(set);
  const lutRoot = path.join(temp(), "LUTs");
  const record = path.join(temp(), "film-looks.json");
  const run = (api) => filmlooks.install({ api, lutRoot, record, look: "all", camera: null, appName: "Premiere Pro" });

  // Signed out: nothing is asked of NOLGIA at all.
  await assert.rejects(run(new ApiClient({ baseUrl: server.base, token: null })), (err) => {
    assert.ok(err instanceof filmlooks.FilmLookError);
    assert.match(err.message, /come with a NOLGIA sign in: sign in in the NOLGIA panel, then try again\. Nothing was written\./);
    return true;
  });
  await assert.rejects(run(null), /come with a NOLGIA sign in/);
  let requests = (await support.state(server)).requests.filter((r) => r.path.startsWith("/v1/film-looks"));
  assert.equal(requests.length, 0);

  // A sign in NOLGIA does not take.
  await assert.rejects(run(new ApiClient({ baseUrl: server.base, token: "revoked" })), /did not take this sign in for its film looks.*Nothing was written/);
  // The list out of reach: NOLGIA answers with an error, or nothing answers.
  await support.call(server, "POST", "/mock/film-looks", { error: 503 }, { token: null });
  await assert.rejects(run(new ApiClient({ baseUrl: server.base, token: support.TOKEN })), /NOLGIA did not list its film looks \(it answered 503\).*Nothing was written/);
  await assert.rejects(run(new ApiClient({ baseUrl: "http://127.0.0.1:9", token: support.TOKEN })), /NOLGIA could not be reached to list its film looks.*Nothing was written/);
  assert.equal(fs.existsSync(lutRoot), false);
  assert.equal(fs.existsSync(record), false);
  assert.equal(storage.hits.length, 0);
});

test("remove takes out only the files the set wrote; color_preset's LUTs and the editor's own stay (points 5, 7, 8)", { skip: NEEDS_TLS }, async () => {
  const set = buildSet();
  await serve(set);
  const host = fakeHost();
  const ctl = await connected(host);
  const creative = path.join(host.root, "LUTs", "Creative");
  try {
    // color_preset as it always was: one of NOLGIA's own stocks by the same name as a shared look.
    const own = await command({ color_preset: "kodak-vision3-500t" });
    assert.equal(own.status, "succeeded", own.error);
    assert.equal(own.result.lut, "NOLGIA Kodak Vision3 500T");
    // The editor's own LUT, and a file under a name the set uses that the set did not write.
    fs.writeFileSync(path.join(creative, "My Look.cube"), "TITLE \"My Look\"\nLUT_3D_SIZE 2\n");
    fs.writeFileSync(path.join(creative, "NOLGIA Grade Classic.cube"), "TITLE \"not NOLGIA's\"\nLUT_3D_SIZE 2\n");

    const all = await command({ film_look: "all" });
    assert.equal(all.status, "succeeded", all.error);
    // Both NOLGIA stocks named Kodak Vision3 500T sit in the Look menu, told apart by the shared one's camera.
    assert.deepEqual(fs.readdirSync(creative).sort(), [
      "My Look.cube",
      "NOLGIA Grade Classic.cube",
      "NOLGIA Grade Warm.cube",
      "NOLGIA Kodak Vision3 250D Rec.709.cube",
      "NOLGIA Kodak Vision3 500T Rec.709.cube",
      "NOLGIA Kodak Vision3 500T.cube",
    ]);
    // The file the set did not write is never touched.
    assert.deepEqual(all.result.failed.map((f) => f.lut), ["NOLGIA Grade Classic"]);
    assert.match(all.result.failed[0].reason, /NOLGIA Grade Classic\.cube is already in Creative, and NOLGIA's shared film looks did not write it, so it was left as it is/);
    assert.equal(fs.readFileSync(path.join(creative, "NOLGIA Grade Classic.cube"), "utf8"), "TITLE \"not NOLGIA's\"\nLUT_3D_SIZE 2\n");

    // A set file the editor changed afterwards is no longer the set's.
    fs.appendFileSync(path.join(creative, "NOLGIA Kodak Vision3 250D Rec.709.cube"), "# changed by hand\n");

    const gone = await command({ film_look: "all", remove: true });
    assert.equal(gone.status, "succeeded", gone.error);
    assert.deepEqual(lutsOf(gone.result.removed), ["NOLGIA Grade Warm", "NOLGIA Kodak Vision3 500T Rec.709"]);
    assert.deepEqual(gone.result.left.map((f) => f.lut), ["NOLGIA Kodak Vision3 250D Rec.709"]);
    assert.match(gone.result.left[0].reason, /changed since NOLGIA wrote it, so it was left as it is/);
    assert.match(gone.result.note, /reopen/);
    assert.deepEqual(fs.readdirSync(creative).sort(), [
      "My Look.cube",
      "NOLGIA Grade Classic.cube",
      "NOLGIA Kodak Vision3 250D Rec.709.cube",
      "NOLGIA Kodak Vision3 500T.cube",
    ]);
    // Nothing is fetched to remove, and a second remove finds nothing of the set's.
    const fetched = await fileRequests();
    const twice = await command({ film_look: "all", remove: true });
    assert.equal(twice.status, "succeeded", twice.error);
    assert.deepEqual(twice.result.removed, []);
    assert.match(twice.result.note, /no file of NOLGIA's shared film looks/);
    assert.equal(await fileRequests(), fetched);
    assertNoLink(host, own, all, gone, twice);
  } finally {
    await finish(ctl);
  }
});

test("installing again replaces the set's own older copy (a new set version under the same name)", { skip: NEEDS_TLS }, async () => {
  const first = buildSet();
  await serve(first);
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    const one = await command({ film_look: "warm" });
    assert.equal(one.status, "succeeded", one.error);
    const target = path.join(host.root, "LUTs", "Creative", "NOLGIA Grade Warm.cube");
    // Set 2: the same file name, another made-up table.
    const second = JSON.parse(JSON.stringify(first.list));
    second.set_version = 2;
    const values = table(POINTS, [0.8, 0.9, 1]);
    const data = pack("NOLGIA Grade Warm", POINTS, values);
    const entry = second.files.find((f) => f.file === "NOLGIA Grade Warm.cube");
    const old = entry.nlut_sha256;
    Object.assign(entry, { nlut_sha256: sha(data), nlut_bytes: data.length, cube_sha256: sha(cube("NOLGIA Grade Warm", POINTS, values)) });
    second.plans.forEach((p) => {
      p.files = p.files.map((s) => (s === old ? entry.nlut_sha256 : s));
      if (p.strength_file === old) p.strength_file = entry.nlut_sha256;
    });
    storage.files.set(entry.nlut_sha256, data);
    await support.call(server, "POST", "/mock/film-looks", { list: second, links: { [entry.nlut_sha256]: { url: storage.link(entry.nlut_sha256) } } }, { token: null });
    const two = await command({ film_look: "warm" });
    assert.equal(two.status, "succeeded", two.error);
    assert.deepEqual(lutsOf(two.result.written), ["NOLGIA Grade Warm"]);
    assert.deepEqual(fs.readFileSync(target), cube("NOLGIA Grade Warm", POINTS, values));
    assert.deepEqual(luts(host, "Creative"), ["NOLGIA Grade Warm.cube"]);
  } finally {
    await finish(ctl);
  }
});

// ------------------------------------------------------------ round two (2026-12-04)

// Every path fs.readFileSync is given while `fn` runs, as it was given.
async function readsDuring(fn) {
  const original = fs.readFileSync;
  const seen = [];
  fs.readFileSync = function (file, ...rest) {
    if (typeof file === "string") seen.push(file);
    return original.call(this, file, ...rest);
  };
  try {
    return { result: await fn(), seen };
  } finally {
    fs.readFileSync = original;
  }
}

// The record as the plugin keeps it, written by hand: anything that can write
// this file (another program, a sync conflict, a hand edit) names paths in it.
function writeRecord(host, files) {
  const record = path.join(host.userData, "NOLGIA", "adobe", "film-looks.json");
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ files }, null, 2) + "\n");
  return record;
}

// A made-up file on disk, and its record entry with the SHA-256 of what is in it.
function recorded(files, file, text, as = file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  files[as] = { file: path.basename(as), kind: "grade", look: "warm", camera: "rec709", set_version: 1, cube_sha256: sha(Buffer.from(text)) };
}

const OUTSIDE = /^.+ is not in NOLGIA's film looks folder, so it was left as it is\.$/;

function linkSkip() {
  const dir = temp();
  try {
    fs.writeFileSync(path.join(dir, "a.cube"), "x");
    fs.symlinkSync(path.join(dir, "a.cube"), path.join(dir, "b.cube"), "file");
    fs.mkdirSync(path.join(dir, "d"));
    fs.symlinkSync(path.join(dir, "d"), path.join(dir, "e"), "junction");
    return false;
  } catch (err) {
    return "this system does not let the test make a symbolic link (" + (err.code || err.message) + ")";
  }
}

test("remove acts only in NOLGIA's own film looks folders, never on a path its record merely names (round two, point 1)", async () => {
  const host = fakeHost("PPRO");
  const lutRoot = path.join(host.root, "LUTs");
  const creative = path.join(lutRoot, "Creative");
  const technical = path.join(lutRoot, "Technical");
  const elsewhere = path.join(host.root, "Elsewhere"); // another folder of the test's own, outside the LUT folders
  const files = {};
  // The set's own files: removed.
  recorded(files, path.join(creative, "NOLGIA Grade Warm.cube"), 'TITLE "NOLGIA Grade Warm"\n');
  recorded(files, path.join(technical, "NOLGIA Sony S-Log3 to Rec.709.cube"), 'TITLE "NOLGIA Sony S-Log3 to Rec.709"\n');
  // A set file changed by hand afterwards: still left.
  recorded(files, path.join(creative, "NOLGIA Grade Classic.cube"), 'TITLE "NOLGIA Grade Classic"\n');
  fs.appendFileSync(path.join(creative, "NOLGIA Grade Classic.cube"), "# changed by hand\n");
  // A file outside the folders, its hash beside it in the record.
  const keep = path.join(elsewhere, "NORTHPAW Keep.cube");
  recorded(files, keep, 'TITLE "NORTHPAW Keep"\n');
  // A path that leaves the folder through `..`.
  const dots = [creative, "..", "..", "Elsewhere", "NORTHPAW Dots.cube"].join(path.sep);
  recorded(files, path.join(elsewhere, "NORTHPAW Dots.cube"), 'TITLE "NORTHPAW Dots"\n', dots);
  // In the folder, but not a name the list could give: not a .cube, and a name Windows keeps for a device.
  const notes = path.join(creative, "NORTHPAW Notes.txt");
  recorded(files, notes, "NORTHPAW notes\n");
  const device = path.join(creative, "CON.cube");
  files[device] = { file: "CON.cube", kind: "grade", set_version: 1, cube_sha256: sha(Buffer.from("x")) };
  // The editor's own LUT, never in the record.
  fs.writeFileSync(path.join(creative, "My Look.cube"), 'TITLE "My Look"\n');
  const record = writeRecord(host, files);

  const ctl = await connected(host, { NOLGIA_LUT_DIR: lutRoot });
  try {
    const { result: gone, seen } = await readsDuring(() => command({ film_look: "all", remove: true }, "premiere"));
    assert.equal(gone.status, "succeeded", gone.error);
    assert.deepEqual(lutsOf(gone.result.removed), ["NOLGIA Grade Warm", "NOLGIA Sony S-Log3 to Rec.709"]);
    const left = new Map(gone.result.left.map((l) => [l.path, l.reason]));
    assert.equal(left.size, 5, JSON.stringify(gone.result.left));
    assert.match(left.get(path.join(creative, "NOLGIA Grade Classic.cube")), /changed since NOLGIA wrote it, so it was left as it is/);
    for (const p of [keep, dots, notes, device]) assert.match(left.get(p) || "", OUTSIDE, p);
    assert.equal(left.get(keep), "NORTHPAW Keep.cube is not in NOLGIA's film looks folder, so it was left as it is.");
    // Left on disk exactly as they were, and never read for their hash.
    assert.equal(fs.readFileSync(keep, "utf8"), 'TITLE "NORTHPAW Keep"\n');
    assert.equal(fs.readFileSync(path.join(elsewhere, "NORTHPAW Dots.cube"), "utf8"), 'TITLE "NORTHPAW Dots"\n');
    assert.deepEqual(seen.filter((p) => /Elsewhere|NORTHPAW|CON\.cube/.test(p)), []);
    assert.deepEqual(fs.readdirSync(creative).sort(), ["My Look.cube", "NOLGIA Grade Classic.cube", "NORTHPAW Notes.txt"]);
    assert.deepEqual(fs.readdirSync(technical), []);
    // Every entry is taken out of the record: the ones left are no longer the set's.
    assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")).files, {});
    assert.match(gone.result.note, /reopen/);
  } finally {
    await finish(ctl);
  }
});

test("remove never follows a symbolic link out of the folder; a LUT folder that is itself a link still works (round two, point 1)", { skip: linkSkip() }, async () => {
  const host = fakeHost();
  const lutRoot = path.join(host.root, "LUTs");
  const creative = path.join(lutRoot, "Creative");
  const technical = path.join(lutRoot, "Technical");
  const synced = path.join(host.root, "Synced", "Technical");
  const elsewhere = path.join(host.root, "Elsewhere");
  for (const dir of [creative, synced, elsewhere]) fs.mkdirSync(dir, { recursive: true });
  // Technical is itself a link to a folder elsewhere (a synced folder, say): the set's file in it is the set's.
  fs.symlinkSync(synced, technical, "junction");
  const files = {};
  recorded(files, path.join(technical, "NOLGIA Sony S-Log3 to Rec.709.cube"), 'TITLE "NOLGIA Sony S-Log3 to Rec.709"\n');
  recorded(files, path.join(creative, "NOLGIA Grade Warm.cube"), 'TITLE "NOLGIA Grade Warm"\n');
  // A folder inside Creative that is a link out of it.
  fs.symlinkSync(elsewhere, path.join(creative, "Shared"), "junction");
  const throughFolder = path.join(creative, "Shared", "NORTHPAW Linked.cube");
  recorded(files, path.join(elsewhere, "NORTHPAW Linked.cube"), 'TITLE "NORTHPAW Linked"\n', throughFolder);
  // A file under a set name that is a link to a file outside.
  const target = path.join(elsewhere, "NORTHPAW Target.cube");
  fs.writeFileSync(target, 'TITLE "NORTHPAW Target"\n');
  const fileLink = path.join(creative, "NOLGIA Grade Night Blue.cube");
  fs.symlinkSync(target, fileLink, "file");
  files[fileLink] = { file: "NOLGIA Grade Night Blue.cube", kind: "grade", set_version: 1, cube_sha256: sha(fs.readFileSync(target)) };
  // Through the link, then `..`: the system reads this as a file beside Elsewhere, outside the LUT folders.
  const up = path.join(host.root, "NORTHPAW Up.cube");
  recorded(files, up, 'TITLE "NORTHPAW Up"\n', [creative, "Shared", "..", "NORTHPAW Up.cube"].join(path.sep));
  const record = writeRecord(host, files);

  const ctl = await connected(host, { NOLGIA_LUT_DIR: lutRoot });
  try {
    const { result: gone, seen } = await readsDuring(() => command({ film_look: "all", remove: true }));
    assert.equal(gone.status, "succeeded", gone.error);
    assert.deepEqual(lutsOf(gone.result.removed), ["NOLGIA Grade Warm", "NOLGIA Sony S-Log3 to Rec.709"]);
    assert.deepEqual(fs.readdirSync(synced), []);
    const left = new Map(gone.result.left.map((l) => [l.path, l.reason]));
    assert.equal(left.size, 3, JSON.stringify(gone.result.left));
    for (const p of [throughFolder, fileLink, [creative, "Shared", "..", "NORTHPAW Up.cube"].join(path.sep)]) assert.match(left.get(p) || "", OUTSIDE, p);
    // Nothing outside was read, and everything outside is still there, the link too.
    assert.deepEqual(seen.filter((p) => /Elsewhere|Shared|NORTHPAW|Night Blue/.test(p)), []);
    assert.equal(fs.readFileSync(path.join(elsewhere, "NORTHPAW Linked.cube"), "utf8"), 'TITLE "NORTHPAW Linked"\n');
    assert.equal(fs.readFileSync(target, "utf8"), 'TITLE "NORTHPAW Target"\n');
    assert.equal(fs.readFileSync(up, "utf8"), 'TITLE "NORTHPAW Up"\n');
    assert.ok(fs.lstatSync(fileLink).isSymbolicLink());
    assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")).files, {});
  } finally {
    await finish(ctl);
  }
});

test("installing never reads or replaces a link under a set name, even one its record calls the set's (round two, point 1)", { skip: linkSkip() }, async () => {
  const set = buildSet();
  // The list only: nothing may be fetched, so no file has a link.
  const res = await support.call(server, "POST", "/mock/film-looks", { list: set.list, links: {} }, { token: null });
  assert.equal(res.status, 204);
  const host = fakeHost();
  const lutRoot = path.join(host.root, "LUTs");
  const creative = path.join(lutRoot, "Creative");
  const elsewhere = path.join(host.root, "Elsewhere");
  fs.mkdirSync(creative, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  // NOLGIA Grade Warm.cube: a link to a file outside that the record names as the set's, with its hash.
  const owned = path.join(elsewhere, "NORTHPAW Owned.cube");
  fs.writeFileSync(owned, 'TITLE "NORTHPAW Owned"\n');
  const warm = path.join(creative, "NOLGIA Grade Warm.cube");
  fs.symlinkSync(owned, warm, "file");
  writeRecord(host, { [warm]: { file: "NOLGIA Grade Warm.cube", kind: "grade", set_version: 1, cube_sha256: sha(fs.readFileSync(owned)) } });
  // NOLGIA Grade Classic.cube: a link to a file outside that holds exactly the list's table.
  const same = path.join(elsewhere, "NORTHPAW Same.cube");
  fs.writeFileSync(same, set.tables.get("NOLGIA Grade Classic.cube"));
  const classic = path.join(creative, "NOLGIA Grade Classic.cube");
  fs.symlinkSync(same, classic, "file");

  const ctl = await connected(host, { NOLGIA_LUT_DIR: lutRoot });
  try {
    const { result: runs, seen } = await readsDuring(async () => [await command({ film_look: "warm" }), await command({ film_look: "classic" })]);
    for (const [run, name] of [[runs[0], "NOLGIA Grade Warm"], [runs[1], "NOLGIA Grade Classic"]]) {
      assert.equal(run.status, "failed", name + ": " + JSON.stringify(run.result));
      assert.match(run.error, new RegExp(name + "\\.cube is already in Creative, and NOLGIA's shared film looks did not write it, so it was left as it is"));
    }
    assert.equal(await fileRequests(), 0, "no link asked for");
    assert.deepEqual(seen.filter((p) => /Elsewhere|NORTHPAW|Grade Warm|Grade Classic/.test(p)), []);
    assert.ok(fs.lstatSync(warm).isSymbolicLink() && fs.lstatSync(classic).isSymbolicLink());
    assert.equal(fs.readFileSync(owned, "utf8"), 'TITLE "NORTHPAW Owned"\n');
  } finally {
    await finish(ctl);
  }
});

test("a file name Windows cannot hold is refused when the list is read; names of the real kind still read (round two, point 2)", () => {
  const made = buildSet();
  const named = (name) => {
    const list = JSON.parse(JSON.stringify(made.list));
    list.files.find((f) => f.file === "NOLGIA Grade Warm.cube").file = name;
    return list;
  };
  // The names Windows keeps for its devices, whatever follows the first dot, and a last space before .cube (Windows drops it).
  for (const name of ["NUL.cube", "con.cube", "COM1.v2.cube", "LPT9.cube", "AUX.x.cube", "PRN.cube", "COM0.cube", "lpt0.cube", "Nul .v2.cube", "NORTHPAW Grade .cube"]) {
    assert.throws(
      () => new filmlooks.FilmSet(named(name)),
      (err) =>
        err instanceof filmlooks.FilmLookError &&
        err.message ===
          "NOLGIA's list of film looks could not be read (a file is named " + JSON.stringify(name) + "). Try again later, or update NOLGIA for Adobe. Nothing was written.",
      name
    );
  }
  // Names of the real kind: a dot inside, and words that only begin like a device.
  const set = new filmlooks.FilmSet(made.list);
  assert.ok([...set.files.values()].some((f) => f.file === "NOLGIA Sony S-Log3 to Rec.709.cube"));
  for (const name of ["NORTHPAW Console.cube", "NORTHPAW Com10.cube", "NORTHPAW Nul Point.cube", "Auxiliary.cube"]) {
    const read = new filmlooks.FilmSet(named(name));
    assert.ok([...read.files.values()].some((f) => f.file === name), name);
  }
});

// The next set holds tables of 65 and 33 points a side; any two sizes show the
// rule, and small ones keep these tests light.
const TWO_SIZES = (kind) => (kind === "conversion" ? 3 : 5);

test("each file's own points a side: a set of two sizes with no list-wide points reads and unpacks each to its own size (round two, point 3)", () => {
  const made = buildSet({ sizeOf: TWO_SIZES, listPoints: false });
  assert.equal("points" in made.list, false);
  const set = new filmlooks.FilmSet(made.list);
  const sizes = new Set();
  for (const f of made.list.files) {
    const entry = set.files.get(f.nlut_sha256);
    assert.equal(entry.points, TWO_SIZES(f.kind), f.file);
    const text = filmlooks.openFile(entry, made.packed.get(f.nlut_sha256));
    assert.equal(/^LUT_3D_SIZE (\d+)$/m.exec(text.toString("utf8"))[1], String(TWO_SIZES(f.kind)), f.file);
    assert.deepEqual(text, made.tables.get(f.file));
    sizes.add(entry.points);
  }
  assert.deepEqual([...sizes].sort(), [3, 5]);

  // Set 1's shape, a list-wide `points` beside each file's own, reads as before.
  const one = buildSet();
  assert.equal(one.list.points, POINTS);
  const first = new filmlooks.FilmSet(one.list);
  for (const f of one.list.files) assert.equal(first.files.get(f.nlut_sha256).points, POINTS);
  // A list-wide value is no longer read: one that differs from the files changes nothing.
  const stale = new filmlooks.FilmSet(Object.assign({}, made.list, { points: 65 }));
  for (const f of made.list.files) assert.equal(stale.files.get(f.nlut_sha256).points, TWO_SIZES(f.kind));

  // A file that does not say its points, or says one the reader cannot take.
  for (const bad of [undefined, null, 1, 0, 256, 4.5, "5"]) {
    const list = JSON.parse(JSON.stringify(made.list));
    if (bad === undefined) delete list.files[0].points;
    else list.files[0].points = bad;
    assert.throws(
      () => new filmlooks.FilmSet(list),
      (err) =>
        err instanceof filmlooks.FilmLookError &&
        /^NOLGIA's list of film looks could not be read \(NOLGIA Sony S-Log3 to Rec\.709\.cube's points a side is not a number from 2 to 255\)\. Try again later, or update NOLGIA for Adobe\. Nothing was written\.$/.test(err.message),
      String(bad)
    );
  }
});

test("a set of two sizes installs each file at its own size (round two, point 3)", { skip: NEEDS_TLS }, async () => {
  const set = buildSet({ sizeOf: TWO_SIZES, listPoints: false });
  await serve(set);
  const host = fakeHost();
  const ctl = await connected(host);
  try {
    const warm = await command({ film_look: "warm", camera: "slog3" });
    assert.equal(warm.status, "succeeded", warm.error);
    const size = (w) => /^LUT_3D_SIZE (\d+)$/m.exec(fs.readFileSync(w.path, "utf8"))[1];
    assert.deepEqual(warm.result.written.map((w) => [w.lut, size(w)]).sort(), [["NOLGIA Grade Warm", "5"], ["NOLGIA Sony S-Log3 to Rec.709", "3"]]);
    for (const w of warm.result.written) assert.deepEqual(fs.readFileSync(w.path), set.tables.get(w.lut + ".cube"));
  } finally {
    await finish(ctl);
  }
});
