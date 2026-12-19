// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The state signs, the same in the three NOLGIA plugins (core/signs.js,
// NOL-2876): each state's sign and word, the gray sign for what the person
// settled, and the connection line, which is not a state.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SIGNS, stepSign, connectionLine } = require("../core/signs");
const { costParts } = require("../core/chat");

test("five states, five words; nothing else carries a sign's hue", () => {
  assert.deepEqual(SIGNS, { working: "Working", waiting: "Waiting for you", finished: "Finished", failed: "Failed", stopped: "Stopped", answered: "Answered" });
});

test("a command's sign and word, by its status and how the person answered", () => {
  const sign = (status, answer) => stepSign({ status, answer });
  // the activity list's words, as in DaVinci Resolve's Details
  assert.deepEqual(sign("received"), { sign: "working", word: "Received" });
  assert.deepEqual(sign("running"), { sign: "working", word: "Running" });
  assert.deepEqual(sign("approval"), { sign: "waiting", word: "Waiting for you" });
  assert.deepEqual(sign("succeeded"), { sign: "finished", word: "Done" });
  assert.deepEqual(sign("failed"), { sign: "failed", word: "Failed" });
  // called off: Stopped, as a request says it
  assert.deepEqual(sign("cancelled"), { sign: "stopped", word: "Stopped" });
  // it ran and expired before NOLGIA took its result: a failure
  assert.deepEqual(sign("expired"), { sign: "failed", word: "Expired" });
  assert.deepEqual(sign(undefined), { sign: "working", word: "Working" });
  // Deny, and no answer in time: the person (or the clock) settled it, so
  // gray, with the word for which
  assert.deepEqual(sign("failed", "denied"), { sign: "stopped", word: "Denied" });
  assert.deepEqual(sign("failed", "timeout"), { sign: "stopped", word: "Not answered in time" });
  // still waiting for the OK when it expired: not answered in time, no failure
  assert.deepEqual(sign("expired", "timeout"), { sign: "stopped", word: "Not answered in time" });
});

test("the connection line: neutral signs for Connected and Paused, the Failed sign with the fix", () => {
  const app = { appName: "Premiere Pro" };
  const on = (worker, extra = {}) => connectionLine(Object.assign({ signedIn: true, worker }, app, extra));

  const connected = on({ state: "connected", statusText: "Connected. NOLGIA can work in this Premiere Pro." });
  assert.equal(connected.sign, "connected");
  assert.equal(connected.word, "Connected");
  assert.equal(connected.rest, "");
  assert.equal(connected.tip, "NOLGIA can work in this Premiere Pro. Pause stops it until you resume.");

  assert.deepEqual(on(null), { sign: "paused", word: "Paused", rest: "", tip: "NOLGIA does nothing in this Premiere Pro until you click Resume." });
  assert.equal(on({ state: "off", statusText: "Switched off." }).word, "Paused");
  assert.equal(on({ state: "connected", stopping: true }).word, "Pausing");
  assert.deepEqual(on({ state: "connecting", statusText: "Connecting to NOLGIA..." }), { sign: "connecting", word: "Connecting", rest: "", tip: "" });
  // trying again by itself: no fix for the person, so no Failed sign
  const retrying = on({ state: "retrying", statusText: "Cannot reach NOLGIA (timed out). Trying again in 4 s." });
  assert.equal(retrying.sign, "connecting");
  assert.equal(retrying.rest, "Cannot reach NOLGIA (timed out). Trying again in 4 s.");

  // a sign in NOLGIA no longer accepts: the Failed sign, and the fix
  const refused = connectionLine(Object.assign({ signedIn: false, message: "NOLGIA did not accept your sign in. Sign in again." }, app));
  assert.deepEqual(refused, { sign: "failed", word: "Failed", rest: "NOLGIA did not accept your sign in. Sign in again.", tip: "" });
  assert.equal(connectionLine(Object.assign({ signedIn: false, message: "Your NOLGIA sign in expired. Sign in again." }, app)).sign, "failed");
  assert.equal(on({ state: "signed_out", statusText: "NOLGIA did not accept your sign in. Sign in again." }).sign, "failed");

  // not signed in, signing in, signed out: words, no sign
  assert.deepEqual(connectionLine(Object.assign({ signedIn: false }, app)), { sign: null, word: "Not signed in", rest: "", tip: "" });
  assert.deepEqual(connectionLine(Object.assign({ signedIn: false, message: "Signed out." }, app)), { sign: null, word: "Signed out", rest: "", tip: "" });
  assert.deepEqual(connectionLine(Object.assign({ login: { user_code: "ABCD-EFGH" } }, app)), { sign: null, word: "Signing in", rest: "Enter code ABCD-EFGH in your browser.", tip: "" });
  assert.equal(connectionLine(Object.assign({ login: {} }, app)).rest, "Opening the sign in page.");
});

test("the price beside Send, and the rest of the cost line under it", () => {
  const tail = " You can also use Claude, Cursor, Codex or another agent with NOLGIA connected.";
  assert.deepEqual(costParts({ rate: 10, typical: 40, cap: 200 }), { price: "about 40 credits a turn", note: "On your model, never more than 200 for its own work." + tail });
  assert.deepEqual(costParts({ rate: 10, typical: 40, cap: null }), { price: "about 40 credits a turn", note: "On your model." + tail });
  assert.deepEqual(costParts({ rate: 70, typical: null, cap: null }), { price: "from 70 credits a turn", note: "On your model." + tail });
  assert.deepEqual(costParts(null), { price: "from 10 credits a turn", note: tail.trim() });
  for (const p of [costParts(null), costParts({ rate: 10, typical: 40, cap: 200 })]) {
    assert.doesNotMatch(p.price + p.note, /free/i);
    assert.doesNotMatch(p.price + p.note, /[–—]/);
  }
});
