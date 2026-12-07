// SPDX-License-Identifier: GPL-3.0-or-later
// A way forward after every failure the panel shows (core/wayforward.js,
// NOL-2290): one plain sentence and at most one button that fits. "Try
// again" where repeating costs nothing, "Sign in" for a sign-in that ended,
// "Add credits" for too few credits, none where the panel's own button (Send,
// Stop) is the way or nothing can be pressed. One row per failure.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { wayForward, SIGN_IN_ENDED } = require("../core/wayforward");
const { ApiError, Unauthorized, NetworkError } = require("../core/api");
const { AGENT_URL, BILLING_URL } = require("../core/index");

const SIGN_IN = { label: "Sign in", do: "sign_in" };
const TRY_AGAIN = { label: "Try again", do: "chat_retry" };
const ADD_CREDITS = { label: "Add credits", url: BILLING_URL };
const OPEN_AGENT = { label: "Open NOLGIA Agent", url: AGENT_URL };

const offline = () => new NetworkError("connect ECONNREFUSED 127.0.0.1:443");
const ROWS = [
  // A sign-in that ended: wherever NOLGIA refused the sign-in (the
  // connection, the chat, a result) or it ran out before connecting.
  ["a sign-in that ended", "signed_out", new Unauthorized(401, { title: "Unauthorized" }),
    { kind: "signed_out", text: "The NOLGIA sign-in has ended. Sign in again, and the panel goes on where it was.", action: SIGN_IN }],
  ["a sign-in that ran out before connecting", "signed_out", null,
    { kind: "signed_out", text: "The NOLGIA sign-in has ended. Sign in again, and the panel goes on where it was.", action: SIGN_IN }],
  // The chat could not load (nothing tries again by itself).
  ["the chat did not load: offline", "chat_load", offline(),
    { kind: "network", text: "NOLGIA could not be reached (connect ECONNREFUSED 127.0.0.1:443), so the chat did not load.", action: TRY_AGAIN }],
  ["the chat did not load: a server error", "chat_load", new ApiError(503, { title: "Service Unavailable" }),
    { kind: "network", text: "NOLGIA could not answer just now (503), so the chat did not load.", action: TRY_AGAIN }],
  ["the chat did not load: refused", "chat_load", new ApiError(400, { detail: "bad session id" }),
    { kind: "error", text: "NOLGIA answered: bad session id.", action: TRY_AGAIN }],
  // The connection lost while the Agent works: the reply is read again by itself.
  ["a reply could not be read: offline", "chat_read", offline(),
    { kind: "network", text: "NOLGIA could not be reached (connect ECONNREFUSED 127.0.0.1:443). The reply shows here once the connection is back.", action: null }],
  ["a reply could not be read: a server error", "chat_read", new ApiError(502, { title: "Bad Gateway" }),
    { kind: "network", text: "NOLGIA could not answer just now (502). The reply shows here once it answers.", action: null }],
  // A message not sent: it stays in the box and Send is the way (a second
  // button would start a paid turn).
  ["a message not sent: offline", "chat_send", offline(),
    { kind: "error", text: "NOLGIA could not be reached (connect ECONNREFUSED 127.0.0.1:443). The message is still in the box: send it again once the connection is back.", action: null }],
  ["a message not sent: a server error", "chat_send", new ApiError(500, { title: "Internal Server Error" }),
    { kind: "error", text: "NOLGIA could not take the message just now (500). It is still in the box: send it again in a moment.", action: null }],
  ["too few credits to send", "chat_send", new ApiError(402, { title: "Payment Required", code: "insufficient_credits" }),
    { kind: "credits", text: "The account is out of credits for NOLGIA Agent, so the message was not sent. Add credits on nolgia.ai, then send it again.", action: ADD_CREDITS }],
  ["no NOLGIA Agent yet", "chat_send", new ApiError(404, { detail: "no agent is provisioned for this account" }),
    { kind: "no_agent", text: "NOLGIA Agent is not set up on this account yet. Open NOLGIA Agent on nolgia.ai once to start it, then come back here.", action: OPEN_AGENT }],
  ["NOLGIA Agent not allowed here", "chat_send", new ApiError(403, {}),
    { kind: "error", text: "This account cannot use NOLGIA Agent here.", action: OPEN_AGENT }],
  ["NOLGIA Agent not allowed here, as NOLGIA says it", "chat_send", new ApiError(403, { detail: "NOLGIA Agent is not part of this plan." }),
    { kind: "error", text: "NOLGIA Agent is not part of this plan.", action: OPEN_AGENT }],
  ["a workflow NOLGIA has not published", "chat_send", new ApiError(400, { code: "workflow_not_published" }),
    { kind: "workflow", text: "That workflow is not on NOLGIA yet, so nothing was sent and nothing was charged. Write the request in the box instead.", action: null }],
  // Rows that were already fine: their words as they were.
  ["too many turns waiting", "chat_send", new ApiError(429, {}),
    { kind: "error", text: "NOLGIA Agent has too many turns waiting. Try again when one finishes.", action: null }],
  ["a turn still running", "chat_send", new ApiError(409, {}),
    { kind: "error", text: "NOLGIA Agent is still working on this chat. Wait for it, or press Stop.", action: null }],
  ["a message too long", "chat_too_long", null,
    { kind: "error", text: "That message is too long. Keep it under 8000 characters.", action: null }],
  ["NOLGIA refused the message", "chat_send", new ApiError(400, { detail: "unknown field \"app\"" }),
    { kind: "error", text: "NOLGIA answered: unknown field \"app\".", action: null }],
  ["anything else", "chat_send", new Error("this Premiere Pro is not connected to NOLGIA yet; turn on Connected and try again"),
    { kind: "error", text: "Something went wrong: this Premiere Pro is not connected to NOLGIA yet; turn on Connected and try again.", action: null }],
  // Stop that did not reach NOLGIA: Stop is still there.
  ["Stop did not reach NOLGIA", "chat_stop", offline(),
    { kind: "error", text: "NOLGIA could not be reached (connect ECONNREFUSED 127.0.0.1:443), so the turn was not stopped. Press Stop again once the connection is back.", action: null }],
  // A turn that failed: what the reply says, and Add credits for credits.
  ["a turn that ran out of credits", "chat_reply", { status: "failed", error_code: "insufficient_credits", error: "The wallet cannot pay." },
    { kind: "credits", text: "The account ran out of credits for NOLGIA Agent during this turn. Add credits on nolgia.ai to keep going.", action: ADD_CREDITS }],
  ["a turn NOLGIA Agent may not do", "chat_reply", { status: "failed", error_code: "access_denied" },
    { kind: "error", text: "This account cannot use NOLGIA Agent for that.", action: null }],
  ["a turn that ran out of time", "chat_reply", { status: "failed", error_code: "timeout", error: "It took over 15 minutes." },
    { kind: "error", text: "NOLGIA Agent ran out of time on this one. It took over 15 minutes.", action: null }],
  ["a turn that failed", "chat_reply", { status: "failed", error: "The model did not answer." },
    { kind: "error", text: "NOLGIA Agent could not finish this. The model did not answer.", action: null }],
  ["a turn stopped", "chat_reply", { status: "interrupted" }, { kind: "stopped", text: "Stopped.", action: null }],
  // The panel never heard from NOLGIA's invisible part.
  ["NOLGIA did not start in the app", "service", null,
    { kind: "service", text: "NOLGIA did not start in this app. Quit the app and open it again.", action: null }],
];

for (const [name, where, err, want] of ROWS) {
  test("way forward: " + name, () => {
    assert.deepEqual(wayForward(where, err), want);
  });
}

test("every way forward is one plain sentence or two, with at most one button, no pronoun, no HTTP, American spelling", () => {
  assert.equal(SIGN_IN_ENDED, wayForward("signed_out").text);
  for (const [name, where, err] of ROWS) {
    const way = wayForward(where, err);
    assert.equal(typeof way.text, "string", name);
    assert.doesNotMatch(way.text, /\b(you|your|yours|yourself)\b/i, name);
    assert.doesNotMatch(way.text, /\bHTTPS?\b|\bAPI\b|_/, name);
    assert.doesNotMatch(way.text, /\b(cancelled|colour|licence|centre|behaviour|grey)\b/i, name);
    if (way.action) {
      assert.deepEqual(Object.keys(way.action).sort(), way.action.url ? ["label", "url"] : ["do", "label"], name);
      assert.ok(["Sign in", "Try again", "Add credits", "Open NOLGIA Agent"].includes(way.action.label), name);
    }
  }
});
