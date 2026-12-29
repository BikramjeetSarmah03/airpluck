import {
  FilesetResolver,
  HandLandmarker,
  type HandLandmarkerResult,
} from '@mediapipe/tasks-vision';

export const HAND_CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  // Thumb
  [0, 1], [1, 2], [2, 3], [3, 4],
  // Index
  [0, 5], [5, 6], [6, 7], [7, 8],
  // Middle
  [0, 9], [9, 10], [10, 11], [11, 12],
  // Ring
  [0, 13], [13, 14], [14, 15], [15, 16],
  // Pinky
  [0, 17], [17, 18], [18, 19], [19, 20],
  // Palm arch
  [5, 9], [9, 13], [13, 17],
];

const WASM_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export class HandTracker {
  private landmarker: HandLandmarker | null = null;
  private lastVideoTime = -1;
  private lastInferenceMs = 0;
  private lastResult: HandLandmarkerResult | null = null;
  public delegateUsed: 'GPU' | 'CPU' | 'none' = 'none';

  async init(): Promise<void> {
    if (this.landmarker) return;

    const vision = await FilesetResolver.forVisionTasks(WASM_CDN);

    try {
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.5,
      });
      this.delegateUsed = 'GPU';
    } catch {
      // Graceful fallback to CPU delegate if WebGL/GPU unavailable
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.5,
      });
      this.delegateUsed = 'CPU';
    }
  }

  /**
   * Runs detection only when a fresh video frame arrives so 30 fps webcams
   * do not waste inference time on duplicate frames during a 60 fps RAF loop.
   */
  detect(video: HTMLVideoElement, nowMs: number): {
    result: HandLandmarkerResult | null;
    inferenceMs: number;
    updated: boolean;
  } {
    if (!this.landmarker || video.readyState < 2) {
      return { result: this.lastResult, inferenceMs: this.lastInferenceMs, updated: false };
    }

    if (video.currentTime === this.lastVideoTime) {
      return { result: this.lastResult, inferenceMs: this.lastInferenceMs, updated: false };
    }

    this.lastVideoTime = video.currentTime;
    const t0 = performance.now();
    this.lastResult = this.landmarker.detectForVideo(video, nowMs);
    this.lastInferenceMs = performance.now() - t0;

    return {
      result: this.lastResult,
      inferenceMs: this.lastInferenceMs,
      updated: true,
    };
  }

  getInferenceMs(): number {
    return this.lastInferenceMs;
  }

  dispose(): void {
    this.landmarker?.close();
    this.landmarker = null;
    this.delegateUsed = 'none';
  }
}
