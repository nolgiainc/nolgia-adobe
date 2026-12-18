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
const { taskProgress, stepWords, printedProgress, countOf, clockText } = require("../core/progress");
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
