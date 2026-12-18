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
//   minutes left", "stage": "scanning").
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

/** "3 of 6" anywhere in a text: [3, 6], or null. */
function countOf(text) {
  const m = /(\d+)\s+of\s+(\d+)/.exec(String(text || ""));
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  return n > 0 && k >= 1 && k <= n ? [k, n] : null;
}

/** The progress a tool printed in a step's output: the last "chunk",
 *  "eta", "estimate" and "stage" values, as JSON keys. */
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
  return found.stage || found.chunk || found.eta ? found : null;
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

/**
 * What the bar shows, or null for nothing.
 *
 * appName   the app's name ("Premiere Pro")
 * sending   the person's message is on its way
 * turn      the reply being worked on: {queued, waking, startedAt, steps: [AgentStep], stepCount}
 * last      the last reply that settled here: {status, startedAt, endedAt, stepCount}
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
    if (printed && printed.stage !== "done") {
      const parts = [];
      // An export that names its own part ("4 of 6") is newer than the tool's
      // last print: then the tool adds only the time left.
      if (fraction === null && printed.count) parts.push("part " + printed.count[0] + " of " + printed.count[1]);
      else if (fraction === null && printed.stage) parts.push(printed.stage);
      if (printed.eta) parts.push(printed.eta);
      if (parts.length && !(running && running.status === "approval")) {
        detail = detail ? detail + " · " + parts.join(", ") : parts.join(", ");
        if (fraction === null && printed.count) fraction = (printed.count[0] - 1) / printed.count[1];
      }
    }
    return Object.assign(base, { stage: "working", title, detail, fraction, phases: phases(2) });
  }
  if (last) {
    const took = clockText((last.endedAt || now) - (last.startedAt || last.endedAt || now));
    const ended = {
      complete: { stage: "done", title: "Done in " + took, detail: "NOLGIA Agent's reply is in the chat." },
      failed: { stage: "failed", title: "Stopped with a problem after " + took, detail: "What went wrong is in the chat." },
      interrupted: { stage: "stopped", title: "Stopped after " + took, detail: "" },
    }[last.status] || { stage: "done", title: "Finished after " + took, detail: "" };
    return Object.assign(ended, {
      active: false,
      fraction: last.status === "complete" ? 1 : null,
      started_at: last.startedAt || null,
      ended_at: last.endedAt || null,
      steps: last.stepCount || 0,
      phases: last.status === "complete" ? phases(3, true) : phases(2).map((p) => (p.state === "active" ? Object.assign(p, { state: "stopped" }) : p)),
    });
  }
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

module.exports = { taskProgress, stepWords, printedProgress, countOf, clockText, PHASES };
