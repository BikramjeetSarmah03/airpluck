import type { BackgroundStudio } from './background';
import { computeCoverRect } from './gestures';
import { HAND_CONNECTIONS } from './tracker';
import type {
  AirString,
  AppSettings,
  ArrangeHighlight,
  PreviewString,
  Spark,
  StringTheme,
  TrackedHand,
} from './types';
import type { Telemetry } from './telemetry';

export interface RenderFrameData {
  video: HTMLVideoElement;
  cvCanvas: HTMLCanvasElement | null;
  personCutout: HTMLCanvasElement | null;
  bgStudio: BackgroundStudio;
  hands: TrackedHand[];
  strings: AirString[];
  preview: PreviewString | null;
  sparks: Spark[];
  telemetry: Telemetry;
  settings: AppSettings;
  arrangeHighlight: ArrangeHighlight | null;
  nowMs: number;
  width: number;
  height: number;
}

/**
 * Canvas 2D renderer reproducing the luminous cyber-acoustic aesthetic:
 * - Mirrored webcam (plus optional OpenCV.js vision filter composite)
 * - Red wireframe hand skeleton + bright green 21-point landmarks
 * - Multi-pass electric white/cyan vibrating strings & spark streaks
 * - Bottom-right translucent monospace live tracking telemetry HUD
 */
export class SceneRenderer {
  private ctx: CanvasRenderingContext2D;
  private hudToggleRect: { x: number; y: number; w: number; h: number } | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
  }

  /**
   * Returns true if the given canvas coordinate hits the live-tracking HUD
   * header bar (or mini pill) so users can tap it directly to shrink/expand.
   */
  isPointInHudToggle(x: number, y: number): boolean {
    const r = this.hudToggleRect;
    if (!r) return false;
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }

  resize(): { width: number; height: number } {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (this.canvas.width !== Math.round(width * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width, height };
  }

  render(data: RenderFrameData): void {
    const { ctx } = this;
    const { width, height, video, cvCanvas, settings, nowMs } = data;

    // 1. Background fill
    ctx.fillStyle = '#070b12';
    ctx.fillRect(0, 0, width, height);

    // 2. Background & mirrored webcam feed with optional selfie segmentation
    const hasVideo = video.readyState >= 2 && video.videoWidth > 0;
    const bgMode = settings.bgMode;

    if (bgMode === 'cam-off') {
      // Pure studio backdrop — 0% room shown, hands & strings float on stage
      data.bgStudio.drawStudioBackdrop(ctx, 'cam-off', width, height, nowMs);
    } else if (!hasVideo) {
      data.bgStudio.drawStudioBackdrop(
        ctx,
        bgMode === 'raw' || bgMode === 'blur' ? 'void' : bgMode,
        width,
        height,
        nowMs
      );
    } else if (bgMode === 'raw') {
      this.drawCoverMedia(video, width, height, settings.mirrorVideo, 1.0);
    } else if (bgMode === 'blur') {
      // Creamy bokeh blurred room behind crisp foreground person cutout
      ctx.save();
      ctx.filter = `blur(${settings.bgBlurPx}px) brightness(0.76) saturate(0.92)`;
      this.drawCoverMedia(video, width, height, settings.mirrorVideo, 1.0, 1.06);
      ctx.restore();
      if (data.personCutout) {
        this.drawCoverMedia(data.personCutout, width, height, settings.mirrorVideo, 1.0);
      }
    } else {
      // Virtual studio replacement (neon-studio / aurora / void / synth-grid)
      data.bgStudio.drawStudioBackdrop(ctx, bgMode, width, height, nowMs);
      if (data.personCutout) {
        // Subtle studio lighting polish on the foreground person
        ctx.save();
        ctx.filter = 'contrast(1.06) brightness(0.98) saturate(1.08)';
        this.drawCoverMedia(data.personCutout, width, height, settings.mirrorVideo, 1.0);
        ctx.restore();
      } else {
        // While segmenter model finishes loading, keep room blurred & dimmed
        ctx.save();
        ctx.filter = `blur(${Math.max(18, settings.bgBlurPx)}px) brightness(0.42)`;
        this.drawCoverMedia(video, width, height, settings.mirrorVideo, 0.72, 1.06);
        ctx.restore();
      }
    }

    // Optional OpenCV.js overlay filter (on top of video/background)
    if (hasVideo && cvCanvas && settings.cvMode !== 'none') {
      ctx.save();
      if (settings.cvMode === 'motion-energy') {
        ctx.globalCompositeOperation = 'lighter';
      }
      this.drawCoverMedia(cvCanvas, width, height, settings.mirrorVideo, settings.cvBlend);
      ctx.restore();
    }

    // Optional camera dimming scrim for high string visibility
    if (settings.cameraDim > 0) {
      ctx.fillStyle = `rgba(4, 8, 16, ${settings.cameraDim})`;
      ctx.fillRect(0, 0, width, height);
    }

    // Subtle edge vignette (skipped when fully raw/unfiltered webcam is selected)
    if (settings.bgMode !== 'raw' || settings.cvMode !== 'none' || settings.cameraDim > 0) {
      const vig = ctx.createRadialGradient(
        width * 0.5,
        height * 0.5,
        Math.min(width, height) * 0.34,
        width * 0.5,
        height * 0.5,
        Math.hypot(width, height) * 0.62
      );
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(2, 6, 14, 0.42)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, width, height);
    }

    // 3. Hand skeleton overlay (red lines + green dots)
    if (settings.showSkeleton && data.hands.length > 0) {
      this.drawHands(data.hands, settings.enabledFingers, settings.pointerMode === 'arrange');
    }

    // 4. Preview string while both hands are pinching
    if (data.preview) {
      this.drawPreviewString(data.preview, settings.showNoteLabels, settings.stringTheme);
    }

    // 5. Suspended vibrating air strings
    const arrangeMode = settings.pointerMode === 'arrange';
    for (const str of data.strings) {
      const highlight =
        data.arrangeHighlight && data.arrangeHighlight.stringId === str.id
          ? data.arrangeHighlight.part
          : null;
      this.drawAirString(
        str,
        nowMs,
        settings.showNoteLabels,
        settings.stringTheme,
        arrangeMode || highlight !== null,
        highlight
      );
    }

    // 6. Spark bursts
    if (data.sparks.length > 0) {
      this.drawSparks(data.sparks, settings.stringTheme);
    }

    // 7. Bottom-right monospace telemetry HUD
    if (settings.showHud) {
      this.drawTelemetryHud(data.telemetry, width, height, settings.hudSize);
    } else {
      this.hudToggleRect = null;
    }
  }

  private drawCoverMedia(
    source: HTMLVideoElement | HTMLCanvasElement,
    width: number,
    height: number,
    mirror: boolean,
    alpha: number,
    overscan = 1.0
  ): void {
    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (!srcW || !srcH) return;

    const base = computeCoverRect(srcW, srcH, width, height);
    const dw = base.dw * overscan;
    const dh = base.dh * overscan;
    const dx = base.dx - (dw - base.dw) * 0.5;
    const dy = base.dy - (dh - base.dh) * 0.5;

    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (mirror) {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(source, dx, dy, dw, dh);
    } else {
      ctx.drawImage(source, dx, dy, dw, dh);
    }
    ctx.restore();
  }

  private drawHands(hands: TrackedHand[], enabledFingers: number[], arrangeMode: boolean): void {
    const { ctx } = this;
    const enabledSet = new Set(enabledFingers);

    for (const hand of hands) {
      const lms = hand.landmarks;

      // Red wireframe lines
      ctx.save();
      ctx.strokeStyle = '#ff3624';
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const [i, j] of HAND_CONNECTIONS) {
        const a = lms[i];
        const b = lms[j];
        if (!a || !b) continue;
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();

      // Pinch indicator ring when fingers touch:
      // Cyan = thumb + index (create), Gold = thumb + middle (grab/drag/add)
      if (hand.isPinching) {
        ctx.beginPath();
        ctx.arc(hand.pinchPoint.x, hand.pinchPoint.y, 13, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(140, 240, 255, 0.95)';
        ctx.lineWidth = 2.2;
        ctx.stroke();
      } else if (hand.isMiddlePinching) {
        ctx.beginPath();
        ctx.arc(hand.middlePinchPoint.x, hand.middlePinchPoint.y, 14, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255, 208, 92, 0.96)';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hand.middlePinchPoint.x, hand.middlePinchPoint.y, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 232, 160, 0.95)';
        ctx.fill();
      }

      // Bright green 21-point landmark dots (enabled pluck fingertips stand out clearly)
      for (let i = 0; i < lms.length; i++) {
        const pt = lms[i];
        const isTip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
        const isActivePluckTip = !arrangeMode && isTip && enabledSet.has(i);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, isActivePluckTip ? 5.6 : isTip ? 3.2 : 2.9, 0, Math.PI * 2);
        ctx.fillStyle = isActivePluckTip ? '#b6ff42' : isTip ? 'rgba(118, 255, 3, 0.45)' : '#76ff03';
        ctx.fill();
        if (isActivePluckTip) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(10, 24, 6, 0.65)';
          ctx.lineWidth = 0.7;
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  }

  private getThemeColors(theme: StringTheme, noteIndex: number): { outer: string; mid: string; node: string } {
    if (theme === 'magenta') {
      return { outer: '232, 70, 210', mid: '250, 168, 255', node: '#ffd9ff' };
    }
    if (theme === 'gold') {
      return { outer: '245, 166, 35', mid: '255, 226, 138', node: '#fff6d1' };
    }
    if (theme === 'prism') {
      const t = Math.max(0, Math.min(1, noteIndex / 23));
      const hue = 250 - t * 210; // violet/blue (low) -> cyan -> green -> gold/orange (high)
      const outer = this.hslToRgbStr(hue, 92, 60);
      const mid = this.hslToRgbStr(hue, 95, 80);
      return { outer, mid, node: `hsl(${hue}, 100%, 92%)` };
    }
    return { outer: '56, 189, 248', mid: '165, 243, 252', node: '#e6fbff' };
  }

  private hslToRgbStr(h: number, s: number, l: number): string {
    const sat = s / 100;
    const lig = l / 100;
    const c = (1 - Math.abs(2 * lig - 1)) * sat;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = lig - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return `${Math.round((r + m) * 255)}, ${Math.round((g + m) * 255)}, ${Math.round((b + m) * 255)}`;
  }

  private drawPreviewString(preview: PreviewString, showLabels: boolean, theme: StringTheme): void {
    const { ctx } = this;
    const colors = this.getThemeColors(theme, preview.note.index);
    ctx.save();

    // Dashed elastic preview line
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = `rgba(${colors.mid}, 0.88)`;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(preview.a.x, preview.a.y);
    ctx.lineTo(preview.b.x, preview.b.y);
    ctx.stroke();
    ctx.setLineDash([]);

    // Endpoint glow nodes
    for (const p of [preview.a, preview.b]) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = colors.node;
      ctx.fill();
      ctx.strokeStyle = `rgb(${colors.outer})`;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    if (showLabels) {
      const mx = (preview.a.x + preview.b.x) * 0.5;
      const my = (preview.a.y + preview.b.y) * 0.5 - 18;
      this.drawNoteBadge(mx, my, `${preview.note.name}  ·  ${Math.round(preview.lengthPx)}px`, 0.95);
    }

    ctx.restore();
  }

  private drawAirString(
    str: AirString,
    nowMs: number,
    showLabels: boolean,
    theme: StringTheme,
    arrangeMode: boolean,
    highlight: 'a' | 'b' | 'body' | null
  ): void {
    const { ctx } = this;
    const colors = this.getThemeColors(theme, str.noteIndex);
    const dx = str.b.x - str.a.x;
    const dy = str.b.y - str.a.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;

    const elapsedSec = (nowMs - str.pluckTime) * 0.001;
    // Visually readable oscillation frequency scaled subtly by pitch
    const visOmega = 26 + Math.min(24, Math.log2(Math.max(40, str.note.freq) / 60) * 6.2);
    const maxAmp = (10 + str.lastVelocity * 18) * str.energy;

    const segments = Math.max(20, Math.min(64, Math.round(len / 8)));
    const buildPath = () => {
      ctx.beginPath();
      for (let i = 0; i <= segments; i++) {
        const u = i / segments;
        let disp = 0;
        if (str.energy > 0.002) {
          for (const h of str.harmonics) {
            disp +=
              h.amp *
              Math.sin(h.mode * Math.PI * u) *
              Math.cos(visOmega * h.mode * elapsedSec + h.phase);
          }
          disp *= maxAmp;
        }
        const x = str.a.x + dx * u + nx * disp;
        const y = str.a.y + dy * u + ny * disp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
    };

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const glowBoost = 0.55 + str.energy * 0.95;

    // Pass 1: Wide outer halo
    buildPath();
    ctx.strokeStyle = `rgba(${colors.outer}, ${Math.min(0.65, 0.24 * glowBoost)})`;
    ctx.lineWidth = 14 + str.energy * 12;
    ctx.stroke();

    // Pass 2: Medium aura
    buildPath();
    ctx.strokeStyle = `rgba(${colors.mid}, ${Math.min(0.95, 0.48 * glowBoost)})`;
    ctx.lineWidth = 5.5 + str.energy * 4.5;
    ctx.stroke();

    // Pass 3: Bright white core wire
    buildPath();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.1 + str.energy * 1.4;
    ctx.stroke();

    // Tiny luminous anchor nodes
    for (const [key, p] of [
      ['a', str.a],
      ['b', str.b],
    ] as const) {
      const isHot = highlight === key;
      ctx.beginPath();
      ctx.arc(p.x, p.y, arrangeMode ? (isHot ? 11.5 : 8.5) : 4.2 + str.energy * 1.8, 0, Math.PI * 2);
      ctx.fillStyle = arrangeMode ? (isHot ? '#ffffff' : 'rgba(10, 18, 30, 0.85)') : colors.node;
      ctx.fill();
      if (arrangeMode) {
        ctx.strokeStyle = isHot ? '#7dd3fc' : `rgb(${colors.mid})`;
        ctx.lineWidth = isHot ? 2.6 : 1.9;
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${colors.outer}, ${0.18 + str.energy * 0.25})`;
        ctx.fill();
      }
    }

    // Center drag handle shown in Arrange mode
    if (arrangeMode) {
      const cx = (str.a.x + str.b.x) * 0.5;
      const cy = (str.a.y + str.b.y) * 0.5;
      const bodyHot = highlight === 'body';
      ctx.beginPath();
      ctx.arc(cx, cy, bodyHot ? 10 : 7.5, 0, Math.PI * 2);
      ctx.fillStyle = bodyHot ? 'rgba(56, 189, 248, 0.9)' : 'rgba(10, 18, 30, 0.8)';
      ctx.fill();
      ctx.strokeStyle = bodyHot ? '#ffffff' : `rgba(${colors.mid}, 0.85)`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    if (showLabels || arrangeMode) {
      const mx = (str.a.x + str.b.x) * 0.5 + nx * (arrangeMode ? -22 : -16);
      const my = (str.a.y + str.b.y) * 0.5 + ny * (arrangeMode ? -22 : -16);
      const label =
        arrangeMode && highlight
          ? `${str.note.name}  ·  ${Math.round(str.lengthPx)}px`
          : str.note.name;
      this.drawNoteBadge(mx, my, label, 0.72 + str.labelFlash * 0.28);
    }

    ctx.restore();
  }

  private drawNoteBadge(x: number, y: number, text: string, intensity: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Dark soft halo for legibility over bright webcam spots
    ctx.strokeStyle = 'rgba(4, 10, 20, 0.82)';
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);

    ctx.fillStyle = `rgba(235, 250, 255, ${intensity})`;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  private drawSparks(sparks: Spark[], theme: StringTheme): void {
    const { ctx } = this;
    const accentRgb =
      theme === 'magenta' ? '240, 120, 235' : theme === 'gold' ? '255, 198, 70' : '56, 198, 255';
    const midRgb =
      theme === 'magenta' ? '255, 200, 255' : theme === 'gold' ? '255, 240, 180' : '195, 240, 255';
    ctx.save();
    ctx.lineCap = 'round';

    for (const sp of sparks) {
      const alpha = Math.max(0, sp.life / sp.maxLife);
      const tail = 0.022;
      const x0 = sp.x - sp.vx * tail;
      const y0 = sp.y - sp.vy * tail;

      if (sp.hue === 'white') {
        ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
      } else if (sp.hue === 'ice') {
        ctx.strokeStyle = `rgba(${midRgb}, ${alpha * 0.92})`;
      } else {
        ctx.strokeStyle = `rgba(${accentRgb}, ${alpha * 0.88})`;
      }

      ctx.lineWidth = sp.size * (0.45 + alpha * 0.75);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(sp.x, sp.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawTelemetryHud(
    telemetry: Telemetry,
    width: number,
    height: number,
    hudSize: 'full' | 'compact' | 'mini'
  ): void {
    const { ctx } = this;
    const isLandscapePhone = height < 500;
    const isNarrow = width < 520;
    const margin = isNarrow || isLandscapePhone ? 10 : 14;

    ctx.save();
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';

    // Mini pill mode: ultra-compact single line for horizontal phones
    if (hudSize === 'mini') {
      const meterW = 24;
      const pillW = Math.min(208, width - margin * 2);
      const pillH = 24;
      const x = width - pillW - margin;
      const y = height - pillH - margin;
      this.hudToggleRect = { x, y, w: pillW, h: pillH };

      ctx.fillStyle = 'rgba(10, 12, 16, 0.78)';
      ctx.fillRect(x, y, pillW, pillH);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, pillW - 1, pillH - 1);

      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(165, 243, 252, 0.92)';
      ctx.fillText(
        `${telemetry.fps}fps ${telemetry.inferenceMs.toFixed(0)}ms  s:${telemetry.stringCount}`,
        x + 8,
        y + pillH * 0.5
      );

      // Tiny peak meter + expand icon
      const mx = x + pillW - 44;
      const my = y + pillH * 0.5 - 3;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.fillRect(mx, my, meterW, 6);
      const fillW = Math.min(meterW, Math.round(telemetry.audioPeak * meterW * 2.2));
      if (fillW > 0) {
        ctx.fillStyle = '#5eead4';
        ctx.fillRect(mx, my, fillW, 6);
      }

      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(220, 238, 255, 0.85)';
      ctx.fillText('+', x + pillW - 7, y + pillH * 0.5);
      ctx.restore();
      return;
    }

    const compact = hudSize === 'compact' || (hudSize === 'full' && isLandscapePhone && width < 920);
    const panelW = Math.min(compact ? 236 : isNarrow ? 290 : 340, width - margin * 2);
    const rowH = compact ? 13.5 : isNarrow ? 14 : 15.5;
    const headerH = compact ? 20 : isNarrow ? 20 : 22;
    const statsH = compact ? 17 : isNarrow ? 18 : 20;
    const logLines = compact ? 3 : isNarrow ? 5 : 9;
    const padX = compact ? 8 : isNarrow ? 8 : 10;
    const panelH = headerH + statsH + logLines * rowH + (compact ? 9 : 12);
    const x = width - panelW - margin;
    const y = height - panelH - margin;
    this.hudToggleRect = { x, y, w: panelW, h: headerH };

    // Dark translucent terminal backdrop
    ctx.fillStyle = 'rgba(10, 12, 16, 0.74)';
    ctx.fillRect(x, y, panelW, panelH);

    // Subtle crisp border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, panelW - 1, panelH - 1);

    // Header separator (clickable to shrink/minimize)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.fillRect(x, y, panelW, headerH);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.beginPath();
    ctx.moveTo(x, y + headerH + 0.5);
    ctx.lineTo(x + panelW, y + headerH + 0.5);
    ctx.stroke();

    ctx.font = compact
      ? '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      : '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

    // Header text
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(235, 245, 255, 0.9)';
    ctx.fillText(compact ? 'tracking' : 'live tracking', x + padX, y + headerH * 0.5);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(165, 243, 252, 0.85)';
    ctx.fillText(
      `${telemetry.fps} fps ${telemetry.inferenceMs.toFixed(0)} ms  −`,
      x + panelW - padX,
      y + headerH * 0.5
    );

    // Stats row
    const statsY = y + headerH + statsH * 0.5 + 1;
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(190, 205, 220, 0.82)';
    const statsText = compact
      ? `h:${telemetry.handCount} p:${telemetry.pointCount} s:${telemetry.stringCount}`
      : `hands ${telemetry.handCount}  pts ${telemetry.pointCount}  str ${telemetry.stringCount}`;
    ctx.fillText(statsText, x + padX, statsY);

    // Mini audio state & live output peak meter on right of stats row
    const meterW = compact ? 24 : 36;
    const meterX = x + panelW - padX - meterW;
    const meterY = statsY - 3;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(meterX, meterY, meterW, 6);
    const fillW = Math.min(meterW, Math.round(telemetry.audioPeak * meterW * 2.2));
    if (fillW > 0) {
      ctx.fillStyle = '#5eead4';
      ctx.fillRect(meterX, meterY, fillW, 6);
    }
    ctx.textAlign = 'right';
    ctx.fillStyle =
      telemetry.audioState === 'running'
        ? 'rgba(128, 255, 196, 0.85)'
        : 'rgba(255, 196, 102, 0.85)';
    ctx.fillText(telemetry.audioState, meterX - 6, statsY);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.beginPath();
    ctx.moveTo(x + padX, y + headerH + statsH + 0.5);
    ctx.lineTo(x + panelW - padX, y + headerH + statsH + 0.5);
    ctx.stroke();

    // Event log
    const events = telemetry.getEvents();
    const visible = events.slice(-logLines);
    const logStartY = y + headerH + statsH + 10;

    for (let i = 0; i < visible.length; i++) {
      const ev = visible[i];
      const ly = logStartY + i * rowH;

      ctx.textAlign = 'left';
      ctx.fillStyle =
        ev.kind === 'play'
          ? 'rgba(220, 240, 255, 0.92)'
          : ev.kind === 'pinch'
          ? 'rgba(170, 185, 200, 0.78)'
          : 'rgba(155, 215, 235, 0.82)';
      ctx.fillText(`> ${ev.left}`, x + padX, ly);

      ctx.textAlign = 'right';
      ctx.fillStyle =
        ev.kind === 'play'
          ? 'rgba(128, 255, 196, 0.96)'
          : ev.kind === 'pinch'
          ? 'rgba(255, 214, 102, 0.9)'
          : 'rgba(150, 225, 255, 0.9)';
      ctx.fillText(`-> ${ev.right}`, x + panelW - padX, ly);
    }

    ctx.restore();
  }
}
