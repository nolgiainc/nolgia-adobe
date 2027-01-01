// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The two ExtendScript snippets the panel sends to the app with
// CSInterface.evalScript (js/service.js): one loads NOLGIA's host files, the
// other runs one call. The call first checks that the loaded __nolgia is THIS
// plugin's (its version) and answers NOT_LOADED otherwise, so an app that
// dropped the script, or still holds an older plugin's, gets it loaded again.
// Kept here, out of the browser-only file, so the tests can run the very same
// snippet against the real host/nolgia.jsx.
//
// An app can refuse a script outright: the answer is then "EvalScript error."
// and nothing else. It says that both when the script never started and when
// the app dropped it halfway. So each call leaves its number in the app
// before it does anything, and runCall asks for that number before it decides
// whether the call may be sent again.

"use strict";

const { jsLiteral } = require("./util");

const NOT_LOADED = "__NOLGIA_NOT_LOADED__";
const SCRIPT_ERROR = "__NOLGIA_ERROR__";
const REFUSED = "EvalScript error.";

// Load the given host files (forward-slash paths). Answers "ok" or "error: ...".
function loadScript(files) {
  return (
    "(function(){try{" +
    files.map((f) => "$.evalFile(new File(" + jsLiteral(f) + "));").join("") +
    'return "ok";}catch(e){return "error: "+e+" (line "+e.line+(e.fileName?" in "+e.fileName:"")+")";}})()'
  );
}

// Run __nolgia.call(kind, args) if the loaded script is version `version`.
// `id` is this call's number, left in the app once the call starts.
function callScript(kind, args, version, id) {
  return (
    "(function(){try{" +
    'if(typeof __nolgia!=="object"||!__nolgia||__nolgia.version!==' + jsLiteral(version) +
    "||!__nolgia.adapter)return " + jsLiteral(NOT_LOADED) + ";" +
    (id === undefined ? "" : "$.global.__nolgia_started=" + jsLiteral(String(id)) + ";") +
    "return __nolgia.call(" + jsLiteral(kind) + "," + jsLiteral(args || {}) + ");" +
    "}catch(e){return " + jsLiteral(SCRIPT_ERROR) + '+e+" (line "+e.line+")";}})()'
  );
}

// Whether the call with this number started: answers "yes" or "no".
function startedScript(id) {
  return '(function(){return $.global.__nolgia_started===' + jsLiteral(String(id)) + '?"yes":"no";})()';
}

let calls = 0;

// Run one NOLGIA call in the app. Resolves {ok, result, error}. `evalScript`
// sends a script and resolves the app's answer, `load` loads NOLGIA's host
// files and resolves "ok" or what went wrong, `pause` waits milliseconds.
async function runCall({ evalScript, load, pause, appName, version }, kind, args) {
  for (let attempt = 1; ; attempt++) {
    const id = Date.now().toString(36) + "-" + ++calls;
    const script = callScript(kind, args, version, id);
    let answer = await evalScript(script);
    if (answer === NOT_LOADED) {
      const loaded = await load();
      if (loaded !== "ok") return { ok: false, error: "NOLGIA's app script did not load in " + appName + ": " + loaded };
      answer = await evalScript(script);
    }
    if (typeof answer !== "string") return { ok: false, error: appName + " gave no answer." };
    if (answer.indexOf(SCRIPT_ERROR) === 0) {
      return { ok: false, error: "NOLGIA's app script failed: " + answer.slice(SCRIPT_ERROR.length) };
    }
    if (answer !== REFUSED) {
      try {
        return JSON.parse(answer);
      } catch (e) {
        return { ok: false, error: appName + " answered something NOLGIA could not read: " + answer.slice(0, 300) };
      }
    }
    // An app that refuses this question too is busy: ask again for a while.
    let started = null;
    for (let i = 0; i < 8 && started === null; i++) {
      await pause(i ? 1000 : 300);
      const said = await evalScript(startedScript(id));
      if (said === "yes" || said === "no") started = said === "yes";
    }
    if (started === false && attempt === 1) continue;
    return {
      ok: false,
      error:
        started === false
          ? appName + " did not start this command (EvalScript error), so nothing was changed. It can be sent again."
          : started
            ? appName + " started this command and dropped it before it was done (EvalScript error). Part of it may be done: look at the document before sending it again."
            : appName + " is not taking scripts right now, and NOLGIA cannot tell whether this command started (EvalScript error). A dialog may be open in " + appName + ". Look at the document before sending it again.",
    };
  }
}

// The version host/nolgia.jsx declares (N.version = "x.y.z"), read from its text.
function hostScriptVersion(text) {
  const m = /\bN\.version\s*=\s*"([^"]+)"/.exec(String(text));
  return m ? m[1] : null;
}

module.exports = { NOT_LOADED, SCRIPT_ERROR, REFUSED, loadScript, callScript, startedScript, runCall, hostScriptVersion };
