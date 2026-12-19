// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The state signs, the same in the three NOLGIA plugins (Premiere Pro here,
// DaVinci Resolve and Final Cut Pro too; NOL-2876). One shape and one color
// for each state, always shown with its word:
//
//   Working          a half circle that turns   white #E6E6E6
//   Waiting for you  a diamond                  amber #F2C14E
//   Finished         a check in a circle        green #7BD88F
//   Failed           a cross in a circle        red   #FF7B72
//   Stopped          a square                   gray  #B4B4B4
//   Answered         a check in a circle        gray  #B4B4B4
//
// Only these states carry a hue. Gray is for what the person (or the clock)
// settled: the square's word says which ("Stopped", "Denied" or "Not
// answered in time"), and the gray check marks a question from NOLGIA Agent
// that the person answered. Backlight Blue is kept for the one main button, so blue
// never means a state.
//
// The connection is not one of the states: Connected and Paused are words
// with a neutral sign. A connection the person must fix takes the Failed
// sign and says the fix.
//
// The panel draws the signs (js/panel.js); this file says which one and
// which words, so the tests read every case.
"use strict";

const { STATUS_LABELS } = require("./commands");

const SIGNS = {
  working: "Working",
  waiting: "Waiting for you",
  finished: "Finished",
  failed: "Failed",
  stopped: "Stopped",
  answered: "Answered",
};

// The gray square's words for a request the person answered, or did not.
const DENIED = "Denied";
const NOT_ANSWERED = "Not answered in time";

// A command's sign by its status. Expired is a failure: a command that
// waited for the person's OK until it expired says so by its answer
// ("timeout", Not answered in time), so an expired one without it ran and
// NOLGIA no longer took its result.
const STEP_SIGNS = {
  received: "working",
  running: "working",
  approval: "waiting",
  succeeded: "finished",
  failed: "failed",
  expired: "failed",
  cancelled: "stopped",
};

/** A command's sign and word in Details, from its status and, for one that
 *  waited for the person, how they answered (`answer`: "denied" or
 *  "timeout", set by the controller's askPerson). The word is the activity
 *  list's (Received, Running, Done, Expired), as in DaVinci Resolve's
 *  Details; a command called off says Stopped, as a request does. */
function stepSign(step) {
  const status = step && step.status;
  if (step && step.answer === "denied") return { sign: "stopped", word: DENIED };
  if (step && step.answer === "timeout") return { sign: "stopped", word: NOT_ANSWERED };
  const sign = STEP_SIGNS[status] || "working";
  return { sign, word: status === "cancelled" ? SIGNS.stopped : STATUS_LABELS[status] || SIGNS[sign] };
}

/**
 * The connection line at the top of the panel: a neutral sign and a word,
 * or the Failed sign and the fix.
 *
 * sign  "connected" (two arrows), "connecting" (the arrows, dim), "paused"
 *       (two bars), "failed", or null for none
 * word  the word, in bold
 * rest  the rest of the line, or ""
 * tip   what the word means, for the tooltip
 *
 * login       a sign in is on its way: {user_code} or {}
 * signedIn    signed in
 * worker      the connection, or null: {state, stopping, statusText}
 * message     what the controller last said about signing in ("" for nothing)
 * appName     "Premiere Pro"
 */
function connectionLine({ login = null, signedIn = false, worker = null, message = "", appName = "this app" }) {
  const here = "this " + appName;
  if (login) {
    return {
      sign: null,
      word: "Signing in",
      rest: login.user_code ? "Enter code " + login.user_code + " in your browser." : "Opening the sign in page.",
      tip: "",
    };
  }
  // A sign in NOLGIA no longer accepts: the one fix is to sign in again.
  const refused = (text) => /sign in again/i.test(String(text || ""));
  if (worker && worker.state === "signed_out" && refused(worker.statusText)) {
    return { sign: "failed", word: SIGNS.failed, rest: worker.statusText, tip: "" };
  }
  if (!signedIn) {
    if (refused(message)) return { sign: "failed", word: SIGNS.failed, rest: message, tip: "" };
    if (message === "Signed out.") return { sign: null, word: "Signed out", rest: "", tip: "" };
    return { sign: null, word: "Not signed in", rest: message && message !== "Sign in to NOLGIA first." ? message : "", tip: "" };
  }
  if (!worker) {
    return { sign: "paused", word: "Paused", rest: "", tip: "NOLGIA does nothing in " + here + " until you click Resume." };
  }
  if (worker.stopping) return { sign: "paused", word: "Pausing", rest: "", tip: "" };
  if (worker.state === "connected") {
    return { sign: "connected", word: "Connected", rest: "", tip: "NOLGIA can work in " + here + ". Pause stops it until you resume." };
  }
  if (worker.state === "connecting") return { sign: "connecting", word: "Connecting", rest: "", tip: "" };
  if (worker.state === "retrying") return { sign: "connecting", word: "Connecting", rest: worker.statusText || "", tip: "" };
  return { sign: "paused", word: "Paused", rest: "", tip: "NOLGIA does nothing in " + here + " until you click Resume." };
}

module.exports = { SIGNS, DENIED, NOT_ANSWERED, stepSign, connectionLine };
