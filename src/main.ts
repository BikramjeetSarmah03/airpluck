import { inject } from '@vercel/analytics';
import { injectSpeedInsights } from '@vercel/speed-insights';
import QRCode from 'qrcode';
import { KarplusAudioEngine } from './audio/engine';
import { BackgroundStudio } from './background';
import { GestureEngine, computeCoverRect, intersectSegments } from './gestures';
import { OpenCvEffects } from './opencv-fx';
import { SceneRenderer } from './renderer';
import { buildScale, getNoteForLengthNorm, MIN_LENGTH_NORM } from './scale';
import { StringManager } from './strings';
import { Telemetry } from './telemetry';
import { HandTracker } from './tracker';
import type {
  AirGrabMode,
  AppSettings,
  ArrangeHighlight,
  BgMode,
  CvFilterMode,
  FingerTipIndex,
  HudSizeMode,
  Point2D,
  PreviewString,
  StringPreset,
  StringTheme,
} from './types';

// Vercel Analytics & Speed Insights (auto-activates when deployed on Vercel)
inject();
injectSpeedInsights();

// Conditionally load polyfills only when native APIs are absent
if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
  void import('@oddbird/popover-polyfill');
}
if (!('commandForElement' in HTMLButtonElement.prototype)) {
  void import('invokers-polyfill');
}

const settings: AppSettings = {
  baseOctaveShift: 0,
  enabledFingers: [8], // Index only by default for clean single-finger playing
  airGrabMode: 'arrange-only', // Zero accidental string dragging while playing!
  maxStrings: 16,
  sustain: 1.0,
  stringTheme: 'cyan',
  pointerMode: 'pluck',
  bgMode: 'neon-studio',
  bgBlurPx: 18,
  reverbMix: 0.28,
  masterVolume: 0.8,
  cameraDim: 0.08,
  showSkeleton: true,
  showHud: true,
  hudSize: window.innerHeight < 520 ? 'compact' : 'full',
  mirrorVideo: true,
  showNoteLabels: true,
  cvMode: 'none',
  cvBlend: 0.65,
};

let scale = buildScale(settings.baseOctaveShift);

const video = document.getElementById('webcam') as HTMLVideoElement;
const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const startBtn = document.getElementById('start-btn') as HTMLButtonElement;
const addStringBtn = document.getElementById('add-string-btn') as HTMLButtonElement;
const drawModeBtn = document.getElementById('draw-mode-btn') as HTMLButtonElement;
const arrangeModeBtn = document.getElementById('arrange-mode-btn') as HTMLButtonElement;
const bgCycleBtn = document.getElementById('bg-cycle-btn') as HTMLButtonElement;
const undoBtn = document.getElementById('undo-btn') as HTMLButtonElement;
const clearBtn = document.getElementById('clear-btn') as HTMLButtonElement;
const fullscreenBtn = document.getElementById('fullscreen-btn') as HTMLButtonElement;
const settingsBtn = document.getElementById('settings-btn') as HTMLButtonElement;
const controlsPanel = document.getElementById('controls-panel') as HTMLElement;
const qrBtn = document.getElementById('qr-btn') as HTMLButtonElement;
const qrDialog = document.getElementById('qr-dialog') as HTMLDialogElement;
const qrCanvas = document.getElementById('qr-canvas') as HTMLCanvasElement;
const qrIfaceSelect = document.getElementById('qr-iface-select') as HTMLSelectElement;
const qrUrlInput = document.getElementById('qr-url-input') as HTMLInputElement;
const qrCopyBtn = document.getElementById('qr-copy-btn') as HTMLButtonElement;
const statusBanner = document.getElementById('status-banner') as HTMLElement;
const cvStatusText = document.getElementById('cv-status-text') as HTMLElement;
const bgStatusText = document.getElementById('bg-status-text') as HTMLElement;
const overlay = document.getElementById('overlay') as HTMLElement;
const overlayTitle = document.getElementById('overlay-title') as HTMLElement;
const overlayMessage = document.getElementById('overlay-message') as HTMLElement;
const overlayAction = document.getElementById('overlay-action') as HTMLButtonElement;

const telemetry = new Telemetry();
const audio = new KarplusAudioEngine((left, right) => {
  telemetry.log('info', left, right);
});
const tracker = new HandTracker();
const gestures = new GestureEngine();
const stringMgr = new StringManager();
const renderer = new SceneRenderer(canvas);
const opencv = new OpenCvEffects((state, msg) => {
  cvStatusText.textContent = msg;
  if (state === 'ready') {
    telemetry.log('cv', 'opencv.js loaded', 'ready');
  } else if (state === 'error') {
    telemetry.log('cv', 'opencv.js error', 'fallback');
  }
});
const bgStudio = new BackgroundStudio((state, msg) => {
  bgStatusText.textContent = msg;
  if (state === 'ready') {
    telemetry.log('info', 'bg cutout loaded', 'ready');
  } else if (state === 'error') {
    telemetry.log('info', 'bg cutout error', 'blur mode');
  }
});

let viewport = renderer.resize();
let cameraRunning = false;
let stream: MediaStream | null = null;
let lastFrameMs = performance.now();
let lastDetectMs = performance.now();
let lastHands = gestures.update(
  null,
  viewport.width,
  viewport.height,
  1 / 60,
  lastFrameMs,
  true,
  scale,
  [],
  settings.enabledFingers,
  settings.pointerMode,
  settings.airGrabMode
).hands;
let activePreview: PreviewString | null = null;
let handGrabHighlight: ArrangeHighlight | null = null;
let lastCvCanvas: HTMLCanvasElement | null = null;
let lastPersonCutout: HTMLCanvasElement | null = null;

// Spawn a graceful demo harp right away so canvas feels alive on load
stringMgr.spawnDemoHarp(viewport.width, viewport.height, scale, performance.now(), settings.maxStrings);
telemetry.log('info', 'ready · pinch both hands', 'create string');
telemetry.log('info', 'or drag mouse across', 'test pluck');

function setOverlay(visible: boolean, title = '', message = '', showRetry = false): void {
  overlay.hidden = !visible;
  overlayTitle.textContent = title;
  overlayMessage.textContent = message;
  overlayAction.hidden = !showRetry;
}

function updateProgressFallback(input: HTMLInputElement): void {
  if (!CSS.supports('accent-color', 'auto')) {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const val = Number(input.value || 0);
    const pct = ((val - min) / Math.max(1e-5, max - min)) * 100;
    input.style.setProperty('--progress', `${pct}%`);
  }
}

async function ensureAudio(): Promise<void> {
  audio.unlockSync();
  if (!audio.isReady()) {
    try {
      await audio.init();
      audio.setVolume(settings.masterVolume);
      audio.setReverbMix(settings.reverbMix);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      telemetry.log('info', `audio error: ${msg.slice(0, 24)}`, 'error');
    }
  }
}

async function startCameraAndEngine(): Promise<void> {
  if (cameraRunning) return;

  setOverlay(true, 'Starting Air Strings…', 'Requesting webcam and loading MediaPipe Hand Landmarker.');
  try {
    await ensureAudio();

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Webcam API unavailable. Open this page on localhost or HTTPS.');
    }

    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 60 },
      },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    overlayMessage.textContent = 'Initializing MediaPipe Hand Landmarker (21 points/hand)…';
    await tracker.init();

    // Load studio background segmenter right away when a segmented mode is selected
    if (bgStudio.needsSegmentation(settings.bgMode)) {
      void bgStudio.ensureLoaded();
    }

    cameraRunning = true;
    startBtn.textContent = 'Camera Active';
    startBtn.classList.remove('primary');
    startBtn.classList.add('active');
    setOverlay(false);

    telemetry.log('info', `mediapipe ${tracker.delegateUsed} delegate`, 'tracking on');
    statusBanner.textContent =
      'Thumb+Index (both): add string · Thumb+Middle: grab/drag/resize (or both in open air to add) · Flick to play.';
    window.setTimeout(() => statusBanner.classList.add('hidden'), 6500);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setOverlay(true, 'Could not start camera', msg, true);
    telemetry.log('info', 'camera unavailable', 'mouse mode');
  }
}

function triggerPluck(
  stringId: number,
  speedPxPerSec: number,
  velocity: number,
  pluckPos: number,
  point: Point2D,
  normal: Point2D,
  pan: number,
  nowMs: number
): void {
  const str = stringMgr.strings.find((s) => s.id === stringId);
  if (!str) return;

  const pluckEvent = {
    stringId: str.id,
    note: str.note,
    speedPxPerSec,
    velocity,
    pluckPos,
    point,
    normal,
    pan,
  };

  stringMgr.applyPluckVisual(pluckEvent, nowMs);

  // Higher flick speed => brighter excitation & longer high-frequency ring
  const brightness = Math.max(0.2, Math.min(0.95, 0.25 + velocity * 0.72));
  audio.pluck({
    freq: str.note.freq,
    velocity,
    pluckPos,
    brightness,
    sustain: settings.sustain,
    pan,
    stringId: str.id,
  });

  telemetry.log('play', `flick ${Math.round(speedPxPerSec)} px/s`, `play ${str.note.name}`);
}

async function strumDemoChord(): Promise<void> {
  audio.unlockSync();
  await ensureAudio();
  if (stringMgr.strings.length === 0) {
    stringMgr.spawnDemoHarp(viewport.width, viewport.height, scale, performance.now(), settings.maxStrings);
  }
  const snapshot = [...stringMgr.strings];
  snapshot.forEach((str, i) => {
    window.setTimeout(() => {
      const mx = (str.a.x + str.b.x) * 0.5;
      const my = (str.a.y + str.b.y) * 0.5;
      const dx = str.b.x - str.a.x;
      const dy = str.b.y - str.a.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const pan = Math.max(-0.85, Math.min(0.85, (mx / Math.max(1, viewport.width)) * 2 - 1));
      const vel = 0.52 + (i % 3) * 0.14;
      triggerPluck(str.id, Math.round(900 + vel * 1650), vel, 0.35 + (i % 4) * 0.1, { x: mx, y: my }, { x: -dy / len, y: dx / len }, pan, performance.now());
    }, i * 115);
  });
}

// Pointer fallback: drag across strings to pluck, or Shift+drag to draw a new string
let pointerDown = false;
let pointerPrev: Point2D | null = null;
let pointerPrevMs = 0;
let shiftStart: Point2D | null = null;
let pointerPreview: PreviewString | null = null;
let activeArrange: ArrangeHighlight | null = null;
let hoverArrange: ArrangeHighlight | null = null;
const pointerCooldowns = new Map<number, number>();

canvas.addEventListener('pointerdown', (e) => {
  if (e.button === 2) return; // Handled by contextmenu delete
  const pt = { x: e.clientX, y: e.clientY };

  // Tap the Live Tracking HUD header (or mini pill) to cycle Full -> Compact -> Mini
  if (settings.showHud && renderer.isPointInHudToggle(pt.x, pt.y)) {
    const order: HudSizeMode[] = ['full', 'compact', 'mini'];
    const next = order[(order.indexOf(settings.hudSize) + 1) % order.length];
    settings.hudSize = next;
    hudSizeSelect.value = next;
    return;
  }

  audio.unlockSync();
  void ensureAudio();
  pointerDown = true;
  pointerPrev = pt;
  pointerPrevMs = performance.now();

  if (settings.pointerMode === 'arrange') {
    const hit = stringMgr.hitTestArrange(pt, 24, 20);
    if (hit) {
      activeArrange = hit;
      canvas.setPointerCapture?.(e.pointerId);
      canvas.style.cursor = 'grabbing';
      return;
    }
  }

  if (e.shiftKey || settings.pointerMode === 'draw') {
    shiftStart = pt;
  }
});

// Double-click any string in Arrange mode to audition its tuned note
canvas.addEventListener('dblclick', (e) => {
  if (settings.pointerMode !== 'arrange') return;
  const pt = { x: e.clientX, y: e.clientY };
  const target = stringMgr.findStringNear(pt, 22);
  if (!target) return;
  void ensureAudio();
  const dx = target.b.x - target.a.x;
  const dy = target.b.y - target.a.y;
  const len = Math.max(1, Math.hypot(dx, dy));
  const pan = Math.max(-0.85, Math.min(0.85, (pt.x / Math.max(1, viewport.width)) * 2 - 1));
  triggerPluck(target.id, 1450, 0.72, 0.45, pt, { x: -dy / len, y: dx / len }, pan, performance.now());
});

// Right-click near any string to remove just that string
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const target = stringMgr.findStringNear({ x: e.clientX, y: e.clientY }, 22);
  if (target) {
    stringMgr.removeById(target.id);
    audio.dampString(target.id);
    telemetry.log('info', 'deleted string', target.note.name);
  }
});

canvas.addEventListener('pointermove', (e) => {
  const curr = { x: e.clientX, y: e.clientY };
  const now = performance.now();

  if (activeArrange && pointerDown) {
    if (activeArrange.part === 'body') {
      if (pointerPrev) {
        stringMgr.moveString(
          activeArrange.stringId,
          curr.x - pointerPrev.x,
          curr.y - pointerPrev.y,
          viewport.width,
          viewport.height
        );
      }
    } else {
      stringMgr.moveEndpoint(
        activeArrange.stringId,
        activeArrange.part,
        curr,
        viewport.width,
        viewport.height,
        scale,
        e.shiftKey
      );
    }
    pointerPrev = curr;
    pointerPrevMs = now;
    return;
  }

  if (settings.pointerMode === 'arrange' && !pointerDown) {
    hoverArrange = stringMgr.hitTestArrange(curr, 24, 20);
    canvas.style.cursor = hoverArrange
      ? hoverArrange.part === 'body'
        ? 'grab'
        : 'nwse-resize'
      : 'default';
    pointerPrev = curr;
    pointerPrevMs = now;
    return;
  }

  if (shiftStart && pointerDown) {
    const [a, b] = shiftStart.x <= curr.x ? [shiftStart, curr] : [curr, shiftStart];
    const lenPx = Math.hypot(b.x - a.x, b.y - a.y);
    const lenNorm = lenPx / Math.max(1, viewport.width);
    pointerPreview = {
      a,
      b,
      lengthPx: lenPx,
      lengthNorm: lenNorm,
      note: getNoteForLengthNorm(lenNorm, scale),
    };
    pointerPrev = curr;
    pointerPrevMs = now;
    return;
  }

  if (pointerPrev && pointerDown) {
    const dt = Math.max(1 / 120, Math.min(0.1, (now - pointerPrevMs) * 0.001));
    const move = Math.hypot(curr.x - pointerPrev.x, curr.y - pointerPrev.y);
    if (move >= 2) {
      const speed = move / dt;
      for (const str of stringMgr.strings) {
        const last = pointerCooldowns.get(str.id) ?? 0;
        if (now - last < 95) continue;
        const hit = intersectSegments(pointerPrev, curr, str.a, str.b);
        if (!hit) continue;
        pointerCooldowns.set(str.id, now);
        const vel = Math.max(0.18, Math.min(1.0, Math.pow(Math.max(0, (speed - 120) / 2600), 0.7)));
        const dx = str.b.x - str.a.x;
        const dy = str.b.y - str.a.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        const pan = Math.max(-0.85, Math.min(0.85, (hit.point.x / Math.max(1, viewport.width)) * 2 - 1));
        triggerPluck(str.id, speed, vel, hit.u, hit.point, { x: -dy / len, y: dx / len }, pan, now);
      }
    }
  }

  pointerPrev = curr;
  pointerPrevMs = now;
});

function endPointer(): void {
  if (activeArrange) {
    const str = stringMgr.strings.find((s) => s.id === activeArrange!.stringId);
    if (str) {
      if (activeArrange.part === 'body') {
        telemetry.log('info', `moved ${str.note.name}`, `${Math.round(str.lengthPx)}px`);
      } else {
        telemetry.log('info', `resized ${Math.round(str.lengthPx)}px`, `tuned ${str.note.name}`);
      }
    }
    activeArrange = null;
    canvas.style.cursor = settings.pointerMode === 'arrange' ? 'default' : 'crosshair';
  }
  if (pointerPreview && pointerPreview.lengthNorm >= MIN_LENGTH_NORM * 0.85) {
    const created = stringMgr.createFromPreview(pointerPreview, performance.now(), settings.maxStrings);
    telemetry.log('info', `string ${Math.round(created.lengthPx)}px`, `locked ${created.note.name}`);
  }
  pointerDown = false;
  pointerPrev = null;
  shiftStart = null;
  pointerPreview = null;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// Wire UI buttons
startBtn.addEventListener('click', () => void startCameraAndEngine());
overlayAction.addEventListener('click', () => void startCameraAndEngine());

function addOneString(): void {
  const created = stringMgr.addSingleString(
    viewport.width,
    viewport.height,
    scale,
    performance.now(),
    settings.maxStrings
  );
  telemetry.log('info', `added string ${Math.round(created.lengthPx)}px`, created.note.name);
}

function setPointerMode(mode: 'pluck' | 'draw' | 'arrange'): void {
  settings.pointerMode = mode;
  const isDraw = mode === 'draw';
  const isArrange = mode === 'arrange';
  drawModeBtn.classList.toggle('active', isDraw);
  drawModeBtn.textContent = isDraw ? 'Drawing…' : 'Draw';
  arrangeModeBtn.classList.toggle('active', isArrange);
  arrangeModeBtn.textContent = isArrange ? 'Arranging…' : 'Arrange';
  canvas.style.cursor = isArrange ? 'default' : 'crosshair';
  if (!isArrange) {
    hoverArrange = null;
    activeArrange = null;
  }
  const hint = isArrange
    ? 'Drag ends to resize/retune · drag center to move · Shift snaps 15° · dbl-click to hear'
    : isDraw
    ? 'drag to add'
    : 'drag to play';
  telemetry.log('info', `mode -> ${mode}`, isArrange ? 'edit strings' : hint);
  if (isArrange) {
    statusBanner.classList.remove('hidden');
    statusBanner.textContent = hint;
  }
}

function toggleDrawMode(): void {
  setPointerMode(settings.pointerMode === 'draw' ? 'pluck' : 'draw');
}

function toggleArrangeMode(): void {
  setPointerMode(settings.pointerMode === 'arrange' ? 'pluck' : 'arrange');
}

addStringBtn.addEventListener('click', addOneString);
drawModeBtn.addEventListener('click', toggleDrawMode);
arrangeModeBtn.addEventListener('click', toggleArrangeMode);
document.getElementById('panel-add-one-btn')?.addEventListener('click', addOneString);

// Preset buttons
document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset as StringPreset;
    const count = stringMgr.applyPreset(
      preset,
      viewport.width,
      viewport.height,
      scale,
      performance.now(),
      settings.maxStrings
    );
    if (preset === 'full-scale' && settings.maxStrings < 24) {
      settings.maxStrings = 24;
      maxStringsRange.value = '24';
      maxStringsVal.textContent = '24';
      updateProgressFallback(maxStringsRange);
    }
    telemetry.log('info', `preset: ${preset}`, `${count} strings`);
  });
});

const BG_CYCLE_ORDER: Array<{ mode: BgMode; shortLabel: string }> = [
  { mode: 'neon-studio', shortLabel: 'BG: Neon' },
  { mode: 'blur', shortLabel: 'BG: Blur' },
  { mode: 'aurora', shortLabel: 'BG: Aurora' },
  { mode: 'synth-grid', shortLabel: 'BG: Synth' },
  { mode: 'void', shortLabel: 'BG: Void' },
  { mode: 'cam-off', shortLabel: 'BG: Hands' },
  { mode: 'raw', shortLabel: 'BG: Raw' },
];

const bgModeSelect = document.getElementById('bg-mode-select') as HTMLSelectElement;
const bgBlurRange = document.getElementById('bg-blur-range') as HTMLInputElement;
const bgBlurVal = document.getElementById('bg-blur-val') as HTMLOutputElement;

function applyBgMode(mode: BgMode): void {
  settings.bgMode = mode;
  bgModeSelect.value = mode;
  const meta = BG_CYCLE_ORDER.find((item) => item.mode === mode);
  bgCycleBtn.textContent = meta ? meta.shortLabel : 'BG';
  if (bgStudio.needsSegmentation(mode)) {
    if (cameraRunning) void bgStudio.ensureLoaded();
    else bgStatusText.textContent = 'Loads when camera starts';
  } else {
    lastPersonCutout = null;
    bgStatusText.textContent = mode === 'cam-off' ? 'Camera hidden (hands only)' : 'Off (raw webcam)';
  }
  telemetry.log('info', `background -> ${mode}`, 'updated');
}

bgModeSelect.addEventListener('change', () => applyBgMode(bgModeSelect.value as BgMode));
bgCycleBtn.addEventListener('click', () => {
  const idx = BG_CYCLE_ORDER.findIndex((item) => item.mode === settings.bgMode);
  const next = BG_CYCLE_ORDER[(idx + 1) % BG_CYCLE_ORDER.length];
  applyBgMode(next.mode);
});
bgBlurRange.addEventListener('input', () => {
  settings.bgBlurPx = Number(bgBlurRange.value);
  bgBlurVal.textContent = `${settings.bgBlurPx}px`;
  updateProgressFallback(bgBlurRange);
});

document.getElementById('bg-remove-filter-btn')?.addEventListener('click', () => {
  applyBgMode('raw');
  settings.cvMode = 'none';
  cvModeSelect.value = 'none';
  lastCvCanvas = null;
  cvStatusText.textContent = opencv.getState() === 'ready' ? 'Ready (filter off)' : 'Idle (loads on select)';
  settings.cameraDim = 0;
  dimRange.value = '0';
  dimVal.textContent = '0%';
  updateProgressFallback(dimRange);
  telemetry.log('info', 'bg filters removed', 'raw webcam');
});

const themeSelect = document.getElementById('theme-select') as HTMLSelectElement;
themeSelect.addEventListener('change', () => {
  settings.stringTheme = themeSelect.value as StringTheme;
  telemetry.log('info', `theme -> ${settings.stringTheme}`, 'styled');
});

const sustainRange = document.getElementById('sustain-range') as HTMLInputElement;
const sustainVal = document.getElementById('sustain-val') as HTMLOutputElement;
sustainRange.addEventListener('input', () => {
  settings.sustain = Number(sustainRange.value);
  sustainVal.textContent = `${settings.sustain.toFixed(1)}×`;
  updateProgressFallback(sustainRange);
});

undoBtn.addEventListener('click', () => {
  const removed = stringMgr.undo();
  if (removed) {
    audio.dampString(removed.id);
    telemetry.log('info', 'removed last string', removed.note.name);
  }
});

clearBtn.addEventListener('click', () => {
  stringMgr.clear();
  audio.dampAll();
  telemetry.log('info', 'cleared all strings', '0 active');
});

// Fullscreen view toggle (with WebKit fallback for Safari)
function getFullscreenEl(): Element | null {
  const doc = document as Document & { webkitFullscreenElement?: Element | null };
  return document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function syncFullscreenBtn(): void {
  const isFull = Boolean(getFullscreenEl());
  fullscreenBtn.textContent = isFull ? 'Exit Full' : 'Fullscreen';
  fullscreenBtn.classList.toggle('active', isFull);
  // Keep canvas sized cleanly after fullscreen transition
  const prev = viewport;
  viewport = renderer.resize();
  stringMgr.rescaleToViewport(prev.width, prev.height, viewport.width, viewport.height);
}

async function toggleFullscreen(): Promise<void> {
  const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void };
  const el = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  try {
    if (getFullscreenEl()) {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
    } else if (el.requestFullscreen) {
      await el.requestFullscreen();
    } else if (el.webkitRequestFullscreen) {
      await el.webkitRequestFullscreen();
    } else {
      telemetry.log('info', 'fullscreen unsupported', 'browser');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'blocked';
    telemetry.log('info', `fullscreen: ${msg.slice(0, 18)}`, 'info');
  }
}

fullscreenBtn.addEventListener('click', () => void toggleFullscreen());
document.addEventListener('fullscreenchange', syncFullscreenBtn);
document.addEventListener('webkitfullscreenchange', syncFullscreenBtn);

// Return focus cleanly when closing popover with close button
controlsPanel.addEventListener('beforetoggle', (e) => {
  const ev = e as ToggleEvent;
  if (ev.newState === 'closed') {
    queueMicrotask(() => settingsBtn.focus({ preventScroll: true }));
  }
});

// Phone QR modal logic
interface MobileInfoResponse {
  isHttps: boolean;
  port: number;
  primaryUrl: string | null;
  entries: Array<{ iface: string; address: string; url: string }>;
}

async function renderQr(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed) return;
  try {
    await QRCode.toCanvas(qrCanvas, trimmed, {
      width: 220,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#070b12',
        light: '#ffffff',
      },
    });
  } catch {
    // Ignore invalid intermediate URLs while typing
  }
}

async function loadMobileQrInfo(): Promise<void> {
  try {
    const res = await fetch('/__mobile-info', { cache: 'no-store' });
    if (!res.ok) throw new Error('no dev endpoint');
    const info = (await res.json()) as MobileInfoResponse;

    qrIfaceSelect.innerHTML = '';
    if (info.entries.length > 0) {
      for (const entry of info.entries) {
        const opt = document.createElement('option');
        opt.value = entry.url;
        opt.textContent = `${entry.iface} — ${entry.address}`;
        qrIfaceSelect.appendChild(opt);
      }
      qrUrlInput.value = info.primaryUrl ?? info.entries[0].url;
    } else {
      const opt = document.createElement('option');
      opt.value = window.location.href;
      opt.textContent = 'Current page URL';
      qrIfaceSelect.appendChild(opt);
      qrUrlInput.value = window.location.href;
    }
  } catch {
    // Production / static build fallback: encode current URL
    qrIfaceSelect.innerHTML = '';
    const opt = document.createElement('option');
    opt.value = window.location.href;
    opt.textContent = 'Current page URL';
    qrIfaceSelect.appendChild(opt);
    qrUrlInput.value = window.location.href;
  }

  await renderQr(qrUrlInput.value);
}

qrBtn.addEventListener('click', () => {
  void loadMobileQrInfo();
});

qrIfaceSelect.addEventListener('change', () => {
  qrUrlInput.value = qrIfaceSelect.value;
  void renderQr(qrUrlInput.value);
});

qrUrlInput.addEventListener('input', () => {
  void renderQr(qrUrlInput.value);
});

qrCopyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(qrUrlInput.value.trim());
    qrCopyBtn.textContent = 'Copied!';
    window.setTimeout(() => (qrCopyBtn.textContent = 'Copy'), 1500);
  } catch {
    qrUrlInput.select();
  }
});

// Allow clicking the dialog backdrop to close
qrDialog.addEventListener('click', (e) => {
  if (e.target === qrDialog) {
    qrDialog.close();
  }
});

qrDialog.addEventListener('close', () => {
  queueMicrotask(() => qrBtn.focus({ preventScroll: true }));
});

// Wire controls
const octaveSelect = document.getElementById('octave-select') as HTMLSelectElement;
octaveSelect.addEventListener('change', () => {
  settings.baseOctaveShift = Number(octaveSelect.value) as -1 | 0 | 1;
  scale = buildScale(settings.baseOctaveShift);
  stringMgr.recomputeScale(scale);
  telemetry.log('info', `scale shifted`, `${scale[0].name}-${scale[scale.length - 1].name}`);
});

const fingerChipBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-finger]'));
const FINGER_NAMES: Record<FingerTipIndex, string> = {
  4: 'thumb',
  8: 'index',
  12: 'middle',
  16: 'ring',
  20: 'pinky',
};

function syncFingerChips(): void {
  const active = new Set(settings.enabledFingers);
  for (const btn of fingerChipBtns) {
    const idx = Number(btn.dataset.finger) as FingerTipIndex;
    const isOn = active.has(idx);
    btn.classList.toggle('active', isOn);
    btn.setAttribute('aria-pressed', String(isOn));
  }
}

for (const btn of fingerChipBtns) {
  btn.addEventListener('click', () => {
    const idx = Number(btn.dataset.finger) as FingerTipIndex;
    const cur = new Set(settings.enabledFingers);
    if (cur.has(idx)) cur.delete(idx);
    else cur.add(idx);
    settings.enabledFingers = Array.from(cur).sort((a, b) => a - b);
    syncFingerChips();
    const label =
      settings.enabledFingers.length === 0
        ? 'none'
        : settings.enabledFingers.map((f) => FINGER_NAMES[f]).join('+');
    telemetry.log('info', 'pluck fingers', label);
  });
}

document.getElementById('fingers-index-btn')?.addEventListener('click', () => {
  settings.enabledFingers = [8];
  syncFingerChips();
  telemetry.log('info', 'pluck fingers', 'index only');
});

document.getElementById('fingers-all-btn')?.addEventListener('click', () => {
  settings.enabledFingers = [4, 8, 12, 16, 20];
  syncFingerChips();
  telemetry.log('info', 'pluck fingers', 'all 5');
});

document.getElementById('fingers-none-btn')?.addEventListener('click', () => {
  settings.enabledFingers = [];
  syncFingerChips();
  telemetry.log('info', 'pluck fingers', 'muted');
});

const airGrabSelect = document.getElementById('air-grab-select') as HTMLSelectElement;
airGrabSelect.addEventListener('change', () => {
  settings.airGrabMode = airGrabSelect.value as AirGrabMode;
  telemetry.log('info', 'thumb+mid grab', settings.airGrabMode);
});

syncFingerChips();

const maxStringsRange = document.getElementById('max-strings-range') as HTMLInputElement;
const maxStringsVal = document.getElementById('max-strings-val') as HTMLOutputElement;
maxStringsRange.addEventListener('input', () => {
  settings.maxStrings = Number(maxStringsRange.value);
  maxStringsVal.textContent = String(settings.maxStrings);
  updateProgressFallback(maxStringsRange);
});

const reverbRange = document.getElementById('reverb-range') as HTMLInputElement;
const reverbVal = document.getElementById('reverb-val') as HTMLOutputElement;
reverbRange.addEventListener('input', () => {
  settings.reverbMix = Number(reverbRange.value) / 100;
  reverbVal.textContent = `${reverbRange.value}%`;
  audio.setReverbMix(settings.reverbMix);
  updateProgressFallback(reverbRange);
});

const volumeRange = document.getElementById('volume-range') as HTMLInputElement;
const volumeVal = document.getElementById('volume-val') as HTMLOutputElement;
volumeRange.addEventListener('input', () => {
  settings.masterVolume = Number(volumeRange.value) / 100;
  volumeVal.textContent = `${volumeRange.value}%`;
  audio.setVolume(settings.masterVolume);
  updateProgressFallback(volumeRange);
});

const dimRange = document.getElementById('dim-range') as HTMLInputElement;
const dimVal = document.getElementById('dim-val') as HTMLOutputElement;
dimRange.addEventListener('input', () => {
  settings.cameraDim = Number(dimRange.value) / 100;
  dimVal.textContent = `${dimRange.value}%`;
  updateProgressFallback(dimRange);
});

const cvModeSelect = document.getElementById('cv-mode-select') as HTMLSelectElement;
cvModeSelect.addEventListener('change', () => {
  const mode = cvModeSelect.value as CvFilterMode;
  settings.cvMode = mode;
  if (mode === 'none') {
    lastCvCanvas = null;
    cvStatusText.textContent = opencv.getState() === 'ready' ? 'Ready (filter off)' : 'Idle (loads on select)';
  } else {
    telemetry.log('cv', `filter -> ${mode}`, opencv.getState());
    void opencv.ensureLoaded();
  }
});

const cvBlendRange = document.getElementById('cv-blend-range') as HTMLInputElement;
const cvBlendVal = document.getElementById('cv-blend-val') as HTMLOutputElement;
cvBlendRange.addEventListener('input', () => {
  settings.cvBlend = Number(cvBlendRange.value) / 100;
  cvBlendVal.textContent = `${cvBlendRange.value}%`;
  updateProgressFallback(cvBlendRange);
});

const hudSizeSelect = document.getElementById('hud-size-select') as HTMLSelectElement;
hudSizeSelect.value = settings.hudSize;
hudSizeSelect.addEventListener('change', () => {
  settings.hudSize = hudSizeSelect.value as HudSizeMode;
});

const toggleSkeleton = document.getElementById('toggle-skeleton') as HTMLInputElement;
const toggleHud = document.getElementById('toggle-hud') as HTMLInputElement;
const toggleMirror = document.getElementById('toggle-mirror') as HTMLInputElement;
const toggleNotes = document.getElementById('toggle-notes') as HTMLInputElement;

toggleSkeleton.addEventListener('change', () => (settings.showSkeleton = toggleSkeleton.checked));
toggleHud.addEventListener('change', () => (settings.showHud = toggleHud.checked));
toggleMirror.addEventListener('change', () => (settings.mirrorVideo = toggleMirror.checked));
toggleNotes.addEventListener('change', () => (settings.showNoteLabels = toggleNotes.checked));

document.getElementById('demo-pluck-btn')?.addEventListener('click', () => void strumDemoChord());
document.getElementById('spawn-demo-btn')?.addEventListener('click', () => {
  stringMgr.spawnDemoHarp(viewport.width, viewport.height, scale, performance.now(), settings.maxStrings);
  telemetry.log('info', 'demo harp added', `${stringMgr.strings.length} strings`);
});

// Initialize fallback slider gradients if needed
for (const r of [bgBlurRange, maxStringsRange, sustainRange, reverbRange, volumeRange, dimRange, cvBlendRange]) {
  updateProgressFallback(r);
}

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  const key = e.key.toLowerCase();
  if (key === 'f') {
    void toggleFullscreen();
  } else if (key === 'b') {
    bgCycleBtn.click();
  } else if (key === 'a') {
    addOneString();
  } else if (key === 'd') {
    toggleDrawMode();
  } else if (key === 'e') {
    toggleArrangeMode();
  } else if (key === 'z') {
    undoBtn.click();
  } else if (key === 'c') {
    clearBtn.click();
  } else if (key === 's') {
    settings.showSkeleton = !settings.showSkeleton;
    toggleSkeleton.checked = settings.showSkeleton;
  } else if (key === 'h') {
    settings.showHud = !settings.showHud;
    toggleHud.checked = settings.showHud;
  } else if (e.code === 'Space') {
    e.preventDefault();
    void strumDemoChord();
  }
});

window.addEventListener('resize', () => {
  const prev = viewport;
  viewport = renderer.resize();
  stringMgr.rescaleToViewport(prev.width, prev.height, viewport.width, viewport.height);
});

// Main 60 fps animation loop
function frame(nowMs: number): void {
  const dtSec = Math.max(1 / 120, Math.min(0.08, (nowMs - lastFrameMs) * 0.001));
  lastFrameMs = nowMs;

  telemetry.tickFrame(nowMs);

  // Run MediaPipe + OpenCV only when a fresh video frame arrives
  if (cameraRunning && video.readyState >= 2) {
    const det = tracker.detect(video, nowMs);
    telemetry.inferenceMs = det.inferenceMs;

    if (det.updated) {
      const detectDtSec = Math.max(1 / 120, Math.min(0.15, (nowMs - lastDetectMs) * 0.001));
      lastDetectMs = nowMs;

      if (bgStudio.needsSegmentation(settings.bgMode) && bgStudio.getState() === 'ready') {
        bgStudio.updatePersonMask(video, nowMs, settings.bgMode);
        lastPersonCutout = bgStudio.getPersonCutout(video);
      } else {
        lastPersonCutout = null;
      }

      if (settings.cvMode !== 'none' && opencv.getState() === 'ready') {
        lastCvCanvas = opencv.processFrame(video, settings.cvMode);
      } else if (settings.cvMode === 'none') {
        lastCvCanvas = null;
      }

      const coverRect = computeCoverRect(
        video.videoWidth,
        video.videoHeight,
        viewport.width,
        viewport.height
      );

      const out = gestures.update(
        det.result,
        viewport.width,
        viewport.height,
        detectDtSec,
        nowMs,
        settings.mirrorVideo,
        scale,
        stringMgr.strings,
        settings.enabledFingers,
        settings.pointerMode,
        settings.airGrabMode,
        coverRect
      );
      lastHands = out.hands;
      activePreview = out.preview;
      handGrabHighlight = out.grabHighlight;

      for (const pl of out.pinchLogs) {
        const prefix = pl.finger === 'middle' ? 'thumb+mid' : 'fingers';
        if (pl.state === 'pinch') {
          telemetry.log('pinch', `${prefix} touch, gap ${pl.gap.toFixed(2)}`, 'pinch');
        } else {
          telemetry.log('pinch', `index gap ${pl.gap.toFixed(2)}`, `gap ${pl.gap.toFixed(2)}`);
        }
      }

      // Apply thumb+middle air grab/drag/resize updates
      for (const g of out.grabs) {
        if (g.part === 'body') {
          const moved = stringMgr.moveString(g.stringId, g.dx, g.dy, viewport.width, viewport.height);
          if (g.isNew && moved) {
            telemetry.log('pinch', `thumb+mid grab`, `move ${moved.note.name}`);
          }
        } else {
          const resized = stringMgr.moveEndpoint(
            g.stringId,
            g.part,
            g.target,
            viewport.width,
            viewport.height,
            scale,
            false
          );
          if (g.isNew && resized) {
            telemetry.log('pinch', `thumb+mid grab`, `resize ${resized.note.name}`);
          }
        }
      }

      // Give released strings a short grace period so letting go doesn't trigger a pluck
      for (const rel of out.releasedGrabs) {
        const str = stringMgr.strings.find((s) => s.id === rel.stringId);
        if (str) {
          str.graceUntil = nowMs + 200;
          telemetry.log('info', `released ${str.note.name}`, `${Math.round(str.lengthPx)}px`);
        }
      }

      if (out.commitString) {
        const created = stringMgr.createFromPreview(out.commitString, nowMs, settings.maxStrings);
        telemetry.log('info', `string ${Math.round(created.lengthPx)}px`, `locked ${created.note.name}`);
      }

      for (const p of out.plucks) {
        triggerPluck(p.stringId, p.speedPxPerSec, p.velocity, p.pluckPos, p.point, p.normal, p.pan, nowMs);
      }
    }
  }

  telemetry.handCount = lastHands.length;
  telemetry.pointCount = lastHands.reduce((sum, h) => sum + h.landmarks.length, 0);
  telemetry.stringCount = stringMgr.strings.length;
  const ctxState = audio.getState();
  telemetry.audioState = ctxState === 'uninitialized' ? 'tap' : ctxState;
  telemetry.audioPeak = telemetry.audioPeak * 0.85 + audio.getOutputPeak() * 0.15;

  stringMgr.step(dtSec);

  renderer.render({
    video,
    cvCanvas: lastCvCanvas,
    personCutout: lastPersonCutout,
    bgStudio,
    hands: lastHands,
    strings: stringMgr.strings,
    preview: pointerPreview ?? activePreview,
    sparks: stringMgr.sparks,
    telemetry,
    settings,
    arrangeHighlight: activeArrange ?? hoverArrange ?? handGrabHighlight,
    nowMs,
    width: viewport.width,
    height: viewport.height,
  });

  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);

// Clean up streams on unload
window.addEventListener('beforeunload', () => {
  stream?.getTracks().forEach((t) => t.stop());
  tracker.dispose();
  bgStudio.dispose();
  opencv.dispose();
});
