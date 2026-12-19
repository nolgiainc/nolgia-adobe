// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The person's own looks (NOL-2892, the Premiere Pro and After Effects part
// of NOL-2862): a .cube LUT on this computer, copied into the folder Lumetri
// Color reads, so it sits in Lumetri's menus beside NOLGIA's own looks. Premiere's
// scripting cannot put a LUT on a clip, so this installs; the person picks it.
//
// Each file is read whole before it is copied, by the same checks as NOLGIA
// for DaVinci Resolve (nolgia_resolve/grading/userluts.py check_cube, with
// the same words): a 1D LUT, a 3D LUT with a 1D shaper before it, a size line
// that is missing or outside 2 to 129, rows that are not three numbers or not
// points^3 of them, and values that are not numbers are refused by name, with
// the reason.
//
// Made for picks the folder, the way the shared film looks place their files
// (core/filmlooks.js):
//
//   a look for a Rec.709 picture   Creative: Creative > Look
//   a camera log LUT               Technical: Basic Correction > Input LUT
//
// read from the file's header, title or name the way the Resolve plugin
// reads it (detect_input), or given by the person (`made_for`).
//
// The copy keeps the file's own name and is never written over a file NOLGIA
// did not copy there: a LUT the person put in the folder, one of NOLGIA's
// shared film looks, a color preset. What was copied is kept in a record
// (own-looks.json in NOLGIA's Adobe folder, shared by Premiere Pro and After
// Effects): each copy's path and the SHA-256 of what was written, as the
// shared film looks keep theirs. Remove takes out only a copy that is still
// exactly what NOLGIA wrote, and never the person's own file it came from.
// The record is a plain file anything can write, so a path it names is acted
// on only directly in Creative or Technical under the LUT folder the host
// installs into (filmlooks.placeOf), and anything else is left and never read.

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const filmlooks = require("./filmlooks");

const { OUTSIDE, GONE, placeOf, fileSha, loadRecord, saveRecord, DEVICE_NAME } = filmlooks;

const RECORD_FILE = "own-looks.json";
const MAX_POINTS = 129; // LUT_3D_SIZE NOLGIA reads, at most (a 129 point cube is 2.1 million rows)
const MAX_BYTES = 120 * 1024 * 1024; // a .cube larger than this is not read at all
const MAX_FILES = 50; // files in one import
const MADE_FOR = ["rec709", "log"];
const FOLDER_FOR = { rec709: "Creative", log: "Technical" };
const MENU_FOR = { Creative: "Lumetri Color > Creative > Look", Technical: "Lumetri Color > Basic Correction > Input LUT" };
const SHORT_MENU = { Creative: "Look", Technical: "Input LUT" };

class OwnLookError extends Error {
  constructor(message, result = null) {
    super(message);
    this.name = "OwnLookError";
    this.result = result;
  }
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// ------------------------------------------------------------ the file's name

// Why the file's own name cannot be the copy's name in a LUT folder, on
// Windows and on macOS, or null. Lumetri lists a file by its name without
// .cube, so the name is kept exactly as it is.
function nameProblem(name) {
  if (typeof name !== "string" || !/\.cube$/i.test(name)) return "it is not a .cube file";
  const stem = name.slice(0, -".cube".length);
  if (!stem) return "it has no name before .cube";
  if (name.length > 150) return "its name is longer than 150 characters: rename it, then import it again";
  const bad = /[<>:"/\\|?*\x00-\x1f]/.exec(name);
  if (bad) {
    const shown = bad[0] < " " ? "a control character" : bad[0];
    return "its name has " + shown + ", which a LUT folder cannot hold: rename it, then import it again";
  }
  if (stem.startsWith(".")) return "its name starts with a dot, which hides it: rename it, then import it again";
  if (/[ .]$/.test(stem)) return "its name ends in a space or a dot before .cube, which Windows drops: rename it, then import it again";
  if (DEVICE_NAME.test(stem.split(".")[0].replace(/ +$/, ""))) {
    return "its name is one Windows keeps for a device: rename it, then import it again";
  }
  return null;
}

const nameOk = (name) => nameProblem(name) === null;

// ------------------------------------------------------------ the check

const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

// Read a whole .cube before it is copied: { facts } for a 3D LUT NOLGIA can
// use, else { why } in words. facts: points (LUT_3D_SIZE), rows, title,
// domain [min, max], header (the lines before the first row, for Made for).
// The same rules and words as NOLGIA for DaVinci Resolve's check_cube.
function checkCube(data) {
  if (data.length > MAX_BYTES) {
    return { why: "it is " + Math.floor(data.length / 1048576) + " MB, larger than a LUT NOLGIA reads (" + MAX_BYTES / 1048576 + " MB)" };
  }
  const text = data.toString("latin1");
  let size1 = null;
  let size3 = null;
  let rows = 0;
  let title = "";
  let lo = [0, 0, 0];
  let hi = [1, 1, 1];
  const header = [];
  let at = 0;
  for (let number = 1; at <= text.length; number++) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    const line = text.slice(at, end).trim();
    at = end + 1;
    if (!line) continue;
    if (line.includes("\0")) return { why: "it is not a text file" };
    if (line[0] === "#") {
      if (!rows && header.length < 64) header.push(line);
      continue;
    }
    const first = line[0];
    if ((first >= "0" && first <= "9") || first === "-" || first === "+" || first === ".") {
      const parts = line.split(/\s+/);
      if (parts.length !== 3) return { why: "line " + number + " has " + parts.length + " numbers where a LUT row has 3" };
      for (const p of parts) {
        if (!NUMBER.test(p)) return { why: "line " + number + " is not three numbers" };
        if (!Number.isFinite(Number(p))) return { why: "line " + number + " has a number that is not finite" };
      }
      rows++;
      continue;
    }
    const words = line.split(/\s+/);
    const key = words[0].toUpperCase();
    if (!rows && header.length < 64) header.push(line);
    const bad = () => ({ why: "its " + words[0] + " line (line " + number + ") does not hold what a .cube needs there" });
    const whole = (w) => (/^[-+]?\d+$/.test(w || "") ? parseInt(w, 10) : NaN);
    const real = (w) => (NUMBER.test(w || "") ? Number(w) : NaN);
    if (key === "LUT_3D_SIZE") {
      size3 = whole(words[1]);
      if (Number.isNaN(size3)) return bad();
    } else if (key === "LUT_1D_SIZE") {
      size1 = whole(words[1]);
      if (Number.isNaN(size1)) return bad();
    } else if (key === "DOMAIN_MIN" || key === "DOMAIN_MAX") {
      const v = words.slice(1, 4).map(real);
      if (v.some(Number.isNaN)) return bad();
      if (key === "DOMAIN_MIN") lo = v;
      else hi = v;
    } else if (key === "LUT_3D_INPUT_RANGE") {
      const a = real(words[1]);
      const b = real(words[2]);
      if (Number.isNaN(a) || Number.isNaN(b)) return bad();
      lo = [a, a, a];
      hi = [b, b, b];
    } else if (key === "TITLE") {
      title = Buffer.from(words.slice(1).join(" "), "latin1").toString("utf8").replace(/^"+|"+$/g, "");
    }
  }
  if (size1 !== null && size3 === null) {
    return { why: "it is a 1D LUT (LUT_1D_SIZE " + size1 + "): one curve for each channel. The look list takes 3D LUTs (LUT_3D_SIZE)" };
  }
  if (size1 !== null) return { why: "it is a 3D LUT with a 1D shaper LUT before it, which NOLGIA does not read yet" };
  if (size3 === null) return { why: "it has no LUT_3D_SIZE line, so it is not a 3D LUT in the .cube format" };
  if (!(size3 >= 2 && size3 <= MAX_POINTS)) return { why: "its LUT_3D_SIZE is " + size3 + ": NOLGIA reads 2 to " + MAX_POINTS + " points a side" };
  if (rows !== size3 ** 3) return { why: "it has " + rows + " rows of numbers where a " + size3 + " point 3D LUT has " + size3 ** 3 };
  if (lo.length !== 3 || hi.length !== 3 || lo.some((a, i) => !(hi[i] > a))) return { why: "its DOMAIN_MAX is not above its DOMAIN_MIN" };
  return { facts: { points: size3, rows, title, domain: [lo, hi], header: header.join("\n").slice(0, 4096) } };
}

// ------------------------------------------------------------ Made for

// What a LUT takes in, read the way NOLGIA for DaVinci Resolve reads it
// (userluts.py KEYS and detect_input), in its order. Every input but Rec.709
// is a log here: Lumetri has one place for a LUT that takes a log picture.
const KEYS = [
  ["cineon", [/input:\s*cineon/, /cineon/]],
  ["logc4", [/logc4/, /log\s?c4/, /awg4/]],
  ["logc3", [/logc3/, /log\s?c3/, /logc/, /log-c/, /alexa/]],
  ["slog3sg3", [/s-?log3[\s_/-]*s-?gamut3(?![\s._-]*cine)/]],
  ["slog3", [/s-?log3/]],
  ["log3g10", [/log3g10/]],
  ["vlog", [/v-?log/]],
  ["clog3", [/c-?log\s?3/, /canon\s?log\s?3/, /canonlog3/]],
  ["clog2", [/c-?log\s?2/, /canon\s?log\s?2/, /canonlog2/]],
  ["bmdfilm5", [/gen\s?5 film/, /film gen\s?5/, /gen5/, /generation 5/]],
  ["applelog", [/apple\s?log/]],
  ["flog2c", [/f-?log\s?2\s?c/, /flog2c/]],
  ["flog2", [/f-?log\s?2/, /flog2/]],
  ["otherlog", [/d-?log\s?m/, /dlogm/, /redlog/, /\bhlg\b/, /\bpq\b/, /st\s?2084/, /blackmagic .*film/, /\bbmd .*film/, /\bfilm to (video|rec|extended)/]],
  ["flog", [/f-?log/]],
  ["dlog", [/d-?log/]],
  ["nlog", [/n-?log/]],
  ["acescct", [/acescct/]],
  ["dwg", [/davinci\s?wide\s?gamut/, /dwg/, /davinci intermediate/]],
];

// { made_for: "rec709" | "log", input, found_by } from the file's name and
// the lines before its first row.
function madeForOf(name, header) {
  const sources = [];
  const m = /input\s*:\s*([^\n]+)/i.exec(header);
  if (m) sources.push(["its header", m[1]]);
  for (const key of ["TITLE", "BMD_TITLE"]) {
    const t = new RegExp(key + '\\s+"?([^"\\n]+)').exec(header);
    if (t) sources.push(["its title", t[1]]);
  }
  sources.push(["its file name", String(name).replace(/\.cube$/i, "")]);
  sources.push(["its comments", header]);
  for (const [how, text] of sources) {
    const low = text.toLowerCase();
    // "X to Y": only the part before " to " names the input
    const part = how === "its comments" ? low : text.split(/\s(?:to|2)\s|to(?=[A-Z0-9])/)[0].toLowerCase();
    for (const [input, patterns] of KEYS) {
      if (patterns.some((p) => p.test(part))) return { made_for: "log", input, found_by: how };
    }
    if (how !== "its comments" && /(?<![a-z])log(?![a-z])/.test(part)) return { made_for: "log", input: "otherlog", found_by: how };
    if (how !== "its comments" && /rec\.?\s?709|bt\.?709|\b709\b/.test(part)) return { made_for: "rec709", input: "rec709", found_by: how };
  }
  return { made_for: "rec709", input: "rec709", found_by: "assumed: nothing in the LUT names a log input, so it is taken as a Rec.709 look" };
}

// ------------------------------------------------------------ on disk

const lutOf = (file) => file.replace(/\.cube$/i, "");
const folders = (lutRoot) => ["Creative", "Technical"].map((f) => path.join(path.resolve(lutRoot), f));

// A path as a person pastes it or a dialog gives it: quotes and spaces
// around it gone, ~ at its start the home folder.
function cleanPath(text) {
  let p = String(text || "").trim().replace(/^["']+|["']+$/g, "").trim();
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(1));
  return p;
}

// Copy one file in: { status: "written" | "replaced" | "there", ... } or
// { refused: why }.
function importOne(given, { madeFor, lutRoot, record, log }) {
  const source = cleanPath(given);
  const name = path.basename(source);
  const refuse = (why) => ({ refused: { path: source, file: name || source, reason: (name || source) + ": " + why + "." } });
  if (!source || !path.isAbsolute(source)) return refuse("give the file's whole path, from the drive or the top folder");
  if (!/\.cube$/i.test(name)) return refuse("it is not a .cube file");
  let stat;
  try {
    stat = fs.statSync(source);
  } catch (err) {
    return refuse(err.code === "ENOENT" || err.code === "ENOTDIR" ? "there is no such file on this computer" : "it could not be read (" + (err.code || err.message) + ")");
  }
  if (stat.isDirectory()) return refuse("it is a folder: pick the .cube files in it");
  if (!stat.isFile()) return refuse("it is not a file");
  if (stat.size > MAX_BYTES) return refuse("it is " + Math.floor(stat.size / 1048576) + " MB, larger than a LUT NOLGIA reads (" + MAX_BYTES / 1048576 + " MB)");
  let data;
  try {
    data = fs.readFileSync(source);
  } catch (err) {
    return refuse("it could not be read (" + (err.code || err.message) + ")");
  }
  const checked = checkCube(data);
  if (checked.why) return refuse(checked.why);
  const problem = nameProblem(name);
  if (problem) return refuse(problem);

  const found = madeFor ? { made_for: madeFor, input: madeFor, found_by: "your choice" } : madeForOf(name, checked.facts.header);
  const folder = FOLDER_FOR[found.made_for];
  const dir = path.join(path.resolve(lutRoot), folder);
  const target = path.join(dir, name);
  const sum = sha256(data);
  const placed = { lut: lutOf(name), file: name, path: target, folder, menu: MENU_FOR[folder], made_for: found.made_for, made_for_found_by: found.found_by, points: checked.facts.points };
  if (found.input !== found.made_for) placed.input = found.input;

  const place = placeOf(folders(lutRoot), target, nameOk);
  if (place === OUTSIDE) {
    return refuse(name + " is in " + folder + " as something other than a plain file, so it was left as it is");
  }
  const have = place === GONE ? null : fileSha(place);
  const own = loadRecord(record);
  const mine = (p, h) => Boolean(own.files[p] && h && own.files[p].cube_sha256 === h);
  if (have === sum) {
    // Already there, byte for byte: NOLGIA's copy, or the person's own.
    return Object.assign({ status: "there" }, placed, mine(target, have) ? {} : { not_nolgias: true });
  }
  if (have !== null && !mine(target, have)) {
    return refuse(
      "a file named " + name + " is already in " + folder + ", and NOLGIA did not copy it there, so it was left as it is. " +
        "Rename your file, then import it again"
    );
  }
  const temp = target + ".part-" + process.pid;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, target);
  } catch (err) {
    return refuse("it could not be copied into " + dir + " (" + (err.code || err.message) + ")");
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const latest = loadRecord(record);
  latest.files[target] = { file: name, made_for: found.made_for, from: source, cube_sha256: sum, imported_at: new Date().toISOString() };
  // The same file imported for the other place moves: NOLGIA's own copy
  // there goes, if it is still what NOLGIA wrote.
  const other = path.join(path.resolve(lutRoot), folder === "Creative" ? "Technical" : "Creative", name);
  let moved = false;
  if (latest.files[other]) {
    const there = placeOf(folders(lutRoot), other, nameOk);
    if (there !== OUTSIDE && there !== GONE && fileSha(there) === latest.files[other].cube_sha256) {
      try {
        fs.rmSync(there);
        moved = true;
      } catch (err) {
        // left: it still shows in the other menu, and Remove can take it later
      }
    }
    if (moved || there === GONE) delete latest.files[other];
  }
  saveRecord(record, latest);
  log("Your looks: copied " + name + " into " + dir + ".");
  return Object.assign({ status: have === null ? "written" : "replaced" }, placed, moved ? { moved_from: SHORT_MENU[folder === "Creative" ? "Technical" : "Creative"] } : {});
}

// Import one or more .cube files. Resolves the result; rejects with an
// OwnLookError (its `result` attached) when no file could be imported.
function importLooks({ paths, madeFor = null, lutRoot, record, appName = "", log = () => {} }) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === "string" && p.trim());
  const written = [];
  const there = [];
  const refused = [];
  const seen = new Set();
  for (const given of list.slice(0, MAX_FILES)) {
    const key = process.platform === "win32" ? cleanPath(given).toLowerCase() : cleanPath(given);
    if (seen.has(key)) continue;
    seen.add(key);
    const out = importOne(given, { madeFor, lutRoot, record, log });
    if (out.refused) refused.push(out.refused);
    else (out.status === "there" ? there : written).push(out);
  }
  for (const given of list.slice(MAX_FILES)) {
    const name = path.basename(cleanPath(given));
    refused.push({ path: cleanPath(given), file: name, reason: name + ": not imported, since one import takes at most " + MAX_FILES + " files." });
  }
  const placed = written.concat(there);
  const result = {
    kind: "lut",
    imported: placed.map((p) => p.lut),
    written,
    already_there: there,
    refused,
    relaunch_needed: written.length > 0,
    note: placed.length
      ? (written.length ? filmlooks.reopenWords(appName) + ", then pick " : "Pick ") +
        placed.map((p) => p.lut + " in " + p.menu).join(", ") +
        ". The looks are installed, not put on any clip: the editor picks them. Your own files stay where they are; NOLGIA copied them."
      : "Nothing was imported.",
  };
  if (refused.length && placed.length) {
    result.refused_note = refused.length + " file" + (refused.length === 1 ? " was" : "s were") + " not imported; each says why in `refused`.";
  }
  if (!placed.length) {
    throw new OwnLookError(
      list.length ? "Nothing was imported. " + refused.map((r) => r.reason).join(" ") : "Nothing was imported: no file was picked.",
      result
    );
  }
  return result;
}

// The looks NOLGIA copied in that are still there, for the panel: the
// record's entries whose copy is in its folder. No file is read for its hash
// here; Remove checks that.
function listLooks({ lutRoot, record }) {
  const out = [];
  for (const [target, info] of Object.entries(loadRecord(record).files)) {
    const place = placeOf(folders(lutRoot), target, nameOk);
    if (place === OUTSIDE || place === GONE) continue;
    const folder = path.basename(path.dirname(place));
    out.push({ lut: lutOf(path.basename(place)), file: path.basename(place), folder, menu: SHORT_MENU[folder], made_for: info && info.made_for === "log" ? "log" : "rec709" });
  }
  return out.sort((a, b) => a.lut.localeCompare(b.lut));
}

// Take out NOLGIA's copy of one look (its name as Lumetri lists it, or its
// file name), or of every look ("all"): only a copy that is still exactly
// what NOLGIA wrote, never the person's own file it came from.
function removeLooks({ which, lutRoot, record, appName = "", log = () => {} }) {
  const all = String(which).trim().toLowerCase() === "all";
  const want = lutOf(String(which).trim()).toLowerCase();
  const kept = loadRecord(record);
  const matches = Object.entries(kept.files).filter(([target]) => all || lutOf(path.basename(target)).toLowerCase() === want);
  if (!all && !matches.length) {
    const names = listLooks({ lutRoot, record }).map((l) => l.lut);
    throw new OwnLookError(
      "NOLGIA has not imported a look called " + String(which).trim() + "." +
        (names.length ? " The looks NOLGIA imported: " + names.join(", ") + "." : " NOLGIA has not imported any look here.")
    );
  }
  const removed = [];
  const left = [];
  for (const [target, info] of matches) {
    const name = path.basename(target);
    const lut = lutOf(name);
    const place = placeOf(folders(lutRoot), target, nameOk);
    if (place === OUTSIDE) {
      left.push({ lut, path: target, reason: name + " is not in Lumetri's LUT folders, so it was left as it is." });
      delete kept.files[target];
      continue;
    }
    const have = place === GONE ? null : fileSha(place);
    if (have === null) {
      delete kept.files[target];
      continue;
    }
    if (have !== (info && typeof info === "object" ? info.cube_sha256 : null)) {
      left.push({ lut, path: target, reason: name + " changed since NOLGIA copied it, so it was left as it is." });
      delete kept.files[target];
      continue;
    }
    try {
      fs.rmSync(place);
      removed.push({ lut, path: target, menu: SHORT_MENU[path.basename(path.dirname(place))] });
      delete kept.files[target];
      log("Your looks: removed NOLGIA's copy of " + name + " from " + path.dirname(place) + ".");
    } catch (err) {
      left.push({ lut, path: target, reason: name + " could not be removed (" + (err.code || err.message) + ")." });
    }
  }
  saveRecord(record, kept);
  return {
    kind: "lut",
    remove_lut: all ? "all" : String(which).trim(),
    removed,
    left,
    relaunch_needed: removed.length > 0,
    note: removed.length
      ? filmlooks.reopenWords(appName) + ", and the removed looks leave its Lumetri Color menus. Only NOLGIA's copies were removed; your own files stay where they are."
      : all
        ? "There is no look NOLGIA imported in the LUT folders to remove."
        : "Nothing was removed.",
  };
}

module.exports = {
  RECORD_FILE,
  MAX_POINTS,
  MAX_BYTES,
  MAX_FILES,
  MADE_FOR,
  MENU_FOR,
  OwnLookError,
  checkCube,
  madeForOf,
  nameProblem,
  importLooks,
  listLooks,
  removeLooks,
};
