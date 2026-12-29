export interface Point2D {
  x: number;
  y: number;
}

export interface Landmark3D {
  x: number;
  y: number;
  z: number;
}

export interface ScaleNote {
  index: number;
  midi: number;
  name: string;
  pitchClass: string;
  octave: number;
  freq: number;
}

export interface TrackedHand {
  id: number;
  landmarks: Point2D[];
  worldGap: number; // thumb-to-index distance normalized by wrist-to-middle-MCP
  isPinching: boolean; // thumb + index (4 + 8)
  pinchPoint: Point2D;
  middleGap: number; // thumb-to-middle distance normalized by wrist-to-middle-MCP
  isMiddlePinching: boolean; // thumb + middle (4 + 12)
  middlePinchPoint: Point2D;
  prevMiddlePinchPoint: Point2D;
  palmCenter: Point2D;
  handedness: 'Left' | 'Right' | 'Unknown';
  fingertips: Record<number, Point2D>;
  prevFingertips: Record<number, Point2D>;
}

export interface StringHarmonic {
  mode: number;
  amp: number;
  phase: number;
}

export interface AirString {
  id: number;
  a: Point2D;
  b: Point2D;
  lengthPx: number;
  lengthNorm: number;
  noteIndex: number;
  note: ScaleNote;
  createdAt: number;
  graceUntil: number;
  // Vibration visual state
  energy: number;
  pluckTime: number;
  pluckPos: number; // 0..1 along A -> B
  lastVelocity: number;
  harmonics: StringHarmonic[];
  labelFlash: number;
}

export interface PreviewString {
  a: Point2D;
  b: Point2D;
  lengthPx: number;
  lengthNorm: number;
  note: ScaleNote;
}

export interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  hue: 'white' | 'cyan' | 'ice';
}

export interface TelemetryEvent {
  id: number;
  timestamp: number;
  kind: 'play' | 'pinch' | 'info' | 'cv';
  left: string;
  right: string;
}

export type CvFilterMode =
  | 'none'
  | 'canny-glow'
  | 'motion-energy'
  | 'contours'
  | 'clahe-mono';

export type FingerTipIndex = 4 | 8 | 12 | 16 | 20;
export type AirGrabMode = 'arrange-only' | 'always-hold' | 'off';
export type HudSizeMode = 'full' | 'compact' | 'mini';
export type StringTheme = 'cyan' | 'magenta' | 'gold' | 'prism';
export type StringPreset = 'harp-fan' | 'guitar' | 'vertical-harp' | 'diagonal' | 'full-scale';
export type PointerMode = 'pluck' | 'draw' | 'arrange';
export type BgMode =
  | 'raw'
  | 'blur'
  | 'neon-studio'
  | 'aurora'
  | 'void'
  | 'synth-grid'
  | 'cam-off';

export interface ArrangeHighlight {
  stringId: number;
  part: 'a' | 'b' | 'body';
}

export interface AppSettings {
  baseOctaveShift: -1 | 0 | 1;
  enabledFingers: FingerTipIndex[];
  airGrabMode: AirGrabMode;
  maxStrings: number;
  sustain: number;
  stringTheme: StringTheme;
  pointerMode: PointerMode;
  bgMode: BgMode;
  bgBlurPx: number;
  reverbMix: number;
  masterVolume: number;
  cameraDim: number;
  showSkeleton: boolean;
  showHud: boolean;
  hudSize: HudSizeMode;
  mirrorVideo: boolean;
  showNoteLabels: boolean;
  cvMode: CvFilterMode;
  cvBlend: number;
}

export interface PluckEvent {
  stringId: number;
  note: ScaleNote;
  speedPxPerSec: number;
  velocity: number; // 0..1
  pluckPos: number; // 0..1
  point: Point2D;
  normal: Point2D;
  pan: number; // -1..1
}
