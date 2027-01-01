// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// ExtendScript cannot be stopped from outside: code with a loop that never
// ends holds the app until the person quits it. So before the code of a `run`
// command goes to the app, every loop in it gets a check of the clock in its
// condition:
//
//   while (x)          while (__nolgia_tick(), (x))
//   for (a; b; c)      for (a; (__nolgia_tick(), (b)); c)
//   for (;;)           for (; (__nolgia_tick(), true);)
//   do {} while (x)    the same as while
//
// __nolgia_tick (host/nolgia.jsx) throws once the command's time is up, so
// the loop ends and the app is free again. for (k in obj) always ends and is
// left alone. The check sits in the condition, not in the body, so a try and
// catch inside the loop cannot swallow it, and nothing has to know where a
// body without braces ends. No line is added, so line numbers in errors stay
// the same.
//
// This reads the code only as far as it must: strings, comments and regular
// expressions are skipped, brackets are matched. Code it cannot follow (a
// bracket or a string that never closes) is left as it was, and the app
// reports the mistake itself.

"use strict";

const TICK = "__nolgia_tick()";

// A `/` after one of these words starts a regular expression, not a division.
const BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "instanceof", "new", "delete", "void", "throw", "do", "else"]);
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;

// The code as tokens that matter here: words and punctuation with their
// places. Strings, numbers and regular expressions are one token each ("v").
function tokens(code) {
  const out = [];
  let i = 0;
  // Whether a `)` closed the head of an if, while, for or with: what follows
  // it is a statement, so a `/` there starts a regular expression.
  const heads = [];
  let afterHead = false;
  while (i < code.length) {
    const c = code[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "/") {
      while (i < code.length && !/[\n\r\u2028\u2029]/.test(code[i])) i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    const last = out[out.length - 1];
    const start = i;
    if (c === '"' || c === "'") {
      i++;
      while (i < code.length && code[i] !== c) {
        if (code[i] === "\\") i++;
        else if (code[i] === "\n" || code[i] === "\r") return null;
        i++;
      }
      if (i >= code.length) return null;
      i++;
      out.push({ t: "v", at: start, end: i });
      afterHead = false;
      continue;
    }
    if (WORD.test(c)) {
      while (i < code.length && WORD.test(code[i])) i++;
      out.push({ t: "w", w: code.slice(start, i), at: start, end: i });
      afterHead = false;
      continue;
    }
    if (c === "/") {
      const value =
        last && !afterHead && (last.t === "v" || (last.t === "w" && !BEFORE_REGEX.has(last.w)) || last.w === ")" || last.w === "]" || last.w === "}");
      if (!value) {
        let set = false;
        i++;
        while (i < code.length && (code[i] !== "/" || set)) {
          if (code[i] === "\\") i++;
          else if (code[i] === "[") set = true;
          else if (code[i] === "]") set = false;
          else if (code[i] === "\n" || code[i] === "\r") return null;
          i++;
        }
        if (i >= code.length) return null;
        i++;
        while (i < code.length && WORD.test(code[i])) i++;
        out.push({ t: "v", at: start, end: i });
        afterHead = false;
        continue;
      }
    }
    afterHead = false;
    if (c === "(") {
      const before = out[out.length - 2];
      heads.push(Boolean(last && last.t === "w" && /^(if|while|for|with)$/.test(last.w) && !(before && before.w === ".")));
    } else if (c === ")") {
      if (!heads.length) return null;
      afterHead = heads.pop();
    }
    i++;
    out.push({ t: "p", w: c, at: start, end: i });
  }
  return out;
}

const CLOSES = { "(": ")", "[": "]", "{": "}" };

// The code with the clock checked in every loop, and how many loops that was.
function guardLoops(source) {
  const code = String(source);
  const list = tokens(code);
  if (!list) return { code, loops: 0 };
  const edits = [];
  let loops = 0;
  for (let i = 0; i < list.length; i++) {
    const word = list[i];
    if (word.t !== "w" || (word.w !== "while" && word.w !== "for")) continue;
    // A property or a key with that name (x.for, {while: 1}) is not a loop.
    const open = list[i + 1];
    if ((i && list[i - 1].w === "." && list[i - 1].t === "p") || !open || open.t !== "p" || open.w !== "(") continue;
    const stack = [];
    const semis = [];
    let close = null;
    for (let j = i + 1; j < list.length; j++) {
      const tok = list[j];
      if (tok.t !== "p") continue;
      if (CLOSES[tok.w]) stack.push(CLOSES[tok.w]);
      else if (tok.w === ")" || tok.w === "]" || tok.w === "}") {
        if (stack.pop() !== tok.w) return { code, loops: 0 };
        if (!stack.length) {
          close = tok;
          break;
        }
      } else if (tok.w === ";" && stack.length === 1) semis.push(tok);
    }
    if (!close) return { code, loops: 0 };
    let from = open.end;
    let to = close.at;
    if (word.w === "for") {
      if (semis.length !== 2) continue; // for (k in obj)
      from = semis[0].end;
      to = semis[1].at;
    }
    // Nothing but space or a comment between them: a condition that is
    // always true in a for, and a mistake the app reports in a while.
    const empty = !list.some((tok) => tok.at >= from && tok.end <= to);
    if (empty && word.w === "while") continue;
    loops++;
    edits.push({ at: from, text: "(" + TICK + "," + (empty ? "true" : "(") });
    edits.push({ at: to, text: empty ? ")" : "))" });
  }
  if (!edits.length) return { code, loops: 0 };
  let out = "";
  let at = 0;
  // A loop in another's condition shares no place with it, so the order of
  // the places is the order of the edits.
  edits.sort((a, b) => a.at - b.at);
  for (const edit of edits) {
    out += code.slice(at, edit.at) + edit.text;
    at = edit.at;
  }
  return { code: out + code.slice(at), loops };
}

module.exports = { guardLoops, TICK };
