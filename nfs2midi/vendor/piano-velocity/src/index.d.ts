export type DynamicName = "ppp" | "pp" | "p" | "mp" | "mf" | "f" | "ff" | "fff";

export interface PianoNoteInput {
  pitch?: number;
  midi?: number;
  noteNumber?: number;
  note?: number;
  startBeat?: number;
  beat?: number;
  startTick?: number;
  tick?: number;
  start?: number;
  time?: number;
  durationBeat?: number;
  durationBeats?: number;
  durationTick?: number;
  durationTicks?: number;
  duration?: number;
  endBeat?: number;
  endTick?: number;
  velocity?: number;
  channel?: number;
  track?: number;
  id?: string | number;
  role?: "melody" | "inner" | "bass" | string;
  phraseId?: string | number;
  sectionId?: string | number;
  ornament?: boolean;
  grace?: boolean;
  accent?: boolean | number;
  expression?: number; // -1..1
  importance?: number; // -1..1
  [key: string]: unknown;
}

export interface VelocityComponents {
  phraseArch: number;
  metric: number;
  pitch: number;
  register: number;
  duration: number;
  leap: number;
  repetition: number;
  run: number;
  cadence: number;
  resonance: number;
  accent: number;
  expression: number;
  noteImportance: number;
}

export interface PianoNoteOutput extends PianoNoteInput {
  velocity: number;
  computedVelocity: number;
  originalVelocity: number | null;
  phraseIndex: number;
  sectionIndex: number;
  isMelody: boolean;
  phrasePosition: number;
  rawVelocity: number;
  components: VelocityComponents | null;
}

export interface DynamicSection {
  id?: string | number;
  startBeat?: number;
  endBeat?: number;
  start?: number;
  end?: number;
  dynamic?: DynamicName;
  baseVelocity?: number;
  floor?: number;
  ceiling?: number;
  importance?: number;
}

export interface PianoVelocityOptions {
  dynamic?: DynamicName;
  baseVelocity?: number | null;
  floor?: number | null;
  ceiling?: number | null;
  ppq?: number;
  timeUnit?: "beat" | "tick";
  timeSignature?: [number, number] | { numerator: number; denominator: number };
  timeSignatureSegments?: Array<{
    startBeat: number;
    numerator: number;
    denominator: number;
  }> | null;
  barOffsetBeats?: number;
  sections?: DynamicSection[] | null;
  chordToleranceBeats?: number;
  restGapBeats?: number;
  minOnsetGapForRestBeats?: number;
  maxPhraseBeats?: number;
  humanize?: number;
  seed?: number;
  maxDelta?: number;
  accentMaxDelta?: number;
  peakCalibration?: boolean;
  peakCalibrationStrength?: number;
  peakCalibrationMaxShift?: number;
  finalAccent?: boolean;
  pedalResonance?: boolean;
  minVelocity?: number;
  maxVelocity?: number;
  weights?: Partial<Record<
    | "phraseArch"
    | "metric"
    | "pitch"
    | "duration"
    | "leap"
    | "repetition"
    | "register"
    | "run"
    | "cadence",
    number
  >>;
}

export type PedalStyle = "dry" | "classical" | "romantic" | "wet";

export interface PedalOptions {
  style?: PedalStyle;
  tempoBpm?: number;
  ppq?: number;
  timeUnit?: "beat" | "tick";
  timeSignature?: [number, number];
  chords?: Array<{
    startBeat: number;
    endBeat: number;
    root: number; // pitch class 0-11
    quality?: string;
    pitchClasses?: number[];
    name?: string;
  }> | null;
  gridBeats?: number;
  chordChangePenalty?: number;
  binaryPedal?: boolean;
  liftLeadMs?: number;
  pressDelayMs?: number;
  restGapBeats?: number;
  maxPedalSeconds?: number | null;
  replaceExisting?: boolean;
  excludePercussionVoices?: boolean; // default true: drop noise/DPCM/drum notes
}

export interface PedalEvent {
  beat: number;
  tick: number;
  value: number; // CC64 value 0-127
}

export interface PedalSegment {
  startBeat: number;
  endBeat: number;
  chord: string;
  root: number;
  quality: string;
  pitchClasses: number[];
  confidence: number;
  depth: number;
  depthScore: number;
  features: {
    noteCount: number;
    densityPerSecond: number;
    avgPitch: number;
    lowRatio: number;
    staccatoRatio: number;
    arpeggio: boolean;
    outsideRatio: number;
    firstOnset: number;
    lastEnd: number;
  };
}

export interface MidiProcessOptions extends PianoVelocityOptions {
  track?: "auto" | number;
  channel?: number | null; // 0-15 in the library API
  velocityTracks?: "selected" | "all";
  pedal?: boolean | PedalOptions;
  excludePercussionVoices?: boolean; // default true
}

export interface VoiceRole {
  track: number;
  channel: number; // 0-15
  name: string; // track name, "" when the track holds several channels
  role: "melody" | "harmony" | "bass" | null; // null when excluded
  noteCount: number;
  medianPitch: number;
  excluded: boolean;
  excludeReason: string | null;
}

export interface MidiReportNote {
  index: number;
  track: number;
  role?: string;
  channel: number;
  pitch: number;
  startTick: number;
  startBeat: number;
  durationTick: number;
  durationBeat: number;
  oldVelocity: number;
  newVelocity: number;
  phraseIndex: number;
  sectionIndex: number;
  isMelody: boolean;
  components: VelocityComponents | null;
}

export const DYNAMIC_PRESETS: Readonly<Record<DynamicName, Readonly<{
  center: number;
  floor: number;
  ceiling: number;
}>>>;
export const DEFAULT_OPTIONS: Readonly<PianoVelocityOptions>;
export const PEDAL_STYLES: Readonly<Record<PedalStyle, Readonly<{
  base: number;
  maxPedalSeconds: number;
  releaseMs: number;
}>>>;
export const DEFAULT_PEDAL_OPTIONS: Readonly<PedalOptions>;

export function assignSustainPedal(
  notes: PianoNoteInput[],
  options?: PedalOptions,
): { events: PedalEvent[]; segments: PedalSegment[] };

export function assignPianoVelocities(
  notes: PianoNoteInput[],
  options?: PianoVelocityOptions,
): PianoNoteOutput[];

export function parseMidi(input: Uint8Array | ArrayBuffer): unknown;
export function writeMidi(midi: unknown): Uint8Array;
export function processMidiBuffer(
  input: Uint8Array | ArrayBuffer,
  options?: MidiProcessOptions,
): {
  buffer: Uint8Array;
  report: MidiReportNote[];
  trackIndex: number;
  trackRoles: Record<string, string>; // "mixed" for multi-voice tracks
  voiceRoles: VoiceRole[];
  excludedVoices: VoiceRole[];
  pedal: { events: PedalEvent[]; segments: PedalSegment[] } | null;
  ppq: number;
  format: number;
};
export function createMidiFile(
  notes: PianoNoteInput[],
  options?: { ppq?: number; timeSignature?: [number, number]; tempo?: number; channel?: number },
): Uint8Array;

declare const _default: typeof assignPianoVelocities;
export default _default;
