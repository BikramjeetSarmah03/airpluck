import type {
  AirString,
  ArrangeHighlight,
  PluckEvent,
  Point2D,
  PreviewString,
  ScaleNote,
  Spark,
  StringPreset,
} from './types';
import { getNoteForLengthNorm } from './scale';

/**
 * Manages the active suspended strings, preset layouts, standing-wave
 * vibration state, and luminous spark particle bursts emitted on pluck.
 */
export class StringManager {
  public strings: AirString[] = [];
  public sparks: Spark[] = [];
  private nextId = 1;
  private addCounter = 0;

  createFromPreview(preview: PreviewString, nowMs: number, maxStrings: number): AirString {
    const str: AirString = {
      id: this.nextId++,
      a: { ...preview.a },
      b: { ...preview.b },
      lengthPx: preview.lengthPx,
      lengthNorm: preview.lengthNorm,
      noteIndex: preview.note.index,
      note: preview.note,
      createdAt: nowMs,
      graceUntil: nowMs + 180,
      energy: 0.45,
      pluckTime: nowMs,
      pluckPos: 0.5,
      lastVelocity: 0.35,
      harmonics: [
        { mode: 1, amp: 0.55, phase: 0 },
        { mode: 2, amp: 0.25, phase: 0.6 },
      ],
      labelFlash: 1.0,
    };

    this.strings.push(str);
    while (this.strings.length > maxStrings) {
      this.strings.shift();
    }
    return str;
  }

  private createWithNote(
    a: Point2D,
    b: Point2D,
    note: ScaleNote,
    width: number,
    nowMs: number,
    maxStrings: number
  ): AirString {
    const lengthPx = Math.hypot(b.x - a.x, b.y - a.y);
    const lengthNorm = width > 0 ? lengthPx / width : 0;
    return this.createFromPreview({ a, b, lengthPx, lengthNorm, note }, nowMs, maxStrings);
  }

  /**
   * Smartly adds one more tuned string stepped across the scale and fanned vertically
   * so it stays clearly playable without stacking directly onto existing strings.
   */
  addSingleString(
    width: number,
    height: number,
    scale: ScaleNote[],
    nowMs: number,
    maxStrings: number
  ): AirString {
    const idx = (this.strings.length + this.addCounter++) % Math.min(scale.length, 24);
    // Cycle musically from mid-low upward
    const noteIndex = (5 + idx * 2) % scale.length;
    const note = scale[noteIndex];

    const t = noteIndex / Math.max(1, scale.length - 1);
    const spanRatio = 0.56 - t * 0.36; // Longer for lower notes, shorter for higher
    const lenPx = Math.max(90, spanRatio * width);
    const cx = width * (0.46 + (((this.addCounter * 37) % 16) - 8) * 0.01);
    const topY = height * 0.2;
    const usableH = height * 0.56;
    const y = topY + ((this.strings.length * 47) % Math.max(100, Math.round(usableH)));
    const tilt = ((this.addCounter % 3) - 1) * 14;

    return this.createWithNote(
      { x: cx - lenPx * 0.5, y: y - tilt },
      { x: cx + lenPx * 0.5, y: y + tilt },
      note,
      width,
      nowMs,
      maxStrings
    );
  }

  /**
   * Loads a curated playable string layout preset.
   */
  applyPreset(
    preset: StringPreset,
    width: number,
    height: number,
    scale: ScaleNote[],
    nowMs: number,
    maxStrings: number
  ): number {
    this.strings.length = 0;

    if (preset === 'harp-fan') {
      const targets = [0.54, 0.4, 0.3, 0.22, 0.15];
      const count = Math.min(targets.length, maxStrings);
      const startY = height * 0.32;
      const gapY = Math.min(72, height * 0.095);
      for (let i = 0; i < count; i++) {
        const lenNorm = targets[i];
        const lenPx = lenNorm * width;
        const cx = width * 0.5;
        const y = startY + i * gapY;
        const note = getNoteForLengthNorm(lenNorm, scale);
        this.createFromPreview(
          { a: { x: cx - lenPx * 0.5, y }, b: { x: cx + lenPx * 0.5, y }, lengthPx: lenPx, lengthNorm: lenNorm, note },
          nowMs,
          maxStrings
        );
      }
    } else if (preset === 'guitar') {
      // 6 parallel air-guitar strings across the stage (low C2 -> G4 region)
      const noteIndices = [2, 5, 7, 10, 12, 15];
      const count = Math.min(noteIndices.length, maxStrings);
      const x0 = width * 0.12;
      const x1 = width * 0.88;
      const yTop = height * 0.34;
      const gapY = Math.min(48, (height * 0.38) / Math.max(1, count - 1));
      for (let i = 0; i < count; i++) {
        const y = yTop + i * gapY;
        const note = scale[Math.min(scale.length - 1, noteIndices[i])];
        this.createWithNote({ x: x0, y }, { x: x1, y }, note, width, nowMs, maxStrings);
      }
    } else if (preset === 'vertical-harp') {
      // 8 vertical strings side-by-side (left = low, right = high, tapering upward)
      const count = Math.min(8, maxStrings);
      const xStart = width * 0.18;
      const xEnd = width * 0.82;
      const yBottom = height * 0.8;
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0.5 : i / (count - 1);
        const x = xStart + (xEnd - xStart) * t;
        const yTop = height * (0.18 + t * 0.28);
        const noteIdx = Math.min(scale.length - 1, 5 + i * 2);
        this.createWithNote({ x, y: yTop }, { x, y: yBottom }, scale[noteIdx], width, nowMs, maxStrings);
      }
    } else if (preset === 'diagonal') {
      // 7 sweeping diagonal chord strings
      const count = Math.min(7, maxStrings);
      const yStart = height * 0.26;
      const gapY = Math.min(54, (height * 0.48) / Math.max(1, count - 1));
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0.5 : i / (count - 1);
        const cx = width * (0.48 + (t - 0.5) * 0.12);
        const lenPx = width * (0.58 - t * 0.24);
        const y = yStart + i * gapY;
        const slant = lenPx * 0.14;
        const noteIdx = Math.min(scale.length - 1, 4 + i * 2);
        this.createWithNote(
          { x: cx - lenPx * 0.5, y: y + slant * 0.5 },
          { x: cx + lenPx * 0.5, y: y - slant * 0.5 },
          scale[noteIdx],
          width,
          nowMs,
          maxStrings
        );
      }
    } else if (preset === 'full-scale') {
      // All 24 notes in the scale as a full vertical air harp
      const count = Math.min(scale.length, Math.max(maxStrings, 24));
      const xStart = width * 0.08;
      const xEnd = width * 0.92;
      const yBottom = height * 0.84;
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0.5 : i / (count - 1);
        const x = xStart + (xEnd - xStart) * t;
        const yTop = height * (0.14 + t * 0.36);
        this.createWithNote({ x, y: yTop }, { x, y: yBottom }, scale[i], width, nowMs, Math.max(maxStrings, count));
      }
    }

    return this.strings.length;
  }

  /**
   * Backward-compatible alias for demo harp preset.
   */
  spawnDemoHarp(width: number, height: number, scale: ScaleNote[], nowMs: number, maxStrings: number): void {
    this.applyPreset('harp-fan', width, height, scale, nowMs, maxStrings);
  }

  findStringNear(point: Point2D, maxDistPx = 18): AirString | null {
    let best: AirString | null = null;
    let bestDist = maxDistPx;
    for (const str of this.strings) {
      const dx = str.b.x - str.a.x;
      const dy = str.b.y - str.a.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1) continue;
      const t = Math.max(0, Math.min(1, ((point.x - str.a.x) * dx + (point.y - str.a.y) * dy) / lenSq));
      const px = str.a.x + t * dx;
      const py = str.a.y + t * dy;
      const d = Math.hypot(point.x - px, point.y - py);
      if (d < bestDist) {
        bestDist = d;
        best = str;
      }
    }
    return best;
  }

  removeById(id: number): AirString | null {
    const idx = this.strings.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const [removed] = this.strings.splice(idx, 1);
    return removed;
  }

  /**
   * Hit-tests endpoint resize handles ('a' / 'b') first, then the string body ('body')
   * for drag-to-arrange / drag-to-resize interactions.
   */
  hitTestArrange(point: Point2D, handleRadius = 22, bodyRadius = 18): ArrangeHighlight | null {
    // Check endpoints in reverse draw order (topmost string wins)
    for (let i = this.strings.length - 1; i >= 0; i--) {
      const str = this.strings[i];
      if (Math.hypot(point.x - str.a.x, point.y - str.a.y) <= handleRadius) {
        return { stringId: str.id, part: 'a' };
      }
      if (Math.hypot(point.x - str.b.x, point.y - str.b.y) <= handleRadius) {
        return { stringId: str.id, part: 'b' };
      }
    }
    const nearBody = this.findStringNear(point, bodyRadius);
    if (nearBody) {
      return { stringId: nearBody.id, part: 'body' };
    }
    return null;
  }

  /**
   * Moves one endpoint to resize & rotate a string, automatically retuning its note.
   * When snapAngle is true (Shift held), snaps angle to clean 15-degree steps.
   */
  moveEndpoint(
    id: number,
    part: 'a' | 'b',
    target: Point2D,
    width: number,
    height: number,
    scale: ScaleNote[],
    snapAngle = false
  ): AirString | null {
    const str = this.strings.find((s) => s.id === id);
    if (!str) return null;

    const anchor = part === 'a' ? str.b : str.a;
    let tx = Math.max(12, Math.min(width - 12, target.x));
    let ty = Math.max(12, Math.min(height - 12, target.y));

    if (snapAngle) {
      const dx = tx - anchor.x;
      const dy = ty - anchor.y;
      const dist = Math.hypot(dx, dy);
      const step = Math.PI / 12; // 15°
      const snapped = Math.round(Math.atan2(dy, dx) / step) * step;
      tx = Math.max(12, Math.min(width - 12, anchor.x + Math.cos(snapped) * dist));
      ty = Math.max(12, Math.min(height - 12, anchor.y + Math.sin(snapped) * dist));
    }

    // Prevent collapsing string to zero length
    if (Math.hypot(tx - anchor.x, ty - anchor.y) < 36) return str;

    if (part === 'a') {
      str.a.x = tx;
      str.a.y = ty;
    } else {
      str.b.x = tx;
      str.b.y = ty;
    }

    str.lengthPx = Math.hypot(str.b.x - str.a.x, str.b.y - str.a.y);
    str.lengthNorm = width > 0 ? str.lengthPx / width : 0;
    const note = getNoteForLengthNorm(str.lengthNorm, scale);
    str.note = note;
    str.noteIndex = note.index;
    str.labelFlash = 1.0;
    return str;
  }

  /**
   * Translates both endpoints together so the string keeps its exact length, angle, and pitch.
   */
  moveString(id: number, dx: number, dy: number, width: number, height: number): AirString | null {
    const str = this.strings.find((s) => s.id === id);
    if (!str) return null;

    const pad = 10;
    const minX = Math.min(str.a.x, str.b.x);
    const maxX = Math.max(str.a.x, str.b.x);
    const minY = Math.min(str.a.y, str.b.y);
    const maxY = Math.max(str.a.y, str.b.y);

    const clampedDx = Math.max(pad - minX, Math.min(width - pad - maxX, dx));
    const clampedDy = Math.max(pad - minY, Math.min(height - pad - maxY, dy));

    str.a.x += clampedDx;
    str.a.y += clampedDy;
    str.b.x += clampedDx;
    str.b.y += clampedDy;
    return str;
  }

  /**
   * Keeps arranged strings positioned proportionally when the browser resizes or rotates.
   */
  rescaleToViewport(oldW: number, oldH: number, newW: number, newH: number): void {
    if (oldW <= 0 || oldH <= 0 || (oldW === newW && oldH === newH)) return;
    const sx = newW / oldW;
    const sy = newH / oldH;
    for (const str of this.strings) {
      str.a.x *= sx;
      str.a.y *= sy;
      str.b.x *= sx;
      str.b.y *= sy;
      str.lengthPx = Math.hypot(str.b.x - str.a.x, str.b.y - str.a.y);
      str.lengthNorm = newW > 0 ? str.lengthPx / newW : str.lengthNorm;
    }
  }

  recomputeScale(scale: ScaleNote[]): void {
    for (const str of this.strings) {
      const clamped = Math.max(0, Math.min(scale.length - 1, str.noteIndex));
      str.note = scale[clamped];
    }
  }

  undo(): AirString | undefined {
    return this.strings.pop();
  }

  clear(): void {
    this.strings.length = 0;
    this.sparks.length = 0;
  }

  applyPluckVisual(pluck: PluckEvent, nowMs: number): void {
    const str = this.strings.find((s) => s.id === pluck.stringId);
    if (!str) return;

    str.energy = Math.max(str.energy, 0.3 + pluck.velocity * 0.85);
    str.pluckTime = nowMs;
    str.pluckPos = pluck.pluckPos;
    str.lastVelocity = pluck.velocity;
    str.labelFlash = 1.0;

    // Seed standing-wave harmonics weighted by pluck position (like a real string!)
    const p = pluck.pluckPos;
    str.harmonics = [1, 2, 3, 4].map((mode) => ({
      mode,
      amp: (Math.abs(Math.sin(mode * Math.PI * p)) / mode) * (0.6 + pluck.velocity * 0.7),
      phase: Math.random() * Math.PI * 0.35,
    }));

    this.spawnSparks(pluck.point, pluck.normal, pluck.velocity);
  }

  private spawnSparks(point: Point2D, normal: Point2D, velocity: number): void {
    const count = Math.round(12 + velocity * 26);
    const tangentX = -normal.y;
    const tangentY = normal.x;

    for (let i = 0; i < count; i++) {
      // Sparks burst primarily perpendicular off both sides of the string
      const side = Math.random() < 0.7 ? 1 : -1;
      const normalSpeed = (110 + Math.random() * 290) * (0.55 + velocity * 0.85) * side;
      const tangentSpread = (Math.random() - 0.5) * 140;
      const maxLife = 0.22 + Math.random() * 0.38;
      const r = Math.random();
      const hue: Spark['hue'] = r < 0.45 ? 'white' : r < 0.82 ? 'ice' : 'cyan';

      this.sparks.push({
        x: point.x + tangentX * (Math.random() - 0.5) * 26,
        y: point.y + tangentY * (Math.random() - 0.5) * 26,
        vx: normal.x * normalSpeed + tangentX * tangentSpread,
        vy: normal.y * normalSpeed + tangentY * tangentSpread,
        life: maxLife,
        maxLife,
        size: 1.2 + Math.random() * 2.2,
        hue,
      });
    }

    if (this.sparks.length > 420) {
      this.sparks.splice(0, this.sparks.length - 420);
    }
  }

  step(dtSec: number): void {
    const safeDt = Math.max(0.001, Math.min(0.05, dtSec));

    for (const str of this.strings) {
      const decayRate = 1.6 + (str.note.freq / 1200) * 1.4;
      str.energy *= Math.exp(-decayRate * safeDt);
      if (str.energy < 0.002) str.energy = 0;
      str.labelFlash = Math.max(0, str.labelFlash - safeDt * 2.6);
    }

    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const sp = this.sparks[i];
      sp.x += sp.vx * safeDt;
      sp.y += sp.vy * safeDt;
      sp.vx *= Math.exp(-3.6 * safeDt);
      sp.vy *= Math.exp(-3.6 * safeDt);
      sp.life -= safeDt;
      if (sp.life <= 0) {
        this.sparks.splice(i, 1);
      }
    }
  }
}
