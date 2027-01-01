// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// HTTP client for the NOLGIA API (Node's http and https only).
//
// The bearer token is sent only to the API itself, never to the signed
// storage URLs that uploads and downloads go through.

"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const { URL } = require("url");

const { PLUGIN_VERSION, DEFAULT_API_URL } = require("./index");

// An ended sign in, for the connection and the chat alike. A 401 says NOLGIA
// does not take the sign in, never why, so it is never called expired.
const SIGN_IN_REFUSED = "NOLGIA did not accept your sign in. Sign in again.";
const SIGN_IN_EXPIRED = "Your NOLGIA sign in expired. Sign in again."; // its own end time has passed

// The API answered with an error status. `message` is for the log: it has
// the status number. A person reads answerText(err) or withWords(..., err),
// which leave it out.
class ApiError extends Error {
  constructor(status, { title = "", detail = "", code = "", retryAfter = null, body = null } = {}) {
    super("");
    this.name = "ApiError";
    this.status = status;
    this.title = title || "";
    this.detail = detail || "";
    this.code = code || "";
    this.retryAfter = retryAfter;
    this.body = body;
    this.message = this.describe();
  }

  describe() {
    return "NOLGIA answered " + this.status + ": " + (this.detail || this.title || "no details");
  }

  // What NOLGIA said, for a person to read, without its full stop, or "". The
  // title is the web's own name for the status ("Bad Gateway") and a storage
  // error's detail is a page of code: a person gets neither.
  words() {
    const text = String(this.detail).trim();
    return text.startsWith("<") ? "" : text.replace(/\.+$/, "");
  }
}

// The token is missing, expired or revoked (401).
class Unauthorized extends ApiError {
  constructor(status, fields) {
    super(status, fields);
    this.name = "Unauthorized";
  }
}

// NOLGIA could not be reached (DNS, TCP, TLS or a timeout). `message` is the
// system's own reason ("ENOTFOUND getaddrinfo ENOTFOUND api.nolgia.ai"). It is
// for the log; a person reads plainReason(err).
class NetworkError extends Error {
  constructor(message) {
    super(message);
    this.name = "NetworkError";
  }
}

// The system's reason in plain words: the first family whose words appear in
// it, case aside. A reason with none of them is left out, never shown raw. The
// same words as the Blender and DaVinci Resolve plugins' (core/api.py there),
// with Node's names for the errors.
const PLAIN_REASONS = [
  [["getaddrinfo", "enotfound", "eai_again", "enetunreach", "enetdown", "ehostunreach", "eaddrnotavail"], "this computer is not online"],
  [["timed out", "timeout", "etimedout"], "no answer in time"],
  [["econnrefused"], "the connection was refused"],
  [["econnreset", "econnaborted", "epipe", "socket hang up", "aborted"], "the connection broke"],
  [["certificate", "cert_", "_cert", "ssl", "tls", "eproto"], "the secure connection could not be checked"],
];

// Why NOLGIA could not be reached, in plain words, or null.
function plainReason(err) {
  const text = String((err && err.message) || "").toLowerCase();
  for (const [words, plain] of PLAIN_REASONS) {
    if (words.some((word) => text.includes(word))) return plain;
  }
  return null;
}

// The plain reason to put behind "Cannot reach NOLGIA", or "".
function inBrackets(err) {
  const reason = plainReason(err);
  return reason ? " (" + reason + ")" : "";
}

// `sentence` and what NOLGIA said about it: "NOLGIA did not take the file: it
// is too large." or only "NOLGIA did not take the file.".
function withWords(sentence, err) {
  const words = err.words();
  return words ? sentence + ": " + words + "." : sentence + ".";
}

// What an ApiError says to a person: NOLGIA's words, no status number.
function answerText(err) {
  const words = err.words();
  if (words) return "NOLGIA answered: " + words + ".";
  if (err.status >= 500) return "NOLGIA is having trouble. Try again in a moment.";
  return "NOLGIA did not accept the request.";
}

function normalizeBaseUrl(url) {
  url = String(url || DEFAULT_API_URL).trim().replace(/\/+$/, "");
  if (!url.endsWith("/v1")) url += "/v1";
  return url;
}

function retryAfter(headers) {
  const value = headers ? headers["retry-after"] : undefined;
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) ? Math.max(0, n) : null;
}

function networkReason(err) {
  return (err && (err.code ? err.code + " " + (err.message || "") : err.message)) || String(err);
}

function apiError(status, headers, raw) {
  let data = {};
  try {
    data = raw && raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch (e) {
    data = {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
  const title = String(data.title || "");
  // The device token poll carries its OAuth error in `title` (RFC 7807);
  // other endpoints use `code`. Accept `error` too, like the CLI.
  let code = String(data.code || data.error || "");
  if (!code && title && !title.includes(" ") && title.toLowerCase() === title) code = title;
  const Cls = status === 401 ? Unauthorized : ApiError;
  return new Cls(status, {
    title,
    detail: String(data.detail || data.error_description || ""),
    code,
    retryAfter: retryAfter(headers),
    body: data,
  });
}

// One HTTP exchange. Resolves {status, headers, body: Buffer}; rejects with
// NetworkError. `body` may be a Buffer, a string, or {stream, length}.
function exchange(url, { method = "GET", headers = {}, body = null, timeout = 30, sink = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(new NetworkError("bad URL " + url));
      return;
    }
    if (signal && signal.aborted) {
      reject(new NetworkError("aborted"));
      return;
    }
    const mod = target.protocol === "https:" ? https : http;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof NetworkError || err instanceof ApiError ? err : new NetworkError(networkReason(err)));
    };
    const req = mod.request(
      target,
      { method, headers, timeout: timeout * 1000 },
      (res) => {
        const chunks = [];
        let size = 0;
        let sinkError = null;
        res.on("data", (chunk) => {
          if (sinkError) return;
          if (sink && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              sink.write(chunk);
            } catch (err) {
              sinkError = err;
              fail(err);
              req.destroy();
            }
            return;
          }
          size += chunk.length;
          if (size <= 1 << 22) chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on("error", fail);
      }
    );
    req.on("timeout", () => req.destroy(new NetworkError("timed out after " + timeout + " s")));
    req.on("error", fail);
    if (signal) {
      const onAbort = () => req.destroy(new NetworkError("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    if (body && body.stream) {
      body.stream.on("error", fail);
      body.stream.pipe(req);
    } else {
      req.end(body || undefined);
    }
  });
}

class ApiClient {
  constructor({ baseUrl = null, token = null, userAgent = null, timeout = 30 } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.timeout = timeout;
    this.userAgent = userAgent || "nolgia-adobe/" + PLUGIN_VERSION;
  }

  // Send a JSON request to the API. Resolves {status, headers, body, json()};
  // rejects with Unauthorized on 401, ApiError on other 4xx/5xx and
  // NetworkError when the API cannot be reached.
  async request(method, path, body = undefined, { query = null, timeout = null, auth = true, signal = null } = {}) {
    let url = this.baseUrl + path;
    if (query) url += "?" + new URLSearchParams(query).toString();
    const headers = { Accept: "application/json", "User-Agent": this.userAgent };
    let data = null;
    if (body !== undefined && body !== null) {
      data = Buffer.from(JSON.stringify(body), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(data.length);
    } else if (method === "POST" || method === "PUT" || method === "PATCH") {
      data = Buffer.alloc(0); // Content-Length: 0; Google's front end refuses a POST without it
      headers["Content-Length"] = "0";
    }
    if (auth && this.token) headers.Authorization = "Bearer " + this.token;
    const res = await exchange(url, { method, headers, body: data, timeout: timeout || this.timeout, signal });
    if (res.status >= 400) throw apiError(res.status, res.headers, res.body);
    res.json = () => (res.body && res.body.length ? JSON.parse(res.body.toString("utf8")) : null);
    return res;
  }

  // ------------------------------------------------------------ device login

  async startDeviceAuth(clientId, scope = null) {
    const body = { client_id: clientId };
    if (scope) body.scope = scope;
    return (await this.request("POST", "/auth/device", body, { auth: false })).json();
  }

  // One poll. Resolves the token response, or rejects with an ApiError whose
  // `code` is the OAuth error (authorization_pending, slow_down, ...).
  async pollDeviceToken(clientId, deviceCode) {
    const body = { client_id: clientId, device_code: deviceCode };
    return (await this.request("POST", "/auth/device/token", body, { auth: false })).json();
  }

  async getMe() {
    return (await this.request("GET", "/me")).json() || {};
  }

  // GET /desktop-apps: NOLGIA's plugins catalog (public, no sign in), with
  // each app's published plugin version (core/update.js).
  async listDesktopApps() {
    return (await this.request("GET", "/desktop-apps", undefined, { auth: false, timeout: 15 })).json() || {};
  }

  // ------------------------------------------------------------------ bridge

  async registerSession(payload) {
    return (await this.request("POST", "/bridge/sessions", payload)).json() || {};
  }

  async deleteSession(sessionId, timeout = 5) {
    await this.request("DELETE", "/bridge/sessions/" + encodeURIComponent(sessionId), undefined, { timeout });
  }

  // Long poll. Resolves the command (the API answers it bare), or null on
  // 204. 404 (unknown session) and 409 session_disconnected reject with an
  // ApiError: both mean register again.
  async nextCommand(sessionId, wait = 25, signal = null) {
    wait = Math.max(0, Math.min(25, Math.trunc(wait)));
    const res = await this.request("GET", "/bridge/sessions/" + encodeURIComponent(sessionId) + "/next", undefined, {
      query: { wait },
      timeout: wait + 20,
      signal,
    });
    if (res.status === 204 || !res.body || !res.body.length) return null;
    const data = res.json() || {};
    const command = data.command && typeof data.command === "object" ? data.command : data;
    return command.id ? command : null;
  }

  async postResult(commandId, body) {
    return this.request("POST", "/bridge/commands/" + encodeURIComponent(commandId) + "/result", body);
  }

  // ------------------------------------------------------------------- agent
  //
  // The panel's chat goes to the person's NOLGIA Agent through the same
  // routes nolgia.ai's chat uses: a message goes in, a pending reply row
  // comes back, and the reply is read until it settles.

  // GET /agent: the person's NOLGIA Agent, or null when none is set up (404).
  async getAgent() {
    try {
      return (await this.request("GET", "/agent")).json() || null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  // GET /agent/models: the brains and what a turn costs on each.
  async listAgentModels() {
    const data = (await this.request("GET", "/agent/models")).json() || {};
    return Array.isArray(data.models) ? data.models : [];
  }

  // POST /agent/wake: start waking a sleeping agent early.
  async wakeAgent() {
    return (await this.request("POST", "/agent/wake")).json() || null;
  }

  // POST /agent/messages. Resolves {user_message_id, agent_message_id?, session_id, session?}.
  async submitAgentMessage(body) {
    return (await this.request("POST", "/agent/messages", body)).json() || {};
  }

  // GET /agent/messages: one session's transcript, oldest first.
  async listAgentMessages(sessionId, { since = null, limit = 200 } = {}) {
    const query = { session_id: sessionId, limit: String(limit) };
    if (since) query.since = since;
    const data = (await this.request("GET", "/agent/messages", undefined, { query })).json() || {};
    return Array.isArray(data.messages) ? data.messages : [];
  }

  async getAgentMessage(messageId) {
    return (await this.request("GET", "/agent/messages/" + encodeURIComponent(messageId))).json();
  }

  // GET /agent/steps: the live steps of the session's turn in flight (the
  // commands and tools the Agent runs on its own computer), oldest first.
  // An Agent without the step feed answers 404: no steps.
  async listAgentSteps(sessionId, { since = null, limit = 100 } = {}) {
    const query = { session_id: sessionId, limit: String(limit) };
    if (since) query.since = since;
    try {
      const data = (await this.request("GET", "/agent/steps", undefined, { query })).json() || {};
      return Array.isArray(data.steps) ? data.steps : [];
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return [];
      throw err;
    }
  }

  // POST /agent/sessions: a new chat, pinned to this app (`app`).
  async createAgentSession(body) {
    return (await this.request("POST", "/agent/sessions", body)).json() || {};
  }

  async getAgentSession(sessionId) {
    return (await this.request("GET", "/agent/sessions/" + encodeURIComponent(sessionId))).json();
  }

  // POST /agent/sessions/{id}/interrupt: stop the session's running turn.
  async interruptAgentSession(sessionId) {
    return (await this.request("POST", "/agent/sessions/" + encodeURIComponent(sessionId) + "/interrupt")).json() || {};
  }

  // ------------------------------------------------------------------ assets

  async getAsset(assetId) {
    return (await this.request("GET", "/assets/" + encodeURIComponent(assetId))).json();
  }

  // Transcribe a video or audio asset (1 credit per started minute). The API
  // answers when it is done, which can take a minute or two; a 409 means a
  // run is already going, so read it with getTranscription.
  async transcribeAsset(assetId, language = null) {
    const body = language ? { language } : {};
    return (
      await this.request("POST", "/assets/" + encodeURIComponent(assetId) + "/transcription", body, { timeout: 290 })
    ).json();
  }

  async getTranscription(assetId) {
    return (await this.request("GET", "/assets/" + encodeURIComponent(assetId) + "/transcription")).json();
  }

  // Upload a file as a NOLGIA asset. Resolves the completed asset.
  async uploadFile(filePath, contentType, { displayName = null, tags = null, filename = null } = {}) {
    const size = fs.statSync(filePath).size;
    const body = {
      filename: filename || require("path").basename(filePath),
      content_type: contentType,
      size_bytes: size,
    };
    if (displayName) body.display_name = String(displayName).slice(0, 200);
    if (tags) body.tags = tags;
    const slot = (await this.request("POST", "/assets/uploads", body)).json();
    await this.putFile(slot.upload_url, filePath, contentType, size);
    return (await this.request("POST", "/assets/uploads/" + encodeURIComponent(slot.upload_id) + "/complete")).json();
  }

  async putFile(url, filePath, contentType, size) {
    const headers = { "Content-Type": contentType, "Content-Length": String(size) };
    const res = await exchange(url, {
      method: "PUT",
      headers,
      body: { stream: fs.createReadStream(filePath), length: size },
      timeout: Math.max(this.timeout, 300),
    });
    if (res.status >= 400) {
      throw new ApiError(res.status, { title: "Upload failed", detail: res.body.toString("utf8").slice(0, 500) });
    }
  }

  // Download a signed URL to destPath (never with the bearer). Resolves the
  // file's first 64 bytes.
  async download(url, destPath, { maxBytes = null, redirects = 5 } = {}) {
    const tmp = destPath + ".part";
    let current = url;
    try {
      for (let hop = 0; ; hop++) {
        const out = fs.createWriteStream(tmp);
        let copied = 0;
        const sink = {
          write(chunk) {
            copied += chunk.length;
            if (maxBytes && copied > maxBytes) {
              throw new ApiError(413, { title: "Too large", detail: "The file is too large to import." });
            }
            out.write(chunk);
          },
        };
        let res;
        try {
          res = await exchange(current, {
            headers: { "User-Agent": this.userAgent },
            timeout: Math.max(this.timeout, 300),
            sink,
          });
        } finally {
          await new Promise((resolve) => out.end(resolve));
        }
        if (res.status >= 300 && res.status < 400 && res.headers.location && hop < redirects) {
          current = new URL(res.headers.location, current).toString();
          continue;
        }
        if (res.status >= 400) {
          throw new ApiError(res.status, { title: "Download failed", detail: res.body.toString("utf8").slice(0, 500) });
        }
        break;
      }
      fs.renameSync(tmp, destPath);
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (e) {
        // ignore
      }
    }
    const fd = fs.openSync(destPath, "r");
    try {
      const head = Buffer.alloc(64);
      const n = fs.readSync(fd, head, 0, 64, 0);
      return head.slice(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }
}

module.exports = {
  ApiClient,
  ApiError,
  Unauthorized,
  NetworkError,
  SIGN_IN_REFUSED,
  SIGN_IN_EXPIRED,
  plainReason,
  inBrackets,
  withWords,
  answerText,
  normalizeBaseUrl,
  exchange,
};
