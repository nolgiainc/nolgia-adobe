// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Command kinds, argument checks, result shaping and the activity list.
//
// The wire format is the one in nolgia-api docs/design/bridge.md.

"use strict";

const { parseTime, cutText } = require("./util");

// Every kind this plugin implements, in the order the spec lists them. The
// plugin advertises these in `capabilities`, plus the kinds only some apps
// have (APP_KINDS).
const CAPABILITIES = ["info", "run", "preview", "import_asset", "export", "save", "open", "dit"];
const APP_KINDS = { premiere: ["transcribe", "grade", "grade_ref", "pauses", "sync", "place"] };

// The kinds `app` (an entry of index.APPS) advertises.
function capabilitiesFor(app) {
  return CAPABILITIES.concat(APP_KINDS[app && app.app] || []);
}

const DEFAULT_TIMEOUT = 120;
// The API takes at most 1 MB (2**20 bytes) of result JSON, measured after it
// re-encodes the result. Stay a little under so a result never lands at 413.
const MAX_RESULT_BYTES = 1000 * 1000;
const MAX_ERROR_CHARS = 64 * 1024;
// The API refuses a result that arrives at or after expires_at, so the plugin
// stops waiting (for approval, or for code to finish) a little before that.
const RESULT_MARGIN = 3;

// What `preview` and `export` call the thing they show, per app. `camera`
// is accepted everywhere too, because the MCP preview tool sends that name.
const VIEW_ARG = { after_effects: "comp", premiere: "sequence", illustrator: "artboard" };
const IMPORT_AS = { after_effects: ["footage", "layer"], premiere: ["clip"], illustrator: ["embed", "link"] };
// Apps whose Lumetri Color reads the shared Adobe LUT folders, so
// import_asset can install a NOLGIA color preset, or NOLGIA's shared film
// looks, as .cube files there.
const LUT_APPS = ["premiere", "after_effects"];
const PRESET_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APPLY_TO = ["current", "selected", "current_track", "all"];
const TRANSCRIBE_CLIPS = ["selected", "sequence"];
const TRANSCRIBE_ENGINES = ["auto", "premiere", "nolgia"];
const MAX_TRANSCRIBE_CLIPS = 200;
// `grade` in Premiere Pro: each clip's camera (inspect). NOLGIA for DaVinci
// Resolve's other actions grade there; in Premiere the Log grade workflow
// grades with Lumetri Color through `run`.
const GRADE_ACTIONS = ["looks", "inspect", "apply", "look", "fx"];
const GRADE_CLIPS = ["all", "selected", "current"];
const MAX_GRADE_CLIPS = 500;
// `grade_ref` in Premiere Pro: the clips matched to reference pictures on
// Lumetri Color's Basic Correction (refmatch.js), as NOLGIA for DaVinci
// Resolve's grade with `reference` (its own kind there too).
const GRADE_REF_ACTIONS = ["apply", "inspect"];
const MAX_REFERENCES = 12;
const MAX_LEFT_PAUSES = 500;

// A command failed. The message is shown to the agent and the person;
// `cause` is NOLGIA's error behind it, when there is one, for the log.
class CommandError extends Error {
  constructor(message, result = null, cause = null) {
    super(message);
    this.name = "CommandError";
    this.result = result;
    this.cause = cause;
  }
}

class Command {
  constructor(data, receivedAt = null) {
    this.raw = data;
    this.id = String(data.id || "");
    this.kind = String(data.kind || "");
    this.args = data.args && typeof data.args === "object" && !Array.isArray(data.args) ? data.args : {};
    this.caller = String(data.caller || "");
    this.receivedAt = receivedAt !== null ? receivedAt : monotonic();
    this.timeout = Command.timeoutOf(data);
  }

  // Seconds this command may take, measured from when we got it. Uses the
  // server's own clock (expires_at minus claimed_at or created_at) so a
  // skewed clock on this computer does not matter.
  static timeoutOf(data) {
    const expires = parseTime(data.expires_at);
    const start = parseTime(data.claimed_at) || parseTime(data.created_at);
    if (expires !== null && start !== null) {
      const seconds = (expires - start) / 1000;
      if (seconds > 0) return seconds;
    }
    const seconds = data.timeout_seconds;
    if (typeof seconds === "number" && seconds > 0) return seconds;
    return DEFAULT_TIMEOUT;
  }

  // When the API stops accepting a result, on our monotonic clock (seconds).
  get expires() {
    return this.receivedAt + this.timeout;
  }

  // When to give up so the failure still reaches the API in time.
  get deadline() {
    return this.expires - Math.min(RESULT_MARGIN, this.timeout * 0.25);
  }

  remaining(now = null) {
    return this.deadline - (now === null ? monotonic() : now);
  }

  get callerLabel() {
    return { agent: "NOLGIA Agent", user: "you" }[this.caller] || this.caller || "NOLGIA";
  }

  // Who is asking, at the start of a sentence: "Your agent wants to ...".
  get requester() {
    return { agent: "Your NOLGIA Agent", user: "Your agent" }[this.caller] || "NOLGIA";
  }
}

function monotonic() {
  const [s, ns] = process.hrtime();
  return s + ns / 1e9;
}

function isInt(value) {
  return typeof value === "number" && Number.isInteger(value);
}

function intArg(args, key, { low = null, high = null, required = false } = {}) {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new CommandError("`" + key + "` is required.");
    return null;
  }
  if (typeof value === "boolean" || !isInt(value)) throw new CommandError("`" + key + "` must be a whole number.");
  if (low !== null && value < low) throw new CommandError("`" + key + "` must be at least " + low + ".");
  if (high !== null && value > high) throw new CommandError("`" + key + "` must be at most " + high + ".");
  return value;
}

function strArg(args, key, { required = false, choices = null } = {}) {
  const value = args[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new CommandError("`" + key + "` is required.");
    return null;
  }
  if (typeof value !== "string") throw new CommandError("`" + key + "` must be text.");
  if (choices && !choices.includes(value)) {
    throw new CommandError("`" + key + "` must be one of: " + choices.join(", ") + ".");
  }
  return value;
}

const FRAMES_HELP = '`frames` must be a frame number or a range like "0-120".';

// `frames` for export: 12, "12", "0-120", [0, 120] or {"start":0,"end":120}.
// Returns [start, end] or null.
function parseFrames(value) {
  if (value === undefined || value === null || value === "") return null;
  let start = null;
  let end = null;
  if (typeof value === "boolean") throw new CommandError(FRAMES_HELP);
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new CommandError(FRAMES_HELP);
    start = end = value;
  } else if (typeof value === "string") {
    const text = value.trim();
    const m = /^(-?\d+)\s*(?:-\s*(-?\d+))?$/.exec(text);
    if (!m) throw new CommandError(FRAMES_HELP);
    start = Number(m[1]);
    end = m[2] !== undefined ? Number(m[2]) : start;
  } else if (Array.isArray(value) && (value.length === 1 || value.length === 2)) {
    start = Number(value[0]);
    end = Number(value[value.length - 1]);
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw new CommandError(FRAMES_HELP);
  } else if (value && typeof value === "object" && "start" in value) {
    start = Number(value.start);
    end = "end" in value ? Number(value.end) : start;
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw new CommandError(FRAMES_HELP);
  } else {
    throw new CommandError(FRAMES_HELP);
  }
  if (end < start) throw new CommandError("`frames` ends before it starts.");
  return [start, end];
}

// Check and normalise a command's args for `app` (an entry of index.APPS).
// Throws CommandError.
function validate(app, kind, args) {
  const kinds = capabilitiesFor(app);
  if (!kinds.includes(kind)) {
    throw new CommandError(
      "This NOLGIA plugin for " + app.name + ' cannot do "' + kind + '". It can do: ' + kinds.join(", ") +
        ". Updating the plugin may add it."
    );
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new CommandError("`args` must be an object.");
  const out = {};
  const view = VIEW_ARG[app.app];
  if (kind === "run") {
    const language = String(strArg(args, "language") || "extendscript").toLowerCase();
    if (language !== "extendscript") {
      throw new CommandError(app.name + " runs ExtendScript only; this command asked for " + language + ".");
    }
    const code = args.code;
    if (typeof code !== "string" || !code.trim()) {
      throw new CommandError("`code` is required: the ExtendScript to run in " + app.name + ".");
    }
    out.language = "extendscript";
    out.code = code;
    const timeout = args.timeout_seconds;
    if (timeout !== undefined && timeout !== null) {
      if (typeof timeout === "boolean" || typeof timeout !== "number" || !(timeout > 0)) {
        throw new CommandError("`timeout_seconds` must be a positive number.");
      }
      out.timeout_seconds = timeout;
    }
  } else if (kind === "preview") {
    out.target = viewArg(args, view);
    out.frame = intArg(args, "frame");
    out.width = intArg(args, "width", { low: 16, high: 1920 });
  } else if (kind === "import_asset") {
    out.asset_id = strArg(args, "asset_id");
    const preset = strArg(args, "color_preset");
    const filmLook = strArg(args, "film_look");
    if (filmLook !== null) {
      // The shared NOLGIA film looks (GET /film-looks): "all" or one look,
      // for one camera input; `remove` takes the set's files out again.
      if (!LUT_APPS.includes(app.app)) {
        throw new CommandError(
          app.name + " has no LUT folder to install NOLGIA's film looks into. `film_look` works in Premiere Pro and After Effects."
        );
      }
      if (out.asset_id !== null || preset !== null) {
        throw new CommandError("Pass one of `asset_id`, `color_preset` or `film_look`.");
      }
      if (filmLook.length > 100) throw new CommandError("`film_look` is at most 100 characters: \"all\", or a look's id or name.");
      out.film_look = filmLook.trim();
      if (!out.film_look) throw new CommandError('`film_look` is "all", or a look\'s id or name from GET /film-looks.');
      out.camera = strArg(args, "camera");
      if (out.camera !== null && out.camera.length > 100) throw new CommandError("`camera` is at most 100 characters.");
      out.remove = boolArg(args, "remove");
      if (out.remove && out.film_look.toLowerCase() !== "all") {
        throw new CommandError('`remove` takes the whole set out: pass `film_look: "all"` with it.');
      }
      if (out.remove && out.camera !== null) {
        throw new CommandError("`remove` takes out every file of the set, for every camera: leave `camera` out.");
      }
      out.apply_to = strArg(args, "apply_to", { choices: APPLY_TO });
    } else if (preset !== null) {
      if (!LUT_APPS.includes(app.app)) {
        throw new CommandError(
          app.name + " has no LUT folder to install a color preset into. `color_preset` works in Premiere Pro and After Effects."
        );
      }
      if (out.asset_id !== null) throw new CommandError("Pass `asset_id` or `color_preset`, not both.");
      if (!PRESET_SLUG.test(preset)) {
        throw new CommandError("`color_preset` must be a NOLGIA color preset slug such as kodak-portra-400 (GET /color-presets).");
      }
      out.color_preset = preset;
      out.apply_to = strArg(args, "apply_to", { choices: APPLY_TO });
    } else if (out.asset_id === null) {
      throw new CommandError(
        "`asset_id` is required, or `color_preset` for one of NOLGIA's film stocks, or `film_look` for NOLGIA's shared film looks."
      );
    }
    out.as = strArg(args, "as", { choices: IMPORT_AS[app.app] });
    // A green screen or keep-me result's matte comes in beside it in After
    // Effects unless this is false.
    if (args.with_matte !== undefined && args.with_matte !== null) out.with_matte = boolArg(args, "with_matte");
  } else if (kind === "export") {
    out.format = String(strArg(args, "format", { required: true }) || "").toLowerCase().replace(/^\./, "");
    if (!app.exportFormats.includes(out.format)) {
      throw new CommandError("`format` must be one of: " + app.exportFormats.join(", ") + ".");
    }
    out.frames = parseFrames(args.frames);
    out.filename = strArg(args, "filename");
    out.target = viewArg(args, view);
  } else if (kind === "save") {
    out.path = strArg(args, "path");
    // Save As by name: the open project moves to `path`. Without it, `path`
    // gets a copy and the project stays on its own file.
    out.save_as = boolArg(args, "save_as");
  } else if (kind === "open") {
    out.path = strArg(args, "path", { required: true });
  } else if (kind === "transcribe") {
    return validateTranscribe(args);
  } else if (kind === "grade") {
    return validateGrade(app, args);
  } else if (kind === "grade_ref") {
    return validateGradeRef(app, args);
  } else if (kind === "pauses") {
    return validatePauses(args);
  } else if (kind === "sync") {
    return validateSync(args);
  } else if (kind === "place") {
    return validatePlace(args);
  } else if (kind === "dit") {
    // Required here so the app-side kinds above load without it.
    const dit = require("./dit");
    try {
      return dit.validateArgs(args);
    } catch (e) {
      if (e instanceof dit.DitError) throw new CommandError(e.message);
      throw e;
    }
  }
  return out;
}

function boolArg(args, key) {
  const value = args[key];
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new CommandError("`" + key + "` must be true or false.");
  return value;
}

// `transcribe` (Premiere Pro): which clips, which engine, and whether
// NOLGIA's transcription (credits) may be used. `action` follows a job.
function validateTranscribe(args) {
  const action = strArg(args, "action", { choices: ["start", "status", "cancel"] }) || "start";
  if (action !== "start") {
    return { action, job_id: strArg(args, "job_id", { required: true }) };
  }
  const out = { action };
  const clips = args.clips;
  if (clips === undefined || clips === null || clips === "") out.clips = "selected";
  else if (typeof clips === "string") {
    if (!TRANSCRIBE_CLIPS.includes(clips)) {
      throw new CommandError("`clips` must be \"selected\", \"sequence\" or a list of clip names or media paths.");
    }
    out.clips = clips;
  } else if (Array.isArray(clips)) {
    if (!clips.length) throw new CommandError("`clips` is an empty list.");
    if (clips.length > MAX_TRANSCRIBE_CLIPS) throw new CommandError("`clips` lists at most " + MAX_TRANSCRIBE_CLIPS + " clips.");
    for (const c of clips) {
      if (typeof c !== "string" || !c.trim()) throw new CommandError("Each entry of `clips` must be a clip name or a media path.");
    }
    out.clips = clips.map((c) => c.trim());
  } else {
    throw new CommandError("`clips` must be \"selected\", \"sequence\" or a list of clip names or media paths.");
  }
  out.sequence = strArg(args, "sequence");
  out.engine = strArg(args, "engine", { choices: TRANSCRIBE_ENGINES }) || "auto";
  out.allow_credits = boolArg(args, "allow_credits");
  out.words = boolArg(args, "words");
  const language = strArg(args, "language");
  if (language !== null && !/^[a-z]{2}$/.test(language)) {
    throw new CommandError("`language` must be a two-letter language code such as en.");
  }
  out.language = language || "en";
  return out;
}

// `pauses` (Premiere Pro): find the pauses in a talk (the default, changes
// nothing) or cut them on a copy of the sequence. `action` also follows a job.
function validatePauses(args) {
  const action = strArg(args, "action", { choices: ["find", "cut", "status", "cancel"] }) || "find";
  if (action === "status" || action === "cancel") {
    return { action, job_id: strArg(args, "job_id", { required: true }) };
  }
  const out = { action, sequence: strArg(args, "sequence") };
  out.voice_tracks = trackList(args, "voice_tracks", /^A[1-9]\d?$/, 'audio tracks such as ["A1", "A2"]');
  out.leave_tracks = trackList(args, "leave_tracks", /^[AV][1-9]\d?$/, 'tracks such as ["A4", "V3"]');
  out.min_pause = secondsArg(args, "min_pause", 0.3, 10);
  out.keep = secondsArg(args, "keep", 0.1, 5);
  if (out.min_pause !== null || out.keep !== null) {
    const { MIN_PAUSE, KEEP } = require("./silence");
    const min = out.min_pause === null ? MIN_PAUSE : out.min_pause;
    const keep = out.keep === null ? KEEP : out.keep;
    if (keep >= min) {
      throw new CommandError("`keep` (" + keep + " s) must be shorter than `min_pause` (" + min + " s): it is what stays of each pause.");
    }
  }
  out.trim_ends = boolArg(args, "trim_ends");
  const at = args.leave_pauses;
  if (at === undefined || at === null) out.leave_pauses = [];
  else if (!Array.isArray(at) || at.length > MAX_LEFT_PAUSES || at.some((n) => typeof n === "boolean" || !isInt(n) || n < 0)) {
    throw new CommandError("`leave_pauses` must be a list of frame numbers, each inside a pause to leave as it is.");
  } else out.leave_pauses = at.slice();
  return out;
}

// `sync` (Premiere Pro): cameras and recorders lined up by their sound. `find`
// (the default) only says what belongs where; `cut`'s sister `sync` moves the
// clips on a copy of the sequence; `status` and `cancel` follow a job.
function validateSync(args) {
  const action = strArg(args, "action", { choices: ["find", "sync", "status", "cancel"] }) || "find";
  if (action === "status" || action === "cancel") {
    return { action, job_id: strArg(args, "job_id", { required: true }) };
  }
  return {
    action,
    sequence: strArg(args, "sequence"),
    leave_tracks: trackList(args, "leave_tracks", /^[AV][1-9]\d?$/, 'tracks such as ["A4", "V3"]'),
  };
}

// A list of tracks by their Premiere names ("V1", "A2"), or null.
// `place` (Premiere Pro): one title, graphic or still from the library on the
// sequence, at `at` seconds or at `frame` from its start, else at the
// playhead; for `seconds`, else the file's own length; on `track`, else the
// first free one above the picture.
function validatePlace(args) {
  const out = {
    asset_id: strArg(args, "asset_id", { required: true }),
    sequence: strArg(args, "sequence"),
    at: secondsArg(args, "at", 0, 86400),
    frame: intArg(args, "frame", { low: 0 }),
    seconds: secondsArg(args, "seconds", 0.1, 3600),
    track: strArg(args, "track"),
  };
  if (out.at !== null && out.frame !== null) throw new CommandError("Pass `at` (seconds) or `frame`, not both.");
  if (out.track !== null) {
    out.track = out.track.trim().toUpperCase();
    if (!/^V[1-9][0-9]?$/.test(out.track)) throw new CommandError('`track` must be a video track such as "V3".');
  }
  return out;
}

function trackList(args, key, pattern, example) {
  const value = args[key];
  if (value === undefined || value === null) return null;
  const wrong = new CommandError("`" + key + "` must be a list of " + example + ".");
  if (!Array.isArray(value)) throw wrong;
  const out = value.map((t) => (typeof t === "string" ? t.trim().toUpperCase() : ""));
  if (out.some((t) => !pattern.test(t))) throw wrong;
  return Array.from(new Set(out));
}

function secondsArg(args, key, low, high) {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < low || value > high) {
    throw new CommandError("`" + key + "` must be " + low + " to " + high + " seconds.");
  }
  return value;
}

// `grade` (Premiere Pro): `action` inspect only, which clips, and how many
// frames a clip's picture is read on when nothing names its log.
function validateGrade(app, args) {
  const action = strArg(args, "action", { choices: GRADE_ACTIONS }) || "inspect";
  if (action !== "inspect") {
    throw new CommandError(
      "In " + app.name + ", NOLGIA's grade command reads each clip's camera (action inspect) and changes nothing. " +
        "It does not " + (action === "looks" ? "list looks" : "grade") + " here: grade with Lumetri Color through `run`, " +
        "as the Log grade workflow does."
    );
  }
  const out = { action, clips: gradeClips(args.clips) };
  out.frames = intArg(args, "frames", { low: 1, high: 5 }) || 3;
  return out;
}

// `clips` of grade and grade_ref: "all" (default), "selected", "current" or
// a list of clip numbers.
function gradeClips(clips) {
  if (clips === undefined || clips === null || clips === "") return "all";
  if (typeof clips === "string") {
    if (!GRADE_CLIPS.includes(clips)) throw new CommandError('`clips` must be "all", "selected", "current" or a list of clip numbers.');
    return clips;
  }
  if (Array.isArray(clips)) {
    if (!clips.length) throw new CommandError("`clips` is an empty list.");
    if (clips.length > MAX_GRADE_CLIPS) throw new CommandError("`clips` lists at most " + MAX_GRADE_CLIPS + " clips.");
    for (const n of clips) {
      if (typeof n === "boolean" || !isInt(n) || n < 1) {
        throw new CommandError("Each entry of `clips` must be a clip number, 1 being the first clip on the sequence.");
      }
    }
    return Array.from(new Set(clips));
  }
  throw new CommandError('`clips` must be "all", "selected", "current" or a list of clip numbers.');
}

// `grade_ref` (Premiere Pro): `action` apply (default) or inspect, the
// `reference` pictures (a path or up to 12), which clips, the hero (`match`,
// a clip number), `strength` (0 to 1, or a percent) and how many `frames` of
// a clip are read each time (1 to 3, default 1). Checked as NOLGIA for
// DaVinci Resolve checks them.
function validateGradeRef(app, args) {
  const action = strArg(args, "action", { choices: GRADE_REF_ACTIONS.concat(GRADE_ACTIONS) }) || "apply";
  if (!GRADE_REF_ACTIONS.includes(action)) {
    throw new CommandError(
      "In " + app.name + ", a match to reference pictures is action apply (each clip's Lumetri Color Basic Correction is set to match them) " +
        "or inspect (the pictures' numbers and each clip's, nothing changed)."
    );
  }
  const what = "`reference` is the full path of a picture on this computer, or a list of up to " + MAX_REFERENCES + ", for the clips to match.";
  let pictures = args.reference;
  if (typeof pictures === "string") pictures = [pictures];
  if (!Array.isArray(pictures) || !pictures.length || pictures.length > MAX_REFERENCES) throw new CommandError(what);
  if (!pictures.every((p) => typeof p === "string" && p.trim())) throw new CommandError(what);
  const out = { action, reference: pictures.map((p) => p.trim()), clips: gradeClips(args.clips) };
  const match = args.match;
  if (match === undefined || match === null || match === "" || match === false || match === 0) out.match = null;
  else if (typeof match === "boolean" || !isInt(match) || match < 1) {
    throw new CommandError("`match` is the number of the hero clip to match to the pictures; every other clip gets the hero's change (1 is the first clip).");
  } else out.match = match;
  if (out.match && Array.isArray(out.clips) && !out.clips.includes(out.match)) out.clips = [out.match].concat(out.clips);
  const strength = args.strength;
  if (strength === undefined || strength === null) out.strength = 1;
  else if (typeof strength !== "number" || !Number.isFinite(strength) || strength < 0 || strength > 100) {
    throw new CommandError("`strength` is how much of the match to lay on, 0 to 1 or a percent (60 is 60%).");
  } else out.strength = Math.round((strength > 1 ? strength / 100 : strength) * 1000) / 1000;
  out.frames = intArg(args, "frames", { low: 1, high: 3 }) || 1;
  return out;
}

// The comp, sequence or artboard a preview or export is about: its own name
// for the app, or `camera`. Artboards may be given by number (1 is the first).
function viewArg(args, view) {
  for (const key of [view, "camera"]) {
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string") return value;
    if (view === "artboard" && isInt(value) && value >= 1) return value;
    throw new CommandError(
      "`" + key + "` must be the name of a " + (view === "comp" ? "composition" : view) +
        (view === "artboard" ? " or its number (1 is the first)." : ".")
    );
  }
  return null;
}

// Bytes of the body as the API measures it. Go's encoder writes <, > and &
// as < and friends, five bytes more each.
function jsonSize(body) {
  const text = JSON.stringify(body);
  let extra = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 60 || c === 62 || c === 38) extra += 5;
  }
  return Buffer.byteLength(text, "utf8") + extra;
}

// The body for POST /bridge/commands/{id}/result, kept under 1 MB.
function resultBody(ok, result = null, error = null) {
  let body;
  if (ok) {
    body = { status: "succeeded", result: result !== null && result !== undefined ? result : {} };
  } else {
    body = { status: "failed", error: cutText(error || "The command failed.", MAX_ERROR_CHARS) };
    if (result !== null && result !== undefined) body.result = result;
  }
  if (jsonSize(body) <= MAX_RESULT_BYTES) return body;
  // Too big: shorten captured output first, then give up on the value.
  if (body.result && typeof body.result === "object" && !Array.isArray(body.result)) {
    const res = Object.assign({}, body.result);
    for (const key of ["stdout", "stderr"]) {
      if (typeof res[key] === "string") res[key] = cutText(res[key], 16 * 1024);
    }
    body.result = res;
    if (jsonSize(body) <= MAX_RESULT_BYTES) return body;
  }
  return {
    status: "failed",
    error:
      "The result is larger than 1 MB, the most NOLGIA accepts. " +
      "Return less data, or write it to a file and export that.",
  };
}

const STATUS_LABELS = {
  received: "Received",
  running: "Running",
  approval: "Waiting for you",
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  expired: "Expired",
};

// What a command is about, in a few words for the Activity list and the
// progress bar: the file an export writes ("NOLGIA analysis 3 of 6.mp4"), the
// asset an import brings in, the project an open opens. Empty for the rest.
function commandWhat(kind, args) {
  const a = args && typeof args === "object" ? args : {};
  const base = (p) => String(p || "").split(/[\\/]/).pop();
  if (kind === "export") return a.filename ? String(a.filename) : a.format ? String(a.format) : "";
  if (kind === "import_asset") return a.color_preset ? String(a.color_preset) : "";
  if (kind === "open") return base(a.path);
  if (kind === "save") return a.path ? base(a.path) : "";
  if (kind === "grade") return a.action ? String(a.action) : "";
  if (kind === "grade_ref") {
    const n = Array.isArray(a.reference) ? a.reference.length : a.reference ? 1 : 0;
    return n ? (a.action === "inspect" ? "read " : "match to ") + n + " picture" + (n === 1 ? "" : "s") : "";
  }
  return "";
}

// The newest commands for the panel (the controller keeps 60, for Details).
const ENDED_STATUSES = new Set(["succeeded", "failed", "cancelled", "expired"]);

class ActivityLog {
  constructor(size = 20, clock = () => Date.now() / 1000) {
    this.items = new Map();
    this.size = size;
    this.clock = clock;
    this.version = 0;
  }

  add(id, kind, caller = "", what = "") {
    this.items.delete(id);
    this.items.set(id, { id, kind, caller, what: String(what || "").slice(0, 80), status: "received", time: this.clock(), detail: "" });
    while (this.items.size > this.size) this.items.delete(this.items.keys().next().value);
    this.version += 1;
  }

  update(id, status, detail = "") {
    const item = this.items.get(id);
    if (!item) return;
    item.status = status;
    // When it ended, for how long a request took and when a burst of
    // commands is over (core/progress.js requestList).
    if (ENDED_STATUSES.has(status)) item.ended = this.clock();
    if (detail) {
      const lines = String(detail).trim().split(/\r?\n/);
      item.detail = lines[lines.length - 1].slice(0, 200);
    }
    this.version += 1;
  }

  // How the person answered a request for this command ("denied", or
  // "timeout" for no answer in time), for its sign in Details: it did not
  // run, and that is not a failure (core/signs.js). It is over at once, not
  // when NOLGIA has heard of it: the request stops saying "Waiting for you".
  answered(id, answer) {
    const item = this.items.get(id);
    if (!item) return;
    item.answer = answer;
    this.update(id, "failed");
  }

  // Newest first.
  list() {
    return Array.from(this.items.values()).reverse().map((item) => Object.assign({}, item));
  }

  clear() {
    this.items.clear();
    this.version += 1;
  }
}

module.exports = {
  CAPABILITIES,
  APP_KINDS,
  capabilitiesFor,
  DEFAULT_TIMEOUT,
  MAX_RESULT_BYTES,
  RESULT_MARGIN,
  VIEW_ARG,
  IMPORT_AS,
  LUT_APPS,
  APPLY_TO,
  STATUS_LABELS,
  CommandError,
  Command,
  ActivityLog,
  commandWhat,
  parseFrames,
  validate,
  resultBody,
  jsonSize,
  monotonic,
};
