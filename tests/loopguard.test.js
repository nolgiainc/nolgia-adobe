// SPDX-License-Identifier: GPL-3.0-or-later
// The clock in the loops of a run command's code (core/loopguard.js and
// __nolgia_tick in host/nolgia.jsx): every loop can be ended, and code runs
// the same with it as without.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { guardLoops } = require("../core/loopguard");

function host() {
  class File {
    constructor(p) {
      this.name = String(p);
    }
  }
  const ctx = { File, Folder: class extends File {} };
  ctx.$ = { writeln() {}, write() {} };
  vm.createContext(ctx);
  ctx.$.global = vm.runInContext("this", ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "host", "nolgia.jsx"), "utf8"), ctx);
  const undo = [];
  ctx.undo = undo;
  vm.runInContext("__nolgia.adapter = { openUndo: function (n) { undo.push('open ' + n); }, closeUndo: function () { undo.push('close'); } };", ctx);
  const N = vm.runInContext("__nolgia", ctx);
  const run = (code, seconds = 0.3) => {
    const g = guardLoops(code);
    return JSON.parse(N.call("run", { code, guarded: g.code, seconds }));
  };
  return { run, undo };
}

test("a loop that never ends is stopped, and says so", () => {
  const { run } = host();
  for (const code of [
    "while (true) {}",
    "while (1);",
    "for (;;) {}",
    "for (var i = 0; ; i++) ;",
    "for (var i = 0; i < 10; i--) { var x = i; }",
    "do { var y = 1; } while (true)",
    "do var y = 1; while (true);",
    "function f() { while (true) {} } f();",
    "var a = [1]; while (a.length) a.push(1), a.pop();",
    "while (true) { try { while (true) {} } catch (e) {} }",
    "while (true) { try { throw 1; } catch (e) { continue; } }",
    "if (true) { while (true) {} return 1; }",
  ]) {
    const t = Date.now();
    const out = run(code);
    assert.equal(out.ok, false, code);
    assert.match(out.error, /^The code was still in a loop after 0 s, so NOLGIA stopped it there\./, code);
    assert.ok(Date.now() - t < 2000, code);
  }
});

test("what the code did and printed before is kept, and its undo groups close", () => {
  const { run, undo } = host();
  const out = run('app_ = 1; print("before"); app.beginUndoGroup("x"); while (true) {}'.replace("app_ = 1;", "var app = {};"));
  assert.equal(out.ok, false);
  assert.equal(out.result.stdout, "before\n");
  assert.deepEqual(undo, ["open x", "close"]);
});

test("code that ends gives the same answer with the clock in its loops", () => {
  const { run } = host();
  const same = {
    "var n = 0; for (var i = 0; i < 5; i++) n += i; n": 10,
    "var n = 0; for (var i = 0, j = 9; i < j; i++, j--) { n++; } result = n;": 5,
    "var n = 3; while (n > 0) n--; n": 0,
    "var n = 0; do { n++; } while (n < 4); n": 4,
    "var n = 0; do n++; while (n < 4)\nn": 4,
    "var o = {a: 1, b: 2}, s = ''; for (var k in o) s += k; s": "ab",
    "var o = {a: 1}, s = ''; for (var k in o) { for (var i = 0; i < 2; i++) s += k; } s": "aa",
    "var s = ''; outer: for (var i = 0; i < 3; i++) { for (;;) { if (i == 1) continue outer; break; } s += i; } s": "02",
    'var s = "while (true) { for (;;) {} }"; s.length': 28,
    "var s = 'it\\'s while (1)'; s": "it's while (1)",
    "/* while (true) {} */ 7 // for (;;) {}": 7,
    'var r = /while \\(1\\)[/"\']/.test("while (1)/"); r': true,
    "var a = 8, g = 2; var b = a / g / 2; var n = 0; while (n < b) { n++; } n": 2,
    'var n = 0; if (true) /x"/.test("a"); while (n < 2) n++; n': 2,
    "var o = {'for': 3}; o['for']": 3,
    "var n = 0; while (/* a comment */ n < 2 // and one more\n) n++; n": 2,
    "var n = 0; for (var i = 0 /*;*/; i < 3 /* ; */; i++ /* ) */) n++; n": 3,
    "var n = 0; for (var f = function () { for (var q = 0; q < 2; q++) n++; }; n < 4; f()) ; n": 4,
    "var n = 0; while ((function () { while (n < 3) n++; return false; })()) ; n": 3,
    "if (true) { var n = 0; while (n < 6) n++; return n; }": 6,
  };
  for (const [code, want] of Object.entries(same)) {
    const out = run(code, 30);
    assert.deepEqual([out.ok, out.result.value], [true, want], code + "\n" + guardLoops(code).code + "\n" + out.error);
  }
});

test("lines stay where they are, and errors quote the code as it was written", () => {
  const code = "var a = 1;\nfor (var i = 0;\n  i < 3;\n  i++) {\n  nope.x = i;\n}\n";
  assert.equal(guardLoops(code).code.split("\n").length, code.split("\n").length);
  const out = host().run(code, 30);
  assert.equal(out.ok, false);
  assert.match(out.error, /nope/);
  assert.doesNotMatch(out.error, /__nolgia_tick/);
});

test("code it cannot follow goes to the app as it is", () => {
  for (const code of ["while (true {", "var s = 'open\nwhile (true) {}", "for (;;", "/* while (1)", "x ) while (1) {}", "while () {}", "a.while(1)"]) {
    assert.deepEqual(guardLoops(code), { code, loops: 0 }, code);
  }
  assert.equal(guardLoops("for (var k in o) {}").loops, 0);
  assert.equal(guardLoops("for (;;) { while (x) {} do {} while (y) }").loops, 3);
});

test("the clock costs a tight loop little", () => {
  const { run } = host();
  const t = Date.now();
  const out = run("var n = 0; for (var i = 0; i < 2000000; i++) n++; n", 60);
  assert.equal(out.result.value, 2000000);
  assert.ok(Date.now() - t < 3000);
});
