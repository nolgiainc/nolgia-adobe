// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The shared NOLGIA film looks (NOL-2039, NOL-2045 point 1): the list a
// signed-in account reads (GET /film-looks), each file it names fetched with
// a short-lived link (GET /film-looks/files/{nlut_sha256}), checked, and
// written as a .cube into the folders Lumetri Color reads. The same looks
// under the same names as in NOLGIA for Final Cut, NOLGIA for DaVinci Resolve
// and the Timeline editor on nolgia.ai. No file of the set is in this
// plugin's download or its repository.
//
// The packed file (nolgia-api internal/filmlooks/pack.go):
//
//   bytes 0-3   "NLUT"
//   byte  4     1, the format's version
//   byte  5     points per side
//   bytes 6-7   0
//   bytes 8-39  SHA-256 of the .cube text the file stands for
//   bytes 40-   the values, raw DEFLATE: points^3 x 3 unsigned 16-bit
//               little-endian numbers in .cube order (red fastest), each
//               stored as its difference, modulo 65536, from the same channel
//               one red step before (the first point of each red row as it
//               is); value / 65535 is the colour.
//
// A file proves itself: its size and SHA-256 are the list's, it unpacks to
// exactly one table, and the .cube text written from that table hashes to the
// header's SHA-256 and to the list's cube_sha256. That text is what lands on
// disk, byte for byte, so a file already there is checked by its hash alone.
//
// WHICH FILES, AND THE STRENGTH, come from the list's plans, never from a rule
// written here: for a camera and a look, the plan names the files in order
// and whether the look takes a strength (has_strength, mixing strength_file,
// the plan's last file). Lumetri Color has one place for each kind of file:
//
//   a camera's conversion (kind "conversion")  Technical: Basic Correction > Input LUT
//   a film stock or a grade                    Creative: Creative > Look
//
// and Creative > Intensity mixes the Look only, which is what a plan's
// strength mixes. A plan this cannot lay that way is refused with words.
//
// The fetch: the list and the links come from NOLGIA's API with the sign in;
// a file comes from the link over HTTPS only, from that link's own host and
// port, without the sign in; a redirect to any other address is refused. A
// link is never logged, stored, shown or returned. Each file is written next
// to its target and renamed, so the app never reads half a file.
//
// What the set wrote is kept in a record (film-looks.json in NOLGIA's Adobe
// folder, shared by Premiere Pro and After Effects): each file's path and the
// SHA-256 of what was written. A file is the set's only while both hold, so
// installing again replaces only the set's own copy, and remove takes out
// only that: a LUT `color_preset` installed, the editor's own, or a set file
// changed by hand afterwards is never touched. The record is a plain file
// anything can write, so neither trusts its paths: each acts only on a plain
// file directly in the set's own folders (Technical, Creative) under the LUT
// folder the host installs into, links resolved, under a name the list could
// give (placeOf). Anything else the record names is left, and never read.

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");
const zlib = require("zlib");
const { URL } = require("url");

const { ApiError, Unauthorized, NetworkError } = require("./api");
const { readJson, writeJson } = require("./settings");

const PACK_MAGIC = "NLUT";
const PACK_VERSION = 1;
const HEADER_BYTES = 40;
const MAX_FILE_BYTES = 64 << 20;
const MAX_REDIRECTS = 5;

// The waits, in seconds. timeout: the list, a file's link, and each wait for
// a download's answer or its next bytes. fileSeconds: one file's download in
// all, then it is stopped. tls: extra TLS options (the tests' own CA).
const net = { timeout: 10, fileSeconds: 30, tls: {} };

const FOLDERS = { conversion: "Technical", stock: "Creative", grade: "Creative" };
const MENUS = {
  Technical: "Lumetri Color > Basic Correction > Input LUT",
  Creative: "Lumetri Color > Creative > Look",
};
const RECORD_FILE = "film-looks.json";

const SIGN_IN =
  "NOLGIA's film looks come with a NOLGIA sign in: sign in in the NOLGIA panel, then try again. Nothing was written.";
const SIGNED_OUT_AGAIN =
  "NOLGIA did not take this sign in for its film looks: sign in again in the NOLGIA panel, then try again. Nothing was written.";
const UPDATE = "update NOLGIA for Adobe";

// A shared film look could not be listed, fetched or written. The message is
// written for the person.
class FilmLookError extends Error {
  constructor(message) {
    super(message);
    this.name = "FilmLookError";
  }
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const SHA256 = /^[0-9a-f]{64}$/;
// A file name as the list gives it, kept exactly (the Lumetri menus show it):
// letters, digits and a few marks, ending in .cube, never a path.
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9 ._()&+'-]{0,99}\.cube$/;
// The names Windows keeps for its devices, whatever follows the first dot:
// "NUL.cube" is the NUL device there, never a file. The same rule as NOLGIA
// for DaVinci Resolve.
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

// Whether a file name of the list can be written in a LUT folder as it
// stands, on Windows and on macOS: SAFE_FILE, no "..", no last space or dot
// before .cube (Windows drops them: another file than the list's), and no
// name Windows keeps for a device.
function safeFileName(name) {
  if (typeof name !== "string" || !SAFE_FILE.test(name) || name.includes("..")) return false;
  const stem = name.slice(0, -".cube".length);
  if (/[ .]$/.test(stem)) return false;
  return !DEVICE_NAME.test(stem.split(".")[0].replace(/ +$/, ""));
}

// ------------------------------------------------------------ the packed file

let CELLS = null;

// Each 16-bit value as the .cube text writes it: millionths rounded half up.
function cells() {
  if (!CELLS) {
    CELLS = new Array(65536);
    for (let v = 0; v < 65536; v++) {
      const m = Math.floor((v * 2000000 + 65535) / 131070);
      CELLS[v] = Math.floor(m / 1000000) + "." + String(m % 1000000).padStart(6, "0");
    }
  }
  return CELLS;
}

// The .cube text a packed file stands for, byte for byte as the Final Cut app
// and NOLGIA's API write it.
function cubeText(name, points, values) {
  const c = cells();
  const parts = ['TITLE "' + name + '"\n# NOLGIA.\nLUT_3D_SIZE ' + points + "\nDOMAIN_MIN 0.0 0.0 0.0\nDOMAIN_MAX 1.0 1.0 1.0\n"];
  for (let i = 0; i < values.length; i += 3) parts.push(c[values[i]] + " " + c[values[i + 1]] + " " + c[values[i + 2]] + "\n");
  return Buffer.from(parts.join(""), "utf8");
}

// The .cube text of a packed file whose table is `points` a side; `name` is
// the LUT's name (its title line, so the hash checks it too). FilmLookError
// says why not.
function unpack(data, name, points) {
  data = Buffer.from(data);
  if (data.length <= HEADER_BYTES || data.toString("latin1", 0, 4) !== PACK_MAGIC) {
    throw new FilmLookError("it is not a packed NOLGIA LUT (no NLUT header)");
  }
  if (data[4] !== PACK_VERSION || data[6] !== 0 || data[7] !== 0) {
    throw new FilmLookError("it is packed in a format this plugin does not read (version " + data[4] + "): " + UPDATE);
  }
  if (data[5] < 2 || data[5] !== points) {
    throw new FilmLookError("it has " + data[5] + " points per side, the list says " + points);
  }
  const count = points * points * points * 3;
  let raw;
  try {
    raw = zlib.inflateRawSync(data.subarray(HEADER_BYTES), { maxOutputLength: 2 * count + 1 });
  } catch (err) {
    throw new FilmLookError("its values do not unpack (" + (err.code || err.message) + ")");
  }
  if (raw.length !== 2 * count) {
    throw new FilmLookError(
      "its values do not unpack to a table of " + points + " points a side (" + raw.length + " bytes of " + 2 * count + ")"
    );
  }
  const values = new Uint16Array(count);
  const row = points * 3;
  for (let i = 0; i < count; i++) {
    const v = raw.readUInt16LE(i * 2);
    values[i] = i % row < 3 ? v : (v + values[i - 3]) & 0xffff;
  }
  const text = cubeText(name, points, values);
  if (!crypto.createHash("sha256").update(text).digest().equals(data.subarray(8, HEADER_BYTES))) {
    throw new FilmLookError("it does not unpack to the LUT it was made from (its .cube text's SHA-256 is not the header's)");
  }
  return text;
}

// The .cube text of one of the list's files from its packed bytes, every
// check passed: its size and SHA-256 against the list, the table, and the
// text's SHA-256 against the header and the list.
function openFile(entry, data) {
  try {
    if (data.length !== entry.nlut_bytes) {
      throw new FilmLookError("its size is " + data.length + " bytes, the list says " + entry.nlut_bytes);
    }
    if (sha256(data) !== entry.nlut_sha256) throw new FilmLookError("its SHA-256 is not the one NOLGIA's list gives");
    const text = unpack(data, entry.file.slice(0, -".cube".length), entry.points);
    if (sha256(text) !== entry.cube_sha256) throw new FilmLookError("its .cube text's SHA-256 is not the list's");
    return text;
  } catch (err) {
    if (err instanceof FilmLookError) throw new FilmLookError(entry.file + ": " + err.message + ", so it was not used.");
    throw err;
  }
}

// ------------------------------------------------------------ the list

function text(value, what) {
  if (typeof value !== "string" || !value.trim()) throw new Error(what + " is not a name");
  return value;
}

function whole(value, what, lo, hi) {
  if (!Number.isInteger(value) || value < lo || value > hi) throw new Error(what + " is not a number from " + lo + " to " + hi);
  return value;
}

// A word as the list's names are matched: letters and digits only, lower case
// ("S-Log3", "slog3" and "Sony S-Log3" each name the camera slog3).
const key = (word) => String(word || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// NOLGIA's list of film looks (GET /film-looks), checked.
class FilmSet {
  constructor(data) {
    try {
      this.read(data || {});
    } catch (err) {
      if (err instanceof FilmLookError) throw err;
      throw new FilmLookError(
        "NOLGIA's list of film looks could not be read (" + err.message + "). Try again later, or " + UPDATE + ". Nothing was written."
      );
    }
  }

  read(data) {
    this.version = whole(data.set_version, "set_version", 1, 1e6);
    if (data.pack_format !== PACK_VERSION) {
      throw new FilmLookError(
        "NOLGIA's film looks are packed in a newer format (" + data.pack_format + ") than this plugin reads: " + UPDATE + ". Nothing was written."
      );
    }
    // Each file says its own points a side (the sets hold tables of more than
    // one size); a list-wide `points`, where a list still has one, is not read.
    this.strengthMin = whole(data.strength_min === undefined ? 10 : data.strength_min, "strength_min", 0, 100);
    this.strengthMax = whole(data.strength_max === undefined ? 100 : data.strength_max, "strength_max", this.strengthMin, 200);
    this.cameras = data.cameras.map((c) => ({ id: text(c.id, "a camera"), name: text(c.name, "a camera"), input: text(c.input, "a camera") }));
    this.looks = data.looks.map((l) => {
      if (!["none", "stock", "grade"].includes(l.kind)) throw new Error("look " + l.id + " is of an unknown kind " + l.kind);
      return { id: text(l.id, "a look"), name: text(l.name, "a look"), kind: l.kind, detail: String(l.detail || "") };
    });
    this.files = new Map();
    const names = new Set();
    for (const f of data.files) {
      const name = text(f.file, "a file");
      if (!safeFileName(name)) throw new Error("a file is named " + JSON.stringify(name));
      if (names.has(name.toLowerCase())) throw new Error(name + " is listed twice");
      names.add(name.toLowerCase());
      if (!FOLDERS[f.kind]) throw new Error(name + " is of an unknown kind " + f.kind);
      if (!SHA256.test(String(f.nlut_sha256)) || !SHA256.test(String(f.cube_sha256))) throw new Error(name + " has no SHA-256");
      this.files.set(f.nlut_sha256, {
        file: name,
        kind: f.kind,
        camera: text(f.camera, name),
        input: text(f.input, name),
        look: f.look || null,
        points: whole(f.points, name + "'s points a side", 2, 255),
        cube_sha256: f.cube_sha256,
        nlut_sha256: f.nlut_sha256,
        nlut_bytes: whole(f.nlut_bytes, name + "'s size", 1, MAX_FILE_BYTES),
      });
    }
    this.plans = new Map();
    for (const p of data.plans) {
      const files = p.files.map((s) => {
        const entry = this.files.get(s);
        if (!entry) throw new Error("a plan names a file the list does not have");
        return entry;
      });
      const mixed = p.strength_file === undefined || p.strength_file === null ? null : this.files.get(p.strength_file);
      if (p.strength_file && (!mixed || !p.files.includes(p.strength_file))) throw new Error("a plan's strength_file is not one of its files");
      this.plans.set(p.camera + "\n" + p.look, { files, hasStrength: p.has_strength === true, strengthFile: mixed || null });
    }
  }

  // A camera input by its id, name or input ("slog3", "Sony S-Log3",
  // "S-Log3"); null when the list has none. No word: Rec.709.
  camera(word) {
    if (word === null || word === undefined || word === "") {
      return this.cameras.find((c) => c.id === "rec709") || this.cameras[0] || null;
    }
    const k = key(word);
    return this.cameras.find((c) => k && (key(c.id) === k || key(c.name) === k || key(c.input) === k)) || null;
  }

  // A look by its id or name; null when the list has none.
  look(word) {
    const k = key(word);
    return this.looks.find((l) => k && (key(l.id) === k || key(l.name) === k)) || null;
  }

  // What one camera and one look come to in Lumetri Color, from the list's
  // plan: {look, camera, files: [{file, lut, kind, folder, menu, entry}],
  // strength: {min, max} or null, how}. FilmLookError when the list has no
  // plan, or lays it in a way Lumetri's one Input LUT and one Look cannot.
  layout(camera, look) {
    const plan = this.plans.get(camera.id + "\n" + look.id);
    if (!plan) throw new FilmLookError("NOLGIA's list gives no plan for " + look.name + " on " + camera.name + ".");
    const kinds = plan.files.map((f) => f.kind);
    const lumetri =
      kinds.length === 0 ||
      (kinds.length === 1) ||
      (kinds.length === 2 && kinds[0] === "conversion" && kinds[1] !== "conversion");
    const last = plan.files[plan.files.length - 1];
    const mixesLook = plan.hasStrength ? last && last.kind !== "conversion" && (plan.strengthFile || last) === last : true;
    if (!lumetri || !mixesLook) {
      throw new FilmLookError(
        "NOLGIA's list lays " + look.name + " on " + camera.name + " as " + (kinds.join(", then ") || "nothing") +
          (plan.hasStrength ? " with a strength on " + (plan.strengthFile || last || { file: "nothing" }).file : "") +
          ", which this plugin cannot lay in Lumetri Color: " + UPDATE + "."
      );
    }
    const files = plan.files.map((entry) => {
      const folder = FOLDERS[entry.kind];
      return { file: entry.file, lut: entry.file.slice(0, -".cube".length), kind: entry.kind, folder, menu: MENUS[folder], entry };
    });
    const input = files.find((f) => f.folder === "Technical") || null;
    const lookFile = files.find((f) => f.folder === "Creative") || null;
    const strength = plan.hasStrength ? { min: this.strengthMin, max: this.strengthMax } : null;
    const how = [];
    if (!files.length) how.push("Nothing to install: " + camera.name + " with no look needs no file");
    if (input) how.push("Basic Correction > Input LUT: " + input.lut + (lookFile ? "" : " (the conversion alone, no look)"));
    if (lookFile) {
      how.push(
        "Creative > Look: " + lookFile.lut + ", " +
          (strength
            ? "and Creative > Intensity is its strength, " + strength.min + " to " + strength.max + " (" + strength.max + " is the look whole)" +
              (input ? "; it mixes the look only, the Input LUT stays whole" : "")
            : "meant whole: leave Creative > Intensity at 100")
      );
    }
    return { look, camera, files, strength, how: how.join(". ") + "." };
  }
}

// ------------------------------------------------------------ the fetch

function waited(reason) {
  return /timed? ?out/i.test(String(reason)) ? "no answer in " + net.timeout + " s" : reason;
}

// Why a download stopped, without any address in it.
function reason(err) {
  if (err && err.code) return err.code;
  const textOf = String((err && err.message) || err || "unknown error");
  return /:\/\/|\?/.test(textOf) ? (err && err.name) || "error" : textOf;
}

async function readList(api) {
  if (!api || !api.token) throw new FilmLookError(SIGN_IN);
  let data;
  try {
    data = (await api.request("GET", "/film-looks", undefined, { timeout: net.timeout })).json();
  } catch (err) {
    if (err instanceof Unauthorized) throw new FilmLookError(SIGNED_OUT_AGAIN);
    if (err instanceof ApiError) {
      throw new FilmLookError(
        "NOLGIA did not list its film looks (it answered " + err.status + "). Try again in a minute. Nothing was written."
      );
    }
    if (err instanceof NetworkError) {
      throw new FilmLookError(
        "NOLGIA could not be reached to list its film looks (" + waited(err.message) + "). Check the connection, then try again. Nothing was written."
      );
    }
    if (err instanceof SyntaxError) throw new FilmLookError("NOLGIA's list of film looks could not be read. Try again in a minute. Nothing was written.");
    throw err;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FilmLookError("NOLGIA's list of film looks could not be read. Try again in a minute. Nothing was written.");
  }
  return new FilmSet(data);
}

// The short-lived link to one file. A sign in NOLGIA stopped taking ends the
// whole request (SignedOut); anything else fails this file only.
class SignedOut extends FilmLookError {}

async function link(api, entry) {
  const name = entry.file;
  let answer;
  try {
    answer = (await api.request("GET", "/film-looks/files/" + entry.nlut_sha256, undefined, { timeout: net.timeout })).json();
  } catch (err) {
    if (err instanceof Unauthorized) throw new SignedOut(SIGNED_OUT_AGAIN);
    if (err instanceof ApiError) {
      if (err.status === 409) {
        throw new FilmLookError(name + " is not in NOLGIA's storage yet, so it could not be fetched. Try again later; the other files are not affected.");
      }
      if (err.status === 404) throw new FilmLookError(name + " is not in NOLGIA's list any more. Ask for the looks again.");
      if (err.status === 429) throw new FilmLookError("NOLGIA was asked for film look files too often. Try again in a minute.");
      throw new FilmLookError("NOLGIA did not give a link to " + name + " (it answered " + err.status + "). Try again in a minute.");
    }
    if (err instanceof NetworkError) {
      throw new FilmLookError("NOLGIA could not be reached for " + name + " (" + waited(err.message) + "). Check the connection, then try again.");
    }
    if (err instanceof SyntaxError) throw new FilmLookError("NOLGIA's answer for " + name + " could not be read. Try again in a minute.");
    throw err;
  }
  return answer && typeof answer === "object" ? answer : {};
}

// Download one packed file from its link: HTTPS only, the link's own host
// and port only, no sign in, at most the list's size, within the waits.
// Resolves the bytes; rejects with a FilmLookError that names no address.
function download(url, entry, userAgent) {
  return new Promise((resolve, reject) => {
    const name = entry.file;
    let first;
    try {
      first = new URL(String(url));
    } catch (e) {
      first = null;
    }
    if (!first || first.protocol !== "https:" || !first.hostname) {
      reject(new FilmLookError(name + ": NOLGIA's link to it is not an HTTPS address, so it was not fetched."));
      return;
    }
    const port = (u) => u.port || "443";
    let settled = false;
    let current = null;
    let hops = 0;
    const overall = setTimeout(
      () => done(new FilmLookError(name + ": the download took longer than " + net.fileSeconds + " s, so it was stopped. Check the connection, then try again.")),
      net.fileSeconds * 1000
    );
    function done(err, data) {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      if (current) current.destroy();
      if (err) reject(err);
      else resolve(data);
    }
    function get(target) {
      const req = https.request(
        target,
        Object.assign({}, net.tls, {
          method: "GET",
          headers: { "User-Agent": userAgent || "nolgia-adobe", Accept: "application/octet-stream" },
          timeout: net.timeout * 1000,
          agent: false,
        }),
        (res) => {
          if (settled) return res.resume();
          const status = res.statusCode;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            let next = null;
            try {
              next = new URL(res.headers.location, target);
            } catch (e) {
              next = null;
            }
            if (!next || next.protocol !== "https:" || next.hostname !== first.hostname || port(next) !== port(first)) {
              return done(new FilmLookError(name + ": the download was sent on to another address, which NOLGIA refuses, so it was not fetched."));
            }
            if (++hops > MAX_REDIRECTS) return done(new FilmLookError(name + ": the download was sent on too many times, so it was not fetched."));
            return get(next);
          }
          if (status !== 200) {
            res.resume();
            return done(new FilmLookError(name + ": the download was refused (" + status + "). Try again: NOLGIA makes a new link each time."));
          }
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > entry.nlut_bytes) {
              done(new FilmLookError(name + ": it is larger than the " + entry.nlut_bytes + " bytes the list says, so it was not used."));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => done(null, Buffer.concat(chunks)));
          res.on("close", () => {
            if (!res.complete) done(new FilmLookError(name + ": the download did not finish (cut short). Check the connection, then try again."));
          });
          res.on("error", (err) => done(new FilmLookError(name + ": the download did not finish (" + waited(reason(err)) + "). Check the connection, then try again.")));
        }
      );
      current = req;
      req.on("timeout", () => {
        const err = new Error("timed out");
        done(new FilmLookError(name + ": the download did not finish (" + waited(err.message) + "). Check the connection, then try again."));
      });
      req.on("error", (err) => done(new FilmLookError(name + ": the download did not finish (" + waited(reason(err)) + "). Check the connection, then try again.")));
      req.end();
    }
    get(first);
  });
}

// The packed bytes of one file: a new link, then the download.
async function fetchPacked(api, entry) {
  const answer = await link(api, entry);
  for (const field of ["nlut_sha256", "nlut_bytes", "cube_sha256"]) {
    if (answer[field] !== entry[field]) {
      throw new FilmLookError(entry.file + ": NOLGIA's link names another file than its list does (" + field + "), so it was not fetched.");
    }
  }
  return download(answer.url, entry, api.userAgent);
}

// ------------------------------------------------------------ on disk

function fileSha(file) {
  try {
    return sha256(fs.readFileSync(file));
  } catch (e) {
    return null;
  }
}

function loadRecord(file) {
  const data = readJson(file);
  return { files: data.files && typeof data.files === "object" && !Array.isArray(data.files) ? data.files : {} };
}

function saveRecord(file, record) {
  writeJson(file, { files: record.files });
}

// Two paths name the same place: Windows does not tell capitals apart.
function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function realOf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch (e) {
    return null;
  }
}

// The folders the set writes into under each LUT root the host knows
// (Technical and Creative), never a folder taken from the record.
function setFolders(lutRoots) {
  const names = [...new Set(Object.values(FOLDERS))];
  return lutRoots.flatMap((root) => names.map((name) => path.join(path.resolve(root), name)));
}

const OUTSIDE = "outside";
const GONE = "gone";

// Where a path the set wrote, or believes it wrote, may be acted on: the path
// directly in one of the set's folders, OUTSIDE, or GONE (nothing there). It
// is the set's place only when all of these hold: its name is one the list
// could give (safeFileName), it is directly in one of `folders` with no ".."
// on the way, that folder with its links resolved is still the same folder,
// and what is there is a plain file, not a link and not a folder. Nothing at
// an OUTSIDE path is read. `nameOk` is the name check: the list's
// (safeFileName) for the set, the person's own looks' for those
// (core/ownlooks.js).
function placeOf(folders, target, nameOk = safeFileName) {
  if (typeof target !== "string" || !target) return OUTSIDE;
  const name = path.basename(target);
  if (!nameOk(name) || target.split(/[\\/]/).includes("..")) return OUTSIDE;
  const folder = folders.find((f) => samePath(path.resolve(path.dirname(target)), f));
  if (!folder) return OUTSIDE;
  const place = path.join(folder, name);
  let stat;
  try {
    stat = fs.lstatSync(place);
  } catch (err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR" ? GONE : OUTSIDE;
  }
  if (!stat.isFile()) return OUTSIDE;
  const real = realOf(path.dirname(target));
  const own = realOf(folder);
  if (!real || !own || !samePath(real, own)) return OUTSIDE;
  return place;
}

// Whether the set wrote the file at `target` and it is still what was written.
function owned(record, target, have) {
  const mine = record.files[target];
  return Boolean(mine && have && mine.cube_sha256 === have);
}

// One file of a plan into its folder: "there" (already there with the list's
// hash: nothing fetched), "written", or a FilmLookError.
async function ensure(api, set, item, { lutRoot, recordFile, log }) {
  const entry = item.entry;
  const folder = path.join(lutRoot, item.folder);
  const target = path.join(folder, entry.file);
  const notTheSets = () =>
    new FilmLookError(
      entry.file + " is already in " + item.folder + ", and NOLGIA's shared film looks did not write it, so it was left as it is. " +
        "Rename or move that file to install this look."
    );
  // A link, a folder or anything else that is not a plain file in the set's
  // folder is never read, followed or replaced, whatever the record says.
  const place = placeOf(setFolders([lutRoot]), target);
  if (place === OUTSIDE) throw notTheSets();
  const have = place === GONE ? null : fileSha(place);
  if (have === entry.cube_sha256) return { status: "there", path: target };
  const record = loadRecord(recordFile);
  if (have !== null && !owned(record, target, have)) throw notTheSets();
  const data = await fetchPacked(api, entry);
  const text = openFile(entry, data);
  const temp = target + ".part-" + process.pid;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, target);
  } catch (err) {
    throw new FilmLookError(entry.file + " could not be written into " + folder + " (" + (err.code || err.message) + ").");
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const latest = loadRecord(recordFile);
  latest.files[target] = { file: entry.file, kind: entry.kind, look: entry.look, camera: entry.camera, set_version: set.version, cube_sha256: entry.cube_sha256 };
  saveRecord(recordFile, latest);
  log("NOLGIA film looks: wrote " + entry.file + " into " + folder + ".");
  return { status: "written", path: target };
}

// ------------------------------------------------------------ requests

function reopenWords(appName) {
  return (appName || "The app") + " reads its LUT folders when it starts: save, quit and reopen it";
}

// Install one look, or every look ("all"), for one camera input (default
// Rec.709). Resolves the result for the bridge; rejects with a FilmLookError
// when nothing could be done at all. `remaining()` says how many seconds the
// request has left, so it stops before it runs out.
async function install({ api, lutRoot, record, look, camera = null, appName = "", log = () => {}, remaining = null }) {
  const set = await readList(api);
  const cam = set.camera(camera);
  if (!cam) {
    throw new FilmLookError(
      "NOLGIA's film looks have no camera called " + camera + ". The list's cameras: " + set.cameras.map((c) => c.name).join(", ") + "."
    );
  }
  const all = key(look) === "all";
  const picked = all ? set.looks : [set.look(look)];
  if (!picked[0]) {
    throw new FilmLookError(
      "NOLGIA's film looks have no look called " + look + '. Ask for "all" or one of: ' +
        set.looks.filter((l) => l.kind !== "none").map((l) => l.name).join(", ") + ', or "none" for a camera\'s conversion alone.'
    );
  }
  const looks = [];
  const failed = [];
  const items = new Map();
  for (const l of picked) {
    let layout;
    try {
      layout = set.layout(cam, l);
    } catch (err) {
      if (!(err instanceof FilmLookError) || !all) throw err;
      failed.push({ lut: null, look: l.id, reason: err.message });
      continue;
    }
    for (const f of layout.files) if (!items.has(f.entry.nlut_sha256)) items.set(f.entry.nlut_sha256, f);
    looks.push({
      id: l.id,
      name: l.name,
      kind: l.kind,
      input_lut: (layout.files.find((f) => f.folder === "Technical") || {}).lut || null,
      look_lut: (layout.files.find((f) => f.folder === "Creative") || {}).lut || null,
      strength: layout.strength,
      how: layout.how,
    });
  }
  const written = [];
  const there = [];
  let stop = null;
  // One file's worst case: its link, then its download.
  const need = net.timeout + net.fileSeconds + 2;
  for (const item of items.values()) {
    const placed = (p) => ({ lut: item.lut, path: p, menu: item.menu });
    if (!stop && remaining && remaining() < need) {
      stop = "not fetched: this request ran out of time. Ask again; the files already there are not fetched again.";
    }
    if (stop) {
      failed.push({ lut: item.lut, reason: item.file + " was " + stop });
      continue;
    }
    try {
      const out = await ensure(api, set, item, { lutRoot, recordFile: record, log });
      (out.status === "there" ? there : written).push(placed(out.path));
    } catch (err) {
      if (!(err instanceof FilmLookError)) throw err;
      if (err instanceof SignedOut) stop = "not fetched: " + err.message;
      failed.push({ lut: item.lut, reason: err.message });
      log("NOLGIA film looks: " + err.message);
    }
  }
  const imported = written.concat(there).map((w) => w.lut);
  const result = {
    imported,
    kind: "lut",
    film_look: all ? "all" : picked[0].id,
    camera: cam.name,
    set_version: set.version,
    written,
    already_there: there,
    failed,
    looks,
    relaunch_needed: written.length > 0 || there.length > 0,
    note: items.size
      ? reopenWords(appName) + ", then pick each look in the Lumetri Color menus named in `looks` (Input LUT first, then Look). " +
        "The looks are installed, not put on any clip: the editor picks them."
      : looks.map((l) => l.how).join(" "),
  };
  if (failed.length) {
    result.failed_note = failed.length + " file" + (failed.length === 1 ? "" : "s") + " did not land; each says why in `failed`.";
  }
  if (items.size && !imported.length && failed.length) {
    const err = new FilmLookError(failed.map((f) => f.reason).join(" "));
    err.result = result;
    throw err;
  }
  return result;
}

// Take out every file the set wrote, and only those (the record, each file
// checked by its hash). Nothing is fetched. `lutRoots`: the LUT folders the
// host installs into; the record is a plain file anything can write, so a
// path it names is acted on only in the set's own folders under these
// (placeOf). Any other is left as it is, said in `left`, never read, and
// taken out of the record.
function remove({ record, lutRoots, appName = "", log = () => {} }) {
  if (!Array.isArray(lutRoots) || !lutRoots.length) throw new TypeError("remove needs the LUT folders the host installs into");
  const folders = setFolders(lutRoots);
  const kept = loadRecord(record);
  const removed = [];
  const left = [];
  for (const [target, info] of Object.entries(kept.files)) {
    const name = path.basename(target);
    const lut = name.replace(/\.cube$/i, "");
    const place = placeOf(folders, target);
    if (place === OUTSIDE) {
      left.push({ lut, path: target, reason: name + " is not in NOLGIA's film looks folder, so it was left as it is." });
      delete kept.files[target];
      log("NOLGIA film looks: left " + name + ": it is not in NOLGIA's film looks folder.");
      continue;
    }
    const have = place === GONE ? null : fileSha(place);
    if (have === null) {
      delete kept.files[target];
      continue;
    }
    if (have !== (info && typeof info === "object" ? info.cube_sha256 : null)) {
      left.push({ lut, path: target, reason: name + " changed since NOLGIA wrote it, so it was left as it is." });
      delete kept.files[target];
      continue;
    }
    try {
      fs.rmSync(place);
      removed.push({ lut, path: target });
      delete kept.files[target];
      log("NOLGIA film looks: removed " + name + " from " + path.dirname(place) + ".");
    } catch (err) {
      left.push({ lut, path: target, reason: path.basename(target) + " could not be removed (" + (err.code || err.message) + ")." });
    }
  }
  saveRecord(record, kept);
  return {
    kind: "lut",
    film_look: "all",
    remove: true,
    removed,
    left,
    relaunch_needed: removed.length > 0,
    note: removed.length
      ? reopenWords(appName) + ", and the removed looks leave its Lumetri Color menus."
      : "There is no file of NOLGIA's shared film looks in the LUT folders to remove (only the files this plugin wrote are ever removed).",
  };
}

module.exports = {
  net,
  FOLDERS,
  MENUS,
  RECORD_FILE,
  FilmLookError,
  FilmSet,
  cubeText,
  unpack,
  openFile,
  readList,
  install,
  remove,
  // for the person's own looks (core/ownlooks.js), which keep their record
  // and act on disk by the same rules
  DEVICE_NAME,
  OUTSIDE,
  GONE,
  placeOf,
  fileSha,
  loadRecord,
  saveRecord,
  reopenWords,
};
