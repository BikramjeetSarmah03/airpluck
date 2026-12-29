import type { ScaleNote } from './types';

// 5-note C minor Hirajoshi-style scale: C, D, E♭, G, A♭
const SCALE_INTERVALS = [
  { offset: 0, label: 'C' },
  { offset: 2, label: 'D' },
  { offset: 3, label: 'E♭' },
  { offset: 7, label: 'G' },
  { offset: 8, label: 'A♭' },
] as const;

export const SCALE_NOTE_COUNT = 24;
const BASE_MIDI_DEFAULT = 36; // C2

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Generates the 24-note scale from C, D, E♭, G, A♭.
 * Default shift = 0 => C2 (MIDI 36) through G6 (MIDI 91).
 */
export function buildScale(octaveShift = 0): ScaleNote[] {
  const baseMidi = BASE_MIDI_DEFAULT + octaveShift * 12;
  const notes: ScaleNote[] = [];

  for (let i = 0; i < SCALE_NOTE_COUNT; i++) {
    const octOffset = Math.floor(i / SCALE_INTERVALS.length);
    const step = SCALE_INTERVALS[i % SCALE_INTERVALS.length];
    const midi = baseMidi + octOffset * 12 + step.offset;
    const octave = Math.floor(midi / 12) - 1;
    notes.push({
      index: i,
      midi,
      name: `${step.label}${octave}`,
      pitchClass: step.label,
      octave,
      freq: midiToFreq(midi),
    });
  }
  return notes;
}

/**
 * Maps normalized string length (fraction of canvas width) to a scale note index.
 * Longer strings => lower notes (index 0). Shorter strings => higher notes (index 23).
 */
export const MIN_LENGTH_NORM = 0.06;
export const MAX_LENGTH_NORM = 0.62;

export function lengthNormToNoteIndex(lengthNorm: number): number {
  const clamped = Math.max(MIN_LENGTH_NORM, Math.min(MAX_LENGTH_NORM, lengthNorm));
  const t = (clamped - MIN_LENGTH_NORM) / (MAX_LENGTH_NORM - MIN_LENGTH_NORM);
  // t = 0 (shortest) -> index 23 (highest); t = 1 (longest) -> index 0 (lowest)
  const raw = Math.round((1 - t) * (SCALE_NOTE_COUNT - 1));
  return Math.max(0, Math.min(SCALE_NOTE_COUNT - 1, raw));
}

export function getNoteForLengthNorm(lengthNorm: number, scale: ScaleNote[]): ScaleNote {
  const idx = lengthNormToNoteIndex(lengthNorm);
  return scale[idx];
}
