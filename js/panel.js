// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// The NOLGIA panel (Window > Extensions > NOLGIA). It only shows what the
// invisible NOLGIA service reports and sends it the buttons you press; the
// connection, and a chat turn NOLGIA Agent is working on, keep running when
// the panel is closed.

/* global window, document */
"use strict";

(function () {
  const CEP = window.NolgiaCEP;
  const top = document.getElementById("top");
  const requests = document.getElementById("requests");
  const main = document.getElementById("main");
  const appLabel = document.getElementById("app");
  let state = null;
  const expanded = new Set();
  // Settings: folded under the head until the person opens it.
  let settingsOpen = false;
  // Details: hidden until Show details is clicked; the newest request is
  // open, the others closed, unless the person opened or closed one.
  let detailsShown = false;
  const opened = new Map(); // request key -> open

  // A request is answered only by a deliberate click (the owner's Mac test
  // 3, 2026-10-29: a request in the Resolve plugin was approved about 3 s
  // after its window opened, with nobody clicking):
  // - requests float over the top of the panel (#requests), so the panel
  //   never moves under a click that is on its way;
  // - each time a request shows, its buttons refuse clicks for ARM_MS (they
  //   look off until then);
  // - a click counts only when the pointer went down on that same button
  //   after that, so a press from before never counts;
  // - keys never answer: the buttons take no focus, and a click made from a
  //   key carries no pointer press;
  // - the answer goes to the request id the button was drawn for;
  // - every answer and every refused click is logged with its request id.
  const ARM_MS = 1000;
  const shownAt = new Map(); // request id -> when its card first showed
  let press = null; // {id, approve, at}
  let armTimer = null;

  function answerButton(pending, approve, armed) {
    const label = approve ? pending.approve_label : "Deny";
    const node = el("button", {
      class: "button" + (approve ? " primary" : "") + (armed ? "" : " arming"),
      text: label,
      tabindex: "-1",
    });
    const early = () => Date.now() - (shownAt.has(pending.id) ? shownAt.get(pending.id) : Infinity) < ARM_MS;
    const down = () => {
      if (press && press.id === pending.id && press.approve === approve && Date.now() - press.at < 50) return;
      press = { id: pending.id, approve, at: Date.now(), early: early() };
      // A press before the buttons are on is logged now: the panel may redraw
      // before its release, and then no click follows.
      if (press.early) send("ignored_click", { id: pending.id, label, why: "the pointer went down on it before the request's buttons were on" });
    };
    node.addEventListener("pointerdown", down);
    node.addEventListener("mousedown", (event) => {
      down();
      event.preventDefault(); // a click gives the button no focus, so no key reaches it
    });
    node.addEventListener("click", (event) => {
      const p = press;
      press = null;
      let why = null;
      if (p && p.id === pending.id && p.approve === approve && p.early) return; // logged at the press
      if (early()) why = "it came before the request's buttons were on";
      else if (!event.detail) why = "it did not come from the mouse";
      else if (!p || p.id !== pending.id || p.approve !== approve) why = "the pointer did not go down on it";
      if (why) {
        send("ignored_click", { id: pending.id, label, why });
        return;
      }
      send(approve ? "approve" : "deny", { id: pending.id, label });
    });
    return node;
  }

  // ------------------------------------------------------------- the signs

  // The state signs, the same in the three NOLGIA plugins (core/signs.js):
  // drawn here as inline SVG in currentColor, so the CSS gives each its
  // color (css/panel.css .sign). Fixed markup, never the person's text.
  const SIGN_SVG = {
    working:
      '<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.75a6.25 6.25 0 0 0 0 12.5z" fill="currentColor"/>',
    waiting: '<path d="M8 1.2 14.8 8 8 14.8 1.2 8z" fill="currentColor"/>',
    finished:
      '<circle cx="8" cy="8" r="7" fill="currentColor"/><path class="mark" d="M4.7 8.3 7 10.5l4.3-4.8" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    failed:
      '<circle cx="8" cy="8" r="7" fill="currentColor"/><path class="mark" d="M5.4 5.4l5.2 5.2m0-5.2-5.2 5.2" fill="none" stroke-width="1.8" stroke-linecap="round"/>',
    stopped: '<rect x="2.5" y="2.5" width="11" height="11" rx="1.5" fill="currentColor"/>',
    answered:
      '<circle cx="8" cy="8" r="7" fill="currentColor"/><path class="mark" d="M4.7 8.3 7 10.5l4.3-4.8" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    // The connection is not a state: neutral signs.
    connected:
      '<path d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    paused: '<rect x="4" y="3" width="2.8" height="10" rx="0.8" fill="currentColor"/><rect x="9.2" y="3" width="2.8" height="10" rx="0.8" fill="currentColor"/>',
  };
  SIGN_SVG.connecting = SIGN_SVG.connected;

  // The working sign turns once every TURN_MS. Each one starts where the
  // clock says, so one drawn again on a redraw goes on turning smoothly.
  const TURN_MS = 1200;

  function signNode(name, small) {
    const node = el("span", { class: "sign sign-" + name + (small ? " small" : ""), "aria-hidden": "true" });
    node.innerHTML = '<svg viewBox="0 0 16 16" width="100%" height="100%">' + (SIGN_SVG[name] || "") + "</svg>";
    if (name === "working") node.style.animationDelay = "-" + (Date.now() % TURN_MS) / 1000 + "s";
    return node;
  }

  // A slot keeps its sign while the state stays the same.
  function setSign(slot, name) {
    if (slot.dataset.sign === (name || "")) return;
    slot.dataset.sign = name || "";
    slot.textContent = "";
    if (name) slot.appendChild(signNode(name));
  }

  // "Working: Scanning your clips": the word bold in its sign's color, then
  // the rest of the line.
  function wordLine(node, sign, word, title) {
    node.textContent = "";
    const text = String(title || "");
    if (word && text.indexOf(word) === 0) {
      node.appendChild(el("b", { class: "word word-" + sign, text: word }));
      node.appendChild(document.createTextNode(text.slice(word.length)));
    } else {
      node.textContent = text;
    }
  }

  function send(action, extra) {
    CEP.dispatch(CEP.ACTION_EVENT, Object.assign({ action }, extra || {}));
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children || []) if (child) node.appendChild(child);
    return node;
  }

  function button(label, onclick, cls) {
    return el("button", { class: "button " + (cls || ""), text: label, onclick });
  }

  function toggle(label, hint, on, name) {
    return el("div", { class: "switch", role: "switch", "aria-checked": String(on), onclick: () => send("set", { name, value: !on }) }, [
      el("span", { class: "text" }, [el("span", { text: label }), hint ? el("span", { class: "hint", text: hint }) : null]),
      el("span", { class: "toggle" + (on ? " on" : "") }),
    ]);
  }

  function copy(text) {
    const area = el("textarea", {});
    area.value = text;
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand("copy");
    } catch (e) {
      // the code is on screen anyway
    }
    area.remove();
  }

  function clock(seconds) {
    const d = new Date(seconds * 1000);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  }

  // The connection line: a neutral sign and its word (Connected, Paused), or
  // the Failed sign and the fix, with Pause and Settings beside it.
  function renderConnection(s) {
    const c = s.connection || { sign: null, word: s.status, rest: "", tip: "" };
    const lineNode = $("conn-line");
    lineNode.textContent = "";
    if (c.sign) lineNode.appendChild(signNode(c.sign));
    lineNode.appendChild(el("b", { class: "conn-word" + (c.sign === "failed" ? " word-failed" : ""), text: c.word }));
    lineNode.title = c.tip || "";
    showIf($("conn-rest"), Boolean(c.rest));
    $("conn-rest").textContent = c.rest || "";

    const buttons = $("head-buttons");
    buttons.textContent = "";
    if (s.signed_in && !s.login) {
      const pause = button(s.connected ? "Pause" : "Resume", () => send("pause"), "small");
      pause.title = s.connected
        ? "NOLGIA stops working in this " + s.app_name + " until you click Resume."
        : "Let NOLGIA work in this " + s.app_name + " again.";
      buttons.appendChild(pause);
      const open = button("Settings " + (settingsOpen ? "\u25B4" : "\u25BE"), () => {
        settingsOpen = !settingsOpen;
        render();
      }, "small quiet");
      open.setAttribute("aria-expanded", String(settingsOpen));
      buttons.appendChild(open);
    }
  }

  // Settings, folded under the head: the account, the switches, transcripts
  // in Premiere Pro, and Sign out. Nothing here is gone, only folded.
  function renderSettings(s) {
    const box = $("settings");
    box.textContent = "";
    const on = Boolean(s.signed_in && !s.login && settingsOpen);
    showIf(box, on);
    if (!on) return;
    const who = s.email ? s.email : s.env_token ? "a NOLGIA_TOKEN" : "your NOLGIA account";
    box.appendChild(el("div", { class: "account" }, [document.createTextNode("Signed in as "), el("strong", { text: who })]));
    box.appendChild(
      el("div", { class: "switches" }, [
        toggle("Connected", "NOLGIA can send commands only while this is on.", s.connected, "connected"),
        toggle("Allow NOLGIA Agent", "Let your NOLGIA Agent in the cloud work here too.", s.allow_agent, "allow_agent"),
        toggle("Ask before running code", "Show each script and wait for your OK.", s.ask_before_run, "ask_before_run"),
        s.work
          ? toggle(
              "Save after NOLGIA's changes",
              "Backs up your project first, then saves it after each change NOLGIA makes.",
              s.work.save_after_change,
              "save_after_change"
            )
          : null,
      ])
    );
    if (s.transcripts) {
      const t = s.transcripts;
      const line = t.connected
        ? t.can && t.can.make
          ? "Transcripts: Premiere's Speech to Text, made and read here."
          : "Transcripts: reads the transcripts Premiere has."
        : "Transcripts: NOLGIA Transcripts is not running in Premiere.";
      box.appendChild(el("div", { class: "settings-line", text: line }));
      const busy = t.install && t.install.status === "running";
      if (!t.connected) {
        box.appendChild(
          el("div", { class: "settings-line" }, [button(busy ? "Installing..." : "Install transcripts", () => send("install_transcripts"), "small")])
        );
      }
      if (t.install && t.install.message) box.appendChild(el("div", { class: "settings-line hint", text: t.install.message }));
    }
    box.appendChild(el("div", { class: "settings-foot" }, [button("Sign out", () => send("sign_out"), "small quiet")]));
  }

  function render() {
    const s = state;
    if (!s) return;
    appLabel.textContent = s.app_name;
    renderConnection(s);
    renderSettings(s);
    renderUpdate(s.update);
    // The panel redraws on every change: keep where the person scrolled
    // Details to (the page keeps its own place).
    const oldList = main.querySelector(".details");
    const listTop = oldList ? oldList.scrollTop : 0;
    top.textContent = "";
    requests.textContent = "";
    main.textContent = "";

    const now = Date.now();
    const waiting = new Set(s.approvals.map((p) => p.id));
    for (const id of Array.from(shownAt.keys())) if (!waiting.has(id)) shownAt.delete(id);
    let nextArm = null;
    for (const pending of s.approvals) {
      if (!shownAt.has(pending.id)) shownAt.set(pending.id, now);
      const armed = now - shownAt.get(pending.id) >= ARM_MS;
      if (!armed) {
        const due = shownAt.get(pending.id) + ARM_MS - now;
        nextArm = nextArm === null ? due : Math.min(nextArm, due);
      }
      const full = expanded.has(pending.id);
      const lines = full ? pending.lines : pending.lines.slice(0, 12);
      // Code shows as code; a plain request (a DIT copy, opening a project)
      // shows as text, with its own note.
      const note = pending.plain
        ? pending.note
        : "Code runs in " + s.app_name + " on this computer, with your permissions.";
      // The first line: the Waiting for you sign and word, then who asks
      // for what.
      const card = el("div", { class: "card approval" }, [
        el("div", { class: "title" }, [
          signNode("waiting"),
          el("span", {}, [el("b", { class: "word word-waiting", text: "Waiting for you" }), document.createTextNode(": " + pending.title)]),
        ]),
        el(pending.plain ? "div" : "pre", {
          class: (pending.plain ? "plain" : "") + (full ? " full" : ""),
          text: lines.join("\n"),
        }),
        pending.lines.length > 12 && !full
          ? el("div", {
              class: "more",
              text: "Show all " + pending.lines.length + " lines",
              onclick: () => {
                expanded.add(pending.id);
                render();
              },
            })
          : null,
        note ? el("div", { class: "note", text: note }) : null,
        // Deny leads and stays plain; the action trails, in the main
        // button's color. Neither is a Return default (they take no focus).
        el("div", { class: "row" }, [answerButton(pending, false, armed), answerButton(pending, true, armed)]),
      ]);
      requests.appendChild(card);
    }
    if (nextArm !== null && armTimer === null) {
      armTimer = window.setTimeout(() => {
        armTimer = null;
        render(); // the buttons turn on
      }, nextArm + 20);
    }

    if (s.login) {
      top.appendChild(
        el("div", { class: "card" }, [
          el("div", { class: "label", text: "Your code" }),
          el("div", { class: "code", text: s.login.user_code || "..." }),
          el("div", { class: "label", text: "Approve it in the browser page that opened. Check that the code matches." }),
          el("div", { class: "row", style: "margin-top:8px" }, [
            button("Open page again", () => send("open_sign_in_page")),
            button("Copy code", () => copy(s.login.user_code)),
          ]),
          el("div", { style: "margin-top:8px" }, [button("Cancel", () => send("cancel_sign_in"), "wide quiet")]),
        ])
      );
    } else if (!s.signed_in) {
      top.appendChild(el("div", { style: "margin-bottom:16px" }, [button("Sign in", () => send("sign_in"), "primary wide")]));
      top.appendChild(
        el("div", {
          class: "message",
          text: "Sign in to tell NOLGIA Agent what to do in this " + s.app_name + ". Your browser opens a NOLGIA page to approve it.",
        })
      );
    } else if (s.work) {
      renderWork(s.work);
    }

    const head = el("div", { class: "activity-head" }, [
      el("span", { class: "heading", text: "Details" }),
      el("span", { class: "head-buttons" }, [
        button(detailsShown ? "Hide details" : "Show details", () => {
          detailsShown = !detailsShown;
          render();
        }, "small quiet"),
      ]),
    ]);
    main.appendChild(head);
    if (detailsShown) {
      const list = renderDetails(s.requests || []);
      main.appendChild(list);
      list.scrollTop = listTop;
    }

    main.appendChild(el("div", { class: "foot" }, [el("span", { text: "NOLGIA for " + s.app_name + " " + s.plugin_version })]));

    renderChat(s);
  }

  // Details: one row per request (a chat turn, or a burst of commands from an
  // outside agent or from NOLGIA Agent with no chat here), newest first, with
  // its commands under it.
  const REQUEST_STATES = { working: "Working", waiting: "Waiting for you", finished: "Finished", failed: "Failed", stopped: "Stopped", answered: "Answered" };
  function renderDetails(reqs) {
    const list = el("ul", { class: "details" });
    if (!reqs.length) list.appendChild(el("li", { class: "empty", text: "Nothing yet." }));
    reqs.forEach((r, i) => {
      const open = opened.has(r.key) ? opened.get(r.key) : i === 0;
      const title = r.kind === "chat" ? r.asked || "Your message" : r.who;
      const took = r.ended_at ? "Took " + clockText(r.ended_at - r.started_at) + "." : "";
      const row = el(
        "div",
        {
          class: "req-row",
          role: "button",
          "aria-expanded": String(open),
          title: [title, r.summary, r.failed].filter(Boolean).join("\n"),
          onclick: () => {
            opened.set(r.key, !open);
            render();
          },
        },
        [
          el("span", { class: "caret", text: open ? "\u25BE" : "\u25B8" }),
          el("span", { class: "time", text: clock(r.started_at) }),
          el("span", { class: "kind" }, [document.createTextNode(title), r.kind === "chat" ? null : el("small", { text: r.steps.length === 1 ? "1 step" : r.steps.length + " steps" })]),
          el("span", { class: "state" }, [signNode(r.sign || "working", true), el("span", { class: "word-" + (r.sign || "working"), text: r.word || REQUEST_STATES[r.state] || r.state })]),
        ]
      );
      const item = el("li", { class: "request" + (open ? " open" : "") }, [row]);
      if (open) {
        const words = [r.summary, took].filter(Boolean).join(" ");
        if (words) item.appendChild(el("div", { class: "req-summary", text: words }));
        if (r.failed) item.appendChild(el("div", { class: "req-failed", text: r.failed }));
        const steps = el("ul", { class: "steps" });
        if (!r.steps.length) steps.appendChild(el("li", { class: "empty", text: "No commands in " + state.app_name + "." }));
        for (const step of r.steps) {
          steps.appendChild(
            el("li", { title: [step.what, step.detail].filter(Boolean).join("\n") }, [
              el("span", { class: "time", text: clock(step.time) }),
              el("span", { class: "kind" }, [
                document.createTextNode(step.kind),
                step.what ? el("small", { class: "what", text: step.what }) : null,
                // A failure's error in red; a request the person settled
                // (Deny, no answer in time) says why in plain gray.
                step.detail && step.status !== "succeeded" ? el("small", { class: step.sign === "failed" || !step.sign ? "error" : "what", text: step.detail }) : null,
              ]),
              el("span", { class: "state" }, [signNode(step.sign || "working", true), document.createTextNode(step.word || step.label)]),
            ])
          );
        }
        item.appendChild(steps);
      }
      list.appendChild(item);
    });
    return list;
  }

  // Where NOLGIA's work is (After Effects): the project NOLGIA last saved,
  // its newest backup, and anything to know about it, so after a crash the
  // person knows which file to open.
  function renderWork(w) {
    const lines = [];
    const last = w.last;
    if (last) {
      let line = "NOLGIA's last work: " + last.name + (last.saved_at ? ", saved at " + clock(last.saved_at) : "") + ".";
      if (!last.open_now && last.exists) line += " It is not the project open now: open " + last.project + " to get it back.";
      if (!last.exists) line += " That file is no longer at " + last.project + ".";
      if (last.unsaved_steps) line += " " + last.unsaved_steps + " of NOLGIA's changes after that were not saved.";
      lines.push(el("div", { text: line }));
      if (last.backup) {
        lines.push(el("div", { class: "hint", text: "Backup from before NOLGIA changed it (" + clock(last.backup_at) + "): " + last.backup }));
      }
    }
    if (w.notice && (!last || w.notice.problem || w.notice.at >= (last.saved_at || 0))) {
      lines.push(el("div", { class: w.notice.problem ? "message problem" : "hint", text: w.notice.text }));
    }
    if (!lines.length) return;
    main.appendChild(el("div", { class: "card work", style: "padding:8px 12px; user-select:text" }, lines));
  }

  // A newer NOLGIA for Adobe is out (core/update.js): a line at the top that
  // says this copy is out of date, with Update first. Update opens its page on
  // nolgia.ai; Not now hides it until the next version. Nothing here stops or
  // waits for anything else in the panel.
  function renderUpdate(u) {
    const box = document.getElementById("update");
    if (!box) return;
    box.textContent = "";
    box.classList.toggle("hidden", !u);
    if (!u) return;
    box.appendChild(el("div", { class: "update-line", text: u.text }));
    if (u.note) box.appendChild(el("div", { class: "update-note", text: u.note }));
    box.appendChild(
      el("div", { class: "update-buttons" }, [
        button("Update", () => send("update_open"), "small primary"),
        button("Not now", () => send("update_dismiss"), "small quiet"),
      ])
    );
  }

  // ------------------------------------------------------------------ chat

  // What the chat suggests before the first message: things this plugin and
  // NOLGIA's workflows for the app do. A click puts one in the box.
  const EXAMPLES = {
    premiere: [
      "Put my newest NOLGIA clip at the end of my timeline.",
      "Sort the clips in my project into bins by camera and scene.",
      "Install the Kodak Portra 400 look so I can pick it in Lumetri Color.",
    ],
    after_effects: [
      "Add my newest NOLGIA image to this comp as a layer.",
      "Make a new 1080p comp, 10 seconds long, with a centered title that says Coming Soon.",
      "Export a still of the current frame to my NOLGIA library.",
    ],
    illustrator: [
      "Vectorize my newest NOLGIA image into clean paths on a new artboard.",
      "Make an abstract poster on a new artboard with shapes in my swatch colors.",
      "Export this artboard as a PNG to my NOLGIA library.",
    ],
  };

  const chatCard = document.getElementById("chat");
  const input = document.getElementById("chat-input");
  const thread = document.getElementById("chat-thread");
  const $ = (id) => document.getElementById(id);
  const showIf = (node, on) => node.classList.toggle("hidden", !on);
  let sendSeq = 0;
  let sentText = null; // {seq, text}: cleared from the box once NOLGIA takes it
  let shownThread = null;
  let shownExamples = null;
  // The thread follows new rows unless the person scrolled it themselves:
  // `threadAuto` is where the panel last put it, `followNext` asks to follow
  // after the person sends (as in NOLGIA for Photoshop).
  let threadAuto = null;
  let followNext = false;

  function openLink(url) {
    if (/^https:\/\//.test(String(url || ""))) CEP.openURL(url);
  }

  function chatState() {
    return (state && state.chat) || null;
  }

  function sendFromBox() {
    const view = chatState();
    if (!view || state.chat_blocker || view.busy) return;
    const text = String(input.value || "");
    if (!text.trim()) return;
    sendSeq += 1;
    sentText = { seq: sendSeq, text };
    followNext = true;
    send("chat_send", { text, seq: sendSeq });
  }

  $("chat-send").addEventListener("click", sendFromBox);
  $("chat-stop").addEventListener("click", () => send("chat_stop"));
  $("chat-new").addEventListener("click", () => send("chat_new"));
  $("chat-fix").addEventListener("click", () => send("chat_fix"));
  $("chat-open-web").addEventListener("click", () => {
    const view = chatState();
    if (view && view.sessionUrl) openLink(view.sessionUrl);
  });
  $("chat-notice-action").addEventListener("click", () => {
    const view = chatState();
    if (view && view.notice && view.notice.action) openLink(view.notice.action.url);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendFromBox();
    }
  });
  input.addEventListener("focus", () => send("chat_wake"));

  function renderExamples(app) {
    if (shownExamples === app) return;
    shownExamples = app;
    const box = $("chat-examples");
    box.textContent = "";
    for (const text of EXAMPLES[app] || []) {
      box.appendChild(
        el("div", {
          class: "example",
          text,
          onclick: () => {
            input.value = text;
            input.focus();
          },
        })
      );
    }
  }

  // One piece of a reply: text, bold text or a link.
  function part(p) {
    const node = el("span", { text: p.text });
    if (p.bold) node.className = "bold";
    if (p.href) {
      node.className = "href";
      node.title = p.href;
      node.addEventListener("click", () => openLink(p.href));
    }
    return node;
  }

  function messageNode(row, view) {
    const box = el("div", { class: "msg " + (row.role === "user" ? "user" : "agent") });
    box.appendChild(el("div", { class: "who", text: row.role === "user" ? (row.background ? "Background work finished" : "You") : "NOLGIA Agent" }));
    if (row.role === "user") {
      box.appendChild(el("div", { class: "text", text: row.text }));
      return box;
    }
    if (row.status === "pending") {
      box.appendChild(el("div", { class: "text muted", text: row.queued ? "Waiting for its turn..." : "Working..." }));
      return box;
    }
    for (const block of row.blocks || []) {
      const node = el("div", { class: block.type === "li" ? "li" : "para" });
      if (block.type === "li") node.appendChild(part({ text: "\u2022 " }));
      for (const p of block.parts) node.appendChild(part(p));
      box.appendChild(node);
    }
    if (row.failure) box.appendChild(el("div", { class: "para failure", text: row.failure }));
    if (row.question && row.question.options.length) {
      const options = el("div", { class: "options" });
      for (const option of row.question.options) {
        options.appendChild(
          button(
            option.label,
            () => {
              if (!state.chat_blocker && !(chatState() || {}).busy) {
                followNext = true;
                send("chat_send", { text: option.label });
              }
            },
            "small"
          )
        );
      }
      box.appendChild(options);
    }
    if (row.credits !== null && row.status === "complete") box.appendChild(el("div", { class: "meta", text: row.credits + " credits" }));
    return box;
  }

  // A finished reply is read from its start, anything else from the end; a
  // person who scrolled the thread up stays where they are until they send.
  function renderThread(view) {
    const signature = JSON.stringify([view.hidden, view.rows]);
    if (signature === shownThread) return;
    const before = thread.scrollTop;
    const atEnd = before + thread.clientHeight >= thread.scrollHeight - 24;
    const personScrolled = threadAuto !== null && Math.abs(before - threadAuto) > 4 && !atEnd;
    const follow = followNext || !personScrolled;
    followNext = false;
    thread.textContent = "";
    if (view.hidden) thread.appendChild(el("div", { class: "label", text: "Earlier messages are on nolgia.ai." }));
    for (const row of view.rows) thread.appendChild(messageNode(row, view));
    shownThread = signature;
    if (!follow) {
      thread.scrollTop = before;
      return;
    }
    const newest = view.rows[view.rows.length - 1];
    const fromStart = Boolean(newest && newest.role === "agent" && newest.status !== "pending");
    if (fromStart && thread.lastChild) {
      thread.scrollTop += thread.lastChild.getBoundingClientRect().top - thread.getBoundingClientRect().top - 6;
    } else {
      thread.scrollTop = thread.scrollHeight;
    }
    threadAuto = thread.scrollTop;
  }

  // The progress bar: the stage of the task NOLGIA Agent is on, how long it
  // has run (counted here each second), and how far it is when that is
  // known. Built once in panel.html and updated in place.
  let progress = null;
  function clockText(seconds) {
    const t = Math.max(0, Math.floor(seconds));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const ss = String(t % 60).padStart(2, "0");
    return h ? h + ":" + String(m).padStart(2, "0") + ":" + ss : m + ":" + ss;
  }
  function tickProgress() {
    if (!progress) return;
    // Running: the time so far. Settled: how long it took, unless the title
    // says it ("Stopped after 2:00:00: 377 of 600 clips done").
    $("progress-time").textContent = progress.active && progress.started_at ? clockText(Date.now() / 1000 - progress.started_at) : progress.took || "";
  }
  window.setInterval(tickProgress, 1000);

  function renderProgress(s) {
    const view = s.signed_in && !s.login && s.chat ? s.chat.progress : null;
    progress = view || null;
    const box = $("progress");
    showIf(box, Boolean(view));
    if (!view) return;
    // The bar takes its state's color: white working, amber waiting for
    // the person, green finished, red failed, gray stopped.
    box.className = "progress state-" + (view.sign || "working") + " stage-" + view.stage + (view.active ? "" : " settled");
    setSign($("progress-sign"), view.sign || "working");
    wordLine($("progress-title"), view.sign || "working", view.word, view.title);
    // A request from an outside agent (Claude, Cursor) says so.
    $("progress-who").textContent = view.who === "Outside agent" ? "Outside agent" : "";
    tickProgress();
    $("progress-detail").textContent = view.detail || "";
    showIf($("progress-detail"), Boolean(view.detail));
    $("progress-failed-text").textContent = view.failed || "";
    setSign($("progress-failed-sign"), view.failed ? "failed" : null);
    showIf($("progress-failed"), Boolean(view.failed));
    const bar = $("progress-bar");
    const fill = $("progress-fill");
    if (typeof view.fraction === "number") {
      const pct = Math.round(Math.max(0.03, Math.min(1, view.fraction)) * 100);
      bar.classList.remove("indeterminate");
      fill.style.width = pct + "%";
      bar.setAttribute("aria-valuenow", String(pct));
    } else {
      bar.classList.toggle("indeterminate", Boolean(view.active));
      fill.style.width = view.active ? "" : "100%";
      bar.removeAttribute("aria-valuenow");
    }
    const list = $("progress-phases");
    list.textContent = "";
    showIf(list, Boolean(view.phases));
    for (const phase of view.phases || []) list.appendChild(el("li", { class: phase.state, text: phase.label }));
    // Continue, once for the job that stopped: after a click it stays gone
    // (the message goes through the chat, which then starts a new turn).
    const action = view.action && progressKey(view) !== actedOn ? view.action : null;
    const button = $("progress-action");
    showIf(button, Boolean(action));
    button.textContent = action ? action.label : "";
    button.disabled = Boolean(action && (s.chat_blocker || (s.chat && s.chat.busy)));
  }

  // The job a Continue click was for: its start and end time.
  let actedOn = null;
  function progressKey(view) {
    return view ? view.started_at + "/" + view.ended_at : null;
  }
  $("progress-action").addEventListener("click", () => {
    const view = progress;
    const chat = chatState();
    if (!view || !view.action || progressKey(view) === actedOn) return;
    if (state.chat_blocker || !chat || chat.busy) return;
    actedOn = progressKey(view);
    showIf($("progress-action"), false);
    followNext = true;
    send("chat_send", { text: view.action.message });
  });

  function renderChat(s) {
    renderProgress(s);
    const view = s.chat;
    showIf(chatCard, Boolean(s.signed_in && !s.login && view));
    if (!view || !s.signed_in || s.login) return;
    const blocker = s.chat_blocker;
    $("chat-lead").textContent = "Tell NOLGIA Agent what to do in this " + s.app_name + ". It works right here.";
    renderExamples(s.app);
    input.placeholder = "Ask NOLGIA Agent to make or change something in " + s.app_name;
    showIf($("chat-intro"), view.empty && (view.loaded || Boolean(blocker)));
    showIf($("chat-new"), !view.empty);
    renderThread(view);
    showIf(thread, view.rows.length > 0);

    // The progress card right above the box says the same, with its sign:
    // the working line shows only when the card does not.
    showIf($("chat-working"), Boolean(view.working) && !view.progress);
    $("chat-working").textContent = view.working || "";

    const notice = view.notice;
    showIf($("chat-notice"), Boolean(notice));
    $("chat-notice-text").textContent = notice ? notice.text : "";
    showIf($("chat-notice-action"), Boolean(notice && notice.action));
    $("chat-notice-action").textContent = notice && notice.action ? notice.action.label : "";

    showIf($("chat-blocker"), Boolean(blocker));
    $("chat-blocker-text").textContent = blocker ? blocker.text : "";
    $("chat-fix").textContent = blocker ? blocker.label : "";

    // One message is one turn: the box waits while the Agent works.
    const canSend = !blocker && !view.busy;
    $("chat-send").disabled = !canSend;
    $("chat-send").textContent = view.working === "Sending..." ? "Sending..." : "Send";
    showIf($("chat-stop"), view.canStop);
    showIf($("chat-open-web"), Boolean(view.sessionUrl));
    // The price beside Send; the rest of the cost line under it.
    $("chat-price").textContent = view.cost ? view.cost.price : "";
    $("chat-cost").textContent = view.cost ? view.cost.note : view.costLine;

    if (sentText && s.chat_accepted >= sentText.seq) {
      if (input.value === sentText.text) input.value = "";
      sentText = null;
    }
  }

  CEP.listen(CEP.STATE_EVENT, (data) => {
    if (!data || typeof data !== "object") return;
    state = data;
    render();
  });

  // Ask the service for the state until it answers (it may still be starting).
  let tries = 0;
  const hello = () => {
    if (state || tries++ > 40) return;
    send("hello");
    setTimeout(hello, 500);
  };
  hello();
})();
