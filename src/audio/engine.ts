export interface AudioPluckParams {
  freq: number;
  velocity: number; // 0..1
  pluckPos: number; // 0..1
  brightness: number; // 0..1
  sustain?: number; // 0.4..2.0 multiplier
  pan: number; // -1..1
  stringId?: number;
}

export type AudioBackend = 'none' | 'worklet' | 'buffer-fallback';

/**
 * Pure Web Audio API Karplus-Strong engine (zero samples).
 * - Uses AudioWorklet for ultra-low-latency polyphony when available
 * - Automatically falls back to real-time KS AudioBuffer synthesis if
 *   AudioWorklet fails to load or errors (e.g., strict mobile certs/WebViews)
 * - Calls ctx.resume() synchronously inside the user gesture
 * - Exposes live output peak metering via AnalyserNode for diagnostics
 */
export class KarplusAudioEngine {
  private ctx: AudioContext | null = null;
  private worklet: AudioWorkletNode | null = null;
  private masterGain: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private busInput: AudioNode | null = null;
  private analyser: AnalyserNode | null = null;
  private meterBuf = new Float32Array(256);

  private backend: AudioBackend = 'none';
  private initPromise: Promise<void> | null = null;
  private pendingPlucks: AudioPluckParams[] = [];
  private volume = 0.85;
  private reverbMix = 0.28;
  private onDiagnostic?: (left: string, right: string) => void;

  // Track active buffer fallback sources so Undo/Clear can damp them
  private activeSources = new Map<number, AudioBufferSourceNode[]>();

  constructor(onDiagnostic?: (left: string, right: string) => void) {
    this.onDiagnostic = onDiagnostic;
  }

  isReady(): boolean {
    return this.backend !== 'none' && this.ctx !== null && this.ctx.state === 'running';
  }

  getBackend(): AudioBackend {
    return this.backend;
  }

  getState(): AudioContextState | 'uninitialized' {
    return this.ctx?.state ?? 'uninitialized';
  }

  getSampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  /**
   * Call synchronously inside every user gesture (pointerdown/click/keydown)
   * so iOS Safari and strict Chromium autoplay policies unlock AudioContext.
   */
  unlockSync(): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      this.onDiagnostic?.('Web Audio API missing', 'error');
      return;
    }

    if (!this.ctx) {
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      this.ctx.onstatechange = () => {
        if (this.ctx) {
          this.onDiagnostic?.(`audio ctx: ${this.ctx.state}`, this.backend);
        }
      };
      this.setupMasterBus(this.ctx);
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
  }

  private setupMasterBus(ctx: AudioContext): void {
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 28;
    hp.Q.value = 0.707;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12;
    comp.knee.value = 18;
    comp.ratio.value = 5;
    comp.attack.value = 0.004;
    comp.release.value = 0.14;

    const dryGain = ctx.createGain();
    const wetGain = ctx.createGain();
    const masterGain = ctx.createGain();
    masterGain.gain.value = this.volume;

    const convolver = ctx.createConvolver();
    convolver.buffer = this.createProceduralImpulse(ctx, 2.0, 2.8);

    const reverbLp = ctx.createBiquadFilter();
    reverbLp.type = 'lowpass';
    reverbLp.frequency.value = 4200;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;

    hp.connect(dryGain);
    hp.connect(convolver);
    convolver.connect(reverbLp);
    reverbLp.connect(wetGain);

    dryGain.connect(comp);
    wetGain.connect(comp);
    comp.connect(masterGain);
    masterGain.connect(analyser);
    analyser.connect(ctx.destination);

    this.busInput = hp;
    this.dryGain = dryGain;
    this.wetGain = wetGain;
    this.masterGain = masterGain;
    this.analyser = analyser;
    this.applyGains();
  }

  private applyGains(): void {
    if (this.masterGain) {
      this.masterGain.gain.value = this.volume;
    }
    if (this.dryGain && this.wetGain) {
      this.dryGain.gain.value = 1 - this.reverbMix * 0.35;
      this.wetGain.gain.value = this.reverbMix * 0.65;
    }
  }

  async init(): Promise<void> {
    // Always create/resume synchronously first inside the gesture call stack
    this.unlockSync();
    if (!this.ctx) return;

    if (this.backend !== 'none') {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => {});
      }
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.loadBackend(this.ctx).finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async loadBackend(ctx: AudioContext): Promise<void> {
    if (ctx.audioWorklet && this.busInput) {
      try {
        const workletUrl = new URL('worklets/karplus-strong-worklet.js?v=4', document.baseURI).href;
        await ctx.audioWorklet.addModule(workletUrl);

        const worklet = new AudioWorkletNode(ctx, 'karplus-strong-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });

        worklet.onprocessorerror = (err) => {
          console.error('Karplus-Strong worklet error, switching to buffer fallback:', err);
          this.onDiagnostic?.('worklet error', 'fallback ks');
          this.worklet = null;
          this.backend = 'buffer-fallback';
        };

        worklet.connect(this.busInput);
        this.worklet = worklet;
        this.backend = 'worklet';
        this.onDiagnostic?.(`ks worklet ${ctx.sampleRate}Hz`, ctx.state);
      } catch (err) {
        console.warn('AudioWorklet unavailable, using Karplus-Strong AudioBuffer fallback:', err);
        this.backend = 'buffer-fallback';
        this.onDiagnostic?.(`ks buffer ${ctx.sampleRate}Hz`, ctx.state);
      }
    } else {
      this.backend = 'buffer-fallback';
      this.onDiagnostic?.(`ks buffer ${ctx.sampleRate}Hz`, ctx.state);
    }

    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }

    // Flush any queued plucks triggered while loading
    if (this.pendingPlucks.length > 0) {
      const queued = this.pendingPlucks.splice(0);
      for (const p of queued) {
        this.dispatchPluck(p);
      }
    }
  }

  /**
   * Generates a stereo room impulse response purely from filtered decaying noise.
   */
  private createProceduralImpulse(ctx: AudioContext, durationSec: number, decay: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * durationSec);
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay) * (1 - Math.exp(-i / (ctx.sampleRate * 0.008)));
        const noise = Math.random() * 2 - 1;
        const alpha = 0.25 + (1 - t) * 0.45;
        lp = lp + alpha * (noise - lp);
        data[i] = lp * env;
      }
    }
    return buffer;
  }

  /**
   * Pure Karplus-Strong (1983) synthesis into an AudioBuffer (zero samples)
   * used as an automatic fallback when AudioWorklet isn't running.
   */
  private synthesizeBuffer(ctx: AudioContext, params: AudioPluckParams): AudioBuffer {
    const sr = ctx.sampleRate;
    const safeFreq = Math.max(25, Math.min(sr * 0.22, params.freq));
    const safeVel = Math.max(0.05, Math.min(1.0, params.velocity));
    const safeBright = Math.max(0.15, Math.min(0.95, params.brightness));
    const foldedPos = Math.min(
      Math.max(0.06, Math.min(0.94, params.pluckPos)),
      1 - Math.max(0.06, Math.min(0.94, params.pluckPos))
    );

    const lpA = Math.max(0.28, Math.min(0.55, 0.5 - (safeBright - 0.5) * 0.34));
    const period = sr / safeFreq;
    const intDelay = Math.max(2, Math.floor(period - lpA - 0.15));
    const fracDelay = period - lpA - intDelay;
    const apCoeff = (1 - fracDelay) / (1 + fracDelay);

    const sustainMult = Math.max(0.4, Math.min(2.0, params.sustain ?? 1.0));
    const t60 = Math.max(1.2, Math.min(6.2, (4.2 - Math.log2(safeFreq / 55) * 0.42) * sustainMult));
    const durationSec = Math.min(4.8, t60 * 0.85);
    const totalSamples = Math.floor(sr * durationSec);
    const decay = Math.max(0.978, Math.min(0.9995, Math.pow(0.001, 1 / (t60 * safeFreq))));

    const buffer = ctx.createBuffer(1, totalSamples, sr);
    const out = buffer.getChannelData(0);

    // Pre-generate filtered noise excitation burst with pick-position comb filter
    const raw = new Float32Array(intDelay);
    const excLp = 0.22 + safeBright * 0.72;
    let prev = 0;
    let sum = 0;
    for (let i = 0; i < intDelay; i++) {
      const white = Math.random() * 2 - 1;
      prev += excLp * (white - prev);
      raw[i] = prev;
      sum += prev;
    }
    const mean = sum / intDelay;
    const pickOffset = Math.max(1, Math.min(intDelay - 1, Math.round(foldedPos * intDelay)));

    const bufSize = 4096;
    const mask = bufSize - 1;
    const ring = new Float32Array(bufSize);
    for (let i = 0; i < intDelay; i++) {
      const x = raw[i] - mean;
      const delayed = raw[(i - pickOffset + intDelay) % intDelay] - mean;
      ring[i] = (x * 0.65 - delayed * 0.55) * (0.65 + safeVel * 0.5);
    }

    let writeIdx = intDelay;
    let lpPrev = 0;
    let apInPrev = 0;
    let apOutPrev = 0;
    let dcX = 0;
    let dcY = 0;
    const gain = 0.42 + safeVel * 0.52;

    for (let i = 0; i < totalSamples; i++) {
      const x = ring[(writeIdx - intDelay + bufSize) & mask];
      const lp = (1 - lpA) * x + lpA * lpPrev;
      lpPrev = x;
      const ap = apCoeff * lp + apInPrev - apCoeff * apOutPrev;
      apInPrev = lp;
      apOutPrev = ap;
      ring[writeIdx] = ap * decay;
      writeIdx = (writeIdx + 1) & mask;

      const dc = x - dcX + 0.995 * dcY;
      dcX = x;
      dcY = dc;
      out[i] = Math.tanh(dc * gain);
    }

    return buffer;
  }

  private dispatchPluck(params: AudioPluckParams): void {
    const ctx = this.ctx;
    if (!ctx || !this.busInput) return;

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    if (this.backend === 'worklet' && this.worklet) {
      this.worklet.port.postMessage({ type: 'pluck', ...params });
      return;
    }

    // Buffer fallback path
    const buffer = this.synthesizeBuffer(ctx, params);
    const src = ctx.createBufferSource();
    src.buffer = buffer;

    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-0.85, Math.min(0.85, params.pan || 0));
      src.connect(panner);
      panner.connect(this.busInput);
    } else {
      src.connect(this.busInput);
    }

    if (typeof params.stringId === 'number') {
      const list = this.activeSources.get(params.stringId) ?? [];
      list.push(src);
      this.activeSources.set(params.stringId, list);
      src.onended = () => {
        const arr = this.activeSources.get(params.stringId!);
        if (arr) {
          const idx = arr.indexOf(src);
          if (idx >= 0) arr.splice(idx, 1);
          if (arr.length === 0) this.activeSources.delete(params.stringId!);
        }
      };
    }

    src.start();
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
  }

  setReverbMix(mix: number): void {
    this.reverbMix = Math.max(0, Math.min(0.85, mix));
    if (this.dryGain && this.wetGain && this.ctx) {
      this.dryGain.gain.setTargetAtTime(1 - this.reverbMix * 0.35, this.ctx.currentTime, 0.02);
      this.wetGain.gain.setTargetAtTime(this.reverbMix * 0.65, this.ctx.currentTime, 0.02);
    }
  }

  pluck(params: AudioPluckParams): void {
    if (this.backend === 'none' || !this.ctx) {
      this.pendingPlucks.push(params);
      if (this.pendingPlucks.length > 16) this.pendingPlucks.shift();
      this.unlockSync();
      void this.init();
      return;
    }
    this.dispatchPluck(params);
  }

  dampString(stringId: number): void {
    this.worklet?.port.postMessage({ type: 'damp-string', stringId });
    const list = this.activeSources.get(stringId);
    if (list) {
      for (const s of list) {
        try {
          s.stop();
        } catch {
          // Ignore already stopped
        }
      }
      this.activeSources.delete(stringId);
    }
  }

  dampAll(): void {
    this.worklet?.port.postMessage({ type: 'damp-all' });
    for (const list of this.activeSources.values()) {
      for (const s of list) {
        try {
          s.stop();
        } catch {
          // Ignore
        }
      }
    }
    this.activeSources.clear();
  }

  getOutputPeak(): number {
    if (!this.analyser || !this.ctx || this.ctx.state !== 'running') return 0;
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) {
      const a = Math.abs(this.meterBuf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }
}
