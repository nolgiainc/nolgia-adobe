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
// Pure functions of those inputs, so the tests drive every stage.
"use strict";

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
    // new turn in this chat when it finishes.
    ended = { stage: "background", title: "Replied after " + took + ": " + counted + " done", detail: "The scan goes on in the background. NOLGIA Agent picks it up here when it finishes." };
  } else if (short) {
    const lead = last.status === "complete" ? "The scan stopped" : why || (last.status === "failed" ? "What went wrong is in the chat." : "");
    ended = { stage: "stopped", title: "Stopped after " + took + ": " + counted + " done", detail: (lead ? lead.replace(/\.?$/, ". ") : "") + "Continue picks up from there." };
  } else {
    ended = {
      complete: { stage: "done", title: "Done in " + took, detail: "NOLGIA Agent's reply is in the chat." },
      failed: why
        ? { stage: "failed", title: "Stopped after " + took, detail: why + " Details are in the chat." }
        : { stage: "failed", title: "Stopped with a problem after " + took, detail: "What went wrong is in the chat." },
      interrupted: { stage: "stopped", title: "Stopped after " + took, detail: "" },
    }[last.status] || { stage: "done", title: "Finished after " + took, detail: "" };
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
 * now       seconds
 */
function taskProgress({ appName, sending = false, turn = null, last = null, activity = [], now = Date.now() / 1000 }) {
  const app = appName || "the app";
  if (sending) {
    return { active: true, stage: "sending", title: "Sending your message", detail: "", fraction: null, started_at: now, ended_at: null, phases: phases(0), steps: 0 };
  }
  if (turn) {
    const base = { active: true, started_at: turn.startedAt || now, ended_at: null, steps: turn.stepCount || 0, fraction: null };
    if (turn.queued) {
      return Object.assign(base, { stage: "queued", title: "Waiting for its turn", detail: "Your other NOLGIA Agent chats are still running.", phases: phases(1) });
    }
    if (turn.waking) {
      return Object.assign(base, { stage: "waking", title: "Waking up NOLGIA Agent", detail: "This takes about a minute.", phases: phases(1) });
    }
    const started = turn.startedAt || 0;
    const mine = (activity || []).filter((a) => a.time >= started - 5);
    const running = ["approval", "running", "received"].map((st) => mine.find((a) => a.status === st)).find(Boolean);
    const steps = (turn.steps || []).filter((s) => s.kind !== "message");
    const step = steps.length ? steps[steps.length - 1] : null;
    let title = "Working";
    let detail = "";
    let fraction = null;
    if (running && running.status === "approval") {
      title = "Waiting for you";
      detail = "Approve or decline the request at the top of this panel.";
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
    return Object.assign(base, { stage: "working", title, detail, fraction, phases: phases(2) });
  }
  if (last) return endedProgress(last, now);
  // No turn of this chat, but the Agent (from nolgia.ai, or another agent)
  // is working in this app: say what.
  const running = (activity || []).find((a) => a.status === "running" || a.status === "approval");
  if (running) {
    const title = running.status === "approval" ? "Waiting for you" : (COMMAND_WORDS[running.kind] || "Working in {app}").replace("{app}", app);
    const count = countOf(running.what);
    return {
      active: true,
      stage: "command",
      title,
      detail: running.status === "approval" ? "Approve or decline the request at the top of this panel." : running.what || "",
      fraction: count ? (count[0] - 1) / count[1] : null,
      started_at: running.time,
      ended_at: null,
      steps: 0,
      phases: null,
    };
  }
  return null;
}

module.exports = { taskProgress, stepWords, printedProgress, printedClips, countOf, clockText, PHASES };
