// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Which camera shot each clip, and the log it was recorded in (NOL-2895).
// The rules are NOLGIA for DaVinci Resolve's (nolgia_resolve/grading/
// camera.py, NOL-2868), ported word for word where Resolve has them, with
// Premiere Pro's own signals in front of them.
//
// Each clip gets an answer: `camera` (an id of CAMERAS, one of MAKER_LUTS,
// "rec709" for a picture that is not log, or null), `found_by` (the signal,
// in words) and `sure`. An answer is sure only when the camera's own
// metadata names its log, when Premiere already converts the clip from a
// log, or when the clip's picture measures clearly as log or not and that
// leaves one camera. Anything else is not sure: it carries `choices` and
// `ask` (the clip and the choices, in words), and NOLGIA asks instead of
// guessing.
//
// The signals, in this order:
//   0. Premiere Pro's color space for the clip (getColorSpace). One a person
//      set (Override Media Color Space) or one Premiere read from the file
//      that names a log is sure. Rec. 709 says nothing: Premiere reports it
//      for any file whose log it does not read (Canon Log 3 among them).
//   1. The clip's XMP and Premiere's own metadata for it. A log named in a
//      field the camera fills (tiff:Make, tiff:Model, exif) is sure; one in a
//      field a person types (a description, a log note, the clip's name) is
//      a hint the picture must confirm.
//   2. The file's own metadata, read from its MP4 or QuickTime boxes
//      (containerFacts): the make and model, Apple's metadata keys, and Sony's
//      NonRealTimeMeta XML, which names the gamma and the primaries. Only the
//      boxes needed are read, MAX_BYTES at most.
//   3. A sidecar: the XML a Sony camera writes beside the clip.
//   4. The file name: a camera's pattern (DJI_0001.MP4, C0077.MP4, A001C002)
//      names the maker, never the gamma.
//   5. The picture (logVerdict): a log recording has no deep blacks, a low
//      top and little color for its contrast.

"use strict";

const fs = require("fs");

const MAX_BYTES = 4 * 1024 * 1024; // the most read from one file's boxes
const MAX_BOX = 512 * 1024; // the most read from one box (an XML or a text)

// The logs NOLGIA for DaVinci Resolve converts with its Color Space Transform
// (its colour.CAMERAS, in its order), by id.
const CAMERAS = {
  slog3: "Sony S-Log3 / S-Gamut3.Cine",
  logc3: "ARRI LogC3 (EI 800) / ARRI Wide Gamut 3",
  logc4: "ARRI LogC4 / ARRI Wide Gamut 4",
  vlog: "Panasonic V-Log / V-Gamut",
  clog2: "Canon Log 2 / Cinema Gamut",
  clog3: "Canon Log 3 / Cinema Gamut",
  bmdfilm5: "Blackmagic Film Gen 5 / Blackmagic Wide Gamut",
  applelog: "Apple Log / Rec.2020",
  flog: "Fujifilm F-Log / F-Gamut",
  flog2: "Fujifilm F-Log2 / F-Gamut",
  flog2c: "Fujifilm F-Log2 C / F-Gamut C",
  dlog: "DJI D-Log / D-Gamut",
  nlog: "Nikon N-Log / N-Gamut",
  slog3sg3: "Sony S-Log3 / S-Gamut3",
  log3g10: "RED Log3G10 / REDWideGamutRGB",
};
// Logs DaVinci Resolve's Color Space Transform does not have; in Resolve the
// maker's own conversion LUT takes them in.
const MAKER_LUTS = {
  dlogm: { name: "DJI D-Log M", maker: "DJI" },
  omlog400: { name: "OM System OM-Log400", maker: "OM System" },
};

// A log named in text, and its camera. Order matters: D-Log M before D-Log,
// F-Log2 C before F-Log2 before F-Log, Log C4 before LogC, Canon Log 3 and 2
// before Canon Log.
const LOG_WORDS = [
  ["dlogm", [/(?<![a-z])d-?log[\s_-]?m(?![a-z])/]],
  ["omlog400", [/om-?log/]],
  ["log3g10", [/log3g10/, /log3-g10/, /red\s?wide\s?gamut/, /redwidegamut/, /\brwg\b/]],
  ["logc4", [/log\s?-?c\s?4/, /\bawg4\b/, /arri wide gamut 4/]],
  ["logc3", [/log\s?-?c\s?3/, /logc(?![a-z]|\s?4)/, /log-c(?![a-z]|\s?4)/, /\bawg3\b/, /arri wide gamut 3/]],
  ["slog3", [/(?<![a-z])s-?log\s?3/]],
  ["vlog", [/(?<![a-z])v-?log/]],
  ["clog3", [/(?<![a-z])c-?log\s?3/, /canon\s?log\s?3/]],
  ["clog2", [/(?<![a-z])c-?log\s?2/, /canon\s?log\s?2/]],
  ["bmdfilm5", [/blackmagic design film/, /film gen\s?5/, /gen\s?5 film/, /\bbmd\s?film/, /blackmagic film/]],
  ["applelog", [/apple\s?log/]],
  ["flog2c", [/(?<![a-z])f-?log\s?2\s?c/, /(?<![a-z])f-?gamut\s?c/]],
  ["flog2", [/(?<![a-z])f-?log\s?2/]],
  ["flog", [/(?<![a-z])f-?log/]],
  ["dlog", [/(?<![a-z])d-?log/, /(?<![a-z])d-?gamut/]],
  ["nlog", [/(?<![a-z])n-?log/]],
];
// Logs and signals NOLGIA has no conversion for: refused by name, never taken
// for another.
const UNMAPPED = [
  ["Sony S-Log2", [/(?<![a-z])s-?log\s?2/]],
  ["Sony S-Log", [/(?<![a-z])s-?log(?!\s?[23])/]],
  ["Leica L-Log", [/(?<![a-z])l-?log/]],
  ["Samsung Log", [/samsung\s?log/]],
  ["REDlogFilm", [/redlog\s?film/]],
  ["Canon Log", [/canon\s?log(?!\s?[23])/, /\bc-?log(?!\s?[23])/]],
  ["HLG", [/\bhlg\b/, /hybrid\s?log/]],
  ["PQ", [/\bpq\b/, /st\.?\s?2084/]],
];
const REC709_WORDS = [/rec\.?\s?709/, /bt\.?\s?709/, /\bitu709\b/, /s-?cinetone/];

// The makers, by the words their files use for them: the name a person reads
// and the logs NOLGIA maps for them.
const MAKERS = [
  ["sony", "Sony", ["slog3", "slog3sg3"]],
  ["dji", "DJI", ["dlogm", "dlog"]],
  ["red", "RED", ["log3g10"]],
  ["blackmagic", "Blackmagic Design", ["bmdfilm5"]],
  ["canon", "Canon", ["clog3", "clog2"]],
  ["arri", "ARRI", ["logc4", "logc3"]],
  ["panasonic", "Panasonic", ["vlog"]],
  ["fujifilm", "Fujifilm", ["flog2", "flog", "flog2c"]],
  ["nikon", "Nikon", ["nlog"]],
  ["apple", "Apple", ["applelog"]],
  ["om digital", "OM System", ["omlog400"]],
  ["om system", "OM System", ["omlog400"]],
  ["olympus", "OM System", ["omlog400"]],
];
const MAKER_LOGS = new Map(MAKERS.map(([, name, logs]) => [name, logs]));
// A model that records one of its maker's logs only: DJI's Osmo cameras
// record D-Log M.
const MODEL_LOGS = [["DJI", /\bosmo\b/, "dlogm"]];

// File name patterns: the maker (a hint, never the gamma).
const NAME_PATTERNS = [
  [/^dji_\d{4}/, "DJI", "DJI_0001"],
  [/^c\d{4}\.mp4$/, "Sony", "C0001.MP4"],
  [/^c\d{4}m01\.xml$/, "Sony", "C0001M01.XML"],
];
const EXTENSIONS = [
  [".r3d", "RED"],
  [".braw", "Blackmagic Design"],
  [".ari", "ARRI"],
  [".arx", "ARRI"],
  [".crm", "Canon"],
];
const CINEMA_NAME = /^[a-z]\d{3}_?c\d{3}/; // A001C002, A001_C002: ARRI, RED, Canon and Blackmagic all name clips so

// XMP fields a camera fills from its own settings: a log named in one is
// sure. Everything else a person may have typed, so a log named there is a
// hint.
const CAMERA_FIELD = /^(tiff|exif|exifEX|aux):|^xmpDM:camera(Make|Model)$/;
// Fields that never name a camera: file paths, dates, times and IDs.
const NOT_A_CAMERA = /^(xmpMM|stRef|stEvt|stDim|stFnt|xmpTPg|xmpG|photoshop):|path|url|uri|date|time|duration|id$/i;

function find(patterns, text) {
  return patterns.some((p) => p.test(text));
}

// ["camera", id] or ["unmapped", name] for the first log a text names, else
// [null, null].
function logInText(text) {
  const low = String(text || "").toLowerCase();
  if (!low.trim()) return [null, null];
  for (const [camera, patterns] of LOG_WORDS) {
    if (find(patterns, low)) {
      if (camera === "slog3" && /s-?gamut\s?3(?![\s._-]*cine)/.test(low)) return ["camera", "slog3sg3"];
      return ["camera", camera];
    }
  }
  for (const [name, patterns] of UNMAPPED) {
    if (find(patterns, low)) return ["unmapped", name];
  }
  return [null, null];
}

function saysRec709(text) {
  return find(REC709_WORDS, String(text || "").toLowerCase());
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// [maker, its logs] for a make or a name that says one, else [null, []].
function makerOf(text) {
  const low = String(text || "").toLowerCase();
  for (const [word, name, logs] of MAKERS) {
    if (new RegExp("(?<![a-z])" + escapeRegExp(word) + "(?![a-z])").test(low)) return [name, logs];
  }
  return [null, []];
}

function label(camera) {
  if (camera === "rec709") return "Rec.709 (not log)";
  if (MAKER_LUTS[camera]) return MAKER_LUTS[camera].name;
  if (CAMERAS[camera]) return CAMERAS[camera];
  return String(camera);
}

// ------------------------------------------------------------ the file's own boxes

function textOf(buf) {
  return buf.toString("utf8").replace(/\u0000/g, "").trim();
}

// What an MP4 or QuickTime file says about its camera, from its boxes:
// {make, model, xml, keys (Apple's metadata keys), texts (user data), read:
// bytes read}. Reads the box headers and only the small boxes that carry
// metadata (moov/udta, moov/meta, uuid and xml boxes), never the media, and
// at most `limit` bytes.
function containerFacts(file, limit = MAX_BYTES) {
  const out = { make: null, model: null, xml: null, keys: {}, texts: {}, read: 0 };
  let fd;
  let size;
  try {
    size = fs.statSync(file).size;
    fd = fs.openSync(file, "r");
  } catch (err) {
    out.error = String((err && err.message) || err);
    return out;
  }
  let budget = limit;

  function readAt(at, n) {
    const buf = Buffer.alloc(Math.max(0, n));
    const got = n > 0 ? fs.readSync(fd, buf, 0, n, at) : 0;
    return buf.subarray(0, got);
  }

  function take(at, n) {
    n = Math.min(n, budget, MAX_BOX);
    if (n <= 0) return Buffer.alloc(0);
    const data = readAt(at, n);
    budget -= data.length;
    out.read += data.length;
    return data;
  }

  function header(at, end) {
    if (end - at < 8) return null;
    const head = readAt(at, 8);
    if (head.length < 8) return null;
    let length = head.readUInt32BE(0);
    const kind = head.subarray(4, 8);
    let headerSize = 8;
    if (length === 1) {
      const big = readAt(at + 8, 8);
      if (big.length < 8) return null;
      length = Number(big.readBigUInt64BE(0));
      headerSize = 16;
    } else if (length === 0) {
      length = end - at;
    }
    if (length < headerSize || at + length > end) return null;
    return { kind, at, length, headerSize };
  }

  // The boxes between start and end, read all at once (as the Python reads
  // them, so the budget counts the same).
  function boxes(start, end) {
    const list = [];
    let at = start;
    while (budget > 0) {
      const h = header(at, end);
      if (h === null) break;
      out.read += h.headerSize;
      budget -= h.headerSize;
      list.push({ kind: h.kind.toString("latin1"), a: h.at + h.headerSize, b: h.at + h.length });
      at = h.at + h.length;
    }
    return list;
  }

  const quicktimeStyle = (a) => take(a, 8).subarray(4, 8).toString("latin1") === "hdlr";

  function found(kind, a, b) {
    const data = take(a, b - a);
    const text = textOf(kind === "xml " ? data.subarray(4) : kind === "uuid" ? data.subarray(16) : data);
    if (text.includes("NonRealTimeMeta") && out.xml === null) {
      const lt = text.indexOf("<");
      out.xml = lt >= 0 ? text.slice(lt) : text;
    }
  }

  function meta(start, end, qtStyle) {
    // ISO's meta is a full box (four bytes of version and flags first); QuickTime's is not.
    if (!qtStyle) start += 4;
    const keys = [];
    for (const { kind, a, b } of boxes(start, end)) {
      if (kind === "keys") {
        const data = take(a, b - a);
        if (data.length >= 8) {
          const count = data.readUInt32BE(4);
          let p = 8;
          for (let i = 0; i < count; i++) {
            if (p + 8 > data.length) break;
            const n = data.readUInt32BE(p);
            keys.push(textOf(data.subarray(p + 8, p + n)));
            p += Math.max(n, 8);
          }
        }
      } else if (kind === "ilst") {
        for (const item of boxes(a, b)) {
          const index = Buffer.from(item.kind, "latin1").readUInt32BE(0);
          let value = null;
          for (const sub of boxes(item.a, item.b)) {
            if (sub.kind === "data") value = textOf(take(sub.a, sub.b - sub.a).subarray(8));
          }
          if (value === null) continue;
          if (index >= 1 && index <= keys.length) out.keys[keys[index - 1]] = value;
          else out.texts[item.kind] = value;
        }
      } else if (kind === "xml " || kind === "uuid") {
        found(kind, a, b);
      }
    }
  }

  function udta(start, end) {
    for (const { kind, a, b } of boxes(start, end)) {
      if (kind === "meta") {
        meta(a, b, quicktimeStyle(a));
      } else if (kind.charCodeAt(0) === 0xa9 && b - a <= 4096) {
        const data = take(a, b - a);
        let value;
        // QuickTime text: a 16-bit length and a 16-bit language, then the text; MP4 writers use a data box.
        if (data.subarray(4, 8).toString("latin1") === "data") {
          value = textOf(data.subarray(16));
        } else {
          const n = data.length >= 4 ? data.readUInt16BE(0) : 0;
          value = textOf(data.subarray(4, 4 + n));
        }
        out.texts[kind] = value;
      } else if (kind === "xml " || kind === "uuid") {
        found(kind, a, b);
      }
    }
  }

  try {
    for (const { kind, a, b } of boxes(0, size)) {
      if (kind === "moov") {
        for (const sub of boxes(a, b)) {
          if (sub.kind === "udta") udta(sub.a, sub.b);
          else if (sub.kind === "meta") meta(sub.a, sub.b, quicktimeStyle(sub.a));
          else if (sub.kind === "uuid" || sub.kind === "xml ") found(sub.kind, sub.a, sub.b);
        }
      } else if (kind === "meta") {
        meta(a, b, quicktimeStyle(a));
      } else if (kind === "uuid" || kind === "xml ") {
        found(kind, a, b);
      }
    }
  } catch (err) {
    out.error = String((err && err.message) || err);
  } finally {
    try {
      fs.closeSync(fd);
    } catch (e) {
      // closed already
    }
  }
  const keys = {};
  for (const [k, v] of Object.entries(out.keys)) keys[k.toLowerCase()] = v;
  out.make = keys["com.apple.quicktime.make"] || out.texts["\u00a9mak"] || keys.make || null;
  out.model = keys["com.apple.quicktime.model"] || out.texts["\u00a9mod"] || out.texts["\u00a9mdl"] || keys.model || null;
  if (out.xml) {
    const sony = sonyXml(out.xml);
    out.make = out.make || sony.make || null;
    out.model = out.model || sony.model || null;
  }
  return out;
}

function xmlValue(xml, name) {
  for (const pattern of [new RegExp('name="' + name + '"\\s+value="([^"]*)"'), new RegExp("<" + name + '[^>]*\\bvalue="([^"]*)"')]) {
    const m = pattern.exec(xml);
    if (m) return m[1];
  }
  return null;
}

// {make, model, gamma, primaries} from Sony's NonRealTimeMeta XML (in the
// file or its sidecar).
function sonyXml(xml) {
  const out = {};
  const text = String(xml || "");
  const m = /<Device\b[^>]*>/.exec(text);
  if (m) {
    for (const [key, attr] of [["make", "manufacturer"], ["model", "modelName"]]) {
      const v = new RegExp("\\b" + attr + '="([^"]*)"').exec(m[0]);
      if (v) out[key] = v[1];
    }
  }
  for (const [key, name] of [["gamma", "CaptureGammaEquation"], ["primaries", "CaptureColorPrimaries"]]) {
    const value = xmlValue(text, name);
    if (value) out[key] = value;
  }
  return out;
}

// [camera or ["unmapped", name], words] from Sony's gamma and primaries;
// [null, null] when they say none.
function sonyCamera(facts) {
  const gamma = String(facts.gamma || "").toLowerCase();
  const primaries = String(facts.primaries || "").toLowerCase();
  if (!gamma) return [null, null];
  const words = "CaptureGammaEquation " + facts.gamma + (facts.primaries ? ", CaptureColorPrimaries " + facts.primaries : "");
  if (gamma.includes("s-log3") || gamma.includes("slog3")) {
    if (primaries.includes("cine") || (!primaries && gamma.endsWith("cine"))) return ["slog3", words];
    if (primaries.includes("s-gamut3") || primaries.includes("sgamut3") || !primaries) return ["slog3sg3", words];
    return [["unmapped", "Sony S-Log3 with " + facts.primaries], words];
  }
  const [kind, name] = logInText(gamma);
  if (kind === "unmapped") return [["unmapped", name], words];
  if (kind === "camera") return [name, words];
  return ["rec709", words]; // Sony's picture profiles that are not log: rec709, s-cinetone, cine1 to cine4, still
}

// The camera's own sidecar next to a Sony clip (NonRealTimeMeta XML), or "".
function sonySidecar(file) {
  if (!file) return "";
  const stem = file.replace(/\.[^./\\]*$/, "");
  for (const candidate of [stem + "M01.XML", stem + ".XML", stem + "M01.xml", stem + ".xml"]) {
    let fd = null;
    try {
      fd = fs.openSync(candidate, "r");
      const buf = Buffer.alloc(MAX_BOX);
      const got = fs.readSync(fd, buf, 0, MAX_BOX, 0);
      return buf.subarray(0, got).toString("utf8");
    } catch (e) {
      continue;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
  return "";
}

function baseName(file) {
  return String(file || "").split(/[\\/]/).pop();
}

// [maker, the pattern] a file name's pattern says, else [null, null]. Never
// the gamma.
function nameHint(file, clipName = "") {
  const base = baseName(file || clipName || "").toLowerCase();
  for (const [ext, maker] of EXTENSIONS) {
    if (base.endsWith(ext)) return [maker, "a " + ext + " file"];
  }
  for (const [pattern, maker, example] of NAME_PATTERNS) {
    if (pattern.test(base)) return [maker, "named like " + example];
  }
  if (CINEMA_NAME.test(base)) return [null, "named like a cinema camera's clip (A001C002: ARRI, RED, Canon or Blackmagic)"];
  return [null, null];
}

// ------------------------------------------------------------ the answer

function isEmpty(v) {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

function answer(camera, foundBy, sure, more = {}) {
  const out = { camera, label: camera ? label(camera) : null, found_by: foundBy, sure: Boolean(sure) };
  for (const [k, v] of Object.entries(more)) if (!isEmpty(v)) out[k] = v;
  if (!out.sure && "choices" in out && !("ask" in out)) out.ask = askWords(out);
  return out;
}

function given(camera, how = "given") {
  return answer(camera, how, true);
}

// The question for a clip that is not sure: its name and its choices.
function askWords(a, clip = null) {
  const choices = (a.choices || []).map((c) => label(c) + " (" + c + ")").join(" or ");
  const n = clip || a.clip;
  const who = n ? "clip " + n + (a.name ? " (" + a.name + ")" : "") : "this clip";
  return choices ? "Which is " + who + ": " + choices + "?" : "Which camera log is " + who + "?";
}

function unmapped(name, where, found) {
  return answer(null, where, false, Object.assign({ unmapped: name }, found));
}

// Premiere Pro's own words for a color space: its `name`, else the codes it
// gives.
function spaceName(space) {
  if (!space || typeof space !== "object") return "";
  return String(space.name || "").trim();
}

// The prefix Premiere puts on its own metadata's fields, which people read
// as the column's name.
function fieldWords(key) {
  const k = String(key);
  if (/^premierePrivateProjectMetaData:/.test(k)) return "Premiere's " + k.replace(/^.*[.:]/, "");
  return "the XMP field " + k;
}

// The answer for one clip of a Premiere Pro sequence from its metadata (no
// picture). facts is what the host call reads for the clip's media:
// {name, path, color_space, original_color_space, xmp, project_metadata}.
// `options.boxes` reads the file's boxes (containerFacts), `options.sidecar`
// a Sony sidecar (sonySidecar); tests replace them. When the picture must
// decide, the answer has measure: true and is not sure.
function identifyPremiere(facts, options = {}) {
  const readBoxes = options.boxes || containerFacts;
  const readSidecar = options.sidecar || sonySidecar;
  const file = String(facts.path || "");
  const name = String(facts.name || baseName(file) || "");
  const found = { maker: null, model: null };
  const hints = []; // a log named where a person may have typed it: [camera, where]
  const signals = [];

  const makerFrom = (text, where) => {
    if (found.maker === null) {
      const [maker] = makerOf(text);
      if (maker) {
        found.maker = maker;
        signals.push(where);
      }
    }
  };

  // 0. Premiere's color space for the clip.
  const now = spaceName(facts.color_space);
  const original = spaceName(facts.original_color_space);
  const overridden = Boolean(now && original && now !== original);
  if (now) {
    const [kind, cam] = logInText(now);
    const where = overridden
      ? "Premiere's Override Media Color Space on this clip: " + now + " (the file's own: " + original + ")"
      : "Premiere reads the clip's color space as " + now;
    if (kind === "unmapped") return unmapped(cam, where, found);
    if (kind === "camera") return answer(cam, where, true, found);
    if (overridden && saysRec709(now)) return answer("rec709", where, true, found);
  }

  // 1. The clip's XMP and Premiere's own metadata.
  const xmp = facts.xmp && typeof facts.xmp === "object" ? facts.xmp : {};
  const own = facts.project_metadata && typeof facts.project_metadata === "object" ? facts.project_metadata : {};
  for (const key of ["tiff:Make", "xmpDM:cameraMake", "exif:Make"]) {
    if (xmp[key]) makerFrom(xmp[key], "the XMP field " + key + " " + xmp[key]);
  }
  for (const key of ["tiff:Model", "xmpDM:cameraModel", "exif:Model"]) {
    if (xmp[key] && found.model === null) {
      found.model = String(xmp[key]);
      makerFrom(xmp[key], "the XMP field " + key + " " + xmp[key]);
    }
  }
  for (const key of Object.keys(xmp).sort()) {
    const value = String(xmp[key] || "").trim();
    if (!value || !CAMERA_FIELD.test(key)) continue;
    const [kind, cam] = logInText(value);
    if (kind === "unmapped") return unmapped(cam, "the XMP field " + key + ": " + value, found);
    if (kind === "camera") return answer(cam, "the XMP field " + key + ": " + value, true, found);
  }
  const typed = [["the clip's name in Premiere", name]];
  for (const key of Object.keys(xmp).sort()) {
    if (!CAMERA_FIELD.test(key) && !NOT_A_CAMERA.test(key)) typed.push([fieldWords(key), xmp[key]]);
  }
  for (const key of Object.keys(own).sort()) {
    if (!NOT_A_CAMERA.test(key.replace(/^premierePrivateProjectMetaData:/, ""))) typed.push([fieldWords(key), own[key]]);
  }
  for (const [where, value] of typed) {
    const text = String(value || "").trim();
    if (!text) continue;
    const [kind, cam] = logInText(text);
    if (kind === "camera") hints.push([cam, where + " " + JSON.stringify(text)]);
  }

  // 2. The file's own boxes.
  let boxFacts = {};
  if (/\.(mp4|mov|m4v)$/i.test(file) && isFile(file)) boxFacts = readBoxes(file);
  if (boxFacts.make) makerFrom(boxFacts.make, "the file's own make " + boxFacts.make);
  if (boxFacts.model && found.model === null) {
    found.model = boxFacts.model;
    makerFrom(boxFacts.model, "the file's own model " + boxFacts.model);
  }
  if (boxFacts.xml) {
    const [cam, words] = sonyCamera(sonyXml(boxFacts.xml));
    if (Array.isArray(cam)) return unmapped(cam[1], "the file's own XML (Sony): " + words, found);
    if (cam) return answer(cam, "the file's own XML (Sony): " + words, true, found);
  }
  const items = Object.entries(boxFacts.keys || {}).concat(Object.entries(boxFacts.texts || {}));
  items.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  for (const [key, value] of items) {
    const [kind, cam] = logInText(value);
    if (kind === "unmapped") return unmapped(cam, "the file's own metadata " + key + ": " + value, found);
    if (kind === "camera") return answer(cam, "the file's own metadata " + key + ": " + value, true, found);
  }

  // 3. A Sony sidecar.
  const side = file ? readSidecar(file) : "";
  if (side) {
    const sony = sonyXml(side);
    makerFrom(sony.make || "Sony", "the sidecar XML");
    if (found.model === null && sony.model) found.model = sony.model;
    const [cam, words] = sonyCamera(sony);
    if (Array.isArray(cam)) return unmapped(cam[1], "the Sony sidecar XML: " + words, found);
    if (cam) return answer(cam, "the Sony sidecar XML: " + words, true, found);
    const low = side.toLowerCase();
    if (low.includes("s-log3") || low.includes("slog3")) return answer("slog3", "the Sony sidecar XML says S-Log3", true, found);
  }

  // 4. The file name: the maker only, and a log a person wrote into it as a hint.
  const [maker, pattern] = nameHint(file, name);
  if (maker) makerFrom(maker, "the file name, " + pattern);
  else if (pattern) signals.push("the file name is " + pattern);
  const [kind, cam] = logInText(baseName(file || name));
  if (kind === "camera") hints.unshift([cam, "the file name " + baseName(file || name)]);

  return needsPicture(found, hints, signals);
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (e) {
    return false;
  }
}

// Nothing names the log: the picture must say (logVerdict), with what the
// metadata said kept beside it.
function needsPicture(found, hints, signals) {
  const maker = found.maker;
  const logs = (MAKER_LOGS.get(maker) || []).slice();
  const modelLog = (MODEL_LOGS.find(([m, pattern]) => m === maker && found.model && pattern.test(found.model.toLowerCase())) || [])[2] || null;
  let guess;
  let choices;
  let foundBy;
  let rest = signals.slice();
  if (hints.length) {
    const [hinted, why] = hints[0];
    guess = hinted;
    choices = [hinted, "rec709"];
    foundBy = why + " names " + label(hinted);
  } else {
    guess = modelLog || (logs.length === 1 ? logs[0] : null);
    choices = (modelLog ? [modelLog] : logs).concat(["rec709"]);
    if (maker) {
      foundBy = (/^[AEIOU]/.test(maker) ? "an " : "a ") + maker + " camera" + (found.model ? " (" + found.model + ")" : "") +
        " by " + rest[0] + "; no log named in its metadata";
      rest = rest.slice(1);
    } else {
      foundBy = "no camera log named in the clip's metadata, its file or its name";
    }
  }
  if (rest.length) foundBy += " (" + rest.join("; ") + ")";
  return answer(guess, foundBy, false, Object.assign({ measure: true, choices, hint: hints.length > 0 }, found));
}

// ------------------------------------------------------------ the picture: log or not

// Resolve's thresholds, from made footage (nolgia-resolve tests/camera_footage.py:
// six scenes at five exposures, every log NOLGIA maps, read both ways a log
// file may be held, and three pictures that are not log). On it the rule
// calls no log "not log" and no picture that is not log "log", also on
// Premiere Pro's 8-bit frames; what it cannot tell, it calls unclear, and
// NOLGIA asks. nolgia-resolve docs/camera-detect.md has the numbers.
const RULE = {
  deep_black: 0.02, // darkest 1% of luma under this: not log (no log curve's black is that low)
  clipped_top: 0.985, // brightest 0.5% at the top of the range ...
  clipped_chroma: 0.22, // ... with this much color: not log
  log_floor: [0.025, 0.2],
  log_top: 0.9,
  log_chroma: [0.04, 0.09],
  chroma_for_contrast: 0.5,
  log_median: 0.6,
  dark_median: 0.03, // a dark scene: the median sits on the floor ...
  dark_chroma: 0.05, // ... with almost no color ...
  dark_floor: 0.05, // ... the floor lifted ...
  dark_top: 0.8, // ... and its lights well under the top
};

function pct(sorted, q) {
  if (!sorted.length) return 0;
  const k = (sorted.length - 1) * q;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

// The numbers the rule reads, from code values 0..1 of the clip as recorded
// (no grade): floor (the darkest 1% of Rec.709 luma), top (the brightest 0.5%
// of the largest channel), chroma (the 90th percentile of max minus min among
// pixels of luma 0.1 to 0.9, 0 when they are under 2% of the picture),
// contrast (luma, 95th minus 5th percentile) and median (luma).
function pictureStats(pixels) {
  const n = pixels.length;
  const luma = new Float64Array(n);
  const tops = new Float64Array(n);
  const chroma = [];
  for (let i = 0; i < n; i++) {
    const [r, g, b] = pixels[i];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luma[i] = y;
    tops[i] = Math.max(r, g, b);
    if (y > 0.1 && y < 0.9) chroma.push(Math.max(r, g, b) - Math.min(r, g, b));
  }
  luma.sort();
  tops.sort();
  const c = Float64Array.from(chroma).sort();
  return {
    floor: pct(luma, 0.01),
    top: pct(tops, 0.995),
    chroma: c.length >= 0.02 * Math.max(1, n) ? pct(c, 0.9) : 0,
    contrast: pct(luma, 0.95) - pct(luma, 0.05),
    median: pct(luma, 0.5),
    pixels: n,
  };
}

const f3 = (v) => v.toFixed(3);

// ["log" | "not log" | "unclear", why] for pictureStats.
function logVerdict(s, rule = RULE) {
  const nums = "darkest " + f3(s.floor) + ", top " + f3(s.top) + ", color " + f3(s.chroma) + ", contrast " + f3(s.contrast);
  if (s.floor < rule.deep_black) {
    return ["not log", "its darkest pixels reach " + f3(s.floor) + ", deeper than any log curve's black (" + nums + ")"];
  }
  if (s.top >= rule.clipped_top && s.chroma >= rule.clipped_chroma) {
    return ["not log", "it reaches the top of the range with strong color, as a log recording does not (" + nums + ")"];
  }
  const [lo, hi] = rule.log_floor;
  if (lo <= s.floor && s.floor <= hi && s.top <= rule.log_top) {
    if (s.median <= s.floor + rule.dark_median && s.chroma <= rule.dark_chroma && s.floor >= rule.dark_floor && s.top <= rule.dark_top) {
      return ["log", "a dark picture whose blacks sit lifted at " + f3(s.floor) + ", as a log curve's do (" + nums + ")"];
    }
    const [cLo, cHi] = rule.log_chroma;
    if (cLo <= s.chroma && s.chroma <= cHi && s.chroma <= rule.chroma_for_contrast * s.contrast && s.median <= rule.log_median) {
      return ["log", "lifted blacks, a low top and little color for its contrast, as a log recording has (" + nums + ")"];
    }
  }
  return ["unclear", "the picture could be either (" + nums + ")"];
}

// The answer once the picture is measured (verdict from logVerdict).
function decide(a, verdict, why, bars = false) {
  const out = Object.assign({}, a);
  delete out.measure;
  out.measured = { verdict, why };
  const choices = (a.choices || []).filter((c) => c !== "rec709");
  if (verdict === "not log") {
    if (a.hint) {
      Object.assign(out, { sure: false, ask: null, found_by: a.found_by + "; but the picture measures as not log: " + why });
    } else {
      Object.assign(out, {
        camera: "rec709", label: label("rec709"), sure: true, choices: null, ask: null,
        found_by: a.found_by + "; the picture measures as not log: " + why,
      });
    }
  } else if (verdict === "log" && choices.length === 1 && bars && !a.hint) {
    // A Rec.709 picture's own black, crushed at two edges, looks like bars,
    // and what is left of it can measure as log (2 of 270 made pictures in
    // Resolve's test): then the picture alone never settles a log, and the
    // clip is asked about with its choices, Rec.709 among them.
    Object.assign(out, {
      sure: false, ask: null,
      found_by: a.found_by + "; the picture measures as log (" + why + "), but black bars were left out of it, so the picture alone does not settle it",
    });
  } else if (verdict === "log" && choices.length === 1) {
    const cam = choices[0];
    Object.assign(out, {
      camera: cam, label: label(cam), sure: true, choices: null, ask: null,
      found_by: a.found_by + "; the picture measures as log: " + why,
    });
  } else if (verdict === "log") {
    Object.assign(out, {
      sure: false,
      choices: choices.length ? choices : Object.keys(CAMERAS).concat(Object.keys(MAKER_LUTS)),
      found_by: a.found_by + "; the picture measures as log (" + why + "), and " +
        (choices.length ? "the maker has more than one log" : "no maker is known"),
      ask: null,
    });
  } else {
    Object.assign(out, { sure: false, found_by: a.found_by + "; " + why, ask: null });
  }
  for (const k of Object.keys(out)) if (out[k] === null || out[k] === undefined) delete out[k];
  delete out.hint;
  if (!out.sure) out.ask = askWords(out);
  return out;
}

// ------------------------------------------------------------ Premiere Pro's own list

// The entry of Premiere Pro's Override Media Color Space list for a camera:
// the first name in `names` that names that log, else null.
function overrideFor(camera, names) {
  if (!camera || camera === "rec709") {
    return (names || []).find((n) => /^rec\.?\s?709$/i.test(String(n).trim())) || null;
  }
  for (const name of names || []) {
    const [kind, cam] = logInText(name);
    if (kind === "camera" && cam === camera) return String(name);
  }
  return null;
}

// A camera answer as a clip's result fields, as NOLGIA for DaVinci Resolve
// gives them: camera, camera_found_by, camera_sure, and what more it has.
function cameraFields(a) {
  const out = { camera: a.camera || null, camera_found_by: a.found_by, camera_sure: Boolean(a.sure) };
  for (const key of ["label", "maker", "model", "unmapped", "choices", "ask", "measured"]) {
    if (!isEmpty(a[key])) out["camera_" + key] = a[key];
  }
  return out;
}

module.exports = {
  MAX_BYTES,
  CAMERAS,
  MAKER_LUTS,
  RULE,
  logInText,
  saysRec709,
  makerOf,
  label,
  containerFacts,
  sonyXml,
  sonyCamera,
  sonySidecar,
  nameHint,
  answer,
  given,
  askWords,
  identifyPremiere,
  needsPicture,
  pictureStats,
  logVerdict,
  decide,
  overrideFor,
  cameraFields,
};
