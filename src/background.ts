import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import type { BgMode } from './types';

const WASM_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter_landscape/float16/latest/selfie_segmenter_landscape.tflite';

export type BgLoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Lazy-loaded MediaPipe ImageSegmenter (Selfie Segmenter) for hiding/replacing
 * messy webcam rooms with studio bokeh blur or animated cyber-stage backdrops.
 */
export class BackgroundStudio {
  private segmenter: ImageSegmenter | null = null;
  private loadPromise: Promise<boolean> | null = null;
  private state: BgLoadState = 'idle';
  private onStatusChange?: (state: BgLoadState, msg: string) => void;

  // Scratch canvases (reused every frame, zero per-frame allocations)
  private maskCanvas: HTMLCanvasElement;
  private maskCtx: CanvasRenderingContext2D;
  private maskImageData: ImageData | null = null;

  private personCanvas: HTMLCanvasElement;
  private personCtx: CanvasRenderingContext2D;
  private hasMask = false;

  private bokehOrbs = Array.from({ length: 14 }, (_, i) => ({
    x: ((i * 73) % 100) / 100,
    y: ((i * 41) % 100) / 100,
    r: 0.06 + ((i * 19) % 12) * 0.014,
    speed: 0.018 + (i % 5) * 0.008,
    phase: i * 1.15,
    hue: i % 3 === 0 ? '56, 189, 248' : i % 3 === 1 ? '129, 140, 248' : '45, 212, 191',
  }));

  constructor(onStatusChange?: (state: BgLoadState, msg: string) => void) {
    this.onStatusChange = onStatusChange;
    this.maskCanvas = document.createElement('canvas');
    this.maskCtx = this.maskCanvas.getContext('2d')!;
    this.personCanvas = document.createElement('canvas');
    this.personCtx = this.personCanvas.getContext('2d')!;
  }

  getState(): BgLoadState {
    return this.state;
  }

  needsSegmentation(mode: BgMode): boolean {
    return mode === 'blur' || mode === 'neon-studio' || mode === 'aurora' || mode === 'void' || mode === 'synth-grid';
  }

  private setStatus(state: BgLoadState, msg: string): void {
    this.state = state;
    this.onStatusChange?.(state, msg);
  }

  async ensureLoaded(): Promise<boolean> {
    if (this.state === 'ready') return true;
    if (this.loadPromise) return this.loadPromise;

    this.setStatus('loading', 'Loading person segmenter…');

    this.loadPromise = (async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks(WASM_CDN);
        try {
          this.segmenter = await ImageSegmenter.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: MODEL_URL,
              delegate: 'GPU',
            },
            runningMode: 'VIDEO',
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
        } catch {
          this.segmenter = await ImageSegmenter.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: MODEL_URL,
              delegate: 'CPU',
            },
            runningMode: 'VIDEO',
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
        }
        this.setStatus('ready', 'Ready (HD cutout)');
        return true;
      } catch (err) {
        this.loadPromise = null;
        this.setStatus('error', err instanceof Error ? err.message.slice(0, 36) : 'Failed to load model');
        return false;
      }
    })();

    return this.loadPromise;
  }

  /**
   * Runs selfie segmentation on a fresh video frame and updates the reusable
   * feathered person mask canvas.
   */
  updatePersonMask(video: HTMLVideoElement, nowMs: number, mode: BgMode): void {
    if (!this.needsSegmentation(mode) || !this.segmenter || video.readyState < 2) {
      return;
    }

    try {
      this.segmenter.segmentForVideo(video, nowMs, (result) => {
        const mask = result.confidenceMasks?.[0];
        if (!mask) return;

        const w = mask.width;
        const h = mask.height;
        if (this.maskCanvas.width !== w || this.maskCanvas.height !== h || !this.maskImageData) {
          this.maskCanvas.width = w;
          this.maskCanvas.height = h;
          this.maskImageData = new ImageData(w, h);
        }

        const data = mask.getAsFloat32Array();
        const px = this.maskImageData.data;
        const len = data.length;

        // Soft smoothstep curve removes harsh halo fringes around hair & shoulders
        for (let i = 0; i < len; i++) {
          const raw = data[i];
          const t = Math.max(0, Math.min(1, (raw - 0.34) / 0.38));
          const alpha = (t * t * (3 - 2 * t) * 255) | 0;
          const p = i * 4;
          px[p] = 255;
          px[p + 1] = 255;
          px[p + 2] = 255;
          px[p + 3] = alpha;
        }

        this.maskCtx.putImageData(this.maskImageData, 0, 0);
        this.hasMask = true;
      });
    } catch {
      // Keep last valid mask on transient hiccup
    }
  }

  /**
   * Builds a feathered cutout canvas containing just the person from the video frame.
   */
  getPersonCutout(video: HTMLVideoElement): HTMLCanvasElement | null {
    if (!this.hasMask || video.readyState < 2 || !video.videoWidth) return null;

    const w = Math.min(960, video.videoWidth);
    const h = Math.round((w / video.videoWidth) * video.videoHeight);
    if (this.personCanvas.width !== w || this.personCanvas.height !== h) {
      this.personCanvas.width = w;
      this.personCanvas.height = h;
    }

    const ctx = this.personCtx;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);

    // Draw slightly feathered person mask
    ctx.filter = 'blur(2.5px)';
    ctx.drawImage(this.maskCanvas, 0, 0, w, h);
    ctx.filter = 'none';

    // Clip webcam video strictly inside the person silhouette
    ctx.globalCompositeOperation = 'source-in';
    ctx.drawImage(video, 0, 0, w, h);
    ctx.restore();

    return this.personCanvas;
  }

  /**
   * Draws a gorgeous procedural studio backdrop to replace a messy room
   * (used both behind the segmented person and in Hands-Only camera-off mode).
   */
  drawStudioBackdrop(
    ctx: CanvasRenderingContext2D,
    mode: BgMode,
    width: number,
    height: number,
    nowMs: number
  ): void {
    const t = nowMs * 0.001;

    if (mode === 'void' || mode === 'cam-off') {
      const g = ctx.createRadialGradient(
        width * 0.5,
        height * 0.42,
        Math.min(width, height) * 0.05,
        width * 0.5,
        height * 0.5,
        Math.hypot(width, height) * 0.65
      );
      g.addColorStop(0, '#0f172a');
      g.addColorStop(0.55, '#070b14');
      g.addColorStop(1, '#02040a');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);

      // Subtle studio grid
      ctx.save();
      ctx.strokeStyle = 'rgba(100, 200, 255, 0.045)';
      ctx.lineWidth = 1;
      const step = 56;
      const drift = (nowMs * 0.007) % step;
      for (let x = -step; x < width + step; x += step) {
        ctx.beginPath();
        ctx.moveTo(x + drift, 0);
        ctx.lineTo(x + drift, height);
        ctx.stroke();
      }
      for (let y = 0; y < height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    if (mode === 'neon-studio') {
      const g = ctx.createLinearGradient(0, 0, width, height);
      g.addColorStop(0, '#0b1026');
      g.addColorStop(0.5, '#131636');
      g.addColorStop(1, '#08121f');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);

      // Soft studio rim spotlights
      const spotL = ctx.createRadialGradient(width * 0.2, height * 0.28, 0, width * 0.2, height * 0.28, width * 0.48);
      spotL.addColorStop(0, 'rgba(56, 189, 248, 0.26)');
      spotL.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = spotL;
      ctx.fillRect(0, 0, width, height);

      const spotR = ctx.createRadialGradient(width * 0.82, height * 0.24, 0, width * 0.82, height * 0.24, width * 0.52);
      spotR.addColorStop(0, 'rgba(168, 85, 247, 0.24)');
      spotR.addColorStop(1, 'rgba(168, 85, 247, 0)');
      ctx.fillStyle = spotR;
      ctx.fillRect(0, 0, width, height);

      // Drifting out-of-focus bokeh orbs
      ctx.save();
      for (const orb of this.bokehOrbs) {
        const ox = ((orb.x + Math.sin(t * orb.speed + orb.phase) * 0.04) * width);
        const oy = ((orb.y + Math.cos(t * orb.speed * 0.8 + orb.phase) * 0.04) * height);
        const rad = orb.r * Math.min(width, height);
        const og = ctx.createRadialGradient(ox, oy, 0, ox, oy, rad);
        og.addColorStop(0, `rgba(${orb.hue}, 0.16)`);
        og.addColorStop(0.7, `rgba(${orb.hue}, 0.05)`);
        og.addColorStop(1, `rgba(${orb.hue}, 0)`);
        ctx.fillStyle = og;
        ctx.beginPath();
        ctx.arc(ox, oy, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      return;
    }

    if (mode === 'aurora') {
      ctx.fillStyle = '#040914';
      ctx.fillRect(0, 0, width, height);

      ctx.save();
      const bands = [
        { color: '20, 184, 166', yBase: 0.34, amp: 0.09, freq: 2.1, speed: 0.35, phase: 0 },
        { color: '56, 189, 248', yBase: 0.44, amp: 0.11, freq: 1.7, speed: 0.28, phase: 1.8 },
        { color: '129, 140, 248', yBase: 0.28, amp: 0.08, freq: 2.5, speed: 0.4, phase: 3.5 },
      ];
      for (const b of bands) {
        ctx.beginPath();
        ctx.moveTo(0, height);
        for (let x = 0; x <= width; x += 28) {
          const u = x / width;
          const y =
            height *
            (b.yBase +
              Math.sin(u * Math.PI * b.freq + t * b.speed + b.phase) * b.amp +
              Math.cos(u * Math.PI * 1.1 - t * b.speed * 0.6) * 0.04);
          ctx.lineTo(x, y);
        }
        ctx.lineTo(width, height);
        ctx.closePath();

        const bg = ctx.createLinearGradient(0, height * (b.yBase - 0.16), 0, height * (b.yBase + 0.35));
        bg.addColorStop(0, `rgba(${b.color}, 0)`);
        bg.addColorStop(0.35, `rgba(${b.color}, 0.26)`);
        bg.addColorStop(0.75, `rgba(${b.color}, 0.08)`);
        bg.addColorStop(1, `rgba(${b.color}, 0)`);
        ctx.fillStyle = bg;
        ctx.fill();
      }
      ctx.restore();
      return;
    }

    if (mode === 'synth-grid') {
      const horizonY = height * 0.56;
      const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
      sky.addColorStop(0, '#07061a');
      sky.addColorStop(0.65, '#19103a');
      sky.addColorStop(1, '#3b1c54');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, width, horizonY);

      const floor = ctx.createLinearGradient(0, horizonY, 0, height);
      floor.addColorStop(0, '#140c29');
      floor.addColorStop(1, '#050711');
      ctx.fillStyle = floor;
      ctx.fillRect(0, horizonY, width, height - horizonY);

      // Soft dusk sun glow on horizon
      const sunR = Math.min(width, height) * 0.22;
      const sun = ctx.createRadialGradient(width * 0.5, horizonY - sunR * 0.15, 0, width * 0.5, horizonY - sunR * 0.15, sunR * 1.4);
      sun.addColorStop(0, 'rgba(255, 198, 120, 0.38)');
      sun.addColorStop(0.45, 'rgba(236, 72, 153, 0.2)');
      sun.addColorStop(1, 'rgba(236, 72, 153, 0)');
      ctx.fillStyle = sun;
      ctx.fillRect(0, 0, width, height);

      // Horizon glow line
      ctx.strokeStyle = 'rgba(244, 114, 182, 0.72)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, horizonY);
      ctx.lineTo(width, horizonY);
      ctx.stroke();

      // Perspective scrolling floor grid
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, horizonY, width, height - horizonY);
      ctx.clip();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.32)';
      ctx.lineWidth = 1.2;

      const vpX = width * 0.5;
      for (let i = -10; i <= 10; i++) {
        ctx.beginPath();
        ctx.moveTo(vpX, horizonY);
        ctx.lineTo(vpX + i * width * 0.14, height);
        ctx.stroke();
      }

      const speed = (t * 0.35) % 1;
      for (let j = 0; j < 10; j++) {
        const p = Math.pow((j + speed) / 10, 2.2);
        const y = horizonY + p * (height - horizonY);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  dispose(): void {
    this.segmenter?.close();
    this.segmenter = null;
    this.hasMask = false;
  }
}
