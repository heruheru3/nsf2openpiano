/**
 * Minimal dependency-free Standard MIDI File reader/writer.
 *
 * It preserves tracks, meta events, SysEx events, channels, timing and
 * note durations.  Running status is expanded to explicit status bytes on
 * write, which is semantically identical.
 */

import { assignPianoVelocities } from "./velocity.mjs";
import { assignSustainPedal } from "./pedal.mjs";

function asUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("MIDI input must be a Uint8Array/Buffer or ArrayBuffer");
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  remaining() {
    return this.bytes.length - this.pos;
  }
  readByte() {
    if (this.pos >= this.bytes.length) throw new Error("Unexpected end of MIDI file");
    return this.bytes[this.pos++];
  }
  readBytes(length) {
    if (length < 0 || this.pos + length > this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    const out = this.bytes.slice(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }
  readAscii(length) {
    return String.fromCharCode(...this.readBytes(length));
  }
  readU16() {
    const b = this.readBytes(2);
    return (b[0] << 8) | b[1];
  }
  readU32() {
    const b = this.readBytes(4);
    return ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
  }
  readVlq() {
    let value = 0;
    for (let i = 0; i < 5; i += 1) {
      const byte = this.readByte();
      value = (value << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) return value >>> 0;
    }
    throw new Error("Invalid variable-length quantity in MIDI file");
  }
}

function encodeVlq(value) {
  let v = Math.max(0, Math.round(value)) >>> 0;
  const bytes = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  return bytes;
}

export function parseMidi(input) {
  const bytes = asUint8Array(input);
  const reader = new Reader(bytes);
  if (reader.readAscii(4) !== "MThd") throw new Error("Not a Standard MIDI File");
  const headerLength = reader.readU32();
  if (headerLength < 6) throw new Error("Invalid MIDI header");
  const format = reader.readU16();
  const trackCount = reader.readU16();
  const division = reader.readU16();
  if (headerLength > 6) reader.readBytes(headerLength - 6);
  if (division & 0x8000) {
    throw new Error("SMPTE-division MIDI files are not supported");
  }
  const ppq = division;
  if (!ppq) throw new Error("Invalid MIDI PPQ division");

  const tracks = [];
  for (let trackIndex = 0; trackIndex < trackCount; trackIndex += 1) {
    // Skip unknown chunks between tracks, as tolerant SMF readers do.
    let chunkType = reader.readAscii(4);
    let chunkLength = reader.readU32();
    while (chunkType !== "MTrk") {
      reader.readBytes(chunkLength);
      chunkType = reader.readAscii(4);
      chunkLength = reader.readU32();
    }
    const trackEnd = reader.pos + chunkLength;
    const events = [];
    let tick = 0;
    let runningStatus = null;

    while (reader.pos < trackEnd) {
      const delta = reader.readVlq();
      tick += delta;
      let status = reader.readByte();

      if (status < 0x80) {
        if (runningStatus == null) throw new Error("Running status without prior status");
        // Put the data byte back by rewinding one byte.
        reader.pos -= 1;
        status = runningStatus;
      } else if (status < 0xf0) {
        runningStatus = status;
      } else {
        runningStatus = null;
      }

      if (status === 0xff) {
        const metaType = reader.readByte();
        const length = reader.readVlq();
        const data = reader.readBytes(length);
        events.push({ delta, tick, type: "meta", metaType, data });
      } else if (status === 0xf0 || status === 0xf7) {
        const length = reader.readVlq();
        const data = reader.readBytes(length);
        events.push({ delta, tick, type: "sysex", status, data });
      } else if (status >= 0x80 && status <= 0xef) {
        const kind = status & 0xf0;
        const channel = status & 0x0f;
        const data1 = reader.readByte() & 0x7f;
        const needsData2 = kind !== 0xc0 && kind !== 0xd0;
        const data2 = needsData2 ? reader.readByte() & 0x7f : null;
        events.push({
          delta,
          tick,
          type: "channel",
          status,
          kind,
          channel,
          data1,
          data2,
        });
      } else {
        throw new Error(`Unsupported MIDI status byte 0x${status.toString(16)}`);
      }
    }
    if (reader.pos !== trackEnd) reader.pos = trackEnd;
    tracks.push({ index: trackIndex, events });
  }

  return { format, ppq, tracks };
}

export function writeMidi(midi) {
  const out = [];
  const pushAscii = (text) => {
    for (const ch of text) out.push(ch.charCodeAt(0));
  };
  const pushU16 = (value) => out.push((value >> 8) & 0xff, value & 0xff);
  const pushU32 = (value) =>
    out.push(
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );

  pushAscii("MThd");
  pushU32(6);
  pushU16(midi.format ?? (midi.tracks.length > 1 ? 1 : 0));
  pushU16(midi.tracks.length);
  pushU16(midi.ppq);

  for (const track of midi.tracks) {
    const trackBytes = [];
    let hasEndOfTrack = false;
    for (const event of track.events) {
      trackBytes.push(...encodeVlq(event.delta ?? 0));
      if (event.type === "meta") {
        if (event.metaType === 0x2f) hasEndOfTrack = true;
        trackBytes.push(0xff, event.metaType, ...encodeVlq(event.data.length), ...event.data);
      } else if (event.type === "sysex") {
        trackBytes.push(event.status, ...encodeVlq(event.data.length), ...event.data);
      } else if (event.type === "channel") {
        trackBytes.push(event.status, event.data1 & 0x7f);
        if (event.data2 != null) trackBytes.push(event.data2 & 0x7f);
      }
    }
    if (!hasEndOfTrack) trackBytes.push(0x00, 0xff, 0x2f, 0x00);
    pushAscii("MTrk");
    pushU32(trackBytes.length);
    out.push(...trackBytes);
  }

  return new Uint8Array(out);
}

function extractTrackNotes(midi, trackIndex, channelFilter = null) {
  const track = midi.tracks[trackIndex];
  const open = new Map();
  const notes = [];

  track.events.forEach((event, eventIndex) => {
    if (event.type !== "channel") return;
    if (channelFilter != null && event.channel !== channelFilter) return;
    const key = `${event.channel}:${event.data1}`;
    if (event.kind === 0x90 && event.data2 > 0) {
      const note = {
        pitch: event.data1,
        startTick: event.tick,
        durationTick: midi.ppq,
        velocity: event.data2,
        channel: event.channel,
        track: trackIndex,
        _eventIndex: eventIndex,
        _matched: false,
      };
      notes.push(note);
      if (!open.has(key)) open.set(key, []);
      open.get(key).push(note);
    } else if (event.kind === 0x80 || (event.kind === 0x90 && event.data2 === 0)) {
      const queue = open.get(key);
      const note = queue?.shift();
      if (note) {
        note.durationTick = Math.max(1, event.tick - note.startTick);
        note._matched = true;
      }
    }
  });

  return notes;
}

function timeSignatureSegments(midi) {
  const segments = [];
  for (const track of midi.tracks) {
    for (const event of track.events) {
      if (event.type === "meta" && event.metaType === 0x58 && event.data.length >= 2) {
        segments.push({
          startBeat: event.tick / midi.ppq,
          numerator: event.data[0],
          denominator: 2 ** event.data[1],
        });
      }
    }
  }
  return segments.sort((a, b) => a.startBeat - b.startBeat);
}

function firstTempoBpm(midi) {
  for (const track of midi.tracks) {
    for (const event of track.events) {
      if (event.type === "meta" && event.metaType === 0x51 && event.data.length >= 3) {
        const usPerQuarter = (event.data[0] << 16) | (event.data[1] << 8) | event.data[2];
        if (usPerQuarter > 0) return 60000000 / usPerQuarter;
      }
    }
  }
  return 120;
}

function medianPitch(notes) {
  const pitches = notes.map((n) => n.pitch).sort((a, b) => a - b);
  return pitches.length ? pitches[Math.floor(pitches.length / 2)] : 0;
}

function trackName(midi, trackIndex) {
  for (const event of midi.tracks[trackIndex].events) {
    if (
      event.type === "meta" &&
      (event.metaType === 0x03 || event.metaType === 0x04) &&
      event.data.length
    ) {
      return new TextDecoder("utf-8", { fatal: false })
        .decode(event.data)
        .replace(/\0.*$/, "")
        .trim();
    }
  }
  return "";
}

const PERCUSSION_NAME =
  /(noise|dpcm|pcm|drums?|percussion|hi-?hat|kick|snare)/i;

function roleFromName(name) {
  const key = String(name).toLowerCase().replace(/[\s_-]+/g, "");
  // Labels supplied by the upstream app win over pitch-based guessing.
  // Japanese labels are accepted as-is (ベース / 旋律 / ハモリ ...).
  if (/(triangle|bass|ベース|低音)/.test(key)) return "bass";
  if (
    /(square2|pulse2|rect2|counter|sub|harmony|chord|arp|ハモリ|和声|コード|伴奏|対旋律|サブ)/.test(
      key,
    )
  ) {
    return "harmony";
  }
  if (/(square1|pulse1|rect1|melody|lead|main|主旋律|旋律|メロディ|メイン)/.test(key)) {
    return "melody";
  }
  return null;
}

/**
 * Split a file into voices: one unit per (track, channel). This matters
 * for real chiptune conversions, which come both as one track per voice
 * (format 1) and as every voice in a single track on separate channels
 * (format 0). Noise / DPCM / GM-drum (channel 10) voices are marked
 * excluded when pitched voices remain, and roles come from track names
 * ("Square 1", "Triangle", ...) when present, else from median pitch:
 * lowest = bass, highest remaining = melody, the rest = harmony.
 */
function detectVoices(midi, { channelFilter = null, excludePercussion = true } = {}) {
  const voices = [];
  midi.tracks.forEach((track, trackIndex) => {
    const channels = [
      ...new Set(
        track.events
          .filter((e) => e.type === "channel" && e.kind === 0x90 && e.data2 > 0)
          .map((e) => e.channel),
      ),
    ].sort((a, b) => a - b);
    const name = trackName(midi, trackIndex);
    for (const channel of channels) {
      if (channelFilter != null && channel !== channelFilter) continue;
      const notes = extractTrackNotes(midi, trackIndex, channel);
      if (!notes.length) continue;
      // A track name only identifies a voice when the track holds one
      // channel; in a format-0 file it names the whole song.
      const soleChannel = channels.length === 1;
      voices.push({
        track: trackIndex,
        channel,
        name: soleChannel ? name : "",
        notes,
        noteCount: notes.length,
        medianPitch: medianPitch(notes),
        namedRole: soleChannel ? roleFromName(name) : null,
        percussionName: soleChannel && PERCUSSION_NAME.test(name),
        role: null,
        excluded: false,
        excludeReason: null,
      });
    }
  });

  if (excludePercussion && voices.length > 1) {
    for (const voice of voices) {
      if (voice.percussionName || voice.channel === 9) {
        voice.excluded = true;
        voice.excludeReason = voice.percussionName
          ? `track name "${voice.name}"`
          : "GM drum channel 10";
      }
    }
    if (voices.every((voice) => voice.excluded)) {
      for (const voice of voices) {
        voice.excluded = false;
        voice.excludeReason = null;
      }
    }
  }

  const active = voices.filter((voice) => !voice.excluded);
  for (const voice of active) voice.role = voice.namedRole;
  const unnamed = active
    .filter((voice) => !voice.role)
    .sort((a, b) => a.medianPitch - b.medianPitch);
  if (active.length === 1) {
    active[0].role ??= "melody";
  } else if (unnamed.length) {
    if (!active.some((voice) => voice.role === "bass")) {
      unnamed.shift().role = "bass";
    }
    if (unnamed.length && !active.some((voice) => voice.role === "melody")) {
      unnamed.pop().role = "melody";
    }
    for (const voice of unnamed) voice.role = "harmony";
  }
  return voices;
}

function publicVoice(voice) {
  return {
    track: voice.track,
    channel: voice.channel,
    name: voice.name,
    role: voice.role,
    noteCount: voice.noteCount,
    medianPitch: voice.medianPitch,
    excluded: voice.excluded,
    excludeReason: voice.excludeReason,
  };
}

function insertPedalEvents(midi, pedalEvents, replaceExisting = true, voices = null) {
  midi.tracks.forEach((track, trackIndex) => {
    // Only pitched voices receive CC64; a noise/drum channel sharing the
    // track (format 0) is left exactly as it was.
    const channels = new Set(
      voices
        ? voices
            .filter((voice) => voice.track === trackIndex && !voice.excluded)
            .map((voice) => voice.channel)
        : track.events
            .filter((e) => e.type === "channel" && e.kind === 0x90 && e.data2 > 0)
            .map((e) => e.channel),
    );
    if (!channels.size) return;

    let events = track.events.filter((event) => {
      if (event.type === "meta" && event.metaType === 0x2f) return false;
      if (
        replaceExisting &&
        event.type === "channel" &&
        event.kind === 0xb0 &&
        event.data1 === 64 &&
        channels.has(event.channel)
      ) {
        return false;
      }
      return true;
    });

    const inserted = [];
    for (const pedal of pedalEvents) {
      for (const channel of channels) {
        inserted.push({
          tick: pedal.tick,
          type: "channel",
          status: 0xb0 | channel,
          kind: 0xb0,
          channel,
          data1: 64,
          data2: pedal.value,
          _inserted: true,
        });
      }
    }

    const priority = (event) => {
      if (event._inserted) return event.data2 === 0 ? 0 : 3;
      if (event.type === "meta") return 0;
      if (event.kind === 0x80 || (event.kind === 0x90 && event.data2 === 0)) return 1;
      if (event.kind === 0x90) return 2;
      return 1;
    };
    events = [...events, ...inserted]
      .map((event, order) => ({ event, order }))
      .sort(
        (a, b) =>
          a.event.tick - b.event.tick ||
          priority(a.event) - priority(b.event) ||
          a.order - b.order,
      )
      .map(({ event }) => event);

    let lastTick = 0;
    for (const event of events) {
      event.delta = Math.max(0, event.tick - lastTick);
      lastTick = Math.max(lastTick, event.tick);
    }
    events.push({
      delta: 0,
      tick: lastTick,
      type: "meta",
      metaType: 0x2f,
      data: new Uint8Array(),
    });
    midi.tracks[trackIndex].events = events;
  });
}

/**
 * Process a MIDI file buffer and return a new buffer plus a report.
 * options.track: "auto" (default, pitched track with most notes) or
 * 0-based index. options.channel: null (default) or 0-15.
 * options.velocityTracks: "all" processes every pitched voice
 * (track x channel), voicing harmony/bass below the melody.
 * options.excludePercussionVoices (default true): noise / DPCM /
 * GM-drum voices are left untouched and kept out of pedal estimation.
 * Other velocity options pass through to assignPianoVelocities().
 */
export function processMidiBuffer(input, options = {}) {
  const midi = parseMidi(input);
  const channel = options.channel ?? null;
  if (channel != null && (channel < 0 || channel > 15)) {
    throw new RangeError("channel must be 0-15");
  }
  const voices = detectVoices(midi, {
    channelFilter: channel,
    excludePercussion: options.excludePercussionVoices ?? true,
  });
  const activeVoices = voices.filter((voice) => !voice.excluded);
  if (!voices.length) throw new Error("No notes found in MIDI file");

  let trackIndex;
  if (options.track == null || options.track === "auto") {
    if (options.velocityTracks === "all") {
      trackIndex =
        activeVoices.find((voice) => voice.role === "melody")?.track ??
        activeVoices[0]?.track ??
        voices[0].track;
    } else {
      // Most notes among pitched voices, so a busy noise track is
      // never mistaken for the melody.
      const byTrack = new Map();
      for (const voice of activeVoices) {
        byTrack.set(voice.track, (byTrack.get(voice.track) ?? 0) + voice.noteCount);
      }
      trackIndex = [...byTrack.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (trackIndex == null) throw new Error("No pitched notes found in MIDI file");
    }
  } else {
    trackIndex = Number(options.track);
    if (!Number.isInteger(trackIndex) || !midi.tracks[trackIndex]) {
      throw new RangeError(`track ${options.track} does not exist`);
    }
  }

  const segments = timeSignatureSegments(midi);
  const velocityOptions = {
    ...options,
    ppq: midi.ppq,
    timeSignatureSegments:
      options.timeSignatureSegments ?? (segments.length ? segments : null),
  };
  delete velocityOptions.pedal;
  delete velocityOptions.velocityTracks;
  delete velocityOptions.excludePercussionVoices;

  const roleOffset = { melody: 0, harmony: -14, bass: -8 };
  const report = [];
  const newVelocityByEvent = new Map();

  const processNotes = (index, notes, role, applyRoleOffset) => {
    if (!notes.length) return;
    const assigned = assignPianoVelocities(notes, velocityOptions);
    assigned.forEach((note, i) => {
      const source = notes[i];
      const offset = applyRoleOffset ? (roleOffset[role] ?? -10) : 0;
      const velocity = Math.min(127, Math.max(1, note.velocity + offset));
      midi.tracks[index].events[source._eventIndex].data2 = velocity;
      newVelocityByEvent.set(`${index}:${source._eventIndex}`, velocity);
      report.push({
        index: report.length,
        track: index,
        role,
        channel: source.channel,
        pitch: source.pitch,
        startTick: source.startTick,
        startBeat: source.startTick / midi.ppq,
        durationTick: source.durationTick,
        durationBeat: source.durationTick / midi.ppq,
        oldVelocity: source.velocity,
        newVelocity: velocity,
        phraseIndex: note.phraseIndex,
        sectionIndex: note.sectionIndex,
        isMelody: note.isMelody,
        components: note.components,
      });
    });
  };

  if (options.velocityTracks === "all") {
    // Chiptune 3-voice files: every pitched voice gets expressive
    // velocities, with harmony/bass voiced below the melody. Voices
    // are (track, channel) units, so format-0 files work too, and
    // noise/DPCM voices are left exactly as they were.
    for (const voice of activeVoices) {
      processNotes(voice.track, voice.notes, voice.role, true);
    }
    if (!report.length) throw new Error("No pitched notes found in MIDI file");
  } else {
    const trackVoices = activeVoices.filter((voice) => voice.track === trackIndex);
    const role = trackVoices.length === 1 ? trackVoices[0].role : "melody";
    processNotes(
      trackIndex,
      extractTrackNotes(midi, trackIndex, channel),
      role,
      false,
    );
    if (!report.length) throw new Error(`No notes found in track ${trackIndex}`);
  }

  // Pedal estimation wants every pitched voice with its final
  // velocity, even when velocity processing covered one track only.
  const allNotesForPedal = activeVoices.flatMap((voice) =>
    voice.notes.map((source) => ({
      pitch: source.pitch,
      startTick: source.startTick,
      durationTick: source.durationTick,
      velocity:
        newVelocityByEvent.get(`${voice.track}:${source._eventIndex}`) ??
        source.velocity,
      track: voice.track,
      channel: source.channel,
      role: voice.role,
    })),
  );

  let pedal = null;
  if (options.pedal) {
    const pedalOptions = options.pedal === true ? {} : options.pedal;
    pedal = assignSustainPedal(allNotesForPedal, {
      tempoBpm: firstTempoBpm(midi),
      timeSignature: segments.length
        ? [segments[0].numerator, segments[0].denominator]
        : options.timeSignature ?? [4, 4],
      ...pedalOptions,
      ppq: midi.ppq,
    });
    insertPedalEvents(
      midi,
      pedal.events,
      pedalOptions.replaceExisting ?? true,
      voices,
    );
  }

  const trackRoles = {};
  for (const voice of activeVoices) {
    trackRoles[voice.track] =
      trackRoles[voice.track] == null || trackRoles[voice.track] === voice.role
        ? voice.role
        : "mixed";
  }
  return {
    buffer: writeMidi(midi),
    report,
    trackIndex,
    trackRoles,
    voiceRoles: voices.map(publicVoice),
    excludedVoices: voices.filter((voice) => voice.excluded).map(publicVoice),
    pedal,
    ppq: midi.ppq,
    format: midi.format,
  };
}

/**
 * Small helper for demos/tests/other programs: build a format-1 MIDI file
 * from plain notes ({pitch,startBeat,durationBeat,velocity}).
 */
export function createMidiFile(notes, options = {}) {
  const ppq = options.ppq ?? 480;
  const [numerator, denominator] = options.timeSignature ?? [4, 4];
  const tempo = options.tempo ?? 500000; // microseconds per quarter note
  const channel = options.channel ?? 0;

  const conductorEvents = [
    {
      delta: 0,
      tick: 0,
      type: "meta",
      metaType: 0x58,
      data: new Uint8Array([numerator, Math.log2(denominator), 24, 8]),
    },
    {
      delta: 0,
      tick: 0,
      type: "meta",
      metaType: 0x51,
      data: new Uint8Array([
        (tempo >> 16) & 0xff,
        (tempo >> 8) & 0xff,
        tempo & 0xff,
      ]),
    },
    { delta: 0, tick: 0, type: "meta", metaType: 0x2f, data: new Uint8Array() },
  ];

  const rawEvents = [];
  for (const note of notes) {
    const startTick = Math.round(
      note.startTick ?? (note.startBeat ?? note.start ?? 0) * ppq,
    );
    const durationTick = Math.max(
      1,
      Math.round(note.durationTick ?? (note.durationBeat ?? note.duration ?? 1) * ppq),
    );
    rawEvents.push({
      tick: startTick,
      order: 1,
      type: "channel",
      status: 0x90 | channel,
      kind: 0x90,
      channel,
      data1: note.pitch,
      data2: note.velocity ?? 80,
    });
    rawEvents.push({
      tick: startTick + durationTick,
      order: 0,
      type: "channel",
      status: 0x80 | channel,
      kind: 0x80,
      channel,
      data1: note.pitch,
      data2: 0,
    });
  }
  rawEvents.sort((a, b) => a.tick - b.tick || a.order - b.order);

  let lastTick = 0;
  const melodyEvents = [
    {
      delta: 0,
      tick: 0,
      type: "channel",
      status: 0xc0 | channel,
      kind: 0xc0,
      channel,
      data1: 0, // Acoustic Grand Piano
      data2: null,
    },
  ];
  for (const event of rawEvents) {
    melodyEvents.push({ ...event, delta: event.tick - lastTick });
    lastTick = event.tick;
  }
  melodyEvents.push({
    delta: 0,
    tick: lastTick,
    type: "meta",
    metaType: 0x2f,
    data: new Uint8Array(),
  });

  return writeMidi({
    format: 1,
    ppq,
    tracks: [
      { index: 0, events: conductorEvents },
      { index: 1, events: melodyEvents },
    ],
  });
}
