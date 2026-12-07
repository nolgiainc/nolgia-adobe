// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// A way forward after every failure the panel shows (NOL-2290): one plain
// sentence and at most one button that fits. The panel only shows what this
// answers: {kind, text, action}, where action is null, {label, url} (a page
// on nolgia.ai) or {label, do} (a panel action).
//
// - "Try again" only where repeating costs nothing (reading the chat), never
//   where a paid turn would start: a message that was not sent stays in the
//   box, and Send is the way.
// - "Sign in" for a sign-in that ended; the panel goes on where it was.
// - "Add credits" for too few credits.
// - No button where the panel's own button (Send, Stop) is the way, where the
//   panel tries again by itself, or where nothing can be pressed.
// Customer copy takes no pronoun, and no status word a person does not use.

"use strict";

const { ApiError, Unauthorized, NetworkError } = require("./api");
const { AGENT_URL, BILLING_URL } = require("./index");

const MAX_CHARS = 8000; // SubmitAgentMessageRequest.content: the longest message the chat sends

const SIGN_IN_ENDED = "The NOLGIA sign-in has ended. Sign in again, and the panel goes on where it was.";

const SIGN_IN = { label: "Sign in", do: "sign_in" };
const TRY_AGAIN = { label: "Try again", do: "chat_retry" };
const ADD_CREDITS = { label: "Add credits", url: BILLING_URL };
const OPEN_AGENT = { label: "Open NOLGIA Agent", url: AGENT_URL };

function way(kind, text, action = null) {
  return { kind, text, action: action ? Object.assign({}, action) : null };
}

// NOLGIA could not answer for now (a status a person may read, never a word
// for it): a server error, a timeout, too many requests.
function busy(err) {
  return err instanceof ApiError && (err.status >= 500 || err.status === 408);
}

// NOLGIA's own words, as the chat said them before.
function answered(err) {
  return "NOLGIA answered: " + (err.detail || err.title || "error " + err.status) + ".";
}

function otherwise(err) {
  if (err instanceof ApiError) return answered(err);
  return "Something went wrong: " + ((err && err.message) || err) + ".";
}

// What a failed or stopped reply says (`row`: the reply as NOLGIA keeps it).
function afterTurn(row) {
  const r = row || {};
  if (r.status === "interrupted") return way("stopped", "Stopped.");
  const detail = String(r.error || "").trim();
  switch (r.error_code) {
    case "insufficient_credits":
      return way("credits", "The account ran out of credits for NOLGIA Agent during this turn. Add credits on nolgia.ai to keep going.", ADD_CREDITS);
    case "timeout":
      return way("error", "NOLGIA Agent ran out of time on this one." + (detail ? " " + detail : ""));
    case "access_denied":
      return way("error", detail || "This account cannot use NOLGIA Agent for that.");
    default:
      return way("error", "NOLGIA Agent could not finish this." + (detail ? " " + detail : ""));
  }
}

// A message NOLGIA did not take.
function afterSend(err) {
  if (err instanceof ApiError) {
    const detail = String(err.detail || "");
    if (err.code === "workflow_not_published") {
      return way("workflow", "That workflow is not on NOLGIA yet, so nothing was sent and nothing was charged. Write the request in the box instead.");
    }
    if (err.status === 404 && /no agent/i.test(detail)) {
      return way("no_agent", "NOLGIA Agent is not set up on this account yet. Open NOLGIA Agent on nolgia.ai once to start it, then come back here.", OPEN_AGENT);
    }
    if (err.status === 402 || err.code === "insufficient_credits") {
      return way("credits", "The account is out of credits for NOLGIA Agent, so the message was not sent. Add credits on nolgia.ai, then send it again.", ADD_CREDITS);
    }
    if (err.status === 429) return way("error", "NOLGIA Agent has too many turns waiting. Try again when one finishes.");
    if (err.status === 409) return way("error", "NOLGIA Agent is still working on this chat. Wait for it, or press Stop.");
    if (err.status === 403) return way("error", detail || "This account cannot use NOLGIA Agent here.", OPEN_AGENT);
    if (busy(err)) return way("error", "NOLGIA could not take the message just now (" + err.status + "). It is still in the box: send it again in a moment.");
  }
  if (err instanceof NetworkError) {
    return way("error", "NOLGIA could not be reached (" + err.message + "). The message is still in the box: send it again once the connection is back.");
  }
  return way("error", otherwise(err));
}

/** After a failure at `where`, what the panel says and the one button it
 *  offers. `where` is one of:
 *  - "signed_out": NOLGIA no longer takes the sign-in (any 401), or it ran
 *    out before connecting;
 *  - "chat_load": the remembered chat could not be read when connecting;
 *  - "chat_read": a reply could not be read while the Agent works (the
 *    panel reads it again by itself);
 *  - "chat_send": a message NOLGIA did not take; "chat_too_long";
 *  - "chat_stop": Stop did not reach NOLGIA;
 *  - "chat_reply": a reply that failed or was stopped (`err` is the reply);
 *  - "service": the panel never heard from NOLGIA's invisible part. */
function wayForward(where, err = null) {
  if (where === "signed_out" || err instanceof Unauthorized) return way("signed_out", SIGN_IN_ENDED, SIGN_IN);
  switch (where) {
    case "chat_load":
      if (err instanceof NetworkError) return way("network", "NOLGIA could not be reached (" + err.message + "), so the chat did not load.", TRY_AGAIN);
      if (busy(err)) return way("network", "NOLGIA could not answer just now (" + err.status + "), so the chat did not load.", TRY_AGAIN);
      return way("error", otherwise(err), TRY_AGAIN);
    case "chat_read":
      if (err instanceof NetworkError) return way("network", "NOLGIA could not be reached (" + err.message + "). The reply shows here once the connection is back.");
      if (busy(err)) return way("network", "NOLGIA could not answer just now (" + err.status + "). The reply shows here once it answers.");
      return way("network", otherwise(err));
    case "chat_send":
      return afterSend(err);
    case "chat_too_long":
      return way("error", "That message is too long. Keep it under " + MAX_CHARS + " characters.");
    case "chat_stop":
      if (err instanceof NetworkError) {
        return way("error", "NOLGIA could not be reached (" + err.message + "), so the turn was not stopped. Press Stop again once the connection is back.");
      }
      if (busy(err)) return way("error", "NOLGIA could not answer just now (" + err.status + "), so the turn was not stopped. Press Stop again in a moment.");
      return way("error", otherwise(err));
    case "chat_reply":
      return afterTurn(err);
    case "service":
      return way("service", "NOLGIA did not start in this app. Quit the app and open it again.");
    default:
      return way("error", otherwise(err));
  }
}

module.exports = { wayForward, SIGN_IN_ENDED, MAX_CHARS };
