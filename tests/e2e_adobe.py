#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 NOLGIA Inc
"""End-to-end test: the real extension in the real Adobe apps.

For each app (After Effects, Premiere Pro, Illustrator):

1. Builds the signed zxp with tools/build.js (or takes --zxp) and
   installs it with Adobe's own installer (UnifiedPluginInstallerAgent),
   removing an installed copy first (the installer skips the same version).
2. Points the plugin at the API in <user data>/NOLGIA/adobe/env.json:
   the mock from tools/mock_bridge_server.py (default), or production with
   --api prod and a token file. A fixed NOLGIA_INSTANCE_ID marks the session,
   and every command names that session, so other sessions of the same
   account are never touched. env.json is removed at the end.
3. Starts the app, waits for its session (dismissing the app's own warning
   dialogs, whose text is logged), then drives every command kind through
   POST /bridge/commands as the MCP server would, checking each result.
4. Closes the app's documents without saving and quits it.

Usage (from WSL, on Windows with a Windows Python, or on macOS):
    python3 tests/e2e_adobe.py --zxpsigncmd /path/ZXPSignCmd.exe
    python3 tests/e2e_adobe.py --api prod --token-file ~/.config/nolgia/tokens.json
    python3 tests/e2e_adobe.py --apps illustrator --workdir "/mnt/c/Users/me/Documents/NOLGIA e2e"

The work folder must be one the apps can reach. On macOS the app dialogs are
read and dismissed through System Events, which needs Accessibility access
for the terminal (System Settings > Privacy & Security > Accessibility);
without it the test runs on, but a dialog the app shows stays up. Premiere
Pro on macOS ignores AppleScript, its quit included, with or without NOLGIA
installed (seen with 26.5.2), so the test quits it through the plugin with
ExtendScript's app.quit(). Ask before running code would hold that for a
click, so there the ask check is skipped; After Effects and Illustrator run
it, and the code is shared.
"""

import argparse
import json
import math
import ntpath
import os
import random
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ADOBE = os.path.dirname(HERE)
REPO = ADOBE  # the extension is the repository's root
sys.path.insert(0, os.path.join(REPO, "tools"))

from mock_bridge_server import MockBridgeServer  # noqa: E402

TOKEN = "e2e-token"
VERSION = json.load(open(os.path.join(ADOBE, "package.json")))["version"]
CAPABILITIES = ["info", "run", "preview", "import_asset", "export", "save", "open", "dit"]
# Kinds only one app has (core/commands.js APP_KINDS).
APP_CAPABILITIES = {"premiere": ["transcribe", "grade", "grade_ref", "pauses", "sync", "place"]}
UPIA = r"C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe"
UPIA_MAC = ("/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/"
            "UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent")
APPS = {
    "after_effects": {
        "exe": r"C:\Program Files\Adobe\Adobe After Effects 2025\Support Files\AfterFX.exe",
        "process": "AfterFX",
        "title": "Adobe After Effects",
        "main_class": "AE_CApplication",
        "ext": "aep",
        "app": "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app",
        "mac_process": "After Effects",
    },
    "premiere": {
        "exe": r"C:\Program Files\Adobe\Adobe Premiere Pro 2026\Adobe Premiere Pro.exe",
        "process": "Adobe Premiere Pro",
        "title": "Adobe Premiere",
        "main_class": "Premiere Pro",
        "ext": "prproj",
        "app": "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app",
        "mac_process": "Adobe Premiere Pro 2026",
    },
    "illustrator": {
        "exe": r"C:\Program Files\Adobe\Adobe Illustrator 2026\Support Files\Contents\Windows\Illustrator.exe",
        "process": "Illustrator",
        "title": "Adobe Illustrator",
        "main_class": "illustrator",
        "ext": "ai",
        "app": "/Applications/Adobe Illustrator 2026/Adobe Illustrator.app",
        "mac_process": "Adobe Illustrator",
    },
}



def newest(path, there=os.path.exists):
    """`path` names one year's app: the newest year that is installed, or `path` itself when none is."""
    year = re.search(r"20\d\d", path).group()
    for other in range(2035, 2023, -1):
        if there(path.replace(year, str(other))):
            return path.replace(year, str(other))
    return path


# Lists, reads and presses Enter on (or closes) a process's top-level windows.
WINDOWS_PS1 = r"""
param([string]$action, [string]$proc, [long]$hwnd = 0)
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class NW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  public static List<IntPtr> Top() { var l = new List<IntPtr>(); EnumWindows((h, p) => { l.Add(h); return true; }, IntPtr.Zero); return l; }
  public static List<IntPtr> Kids(IntPtr p) { var l = new List<IntPtr>(); EnumChildWindows(p, (h, x) => { l.Add(h); return true; }, IntPtr.Zero); return l; }
  public static string Text(IntPtr h) { var s = new StringBuilder(2048); GetWindowText(h, s, 2048); return s.ToString(); }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
}
"@
$pids = @{}; Get-Process -Name $proc -ErrorAction SilentlyContinue | ForEach-Object { $pids[[uint32]$_.Id] = 1 }
foreach ($h in [NW]::Top()) {
  if (-not [NW]::IsWindowVisible($h)) { continue }
  $p = [uint32]0; [NW]::GetWindowThreadProcessId($h, [ref]$p) | Out-Null
  if (-not $pids.ContainsKey($p)) { continue }
  if ($hwnd -and [long]$h -ne $hwnd) { continue }
  $cls = [NW]::Cls($h)
  if ($action -eq "list") {
    $texts = ([NW]::Kids($h) | ForEach-Object { [NW]::Text($_) } | Where-Object { $_ }) -join " | "
    "$([long]$h)`t$cls`t$([NW]::Text($h))`t$texts"
  } elseif ($action -eq "enter") {
    [NW]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [NW]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
    [NW]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 300
    Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
  } elseif ($action -eq "close") {
    [NW]::SendMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  }
}
"""


# ---------------------------------------------------------------- platform


class Windows:
    """Runs Windows programs, from WSL or from Windows itself."""

    DIALOG = "#32770"

    def __init__(self):
        self.wsl = os.path.exists("/proc/version") and "microsoft" in open("/proc/version").read().lower()
        if not self.wsl and os.name != "nt":
            raise SystemExit("e2e_adobe.py drives the Windows apps; run it on Windows or in WSL.")
        self.ps1 = None

    def to_win(self, path):
        if not self.wsl:
            return path
        return subprocess.check_output(["wslpath", "-w", path], text=True).strip()

    def from_win(self, path):
        if not self.wsl:
            return path
        return subprocess.check_output(["wslpath", "-u", path], text=True).strip()

    def exe(self, win_path):
        return self.from_win(win_path) if self.wsl else win_path

    def env_var(self, name):
        if not self.wsl:
            return os.environ.get(name, "")
        out = subprocess.check_output(["cmd.exe", "/c", "echo %" + name + "%"], cwd="/mnt/c", text=True)
        return out.strip()

    def powershell(self, script_args, timeout=60):
        if self.ps1 is None:
            folder = self.from_win(self.env_var("TEMP")) if self.wsl else tempfile.gettempdir()
            self.ps1 = os.path.join(folder, "nolgia-e2e-windows.ps1")
            with open(self.ps1, "w", encoding="utf-8") as handle:
                handle.write(WINDOWS_PS1)
        exe = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" if self.wsl else "powershell.exe"
        cmd = [exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", self.to_win(self.ps1)] + script_args
        try:
            out = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return ""
        return out.stdout.replace("\r", "")

    def windows(self, process):
        rows = []
        for line in self.powershell(["-action", "list", "-proc", process]).splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                rows.append({"hwnd": int(parts[0]), "cls": parts[1], "title": parts[2],
                             "text": parts[3] if len(parts) > 3 else ""})
        return rows

    def press_enter(self, process, hwnd):
        self.powershell(["-action", "enter", "-proc", process, "-hwnd", str(hwnd)])

    def close(self, process, hwnd):
        self.powershell(["-action", "close", "-proc", process, "-hwnd", str(hwnd)])

    def running(self, proc):
        # The full list: a /FI filter's quotes do not survive the trip from WSL.
        exe = "/mnt/c/Windows/System32/tasklist.exe" if self.wsl else "tasklist.exe"
        out = subprocess.run([exe, "/NH", "/FO", "CSV"], stdout=subprocess.PIPE, text=True,
                             errors="replace").stdout
        return ('"%s"' % ntpath.basename(proc["exe"]).lower()) in out.lower()

    def start(self, proc):
        exe = self.exe(proc["exe"])
        subprocess.Popen([exe], cwd=os.path.dirname(exe), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def quit(self, proc):
        for w in self.windows(proc["process"]):
            if w["cls"].startswith(proc["main_class"]) or proc["title"] in w["title"]:
                # The main window's title is the document's name while one is open.
                self.close(proc["process"], w["hwnd"])

    def upia(self, action, arg):
        return subprocess.run([self.exe(UPIA), "/" + action, arg], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, errors="replace").stdout

    def user_data(self):
        return self.from_win(self.env_var("APPDATA"))

    def documents(self):
        return self.from_win(self.env_var("USERPROFILE")) + "/Documents"


# Lists the dialogs of a process (index, subrole, title, texts), or presses
# Enter on one. Needs Accessibility access for the program running it.
MAC_DIALOGS_JXA = r"""
function run(argv) {
  var se = Application("System Events"), out = [];
  var proc = se.processes.byName(argv[1]), wins = proc.windows();
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i], sub = "";
    try { sub = w.subrole(); } catch (e) {}
    if (sub !== "AXDialog" && sub !== "AXSystemDialog") continue;
    if (argv[0] === "enter") {
      if (String(i) !== argv[2]) continue;
      proc.frontmost = true; delay(0.3); se.keyCode(36); continue;
    }
    var texts = [];
    try { texts = w.staticTexts.value(); } catch (e) {}
    out.push([i, sub, w.name() || "", texts.join(" | ")].join("\t"));
  }
  return out.join("\n");
}
"""


class Mac:
    """Runs the macOS apps. Paths are the same on both sides."""

    DIALOG = "AXDialog"

    def __init__(self):
        self.warned = False

    def to_win(self, path):
        return path

    def from_win(self, path):
        return path

    def _dialogs(self, args):
        # The callers name the Windows process; System Events knows the macOS one.
        args[1] = next((p["mac_process"] for p in APPS.values() if p["process"] == args[1]), args[1])
        try:
            out = subprocess.run(["osascript", "-l", "JavaScript", "-e", MAC_DIALOGS_JXA] + args,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            # An app that froze, or a macOS permission prompt nobody answered.
            print("     System Events did not answer in 30 s", flush=True)
            return ""
        if out.returncode and not self.warned:
            self.warned = True
            print("     cannot read app dialogs (System Events): %s" % out.stderr.strip()[-200:], flush=True)
        return out.stdout if out.returncode == 0 else ""

    def windows(self, process):
        rows = []
        for line in self._dialogs(["list", process]).splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                rows.append({"hwnd": int(parts[0]), "cls": "AXDialog", "title": parts[2],
                             "text": parts[3] if len(parts) > 3 else ""})
        return rows

    def press_enter(self, process, hwnd):
        self._dialogs(["enter", process, str(hwnd)])

    def running(self, proc):
        return subprocess.run(["pgrep", "-x", proc["mac_process"]], stdout=subprocess.DEVNULL).returncode == 0

    def start(self, proc):
        subprocess.run(["open", "-a", proc["app"]], check=True)

    def quit(self, proc):
        name = os.path.splitext(os.path.basename(proc["app"]))[0]
        try:
            # Blocks while the app asks something (a dialog), so a short wait.
            subprocess.run(["osascript", "-e", 'tell application "%s" to quit' % name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=15)
        except subprocess.TimeoutExpired:
            pass

    def upia(self, action, arg):
        return subprocess.run([UPIA_MAC, "--" + action, arg], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, errors="replace").stdout

    def user_data(self):
        return os.path.expanduser("~/Library/Application Support")

    def documents(self):
        return os.path.expanduser("~/Documents")


# ---------------------------------------------------------------- fixtures


def make_png(width=64, height=36, colour=(255, 106, 26), pixel=None):
    """A flat colour, or pixel(x, y) -> (r, g, b) at each pixel."""
    if pixel is None:
        raw = b"".join(b"\x00" + bytes(colour) * width for _ in range(height))
    else:
        raw = b"".join(b"\x00" + b"".join(bytes(pixel(x, y)) for x in range(width)) for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def png_size(data):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    return struct.unpack(">II", data[16:24])


def jpeg_or_png_size(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return png_size(data)
    assert data[:3] == b"\xff\xd8\xff", "not a PNG or JPEG"
    i = 2
    while i < len(data):
        marker, length = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
        if 0xC0 <= marker <= 0xC3:
            h, w = struct.unpack(">HH", data[i + 5:i + 9])
            return w, h
        i += 2 + length
    raise AssertionError("no JPEG size")


def make_wav(path, seconds=2, rate=48000):
    import math
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        frames = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / rate)))
                          for i in range(int(seconds * rate)))
        out.writeframes(frames)


# ------------------------------------------------------------------ caller


class Caller:
    """What the MCP server does: queue a command for one session and wait."""

    def __init__(self, root, token, mock=None):
        self.root = root.rstrip("/")
        self.token = token
        self.mock = mock
        self.session_id = None
        self.app = None
        self.assets = []

    def http(self, method, path, body=None, raw=False, auth=True, url=None, headers=None, tries=4):
        """One request. A TLS handshake that times out never reached the
        server, so it is retried."""
        for attempt in range(tries):
            try:
                return self._http(method, path, body, raw, auth, url, headers)
            except urllib.error.URLError as err:
                if attempt == tries - 1 or "handshake" not in str(err.reason):
                    raise
                time.sleep(2)

    def _http(self, method, path, body=None, raw=False, auth=True, url=None, headers=None):
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        req = urllib.request.Request(url or self.root + path, data=data, method=method, headers=headers or {})
        if auth:
            req.add_header("Authorization", "Bearer " + self.token)
        if body is not None and not isinstance(body, bytes):
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                payload = resp.read()
                return resp.status, (payload if raw else (json.loads(payload) if payload else None))
        except urllib.error.HTTPError as err:
            payload = err.read()
            try:
                return err.code, json.loads(payload) if payload else None
            except ValueError:
                return err.code, payload

    def sessions(self):
        status, data = self.http("GET", "/v1/bridge/sessions")
        assert status == 200, (status, data)
        return data["sessions"]

    def command(self, kind, args=None, timeout=180):
        body = {"app": self.app, "session_id": self.session_id, "kind": kind, "args": args or {},
                "timeout_seconds": timeout}
        status, cmd = self.http("POST", "/v1/bridge/commands", body)
        assert status == 201, "enqueue %s: %s %s" % (kind, status, cmd)
        end = time.time() + timeout + 30
        while cmd["status"] in ("queued", "running") and time.time() < end:
            status, cmd = self.http("GET", "/v1/bridge/commands/%s?wait=25" % cmd["id"])
            assert status == 200, (status, cmd)
        aid = (cmd.get("result") or {}).get("asset_id")
        if aid:
            self.assets.append(aid)
        return cmd

    def ok(self, kind, args=None, timeout=180):
        cmd = self.command(kind, args, timeout)
        assert cmd["status"] == "succeeded", "%s %s: %s" % (kind, cmd["status"], cmd.get("error"))
        return cmd["result"]

    def fails(self, kind, args, text):
        cmd = self.command(kind, args)
        assert cmd["status"] == "failed", "expected %s to fail, got %s" % (kind, cmd["status"])
        assert text in (cmd.get("error") or ""), "error %r does not mention %r" % (cmd.get("error"), text)
        return cmd

    def asset_bytes(self, asset_id):
        if self.mock:
            status, data = self.http("GET", "/mock/assets/%s/bytes" % asset_id, raw=True, auth=False)
            assert status == 200, status
            return data
        status, asset = self.http("GET", "/v1/assets/%s" % asset_id)
        assert status == 200, (status, asset)
        status, data = self.http("GET", "", raw=True, auth=False, url=asset["signed_url"])
        assert status == 200, status
        return data

    def upload(self, filename, content_type, data, matte_layer=None):
        """An asset for import_asset, as the person's own library would hold it."""
        if self.mock:
            extra = "&matte_layer_asset_id=%s" % matte_layer if matte_layer else ""
            status, asset = self.http(
                "POST", "/mock/assets?filename=%s&content_type=%s%s" % (
                    urllib.parse.quote(filename), urllib.parse.quote(content_type), extra), data, auth=False)
            assert status == 201, asset
            return asset["id"]
        status, slot = self.http("POST", "/v1/assets/uploads", {
            "filename": filename, "content_type": content_type, "size_bytes": len(data),
            "display_name": "NOLGIA e2e " + filename, "tags": ["nolgia-e2e"]})
        assert status == 201, (status, slot)
        status, _ = self.http("PUT", "", data, raw=True, auth=False, url=slot["upload_url"],
                              headers={"Content-Type": content_type})
        assert status in (200, 201), status
        status, asset = self.http("POST", "/v1/assets/uploads/%s/complete" % slot["upload_id"])
        assert status == 200, (status, asset)
        self.assets.append(asset["id"])
        return asset["id"]

    def trash_assets(self):
        if self.mock:
            return 0
        n = 0
        for aid in self.assets:
            status, _ = self.http("DELETE", "/v1/assets/%s" % aid)
            n += status in (200, 204)
        return n


# ------------------------------------------------------------------ runner


class Checks:
    def __init__(self):
        self.results = []

    def check(self, app, name, fn):
        started = time.time()
        try:
            fn()
        except Exception as err:  # report and keep going
            self.results.append((app, name, False, "%s: %s" % (type(err).__name__, err)))
            print("FAIL %-12s %-46s %5.1fs  %s: %s" % (app, name, time.time() - started, type(err).__name__,
                                                     str(err)[:600]), flush=True)
            return False
        self.results.append((app, name, True, ""))
        print("PASS %-12s %-46s %5.1fs" % (app, name, time.time() - started), flush=True)
        return True

    def skip(self, app, name, reason):
        self.results.append((app, name, None, reason))
        print("SKIP %-12s %-46s        %s" % (app, name, reason), flush=True)


def build_and_install(win, opts):
    zxp = opts.zxp
    if not zxp:
        tool = opts.zxpsigncmd or os.environ.get("ZXPSIGNCMD")
        assert tool, "pass --zxpsigncmd (Adobe's ZXPSignCmd) or --zxp"
        out = subprocess.run(["node", os.path.join(ADOBE, "tools", "build.js"), "--zxpsigncmd", tool],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        assert out.returncode == 0, out.stdout[-2000:]
        zxp = os.path.join(ADOBE, "dist", "nolgia-adobe-%s.zxp" % VERSION)
    staged = os.path.join(opts.workdir, os.path.basename(zxp))
    shutil.copyfile(zxp, staged)
    win.upia("remove", "NOLGIA")
    out = win.upia("install", win.to_win(staged))
    assert "Installation Successful" in out, out[-1500:]
    return staged


def env_file(win):
    return os.path.join(win.user_data(), "NOLGIA", "adobe", "env.json")


def wait_for_session(win, caller, app, instance_id, proc, timeout=300):
    """Dismiss the app's startup dialogs until our session is live."""
    end = time.time() + timeout
    seen = set()
    while time.time() < end:
        for w in win.windows(proc["process"]):
            if w["cls"] == win.DIALOG:
                if w["hwnd"] not in seen:
                    print("     dialog in %s: %s %s" % (app, w["title"], w["text"][:200]), flush=True)
                    seen.add(w["hwnd"])
                win.press_enter(proc["process"], w["hwnd"])
        for s in caller.sessions():
            if s["instance_id"] == instance_id and s["app"] == app and s["app_version"]:
                return s
        time.sleep(3)
    raise AssertionError("no %s session within %d s" % (app, timeout))


def quit_app(win, caller, app, proc, timeout=120, close_documents=True, via_plugin=False):
    if close_documents:
        try:
            caller.command("run", {"code": CLOSE_DOCUMENTS[app]}, timeout=30)
        except Exception:
            pass
    if via_plugin:
        # The app quits while the command runs, so it never answers.
        try:
            caller.command("run", {"code": "app.quit()"}, timeout=15)
        except Exception:
            pass
    end = time.time() + timeout
    while time.time() < end and win.running(proc):
        for w in win.windows(proc["process"]):
            if w["cls"] == win.DIALOG:
                win.press_enter(proc["process"], w["hwnd"])
        win.quit(proc)
        time.sleep(4)
    return not win.running(proc)


# -------------------------------------------------------------- the checks


def run_app(app, win, caller, checks, opts, api_url, token):
    proc = APPS[app]
    quits_via_plugin = isinstance(win, Mac) and app == "premiere"
    work = os.path.join(opts.workdir, app)
    shutil.rmtree(work, ignore_errors=True)  # a fresh folder: the plugin never overwrites files
    os.makedirs(work, exist_ok=True)
    wwork = win.to_win(work).replace("\\", "/")
    instance_id = "nolgia-e2e-" + app
    env = {"NOLGIA_TOKEN": token, "NOLGIA_API_URL": api_url, "NOLGIA_BRIDGE_AUTOCONNECT": "1",
           "NOLGIA_ASK_BEFORE_RUN": "0", "NOLGIA_ALLOW_AGENT": "1", "NOLGIA_INSTANCE_ID": instance_id,
           "NOLGIA_EXPORT_DIR": win.to_win(os.path.join(work, "exports")),
           "NOLGIA_PROJECTS_DIR": win.to_win(os.path.join(work, "projects"))}
    path = env_file(win)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(env, handle)
    caller.app = app
    win.start(proc)
    session = {}

    def connects():
        session.update(wait_for_session(win, caller, app, instance_id, proc))
        caller.session_id = session["id"]
        assert session["capabilities"] == CAPABILITIES + APP_CAPABILITIES.get(app, []), session["capabilities"]
        assert session["plugin_version"] == VERSION
        assert session["allow_agent"] is True
        assert session["machine_name"]

    if not checks.check(app, "starts with the app and connects", connects):
        quit_app(win, caller, app, proc)
        return

    png = make_png()
    wav = os.path.join(work, "tone.wav")
    make_wav(wav)
    still = os.path.join(work, "plate.png")
    with open(still, "wb") as handle:
        handle.write(make_png(640, 360, (40, 120, 220)))
    wstill = win.to_win(still).replace("\\", "/")

    try:
        checks.check(app, "info with nothing open", lambda: _info_empty(caller, app))
        checks.check(app, "run builds a test document", lambda: _build(caller, app, wwork, wstill))
        if app == "after_effects":
            checks.check(app, "an untitled project is saved into NOLGIA projects before NOLGIA changes it",
                         lambda: _untitled_saved(caller, win, work))
        checks.check(app, "run: value, stdout, stderr", lambda: _run_values(caller))
        checks.check(app, "run: errors carry the line", lambda: _run_error(caller))
        checks.check(app, "run: a loop that never ends stops itself, and the app goes on", lambda: _endless(caller))
        checks.check(app, "run: other languages refused", lambda: _other_language(caller))
        checks.check(app, "info describes the document", lambda: _info_full(caller, app))
        checks.check(app, "preview uploads a still", lambda: _preview(caller, app))
        checks.check(app, "preview of something missing fails", lambda: caller.fails(
            "preview", {"camera": "No Such Thing"}, "There is no"))
        if app == "premiere":
            checks.check(app, "grade inspect reads each clip's camera and leaves nothing behind",
                         lambda: _grade_inspect(caller))
            checks.check(app, "grade_ref matches a clip to a picture on Lumetri Basic Correction",
                         lambda: _grade_ref(caller, win, work))
            checks.check(app, "pauses are cut on a checked copy, and the sequence stays as it was",
                         lambda: _pauses(caller, win, work))
            checks.check(app, "sync lines a recorder up with a camera on a checked copy, and the sequence stays as it was",
                         lambda: _sync(caller, win, work))
            checks.check(app, "place puts a still on a free track, at its frame, and covers nothing",
                         lambda: _place(caller, png))
        checks.check(app, "import_asset brings in an image", lambda: _import(caller, app, png))
        if app == "premiere":
            checks.check(app, "import_asset brings in audio", lambda: _import_audio(caller, wav))
        if app == "after_effects" and caller.mock and shutil.which("ffmpeg"):
            checks.check(app, "import_asset brings a keep-me result's matte as its own layer",
                         lambda: _import_matte_layer(caller, work))
        for fmt in {"after_effects": ["png", "mp4"], "premiere": ["png", "mp4"], "illustrator": ["png"]}[app]:
            checks.check(app, "export %s uploads it" % fmt, lambda fmt=fmt: _export_media(caller, app, fmt))
        if app == "illustrator":
            for fmt in ("svg", "pdf"):
                checks.check(app, "export %s stays on this computer" % fmt,
                             lambda fmt=fmt: _export_local(caller, win, fmt))
        checks.check(app, "save to a path, then save", lambda: _save(caller, win, app, work))
        checks.check(app, "export %s copies the project" % proc["ext"],
                     lambda: _export_project(caller, win, proc["ext"]))
        if app == "after_effects":
            checks.check(app, "a change is backed up first and saved in place after",
                         lambda: _change_saved(caller, win, work))
            checks.check(app, "a failed run leaves no undo group open", lambda: _undo_closed(caller))
            checks.check(app, "info gives the scope: selection, work area, playhead", lambda: _scope(caller))
        checks.check(app, "open a saved file", lambda: _open(caller, win, app, work))
        close = CLOSE_DOCUMENTS[app]
        if quits_via_plugin:
            # Nothing answers Premiere's "save changes?" when it quits here (see
            # the top), so its project is closed without asking.
            close = "app.project.closeDocument(0, 0); true"
        checks.check(app, "close documents without saving", lambda: caller.ok("run", {"code": close}))
        if quits_via_plugin:
            checks.skip(app, "ask before running code: nobody there",
                        "Premiere quits through the plugin on macOS (see the top); checked in the other apps")
        else:
            checks.check(app, "ask before running code: nobody there", lambda: _ask(caller, app))
    finally:
        closed = quit_app(win, caller, app, proc, close_documents=False, via_plugin=quits_via_plugin)
        checks.check(app, "quits cleanly", lambda: _assert(closed, "%s did not quit" % app))
        reset_settings(win, app)
        try:
            os.remove(path)
        except OSError:
            pass


def _assert(cond, message):
    assert cond, message


def _info_empty(caller, app):
    if app == "after_effects":
        res = caller.ok("info")
        assert res["app"] == "after_effects" and res["app_version"]
        assert res["document"]["name"] == ""
    elif app == "premiere":
        cmd = caller.command("info")
        # Premiere's Home screen has no project yet.
        assert cmd["status"] == "succeeded" or "no project open" in (cmd.get("error") or ""), cmd
    else:
        res = caller.ok("info")
        assert res["document"]["name"] == "" and res["documents"] == []


BUILD = {
    "after_effects": """
var c = app.project.items.addComp("E2E Comp", 1280, 720, 1, 4, 24);
c.layers.addSolid([1, 0.42, 0.1], "E2E Solid", 640, 360, 1);
var t = c.layers.addText("NOLGIA"); t.property("Position").setValue([640, 360]);
c.openInViewer(); c.time = 1;
result = {comp: c.name, layers: c.numLayers};
""",
    "premiere": """
var ok = app.newProject(%(project)s);
app.project.importFiles([%(still)s], true, app.project.rootItem, false);
var items = [];
for (var i = 0; i < app.project.rootItem.children.numItems; i++) items.push(app.project.rootItem.children[i]);
var seq = app.project.createNewSequenceFromClips("E2E Sequence", items, app.project.rootItem);
result = {project: app.project.name, sequence: seq ? seq.name : null};
""",
    "illustrator": """
var d = app.documents.add(DocumentColorSpace.RGB, 800, 600);
var r = d.pathItems.rectangle(500, 100, 600, 400);
var c = new RGBColor(); c.red = 255; c.green = 106; c.blue = 26; r.fillColor = c; r.stroked = false;
d.artboards.add([900, 600, 1300, 300]); d.artboards[1].name = "Second";
result = {document: d.name, artboards: d.artboards.length};
""",
}


def _build(caller, app, wwork, wstill):
    code = BUILD[app]
    if app == "premiere":
        code = code % {"project": json.dumps(wwork + "/e2e.prproj"), "still": json.dumps(wstill)}
    res = caller.ok("run", {"code": code}, timeout=120)["value"]
    if app == "after_effects":
        assert res == {"comp": "E2E Comp", "layers": 2}, res
    elif app == "premiere":
        assert res == {"project": "e2e.prproj", "sequence": "E2E Sequence"}, res
    else:
        assert res["artboards"] == 2, res


def _grade_inspect(caller):
    """The test sequence's one clip is a still of one flat colour: no log is named anywhere, its picture is read
    from a temporary sequence, and a flat colour can be either, so NOLGIA asks. The temporary sequence and its
    bin are gone after, and the test sequence is still the open one."""
    res = caller.ok("grade", {"action": "inspect"}, timeout=120)
    assert res["sequence"] == "E2E Sequence" and [c["clip"] for c in res["clips"]] == [1], res
    clip = res["clips"][0]
    assert clip["camera_sure"] is False and clip["camera_measured"]["verdict"] == "unclear", clip
    assert clip["camera_ask"].startswith("Which is clip 1"), clip
    left = caller.ok("run", {"code": (
        "var n = 0; var r = app.project.rootItem;"
        "for (var i = 0; i < r.children.numItems; i++) if (r.children[i].name.indexOf('NOLGIA camera check') === 0) n++;"
        "result = {bins: n, sequences: app.project.sequences.numSequences, active: app.project.activeSequence.name};")})
    assert left["value"] == {"bins": 0, "sequences": 1, "active": "E2E Sequence"}, left
    caller.fails("grade", {"action": "apply"}, "does not grade here")


def _pauses(caller, win, work):
    """A voice track of three tones with two pauses, over the still: find changes nothing, cut makes one copy
    that is shorter by both pauses, and the test sequence is the open one again after."""
    path = os.path.join(work, "talk.wav")
    rate = 48000
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        for seconds, level in ((1, 9000), (1.5, 3), (1, 9000), (2, 3), (1, 9000)):
            handle.writeframes(b"".join(
                struct.pack("<h", int(level * math.sin(2 * math.pi * 300 * i / rate))) for i in range(int(rate * seconds))))
    name = "E2E Talk"
    caller.ok("run", {"code": (
        "app.project.importFiles([%s], true, app.project.rootItem, false); var it = null; var r = app.project.rootItem;"
        "for (var i = 0; i < r.children.numItems; i++) if (r.children[i].name === 'talk.wav') it = r.children[i];"
        "app.project.createNewSequenceFromClips(%s, [it], r); result = true;"
    ) % (json.dumps(win.to_win(path).replace("\\", "/")), json.dumps(name))})
    found = caller.ok("pauses", {"sequence": name}, timeout=120)
    assert found["changed"] is False and found["pauses"] == 2, found
    assert abs(found["removed_seconds"] - 2.9) < 0.2, found
    cut = caller.ok("pauses", {"action": "cut", "sequence": name}, timeout=120)
    assert cut["changed"] is True and cut["copy"] == name + ", pauses cut" and cut["clips_checked"] == 3, cut
    left = caller.ok("run", {"code": (
        "var n = {}; for (var i = app.project.sequences.numSequences - 1; i >= 0; i--) { var s = app.project.sequences[i];"
        "n[s.name] = s.audioTracks[0].clips.numItems; if (s.name.indexOf(%s) === 0) app.project.deleteSequence(s); }"
        "app.project.openSequence(app.project.sequences[0].sequenceID); n.active = app.project.activeSequence.name; result = n;"
    ) % json.dumps(name)})["value"]
    assert left == {"E2E Sequence": 0, name: 1, name + ", pauses cut": 3, "active": "E2E Sequence"}, left


def _sync(caller, win, work):
    """A recorder that started 1.2 s (30 frames of 25) after a camera, both laid at frame 0: find says where it
    belongs and changes nothing, sync moves it on one copy, and the test sequence is the open one again after."""
    rate, rnd = 48000, random.Random(7)
    room, low = [], 0.0
    while len(room) < 12 * rate:
        long, loud, soft = int(rate * rnd.uniform(0.08, 0.28)), rnd.uniform(0.1, 0.5), rnd.uniform(0.3, 0.9)
        for i in range(long):
            low = soft * low + (1 - soft) * rnd.uniform(-1, 1)
            room.append(int(32000 * max(-1, min(1, 3 * loud * math.sin(math.pi * i / long) * low))))
        room += [0] * int(rate * rnd.uniform(0.02, 0.09))
    files = []
    for name, sound in (("e2e-camera.wav", room), ("e2e-recorder.wav", room[int(1.2 * rate):int(10.2 * rate)])):
        files.append(os.path.join(work, name))
        with wave.open(files[-1], "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(rate)
            handle.writeframes(struct.pack("<%dh" % len(sound), *sound))
    name = "E2E Shoot"
    caller.ok("run", {"code": (
        "app.project.importFiles(%s, true, app.project.rootItem, false); var r = app.project.rootItem, it = {};"
        "for (var i = 0; i < r.children.numItems; i++) it[r.children[i].name] = r.children[i];"
        "var s = app.project.createNewSequenceFromClips(%s, [it['e2e-camera.wav']], r);"
        "s.audioTracks[1].overwriteClip(it['e2e-recorder.wav'], 0); result = s.audioTracks[1].clips.numItems;"
    ) % (json.dumps([win.to_win(f).replace("\\", "/") for f in files]), json.dumps(name))})
    starts = ("var n = {}; for (var i = app.project.sequences.numSequences - 1; i >= 0; i--) { var s = app.project.sequences[i];"
              "if (s.name.indexOf(%s) !== 0) continue; var c = []; for (var t = 0; t < s.audioTracks.numTracks; t++)"
              "for (var k = 0; k < s.audioTracks[t].clips.numItems; k++) { var a = s.audioTracks[t].clips[k];"
              "c.push(a.name + ' ' + Math.round(a.start.seconds * 1000)); } n[s.name] = c.sort(); }") % json.dumps(name)
    apart = {name: ["e2e-camera.wav 0", "e2e-recorder.wav 0"]}
    found = caller.ok("sync", {"sequence": name}, timeout=120)
    assert found["changed"] is False, found
    assert caller.ok("run", {"code": starts + "result = n;"})["value"] == apart, found
    done = caller.ok("sync", {"action": "sync", "sequence": name}, timeout=120)
    assert done["changed"] is True and done["copy"] == name + ", synced", done
    left = caller.ok("run", {"code": starts + (
        "for (var j = app.project.sequences.numSequences - 1; j >= 0; j--)"
        "if (app.project.sequences[j].name.indexOf(%s) === 0) app.project.deleteSequence(app.project.sequences[j]);"
        "app.project.openSequence(app.project.sequences[0].sequenceID); n.active = app.project.activeSequence.name; result = n;"
    ) % json.dumps(name)})["value"]
    camera, recorder = (int(x.split()[1]) for x in left.pop(name + ", synced"))
    assert abs(recorder - camera - 1200) <= 21 and min(camera, recorder) == 0, (camera, recorder)
    assert left == dict(apart, active="E2E Sequence"), left


def _place(caller, png):
    """Two stills at the same frame: the second goes on a track above the first. Both are taken out again."""
    clips = ("var s = app.project.activeSequence, n = []; for (var t = 0; t < s.videoTracks.numTracks; t++)"
             "for (var i = 0; i < s.videoTracks[t].clips.numItems; i++) { var c = s.videoTracks[t].clips[i];"
             "n.push('V' + (t + 1) + ' ' + c.name + ' ' + c.start.ticks + ' ' + c.end.ticks); } result = n;")
    before = caller.ok("run", {"code": clips})["value"]
    asset_id = caller.upload("e2e-title.png", "image/png", png)
    first = caller.ok("place", {"asset_id": asset_id, "frame": 5, "seconds": 0.5})
    second = caller.ok("place", {"asset_id": asset_id, "frame": 5, "seconds": 0.5})
    assert first["start_frame"] == second["start_frame"] == 5, (first, second)
    assert int(second["track"][1:]) > int(first["track"][1:]), (first, second)
    caller.fails("place", {"asset_id": asset_id, "frame": 5, "track": first["track"]}, "never covers a clip")
    left = caller.ok("run", {"code": (
        "var q = app.project.activeSequence; for (var t = 0; t < q.videoTracks.numTracks; t++)"
        "for (var i = q.videoTracks[t].clips.numItems - 1; i >= 0; i--)"
        "if (q.videoTracks[t].clips[i].name === 'e2e-title.png') q.videoTracks[t].clips[i].remove(false, false);" + clips)})["value"]
    assert left == before, (before, left)


def _match_pictures(work, win):
    """A plate with a gradient and colour, and the same plate brighter and warmer: (plate, reference) as Windows
    paths."""
    def plate(x, y):
        t = x / 639.0
        s = y / 359.0
        return (int(30 + 150 * t), int(40 + 140 * t * (0.6 + 0.4 * s)), int(60 + 120 * s))

    def warmer(x, y):
        r, g, b = plate(x, y)
        return (min(255, int(r * 1.25 + 18)), min(255, int(g * 1.12 + 10)), min(255, int(b * 0.9 + 4)))

    paths = []
    for name, pixel in (("match-plate.png", plate), ("match-ref.png", warmer)):
        path = os.path.join(work, name)
        with open(path, "wb") as handle:
            handle.write(make_png(640, 360, pixel=pixel))
        paths.append(win.to_win(path).replace("\\", "/"))
    return paths


GRADE_REF_SETUP = """
var bin = app.project.rootItem.createBin("E2E match");
app.project.importFiles([%(plate)s], true, bin, false);
var seq = app.project.createNewSequenceFromClips("E2E Match", [bin.children[0]], bin);
app.project.openSequence(seq.sequenceID);
app.enableQE();
var q = qe.project.getActiveSequence();
q.getVideoTrackAt(0).getItemAt(0).addVideoEffect(qe.project.getVideoEffectByName("Lumetri Color"));
var n = 0; var comps = seq.videoTracks[0].clips[0].components;
for (var i = 0; i < comps.numItems; i++) if (comps[i].displayName === "Lumetri Color") n++;
result = {sequence: app.project.activeSequence.name, lumetri: n};
"""

GRADE_REF_READ = """
var names = ["Exposure", "Contrast", "Highlights", "Shadows", "Whites", "Blacks", "Temperature", "Tint", "Saturation"];
var seq = app.project.activeSequence; var comps = seq.videoTracks[0].clips[0].components; var out = {};
for (var i = 0; i < comps.numItems; i++) if (comps[i].displayName === "Lumetri Color") {
  var props = comps[i].properties;
  for (var k = 0; k < props.numItems; k++) {
    var name = props[k].displayName;
    for (var j = 0; j < names.length; j++) if (names[j] === name && !out.hasOwnProperty(name)) out[name] = props[k].getValue();
  }
}
var muted = 0; for (var t = 0; t < seq.videoTracks.numTracks; t++) if (seq.videoTracks[t].isMuted()) muted++;
result = {values: out, muted: muted};
"""

GRADE_REF_CLEANUP = """
var r = app.project.rootItem; var removed = 0;
for (var i = app.project.sequences.numSequences - 1; i >= 0; i--) {
  if (app.project.sequences[i].name === "E2E Match") { app.project.deleteSequence(app.project.sequences[i]); removed++; }
}
for (var j = r.children.numItems - 1; j >= 0; j--) if (r.children[j].name === "E2E match") r.children[j].deleteBin();
for (var k = 0; k < app.project.sequences.numSequences; k++) {
  if (app.project.sequences[k].name === "E2E Sequence") app.project.openSequence(app.project.sequences[k].sequenceID);
}
result = {removed: removed, sequences: app.project.sequences.numSequences, active: app.project.activeSequence.name};
"""


def _grade_ref(caller, win, work):
    """A clip with a Lumetri Color of its own, on a sequence of its own, matched to a brighter and warmer picture of
    itself. Premiere takes the values, the clip measures closer, the answer's values are the ones in Effect Controls,
    no track is left off, and the sequence and its bin are removed after."""
    plate, ref = _match_pictures(work, win)
    made = caller.ok("run", {"code": GRADE_REF_SETUP % {"plate": json.dumps(plate)}})
    assert made["value"] == {"sequence": "E2E Match", "lumetri": 1}, made
    try:
        look = caller.ok("grade_ref", {"action": "inspect", "reference": ref}, timeout=120)
        assert [c["clip"] for c in look["clips"]] == [1] and look["clips"][0]["values"]["Saturation"] == 100, look
        assert look["clips"][0]["gap"]["tone"] > 0.03, look
        out = caller.ok("grade_ref", {"reference": ref}, timeout=600)
        clip = out["clips"][0]
        assert "problem" not in clip and clip["closer"] is True, clip
        assert clip["after"]["gap"]["tone"] < clip["before"]["gap"]["tone"], clip
        assert clip["after"]["values"]["Exposure"] > 0, clip
        assert "tracks_left_off" not in out, out
        read = caller.ok("run", {"code": GRADE_REF_READ})["value"]
        for name, value in clip["after"]["values"].items():
            assert abs(read["values"][name] - value) < 0.02, (name, read, clip["after"])
        assert read["muted"] == 0, read
    finally:
        left = caller.ok("run", {"code": GRADE_REF_CLEANUP})
    assert left["value"] == {"removed": 1, "sequences": 1, "active": "E2E Sequence"}, left


def _run_values(caller):
    res = caller.ok("run", {"code": 'print("out", 1); console.error("err"); $.writeln("w"); 20 + 22'})
    # (After Effects also says where it saved the project: saved, backups.)
    got = {k: res[k] for k in ("value", "stdout", "stderr")}
    assert got == {"value": 42, "stdout": "out 1\nw\n", "stderr": "err\n"}, res
    res = caller.ok("run", {"code": "if (true) { return {nested: [1, 'two', null]}; }"})
    assert res["value"] == {"nested": [1, "two", None]}, res


def _run_error(caller):
    cmd = caller.fails("run", {"code": 'print("before");\nvar x = 1;\nnull.foo;'}, "on line 3")
    assert "> 3 | null.foo;" in cmd["error"], cmd["error"]
    assert cmd["result"]["stdout"] == "before\n", cmd["result"]


def _endless(caller):
    """Each kind of loop, with a 2 s limit: the app is free again soon after, and keeps what ran before."""
    for loop in ("while (true) {}", "for (;;) ;", "do { n++; } while (n > 0);"):
        started = time.time()
        cmd = caller.fails("run", {"code": 'var n = 1; print("before"); ' + loop, "timeout_seconds": 2}, "2 s")
        took = time.time() - started
        assert 1.5 < took < 12, (loop, took)
        assert cmd["result"]["stdout"] == "before\n", cmd["result"]
        assert caller.ok("run", {"code": "1 + 1"})["value"] == 2


def _other_language(caller):
    """The API may refuse the command itself (it knows each app's language);
    otherwise the plugin does."""
    body = {"app": caller.app, "session_id": caller.session_id, "kind": "run",
            "args": {"code": "print(1)", "language": "python"}, "timeout_seconds": 30}
    status, data = caller.http("POST", "/v1/bridge/commands", body)
    if status == 201:
        while data["status"] in ("queued", "running"):
            status, data = caller.http("GET", "/v1/bridge/commands/%s?wait=25" % data["id"])
        assert data["status"] == "failed" and "runs ExtendScript only" in data["error"], data
    else:
        assert status in (400, 422) and "extendscript" in json.dumps(data).lower(), (status, data)


def _info_full(caller, app):
    res = caller.ok("info")
    assert res["app"] == app
    if app == "after_effects":
        comp = res["active_comp"]
        assert comp["name"] == "E2E Comp" and comp["width"] == 1280 and comp["frame_rate"] == 24, comp
        assert comp["frames"] == 96 and comp["current_frame"] == 24, comp
        assert [l["type"] for l in comp["layer_list"]] == ["text", "solid"], comp["layer_list"]
    elif app == "premiere":
        seq = res["active_sequence"]
        assert seq["name"] == "E2E Sequence" and seq["width"] == 640, seq
        assert seq["in_frame"] is None and seq["video_track_list"][0]["clips"] == 1, seq
        assert res["document"]["name"] == "e2e.prproj", res["document"]
    else:
        assert [a["name"] for a in res["artboards"]] == ["Artboard 1", "Second"], res["artboards"]
        assert res["counts"]["paths"] == 1 and res["document"]["dirty"] is True, res


def _preview(caller, app):
    res = caller.ok("preview", {"width": 640})
    data = caller.asset_bytes(res["asset_id"])
    assert jpeg_or_png_size(data) == (res["width"], res["height"]), (res, jpeg_or_png_size(data))
    assert res["width"] == 640, res
    if app == "after_effects":
        # The 1280 px comp renders at Half for 640 wide (not at Full, then
        # scaled), and its own resolution comes back afterwards.
        assert res["rendered"] == {"width": 640, "height": 360, "resolution_factor": 2}, res
        own = caller.ok("run", {"code": "app.project.activeItem.resolutionFactor"})["value"]
        assert own == [1, 1], own
    target = {"after_effects": {"comp": "E2E Comp", "frame": 12},
              "premiere": {"sequence": "E2E Sequence", "frame": 12},
              "illustrator": {"artboard": 2}}[app]
    res = caller.ok("preview", target)
    data = caller.asset_bytes(res["asset_id"])
    assert jpeg_or_png_size(data) == (res["width"], res["height"]), res
    if app == "illustrator":
        assert res["artboard"] == "Second", res
    else:
        assert res["frame"] == 12, res


def _import(caller, app, png):
    asset_id = caller.upload("e2e-import.png", "image/png", png)
    args = {"asset_id": asset_id}
    if app == "after_effects":
        args["as"] = "layer"
    res = caller.ok("import_asset", args)
    assert res["kind"] == "image" and res["imported"], res
    if app == "after_effects":
        assert res["comp"] == "E2E Comp" and res["layer_index"] == 1, res
    if app == "illustrator":
        assert res["type"] == "RasterItem" and res["layer"] == "NOLGIA imports", res
    if app == "after_effects":
        # A footage item (not only a comp) can be previewed.
        shot = caller.ok("preview", {"comp": res["imported"][0]})
        assert shot["source"] == res["imported"][0] and jpeg_or_png_size(caller.asset_bytes(shot["asset_id"])) == (64, 36), shot


def _import_matte_layer(caller, work):
    """A green screen or keep-me result (nolgia-api #1423) names its matte
    layer; After Effects brings both in, the matte right above the result,
    read as alpha (Shift Channels, alpha from luminance; Simple Choker 2 px)
    and switched off."""
    def clip(name, vf):
        path = os.path.join(work, name)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=24:d=1",
                        "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", path], check=True)
        with open(path, "rb") as handle:
            return handle.read()
    matte = caller.upload("Walk matte.mp4", "video/mp4", clip("e2e-matte.mp4", "drawbox=x=120:y=30:w=80:h=150:color=white:t=fill"))
    result = caller.upload("Walk.mp4", "video/mp4", clip("e2e-keep.mp4", "drawbox=x=0:y=0:w=320:h=180:color=0x305080:t=fill"), matte_layer=matte)
    res = caller.ok("import_asset", {"asset_id": result, "as": "layer"})
    assert res["kind"] == "video" and res["matte"]["asset_id"] == matte and res["matte"]["matte_layer"] is True, res
    probe = caller.ok("run", {"code": (
        "var c = app.project.activeItem; var m = c.layer(1); var r = c.layer(2);"
        "var fx = m.property('ADBE Effect Parade');"
        "({matte: m.name, enabled: m.enabled, effects: [fx.property(1).matchName, fx.property(2).matchName],"
        " alpha_from: fx.property(1).property(1).value, choke: fx.property(2).property(2).value, result: r.name})")})["value"]
    assert probe["matte"].endswith("matte") and probe["enabled"] is False, probe
    assert probe["effects"] == ["ADBE Shift Channels", "ADBE Simple Choker"] and probe["alpha_from"] == 5 and probe["choke"] == 2, probe
    assert probe["result"].startswith("Walk"), probe


def _import_audio(caller, wav):
    with open(wav, "rb") as handle:
        asset_id = caller.upload("e2e-tone.wav", "audio/wav", handle.read())
    res = caller.ok("import_asset", {"asset_id": asset_id})
    assert res["kind"] == "audio" and res["bin"] == "NOLGIA imports", res


def _export_media(caller, app, fmt):
    args = {"format": fmt, "filename": "e2e-" + fmt}
    if fmt == "mp4":
        args["frames"] = "0-23"
    res = caller.ok("export", args, timeout=600)
    data = caller.asset_bytes(res["asset_id"])
    if fmt == "png":
        w, h = png_size(data)
        assert (w, h) == (res["width"], res["height"]), res
    else:
        assert data[4:8] == b"ftyp", data[:16]
        assert res["frames"] == [0, 23], res
    assert res["filename"] == "e2e-%s.%s" % (fmt, fmt) or res["filename"].startswith("e2e-" + fmt), res


def _export_local(caller, win, fmt):
    res = caller.ok("export", {"format": fmt, "filename": "e2e-" + fmt})
    assert res["asset_id"] is None and res["path"].lower().endswith("e2e-%s.%s" % (fmt, fmt)), res
    with open(win.from_win(res["path"]), "rb") as handle:
        head = handle.read(200)
    assert (b"<svg" in head) if fmt == "svg" else head.startswith(b"%PDF"), head[:40]


def _save(caller, win, app, work):
    """save with a path saves in place and writes a copy there (the open
    document stays on its file); save_as moves it. A document with no
    project file yet (Illustrator's untitled one) is saved at the path."""
    ext = APPS[app]["ext"]
    target = win.to_win(os.path.join(work, "e2e-saved"))
    before = caller.ok("info")["document"].get("path")
    res = caller.ok("save", {"path": target})
    written = res.get("copy") or res["path"]
    assert written.lower().endswith("e2e-saved." + ext), res
    assert os.path.isfile(win.from_win(written)), res
    if before:
        assert res["path"].lower() == before.lower() and res["copy"], (before, res)
    moved = caller.ok("save", {"path": target, "save_as": True})
    assert moved["path"].lower().endswith("e2e-saved." + ext), moved
    assert caller.ok("save")["path"] == moved["path"]


def _export_project(caller, win, ext):
    res = caller.ok("export", {"format": ext})
    assert res["asset_id"] is None and res["path"].lower().endswith("e2e-saved-copy." + ext), res
    assert os.path.isfile(win.from_win(res["path"])), res


def _open(caller, win, app, work):
    ext = APPS[app]["ext"]
    target = win.to_win(os.path.join(work, "e2e-saved." + ext))
    res = caller.ok("open", {"path": target}, timeout=120)
    assert res["path"].lower() == target.lower(), res
    caller.fails("open", {"path": win.to_win(os.path.join(work, "missing." + ext))}, "There is no file at")


def _untitled_saved(caller, win, work):
    res = caller.ok("info")
    path = res["document"].get("path") or ""
    folder = win.to_win(os.path.join(work, "projects"))
    assert path.lower().startswith(folder.lower()) and os.path.basename(path.replace("\\", "/")).startswith("Untitled "), res["document"]
    assert res["document"]["dirty"] is False, res["document"]
    assert res["nolgia_work"]["last"]["open_now"] is True, res["nolgia_work"]


def _change_saved(caller, win, work):
    """The project moved to e2e-saved.aep (save_as): NOLGIA's first change to
    it backs it up (a byte copy into NOLGIA backups next to it), then saves it
    in place; the project stays on its file."""
    project = caller.ok("info")["document"]["path"]
    with open(win.from_win(project), "rb") as handle:
        on_disk = handle.read()
    res = caller.ok("run", {"code": 'app.project.activeItem.layers.addSolid([0, 0.5, 1], "E2E Change", 64, 64, 1); 1'})
    assert res["saved"]["path"].lower() == project.lower(), res
    backups = res["backups"]
    assert len(backups) == 1 and "NOLGIA backups" in backups[0], res
    with open(win.from_win(backups[0]), "rb") as handle:
        assert handle.read() == on_disk, "the backup is the project before the change"
    info = caller.ok("info")
    assert info["document"]["path"].lower() == project.lower() and info["document"]["dirty"] is False, info["document"]
    again = caller.ok("run", {"code": 'app.project.activeItem.layer("E2E Change").remove(); 1'})
    assert "backups" not in again and again["saved"]["path"].lower() == project.lower(), again


def _undo_closed(caller):
    cmd = caller.fails("run", {"code": 'app.beginUndoGroup("E2E open group");\nnull.foo;'}, "on line 2")
    assert "[NOLGIA] The code left 1 undo group open; NOLGIA closed it." in cmd["result"]["stderr"], cmd["result"]
    assert caller.ok("run", {"code": "1"})["value"] == 1


def _scope(caller):
    comp = caller.ok("info")["active_comp"]
    scope = comp["scope"]
    assert scope["playhead_frame"] == comp["current_frame"], scope
    assert scope["work_area_is_whole_comp"] is True and scope["selected_layers"] == comp["selected_layers"], scope
    assert isinstance(scope["layers_under_playhead"], list) and scope["layers_under_playhead"], scope


CLOSE_DOCUMENTS = {
    "after_effects": "app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); true",
    "premiere": "true",
    "illustrator": "while (app.documents.length) app.documents[0].close(SaveOptions.DONOTSAVECHANGES); true",
}


def _ask(caller, app):
    """Turn on Ask before running code the way the panel does (an event to
    the NOLGIA service, here sent from ExtendScript), then check that code
    waits for a person and does not run when nobody approves it. Clicking
    Approve or Deny needs a person; the unit tests cover those."""
    code = ('var lib = new ExternalObject("lib:PlugPlugExternalObject"); var e = new CSXSEvent(); '
            'e.type = "com.nolgia.adobe.action"; '
            'e.data = \'{"action":"set","name":"ask_before_run","value":true}\'; e.dispatch(); true')
    caller.ok("run", {"code": code})
    time.sleep(1.5)
    name = {"after_effects": "After Effects", "premiere": "Premiere Pro", "illustrator": "Illustrator"}[app]
    cmd = caller.command("run", {"code": "alert('this must not run')"}, timeout=8)
    assert cmd["status"] == "failed", cmd
    assert cmd["error"] == "Nobody approved this in %s in time, so it did not run." % name, cmd["error"]


def reset_settings(win, app):
    """Put Ask before running code back to off in the app's own settings."""
    path = os.path.join(win.user_data(), "NOLGIA", "adobe", app, "settings.json")
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        data["ask_before_run"] = False
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2)
    except (OSError, ValueError):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--apps", default="after_effects,premiere,illustrator")
    parser.add_argument("--api", choices=("mock", "prod"), default="mock")
    parser.add_argument("--api-url", default="https://api.nolgia.ai/v1")
    parser.add_argument("--token-file", default=os.path.expanduser("~/.config/nolgia/tokens.json"),
                        help="JSON with access_token, for --api prod (never printed)")
    parser.add_argument("--zxpsigncmd", default=None)
    parser.add_argument("--zxp", default=None, help="install this zxp instead of building one")
    parser.add_argument("--no-install", action="store_true", help="use the extension already installed")
    parser.add_argument("--workdir", default=None, help="a folder the apps can reach")
    parser.add_argument("--keep-assets", action="store_true", help="prod: leave the test assets in the library")
    parser.add_argument("--report", default=None, help="write the results as JSON here")
    opts = parser.parse_args()

    win = Mac() if sys.platform == "darwin" else Windows()
    mac = isinstance(win, Mac)
    for proc in APPS.values():
        found = newest(proc["app"]) if mac else newest(proc["exe"], lambda path: os.path.exists(win.exe(path)))
        if mac:
            proc["mac_process"] = re.sub(r"20\d\d", re.search(r"20\d\d", found).group(), proc["mac_process"])
        proc["app" if mac else "exe"] = found
    if not opts.workdir:
        docs = win.documents()
        opts.workdir = os.path.join(docs, "NOLGIA e2e")
    opts.workdir = os.path.abspath(opts.workdir)
    os.makedirs(opts.workdir, exist_ok=True)
    print("work folder: %s" % opts.workdir, flush=True)
    checks = Checks()
    started = time.time()

    server = None
    if opts.api == "mock":
        server = MockBridgeServer(host="127.0.0.1", tokens=(TOKEN,)).start()
        caller = Caller(server.root_url, TOKEN, mock=server)
        api_url, token = server.base_url, TOKEN
    else:
        with open(os.path.expanduser(opts.token_file), encoding="utf-8") as handle:
            token = json.load(handle)["access_token"]
        api_url = opts.api_url
        caller = Caller(api_url[:-3] if api_url.endswith("/v1") else api_url, token)

    try:
        if not opts.no_install:
            if not checks.check("all", "build and install the signed zxp", lambda: build_and_install(win, opts)):
                return finish(checks, started, opts)
        for app in [a.strip() for a in opts.apps.split(",") if a.strip()]:
            run_app(app, win, caller, checks, opts, api_url, token)
    finally:
        if server is not None:
            server.stop()
        elif not opts.keep_assets:
            print("trashed %d test assets" % caller.trash_assets(), flush=True)
    return finish(checks, started, opts)


def finish(checks, started, opts):
    passed = sum(1 for r in checks.results if r[2] is True)
    failed = [r for r in checks.results if r[2] is False]
    skipped = sum(1 for r in checks.results if r[2] is None)
    print("\n%d passed, %d failed, %d skipped in %.0f s" % (passed, len(failed), skipped, time.time() - started),
          flush=True)
    if opts.report:
        with open(opts.report, "w", encoding="utf-8") as handle:
            json.dump([{"app": a, "check": n, "ok": ok, "error": e} for a, n, ok, e in checks.results], handle,
                      indent=1)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
