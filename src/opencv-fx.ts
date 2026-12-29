import type { CvFilterMode } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    cv?: any;
  }
}

const OPENCV_CDN =
  'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';

export type CvLoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Lazy-loaded OpenCV.js filter pipeline.
 * Runs on a downscaled offscreen canvas (480px wide) to keep webcam + MediaPipe
 * silky smooth while giving rich Canny/Motion/Contour/CLAHE camera effects.
 */
export class OpenCvEffects {
  private state: CvLoadState = 'idle';
  private loadPromise: Promise<boolean> | null = null;
  private onStatusChange?: (state: CvLoadState, msg: string) => void;

  private procCanvas: HTMLCanvasElement;
  private procCtx: CanvasRenderingContext2D;
  private outCanvas: HTMLCanvasElement;
  private outCtx: CanvasRenderingContext2D;

  // Reusable cv.Mat buffers (allocated lazily once per size)
  private width = 0;
  private height = 0;
  private src: any = null;
  private gray: any = null;
  private prevGray: any = null;
  private blur: any = null;
  private edges: any = null;
  private diff: any = null;
  private motionAcc: any = null;
  private out: any = null;
  private clahe: any = null;
  private contours: any = null;
  private hierarchy: any = null;
  private outImageData: ImageData | null = null;

  constructor(onStatusChange?: (state: CvLoadState, msg: string) => void) {
    this.onStatusChange = onStatusChange;
    this.procCanvas = document.createElement('canvas');
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true })!;
    this.outCanvas = document.createElement('canvas');
    this.outCtx = this.outCanvas.getContext('2d')!;
  }

  getState(): CvLoadState {
    return this.state;
  }

  private setStatus(state: CvLoadState, msg: string): void {
    this.state = state;
    this.onStatusChange?.(state, msg);
  }

  async ensureLoaded(): Promise<boolean> {
    if (this.state === 'ready') return true;
    if (this.loadPromise) return this.loadPromise;

    this.setStatus('loading', 'Loading OpenCV.js (~10 MB)…');

    this.loadPromise = new Promise<boolean>((resolve) => {
      const checkReady = () => {
        const cv = window.cv;
        if (cv && typeof cv.Mat === 'function' && typeof cv.Canny === 'function') {
          this.setStatus('ready', 'Ready (OpenCV 4.10)');
          resolve(true);
          return true;
        }
        return false;
      };

      if (checkReady()) return;

      const script = document.createElement('script');
      script.src = OPENCV_CDN;
      script.async = true;
      script.crossOrigin = 'anonymous';

      script.onload = () => {
        const cv = window.cv;
        if (!cv) {
          this.setStatus('error', 'OpenCV global missing');
          resolve(false);
          return;
        }
        if (checkReady()) return;

        // Wait for Emscripten WASM initialization
        const prevInit = cv.onRuntimeInitialized;
        cv.onRuntimeInitialized = () => {
          prevInit?.();
          this.setStatus('ready', 'Ready (OpenCV 4.10)');
          resolve(true);
        };

        // Safety poll in case runtime initialized synchronously right before assigning handler
        let tries = 0;
        const poll = window.setInterval(() => {
          tries++;
          if (checkReady() || tries > 60) {
            window.clearInterval(poll);
            if (this.state !== 'ready') {
              this.setStatus('error', 'Timed out initializing WASM');
              resolve(false);
            }
          }
        }, 150);
      };

      script.onerror = () => {
        this.loadPromise = null;
        this.setStatus('error', 'Failed to load CDN (offline?)');
        resolve(false);
      };

      document.head.appendChild(script);
    });

    return this.loadPromise;
  }

  private ensureBuffers(w: number, h: number): void {
    const cv = window.cv;
    if (!cv || (this.width === w && this.height === h && this.src)) return;

    this.disposeBuffers();
    this.width = w;
    this.height = h;
    this.procCanvas.width = w;
    this.procCanvas.height = h;
    this.outCanvas.width = w;
    this.outCanvas.height = h;

    this.src = new cv.Mat(h, w, cv.CV_8UC4);
    this.gray = new cv.Mat(h, w, cv.CV_8UC1);
    this.prevGray = new cv.Mat(h, w, cv.CV_8UC1);
    this.blur = new cv.Mat(h, w, cv.CV_8UC1);
    this.edges = new cv.Mat(h, w, cv.CV_8UC1);
    this.diff = new cv.Mat(h, w, cv.CV_8UC1);
    this.motionAcc = new cv.Mat.zeros(h, w, cv.CV_8UC1);
    this.out = new cv.Mat(h, w, cv.CV_8UC4);
    this.contours = new cv.MatVector();
    this.hierarchy = new cv.Mat();
    this.clahe = new cv.CLAHE(2.6, new cv.Size(8, 8));
    this.outImageData = new ImageData(w, h);
  }

  private disposeBuffers(): void {
    const items = [
      this.src, this.gray, this.prevGray, this.blur, this.edges,
      this.diff, this.motionAcc, this.out, this.contours, this.hierarchy, this.clahe,
    ];
    for (const item of items) {
      try {
        item?.delete?.();
      } catch {
        // Ignore double-delete
      }
    }
    this.src = this.gray = this.prevGray = this.blur = this.edges = null;
    this.diff = this.motionAcc = this.out = this.contours = this.hierarchy = this.clahe = null;
    this.outImageData = null;
    this.width = 0;
    this.height = 0;
  }

  /**
   * Processes the current video frame into an offscreen canvas ready to composite
   * onto the main Canvas 2D layer (already mirrored consistently by caller).
   */
  processFrame(video: HTMLVideoElement, mode: CvFilterMode): HTMLCanvasElement | null {
    if (mode === 'none' || this.state !== 'ready' || video.readyState < 2) return null;
    const cv = window.cv;
    if (!cv) return null;

    const targetW = 480;
    const aspect = video.videoHeight > 0 ? video.videoWidth / video.videoHeight : 16 / 9;
    const targetH = Math.max(120, Math.round(targetW / aspect));

    try {
      this.ensureBuffers(targetW, targetH);

      // Draw video into downscaled scratch canvas
      this.procCtx.drawImage(video, 0, 0, targetW, targetH);
      const imageData = this.procCtx.getImageData(0, 0, targetW, targetH);
      this.src.data.set(imageData.data);

      if (mode === 'canny-glow') {
        cv.cvtColor(this.src, this.gray, cv.COLOR_RGBA2GRAY);
        cv.GaussianBlur(this.gray, this.blur, new cv.Size(5, 5), 1.2);
        cv.Canny(this.blur, this.edges, 48, 128);

        const outData = this.out.data;
        const edgeData = this.edges.data;
        const srcData = this.src.data;
        const len = edgeData.length;
        for (let i = 0; i < len; i++) {
          const e = edgeData[i];
          const p = i * 4;
          if (e > 0) {
            outData[p] = 110;
            outData[p + 1] = 235;
            outData[p + 2] = 255;
            outData[p + 3] = 255;
          } else {
            outData[p] = (srcData[p] * 0.22) | 0;
            outData[p + 1] = (srcData[p + 1] * 0.26) | 0;
            outData[p + 2] = (srcData[p + 2] * 0.34) | 0;
            outData[p + 3] = 255;
          }
        }
      } else if (mode === 'motion-energy') {
        cv.cvtColor(this.src, this.gray, cv.COLOR_RGBA2GRAY);
        cv.GaussianBlur(this.gray, this.blur, new cv.Size(5, 5), 1.0);
        cv.absdiff(this.blur, this.prevGray, this.diff);
        cv.threshold(this.diff, this.diff, 18, 255, cv.THRESH_BINARY);

        // Exponentially fade previous motion trail & add new motion
        cv.addWeighted(this.motionAcc, 0.86, this.diff, 0.72, 0, this.motionAcc);
        this.blur.copyTo(this.prevGray);

        const outData = this.out.data;
        const mData = this.motionAcc.data;
        const len = mData.length;
        for (let i = 0; i < len; i++) {
          const m = mData[i];
          const p = i * 4;
          outData[p] = Math.min(255, (m * 0.35) | 0);
          outData[p + 1] = Math.min(255, (m * 0.88) | 0);
          outData[p + 2] = Math.min(255, m);
          outData[p + 3] = Math.min(255, m);
        }
      } else if (mode === 'contours') {
        cv.cvtColor(this.src, this.gray, cv.COLOR_RGBA2GRAY);
        cv.GaussianBlur(this.gray, this.blur, new cv.Size(5, 5), 1.0);
        cv.Canny(this.blur, this.edges, 55, 145);
        cv.findContours(this.edges, this.contours, this.hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

        this.out.setTo(new cv.Scalar(6, 12, 22, 255));
        const color = new cv.Scalar(72, 228, 255, 255);
        for (let i = 0; i < this.contours.size(); i++) {
          const cnt = this.contours.get(i);
          if (cv.contourArea(cnt) > 16) {
            cv.drawContours(this.out, this.contours, i, color, 1);
          }
          cnt.delete();
        }
      } else if (mode === 'clahe-mono') {
        cv.cvtColor(this.src, this.gray, cv.COLOR_RGBA2GRAY);
        this.clahe.apply(this.gray, this.edges);
        cv.cvtColor(this.edges, this.out, cv.COLOR_GRAY2RGBA);
      }

      if (this.outImageData) {
        this.outImageData.data.set(this.out.data);
        this.outCtx.putImageData(this.outImageData, 0, 0);
      }
      return this.outCanvas;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.disposeBuffers();
  }
}
