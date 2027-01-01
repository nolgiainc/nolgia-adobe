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
const { taskProgress, requestList, replySummary, stepsSummary, failedNote, stepWords, askWords, printedProgress, printedClips, countOf, clockText, BURST_GAP } = require("../core/progress");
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
  assert.equal(sending.title, "Working: Sending your message");
  assert.equal(sending.sign, "working");
  assert.equal(sending.word, "Working");
  assert.deepEqual(sending.phases.map((p) => p.state), ["active", "todo", "todo", "todo"]);

  const queued = taskProgress({ appName: APP, turn: turn({ queued: true }), now: T0 + 3 });
  assert.equal(queued.title, "Working: Waiting for its turn");
  assert.deepEqual(queued.phases.map((p) => p.state), ["done", "active", "todo", "todo"]);

  const waking = taskProgress({ appName: APP, turn: turn({ waking: true }), now: T0 + 3 });
  assert.equal(waking.title, "Working: Waking up NOLGIA Agent");

  const thinking = taskProgress({ appName: APP, turn: turn(), now: T0 + 3 });
  assert.equal(thinking.title, "Working: Thinking");
  assert.equal(thinking.sign, "working");
  assert.equal(thinking.fraction, null);
  assert.equal(thinking.started_at, T0);
  assert.deepEqual(thinking.phases.map((p) => p.state), ["done", "done", "active", "todo"]);

  // the Agent's scan on its own computer, between exports: its printed chunk and time left
  const scanning = taskProgress({ appName: APP, turn: turn({ steps: [scanWait], stepCount: 9 }), now: T0 + 200 });
  assert.equal(scanning.title, "Working: Scanning your clips");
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
  assert.equal(exporting.title, "Working: Exporting from Premiere Pro");
  assert.equal(exporting.detail, "NOLGIA analysis 4 of 6.mp4 · about 4 minutes left");
  assert.equal(exporting.fraction, 3 / 6);

  // a request waiting for the person beats everything
  const asking = taskProgress({ appName: APP, turn: turn(), activity: [{ id: "c9", kind: "run", what: "", status: "approval", time: T0 + 250 }], now: T0 + 251 });
  // the amber sign, its word, and who asks for what
  assert.equal(asking.sign, "waiting");
  assert.equal(asking.word, "Waiting for you");
  assert.equal(asking.title, "Waiting for you: NOLGIA Agent asks to run code in Premiere Pro");
  assert.equal(asking.detail, "Answer the request at the top of this panel.");

  // a command from before this turn is not this turn's
  const old = taskProgress({ appName: APP, turn: turn(), activity: [{ id: "c0", kind: "export", what: "x", status: "running", time: T0 - 60 }], now: T0 + 1 });
  assert.equal(old.title, "Working: Thinking");

  // the scan done, the Agent planning: the old chunk count is gone
  const planning = taskProgress({ appName: APP, turn: turn({ steps: [scanWait, { at: "2026-12-18T10:06:00Z", kind: "terminal", title: "python3 doctrine/highlight_reel.py plan --dir /tmp/hl --length 180", detail_output: "" }] }), now: T0 + 400 });
  assert.equal(planning.title, "Working: Planning the cut");
  assert.equal(planning.detail, "");
  assert.equal(planning.fraction, null);

  const done = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 332, stepCount: 29 }, now: T0 + 400 });
  assert.equal(done.title, "Finished");
  assert.equal(done.sign, "finished");
  assert.equal(done.took, "5:32");
  assert.equal(done.detail, "NOLGIA Agent's reply is in the chat.");
  assert.equal(done.active, false);
  assert.equal(done.fraction, 1);
  assert.deepEqual(done.phases.map((p) => p.state), ["done", "done", "done", "done"]);

  const failed = taskProgress({ appName: APP, last: { status: "failed", startedAt: T0, endedAt: T0 + 61 }, now: T0 + 70 });
  assert.equal(failed.title, "Failed");
  assert.equal(failed.sign, "failed");
  assert.equal(failed.took, "1:01");
  assert.equal(failed.detail, "What went wrong is in the chat. Send the message again to try again.");
  assert.deepEqual(failed.phases.map((p) => p.state), ["done", "done", "stopped", "todo"]);
  const halted = taskProgress({ appName: APP, last: { status: "interrupted", startedAt: T0, endedAt: T0 + 9 } });
  assert.equal(halted.title, "Stopped");
  assert.equal(halted.sign, "stopped");
  assert.equal(halted.took, "0:09");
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
  assert.equal(working.title, "Working: Scanning your clips");
  assert.equal(working.detail, "377 of 600 clips, about 9 minutes left");
  assert.equal(working.fraction, 377 / 600);
  assert.equal(working.action, undefined);

  // the newest step a sleep that prints nothing: the turn's clips still show
  const sleeping = taskProgress({ appName: APP, turn: turn({ steps: [scanClips(377, 600), sleepStep], clips: { done: 377, of: 600, stopped: false } }), now: T0 + 660 });
  assert.equal(sleeping.title, "Working");
  assert.equal(sleeping.word, "Working");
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
  assert.equal(planning.title, "Working: Planning the cut");
  assert.equal(planning.detail, "");
});

test("a job cut off before its clips were done says how far it got and offers Continue", () => {
  const clips = { done: 377, of: 600, stopped: false };
  // the time limit for one reply (nolgia-api: error_code "timeout")
  const timeLimit = "This run reached the time limit for one reply, so it was ended. The agent's work on it was not charged.";
  const capped = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: timeLimit, startedAt: T0, endedAt: T0 + 7200, stepCount: 900, clips }, now: T0 + 7300 });
  assert.equal(capped.stage, "stopped");
  // settled partway with Continue: the gray sign, its word first
  assert.equal(capped.sign, "stopped");
  assert.equal(capped.word, "Stopped");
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
  // NOLGIA ended it, with nothing to continue: Failed, and why, on the line
  assert.equal(plain.sign, "failed");
  assert.equal(plain.title, "Failed: It reached the time limit for one reply.");
  assert.equal(plain.took, "2:00:00");
  assert.equal(plain.detail, "Details are in the chat.");
  assert.equal(plain.action, null);
});

test("a reply while the scan goes on in the background, or after every clip is done: no Continue", () => {
  const background = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 400, clips: { done: 377, of: 600, stopped: false } } });
  assert.equal(background.stage, "background");
  // still working, on NOLGIA's side: the Working sign, with no time beside it
  assert.equal(background.sign, "working");
  assert.equal(background.title, "Working in the background: 377 of 600 clips done");
  assert.equal(background.detail, "NOLGIA Agent replied after 6:40. It picks the scan up here when it finishes.");
  assert.equal(background.took, null);
  assert.equal(background.action, null);
  assert.equal(background.fraction, 377 / 600);

  const all = { done: 600, of: 600, stopped: false };
  const done = taskProgress({ appName: APP, last: { status: "complete", startedAt: T0, endedAt: T0 + 332, clips: all } });
  assert.equal(done.title, "Finished");
  assert.equal(done.action, null);
  const failedAfter = taskProgress({ appName: APP, last: { status: "failed", errorCode: "timeout", error: "This run reached the time limit for one reply, so it was ended.", startedAt: T0, endedAt: T0 + 7200, clips: all } });
  assert.equal(failedAfter.title, "Failed: It reached the time limit for one reply.");
  assert.equal(failedAfter.took, "2:00:00");
  assert.equal(failedAfter.action, null);
});

test("with no task of this chat, a command the Agent runs from elsewhere still shows; nothing shows otherwise", () => {
  const view = taskProgress({ appName: APP, activity: [{ id: "c1", kind: "export", what: "NOLGIA music.mp4", status: "running", time: T0 }], now: T0 + 4 });
  assert.equal(view.stage, "command");
  assert.equal(view.title, "Working: Exporting from Premiere Pro");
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
  assert.equal(chat.view().progress.title, "Working: Thinking");

  await steps({ steps: [{ kind: "tool", title: "nolgia_app_status" }, scanWait] });
  await support.until(() => chat.view().progress.title === "Working: Scanning your clips", 10, "the scan step");
  const view = chat.view().progress;
  assert.equal(view.detail, "part 3 of 6, about 4 minutes left");
  assert.equal(view.steps, 2);
  // an export the Agent sends while it scans
  o.activity.add("c5", "export", "agent", "NOLGIA analysis 4 of 6.mp4");
  o.activity.update("c5", "running");
  assert.equal(chat.view().progress.title, "Working: Exporting from Premiere Pro");
  assert.equal(chat.view().progress.fraction, 3 / 6);
  o.activity.update("c5", "succeeded");

  // later steps only: the next read asks from the newest step it has
  await steps({ steps: [{ kind: "terminal", title: "python3 doctrine/highlight_reel.py build --dir /tmp/hl --name R" }] });
  await support.until(() => chat.view().progress.title === "Working: Building the sequence", 10, "the build step");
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
  assert.equal(done.title, "Finished");
  assert.match(done.took, /^\d+:\d\d$/);
  assert.equal(done.detail, "It's in your Premiere: sequence Recap 3:00.");
  assert.equal(done.steps, 3);
  // Details: one request, what was asked, and the export under it
  const [asked] = chat.requests();
  assert.equal(asked.kind, "chat");
  assert.equal(asked.asked, "Make a 3 minute recap of all my clips.");
  assert.equal(asked.state, "finished");
  assert.deepEqual(asked.steps.map((x) => x.id), ["c5"]);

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
  assert.equal(done.title, "Finished");
  assert.match(done.took, /^\d+:\d\d$/);
  assert.equal(chat._watchUntil, 0);
  assert.equal(held.length, 0, "no more slow reads");
});

// ------------------------------------------------------------ requests (NOL-2887)

const cmd = (id, kind, time, extra = {}) => Object.assign({ id, kind, caller: "agent", what: "", status: "succeeded", time, ended: time + 1, detail: "" }, extra);

test("a finished request says what it did: the reply's first sentences, else its commands", () => {
  assert.equal(replySummary("Done. I put **R1** at the end of [your timeline](https://x).\n\n- clip a\n- clip b"), "Done. I put R1 at the end of your timeline.");
  assert.equal(replySummary("I exported warm.mp4 to your library. It is 0:32 long. Then more words here."), "I exported warm.mp4 to your library. It is 0:32 long.");
  assert.equal(replySummary("## Recap\n\n`Recap 3:00` is ready"), "Recap Recap 3:00 is ready");
  assert.equal(replySummary(""), "");
  const long = replySummary("A".repeat(10) + " " + "word ".repeat(80));
  assert.ok(long.length <= 220 && long.endsWith("\u2026"));

  const done = [
    cmd("a", "export", T0, { what: "warm.mp4" }),
    cmd("b", "run", T0 + 2),
    cmd("c", "run", T0 + 3),
    cmd("d", "run", T0 + 4),
    cmd("e", "preview", T0 + 5),
    cmd("f", "info", T0 + 6, { status: "failed" }),
  ];
  assert.equal(stepsSummary(done, APP), "Exported warm.mp4, ran code in Premiere Pro 3 times and looked at a frame.");
  assert.equal(stepsSummary([cmd("a", "export", T0), cmd("b", "export", T0 + 1)], APP), "Exported 2 files.");
  assert.equal(stepsSummary([], APP), "");

  assert.equal(failedNote(done), "Reading the project failed. NOLGIA Agent got the error.");
  assert.equal(
    failedNote([cmd("r", "run", T0, { status: "failed", caller: "user", detail: "ReferenceError: clip is not defined." })]),
    "Running code failed (ReferenceError: clip is not defined). Your agent got the error."
  );
  assert.equal(failedNote([cmd("a", "export", T0)]), null);
  // A long error ends at a sentence, or at a word with an ellipsis, never
  // in the middle of one (seen in Premiere Pro: "through )").
  const grade =
    "In Premiere Pro, NOLGIA's grade command reads each clip's camera (action inspect) and changes nothing. " +
    "It does not grade here: grade with Lumetri Color through `run`, as the Log grade workflow does.";
  assert.equal(
    failedNote([cmd("g", "grade", T0, { status: "failed", caller: "user", detail: grade })]),
    "The grade command failed (In Premiere Pro, NOLGIA's grade command reads each clip's camera (action inspect) " +
      "and changes nothing). Your agent got the error."
  );
  const many = "word ".repeat(60).trim();
  const cut = failedNote([cmd("x", "run", T0, { status: "failed", detail: many })]);
  assert.match(cut, /^Running code failed \((word ){30,}word\u2026\)\. NOLGIA Agent got the error\.$/);
  assert.ok(cut.length < 160 + 60, cut);
  assert.equal(
    failedNote([cmd("y", "run", T0, { status: "failed", detail: "Use `app.project` here." })]),
    "Running code failed (Use app.project here). NOLGIA Agent got the error."
  );
});

test("Details: each request and each command carries its sign and word; a denial is gray, not a failure", () => {
  const turns = [{ id: "r1", asked: "Grade it", startedAt: T0, endedAt: T0 + 60, status: "complete", reply: "Graded." }];
  const activity = [
    cmd("t1", "run", T0 + 5, { status: "failed", answer: "denied", detail: "The person at Premiere Pro clicked Deny, so this did not run." }),
    cmd("t2", "export", T0 + 20, { what: "a.mp4" }),
    cmd("t3", "run", T0 + 30, { status: "failed", detail: "TypeError: x" }),
  ].reverse();
  const [chatReq] = requestList({ appName: APP, turns, activity, now: T0 + 90 });
  assert.equal(chatReq.sign, "finished");
  assert.equal(chatReq.word, "Finished");
  assert.deepEqual(
    chatReq.steps.map((st) => [st.id, st.sign, st.word]),
    [
      ["t1", "stopped", "Denied"],
      ["t2", "finished", "Done"],
      ["t3", "failed", "Failed"],
    ]
  );
  // the denial is not what failed
  assert.equal(chatReq.failed, "Running code failed (TypeError: x). NOLGIA Agent got the error.");
  assert.equal(failedNote([activity[2]]), null);

  // an outside agent's request the person denied: gray, "Denied", on the bar too
  const denied = [cmd("o1", "info", T0, { caller: "user" }), cmd("o2", "run", T0 + 5, { caller: "user", status: "failed", answer: "denied" })].reverse();
  const [outside] = requestList({ appName: APP, activity: denied, now: T0 + 200 });
  assert.equal(outside.state, "stopped");
  assert.deepEqual([outside.sign, outside.word, outside.failed], ["stopped", "Denied", null]);
  assert.equal(outside.summary, "You clicked Deny, so running code did not happen. What ran before that stays: read your Premiere Pro project.");
  const bar = taskProgress({ appName: APP, activity: denied, requests: requestList({ appName: APP, activity: denied }), now: T0 + 200 });
  assert.deepEqual(
    [bar.sign, bar.word, bar.title, bar.detail],
    ["stopped", "Denied", "Denied: you clicked Deny, so running code did not happen.", "What ran before that stays: read your Premiere Pro project."]
  );
  // nobody answered in time
  const late = [cmd("o3", "run", T0, { caller: "user", status: "failed", answer: "timeout" })];
  const [lateReq] = requestList({ appName: APP, activity: late, now: T0 + 200 });
  assert.deepEqual([lateReq.sign, lateReq.word, lateReq.summary], ["stopped", "Not answered in time", "Running code waited for your OK too long, so it did not happen."]);
  const lateBar = taskProgress({ appName: APP, activity: late, requests: [lateReq], now: T0 + 200 });
  assert.deepEqual([lateBar.title, lateBar.detail], ["Not answered in time: running code waited for your OK too long, so it did not happen.", ""]);
  // approved, ran, and expired before NOLGIA took the result: a failure
  const expired = [cmd("o5", "run", T0, { caller: "user", status: "expired", detail: "NOLGIA no longer has this command" })];
  const [gone] = requestList({ appName: APP, activity: expired, now: T0 + 200 });
  assert.deepEqual([gone.state, gone.sign, gone.word, gone.steps[0].sign, gone.steps[0].word], ["failed", "failed", "Failed", "failed", "Expired"]);
  assert.equal(gone.failed, "Running code failed (NOLGIA no longer has this command). Your agent got the error.");
  // waiting for the person: amber, with who asks for what
  const asking = [cmd("o4", "run", T0, { caller: "user", status: "approval", ended: undefined })];
  const [waiting] = requestList({ appName: APP, activity: asking, now: T0 + 5 });
  assert.deepEqual([waiting.sign, waiting.word], ["waiting", "Waiting for you"]);
  const askBar = taskProgress({ appName: APP, activity: asking, requests: requestList({ appName: APP, activity: asking }), now: T0 + 5 });
  assert.equal(askBar.title, "Waiting for you: Your agent asks to run code in Premiere Pro");
  assert.equal(askWords({ kind: "dit", caller: "agent" }, APP), "NOLGIA Agent asks to copy your cards");
  assert.equal(askWords({ kind: "open", caller: "agent" }, APP), "NOLGIA Agent asks to open another project");
});

test("a chat turn the person stopped: what ran before that stays, or nothing ran", () => {
  const turn = { id: "r1", asked: "Cut it", startedAt: T0, endedAt: T0 + 60, status: "interrupted", reply: "" };
  const ran = [cmd("e1", "export", T0 + 10, { what: "a.mp4" })];
  const [req] = requestList({ appName: APP, turns: [turn], activity: ran, now: T0 + 70 });
  assert.deepEqual([req.sign, req.word, req.summary], ["stopped", "Stopped", "What ran before that stays: exported a.mp4."]);
  const last = { id: "r1", status: "interrupted", startedAt: T0, endedAt: T0 + 60 };
  const bar = taskProgress({ appName: APP, last, activity: ran, requests: [req], now: T0 + 70 });
  assert.deepEqual([bar.sign, bar.title, bar.detail], ["stopped", "Stopped: what ran before that stays: exported a.mp4.", ""]);
  const [none] = requestList({ appName: APP, turns: [turn], now: T0 + 70 });
  assert.equal(none.summary, "Nothing ran in Premiere Pro.");
  assert.equal(taskProgress({ appName: APP, last, requests: [none], now: T0 + 70 }).title, "Stopped: nothing ran in Premiere Pro.");
});

test("a question from NOLGIA Agent: Waiting for you until the person answers, then the gray Answered", () => {
  const question = { id: "r1", asked: "Make a warm look", startedAt: T0, endedAt: T0 + 20, status: "complete", reply: "Which clips should it go on?", asks: true };
  const bar = taskProgress({ appName: APP, last: { status: "complete", asks: true, startedAt: T0, endedAt: T0 + 20 }, now: T0 + 30 });
  assert.deepEqual([bar.sign, bar.word, bar.title, bar.stage, bar.fraction], ["waiting", "Waiting for you", "Waiting for you: NOLGIA Agent asked a question.", "question", 1]);
  assert.deepEqual((([r]) => [r.state, r.sign, r.word])(requestList({ appName: APP, turns: [question], now: T0 + 30 })), ["waiting", "waiting", "Waiting for you"]);
  // the person picked an answer or typed one: a later turn
  const next = { id: "r2", asked: "Every clip", startedAt: T0 + 40, endedAt: T0 + 90, status: "complete", reply: "Done." };
  const [newest, earlier] = requestList({ appName: APP, turns: [question, next], now: T0 + 100 });
  assert.deepEqual([newest.sign, newest.word], ["finished", "Finished"]);
  assert.deepEqual([earlier.state, earlier.sign, earlier.word, earlier.failed], ["answered", "answered", "Answered", null]);
  // a reply with no answers to pick is just Finished
  const plain = Object.assign({}, question, { asks: false });
  assert.equal(requestList({ appName: APP, turns: [plain], now: T0 + 30 })[0].sign, "finished");
});

test("requests: a chat turn takes NOLGIA Agent's commands in its time; the rest are bursts by who sent them", () => {
  const turns = [{ id: "r1", asked: "Make a recap", startedAt: T0 + 100, endedAt: T0 + 400, status: "complete", reply: "Your recap is in the timeline. More." }];
  const activity = [
    cmd("o1", "info", T0, { caller: "user" }),
    cmd("o2", "run", T0 + 30, { caller: "user", status: "failed", detail: "Error: no sequence" }),
    cmd("t1", "export", T0 + 150, { what: "a.mp4" }),
    cmd("o3", "run", T0 + 200, { caller: "user" }), // an outside agent during the turn: its own burst, not the turn's
    cmd("t2", "run", T0 + 300),
    cmd("n1", "preview", T0 + 500), // NOLGIA Agent with no chat turn here
    cmd("n2", "preview", T0 + 500 + BURST_GAP + 30), // after the gap: a new request
  ].reverse(); // ActivityLog.list() is newest first
  const reqs = requestList({ appName: APP, turns, activity, now: T0 + 900 });
  assert.deepEqual(
    reqs.map((r) => [r.who, r.kind, r.state, r.steps.map((x) => x.id).join(",")]),
    [
      ["NOLGIA Agent", "agent", "finished", "n2"],
      ["NOLGIA Agent", "agent", "finished", "n1"],
      ["Outside agent", "outside", "finished", "o3"],
      ["NOLGIA Agent", "chat", "finished", "t1,t2"],
      ["Outside agent", "outside", "failed", "o1,o2"],
    ]
  );
  const chatReq = reqs[3];
  assert.equal(chatReq.asked, "Make a recap");
  assert.equal(chatReq.summary, "Your recap is in the timeline. More.");
  assert.equal(chatReq.ended_at, T0 + 400);
  assert.equal(reqs[4].failed, "Running code failed (Error: no sequence). Your agent got the error.");
  assert.equal(reqs[1].summary, "Looked at a frame.");

  // an outside burst still running is one request, working; a command
  // inside the gap belongs to it
  const live = requestList({ appName: APP, activity: [cmd("x2", "export", T0 + 60, { caller: "user", status: "running", ended: undefined }), cmd("x1", "info", T0, { caller: "user" })] });
  assert.equal(live.length, 1);
  assert.equal(live[0].state, "working");
  assert.equal(live[0].ended_at, null);
});

test("the line: Finished with a summary, a failed command stays on it, and an outside agent's burst is a request", () => {
  const turnNow = { id: "r2", startedAt: T0, steps: [], stepCount: 0 };
  const failing = [cmd("e1", "export", T0 + 20, { status: "failed", detail: "Disk full" }), cmd("e0", "info", T0 + 10)];
  const reqs = requestList({ appName: APP, turns: [{ id: "r2", asked: "Export it", startedAt: T0, endedAt: null, status: "pending" }], activity: failing, now: T0 + 30 });
  const working = taskProgress({ appName: APP, turn: turnNow, activity: failing, requests: reqs, now: T0 + 30 });
  assert.equal(working.stage, "working");
  assert.equal(working.failed, "The export failed (Disk full). NOLGIA Agent got the error.");

  // the turn ends: Finished with the reply's words, and the failure stays
  const ended = requestList({ appName: APP, turns: [{ id: "r2", asked: "Export it", startedAt: T0, endedAt: T0 + 60, status: "complete", reply: "The disk was full, so I could not export." }], activity: failing, now: T0 + 70 });
  const done = taskProgress({ appName: APP, last: { id: "r2", status: "complete", startedAt: T0, endedAt: T0 + 60 }, activity: failing, requests: ended, now: T0 + 70 });
  assert.equal(done.title, "Finished");
  assert.equal(done.detail, "The disk was full, so I could not export.");
  assert.equal(done.failed, "The export failed (Disk full). NOLGIA Agent got the error.");
  assert.equal(done.took, "1:00");

  // a reply with no words: the summary is built from the commands
  const quiet = requestList({ appName: APP, turns: [{ id: "r3", startedAt: T0, endedAt: T0 + 60, status: "complete", reply: "" }], activity: [cmd("p1", "preview", T0 + 5)] });
  assert.equal(taskProgress({ appName: APP, last: { id: "r3", status: "complete", startedAt: T0, endedAt: T0 + 60 }, requests: quiet }).detail, "Looked at a frame.");

  // an outside agent fails while a chat turn works: "Also failed"
  const both = requestList({
    appName: APP,
    turns: [{ id: "r4", startedAt: T0, endedAt: null, status: "pending" }],
    activity: [cmd("o9", "run", T0 + 40, { caller: "user", status: "failed", detail: "SyntaxError" })],
  });
  const also = taskProgress({ appName: APP, turn: Object.assign({}, turnNow, { id: "r4" }), requests: both, now: T0 + 50 });
  assert.equal(also.failed, "Also failed: Outside agent: Running code failed (SyntaxError). Your agent got the error.");

  // no chat turn: an outside agent's burst works, then the line says how it ended
  const outside = [cmd("b2", "export", T0 + 10, { caller: "user", what: "cut.mp4", status: "running", ended: undefined }), cmd("b1", "info", T0, { caller: "user" })];
  const busy = taskProgress({ appName: APP, activity: outside, requests: requestList({ appName: APP, activity: outside }), now: T0 + 12 });
  assert.equal(busy.stage, "command");
  assert.equal(busy.who, "Outside agent");
  outside[0] = cmd("b2", "export", T0 + 10, { caller: "user", what: "cut.mp4" });
  const fin = taskProgress({ appName: APP, activity: outside, requests: requestList({ appName: APP, activity: outside }), now: T0 + 30 });
  assert.equal(fin.title, "Finished");
  assert.equal(fin.detail, "Read your Premiere Pro project and exported cut.mp4.");
  assert.equal(fin.who, "Outside agent");
  assert.equal(fin.took, "0:11");

  // the request that ended last wins: a chat turn after the burst
  const later = taskProgress({ appName: APP, last: { id: "r9", status: "complete", startedAt: T0 + 100, endedAt: T0 + 200 }, activity: outside, requests: requestList({ appName: APP, activity: outside }) });
  assert.equal(later.who, "NOLGIA Agent");
  // and a burst that failed after the turn ended
  const failedLater = [cmd("z1", "run", T0 + 300, { caller: "user", status: "failed", detail: "Error: x" })];
  const lastFailed = taskProgress({ appName: APP, last: { id: "r9", status: "complete", startedAt: T0 + 100, endedAt: T0 + 200 }, requests: requestList({ appName: APP, activity: failedLater }) });
  assert.equal(lastFailed.title, "Failed");
  assert.equal(lastFailed.detail, "Running code failed (Error: x). Your agent got the error.");
});

test("a request says Denied the moment the person clicks it, before NOLGIA has heard of it", () => {
  const log = new ActivityLog(5, () => T0);
  log.add("a", "run", "user");
  log.update("a", "approval");
  const shown = () => requestList({ appName: APP, activity: log.list(), now: T0 + 1 }).map((r) => [r.sign, r.word, r.failed, r.steps[0].word]);
  assert.deepEqual(shown(), [["waiting", "Waiting for you", null, "Waiting for you"]]);
  log.answered("a", "denied");
  assert.deepEqual(shown(), [["stopped", "Denied", null, "Denied"]]);
  log.update("a", "failed", "The person at Premiere Pro clicked Deny, so this did not run.");
  assert.deepEqual(shown(), [["stopped", "Denied", null, "Denied"]]);
});
