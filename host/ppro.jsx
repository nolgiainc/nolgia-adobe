// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 NOLGIA Inc
//
// NOLGIA for Premiere Pro: the app side of each command.
//
// Frames count from 0 at a sequence's first frame, at the sequence's own
// frame rate. Premiere's times are "ticks": 254016000000 per second.

(function (N) {
  var A = {};
  var TICKS = 254016000000;
  var BIN_NAME = "NOLGIA imports";
  var H264_PRESETS = [
    "MediaIO/systempresets/4E49434B_48323634/00 - Match Source - High bitrate.epr",
    "MediaIO/systempresets/4E49434B_48323634/01 - Match Source - High bitrate.epr",
    "MediaIO/systempresets/4E49434B_48323634/00 - Match Source - Medium bitrate.epr"
  ];

  function project() {
    if (!app.project || !app.project.rootItem) N.fail("Premiere Pro has no project open. Open or create one first.");
    return app.project;
  }

  function hasProject() {
    try {
      return Boolean(app.project && app.project.rootItem && app.project.path);
    } catch (e) {
      return false;
    }
  }

  function dirty() {
    try {
      if (typeof app.project.isDirty === "function") return Boolean(app.project.isDirty());
    } catch (e) {}
    try {
      if (typeof app.project.dirty === "boolean") return app.project.dirty;
    } catch (e2) {}
    return null;
  }

  function documentInfo() {
    if (!hasProject()) return { name: "" };
    var path = String(app.project.path);
    return { name: String(app.project.name), path: path };
  }

  function ticksPerFrame(seq) {
    var tb = Number(seq.timebase);
    return tb > 0 ? tb : TICKS / 30;
  }

  function fps(seq) {
    return TICKS / ticksPerFrame(seq);
  }

  function frameOfTicks(seq, ticks) {
    return Math.round(Number(ticks) / ticksPerFrame(seq));
  }

  function frameCount(seq) {
    return frameOfTicks(seq, seq.end);
  }

  function sequences() {
    var out = [];
    var list = project().sequences;
    for (var i = 0; i < list.numSequences; i++) out.push(list[i]);
    return out;
  }

  function findSequence(target, required) {
    var list = sequences();
    if (target !== null && target !== undefined && target !== "") {
      for (var i = 0; i < list.length; i++) {
        if (list[i].name === String(target) || String(list[i].sequenceID) === String(target)) return list[i];
      }
      var names = [];
      for (var j = 0; j < list.length && j < 30; j++) names.push(list[j].name);
      N.fail("There is no sequence named " + target + ". Sequences: " + (names.join(", ") || "none") + ".");
    }
    if (app.project.activeSequence) return app.project.activeSequence;
    if (list.length === 1) return list[0];
    if (!required) return null;
    if (!list.length) N.fail("This project has no sequence. Make one first.");
    N.fail("No sequence is open. Open one in the Timeline, or name it (sequence).");
  }

  // Make `seq` the active sequence (the Program Monitor shows it). Returns
  // the sequence that was active before.
  function activate(seq) {
    var before = app.project.activeSequence;
    if (!before || before.sequenceID !== seq.sequenceID) {
      app.project.openSequence(seq.sequenceID);
      app.project.activeSequence = seq;
    }
    return before;
  }

  function trackInfo(track, index, seq) {
    var info = { index: index + 1, name: track.name, clips: track.clips.numItems };
    try {
      info.muted = track.isMuted();
    } catch (e) {}
    return info;
  }

  function clipInfo(seq, clip, trackKind, trackIndex) {
    var info = {
      name: clip.name,
      track: trackKind + (trackIndex + 1),
      start_frame: frameOfTicks(seq, clip.start.ticks),
      end_frame: frameOfTicks(seq, clip.end.ticks)
    };
    try {
      if (clip.projectItem) info.source = clip.projectItem.name;
    } catch (e) {}
    return info;
  }

  function sequenceInfo(seq, detailed) {
    var info = {
      name: seq.name,
      id: String(seq.sequenceID),
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      fps: N.round(fps(seq), 3),
      frames: frameCount(seq),
      duration: N.round(Number(seq.end) / TICKS, 3),
      video_tracks: seq.videoTracks.numTracks,
      audio_tracks: seq.audioTracks.numTracks
    };
    if (!detailed) return info;
    try {
      info.current_frame = frameOfTicks(seq, seq.getPlayerPosition().ticks);
    } catch (e) {}
    try {
      // Without in and out points Premiere answers a large negative time.
      var inTicks = Number(seq.getInPointAsTime().ticks);
      var outTicks = Number(seq.getOutPointAsTime().ticks);
      info.in_frame = inTicks >= 0 ? frameOfTicks(seq, inTicks) : null;
      info.out_frame = outTicks >= 0 ? frameOfTicks(seq, outTicks) : null;
    } catch (e2) {}
    try {
      info.timecode_start = seq.getZeroPoint ? frameOfTicks(seq, seq.getZeroPoint()) : 0;
    } catch (e3) {}
    var v = [];
    var a = [];
    var i;
    for (i = 0; i < seq.videoTracks.numTracks; i++) v.push(trackInfo(seq.videoTracks[i], i, seq));
    for (i = 0; i < seq.audioTracks.numTracks; i++) a.push(trackInfo(seq.audioTracks[i], i, seq));
    info.video_track_list = v;
    info.audio_track_list = a;
    var selected = [];
    try {
      var sel = seq.getSelection();
      for (i = 0; i < sel.length && i < 100; i++) selected.push(sel[i].name);
    } catch (e4) {}
    info.selected_clips = selected;
    return info;
  }

  var TYPE_NAMES = { 1: "clip", 2: "bin", 3: "root", 4: "file" };

  // Bins with their item counts, a few levels deep.
  function binTree(item, depth, path, out, counts) {
    for (var i = 0; i < item.children.numItems; i++) {
      var child = item.children[i];
      if (child.type === ProjectItemType.BIN) {
        var p = path ? path + "/" + child.name : child.name;
        out.push({ path: p, items: child.children.numItems });
        counts.bins++;
        if (depth < 4) binTree(child, depth + 1, p, out, counts);
      } else if (child.type === ProjectItemType.CLIP || child.type === ProjectItemType.FILE) {
        var isSeq = false;
        try {
          isSeq = child.isSequence();
        } catch (e) {}
        if (isSeq) counts.sequences++;
        else counts.clips++;
      }
    }
  }

  // ------------------------------------------------------------- commands

  A.snapshot = function () {
    return { document: documentInfo(), dirty: hasProject() ? dirty() : false, app_version: String(app.version) };
  };

  A.info = function () {
    var p = project();
    var doc = documentInfo();
    doc.dirty = dirty();
    var bins = [];
    var counts = { bins: 0, clips: 0, sequences: 0 };
    binTree(p.rootItem, 0, "", bins, counts);
    var list = sequences();
    var brief = [];
    for (var i = 0; i < list.length && i < 200; i++) brief.push(sequenceInfo(list[i], false));
    var selection = [];
    try {
      var sel = app.getCurrentProjectViewSelection();
      for (i = 0; sel && i < sel.length && i < 100; i++) selection.push(sel[i].name);
    } catch (e) {}
    var active = app.project.activeSequence;
    return {
      app_version: String(app.version),
      document: doc,
      project: { root_items: p.rootItem.children.numItems, bins: counts.bins, clips: counts.clips, sequences: counts.sequences },
      active_sequence: active ? sequenceInfo(active, true) : null,
      sequences: brief,
      bins: bins.slice(0, 300),
      selected_items: selection
    };
  };

  // What makes Premiere draw or render. It waits for the graphics card, and
  // while Premiere shows a window of its own, such as Initializing GPU after an
  // install, that window waits for this script: Premiere stays frozen until it
  // is force quit (NOL-3222, seen on a Mac). So none of these starts while a
  // window is open.
  var DRAWS = { preview: 1, "export": 1, transcribe_audio: 1, camera_frames: 1, match_frame: 1, pauses_sound: 1 };

  A.blocked = function (kind, args) {
    if (DRAWS[kind] !== 1 && !(kind === "run" && /exportFrame|exportAsMediaDirect/.test(String(args.code)))) return false;
    try {
      app.enableQE();
      return String(qe.getModalWindowID() || "") !== "";
    } catch (e) {
      return false; // a Premiere that cannot say
    }
  };

  // A still of `seq` at `frame` through the QE DOM (the one Premiere call
  // that writes a frame). Writes <base>.png; returns its path.
  function exportFrame(seq, frame, base) {
    app.enableQE();
    var before = activate(seq);
    var position = seq.getPlayerPosition();
    var tpf = ticksPerFrame(seq);
    var q = qe.project.getActiveSequence();
    if (!q) N.fail("Premiere Pro could not open " + seq.name + " for a still.");
    var file = N.file(base + ".png");
    try {
      if (frame !== null && frame !== undefined) seq.setPlayerPosition(String(frame * tpf));
      var timecode = q.CTI.timecode;
      q.exportFramePNG(timecode, file.fsName.replace(/\.png$/i, ""));
    } finally {
      try {
        seq.setPlayerPosition(position.ticks);
      } catch (e) {}
      if (before && before.sequenceID !== seq.sequenceID) {
        try {
          app.project.openSequence(before.sequenceID);
        } catch (e2) {}
      }
    }
    return file.fsName;
  }

  A.preview = function (args) {
    var seq = findSequence(args.target, true);
    var frame = args.frame;
    if (frame === null || frame === undefined) frame = frameOfTicks(seq, seq.getPlayerPosition().ticks);
    if (frame < 0 || frame > frameCount(seq)) {
      N.fail("Frame " + frame + " is outside " + seq.name + " (frames 0 to " + frameCount(seq) + ").");
    }
    var path = exportFrame(seq, frame, args.folder + "/frame");
    return {
      path: path,
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      frame: frame,
      sequence: seq.name,
      label: seq.name,
      background: "#000000"
    };
  };

  function importsBin() {
    var root = project().rootItem;
    for (var i = 0; i < root.children.numItems; i++) {
      var child = root.children[i];
      if (child.type === ProjectItemType.BIN && child.name === BIN_NAME) return child;
    }
    return root.createBin(BIN_NAME);
  }

  function samePath(a, b) {
    return String(a).replace(/\\/g, "/").toLowerCase() === String(b).replace(/\\/g, "/").toLowerCase();
  }

  // Brings a file into the NOLGIA imports bin and returns its project item.
  function importedItem(args) {
    project();
    if (args.kind === "vector" || args.kind === "model") {
      N.fail("Premiere Pro cannot import this kind of file (" + args.kind + ").");
    }
    var file = N.file(args.path);
    if (!file.exists) N.fail("The downloaded file is missing: " + args.path);
    var bin = importsBin();
    var ok = app.project.importFiles([file.fsName], true, bin, false);
    var found = null;
    for (var i = bin.children.numItems - 1; i >= 0; i--) {
      var child = bin.children[i];
      try {
        if (samePath(child.getMediaPath(), file.fsName)) {
          found = child;
          break;
        }
      } catch (e) {}
    }
    if (!found) N.fail("Premiere Pro did not import " + file.name + (ok === false ? "." : " (it may not read this format)."));
    return found;
  }

  A["import"] = function (args) {
    return { imported: [importedItem(args).name], bin: BIN_NAME };
  };

  function presetPath() {
    var base = String(app.path).replace(/\\/g, "/").replace(/\/?$/, "/");
    // On macOS app.path is the .app bundle; the presets are inside Contents.
    var bases = [base, base + "Contents/"];
    for (var b = 0; b < bases.length; b++) {
      for (var i = 0; i < H264_PRESETS.length; i++) {
        var f = new File(bases[b] + H264_PRESETS[i]);
        if (f.exists) return f.fsName;
      }
    }
    N.fail("Could not find Premiere Pro's H.264 export preset under " + base + "MediaIO/systempresets.");
  }

  A["export"] = function (args) {
    var seq = findSequence(args.target, true);
    var base = args.folder + "/" + args.stem;
    if (args.format === "png") {
      var frame = args.frames ? args.frames[0] : frameOfTicks(seq, seq.getPlayerPosition().ticks);
      var path = exportFrame(seq, frame, base + "-" + frame);
      return { path: path, sequence: seq.name, frames: [frame, frame], width: seq.frameSizeHorizontal, height: seq.frameSizeVertical };
    }
    if (args.format !== "mp4") N.fail("Premiere Pro exports mp4, png and prproj.");
    var out = N.file(base + ".mp4");
    var preset = presetPath();
    var mode = app.encoder.ENCODE_ENTIRE;
    var savedIn = null;
    var savedOut = null;
    var range = [0, frameCount(seq) - 1];
    if (args.frames) {
      range = args.frames;
      if (range[1] >= frameCount(seq)) N.fail("Frames " + range[0] + "-" + range[1] + " go past the end of " + seq.name + " (" + frameCount(seq) + " frames).");
      savedIn = seq.getInPointAsTime().ticks;
      savedOut = seq.getOutPointAsTime().ticks;
      var tpf = ticksPerFrame(seq);
      seq.setInPoint(String(range[0] * tpf));
      seq.setOutPoint(String((range[1] + 1) * tpf));
      mode = app.encoder.ENCODE_IN_TO_OUT;
    }
    var answer;
    try {
      answer = seq.exportAsMediaDirect(out.fsName, preset, mode);
    } finally {
      if (savedIn !== null) {
        try {
          seq.setInPoint(savedIn);
          seq.setOutPoint(savedOut);
        } catch (e) {}
      }
    }
    if (!out.exists) N.fail("Premiere Pro did not write the video" + (answer ? ": " + answer : "."));
    return {
      path: out.fsName,
      sequence: seq.name,
      frames: range,
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      duration: N.round((range[1] - range[0] + 1) / fps(seq), 3)
    };
  };

  // ---------------------------------------------------------- transcribe

  var MP3_PRESETS = ["MediaIO/systempresets/3F3F3F3F_4D503320/MP3 128kbps.epr"];
  var TEMP_BIN = "NOLGIA transcription (temporary)";

  function isMediaClip(item) {
    if (!item || (item.type !== ProjectItemType.CLIP && item.type !== ProjectItemType.FILE)) return false;
    try {
      if (item.isSequence()) return false;
    } catch (e) {}
    return true;
  }

  function mediaPath(item) {
    try {
      return String(item.getMediaPath() || "");
    } catch (e) {
      return "";
    }
  }

  function clipEntry(item) {
    var entry = { name: String(item.name), path: mediaPath(item), node_id: String(item.nodeId) };
    try {
      var d = Number(item.getOutPoint().seconds) - Number(item.getInPoint().seconds);
      if (d > 0) entry.duration = N.round(d, 3);
    } catch (e) {}
    return entry;
  }

  function eachItem(item, fn, depth) {
    for (var i = 0; i < item.children.numItems; i++) {
      var child = item.children[i];
      if (child.type === ProjectItemType.BIN) {
        if (depth < 12) eachItem(child, fn, depth + 1);
      } else if (fn(child) === true) {
        return true;
      }
    }
    return false;
  }

  function findItem(test) {
    var found = null;
    eachItem(project().rootItem, function (item) {
      if (test(item)) {
        found = item;
        return true;
      }
      return false;
    }, 0);
    return found;
  }

  // The clips a transcription is about: the selected clips in the Project
  // panel (or, with none, the clips selected in the active sequence), every
  // clip used in a sequence, or clips named by name or media path.
  A.transcribe_targets = function (args) {
    project();
    var out = [];
    var seen = {};
    var skipped = 0;
    var notFound = [];
    var note = "";
    function add(item) {
      if (!isMediaClip(item)) return;
      if (seen[item.nodeId]) return;
      seen[item.nodeId] = true;
      var entry = clipEntry(item);
      if (!entry.path) {
        skipped++;
        return;
      }
      out.push(entry);
    }
    if (args.clips === "selected") {
      var sel = null;
      try {
        sel = app.getCurrentProjectViewSelection();
      } catch (e) {}
      for (var i = 0; sel && i < sel.length; i++) add(sel[i]);
      if (!out.length) {
        var seq = app.project.activeSequence;
        if (seq) {
          var picked = seq.getSelection();
          for (var j = 0; picked && j < picked.length; j++) {
            try {
              if (picked[j].projectItem) add(picked[j].projectItem);
            } catch (e2) {}
          }
        }
      }
      if (!out.length) note = "Nothing is selected: select clips in the Project panel (or on the timeline), or pass clips.";
    } else if (args.clips === "sequence") {
      var target = findSequence(args.sequence, true);
      var groups = [target.videoTracks, target.audioTracks];
      for (var g = 0; g < groups.length; g++) {
        for (var t = 0; t < groups[g].numTracks; t++) {
          var clips = groups[g][t].clips;
          for (var c = 0; c < clips.numItems; c++) {
            try {
              if (clips[c].projectItem) add(clips[c].projectItem);
            } catch (e3) {}
          }
        }
      }
      if (!out.length) note = "Sequence " + target.name + " has no clips with media.";
    } else {
      for (var k = 0; k < args.clips.length; k++) {
        var want = String(args.clips[k]);
        var item = findItem(function (it) {
          return isMediaClip(it) && (it.name === want || samePath(mediaPath(it), want));
        });
        if (item) add(item);
        else notFound.push(want);
      }
      if (!out.length) note = "None of those clips are in the open project.";
    }
    var result = { clips: out, note: note };
    if (notFound.length) result.not_found = notFound;
    if (skipped) result.skipped_without_media = skipped;
    return result;
  };

  function mp3Preset() {
    var base = String(app.path).replace(/\\/g, "/").replace(/\/?$/, "/");
    var bases = [base, base + "Contents/"];
    for (var b = 0; b < bases.length; b++) {
      for (var i = 0; i < MP3_PRESETS.length; i++) {
        var f = new File(bases[b] + MP3_PRESETS[i]);
        if (f.exists) return f.fsName;
      }
    }
    N.fail("Could not find Premiere Pro's MP3 export preset under " + base + "MediaIO/systempresets.");
  }

  // The audio of one clip as an MP3, for NOLGIA's transcription: a temporary
  // sequence of just that clip in a temporary bin, exported and removed.
  A.transcribe_audio = function (args) {
    var p = project();
    var item = findItem(function (it) {
      return isMediaClip(it) && (String(it.nodeId) === String(args.node_id) || (!args.node_id && samePath(mediaPath(it), args.path)));
    });
    if (!item) N.fail("The clip is no longer in the open project.");
    var preset = mp3Preset();
    var before = app.project.activeSequence;
    var bin = p.rootItem.createBin(TEMP_BIN);
    var seq = null;
    var out = N.file(args.folder + "/" + args.stem + ".mp3");
    var answer = null;
    var seconds = null;
    try {
      seq = app.project.createNewSequenceFromClips("NOLGIA audio " + item.name, [item], bin);
      if (!seq) N.fail("Premiere Pro could not make a sequence of " + item.name + " to export its audio.");
      seconds = N.round(Number(seq.end) / TICKS, 3);
      answer = seq.exportAsMediaDirect(out.fsName, preset, app.encoder.ENCODE_ENTIRE);
    } finally {
      if (seq) {
        try {
          app.project.deleteSequence(seq);
        } catch (e) {}
      }
      try {
        bin.deleteBin();
      } catch (e2) {}
      if (before) {
        try {
          app.project.openSequence(before.sequenceID);
        } catch (e3) {}
      }
    }
    if (!out.exists) N.fail("Premiere Pro did not write the audio of " + item.name + (answer ? ": " + answer : "."));
    return { path: out.fsName, clip: String(item.name), duration: seconds };
  };

  // ------------------------------------------------------------- cameras

  var FRAMES_BIN = "NOLGIA camera check (temporary)";

  function spaceOf(cs) {
    if (!cs) return null;
    var out = {};
    var keys = [["name", "name"], ["transferCharacteristic", "transfer"], ["primaries", "primaries"], ["matrixEquation", "matrix"]];
    for (var i = 0; i < keys.length; i++) {
      try {
        var v = cs[keys[i][0]];
        if (v !== undefined && v !== null && v !== "") out[keys[i][1]] = typeof v === "number" ? v : String(v);
      } catch (e) {}
    }
    return out;
  }

  // Premiere Pro's own list for Clip > Modify > Color > Override Media Color
  // Space: the names of its entries (a property in 26.2, a call in some
  // versions).
  function overrideNames(item) {
    var names = [];
    try {
      var list = item.getOverrideColorSpaceList;
      if (typeof list === "function") list = list.call(item);
      for (var i = 0; list && i < list.length && i < 200; i++) {
        try {
          if (list[i] && list[i].name) names.push(String(list[i].name));
        } catch (e) {}
      }
    } catch (e2) {}
    return names;
  }

  // What Premiere Pro knows about a clip's media that may name its camera.
  function colorFacts(item) {
    var out = { name: String(item.name), path: mediaPath(item) };
    try {
      if (typeof item.getColorSpace === "function") out.color_space = spaceOf(item.getColorSpace());
    } catch (e) {}
    try {
      if (typeof item.getOriginalColorSpace === "function") out.original_color_space = spaceOf(item.getOriginalColorSpace());
    } catch (e2) {}
    try {
      out.xmp = N.xmpFields(item.getXMPMetadata(), 150);
    } catch (e3) {}
    try {
      out.project_metadata = N.xmpFields(item.getProjectMetadata(), 80);
    } catch (e4) {}
    try {
      if (typeof item.isOffline === "function") out.offline = Boolean(item.isOffline());
    } catch (e5) {}
    return out;
  }

  function lumetriCount(clip) {
    var n = 0;
    try {
      for (var i = 0; i < clip.components.numItems; i++) {
        if (clip.components[i].displayName === "Lumetri Color") n++;
      }
    } catch (e) {}
    return n;
  }

  // The video clips of a sequence that show camera media, numbered 1 up in
  // the order they start (the lower track first at the same start). Titles,
  // graphics, adjustment layers and nested sequences are left out.
  function cameraClips(seq) {
    var out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
      var clips = seq.videoTracks[t].clips;
      for (var c = 0; c < clips.numItems; c++) {
        var clip = clips[c];
        var item = null;
        try {
          item = clip.projectItem;
        } catch (e) {}
        if (!isMediaClip(item)) continue;
        try {
          if (item.isAdjustmentLayer()) continue;
        } catch (e2) {}
        out.push({ clip: clip, item: item, track: t, start: Number(clip.start.ticks), end: Number(clip.end.ticks) });
      }
    }
    out.sort(function (a, b) {
      return a.start - b.start || a.track - b.track;
    });
    return out;
  }

  // The clips `clips` picks of `all` (cameraClips): "selected", "current"
  // (the highest one under the playhead), a list of clip numbers, or every
  // one ("all", or nothing). Their indexes in `all`. Only a list counts as
  // clip numbers: the word "all" has a length too.
  function pickClips(seq, all, clips) {
    var picked = [];
    var i;
    if (clips === "selected") {
      for (i = 0; i < all.length; i++) {
        try {
          if (all[i].clip.isSelected()) picked.push(i);
        } catch (e) {}
      }
      if (!picked.length) N.fail("No clip is selected on " + seq.name + ". Select clips on the timeline, or pass clips.");
    } else if (clips === "current") {
      var at = Number(seq.getPlayerPosition().ticks);
      var best = -1;
      for (i = 0; i < all.length; i++) {
        if (all[i].start <= at && at < all[i].end && (best < 0 || all[i].track > all[best].track)) best = i;
      }
      if (best < 0) N.fail("No clip with camera media is under the playhead on " + seq.name + ".");
      picked.push(best);
    } else if (clips && typeof clips === "object" && clips.length) {
      for (i = 0; i < clips.length; i++) {
        var n = clips[i];
        if (n < 1 || n > all.length) {
          N.fail("There is no clip " + n + " on " + seq.name + ": it has " + all.length + " video clip" + (all.length === 1 ? "" : "s") + " with camera media.");
        }
        picked.push(n - 1);
      }
    } else {
      for (i = 0; i < all.length; i++) picked.push(i);
    }
    return picked;
  }

  // Each picked clip of the active sequence and what Premiere Pro knows
  // about its media (`media`, by the project item's id, read once a media).
  A.clip_colors = function (args) {
    project();
    var seq = findSequence(null, true);
    var all = cameraClips(seq);
    var picked = pickClips(seq, all, args.clips);
    var i;
    var clips = [];
    var media = {};
    var overrides = [];
    for (i = 0; i < picked.length; i++) {
      var entry = all[picked[i]];
      var id = String(entry.item.nodeId);
      clips.push({
        clip: picked[i] + 1,
        name: String(entry.clip.name),
        track: "V" + (entry.track + 1),
        start_frame: frameOfTicks(seq, entry.start),
        end_frame: frameOfTicks(seq, entry.end),
        media: id,
        lumetri: lumetriCount(entry.clip)
      });
      if (!media[id]) {
        media[id] = colorFacts(entry.item);
        if (!overrides.length) overrides = overrideNames(entry.item);
      }
    }
    var info = { sequence: seq.name, clips: clips, media: media, override_list: overrides, count: all.length };
    try {
      info.working_color_space = String(seq.getSettings().workingColorSpace);
    } catch (e3) {}
    return info;
  };

  // `count` frames of one clip's media as it was recorded: a temporary
  // sequence of the clip alone (no effects, its own frame size, so no bars),
  // in a temporary bin, a still of each frame through the QE DOM. The PNGs
  // may still be landing when this returns; camera_frames_done removes the
  // sequence and the bin once they have.
  A.camera_frames = function (args) {
    var p = project();
    var item = findItem(function (it) {
      return isMediaClip(it) && String(it.nodeId) === String(args.media);
    });
    if (!item) N.fail("The clip is no longer in the open project.");
    var before = app.project.activeSequence;
    var bin = p.rootItem.createBin(FRAMES_BIN);
    var seq = null;
    var done = false;
    try {
      seq = app.project.createNewSequenceFromClips("NOLGIA frames " + item.name, [item], bin);
      if (!seq) N.fail("Premiere Pro could not make a sequence of " + item.name + " to read its frames.");
      var length = Math.max(1, frameCount(seq));
      var frames = [];
      var paths = [];
      for (var k = 0; k < args.count; k++) {
        var f = args.count === 1 ? Math.floor(length / 2) : Math.floor((length * (k + 1)) / (args.count + 1));
        frames.push(f);
        paths.push(exportFrame(seq, f, args.folder + "/camera" + k));
      }
      done = true;
      return {
        paths: paths,
        frames: frames,
        width: seq.frameSizeHorizontal,
        height: seq.frameSizeVertical,
        sequence_id: String(seq.sequenceID),
        before_id: before ? String(before.sequenceID) : null
      };
    } finally {
      if (!done) removeFrames(seq ? String(seq.sequenceID) : null, before ? String(before.sequenceID) : null);
    }
  };

  // Removes the temporary sequence, any left in the temporary bin by a run
  // that stopped partway, and the bin once it is empty; then shows the
  // sequence that was open before.
  function removeFrames(sequenceId, beforeId) {
    var list = sequences();
    for (var i = 0; i < list.length; i++) {
      var ours = Boolean(sequenceId) && String(list[i].sequenceID) === String(sequenceId);
      if (!ours && String(list[i].name).indexOf("NOLGIA frames ") === 0) {
        try {
          ours = String(list[i].projectItem.treePath).indexOf(FRAMES_BIN) >= 0;
        } catch (e) {}
      }
      if (ours) {
        try {
          app.project.deleteSequence(list[i]);
        } catch (e1) {}
      }
    }
    var root = project().rootItem;
    for (var j = root.children.numItems - 1; j >= 0; j--) {
      var child = root.children[j];
      if (child.type === ProjectItemType.BIN && child.name === FRAMES_BIN && child.children.numItems === 0) {
        try {
          child.deleteBin();
        } catch (e2) {}
      }
    }
    if (beforeId) {
      try {
        app.project.openSequence(beforeId);
      } catch (e3) {}
    }
  }

  A.camera_frames_done = function (args) {
    removeFrames(args.sequence_id, args.before_id);
    return { removed: true };
  };

  // ------------------------------------------------------ reference match

  // Lumetri Color's Basic Correction, by the names Lumetri shows. The first
  // property of each name in the component is Basic Correction's: HSL
  // Secondary and Creative repeat some of them further down.
  var BASIC = ["Exposure", "Contrast", "Highlights", "Shadows", "Whites", "Blacks", "Temperature", "Tint", "Saturation"];

  function lumetriOf(clip) {
    var found = [];
    for (var i = 0; i < clip.components.numItems; i++) {
      if (clip.components[i].displayName === "Lumetri Color") found.push(clip.components[i]);
    }
    return found;
  }

  function basicOf(component) {
    var out = {};
    var props = component.properties;
    for (var i = 0; i < props.numItems; i++) {
      var name = String(props[i].displayName);
      for (var k = 0; k < BASIC.length; k++) {
        if (BASIC[k] === name && !out.hasOwnProperty(name)) out[name] = props[i];
      }
    }
    return out;
  }

  function keyframed(prop) {
    try {
      return Boolean(prop.isTimeVarying());
    } catch (e) {
      return false;
    }
  }

  // A clip's one Lumetri Color's Basic Correction as it is, and what keeps
  // NOLGIA from setting it: no Lumetri Color or more than one, a control the
  // component does not have, a control with keyframes.
  function basicFacts(clip) {
    var list = lumetriOf(clip);
    var out = { lumetri: list.length, values: {}, keyframed: [], missing: [] };
    if (list.length !== 1) return out;
    var props = basicOf(list[0]);
    for (var k = 0; k < BASIC.length; k++) {
      var p = props[BASIC[k]];
      if (!p) {
        out.missing.push(BASIC[k]);
        continue;
      }
      if (keyframed(p)) out.keyframed.push(BASIC[k]);
      try {
        out.values[BASIC[k]] = Number(p.getValue());
      } catch (e) {
        out.missing.push(BASIC[k]);
      }
    }
    return out;
  }

  // Each picked clip of the active sequence with its Basic Correction.
  A.lumetri_basic = function (args) {
    project();
    var seq = findSequence(null, true);
    var all = cameraClips(seq);
    var picked = pickClips(seq, all, args.clips);
    var clips = [];
    for (var i = 0; i < picked.length; i++) {
      var entry = all[picked[i]];
      var facts = basicFacts(entry.clip);
      facts.clip = picked[i] + 1;
      facts.name = String(entry.clip.name);
      facts.track = "V" + (entry.track + 1);
      facts.start_frame = frameOfTicks(seq, entry.start);
      facts.end_frame = frameOfTicks(seq, entry.end);
      clips.push(facts);
    }
    return { sequence: seq.name, sequence_id: String(seq.sequenceID), clips: clips, count: all.length };
  };

  // Clip `args.clip` of the sequence the match started on, still the open
  // one and still that clip.
  function matchClip(args) {
    var seq = findSequence(null, true);
    if (args.sequence_id && String(seq.sequenceID) !== String(args.sequence_id)) {
      N.fail("The open sequence is now " + seq.name + ", not the one the match started on. Open that sequence and ask again.");
    }
    var all = cameraClips(seq);
    var n = Number(args.clip);
    if (!(n >= 1 && n <= all.length)) N.fail("There is no clip " + n + " on " + seq.name + " now: it has " + all.length + ".");
    var entry = all[n - 1];
    if (args.name && String(entry.clip.name) !== String(args.name)) {
      N.fail("Clip " + n + " on " + seq.name + " is now " + entry.clip.name + ", not " + args.name + ": the sequence changed during the match.");
    }
    return { seq: seq, entry: entry };
  }

  // Set Basic Correction values (args.values, by name) on a clip's one
  // Lumetri Color, then read all nine back.
  A.lumetri_set = function (args) {
    var at = matchClip(args);
    var list = lumetriOf(at.entry.clip);
    if (list.length !== 1) N.fail("Clip " + args.clip + " has " + list.length + " Lumetri Color effects, not one.");
    var props = basicOf(list[0]);
    var name;
    for (name in args.values) {
      if (!args.values.hasOwnProperty(name)) continue;
      var p = props[name];
      if (!p) N.fail("Clip " + args.clip + "'s Lumetri Color has no " + name + " in Basic Correction.");
      if (keyframed(p)) N.fail("Clip " + args.clip + "'s " + name + " has keyframes: NOLGIA does not change a keyframed value.");
      p.setValue(Number(args.values[name]), true);
    }
    var read = {};
    for (var k = 0; k < BASIC.length; k++) {
      if (props[BASIC[k]]) read[BASIC[k]] = Number(props[BASIC[k]].getValue());
    }
    return { values: read };
  };

  function unmute(seq, muted) {
    var left = [];
    for (var i = 0; i < muted.length; i++) {
      try {
        seq.videoTracks[muted[i]].setMute(0);
      } catch (e) {
        left.push("V" + (muted[i] + 1));
      }
    }
    return left;
  }

  // Ready a clip to be read: the video tracks above it that are on are
  // turned off, so its frame is the clip with its own effects and nothing
  // over it. Returns which (match_done turns them back on) and `count`
  // frames inside the clip, in sequence frames.
  A.match_begin = function (args) {
    var at = matchClip(args);
    var seq = at.seq;
    var entry = at.entry;
    var muted = [];
    try {
      for (var t = entry.track + 1; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        if (!track.isMuted()) {
          track.setMute(1);
          muted.push(t);
        }
      }
    } catch (e) {
      unmute(seq, muted);
      N.fail("Premiere Pro did not turn off the video tracks above clip " + args.clip + ": " + e);
    }
    var first = frameOfTicks(seq, entry.start);
    var last = Math.max(first, frameOfTicks(seq, entry.end) - 1);
    var count = Math.max(1, Math.min(5, Number(args.count) || 1));
    var frames = [];
    for (var k = 0; k < count; k++) {
      frames.push(count === 1 ? Math.floor((first + last) / 2) : first + Math.floor(((last - first) * (k + 1)) / (count + 1)));
    }
    return { sequence_id: String(seq.sequenceID), muted: muted, frames: frames };
  };

  // A still of the open sequence at `frame`: <base>.png. It may still be
  // landing when this returns.
  A.match_frame = function (args) {
    var seq = findSequence(args.sequence_id, true);
    return { path: exportFrame(seq, Number(args.frame), args.base) };
  };

  // Turn back on the tracks match_begin turned off.
  A.match_done = function (args) {
    var seq = findSequence(args.sequence_id, true);
    var left = unmute(seq, args.muted || []);
    return { left_off: left };
  };

  // ------------------------------------------------------------- pauses
  //
  // Cutting the pauses out of a talk (core/silence.js listens and plans).
  // Every cut is made on a copy of the sequence with Premiere Pro's own
  // Extract, which closes the gap on every track at once and carries linked
  // clips, effects, keyframes, transitions, captions and markers with it.
  // ExtendScript has no Extract, so it goes through the QE DOM, with the
  // range as timecode: a range set as in and out points comes out a frame
  // wrong at 29.97 and 59.94 fps (measured on 27.0.1, 2026-12-31).

  var WAV_PRESETS = ["MediaIO/systempresets/3F3F3F3F_57415645/Waveform Audio 48kHz 16-bit.epr"];
  var LISTEN_NAME = "NOLGIA listening copy";
  var BATCH_MS = 1500;
  // The sequence's time displays and the frames each counts to a second: those
  // that skip frame numbers, those that do not, and each rate's plain one.
  var DROP_FORMATS = { 102: 30, 106: 60 };
  var PLAIN_FORMATS = { 100: 24, 101: 25, 103: 30, 104: 30, 105: 50, 107: 60, 108: 60, 110: 24 };
  var PLAIN_BY_RATE = [[24000 / 1001, 110], [24, 100], [25, 101], [30000 / 1001, 103], [30, 104], [50, 105], [60000 / 1001, 107], [60, 108]];

  function wavPreset() {
    var base = String(app.path).replace(/\\/g, "/").replace(/\/?$/, "/");
    var bases = [base, base + "Contents/"];
    for (var b = 0; b < bases.length; b++) {
      for (var i = 0; i < WAV_PRESETS.length; i++) {
        var f = new File(bases[b] + WAV_PRESETS[i]);
        if (f.exists) return f.fsName;
      }
    }
    N.fail("Could not find Premiere Pro's WAV export preset under " + base + "MediaIO/systempresets.");
  }

  function eachTrack(seq, fn) {
    var i;
    for (i = 0; i < seq.videoTracks.numTracks; i++) fn(seq.videoTracks[i], "V" + (i + 1), i, true);
    for (i = 0; i < seq.audioTracks.numTracks; i++) fn(seq.audioTracks[i], "A" + (i + 1), i, false);
  }

  // Where every clip is, in whole frames.
  function allClips(seq) {
    var out = [];
    eachTrack(seq, function (track, label) {
      for (var c = 0; c < track.clips.numItems; c++) {
        var clip = track.clips[c];
        out.push({
          track: label,
          name: String(clip.name),
          start: frameOfTicks(seq, clip.start.ticks),
          end: frameOfTicks(seq, clip.end.ticks)
        });
      }
    });
    return out;
  }

  function flag(fn) {
    try {
      return Boolean(fn());
    } catch (e) {
      return false;
    }
  }

  function markerCount(seq) {
    try {
      return Number(seq.markers.numMarkers) || 0;
    } catch (e) {
      return 0;
    }
  }

  function bySequenceId(id) {
    var list = sequences();
    for (var i = 0; i < list.length; i++) if (String(list[i].sequenceID) === String(id)) return list[i];
    return null;
  }

  // The same in every open project: another one may be in front by now.
  function placeOfSequence(id) {
    var projects = [app.project];
    var i;
    try {
      for (i = 0; i < app.projects.numProjects; i++) projects.push(app.projects[i]);
    } catch (e) {}
    for (i = 0; i < projects.length; i++) {
      var list = projects[i] ? projects[i].sequences : null;
      for (var s = 0; list && s < list.numSequences; s++) {
        if (String(list[s].sequenceID) === String(id)) return { project: projects[i], sequence: list[s] };
      }
    }
    return null;
  }

  // A copy of `seq` in the same bin. clone() does not say which one it made,
  // so it is the sequence whose id was not there before.
  function cloneOf(seq, name) {
    var known = {};
    var list = sequences();
    var i;
    for (i = 0; i < list.length; i++) known[String(list[i].sequenceID)] = true;
    seq.clone();
    list = sequences();
    for (i = 0; i < list.length; i++) {
      if (!known[String(list[i].sequenceID)]) {
        list[i].name = name;
        return list[i];
      }
    }
    N.fail("Premiere Pro did not make a copy of " + seq.name + ".");
  }

  // `name`, or `name 2`, `name 3`... when the project has it already.
  function freeName(name) {
    var taken = {};
    var list = sequences();
    for (var i = 0; i < list.length; i++) taken["n:" + list[i].name] = true;
    if (!taken["n:" + name]) return name;
    for (var n = 2; ; n++) if (!taken["n:" + name + " " + n]) return name + " " + n;
  }

  // The QE side of a sequence: QE only works on the open one, so it is opened
  // first and checked by its id.
  function qeOf(seq) {
    activate(seq);
    app.enableQE();
    var q = qe.project.getActiveSequence();
    if (!q || String(q.guid) !== String(seq.sequenceID)) N.fail("Premiere Pro did not open " + seq.name + ".");
    return q;
  }

  // Frame `frame` of the sequence as the timecode QE reads: counted from the
  // sequence's first frame, whatever its start time says.
  function timecode(frame, rate, drop) {
    var sep = ":";
    if (drop) {
      var d = Math.round(rate / 15);
      var ten = rate * 600 - d * 9;
      var tens = Math.floor(frame / ten);
      var rest = frame % ten;
      frame += d * 9 * tens + (rest >= d ? d * Math.floor((rest - d) / (rate * 60 - d)) : 0);
      sep = ";";
    }
    function two(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return (
      two(Math.floor(frame / (rate * 3600))) + sep +
      two(Math.floor(frame / (rate * 60)) % 60) + sep +
      two(Math.floor(frame / rate) % 60) + sep +
      two(frame % rate)
    );
  }

  function setDisplay(seq, format) {
    var settings = seq.getSettings();
    settings.videoDisplayFormat = format;
    seq.setSettings(settings);
  }

  // The sequence to listen to and its tracks. Changes nothing.
  A.pauses_look = function (args) {
    project();
    var seq = findSequence(args.sequence, true);
    var tracks = [];
    eachTrack(seq, function (track, label, index, video) {
      var names = [];
      for (var c = 0; c < track.clips.numItems && names.length < 12; c++) names.push(String(track.clips[c].name));
      tracks.push({
        track: label,
        name: String(track.name),
        video: video,
        clips: track.clips.numItems,
        clip_names: names,
        muted: flag(function () {
          return track.isMuted();
        }),
        locked: flag(function () {
          return track.isLocked();
        })
      });
    });
    return {
      sequence_id: String(seq.sequenceID),
      sequence: String(seq.name),
      fps: fps(seq),
      frames: frameCount(seq),
      end_frame: Math.ceil(Number(seq.end) / ticksPerFrame(seq) - 0.001),
      tracks: tracks,
      clips: allClips(seq)
    };
  };

  // The sound of the given audio tracks as one WAV, from a copy of the
  // sequence that is removed again, so the person's track buttons never move.
  A.pauses_sound = function (args) {
    var seq = bySequenceId(args.sequence_id);
    if (!seq) N.fail("The sequence is no longer in the open project.");
    var preset = wavPreset();
    var wanted = {};
    for (var w = 0; w < args.tracks.length; w++) wanted[args.tracks[w]] = true;
    var before = app.project.activeSequence;
    var out = N.file(args.folder + "/voice.wav");
    var copy = null;
    var answer = null;
    try {
      copy = cloneOf(seq, LISTEN_NAME);
      for (var i = 0; i < copy.audioTracks.numTracks; i++) copy.audioTracks[i].setMute(wanted["A" + (i + 1)] ? 0 : 1);
      answer = copy.exportAsMediaDirect(out.fsName, preset, app.encoder.ENCODE_ENTIRE);
    } finally {
      if (copy) app.project.deleteSequence(copy);
      if (before && (!app.project.activeSequence || app.project.activeSequence.sequenceID !== before.sequenceID)) activate(before);
    }
    if (!out.exists) N.fail("Premiere Pro did not write the sound of " + seq.name + (answer ? ": " + answer : "."));
    return { path: out.fsName };
  };

  // The copy the cuts are made on, opened and ready: every track but those in
  // `leave` is targeted and sync locked, so Extract moves them together. What
  // the tracks were set to goes back in pauses_end.
  A.pauses_begin = function (args) {
    var seq = bySequenceId(args.sequence_id);
    if (!seq) N.fail("The sequence is no longer in the open project.");
    var leave = {};
    for (var l = 0; l < args.leave.length; l++) leave[args.leave[l]] = true;
    var clips = allClips(seq);
    var open = app.project.activeSequence;
    var copy = cloneOf(seq, freeName(args.name));
    try {
      var format = Number(copy.videoDisplayFormat);
      var show = null;
      if ((DROP_FORMATS[format] || PLAIN_FORMATS[format]) !== Math.round(fps(copy))) {
        // Frames or feet: show timecode while cutting.
        for (var r = 0; r < PLAIN_BY_RATE.length; r++) if (Math.abs(PLAIN_BY_RATE[r][0] - fps(copy)) < 0.005) show = PLAIN_BY_RATE[r][1];
        if (show === null) N.fail("NOLGIA cannot cut pauses at this sequence's frame rate (" + N.round(fps(copy), 3) + " fps).");
        setDisplay(copy, show);
      }
      var q = qeOf(copy);
      var was = [];
      eachTrack(copy, function (track, label, index, video) {
        var qt = video ? q.getVideoTrackAt(index) : q.getAudioTrackAt(index);
        was.push({
          track: label,
          locked: flag(function () {
            return track.isLocked();
          }),
          targeted: flag(function () {
            return track.isTargeted();
          }),
          sync: flag(function () {
            return qt.isSyncLocked();
          })
        });
        if (was[was.length - 1].locked) track.setLocked(0);
        track.setTargeted(!leave[label], true);
        qt.setSyncLock(!leave[label]);
      });
      return {
        copy_id: String(copy.sequenceID),
        copy: String(copy.name),
        open_id: open ? String(open.sequenceID) : null,
        source: clips,
        clips: allClips(copy),
        markers: markerCount(copy),
        was: was,
        display: show === null ? null : format
      };
    } catch (e) {
      app.project.deleteSequence(copy);
      activate(open || seq);
      throw e;
    }
  };

  // Cut as many of `cuts` ([start, end) frames, the last one first) as fit in
  // a moment, so Premiere Pro stays usable between calls. Says how many.
  A.pauses_cut = function (args) {
    var copy = bySequenceId(args.copy_id);
    if (!copy) N.fail("The copy NOLGIA was cutting is no longer in the project.");
    var q = qeOf(copy);
    var format = Number(copy.videoDisplayFormat);
    var drop = Boolean(DROP_FORMATS[format]);
    var rate = DROP_FORMATS[format] || PLAIN_FORMATS[format];
    if (!rate) N.fail("The copy's time display changed while NOLGIA was cutting it.");
    var t0 = new Date().getTime();
    var done = 0;
    while (done < args.cuts.length && (done === 0 || new Date().getTime() - t0 < BATCH_MS)) {
      var cut = args.cuts[done];
      if (!q.extract(timecode(cut[0], rate, drop), timecode(cut[1], rate, drop))) {
        N.fail("Premiere Pro did not cut the pause at frame " + cut[0] + ".");
      }
      done++;
    }
    return { done: done };
  };

  // Put the copy's track buttons back and say where every clip is now, on the
  // copy and on the person's own sequence.
  A.pauses_end = function (args) {
    var copy = bySequenceId(args.copy_id);
    if (!copy) N.fail("The copy NOLGIA was cutting is no longer in the project.");
    var q = qeOf(copy);
    var was = {};
    for (var w = 0; w < args.was.length; w++) was[args.was[w].track] = args.was[w];
    eachTrack(copy, function (track, label, index, video) {
      var then = was[label];
      if (!then) return;
      var qt = video ? q.getVideoTrackAt(index) : q.getAudioTrackAt(index);
      qt.setSyncLock(then.sync);
      track.setTargeted(then.targeted, true);
      if (then.locked) track.setLocked(1);
    });
    if (args.display) setDisplay(copy, args.display);
    var seq = bySequenceId(args.sequence_id);
    return {
      clips: allClips(copy),
      markers: markerCount(copy),
      frames: frameCount(copy),
      source: seq ? allClips(seq) : null
    };
  };

  // Remove the copy again and show the sequence that was open before. A copy
  // that is in no project any more counts as removed.
  A.pauses_drop = function (args) {
    var copy = placeOfSequence(args.copy_id);
    if (copy) copy.project.deleteSequence(copy.sequence);
    var seq = bySequenceId(args.sequence_id);
    if (seq) activate(seq);
    return { removed: !placeOfSequence(args.copy_id) };
  };

  // ------------------------------------------------- cameras synced by sound
  //
  // `sync`: the clips of a copy are moved to where their sound says they
  // belong (core/sync.js). Measured in Premiere Pro 27.0.1: clip.move() moves
  // that clip alone, by an amount, keeps what it shows, its effects and its
  // link, and minds neither a locked track nor a clip in the way, so the plan
  // has to be free of overlaps. Only QE moves a clip to another track.

  // Every clip with what the plan needs. Places are in ticks, as text.
  function syncClips(seq) {
    var out = [];
    eachTrack(seq, function (track, label) {
      for (var c = 0; c < track.clips.numItems; c++) {
        var clip = track.clips[c];
        var links = [];
        var speed = 1;
        var on = true;
        var item = null;
        var media = null;
        try {
          var with_ = clip.getLinkedItems();
          for (var l = 0; with_ && l < with_.numItems; l++) links.push(String(with_[l].nodeId));
        } catch (e) {}
        try {
          speed = Number(clip.getSpeed());
          if (clip.isSpeedReversed && Number(clip.isSpeedReversed())) speed = -speed;
        } catch (e) {}
        try {
          on = !clip.disabled;
        } catch (e) {}
        try {
          item = String(clip.projectItem.nodeId);
          // How long the file is, which tells one recorder's files from two
          // recorders cut alike. 2: its sound.
          if (label.charAt(0) === "A") media = String(clip.projectItem.getOutPoint(2).ticks);
        } catch (e) {}
        out.push({
          id: String(clip.nodeId),
          track: label,
          name: String(clip.name),
          start: String(clip.start.ticks),
          end: String(clip.end.ticks),
          item: item,
          media: media,
          "in": String(clip.inPoint.ticks),
          speed: speed,
          enabled: on,
          links: links
        });
      }
    });
    return out;
  }

  A.sync_look = function (args) {
    var look = A.pauses_look(args);
    var seq = bySequenceId(look.sequence_id);
    look.clips = syncClips(seq);
    look.ticks_per_frame = ticksPerFrame(seq);
    return look;
  };

  A.sync_begin = function (args) {
    var seq = bySequenceId(args.sequence_id);
    if (!seq) N.fail("The sequence is no longer in the open project.");
    var source = syncClips(seq);
    var open = app.project.activeSequence;
    var copy = cloneOf(seq, freeName(args.name));
    try {
      activate(copy);
      return {
        copy_id: String(copy.sequenceID),
        copy: String(copy.name),
        open_id: open ? String(open.sequenceID) : null,
        source: source,
        clips: syncClips(copy)
      };
    } catch (e) {
      app.project.deleteSequence(copy);
      activate(open || seq);
      throw e;
    }
  };

  // The clip with this id on a track, or the one that starts at these ticks.
  function clipOn(track, id, ticks) {
    for (var c = 0; c < track.clips.numItems; c++) {
      var clip = track.clips[c];
      if (id !== null ? String(clip.nodeId) === id : Math.abs(Number(clip.start.ticks) - ticks) < 2) return clip;
    }
    return null;
  }

  function trackOf(seq, label) {
    var list = label.charAt(0) === "V" ? seq.videoTracks : seq.audioTracks;
    return list[Number(label.substring(1)) - 1] || null;
  }

  function moveTo(clip, ticks) {
    var by = new Time();
    by.ticks = String(ticks - Number(clip.start.ticks));
    if (by.ticks !== "0") clip.move(by);
  }

  // Take the transitions off both ends of a clip that is about to move:
  // Premiere Pro leaves them behind. Says how many there were.
  function takeTransitions(track, clip) {
    var count = 0;
    var from = Number(clip.start.ticks);
    var to = Number(clip.end.ticks);
    for (var t = track.transitions.numItems - 1; t >= 0; t--) {
      var one = track.transitions[t];
      var a = Number(one.start.ticks) - 2;
      var b = Number(one.end.ticks) + 2;
      if (((a <= from && from <= b) || (a <= to && to <= b)) && one.remove(false, false)) count++;
    }
    return count;
  }

  // The clip QE sees on a track at these ticks.
  function qeClipAt(q, label, ticks) {
    var index = Number(label.substring(1)) - 1;
    var track = label.charAt(0) === "V" ? q.getVideoTrackAt(index) : q.getAudioTrackAt(index);
    for (var i = 0; i < track.numItems; i++) {
      var item = track.getItemAt(i);
      if (String(item.type) === "Clip" && Math.abs(Number(item.start.ticks) - ticks) < 2) return item;
    }
    return null;
  }

  // Move as many of `moves` as fit in a moment. A move is the linked clips of
  // one recording, [{id, from, to, start, by}], and they go together: a clip
  // that changes its track while its other half is somewhere else loses the
  // link. The change happens at `far`, behind everything, where no other clip
  // can be in the way; `by` is how far into the recording the clip starts.
  // Clips only ever go to a higher track, so the highest goes first: the
  // second channel of a camera leaves its track before the first takes it.
  A.sync_move = function (args) {
    var copy = bySequenceId(args.copy_id);
    if (!copy) N.fail("The copy NOLGIA was syncing is no longer in the project.");
    var q = qeOf(copy);
    var moreV = args.tracks.V - copy.videoTracks.numTracks;
    var moreA = args.tracks.A - copy.audioTracks.numTracks;
    if (moreV > 0 || moreA > 0) {
      q.addTracks(Math.max(0, moreV), copy.videoTracks.numTracks, Math.max(0, moreA), 1, copy.audioTracks.numTracks);
      if (copy.videoTracks.numTracks < args.tracks.V || copy.audioTracks.numTracks < args.tracks.A) N.fail("Premiere Pro did not add the tracks for the synced clips.");
      q = qeOf(copy);
    }
    var t0 = new Date().getTime();
    var done = 0;
    var transitions = 0;
    var landed = [];
    while (done < args.moves.length && (done === 0 || new Date().getTime() - t0 < BATCH_MS)) {
      var group = args.moves[done];
      var clips = [];
      var turns = false;
      var i, m;
      for (i = 0; i < group.length; i++) {
        m = group[i];
        clips.push(clipOn(trackOf(copy, m.from), m.id, null));
        if (!clips[i]) N.fail("A clip on " + m.from + " of the copy is gone.");
        transitions += takeTransitions(trackOf(copy, m.from), clips[i]);
        if (m.to !== m.from) turns = true;
      }
      if (turns) {
        for (i = 0; i < group.length; i++) moveTo(clips[i], Number(args.far) + Number(group[i].by));
        var order = [];
        for (i = 0; i < group.length; i++) order.push(i);
        order.sort(function (x, y) {
          return Number(group[y].from.substring(1)) - Number(group[x].from.substring(1));
        });
        for (var o = 0; o < order.length; o++) {
          i = order[o];
          m = group[i];
          if (m.to === m.from) continue;
          var at = Number(args.far) + Number(m.by);
          var up = Number(m.to.substring(1)) - Number(m.from.substring(1));
          var video = m.from.charAt(0) === "V";
          var item = qeClipAt(q, m.from, at);
          if (!item || !item.moveToTrack(video ? up : 0, video ? 0 : up, "00:00:00:00", false)) {
            N.fail("Premiere Pro did not move a clip from " + m.from + " to " + m.to + ".");
          }
          clips[i] = clipOn(trackOf(copy, m.to), null, at);
          // A 5.1 or a mono clip does not fit every track: Premiere Pro then
          // makes one of its kind behind the others.
          for (var n = copy.audioTracks.numTracks - 1; !clips[i] && !video && n >= args.tracks.A; n--) {
            clips[i] = clipOn(copy.audioTracks[n], m.id, null);
            if (clips[i]) landed.push({ id: m.id, track: "A" + (n + 1) });
          }
          if (!clips[i]) N.fail("Premiere Pro put a clip somewhere else than on " + m.to + ".");
        }
      }
      for (i = 0; i < group.length; i++) moveTo(clips[i], Number(group[i].start));
      done++;
    }
    return { done: done, transitions: transitions, landed: landed };
  };

  A.sync_end = function (args) {
    var copy = bySequenceId(args.copy_id);
    if (!copy) N.fail("The copy NOLGIA was syncing is no longer in the project.");
    var seq = bySequenceId(args.sequence_id);
    activate(copy);
    return { relinked: relink(copy, args.links), clips: syncClips(copy), source: seq ? syncClips(seq) : null };
  };

  // Moving one clip to another track can empty the link of a clip nobody
  // touched (Premiere Pro 27.0.1). `links` is what belonged together before,
  // as lists of ids; what came apart is linked again. Says how many.
  function relink(seq, links) {
    var clips = {};
    var all = [];
    eachTrack(seq, function (track) {
      for (var c = 0; c < track.clips.numItems; c++) {
        clips[String(track.clips[c].nodeId)] = track.clips[c];
        all.push(track.clips[c]);
      }
    });
    var count = 0;
    for (var g = 0; g < links.length; g++) {
      var own = {};
      var i;
      var whole = true;
      for (i = 0; i < links[g].length; i++) {
        var clip = clips[links[g][i]];
        if (!clip) return count;
        own[links[g][i]] = true;
        var has = clip.getLinkedItems();
        if (!has || has.numItems !== links[g].length) whole = false;
      }
      if (whole) continue;
      for (i = 0; i < all.length; i++) all[i].setSelected(0, 0);
      for (i = 0; i < links[g].length; i++) clips[links[g][i]].setSelected(1, 0);
      var others = false;
      for (i = 0; i < all.length; i++) if (all[i].isSelected() && !own[String(all[i].nodeId)]) others = true;
      if (!others && seq.linkSelection()) count++;
      for (i = 0; i < all.length; i++) all[i].setSelected(0, 0);
    }
    return count;
  }

  // ------------------------------------------------- a title on the timeline
  //
  // `place`: one picture file (a title, a graphic, a still) on the sequence
  // at an exact frame. It only ever goes on empty track: the lowest free one
  // above every picture in that range, or a new track on top. Every clip is
  // read before and after, and the new one is taken out again when anything
  // else moved.

  // The clip on `track` that is under any frame from `from` to `to`.
  function clipIn(seq, track, from, to) {
    for (var c = 0; c < track.clips.numItems; c++) {
      var clip = track.clips[c];
      if (frameOfTicks(seq, clip.start.ticks) < to && frameOfTicks(seq, clip.end.ticks) > from) return clip;
    }
    return null;
  }

  function videoTrackFor(seq, args, from, to) {
    var tracks = seq.videoTracks;
    var i;
    if (args.track) {
      i = Number(String(args.track).slice(1)) - 1;
      if (i >= tracks.numTracks) N.fail(seq.name + " has no track " + args.track + " (it has " + tracks.numTracks + " video tracks). Leave `track` out and NOLGIA picks a free one.");
      if (flag(function () { return tracks[i].isLocked(); })) N.fail("Track " + args.track + " is locked. Unlock it, or leave `track` out and NOLGIA picks a free one.");
      var there = clipIn(seq, tracks[i], from, to);
      if (there) N.fail(there.name + " is already on " + args.track + " there, and NOLGIA never covers a clip. Leave `track` out and NOLGIA picks a free one.");
      return i;
    }
    var top = -1;
    for (i = 0; i < tracks.numTracks; i++) if (clipIn(seq, tracks[i], from, to)) top = i;
    for (i = top + 1; i < tracks.numTracks; i++) {
      if (flag(function () { return tracks[i].isLocked(); }) || flag(function () { return tracks[i].isMuted(); })) continue;
      return i;
    }
    return -1;
  }

  // A new empty video track above the others.
  function addVideoTrack(seq) {
    var count = seq.videoTracks.numTracks;
    qeOf(seq).addTracks(1, count, 0);
    var track = seq.videoTracks.numTracks === count + 1 ? seq.videoTracks[count] : null;
    if (!track || track.clips.numItems) N.fail("Premiere Pro did not add a video track on top of " + seq.name + ". Add an empty one and try again.");
    return count;
  }

  function sameClips(before, after) {
    if (before.length !== after.length) return false;
    function key(c) {
      return c.track + "|" + c.start + "|" + c.end + "|" + c.name;
    }
    var left = {};
    var i;
    for (i = 0; i < before.length; i++) left[key(before[i])] = (left[key(before[i])] || 0) + 1;
    for (i = 0; i < after.length; i++) {
      if (!left[key(after[i])]) return false;
      left[key(after[i])]--;
    }
    return true;
  }

  // The clips that are on `seq` now and not in `before`, as the app's own
  // objects, for taking a clip out again wherever it landed.
  function newClips(seq, before) {
    var left = {};
    var out = [];
    var i;
    function key(track, start, end, name) {
      return track + "|" + start + "|" + end + "|" + name;
    }
    for (i = 0; i < before.length; i++) {
      var b = key(before[i].track, before[i].start, before[i].end, before[i].name);
      left[b] = (left[b] || 0) + 1;
    }
    eachTrack(seq, function (track, label) {
      for (var c = 0; c < track.clips.numItems; c++) {
        var clip = track.clips[c];
        var k = key(label, frameOfTicks(seq, clip.start.ticks), frameOfTicks(seq, clip.end.ticks), String(clip.name));
        if (left[k]) left[k]--;
        else out.push(clip);
      }
    });
    return out;
  }

  // A file of another size than the frame is fitted to it, unless it is a
  // smaller picture of another shape (a logo keeps its own size).
  function wantsFit(seq, args) {
    var w = Number(args.width);
    var h = Number(args.height);
    if (!w || !h) return args.kind !== "image";
    var W = seq.frameSizeHorizontal;
    var H = seq.frameSizeVertical;
    if (w === W && h === H) return false;
    return w > W || h > H || Math.abs(w / h - W / H) < 0.02;
  }

  A.place = function (args) {
    var seq = findSequence(args.sequence, true);
    var tpf = Number(seq.timebase);
    var total = frameCount(seq);
    var from = args.frame;
    if (from === null || from === undefined) {
      from = args.at === null || args.at === undefined ? frameOfTicks(seq, seq.getPlayerPosition().ticks) : Math.round((args.at * TICKS) / tpf);
    }
    if (from > total) N.fail("That is past the end of " + seq.name + " (" + N.round((total * tpf) / TICKS, 2) + " s, " + total + " frames).");
    var item = importedItem(args);
    var still = args.kind === "image";
    var ownTicks = Number(item.getOutPoint(4).ticks) - Number(item.getInPoint(4).ticks);
    var own = Math.floor(ownTicks / tpf + 0.01);
    var frames = args.seconds ? Math.max(1, Math.round((args.seconds * TICKS) / tpf)) : own;
    var shorter = !still && frames > own;
    if (shorter) frames = own;
    if (frames < 1) N.fail("Premiere Pro does not say how long " + item.name + " is, so NOLGIA did not place it. It is in the bin " + BIN_NAME + ".");
    var fitted = wantsFit(seq, args);
    if (fitted) item.setScaleToFrameSize();
    // The frames it covers as it is put down: a file whose length is not a
    // whole number of them may take one more, and that one has to be free too.
    var laid = Math.max(frames, Math.ceil(ownTicks / tpf - 0.001));
    if (frames !== own) {
      // Premiere rounds an out point down to the file's own frames, so ask
      // for the next one up and trim the clip on the timeline below.
      var step = tpf;
      try {
        step = TICKS / Number(item.getFootageInterpretation().frameRate) || tpf;
      } catch (e) {}
      var span = still ? (frames + 1) * tpf : Math.ceil((frames * tpf) / step - 0.001) * step;
      var out = new Time();
      out.ticks = String(Number(item.getInPoint(4).ticks) + span);
      item.setOutPoint(out, 4);
      laid = Math.ceil(span / tpf - 0.001);
    }
    var open = app.project.activeSequence;
    var index = videoTrackFor(seq, args, from, from + laid);
    var added = index < 0;
    var extra = "";
    try {
      if (added) {
        index = addVideoTrack(seq);
        extra = " The new track V" + (index + 1) + " it made for it is still there, empty.";
      }
      var track = seq.videoTracks[index];
      var before = allClips(seq);
      var start = new Time();
      start.ticks = String(from * tpf);
      track.overwriteClip(item, start);
      var clip = clipIn(seq, track, from, from + frames);
      if (clip && frameOfTicks(seq, clip.end.ticks) > from + frames) {
        var end = new Time();
        end.ticks = String((from + frames) * tpf);
        clip.end = end;
      }
      if (!clip) {
        // Not where it should be: take it out wherever it went.
        var strays = newClips(seq, before);
        for (var s = strays.length - 1; s >= 0; s--) if (String(strays[s].name) === String(item.name)) strays[s].remove(false, false);
        N.fail(
          "Premiere Pro did not put " + item.name + " at frame " + from + " of " + seq.name + ". It is in the bin " + BIN_NAME + ". " +
            (sameClips(before, allClips(seq)) ? "Your clips are where they were." : "A clip on the timeline changed: undo in Premiere Pro until it is back.") + extra
        );
      }
      var at = [frameOfTicks(seq, clip.start.ticks), frameOfTicks(seq, clip.end.ticks)];
      var others = [];
      var after = allClips(seq);
      var mine = false;
      for (var i = 0; i < after.length; i++) {
        if (!mine && after[i].track === "V" + (index + 1) && after[i].start === at[0]) mine = true;
        else others.push(after[i]);
      }
      if (at[0] !== from || at[1] !== from + frames || !sameClips(before, others)) {
        clip.remove(false, false);
        var back = sameClips(before, allClips(seq));
        N.fail(
          item.name + " did not land where it should (frames " + at.join(" to ") + " in place of " + from + " to " + (from + frames) + "), so NOLGIA took it out again. " +
            (back ? "Your clips are where they were." : "A clip on the timeline changed: undo in Premiere Pro until it is back.") + extra
        );
      }
      return {
        sequence: seq.name,
        track: "V" + (index + 1),
        new_track: added,
        clip: String(clip.name),
        start_frame: at[0],
        end_frame: at[1],
        at: N.round((at[0] * tpf) / TICKS, 3),
        seconds: N.round(((at[1] - at[0]) * tpf) / TICKS, 3),
        fitted_to_frame: fitted || undefined,
        own_length_only: shorter || undefined,
        clips_checked: others.length,
        bin: BIN_NAME
      };
    } finally {
      if (open && app.project.activeSequence && String(open.sequenceID) !== String(app.project.activeSequence.sequenceID)) activate(open);
    }
  };

  A.project_file = function () {
    if (!hasProject()) return { path: null, dirty: null };
    var f = N.file(app.project.path);
    return { path: f.exists ? f.fsName : null, dirty: dirty() };
  };

  A.save = function (args) {
    var p = project();
    if (!args.path) {
      if (!p.path || !N.file(p.path).exists) {
        N.fail("This project has never been saved, so there is no file to save to. Pass `path`, for example C:/Projects/edit.prproj.");
      }
      p.save();
      return { path: String(app.project.path) };
    }
    N.folderOf(args.path);
    p.saveAs(N.file(args.path).fsName);
    return { path: String(app.project.path) };
  };

  A.open_check = function (args) {
    var ext = String(args.path).toLowerCase().replace(/^.*\./, "");
    if (ext !== "prproj") {
      return { error: "Premiere Pro opens .prproj projects. To bring in " + File(args.path).name + ", upload it to NOLGIA and use import_asset." };
    }
    // Premiere opens the other project next to this one; nothing is lost.
    return { loses_changes: false };
  };

  A.open = function (args) {
    var file = N.file(args.path);
    if (!file.exists) N.fail("There is no file at " + args.path + ".");
    var ok = app.openDocument(file.fsName, true, true, true, false);
    if (!ok) N.fail("Premiere Pro could not open " + file.fsName + ".");
    return { path: String(app.project.path) };
  };

  N.adapter = A;
})($.global.__nolgia);
