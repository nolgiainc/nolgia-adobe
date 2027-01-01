// SPDX-License-Identifier: GPL-3.0-or-later
// Device login against the mock API.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const support = require("./support");
const { ApiClient, ApiError } = require("../core/api");
const { DeviceLogin, LoginError, LoginCancelled } = require("../core/auth");

let server;

test.before(async () => {
  server = await support.startMock();
});
test.after(() => server.stop());
test.beforeEach(() => support.reset(server));

function login(clock) {
  return new DeviceLogin(new ApiClient({ baseUrl: server.base }), clock ? { clock } : {});
}

test("sign in: code, approve in the browser, token", async () => {
  const flow = login();
  const prompt = await flow.start();
  assert.match(prompt.userCode, /^[A-Z]{4}-[A-Z]{4}$/);
  assert.ok(prompt.openUrl.includes("user_code=" + prompt.userCode));
  // The page names the app signing in, never the CLI's words.
  const named = new (require("../core/auth").DevicePrompt)({ device_code: "d", user_code: "ABCD-EFGH", verification_uri: "https://nolgia.ai/device", verification_uri_complete: "https://nolgia.ai/device?user_code=ABCD-EFGH" }, "after_effects");
  assert.equal(named.openUrl, "https://nolgia.ai/device?user_code=ABCD-EFGH&client=after_effects");
  setTimeout(() => support.call(server, "POST", "/mock/device/approve", { user_code: prompt.userCode }, { token: null }), 300);
  const token = await flow.waitForToken(prompt);
  assert.match(token.accessToken, /^nol_mock_/);
  assert.ok(token.expiresAt > Date.now() / 1000 + 29 * 86400);
  const me = await new ApiClient({ baseUrl: server.base, token: token.accessToken }).getMe();
  assert.equal(me.email, "test@nolgia.ai");
});

test("declined in the browser", async () => {
  const flow = login();
  const prompt = await flow.start();
  setTimeout(() => support.call(server, "POST", "/mock/device/deny", { user_code: prompt.userCode }, { token: null }), 300);
  await assert.rejects(flow.waitForToken(prompt), (err) => err instanceof LoginError && /declined/.test(err.message));
});

test("cancel stops waiting at once", async () => {
  const flow = login();
  const prompt = await flow.start();
  setTimeout(() => flow.cancel(), 100);
  await assert.rejects(flow.waitForToken(prompt), LoginCancelled);
});

test("an expired code says to sign in again", async () => {
  let now = 1000;
  const flow = login(() => (now += 400)); // time runs out after a couple of polls
  const prompt = await flow.start();
  await assert.rejects(flow.waitForToken(prompt), /expired/);
});

test("polling too fast slows down, like the CLI", async () => {
  const flow = login();
  const prompt = await flow.start();
  prompt.interval = 0.05; // faster than the mock's 1 s interval
  const waiting = flow.waitForToken(prompt);
  await support.until(() => flow.interval > 1, 5, "slow_down");
  flow.cancel();
  await assert.rejects(waiting, LoginCancelled);
});

test("no server to sign in with", async () => {
  const flow = new DeviceLogin(new ApiClient({ baseUrl: "http://127.0.0.1:9/v1", timeout: 3 }));
  await assert.rejects(flow.start(), (err) => {
    assert.ok(err instanceof LoginError);
    assert.equal(err.message, "Could not reach NOLGIA to sign in (the connection was refused).");
    assert.match(err.cause.message, /ECONNREFUSED/); // for the log
    return true;
  });
});

test("a sign in NOLGIA does not take says NOLGIA's words, never the status number", async () => {
  const refusing = (method, err) => new DeviceLogin(Object.assign(new ApiClient({ baseUrl: server.base }), { [method]: () => Promise.reject(err) }));
  for (const [err, words] of [
    [new ApiError(503, { title: "Service Unavailable" }), "."],
    [new ApiError(400, { title: "Bad Request", detail: "client_id is not known" }), ": client_id is not known."],
  ]) {
    await assert.rejects(refusing("startDeviceAuth", err).start(), (said) => said.message === "NOLGIA did not start the sign in" + words && said.cause === err);
    const flow = refusing("pollDeviceToken", err);
    const prompt = await flow.start();
    prompt.interval = 0.01;
    await assert.rejects(flow.waitForToken(prompt), (said) => said.message === "Sign in failed" + words && said.cause === err);
  }
});
