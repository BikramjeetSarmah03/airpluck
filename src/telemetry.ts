import type { TelemetryEvent } from './types';

/**
 * Lightweight rolling telemetry tracker & log buffer for the bottom-right HUD.
 */
export class Telemetry {
  private events: TelemetryEvent[] = [];
  private nextId = 1;
  private maxEvents = 10;

  private frameCount = 0;
  private fpsWindowStart = performance.now();
  public fps = 0;
  public inferenceMs = 0;
  public handCount = 0;
  public pointCount = 0;
  public stringCount = 0;
  public audioState = 'off';
  public audioPeak = 0;

  tickFrame(nowMs: number): void {
    this.frameCount++;
    const elapsed = nowMs - this.fpsWindowStart;
    if (elapsed >= 400) {
      this.fps = Math.round((this.frameCount * 1000) / elapsed);
      this.frameCount = 0;
      this.fpsWindowStart = nowMs;
    }
  }

  log(kind: TelemetryEvent['kind'], left: string, right: string): void {
    // Avoid flooding identical pinch log lines back-to-back within 120 ms
    const last = this.events[this.events.length - 1];
    const now = performance.now();
    if (kind === 'pinch' && last && last.kind === 'pinch' && now - last.timestamp < 140) {
      return;
    }

    this.events.push({
      id: this.nextId++,
      timestamp: now,
      kind,
      left,
      right,
    });
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }

  getEvents(): ReadonlyArray<TelemetryEvent> {
    return this.events;
  }

  clearEvents(): void {
    this.events.length = 0;
  }
}
