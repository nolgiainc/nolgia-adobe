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

1. Get the installer for your computer from [nolgia.ai/plugins](https://nolgia.ai/plugins)
   (or the [releases](https://github.com/nolgiainc/nolgia-adobe/releases) here):
   `NOLGIA-for-Adobe-<version>-Setup.exe` on Windows,
   `NOLGIA-for-Adobe-<version>.pkg` on macOS.
2. Quit After Effects, Premiere Pro and Illustrator, then double-click the
   installer and click through it (on macOS it asks for your Mac password). It
   installs with Adobe's own installer when the Creative Cloud app is there,
   and otherwise puts the extension in your own extensions folder
   ([`installer/`](installer/README.md)). Until the installers are signed,
   Windows shows "Windows protected your PC" the first time (click More info,
   then Run anyway), and macOS asks you to allow it in System Settings >
   Privacy & Security (Open Anyway).

   Or install `nolgia-adobe-<version>.zxp` itself with Adobe's installer. On
   Windows:

   ```bat
   "C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe" /install nolgia-adobe-<version>.zxp
   ```

   On macOS the same tool is
   `/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent --install nolgia-adobe-<version>.zxp`.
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
   connected. Each request and the commands it ran show up under Details
   (click Show details). Click Pause, at the top of the panel, to stop at any
   time; Resume starts it again.

The top of the panel is one line: the connection (Connected, Paused, or the
red Failed sign with what to do, such as "NOLGIA did not accept your sign in.
Sign in again."), then Pause and Settings. Settings stays closed until you
click it. It opens under that line with your account, the switches,
transcripts in Premiere Pro, and Sign out:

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
- **One message is one turn:** while the Agent works, the box waits (the card
  above it says "Working"), and Stop ends the turn. What it does in the app shows
  under Details. The reply comes back in the panel with what the turn cost.
- **Progress bar:** while the Agent works on your message, a card just above
  the box says what it is doing and for how long. It stays in view as you
  scroll. Its line starts with the state's sign and word (see The state
  signs, below), then the work in words: "Working: Scanning your clips",
  "Working: Planning the cut", "Exporting from Premiere Pro" with the file it
  writes, or "Waiting for you: NOLGIA Agent asks to run code in Premiere Pro"
  when a request needs your answer. It names the stage (Sent, Starting,
  Working, Done). When the work comes in parts the bar fills: an export named "4 of
  6" is half way, and a tool that prints its time left adds it ("about 4
  minutes left"). The words come from the commands in this app and from the
  Agent's own steps (`GET /agent/steps` for this chat). When the turn ends,
  the bar says how, with the time it took, until the next request:
  "Finished" with a short summary (the first sentence or two of the reply,
  or what its commands did when the reply has no words), "Failed" with what
  went wrong and what to do next, or "Stopped". A command that failed stays
  on the bar in red while the Agent goes on and after it is done. Commands
  from an outside agent (Claude, Cursor) with no chat turn are a request of
  their own: the bar says what they are doing, then how they ended, marked
  "Outside agent". A long scan shows
  the clips it has done ("377 of 600 clips"). When a job stops before every
  clip is done (the time limit for one reply, a problem, or Stop), the bar
  says how far it got ("Stopped after 2:00:00: 377 of 600 clips done") and
  shows Continue: one click sends "Continue" to the chat and the Agent picks
  up from the clips already done. When the Agent replies while its scan goes
  on in the background, the bar says so, and the panel follows the new turn
  NOLGIA starts in the chat when the scan finishes.
- **Credits during a long job:** the bar itself costs nothing. It shows work,
  not spending. The Agent's own work is billed per turn (see Cost, below), and
  each picture, video or sound it makes is billed on its own. Stop ends the
  turn and gives back the credits still held for the Agent's own work. A
  picture, video or sound that has already started keeps running and is
  billed.
- **Details:** hidden until you click Show details. One row per request,
  newest first: what you asked (or "Outside agent", or "NOLGIA Agent" for a
  chat on nolgia.ai), its state's sign and word, a summary and how long it
  took. The commands it ran in the app are under it, each with its time, its
  sign and word and, for one that failed, the error. A command you denied,
  or did not answer in time, reads "Denied" or "Not answered in time" in
  gray: it did not run, and that is not a failure. The newest request is open; click a
  row to open or close it. A request is a chat turn, or the commands sent
  with no chat turn here, one request per burst (a new one starts once the
  commands are done and 90 seconds pass with no new one).
- **Closing the panel:** the chat lives in NOLGIA's invisible part, with the
  connection, so closing the panel does not stop a turn. Open the panel again
  to read the reply.
- **What it needs:** NOLGIA not paused, and Allow NOLGIA Agent on, since the
  Agent reaches this app through them. When one is off, the card says so,
  with one button that turns it on (Resume, or Allow NOLGIA Agent).
- **Cost:** the price sits beside Send ("about N credits a turn"), and the
  rest of the cost line is one small line under it ("On your model, never
  more than C for its own work."). Together they give what a turn typically
  costs on your Agent's model and the most a turn's own work is billed, with
  N (`typical_turn_credits`) and C (`turn_ceiling_credits`) from
  `GET /agent/models` for the brain `GET /agent` names. Anything the Agent
  makes, such as a video, is billed on its own. An API that publishes only
  the flat rate gives "from N credits a turn"; if NOLGIA doesn't say, it
  gives the lowest rate, "from 10 credits a turn".
- **No Agent or no credits:** if your account has no NOLGIA Agent yet, or no
  credits left, the card says so, with a link to nolgia.ai.
- **Signing out** forgets the chats on this computer (`chat.json` next to
  each app's settings).

The chat uses the sign in the panel already has; it asks for nothing new.

### The state signs

The same signs as NOLGIA for DaVinci Resolve and for Final Cut Pro, each
always with its word (`core/signs.js`):

| State | Sign | Color | Word |
|---|---|---|---|
| Working | a half circle that turns | white | Working |
| Needs you | a diamond | amber | Waiting for you |
| Finished | a check in a circle | green | Finished |
| Failed | a cross in a circle | red | Failed |
| Settled by you or the clock | a square | gray | Stopped, Denied, Not answered in time |
| A question you answered | a check in a circle | gray | Answered |

How a request ended, in everyday words. The bar above the box says it in one
line, and Details keeps it beside the request:

| The panel says | What it means |
|---|---|
| Finished | The work is done. The first sentence or two of the reply say what was made. |
| Failed | It did not work. The line says what went wrong and what to do next. |
| Stopped | You clicked Stop, or the job ended before every clip was done. What ran before that stays in your project. |
| Denied | You clicked Deny. That command did not run. |
| Not answered in time | NOLGIA asked and nobody answered. That command did not run. |
| Waiting for you | It has not ended. It needs your answer first. |

The main button is always the next step of that moment:

| When | The blue button | What it starts |
|---|---|---|
| You are not signed in | Sign in | Your browser opens a NOLGIA page to approve this app. Each app signs in on its own. |
| You are signed in | Send | The Agent starts on the message in the box. |
| NOLGIA asks you first | The name of the action, such as Run code or Match clips | That one action runs. |
| A newer version is out | Update | The plugin page with the new version opens in your browser. |

Only these states carry a color. The one main button of each moment (Send,
a request's action such as Run code, Update, Sign in) is NOLGIA's Backlight
Blue with dark text, and nothing else is blue, so blue never means a state.
The connection is not a state: Connected and Paused take a plain sign, and a
connection you must fix takes the Failed sign and says what to do. A request
waiting for your answer is the one card framed in amber: its first line is
the diamond and "Waiting for you", Deny comes first and stays plain, and the
action comes last.

## What your agent can do

Every app takes the command kinds in the table; Premiere Pro also takes
`transcribe`, `pauses`, `sync`, `place`, `grade` and `grade_ref` (below). Frames count from 0 at the start of the comp or
sequence; artboards count from 1.

| Command | After Effects | Premiere Pro | Illustrator |
|---|---|---|---|
| `info` | project (file, unsaved changes, items by kind, bit depth), active comp (size, frame rate, frames, current frame, work area, layers with type, effects and selection, `scope`: what the person points at), all comps, selected items, Premiere Pro sequences brought in through Dynamic Link, render queue, `nolgia_work` (where NOLGIA's saved work and backups are) | project (file), bins with counts, sequences (size, frame rate, length, tracks), active sequence (playhead, in and out, tracks, selected clips), selected items | open documents, the active one's colour mode, size, artboards, layers and sublayers, selection, counts of paths, groups, images and text |
| `run` | ExtendScript: `{value, stdout, stderr}` (see below) | same | same |
| `preview` | `comp` (or `camera`) name, `frame`, `width`: a still of a comp or of a footage item | `sequence` (or `camera`), `frame`, `width`: a frame of the sequence | `artboard` (name or number, or `camera`), `width`: the artboard |
| `import_asset` | footage into the `NOLGIA imports` folder; `as: "layer"` also adds it to the active comp; or `color_preset`, a NOLGIA film stock installed as a LUT; or `film_look`, NOLGIA's shared film looks installed as LUTs (both below) | media into the `NOLGIA imports` bin; or `color_preset`, a NOLGIA film stock installed as a LUT; or `film_look`, NOLGIA's shared film looks installed as LUTs (both below) | images embedded (or `as: "link"`) and SVG, PDF or AI as groups, on a `NOLGIA imports` layer; with nothing open, the image opens as a document |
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

**Cut the pauses in Premiere Pro (`pauses`).** Shortens the pauses in a talk,
an interview or a podcast on a copy of the sequence. NOLGIA Agent sends it with
`nolgia_app_cut_pauses`. It is free, and the sound stays on this computer.

- **Arguments:** `action` is `"find"` (default, changes nothing) or `"cut"`;
  `sequence` (default the active one); `voice_tracks`, the audio tracks people
  talk on (default: every audio track that is on, except music and effects);
  `leave_tracks`, tracks that stay whole (default: the music and effects
  tracks); `min_pause` (default 0.6 s: only longer pauses are cut); `keep`
  (default 0.3 s: what stays of each); `trim_ends` (default false: also shorten
  the quiet before the first word and after the last); `leave_pauses`, frames
  inside pauses to leave as they are. A frame that is in no pause is named in
  the answer, and a cut then does not start.
- **Tracks:** music and effects are told by their names. A camera's own sound,
  a clip with the same name as the picture over it, always counts as a voice
  track, so it can never be left behind and lose its picture.
- **Listening:** Premiere exports each voice track as a WAV from a temporary
  copy of the sequence, and NOLGIA measures the level every 10 ms and takes the
  louder track at each moment. Quiet is 34 dB under the voice, or 6 dB over the
  room when the room is louder than that. A sound alone in a pause that is
  27 dB or more under the voice, as a breath is, counts as part of the pause;
  the answer lists those in `soft_sounds` with their frames. A track that has
  clips but plays nothing is asked about before anything is cut, because a
  soloed track can silence the others. When the voice
  and what is under it are closer than 20 dB (music, a loud room), NOLGIA says
  so and cuts nothing. A transcript is never used for this: its word times run
  up to 0.15 s late.
- **Cutting:** each pause is closed on a copy of the sequence with Premiere's
  own Extract, on every track at once, so cameras, separate sound and titles
  stay in sync. Linked clips, effects, keyframes, transitions, captions and
  markers go along. A marker inside a cut pause goes with it, and the answer
  says so. Cuts are on whole frames, rounded so that they only ever keep more.
- **Checking:** NOLGIA reads the copy back and compares the start and end of
  every clip on every track with the plan. If one is off, or if the timeline
  changed while NOLGIA was listening, the copy is removed and the answer says
  why, or names the copy when Premiere would not remove it. Your own sequence is
  never changed.
- **While it runs:** NOLGIA's copy is the open sequence, so every other command
  for Premiere Pro except `info` is refused until the job is done or cancelled.
- **Result:** `pauses`, `removed_seconds`, `length_before`, `length_after`,
  `longest` (up to 20, with their frames), `soft_sounds`, `voice_tracks`,
  `left_alone` and,
  after a cut, `copy`, `clips_checked` and `note`. Long work comes back as
  `{job_id, running}`; follow it with `action: "status"` or stop it with
  `action: "cancel"`, which removes the copy.

**Line cameras up by their sound in Premiere Pro (`sync`).** Cameras, sound
recorders and phones that heard the same thing are moved to where they belong,
on a copy of the sequence. It is free, and the sound stays on this computer.
Put every recording on the timeline first, in any order, and cut after.

- **Arguments:** `action` is `"find"` (default, says what belongs where and
  changes nothing) or `"sync"`; `sequence` (default the active one);
  `leave_tracks`, tracks that stay as they are (default: music and effects
  tracks, told by their names). A clip linked to one on such a track stays too.
- **What moves together:** a picture with its sound (linked, or from one file
  and in step with each other), the tracks one recorder wrote (the same start
  and end, and files of the same length), and the pieces cut from one
  recording, each back to the time it was recorded at. The recording with the
  longest piece stays where it is, and the others are found in it or in each
  other. What is left is compared again on its own, so a second scene on the
  timeline is lined up too; `scene` says which clips belong together.
- **Listening:** Premiere exports each audio track as a WAV from a temporary
  copy of the sequence. NOLGIA slides the rise and fall of the level of one
  clip along the other, then compares up to 16 passages of the sound itself
  around the best places. They have to agree. Clips must share 2.5 s; 10 s or
  more is found far more often. `status` in the answer is `synced`, or `about`
  when only the first step was sure: then the place can be a frame off.
- **Takes filmed to a song:** a beat or a chorus that comes back fits more than
  one place. NOLGIA takes the sound of one place out of the other and looks for
  the rest in the clip. To sync to a song, leave its track out of
  `leave_tracks`. When the file names say that one camera recorded several of
  these takes, the note says so, because on the timeline they would lie over each
  other.
- **Not guessed at:** a clip that stays where it is says why in `status`:
  `not_found` (in none of the others), `several` (fits more than one place),
  `short` (under 2.5 s), `silent`, `no_sound`, `off` (switched off), `locked`,
  `speed` or `left`. A short or silent piece still moves when another piece of
  its recording was found.
- **Placing:** pictures land on whole frames, sound alone may start inside a
  frame. A clip whose place is taken goes to the next free track that is on and
  not locked, or to a new one. When something would start before the sequence
  does, everything moves right and the answer says how far; markers and
  captions do not move. Transitions on a clip that moves are taken off on the
  copy, because Premiere leaves them behind.
- **Clock drift:** two devices count time a little differently. Pieces of one
  recording that lie far apart each go by the clock NOLGIA measured between
  them. One long clip is in sync in its middle, and `drift_seconds` says how
  far apart its ends are when that is over half a frame. NOLGIA does not
  stretch the sound.
- **Checking:** NOLGIA reads the copy back and compares the track, start, end
  and links of every clip with the plan. If one is off, or the timeline changed
  meanwhile, the copy is removed. Your own sequence is never changed.
- **Result:** `reference`, `synced`, `clips` (each with `start_seconds`,
  `status`, `moved_seconds`, `to_tracks`, `drift_seconds`) and, after a sync, `copy`,
  `clips_checked`, `transitions_removed` and `note`. Long work is a job with
  `status` and `cancel`, and other commands wait for it, as with `pauses`.

**A title on the timeline in Premiere Pro (`place`).** Puts one title, graphic
or still from your library on the sequence at an exact frame. NOLGIA Agent
sends it with `nolgia_app_place`, for example after it makes a transparent name
title. It costs no credits.

- **Arguments:** `asset_id`; `at` (seconds from the start of the sequence) or
  `frame` (default: the playhead); `seconds` (default: the file's own length);
  `track`, such as `"V3"`; `sequence` (default the active one).
- **Where it goes:** the first free video track above every picture in that
  stretch. Locked tracks and tracks that are switched off are passed over. When
  none is free, NOLGIA adds one on top. It never covers a clip: a `track` that
  is taken there is refused.
- **Size:** a file of another size than the sequence is fitted to the frame. A
  smaller picture of another shape, such as a logo, keeps its own size.
- **Checking:** NOLGIA reads every clip before and after. If one is not where it
  was, or the title is not on its frame, the title is taken out wherever it
  landed and the answer says so. A file whose own length ends inside a frame
  takes all of that frame, so that one has to be free too.
- **Not placed:** files with sound, because Premiere would write their sound
  over an audio track, and files past the end of the sequence. Use
  `import_asset` for those.
- **Result:** `sequence`, `track`, `new_track`, `start_frame`, `end_frame`,
  `seconds`, `clips_checked` and the file's `path`. A length longer than the
  file gives `own_length_only`.

**Each clip's camera in Premiere Pro (`grade`, `action: "inspect"`).** Before
camera log footage is graded, NOLGIA reads which camera recorded each clip and
the log it was recorded in, with the rules and words of NOLGIA for DaVinci
Resolve. Nothing in the project changes: no clip, effect or
setting. NOLGIA Agent sends it with `nolgia_app_grade`, `app: "premiere"`.

- **Arguments:** `action` is `"inspect"`, the only action in Premiere Pro
  (the others are refused, with what to do instead); `clips` is `"all"`
  (default), `"selected"`, `"current"` (the top clip under the playhead) or a
  list of clip numbers; `frames` is how many frames of a clip are read when
  its picture must decide, 1 to 5 (default 3). Clips are numbered from 1 in
  the order they start on the active sequence, the lower track first.
  Titles, graphics, adjustment layers and nested sequences are left out.
- **The signals, in order:**
  1. Premiere Pro's color space for the clip (`getColorSpace`). A log
     Premiere reads from the file, or one set in Override Media Color Space,
     is sure. Rec. 709 says nothing: Premiere reports it for any file whose
     log it does not read (Canon Log 3 among them).
  2. The clip's XMP and Premiere's own metadata. A log named in a field the
     camera fills (`tiff:Make`, `tiff:Model`, `exif:`) is sure. A log named
     in a field a person types (a description, a log note, a comment, the
     clip's name) is a hint the picture must confirm.
  3. The file's own MP4 or QuickTime boxes: the make, the model, Apple's
     metadata keys and Sony's NonRealTimeMeta XML. At most 4 MB is read, and
     never the media.
  4. A Sony sidecar XML next to the clip (`C0001M01.XML`).
  5. The file name: a camera's naming pattern names the maker, never the log.
  6. The picture, when nothing names the log. A few frames of the clip's
     media alone come from a temporary sequence in a temporary bin
     (`NOLGIA camera check (temporary)`), both removed after, so no effect,
     other track or letterbox is in them. Each frame is read on a 160 by 90
     grid for what a log recording has: blacks lifted off the floor, a top
     well under the range, and little color for its contrast. The
     thresholds are Resolve's (nolgia-resolve `docs/camera-detect.md`). On
     Resolve's made footage read as 8-bit PNGs, as Premiere writes them, no
     picture is called the wrong kind; what the rule cannot tell, it calls
     unclear. Offline media is not read. Black bars in the media itself
     (a row or column at the frame's edge all one value, at most a quarter
     of the range, the smaller of the two on each axis) are left out first,
     with Resolve's rule (`measure.clip_box`): that black is no camera's. A
     frame with no bars is read whole. When bars were left out, a picture
     that reads as log does not settle the log alone: the clip is asked
     about, Rec. 709 among its choices, since a Rec. 709 picture's own
     crushed black at two edges looks like bars.
- **Result:** `sequence`, `clips`, `override_list` (the entries of
  Premiere's Override Media Color Space list), `working_color_space`,
  `cameras_note`, and `not_measured` when the time ran out before a clip's
  picture was read. Each clip has `clip`, `name`, `track`, `start_frame`,
  `end_frame`, `path`, `color_space`, `camera`, `camera_found_by` and
  `camera_sure`, and where they apply `camera_label`, `camera_maker`,
  `camera_model`, `camera_choices`, `camera_ask`, `camera_unmapped`,
  `camera_measured`, `camera_converted`, `camera_override` and `lumetri`.
  `camera_converted` means Premiere already converts the clip from its log.
  `camera_override` is the entry of Premiere's own list for the clip's log,
  to set with `setOverrideColorSpace`; it is null when the list has none.
- **Never a guess:** a clip whose `camera_sure` is false has `camera_ask`, a
  question that names the clip and its choices. The agent asks the person
  about those clips only.
- **Workflow:** "Grade camera log footage in Premiere Pro"
  (`presets/premiere/log-grade.md`) reads the clips with it first.

**Match to reference pictures in Premiere Pro (`grade_ref`).** The person
gives one picture or several (a film still, a frame from another job), and
NOLGIA sets each clip's Lumetri Color Basic Correction so the clip measures
like them: Exposure, Contrast, Highlights, Shadows, Whites, Blacks,
Temperature, Tint and Saturation. It is the Premiere half of NOLGIA for
DaVinci Resolve's match, with the same measure. The pictures are
read on this computer by the panel: nothing is uploaded and it costs no
credits. NOLGIA Agent sends it with `nolgia_app_grade`, `app: "premiere"`
and `reference`.

- **Arguments:** `reference` is the full path of a picture (JPEG, PNG, WebP,
  BMP or GIF), or a list of up to 12, counted as one sample with each picture
  the same weight. `action` is `"apply"` (default) or `"inspect"`, which reads
  the pictures' numbers and each clip's and changes nothing. `clips` as for
  `grade`. `match` is a hero clip's number: the hero is matched to the
  pictures and every other clip gets the hero's change on its own values.
  Without it, each clip is matched on its own. `strength` is how much of the
  match goes on, 0 to 1 or a percent (default all of it). `frames` is how
  many frames of a clip are read each time, 1 to 3 (default 1).
- **What a clip needs:** exactly one Lumetri Color (the Log grade workflow
  adds one to each clip) and no keyframes on those nine controls. Other clips
  are left as they are and named in `skipped`, with the reason.
- **The measure:** NOLGIA for DaVinci Resolve's (`grading/refmatch.py`), read
  in Rec. 709 display code, since Premiere's default working space converts
  and tone maps a log clip before any effect. Each picture and frame is read
  on a 160 by 90 grid without its bars: black, mid and white per channel and
  of luma (the 2nd, 50th and 98th percentile), and the chroma's mean and
  spread in shadows, mids and highlights, the bands split at the pictures'
  own luma. On the same pictures the port gives Python's numbers exactly.
  Bars are left out as Resolve leaves them out. A reference picture loses
  any even rows and columns at its edges, then 1% more, with 3 in 255 of
  difference allowed for a JPEG's noise (Resolve compares exact values). A
  clip's frame loses only dark bars, the smaller of the two on each axis, as
  in the camera check, and a frame without them is read whole.
- **The fit:** Adobe does not publish what each control does to a pixel, so
  NOLGIA measures instead of modeling it. A clip's frame comes from its own
  sequence with the video tracks above it turned off, then on again, so its
  own effects are in it and nothing over it. Each control is moved once to
  learn how it moves the numbers, then a few damped least squares steps
  follow, each set by name, read back and measured. The values that measured
  closest are kept, the clip's own included, so a clip is never left further
  from the pictures than it was. A match moves Exposure at most 2 stops and
  the other controls at most 40 to 50, about where Resolve holds its match;
  Highlights, Shadows, Whites and Blacks cost more, so the fit reaches for
  them last. Matching a clip takes 10 to 16 frame reads.
- **Result:** `sequence`, `reference` (the pictures' names and `numbers`),
  `hero`, `clips`, `skipped`, `not_matched` when the time ran out, and a
  `note` on reading the numbers. Each clip has `before` and `after`, each
  with the nine `values`, the `numbers` and the `gap` (tone: the largest
  difference in luma's black, mid or white; chroma: the largest difference
  in a band's chroma mean), `changed`, `closer`, `held` (controls stopped at
  the most a match may move them), `reads`, and `problem` when Premiere did
  not take a value, after which the clip's values are put back.
- **Asks first:** with Ask before running on, the person approves the match
  in the panel, as for `run`.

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

**`run`** evaluates ExtendScript in the app. The code sees `print()`, `log()`,
`console.log/info/warn/error` and `$.writeln` (captured as stdout; warn and error
as stderr), and `alert()` writes to stderr instead of opening a dialog. `value`
is what the code puts in `result`, else the value of its last statement, or
what it returns when it uses `return` at the top level. It is turned into JSON:
app objects become their names, files their paths, dates ISO text. A failure
returns the error with its line number and the lines around it. After Effects
groups each run into one undo step, and closes any undo group the code opened
and left open (it failed before its `app.endUndoGroup()`), so your own later
steps are not folded into it. ExtendScript cannot be stopped from outside, so
NOLGIA puts a clock check into the condition of every `for`, `while` and `do`
loop before the code runs (`core/loopguard.js`): when the time is over, the loop
stops, the app is free again, and the answer says that what the code did before
is still in the document. Code it cannot follow runs as it is. One long call
into the app has no loop to stop: then NOLGIA stops waiting and says so, and the
app finishes it on its own.

An app can refuse a script with "EvalScript error." and nothing else. Each call
leaves its number in the app when it starts, so NOLGIA can ask whether it ran. A
call that never started is sent again once. For one that started, the answer says
that part of it may be done.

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
| `NOLGIA_LUT_DIR` | the LUT folder `color_preset` and `film_look` install into (it holds `Creative` and `Technical`); default the per-user Adobe one |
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
# dist/nolgia-adobe-<version>.zxp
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

0.3.7 (December 19, 2026): the shared state signs and one main button
(DaVinci Resolve and Final Cut Pro get the same). Each state has one sign and one word, the same in the three
plugins: Working (a white half circle that turns), Waiting for you (an amber
diamond), Finished (a green check), Failed (a red cross), and Stopped, Denied
or Not answered in time (a gray square), and Answered (a gray check). They
lead the progress card's line,
each request and command in Details, and a request's first line. Colored
dots used to mark everything, and amber meant four things (busy, running or
waiting, stopped, and the working line); amber now means only a request
waiting for you. The bar takes its state's color: white working, amber
waiting, green finished, red failed, gray stopped. A command you denied, or
did not answer in time, is gray and is not reported as a failure: "Denied:
you clicked Deny, so running code did not happen." or "Not answered in time:
running code waited for your OK too long, so it did not happen.", then what
ran before that, which stays. A chat turn you stopped reads "Stopped: what
ran before that stays: ..." or "Stopped: nothing ran in Premiere Pro." In
Details each command keeps its sign with the activity list's word (Received,
Running, Done, Failed, Expired), Stopped for one called off; a command that
ran and expired before NOLGIA took its result is a failure. When
NOLGIA Agent asks you a question with answers to pick, the card reads
"Waiting for you: NOLGIA Agent asked a question.", and once you answer, that
request reads Answered in Details. A reply
NOLGIA ended at the time limit reads "Failed: It reached the time limit for
one reply." (it read "Stopped"). The main button (Send, a request's action,
Update, Sign in) is Backlight Blue with dark text, in place of orange, and
links are underlined. The progress card moved from the top of the panel to
just above the chat box, and still stays in view as you scroll. The status
line became the connection line at the top, with Pause beside it and
Settings, which folds the account, the switches, transcripts and Sign out;
nothing was removed. The price sits beside Send. Deny now comes before a
request's action. Spacing is 4, 8 and 16 px, and every color is 4.5:1 or
better (the faint gray was 3.6:1). Fixed on the way, since 0.3.2: the
panel's chat never got the app's commands, so the bar never showed one
("Exporting from Premiere Pro", the "4 of 6" fill) and Details had no
commands; that fix is in 0.3.4, with "No commands in Premiere
Pro." in Details no longer one word a line. Unit tests for every sign, word
and the connection line; the panel in headless Chromium at 320 px fed each
state, before and after; the end-to-end test in After Effects 25.6, Premiere
Pro 26.2.0 and Illustrator 30.0.0 on Windows 11 (64 checks), with the panel
seen in Premiere Pro working, waiting for you and failed. Not run on a Mac.

0.3.8 (December 31, 2026): cut the pauses in a talk, in Premiere Pro.
NOLGIA listens to the voice tracks, shortens every pause over
0.6 s to 0.3 s on a copy of the sequence, on all tracks at once, and checks
every clip on the copy before it hands it over (`pauses`, above). Unit tests
for the listening, the plan, the check and the whole command; the command in
Premiere Pro 27.0.1 on Windows 11 ("Cutting pauses", below). Also new: a title,
a graphic or a still goes on the timeline at an exact frame, on a free track
only (`place`, above), run in the same app ("Placing titles", below).
Cameras and recorders are lined up by their sound (`sync`, above), run in the
same app ("Lining cameras up", below).
And in After Effects, Premiere Pro and Illustrator, a loop that never ends stops
when its time is over: in Premiere Pro 27.0.1 on Windows 11, four
kinds of endless loop each stopped at 3.0 s of a 3 s limit, and a loop of 1.5
million steps took 0.51 s in place of 0.11 s. The signed package passes
`tests/e2e_adobe.py` in After Effects 27.0.1, Premiere Pro 27.0.1 and
Illustrator 31.0.1, on Windows 11 and on macOS 27.2.1 (Apple silicon), the new
commands and the loop included. Updating 0.3.7 to this version with Adobe's
installer works on Windows. On that Mac Premiere Pro froze once: it was showing
its Initializing GPU window, as it does the first time after an install, when a
preview was asked for, and each waited for the other. Now nothing that draws or
renders starts while Premiere has a window of its own open. It waits for the
window to close, and says so when it stays.

0.3.6 (December 19, 2026): clips matched to reference pictures on Lumetri
Color's Basic Correction in Premiere Pro. A new command, `grade_ref`, takes one to 12 reference pictures and
sets each clip's nine Basic Correction values (Exposure, Contrast,
Highlights, Shadows, Whites, Blacks, Temperature, Tint, Saturation) so the
clip measures like the pictures. The pictures are read on this computer, so
nothing is uploaded and no credits are spent. With a hero clip, the hero is
matched and every other clip gets the hero's change on its own values;
without one, each clip is matched on its own. Each value is set by name and
read back, each clip is measured again after, and a clip keeps the closest
values measured, so it never ends further from the pictures. The video
tracks above a clip are turned off while it is measured and back on after.
A clip needs exactly one Lumetri Color with no keyframes on those nine
values; other clips are left as they are and named with the reason. With
Ask before running code on, the person approves the match first ("Match
clips"). The measure is NOLGIA for DaVinci Resolve's, ported: both give the
same numbers on a shared set of pictures. NOLGIA Agent reaches it through
`nolgia_app_grade` with `reference`. Premiere Pro shows its own "Exported
frame" notice for each frame read. Unit tests; the end-to-end test in
Premiere Pro 26.2.0 on Windows 11 matches a clip to a brighter, warmer copy
of its picture, finds the values in Effect Controls and no track left off.
Not run on a Mac.

0.3.5 (December 19, 2026): NOLGIA finds each clip's camera and log in
Premiere Pro before a grade (the same rules as NOLGIA for DaVinci
Resolve). A new command, `grade` with action `inspect`, reads each clip of
the active sequence and changes nothing. Premiere's own color space for the
clip comes first, then the clip's metadata, the file's own boxes, a Sony
sidecar and the file name, and last the picture: a few frames of the clip's
media alone, from a temporary sequence removed after. Black bars in the
media are left out first, with Resolve's rule. Each clip is either sure,
with how it was found, or a question that names the clip and its choices,
and says whether Premiere already converts it and which entry of Override
Media Color Space would. NOLGIA Agent reaches it through `nolgia_app_grade`
with `app: "premiere"`. Unit tests, with Resolve's own pictures and numbers;
the end-to-end test in Premiere Pro 26.2.0 on Windows 11 reads the cameras of
its test sequence and leaves no temporary bin or sequence behind. Not run on
a Mac.

0.3.4 (December 18, 2026): the bar says plainly how a request ended, and the
activity is grouped by request (the DaVinci Resolve plugin got
the same). When a turn ends, the bar reads
"Finished" with the first sentence or two of the Agent's reply (or what its
commands did, when the reply has no words) and the time it took, "Failed"
with what went wrong and what to do next, or "Stopped"; it used to read
"Done in 5:32" with "NOLGIA Agent's reply is in the chat". A failed command
stays on the bar in red while the turn works and after it ends, and a
request that fails while a chat turn works shows as "Also failed". Commands
from an outside agent are a request of their own, on the bar and in
Details. Activity is now Details, hidden until Show details is clicked: one
row per request with its commands under it. The panel keeps the last 60
commands (it was 20). The update line now says plainly that this copy is out
of date and to update, with both versions ("Update NOLGIA for Adobe: you have
0.3.4, and 0.3.5 is out."), and Update is the main button; it used to read
"NOLGIA for Adobe 0.3.4 is out.". A long error on the bar ends at a sentence
or a word (a cut at 160 characters left "through )" in Premiere Pro). Unit
tests against the mock API; the panel in headless Chromium at 320 px fed each
state; the end-to-end test in After Effects 25.6, Premiere Pro 26.2.0 and
Illustrator 30.0.0 on Windows 11, with the panel seen in Premiere Pro. Not
run on a Mac.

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

Cutting pauses (the `pauses` command kind), on December 31, 2026, in Premiere
Pro 27.0.1 on Windows 11, on test footage with the frame number in the picture
and recorded readings as the voice. A one minute sequence at 23.976 fps with two
cameras (one starting two seconds late), a separate recorder, music, a title, a
Lumetri Color effect and a keyframed zoom: 13 pauses, 10.3 s shorter, in 5.9 s.
Both cameras showed the same moment on each side of the joins, and a
transcript of the copy had the same 108 words. A 24 minute talk at 29.97 fps
drop frame with two cameras and a recorder: 194 pauses, 2 min 18 s shorter, all
978 clips where the plan put them, in 52 s. Also a sound file that ends half way
through a frame, a copy removed while another project was in front, 25 and
59.94 fps, a sequence that starts at one hour, one that counts frames, a locked
track, a caption track, markers, and a cut stopped halfway. On a Mac only the
short sequence of `tests/e2e_adobe.py` has run.

Lining cameras up (the `sync` command kind), on December 31, 2026, in Premiere
Pro 27.0.1 on Windows 11, with recorded readings played through simulated
rooms, microphones and clocks, so every true time is known. Two cameras (one
stopped and started again), a phone and a two track recorder at 25 fps, laid
out of sync on their own tracks and then all on one track: every picture on
its true frame both times, all links kept, in 12 s and 6 s. The same at 29.97
fps drop frame with a camera cut into pieces, a dissolve, a blur, a locked track
and a slowed clip. The same with a camera that records two microphones, one whose
sound was unlinked, two recorders cut to the same start and end, a long song
nobody heard and a second scene, all on one timeline; with two 5.1 recordings;
and with three takes filmed to a song made of loops. An hour of sound with two
long clips and one of 9 s: all in place, in 95 s, 55 of them Premiere's export.
A second sync of a synced sequence changed nothing.

Outside Premiere, on 7,442 pairs of clips through six simulated microphones:
none in a wrong place, and none of as many strangers taken for a match. Not
found were 25% of the 4 s clips, 12% of the 6 s clips and 2% of the 10 s clips;
of those of 20 s and more, all were found. Two far microphones can be 5 ms apart.
On 402 takes filmed to five songs: none in a wrong place, all 110 of 30 s and more
found, 86% of those of 15 s and 76% of those of 8 s. Three hours of sound with clocks
50, 80 and 150 millionths apart: found, 0.1 ms off in the middle at the most.

On the sound of 27 clips from a real shoot, all from one camera: of 10,760 pairs of
pieces from different clips (takes to the same song left out), none was joined. A second recorder was made from 25
of them, with another tone, an echo, noise and its own clock: 23 found, none in a
wrong place, and the two missed were 5 and 6 s long and nearly silent. Eleven of
these clips and three such recorders on one timeline in Premiere Pro 27.0.1: the
recorders landed within 3 ms of their true place, and five takes to one song
within 0.03 s of each other. Not run on a shoot with two real cameras or a real
recorder yet. On a Mac only the
short sequence of `tests/e2e_adobe.py` has run.

Placing titles (the `place` command kind), on December 31, 2026, in Premiere
Pro 27.0.1 on Windows 11: a transparent ProRes 4444 title and a PNG still in
sequences at 23.976, 25, 29.97, 30 and 59.94 fps, drop frame and not, one that
starts at one hour, one that counts frames, one with a caption track, one with a
locked track and a 24 minute talk. Each landed on its frame with its length, on
a free track or a new one, and the other clips stayed where they were. Exported
frames show the picture through the title, in HD and in 4K, with the title
fitted to the frame. The first try at a shorter title came out one frame short;
the check caught it and took the title out, and the length is exact since. A 24
fps title at 29.97 fps, with a clip starting on its last frame, went to the next
free track; one went in at 75 minutes. On a Mac only the
short sequence of `tests/e2e_adobe.py` has run.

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
