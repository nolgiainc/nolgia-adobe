// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// Ties the pieces together for one app: settings and sign in, the worker,
// approvals, and what each command does on the Node side (downloads,
// resizing, uploads) around the ExtendScript that does the app side.
//
// Everything that touches CEP comes in through `host`, so this file runs
// under plain Node with a fake host in the tests:
//
//   host.hostId               "AEFT", "PPRO" or "ILST"
//   host.userData             the user's app data folder (%APPDATA%)
//   host.documents            the user's Documents folder
//   host.call(kind, args)     run __nolgia.call(kind, args) in the app;
//                             resolves {ok, result, error}
//   host.convertImage(src, dest, {width, format, quality, background})
//                             resolves {width, height}
//   host.readPixels(src, {maxSide})
//                             resolves {width, height, data (RGBA bytes)}
//   host.openURL(url), host.openPanel(), host.broadcast(state), host.log(text)
//
// The panel's chat with NOLGIA Agent (core/chat.js) lives here too, so a
// turn keeps going when the panel is closed, and so does the check for a
// newer NOLGIA for Adobe (core/update.js).

"use strict";

const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { PLUGIN_VERSION, appInfo } = require("./index");
const { ApiClient, ApiError, NetworkError, SIGN_IN_EXPIRED, answerText, inBrackets, withWords, normalizeBaseUrl } = require("./api");
const { DeviceLogin, LoginCancelled, LoginError } = require("./auth");
const { ActivityLog, CommandError, STATUS_LABELS, validate, monotonic } = require("./commands");
const { leaseInstanceId } = require("./instance");
const { Settings, loadEnv, envFlag, appDir, rootDir, readJson, writeJson } = require("./settings");
const { BridgeWorker, Status } = require("./worker");
const util = require("./util");
const dit = require("./dit");
const transcribe = require("./transcribe");
const { guardLoops } = require("./loopguard");
const silence = require("./silence");
const sync = require("./sync");
const bars = require("./bars");
const camera = require("./camera");
const picture = require("./picture");
const png = require("./png");
const refmatch = require("./refmatch");
const work = require("./work");
const { AgentChat } = require("./chat");
const { connectionLine } = require("./signs");
const { UpdateCheck } = require("./update");
const filmlooks = require("./filmlooks");

// The seconds a clip's picture takes to read at most (a temporary sequence,
// its frames and their files): a clip is measured only with this much left.
const CAMERA_MEASURE_SECONDS = 25;
const CAMERAS_NOTE =
  "Each clip's camera_sure says whether NOLGIA knows its camera: from Premiere Pro's color space for it, the " +
  "camera's own metadata, or a picture that measures clearly. Ask the person only about clips where it is false " +
  "(camera_ask has the question and camera_choices the answers). camera_converted means Premiere Pro already " +
  "converts the clip from its log. camera_override is the entry of Premiere Pro's Override Media Color Space list " +
  "for a clip's log that Premiere does not convert yet (set it from item.getOverrideColorSpaceList, then read " +
  "getColorSpace back); null means Premiere's list has no entry for that log.";

// The reference match (grade_ref): no measurement starts with less than
// MATCH_RESERVE_SECONDS left, so the clip can be left at its best values and
// its tracks turned back on; a frame's file may take MATCH_FRAME_SECONDS to
// land. A clip is probed on its own while the clips left have about
// MATCH_PROBE_READS reads each; past that, it starts from the last probe.
const MATCH_RESERVE_SECONDS = 25;
const MATCH_FRAME_SECONDS = 20;
const MATCH_PROBE_READS = 16;
const MATCH_NOTE =
  "Numbers are Rec. 709 display code, 0 to 1, read on a 160 by 90 grid of each frame without its bars, as NOLGIA for " +
  "DaVinci Resolve reads them: black, mid and white are the 2nd, 50th and 98th percentile, and chroma is u = b - y and " +
  "v = r - y in shadows, mids and highlights, the bands split at the pictures' own luma. gap is how far a clip is from " +
  "the pictures: tone, the largest difference in luma's black, mid or white; chroma, the largest difference in a band's " +
  "chroma mean. closer says whether the match brought the clip nearer to them. Basic Correction moves tone and balance " +
  "only, so what remains is what it cannot reach: a color in one band only, skin. Take a still of each hero before " +
  "and after with nolgia_app_preview and show it.";

// Camera log variants of NOLGIA's color presets: "<slug>-<suffix>" is the same
// look for footage in that log encoding (nolgia-api render/colorgrade).
const LOG_SUFFIXES = [
  { suffix: "slog3", name: "S-Log3" },
  { suffix: "logc3", name: "LogC3" },
  { suffix: "vlog", name: "V-Log" },
  { suffix: "bmdfilm5", name: "Blackmagic Film Gen 5" },
];

// A LUT's file name as the Lumetri menus show it: letters, digits and a few
// marks kept, anything else a space.
function lutFileName(text, fallback) {
  const clean = String(text || "").replace(/[^A-Za-z0-9 ._()&+'-]+/g, " ").replace(/\s+/g, " ").trim().replace(/^[ .]+|[ .]+$/g, "");
  return clean.slice(0, 100) || fallback;
}

// Adobe's own installer (part of Creative Cloud), which installs the bundled
// NOLGIA Transcripts package when the person clicks Install transcripts.
const UPIA = {
  win32:
    "C:\\Program Files\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\" +
    "UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
  darwin:
    "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/" +
    "UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent",
};
const TRANSCRIPTS_PACKAGE = path.join(__dirname, "..", "transcripts", "nolgia-premiere-transcripts.ccx");

// How long before the panel stops waiting the code's own loops stop.
const LOOP_MARGIN_SECONDS = 3;
// How long a picture or a render waits for a window of the app to close, when
// its command sets no time, and how often NOLGIA looks.
const WINDOW_WAIT_SECONDS = 120;
const WINDOW_LOOK_MS = 500;

// The MCP preview tool shows a still inline only up to 3,750,000 bytes.
const PREVIEW_MAX_BYTES = 3600000;
const PREVIEW_JPEG_QUALITIES = [0.9, 0.8, 0.65, 0.5];
const PREVIEW_DEFAULT_WIDTH = 1280;
const SNAPSHOT_EVERY = 3; // seconds between checks of the open document
const UPLOAD_TAGS = { after_effects: ["after-effects"], premiere: ["premiere"], illustrator: ["illustrator"] };
const PROJECT_NOTE =
  "Project files (aep, prproj, ai) stay on this computer; NOLGIA stores previews, renders and images.";
const LOCAL_ONLY_NOTE =
  "NOLGIA's library does not take %s files yet, so this one stays on this computer.";

class Controller {
  constructor(host, { environ = process.env, clock = () => Date.now() / 1000 } = {}) {
    this.host = host;
    this.app = appInfo(host.hostId);
    this.clock = clock;
    this.dir = appDir(host.userData, this.app.app);
    fs.mkdirSync(this.dir, { recursive: true });
    this.settings = new Settings(this.dir);
    this.env = loadEnv(host.userData, environ);
    this.envToken = this.env.NOLGIA_TOKEN || null;
    this.envEmail = "";
    this.activity = new ActivityLog(60, clock);
    this.approvals = [];
    this.worker = null;
    this.lease = null;
    this.login = null; // {login, prompt}
    this.message = "";
    this.snapshot = { document: { name: "" }, allow_agent: this.settings.get("allow_agent"), app_version: "" };
    this.wantConnect = false;
    this.hostBusy = 0;
    this.version = 0;
    this.broadcastTimer = null;
    this.snapshotTimer = null;
    this.closedReason = null;
    // Imports while nothing is saved yet stay where the person can find them.
    this.fallbackDir = path.join(host.documents || path.join(os.homedir(), "Documents"), "NOLGIA imports");
    this.hostReady = null;
    this.chatAccepted = 0; // the panel's last send NOLGIA took (it clears the box)
    this.chat = new AgentChat(this.chatOwner(), { clock });
    this.updates = new UpdateCheck(this.updateOwner(), { clock });
    // Keeping NOLGIA's work safe (After Effects, core/work.js): where it is
    // recorded, when NOLGIA last changed each project in this window (a new
    // stretch of work makes a new backup), and the last thing to tell the
    // person about it.
    this.work = new work.WorkRecord(path.join(this.dir, "work.json"), clock);
    this.lastChange = new Map();
    this.workNotice = null;
    this.workCache = null;
    // A host call NOLGIA stopped waiting for: the app is still busy with it,
    // and anything sent now would only queue behind it.
    this.lateCall = null;
    this.pendingSave = null;
  }

  // What the chat needs from the plugin. The instance id is the one the
  // bridge session runs under, so a chat pinned to it reaches this window.
  chatOwner() {
    const ctl = this;
    const file = path.join(this.dir, "chat.json");
    return {
      get app() {
        return ctl.app;
      },
      get instanceId() {
        return ctl.worker && ctl.lease ? ctl.lease.instanceId : null;
      },
      get apiUrl() {
        return normalizeBaseUrl(ctl.apiUrl());
      },
      api() {
        return new ApiClient({ baseUrl: ctl.apiUrl(), token: ctl.token(), userAgent: ctl.userAgent() });
      },
      accountEmail: () => this.accountEmail(),
      // The chat each copy of the app is on, by instance id, next to the settings.
      recall: (instanceId) => readJson(file)[instanceId] || null,
      remember: (instanceId, value) => {
        const all = readJson(file);
        if (value) all[instanceId] = value;
        else delete all[instanceId];
        writeJson(file, all);
      },
      forgetAll: () => {
        try {
          fs.unlinkSync(file);
        } catch (e) {
          // nothing remembered
        }
      },
      // The app's commands, for the progress bar and Details (core/chat.js
      // _activity): without them the bar saw only the Agent's own steps, and
      // Details only the chat turns, with no commands under them.
      get activity() {
        return ctl.activity;
      },
      bump: () => this.bump(),
      log: (text) => this.log(text),
      authFailed: (text) => this.authFailed(text),
    };
  }

  // What the update check needs: the catalog (read without the sign in, so
  // it works signed out too), the Not now setting and the browser.
  updateOwner() {
    const ctl = this;
    return {
      get app() {
        return ctl.app.app;
      },
      running: PLUGIN_VERSION,
      catalog: () => new ApiClient({ baseUrl: ctl.apiUrl(), userAgent: ctl.userAgent() }).listDesktopApps(),
      dismissed: () => this.settings.get("update_dismissed"),
      dismiss: (version) => this.settings.set({ update_dismissed: String(version) }),
      openURL: (url) => this.host.openURL(url),
      bump: () => this.bump(),
      log: (text) => this.log(text),
    };
  }

  userAgent() {
    return "nolgia-adobe/" + PLUGIN_VERSION + " (" + this.app.name + " " + (this.snapshot.app_version || "") + "; " + os.platform() + ")";
  }

  log(text) {
    try {
      this.host.log("NOLGIA: " + text);
    } catch (e) {
      // ignore
    }
  }

  // What went wrong, with the status number or the system's own error that
  // the sentence a person reads leaves out.
  logCause(what, err) {
    const cause = (err && err.cause) || err;
    this.log(what + ": " + ((cause && cause.message) || cause));
  }

  apiUrl() {
    return this.env.NOLGIA_API_URL || null;
  }

  // ---------------------------------------------------------------- settings

  token() {
    return this.envToken || this.settings.get("token") || null;
  }

  get signedIn() {
    return Boolean(this.token());
  }

  get connected() {
    return this.worker !== null && !this.worker.stopping;
  }

  applyEnv() {
    for (const [env, key] of [
      ["NOLGIA_ASK_BEFORE_RUN", "ask_before_run"],
      ["NOLGIA_ALLOW_AGENT", "allow_agent"],
      ["NOLGIA_SAVE_AFTER_CHANGE", "save_after_change"],
    ]) {
      const flag = envFlag(this.env, env);
      if (flag !== null) this.settings.set({ [key]: flag });
    }
  }

  bump() {
    this.version += 1;
    if (this.broadcastTimer) return;
    this.broadcastTimer = util.timers.setTimeout(() => {
      this.broadcastTimer = null;
      try {
        this.host.broadcast(this.state());
      } catch (e) {
        // the panel is closed
      }
    }, 50);
  }

  accountEmail() {
    return this.envToken ? this.envEmail : this.settings.get("account_email");
  }

  // Everything the panel shows.
  state() {
    const login = this.login && this.login.prompt
      ? { user_code: this.login.prompt.userCode, url: this.login.prompt.openUrl }
      : this.login
        ? { user_code: "", url: "" }
        : null;
    return {
      app: this.app.app,
      app_name: this.app.name,
      plugin_version: PLUGIN_VERSION,
      update: this.updates.view(),
      status: this.statusLine(),
      // The connection line at the top of the panel (core/signs.js).
      connection: connectionLine({
        login: this.login ? { user_code: this.login.prompt ? this.login.prompt.userCode : "" } : null,
        signedIn: this.signedIn,
        worker: this.worker ? { state: this.worker.state, stopping: Boolean(this.worker.stopping), statusText: this.worker.statusText } : null,
        message: this.message || "",
        appName: this.app.name,
      }),
      state: this.worker ? this.worker.state : this.signedIn ? "off" : "signed_out",
      signed_in: this.signedIn,
      email: this.accountEmail() || "",
      env_token: Boolean(this.envToken),
      login,
      connected: this.settings.get("connected"),
      allow_agent: this.settings.get("allow_agent"),
      ask_before_run: this.settings.get("ask_before_run"),
      save_after_change: this.settings.get("save_after_change"),
      work: this.workState(),
      approvals: this.approvals.map((p) => ({
        id: p.id,
        title: p.title,
        lines: p.lines,
        approve_label: p.approveLabel,
        plain: p.plain,
        note: p.note,
      })),
      activity: this.activity.list().map((item) =>
        Object.assign(item, { label: STATUS_LABELS[item.status] || item.status })
      ),
      document: this.snapshot.document,
      transcripts: this.app.app === "premiere" ? this.transcriptsState() : null,
      chat: this.signedIn ? this.chat.view() : null,
      // Details: the requests here, newest first, each with its commands.
      requests: this.chat.requests().map((r) =>
        Object.assign({}, r, { steps: r.steps.map((item) => Object.assign({}, item, { label: STATUS_LABELS[item.status] || item.status })) })
      ),
      chat_blocker: this.chatBlocker(),
      chat_accepted: this.chatAccepted,
    };
  }

  statusLine() {
    if (this.login) {
      if (this.login.prompt) return "Enter code " + this.login.prompt.userCode + " in your browser to sign in.";
      return "Starting sign in...";
    }
    if (this.approvals.length) return "Waiting for you to approve a request.";
    if (this.worker) {
      const busy = this.worker.busyWith;
      if (busy && this.worker.state === Status.CONNECTED) {
        const item = this.activity.list().find((i) => i.id === busy);
        if (item) return "Working on " + item.kind + "...";
      }
      if (this.worker.stopping) return "Switching off...";
      return this.worker.statusText;
    }
    if (this.message) return this.message;
    if (!this.signedIn) return "Not signed in.";
    return "Switched off. Turn on Connected to let NOLGIA work in this " + this.app.name + ".";
  }

  // ------------------------------------------------------------------ start

  // After the app starts: reconnect when the person left it on.
  start() {
    this.applyEnv();
    if (envFlag(this.env, "NOLGIA_UPDATE_CHECK") !== false) this.updates.start();
    const wanted = envFlag(this.env, "NOLGIA_BRIDGE_AUTOCONNECT") || this.settings.get("connected");
    if (wanted && this.signedIn) this.connect();
    else if (this.settings.get("connected")) this.settings.set({ connected: false });
    this.bump();
  }

  // ------------------------------------------------------- connect/disconnect

  connect() {
    this.message = "";
    if (this.worker) {
      if (this.worker.stopping) this.wantConnect = true; // start again once the old one is done
      return true;
    }
    const token = this.token();
    if (!token) {
      this.message = "Sign in to NOLGIA first.";
      this.settings.set({ connected: false });
      this.bump();
      return false;
    }
    const expires = this.settings.get("token_expires_at");
    if (!this.envToken && expires > 0 && expires < this.clock()) {
      this.settings.set({ token: "", connected: false });
      this.message = SIGN_IN_EXPIRED;
      this.bump();
      return false;
    }
    this.lease = leaseInstanceId(this.dir, this.env.NOLGIA_INSTANCE_ID || null);
    const api = new ApiClient({ baseUrl: this.apiUrl(), token, userAgent: this.userAgent() });
    this.api = api;
    this.closedReason = null;
    this.updateSnapshotSoon();
    this.worker = new BridgeWorker({
      api,
      execute: (command, killed) => this.execute(command, api, killed),
      activity: this.activity,
      instanceId: this.lease.instanceId,
      snapshot: () => this.snapshot,
      app: this.app,
      onStatus: () => this.bump(),
      onActivity: () => this.bump(),
      onAuthFailed: (text) => this.authFailed(text),
      log: (text) => this.log(text),
    }).start();
    const worker = this.worker;
    // NOLGIA for Photoshop reads the computer's name from here (util.rememberComputerName).
    util.rememberComputerName(worker.machineName, "nolgia-adobe " + PLUGIN_VERSION, path.join(this.host.userData, "NOLGIA"));
    worker.finished.wait().then(() => this.workerDone(worker));
    this.settings.set({ connected: true });
    this.startHelper();
    if (!this.accountEmail()) this.fetchEmail(api);
    this.log("Connecting to " + api.baseUrl + " as instance " + this.lease.instanceId + ".");
    this.startSnapshots();
    this.chat.start();
    this.bump();
    return true;
  }

  // GET /me for "Signed in as". Failures are ignored: a refused token shows
  // up through the worker anyway.
  fetchEmail(api) {
    const token = api.token;
    api
      .getMe()
      .then((me) => {
        const email = (me && me.email) || "";
        if (!email || token !== this.token()) return;
        if (this.envToken) this.envEmail = email;
        else this.settings.set({ account_email: email });
        this.log("Signed in as " + email + ".");
        this.bump();
      })
      .catch(() => {});
  }

  disconnect(reason = null) {
    reason = reason || "NOLGIA was switched off in " + this.app.name + " before this ran.";
    this.wantConnect = false;
    this.settings.set({ connected: false });
    if (this.worker && !this.worker.stopping) {
      this.closedReason = reason;
      for (const pending of this.approvals.slice()) pending.settle("closed", reason);
      this.worker.stop();
      this.log("Switching off.");
    }
    this.bump();
  }

  workerDone(worker) {
    if (this.worker !== worker) return;
    if (!this.wantConnect) this.stopHelper();
    if (this.lease) {
      this.lease.release();
      this.lease = null;
    }
    this.worker = null;
    this.stopSnapshots();
    this.bump();
    if (this.wantConnect) {
      this.wantConnect = false;
      this.connect();
    }
  }

  authFailed(text) {
    if (this.envToken) this.envToken = null;
    else this.settings.set({ token: "", account_email: "" });
    this.chat.reset({ forget: false });
    this.disconnect();
    this.message = text;
    this.bump();
  }

  // ----------------------------------------------------------------- sign in

  signIn() {
    if (this.login) return;
    this.message = "";
    const login = new DeviceLogin(new ApiClient({ baseUrl: this.apiUrl() }), { clock: this.clock, client: this.app.app });
    const state = { login, prompt: null };
    this.login = state;
    this.bump();
    (async () => {
      try {
        const prompt = await login.start();
        state.prompt = prompt;
        this.bump();
        try {
          this.host.openURL(prompt.openUrl);
        } catch (e) {
          // the person can click Open page again
        }
        const token = await login.waitForToken(prompt);
        if (!token.email) {
          try {
            const me = await new ApiClient({ baseUrl: this.apiUrl(), token: token.accessToken }).getMe();
            token.email = me.email || null;
          } catch (e) {
            // shown as signed in without an address
          }
        }
        this.signedInWith(state, token);
      } catch (err) {
        if (err instanceof LoginCancelled) {
          this.loginOver(state, "");
          return;
        }
        this.logCause("The sign in did not work", err);
        this.loginOver(state, err instanceof LoginError ? err.message : "Sign in failed. Try again.");
      }
    })();
  }

  cancelSignIn() {
    if (this.login) {
      this.login.login.cancel();
      this.login = null;
      this.bump();
    }
  }

  loginOver(state, message) {
    if (this.login === state) this.login = null;
    this.message = message;
    this.bump();
  }

  signedInWith(state, token) {
    if (this.login !== state) return; // cancelled meanwhile
    this.login = null;
    this.envToken = null;
    this.envEmail = "";
    this.settings.set({
      token: token.accessToken,
      account_email: token.email || "",
      token_expires_at: Number(token.expiresAt || 0),
    });
    this.log("Signed in" + (token.email ? " as " + token.email : "") + ".");
    this.chat.reset({ forget: false });
    this.connect();
  }

  signOut() {
    this.cancelSignIn();
    this.disconnect("You signed out of NOLGIA in " + this.app.name + " before this ran.");
    this.chat.reset({ forget: false });
    this.chat.owner.forgetAll(); // signing out forgets the chats on this computer
    this.envToken = null;
    this.settings.set({ token: "", account_email: "", token_expires_at: 0 });
    this.message = "Signed out.";
    this.bump();
  }

  // Actions from the panel.
  action(msg) {
    const kind = msg && msg.action;
    if (kind === "sign_in") this.signIn();
    else if (kind === "cancel_sign_in") this.cancelSignIn();
    else if (kind === "open_sign_in_page") {
      if (this.login && this.login.prompt) this.host.openURL(this.login.prompt.openUrl);
    } else if (kind === "sign_out") this.signOut();
    else if (kind === "set") this.setSwitch(msg.name, Boolean(msg.value));
    else if (kind === "pause") this.setSwitch("connected", !this.settings.get("connected"));
    else if (kind === "approve" || kind === "deny") {
      // Only the panel's armed buttons send these, for the request they were drawn for.
      const pending = this.approvals.find((p) => p.id === msg.id);
      const label = msg.label || (kind === "approve" ? (pending && pending.approveLabel) || "Approve" : "Deny");
      this.log("The person clicked " + label + " for request " + msg.id + (pending ? "." : ", which was no longer waiting."));
      if (pending) pending.settle(kind === "approve" ? "approved" : "denied");
    } else if (kind === "ignored_click") {
      this.log("Ignored a click on " + (msg.label || "a request's button") + " for request " + msg.id + ": " + (msg.why || "not a deliberate click") + ".");
    } else if (kind === "install_transcripts") {
      this.installTranscripts();
    } else if (kind === "clear_activity") {
      this.activity.clear();
    } else if (kind === "chat_send") {
      this.chatSend(msg.text, msg.seq);
    } else if (kind === "chat_stop") {
      this.chat.stop();
    } else if (kind === "chat_new") {
      this.chat.newChat();
    } else if (kind === "chat_fix") {
      this.fixChatBlocker();
    } else if (kind === "chat_wake") {
      this.chat.wake();
    } else if (kind === "update_open") {
      this.updates.open();
    } else if (kind === "update_dismiss") {
      this.updates.dismiss();
    }
    this.bump();
  }

  // ------------------------------------------------------------------- chat

  // A message from the panel's box. `seq` is the panel's own count: once
  // NOLGIA takes the message, state().chat_accepted says so and the panel
  // clears the box (a message NOLGIA did not take stays in it).
  chatSend(text, seq) {
    if (this.chatBlocker() || this.chat.busy) return;
    this.chat.send(String(text || "")).then((sent) => {
      if (sent && Number.isFinite(Number(seq))) {
        this.chatAccepted = Number(seq);
        this.bump();
      }
    });
  }

  // Why the chat cannot send right now, with the one click that fixes it,
  // or null. NOLGIA Agent reaches this app only while it is connected and
  // Allow NOLGIA Agent is on.
  chatBlocker() {
    if (!this.signedIn || this.login) return null;
    if (!this.connected) {
      // The same words as the connection line and its Resume button (the
      // Connected switch is folded under Settings).
      return { kind: "connect", text: "NOLGIA is paused. Resume so NOLGIA Agent can work in this " + this.app.name + ".", label: "Resume" };
    }
    if (!this.settings.get("allow_agent")) {
      return { kind: "allow_agent", text: "NOLGIA Agent can work here only while Allow NOLGIA Agent is on.", label: "Allow NOLGIA Agent" };
    }
    return null;
  }

  fixChatBlocker() {
    const blocker = this.chatBlocker();
    if (!blocker) return;
    if (blocker.kind === "connect") this.connect();
    else if (blocker.kind === "allow_agent") this.setSwitch("allow_agent", true);
  }

  setSwitch(name, value) {
    if (name === "connected") {
      if (value) this.connect();
      else this.disconnect();
    } else if (name === "allow_agent" || name === "ask_before_run" || name === "save_after_change") {
      this.settings.set({ [name]: value });
      if (name === "allow_agent") {
        this.snapshot.allow_agent = value;
        if (this.worker) this.worker.requestHeartbeat();
      }
    }
  }

  // --------------------------------------------------------------- snapshots

  startSnapshots() {
    this.stopSnapshots();
    const tick = async () => {
      this.snapshotTimer = null;
      if (!this.worker) return;
      await this.updateSnapshot();
      if (this.worker) this.snapshotTimer = util.timers.setTimeout(tick, SNAPSHOT_EVERY * 1000);
    };
    this.snapshotTimer = util.timers.setTimeout(tick, SNAPSHOT_EVERY * 1000);
  }

  stopSnapshots() {
    if (this.snapshotTimer) util.timers.clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
  }

  updateSnapshotSoon() {
    this.updateSnapshot().catch(() => {});
  }

  // Ask the app what is open. Skipped while a command is running in it: the
  // app does one thing at a time, and the command refreshes it afterwards.
  async updateSnapshot(force = false) {
    if (this.hostBusy && !force) return;
    let out;
    try {
      out = await this.callHost("snapshot", {});
    } catch (e) {
      return;
    }
    if (!out.ok || !out.result) return;
    const snap = {
      document: out.result.document || { name: "" },
      dirty: out.result.dirty,
      app_version: util.appVersionLabel(out.result.app_version) || this.snapshot.app_version,
      allow_agent: this.settings.get("allow_agent"),
    };
    const before = JSON.stringify([this.snapshot.document, this.snapshot.allow_agent]);
    this.snapshot = snap;
    if (before !== JSON.stringify([snap.document, snap.allow_agent])) {
      if (this.worker) this.worker.requestHeartbeat();
      this.bump();
    }
  }

  // Run __nolgia.call in the app, one at a time.
  // `seconds` is the time its command has. While Premiere Pro shows a window
  // of its own, a call that needs a picture does not start there (host/ppro.jsx
  // `blocked`) and is asked again until the window is gone.
  async callHost(kind, args, seconds = WINDOW_WAIT_SECONDS) {
    this.hostBusy += 1;
    const began = monotonic();
    try {
      let out = await this.host.call(kind, args);
      while (out && out.window_open) {
        const waited = monotonic() - began;
        if (this.closedReason || waited > seconds - LOOP_MARGIN_SECONDS) {
          return {
            ok: false,
            error: this.app.name + " has a window of its own open, so NOLGIA did not ask it for a picture or a render: both would wait for each other, and " +
              this.app.name + " would freeze. If it says Initializing GPU, wait until it is done. Otherwise close it. Then try again.",
          };
        }
        await util.sleep(WINDOW_LOOK_MS);
        // Code that waited has that much less time for its loops.
        const again = args && args.seconds ? Object.assign({}, args, { seconds: Math.max(1, args.seconds - waited) }) : args;
        out = await this.host.call(kind, again);
      }
      return out;
    } finally {
      this.hostBusy -= 1;
    }
  }

  // ----------------------------------------------------------------- commands

  // The worker's `execute`: resolves {ok, result, error} or throws.
  async execute(command, api, killed) {
    if (this.closedReason) throw new CommandError(this.closedReason);
    command.args = validate(this.app, command.kind, command.args);
    this.refuseDuringCopyJobs(command);
    this.activity.update(command.id, "running");
    this.bump();
    try {
      const runner = this["do_" + command.kind];
      // A change to the project: backed up before, saved in place after
      // (After Effects with Save after NOLGIA's changes on).
      const keep = this.keepsWork() && changesProject(command) ? await this.beforeChange(command) : null;
      let result = null;
      let failure = null;
      try {
        result = await runner.call(this, command, api, killed);
      } catch (err) {
        failure = err;
      }
      const kept = keep ? await this.afterChange(command, keep, failure) : null;
      if (failure) {
        if (kept && failure instanceof CommandError) failure.result = Object.assign({}, failure.result || {}, kept);
        throw failure;
      }
      return { ok: true, result: kept ? Object.assign({}, result, kept) : result };
    } finally {
      this.updateSnapshot(true).catch(() => {});
      this.bump();
    }
  }

  // While pauses are cut or cameras synced, NOLGIA's copy is the open sequence
  // between its steps. A command that reads or changes the open timeline would
  // land on that copy, or find its own sequence gone halfway, so it waits for
  // the job.
  refuseDuringCopyJobs(command) {
    if (command.kind === "info") return;
    if (command.args && (command.args.action === "status" || command.args.action === "cancel")) return;
    for (const [kind, jobs, doing] of [["pauses", this.pauseJobs, "working on the pauses"], ["sync", this.syncJobs, "syncing the cameras"]]) {
      for (const job of jobs ? jobs.jobs.values() : []) {
        if (job.finished) continue;
        throw new CommandError(
          "NOLGIA is " + doing + " in Premiere Pro right now and has its own copy open, so this did not start. " +
            "Follow job " + job.id + " with " + kind + " action status, or stop it with action cancel, then send this again."
        );
      }
    }
  }

  // ---- keeping NOLGIA's work (After Effects)

  keepsWork() {
    return this.app.app === "after_effects" && Boolean(this.settings.get("save_after_change"));
  }

  documentsDir() {
    return this.host.documents || path.join(os.homedir(), "Documents");
  }

  projectsDir() {
    return this.env.NOLGIA_PROJECTS_DIR || path.join(this.documentsDir(), work.PROJECTS_FOLDER);
  }

  // A new stretch of work on this project: NOLGIA has not changed it in this
  // window yet, or not for QUIET_GAP seconds.
  needsBackup(file) {
    const last = this.lastChange.get(work.pathKey(file));
    return last === undefined || this.clock() - last > work.QUIET_GAP;
  }

  tellWork(text, problem = false) {
    this.workNotice = { text, problem, at: this.clock() };
    this.workCache = null;
    this.log(text);
    this.bump();
  }

  // Before a change: a project that was never saved is saved into NOLGIA
  // projects; otherwise, at the start of a stretch of work, a byte copy of
  // the project file goes into NOLGIA backups (and when it has unsaved
  // changes, it is saved and copied again, so a backup holds exactly the
  // project before NOLGIA's change). Never throws: what it could not do is
  // in `notes`, and `noSave` stops NOLGIA from saving over a file it could
  // not back up.
  async beforeChange(command) {
    const keep = { file: null, backups: [], notes: [], noSave: false, untitled: null };
    let info;
    try {
      info = await this.hostOrFail("project_file", {}, command);
    } catch (err) {
      keep.noSave = true;
      keep.notes.push("NOLGIA could not ask " + this.app.name + " which project is open (" + errorText(err) + "), so it does not save after this change.");
      return keep;
    }
    const now = this.clock();
    if (!info.path) {
      let target = null;
      try {
        target = work.untitledTarget(this.projectsDir(), now, "." + this.app.projectExt);
        const saved = await this.hostOrFail("save", { path: target }, command);
        keep.file = saved.path || target;
        keep.untitled = keep.file;
        this.lastChange.set(work.pathKey(keep.file), now);
        this.work.noteSave(keep.file, "untitled");
        this.tellWork(
          "This project had never been saved, so NOLGIA saved it as " + keep.file + " before changing it, and saves it " +
            "there after each change. Use File > Save As to give it another name or place."
        );
        keep.notes.push("The project had never been saved: NOLGIA saved it as " + keep.file + " (tell the person where it is).");
      } catch (err) {
        keep.noSave = true;
        const where = target ? path.dirname(target) : this.projectsDir();
        keep.notes.push(
          "This project has never been saved, and NOLGIA could not save it into " + where + " (" + errorText(err) +
            "), so it is not saved after this change: the person should save it with File > Save As."
        );
        this.tellWork(keep.notes[keep.notes.length - 1], true);
      }
      return keep;
    }
    keep.file = info.path;
    if (!fs.existsSync(info.path)) {
      // Its file is gone from the disk (moved or deleted): saving puts it
      // back and writes over nothing.
      this.lastChange.set(work.pathKey(info.path), now);
    } else if (this.needsBackup(info.path)) {
      try {
        keep.backups.push(work.backupProject(info.path, this.documentsDir(), now));
      } catch (err) {
        keep.noSave = true;
        keep.notes.push(
          "NOLGIA could not back up " + path.basename(info.path) + " (" + errorText(err) + "), so it does not save over it " +
            "after this change: the person can save with File > Save when they want to keep it."
        );
        this.tellWork(keep.notes[keep.notes.length - 1], true);
        return keep;
      }
      if (info.dirty === true) {
        // The person's own unsaved changes: saved, then copied too, so the
        // backup is the project exactly as it was before NOLGIA's change.
        try {
          await this.hostOrFail("save", {}, command);
          await waitForFile(info.path, 10);
          keep.backups.push(work.backupProject(info.path, this.documentsDir(), now, "with unsaved changes"));
        } catch (err) {
          keep.notes.push("The backup has the project as last saved; its unsaved changes could not be added (" + errorText(err) + ").");
        }
      }
      for (const b of keep.backups) this.work.noteBackup(info.path, b);
      this.lastChange.set(work.pathKey(info.path), now);
      this.tellWork("Backed up " + path.basename(info.path) + " before NOLGIA's change: " + keep.backups[keep.backups.length - 1] + ".");
    } else if (info.dirty === true) {
      // Changes since NOLGIA's last save (the person's own): saved before
      // NOLGIA changes more, so a crash during the change cannot lose them.
      try {
        await this.hostOrFail("save", {}, command);
      } catch (err) {
        keep.notes.push("The project's unsaved changes could not be saved before this change (" + errorText(err) + ").");
      }
    }
    return keep;
  }

  // After a change (done or failed): the project saved in place, never Save
  // As. Resolves what the result carries: saved {path, at}, backups, notes.
  async afterChange(command, keep, failure) {
    const out = {};
    if (keep.backups.length) out.backups = keep.backups.slice();
    const step = { kind: command.kind, ok: !failure };
    if (command.kind === "run") step.code = command.args.code;
    if (command.args.asset_id) step.asset_id = command.args.asset_id;
    if (failure) step.error = errorText(failure);
    const done = () => {
      if (keep.notes.length) out.notes = keep.notes.slice();
      if (keep.file) this.work.noteStep(keep.file, step);
      this.workCache = null;
      this.bump();
      return out;
    };
    if (keep.noSave || !keep.file) {
      step.saved = false;
      return done();
    }
    if (this.lateCall) {
      // The code is still running in the app: saving now would only queue
      // behind it. The project is saved once it ends.
      step.saved = false;
      keep.notes.push("The code is still running in " + this.app.name + "; NOLGIA saves the project as soon as it ends.");
      this.saveWhenFree(keep.file);
      return done();
    }
    let info;
    try {
      info = await this.hostOrFail("project_file", {}, command);
    } catch (err) {
      step.saved = false;
      keep.notes.push("NOLGIA could not save after this change (" + errorText(err) + ").");
      if (this.lateCall) this.saveWhenFree(keep.file);
      return done();
    }
    if (!info.path) {
      step.saved = false;
      keep.notes.push("The project has no file now (the change closed it or started a new one), so NOLGIA did not save it.");
      return done();
    }
    if (work.pathKey(info.path) !== work.pathKey(keep.file)) {
      // The change moved the project onto another file (Save As or an
      // open in the code): that file is backed up before NOLGIA saves over it.
      const moved = await this.beforeChange(command);
      if (moved.backups.length) out.backups = (out.backups || []).concat(moved.backups);
      keep.notes.push(...moved.notes);
      keep.file = info.path;
      if (moved.noSave) {
        step.saved = false;
        return done();
      }
    }
    if (info.dirty === false) {
      out.saved = { path: info.path, at: isoTime(this.clock()), unchanged: true };
    } else {
      try {
        const saved = await this.hostOrFail("save", {}, command);
        out.saved = { path: saved.path || info.path, at: isoTime(this.clock()) };
        this.work.noteSave(info.path, "after " + command.kind);
      } catch (err) {
        step.saved = false;
        keep.notes.push("NOLGIA could not save " + path.basename(info.path) + " after this change (" + errorText(err) + ").");
        this.tellWork(keep.notes[keep.notes.length - 1], true);
        if (this.lateCall) this.saveWhenFree(info.path);
      }
    }
    this.lastChange.set(work.pathKey(info.path), this.clock());
    return done();
  }

  // Save `file` in place once the app is free of the host call NOLGIA
  // stopped waiting for.
  saveWhenFree(file) {
    const late = this.lateCall;
    if (!late || this.pendingSave) return;
    this.pendingSave = late
      .then(async () => {
        const info = await this.callHostTimed("project_file", {}, 60);
        const r = info && info.ok ? info.result || {} : {};
        if (!r.path || work.pathKey(r.path) !== work.pathKey(file) || r.dirty === false) return;
        const out = await this.callHostTimed("save", {}, 300);
        if (out && out.ok) {
          this.work.noteSave(file, "after the code ended");
          this.tellWork("Saved " + path.basename(file) + " once NOLGIA's code ended.");
        } else {
          this.tellWork("NOLGIA could not save " + path.basename(file) + " after its code ended (" + ((out && out.error) || "no answer") + ").", true);
        }
      })
      .catch(() => {})
      .then(() => {
        this.pendingSave = null;
      });
  }

  // What the panel shows about NOLGIA's work in After Effects.
  workState() {
    if (this.app.app !== "after_effects") return null;
    const open = (this.snapshot.document && this.snapshot.document.path) || "";
    if (!this.workCache || this.workCache.open !== open) {
      let last = null;
      try {
        last = this.work.summary(open);
      } catch (e) {
        last = null;
      }
      this.workCache = { open, last };
    }
    const last = this.workCache.last;
    return {
      save_after_change: Boolean(this.settings.get("save_after_change")),
      notice: this.workNotice,
      last: last
        ? {
            project: last.project,
            name: path.basename(last.project),
            exists: last.exists,
            open_now: Boolean(last.open_now),
            saved_at: last.saved_at,
            backup: last.backups.length ? last.backups[0].path : null,
            backup_at: last.backups.length ? last.backups[0].at : null,
            unsaved_steps: last.unsaved_steps || 0,
          }
        : null,
    };
  }

  // The same for the agent, in nolgia_app_info.
  workForAgent(open) {
    let last = null;
    try {
      last = this.work.summary(open || "");
    } catch (e) {
      last = null;
    }
    const out = { save_after_change: this.keepsWork() };
    if (!last) return Object.assign(out, { last: null });
    out.last = {
      project: last.project,
      exists: last.exists,
      open_now: Boolean(last.open_now),
      saved_at: last.saved_at ? isoTime(last.saved_at) : null,
      backups: last.backups.map((b) => ({ path: b.path, at: isoTime(b.at) })),
      steps: last.steps,
    };
    if (last.unsaved_steps) out.last.unsaved_steps = last.unsaved_steps;
    if (!last.open_now && last.exists) {
      out.last.note =
        "NOLGIA's last work is in " + last.project + ", not in the project open now. After a crash, After Effects may have " +
        "opened its own crash copy (a name ending in _1): ask the person before opening the other file with nolgia_app_open.";
    }
    return out;
  }

  // App side of a command. Throws CommandError with the app's message.
  async hostOrFail(kind, args, command, { waitFor = null } = {}) {
    const deadline = command ? command.deadline : null;
    await this.waitForLateCall(command);
    const call = this.callHost(kind, args, deadline === null ? undefined : deadline - monotonic());
    let out;
    if (deadline !== null) {
      let timer = null;
      const late = new Promise((resolve) => {
        timer = util.timers.setTimeout(
          () => resolve({ late: true }),
          Math.max(1, deadline - monotonic()) * 1000
        );
      });
      out = await Promise.race([call, late]);
      util.timers.clearTimeout(timer);
      if (out && out.late) {
        this.markLate(call);
        throw new CommandError(
          this.app.name + " is still busy with this after " + Math.round(command.timeout) +
            " s, so NOLGIA stopped waiting. It may still finish in " + this.app.name +
            "; the next command runs when it does." + (waitFor ? " " + waitFor : "")
        );
      }
    } else {
      out = await call;
    }
    if (!out.ok) throw new CommandError(out.error || this.app.name + " could not do this.", out.result || null);
    return out.result || {};
  }

  // A host call outlived its command: remember it until it ends, so the
  // next commands wait for it instead of queueing behind it in the app.
  markLate(call) {
    const tracked = Promise.resolve(call)
      .catch(() => {})
      .then(() => {
        if (this.lateCall === tracked) this.lateCall = null;
      });
    this.lateCall = tracked;
  }

  // Wait (within the command's own time) for a host call NOLGIA stopped
  // waiting for. Previews and code sent while the app is still busy would
  // only pile up behind it.
  async waitForLateCall(command) {
    if (!this.lateCall) return;
    if (!command) {
      await this.lateCall;
      return;
    }
    const late = this.lateCall;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = util.timers.setTimeout(() => resolve("busy"), Math.max(1, command.remaining() - 5) * 1000);
    });
    const outcome = await Promise.race([late.then(() => "free"), timeout]);
    util.timers.clearTimeout(timer);
    if (outcome === "busy") {
      throw new CommandError(
        this.app.name + " is still busy with an earlier command NOLGIA stopped waiting for, so this one did not start " +
          "(it would only queue behind it). Try again once that finishes; nolgia_app_status shows when the app answers."
      );
    }
  }

  // ---- approvals

  // Wait for the person to approve in the panel. Resolves when approved;
  // throws CommandError on deny, time out or switch off.
  async askPerson(command, request) {
    let settle;
    const decided = new Promise((resolve) => {
      settle = resolve;
    });
    const pending = {
      id: command.id,
      title: request.title,
      lines: request.lines,
      approveLabel: request.approveLabel || "Approve",
      // A request that is not code (a DIT copy, opening a project) shows as
      // plain text with its own note, not as code that "runs in" the app.
      plain: Boolean(request.plain),
      note: request.note || null,
      settle: (decision, reason) => settle({ decision, reason }),
    };
    this.approvals.push(pending);
    this.activity.update(command.id, "approval");
    this.bump();
    try {
      this.host.openPanel();
    } catch (e) {
      // the person can open Window > Extensions > NOLGIA
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = util.timers.setTimeout(() => resolve({ decision: "timeout" }), Math.max(0, command.remaining()) * 1000);
    });
    let outcome;
    try {
      outcome = await Promise.race([decided, timeout]);
    } finally {
      util.timers.clearTimeout(timer);
      this.approvals = this.approvals.filter((p) => p !== pending);
      this.bump();
    }
    if (outcome.decision === "approved") {
      this.activity.update(command.id, "running");
      return;
    }
    if (outcome.decision === "denied") {
      this.activity.answered(command.id, "denied");
      throw new CommandError("The person at " + this.app.name + " clicked Deny, so this did not run.");
    }
    if (outcome.decision === "closed") throw new CommandError(outcome.reason);
    this.activity.answered(command.id, "timeout");
    throw new CommandError("Nobody approved this in " + this.app.name + " in time, so it did not run.");
  }

  // ---- dit

  // Camera-card DIT through the NOLGIA CLI on this computer. Writes to media
  // (offload, rename --apply, undo) always wait for the person's Approve,
  // whoever sent them and whatever "Ask before running code" says.
  async do_dit(command) {
    const a = command.args;
    if (!this.ditJobs) this.ditJobs = new dit.Jobs();
    try {
      if (a.action === "status") return this.ditJobs.status(a.job_id);
      if (a.action === "cancel") return this.ditJobs.cancel(a.job_id);
    } catch (e) {
      if (e instanceof dit.DitError) throw new CommandError(e.message);
      throw e;
    }
    const cli = dit.locateCli();
    if (!cli) throw new CommandError(dit.INSTALL_HINT);
    if (dit.writesMedia(a)) {
      const plan = await dit.planFor(cli, a);
      if (plan.refused) throw new CommandError(plan.refused, plan.result || null);
      if (plan.nothing) return { running: false, exit_code: 0, meaning: "nothing to rename", result: plan.nothing };
      await this.askPerson(command, {
        title: command.requester + " wants to " + plan.title + " on this computer",
        lines: plan.lines,
        approveLabel: plan.approve,
        plain: true,
        note: "The NOLGIA CLI does this on this computer, with your permissions, only once you approve.",
      });
    }
    const job = this.ditJobs.start(cli, dit.argv(a));
    // Short work comes back finished; long work comes back as a job to follow.
    return this.ditJobs.waitOrReturn(job, Math.min(Math.max(1, command.remaining() - 5), 100));
  }

  // ---- transcribe (Premiere Pro)

  // The local link NOLGIA Transcripts (the UXP helper) connects to. Only in
  // Premiere Pro and only while connected; NOLGIA_TRANSCRIPTS=0 leaves it
  // off, and NOLGIA_TRANSCRIPTS_PORTS (comma separated) picks other ports.
  stopHelper() {
    if (!this.helper) return;
    this.helper.stop();
    this.helper = null;
    this.bump();
  }

  startHelper() {
    if (this.app.app !== "premiere" || this.helper || envFlag(this.env, "NOLGIA_TRANSCRIPTS") === false) return;
    const ports = String(this.env.NOLGIA_TRANSCRIPTS_PORTS || "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => /^\d+$/.test(p))
      .map(Number);
    this.helper = new transcribe.HelperLink({ ports: ports.length ? ports : undefined, dir: this.dir, log: (t) => this.log(t) });
    this.helper.onChange = () => this.bump();
    this.helper.start().catch((e) => this.log("NOLGIA Transcripts link did not start: " + e.message));
  }

  transcriptsState() {
    const out = this.helper ? this.helper.status() : { connected: false };
    if (this.transcriptsInstall) out.install = Object.assign({}, this.transcriptsInstall);
    return out;
  }

  // Install transcripts in the panel: Adobe's installer installs the NOLGIA
  // Transcripts package that comes inside this extension. Only ever on the
  // person's click, never from a command.
  installTranscripts() {
    if (this.app.app !== "premiere") return;
    if (this.transcriptsInstall && this.transcriptsInstall.status === "running") return;
    const tool = this.env.NOLGIA_UPIA || UPIA[process.platform];
    const pkg = this.env.NOLGIA_TRANSCRIPTS_PACKAGE || TRANSCRIPTS_PACKAGE;
    const done = (status, message) => {
      this.transcriptsInstall = { status, message };
      this.log("Install transcripts: " + message);
      this.bump();
    };
    if (!fs.existsSync(pkg)) return done("failed", "This copy of NOLGIA has no NOLGIA Transcripts package.");
    if (!tool || !fs.existsSync(tool)) {
      return done("failed", "Adobe's installer (part of Creative Cloud) was not found, so NOLGIA Transcripts cannot be installed from here.");
    }
    done("running", "Installing NOLGIA Transcripts...");
    const flag = (verb) => (process.platform === "win32" ? "/" : "--") + verb;
    const installed = "Installed. It starts with Premiere Pro; if Transcripts does not say it is running within a minute, open " +
      "Window > UXP Plugins > NOLGIA Transcripts once.";
    childProcess.execFile(tool, [flag("install"), pkg], { windowsHide: true, timeout: 300000 }, (err, stdout, stderr) => {
      const text = (String(stdout || "") + "\n" + String(stderr || "")).trim();
      const last = text.split(/\r?\n/).filter(Boolean).pop() || "";
      if (/Installation Successful|already installed/i.test(text) || (!err && !/fail/i.test(text))) return done("done", installed);
      // The installer can give up waiting for Creative Cloud (-642 on macOS)
      // after the install went through: ask it what is installed before
      // calling it a failure.
      childProcess.execFile(tool, [flag("list"), "all"], { windowsHide: true, timeout: 120000 }, (err2, listed) => {
        const found = /NOLGIA Transcripts\s+(\d+(?:\.\d+)+)/.exec(String(listed || ""));
        if (found) return done("done", installed.replace("Installed.", "Installed (" + found[1] + ")."));
        done("failed", "Adobe's installer did not install NOLGIA Transcripts" + (last ? ": " + last.slice(0, 200) : "."));
      });
    });
  }

  async do_transcribe(command, api) {
    const a = command.args;
    if (!this.transcribeJobs) this.transcribeJobs = new transcribe.Jobs();
    try {
      if (a.action === "status") return this.transcribeJobs.status(a.job_id);
      if (a.action === "cancel") return this.transcribeJobs.cancel(a.job_id);
    } catch (e) {
      if (e instanceof transcribe.TranscribeError) throw new CommandError(e.message);
      throw e;
    }
    const found = await this.hostOrFail("transcribe_targets", { clips: a.clips, sequence: a.sequence }, command);
    const clips = found.clips || [];
    if (!clips.length) {
      throw new CommandError(
        (found.note || "There are no clips with media to transcribe.") +
          (found.not_found && found.not_found.length ? " Not found: " + found.not_found.join(", ") + "." : "")
      );
    }
    const helper = this.helper ? this.helper.status() : { connected: false };
    if (a.engine === "premiere" && !helper.connected) throw new CommandError(HELPER_MISSING);
    if (a.engine === "nolgia" && !a.allow_credits) {
      return {
        running: false,
        transcripts: [],
        needs_credits: Object.assign(transcribe.estimate(clips), { clip_names: clips.map((c) => c.name) }),
        note: CREDITS_NOTE,
      };
    }
    const job = this.transcribeJobs.start((j) => this.runTranscription(j, a, clips, found, api));
    return this.transcribeJobs.waitOrReturn(job, Math.min(Math.max(1, command.remaining() - 5), 100));
  }

  async runTranscription(job, a, clips, found, api) {
    const dir = transcribe.transcriptDir(
      this.snapshot.document && this.snapshot.document.path,
      this.host.documents || path.join(os.homedir(), "Documents")
    );
    const out = { transcripts: [], missing: [], folder: dir, credits_charged: 0 };
    if (found.not_found && found.not_found.length) out.not_found = found.not_found;
    const helper = this.helper && this.helper.connected ? this.helper : null;
    let rest = [];
    if (a.engine !== "nolgia" && helper) {
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        if (job.cancelled) break;
        job.progress = "Premiere Speech to Text: " + clip.name + " (" + (i + 1) + " of " + clips.length + ").";
        let answer;
        try {
          answer = await helper.call(
            "transcript",
            { path: clip.path, name: clip.name, language: a.language, transcribe: true },
            900
          );
        } catch (e) {
          answer = { found: false, reason: "error", error: e.message };
        }
        if (answer && answer.found && answer.json) {
          let entry;
          try {
            entry = transcribe.normalizePremiere(answer.json);
          } catch (e) {
            rest.push({ clip, reason: "error", error: e.message });
            continue;
          }
          entry.engine = "premiere";
          if (answer.made) entry.made_now = true;
          const file = transcribe.saveTranscript(dir, clip, entry, answer.json);
          out.transcripts.push(transcriptView(clip, entry, file, a.words));
        } else {
          rest.push(Object.assign({ clip }, answer || { reason: "error" }));
        }
      }
    } else {
      rest = clips.map((clip) => ({ clip, reason: a.engine === "nolgia" ? "engine" : "no_helper" }));
    }
    if (job.cancelled) {
      out.cancelled = true;
      return transcribe.fitResult(out);
    }
    if (rest.length && a.engine !== "premiere") {
      if (!a.allow_credits) {
        out.needs_credits = Object.assign(transcribe.estimate(rest.map((r) => r.clip)), {
          clip_names: rest.map((r) => r.clip.name),
        });
        out.note = CREDITS_NOTE;
        for (const r of rest) out.missing.push(missingView(r, helper));
      } else {
        for (let i = 0; i < rest.length; i++) {
          const clip = rest[i].clip;
          if (job.cancelled) {
            out.cancelled = true;
            break;
          }
          job.progress = "NOLGIA transcription: " + clip.name + " (" + (i + 1) + " of " + rest.length + ").";
          try {
            const { row, assetId } = await this.transcribeWithNolgia(api, clip, a.language);
            const entry = transcribe.normalizeNolgia(row);
            entry.engine = "nolgia";
            entry.asset_id = assetId;
            entry.credits_charged = row.credits_charged || 0;
            out.credits_charged += entry.credits_charged;
            const file = transcribe.saveTranscript(dir, clip, entry, null);
            out.transcripts.push(transcriptView(clip, entry, file, a.words));
          } catch (e) {
            this.logCause("NOLGIA has no transcript of " + clip.name, e);
            out.missing.push({ clip: clip.name, reason: "nolgia_failed", fix: errorText(e) });
          }
        }
      }
    } else {
      for (const r of rest) out.missing.push(missingView(r, helper));
    }
    if (!out.missing.length) delete out.missing;
    out.helper = this.helper ? this.helper.status() : { connected: false };
    if (out.transcripts.some((t) => t.speakers)) {
      out.speakers_note = "Speaker names are Premiere's labels (Speaker 1, Speaker 2): ask the person who is who; never name anyone from their face.";
    }
    return transcribe.fitResult(out);
  }

  // NOLGIA's transcription of one clip: Premiere exports its audio as an MP3,
  // it is uploaded to the person's library and transcribed there.
  async transcribeWithNolgia(api, clip, language) {
    if (clip.duration && clip.duration > transcribe.NOLGIA_MAX_SECONDS) {
      throw new CommandError("NOLGIA transcribes up to 60 minutes of a clip; " + clip.name + " is longer.");
    }
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-transcribe-"));
    try {
      const stem = util.safeFilename(path.parse(clip.name || "clip").name, "clip") + " audio";
      const out = await this.callHostTimed("transcribe_audio", { node_id: clip.node_id, path: clip.path, folder, stem }, 900);
      if (!out.ok) throw new CommandError(out.error || "Premiere Pro could not export the audio of " + clip.name + ".");
      const file = await waitForFile(out.result.path, 60);
      const asset = await this.upload(api, file, "audio/mpeg", {
        filename: path.basename(file),
        displayName: clip.name + " (audio for a transcript)",
      });
      let row;
      try {
        row = await api.transcribeAsset(asset.id, language);
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 409) throw nolgiaError(err);
        row = { status: "processing" };
      }
      const until = Date.now() + 6 * 60 * 1000;
      while (row && row.status === "processing" && Date.now() < until) {
        await util.sleep(5000);
        try {
          row = await api.getTranscription(asset.id);
        } catch (err) {
          throw nolgiaError(err);
        }
      }
      if (!row || row.status !== "ready") {
        throw new CommandError("NOLGIA could not transcribe " + clip.name + (row && row.error ? ": " + row.error : "."));
      }
      return { row, assetId: asset.id };
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  // ---- pauses (Premiere Pro)

  // The pauses in a talk: Premiere exports the voice tracks' sound, NOLGIA
  // listens to it on this computer (silence.js), and `cut` closes the pauses
  // on a copy of the sequence. The person's own sequence is never changed.
  async do_pauses(command) {
    const a = command.args;
    if (!this.pauseJobs) {
      this.pauseJobs = new transcribe.Jobs({
        what: "pause",
        prefix: "pc",
        stopped: (job) => {
          if (!job.finished) return "NOLGIA stops after the step it is on and removes its copy. Your sequence is not changed. action status says when it is done.";
          const copy = job.result && job.result.copy;
          return "This was already finished." + (copy ? " The cut is on the copy " + copy + "; delete it in the Project panel if you do not want it." : " Nothing was changed.");
        },
      });
    }
    try {
      if (a.action === "status") return this.pauseJobs.status(a.job_id);
      if (a.action === "cancel") return this.pauseJobs.cancel(a.job_id);
    } catch (e) {
      if (e instanceof transcribe.TranscribeError) throw new CommandError(e.message);
      throw e;
    }
    this.refuseDuringCopyJobs(command);
    const look = await this.hostOrFail("pauses_look", { sequence: a.sequence }, command);
    const plan = pauseTracks(look, a);
    const job = this.pauseJobs.start((j) => this.runPauses(j, a, look, plan));
    const seen = await this.pauseJobs.waitOrReturn(job, Math.min(Math.max(1, command.remaining() - 5), 100));
    if (seen.error) throw new CommandError(seen.error);
    return seen;
  }

  // ---- work on a copy of a sequence (pauses, sync)

  // A host call with its own time limit, for the steps of a job.
  jobHost() {
    return async (kind, args, seconds, late) => {
      const out = await this.callHostTimed(kind, args, seconds, late);
      if (!out.ok) throw new CommandError(out.error || "Premiere Pro did not answer.");
      return out.result;
    };
  }

  // Make the copy with `kind`. `drop` removes it again and says whether it is
  // gone, `stop` does that for a cancelled job and is its answer.
  async beginCopy(kind, look, args, stopped) {
    const host = this.jobHost();
    const remove = (made) => ({ copy_id: made.copy_id, sequence_id: made.open_id || look.sequence_id });
    // `late`: Premiere Pro answered after NOLGIA stopped waiting (a dialog was
    // open), and the copy it made then is not needed any more.
    const copy = await host(kind, Object.assign({ sequence_id: look.sequence_id }, args), 300, (late) =>
      late && late.ok && this.callHost("pauses_drop", remove(late.result)).catch(() => {})
    );
    const drop = async () => {
      try {
        return Boolean((await host("pauses_drop", remove(copy), 120)).removed);
      } catch (e) {
        return false;
      }
    };
    const stop = async () =>
      (await drop()) ? stopped : Object.assign({}, stopped, { copy_left: copy.copy, note: stopped.note + " " + leftCopy(copy.copy) });
    return { copy, drop, stop };
  }

  // The error for work that went wrong on a copy, after the copy is removed.
  async copyFailed(e, doing, look, copy, drop) {
    const gone = await drop();
    const said = e instanceof CommandError ? e.message : "NOLGIA hit a problem while " + doing + ": " + errorText(e) + ".";
    return new CommandError(said + " " + (gone ? "NOLGIA removed its copy." : leftCopy(copy.copy)) + " " + look.sequence + " was not changed.");
  }

  async runPauses(job, a, look, tracks) {
    const host = this.jobHost();
    const stopped = { cancelled: true, changed: false, note: "Stopped. " + look.sequence + " was not changed." };
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-pauses-"));
    let heard;
    try {
      // Each track alone: a track with clips that plays nothing at all is then
      // seen, and never counts as a person who says nothing.
      const mute = [];
      for (const track of tracks.voice) {
        if (job.cancelled) return stopped;
        job.progress = "Premiere Pro is writing the sound of " + track + ", and NOLGIA listens for pauses.";
        const own = path.join(folder, track);
        fs.mkdirSync(own);
        const sound = await host("pauses_sound", { sequence_id: look.sequence_id, tracks: [track], folder: own }, 1800);
        const one = await silence.levelsOfFile(await waitForFile(sound.path, 60), { cancelled: () => job.cancelled });
        fs.rmSync(own, { recursive: true, force: true });
        if (job.cancelled || !one) return stopped;
        if (!one.levels.some((l) => l > silence.SILENT)) mute.push(track);
        heard = heard ? { levels: silence.loudest(heard.levels, one.levels), window: one.window } : one;
      }
      if (mute.length && mute.length < tracks.voice.length) {
        throw new CommandError(
          mute.join(", ") + (mute.length === 1 ? " has" : " have") + " clips on " + look.sequence + " but " + (mute.length === 1 ? "plays" : "play") +
            " no sound at all, so NOLGIA cannot tell when somebody talks there. Nothing was changed. If a track is soloed in Premiere Pro, switch solo off and send this again. " +
            "If " + mute.join(", ") + (mute.length === 1 ? " is" : " are") + " meant to be silent, name the other tracks in voice_tracks."
        );
      }
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
    if (job.cancelled || !heard) return stopped;
    const level = silence.threshold(heard.levels);
    if (!level.clear) throw new CommandError(unclearSound(level, tracks));
    const soft = [];
    const spans = silence.speech(heard.levels, heard.window, level.level, level.voice, soft);
    const where = { fps: look.fps, frames: look.frames, endFrame: look.end_frame, soft };
    const settings = {
      minPause: a.min_pause === null ? silence.MIN_PAUSE : a.min_pause,
      keep: a.keep === null ? silence.KEEP : a.keep,
      trimEnds: a.trim_ends,
    };
    const all = silence.planCuts(spans, Object.assign({}, where, settings));
    const left = silence.leavePauses(all, a.leave_pauses, { fps: look.fps, keep: settings.keep });
    const cuts = left.cuts;
    const out = Object.assign(
      {
        changed: false,
        sequence: look.sequence,
        voice_tracks: tracks.voice,
        left_alone: tracks.leave,
        min_pause: settings.minPause,
        keep: settings.keep,
        sound: { voice_db: level.voice, room_db: level.room },
      },
      silence.summary(spans, cuts, where)
    );
    if (all.length > cuts.length) out.pauses_left = all.length - cuts.length;
    const notes = [];
    if (left.unmatched.length) {
      out.leave_pauses_unmatched = left.unmatched;
      notes.push((left.unmatched.length === 1 ? "Frame " : "Frames ") + left.unmatched.join(", ") + " of leave_pauses " + (left.unmatched.length === 1 ? "is" : "are") + " in no pause that would be cut.");
    }
    if (out.soft_sounds_count) {
      const n = out.soft_sounds_count;
      notes.push(n + (n === 1 ? " of these pauses has" : " sounds in these pauses are") + (n === 1 ? " a short quiet sound in it" : " short and quiet") + ", a breath or a word far from the microphone: soft_sounds. To keep one, give its frame in leave_pauses.");
    }
    if (!cuts.length) {
      out.note = [all.length ? "Every pause over " + settings.minPause + " s is in leave_pauses, so there is nothing to cut." : "No pause is longer than " + settings.minPause + " s, so there is nothing to cut."].concat(notes).join(" ");
      return out;
    }
    // A cut asked for with a frame that names nothing would take the pause the
    // person wanted to keep, so it asks first.
    if (a.action === "cut" && left.unmatched.length) {
      throw new CommandError(notes[0] + " Nothing was cut. Take the frames from action find (longest, soft_sounds), or leave them out.");
    }
    if (a.action === "find") {
      out.note = ["Nothing was changed. action cut makes a copy of " + look.sequence + " with these pauses shortened."].concat(notes).join(" ");
      return out;
    }
    out.notes = notes;
    return this.cutPauses(job, look, tracks, cuts, out, host, stopped);
  }

  // The cuts on a copy, the last one first so the frames of the others stay
  // true, then the copy read back: it is kept only when every clip on every
  // track is where the plan says.
  async cutPauses(job, look, tracks, cuts, out, host, stopped) {
    job.progress = "Making a copy of " + look.sequence + ".";
    const { copy, drop, stop } = await this.beginCopy("pauses_begin", look, { name: look.sequence + ", pauses cut", leave: tracks.leave }, stopped);
    try {
      const moved = silence.difference(look.clips, copy.source);
      if (moved) throw new CommandError("The timeline changed while NOLGIA was listening (" + moved + "). Run it again.");
      const todo = cuts.slice().reverse();
      for (let done = 0; done < todo.length; ) {
        if (job.cancelled) return await stop();
        job.progress = "Cutting pauses on the copy: " + done + " of " + todo.length + ".";
        const step = await host("pauses_cut", { copy_id: copy.copy_id, cuts: todo.slice(done, done + 40) }, 300);
        done += step.done;
      }
      job.progress = "Checking every clip on the copy.";
      const end = await host(
        "pauses_end",
        { copy_id: copy.copy_id, sequence_id: look.sequence_id, was: copy.was, display: copy.display },
        300
      );
      const wrong = silence.difference(silence.expectedClips(copy.clips, cuts, tracks.leave), end.clips);
      if (job.cancelled) return await stop();
      if (wrong) throw new CommandError("Premiere Pro did not cut the copy as planned (" + wrong + ").");
      const touched = end.source && silence.difference(look.clips, end.source);
      Object.assign(out, { changed: true, copy: copy.copy, clips_checked: end.clips.length });
      const notes = [
        "The cut is on a copy, " + copy.copy + ", which is open now. " +
          (touched ? look.sequence + " was edited while NOLGIA worked." : look.sequence + " is as it was."),
      ];
      if (copy.markers > end.markers) {
        const lost = copy.markers - end.markers;
        notes.push(lost + (lost === 1 ? " marker" : " markers") + " inside a cut pause went with it.");
      }
      const over = overhang(end.clips, tracks.leave, look.fps);
      if (over) notes.push(over);
      out.note = notes.concat(out.notes).join(" ");
      delete out.notes;
      return out;
    } catch (e) {
      throw await this.copyFailed(e, "cutting the pauses", look, copy, drop);
    }
  }

  // ---- grade (Premiere Pro): each clip's camera

  // `inspect`: per clip of the active sequence, the camera log it was
  // recorded in and how NOLGIA found it (camera.js), as NOLGIA for DaVinci
  // Resolve answers it. A clip whose metadata names no log has its picture
  // read: a few frames of its media alone, from a temporary sequence that is
  // removed after. Nothing else in the project changes.
  async do_grade(command) {
    const a = command.args;
    const found = await this.hostOrFail("clip_colors", { clips: a.clips }, command);
    const names = Array.isArray(found.override_list) ? found.override_list : [];
    const answers = {};
    for (const [id, facts] of Object.entries(found.media || {})) {
      answers[id] = camera.identifyPremiere(facts || {});
    }
    const unmeasured = [];
    let folder = null;
    try {
      for (const id of Object.keys(answers)) {
        if (!answers[id].measure) continue;
        const facts = found.media[id] || {};
        if (facts.offline) {
          answers[id] = camera.decide(answers[id], "unclear", "not measured: its media is offline");
        } else if (command.remaining() < CAMERA_MEASURE_SECONDS) {
          answers[id] = camera.decide(answers[id], "unclear", "not measured: there was no time left in this call");
          unmeasured.push(id);
        } else {
          folder = folder || fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-camera-"));
          answers[id] = camera.decide(answers[id], ...(await this.pictureVerdict(id, a.frames, folder, command)));
        }
      }
    } finally {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    }
    const clips = (found.clips || []).map((c) => {
      const answer = answers[c.media] || camera.answer(null, "Premiere Pro gave nothing for this clip's media", false);
      const facts = (found.media || {})[c.media] || {};
      const out = { clip: c.clip, name: c.name, track: c.track, start_frame: c.start_frame, end_frame: c.end_frame };
      if (facts.path) out.path = facts.path;
      if (facts.color_space && facts.color_space.name) out.color_space = facts.color_space.name;
      const original = facts.original_color_space && facts.original_color_space.name;
      if (original && original !== out.color_space) out.original_color_space = original;
      Object.assign(out, camera.cameraFields(answer));
      if (!answer.sure && !answer.unmapped) out.camera_ask = camera.askWords(Object.assign({}, answer, { name: c.name }), c.clip);
      if (answer.sure && answer.camera && answer.camera !== "rec709") {
        // Which entry of Premiere's own list converts this log, unless it already does.
        const entry = camera.overrideFor(answer.camera, names);
        if (entry && out.color_space === entry) out.camera_converted = true;
        else if (entry) out.camera_override = entry;
        else if (names.length) out.camera_override = null;
      }
      if (c.lumetri) out.lumetri = c.lumetri;
      return out;
    });
    const result = {
      sequence: found.sequence,
      clips,
      cameras_note: CAMERAS_NOTE,
    };
    if (found.working_color_space) result.working_color_space = found.working_color_space;
    if (names.length) result.override_list = names;
    if (unmeasured.length) {
      const numbers = (found.clips || []).filter((c) => unmeasured.includes(c.media)).map((c) => c.clip);
      result.not_measured = "Time ran out before the picture of clip" + (numbers.length === 1 ? " " : "s ") + numbers.join(", ") +
        " was read. Ask again with `clips` naming " + (numbers.length === 1 ? "it." : "them.");
    }
    return result;
  }

  // logVerdict on `count` frames of a clip's media as it was recorded, black
  // bars left out: [verdict, why, whether bars were left out], as
  // camera.decide takes them. The temporary sequence is removed whatever
  // happens.
  async pictureVerdict(media, count, folder, command) {
    let frames = null;
    try {
      frames = await this.hostOrFail("camera_frames", { media, count, folder }, command);
      const pixels = [];
      let barred = false;
      for (const file of frames.paths || []) {
        try {
          const written = await waitForFile(file, Math.min(20, Math.max(2, command.remaining() - 5)));
          const picture = png.readPng(fs.readFileSync(written));
          // Black bars in the media are left out: they are no camera's black.
          const box = bars.clipBox((x, y) => png.pixelAt(picture, x, y), picture.width, picture.height);
          for (const p of png.gridOf(picture, 160, 90, box)) pixels.push(p);
          barred = barred || box !== null;
        } catch (err) {
          // A frame NOLGIA cannot read is a frame less, said below when none is left.
        }
      }
      if (!pixels.length) return ["unclear", "not measured: " + this.app.name + " wrote no frame of it that NOLGIA could read"];
      return camera.logVerdict(camera.pictureStats(pixels)).concat([barred]);
    } catch (err) {
      return ["unclear", "not measured: " + errorText(err)];
    } finally {
      if (frames) {
        await this.callHostTimed("camera_frames_done", { sequence_id: frames.sequence_id, before_id: frames.before_id }, 30).catch(() => {});
      }
    }
  }

  // A host call with its own time limit (jobs run after their command came
  // back, so there is no command deadline).
  // ---- grade_ref (Premiere Pro): match clips to reference pictures

  // `apply`: each picked clip's Lumetri Color Basic Correction set so the
  // clip measures like the reference pictures (refmatch.js), from frames
  // Premiere renders of the clip with its own effects and nothing over it;
  // with a hero (`match`), the hero is matched and every other clip gets the
  // hero's change. `inspect`: the pictures' numbers and each clip's, nothing
  // changed. The pictures are read on this computer.
  async do_grade_ref(command) {
    const a = command.args;
    const [pictures, refused] = refmatch.checkPictures(a.reference);
    if (refused.length) throw new CommandError("`reference`: " + refused.map(([p, why]) => p + ": " + why).join("; ") + ".");
    if (!pictures.length) throw new CommandError("`reference` names no picture.");
    this.activity.update(command.id, "running", "Reading " + pictures.length + " reference picture" + (pictures.length === 1 ? "" : "s"));
    const ref = await this.referenceStats(pictures);
    const found = await this.hostOrFail("lumetri_basic", { clips: a.clips }, command);
    const clips = found.clips || [];
    if (!clips.length) throw new CommandError(found.sequence + " has no video clip with camera media to match.");
    const hero = a.match ? clips.find((c) => c.clip === a.match) : null;
    if (a.match && !hero) throw new CommandError("Clip " + a.match + ", the hero, is not among the clips picked on " + found.sequence + ".");
    const result = {
      sequence: found.sequence,
      reference: { pictures: pictures.map((p) => path.basename(p)), numbers: refmatch.numbers(ref) },
    };
    const session = {
      command,
      ref,
      sequenceId: found.sequence_id,
      frames: a.frames,
      folder: fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-match-")),
      reads: 0,
      readSeconds: 0,
      leftOff: [],
    };
    try {
      if (a.action === "inspect") {
        result.clips = [];
        const late = [];
        for (const c of clips) {
          if (!this.matchRoom(command)) {
            late.push(c.clip);
            continue;
          }
          this.activity.update(command.id, "running", "Reading clip " + c.clip + " of " + found.count + " (" + c.name + ")");
          const out = { clip: c.clip, name: c.name, track: c.track };
          try {
            const before = await this.withMatchClip(session, c, async (clip) => clip.before);
            Object.assign(out, { numbers: refmatch.numbers(before.stats), gap: refmatch.gap(before.stats, ref) });
          } catch (err) {
            out.problem = errorText(err);
          }
          const why = matchBlocker(c);
          if (why) out.cannot_match = why;
          else out.values = refmatch.fullValues(c.values);
          result.clips.push(out);
        }
        if (late.length) result.not_read = notInTime("read", late);
      } else {
        await this.matchClips(command, session, clips, hero, a.strength, result);
      }
    } finally {
      fs.rmSync(session.folder, { recursive: true, force: true });
    }
    if (session.leftOff.length) {
      result.tracks_left_off = "Premiere Pro did not turn " + session.leftOff.join(", ") + " back on: turn " +
        (session.leftOff.length === 1 ? "it" : "them") + " on with the eye in the timeline.";
    }
    result.note = MATCH_NOTE;
    return result;
  }

  async matchClips(command, session, clips, hero, strength, result) {
    const ready = clips.filter((c) => !matchBlocker(c));
    const skipped = clips.filter((c) => matchBlocker(c)).map((c) => ({ clip: c.clip, name: c.name, why: matchBlocker(c) }));
    if (hero && matchBlocker(hero)) {
      throw new CommandError("Clip " + hero.clip + " (" + hero.name + "), the hero, cannot be matched: " + matchBlocker(hero) + ".");
    }
    if (!ready.length) {
      throw new CommandError("No clip can be matched: " + skipped.map((x) => "clip " + x.clip + " (" + x.name + ") " + x.why).join("; ") + ".", { skipped });
    }
    if (this.settings.get("ask_before_run")) {
      const n = ready.length;
      await this.askPerson(command, {
        title: command.requester + " wants to match " + n + " clip" + (n === 1 ? "" : "s") + " on " + result.sequence + " to " +
          result.reference.pictures.length + " reference picture" + (result.reference.pictures.length === 1 ? "" : "s"),
        lines: [
          "Sets Lumetri Color > Basic Correction (" + refmatch.NAMES.join(", ") + ") on clip" + (n === 1 ? " " : "s ") +
            ready.map((c) => c.clip).join(", ") + ".",
          hero ? "Clip " + hero.clip + " is matched to the pictures; the other clips get the same change." : "Each clip is matched on its own.",
          "While NOLGIA reads a clip's frames, the video tracks above it are turned off, then on again.",
          "The pictures, read on this computer: " + result.reference.pictures.join(", ") + ".",
        ],
        approveLabel: "Match clips",
        plain: true,
        note: "Each clip's values before and after come back with the answer, so any of them can be put back.",
      });
    }
    const done = [];
    const late = [];
    const order = hero ? [hero].concat(ready.filter((c) => c !== hero)) : ready;
    let jacobian = null;
    let heroMatch = null;
    let stop = null;
    for (let i = 0; i < order.length; i++) {
      const c = order[i];
      if (stop) {
        done.push({ clip: c.clip, name: c.name, track: c.track, problem: stop });
        continue;
      }
      if (!this.matchRoom(command)) {
        late.push(c.clip);
        continue;
      }
      this.activity.update(command.id, "running", "Matching clip " + (i + 1) + " of " + order.length + " (" + c.name + ")");
      try {
        if (hero && c !== hero) {
          done.push(await this.matchByChange(session, c, heroMatch));
          continue;
        }
        const perClip = MATCH_PROBE_READS * this.secondsPerRead(session) * (order.length - i);
        const probe = !jacobian || command.remaining() - MATCH_RESERVE_SECONDS >= perClip;
        const out = await this.matchOne(session, c, probe ? null : jacobian, strength);
        if (out.jacobian) jacobian = out.jacobian;
        if (c === hero) {
          out.report.hero = true;
          if (out.report.problem) stop = "Not matched: the hero's match did not finish (" + out.report.problem + ").";
          else heroMatch = { start: out.start, final: out.final };
        }
        done.push(out.report);
      } catch (err) {
        // Nothing was set on this clip yet (it failed before or while its frames were first read).
        done.push({ clip: c.clip, name: c.name, track: c.track, problem: errorText(err) + ". Its values were not changed." });
        if (c === hero) stop = "Not matched: the hero could not be read.";
      }
    }
    if (hero && !heroMatch && !stop) {
      // Time ran out before the hero: no clip gets a change.
      for (const c of order.slice(1)) if (!late.includes(c.clip)) late.push(c.clip);
    }
    if (hero) result.hero = hero.clip;
    result.clips = done;
    if (skipped.length) result.skipped = skipped;
    if (late.length) result.not_matched = notInTime("matched", late);
  }

  // Match one clip to the pictures, at `strength`. Resolves {report, start,
  // final, jacobian (when this clip was probed)}.
  async matchOne(session, c, jacobian, strength) {
    return this.withMatchClip(session, c, async (clip) => {
      const start = refmatch.fullValues(c.values);
      const before = clip.before.stats;
      let fit = null;
      let problem = null;
      // Where the clip is left, and what it measures there when that is known.
      let target = { values: start, stats: before };
      try {
        fit = await refmatch.fitClip({
          before: { values: start, stats: before },
          ref: session.ref,
          jacobian,
          room: () => this.matchRoom(session.command),
          measure: (values) => this.setAndRead(session, clip, values),
        });
        target = strength === 1 ? { values: fit.best.values, stats: fit.best.stats } : { values: refmatch.atStrength(start, fit.best.values, strength), stats: null };
      } catch (err) {
        problem = errorText(err);
      }
      const left = await this.leaveAt(session, clip, target.values, target.stats);
      const report = this.matchReport(session, c, start, left.values, before, left.stats);
      report.reads = clip.reads;
      if (fit) report.probed = fit.probed;
      if (fit && fit.out_of_time) report.note = "Time ran out during this clip's match: it has the closest values NOLGIA measured.";
      const problems = [];
      if (problem) problems.push(problem + (left.problem ? "" : ". Its values are back as they were"));
      if (left.problem) problems.push(left.problem);
      if (problems.length) report.problem = problems.join(". ");
      return { report, start, final: left.values, jacobian: fit && fit.probed ? fit.jacobian : null };
    });
  }

  // A clip after the hero: its own values plus the hero's change.
  async matchByChange(session, c, heroMatch) {
    return this.withMatchClip(session, c, async (clip) => {
      const start = refmatch.fullValues(c.values);
      const left = await this.leaveAt(session, clip, refmatch.withChange(start, heroMatch.start, heroMatch.final, 1), null);
      const report = this.matchReport(session, c, start, left.values, clip.before.stats, left.stats);
      report.reads = clip.reads;
      report.note = "The hero's change, on this clip's own values.";
      if (left.problem) report.problem = left.problem;
      return report;
    });
  }

  // Leave a clip at `values`. `stats`: what the clip measures at them, when
  // already read; otherwise its frames are read once more. {values, stats,
  // problem}.
  async leaveAt(session, clip, values, stats) {
    try {
      if (stats) {
        if (!sameValues(clip.current, values)) await this.setBasic(session, clip, values);
        return { values: clip.current, stats };
      }
      const read = await this.setAndRead(session, clip, values);
      return { values: read.values, stats: read.stats };
    } catch (err) {
      return {
        values: clip.current,
        stats: null,
        problem: "NOLGIA could not set this clip's Basic Correction to " + describeValues(values) + " (" + errorText(err) + "). It is at " +
          describeValues(clip.current) + ": set it in Effect Controls",
      };
    }
  }

  matchReport(session, c, start, values, before, after) {
    const ref = session.ref;
    const report = {
      clip: c.clip,
      name: c.name,
      track: c.track,
      before: { values: start, numbers: refmatch.numbers(before), gap: refmatch.gap(before, ref) },
      after: { values },
      changed: refmatch.changed(start, values),
    };
    if (after) {
      const w = refmatch.featureWeights(before, ref);
      const target = refmatch.features(ref);
      report.after.numbers = refmatch.numbers(after);
      report.after.gap = refmatch.gap(after, ref);
      report.closer = refmatch.distance(refmatch.features(after), target, w) < refmatch.distance(refmatch.features(before), target, w);
    }
    const held = refmatch.held(start, values);
    if (held.length) report.held = held;
    return report;
  }

  // Set Basic Correction on the clip and read every value back: the values
  // as Premiere reads them.
  async setBasic(session, clip, values) {
    const set = await this.hostCall("lumetri_set", { clip: clip.info.clip, name: clip.info.name, sequence_id: session.sequenceId, values }, 30);
    const got = refmatch.fullValues(set.values);
    clip.current = got;
    for (const control of refmatch.CONTROLS) {
      const want = values[control.name];
      if (want === undefined) continue;
      if (Math.abs(got[control.name] - want) > (control.places === 2 ? 0.051 : 0.51)) {
        throw new CommandError("Premiere Pro did not take " + control.name + " " + want + " on clip " + clip.info.clip + ": it reads " + got[control.name]);
      }
    }
    return got;
  }

  // setBasic, then read the clip's frames: {values, stats}.
  async setAndRead(session, clip, values) {
    return this.readMatchFrames(session, clip, await this.setBasic(session, clip, values));
  }

  // Ready a clip (the tracks over it off), run fn(clip), and turn the
  // tracks back on whatever happens. clip.before is the clip as it is.
  async withMatchClip(session, c, fn) {
    const begin = await this.hostCall("match_begin", { clip: c.clip, name: c.name, sequence_id: session.sequenceId, count: session.frames }, 30);
    const clip = { info: c, frames: begin.frames || [], box: null, reads: 0, current: refmatch.fullValues(c.values) };
    try {
      clip.before = await this.readMatchFrames(session, clip, clip.current);
      if (!clip.before.stats.ok) throw new CommandError("Clip " + c.clip + "'s frames could not be read: " + clip.before.stats.why);
      return await fn(clip);
    } finally {
      const done = await this.callHostTimed("match_done", { sequence_id: begin.sequence_id, muted: begin.muted || [] }, 30);
      if (!done || !done.ok) session.leftOff.push(...(begin.muted || []).map((t) => "V" + (t + 1)));
      else session.leftOff.push(...(done.result.left_off || []));
    }
  }

  // The clip's frames as Premiere renders them now: {values, stats}.
  async readMatchFrames(session, clip, values) {
    const started = monotonic();
    const grids = [];
    for (const frame of clip.frames) {
      session.reads += 1;
      const base = path.join(session.folder, "clip" + clip.info.clip + "-" + session.reads);
      const out = await this.hostCall("match_frame", { sequence_id: session.sequenceId, frame, base }, 30);
      const file = await waitForFile(out.path, Math.min(MATCH_FRAME_SECONDS, Math.max(2, session.command.remaining() - 5)));
      const picture = png.readPng(fs.readFileSync(file));
      fs.rmSync(file, { force: true });
      const pixel = (x, y) => png.pixelAt(picture, x, y);
      if (!clip.box) {
        // Black bars left out as Resolve leaves them out of a clip's still
        // (measure.clip_box), the box found once on the clip's first frame so
        // that every read of it measures the same pixels.
        if (!bars.evenEdges(pixel, picture.width, picture.height)) {
          throw new CommandError("Clip " + clip.info.clip + "'s frame " + frame + " is one even color: there is nothing to read");
        }
        clip.box = bars.clipBox(pixel, picture.width, picture.height) || [0, 0, picture.width, picture.height];
      }
      grids.push(refmatch.gridOf(pixel, clip.box));
    }
    clip.reads += 1;
    session.readSeconds += monotonic() - started;
    return { values, stats: refmatch.stats(grids, session.ref.edges) };
  }

  secondsPerRead(session) {
    return session.reads ? session.readSeconds / Math.max(1, session.reads) : 3;
  }

  matchRoom(command) {
    return command.remaining() > MATCH_RESERVE_SECONDS;
  }

  // The reference pictures pooled, read with the panel's canvas, bars left out.
  async referenceStats(pictures) {
    const grids = [];
    for (const p of pictures) {
      let picture;
      try {
        picture = await this.host.readPixels(p, { maxSide: 1600 });
      } catch (err) {
        throw new CommandError("The reference picture " + path.basename(p) + " could not be read: " + errorText(err) + ". Save it as a JPEG or a PNG.");
      }
      const pixel = refmatch.rgbaPixel(picture);
      const box = refmatch.contentBox(pixel, picture.width, picture.height, { tolerance: refmatch.PICTURE_BAR_TOLERANCE });
      if (!box) throw new CommandError("The reference picture " + path.basename(p) + " is one even color: there is nothing to match.");
      grids.push(refmatch.gridOf(pixel, box));
    }
    const ref = refmatch.stats(grids);
    if (!ref.ok) throw new CommandError("The reference pictures could not be measured: " + ref.why + ".");
    return ref;
  }

  // A host call with its own time limit that fails as a CommandError.
  async hostCall(kind, args, seconds) {
    const out = await this.callHostTimed(kind, args, seconds);
    if (!out || !out.ok) throw new CommandError((out && out.error) || this.app.name + " did not answer.");
    return out.result;
  }

  // `whenLate` gets the app's answer when it comes after that, and the next
  // command waits until it is done.
  async callHostTimed(kind, args, seconds, whenLate) {
    const call = this.callHost(kind, args, seconds);
    let timer = null;
    const late = new Promise((resolve) => {
      timer = util.timers.setTimeout(() => {
        if (whenLate) this.markLate(call.then(whenLate));
        resolve({ ok: false, error: this.app.name + " took longer than " + seconds + " s." });
      }, seconds * 1000);
    });
    try {
      return await Promise.race([call, late]);
    } finally {
      util.timers.clearTimeout(timer);
    }
  }

  // ---- info

  async do_info(command) {
    const result = await this.hostOrFail("info", {}, command);
    const info = Object.assign({ app: this.app.app }, result);
    // The same label as the session's check in ("26.5 (build 89)", not After Effects' own "26.5x89").
    if ("app_version" in info) info.app_version = util.appVersionLabel(info.app_version);
    // Where NOLGIA's saved work and backups are (After Effects).
    if (this.app.app === "after_effects") info.nolgia_work = this.workForAgent(info.document && info.document.path);
    return info;
  }

  // ---- run

  async do_run(command) {
    const args = command.args;
    if (this.settings.get("ask_before_run")) {
      const lines = args.code.split(/\r?\n/);
      await this.askPerson(command, {
        title: command.requester + " wants to run ExtendScript in " + this.app.name,
        lines,
        approveLabel: "Run code",
      });
    }
    const out = await this.runWithDeadline(args.code, command, args.timeout_seconds);
    const res = out.result || {};
    const result = {
      value: res.value === undefined ? null : res.value,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
    };
    if (!out.ok) throw new CommandError(out.error || "The code failed.", result);
    return result;
  }

  // The host's own {ok, result, error} for run, or a CommandError when the
  // code outlives its time. ExtendScript cannot be stopped from outside, so
  // its loops check the clock themselves (loopguard.js) and end it from the
  // inside, a little before this stops waiting. What no loop can end, one
  // long call into the app, the app finishes on its own.
  async runWithDeadline(code, command, timeoutSeconds) {
    await this.waitForLateCall(command);
    const room = Math.max(1, command.remaining());
    const args = { code };
    let seconds = Math.min(room, timeoutSeconds || Infinity);
    const guarded = guardLoops(code);
    if (guarded.loops) {
      const inside = Math.max(1, Math.min(seconds, room - LOOP_MARGIN_SECONDS));
      Object.assign(args, { guarded: guarded.code, seconds: inside });
      seconds = Math.min(room, inside + LOOP_MARGIN_SECONDS);
    }
    const call = this.callHost("run", args, seconds);
    let timer = null;
    const late = new Promise((resolve) => {
      timer = util.timers.setTimeout(() => resolve({ late: true }), seconds * 1000);
    });
    const out = await Promise.race([call, late]);
    util.timers.clearTimeout(timer);
    if (out && out.late) {
      this.markLate(call);
      throw new CommandError(
        "The code was still running after " + Math.round(seconds) + " s, so NOLGIA stopped waiting. " +
          this.app.name + " cannot stop ExtendScript from outside, so it may still finish there; " +
          "the next command runs when it does. Split long work into smaller steps."
      );
    }
    return out;
  }

  // ---- preview

  maxPreviewBytes() {
    return Number(this.env.NOLGIA_PREVIEW_MAX_BYTES) || PREVIEW_MAX_BYTES;
  }

  async do_preview(command, api) {
    const args = command.args;
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-preview-"));
    try {
      const shot = await this.hostOrFail(
        "preview",
        { target: args.target, frame: args.frame, folder, width: args.width },
        command
      );
      const source = await waitForFile(shot.path, Math.max(5, command.remaining()));
      const rendered = pngSize(source);
      const width = args.width || Math.min(PREVIEW_DEFAULT_WIDTH, shot.width || PREVIEW_DEFAULT_WIDTH);
      const small = await this.fitImage(source, folder, "preview", width, shot.background);
      const stem = util.safeFilename(path.parse(this.snapshot.document.name || "untitled").name, "untitled");
      const label = shot.label || "";
      const asset = await this.upload(api, small.path, small.mime, {
        filename: stem + "-preview" + (shot.frame !== undefined && shot.frame !== null ? "-" + String(shot.frame).padStart(4, "0") : "") + small.ext,
        displayName: this.app.name + " preview" + (label ? ", " + label : "") +
          (shot.frame !== undefined && shot.frame !== null ? " frame " + shot.frame : ""),
      });
      const out = { asset_id: asset.id, width: small.width, height: small.height, mime_type: small.mime };
      for (const key of ["comp", "sequence", "artboard", "frame", "time", "source"]) {
        if (shot[key] !== undefined && shot[key] !== null) out[key] = shot[key];
      }
      // How big the app rendered it (After Effects renders a preview at a
      // lower resolution that still covers the width asked).
      if (rendered) {
        out.rendered = { width: rendered.width, height: rendered.height };
        if (shot.resolution_factor) out.rendered.resolution_factor = shot.resolution_factor;
      }
      return out;
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  // Scale an image to `width` as a PNG; when that is over the preview limit,
  // a JPEG, lowering the quality until it fits.
  async fitImage(source, folder, stem, width, background) {
    const max = this.maxPreviewBytes();
    const png = path.join(folder, stem + "-small.png");
    const size = await this.host.convertImage(source, png, { width, format: "png", background });
    if (fs.statSync(png).size <= max) {
      return { path: png, mime: "image/png", ext: ".png", width: size.width, height: size.height };
    }
    const jpg = path.join(folder, stem + "-small.jpg");
    for (const quality of PREVIEW_JPEG_QUALITIES) {
      await this.host.convertImage(source, jpg, { width, format: "jpeg", quality, background: background || "#000000" });
      if (fs.statSync(jpg).size <= max) {
        return { path: jpg, mime: "image/jpeg", ext: ".jpg", width: size.width, height: size.height };
      }
    }
    throw new CommandError("The preview image is too large even as a JPEG. Ask for a smaller width.");
  }

  async upload(api, filePath, contentType, { filename, displayName }) {
    try {
      return await api.uploadFile(filePath, contentType, {
        displayName,
        filename,
        tags: UPLOAD_TAGS[this.app.app],
      });
    } catch (err) {
      if (err instanceof ApiError) throw new CommandError(withWords("NOLGIA did not take the file", err), null, err);
      if (err instanceof NetworkError) throw new CommandError("Could not upload the file to NOLGIA" + inBrackets(err) + ".", null, err);
      throw err;
    }
  }

  // ---- cameras and recorders synced by sound (Premiere Pro)

  // Premiere exports each audio track, NOLGIA finds every clip's sound in the
  // others on this computer (sync.js), and `sync` moves the clips on a copy
  // of the sequence. The person's own sequence is never changed.
  async do_sync(command) {
    const a = command.args;
    if (!this.syncJobs) {
      this.syncJobs = new transcribe.Jobs({
        what: "sync",
        prefix: "sy",
        stopped: (job) => {
          if (!job.finished) return "NOLGIA stops after the step it is on and removes its copy. Your sequence is not changed. action status says when it is done.";
          const copy = job.result && job.result.copy;
          return "This was already finished." + (copy ? " The synced clips are on the copy " + copy + "; delete it in the Project panel if you do not want it." : " Nothing was changed.");
        },
      });
    }
    try {
      if (a.action === "status") return this.syncJobs.status(a.job_id);
      if (a.action === "cancel") return this.syncJobs.cancel(a.job_id);
    } catch (e) {
      if (e instanceof transcribe.TranscribeError) throw new CommandError(e.message);
      throw e;
    }
    this.refuseDuringCopyJobs(command);
    const look = await this.hostOrFail("sync_look", { sequence: a.sequence }, command);
    const plan = syncGroups(look, a);
    const job = this.syncJobs.start((j) => this.runSync(j, a, look, plan));
    const seen = await this.syncJobs.waitOrReturn(job, Math.min(Math.max(1, command.remaining() - 5), 100));
    if (seen.error) throw new CommandError(seen.error);
    return seen;
  }

  async runSync(job, a, look, { clips, groups, left }) {
    const host = this.jobHost();
    const stopped = { cancelled: true, changed: false, note: "Stopped. " + look.sequence + " was not changed." };
    const cancelled = () => job.cancelled;
    const perFrame = Number(look.ticks_per_frame) / TICKS_PER_SECOND;
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-sync-"));
    let found;
    try {
      const wanted = groups.filter((g) => !g.why);
      for (const g of groups) for (const key of ["origin", "from", "to"]) g[key] *= perFrame; // in seconds from here on
      const heard = [...new Set(wanted.flatMap((g) => g.sounds.map((i) => clips[i].track)))];
      const sounds = {};
      for (const track of heard) {
        if (job.cancelled) return stopped;
        job.progress = "Premiere Pro is writing the sound of " + track + " (" + (Object.keys(sounds).length + 1) + " of " + heard.length + ").";
        const own = path.join(folder, track);
        fs.mkdirSync(own);
        const wav = await host("pauses_sound", { sequence_id: look.sequence_id, tracks: [track], folder: own }, 1800);
        sounds[track] = await sync.prepare(await waitForFile(wav.path, 60), path.join(folder, track + ".pcm"), { cancelled });
        fs.rmSync(own, { recursive: true, force: true });
        if (!sounds[track]) return stopped;
      }
      for (const group of wanted) {
        group.parts = [];
        let short = true;
        for (const i of group.sounds) {
          const sound = sounds[clips[i].track];
          const from = Math.ceil((clips[i].start * perFrame) / sync.WINDOW);
          const to = Math.min(sound.levels.length, Math.floor((clips[i].end * perFrame) / sync.WINDOW));
          if ((to - from) * sync.WINDOW < sync.MIN_OVERLAP) continue;
          short = false;
          const shape = sync.shape(sound.levels.subarray(from, to));
          if (shape.heard) group.parts.push({ sound, from: from * sync.WINDOW, to: to * sync.WINDOW, at: from * sync.WINDOW, shape: shape.values });
        }
        if (!group.parts.length) group.why = short ? "short" : "silent";
      }
      const hear = wanted.filter((g) => !g.why);
      if (hear.length < 2) {
        throw new CommandError(
          "Sync needs at least two cameras or recorders with sound on " + look.sequence + ", and NOLGIA " + (hear.length ? "hears only " + hear[0].name : "hears none") +
            ". Put each one on the timeline with its sound. If a track is soloed in Premiere Pro, switch solo off. Nothing was changed."
        );
      }
      found = await sync.findAll(groups, {
        cancelled,
        progress: (done, all) => (job.progress = "Comparing the sounds: " + done + " of " + all + " are in place."),
      });
      if (!found) return stopped;
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
    const tracks = look.tracks.map((t) => t.track);
    // No clip moves onto a locked track, one that is switched off, or one that
    // stays as it is.
    const closed = look.tracks.filter((t) => t.locked || t.muted).map((t) => t.track).concat(left);
    const plan = sync.layout(clips, groups, { fps: 1 / perFrame, tracks, closed });
    const out = syncAnswer(look, clips, groups, found, plan, { perFrame, left });
    if (found.recordings < 2) {
      out.note = "NOLGIA found no two clips here that heard the same thing, so nothing was changed. " + out.notes.join(" ");
      delete out.notes;
      return out;
    }
    const still = clips.every((c, i) => plan.places[i].track === c.track && Math.abs(plan.places[i].start - c.start) < 0.01);
    if (still || a.action === "find") {
      out.note = [still ? "Everything NOLGIA could place is in sync already. Nothing was changed." : "Nothing was changed. action sync moves the clips on a copy of " + look.sequence + "."].concat(out.notes).join(" ");
      delete out.notes;
      return out;
    }
    if (job.cancelled) return stopped;

    job.progress = "Making a copy of " + look.sequence + ".";
    const { copy, drop, stop } = await this.beginCopy("sync_begin", look, { name: look.sequence + ", synced" }, stopped);
    try {
      const same = (list) => list.length === look.clips.length && list.every((c, i) => c.track === look.clips[i].track && c.start === look.clips[i].start && c.end === look.clips[i].end && c.name === look.clips[i].name);
      if (!same(copy.source) || !same(copy.clips)) throw new CommandError("The timeline changed while NOLGIA was listening. Ask again when the edit is standing still.");
      const ticks = (frames) => Math.round(frames * Number(look.ticks_per_frame));
      const want = clips.map((c, i) => {
        const moved = Math.abs(plan.places[i].start - c.start) >= 0.001;
        const start = moved ? ticks(plan.places[i].start) : Number(look.clips[i].start);
        return { id: copy.clips[i].id, track: plan.places[i].track, name: c.name, start, end: start + Number(look.clips[i].end) - Number(look.clips[i].start), links: copy.clips[i].links };
      });
      const moves = [];
      for (const g of groups) {
        const changed = g.clips.some((i) => want[i].track !== clips[i].track || want[i].start !== Number(look.clips[i].start));
        if (!changed) continue;
        const first = Math.min(...g.clips.map((i) => want[i].start));
        moves.push(g.clips.map((i) => ({ id: copy.clips[i].id, from: clips[i].track, to: want[i].track, start: String(want[i].start), by: String(want[i].start - first) })));
      }
      const last = Math.max(...want.map((w) => w.end), ...look.clips.map((c) => Number(c.end)));
      const far = String((Math.ceil(last / Number(look.ticks_per_frame)) + 100) * Number(look.ticks_per_frame));
      let transitions = 0;
      let elsewhere = false; // on a track of its own kind, not the planned one
      for (let done = 0; done < moves.length; ) {
        if (job.cancelled) return await stop();
        job.progress = "Moving the clips on the copy: " + done + " of " + moves.length + ".";
        const step = await host("sync_move", { copy_id: copy.copy_id, moves: moves.slice(done, done + 100), far, tracks: plan.tracks }, 300);
        if (!step.done) throw new CommandError("Premiere Pro stopped moving clips at " + done + " of " + moves.length + ".");
        transitions += step.transitions || 0;
        done += step.done;
        for (const { id, track } of step.landed || []) {
          const i = want.findIndex((w) => w.id === id);
          want[i].track = plan.places[i].track = track;
          elsewhere = true;
        }
      }
      if (elsewhere) Object.assign(out, syncAnswer(look, clips, groups, found, plan, { perFrame, left }));
      job.progress = "Checking the copy.";
      const links = [...new Map(want.filter((w) => w.links.length > 1).map((w) => [w.links.slice().sort().join(), w.links])).values()];
      const end = await host("sync_end", { copy_id: copy.copy_id, sequence_id: look.sequence_id, links }, 300);
      if (job.cancelled) return await stop();
      const wrong = sync.misplaced(want, end.clips, Number(look.ticks_per_frame));
      if (wrong) throw new CommandError("Premiere Pro did not move the clips as planned (" + wrong + ").");
      if (!end.source || !same(end.source)) throw new CommandError(look.sequence + " changed while NOLGIA was syncing its copy. Ask again when the edit is standing still.");
      Object.assign(out, { changed: true, copy: copy.copy, clips_checked: end.clips.length });
      if (transitions) {
        out.transitions_removed = transitions;
        out.notes.push((transitions === 1 ? "1 transition was" : transitions + " transitions were") + " taken off on the copy, because Premiere Pro leaves transitions behind when a clip moves.");
      }
      out.note = ["The synced clips are on a copy, " + copy.copy + ", which is open now. " + look.sequence + " is as it was."].concat(out.notes).join(" ");
      delete out.notes;
      return out;
    } catch (e) {
      throw await this.copyFailed(e, "syncing the clips", look, copy, drop);
    }
  }

  // ---- import

  downloadDir() {
    const docPath = this.snapshot.document && this.snapshot.document.path;
    if (docPath) return path.join(path.dirname(docPath), "nolgia_assets");
    return this.fallbackDir;
  }

  async do_import_asset(command, api) {
    if (command.args.film_look) return this.filmLooks(command, api);
    if (command.args.color_preset) return this.installColorPreset(command, api);
    const assetId = command.args.asset_id;
    const asset = await this.readImportAsset(api, assetId);
    const main = await this.downloadImport(api, assetId, asset);
    const result = await this.hostOrFail(
      "import",
      { path: main.path, kind: main.kind, as: command.args.as, name: main.base, asset_id: assetId },
      command
    );
    const out = Object.assign({ kind: main.kind, path: main.path }, main.compatible ? { compatible_copy: true } : {}, result);
    // A green screen or keep-me render comes with the matte it was
    // composited with (nolgia-api: matte_layer_asset_id, a grey MP4, white =
    // the person). In After Effects it comes in as its own layer right above
    // the result, set up as an alpha source (alpha from luminance, a 2 px
    // choke) and switched off, so an editor can use it as a track matte to
    // put the person over anything else. Never fails the import itself.
    if (this.app.app === "after_effects" && asset.matte_layer_asset_id && command.args.with_matte !== false) {
      try {
        const matteAsset = await this.readImportAsset(api, asset.matte_layer_asset_id);
        const matte = await this.downloadImport(api, asset.matte_layer_asset_id, matteAsset, main.base + " matte");
        const placed = await this.hostOrFail(
          "import",
          { path: matte.path, kind: matte.kind, as: command.args.as, name: matte.base, asset_id: asset.matte_layer_asset_id, matte_for: result.layer_index || null },
          command
        );
        out.matte = Object.assign({ asset_id: asset.matte_layer_asset_id, path: matte.path }, placed);
      } catch (err) {
        this.logCause("The matte of asset " + assetId + " did not come in", err);
        out.matte_error = "The result came in, but its matte layer did not: " + errorText(err).replace(/\.+$/, "") + ".";
      }
    }
    return out;
  }

  // One title, graphic or still on the timeline at an exact frame, on empty
  // track only (the host picks the track, and takes the clip out again when
  // anything else moved).
  async do_place(command, api) {
    const a = command.args;
    const asset = await this.readImportAsset(api, a.asset_id);
    const file = await this.downloadImport(api, a.asset_id, asset);
    const ext = path.extname(file.path).toLowerCase();
    if (file.kind !== "image" && ext !== ".mov" && ext !== ".mp4") {
      throw new CommandError("NOLGIA places titles, graphics and stills on the timeline: MOV, MP4 and picture files, not " + (ext || "this file") + ". Use import_asset to bring it into the project.");
    }
    const facts = picture.read(file.path);
    if (facts.sound !== false) {
      throw new CommandError(
        (facts.sound ? file.base + " has sound" : "NOLGIA cannot tell if " + file.base + " has sound") +
          ", and Premiere Pro would write that over an audio track. NOLGIA places files without sound. Use import_asset to bring it into the project, then drag it in."
      );
    }
    const placed = await this.hostOrFail(
      "place",
      { path: file.path, kind: file.kind, width: facts.width, height: facts.height, sequence: a.sequence, at: a.at, frame: a.frame, seconds: a.seconds, track: a.track },
      command
    );
    return Object.assign({ path: file.path }, placed);
  }

  async readImportAsset(api, assetId) {
    try {
      return await api.getAsset(assetId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new CommandError("NOLGIA has no asset " + assetId + " in this account.");
      }
      throw err;
    }
  }

  // Downloads one asset next to the document for import: { path, kind, base, compatible }.
  async downloadImport(api, assetId, asset, nameOverride) {
    const source = util.importSource(asset);
    const url = source.url;
    if (!url) throw new CommandError("NOLGIA did not give a download link for asset " + assetId + ".");
    const name = nameOverride || asset.display_name || assetId;
    const folder = path.join(this.downloadDir(), util.safeFilename(assetId));
    fs.mkdirSync(folder, { recursive: true });
    const temp = path.join(folder, "download.part-" + process.pid);
    try {
      let head;
      try {
        head = await api.download(url, temp);
      } catch (err) {
        if (err instanceof ApiError) throw new CommandError(withWords("Could not download the asset from NOLGIA", err), null, err);
        if (err instanceof NetworkError) throw new CommandError("Could not download the asset from NOLGIA" + inBrackets(err) + ".", null, err);
        throw err;
      }
      // The copy is an MP4 whatever the original's name says (".mov").
      let ext = util.importExtension(source.compatible ? path.parse(name).name : name, source.mimeType, head);
      if (!ext) {
        throw new CommandError(
          this.app.name + " cannot import this file type (" + (source.mimeType || "unknown") + ")."
        );
      }
      const base = util.safeFilename(path.parse(name).name, assetId);
      let finalPath = path.join(folder, base + ext);
      if (ext === ".webp") {
        // Adobe's apps do not read WebP; convert it to PNG here.
        finalPath = path.join(folder, base + ".png");
        const made = temp + ".png";
        try {
          await this.host.convertImage(temp, made, { format: "png" });
          finalPath = await keepAs(made, finalPath);
        } finally {
          fs.rmSync(made, { force: true });
        }
        ext = ".png";
      } else {
        finalPath = await keepAs(temp, finalPath);
      }
      return { path: finalPath, kind: util.IMPORT_KINDS[ext], base, compatible: Boolean(source.compatible) };
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  // ---- color presets

  // The shared Adobe LUT folder Lumetri Color reads at start: Creative for
  // the Look menu, Technical for Basic Correction's Input LUT. Per user, so
  // no administrator rights are needed.
  lutRoot() {
    if (this.env.NOLGIA_LUT_DIR) return this.env.NOLGIA_LUT_DIR;
    if (process.platform === "win32") {
      const roaming = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
      return path.join(roaming, "Adobe", "Common", "LUTs");
    }
    return path.join(os.homedir(), "Library", "Application Support", "Adobe", "Common", "LUTs");
  }

  // Install one of NOLGIA's film stocks (GET /color-presets/{slug}/cube) as
  // a .cube LUT. A camera log variant (kodak-portra-400-slog3) converts the
  // log picture to Rec.709 before the look, so it goes in Technical and is
  // set as the Input LUT; a plain look goes in Creative, under Look.
  async installColorPreset(command, api) {
    const slug = command.args.color_preset;
    let res;
    try {
      res = await api.request("GET", "/color-presets/" + encodeURIComponent(slug) + "/cube", undefined, { timeout: 60 });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new CommandError(
          "NOLGIA has no color preset named " + slug + ". The list is at " + api.baseUrl + "/color-presets; " +
            "for camera log footage add the camera's suffix: " + LOG_SUFFIXES.map((l) => "-" + l.suffix).join(", ") + "."
        );
      }
      if (err instanceof NetworkError) throw new CommandError("Could not reach NOLGIA for the color preset" + inBrackets(err) + ".", null, err);
      throw err;
    }
    const data = res.body || Buffer.alloc(0);
    if (!/^\s*LUT_3D_SIZE\s+\d+/m.test(data.slice(0, 4096).toString("utf8"))) {
      throw new CommandError("NOLGIA's answer for the color preset " + slug + " is not a .cube LUT.");
    }
    const log = LOG_SUFFIXES.find((l) => slug.endsWith("-" + l.suffix)) || null;
    const base = log ? slug.slice(0, -(log.suffix.length + 1)) : slug;
    let name = null;
    try {
      const listing = (await api.request("GET", "/color-presets", undefined, { timeout: 30 })).json() || {};
      const found = (listing.presets || []).find((p) => p && p.slug === base);
      if (found && found.name) name = String(found.name);
    } catch (err) {
      // the name is a nicety: fall back to the cube's own title
    }
    if (!name) {
      const m = /^\s*TITLE\s+"([^"]*)"/m.exec(data.slice(0, 4096).toString("utf8"));
      name = m ? m[1].replace(/^Nolgia\s+/i, "") : base;
    }
    const lut = lutFileName("NOLGIA " + name + (log ? " (" + log.name + ")" : ""), "NOLGIA " + slug);
    const folder = path.join(this.lutRoot(), log ? "Technical" : "Creative");
    fs.mkdirSync(folder, { recursive: true });
    const target = path.join(folder, lut + ".cube");
    // Write next to it, then rename, so the app never reads half a LUT. The
    // preset replaces its own older copy.
    const temp = target + ".part-" + process.pid;
    try {
      fs.writeFileSync(temp, data);
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    const where = log ? "Lumetri Color > Basic Correction > Input LUT" : "Lumetri Color > Creative > Look";
    const result = {
      imported: [lut],
      kind: "lut",
      color_preset: slug,
      lut,
      path: target,
      menu: where,
      relaunch_needed: true,
      note:
        this.app.name + " reads its LUT folders when it starts: save, quit and reopen it, then pick " + lut +
        " in " + where + (log ? " (it converts " + log.name + " footage to Rec.709 and applies the look in one step)." : "."),
    };
    if (command.args.apply_to) {
      result.applied_to = [];
      result.apply_note =
        this.app.name + "'s scripting cannot set a LUT on clips, so the LUT is installed but not applied. " +
        "After the relaunch it is one click in " + where + ".";
    }
    return result;
  }

  // ---- the shared NOLGIA film looks (core/filmlooks.js)

  // `film_look`: "all" or one look of NOLGIA's list, for `camera` (default
  // Rec.709), fetched and written into the same LUT folder as color_preset
  // (a camera's conversion in Technical, the look's own file in Creative);
  // `remove` takes the set's files out again. What the set wrote is recorded
  // in NOLGIA's Adobe folder, shared by Premiere Pro and After Effects.
  async filmLooks(command, api) {
    const record = path.join(rootDir(this.host.userData), filmlooks.RECORD_FILE);
    let result;
    try {
      if (command.args.remove) {
        // Only in the set's own folders under the LUT folder this host
        // installs into, never where the record alone says.
        result = filmlooks.remove({ record, lutRoots: [this.lutRoot()], appName: this.app.name, log: (t) => this.log(t) });
      } else {
        result = await filmlooks.install({
          api,
          lutRoot: this.lutRoot(),
          record,
          look: command.args.film_look,
          camera: command.args.camera,
          appName: this.app.name,
          log: (t) => this.log(t),
          remaining: typeof command.remaining === "function" ? () => command.remaining() : null,
        });
      }
    } catch (err) {
      if (err instanceof filmlooks.FilmLookError) throw new CommandError(err.message, err.result || null);
      throw err;
    }
    if (command.args.apply_to && !command.args.remove) {
      result.applied_to = [];
      result.apply_note =
        this.app.name + "'s scripting cannot set a LUT on clips, so the looks are installed but not applied. " +
        "After the relaunch each is one pick in the Lumetri Color menus named in `looks`.";
    }
    return result;
  }

  // ---- export

  exportDir() {
    let folder = this.env.NOLGIA_EXPORT_DIR;
    if (!folder) {
      const docs = this.host.documents || path.join(os.homedir(), "Documents");
      folder = path.join(fs.existsSync(docs) ? docs : os.homedir(), "NOLGIA exports");
    }
    return folder;
  }

  // A path in `folder` for `base` + ext that does not exist yet.
  freePath(folder, base, ext) {
    let target = path.join(folder, base + ext);
    if (!fs.existsSync(target)) return target;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    target = path.join(folder, base + "-" + stamp + ext);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(folder, base + "-" + stamp + "-" + n + ext);
    return target;
  }

  stem(filename) {
    if (filename) return util.safeFilename(path.parse(path.basename(filename)).name, "untitled");
    return util.safeFilename(path.parse(this.snapshot.document.name || "untitled").name, "untitled");
  }

  async do_export(command, api) {
    const args = command.args;
    const fmt = args.format;
    if (fmt === this.app.projectExt) return this.exportProjectCopy(command);
    if (this.app.app === "illustrator" && (fmt === "svg" || fmt === "pdf")) {
      return this.exportLocal(command, fmt);
    }
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nolgia-export-"));
    try {
      const stem = this.stem(args.filename);
      const out = await this.hostOrFail(
        "export",
        { format: fmt, frames: args.frames, target: args.target, folder, stem },
        command
      );
      const file = await waitForFile(out.path, Math.max(5, command.remaining()));
      const ext = path.extname(file).toLowerCase();
      const contentType = util.UPLOAD_TYPES[ext];
      if (!contentType) throw new CommandError(this.app.name + " wrote a " + ext + " file, which NOLGIA does not take.");
      const asset = await this.upload(api, file, contentType, {
        filename: path.basename(file),
        displayName: path.basename(file),
      });
      const result = { asset_id: asset.id, format: fmt, filename: path.basename(file) };
      for (const key of ["comp", "sequence", "artboard", "frames", "width", "height", "duration"]) {
        if (out[key] !== undefined && out[key] !== null) result[key] = out[key];
      }
      return result;
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  // SVG and PDF from Illustrator: written next to the document (or in
  // Documents/NOLGIA exports), never over another file, not uploaded.
  async exportLocal(command, fmt) {
    const args = command.args;
    const docPath = this.snapshot.document.path;
    const folder = docPath ? path.dirname(docPath) : this.exportDir();
    fs.mkdirSync(folder, { recursive: true });
    const target = this.freePath(folder, this.stem(args.filename), "." + fmt);
    const out = await this.hostOrFail("export", { format: fmt, target: args.target, file: target }, command);
    const file = await waitForFile(out.path || target, Math.max(5, command.remaining()));
    return {
      asset_id: null,
      format: fmt,
      path: file,
      filename: path.basename(file),
      note: LOCAL_ONLY_NOTE.replace("%s", fmt.toUpperCase()),
    };
  }

  // aep, prproj, ai: a copy of the project on this computer, never over a
  // file. The copy is the project as last saved; an untitled project is
  // saved into Documents/NOLGIA projects first.
  async exportProjectCopy(command) {
    const args = command.args;
    const ext = "." + this.app.projectExt;
    const info = await this.hostOrFail("project_file", {}, command);
    if (!info.path) {
      const folder = this.projectsDir();
      fs.mkdirSync(folder, { recursive: true });
      const target = args.filename
        ? this.freePath(folder, this.stem(args.filename), ext)
        : work.untitledTarget(folder, this.clock(), ext);
      const saved = await this.hostOrFail("save", { path: target }, command);
      return {
        asset_id: null,
        format: this.app.projectExt,
        path: saved.path,
        filename: path.basename(saved.path),
        note:
          "The " + this.app.projectWord + " had never been saved, so it is now saved here and stays open from this file. " +
          PROJECT_NOTE,
      };
    }
    const current = info.path;
    const currentExt = path.extname(current).slice(1).toLowerCase();
    if (!this.app.projectExts.includes(currentExt)) {
      // An image or PDF opened as a document is not a project file yet:
      // save it as one next to the source, which stays as it is.
      const target = this.freePath(
        path.dirname(current),
        args.filename ? this.stem(args.filename) : path.parse(current).name,
        ext
      );
      const saved = await this.hostOrFail("save", { path: target }, command);
      return {
        asset_id: null,
        format: this.app.projectExt,
        path: saved.path,
        filename: path.basename(saved.path),
        note:
          "The " + this.app.projectWord + " was a ." + currentExt + " file, so it is now saved as ." + this.app.projectExt +
          " next to it and stays open from that file; the ." + currentExt + " is unchanged. " + PROJECT_NOTE,
      };
    }
    const folder = path.dirname(current);
    const base = args.filename ? this.stem(args.filename) : path.parse(current).name + "-copy";
    const target = this.freePath(folder, base, ext);
    fs.copyFileSync(current, target, fs.constants.COPYFILE_EXCL);
    const out = {
      asset_id: null,
      format: this.app.projectExt,
      path: target,
      filename: path.basename(target),
      note: PROJECT_NOTE,
    };
    if (info.dirty) {
      out.note =
        "This copies the " + this.app.projectWord +
        " as last saved; the changes not saved yet are not in it (save first to include them). " +
        PROJECT_NOTE;
    }
    return out;
  }

  // ---- save and open

  // An absolute path for save and open. Relative paths are next to the
  // open document.
  resolvePath(p, mustExist = false) {
    let target = String(p).trim();
    if (target.startsWith("~")) target = path.join(os.homedir(), target.slice(1));
    if (!path.isAbsolute(target)) {
      const docPath = this.snapshot.document.path;
      if (!docPath) {
        throw new CommandError(
          "Use a full path, for example C:/Projects/shot." + this.app.projectExt + " or /Users/me/shot." +
            this.app.projectExt + "."
        );
      }
      target = path.join(path.dirname(docPath), target);
    }
    target = path.normalize(target);
    if (mustExist && !fs.existsSync(target)) throw new CommandError("There is no file at " + target + ".");
    return target;
  }

  // Save never moves the open project to another file unless save_as asks
  // for it by name: with a path, the project is saved in place and a byte
  // copy is written at the path (never over a file). A project that was
  // never saved is saved at the path (or into Documents/NOLGIA projects),
  // and stays open from there. Save As over an existing file backs that
  // file up first.
  async do_save(command) {
    const a = command.args;
    const info = await this.hostOrFail("project_file", {}, command);
    const open = info.path || null;
    const openIsProject = Boolean(open) && this.app.projectExts.includes(path.extname(open).slice(1).toLowerCase());
    if (!a.path) {
      if (open) return this.savedInPlace(await this.hostOrFail("save", {}, command), open);
      const target = work.untitledTarget(this.projectsDir(), this.clock(), "." + this.app.projectExt);
      const saved = await this.hostOrFail("save", { path: target }, command);
      return {
        path: saved.path || target,
        note:
          "The " + this.app.projectWord + " had never been saved, so it is saved in " + path.dirname(target) +
          " and stays open from that file. Tell the person where it is.",
      };
    }
    let target = this.resolvePath(a.path);
    const ext = path.extname(target).slice(1).toLowerCase();
    if (!this.app.projectExts.includes(ext)) target += "." + this.app.projectExt;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      throw new CommandError(target + " is a folder. Give a file name ending in ." + this.app.projectExt + ".");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (openIsProject && work.pathKey(target) === work.pathKey(open)) {
      return this.savedInPlace(await this.hostOrFail("save", {}, command), open);
    }
    if (a.save_as || !openIsProject) {
      // Save As, asked for by name or for a project with no project file:
      // the open project moves to the target.
      const out = {};
      if (fs.existsSync(target)) {
        out.backup_of_replaced = work.backupProject(target, this.documentsDir(), this.clock(), "replaced by Save As");
      }
      const saved = await this.hostOrFail("save", { path: target }, command);
      out.path = saved.path || target;
      out.note = open
        ? "Saved as " + out.path + ": the " + this.app.projectWord + " is now open from that file; " + open + " is as it was last saved."
        : "The " + this.app.projectWord + " is saved as " + out.path + " and stays open from that file.";
      if (out.backup_of_replaced) out.note += " The file it replaced is backed up at " + out.backup_of_replaced + ".";
      return out;
    }
    const saved = this.savedInPlace(await this.hostOrFail("save", {}, command), open);
    await waitForFile(open, 10);
    const copyTo = fs.existsSync(target)
      ? work.freePath(path.dirname(target), path.basename(target, path.extname(target)), path.extname(target))
      : target;
    work.copyNew(open, copyTo);
    saved.copy = copyTo;
    saved.note =
      "Saved in place, and a copy is at " + copyTo + (copyTo !== target ? " (" + target + " already exists, so it is not replaced)" : "") +
      ". The " + this.app.projectWord + " stays open from " + open + ". To move it to the other file instead, save with save_as: true.";
    return saved;
  }

  savedInPlace(result, open) {
    const out = Object.assign({}, result);
    out.path = out.path || open;
    if (this.app.app === "after_effects") this.work.noteSave(out.path, "save");
    return out;
  }

  async do_open(command) {
    const target = this.resolvePath(command.args.path, true);
    const check = await this.hostOrFail("open_check", { path: target }, command);
    if (check.error) throw new CommandError(check.error);
    if (check.loses_changes) {
      await this.askPerson(command, {
        title: command.requester + " wants to open another " + this.app.projectWord,
        lines: [
          "Open: " + target,
          "This " + this.app.projectWord + " has unsaved changes. Opening the other one closes it and loses them.",
        ],
        approveLabel: "Open and lose changes",
        plain: true,
      });
    }
    return this.hostOrFail("open", { path: target }, command);
  }

  // ------------------------------------------------------------------- close

  // The panel opened (its hello): a moment to look for a newer plugin.
  panelOpened() {
    if (envFlag(this.env, "NOLGIA_UPDATE_CHECK") !== false) this.updates.panelOpened();
    this.bump();
  }

  shutdown() {
    this.cancelSignIn();
    this.updates.stop();
    this.chat.reset({ forget: false });
    this.stopSnapshots();
    this.stopHelper();
    const worker = this.worker;
    if (worker) {
      this.closedReason = this.app.name + " is closing.";
      for (const pending of this.approvals.slice()) pending.settle("closed", this.closedReason);
      worker.kill();
    }
    if (this.lease) {
      this.lease.release();
      this.lease = null;
    }
  }
}

const HELPER_MISSING =
  "NOLGIA Transcripts is not running in Premiere Pro, so Premiere's own Speech to Text cannot be reached. It is a " +
  "small second plugin (UXP, Premiere Pro 25.6 or later) that comes with NOLGIA for Premiere Pro: ask the person " +
  "to click Install transcripts in the NOLGIA panel (Window > Extensions > NOLGIA), or, when it is installed, to " +
  "open Window > UXP Plugins > NOLGIA Transcripts once. Or use NOLGIA's transcription (engine \"nolgia\", " +
  "1 credit per started minute).";
const CREDITS_NOTE =
  "NOLGIA's transcription costs 1 credit per started minute of each clip. Tell the person the price and, if " +
  "they agree, send the same command again with allow_credits: true.";

// Tracks that play under a talk and are not the talk, by their own name or by
// every clip on them.
const UNDER_THE_TALK = /(^|[^a-z])(music|song|score|soundtrack|instrumental|beat|sfx|fx(?!\d)|foley|ambien(ce|t)|atmos?|room ?tone|sound (effects?|design)|whoosh|riser)s?([^a-z]|$)/i;

// Names that say somebody talks, whatever else is in them ("Jay Song
// interview.wav").
const A_VOICE = /(^|[^a-z])(voices?|vo|voice ?over|dialogu?e?|dx|interview|podcast|talk|host|guest|narrat(or|ion)|speech|lavs?|lavalier|mic)([^a-z]|$)/i;

function playsUnder(track) {
  const says = (name) => UNDER_THE_TALK.test(name) && !A_VOICE.test(name);
  if (says(track.name)) return true;
  return track.clip_names.length > 0 && track.clip_names.every((n) => says(n.replace(/_/g, " ")));
}

// A camera's own sound: a clip of the same name lies over it on a video
// track. Left whole, it would fall out of step with its picture.
function goesWithPicture(look, track) {
  const pictures = new Set(look.clips.filter((c) => c.track[0] === "V").map((c) => c.start + "|" + c.name));
  return look.clips.some((c) => c.track === track && pictures.has(c.start + "|" + c.name));
}

// Ticks in a second, the unit Premiere Pro keeps time in.
const TICKS_PER_SECOND = 254016000000;

// The clips of a sync and what moves together. Music and effects tracks stay
// unless the person names the tracks that do.
function syncGroups(look, a) {
  const named = look.tracks.map((t) => t.track);
  const missing = (a.leave_tracks || []).filter((t) => !named.includes(t));
  if (missing.length) throw new CommandError("There is no track " + missing.join(", ") + " on " + look.sequence + ".");
  const per = Number(look.ticks_per_frame);
  const clips = look.clips.map((c) => Object.assign({}, c, { start: Number(c.start) / per, end: Number(c.end) / per, in: Number(c.in || 0) / per }));
  const left = a.leave_tracks || look.tracks.filter((t) => !t.video && t.clips && playsUnder(t) && !clips.some((c) => c.track === t.track && c.links.length)).map((t) => t.track);
  const locked = look.tracks.filter((t) => t.locked).map((t) => t.track);
  const groups = sync.groupsOf(clips, { locked, left });
  if (groups.filter((g) => !g.why).length < 2) {
    const why = groups.some((g) => g.why === "locked") ? " Clips on locked tracks are not moved." : "";
    throw new CommandError("Sync needs at least two cameras or recorders with sound on " + look.sequence + "." + why + " Nothing was changed.");
  }
  return { clips, groups, left };
}

const WHY_NOT = {
  not_found: ["its sound is in none of the others", "their sound is in none of the others"],
  several: ["its sound fits more than one place, as a chorus that comes back does", "their sound fits more than one place, as a chorus that comes back does"],
  short: ["it is too short to compare", "they are too short to compare"],
  silent: ["nothing is heard on it", "nothing is heard on them"],
  off: ["it is switched off", "they are switched off"],
  no_sound: ["it has no sound", "they have no sound"],
  locked: ["its track is locked", "their tracks are locked"],
  speed: ["its speed was changed", "their speed was changed"],
  left: ["it is linked to a clip on a track that stays as it is", "they are linked to clips on a track that stays as it is"],
};

// What the sync found, for the person and the agent.
function syncAnswer(look, clips, groups, found, plan, { perFrame, left }) {
  const round = (x, d) => Number(x.toFixed(d));
  const rows = [];
  const notes = [];
  for (const g of groups) {
    if (g.why === "left" && g.tracks.every((t) => left.includes(t))) continue;
    const status = g.why || (g.reference ? "reference" : g.shift === undefined ? "not_found" : g.found && !g.found.exact ? "about" : "synced");
    const row = { name: g.name, tracks: g.tracks, start_seconds: round(g.from, 2), status };
    if (status === "synced" || status === "about") {
      const i = g.clips[0];
      row.moved_seconds = round((plan.places[i].start - clips[i].start) * perFrame, 3);
      const to = g.clips.map((k) => plan.places[k].track);
      if (to.some((t, k) => t !== g.tracks[k])) row.to_tracks = to;
      if (found.scenes.length > 1) row.scene = g.island + 1;
      if (Math.abs(g.drift || 0) > perFrame / 2) row.drift_seconds = round(g.drift, 3);
    }
    if (status === "reference" && found.scenes.length > 1) row.scene = g.island + 1;
    rows.push(row);
  }
  const names = (list) => {
    const own = [...new Set(list.map((r) => r.name))];
    return own.slice(0, 8).join(", ") + (own.length > 8 ? " and " + (own.length - 8) + " more" : "");
  };
  const by = (status) => rows.filter((r) => r.status === status);
  if (found.scenes.length > 1) notes.push("There are " + found.scenes.length + " scenes here that share no sound. Each was lined up on its own, against " + found.scenes.map((g) => g.name).join(" and ") + ".");
  for (const status of Object.keys(WHY_NOT)) {
    const list = by(status);
    if (list.length) notes.push("Not synced, because " + WHY_NOT[status][list.length === 1 ? 0 : 1] + ": " + names(list) + ".");
  }
  if (by("about").length) notes.push("Placed to about a frame, because the sound is short or far away: " + names(by("about")) + ". Check the lips there.");
  const drifting = rows.filter((r) => r.drift_seconds);
  if (drifting.length) notes.push("Their clocks run apart: by the end " + drifting.map((r) => r.name + " is " + Math.abs(r.drift_seconds) + " s too " + (r.drift_seconds > 0 ? "long" : "short")).join(", ") + ". Such a clip is in sync in its middle and off by half of that at each end.");
  const pieces = new Map();
  for (const g of groups) if (g.item && g.shift !== undefined) pieces.set(g.item, (pieces.get(g.item) || []).concat(g));
  const cut = [...pieces.values()].filter((list) => list.some((g) => Math.abs(g.origin - list[0].origin) > perFrame));
  if (cut.length) notes.push("Already cut into pieces: " + names(cut.map((list) => list[0])) + ". Each piece goes back to the time it was recorded at, so gaps that were closed are open again. Sync first, then cut.");
  const takes = sameCamera(groups);
  if (takes.length) notes.push("By their names these may come from one camera, and once synced they lie over each other: " + names(takes) + ". One camera records one thing at a time, so they are takes of the same music, not the same moment. Ask before you sync them.");
  if (plan.all) notes.push("Everything moved " + round(plan.all * perFrame, 2) + " s to the right, so nothing starts before the sequence does. Markers and captions did not move.");
  if (left.length && by("not_found").concat(by("several")).length) notes.push("If people performed to the music on " + left.join(", ") + ", send leave_tracks without it, and NOLGIA syncs to the song.");
  if (left.length) notes.push(left.join(", ") + (left.length === 1 ? " was" : " were") + " left as " + (left.length === 1 ? "it is" : "they are") + ".");
  return { changed: false, sequence: look.sequence, reference: found.scenes.length ? found.scenes[0].name : null, synced: rows.filter((r) => r.status === "synced" || r.status === "about").length, clips: rows, notes };
}

// Files with the same name but for its numbers (C0012, C0015) that share more
// than a second once they are synced.
function sameCamera(groups) {
  const kind = (g) => String(g.name).replace(/\.[^.]*$/, "").replace(/\d+/g, "#");
  const list = groups.filter((g) => g.shift !== undefined && /\d/.test(g.name));
  const shared = (g, h) => Math.min(g.to + g.shift, h.to + h.shift) - Math.max(g.from + g.shift, h.from + h.shift);
  return list.filter((g) => list.some((h) => h !== g && h.island === g.island && h.name !== g.name && kind(h) === kind(g) && shared(g, h) > 1));
}

// Gives a finished download its name. Windows does not let go of a file an
// app has open, such as a title that is on the timeline already: the same
// file is then used again, and a different one gets a number.
async function keepAs(temp, wanted) {
  try {
    fs.renameSync(temp, wanted);
    return wanted;
  } catch (err) {
    if (!["EPERM", "EACCES", "EBUSY"].includes(err.code) || !fs.existsSync(wanted)) throw err;
  }
  const { dir, name, ext } = path.parse(wanted);
  for (let n = 1; ; n++) {
    const file = n === 1 ? wanted : path.join(dir, name + " (" + n + ")" + ext);
    if (!fs.existsSync(file)) {
      fs.renameSync(temp, file);
      return file;
    }
    if (await sameFile(temp, file)) return file;
  }
}

async function sameFile(one, other) {
  const files = [one, other];
  const [a, b] = files.map((f) => fs.statSync(f).size);
  if (a !== b) return false;
  const open = [];
  try {
    for (const f of files) open.push(await fs.promises.open(f, "r"));
    const parts = files.map(() => Buffer.alloc(1024 * 1024));
    for (let at = 0; at < a; ) {
      const [x, y] = await Promise.all(open.map((h, i) => h.read(parts[i], 0, parts[i].length, at)));
      const n = Math.min(x.bytesRead, y.bytesRead);
      if (!n || parts[0].compare(parts[1], 0, n, 0, n)) return false;
      at += n;
    }
    return true;
  } finally {
    for (const h of open) await h.close();
  }
}

function leftCopy(name) {
  return "NOLGIA's half cut copy, " + name + ", is still in the project: delete it in the Project panel.";
}

// Which tracks NOLGIA listens to for the voice, and which it leaves whole.
// Without `voice_tracks`: every audio track that is on and is not music or
// effects. Without `leave_tracks`: the music and effects tracks.
function pauseTracks(look, a) {
  const used = look.tracks.filter((t) => t.clips);
  const audio = used.filter((t) => !t.video);
  const known = new Set(look.tracks.map((t) => t.track));
  for (const t of (a.voice_tracks || []).concat(a.leave_tracks || [])) {
    if (!known.has(t)) throw new CommandError("There is no track " + t + " on " + look.sequence + ".");
  }
  const under = (t) => playsUnder(t) && !goesWithPicture(look, t.track);
  const voice = a.voice_tracks || audio.filter((t) => !t.muted && !under(t)).map((t) => t.track);
  if (!voice.length || !voice.some((t) => audio.some((x) => x.track === t))) {
    throw new CommandError(
      "There is no voice to listen to on " + look.sequence + ": " +
        (audio.length ? "name the tracks people talk on (voice_tracks)." : "it has no sound.")
    );
  }
  const leave = a.leave_tracks || audio.filter((t) => under(t) && !voice.includes(t.track)).map((t) => t.track);
  const both = leave.filter((t) => voice.includes(t));
  if (both.length) throw new CommandError(both.join(", ") + " cannot be both a voice track and left alone: its pauses are what is cut.");
  return { voice, leave };
}

function unclearSound(level, tracks) {
  if (level.voice <= -70) return "NOLGIA hears no voice on " + tracks.voice.join(", ") + ". Name the tracks people talk on (voice_tracks).";
  return (
    "NOLGIA cannot tell the pauses from the talking on " + tracks.voice.join(", ") + ": something plays or hums under the voice all the time. " +
    "Name only the microphone tracks (voice_tracks), for example the recorder's and not the camera's. Nothing was changed."
  );
}

// A track left whole that now runs past everything else, in words, or null.
function overhang(clips, leave, fps) {
  const end = (list) => list.reduce((m, c) => Math.max(m, c.end), 0);
  const rest = end(clips.filter((c) => !leave.includes(c.track)));
  const long = leave.filter((t) => end(clips.filter((c) => c.track === t)) > rest);
  if (!long.length) return null;
  const seconds = Math.round(((end(clips.filter((c) => long.includes(c.track))) - rest) / fps) * 10) / 10;
  return long.join(", ") + (long.length === 1 ? " was left whole, so it runs " : " were left whole, so they run ") + seconds + " s past the end of the talk.";
}

const MISSING_FIX = {
  no_helper: HELPER_MISSING,
  engine: "Only NOLGIA's transcription was asked for.",
  no_api:
    "This Premiere Pro has no transcript scripting (it needs 25.6 or later). Update Premiere, or use NOLGIA's transcription.",
  not_found: "NOLGIA Transcripts could not find this clip in the open project.",
  no_transcript:
    "Premiere has no transcript of this clip yet. In Premiere: select the clip, then Window > Text > Transcript > " +
    "Transcribe (free, on this computer), or turn on Preferences > Transcription > Automatically transcribe video " +
    "clips on import. Premiere Pro 26.5 and later make it without the click.",
  language_pack:
    "Premiere's speech pack for this language is not installed. Premiere downloads it the first time you click " +
    "Transcribe in the Text panel.",
  transcribe_failed: "Premiere's Speech to Text did not finish this clip.",
  error: "NOLGIA Transcripts hit an error.",
};

function missingView(r, helper) {
  const entry = { clip: r.clip.name, reason: r.reason || "error", fix: MISSING_FIX[r.reason] || MISSING_FIX.error };
  if (r.error) entry.detail = String(r.error).slice(0, 300);
  if (r.reason === "no_transcript" && r.can_transcribe) entry.fix = MISSING_FIX.transcribe_failed;
  if (r.reason === "no_helper" && helper) entry.reason = "engine";
  return entry;
}

function transcriptView(clip, entry, file, withWords) {
  const view = {
    clip: clip.name,
    media: clip.path,
    engine: entry.engine,
    language: entry.language,
    timing: entry.timing,
    segments: entry.segments,
    file,
  };
  if (clip.duration) view.duration = clip.duration;
  const speakers = Array.from(new Set(entry.segments.map((s) => s.speaker).filter(Boolean)));
  if (speakers.length) view.speakers = speakers;
  const sentences = transcribe.sentencesFrom(entry.words, entry.segments);
  if (sentences) view.sentences = sentences;
  if (withWords && entry.words) view.words = entry.words;
  if (entry.made_now) view.made_now = true;
  for (const key of ["asset_id", "credits_charged"]) if (entry[key] !== undefined) view[key] = entry[key];
  return view;
}

// Commands that change the project: code, and bringing a file in.
function changesProject(command) {
  if (command.kind === "run") return true;
  return command.kind === "import_asset" && !command.args.color_preset && !command.args.film_look;
}

// Why NOLGIA cannot set a clip's Basic Correction, or null.
function matchBlocker(c) {
  if (!c.lumetri) return "it has no Lumetri Color: add one first (the Log grade workflow adds one to each clip)";
  if (c.lumetri > 1) return "it has " + c.lumetri + " Lumetri Color effects, and NOLGIA sets Basic Correction on a clip's only one";
  if ((c.missing || []).length) return "its Lumetri Color has no " + c.missing.join(", ") + " in Basic Correction";
  if ((c.keyframed || []).length) return "its " + c.keyframed.join(", ") + " " + (c.keyframed.length === 1 ? "has" : "have") + " keyframes";
  const off = refmatch.offSlider(c.values);
  if (off.length) return "Premiere Pro reads its " + off.join(", ") + ", off Basic Correction's sliders, so NOLGIA does not know that scale";
  return null;
}

function sameValues(a, b) {
  if (!a || !b) return false;
  return refmatch.NAMES.every((name) => Math.abs(a[name] - b[name]) < 1e-9);
}

function describeValues(values) {
  return refmatch.NAMES.map((name) => name + " " + values[name]).join(", ");
}

function notInTime(what, numbers) {
  return "Time ran out before clip" + (numbers.length === 1 ? " " : "s ") + numbers.join(", ") + (numbers.length === 1 ? " was " : " were ") +
    what + ". Ask again with `clips` naming " + (numbers.length === 1 ? "it." : "them.");
}

// Why something did not work, for a person to read. NOLGIA's own errors leave
// out the status number and the system's reason (core/api.js).
function errorText(err) {
  if (err instanceof NetworkError) return "NOLGIA could not be reached" + inBrackets(err);
  if (err instanceof ApiError) return answerText(err).replace(/\.$/, "");
  return String((err && err.message) || err || "unknown error").slice(0, 300);
}

function isoTime(seconds) {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// The size of a PNG from its header, or null.
function pngSize(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const head = Buffer.alloc(24);
      fs.readSync(fd, head, 0, 24, 0);
      if (head.readUInt32BE(0) !== 0x89504e47 || head.toString("latin1", 12, 16) !== "IHDR") return null;
      return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return null;
  }
}

function nolgiaError(err) {
  if (err instanceof ApiError) {
    if (err.status === 402) return new CommandError("There are not enough NOLGIA credits for this transcription.", null, err);
    return new CommandError(withWords("NOLGIA did not transcribe it", err), null, err);
  }
  if (err instanceof NetworkError) return new CommandError("Could not reach NOLGIA" + inBrackets(err) + ".", null, err);
  return err;
}

// Some app exports finish writing a moment after the script returns; wait
// until the file exists and its size holds still. Resolves the path.
async function waitForFile(file, seconds) {
  if (!file) throw new CommandError("The app did not say where it wrote the file.");
  const end = monotonic() + seconds;
  let last = -1;
  let steady = 0;
  for (;;) {
    let size = -1;
    try {
      size = fs.statSync(file).size;
    } catch (e) {
      size = -1;
    }
    if (size > 0 && size === last) {
      steady += 1;
      if (steady >= 2) return file;
    } else {
      steady = 0;
    }
    last = size;
    if (monotonic() > end) {
      if (size > 0) return file;
      throw new CommandError("The app did not write " + path.basename(file) + " in time.");
    }
    await util.sleep(150);
  }
}

module.exports = { Controller, waitForFile, PREVIEW_MAX_BYTES };
