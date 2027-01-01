// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The progress bar at the top of the panel: where a task the person gave
// NOLGIA Agent stands, at every moment of it. A long task (a recap from
// hundreds of clips) runs for many minutes, much of it on the Agent's own
// computer where this app sees nothing, so the bar puts together what the
// panel does know:
//
// - the chat: sending, waiting for its turn, waking the Agent, working, and
//   how the reply ended;
// - the commands running in this app (core/commands.js ActivityLog): an
//   export, a script, a preview, an approval waiting for the person; an
//   export named "... 3 of 6" fills the bar to that share;
// - the Agent's live steps (GET /agent/steps): the tool or command it runs
//   now, and the progress a tool prints ("chunk": "3 of 6", "eta": "about 4
//   minutes left", "stage": "scanning", "clips_done": "377 of 600").
//
// A long job that stops before its clips are done (the time limit for one
// reply, a problem, Stop) says how far it got and offers Continue: the plain
// message "Continue", which the Agent takes up from the clips already done.
//
// Once nothing is working, the bar says plainly how the newest request ended:
// "Finished" with a short summary (the first sentences of the Agent's reply,
// or what its commands did), "Failed" with what failed and what to do next,
// or "Stopped". A failed command is never hidden: it stays on the bar while
// the request goes on and after it ends.
//
// A request is a chat turn, or a burst of commands from an outside agent
// (Claude, Cursor) or from NOLGIA Agent with no chat turn here (requestList).
// The panel's Details list shows them, each with its commands under it.
//
// Every view carries its state's sign (core/signs.js): `sign` names it,
// `word` is the word that goes with it, and `title` is the line the panel
// shows after the sign, starting with that word ("Working: Scanning your
// clips", "Finished", "Stopped after 2:00:00: 377 of 600 clips done").
//
// Pure functions of those inputs, so the tests drive every stage.
"use strict";

const { SIGNS, DENIED, NOT_ANSWERED, stepSign } = require("./signs");

/** A state's sign and its line: the word, then what it is about ("Working:
 *  Scanning your clips"). Words that start with the state's word already
 *  stay as they are ("Working in Premiere Pro"). */
function line(sign, what = "", word = SIGNS[sign]) {
  if (!what) return { sign, word, title: word };
  return { sign, word, title: what.indexOf(word + " ") === 0 ? what : word + ": " + what };
}

// The four stages on the bar, in order.
const PHASES = ["Sent", "Starting", "Working", "Done"];

// What a command in this app is doing, in plain words ({app} is its name).
const COMMAND_WORDS = {
  export: "Exporting from {app}",
  run: "Working in {app}",
  preview: "Looking at a frame in {app}",
  import_asset: "Importing into {app}",
  info: "Reading your {app} project",
  save: "Saving your {app} project",
  open: "Opening a project in {app}",
  dit: "Copying your cards",
  transcribe: "Transcribing in {app}",
  grade: "Finding each clip's camera in {app}",
  grade_ref: "Matching clips to the reference pictures in {app}",
  pauses: "Finding the pauses in {app}",
  place: "Putting a title on the timeline in {app}",
};

// What one of the Agent's own steps is doing, by its tool or command, the
// first match winning. Steps no rule names read as "Working".
const STEP_WORDS = [
  [/highlight_reel\.py\s+(scan|wait)\b/, "Scanning your clips"],
  [/highlight_reel\.py\s+tags\b/, "Tagging the contact sheets"],
  [/highlight_reel\.py\s+music\b/, "Reading the song"],
  [/highlight_reel\.py\s+plan\b/, "Planning the cut"],
  [/highlight_reel\.py\s+build\b/, "Building the sequence"],
  [/highlight_reel\.py\s+reframe\b/, "Reframing the cut"],
  [/highlight_reel\.py\s+cleanup\b/, "Cleaning up"],
  [/app_export/, "Exporting from {app}"],
  [/app_preview/, "Looking at a frame in {app}"],
  [/app_import/, "Importing into {app}"],
  [/app_grade[\s\S]*"reference"/, "Matching clips to the reference pictures in {app}"],
  [/app_grade/, "Finding each clip's camera in {app}"],
  [/app_cut_pauses/, "Finding the pauses in {app}"],
  [/app_place/, "Putting a title on the timeline in {app}"],
  [/app_run/, "Working in {app}"],
  [/app_(info|status)/, "Reading your {app} project"],
  [/app_save/, "Saving your {app} project"],
  [/text_to_audio|sound_design|music|song/i, "Making sound on NOLGIA"],
  [/to_video|video_model|motion_render/i, "Making video on NOLGIA"],
  [/to_image|generate_set|image_to_image/i, "Making images on NOLGIA"],
  [/view_image|look_at|image|screenshot/i, "Looking at pictures"],
  [/search|fetch|browse|web/i, "Looking things up"],
  [/\b(ffmpeg|ffprobe)\b/, "Processing media"],
];

// What a request waiting for the person asks, by the kind of command
// ({app} is the app's name).
const ASK_WORDS = {
  run: "asks to run code in {app}",
  dit: "asks to copy your cards",
  open: "asks to open another project",
};

/** "NOLGIA Agent asks to run code in Premiere Pro": who waits for the
 *  person's answer, and for what. */
function askWords(item, appName) {
  const who = item && item.caller === "user" ? "Your agent" : "NOLGIA Agent";
  return who + " " + (ASK_WORDS[item && item.kind] || "asks before it goes on").replace("{app}", appName);
}

// Where the person answers a request.
const ANSWER_HERE = "Answer the request at the top of this panel.";

/** Plain words for one of the Agent's steps, or null for a step that says
 *  nothing about the work (a message). */
function stepWords(step, appName) {
  if (!step || step.kind === "message") return null;
  const text = String(step.title || "") + " " + String(step.detail_input || "").slice(0, 400);
  for (const [re, words] of STEP_WORDS) if (re.test(text)) return words.replace("{app}", appName);
  if (step.kind === "file") return "Reading its notes";
  return "Working";
}

/** "3 of 6" anywhere in a text: [3, 6], or null. `least` is the lowest
 *  first number that counts (0 for a count of things done). */
function countOf(text, least = 1) {
  const m = /(\d+)\s+of\s+(\d+)/.exec(String(text || ""));
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  return n > 0 && k >= least && k <= n ? [k, n] : null;
}

/** The clips a scan says it has done in a tool's output: the newest
 *  "clips_done" ("377 of 600") as {done, of, stopped}, or null. `stopped`:
 *  the same print says the scan ended without finishing ("done": true with
 *  an "error"), so it is not going on in the background. */
function printedClips(out) {
  const text = String(out || "");
  const re = /"clips_done"\s*:\s*"([^"]{1,40})"/g;
  let m;
  let found = null;
  while ((m = re.exec(text)) !== null) found = m;
  const count = found ? countOf(found[1], 0) : null;
  if (!count) return null;
  // The print it is in: a tool prints one JSON object per line, or one
  // indented object, each starting a line with "{".
  const start = Math.max(0, text.lastIndexOf("\n{", found.index));
  const next = text.indexOf("\n{", found.index);
  const own = text.slice(start, next < 0 ? text.length : next);
  const stopped = /"done"\s*:\s*true/.test(own) && /"error"\s*:\s*"/.test(own);
  return { done: count[0], of: count[1], stopped };
}

/** The progress a tool printed in a step's output: the last "chunk",
 *  "eta", "estimate", "stage" and "clips_done" values, as JSON keys. */
function printedProgress(step) {
  const out = String((step && step.detail_output) || "");
  if (!out) return null;
  const last = (key) => {
    const re = new RegExp('"' + key + '"\\s*:\\s*"([^"]{1,80})"', "g");
    let m;
    let value = null;
    while ((m = re.exec(out)) !== null) value = m[1];
    return value;
  };
  const chunk = last("chunk");
  const found = { stage: last("stage"), chunk, count: countOf(chunk), eta: last("eta") || last("estimate") };
  const clips = printedClips(out);
  if (clips) found.clips = clips;
  return found.stage || found.chunk || found.eta || clips ? found : null;
}

/** "m:ss" or "h:mm:ss" for a number of seconds. */
function clockText(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + ss : m + ":" + ss;
}

function phases(active, done) {
  return PHASES.map((label, i) => ({ label, state: i < active || (done && i === active) ? "done" : i === active ? "active" : "todo" }));
}

// The stored text of a reply nolgia-api ended for running too long
// (error_code "timeout"): at the time limit for one reply, or for making no
// progress (agent_long_turns.go).
const STALLED_LEAD = "The agent stopped making progress";

/** Why a reply ended, in a short sentence, or "". */
function endWhy(last) {
  if (last.status !== "failed") return "";
  if (last.errorCode === "timeout") {
    return String(last.error || "").startsWith(STALLED_LEAD) ? "It stopped making progress." : "It reached the time limit for one reply.";
  }
  if (last.errorCode === "insufficient_credits") return "It ran out of credits.";
  return "";
}

/** The bar once a reply has ended: how, after how long, and for a job that
 *  stopped before its clips were done, how far it got and Continue. */
function endedProgress(last, now) {
  const took = clockText((last.endedAt || now) - (last.startedAt || last.endedAt || now));
  const why = endWhy(last);
  const clips = last.clips && last.clips.of > 0 ? last.clips : null;
  const short = Boolean(clips && clips.done < clips.of);
  const counted = clips ? clips.done + " of " + clips.of + " clips" : "";
  let ended;
  if (last.status === "complete" && short && !clips.stopped) {
    // The reply came while the scan goes on by itself: the platform starts a
    // new turn in this chat when it finishes. Still working, so the Working
    // sign, with no time beside it (the reply's time is in the detail).
    ended = Object.assign(line("working", "Working in the background: " + counted + " done"), { stage: "background", detail: "NOLGIA Agent replied after " + took + ". It picks the scan up here when it finishes." });
  } else if (short) {
    // Settled partway (Stop, the time limit, a problem), with Continue: the
    // gray sign, since the next step is the person's.
    const lead = last.status === "complete" ? "The scan stopped" : why || (last.status === "failed" ? "What went wrong is in the chat." : "");
    ended = Object.assign(line("stopped"), { stage: "stopped", title: "Stopped after " + took + ": " + counted + " done", detail: (lead ? lead.replace(/\.?$/, ". ") : "") + "Continue picks up from there." });
  } else if (last.status === "complete" && last.asks) {
    // The reply asks the person a question, with answers to pick: theirs to
    // answer now, so the amber sign.
    ended = Object.assign(line("waiting", "NOLGIA Agent asked a question."), { stage: "question", detail: "Pick an answer above, or type one." });
  } else {
    const summary = last.summary || "";
    ended = {
      complete: Object.assign(line("finished"), { stage: "done", detail: summary || "NOLGIA Agent's reply is in the chat." }),
      // NOLGIA ended it (the time limit, no credits): the line says why.
      failed: why
        ? Object.assign(line("failed", why), { stage: "failed", detail: "Details are in the chat." })
        : Object.assign(line("failed"), { stage: "failed", detail: "What went wrong is in the chat. Send the message again to try again." }),
      // Stopped: what ran before that stays, or nothing ran (requestList).
      interrupted: Object.assign(line("stopped", lowerFirst(summary)), { stage: "stopped", detail: "" }),
    }[last.status] || Object.assign(line("finished"), { stage: "done", detail: summary });
  }
  const finished = last.status === "complete";
  return Object.assign(ended, {
    active: false,
    fraction: finished && !short ? 1 : short ? clips.done / clips.of : null,
    started_at: last.startedAt || null,
    ended_at: last.endedAt || null,
    steps: last.stepCount || 0,
    phases: finished && ended.stage !== "stopped" ? phases(3, true) : phases(2).map((p) => (p.state === "active" ? Object.assign(p, { state: "stopped" }) : p)),
    action: ended.stage === "stopped" && short ? { label: "Continue", message: "Continue" } : null,
    failed: last.failed || null,
    who: "NOLGIA Agent",
    took: /\d:\d\d/.test(ended.title) || ended.stage === "background" ? null : took,
  });
}

/**
 * What the bar shows, or null for nothing.
 *
 * appName   the app's name ("Premiere Pro")
 * sending   the person's message is on its way
 * turn      the reply being worked on: {queued, waking, startedAt, steps: [AgentStep], stepCount, clips}
 * last      the last reply that settled here: {status, errorCode, error, startedAt, endedAt, stepCount, clips}
 *           (clips: the newest {done, of, stopped} a scan printed in that turn)
 * activity  the app's commands, newest first (ActivityLog.list())
 * requests  requestList's requests, newest first: a summary for `last`, the
 *           failed commands, and requests with no chat turn
 * now       seconds
 */
function taskProgress({ appName, sending = false, turn = null, last = null, activity = [], requests = [], now = Date.now() / 1000 }) {
  const app = appName || "the app";
  const reqs = requests || [];
  // A failed command stays on the bar: this turn's own newest failure, else
  // another request that failed while this turn worked.
  const failedFor = (key, since) => {
    const own = reqs.find((r) => r.key === key);
    if (own && own.failed) return own.failed;
    const other = reqs.find((r) => r.key !== key && r.state === "failed" && r.failed && (r.ended_at || 0) >= since);
    return other ? "Also failed: " + other.who + ": " + other.failed : null;
  };
  if (sending) {
    return Object.assign(line("working", "Sending your message"), { active: true, stage: "sending", detail: "", fraction: null, started_at: now, ended_at: null, phases: phases(0), steps: 0 });
  }
  if (turn) {
    const base = { active: true, started_at: turn.startedAt || now, ended_at: null, steps: turn.stepCount || 0, fraction: null };
    if (turn.queued) {
      return Object.assign(base, line("working", "Waiting for its turn"), { stage: "queued", detail: "Your other NOLGIA Agent chats are still running.", phases: phases(1) });
    }
    if (turn.waking) {
      return Object.assign(base, line("working", "Waking up NOLGIA Agent"), { stage: "waking", detail: "This takes about a minute.", phases: phases(1) });
    }
    const started = turn.startedAt || 0;
    const mine = (activity || []).filter((a) => a.time >= started - 5);
    const running = ["approval", "running", "received"].map((st) => mine.find((a) => a.status === st)).find(Boolean);
    const steps = (turn.steps || []).filter((s) => s.kind !== "message");
    const step = steps.length ? steps[steps.length - 1] : null;
    let sign = "working";
    let title = "Working";
    let detail = "";
    let fraction = null;
    if (running && running.status === "approval") {
      sign = "waiting";
      title = askWords(running, app);
      detail = ANSWER_HERE;
    } else if (running) {
      title = (COMMAND_WORDS[running.kind] || "Working in {app}").replace("{app}", app);
      detail = running.what || "";
      const count = countOf(running.what);
      if (count) fraction = (count[0] - 1) / count[1];
    } else if (step) {
      title = stepWords(step, app) || "Working";
      detail = "";
    } else if (!steps.length) {
      title = "Thinking";
    }
    // A tool that prints its progress (the highlight scan's chunk and time
    // left, each `wait` it runs): the newest step's, so it is gone once the
    // Agent moves on.
    const printed = step ? printedProgress(step) : null;
    const live = printed && printed.stage !== "done" ? printed : null;
    // The clips the scan has done: the newest step's print, else the newest
    // of the turn (the steps since may be sleeps that print nothing), unless
    // the Agent is on another named stage.
    const clips = (printed && printed.clips) || (turn.clips && (title === "Working" || title === "Scanning your clips") ? turn.clips : null);
    if ((live || clips) && !(running && running.status === "approval")) {
      const parts = [];
      // An export that names its own part ("4 of 6") is newer than the tool's
      // last print: then the tool adds only the time left.
      if (fraction === null && clips) parts.push(clips.done + " of " + clips.of + " clips");
      else if (fraction === null && live && live.count) parts.push("part " + live.count[0] + " of " + live.count[1]);
      else if (fraction === null && live && live.stage) parts.push(live.stage);
      if (live && live.eta) parts.push(live.eta);
      if (parts.length) {
        detail = detail ? detail + " · " + parts.join(", ") : parts.join(", ");
        if (fraction === null && clips) fraction = clips.done / clips.of;
        else if (fraction === null && live && live.count) fraction = (live.count[0] - 1) / live.count[1];
      }
    }
    const failed = turn.id ? failedFor("turn:" + turn.id, turn.startedAt || 0) : null;
    return Object.assign(base, line(sign, title === "Working" ? "" : title), { stage: "working", detail, fraction, phases: phases(2), failed, who: "NOLGIA Agent" });
  }
  // Nothing of this chat is working: the request that ended last, a chat
  // turn or a burst of commands, unless a burst is working now.
  const bursts = reqs.filter((r) => r.kind !== "chat");
  const busy = bursts.find((r) => r.state === "working" || r.state === "waiting");
  const ended = busy ? null : bursts.find((r) => r.ended_at);
  if (last && !busy && !(ended && ended.ended_at > (last.endedAt || 0))) {
    const own = last.id ? reqs.find((r) => r.key === "turn:" + last.id) : null;
    return endedProgress(own ? Object.assign({}, last, { summary: own.summary, failed: own.failed }) : last, now);
  }
  if (ended) return burstProgress(ended);
  // No turn of this chat, but the Agent (from nolgia.ai, or another agent)
  // is working in this app: say what.
  const running = (activity || []).find((a) => a.status === "running" || a.status === "approval");
  if (running) {
    const asking = running.status === "approval";
    const count = countOf(running.what);
    return {
      ...(asking ? line("waiting", askWords(running, app)) : line("working", (COMMAND_WORDS[running.kind] || "Working in {app}").replace("{app}", app))),
      active: true,
      stage: "command",
      detail: asking ? ANSWER_HERE : running.what || "",
      fraction: count ? (count[0] - 1) / count[1] : null,
      started_at: busy ? busy.started_at : running.time,
      ended_at: null,
      steps: busy ? busy.steps.length : 0,
      phases: null,
      failed: busy ? busy.failed : null,
      who: busy ? busy.who : whoOf(running.caller),
    };
  }
  return null;
}

// ------------------------------------------------------------- requests

// A burst of commands with no chat turn ends once its commands are done and
// this long passes with no new one.
const BURST_GAP = 90;

// The longest summary on the bar, in characters.
const SUMMARY_MAX = 220;

// What a finished command did, one and several ({app} is the app's name,
// {what} what the command is about, as commandWhat says).
const DONE_WORDS = {
  export: ["exported {what}", "exported a file", "exported {n} files"],
  run: [null, "ran code in {app}", "ran code in {app} {n} times"],
  preview: [null, "looked at a frame", "looked at {n} frames"],
  import_asset: ["imported {what}", "imported a file", "imported {n} files"],
  info: [null, "read your {app} project", "read your {app} project"],
  save: ["saved {what}", "saved your {app} project", "saved your {app} project"],
  open: ["opened {what}", "opened a project", "opened {n} projects"],
  dit: [null, "copied your cards", "copied your cards"],
  transcribe: [null, "made a transcript", "made {n} transcripts"],
  pauses: [null, "listened for pauses", "listened for pauses"],
  place: [null, "put a title on the timeline", "put {n} titles on the timeline"],
};

// What failed, by the kind of command.
const FAILED_WORDS = {
  export: "The export",
  run: "Running code",
  preview: "Looking at a frame",
  import_asset: "The import",
  info: "Reading the project",
  save: "Saving the project",
  open: "Opening the project",
  dit: "Copying the cards",
  transcribe: "The transcript",
  pauses: "Cutting the pauses",
  place: "Putting the title on the timeline",
};

const ENDED = new Set(["succeeded", "failed", "cancelled", "expired"]);

/** Who a command came from, for a request with no chat turn. */
function whoOf(caller) {
  return caller === "user" ? "Outside agent" : "NOLGIA Agent";
}

function upperFirst(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** "a, b and c" */
function joinWords(parts) {
  if (parts.length < 2) return parts.join("");
  return parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
}

/** The first sentence or two of the Agent's reply, as plain text: no
 *  markdown, no list marks, at most SUMMARY_MAX characters. "" for none. */
function replySummary(content) {
  let text = String(content || "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|\*|_)(\S[^*_]*?)\1/g, "$2")
    .replace(/^\s{0,3}(#{1,6}|[-*+•]|\d+[.)]|>)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  // Sentences end at . ! ? before a space or the end, so "warm.mp4" stays
  // whole.
  const ends = [];
  const re = /[.!?](?=\s|$)/g;
  let m;
  while ((m = re.exec(text)) !== null && ends.length < 2) ends.push(m.index + 1);
  let out = text;
  if (ends.length) {
    out = text.slice(0, ends[0]);
    if (ends.length > 1 && ends[1] <= SUMMARY_MAX && ends[0] < 90) out = text.slice(0, ends[1]);
  }
  if (out.length > SUMMARY_MAX) {
    const cut = out.slice(0, SUMMARY_MAX - 1);
    const space = cut.lastIndexOf(" ");
    out = (space > SUMMARY_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "") + "\u2026";
  }
  return out;
}

/** What a request's finished commands did, as one sentence ("Exported
 *  warm.mp4, ran code in Premiere Pro 3 times and looked at a frame."), or
 *  "" when none finished. `steps` oldest first. */
function stepsSummary(steps, appName) {
  const app = appName || "the app";
  const kinds = new Map();
  for (const step of steps || []) {
    if (step.status !== "succeeded") continue;
    if (!kinds.has(step.kind)) kinds.set(step.kind, []);
    kinds.get(step.kind).push(step);
  }
  const parts = [];
  for (const [kind, done] of kinds) {
    const words = DONE_WORDS[kind];
    const n = done.length;
    let text;
    if (!words) text = n === 1 ? "ran " + kind : "ran " + kind + " " + n + " times";
    else if (n === 1 && words[0] && done[0].what) text = words[0].replace("{what}", done[0].what);
    else text = (n === 1 ? words[1] : words[2]).replace("{n}", String(n));
    text = text.replace("{app}", app);
    if (parts.indexOf(text) < 0) parts.push(text);
  }
  return parts.length ? upperFirst(joinWords(parts)) + "." : "";
}

/** A failed command in words: what failed, why, and who got the error. */
/** An error for one line: code marks dropped, at most `max` characters,
 *  ending at a sentence when one fits, else at a word with an ellipsis. A
 *  plain cut left "grade with Lumetri Color through )" on the bar in
 *  Premiere Pro (the error went on "through `run`, as the Log grade ..."). */
function shortError(text, max) {
  const plain = String(text || "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= max) return plain;
  let end = 0;
  const re = /[.!?](?=\s|$)/g;
  let m;
  while ((m = re.exec(plain)) !== null && m.index < max) end = m.index + 1;
  if (end > max / 2) return plain.slice(0, end);
  const cut = plain.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:(]+$/, "") + "\u2026";
}

function failedText(step) {
  const what = FAILED_WORDS[step.kind] || "The " + step.kind + " command";
  const why = shortError(step.detail, 160).replace(/\.$/, "");
  const who = step.caller === "user" ? "Your agent" : "NOLGIA Agent";
  return what + " failed" + (why ? " (" + why + ")" : "") + ". " + who + " got the error.";
}

/** A command the person answered with Deny, or did not answer in time: it
 *  did not run, and that is not a failure (the gray sign). */
function answered(step) {
  return Boolean(step && (step.answer === "denied" || step.answer === "timeout"));
}

/** A command that failed, or ran and expired before NOLGIA took its result;
 *  never one the person denied or did not answer in time. */
function failure(step) {
  return (step.status === "failed" || step.status === "expired") && !answered(step);
}

// What a command that waits for the person's OK does, for the words of one
// they settled (the kinds that ask: core/controller.js askPerson).
const DOING_WORDS = {
  run: "running code",
  dit: "copying your cards",
  open: "opening another project",
};

/** A command the person settled, in words, the same as DaVinci Resolve's:
 *  "you clicked Deny, so running code did not happen." or "running code
 *  waited for your OK too long, so it did not happen." */
function answeredWords(step) {
  const doing = DOING_WORDS[step.kind] || "the " + step.kind + " command";
  return step.answer === "denied" ? "you clicked Deny, so " + doing + " did not happen." : doing + " waited for your OK too long, so it did not happen.";
}

function lowerFirst(text) {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** The newest failed command of a list, in words, or null. A command the
 *  person denied, or did not answer in time, did not fail. */
function failedNote(steps) {
  const failed = (steps || []).filter(failure);
  return failed.length ? failedText(failed[failed.length - 1]) : null;
}

/** A request's state from its commands, for a burst with no chat turn. */
function burstState(steps) {
  if (steps.some((st) => st.status === "approval")) return "waiting";
  if (steps.some((st) => !ENDED.has(st.status))) return "working";
  if (steps.some(failure)) return "failed";
  if (steps.every((st) => st.status === "cancelled" || answered(st))) return "stopped";
  // The person denied the last thing it asked: they settled it.
  if (answered(steps[steps.length - 1])) return "stopped";
  return "finished";
}

/** A request's word: its state's, but a request the person settled with
 *  their answer to its last command says how ("Denied", "Not answered in
 *  time"). `steps` oldest first. */
function requestWord(state, steps) {
  const last = (steps || [])[(steps || []).length - 1];
  if (state === "stopped" && answered(last)) return last.answer === "denied" ? DENIED : NOT_ANSWERED;
  return SIGNS[state] || state;
}

/**
 * The requests in this app, newest first, each with its commands under it
 * (oldest first):
 * - a chat turn, from when its reply was pending until it settled, with the
 *   commands NOLGIA Agent ran in that time;
 * - the other commands, grouped by who sent them ("Outside agent" for
 *   Claude, Cursor and the like with your key, "NOLGIA Agent" for a chat on
 *   nolgia.ai), as one request per burst: a new one starts once the
 *   commands before are done and BURST_GAP seconds pass with no new one.
 *
 * turns     the chat's turns, oldest first: {id, asked, startedAt, endedAt, status, reply}
 * activity  the app's commands, newest first (ActivityLog.list())
 */
function requestList({ appName, turns = [], activity = [], now = Date.now() / 1000 }) {
  const steps = (activity || []).slice().sort((a, b) => a.time - b.time);
  const out = [];
  const claimed = new Set();
  (turns || []).forEach((t, i) => {
    const from = (t.startedAt || 0) - 5;
    const to = t.endedAt ? t.endedAt + 2 : Infinity;
    const mine = steps.filter((st) => st.caller !== "user" && !claimed.has(st.id) && st.time >= from && st.time <= to);
    for (const st of mine) claimed.add(st.id);
    // A reply that asked a question: waiting for the person's answer, then
    // Answered once they wrote again (a later turn).
    const asked = Boolean(t.endedAt && t.status === "complete" && t.asks);
    const state = !t.endedAt
      ? mine.some((st) => st.status === "approval") ? "waiting" : "working"
      : asked
        ? i < turns.length - 1 ? "answered" : "waiting"
        : { complete: "finished", failed: "failed", interrupted: "stopped" }[t.status] || "finished";
    let summary = !t.endedAt ? "" : replySummary(t.reply) || stepsSummary(mine, appName);
    if (t.endedAt && t.status === "interrupted") {
      // Stopped: what its commands did stays, as DaVinci Resolve says it.
      const done = stepsSummary(mine, appName);
      summary = done ? "What ran before that stays: " + lowerFirst(done) : "Nothing ran in " + (appName || "the app") + ".";
    }
    out.push({
      key: "turn:" + t.id,
      kind: "chat",
      who: "NOLGIA Agent",
      asked: String(t.asked || "").replace(/\s+/g, " ").trim().slice(0, 120),
      state,
      summary,
      failed: failedNote(mine),
      started_at: t.startedAt || (mine[0] && mine[0].time) || now,
      ended_at: t.endedAt || null,
      steps: mine,
    });
  });
  const open = {}; // who -> the burst being built
  for (const st of steps) {
    if (claimed.has(st.id)) continue;
    const who = whoOf(st.caller);
    let burst = open[who];
    if (burst) {
      const done = burst.steps.every((x) => ENDED.has(x.status));
      const lastEnd = Math.max(...burst.steps.map((x) => x.ended || x.time));
      if (done && st.time - lastEnd > BURST_GAP) burst = null;
    }
    if (!burst) {
      burst = { key: "burst:" + st.id, kind: who === "Outside agent" ? "outside" : "agent", who, asked: "", steps: [] };
      open[who] = burst;
      out.push(burst);
    }
    burst.steps.push(st);
  }
  for (const r of out) {
    if (r.kind !== "chat") {
      r.state = burstState(r.steps);
      const ended = r.state !== "working" && r.state !== "waiting";
      r.summary = ended ? stepsSummary(r.steps, appName) : "";
      const last = r.steps[r.steps.length - 1];
      if (r.state === "stopped" && answered(last)) {
        // Settled by the person's answer: what did not happen, then what
        // ran before it, which stays.
        r.said = answeredWords(last);
        r.ran = r.summary ? "What ran before that stays: " + lowerFirst(r.summary) : "";
        r.summary = upperFirst(r.said) + (r.ran ? " " + r.ran : "");
      }
      r.failed = failedNote(r.steps);
      r.started_at = r.steps[0].time;
      r.ended_at = ended ? Math.max(...r.steps.map((x) => x.ended || x.time)) : null;
    }
    // The signs for Details: the request's, and each command's.
    r.sign = r.state in SIGNS ? r.state : "working";
    r.word = r.kind === "chat" ? SIGNS[r.sign] : requestWord(r.state, r.steps);
    r.steps = r.steps.map((st) => Object.assign({}, st, stepSign(st)));
  }
  out.sort((a, b) => b.started_at - a.started_at);
  return out;
}

/** The bar for a request with no chat turn once it ended: how it ended and
 *  a summary of what its commands did. */
function burstProgress(r) {
  const failed = r.state === "failed";
  const what = failed ? r.failed : r.summary;
  const sign = failed ? "failed" : r.state === "stopped" ? "stopped" : "finished";
  return {
    ...line(sign, r.said || "", sign === "stopped" ? r.word || SIGNS.stopped : SIGNS[sign]),
    active: false,
    stage: failed ? "failed" : r.state === "stopped" ? "stopped" : "done",
    detail: r.said ? r.ran : what,
    fraction: failed ? null : 1,
    started_at: r.started_at,
    ended_at: r.ended_at,
    steps: r.steps.length,
    phases: null,
    action: null,
    failed: null,
    who: r.who,
    took: r.ended_at ? clockText(r.ended_at - r.started_at) : null,
  };
}

module.exports = { taskProgress, requestList, replySummary, stepsSummary, failedNote, stepWords, askWords, printedProgress, printedClips, countOf, clockText, PHASES, BURST_GAP };
