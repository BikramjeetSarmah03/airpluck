import type { HandLandmarkerResult } from '@mediapipe/tasks-vision';
import type {
  AirGrabMode,
  AirString,
  ArrangeHighlight,
  FingerTipIndex,
  PluckEvent,
  Point2D,
  PointerMode,
  PreviewString,
  ScaleNote,
  TrackedHand,
} from './types';
import { getNoteForLengthNorm, MIN_LENGTH_NORM } from './scale';

const ALL_FINGERTIPS: ReadonlyArray<FingerTipIndex> = [4, 8, 12, 16, 20];

const PINCH_ENTER_GAP = 0.34;
const PINCH_EXIT_GAP = 0.52;
// Stricter threshold for mid-air grab so curling fingers while playing never drags strings
const MID_GRAB_ENTER_GAP = 0.27;
const MID_GRAB_EXIT_GAP = 0.44;
const MID_GRAB_HOLD_MS = 130;
const MIN_PLUCK_SPEED_PX_S = 240;
const MAX_PLUCK_SPEED_PX_S = 3200;
const PLUCK_COOLDOWN_MS = 95;
const MAX_JUMP_DIST_RATIO = 0.32; // Guard against tracking glitches

function dist(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

function cross(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

/**
 * Exact 2D segment-segment intersection test between finger motion (p0 -> p1)
 * and string segment (a -> b). Prevents fast flick tunneling between frames.
 */
export function intersectSegments(
  p0: Point2D,
  p1: Point2D,
  a: Point2D,
  b: Point2D
): { t: number; u: number; point: Point2D } | null {
  const rx = p1.x - p0.x;
  const ry = p1.y - p0.y;
  const sx = b.x - a.x;
  const sy = b.y - a.y;

  const denom = cross(rx, ry, sx, sy);
  if (Math.abs(denom) < 1e-6) return null;

  const apx = a.x - p0.x;
  const apy = a.y - p0.y;

  const t = cross(apx, apy, sx, sy) / denom;
  const u = cross(apx, apy, rx, ry) / denom;

  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return {
      t,
      u,
      point: { x: a.x + u * sx, y: a.y + u * sy },
    };
  }
  return null;
}

export interface HandGrabUpdate {
  handId: number;
  stringId: number;
  part: 'a' | 'b' | 'body';
  target: Point2D;
  dx: number;
  dy: number;
  isNew: boolean;
}

export interface GestureFrameOutput {
  hands: TrackedHand[];
  preview: PreviewString | null;
  commitString: PreviewString | null;
  plucks: PluckEvent[];
  grabs: HandGrabUpdate[];
  grabHighlight: ArrangeHighlight | null;
  releasedGrabs: Array<{ stringId: number; part: 'a' | 'b' | 'body' }>;
  pinchLogs: Array<{ gap: number; state: 'pinch' | 'gap'; finger: 'index' | 'middle' }>;
}

interface ActiveGrab {
  stringId: number;
  part: 'a' | 'b' | 'body';
  lastPoint: Point2D;
}

const HAND_GRAB_HANDLE_RADIUS = 48;
const HAND_GRAB_BODY_RADIUS = 40;

function findNearestStringPart(
  point: Point2D,
  strings: AirString[],
  handleRadius = HAND_GRAB_HANDLE_RADIUS,
  bodyRadius = HAND_GRAB_BODY_RADIUS
): { stringId: number; part: 'a' | 'b' | 'body' } | null {
  for (let i = strings.length - 1; i >= 0; i--) {
    const str = strings[i];
    if (dist(point, str.a) <= handleRadius) return { stringId: str.id, part: 'a' };
    if (dist(point, str.b) <= handleRadius) return { stringId: str.id, part: 'b' };
  }
  let bestId = -1;
  let bestDist = bodyRadius;
  for (const str of strings) {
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
      bestId = str.id;
    }
  }
  return bestId >= 0 ? { stringId: bestId, part: 'body' } : null;
}

export interface CoverRect {
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export function computeCoverRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): CoverRect {
  if (!srcW || !srcH || !dstW || !dstH) {
    return { dx: 0, dy: 0, dw: dstW, dh: dstH };
  }
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  if (dstAspect > srcAspect) {
    const dh = dstW / srcAspect;
    return { dx: 0, dy: (dstH - dh) * 0.5, dw: dstW, dh };
  }
  const dw = dstH * srcAspect;
  return { dx: (dstW - dw) * 0.5, dy: 0, dw, dh: dstH };
}

/**
 * Maintains persistent hand identities across frames, handles normalized
 * dual-hand pinch string creation (thumb+index OR thumb+middle in open air),
 * single-hand thumb+middle grab/drag/resize on existing strings, and fast
 * fingertip string crossings via segment-segment intersection.
 */
export class GestureEngine {
  private prevHands: TrackedHand[] = [];
  private nextHandId = 1;
  private isCreating = false;
  private creatingMode: 'index' | 'middle' | null = null;
  private lastPreview: PreviewString | null = null;
  private activeGrabs = new Map<number, ActiveGrab>();
  private middlePinchStartMs = new Map<number, number>();
  private cooldowns = new Map<string, number>();
  private lastGapLogTime = 0;

  reset(): void {
    this.prevHands = [];
    this.isCreating = false;
    this.creatingMode = null;
    this.lastPreview = null;
    this.activeGrabs.clear();
    this.middlePinchStartMs.clear();
    this.cooldowns.clear();
  }

  update(
    result: HandLandmarkerResult | null,
    width: number,
    height: number,
    dtSec: number,
    nowMs: number,
    mirror: boolean,
    scale: ScaleNote[],
    strings: AirString[],
    enabledFingers: FingerTipIndex[],
    pointerMode: PointerMode,
    airGrabMode: AirGrabMode,
    coverRect?: CoverRect
  ): GestureFrameOutput {
    const safeDt = Math.max(1 / 120, Math.min(0.15, dtSec));
    const hands: TrackedHand[] = [];
    const pinchLogs: Array<{ gap: number; state: 'pinch' | 'gap'; finger: 'index' | 'middle' }> = [];

    const rawHands = result?.landmarks ?? [];
    const rawHandedness = result?.handedness ?? [];
    const rect = coverRect ?? { dx: 0, dy: 0, dw: width, dh: height };

    // Convert normalized landmarks into canvas coordinates matching object-fit: cover
    const candidates = rawHands.map((lms, idx) => {
      const pts: Point2D[] = lms.map((lm) => ({
        x: rect.dx + (mirror ? 1 - lm.x : lm.x) * rect.dw,
        y: rect.dy + lm.y * rect.dh,
      }));
      const wrist = pts[0];
      const middleMcp = pts[9];
      const handScale = Math.max(12, dist(wrist, middleMcp));
      const worldGap = dist(pts[4], pts[8]) / handScale;
      const pinchPoint: Point2D = {
        x: (pts[4].x + pts[8].x) * 0.5,
        y: (pts[4].y + pts[8].y) * 0.5,
      };
      const middleGap = dist(pts[4], pts[12]) / handScale;
      const middlePinchPoint: Point2D = {
        x: (pts[4].x + pts[12].x) * 0.5,
        y: (pts[4].y + pts[12].y) * 0.5,
      };
      const palmCenter: Point2D = {
        x: (pts[0].x + pts[5].x + pts[9].x + pts[17].x) * 0.25,
        y: (pts[0].y + pts[5].y + pts[9].y + pts[17].y) * 0.25,
      };
      const label = rawHandedness[idx]?.[0]?.categoryName;
      const handedness: TrackedHand['handedness'] =
        label === 'Left' || label === 'Right' ? label : 'Unknown';

      return { pts, worldGap, pinchPoint, middleGap, middlePinchPoint, palmCenter, handedness };
    });

    // Greedy nearest-centroid matching to preserve hand identity across frames
    const usedPrev = new Set<number>();
    const maxMatchDist = width * 0.35;

    for (const c of candidates) {
      let bestPrev: TrackedHand | null = null;
      let bestDist = maxMatchDist;
      for (const prev of this.prevHands) {
        if (usedPrev.has(prev.id)) continue;
        const d = dist(c.palmCenter, prev.palmCenter);
        if (d < bestDist) {
          bestDist = d;
          bestPrev = prev;
        }
      }

      const id = bestPrev ? bestPrev.id : this.nextHandId++;
      if (bestPrev) usedPrev.add(bestPrev.id);

      // Hysteresis separately for thumb+index (4+8) and thumb+middle (4+12)
      const wasPinching = bestPrev?.isPinching ?? false;
      const wasMiddlePinching = bestPrev?.isMiddlePinching ?? false;

      let isPinching = wasPinching
        ? c.worldGap < PINCH_EXIT_GAP
        : c.worldGap < PINCH_ENTER_GAP;
      const midEnter = airGrabMode === 'always-hold' && pointerMode !== 'arrange'
        ? MID_GRAB_ENTER_GAP
        : PINCH_ENTER_GAP;
      const midExit = airGrabMode === 'always-hold' && pointerMode !== 'arrange'
        ? MID_GRAB_EXIT_GAP
        : PINCH_EXIT_GAP;
      let isMiddlePinching =
        airGrabMode !== 'off' &&
        (wasMiddlePinching ? c.middleGap < midExit : c.middleGap < midEnter);

      // Disambiguate when both index and middle approach the thumb at the same time
      if (isPinching && isMiddlePinching) {
        if (wasMiddlePinching && !wasPinching) {
          isPinching = false;
        } else if (wasPinching && !wasMiddlePinching) {
          isMiddlePinching = false;
        } else if (c.middleGap < c.worldGap) {
          isPinching = false;
        } else {
          isMiddlePinching = false;
        }
      }

      if (isMiddlePinching && !wasMiddlePinching) {
        this.middlePinchStartMs.set(id, nowMs);
      } else if (!isMiddlePinching) {
        this.middlePinchStartMs.delete(id);
      }

      if (isPinching && !wasPinching) {
        pinchLogs.push({ gap: c.worldGap, state: 'pinch', finger: 'index' });
      } else if (isMiddlePinching && !wasMiddlePinching) {
        pinchLogs.push({ gap: c.middleGap, state: 'pinch', finger: 'middle' });
      } else if (c.worldGap < 0.72 && nowMs - this.lastGapLogTime > 650 && !isPinching && !isMiddlePinching) {
        this.lastGapLogTime = nowMs;
        pinchLogs.push({ gap: c.worldGap, state: 'gap', finger: 'index' });
      }

      const fingertips: Record<number, Point2D> = {};
      const prevFingertips: Record<number, Point2D> = {};
      for (const tipIdx of ALL_FINGERTIPS) {
        fingertips[tipIdx] = c.pts[tipIdx];
        prevFingertips[tipIdx] = bestPrev?.fingertips[tipIdx] ?? c.pts[tipIdx];
      }

      hands.push({
        id,
        landmarks: c.pts,
        worldGap: c.worldGap,
        isPinching,
        pinchPoint: c.pinchPoint,
        middleGap: c.middleGap,
        isMiddlePinching,
        middlePinchPoint: c.middlePinchPoint,
        prevMiddlePinchPoint: bestPrev?.middlePinchPoint ?? c.middlePinchPoint,
        palmCenter: c.palmCenter,
        handedness: c.handedness,
        fingertips,
        prevFingertips,
      });
    }

    // Track thumb+middle grab/drag/resize on existing strings
    const grabs: HandGrabUpdate[] = [];
    const releasedGrabs: Array<{ stringId: number; part: 'a' | 'b' | 'body' }> = [];
    const presentIds = new Set(hands.map((h) => h.id));

    for (const [handId, grab] of this.activeGrabs) {
      const hand = hands.find((h) => h.id === handId);
      const strExists = strings.some((s) => s.id === grab.stringId);
      if (!hand || !presentIds.has(handId) || !hand.isMiddlePinching || !strExists) {
        releasedGrabs.push({ stringId: grab.stringId, part: grab.part });
        this.activeGrabs.delete(handId);
      }
    }

    const middlePinchHands = hands.filter((h) => h.isMiddlePinching);
    const indexPinchHands = hands.filter((h) => h.isPinching);

    // Grabbing existing strings with thumb+middle is allowed:
    // - Always immediately in Arrange mode (zero play conflict!)
    // - In Pluck mode only when airGrabMode === 'always-hold' AND held >= 130 ms
    const canGrabStrings =
      airGrabMode === 'arrange-only'
        ? pointerMode === 'arrange'
        : airGrabMode === 'always-hold';

    if (!this.isCreating && canGrabStrings) {
      for (const hand of middlePinchHands) {
        let grab = this.activeGrabs.get(hand.id);
        let isNew = false;

        if (!grab) {
          const heldMs = nowMs - (this.middlePinchStartMs.get(hand.id) ?? nowMs);
          const holdSatisfied = pointerMode === 'arrange' || heldMs >= MID_GRAB_HOLD_MS;
          if (!holdSatisfied) continue;

          const hit = findNearestStringPart(hand.middlePinchPoint, strings);
          if (hit) {
            grab = {
              stringId: hit.stringId,
              part: hit.part,
              lastPoint: { ...hand.middlePinchPoint },
            };
            this.activeGrabs.set(hand.id, grab);
            isNew = true;
          }
        }

        if (grab) {
          const dx = hand.middlePinchPoint.x - grab.lastPoint.x;
          const dy = hand.middlePinchPoint.y - grab.lastPoint.y;
          grab.lastPoint = { ...hand.middlePinchPoint };
          grabs.push({
            handId: hand.id,
            stringId: grab.stringId,
            part: grab.part,
            target: hand.middlePinchPoint,
            dx,
            dy,
            isNew,
          });
        }
      }
    }

    const grabHighlight: ArrangeHighlight | null =
      grabs.length > 0 ? { stringId: grabs[0].stringId, part: grabs[0].part } : null;

    // Dual-hand pinch creation state machine:
    // Works with EITHER both hands thumb+index (4+8) OR both hands thumb+middle (4+12)
    // in open air (when not dragging an existing string).
    let preview: PreviewString | null = null;
    let commitString: PreviewString | null = null;

    const freeMiddleHands = middlePinchHands.filter((h) => !this.activeGrabs.has(h.id));
    let pair: [Point2D, Point2D] | null = null;
    let nextMode: 'index' | 'middle' | null = null;

    if (this.creatingMode === 'index' && indexPinchHands.length >= 2) {
      pair = [indexPinchHands[0].pinchPoint, indexPinchHands[1].pinchPoint];
      nextMode = 'index';
    } else if (this.creatingMode === 'middle' && freeMiddleHands.length >= 2) {
      pair = [freeMiddleHands[0].middlePinchPoint, freeMiddleHands[1].middlePinchPoint];
      nextMode = 'middle';
    } else if (!this.isCreating && indexPinchHands.length >= 2) {
      pair = [indexPinchHands[0].pinchPoint, indexPinchHands[1].pinchPoint];
      nextMode = 'index';
    } else if (!this.isCreating && freeMiddleHands.length >= 2) {
      pair = [freeMiddleHands[0].middlePinchPoint, freeMiddleHands[1].middlePinchPoint];
      nextMode = 'middle';
    }

    if (pair && nextMode) {
      const [a, b] = pair;
      const [left, right] = a.x <= b.x ? [a, b] : [b, a];
      const lengthPx = dist(left, right);
      const lengthNorm = width > 0 ? lengthPx / width : 0;
      const note = getNoteForLengthNorm(lengthNorm, scale);

      preview = { a: left, b: right, lengthPx, lengthNorm, note };
      this.isCreating = true;
      this.creatingMode = nextMode;
      this.lastPreview = preview;
    } else if (this.isCreating) {
      if (this.lastPreview && this.lastPreview.lengthNorm >= MIN_LENGTH_NORM * 0.85) {
        commitString = this.lastPreview;
      }
      this.isCreating = false;
      this.creatingMode = null;
      this.lastPreview = null;
    }

    // Fingertip crossing pluck detection:
    // - Completely disabled in Arrange mode (moving/resizing never plays accidental notes!)
    // - Completely disabled while creating a string or grabbing/dragging a string
    // - Only checks the user's selected finger combination
    const plucks: PluckEvent[] = [];
    const maxJumpPx = width * MAX_JUMP_DIST_RATIO;

    if (
      pointerMode !== 'arrange' &&
      !preview &&
      enabledFingers.length > 0 &&
      hands.length > 0 &&
      strings.length > 0
    ) {
      for (const hand of hands) {
        // Never pluck with a hand that is actively pinching or grabbing a string
        if (this.activeGrabs.has(hand.id) || hand.isPinching || hand.isMiddlePinching) continue;
        for (const tipIdx of enabledFingers) {
          const prev = hand.prevFingertips[tipIdx];
          const curr = hand.fingertips[tipIdx];
          if (!prev || !curr) continue;

          const movePx = dist(prev, curr);
          if (movePx < 2 || movePx > maxJumpPx) continue;

          const speedPxPerSec = movePx / safeDt;
          if (speedPxPerSec < MIN_PLUCK_SPEED_PX_S) continue;

          for (const str of strings) {
            if (nowMs < str.graceUntil) continue;

            const key = `${hand.id}:${tipIdx}:${str.id}`;
            const lastHit = this.cooldowns.get(key) ?? 0;
            if (nowMs - lastHit < PLUCK_COOLDOWN_MS) continue;

            const hit = intersectSegments(prev, curr, str.a, str.b);
            if (!hit) continue;

            this.cooldowns.set(key, nowMs);

            // Normalized velocity curve for volume & brightness
            const rawVel =
              (speedPxPerSec - MIN_PLUCK_SPEED_PX_S) /
              (MAX_PLUCK_SPEED_PX_S - MIN_PLUCK_SPEED_PX_S);
            const velocity = Math.max(0.14, Math.min(1.0, Math.pow(Math.max(0, rawVel), 0.72)));

            const dx = str.b.x - str.a.x;
            const dy = str.b.y - str.a.y;
            const len = Math.max(1, Math.hypot(dx, dy));
            let nx = -dy / len;
            let ny = dx / len;
            // Align spark direction slightly with finger travel direction
            const fdx = curr.x - prev.x;
            const fdy = curr.y - prev.y;
            if (nx * fdx + ny * fdy < 0) {
              nx = -nx;
              ny = -ny;
            }

            const pan = Math.max(-0.85, Math.min(0.85, (hit.point.x / Math.max(1, width)) * 2 - 1));

            plucks.push({
              stringId: str.id,
              note: str.note,
              speedPxPerSec,
              velocity,
              pluckPos: hit.u,
              point: hit.point,
              normal: { x: nx, y: ny },
              pan,
            });
          }
        }
      }
    }

    // Periodically prune stale cooldowns
    if (this.cooldowns.size > 240) {
      for (const [k, t] of this.cooldowns) {
        if (nowMs - t > 1000) this.cooldowns.delete(k);
      }
    }

    this.prevHands = hands;

    return { hands, preview, commitString, plucks, grabs, grabHighlight, releasedGrabs, pinchLogs };
  }
}
