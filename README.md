# NOLGIA for After Effects, Premiere Pro and Illustrator

NOLGIA's plugin for After Effects, Premiere Pro and Illustrator. It connects the app on your computer to
NOLGIA, so NOLGIA Agent can look at your project, make changes in it, render
previews and move files between the app and your NOLGIA library. Since 0.2.0
the NOLGIA panel has a chat: type what you want done in the app and NOLGIA
Agent does it right there. You can also use Claude, Cursor, Codex or another
agent with NOLGIA connected, through NOLGIA's MCP server.

```
the panel's chat -----------------> api.nolgia.ai --> your NOLGIA Agent (works in this app through the plugin)
your agent --MCP--> mcp.nolgia.ai --> api.nolgia.ai <--(the plugin connects out)-- the app on your computer
```

The plugin always connects out to NOLGIA; nothing connects in to your
computer. It only takes commands while you are signed in and have it switched
on, and it lists every command it runs.

One extension for all three apps (a CEP extension). It has two
parts: an invisible part that starts with the app and keeps the connection to
NOLGIA, and the NOLGIA panel, which shows what it is doing and holds the
switches. Closing the panel does not disconnect.

## Install and use

1. Get `nolgia-adobe-<version>.zxp` from [nolgia.ai/plugins](https://nolgia.ai/plugins)
   (or the [releases](https://github.com/nolgiainc/nolgia-adobe/releases) here).
2. Quit After Effects, Premiere Pro and Illustrator, then install it with
   Adobe's own installer. On Windows:

   ```bat
   "C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe" /install nolgia-adobe-0.3.1.zxp
   ```

   On macOS the same tool is
   `/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent --install nolgia-adobe-0.3.1.zxp`.
   The installer skips a version that is already installed: to reinstall the
   same version, remove it first (`/remove NOLGIA`). The package is signed, so
   no debug setting is needed.
3. Start the app and open Window > Extensions > NOLGIA.
   For transcripts in Premiere Pro (`transcribe`, below), click Install
   transcripts in the panel once: Adobe's installer adds NOLGIA Transcripts,
   a small UXP plugin that comes inside the extension (Premiere Pro 25.6 or
   later). If the panel does not show it running within a minute, open
   Window > UXP Plugins > NOLGIA Transcripts once.
4. Click Sign in. Your browser opens a NOLGIA page; check that the code
   matches the one in the panel and approve it. Each app signs in on its own.
5. Keep Connected on and tell NOLGIA Agent what to do in the panel's chat
   box. You can also ask Claude, Cursor, Codex or another agent with NOLGIA
   connected. Each command shows up in the Activity list. Click Pause (or turn
   Connected off) to stop at any time.

Settings in the panel:

- **Connected**: NOLGIA can send commands to this app only while this is on.
  It stays on the next time the app starts.
- **Allow NOLGIA Agent**: also let your NOLGIA Agent in the cloud work here, not
  only the agent apps you run yourself.
- **Ask before running code**: show every script NOLGIA wants to run in the
  panel (it opens by itself) and wait for you to click Run code or Deny.
  Only a click answers a request: its buttons turn on 1 second after it
  shows, the pointer has to go down and up on the button after that, and no
  key ever answers.
- **Sign out**: disconnect and forget the sign in on this computer.

The sign in and the switches are kept per app in
`%APPDATA%\NOLGIA\adobe\<app>\settings.json` (on macOS
`~/Library/Application Support/NOLGIA/adobe/<app>/settings.json`), readable only
by you, next to a log of what the plugin did (`nolgia.log`, never the token).

ExtendScript that NOLGIA runs runs on your computer with your permissions, like
any script. Turn on Ask before running code if you want to see it first.

## The chat in the panel

The NOLGIA Agent card is a chat with your NOLGIA Agent: the same Agent and the
same chats as nolgia.ai/agent. It works the same way as the chat in NOLGIA for
Photoshop.

- **Suggestions:** before your first message it suggests a few things to ask
  in this app. A click puts one in the box.
- **Pinned to this app:** your first message starts a chat pinned to this app
  (`app` on `POST /agent/sessions`: `after_effects`, `premiere` or
  `illustrator`, and the `instance_id` its connection runs under). So every
  turn tells the Agent you are writing from this app and that your requests
  are about it.
  - On nolgia.ai the chat shows as the app's name and your first words.
  - The panel remembers it, one chat per copy of the app (a second After
    Effects keeps its own). New chat starts another.
  - A chat that is not pinned to this copy is never used here.
- **One message is one turn:** while the Agent works, the box waits ("NOLGIA
  Agent is working"), and Stop ends the turn. What it does in the app shows
  in the Activity list as usual. The reply comes back in the panel with what
  the turn cost.
- **Progress bar:** while the Agent works on your message, a bar at the top
  of the panel says what it is doing and for how long. It stays there as you
  scroll. It names the stage (Sent, Starting, Working, Done) and the work in
  words: "Exporting from Premiere Pro" with the file it writes, "Scanning your
  clips", "Planning the cut", or "Waiting for you" when a request needs your
  answer. When the work comes in parts the bar fills: an export named "4 of
  6" is half way, and a tool that prints its time left adds it ("about 4
  minutes left"). The words come from the commands in this app and from the
  Agent's own steps (`GET /agent/steps` for this chat). Then it reads "Done in
  5:32", or how the turn stopped, until your next message. A long scan shows
  the clips it has done ("377 of 600 clips"). When a job stops before every
  clip is done (the time limit for one reply, a problem, or Stop), the bar
  says how far it got ("Stopped after 2:00:00: 377 of 600 clips done") and
  shows Continue: one click sends "Continue" to the chat and the Agent picks
  up from the clips already done. When the Agent replies while its scan goes
  on in the background, the bar says so, and the panel follows the new turn
  NOLGIA starts in the chat when the scan finishes.
- **Closing the panel:** the chat lives in NOLGIA's invisible part, with the
  connection, so closing the panel does not stop a turn. Open the panel again
  to read the reply.
- **What it needs:** Connected and Allow NOLGIA Agent on, since the Agent
  reaches this app through them. When one is off, the card says so, with one
  button that turns it on.
- **Cost:** the line under the box gives what a turn typically costs on your
  Agent's model and the most a turn's own work is billed. It reads "NOLGIA
  Agent works right here, about N credits a turn on your model, never more
  than C for its own work", with N (`typical_turn_credits`) and C
  (`turn_ceiling_credits`) from `GET /agent/models` for the brain `GET /agent`
  names. Anything the Agent makes, such as a video, is billed on its own. An
  API that publishes only the flat rate gives "each turn from N credits on
  your model"; if NOLGIA doesn't say, it gives the lowest rate, from 10
  credits.
- **No Agent or no credits:** if your account has no NOLGIA Agent yet, or no
  credits left, the card says so, with a link to nolgia.ai.
- **Signing out** forgets the chats on this computer (`chat.json` next to
  each app's settings).

The chat uses the sign in the panel already has; it asks for nothing new.

## What your agent can do

Every app takes the command kinds in the table; Premiere Pro also takes
`transcribe` (below). Frames count from 0 at the start of the comp or
sequence; artboards count from 1.

| Command | After Effects | Premiere Pro | Illustrator |
|---|---|---|---|
| `info` | project (file, unsaved changes, items by kind, bit depth), active comp (size, frame rate, frames, current frame, work area, layers with type, effects and selection, `scope`: what the person points at), all comps, selected items, Premiere Pro sequences brought in through Dynamic Link, render queue, `nolgia_work` (where NOLGIA's saved work and backups are) | project (file), bins with counts, sequences (size, frame rate, length, tracks), active sequence (playhead, in and out, tracks, selected clips), selected items | open documents, the active one's colour mode, size, artboards, layers and sublayers, selection, counts of paths, groups, images and text |
| `run` | ExtendScript: `{value, stdout, stderr}` (see below) | same | same |
| `preview` | `comp` (or `camera`) name, `frame`, `width`: a still of a comp or of a footage item | `sequence` (or `camera`), `frame`, `width`: a frame of the sequence | `artboard` (name or number, or `camera`), `width`: the artboard |
| `import_asset` | footage into the `NOLGIA imports` folder; `as: "layer"` also adds it to the active comp; or `color_preset`, a NOLGIA film stock installed as a LUT; or `film_look`, NOLGIA's shared film looks installed as LUTs; or `lut_path`, your own `.cube` LUT (all below) | media into the `NOLGIA imports` bin; or `color_preset`, a NOLGIA film stock installed as a LUT; or `film_look`, NOLGIA's shared film looks installed as LUTs; or `lut_path`, your own `.cube` LUT (all below) | images embedded (or `as: "link"`) and SVG, PDF or AI as groups, on a `NOLGIA imports` layer; with nothing open, the image opens as a document |
| `export` | `mp4` (render queue, H.264), `png` (a frame), `aep` | `mp4` (H.264 Match Source), `png` (a frame), `prproj` | `png` (the artboard, at least 2048 px), `svg`, `pdf`, `ai` |
| `save` | in place; `path?` writes a copy there and the project stays on its own file; `save_as: true` moves it to `path` (Save As) | same | same |
| `open` | `.aep` (asks you first over unsaved changes) | `.prproj` (opens next to the open one) | any file Illustrator opens (in its own window) |
| `dit` | camera-card DIT through the NOLGIA CLI on this computer (below) | same | same |

**DIT (`dit`).** This runs the NOLGIA CLI's `nolgia dit` on this computer:
copy camera cards to one to three drives with every copy read back and
checked, ASC MHL manifests, inventory, rename, undo and the DIT report.

- **Arguments:** `subcommand` is one of `offload`, `verify`, `manifest`,
  `inventory`, `rename`, `undo` or `report`, with that subcommand's fields:
  - `offload`: `sources`, `destinations`, `shoot?`, `cards?`, `hash?`,
    `dry_run?`, `max_parallel?`
  - `verify`: `dir`, `manifest?`, `only?`, `record?`
  - `inventory`: `dir`, `clock_offsets?`, `csv?`
  - `rename`: `dir`, `shoot?`, `cameras?`, `clock_offsets?`, `pattern?`,
    `map?`, `apply?`
  - `undo`: `dir`, `map?`
  - `report`: `dir`, `manifest?`, `verify?`, `only?`, `clock_offsets?`,
    `out?`

  Paths are full paths.
- **Long work:** it comes back as `{job_id, running}`. Follow it with
  `action: "status"` and the `job_id`, or stop it with `action: "cancel"`;
  a cancelled offload resumes when started again.
- **Result:** a finished job has `exit_code` (0 everything matched, 68 a
  mismatch, missing file or conflict, 130 stopped) and the CLI's own JSON
  as `result`.
- **Approval:** `offload`, `rename` with `apply` and `undo` first run the
  CLI's dry run. They then always wait for your Approve in the panel,
  whoever sent them and whatever "Ask before running code" says. The cards
  are only read, and nothing at a destination is ever replaced.
- **What runs:** only the CLI, with arguments built from these fields, and
  never through a shell.
- **Install:** the plugin finds `nolgia` on PATH, in the installers'
  folders and in npm's global package. Without it, the command says how to
  install it (`npm install -g @nolgia/cli`).
- **Workflow:** "Offload and verify your cards (DIT)"
  (`presets/premiere/dit.md`).

**Transcripts in Premiere Pro (`transcribe`).** Timed transcripts of the
clips in the project, so an agent can cut on what people say.

- **Arguments:** `clips` is `"selected"` (default: the clips selected in the
  Project panel, else on the timeline), `"sequence"` (every clip used in
  `sequence`, default the active one) or a list of clip names or media paths;
  `engine` is `"auto"` (default), `"premiere"` or `"nolgia"`; `allow_credits`
  (default false); `language` (two letters, default `en`); `words` (also
  return each word's time).
- **Premiere's own Speech to Text** (free, on this computer): ExtendScript has
  no transcript API, so NOLGIA Transcripts (`premiere-uxp`, UXP) reads
  them and hands them to the extension over a local link: it listens on
  127.0.0.1 only (ports 47731 to 47733), only while NOLGIA is connected in
  Premiere, and answers only requests that carry that session's secret (made
  at each start and written with the port to `transcripts-link.json` in the
  plugin's settings folder, removed when the link closes) and a 127.0.0.1
  Host. Premiere Pro 25.6 and later read the transcript Premiere
  already has (Text panel > Transcript > Transcribe, or Preferences >
  Transcription > Automatically transcribe video clips on import); 26.5 and
  later also make it when there is none.
- **NOLGIA's transcription** (`engine: "auto"` for the clips Premiere has no
  transcript of, or `"nolgia"`): Premiere exports the clip's audio as an MP3
  (a temporary sequence in a temporary bin, both removed), it is uploaded to
  your NOLGIA library and transcribed (`POST /assets/{id}/transcription`,
  1 credit per started minute of each clip, at most 60 minutes). Only with
  `allow_credits: true`; without it the result has `needs_credits` (clips,
  minutes, credits) for the agent to ask about. Its segments are pause-cut
  chunks of up to about 24 seconds, without word times.
- **Result:** `transcripts` (per clip: `engine`, `timing` (`words`,
  `segments` or `chunks`), `segments` with `start`, `end`, `text` and
  Premiere's `speaker` label, `sentences` when word times are known, `file`),
  `missing` (with what to do), `needs_credits`, `credits_charged`. Each
  transcript is saved as JSON in `nolgia_transcripts` next to the project
  (`<clip>.json`; NOLGIA's as `<clip>.nolgia.json`)
  (Documents/NOLGIA exports/transcripts while it is unsaved), Premiere's own
  JSON included. Long work comes back as `{job_id, running}`; follow it with
  `action: "status"` or stop it with `action: "cancel"`.
- **Workflow:** "Cut a behind-the-scenes edit in Premiere Pro"
  (`presets/premiere/bts-cut.md`) cuts on whole sentences with it.

Previews are uploaded to your NOLGIA library as a PNG, or a JPEG when the PNG
would be too big for your agent to see inline (about 3.6 MB): `{asset_id,
width, height, mime_type, comp|sequence|artboard, frame, rendered}`. After
Effects renders a preview at the lowest resolution that still covers the width
asked (1280 by default): a 4K comp renders at Third, a ninth of the pixels
through every effect, and the comp's own resolution comes back right after
(`rendered` says the size and factor). A command never starts while the app is
still busy with one NOLGIA stopped waiting for: it waits for it within its own
time, so previews cannot pile up behind a slow script. `mp4` and `png`
exports are uploaded too: `{asset_id, format, filename, frames}`. Project files
(`aep`, `prproj`, `ai`) stay on your computer: exporting one copies the project
as last saved next to it, never over a file (a project that was never saved is
saved into Documents/NOLGIA projects). NOLGIA's library does not take SVG or PDF
yet, so those exports stay on your computer too, next to the document:
`{asset_id: null, path, note}`. Imported files that the app needs on disk go
into `nolgia_assets` next to the project, or Documents/NOLGIA imports while it
is unsaved; WebP images are converted to PNG, which the apps read.

**LUTs in Premiere Pro and After Effects.** `import_asset` with
`color_preset` (a slug from `GET /color-presets`, which is public) installs
that NOLGIA film stock as a `.cube` LUT in the per-user Adobe LUT folder that
Lumetri Color reads, so no administrator rights are needed:
`%APPDATA%\Adobe\Common\LUTs` on Windows,
`~/Library/Application Support/Adobe/Common/LUTs` on macOS. A look goes in
`Creative` and is listed under Lumetri Color > Creative > Look. A camera log
variant (the slug plus `-slog3`, `-logc3`, `-vlog` or `-bmdfilm5`, for example
`kodak-portra-400-slog3`) converts that log footage to Rec.709 before the look,
so it goes in `Technical` and is listed under Basic Correction > Input LUT. The
file is named after the preset (`NOLGIA Kodak Portra 400 (S-Log3).cube`) and
replaces its own older copy: `{imported, kind: "lut", color_preset, lut, path,
menu, relaunch_needed, note}`. The apps read these folders when they start, so
the LUT shows up after you save, quit and reopen. Their scripting cannot set a
LUT on a clip, so `apply_to` installs the LUT and says it was not applied
(`applied_to: []`, `apply_note`): pick it in the menu above.

**The shared NOLGIA film looks (`film_look`).** The same looks under the
same names as in NOLGIA for Final Cut, NOLGIA for DaVinci Resolve and the
Timeline editor on nolgia.ai: two film stocks (Kodak Vision3 250D and Kodak
Vision3 500T) and four grades (Classic, Verdant, Night Blue, Warm), with each
camera's conversion from its log picture to Rec.709. `import_asset` with
`film_look` fetches them from NOLGIA (signed in only; no file of the set is in
this plugin) into the same LUT folder as `color_preset`:

- `film_look`: `"all"` (every look for the camera), or one look by its id or
  name from `GET /film-looks` (`kodak-vision3-250d` or `Kodak Vision3 250D`,
  `warm`); `"none"` is the camera's conversion alone.
- `camera`: the camera input of the footage, by its id or name from the list
  (`slog3`, `Sony S-Log3`); default Rec.709.
- `remove: true`, with `film_look: "all"`: takes the set's files out again.

Which files a look needs comes from the list's plan for that camera and that
look, never from a rule in the plugin: a camera's conversion goes in
`Technical` (Lumetri Color > Basic Correction > Input LUT), the look's own file
(the plan's last) in `Creative` (Lumetri Color > Creative > Look). With the
list as NOLGIA answers it since 2026-12-04:

| Footage and look | Input LUT (`Technical`) | Look (`Creative`) | Creative > Intensity |
|---|---|---|---|
| Rec.709, a film stock | none | `NOLGIA Kodak Vision3 250D Rec.709` | its strength, 10 to 100 |
| a log camera, a film stock | none | `NOLGIA Kodak Vision3 250D Sony S-Log3` (from the log in one file) | 100: meant whole |
| Rec.709, a grade | none | `NOLGIA Grade Warm` | its strength, 10 to 100 |
| a log camera, a grade | `NOLGIA Sony S-Log3 to Rec.709` | `NOLGIA Grade Warm` | its strength, 10 to 100 (the look only) |
| a log camera, `none` | `NOLGIA Sony S-Log3 to Rec.709` | none | nothing to set |

Intensity mixes the Look only, which is what the list's strength mixes. Where
a plan has `has_strength`, the result says Intensity is the look's strength,
from the list's `strength_min` to `strength_max`; where it has none, that the
look is meant whole (Intensity at 100). Another list needs no new plugin. The
file names are the list's own, the same in every NOLGIA editor:
`NOLGIA <stock> <camera input>`, `NOLGIA Grade <grade>`, `NOLGIA <camera
input> to Rec.709`. A list naming a file Windows cannot hold as it stands (a
name it keeps for a device, such as `NUL.cube` or `COM1.v2.cube`, or one
ending in a space before `.cube`) cannot be read, and nothing is written.
Each file says its own points a side, so one set can hold tables of more than
one size (65 and 33, say).

Each file gets a new short-lived link (`GET /film-looks/files/{nlut_sha256}`)
and is downloaded over HTTPS only, from that link's own address (a redirect
to any other is refused) and without the sign in; its size and SHA-256 are
checked against the list, it is unpacked to `.cube` text and that text's
SHA-256 checked too, then it is written next to its place and renamed, so the
app never reads half a file. A file already there with the list's hash is not
fetched again. The waits: 10 s for the list, a link, or a download's next
bytes; 30 s for one file in all. A link is never logged, kept, shown or
returned. A file NOLGIA has not stored yet (409) is named in `failed` and the
other files still land; signed out, or with the list out of reach, the
request ends in one sentence and nothing is written.

Result: `{imported, kind: "lut", film_look, camera, set_version, written,
already_there, failed, looks, relaunch_needed, note}`. Each of `written` and
`already_there` has its `lut` (the name in the menu), `path` and `menu`; each
of `failed` its `reason`; each of `looks` its `input_lut`, `look_lut`,
`strength` (`{min, max}`, or null when meant whole) and `how`. The step that is
the editor's: save, quit and reopen Premiere Pro or After Effects, then pick
the Input LUT (when there is one) and the Look in Lumetri Color, and set
Intensity. No look is put on a clip: the apps' scripting cannot set a LUT
(`apply_to` says so, as with `color_preset`).

What the set wrote is kept in `film-looks.json` in NOLGIA's Adobe folder in
the app data folder (`%APPDATA%\NOLGIA\adobe` on Windows, shared by both
apps): each file's path and the SHA-256 of what was written, never a link.
Installing again replaces only the set's own copy, and `remove` takes out only
those files, and only while they are still what was written: `{removed,
left, relaunch_needed, note}`. Neither trusts the record's paths: each acts
only on a plain file directly in `Creative` or `Technical` of the LUT folder
the looks install into (links resolved, never a link itself), under a name the list could
give. Any other path the record names is left as it is, never read, named in
`left`, and taken out of the record. A file under one of the set's names that
the set did not write is left as it is and named in `failed`. `color_preset` is
unchanged and its LUTs are never touched. With both installed, the Look menu
holds `NOLGIA Kodak Vision3 500T` (NOLGIA's own film stock, from
`color_preset`) and `NOLGIA Kodak Vision3 500T Rec.709` (the shared look: its
name ends in the camera input it is made for).

**Your own looks (`lut_path`).** A `.cube` LUT on your computer goes into the
same LUT folder, so it sits in Lumetri Color's menus beside NOLGIA's looks. In
the panel (Premiere Pro and After Effects), Import a look opens the app's file
dialog, and several files can be picked at once. Your agent sends
`import_asset` with `lut_path`, a file's whole path or a list of at most 50.

- Each file is read whole before it is copied, by the same checks as NOLGIA for
  DaVinci Resolve. A bad file is refused by name, with the reason, for example
  `TEST NOLGIA cut short.cube: it has 4912 rows of numbers where a 17 point 3D
  LUT has 4913.` Refused: 1D LUTs, a 3D LUT with a 1D shaper before it, a
  missing `LUT_3D_SIZE` line, a size outside 2 to 129, the wrong row count,
  rows that are not three numbers, values that are not numbers, and files over
  120 MB.
- Made for picks the folder. A look for a Rec.709 picture goes in `Creative`
  (Lumetri Color > Creative > Look). A LUT that takes a camera log goes in
  `Technical` (Basic Correction > Input LUT). NOLGIA reads this from the file's
  header, title or name, the way the Resolve plugin does, and says how it knows
  (`made_for_found_by`). With nothing that names a log, it takes the file as a
  Rec.709 look. `made_for: "rec709"` or `"log"` decides it instead; importing
  the same file for the other place moves NOLGIA's copy there.
- The copy keeps the file's own name, and Lumetri lists it without `.cube`.
  It is never written over a file NOLGIA did not copy there (your own LUT in
  that folder, one of NOLGIA's shared film looks, a color preset): that file is
  left as it is and the import says to rename yours. NOLGIA's own copy is
  replaced when the file changed, and the same bytes again are `already_there`.
  Your own file stays where it is.
- What NOLGIA copied is recorded in `own-looks.json` in NOLGIA's Adobe folder,
  shared by Premiere Pro and After Effects: each copy's path and the SHA-256 of
  what was written. `remove_lut` (a look's name, or `"all"`), or Remove beside
  a look in the panel, deletes NOLGIA's copy only while it is still exactly what
  NOLGIA wrote, by the same rules as `film_look`'s remove: a copy changed since
  is left and named in `left`, and a path the record names outside `Creative`
  or `Technical` is never read.

Result: `{kind: "lut", imported, written, already_there, refused, relaunch_needed,
note}`, each look with its `lut`, `path`, `folder`, `menu`, `made_for`,
`made_for_found_by` and `points`. When no file could be imported, the request
fails with every reason. The app reads its LUT folders when it starts: save,
quit and reopen it, then pick the look. Nothing is put on a clip (`apply_to`
says so, as with `color_preset`).

**`run`** evaluates ExtendScript in the app. The code sees `print()`, `log()`,
`console.log/info/warn/error` and `$.writeln` (captured as stdout; warn and error
as stderr), and `alert()` writes to stderr instead of opening a dialog. `value`
is what the code puts in `result`, else the value of its last statement, or
what it returns when it uses `return` at the top level. It is turned into JSON:
app objects become their names, files their paths, dates ISO text. A failure
returns the error with its line number and the lines around it. After Effects
groups each run into one undo step, and closes any undo group the code opened
and left open (it failed before its `app.endUndoGroup()`), so your own later
steps are not folded into it. ExtendScript cannot be stopped from outside: when
code outlives its time, NOLGIA stops waiting and says so, and the app finishes
it on its own.

**Keeping your work safe (After Effects).** With Save after NOLGIA's changes
on (the default; a switch in the panel):

- Before NOLGIA's first change to a project, and again after 10 minutes without
  one, a byte copy of the project file goes into `NOLGIA backups` next to it
  (`<name> before NOLGIA <date> <time>.aep`; Documents/NOLGIA backups when that
  folder cannot be written). When the project has changes you have not saved,
  it is saved and copied once more (`(with unsaved changes)`), so a backup is
  exactly the project before NOLGIA touched it. The newest 20 backups of each
  project are kept.
- After each change NOLGIA makes (`run`, `import_asset`), done or failed, the
  project is saved in place: never Save As, so it stays on your own file. If a
  crash comes later, your file has NOLGIA's last change.
- A project that was never saved is saved into Documents/NOLGIA projects
  (`Untitled <date> <time>.aep`) before NOLGIA changes it, and the panel says so.
- NOLGIA never writes over the project without a backup made first: if it
  cannot make one, it does not save, and says why.
- The panel shows which file holds NOLGIA's last saved work and its newest
  backup, and `info` tells your agent (`nolgia_work`): after a crash, when
  After Effects opens its own crash copy (a name ending in `_1`), that is how
  you find NOLGIA's work. Each step is recorded in `work.json` next to the
  settings.

The result of a change says `saved: {path, at}`, `backups` and `notes`.
`save` with a `path` saves in place and writes a byte copy at the path (never
over a file); `save_as: true` is the only way NOLGIA moves the open project to
another file, and a file it would replace is backed up first.

## For scripts, render machines and tests

| Variable | Effect |
|---|---|
| `NOLGIA_TOKEN` | use this token instead of signing in (never saved) |
| `NOLGIA_API_URL` | API to talk to (default `https://api.nolgia.ai/v1`) |
| `NOLGIA_BRIDGE_AUTOCONNECT=1` | connect as soon as the app starts |
| `NOLGIA_ASK_BEFORE_RUN=0/1` | set Ask before running code |
| `NOLGIA_ALLOW_AGENT=0/1` | set Allow NOLGIA Agent |
| `NOLGIA_SAVE_AFTER_CHANGE=0/1` | set Save after NOLGIA's changes (After Effects) |
| `NOLGIA_PROJECTS_DIR` | where projects that were never saved go (default Documents/NOLGIA projects) |
| `NOLGIA_INSTANCE_ID` | fixed session id for this app |
| `NOLGIA_EXPORT_DIR` | where Illustrator's SVG and PDF exports of an unsaved document go |
| `NOLGIA_PREVIEW_MAX_BYTES` | the size above which previews become JPEG |
| `NOLGIA_LUT_DIR` | the LUT folder `color_preset`, `film_look` and `lut_path` install into (it holds `Creative` and `Technical`); default the per-user Adobe one |
| `NOLGIA_TRANSCRIPTS=0` | Premiere Pro: do not open the local link NOLGIA Transcripts connects to |
| `NOLGIA_TRANSCRIPTS_PORTS` | Premiere Pro: other ports for that link (NOLGIA Transcripts may reach 47731 to 47733) |
| `NOLGIA_UPIA`, `NOLGIA_TRANSCRIPTS_PACKAGE` | tests: the installer and the package Install transcripts uses |

Apps started from the Creative Cloud app or a launcher often do not get your
environment, so the same keys can go in a file instead:
`%APPDATA%\NOLGIA\adobe\env.json` (macOS
`~/Library/Application Support/NOLGIA/adobe/env.json`), for example
`{"NOLGIA_TOKEN": "nol_...", "NOLGIA_BRIDGE_AUTOCONNECT": "1"}`. The
environment wins over the file.

## Development

The parts that do not need an Adobe app live in [`core/`](core/)
(Node, no dependencies, CommonJS for the Node 17 inside CEP 12) and have unit
tests that run with Node 18 or newer against the same mock API the Blender
tests use:

```sh
npm test          # node --test "tests/*.test.js"
```

[`host/`](host/) is the ExtendScript: `nolgia.jsx` (JSON, `run`,
the call entry point) and one file per app (`aeft.jsx`, `ppro.jsx`,
`ilst.jsx`). It knows nothing about CEP, so a later UXP port can keep the app
files and replace only the transport ([`js/`](js/): `service.js`,
`panel.js` and the thin `cep.js`). CEP is switched off by default from
December 2028.

Build the signed installer (Adobe's `ZXPSignCmd` from
[Adobe-CEP/CEP-Resources](https://github.com/Adobe-CEP/CEP-Resources), which
signs best on the platform the package is installed on; from WSL it runs the
Windows one). Without `--cert` it makes a self-signed certificate once and
keeps it in `dist` (ignored by git):

```sh
node tools/build.js --zxpsigncmd /path/to/ZXPSignCmd.exe
# dist/nolgia-adobe-0.3.1.zxp
node tools/build-transcripts.js
# dist/nolgia-premiere-transcripts-<version>.ccx (NOLGIA Transcripts, a plain zip;
# build.js also puts it inside the .zxp, for the panel's Install transcripts)
```

`--debug` adds a `.debug` file that opens Chrome DevTools on ports 8092 to 8094
(the invisible part in After Effects, Premiere Pro, Illustrator) and 8095 to
8097 (the panel). Never ship that build.

The end-to-end test builds and installs the package with Adobe's installer,
points the plugin at the mock API (or production with `--api prod`) through
`env.json`, starts each app, drives every command through the caller side of
the API against its own session, checks the results and quits the app:

```sh
python3 tests/e2e_adobe.py --zxpsigncmd /path/to/ZXPSignCmd.exe
python3 tests/e2e_adobe.py --api prod --token-file ~/.config/nolgia/tokens.json --no-install
```

It runs on Windows, from WSL (Windows paths through `wslpath`) or on macOS,
closes the apps' own warning dialogs as they appear (their text is printed;
on macOS only when the terminal has Accessibility access), and removes
`env.json` and the test assets it made in production when it is done.

On macOS 26.6 (Apple silicon), on October 7, 2026, it passed in After Effects
2026 (26.5), Premiere Pro 2026 (26.5.2) and Illustrator 2026 (30.8.2) against
the mock API and the real one. Premiere Pro 26.5.2 on macOS ignores
AppleScript, its quit included, with or without NOLGIA installed (Cmd+Q
works), so the test quits it through the plugin with ExtendScript's
`app.quit()` and skips the ask check there (see the test's docstring). The
test's macOS support changed how it drives the apps on Windows too.

0.3.0 on Windows 11, on November 6, 2026, against the mock API: it passed in
After Effects 2025 (25.6, build 101; 23 checks, among them an untitled
project saved into NOLGIA projects, a change backed up first and saved in
place after, a failed run leaving no undo group open, the scope in `info`,
`save` with a path writing a copy, and a preview of a 1280x720 comp asked at
640 rendered at half size), Premiere Pro 2026 (26.2.0; 19 checks) and
Illustrator 2026 (30.0.0; 18 checks). macOS is untested for 0.3.0: it was
released without a Mac run.

0.2.1 (the panel's chat) on macOS 26.6.2 (Apple silicon), on October 29,
2026, in After Effects 26.5.0, Premiere Pro 26.5.2 and Illustrator 30.8.2
against NOLGIA itself: installed over 0.1.3 with Adobe's installer, signed in
and connected in each app, one live NOLGIA Agent turn from each panel's chat
(70 credits each, the work done in the app), Activity and the panel scrolling
down to Sign out. 0.2.2 fixes what that test found: the plugin reports the
computer's own name (on a Mac the one in System Settings > General > About,
not its network name) and its operating system, After Effects' version reads
26.5 (build 89) instead of 26.5x89, an unsaved Illustrator document sends its
name, and the sign in page names the app. 0.2.2 passed its macOS re-test on
October 29, 2026 (macOS 26.6.2, After Effects 26.5.0 build 89, Premiere Pro
26.5.2, Illustrator 30.8.2): the session reported the Mac's own name, macOS,
"26.5 (build 89)" and Untitled-1, and the sign in page named each app. One
gap it found: After Effects' `info` result still said "26.5x89". 0.2.3 makes
the `info` result use the same label as the session (and the panel's start
line in Activity), in all three apps.

0.2.3 is broken: its host/nolgia.jsx still said 0.2.2, so the panel never
accepted the loaded app script and every command answered
"__NOLGIA_NOT_LOADED__" in all three apps. 0.2.4 fixes that, and the version
is now checked: it is written in six places (package.json, core/index.js,
CSXS/manifest.xml's bundle and two extensions, host/nolgia.jsx), and
`node tools/versions.js`, `tests/version.test.js` and `tools/build.js` all
refuse a mismatch. The test also runs the panel's own call snippet
(core/hostcall.js) against the real host/nolgia.jsx. To release a new
version, change all six. 0.2.4 also shows a request that is not code (a DIT
copy, opening another project) as plain text with its own note in the
approval card, instead of as code that "runs in" the app.

0.2.5 (from the owner's third Mac test, where a request in the Resolve
plugin was approved about 3 s after its window opened, with nobody
clicking): a request waiting for an answer floats over the top of the panel
instead of pushing the panel's content down under a click that is on its
way; its buttons look off and refuse clicks for 1 second each time it shows;
a click counts only when the pointer went down on that same button after
that; the buttons take no keyboard focus, so Return and Space never answer;
the answer goes to the request the card was drawn for; and the service logs
every answer and every refused click with its request. Checked with the
unit tests and with the panel (panel.html, css/panel.css, js/panel.js) in
headless Chromium, the engine CEP panels run on, driven by Playwright's real
mouse and keyboard: 0.2.4 moved the chat's Send button 166 px down when a
request showed, and approved a click 0.3 s after a request showed, a press
at 0.3 s released at 1.5 s, and Return and Space after a click had left
the button with focus; 0.2.5 moved nothing and approved none of these, and
approved a click 1.5 s after the request showed. Not run in the apps.

0.3.0 (November 6, 2026), from a customer's After Effects crash on macOS
where nothing NOLGIA had done was saved: `save` with a `path` was Save As, so
the agent's "safety copy" moved the open project onto the copy and every later
change stayed there, unsaved; and nothing saved after a change. Now, in After
Effects, NOLGIA backs the project up (a byte copy) before its first change and
saves it in place after each change; a project that was never saved goes into
Documents/NOLGIA projects first; the panel and `info` say which file holds
NOLGIA's last work and its backup. `save` with a `path` keeps the project on
its file and writes a copy (all three apps); `save_as: true` moves it. Previews
render at a lower resolution that still covers the width asked; a command waits
for a script NOLGIA stopped waiting for instead of queueing behind it; a failed
run closes the undo groups it left open; `info` says what the person points at
(`scope`: selection, work area, playhead and the layers under it) and flags
Premiere Pro sequences brought in through Dynamic Link. Unit tests against the
mock API; the end-to-end test in After Effects 25.6, Premiere Pro 26.2.0 and
Illustrator 30.0.0 on Windows 11 (see "For scripts, render machines and
tests"). Released without a Mac run: macOS is untested for this version.

0.3.1 (November 6, 2026): the panel says when a newer NOLGIA for Adobe is out.
It reads NOLGIA's plugins catalog (`GET /desktop-apps`, public, the list
nolgia.ai/plugins shows) when the panel opens and about every 6 hours while
the app runs, and when the catalog's version for this app is newer it shows
one quiet line at the top, "NOLGIA for Adobe 0.3.2 is out.", with the
catalog's one sentence on what changed (`release_note`) under it. Update opens
the app's plugin page on nolgia.ai (the download and the steps); Not now hides
the line until a version newer than that one is out (kept per app in
settings.json, `update_dismissed`). Nothing is installed from the panel, and
nothing waits on the check: offline, or on any error, there is no line and no
message. `NOLGIA_UPDATE_CHECK=0` turns it off. The same in After Effects,
Premiere Pro and Illustrator. Older panels (0.2.0 to 0.3.0) hear about a newer
version in their chat instead: nolgia-api adds one line to the first Agent
reply after a release, once per chat ("A newer NOLGIA for Adobe (0.3.1) is
out: https://nolgia.ai/plugins/after-effects"). Unit tests (the version
compare, Not now, errors, the three apps against the mock API's catalog); the
end-to-end test in After Effects 25.6, Premiere Pro 26.2.0 and Illustrator
30.0.0 on Windows 11; the line, Update and Not now in the real After Effects
panel. Released without a Mac run: macOS is untested for this version.

0.3.3 (December 18, 2026): Continue for a long job that stopped partway. A
recap from 610 clips ran 2 hours, reached the time limit for one reply while
the scan was on chunk 102 of 107, and the panel said only "Stopped with a
problem". The bar now reads the clips a scan has done (`clips_done`, printed
by the Agent's highlight scan) and keeps the newest of the turn. A turn that
ends before every clip is done says how far it got and why (`error_code`
`timeout` is the time limit, or no progress) and shows Continue, which sends
"Continue" through the chat like a typed message, once. A reply that came
while the scan goes on in the background shows no Continue; the chat then
reads every 30 seconds, for up to 6 hours, for the turn NOLGIA starts when
the scan finishes, and the bar follows it. Unit tests against the mock API
(which now files a background turn); the panel in headless Chromium at 320
px fed the stopped state. Not run in the apps.

0.3.2 (December 18, 2026): a progress bar for the task you gave the Agent. A
tester's recap from 610 clips ran for 50 minutes and the panel showed only
exports marked Done, so there was no way to tell what stage it was at. The
bar sits at the top of the panel while a turn runs and stays in view as you
scroll. It shows the stage (Sent, Starting, Working, Done), the time so far,
what the Agent is doing in plain words and, when the work comes in parts, how
far it is. It reads the commands running in the app (an export named "NOLGIA
analysis 4 of 6.mp4" fills it to half) and the Agent's live steps for this
chat (`GET /agent/steps?session_id=`), including the chunk and time left a
tool prints. An Agent without the step feed (404), or a sign in that may not
read it, leaves the bar to the chat and the app's commands, with no message
and no sign out. A command the Agent runs from nolgia.ai or another agent
shows on the bar too. The Activity list names the file each export writes.
Unit tests against the mock API (which now serves `GET /agent/steps`); the
panel in headless Chromium at 320 px for every stage, scrolled to Activity
with the bar held at the top. Not run in the apps.

0.2.9 (November 3, 2026): in After Effects, importing the result of a green
screen or keep-me render (nolgia-api #1423: `matte_layer_asset_id`) also
brings in the matte it was composited with, a grey MP4 (white = the person),
as its own layer right above the result: named "<result> matte", read as
alpha (Shift Channels, alpha from luminance) with a 2 px Simple Choker, and
switched off, ready to be any layer's alpha track matte. `with_matte: false`
imports the result alone; a matte that cannot come in never fails the
import. Unit tests against the mock API; run in After Effects on Windows (see
below). Not run on macOS.

0.2.8 (November 3, 2026): the cost line under the chat says what a turn
typically costs on your model and the cap on a turn's own work ("about 120
credits a turn on your model, never more than 200 for its own work" on Claude
Opus 5.5), read from nolgia-api #1378, instead of the flat minimum ("each turn
from 70 credits"). Unit tests against the mock API; not yet run on macOS.

0.2.7 (November 2, 2026): since nolgia-api #1363 an asset's download link is
the file the model delivered. A Seedance 2.5 720p original is H.264 High 4:4:4
in a QuickTime file, which Premiere Pro and After Effects do not decode, so an
import brings such a clip in as its 8-bit H.264 copy (the result says
compatible_copy); an HEVC 10-bit original (Seedance 2.5 1080p, every Topaz
restore) is imported as the model made it. Unit tests against the mock API;
the import was not run in the apps for this release, and not yet on macOS.

0.2.6 (from the owner's fourth Mac test):
- A DIT plan's sizes read as the CLI writes them (601.5 KB, 9.3 MB), never
  "601500 bytes": core/dit.js had no KB step.
- nolgia.log's start line names the version and build the info command and
  the session report ("After Effects 26.5 (build 89)"), from the app script,
  not CEP's appVersion (no build).
- Reconnecting: in the test, After Effects lost its connection on a broken
  socket ("EPIPE") while macOS showed another Space, then was silent for 5
  minutes and commands sent to it expired. The worker backed off up to 60 s
  between tries, and on a Mac an app macOS does not show has its timers
  slowed (App Nap), so a 60 s wait could take minutes. Now the first network
  failure after a working connection is tried again at once on a new
  connection; after that, network failures wait at most 10 s (NOLGIA's own
  429 and 5xx still up to 60 s); a failed heartbeat's wait ends as soon as a
  poll gets through; and a heartbeat that is due is also sent each time a
  poll comes back, since a poll's answer is network input, which wakes the
  app however slow its timers are.

DIT (the `dit` command kind running the NOLGIA CLI 0.3.1), on October 15,
2026, against the real API through `POST /bridge/commands`: in Premiere Pro
2026 on Windows 11 with 0.1.3, `inventory` and the approval card for an
offload (denied); in Premiere Pro 26.5.2 on macOS 26.6.2 (Apple silicon)
with a 0.1.4 test build carrying the same `core/dit.js`, a dry-run plan, an
offload approved in the panel, `verify` of the shoot folder, `inventory`, a
`rename` dry run and `report --verify`.

Transcripts (the `transcribe` command kind with NOLGIA Transcripts), on
October 16, 2026, against the real API through `POST /bridge/commands`, on
our own clips: in Premiere Pro 26.2.0 on Windows 11, Premiere's own
transcripts (made with transcribe on import) read through the helper with
word times and speaker labels, the `needs_credits` quote, and NOLGIA's
transcription of two more clips (2 credits); a dialogue-first cut laid on
those sentences. In Premiere Pro 26.5.2 on macOS 26.6.2 (Apple silicon)
with a 0.1.4 test build: Install transcripts in the panel installed the
helper, which connected by itself; Premiere made a transcript on request
(`transcribeClipProjectItem`); NOLGIA's transcription through the MP3
export (1 credit). macOS resolves localhost to ::1 first, which is why the
local link listens on both loopbacks.

## This repository

| Path | What it holds |
|---|---|
| [`CSXS/`](CSXS/), [`panel.html`](panel.html), [`service.html`](service.html), [`js/`](js/), [`css/`](css/), [`icons/`](icons/), [`fonts/`](fonts/) | The CEP extension: the panel and the invisible part |
| [`core/`](core/) | The parts that do not need an Adobe app (Node, no dependencies) |
| [`host/`](host/) | The ExtendScript, one file per app |
| [`premiere-uxp/`](premiere-uxp/) | NOLGIA Transcripts, the small UXP plugin for transcripts in Premiere Pro |
| [`tools/`](tools/) | `build.js` (the signed .zxp), `build-transcripts.js` (the transcripts .ccx) and the mock API |
| [`tests/`](tests/) | Unit tests and the end-to-end test |
| [`presets/after-effects/`](presets/after-effects/), [`presets/premiere/`](presets/premiere/), [`presets/illustrator/`](presets/illustrator/) | The Film assistant workflows for each app and the rules each app's workflows share |
| [`tools/mock_bridge_server.py`](tools/mock_bridge_server.py) | An in-memory mock of the NOLGIA API that the tests run against |

The mock API is the same file in every NOLGIA plugin repository ([Blender](https://github.com/nolgiainc/nolgia-blender), [After Effects, Premiere Pro and Illustrator](https://github.com/nolgiainc/nolgia-adobe), [Photoshop](https://github.com/nolgiainc/nolgia-photoshop) and [DaVinci Resolve](https://github.com/nolgiainc/nolgia-resolve));
copy a change to it into the others.

This plugin used to live in the `adobe/` folder of
[nolgiainc/nolgia-plugins](https://github.com/nolgiainc/nolgia-plugins), with
the other NOLGIA plugins. On October 16, 2026 it moved here with its history,
its branches and its releases. The releases on nolgia-plugins stay where they
are, so links to them keep working. Issues and pull requests belong here.

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)); NOLGIA Transcripts too ([`premiere-uxp/LICENSE`](premiere-uxp/LICENSE)). IBM Plex Sans is under the SIL Open Font License ([`fonts/OFL.txt`](fonts/OFL.txt)).
