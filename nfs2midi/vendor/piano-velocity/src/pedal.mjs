/**
 * Sustain-pedal automation for piano renderings of 3-voice chiptune MIDI
 * (e.g. Famicom square / square / triangle converted to MIDI).
 *
 * With only three voices there is usually no explicit chord track, but the
 * harmony is still recoverable: the bass voice strongly suggests the root,
 * arpeggios spell the chord over time, and the remaining voice supplies
 * the third/fifth.  This module therefore
 *
 *   1. estimates a chord sequence in short windows (dynamic programming
 *      with a chord-change penalty, so passing tones do not flip chords),
 *   2. turns chord segments into pedal spans, splitting over-long spans
 *      and lifting at rests,
 *   3. chooses a pedal depth per span from density / register / tempo /
 *      staccato / arpeggio features, and
 *   4. emits legato-pedalling CC64 events: lift just before a harmony
 *      change, press shortly after the new harmony is attacked.
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const finiteOr = (value, fallback) =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

export const PEDAL_STYLES = Object.freeze({
  // dry は「ここ一番」だけ踏む: 加点の重なったスパン（実質アルペジオで減点なし）のみ、
  // ハーフペダル（maxDepth 48）で短く踏む。minScore を超えないスパンは depth 0。
  dry: Object.freeze({ base: 0.25, maxPedalSeconds: 1.2, releaseMs: 120, minScore: 0.42, maxDepth: 48 }),
  classical: Object.freeze({ base: 0.55, maxPedalSeconds: 2.0, releaseMs: 200 }),
  romantic: Object.freeze({ base: 0.8, maxPedalSeconds: 3.0, releaseMs: 350 }),
  wet: Object.freeze({ base: 1.0, maxPedalSeconds: 4.0, releaseMs: 500 }),
});

export const DEFAULT_PEDAL_OPTIONS = Object.freeze({
  style: "classical",
  tempoBpm: 120,
  ppq: 480,
  timeUnit: "beat",
  timeSignature: [4, 4],
  chords: null, // explicit [{startBeat,endBeat,root,quality|pitchClasses}]
  gridBeats: 0.5,
  chordChangePenalty: 1.0,
  binaryPedal: false, // true if the piano library only understands on/off
  liftLeadMs: 30,
  pressDelayMs: 60,
  restGapBeats: 0.5,
  maxPedalSeconds: null, // default from style
  // Noise / DPCM / GM-drum voices carry no harmony. They are dropped
  // from estimation when pitched voices remain; set false to keep them.
  excludePercussionVoices: true,
});

const CHORD_TEMPLATES = [
  { quality: "major", intervals: [0, 4, 7], prior: 0 },
  { quality: "minor", intervals: [0, 3, 7], prior: 0 },
  { quality: "7", intervals: [0, 4, 7, 10], prior: -0.18 },
  { quality: "maj7", intervals: [0, 4, 7, 11], prior: -0.22 },
  { quality: "m7", intervals: [0, 3, 7, 10], prior: -0.18 },
  { quality: "6", intervals: [0, 4, 7, 9], prior: -0.3 },
  { quality: "m6", intervals: [0, 3, 7, 9], prior: -0.35 },
  { quality: "sus4", intervals: [0, 5, 7], prior: -0.35 },
  { quality: "sus2", intervals: [0, 2, 7], prior: -0.4 },
  { quality: "dim", intervals: [0, 3, 6], prior: -0.35 },
  { quality: "aug", intervals: [0, 4, 8], prior: -0.5 },
  { quality: "power", intervals: [0, 7], prior: -0.25 },
];

const ROOT_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];


function normalizeRole(role) {
  if (role == null) return null;
  const key = String(role).toLowerCase().replace(/[\s_-]+/g, "");
  if (/(triangle|bass|ベース|低音)/.test(key)) return "bass";
  if (/(square2|pulse2|rect2|counter|sub|harmony|chord|arp|inner|ハモリ|和声|コード|伴奏|対旋律|サブ)/.test(key)) return "harmony";
  if (/(square1|pulse1|rect1|melody|lead|main|主旋律|旋律|メロディ|メイン)/.test(key)) return "melody";
  return role;
}

function normalizeNote(note, index, options) {
  const pitch = finiteOr(note.pitch ?? note.midi ?? note.noteNumber ?? note.note, NaN);
  if (!Number.isFinite(pitch)) {
    throw new TypeError(`notes[${index}] needs pitch (or midi/noteNumber)`);
  }
  let startBeat;
  if (note.startBeat != null || note.beat != null) {
    startBeat = finiteOr(note.startBeat ?? note.beat, 0);
  } else if (note.startTick != null || note.tick != null) {
    startBeat = finiteOr(note.startTick ?? note.tick, 0) / options.ppq;
  } else {
    const raw = finiteOr(note.start ?? note.time ?? 0, 0);
    startBeat = options.timeUnit === "tick" ? raw / options.ppq : raw;
  }
  let durationBeat;
  if (note.durationBeat != null || note.durationBeats != null) {
    durationBeat = finiteOr(note.durationBeat ?? note.durationBeats, 1);
  } else if (note.durationTick != null || note.durationTicks != null) {
    durationBeat = finiteOr(note.durationTick ?? note.durationTicks, options.ppq) / options.ppq;
  } else if (note.endBeat != null) {
    durationBeat = finiteOr(note.endBeat, startBeat + 1) - startBeat;
  } else {
    const raw = finiteOr(note.duration ?? note.length ?? 1, 1);
    durationBeat = options.timeUnit === "tick" ? raw / options.ppq : raw;
  }
  durationBeat = Math.max(0.02, durationBeat);
  return {
    pitch: clamp(Math.round(pitch), 0, 127),
    pitchClass: ((Math.round(pitch) % 12) + 12) % 12,
    startBeat,
    durationBeat,
    endBeat: startBeat + durationBeat,
    velocity: finiteOr(note.velocity ?? 80, 80),
    track: note.track ?? 0,
    channel: note.channel ?? 0,
    role: normalizeRole(note.role),
  };
}

function chordName(root, quality) {
  const suffix = {
    major: "",
    minor: "m",
    power: "5",
  }[quality] ?? quality;
  return `${ROOT_NAMES[root]}${suffix}`;
}

function makeChord(root, template) {
  return {
    root,
    quality: template.quality,
    name: chordName(root, template.quality),
    pitchClasses: template.intervals.map((i) => (root + i) % 12),
    prior: template.prior,
  };
}

const ALL_CHORDS = [];
for (let root = 0; root < 12; root += 1) {
  for (const template of CHORD_TEMPLATES) ALL_CHORDS.push(makeChord(root, template));
}

/** Score every candidate chord for one time window. */
function scoreWindow(notes, windowStart, windowEnd) {
  const weights = new Array(12).fill(0);
  let bassPitchClass = null;
  let bassWeight = 0;
  let totalWeight = 0;

  for (const note of notes) {
    const overlaps = note.startBeat < windowEnd && note.endBeat > windowStart;
    const startsHere = note.startBeat >= windowStart && note.startBeat < windowEnd;
    if (!overlaps && !startsHere) continue;
    // Onsets matter even when the Famicom gate is very short; arpeggio
    // tones each get a vote for the harmony they spell.
    let weight = 0.35 + Math.min(note.durationBeat, 1) * 0.65;
    if (startsHere && Math.abs(note.startBeat - Math.round(note.startBeat)) < 0.03) {
      weight *= 1.3; // on-beat notes define harmony more than passing tones
    }
    weight *= clamp(note.velocity / 80, 0.5, 1.4);
    const isBass = note.role === "bass" || note.pitch < 55;
    if (isBass) weight *= 1.8;
    weights[note.pitchClass] += weight;
    totalWeight += weight;
    if (isBass && weight > bassWeight) {
      bassWeight = weight;
      bassPitchClass = note.pitchClass;
    }
  }

  if (totalWeight === 0) return { candidates: [], totalWeight: 0 };

  const candidates = ALL_CHORDS.map((chord) => {
    let score = chord.prior;
    for (let pc = 0; pc < 12; pc += 1) {
      if (!weights[pc]) continue;
      score += chord.pitchClasses.includes(pc) ? weights[pc] : -1.4 * weights[pc];
    }
    if (bassPitchClass != null) {
      if (bassPitchClass === chord.root) score += 1.1;
      else if (bassPitchClass === (chord.root + 7) % 12) score += 0.35;
      else if (chord.pitchClasses.includes(bassPitchClass)) score += 0.15;
      else score -= 0.6;
    }
    return { chord, score: score / Math.max(1, totalWeight) };
  })
    .sort((a, b) => b.score - a.score)
    .slice(0, 16);

  return { candidates, totalWeight };
}

function transitionPenalty(a, b, basePenalty) {
  if (a.root === b.root && a.quality === b.quality) return 0;
  if (a.root === b.root) return 0.35 * basePenalty;
  const shared = a.pitchClasses.filter((pc) => b.pitchClasses.includes(pc)).length;
  const fifthRelation =
    (a.root + 7) % 12 === b.root || (b.root + 7) % 12 === a.root;
  if (shared >= 2 || fifthRelation) return 0.7 * basePenalty;
  return 1.1 * basePenalty;
}

/** Estimate chord segments from the notes themselves. */
function estimateChords(notes, options) {
  const grid = Math.max(0.125, options.gridBeats);
  const start = Math.floor(Math.min(...notes.map((n) => n.startBeat)) / grid) * grid;
  const end = Math.ceil(Math.max(...notes.map((n) => n.endBeat)) / grid) * grid;
  const windows = [];
  for (let t = start; t < end - 1e-9; t += grid) {
    windows.push({ startBeat: t, endBeat: t + grid, ...scoreWindow(notes, t, t + grid) });
  }
  const active = windows.filter((w) => w.candidates.length);
  if (!active.length) return [];

  // Dynamic programming over the top candidates of each window.
  let states = active[0].candidates.map((c) => ({
    chord: c.chord,
    score: c.score,
    back: null,
  }));
  const layers = [states];
  for (let i = 1; i < active.length; i += 1) {
    const gapWindows = Math.round((active[i].startBeat - active[i - 1].startBeat) / grid) - 1;
    const prevStates = layers[i - 1];
    states = active[i].candidates.map((candidate) => {
      let best = null;
      for (const prev of prevStates) {
        const penalty =
          gapWindows > 0
            ? 0 // a rest breaks the harmony; changing is free
            : transitionPenalty(prev.chord, candidate.chord, options.chordChangePenalty);
        const score = prev.score + candidate.score - penalty;
        if (!best || score > best.score) best = { chord: candidate.chord, score, back: prev };
      }
      return best;
    });
    layers.push(states);
  }

  let state = [...states].sort((a, b) => b.score - a.score)[0];
  const chosen = [];
  for (let i = active.length - 1; i >= 0; i -= 1) {
    const window = active[i];
    const own = window.candidates.find(
      (c) => c.chord.root === state.chord.root && c.chord.quality === state.chord.quality,
    );
    chosen.unshift({
      startBeat: window.startBeat,
      endBeat: window.endBeat,
      chord: state.chord,
      confidence: own
        ? clamp(own.score > 0 ? own.score / (own.score + 0.5) : 0.2, 0, 1)
        : 0.3,
    });
    state = state.back;
  }

  // Merge adjacent windows with the same chord.
  const segments = [];
  for (const window of chosen) {
    const last = segments[segments.length - 1];
    if (
      last &&
      last.chord.root === window.chord.root &&
      last.chord.quality === window.chord.quality &&
      Math.abs(last.endBeat - window.startBeat) < 1e-6
    ) {
      last.endBeat = window.endBeat;
      last.confidence = Math.max(last.confidence, window.confidence);
    } else {
      segments.push({ ...window });
    }
  }
  return segments;
}

function explicitChordSegments(chords) {
  return [...chords]
    .sort((a, b) => (a.startBeat ?? a.start ?? 0) - (b.startBeat ?? b.start ?? 0))
    .map((chord) => {
      const root = ((Math.round(finiteOr(chord.root ?? 0, 0)) % 12) + 12) % 12;
      const template =
        CHORD_TEMPLATES.find((t) => t.quality === chord.quality) ?? CHORD_TEMPLATES[0];
      const made = makeChord(root, template);
      if (chord.pitchClasses?.length) made.pitchClasses = chord.pitchClasses;
      if (chord.name) made.name = chord.name;
      return {
        startBeat: finiteOr(chord.startBeat ?? chord.start ?? 0, 0),
        endBeat: finiteOr(chord.endBeat ?? chord.end ?? 0, 0),
        chord: made,
        confidence: 1,
      };
    })
    .filter((segment) => segment.endBeat > segment.startBeat);
}

function spanFeatures(notes, span, options) {
  const inside = notes.filter(
    (n) => n.startBeat >= span.startBeat - 1e-6 && n.startBeat < span.endBeat - 1e-6,
  );
  const beats = Math.max(0.25, span.endBeat - span.startBeat);
  const seconds = beats * (60 / options.tempoBpm);
  const avgPitch = inside.length
    ? inside.reduce((sum, n) => sum + n.pitch, 0) / inside.length
    : 72;
  const lowRatio = inside.length
    ? inside.filter((n) => n.pitch < 48).length / inside.length
    : 0;

  // Staccato: short gates relative to the gap until the next note in the
  // same voice.
  let staccatoCount = 0;
  let gapCount = 0;
  const byVoice = new Map();
  for (const note of inside) {
    const key = `${note.track}:${note.channel}`;
    if (!byVoice.has(key)) byVoice.set(key, []);
    byVoice.get(key).push(note);
  }
  for (const voice of byVoice.values()) {
    const sorted = [...voice].sort((a, b) => a.startBeat - b.startBeat);
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const gap = sorted[i + 1].startBeat - sorted[i].startBeat;
      if (gap > 0.05) {
        gapCount += 1;
        if (sorted[i].durationBeat / gap < 0.45) staccatoCount += 1;
      }
    }
  }

  // Arpeggio: one voice cycling quickly through chord tones.  Pedal is
  // exactly what turns that back into a chord on piano.
  let arpeggio = false;
  for (const voice of byVoice.values()) {
    const sorted = [...voice].sort((a, b) => a.startBeat - b.startBeat);
    let fastChanges = 0;
    for (let i = 1; i < sorted.length; i += 1) {
      if (
        sorted[i].startBeat - sorted[i - 1].startBeat <= 0.26 &&
        sorted[i].pitch !== sorted[i - 1].pitch
      ) {
        fastChanges += 1;
      }
    }
    if (fastChanges >= 3) arpeggio = true;
  }

  const outsideWeight = inside
    .filter((n) => !span.chord.pitchClasses.includes(n.pitchClass))
    .reduce((sum, n) => sum + Math.min(n.durationBeat, 1), 0);
  const totalWeight = inside.reduce((sum, n) => sum + Math.min(n.durationBeat, 1), 0);

  return {
    noteCount: inside.length,
    densityPerSecond: inside.length / Math.max(0.1, seconds),
    avgPitch,
    lowRatio,
    staccatoRatio: gapCount ? staccatoCount / gapCount : 0,
    arpeggio,
    outsideRatio: totalWeight ? outsideWeight / totalWeight : 0,
    firstOnset: inside.length ? Math.min(...inside.map((n) => n.startBeat)) : span.startBeat,
    lastEnd: inside.length ? Math.max(...inside.map((n) => n.endBeat)) : span.endBeat,
  };
}

function chooseDepth(features, options) {
  const style = PEDAL_STYLES[options.style] ?? PEDAL_STYLES.classical;
  let score = style.base;
  if (features.densityPerSecond > 12) score -= 0.4;
  else if (features.densityPerSecond > 8) score -= 0.25;
  if (features.avgPitch < 55) score -= 0.2;
  if (features.lowRatio > 0.4) score -= 0.15;
  if (features.staccatoRatio > 0.6) score -= 0.3;
  else if (features.staccatoRatio > 0.4) score -= 0.15;
  if (options.tempoBpm > 190) score -= 0.25;
  else if (options.tempoBpm > 160) score -= 0.15;
  if (features.arpeggio) score += 0.2;
  if (features.outsideRatio > 0.25) score -= 0.25;
  if (features.noteCount <= 2) score -= 0.1;

  // モードごとの踏み下限（未指定は従来の 0.18）。
  // dry は 0.42 なので、アルペジオ加点込みで 0.45 に届く「ここ一番」のスパンだけ踏む。
  const minScore = style.minScore ?? 0.18;
  let depth;
  if (score < minScore) depth = 0;
  else if (score < 0.42) depth = 48; // half pedal
  else if (score < 0.68) depth = 80;
  else depth = options.style === "wet" ? 127 : 112;

  if (options.binaryPedal) depth = score < Math.max(0.35, minScore) ? 0 : 127;
  else if (style.maxDepth != null) depth = Math.min(depth, style.maxDepth);
  return { depth, score };
}

/**
 * Assign sustain-pedal events for a (typically 3-voice) note list.
 *
 * @param {Array<object>} notes All voices together. Canonical fields are
 *   { pitch, startBeat, durationBeat, track?, channel?, role? }.
 * @param {object} [options] See DEFAULT_PEDAL_OPTIONS.  Supplying
 *   `chords` skips harmony estimation.
 * @returns {{events: Array<{beat:number, tick:number, value:number}>,
 *            segments: Array<object>}}
 *   CC64 events in beat/tick time plus the chord/pedal segments with
 *   diagnostics (estimated chord, confidence, chosen depth, features).
 */
export function assignSustainPedal(notes, options = {}) {
  if (!Array.isArray(notes)) throw new TypeError("notes must be an array");
  if (!notes.length) return { events: [], segments: [] };
  const opts = { ...DEFAULT_PEDAL_OPTIONS, ...options };
  const style = PEDAL_STYLES[opts.style] ?? PEDAL_STYLES.classical;
  const allNormalized = notes
    .map((note, index) => normalizeNote(note, index, opts))
    .sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
  const isPercussion = (note) =>
    note.channel === 9 ||
    /^(noise|dpcm|pcm|drums?|percussion)$/i.test(String(note.role ?? ""));
  const pitched = allNormalized.filter((note) => !isPercussion(note));
  const normalized =
    opts.excludePercussionVoices && pitched.length ? pitched : allNormalized;

  let segments = opts.chords?.length
    ? explicitChordSegments(opts.chords)
    : estimateChords(normalized, opts);
  if (!segments.length) return { events: [], segments: [] };

  // Merge neighbouring segments whose harmony is compatible enough that
  // a pedal change would only chop the sound (C -> C/E, C -> Cmaj7...).
  const merged = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    const families = [
      ["major", "6", "maj7", "power", "sus2", "sus4"],
      ["minor", "m6", "m7", "power"],
    ];
    const sameFamily = (a, b) =>
      families.some((family) => family.includes(a) && family.includes(b));
    const compatible =
      last &&
      Math.abs(last.endBeat - segment.startBeat) < 1e-6 &&
      last.chord.root === segment.chord.root &&
      sameFamily(last.chord.quality, segment.chord.quality);
    if (compatible) {
      last.endBeat = segment.endBeat;
    } else {
      merged.push({ ...segment });
    }
  }
  segments = merged;

  // Split over-long spans (flutter clear) and lift at real rests.
  const maxPedalBeats =
    ((opts.maxPedalSeconds ?? style.maxPedalSeconds) * opts.tempoBpm) / 60;
  const spans = [];
  for (const segment of segments) {
    let cursor = segment.startBeat;
    // Allow a small overshoot rather than leaving a tiny tail span.
    while (segment.endBeat - cursor > maxPedalBeats + 0.75) {
      const barBeats = (opts.timeSignature?.[0] ?? 4) * (4 / (opts.timeSignature?.[1] ?? 4));
      let split = cursor + maxPedalBeats;
      // Prefer splitting on a barline near the limit.
      const barline = Math.round(split / barBeats) * barBeats;
      if (barline > cursor + maxPedalBeats * 0.6 && barline < segment.endBeat) {
        split = barline;
      }
      if (segment.endBeat - split < 1.25) break;
      spans.push({ ...segment, startBeat: cursor, endBeat: split, flutter: true });
      cursor = split;
    }
    spans.push({ ...segment, startBeat: cursor, flutter: false });
  }

  const msToBeats = (ms) => (ms / 1000) * (opts.tempoBpm / 60);
  const events = [];
  const outSegments = [];

  spans.forEach((span, index) => {
    const features = spanFeatures(normalized, span, opts);
    const { depth, score } = chooseDepth(features, opts);
    const isLast = index === spans.length - 1;
    const next = spans[index + 1];

    outSegments.push({
      startBeat: span.startBeat,
      endBeat: span.endBeat,
      chord: span.chord.name,
      root: span.chord.root,
      quality: span.chord.quality,
      pitchClasses: span.chord.pitchClasses,
      confidence: span.confidence,
      depth,
      depthScore: score,
      features,
    });

    if (depth === 0 || features.noteCount === 0) return;

    const pressBeat = features.firstOnset + msToBeats(opts.pressDelayMs);
    let liftBeat;
    if (isLast) {
      liftBeat = features.lastEnd + msToBeats(style.releaseMs);
    } else if (next && next.startBeat - features.lastEnd >= opts.restGapBeats) {
      // A real rest follows: lift into the silence.
      liftBeat = features.lastEnd + msToBeats(Math.min(style.releaseMs, 150));
    } else {
      liftBeat = span.endBeat - msToBeats(opts.liftLeadMs);
    }
    if (liftBeat <= pressBeat) return;

    events.push({ beat: pressBeat, value: depth });
    events.push({ beat: liftBeat, value: 0 });
  });

  events.sort((a, b) => a.beat - b.beat || a.value - b.value);
  // Remove redundant consecutive values.
  const cleaned = [];
  for (const event of events) {
    const last = cleaned[cleaned.length - 1];
    if (last && last.value === event.value && event.value === 0) continue;
    cleaned.push({
      beat: Math.max(0, event.beat),
      tick: Math.round(Math.max(0, event.beat) * opts.ppq),
      value: event.value,
    });
  }

  return { events: cleaned, segments: outSegments };
}

export default assignSustainPedal;
