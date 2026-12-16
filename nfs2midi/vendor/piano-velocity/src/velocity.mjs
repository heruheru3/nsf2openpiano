/**
 * Piano melody velocity assignment.
 *
 * The core is deliberately dependency-free and deterministic.  It works on
 * plain note objects so that another program can integrate it without first
 * converting its own data model to a MIDI file.
 */

export const DYNAMIC_PRESETS = Object.freeze({
  ppp: Object.freeze({ center: 28, floor: 18, ceiling: 44 }),
  pp: Object.freeze({ center: 38, floor: 24, ceiling: 60 }),
  p: Object.freeze({ center: 50, floor: 32, ceiling: 72 }),
  mp: Object.freeze({ center: 63, floor: 42, ceiling: 86 }),
  mf: Object.freeze({ center: 76, floor: 50, ceiling: 100 }),
  f: Object.freeze({ center: 89, floor: 60, ceiling: 112 }),
  ff: Object.freeze({ center: 102, floor: 70, ceiling: 122 }),
  fff: Object.freeze({ center: 112, floor: 80, ceiling: 127 }),
});

export const DEFAULT_OPTIONS = Object.freeze({
  dynamic: "mf",
  baseVelocity: null,
  floor: null,
  ceiling: null,
  ppq: 480,
  timeUnit: "beat", // "beat" | "tick"; explicit *Beat/*Tick fields win.
  timeSignature: [4, 4],
  timeSignatureSegments: null,
  barOffsetBeats: 0,
  sections: null,
  chordToleranceBeats: 0.03,
  restGapBeats: 0.75,
  minOnsetGapForRestBeats: 1.5,
  maxPhraseBeats: 16,
  humanize: 2,
  seed: 1,
  maxDelta: 22,
  accentMaxDelta: 30,
  peakCalibration: true,
  peakCalibrationStrength: 0.75,
  peakCalibrationMaxShift: 12,
  finalAccent: false,
  pedalResonance: true,
  minVelocity: 1,
  maxVelocity: 127,
  weights: Object.freeze({
    phraseArch: 1,
    metric: 1,
    pitch: 1,
    duration: 1,
    leap: 1,
    repetition: 1,
    register: 1,
    run: 1,
    cadence: 1,
  }),
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const finiteOr = (value, fallback) =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resolveDynamic(source = {}, fallback = {}) {
  const name = source.dynamic ?? fallback.dynamic ?? "mf";
  const preset = DYNAMIC_PRESETS[name] ?? DYNAMIC_PRESETS.mf;
  const center = finiteOr(
    source.baseVelocity ?? source.center ?? fallback.baseVelocity ?? fallback.center,
    preset.center,
  );
  const floor = finiteOr(source.floor ?? fallback.floor, preset.floor);
  const ceiling = finiteOr(source.ceiling ?? fallback.ceiling, preset.ceiling);
  return {
    name,
    center: clamp(center, 1, 127),
    floor: clamp(Math.min(floor, ceiling), 1, 127),
    ceiling: clamp(Math.max(floor, ceiling), 1, 127),
  };
}

function normalizeOptions(options = {}) {
  return {
    ...DEFAULT_OPTIONS,
    ...options,
    weights: { ...DEFAULT_OPTIONS.weights, ...(options.weights ?? {}) },
  };
}


function normalizeRole(role) {
  if (role == null) return null;
  const key = String(role).toLowerCase().replace(/[\s_-]+/g, "");
  if (/(triangle|bass|ベース|低音)/.test(key)) return "bass";
  if (/(square2|pulse2|rect2|counter|sub|harmony|chord|arp|inner|ハモリ|和声|コード|伴奏|対旋律|サブ)/.test(key)) return "harmony";
  if (/(square1|pulse1|rect1|melody|lead|main|主旋律|旋律|メロディ|メイン)/.test(key)) return "melody";
  return role;
}

function normalizeNote(note, index, options) {
  if (!note || typeof note !== "object") {
    throw new TypeError(`notes[${index}] must be an object`);
  }

  const pitch = finiteOr(
    note.pitch ?? note.midi ?? note.noteNumber ?? note.note,
    NaN,
  );
  if (!Number.isFinite(pitch)) {
    throw new TypeError(`notes[${index}] needs pitch (or midi/noteNumber)`);
  }

  let startBeat;
  if (note.startBeat != null || note.beat != null) {
    startBeat = finiteOr(note.startBeat ?? note.beat, 0);
  } else if (note.startTick != null || note.tick != null || note.startTicks != null) {
    startBeat = finiteOr(note.startTick ?? note.tick ?? note.startTicks, 0) / options.ppq;
  } else {
    const rawStart = finiteOr(note.start ?? note.time ?? 0, 0);
    startBeat = options.timeUnit === "tick" ? rawStart / options.ppq : rawStart;
  }

  let durationBeat;
  if (note.durationBeat != null || note.durationBeats != null) {
    durationBeat = finiteOr(note.durationBeat ?? note.durationBeats, 1);
  } else if (
    note.durationTick != null ||
    note.durationTicks != null ||
    note.lengthTick != null
  ) {
    durationBeat =
      finiteOr(note.durationTick ?? note.durationTicks ?? note.lengthTick, options.ppq) /
      options.ppq;
  } else if (note.endBeat != null) {
    durationBeat = finiteOr(note.endBeat, startBeat + 1) - startBeat;
  } else if (note.endTick != null) {
    durationBeat = finiteOr(note.endTick, 0) / options.ppq - startBeat;
  } else {
    const rawDuration = finiteOr(note.duration ?? note.length ?? 1, 1);
    durationBeat =
      options.timeUnit === "tick" ? rawDuration / options.ppq : rawDuration;
  }

  const accentRaw = note.accent ?? 0;
  return {
    source: note,
    index,
    id: note.id ?? index,
    pitch: clamp(Math.round(pitch), 0, 127),
    startBeat,
    durationBeat: Math.max(0.01, durationBeat),
    endBeat: startBeat + Math.max(0.01, durationBeat),
    channel: note.channel ?? 0,
    track: note.track ?? 0,
    role: normalizeRole(note.role),
    phraseId: note.phraseId ?? null,
    sectionId: note.sectionId ?? null,
    ornament: Boolean(note.ornament ?? note.grace ?? note.graceNote),
    accent:
      accentRaw === true ? 1 : clamp(finiteOr(accentRaw, 0), 0, 1),
    expression: clamp(finiteOr(note.expression ?? 0, 0), -1, 1),
    importance: clamp(finiteOr(note.importance ?? 0, 0), -1, 1),
    originalVelocity: note.velocity ?? null,
  };
}

function normalizeTimeSignature(value) {
  if (Array.isArray(value)) {
    return {
      numerator: Math.max(1, Math.round(finiteOr(value[0], 4))),
      denominator: Math.max(1, Math.round(finiteOr(value[1], 4))),
    };
  }
  if (value && typeof value === "object") {
    return {
      numerator: Math.max(1, Math.round(finiteOr(value.numerator, 4))),
      denominator: Math.max(1, Math.round(finiteOr(value.denominator, 4))),
    };
  }
  return { numerator: 4, denominator: 4 };
}

function makeMeter(options) {
  const fallback = normalizeTimeSignature(options.timeSignature);
  const segments = (options.timeSignatureSegments?.length
    ? options.timeSignatureSegments
    : [{ startBeat: 0, ...fallback }]
  )
    .map((segment) => ({
      startBeat: finiteOr(segment.startBeat ?? segment.beat ?? 0, 0),
      ...normalizeTimeSignature(segment.timeSignature ?? segment),
    }))
    .sort((a, b) => a.startBeat - b.startBeat);

  function at(beat) {
    let current = segments[0];
    for (const segment of segments) {
      if (segment.startBeat <= beat + 1e-9) current = segment;
      else break;
    }
    const beatBeats = 4 / current.denominator;
    const barBeats = current.numerator * beatBeats;
    const anchor = current.startBeat;
    const rawPosition = beat - anchor + options.barOffsetBeats;
    const position = ((rawPosition % barBeats) + barBeats) % barBeats;
    return { ...current, beatBeats, barBeats, position };
  }

  function isBarline(beat, tolerance = 0.04) {
    const { barBeats, position } = at(beat);
    return position <= tolerance || barBeats - position <= tolerance;
  }

  return { at, isBarline };
}

function metricComponent(group, meter, isPhraseFirst, nextGroup) {
  const info = meter.at(group.startBeat);
  const { numerator, denominator, beatBeats, barBeats, position } = info;
  const eps = 0.04;
  const distanceToGrid = (grid) => {
    const r = ((position % grid) + grid) % grid;
    return Math.min(r, grid - r);
  };
  const onBarline = position <= eps || barBeats - position <= eps;
  const beatIndex = Math.round(position / beatBeats);
  const onBeat = distanceToGrid(beatBeats) <= eps;

  let value;
  if (onBarline) {
    value = 9;
  } else if (onBeat) {
    const compound =
      denominator === 8 && numerator >= 6 && numerator % 3 === 0;
    if (compound) {
      value = beatIndex % 3 === 0 ? 5 : 0;
    } else if (numerator === 4 && beatIndex === 2) {
      value = 5;
    } else if (numerator === 3) {
      value = 1;
    } else if (numerator === 2) {
      value = 2;
    } else {
      value = 2;
    }
  } else {
    // Eighth-note offbeats are weak; sixteenth positions weaker still.
    value = distanceToGrid(0.5) <= eps ? -4 : -7;
  }

  // A syncopated note that carries over a beat/barline is an accent,
  // not a weak offbeat.
  if (!onBeat && group.durationBeat >= beatBeats * 0.9) {
    const endPosition = position + group.durationBeat;
    if (endPosition >= barBeats - eps) value = Math.max(value, 5);
    else if (Math.floor(endPosition / beatBeats) > Math.floor(position / beatBeats)) {
      value = Math.max(value, 2);
    }
  }

  // Pickup figure: weak entry leaning into the next barline.
  if (
    isPhraseFirst &&
    !onBarline &&
    nextGroup &&
    meter.isBarline(nextGroup.startBeat)
  ) {
    value = Math.min(value, -6);
  }

  return value;
}

function groupOnsets(notes, tolerance) {
  const groups = [];
  for (const note of notes) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(note.startBeat - last.startBeat) <= tolerance) {
      last.notes.push(note);
      last.endBeat = Math.max(last.endBeat, note.endBeat);
    } else {
      groups.push({
        startBeat: note.startBeat,
        endBeat: note.endBeat,
        notes: [note],
      });
    }
  }

  for (const group of groups) {
    const markedMelody = group.notes.filter((note) => note.role === "melody");
    const candidates = markedMelody.length ? markedMelody : group.notes;
    group.melody = [...candidates].sort((a, b) => b.pitch - a.pitch)[0];
    group.pitch = group.melody.pitch;
    group.durationBeat = group.melody.durationBeat;
    group.phraseId = group.melody.phraseId;
    group.sectionId = group.melody.sectionId;
  }
  return groups;
}

function resolveSections(groups, options) {
  const fallbackDynamic = resolveDynamic(options);
  const rawSections = options.sections?.length
    ? [...options.sections].sort(
        (a, b) =>
          finiteOr(a.startBeat ?? a.start ?? 0, 0) -
          finiteOr(b.startBeat ?? b.start ?? 0, 0),
      )
    : [
        {
          startBeat: -Infinity,
          endBeat: Infinity,
          dynamic: options.dynamic,
          baseVelocity: options.baseVelocity,
          floor: options.floor,
          ceiling: options.ceiling,
        },
      ];

  const sections = rawSections.map((section, index) => ({
    index,
    id: section.id ?? index,
    startBeat: finiteOr(section.startBeat ?? section.start ?? -Infinity, -Infinity),
    endBeat: finiteOr(section.endBeat ?? section.end ?? Infinity, Infinity),
    importance: finiteOr(section.importance ?? 0, 0),
    // A named section dynamic (pp/ff/...) must not be overridden by the
    // top-level default center/floor/ceiling.
    ...resolveDynamic(section, section.dynamic ? {} : fallbackDynamic),
  }));

  for (const group of groups) {
    let section = sections.find(
      (candidate) =>
        group.startBeat >= candidate.startBeat && group.startBeat < candidate.endBeat,
    );
    if (!section) {
      section =
        group.startBeat < sections[0].startBeat
          ? sections[0]
          : sections[sections.length - 1];
    }
    group.section = section;
    group.sectionIndex = section.index;
  }
  return sections;
}

function splitPhrases(groups, options, meter) {
  const phrases = [];
  let current = [];
  let phraseStart = groups[0]?.startBeat ?? 0;

  const push = () => {
    if (!current.length) return;
    phrases.push({ groups: current, startBeat: phraseStart });
    current = [];
  };

  groups.forEach((group, index) => {
    const prev = groups[index - 1];
    let split = false;
    if (prev) {
      const silence = group.startBeat - prev.endBeat;
      const onsetGap = group.startBeat - prev.startBeat;
      const phraseLength = group.startBeat - phraseStart;

      if (
        group.phraseId != null &&
        prev.phraseId != null &&
        group.phraseId !== prev.phraseId
      ) {
        split = true;
      } else if (group.sectionIndex !== prev.sectionIndex) {
        split = true;
      } else if (
        silence >= options.restGapBeats &&
        onsetGap >= options.minOnsetGapForRestBeats
      ) {
        split = true;
      } else if (
        phraseLength >= options.maxPhraseBeats &&
        meter.isBarline(group.startBeat)
      ) {
        split = true;
      } else if (phraseLength >= options.maxPhraseBeats * 1.5) {
        split = true;
      } else if (
        prev.durationBeat >= 2 &&
        phraseLength >= 6 &&
        meter.isBarline(group.startBeat) &&
        silence >= -0.04
      ) {
        // Long cadential note ending at a barline: a breath follows.
        split = true;
      }
    }

    if (split) {
      push();
      phraseStart = group.startBeat;
    }
    if (!current.length) phraseStart = group.startBeat;
    current.push(group);
  });
  push();

  phrases.forEach((phrase, phraseIndex) => {
    phrase.index = phraseIndex;
    phrase.endBeat = Math.max(...phrase.groups.map((group) => group.endBeat));
    phrase.section = phrase.groups[0].section;
    phrase.sectionIndex = phrase.groups[0].sectionIndex;
    phrase.medianPitch = median(phrase.groups.map((group) => group.pitch));
    phrase.medianDuration = Math.max(
      0.05,
      median(phrase.groups.map((group) => group.durationBeat)),
    );
    phrase.maxPitch = Math.max(...phrase.groups.map((group) => group.pitch));
    phrase.minPitch = Math.min(...phrase.groups.map((group) => group.pitch));
    phrase.groups.forEach((group, groupIndex) => {
      group.phrase = phrase;
      group.phraseIndex = phraseIndex;
      group.indexInPhrase = groupIndex;
      group.isPhraseFirst = groupIndex === 0;
      group.isPhraseLast = groupIndex === phrase.groups.length - 1;
    });
  });

  return phrases;
}

function phraseSimilarity(a, b) {
  if (!a || !b || a.groups.length !== b.groups.length || a.groups.length < 3) {
    return null;
  }
  let rhythmMatches = 0;
  let intervalMatches = 0;
  for (let i = 0; i < a.groups.length; i += 1) {
    const ga = a.groups[i];
    const gb = b.groups[i];
    if (
      Math.abs(ga.startBeat - a.startBeat - (gb.startBeat - b.startBeat)) <= 0.06 &&
      Math.abs(ga.durationBeat - gb.durationBeat) <= 0.12
    ) {
      rhythmMatches += 1;
    }
    if (i > 0) {
      const intervalA = ga.pitch - a.groups[i - 1].pitch;
      const intervalB = gb.pitch - b.groups[i - 1].pitch;
      if (intervalA === intervalB) intervalMatches += 1;
    }
  }
  const rhythmScore = rhythmMatches / a.groups.length;
  const intervalScore =
    a.groups.length > 1 ? intervalMatches / (a.groups.length - 1) : 0;
  if (rhythmScore < 0.85 || intervalScore < 0.85) return null;
  const meanA = a.groups.reduce((sum, g) => sum + g.pitch, 0) / a.groups.length;
  const meanB = b.groups.reduce((sum, g) => sum + g.pitch, 0) / b.groups.length;
  return { transposition: meanB - meanA, exact: Math.abs(meanB - meanA) < 0.01 };
}

function preparePhraseHierarchy(phrases, groups, options) {
  const globalMedianPitch = median(groups.map((group) => group.pitch));

  phrases.forEach((phrase, index) => {
    const similarity = phraseSimilarity(phrases[index - 1], phrase);
    phrase.repeatOfPrevious = similarity;
    let importance = 0;
    importance += Math.min(2, (phrase.endBeat - phrase.startBeat) / 8);
    importance += (phrase.maxPitch - phrase.minPitch) / 14;
    importance += (phrase.maxPitch - globalMedianPitch) / 14;
    importance += phrase.section.importance;
    if (phrases.length > 1) {
      importance += 0.6 * (index / (phrases.length - 1));
      if (index === phrases.length - 1 && !options.finalAccent) importance -= 0.35;
    }
    if (similarity?.exact) importance -= 2;
    else if (similarity && similarity.transposition > 0) importance += 1;
    else if (similarity && similarity.transposition < 0) importance -= 0.8;
    phrase.importance = importance;
  });

  const bySection = new Map();
  for (const phrase of phrases) {
    if (!bySection.has(phrase.sectionIndex)) bySection.set(phrase.sectionIndex, []);
    bySection.get(phrase.sectionIndex).push(phrase);
  }

  for (const sectionPhrases of bySection.values()) {
    const ranked = [...sectionPhrases].sort((a, b) => b.importance - a.importance);
    ranked.forEach((phrase, rank) => {
      const penalty = rank === 0 ? 0 : rank === 1 ? 7 : rank === 2 ? 12 : 16;
      phrase.desiredPeak = phrase.section.ceiling - penalty;
    });
  }

  // An exact repeat is an echo unless the section itself gets louder.
  phrases.forEach((phrase, index) => {
    const prev = phrases[index - 1];
    if (
      prev &&
      phrase.repeatOfPrevious?.exact &&
      phrase.section.ceiling <= prev.section.ceiling
    ) {
      phrase.desiredPeak = Math.min(phrase.desiredPeak, prev.desiredPeak - 10);
    }
  });
}

function markRuns(groups) {
  let run = [];
  const finish = () => {
    if (run.length >= 3) {
      run.forEach((group, index) => {
        group.runPosition =
          index === 0 ? "first" : index === run.length - 1 ? "last" : "middle";
      });
    }
    run = [];
  };

  groups.forEach((group, index) => {
    const prev = groups[index - 1];
    const fast =
      group.durationBeat <= 0.26 &&
      (!prev || group.startBeat - prev.startBeat <= 0.3);
    if (fast && (!prev || group.phraseIndex === prev.phraseIndex)) {
      run.push(group);
    } else {
      finish();
      if (group.durationBeat <= 0.26) run = [group];
    }
  });
  finish();
}

function softRange(value, floor, ceiling) {
  if (value > ceiling) return ceiling + (value - ceiling) * 0.3;
  if (value < floor) return floor + (value - floor) * 0.3;
  return value;
}

/**
 * Assign expressive piano velocities to a solo/melody track.
 *
 * @param {Array<object>} notes Plain notes. Canonical fields are
 *   { pitch, startBeat, durationBeat }. Tick fields are also accepted.
 * @param {object} [options] See SPEC.md / DEFAULT_OPTIONS.
 * @returns {Array<object>} New note objects in the original input order,
 *   with velocity plus diagnostic fields. The input is not mutated.
 */
export function assignPianoVelocities(notes, options = {}) {
  if (!Array.isArray(notes)) throw new TypeError("notes must be an array");
  if (!notes.length) return [];

  const opts = normalizeOptions(options);
  const meter = makeMeter(opts);
  const normalized = notes.map((note, index) => normalizeNote(note, index, opts));
  const sorted = [...normalized].sort(
    (a, b) => a.startBeat - b.startBeat || b.pitch - a.pitch || a.index - b.index,
  );
  const groups = groupOnsets(sorted, opts.chordToleranceBeats);
  resolveSections(groups, opts);
  const phrases = splitPhrases(groups, opts, meter);
  preparePhraseHierarchy(phrases, groups, opts);
  markRuns(groups);

  // First pass: relative musical expression for each onset.
  groups.forEach((group, groupIndex) => {
    const phrase = group.phrase;
    const prev = groups[groupIndex - 1];
    const next = groups[groupIndex + 1];
    const prevInPhrase = group.isPhraseFirst ? null : prev;
    const nextInPhrase = group.isPhraseLast ? null : next;
    const phraseSpan = Math.max(0.25, phrase.endBeat - phrase.startBeat);
    const x =
      phrase.groups.length === 1
        ? 0.62
        : clamp((group.startBeat - phrase.startBeat) / phraseSpan, 0, 1);
    const archShape = Math.sin(Math.PI * Math.pow(x, 1.35));
    const phraseArch = -9 + 22 * archShape;

    const metric = metricComponent(group, meter, group.isPhraseFirst, next);

    const pitchRelative = clamp((group.pitch - phrase.medianPitch) / 12, -1, 1);
    let pitch = 7 * pitchRelative;
    const firstMaxIndex = phrase.groups.findIndex((g) => g.pitch === phrase.maxPitch);
    if (group.pitch === phrase.maxPitch) {
      pitch += group.indexInPhrase === firstMaxIndex ? 5 : 2;
    }
    if (
      prevInPhrase &&
      nextInPhrase &&
      group.pitch > prevInPhrase.pitch &&
      group.pitch > nextInPhrase.pitch
    ) {
      pitch += 3;
    } else if (
      prevInPhrase &&
      nextInPhrase &&
      group.pitch < prevInPhrase.pitch &&
      group.pitch < nextInPhrase.pitch
    ) {
      pitch -= 2;
    }

    let register = 0;
    if (group.pitch < 48) register = -Math.min(8, (48 - group.pitch) * 0.25);
    else if (group.pitch > 84) register = Math.min(6, (group.pitch - 84) * 0.2);

    let duration = clamp(
      6 * Math.log2(group.durationBeat / phrase.medianDuration),
      -9,
      9,
    );
    const leapFromPrev = prev ? group.pitch - prev.pitch : 0;
    const absLeap = Math.abs(leapFromPrev);
    if (group.durationBeat <= 0.26 && (metric >= 5 || absLeap >= 7)) {
      // A short but structural note needs help to speak on piano.
      duration = Math.max(duration, -3) + 3;
    }

    let leap = 0;
    if (prev) {
      if (absLeap <= 2) leap = 0;
      else if (absLeap <= 4) leap = 2;
      else if (absLeap <= 7) leap = 5;
      else if (absLeap <= 11) leap = 7;
      else leap = 9;
      if (group.isPhraseFirst) leap *= 0.5;
      if (leapFromPrev < 0 && (group.isPhraseLast || group.durationBeat >= 2)) {
        leap *= 0.5;
      }
    }
    if (nextInPhrase && Math.abs(nextInPhrase.pitch - group.pitch) >= 7) {
      leap += 2; // small push into a leap
    }

    let repetition = 0;
    if (prevInPhrase && group.pitch === prevInPhrase.pitch) {
      let repeats = 1;
      for (let i = groupIndex - 1; i > 0; i -= 1) {
        if (
          groups[i].phraseIndex === group.phraseIndex &&
          groups[i].pitch === group.pitch &&
          groups[i - 1].pitch === group.pitch
        ) {
          repeats += 1;
        } else break;
      }
      repetition = -Math.min(9, 2 + repeats * 2);
      if (metric >= 9) repetition *= 0.5;
    }

    let run = 0;
    if (group.runPosition === "first") run = 3;
    else if (group.runPosition === "middle") run = -3;
    else if (group.runPosition === "last") run = 2;

    let cadence = 0;
    if (group.isPhraseLast && phrase.groups.length > 1) {
      cadence = group.durationBeat >= 1 ? -7 : -4;
      if (opts.finalAccent && group.phraseIndex === phrases.length - 1) cadence = -2;
    } else if (
      nextInPhrase?.isPhraseLast &&
      group.durationBeat >= 1 &&
      group.pitch > phrase.medianPitch
    ) {
      cadence = 3; // penultimate lift
    }

    let resonance = 0;
    if (opts.pedalResonance && prev && prev.endBeat > group.startBeat + 0.02) {
      resonance = -3;
    }

    const dense =
      prev &&
      next &&
      group.startBeat - prev.startBeat <= 0.3 &&
      next.startBeat - group.startBeat <= 0.3;
    const densityScale = dense ? 0.75 : 1;

    const components = {
      phraseArch: phraseArch * opts.weights.phraseArch,
      metric: metric * opts.weights.metric * densityScale,
      pitch: pitch * opts.weights.pitch * densityScale,
      register: register * opts.weights.register,
      duration: duration * opts.weights.duration * densityScale,
      leap: leap * opts.weights.leap,
      repetition: repetition * opts.weights.repetition,
      run: run * opts.weights.run,
      cadence: cadence * opts.weights.cadence,
      resonance,
      accent: group.melody.accent * 14,
      expression: group.melody.expression * 18,
      noteImportance: group.melody.importance * 6,
    };

    const widthScale = clamp(
      (group.section.ceiling - group.section.floor) / 50,
      0.65,
      1.25,
    );
    const musicalSum =
      components.phraseArch +
      components.metric +
      components.pitch +
      components.register +
      components.duration +
      components.leap +
      components.repetition +
      components.run +
      components.cadence +
      components.resonance;

    group.components = components;
    group.phrasePosition = x;
    group.isDownbeat = metric >= 9;
    group.absLeap = absLeap;
    group.rawVelocity =
      group.section.center +
      widthScale * musicalSum +
      components.accent +
      components.expression +
      components.noteImportance;
    group.velocityFloat = softRange(
      group.rawVelocity,
      group.section.floor,
      group.section.ceiling,
    );
    group.ornamentLike =
      group.melody.ornament ||
      (group.durationBeat <= 0.14 &&
        next &&
        next.startBeat - group.startBeat <= 0.22 &&
        next.durationBeat >= 0.4);
  });

  // Second pass: phrase peaks form a hierarchy instead of every phrase
  // hitting the same ceiling.
  if (opts.peakCalibration) {
    for (const phrase of phrases) {
      const candidates = phrase.groups.filter((group) => !group.ornamentLike);
      const peak = Math.max(...(candidates.length ? candidates : phrase.groups).map((g) => g.velocityFloat));
      const shift = clamp(
        (phrase.desiredPeak - peak) * opts.peakCalibrationStrength,
        -opts.peakCalibrationMaxShift,
        opts.peakCalibrationMaxShift,
      );
      phrase.peakShift = shift;
      for (const group of phrase.groups) group.velocityFloat += shift;
    }
  }

  // Third pass: slope limiting.  A peak is approached by a ramp rather
  // than by one isolated jump; falls are also softened inside a phrase.
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 1; i < groups.length; i += 1) {
      const prev = groups[i - 1];
      const group = groups[i];
      const samePhrase = prev.phraseIndex === group.phraseIndex;
      const allowed = !samePhrase
        ? Math.max(opts.accentMaxDelta, 36)
        : group.isDownbeat || group.absLeap >= 7 || group.melody.accent > 0
          ? opts.accentMaxDelta
          : opts.maxDelta;

      if (group.velocityFloat > prev.velocityFloat + allowed) {
        if (samePhrase && !prev.ornamentLike) {
          prev.velocityFloat = group.velocityFloat - allowed;
        } else {
          group.velocityFloat = prev.velocityFloat + allowed;
        }
      } else if (
        samePhrase &&
        group.velocityFloat < prev.velocityFloat - allowed &&
        !group.isPhraseLast &&
        !group.ornamentLike
      ) {
        group.velocityFloat = prev.velocityFloat - allowed;
      }
    }
  }

  // Deterministic humanize: a final seasoning, never the main shape.
  const random = mulberry32(opts.seed);
  for (const group of groups) {
    group.humanizeOffset = (random() * 2 - 1) * opts.humanize;
    group.velocityFloat += group.humanizeOffset;
  }

  // Grace notes/ornaments sit clearly under the note they decorate.
  groups.forEach((group, index) => {
    if (!group.ornamentLike) return;
    const next = groups[index + 1];
    if (next) {
      group.velocityFloat = Math.min(
        group.velocityFloat,
        next.velocityFloat - 24,
        group.section.floor + 14,
      );
    }
  });

  const resultByIndex = new Map();
  for (const group of groups) {
    const melodyVelocity = Math.round(
      clamp(
        group.velocityFloat,
        Math.max(opts.minVelocity, group.section.floor - 6),
        Math.min(opts.maxVelocity, group.section.ceiling + 4),
      ),
    );

    for (const note of group.notes) {
      const isMelody = note === group.melody;
      let velocity = melodyVelocity;
      if (!isMelody) {
        let drop;
        if (note.role === "bass") drop = 6;
        else if (note.role === "inner" || note.role === "harmony") drop = 14;
        else drop = 10 + Math.min(10, Math.max(0, group.pitch - note.pitch) * 0.35);
        velocity = Math.round(
          clamp(melodyVelocity - drop, opts.minVelocity, opts.maxVelocity),
        );
      }

      resultByIndex.set(note.index, {
        ...note.source,
        velocity,
        computedVelocity: velocity,
        originalVelocity: note.originalVelocity,
        phraseIndex: group.phraseIndex,
        sectionIndex: group.sectionIndex,
        isMelody,
        phrasePosition: group.phrasePosition,
        rawVelocity: group.rawVelocity,
        components: isMelody ? { ...group.components } : null,
      });
    }
  }

  return notes.map((_, index) => resultByIndex.get(index));
}

export default assignPianoVelocities;
