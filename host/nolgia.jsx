// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The ExtendScript side of NOLGIA for Adobe, shared by every app.
//
// The panel calls __nolgia.call(kind, args) through CSInterface.evalScript;
// every call answers a JSON string {"ok": true, "result": ...} or
// {"ok": false, "error": "...", "result"?: ...}, ASCII only. The app side of
// each command lives in the app's own file (aeft.jsx, ppro.jsx, ilst.jsx),
// which fills in __nolgia.adapter. This layer knows nothing about CEP, so a
// later UXP port can keep the app files and replace only the transport.
//
// ExtendScript is ES3: no JSON, no Array.prototype.indexOf, no trailing
// commas, no let or const.

$.global.__nolgia = (function () {
  var N = {};
  N.version = "0.3.8";
  N.adapter = null;
  N.MAX_ITEMS = 10000;
  N.MAX_DEPTH = 32;
  N.MAX_STREAM = 256 * 1024;

  // ------------------------------------------------------------------ JSON

  function hex4(code) {
    var h = code.toString(16);
    while (h.length < 4) h = "0" + h;
    return "\\u" + h;
  }

  N.quote = function (text) {
    text = String(text);
    var out = [];
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      var code = text.charCodeAt(i);
      if (ch === '"') out.push('\\"');
      else if (ch === "\\") out.push("\\\\");
      else if (ch === "\n") out.push("\\n");
      else if (ch === "\r") out.push("\\r");
      else if (ch === "\t") out.push("\\t");
      else if (code < 32 || code > 126) out.push(hex4(code));
      else out.push(ch);
    }
    return '"' + out.join("") + '"';
  };

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function isoDate(d) {
    return (
      d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) + "T" +
      pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()) + "Z"
    );
  }

  function className(value) {
    try {
      return value.reflect.name;
    } catch (e) {
      return "";
    }
  }

  function isPlainObject(value) {
    try {
      if (value.constructor === Object) return true;
    } catch (e) {}
    return className(value) === "Object";
  }

  // Any value as JSON text. App objects (layers, items, paths) become their
  // name when they have one, files their full path, anything else its text.
  N.stringify = function (value, depth) {
    depth = depth || 0;
    if (depth > N.MAX_DEPTH) return N.quote("[nested too deep]");
    if (value === null || value === undefined) return "null";
    var type = typeof value;
    if (type === "boolean") return value ? "true" : "false";
    if (type === "number") return isFinite(value) ? String(value) : N.quote(String(value));
    if (type === "string") return N.quote(value);
    if (type === "function") return "null";
    if (value instanceof Date) return N.quote(isoDate(value));
    if (value instanceof File || value instanceof Folder) return N.quote(value.fsName);
    var i, parts = [];
    if (value instanceof Array) {
      for (i = 0; i < value.length && i < N.MAX_ITEMS; i++) parts.push(N.stringify(value[i], depth + 1));
      return "[" + parts.join(",") + "]";
    }
    if (isPlainObject(value)) {
      for (var key in value) {
        if (!value.hasOwnProperty(key)) continue;
        var item = value[key];
        if (typeof item === "function" || item === undefined) continue;
        parts.push(N.quote(key) + ":" + N.stringify(item, depth + 1));
      }
      return "{" + parts.join(",") + "}";
    }
    // An app object: its name when it has one.
    try {
      if (typeof value.name === "string" && value.name !== "") return N.quote(value.name);
    } catch (e) {}
    try {
      return N.quote(String(value));
    } catch (e2) {
      return N.quote("[" + (className(value) || "object") + "]");
    }
  };

  // ------------------------------------------------------------- failures

  // A failure written for the person and the agent (not a bug).
  N.fail = function (message, result) {
    throw { nolgiaFail: true, message: message, result: result };
  };

  N.describeError = function (e, source, lineOffset) {
    if (e && e.nolgiaFail) return e.message;
    var name = (e && e.name) || "Error";
    var message = e && e.message !== undefined ? e.message : String(e);
    var line = e && typeof e.line === "number" ? e.line - (lineOffset || 0) : null;
    var text = name + ": " + message;
    if (source !== undefined && source !== null && line !== null && line >= 1) {
      var lines = String(source).split(/\r\n|\r|\n/);
      text = name + " on line " + line + ": " + message;
      var first = Math.max(1, line - 2);
      var last = Math.min(lines.length, line + 1);
      for (var i = first; i <= last; i++) {
        text += "\n" + (i === line ? "> " : "  ") + i + " | " + lines[i - 1];
      }
    } else if (e && e.fileName) {
      text += " (" + File(e.fileName).name + (line !== null ? " line " + line : "") + ")";
    }
    if (e && e.number) text += "\n[ExtendScript error " + e.number + "]";
    return text;
  };

  // -------------------------------------------------------------- helpers

  N.contains = function (list, value) {
    for (var i = 0; i < list.length; i++) if (list[i] === value) return true;
    return false;
  };

  N.file = function (path) {
    return new File(String(path).replace(/\\/g, "/"));
  };

  N.folderOf = function (path) {
    var f = N.file(path).parent;
    if (f && !f.exists) f.create();
    return f;
  };

  N.round = function (value, places) {
    var m = Math.pow(10, places === undefined ? 3 : places);
    return Math.round(value * m) / m;
  };

  // A Premiere Pro sequence in After Effects through Dynamic Link reads
  // from a .prproj (its item is named "Sequence/Project.prproj").
  N.premiereLinked = function (fileName, itemName) {
    return /\.prproj$/i.test(String(fileName || "")) || /\.prproj$/i.test(String(itemName || ""));
  };

  // The resolution factor a preview renders at: the lowest resolution that
  // still covers the width asked (1280 when none), from Full (1) to an
  // eighth (8).
  N.previewFactor = function (width, wanted) {
    var w = wanted > 0 ? wanted : 1280;
    var f = Math.floor(width / w);
    if (!(f >= 1)) f = 1;
    if (f > 8) f = 8;
    return f;
  };

  function unescapeXml(text) {
    return String(text)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (m, d) {
        return String.fromCharCode(Number(d));
      })
      .replace(/&#x([0-9a-fA-F]+);/g, function (m, h) {
        return String.fromCharCode(parseInt(h, 16));
      })
      .replace(/&amp;/g, "&");
  }

  // The simple fields of an XMP packet, or of Premiere Pro's project
  // metadata for an item, by their prefixed names: {"tiff:Make": "Canon"}.
  // Read from attributes, from elements with text, and from lists (rdf:Alt,
  // rdf:Bag, rdf:Seq), whose items are joined with "; ". The first value of
  // a name wins; at most `most` fields (default 150), each cut to 300
  // characters, from the first 256 KB of the text.
  N.xmpFields = function (text, most) {
    var out = {};
    var count = 0;
    var limit = most > 0 ? most : 150;
    var src = String(text === undefined || text === null ? "" : text);
    if (src.length > 262144) src = src.substring(0, 262144);
    var m;
    function put(key, value) {
      if (count >= limit || /^(xmlns|rdf|x|xml):/.test(key) || out.hasOwnProperty(key)) return;
      var v = unescapeXml(value).replace(/^\s+|\s+$/g, "");
      if (!v) return;
      out[key] = v.length > 300 ? v.substring(0, 300) : v;
      count++;
    }
    var lists = /<([A-Za-z][\w.\-]*:[A-Za-z][\w.\-]*)(?:\s[^>]*)?>\s*<rdf:(Alt|Bag|Seq)>([\s\S]*?)<\/rdf:\2>\s*<\/\1>/g;
    while ((m = lists.exec(src))) {
      var items = [];
      var li = /<rdf:li(?:\s[^>]*)?>([^<]*)<\/rdf:li>/g;
      var one;
      while ((one = li.exec(m[3]))) {
        var item = unescapeXml(one[1]).replace(/^\s+|\s+$/g, "");
        if (item) items.push(item);
      }
      if (items.length) put(m[1], items.join("; "));
    }
    var elements = /<([A-Za-z][\w.\-]*:[A-Za-z][\w.\-]*)(?:\s[^>]*)?>([^<]+)<\/\1>/g;
    while ((m = elements.exec(src))) put(m[1], m[2]);
    var attributes = /\s([A-Za-z][\w.\-]*:[A-Za-z][\w.\-]*)="([^"]*)"/g;
    while ((m = attributes.exec(src))) put(m[1], m[2]);
    return out;
  };

  N.hex = function (rgb) {
    if (!rgb || rgb.length < 3) return null;
    var out = "#";
    for (var i = 0; i < 3; i++) {
      var h = Math.max(0, Math.min(255, Math.round(rgb[i] * 255))).toString(16);
      out += (h.length < 2 ? "0" : "") + h;
    }
    return out;
  };

  // ------------------------------------------------------------------ run

  function argsText(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      parts.push(typeof args[i] === "string" ? args[i] : N.stringify(args[i]));
    }
    return parts.join(" ");
  }

  function Stream() {
    this.parts = [];
    this.size = 0;
    this.dropped = 0;
  }
  Stream.prototype.write = function (text) {
    text = String(text);
    var room = N.MAX_STREAM - this.size;
    if (room > 0) {
      var piece = text.substr(0, room);
      this.parts.push(piece);
      this.size += piece.length;
    }
    this.dropped += Math.max(0, text.length - Math.max(room, 0));
  };
  Stream.prototype.text = function () {
    var text = this.parts.join("");
    if (this.dropped) text += "\n[" + this.dropped + " more characters cut]";
    return text;
  };

  // The code's own undo groups (After Effects). app.beginUndoGroup and
  // app.endUndoGroup in the code go through this count, so a group the code
  // left open (it threw before its endUndoGroup) is closed when the code
  // ends. Groups nest, so one left open would leave NOLGIA's own group
  // around it open too, and later changes could fold into it.
  // An end with no begin of the code's own is ignored, so it cannot close
  // NOLGIA's group around the code.
  function UndoGroups(adapter) {
    this.adapter = adapter;
    this.open = 0;
  }
  UndoGroups.prototype.begin = function (name) {
    this.adapter.openUndo(name === undefined || name === null ? "NOLGIA" : String(name));
    this.open++;
  };
  UndoGroups.prototype.end = function () {
    if (this.open <= 0) return;
    this.open--;
    this.adapter.closeUndo();
  };
  UndoGroups.prototype.closeAll = function () {
    var closed = 0;
    while (this.open > 0) {
      this.open--;
      closed++;
      try {
        this.adapter.closeUndo();
      } catch (e) {}
    }
    return closed;
  };

  // The clock the loops of the agent's code check (core/loopguard.js puts the
  // call into each loop's condition): once `seconds` are over it throws, so a
  // loop that never ends gives the app back. Reading the clock costs more
  // than a short loop's own work, so while the checks come fast it is read
  // every few of them (at most every 256th), and again every time as soon as
  // they come slowly.
  function stopAfter(seconds) {
    var start = new Date().getTime();
    var last = start;
    var skip = 1;
    var left = 1;
    var over = false;
    return function () {
      if (!over) {
        if (--left > 0) return true;
        var now = new Date().getTime();
        skip = now - last < 5 ? Math.min(256, skip * 2) : 1;
        left = skip;
        last = now;
        over = now - start >= seconds * 1000;
      }
      if (over) {
        N.fail("The code was still in a loop after " + Math.round(seconds) + " s, so NOLGIA stopped it there. " +
          "What it did before that is still in the document. Check the loop's end, or split long work into smaller steps.");
      }
      return true;
    };
  }

  // The code with app.beginUndoGroup( and app.endUndoGroup( calling the
  // count instead. Only within lines, so line numbers stay the same.
  N.countUndoGroups = function (code) {
    return String(code)
      .replace(/(^|[^.\w$])app\s*\.\s*beginUndoGroup\s*\(/g, "$1__nolgia_undo.begin(")
      .replace(/(^|[^.\w$])app\s*\.\s*endUndoGroup\s*\(/g, "$1__nolgia_undo.end(");
  };

  // Run the agent's code. It sees print(), log() and console.log/info/warn/
  // error (warn and error go to stderr), and alert() writes to stderr
  // instead of opening a dialog. `value` is what the code puts in `result`,
  // else the value of its last statement (or what it returns, when it uses
  // return at the top level). `guarded` is the same code with the clock
  // checked in its loops, and `seconds` the time it has; errors quote `code`.
  N.run = function (code, guarded, seconds) {
    var out = new Stream();
    var err = new Stream();
    var print = function () {
      out.write(argsText(arguments) + "\n");
    };
    var warn = function () {
      err.write(argsText(arguments) + "\n");
    };
    var undo = N.adapter && N.adapter.openUndo && N.adapter.closeUndo ? new UndoGroups(N.adapter) : null;
    var source = guarded && seconds > 0 ? guarded : code;
    if (undo) source = N.countUndoGroups(source);
    var sandbox = {
      print: print,
      console: { log: print, info: print, debug: print, warn: warn, error: warn },
      alert: function (message) {
        err.write("alert: " + message + "\n");
      },
      undo: undo,
      tick: seconds > 0 ? stopAfter(seconds) : function () { return true; }
    };
    var hooks = hookWriteln(out);
    var outcome = null;
    var lineOffset = 0;
    var closeGroups = function () {
      var closed = undo ? undo.closeAll() : 0;
      if (closed) {
        err.write("[NOLGIA] The code left " + closed + " undo group" + (closed === 1 ? "" : "s") + " open; NOLGIA closed " +
          (closed === 1 ? "it" : "them") + ".\n");
      }
    };
    try {
      if (N.adapter && N.adapter.beginUndo) N.adapter.beginUndo("NOLGIA: run code");
      try {
        outcome = $.global.__nolgia_exec(source, sandbox);
      } catch (e) {
        // A top-level return is a syntax error in a program; run the code as
        // a function body instead. Nothing ran yet: the parse failed first.
        if (e instanceof SyntaxError && /return/i.test(String(e.message))) {
          lineOffset = 1;
          outcome = $.global.__nolgia_exec("(function(){\n" + source + "\n}).call(this)", sandbox);
        } else {
          throw e;
        }
      }
    } catch (e3) {
      unhook(hooks);
      closeGroups();
      if (N.adapter && N.adapter.endUndo) N.adapter.endUndo();
      return {
        ok: false,
        error: N.describeError(e3, code, lineOffset),
        result: { value: null, stdout: out.text(), stderr: err.text() }
      };
    }
    unhook(hooks);
    closeGroups();
    if (N.adapter && N.adapter.endUndo) N.adapter.endUndo();
    var value = outcome.result !== undefined ? outcome.result : outcome.last;
    return { ok: true, result: { value: new RawJSON(N.stringify(value)), stdout: out.text(), stderr: err.text() } };
  };

  // $.writeln and $.write go to the output too, while the code runs.
  function hookWriteln(stream) {
    var saved = { writeln: null, write: null };
    try {
      saved.writeln = $.writeln;
      saved.write = $.write;
      $.writeln = function () {
        stream.write(argsText(arguments) + "\n");
      };
      $.write = function () {
        stream.write(argsText(arguments));
      };
    } catch (e) {
      saved.failed = true;
    }
    return saved;
  }

  function unhook(saved) {
    if (saved.failed) return;
    try {
      if (saved.writeln) $.writeln = saved.writeln;
      if (saved.write) $.write = saved.write;
    } catch (e) {}
  }

  // Already JSON text: written as is by encode().
  function RawJSON(text) {
    this.text = text;
  }

  function encode(value, depth) {
    depth = depth || 0;
    if (value instanceof RawJSON) return value.text;
    if (value !== null && typeof value === "object" && !(value instanceof Array) && isPlainObject(value)) {
      var parts = [];
      for (var key in value) {
        if (!value.hasOwnProperty(key) || value[key] === undefined) continue;
        parts.push(N.quote(key) + ":" + encode(value[key], depth + 1));
      }
      return "{" + parts.join(",") + "}";
    }
    if (value instanceof Array) {
      var items = [];
      for (var i = 0; i < value.length; i++) items.push(encode(value[i], depth + 1));
      return "[" + items.join(",") + "]";
    }
    return N.stringify(value, depth);
  }
  N.encode = encode;

  // ----------------------------------------------------------------- call

  // The one entry point. Answers JSON text.
  N.call = function (kind, args) {
    var adapter = N.adapter;
    if (!adapter) return encode({ ok: false, error: "NOLGIA's app script did not load." });
    args = args || {};
    var outcome;
    var guard = null;
    try {
      if (adapter.quiet) guard = adapter.quiet();
      if (adapter.blocked && adapter.blocked(kind, args)) {
        // Nothing ran: the panel asks again until the window is gone
        // (core/controller.js callHost).
        outcome = { ok: false, window_open: true, error: "The app has a window of its own open." };
      } else if (kind === "run") {
        outcome = N.run(args.code, args.guarded, args.seconds);
      } else {
        var fn = adapter[kind];
        if (typeof fn !== "function") {
          outcome = { ok: false, error: "This NOLGIA plugin cannot do " + kind + " in this app." };
        } else {
          outcome = { ok: true, result: fn(args) };
        }
      }
    } catch (e) {
      outcome = {
        ok: false,
        error: e && e.nolgiaFail ? e.message : "NOLGIA's app script hit a problem: " + N.describeError(e),
        result: e && e.nolgiaFail ? e.result : undefined
      };
    }
    if (guard && adapter.unquiet) {
      try {
        adapter.unquiet(guard);
      } catch (e2) {}
    }
    try {
      return encode(outcome);
    } catch (e3) {
      return encode({ ok: false, error: "NOLGIA could not read the result: " + N.describeError(e3) });
    }
  };

  return N;
})();

// Runs the agent's code with as few names in scope as possible: only
// `result`, print, log, console and alert (and __nolgia_undo, which the
// code's app.beginUndoGroup and app.endUndoGroup go through in After
// Effects, and __nolgia_tick, which its loops check the clock with). It is a
// top-level function so the code cannot see or change NOLGIA's own variables
// by accident.
$.global.__nolgia_exec = function (__nolgia_src, __nolgia_sandbox) {
  var print = __nolgia_sandbox.print;
  var log = __nolgia_sandbox.print;
  var console = __nolgia_sandbox.console;
  var alert = __nolgia_sandbox.alert;
  var __nolgia_undo = __nolgia_sandbox.undo;
  var __nolgia_tick = __nolgia_sandbox.tick;
  var result;
  var __nolgia_last = eval(__nolgia_src);
  return { result: result, last: __nolgia_last };
};
