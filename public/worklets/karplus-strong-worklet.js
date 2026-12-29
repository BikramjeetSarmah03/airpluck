/**
 * Polyphonic Karplus-Strong (1983) AudioWorkletProcessor.
 * Zero samples — pure physical-modeling plucked strings with:
 * - 1st-order Thiran all-pass fractional delay (in-tune up to G7)
 * - Brightness-weighted two-point loop damping
 * - Pick-position comb filtering on noise excitation
 * - Frequency-compensated T60 decay
 * - Per-voice stereo panning + DC blocker + soft clip
 */

const MAX_VOICES = 16;
const BUFFER_SIZE = 4096; // Supports down to ~11.7 Hz at 48 kHz

class KarplusVoice {
  constructor() {
    this.buf = new Float32Array(BUFFER_SIZE);
    this.active = false;
    this.writeIdx = 0;
    this.intDelay = 100;
    this.lpPrev = 0;
    this.lpBlend = 0.5;
    this.apCoeff = 0;
    this.apInPrev = 0;
    this.apOutPrev = 0;
    this.decay = 0.996;
    this.gain = 0.5;
    this.panL = 0.707;
    this.panR = 0.707;
    this.dcXPrev = 0;
    this.dcYPrev = 0;
    this.age = 0;
    this.envPeak = 0;
    this.stringId = -1;
  }

  trigger(sampleRate, { freq, velocity, pluckPos, brightness, sustain, pan, stringId }) {
    const safeFreq = Math.max(25, Math.min(sampleRate * 0.22, freq));
    const safeVel = Math.max(0.05, Math.min(1.0, velocity));
    const safeBright = Math.max(0.15, Math.min(0.95, brightness));
    const safePos = Math.max(0.06, Math.min(0.94, pluckPos));
    const foldedPos = Math.min(safePos, 1 - safePos);

    // Classic two-point KS loop average: y = (1 - a)*x[n] + a*x[n-1]
    // a = 0.5 gives max high-frequency damping; smaller a (brighter) shifts group delay = a
    const lpA = 0.5 - (safeBright - 0.5) * 0.34; // ~0.35 (bright) to ~0.62 (warm)
    const lpClamped = Math.max(0.28, Math.min(0.55, lpA));
    this.lpBlend = lpClamped;

    const period = sampleRate / safeFreq;
    // Choose integer delay so Thiran fractional delay d ∈ [0.15, 1.15)
    let intDelay = Math.floor(period - lpClamped - 0.15);
    intDelay = Math.max(2, Math.min(BUFFER_SIZE - 4, intDelay));
    const fracDelay = period - lpClamped - intDelay;

    this.intDelay = intDelay;
    // 1st-order Thiran all-pass coefficient for flat group delay
    this.apCoeff = (1 - fracDelay) / (1 + fracDelay);
    this.apInPrev = 0;
    this.apOutPrev = 0;
    this.lpPrev = 0;
    this.dcXPrev = 0;
    this.dcYPrev = 0;
    this.writeIdx = intDelay;
    this.age = 0;
    this.stringId = typeof stringId === 'number' ? stringId : -1;

    // Musical frequency-compensated T60 decay (accounts for extra KS LPF loss on highs)
    const sustainMult = Math.max(0.4, Math.min(2.0, typeof sustain === 'number' ? sustain : 1.0));
    const t60 = Math.max(1.2, Math.min(7.5, (4.8 - Math.log2(safeFreq / 55) * 0.42) * sustainMult));
    const cycles = t60 * safeFreq;
    this.decay = Math.max(0.978, Math.min(0.9995, Math.pow(0.001, 1 / cycles)));

    // Equal-power stereo pan
    const p = Math.max(-0.85, Math.min(0.85, pan || 0));
    const angle = (p + 1) * 0.25 * Math.PI;
    this.panL = Math.cos(angle);
    this.panR = Math.sin(angle);
    this.gain = 0.36 + safeVel * 0.58;

    // Pre-generate filtered noise excitation burst with pick-position comb filter
    const raw = new Float32Array(intDelay);
    const excLp = 0.22 + safeBright * 0.72; // Low velocity => warmer excitation
    let prev = 0;
    let sum = 0;
    for (let i = 0; i < intDelay; i++) {
      const white = Math.random() * 2 - 1;
      prev = prev + excLp * (white - prev);
      raw[i] = prev;
      sum += prev;
    }
    // Remove DC mean from burst
    const mean = sum / intDelay;
    const pickOffset = Math.max(1, Math.min(intDelay - 1, Math.round(foldedPos * intDelay)));
    for (let i = 0; i < intDelay; i++) {
      const x = raw[i] - mean;
      const delayed = raw[(i - pickOffset + intDelay) % intDelay] - mean;
      // Blend comb-filtered pluck with raw burst so high notes keep body
      const sample = x * 0.65 - delayed * 0.55;
      this.buf[i] = sample * (0.65 + safeVel * 0.5);
    }
    // Clear remainder of ring buffer after the initial excitation burst
    for (let i = intDelay; i < BUFFER_SIZE; i++) {
      this.buf[i] = 0;
    }

    // Start writing right after the excitation so readIdx starts at 0
    this.writeIdx = intDelay;
    this.envPeak = this.gain;
    this.active = true;
  }

  damp() {
    this.decay = Math.min(this.decay, 0.92);
  }

  processSample() {
    if (!this.active) return 0;

    // Read integer-delayed sample
    const readIdx = (this.writeIdx - this.intDelay + BUFFER_SIZE) & (BUFFER_SIZE - 1);
    const x = this.buf[readIdx];

    // Two-point KS low-pass filter
    const lp = (1 - this.lpBlend) * x + this.lpBlend * this.lpPrev;
    this.lpPrev = x;

    // 1st-order Thiran all-pass fractional delay filter
    let ap = this.apCoeff * lp + this.apInPrev - this.apCoeff * this.apOutPrev;
    this.apInPrev = lp;
    this.apOutPrev = ap;

    // Guard against numerical drift / NaN
    if (!Number.isFinite(ap)) {
      this.active = false;
      return 0;
    }

    const fb = ap * this.decay;
    this.buf[this.writeIdx] = fb;
    this.writeIdx = (this.writeIdx + 1) & (BUFFER_SIZE - 1);

    // 1-pole DC blocker (R = 0.995)
    const out = x - this.dcXPrev + 0.995 * this.dcYPrev;
    this.dcXPrev = x;
    this.dcYPrev = out;

    const absOut = Math.abs(out);
    this.envPeak = Math.max(absOut, this.envPeak * 0.9994);
    this.age++;

    // Release voice once silent
    if (this.age > 4096 && this.envPeak < 0.00025) {
      this.active = false;
    }

    return out * this.gain;
  }
}

class KarplusStrongProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.voices = Array.from({ length: MAX_VOICES }, () => new KarplusVoice());
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pluck') {
        this.spawnVoice(msg);
      } else if (msg.type === 'damp-string') {
        for (const v of this.voices) {
          if (v.active && v.stringId === msg.stringId) v.damp();
        }
      } else if (msg.type === 'damp-all') {
        for (const v of this.voices) {
          if (v.active) v.damp();
        }
      }
    };
  }

  spawnVoice(params) {
    // 1. Prefer an inactive voice
    let chosen = this.voices.find((v) => !v.active);
    // 2. Otherwise steal oldest quietest voice
    if (!chosen) {
      chosen = this.voices[0];
      let bestScore = Infinity;
      for (const v of this.voices) {
        const score = v.envPeak / (1 + v.age * 0.0002);
        if (score < bestScore) {
          bestScore = score;
          chosen = v;
        }
      }
    }
    chosen.trigger(sampleRate, params);
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || outL;
    const len = outL.length;

    for (let i = 0; i < len; i++) {
      let sumL = 0;
      let sumR = 0;
      for (let v = 0; v < MAX_VOICES; v++) {
        const voice = this.voices[v];
        if (!voice.active) continue;
        const s = voice.processSample();
        sumL += s * voice.panL;
        sumR += s * voice.panR;
      }
      // Gentle tanh soft-clipping prevents harsh digital clipping on big strums
      outL[i] = Math.tanh(sumL);
      if (outR !== outL) {
        outR[i] = Math.tanh(sumR);
      }
    }

    return true;
  }
}

registerProcessor('karplus-strong-processor', KarplusStrongProcessor);
