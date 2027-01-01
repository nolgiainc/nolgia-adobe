// SPDX-License-Identifier: GPL-3.0-or-later
// Sending a call to the app (core/hostcall.js runCall) when the app refuses
// scripts: a call that never started is sent once more, one that started
// never is, and the answer says which it was.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const hostcall = require("../core/hostcall");

// An app that runs scripts for real, except where `plan` says otherwise:
// "refuse" (never starts), "drop" (runs it, then answers with the error).
function fakeApp(plan) {
  const ran = [];
  const scope = {};
  const __nolgia = { version: "1", adapter: {}, call: (kind) => (ran.push(kind), JSON.stringify({ ok: true, result: kind })) };
  const evaluate = (script) => new Function("$", "__nolgia", "return " + script)({ global: scope }, __nolgia);
  const deps = {
    evalScript: async (script) => {
      const what = plan.shift() || "run";
      if (what === "refuse") return hostcall.REFUSED;
      const answer = evaluate(script);
      return what === "drop" ? hostcall.REFUSED : answer;
    },
    load: async () => "ok",
    pause: async () => {},
    appName: "Premiere Pro",
    version: "1",
  };
  return { ran, deps, plan };
}

test("a call the app took runs once", async () => {
  const { ran, deps } = fakeApp([]);
  assert.deepEqual(await hostcall.runCall(deps, "place", {}), { ok: true, result: "place" });
  assert.deepEqual(ran, ["place"]);
});

test("a call that never started is sent once more", async () => {
  const { ran, deps } = fakeApp(["refuse", "run", "run"]);
  assert.deepEqual(await hostcall.runCall(deps, "place", {}), { ok: true, result: "place" });
  assert.deepEqual(ran, ["place"]);
  const twice = fakeApp(["refuse", "run", "refuse", "run"]);
  const out = await hostcall.runCall(twice.deps, "place", {});
  assert.match(out.error, /did not start this command .* nothing was changed/);
  assert.deepEqual(twice.ran, []);
});

test("a call that started and was dropped is never sent again", async () => {
  const { ran, deps } = fakeApp(["drop"]);
  const out = await hostcall.runCall(deps, "place", {});
  assert.match(out.error, /started this command and dropped it .* Part of it may be done/);
  assert.deepEqual(ran, ["place"]);
});

test("an app that refuses every script: NOLGIA says it cannot tell", async () => {
  const { ran, deps } = fakeApp(Array(20).fill("refuse"));
  const out = await hostcall.runCall(deps, "place", {});
  assert.match(out.error, /not taking scripts right now, and NOLGIA cannot tell/);
  assert.deepEqual(ran, []);
});

test("an app that is busy for a moment is asked again", async () => {
  const { ran, deps } = fakeApp(["drop", "refuse", "refuse", "refuse"]);
  const out = await hostcall.runCall(deps, "place", {});
  assert.match(out.error, /started this command/);
  assert.deepEqual(ran, ["place"]);
});

test("an app that dropped NOLGIA's script loads it and runs the call", async () => {
  const { ran, deps } = fakeApp([]);
  const real = deps.evalScript;
  let loaded = false;
  deps.evalScript = async (script) => (loaded ? real(script) : hostcall.NOT_LOADED);
  deps.load = async () => ((loaded = true), "ok");
  assert.equal((await hostcall.runCall(deps, "info", {})).ok, true);
  assert.deepEqual(ran, ["info"]);
  loaded = false;
  deps.load = async () => "error: no file";
  assert.match((await hostcall.runCall(deps, "info", {})).error, /did not load in Premiere Pro: error: no file/);
});
