// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The chat in the NOLGIA panel: what the person types goes to their NOLGIA
// Agent, which works in this app (After Effects, Premiere Pro or
// Illustrator) through the plugin, and its replies come back here.
//
// It lives in the invisible part (the Controller), like the connection, so
// a turn keeps going when the panel is closed; the panel shows view() and
// sends the buttons. It uses the routes nolgia.ai's own chat uses (POST
// /agent/messages, then the pending reply row read until it settles), so a
// chat started here is the same chat on nolgia.ai/agent. One chat per app
// copy (instance id): its session id is remembered, "New chat" starts
// another. The session is pinned to this app (`app` on POST /agent/sessions:
// the app and the instance id its bridge session uses), so every turn tells
// the Agent the conversation is about this window. A pin cannot be added
// later, so a session without this instance's pin is never used here.
//
// The same chat as NOLGIA for Photoshop's (core/chat.js there), with the
// app named by the owner and Node's timers.
//
// One message is one turn: while the Agent works, the box waits (Stop ends
// the turn). A message sent mid-turn would either reach the running turn or
// become a turn of its own, billed on its own, depending on the Agent's
// pod, and the person could not tell which before sending.
"use strict";

const { ApiError, Unauthorized, NetworkError, SIGN_IN_REFUSED, answerText, inBrackets } = require("./api");
const { AGENT_URL, BILLING_URL } = require("./index");
const { timers } = require("./util");
const { taskProgress, requestList, printedClips } = require("./progress");

// The line under the chat box: NOLGIA Agent first (the work never needs to
// leave NOLGIA), with what a turn typically costs on the person's own model
// and the most a turn's own work is ever billed (GET /agent/models for the
// Agent's brain: typical_turn_credits and turn_ceiling_credits), then the
// familiar agents NOLGIA connects to (Claude, Cursor and Codex; nolgia.ai/mcp
// has the setup). An API that does not publish the typical turn yet gives the
// flat minimum ("each turn from N"); one that does not answer, the lowest rate.
const AGENTS_TAIL = " You can also use Claude, Cursor, Codex or another agent with NOLGIA connected.";
const COST_LINE = "NOLGIA Agent works right here, each turn from 10 credits." + AGENTS_TAIL;
const COST_LINE_RATE = "NOLGIA Agent works right here, each turn from {credits} credits on your model." + AGENTS_TAIL;
const COST_LINE_TYPICAL = "NOLGIA Agent works right here, about {typical} credits a turn on your model." + AGENTS_TAIL;
const COST_LINE_TYPICAL_CAP = "NOLGIA Agent works right here, about {typical} credits a turn on your model, never more than {cap} for its own work." + AGENTS_TAIL;

const MAX_CHARS = 8000; // SubmitAgentMessageRequest.content
const SESSION_NAME_MAX = 80;
const ROWS_SHOWN = 40;
const WAKE_EVERY = 10 * 60; // seconds between wake calls, like the site's chat
// A reply that came while the Agent's scan goes on in the background: the
// platform starts a new turn in this chat when the scan finishes (a user row
// with origin "background" and a pending reply this panel did not send).
// The chat reads for it this often, for this long.
const WATCH_EVERY = 30; // seconds
const WATCH_FOR = 6 * 3600; // seconds
// The chat turns kept for the Details list.
const TURNS_KEPT = 12;

/** How long to wait before the next read of a pending reply: quick at
 *  first, slower once a turn has run for a while. */
function pollDelay(pendingFor) {
  if (pendingFor < 30) return 1500;
  if (pendingFor < 120) return 3000;
  return 5000;
}

/** The session's name in the chat list on nolgia.ai: the app's name
 *  ("Premiere Pro: ") and the message's first six words. */
function sessionName(text, appName) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  const name = appName + ": " + (words || "New chat");
  return name.length > SESSION_NAME_MAX ? name.slice(0, SESSION_NAME_MAX - 3).trimEnd() + "..." : name;
}

/** An RFC 3339 time as a string that sorts in time order, to the
 *  microsecond the API serves (Date keeps only milliseconds, and "...01Z"
 *  sorts after "...01.5Z" as plain text). */
function timeKey(stamp) {
  const m = /^(.*?T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(String(stamp || ""));
  if (!m) return "0".repeat(21);
  const seconds = Date.parse(m[1] + m[3]);
  if (!Number.isFinite(seconds)) return "0".repeat(21);
  return String(seconds).padStart(15, "0") + ((m[2] || "") + "000000").slice(0, 6);
}

function byTime(a, b) {
  const ka = timeKey(a.created_at);
  const kb = timeKey(b.created_at);
  if (ka === kb) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return ka < kb ? -1 : 1;
}

/** What one turn costs on the Agent's brain (the default brain's when none
 *  is chosen): {rate, typical, cap} from the catalogue, typical and cap null
 *  when the API does not publish them; null when the brain is unknown. */
function turnRate(agent, models) {
  if (!agent || !Array.isArray(models)) return null;
  const chosen = agent.model ? models.find((m) => m && m.model === agent.model) : models.find((m) => m && m.default);
  if (!chosen) return null;
  const whole = (n) => (Number.isInteger(n) && n > 0 ? n : null);
  const rate = whole(chosen.turn_credits);
  if (!rate) return null;
  const typical = whole(chosen.typical_turn_credits);
  const cap = whole(chosen.turn_ceiling_credits);
  return { rate, typical: typical && typical >= rate ? typical : null, cap: cap && typical && cap >= typical ? cap : null };
}

/** The cost line under the box. */
function costLine(rate) {
  if (!rate) return COST_LINE;
  if (rate.typical && rate.cap) return COST_LINE_TYPICAL_CAP.replace("{typical}", String(rate.typical)).replace("{cap}", String(rate.cap));
  if (rate.typical) return COST_LINE_TYPICAL.replace("{typical}", String(rate.typical));
  return COST_LINE_RATE.replace("{credits}", String(rate.rate));
}

/** The cost beside Send, in two parts: `price` sits next to the button
 *  ("about 40 credits a turn"), `note` is the rest of the cost line, in one
 *  small line under it. */
function costParts(rate) {
  if (rate && rate.typical) {
    return {
      price: "about " + rate.typical + " credits a turn",
      note: "On your model" + (rate.cap ? ", never more than " + rate.cap + " for its own work." : ".") + AGENTS_TAIL,
    };
  }
  if (rate) return { price: "from " + rate.rate + " credits a turn", note: "On your model." + AGENTS_TAIL };
  return { price: "from 10 credits a turn", note: AGENTS_TAIL.trim() };
}

/** A failed or stopped reply, in words for the panel. */
function failureText(row) {
  if (row.status === "interrupted") return "Stopped.";
  const detail = String(row.error || "").trim();
  switch (row.error_code) {
    case "insufficient_credits":
      return "You are out of credits for NOLGIA Agent. Add credits on nolgia.ai to keep going.";
    case "timeout":
      return "NOLGIA Agent ran out of time on this one." + (detail ? " " + detail : "");
    case "access_denied":
      return detail || "Your account cannot use NOLGIA Agent for this.";
    default:
      return "NOLGIA Agent could not finish this." + (detail ? " " + detail : "");
  }
}

// --------------------------------------------------------- reply formatting

const LINK_RE = /\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)|(https:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** One line of a reply as text pieces: plain, bold, or a link. Markdown
 *  emphasis and code marks are dropped; only https links become links. */
function inlineParts(line) {
  const parts = [];
  const pushText = (text) => {
    if (!text) return;
    const pieces = text.split(/(\*\*[^*]+\*\*)/g);
    for (const piece of pieces) {
      if (!piece) continue;
      const bold = /^\*\*[^*]+\*\*$/.test(piece);
      const clean = (bold ? piece.slice(2, -2) : piece).replace(/`/g, "").replace(/(^|\s)\*(\S[^*]*\S|\S)\*(?=\s|$)/g, "$1$2");
      if (clean) parts.push(bold ? { text: clean, bold: true } : { text: clean });
    }
  };
  let last = 0;
  LINK_RE.lastIndex = 0;
  let m;
  while ((m = LINK_RE.exec(line))) {
    pushText(line.slice(last, m.index));
    if (m[2]) parts.push({ text: m[1], href: m[2] });
    else parts.push({ text: m[3], href: m[3] });
    last = m.index + m[0].length;
  }
  pushText(line.slice(last));
  return parts;
}

/** A reply as blocks the panel draws: paragraphs and list items. */
function formatReply(text) {
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: "p", parts: inlineParts(paragraph.join(" ")) });
    paragraph = [];
  };
  for (const raw of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || /^```/.test(line) || /^(-{3,}|\*{3,})$/.test(line)) {
      flush();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: "p", parts: [{ text: heading[1].replace(/\*\*/g, ""), bold: true }] });
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      blocks.push({ type: "li", parts: inlineParts(item[1]) });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

// ------------------------------------------------------------------ the chat

class AgentChat {
  /** `owner` (the Controller gives one, chatOwner()): app {app, name},
   *  api(), instanceId (the bridge session's, null while not connected),
   *  apiUrl, accountEmail(), recall(instanceId), remember(instanceId, value),
   *  bump(), log(),
   *  authFailed(text). */
  // Node's timers (core/util.js): a CEP page may throttle the page's own.
  constructor(owner, { clock = () => Date.now() / 1000, schedule = (fn, ms) => timers.setTimeout(fn, ms), cancel = (t) => timers.clearTimeout(t) } = {}) {
    this.owner = owner;
    this.clock = clock;
    this._schedule = schedule;
    this._cancel = cancel;
    // The turns this panel saw, oldest first, kept across New chat so the
    // Details list keeps its requests: {id, asked, startedAt, endedAt, status, reply}.
    this.turnLog = [];
    this._clear();
  }

  _clear() {
    this.sessionId = null;
    this.rows = new Map(); // id -> AgentMessage
    this.sending = false;
    this.stopping = false;
    this.notice = null; // {kind, text, action: {label, url}|null}
    this.agent = undefined; // GET /agent: undefined unread, null none
    this.rate = null; // {rate, typical, cap}: what a turn costs on the Agent's brain, when known
    this.loaded = false;
    this.instanceId = null; // the instance this chat was read for
    this._generation = (this._generation || 0) + 1;
    this._timer = null;
    this._pendingSince = {};
    this.turn = null; // the reply being worked on: {id, startedAt, steps, stepCount, since, off, clips}
    this.lastTurn = null; // the last reply that settled while this panel watched: {status, errorCode, error, startedAt, endedAt, stepCount, clips}
    this._watchUntil = 0; // reading for a background turn until then (clock seconds)
    this._lastWake = 0;
    this._loading = null;
    this._unread = null; // why the newest reply could not be read, as the log has it
  }

  // ------------------------------------------------------------ lifecycle

  /** Connected: read the remembered chat (if it is this account's and this
   *  instance's) and what the Agent is up to. Again for another instance
   *  (a second copy of the app holds its own). */
  start() {
    if (this._loading && this.instanceId === this.owner.instanceId) return this._loading;
    if (this._loading) this.reset({ forget: false });
    const gen = this._generation;
    this.instanceId = this.owner.instanceId;
    this._loading = (async () => {
      const saved = this._recall();
      if (saved && saved.id) this.sessionId = await this._pinnedHere(saved.id);
      if (gen !== this._generation) return;
      await this._readAgent(gen);
      if (this.sessionId) await this._loadTranscript(gen);
      if (gen !== this._generation) return;
      this.loaded = true;
      this._afterRead(gen);
      this.owner.bump();
    })().catch((err) => this._readFailed(err, gen));
    return this._loading;
  }

  /** Signed out, or the sign in changed: forget this chat on this computer. */
  reset({ forget = true } = {}) {
    this._stopTimer();
    if (forget) this._remember(null);
    this._clear();
    this.owner.bump();
  }

  /** "New chat": the next message starts a fresh session. */
  newChat() {
    this._stopTimer();
    this._remember(null);
    const agent = this.agent;
    const rate = this.rate;
    const instanceId = this.instanceId;
    this._clear();
    this.agent = agent;
    this.rate = rate;
    this.instanceId = instanceId;
    this._loading = Promise.resolve();
    this.loaded = true;
    this.owner.bump();
  }

  _recall() {
    let saved = null;
    try {
      saved = this.instanceId ? this.owner.recall(this.instanceId) : null;
    } catch (err) {
      saved = null;
    }
    if (!saved || typeof saved !== "object" || !saved.id) return null;
    if (saved.api && saved.api !== this.owner.apiUrl) return null;
    const email = this.owner.accountEmail();
    if (saved.email && email && saved.email !== email) return null;
    return saved;
  }

  /** The remembered session's id when it is still there and pinned to this
   *  install, else null (and forgotten). */
  async _pinnedHere(id) {
    let session;
    try {
      session = await this.owner.api().getAgentSession(id);
    } catch (err) {
      if (err instanceof ApiError && !(err instanceof Unauthorized) && (err.status === 404 || err.status === 400)) {
        this._remember(null);
        return null;
      }
      throw err;
    }
    const pin = session && session.app;
    // The instance read at start(), not the live one: a connection that
    // drops meanwhile must not make a good chat look foreign.
    if (!pin || pin.app !== this.owner.app.app || pin.instance_id !== this.instanceId || session.archived_at) {
      this._remember(null);
      return null;
    }
    return session.id;
  }

  _remember(id) {
    try {
      if (this.instanceId) this.owner.remember(this.instanceId, id ? { id, api: this.owner.apiUrl, email: this.owner.accountEmail() || "" } : null);
    } catch (err) {
      // a convenience only
    }
  }

  // ---------------------------------------------------------------- reads

  async _readAgent(gen) {
    const api = this.owner.api();
    try {
      const agent = await api.getAgent();
      if (gen === this._generation) this.agent = agent;
    } catch (err) {
      if (err instanceof Unauthorized) throw err;
      // the chat still works; this only names a sleeping agent
    }
    if (!this.agent) return;
    try {
      const rate = turnRate(this.agent, await api.listAgentModels());
      if (gen === this._generation) this.rate = rate;
    } catch (err) {
      // the cost line falls back to the site's words
    }
  }

  async _loadTranscript(gen) {
    const api = this.owner.api();
    let since = null;
    for (let page = 0; page < 20; page++) {
      let rows;
      try {
        rows = await api.listAgentMessages(this.sessionId, { since, limit: 200 });
      } catch (err) {
        if (err instanceof ApiError && !(err instanceof Unauthorized) && (err.status === 404 || err.status === 400)) {
          // The remembered chat is gone (deleted on nolgia.ai): start a new one.
          if (gen === this._generation) {
            this.sessionId = null;
            this._remember(null);
          }
          return;
        }
        throw err;
      }
      if (gen !== this._generation) return;
      this._merge(rows);
      if (rows.length < 200) return;
      since = rows[rows.length - 1].created_at;
    }
  }

  /** Rows from NOLGIA, or (`local`) the ones a send just made, shown until
   *  NOLGIA's own copies replace them. Only NOLGIA's times are read back as
   *  `since`, so this computer's clock never hides a row. */
  _merge(rows, { local = false } = {}) {
    for (const row of rows || []) {
      if (!row || !row.id) continue;
      if (this.sessionId && row.session_id && row.session_id !== this.sessionId) continue;
      const was = this.rows.get(row.id);
      this.rows.set(row.id, Object.assign({}, was || {}, row, { local }));
      if (row.status === "pending" && !this._pendingSince[row.id]) this._pendingSince[row.id] = this.clock();
      if (row.status !== "pending") delete this._pendingSince[row.id];
      if (row.role === "agent") this._trackTurn(row, local, !was);
    }
  }

  /** The person's message a reply answers: its user_message_id, else the
   *  user row just before it. */
  _askedFor(row) {
    const own = row.user_message_id ? this.rows.get(row.user_message_id) : null;
    if (own) return own.content || "";
    const all = this.messages();
    const at = all.findIndex((r) => r.id === row.id);
    for (let i = (at < 0 ? all.length : at) - 1; i >= 0; i -= 1) if (all[i].role === "user") return all[i].content || "";
    return "";
  }

  /** A settled reply that asks the person a question with answers to pick
   *  (the panel shows them as buttons under it). */
  _asks(row) {
    return Boolean(row.status === "complete" && row.question && Array.isArray(row.question.options) && row.question.options.length);
  }

  /** The turn log's entry for a reply, made on first sight. */
  _logTurn(row, startedAt) {
    let entry = this.turnLog.find((t) => t.id === row.id);
    if (!entry) {
      entry = { id: row.id, asked: this._askedFor(row), startedAt, endedAt: null, status: "pending", reply: "" };
      this.turnLog.push(entry);
      if (this.turnLog.length > TURNS_KEPT) this.turnLog.splice(0, this.turnLog.length - TURNS_KEPT);
    }
    return entry;
  }

  /** The progress bar's turn: it starts when a reply is pending (from when
   *  NOLGIA made the row, for a turn already running when the panel opened)
   *  and ends when that reply settles. */
  _trackTurn(row, local = false, fresh = false) {
    const made = Date.parse(row.created_at) / 1000;
    if (row.status === "pending") {
      if (this.turn && this.turn.id === row.id) {
        // NOLGIA's own copy of a row this panel made up (a turn found running): its real start
        if (!local && Number.isFinite(made) && made < this.turn.startedAt) {
          this.turn.startedAt = made;
          this._logTurn(row, made).startedAt = made;
        }
        return;
      }
      const seen = this.clock();
      const startedAt = Number.isFinite(made) && made <= seen + 1 ? Math.min(made, seen) : seen;
      // Any pending reply is a turn, also one this panel did not send (the
      // platform's turn when background work finished, or one from nolgia.ai).
      this.turn = { id: row.id, startedAt, steps: [], stepCount: 0, since: null, off: false, clips: null };
      this._logTurn(row, startedAt);
      this.lastTurn = null;
      this._watchUntil = 0;
    } else if (this.turn && this.turn.id === row.id) {
      const turn = this.turn;
      const endedAt = this.clock();
      Object.assign(this._logTurn(row, turn.startedAt), { endedAt, status: row.status, reply: row.content || "", asks: this._asks(row) });
      this.lastTurn = {
        id: row.id,
        status: row.status,
        errorCode: row.error_code || null,
        error: row.error || "",
        startedAt: turn.startedAt,
        endedAt,
        stepCount: turn.stepCount,
        clips: turn.clips,
        asks: this._asks(row),
      };
      this.turn = null;
      // The reply came while the scan goes on by itself: read for the turn
      // the platform starts when it finishes.
      const clips = turn.clips;
      if (row.status === "complete" && clips && clips.done < clips.of && !clips.stopped) this._watchUntil = this.clock() + WATCH_FOR;
    } else if (fresh && !this.turn && this._watchUntil) {
      // The background turn ran and ended between two reads: its end is the bar's.
      const ended = Date.parse(row.completed_at) / 1000;
      const startedAt = Number.isFinite(made) ? made : this.clock();
      const endedAt = Number.isFinite(ended) && ended >= startedAt ? ended : this.clock();
      Object.assign(this._logTurn(row, startedAt), { endedAt, status: row.status, reply: row.content || "", asks: this._asks(row) });
      this.lastTurn = {
        id: row.id,
        status: row.status,
        errorCode: row.error_code || null,
        error: row.error || "",
        startedAt,
        endedAt,
        stepCount: 0,
        clips: null,
        asks: this._asks(row),
      };
      this._watchUntil = 0;
    }
  }

  /** The Agent's newest steps for the progress bar. Never a notice and never
   *  a sign out: a sign in that may not read steps leaves the bar to the
   *  chat and this app's commands. */
  async _readSteps(gen) {
    const turn = this.turn;
    const row = turn ? this.rows.get(turn.id) : null;
    if (!turn || turn.off || !this.sessionId || !row || row.queued) return;
    try {
      const steps = await this.owner.api().listAgentSteps(this.sessionId, { since: turn.since, limit: 100 });
      if (gen !== this._generation || this.turn !== turn) return;
      for (const step of steps) {
        turn.steps.push(step);
        if (step.at) turn.since = step.at;
        if (step.kind !== "message") turn.stepCount += 1;
        // The newest clips a scan printed, kept for the whole turn: the last
        // steps before a turn is cut off may be sleeps that print nothing.
        const clips = step.kind !== "message" ? printedClips(step.detail_output) : null;
        if (clips) turn.clips = clips;
      }
      if (turn.steps.length > 40) turn.steps.splice(0, turn.steps.length - 40);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) turn.off = true;
    }
  }

  _readFailed(err, gen) {
    if (gen !== this._generation) return;
    this.loaded = true;
    if (err instanceof Unauthorized) {
      this.owner.authFailed(SIGN_IN_REFUSED);
      return;
    }
    this.notice = { kind: "error", text: this._errorText(err), action: null };
    this.owner.log("Chat: " + (err && err.message));
    this.owner.bump();
  }

  // -------------------------------------------------------------- polling

  /** The newest time NOLGIA served, for `since`. */
  _since() {
    let best = null;
    for (const row of this.rows.values()) {
      if (row.local) continue;
      if (best === null || timeKey(row.created_at) > timeKey(best)) best = row.created_at;
    }
    return best;
  }

  /** The newest rows, oldest first. */
  messages() {
    return Array.from(this.rows.values()).sort(byTime);
  }

  pending() {
    return this.messages().filter((r) => r.role === "agent" && r.status === "pending");
  }

  get busy() {
    return this.sending || this.pending().length > 0;
  }

  _stopTimer() {
    if (this._timer) this._cancel(this._timer);
    this._timer = null;
  }

  _afterRead(gen) {
    if (gen !== this._generation) return;
    this._stopTimer();
    if (!this.sessionId) return;
    if (!this.pending().length) {
      if (this._watchUntil > this.clock()) this._timer = this._schedule(() => this._tick(gen), WATCH_EVERY * 1000);
      return;
    }
    const oldest = Math.min(...Object.values(this._pendingSince).concat([this.clock()]));
    this._timer = this._schedule(() => this._tick(gen), pollDelay(this.clock() - oldest));
  }

  async _tick(gen) {
    this._timer = null;
    if (gen !== this._generation || !this.sessionId) return;
    const api = this.owner.api();
    // New rows, then each pending reply on its own, so one failed read
    // never keeps a finished reply off the panel.
    const reads = [async () => this._merge(await api.listAgentMessages(this.sessionId, { since: this._since(), limit: 200 }))];
    for (const row of this.pending()) reads.push(async () => this._merge([await api.getAgentMessage(row.id)]));
    let failure = null;
    for (const read of reads) {
      try {
        await read();
      } catch (err) {
        if (gen !== this._generation) return;
        if (err instanceof Unauthorized) {
          this.owner.authFailed(SIGN_IN_REFUSED);
          return;
        }
        failure = failure || err;
      }
      if (gen !== this._generation) return;
    }
    await this._readSteps(gen);
    if (gen !== this._generation) return;
    try {
      if (this.pending().length && this._agentSleeping()) await this._readAgent(gen);
    } catch (err) {
      // only names a sleeping agent
    }
    if (gen !== this._generation) return;
    if (failure) this.notice = { kind: "network", text: this._errorText(failure), action: null };
    else if (this.notice && this.notice.kind === "network") this.notice = null;
    // The notice leaves out the status number and the system's error; the log
    // keeps them, once for each new reason.
    const said = failure ? "Chat: a reply could not be read (" + (failure.message || failure) + ")." : null;
    if (said && said !== this._unread) this.owner.log(said);
    this._unread = said;
    this.owner.bump();
    this._afterRead(gen);
  }


  _agentSleeping() {
    return Boolean(this.agent && (this.agent.sleep_state === "asleep" || this.agent.sleep_state === "waking"));
  }

  /** Called when the person starts typing: wake a sleeping agent early, so
   *  it is ready by the time they send (the site's chat does the same). */
  async wake() {
    if (!this._agentSleeping() || this.clock() - this._lastWake < WAKE_EVERY) return;
    this._lastWake = this.clock();
    try {
      const agent = await this.owner.api().wakeAgent();
      if (agent) this.agent = agent;
      this.owner.bump();
    } catch (err) {
      // the message wakes it anyway
    }
  }

  // ----------------------------------------------------------------- send

  /** Send a message. Resolves true when NOLGIA took it (the panel then
   *  clears the box), false when it did not (the text stays). */
  async send(text) {
    const content = String(text || "").trim();
    if (!content || this.busy) return false;
    if (content.length > MAX_CHARS) {
      this.notice = { kind: "error", text: "That message is too long. Keep it under " + MAX_CHARS + " characters.", action: null };
      this.owner.bump();
      return false;
    }
    const gen = this._generation;
    this.sending = true;
    this.notice = null;
    this.owner.bump();
    try {
      // No NOLGIA Agent on the account (read at start; read again, it may
      // have been set up on nolgia.ai since): say so before starting a chat.
      if (this.agent === null) await this._readAgent(gen);
      if (gen !== this._generation) return false;
      if (this.agent === null) {
        this.sending = false;
        this.notice = this._submitNotice(new ApiError(404, { title: "Not Found", detail: "no agent is provisioned for this account" }));
        this.owner.bump();
        return false;
      }
      const accepted = await this._submit(content);
      if (gen !== this._generation) return true;
      if (accepted.session_id && accepted.session_id !== this.sessionId) {
        this.sessionId = accepted.session_id;
        this._remember(this.sessionId);
      }
      const at = new Date(this.clock() * 1000).toISOString();
      const local = { local: true };
      this._merge([{ id: accepted.user_message_id, role: "user", content, status: "complete", session_id: this.sessionId, created_at: at }], local);
      if (accepted.agent_message_id) {
        this._merge([{ id: accepted.agent_message_id, role: "agent", content: "", status: "pending", session_id: this.sessionId, created_at: at, user_message_id: accepted.user_message_id }], local);
      }
      this.loaded = true;
      this.sending = false;
      this.owner.bump();
      this._stopTimer();
      this._timer = this._schedule(() => this._tick(gen), 400);
      return true;
    } catch (err) {
      if (gen !== this._generation) return false;
      this.sending = false;
      if (err instanceof Unauthorized) {
        this.owner.authFailed(SIGN_IN_REFUSED);
        return false;
      }
      // A turn started elsewhere (this chat on nolgia.ai) is still running:
      // follow it, so the box waits for it like for its own.
      const pendingId = err instanceof ApiError && err.status === 409 && err.body ? err.body.pending_agent_message_id : null;
      if (pendingId && this.sessionId) {
        this._merge([{ id: pendingId, role: "agent", content: "", status: "pending", session_id: this.sessionId, created_at: new Date(this.clock() * 1000).toISOString() }], { local: true });
        this._stopTimer();
        this._timer = this._schedule(() => this._tick(gen), 300);
      }
      this.notice = this._submitNotice(err);
      this.owner.log("Chat: could not send (" + (err && err.message) + ").");
      this.owner.bump();
      return false;
    }
  }

  async _submit(content) {
    const api = this.owner.api();
    if (this.sessionId) {
      try {
        return await api.submitAgentMessage({ content, session_id: this.sessionId });
      } catch (err) {
        // The remembered chat was deleted on nolgia.ai: carry on in a new one.
        if (!(err instanceof ApiError && err.status === 404 && /session/i.test(err.detail))) throw err;
        this.sessionId = null;
        this._remember(null);
        this.rows = new Map();
      }
    }
    // A new chat: the session first, pinned to this app (the pin rides
    // only on POST /agent/sessions), then the message into it.
    const app = this.owner.app;
    if (!this.owner.instanceId) throw new Error("this " + app.name + " is not connected to NOLGIA yet; turn on Connected and try again");
    this.instanceId = this.owner.instanceId; // the chat is remembered for the instance it is pinned to
    const session = await api.createAgentSession({ name: sessionName(content, app.name), app: { app: app.app, instance_id: this.owner.instanceId } });
    const pin = session && session.app;
    if (!session || !session.id || !pin || pin.app !== app.app || pin.instance_id !== this.owner.instanceId) {
      // Never chat in a session that is not pinned here: the pin cannot be added later.
      throw new ApiError(500, { title: "NOLGIA did not pin the new chat to this " + app.name, detail: "Update NOLGIA for " + app.name + ", or try again later." });
    }
    this.sessionId = session.id;
    this._remember(this.sessionId);
    return await api.submitAgentMessage({ content, session_id: session.id });
  }

  _submitNotice(err) {
    if (err instanceof ApiError) {
      const detail = String(err.detail || "");
      if (err.status === 404 && /no agent/i.test(detail)) {
        return {
          kind: "no_agent",
          text: "Your NOLGIA Agent is not set up yet. Open NOLGIA Agent on nolgia.ai once to start it, then come back here.",
          action: { label: "Open NOLGIA Agent", url: AGENT_URL },
        };
      }
      if (err.status === 402 || err.code === "insufficient_credits") {
        return {
          kind: "credits",
          text: "You are out of credits for NOLGIA Agent. Add credits on nolgia.ai to keep going.",
          action: { label: "Add credits", url: BILLING_URL },
        };
      }
      if (err.status === 429) {
        return { kind: "error", text: "NOLGIA Agent has too many turns waiting. Try again when one finishes.", action: null };
      }
      if (err.status === 409) {
        return { kind: "error", text: "NOLGIA Agent is still working on this chat. Wait for it, or press Stop.", action: null };
      }
      if (err.status === 403) {
        return { kind: "error", text: detail || "Your account cannot use NOLGIA Agent here.", action: { label: "Open NOLGIA Agent", url: AGENT_URL } };
      }
    }
    return { kind: "error", text: this._errorText(err), action: null };
  }

  _errorText(err) {
    if (err instanceof NetworkError) return "NOLGIA could not be reached" + inBrackets(err) + ". Check your connection and try again.";
    if (err instanceof ApiError) return answerText(err);
    return "Something went wrong: " + ((err && err.message) || err) + ".";
  }

  // ----------------------------------------------------------------- stop

  /** Stop the turn that is running. Generations it already started keep
   *  running on NOLGIA, as on nolgia.ai. */
  async stop() {
    if (!this.sessionId || this.stopping) return;
    const gen = this._generation;
    this.stopping = true;
    this.owner.bump();
    try {
      await this.owner.api().interruptAgentSession(this.sessionId);
    } catch (err) {
      if (gen === this._generation) this.notice = { kind: "error", text: this._errorText(err), action: null };
      this.owner.log("Chat: could not stop the turn (" + (err && err.message) + ").");
    }
    if (gen !== this._generation) return;
    this.stopping = false;
    this.owner.bump();
    this._stopTimer();
    this._timer = this._schedule(() => this._tick(gen), 300);
  }

  // ----------------------------------------------------------------- view

  _activity() {
    return this.owner.activity && typeof this.owner.activity.list === "function" ? this.owner.activity.list() : [];
  }

  /** The requests in this app for the Details list, newest first
   *  (core/progress.js requestList). */
  requests(activity = this._activity()) {
    return requestList({ appName: this.owner.app.name, turns: this.turnLog, activity, now: this.clock() });
  }

  /** The progress bar (core/progress.js). */
  progress(pending = this.pending()) {
    const row = pending.length ? pending[pending.length - 1] : null;
    const turn = this.turn && row ? Object.assign({}, this.turn, { queued: Boolean(row.queued), waking: this._agentSleeping() }) : null;
    const activity = this._activity();
    const requests = this.requests(activity);
    return taskProgress({ appName: this.owner.app.name, sending: this.sending, turn, last: this.lastTurn, activity, requests, now: this.clock() });
  }

  /** What the panel draws. */
  view() {
    const all = this.messages();
    // The newest reply failed for want of credits: say it once, in the
    // notice card with Add credits, not again as a reply in the thread.
    const newest = all[all.length - 1];
    const outOfCredits = Boolean(newest && newest.role === "agent" && newest.status === "failed" && newest.error_code === "insufficient_credits");
    const shown = outOfCredits ? all.slice(0, -1) : all;
    const rows = shown.slice(-ROWS_SHOWN).map((row) => {
      const out = {
        id: row.id,
        role: row.role,
        status: row.status,
        background: row.origin === "background",
        queued: Boolean(row.queued),
        text: row.content || "",
        blocks: row.role === "agent" && row.status !== "failed" ? formatReply(row.content) : null,
        failure: row.role === "agent" && (row.status === "failed" || row.status === "interrupted") ? failureText(row) : null,
        question: row.role === "agent" && row.status === "complete" && row.question && Array.isArray(row.question.options) ? row.question : null,
        credits: row.cost && typeof row.cost.credits === "number" ? row.cost.credits : null,
      };
      return out;
    });
    // Only the newest reply's question takes answers.
    const last = rows[rows.length - 1];
    for (const row of rows) if (row !== last) row.question = null;
    let working = null;
    const pending = this.pending();
    if (this.sending) working = "Sending...";
    else if (pending.length) {
      const row = pending[pending.length - 1];
      if (row.queued) working = "Waiting for its turn. Your other NOLGIA Agent chats are still running.";
      else if (this._agentSleeping()) working = "Waking up NOLGIA Agent. This takes about a minute.";
      else working = "NOLGIA Agent is working. What it does in " + this.owner.app.name + " shows in Details below.";
    }
    return {
      loaded: this.loaded,
      empty: all.length === 0,
      hidden: Math.max(0, shown.length - rows.length),
      rows,
      working,
      busy: this.busy,
      canStop: Boolean(this.sessionId && pending.length && !this.stopping),
      progress: this.progress(pending),
      notice: this.notice || (outOfCredits ? { kind: "credits", text: failureText(newest), action: { label: "Add credits", url: BILLING_URL } } : null),
      sessionUrl: this.sessionId && all.length ? AGENT_URL + "/" + this.sessionId : null,
      costLine: costLine(this.rate),
      cost: costParts(this.rate),
    };
  }
}

module.exports = { AgentChat, formatReply, inlineParts, sessionName, failureText, pollDelay, timeKey, turnRate, costLine, costParts, MAX_CHARS, COST_LINE, COST_LINE_RATE, COST_LINE_TYPICAL, COST_LINE_TYPICAL_CAP };
