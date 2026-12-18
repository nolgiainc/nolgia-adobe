// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The progress bar (core/progress.js): every stage of a task from what the
// panel knows, and the chat (core/chat.js) feeding it the Agent's live steps
// from the mock API. A tester could not tell what a 50 minute task was doing:
// Activity showed only exports marked Done.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const support = require("./support");
const { ApiClient, normalizeBaseUrl } = require("../core/api");
const { AgentChat } = require("../core/chat");
const { ActivityLog, commandWhat } = require("../core/commands");
const { taskProgress, stepWords, printedProgress, printedClips, countOf, clockText } = require("../core/progress");
const { APPS } = require("../core/index");

const APP = "Premiere Pro";
const T0 = 1797600000;

function turn(extra = {}) {
  return Object.assign({ id: "r1", startedAt: T0, steps: [], stepCount: 0 }, extra);
}

const scanWait = {
  at: "2026-12-18T10:00:05Z",
  kind: "terminal",
  title: "python3 doctrine/highlight_reel.py wait --dir /tmp/hl",
  detail_input: "python3 doctrine/highlight_reel.py wait --dir /tmp/hl",
  detail_output: '{\n "stage": "scanning",\n "chunk": "2 of 6",\n "eta": "about 5 minutes left"\n}\n{\n "stage": "scanning",\n "chunk": "3 of 6",\n "eta": "about 4 minutes left"\n}',
};

test("the words for a time, a count and the Agent's steps", () => {
  assert.equal(clockText(0), "0:00");
  assert.equal(clockText(65), "1:05");
  assert.equal(clockText(3725), "1:02:05");
  assert.deepEqual(countOf("NOLGIA analysis 3 of 6.mp4"), [3, 6]);
  assert.equal(countOf("7 of 6"), null);
  assert.equal(countOf("Highlight 3:00"), null);
  assert.equal(stepWords(scanWait, APP), "Scanning your clips");
  assert.equal(stepWords({ kind: "terminal", title: "python3 highlight_reel.py plan --dir d --length 180" }, APP), "Planning the cut");
  assert.equal(stepWords({ kind: "tool", title: "nolgia_app_export" }, APP), "Exporting from Premiere Pro");
  assert.equal(stepWords({ kind: "tool", title: "nolgia_text_to_audio" }, APP), "Making sound on NOLGIA");
  assert.equal(stepWords({ kind: "file", title: "read notes.md" }, APP), "Reading its notes");
  assert.equal(stepWords({ kind: "terminal", title: "ls -la" }, APP), "Working");
  assert.equal(stepWords({ kind: "message", title: "assistant" }, APP), null);
  assert.deepEqual(printedProgress(scanWait), { stage: "scanning", chunk: "3 of 6", count: [3, 6], eta: "about 4 minutes left" });
  assert.equal(printedProgress({ kind: "terminal", detail_output: "done" }), null);
});

test("a command says what it is about: the file an export writes", () => {
  assert.equal(commandWhat("export", { format: "mp4", filename: "NOLGIA analysis 3 of 6.mp4" }), "NOLGIA analysis 3 of 6.mp4");
  assert.equal(commandWhat("export", { format: "prproj" }), "prproj");
  assert.equal(commandWhat("open", { path: "D:\\Projects\\Recap.prproj" }), "Recap.prproj");
  assert.equal(commandWhat("run", { code: "app.project.name" }), "");
  const log = new ActivityLog(5, () => T0);
  log.add("c1", "export", "agent", "NOLGIA analysis 1 of 6.mp4");
  assert.equal(log.list()[0].what, "NOLGIA analysis 1 of 6.mp4");
});

test("every stage of a task, from sending to done", () => {
  const sending = taskProgress({ appName: APP, sending: true, now: T0 });
  assert.equal(sending.stage, "sending");
  assert.deepEqual(sending.phases.map((p) => p.state), ["active", "todo", "todo", "todo"]);

  const queued = taskProgress({ appName: APP, turn: turn({ queued: true }), now: T0 + 3 });
  assert.equal(queued.title, "Waiting for its turn");
  assert.deepEqual(queued.phases.map((p) => p.state), ["done", "active", "todo", "todo"]);

  const waking = taskProgress({ appName: APP, turn: turn({ waking: true }), now: T0 + 3 });
  assert.equal(waking.title, "Waking up NOLGIA Agent");

  const thinking = taskProgress({ appName: APP, turn: turn(), now: T0 + 3 });
  assert.equal(thinking.title, "Thinking");
  assert.equal(thinking.fraction, null);
  assert.equal(thinking.started_at, T0);
  assert.deepEqual(thinking.phases.map((p) => p.state), ["done", "done", "active", "todo"]);

  // the Agent's scan on its own computer, between exports: its printed chunk and time left
  const scanning = taskProgress({ appName: APP, turn: turn({ steps: [scanWait], stepCount: 9 }), now: T0 + 200 });
  assert.equal(scanning.title, "Scanning your clips");
  assert.equal(scanning.detail, "part 3 of 6, about 4 minutes left");
  assert.equal(scanning.fraction, 2 / 6);
  assert.equal(scanning.steps, 9);

  // an export running in Premiere Pro, named for its chunk
  const activity = [
    { id: "c5", kind: "export", what: "NOLGIA analysis 5 of 6.mp4", status: "received", time: T0 + 235 },
    { id: "c4", kind: "export", what: "NOLGIA analysis 4 of 6.mp4", status: "running", time: T0 + 230 },
    { id: "c3", kind: "export", what: "NOLGIA analysis 3 of 6.mp4", status: "succeeded", time: T0 + 190 },
  ];
  const exporting = taskProgress({ appName: APP, turn: turn({ steps: [scanWait] }), activity, now: T0 + 240 });
  assert.equal(exporting.title, "Exporting from Premiere Pro");
  assert.equal(exporting.detail, "NOLGIA analysis 4 of 6.mp4 · about 4 minutes left");
  assert.equal(exporting.fraction, 3 / 6);

  // a request waiting for the person beats everything
  const asking = taskProgress({ appName: APP, turn: turn(), activity: [{ id: "c9", kind: "run", what: "", status: "approval", time: T0 + 250 }], now: T0 + 251 });
  assert.equal(asking.title, "Waiting for you");
  assert.match(asking.detail, /Approve or decline/);

  // a command from before this turn is not this turn's
  const old = taskProgress({ appName: APP, turn: turn(), activity: [{ id: "c0", kind: "export", what: "x", status: "running", time: T0 - 60 }], now: T0 + 1 });
  assert.equal(old.title, "Thinking");

  // the scan done, the Agent planning: the old chunk count is gone
  const planning = taskProgress({ appName: APP, turn: turn({ steps: [scanWait, { at: "2026-12-18T10:06:00Z", kind: "terminal", title: "python3 doctrine/highlight_reel.py plan --dir /tmp/hl --length 180", detail_output: "" }] }), now: T0 + 400 });
  assert.equal(planning.title, "Planning the cut");
  assert.equal(planning.detail, "");
  assert.equal(planning.fraction, null);

  const done = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 332, stepCount: 29 }, now: T0 + 400 });
  assert.equal(done.title, "Done in 5:32");
  assert.equal(done.active, false);
  assert.equal(done.fraction, 1);
  assert.deepEqual(done.phases.map((p) => p.state), ["done", "done", "done", "done"]);

  const failed = taskProgress({ appName: APP, last: { status: "failed", startedAt: T0, endedAt: T0 + 61 }, now: T0 + 70 });
  assert.equal(failed.title, "Stopped with a problem after 1:01");
  assert.deepEqual(failed.phases.map((p) => p.state), ["done", "done", "stopped", "todo"]);
  assert.equal(taskProgress({ appName: APP, last: { status: "interrupted", startedAt: T0, endedAt: T0 + 9 } }).title, "Stopped after 0:09");
});

// A long scan (nolgia-agent preset-workflows 1.53.203+) prints the clips it
// has done; a scan that stopped partway says so in its last print.
const scanClips = (k, n, extra = "") => ({
  at: "2026-12-18T11:00:05Z",
  kind: "terminal",
  title: "python3 doctrine/highlight_reel.py wait --dir /tmp/hl",
  detail_input: "python3 doctrine/highlight_reel.py wait --dir /tmp/hl",
  detail_output: '{"done": false, "stage": "scanning", "chunk": "101 of 107", "clips_done": "370 of ' + n + '"}\n{"done": false, "stage": "scanning", "chunk": "102 of 107", "clips_done": "' + k + " of " + n + '", "eta": "about 9 minutes left"' + extra + "}",
});
const sleepStep = { at: "2026-12-18T11:01:00Z", kind: "terminal", title: "sleep 60", detail_input: "sleep 60", detail_output: "" };

test("a scan's clips done: read from what it prints, shown while it works", () => {
  assert.deepEqual(printedClips(scanClips(377, 600).detail_output), { done: 377, of: 600, stopped: false });
  assert.deepEqual(printedClips('{\n "done": true,\n "error": "the scan stopped without finishing: read /tmp/hl/scan.log",\n "clips_done": "377 of 600"\n}'), { done: 377, of: 600, stopped: true });
  // a finished scan prints "error": null
  assert.deepEqual(printedClips('{"done": true, "error": null, "clips_done": "600 of 600"}'), { done: 600, of: 600, stopped: false });
  // an earlier print stopped, the newest one goes on
  assert.equal(printedClips('{"done": true, "error": "stopped", "clips_done": "10 of 600"}\n{"done": false, "clips_done": "12 of 600"}').stopped, false);
  assert.deepEqual(printedClips('{"clips_done": "0 of 600"}'), { done: 0, of: 600, stopped: false });
  assert.equal(printedClips('{"clips_done": "700 of 600"}'), null);
  assert.equal(printedClips(""), null);
  assert.deepEqual(printedProgress(scanClips(377, 600)).clips, { done: 377, of: 600, stopped: false });

  const working = taskProgress({ appName: APP, turn: turn({ steps: [scanClips(377, 600)], clips: { done: 377, of: 600, stopped: false } }), now: T0 + 600 });
  assert.equal(working.title, "Scanning your clips");
  assert.equal(working.detail, "377 of 600 clips, about 9 minutes left");
  assert.equal(working.fraction, 377 / 600);
  assert.equal(working.action, undefined);

  // the newest step a sleep that prints nothing: the turn's clips still show
  const sleeping = taskProgress({ appName: APP, turn: turn({ steps: [scanClips(377, 600), sleepStep], clips: { done: 377, of: 600, stopped: false } }), now: T0 + 660 });
  assert.equal(sleeping.title, "Working");
  assert.equal(sleeping.detail, "377 of 600 clips");
  assert.equal(sleeping.fraction, 377 / 600);

  // an export that names its part is newer: the scan adds only the time left
  const activity = [{ id: "c4", kind: "export", what: "NOLGIA analysis 4 of 6.mp4", status: "running", time: T0 + 230 }];
  const exporting = taskProgress({ appName: APP, turn: turn({ steps: [scanClips(377, 600)], clips: { done: 377, of: 600, stopped: false } }), activity, now: T0 + 240 });
  assert.equal(exporting.detail, "NOLGIA analysis 4 of 6.mp4 · about 9 minutes left");
  assert.equal(exporting.fraction, 3 / 6);

  // the scan done and the Agent on the plan: its clip count is gone
  const plan = { at: "2026-12-18T11:30:00Z", kind: "terminal", title: "python3 doctrine/highlight_reel.py plan --dir /tmp/hl --length 180", detail_output: "" };
  const planning = taskProgress({ appName: APP, turn: turn({ steps: [scanClips(600, 600), plan], clips: { done: 600, of: 600, stopped: false } }), now: T0 + 1900 });
  assert.equal(planning.title, "Planning the cut");
  assert.equal(planning.detail, "");
});

test("a job cut off before its clips were done says how far it got and offers Continue", () => {
  const clips = { done: 377, of: 600, stopped: false };
  // the time limit for one reply (nolgia-api: error_code "timeout")
  const timeLimit = "This run reached the time limit for one reply, so it was ended. The agent's work on it was not charged.";
  const capped = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: timeLimit, startedAt: T0, endedAt: T0 + 7200, stepCount: 900, clips }, now: T0 + 7300 });
  assert.equal(capped.stage, "stopped");
  assert.equal(capped.title, "Stopped after 2:00:00: 377 of 600 clips done");
  assert.equal(capped.detail, "It reached the time limit for one reply. Continue picks up from there.");
  assert.deepEqual(capped.action, { label: "Continue", message: "Continue" });
  assert.equal(capped.fraction, 377 / 600);
  assert.equal(capped.active, false);
  assert.deepEqual(capped.phases.map((p) => p.state), ["done", "done", "stopped", "todo"]);

  const stalled = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: "The agent stopped making progress, so this run was ended.", startedAt: T0, endedAt: T0 + 1800, clips } });
  assert.equal(stalled.detail, "It stopped making progress. Continue picks up from there.");
  assert.ok(stalled.action);
  const broke = taskProgress({ appName: APP, last: { status: "failed", errorCode: "backend_error", error: "x", startedAt: T0, endedAt: T0 + 60, clips } });
  assert.equal(broke.title, "Stopped after 1:00: 377 of 600 clips done");
  assert.equal(broke.detail, "What went wrong is in the chat. Continue picks up from there.");
  assert.ok(broke.action);
  const halted = taskProgress({ appName: APP, last: { status: "interrupted", startedAt: T0, endedAt: T0 + 60, clips } });
  assert.equal(halted.detail, "Continue picks up from there.");
  assert.ok(halted.action);
  // a reply that came after the scan said it stopped partway
  const quit = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 60, clips: { done: 377, of: 600, stopped: true } } });
  assert.equal(quit.stage, "stopped");
  assert.equal(quit.detail, "The scan stopped. Continue picks up from there.");
  assert.ok(quit.action);

  // the time limit with no clip count: the real reason, no Continue
  const plain = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: timeLimit, startedAt: T0, endedAt: T0 + 7200 } });
  assert.equal(plain.title, "Stopped after 2:00:00");
  assert.equal(plain.detail, "It reached the time limit for one reply. Details are in the chat.");
  assert.equal(plain.action, null);
});

test("a reply while the scan goes on in the background, or after every clip is done: no Continue", () => {
  const background = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 400, clips: { done: 377, of: 600, stopped: false } } });
  assert.equal(background.stage, "background");
  assert.equal(background.title, "Replied after 6:40: 377 of 600 clips done");
  assert.match(background.detail, /goes on in the background/);
  assert.equal(background.action, null);
  assert.equal(background.fraction, 377 / 600);

  const all = { done: 600, of: 600, stopped: false };
  const done = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 332, clips: all } });
  assert.equal(done.title, "Done in 5:32");
  assert.equal(done.action, null);
  const failedAfter = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: "This run reached the time limit for one reply, so it was ended.", startedAt: T0, endedAt: T0 + 7200, clips: all } });
  assert.equal(failedAfter.title, "Stopped after 2:00:00");
  assert.equal(failedAfter.action, null);
});

test("with no task of this chat, a command the Agent runs from elsewhere still shows; nothing shows otherwise", () => {
  const view = taskProgress({ appName: APP, activity: [{ id: "c1", kind: "export", what: "NOLGIA music.mp4", status: "running", time: T0 }], now: T0 + 4 });
  assert.equal(view.stage, "command");
  assert.equal(view.title, "Exporting from Premiere Pro");
  assert.equal(view.detail, "NOLGIA music.mp4");
  assert.equal(view.phases, null);
  assert.equal(taskProgress({ appName: APP, activity: [{ id: "c1", kind: "export", status: "succeeded", time: T0 }] }), null);
  assert.equal(taskProgress({ appName: APP }), null);
});

// ------------------------------------------------------------ with the chat

let server;
test.before(async () => {
  server = await support.startMock();
});
test.after(() => server.stop());
test.beforeEach(() => support.reset(server));

const made = [];
test.afterEach(() => {
  for (const chat of made.splice(0)) chat.reset({ forget: false });
});

function owner() {
  const o = {
    app: APPS.PPRO,
    instanceId: "unit-instance",
    apiUrl: normalizeBaseUrl(server.base),
    store: {},
    authFailures: [],
    activity: new ActivityLog(20),
    api: () => new ApiClient({ baseUrl: server.base, token: support.TOKEN }),
    accountEmail: () => "test@nolgia.ai",
    recall: (id) => o.store[id] || null,
    remember: (id, value) => {
      if (value) o.store[id] = value;
      else delete o.store[id];
    },
    bump() {},
    log() {},
    authFailed(text) {
      o.authFailures.push(text);
    },
  };
  return o;
}

const steps = (body) => support.call(server, "POST", "/mock/agent/steps", body, { token: null });
const reply = (body = {}) => support.call(server, "POST", "/mock/agent/reply", body, { token: null });

test("the chat reads the Agent's live steps for its own session and the bar follows them to Done", async () => {
  const o = owner();
  const chat = new AgentChat(o);
  made.push(chat);
  await chat.start();
  assert.equal(chat.view().progress, null);
  assert.equal(await chat.send("Make a 3 minute recap of all my clips."), true);
  assert.equal(chat.view().progress.stage, "working");
  assert.equal(chat.view().progress.title, "Thinking");

  await steps({ steps: [{ kind: "tool", title: "nolgia_app_status" }, scanWait] });
  await support.until(() => chat.view().progress.title === "Scanning your clips", 10, "the scan step");
  const view = chat.view().progress;
  assert.equal(view.detail, "part 3 of 6, about 4 minutes left");
  assert.equal(view.steps, 2);
  // an export the Agent sends while it scans
  o.activity.add("c5", "export", "agent", "NOLGIA analysis 4 of 6.mp4");
  o.activity.update("c5", "running");
  assert.equal(chat.view().progress.title, "Exporting from Premiere Pro");
  assert.equal(chat.view().progress.fraction, 3 / 6);
  o.activity.update("c5", "succeeded");

  // later steps only: the next read asks from the newest step it has
  await steps({ steps: [{ kind: "terminal", title: "python3 doctrine/highlight_reel.py build --dir /tmp/hl --name R" }] });
  await support.until(() => chat.view().progress.title === "Building the sequence", 10, "the build step");
  const st = await support.state(server);
  const session = st.agent_sessions[0].id;
  assert.ok(st.agent_step_reads.length >= 2);
  assert.ok(st.agent_step_reads.every((q) => q.session_id === session));
  assert.ok(st.agent_step_reads.some((q) => q.since));
  assert.equal(chat.turn.steps.length, 3);

  await reply({ content: "It's in your Premiere: sequence Recap 3:00." });
  await support.until(() => !chat.busy, 15, "the reply");
  const done = chat.view().progress;
  assert.equal(done.stage, "done");
  assert.match(done.title, /^Done in \d+:\d\d$/);
  assert.equal(done.steps, 3);

  // the next message starts a new bar
  assert.equal(await chat.send("Now a 60 second one."), true);
  assert.equal(chat.view().progress.stage, "working");
  assert.equal(chat.view().progress.steps, 0);
});

test("an Agent without the step feed, or a sign in that may not read it: the bar goes on, no notice, no sign out", async () => {
  for (const status of [404, 403, 401]) {
    await support.reset(server);
    await steps({ error: status });
    const o = owner();
    const chat = new AgentChat(o);
    made.push(chat);
    await chat.start();
    assert.equal(await chat.send("Make a recap."), true);
    await support.until(async () => (await support.state(server)).agent_step_reads.length >= 1, 10, "a step read");
    await new Promise((r) => setTimeout(r, 300));
    const view = chat.view();
    assert.equal(view.progress.stage, "working", "status " + status);
    assert.equal(view.notice, null, "status " + status);
    assert.deepEqual(o.authFailures, [], "status " + status);
    if (status !== 404) assert.equal(chat.turn.off, true, "status " + status);
    await reply({ content: "Done." });
    await support.until(() => !chat.busy, 15, "the reply");
    assert.equal(chat.view().progress.stage, "done");
    chat.reset({ forget: false });
  }
});

test("a turn cut off at the time limit: the chat keeps the newest clips of the turn and the bar offers Continue, which sends one message", async () => {
  const o = owner();
  const chat = new AgentChat(o);
  made.push(chat);
  await chat.start();
  assert.equal(await chat.send("Make a 3 minute recap of all my clips."), true);
  await steps({ steps: [scanClips(377, 600)] });
  await support.until(() => chat.view().progress.detail.startsWith("377 of 600 clips"), 10, "the clips done");
  // the last steps before the cut-off print nothing
  await steps({ steps: [sleepStep, Object.assign({}, sleepStep, { title: "sleep 30", detail_input: "sleep 30" })] });
  await support.until(() => chat.turn && chat.turn.stepCount === 3, 10, "the sleeps");
  assert.deepEqual(chat.turn.clips, { done: 377, of: 600, stopped: false });
  await reply({ status: "failed", error_code: "timeout", error: "This run reached the time limit for one reply, so it was ended. The agent's work on it was not charged, and anything it made is in your Library." });
  await support.until(() => !chat.busy, 15, "the cut-off");
  const stopped = chat.view().progress;
  assert.equal(stopped.stage, "stopped");
  assert.match(stopped.title, /^Stopped after \d+:\d\d: 377 of 600 clips done$/);
  assert.equal(stopped.detail, "It reached the time limit for one reply. Continue picks up from there.");
  assert.deepEqual(stopped.action, { label: "Continue", message: "Continue" });

  // Continue goes the way a typed message does (the controller's chat_send):
  // a second click while it is on its way sends nothing more.
  const first = chat.send(stopped.action.message);
  const second = await chat.send(stopped.action.message);
  assert.equal(second, false);
  assert.equal(await first, true);
  const st = await support.state(server);
  const mine = st.agent_messages.filter((m) => m.role === "user" && m.content === "Continue");
  assert.equal(mine.length, 1);
  const view = chat.view();
  assert.equal(view.rows.filter((r) => r.role === "user" && r.text === "Continue").length, 1);
  assert.equal(view.progress.stage, "working");
  assert.equal(view.progress.action, undefined);
  assert.equal(chat.turn.clips, null);
  await reply({ content: "It's in your Premiere: sequence Recap 3:00." });
  await support.until(() => !chat.busy, 15, "the reply");
  assert.equal(chat.view().progress.stage, "done");
  assert.equal(chat.view().progress.action, null);
});

test("a reply while the scan goes on in the background: the chat reads on and follows the turn the platform starts", async () => {
  const o = owner();
  const chat = new AgentChat(o, { schedule: (fn, ms) => setTimeout(fn, Math.min(ms, 150)), cancel: (t) => clearTimeout(t) });
  made.push(chat);
  await chat.start();
  assert.equal(await chat.send("Make a 3 minute recap of all my clips."), true);
  await steps({ steps: [scanClips(377, 600)] });
  await support.until(() => chat.turn && chat.turn.clips, 10, "the clips done");
  await reply({ content: "The scan goes on by itself. I will pick it up here when it finishes." });
  await support.until(() => !chat.busy, 15, "the reply");
  assert.equal(chat.view().progress.stage, "background");
  assert.equal(chat.view().progress.action, null);
  assert.ok(chat._timer, "still reading for the background turn");

  // the scan finished: the platform files a turn this panel did not send
  const filed = await support.call(server, "POST", "/mock/agent/background", {}, { token: null });
  await support.until(() => chat.busy, 10, "the background turn");
  assert.equal(chat.turn.id, filed.body.agent_message.id);
  const view = chat.view();
  assert.equal(view.progress.stage, "working");
  const note = view.rows.find((r) => r.id === filed.body.user_message.id);
  assert.ok(note && note.background, "shown as background work finished");
  await steps({ steps: [scanClips(600, 600)] });
  await support.until(() => chat.view().progress.detail === "600 of 600 clips, about 9 minutes left", 10, "its steps");
  await reply({ content: "The scan is done. Recap 3:00 is in your Premiere." });
  await support.until(() => !chat.busy, 15, "its reply");
  assert.equal(chat.view().progress.stage, "done");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(chat._timer, null, "no more reads once it is done");
});

test("a background turn that ran and ended between two reads still ends the bar", async () => {
  const o = owner();
  // the slow reads for a background turn wait here until the test runs them
  const held = [];
  const schedule = (fn, ms) => (ms >= 30000 ? (held.push(fn), { held: true }) : setTimeout(fn, ms));
  const chat = new AgentChat(o, { schedule, cancel: (t) => t && !t.held && clearTimeout(t) });
  made.push(chat);
  await chat.start();
  assert.equal(await chat.send("Make a recap."), true);
  await steps({ steps: [scanClips(377, 600)] });
  await support.until(() => chat.turn && chat.turn.clips, 10, "the clips done");
  await reply({ content: "The scan goes on by itself." });
  await support.until(() => held.length === 1, 15, "the reply and a slow read");
  assert.equal(chat.view().progress.stage, "background");
  await support.call(server, "POST", "/mock/agent/background", {}, { token: null });
  await reply({ content: "The scan is done." });
  await held.pop()();
  const done = chat.view().progress;
  assert.equal(done.stage, "done");
  assert.match(done.title, /^Done in \d+:\d\d$/);
  assert.equal(chat._watchUntil, 0);
  assert.equal(held.length, 0, "no more slow reads");
});
