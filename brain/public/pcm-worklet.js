/*
 * Kairos browser body: the microphone as 16 kHz, 16-bit mono PCM.
 *
 * Runs on the audio thread. Low-passes and resamples whatever rate the
 * browser captures at (often 44.1 or 48 kHz) to the target rate, and posts one
 * frame at a time (100 ms by default) to the page as {pcm: ArrayBuffer, level},
 * where level is the frame's RMS (0..1). The page sends the frames to the brain.
 */

function lowpass(cutoff, taps) {
  // Hamming-windowed sinc; cutoff in cycles per input sample.
  const h = new Float32Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
    h[i] = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1)));
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

class KairosPcm extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.outRate = opts.targetRate || 16000;
    this.step = sampleRate / this.outRate; // input samples per output sample
    this.frame = new Int16Array(Math.round((this.outRate * (opts.frameMs || 100)) / 1000));
    this.filled = 0;
    this.sumSquares = 0;
    this.taps = this.step > 1 ? lowpass(0.45 / this.step, 31) : null;
    this.hist = this.taps ? new Float32Array(this.taps.length) : null;
    this.histPos = 0;
    this.prev = 0; // the last (filtered) input sample
    this.t = 1; // where the next output sample falls, in input samples after `prev`
  }

  filter(x) {
    const h = this.taps;
    const n = h.length;
    this.hist[this.histPos] = x;
    let y = 0;
    let j = this.histPos;
    for (let k = 0; k < n; k++) {
      y += h[k] * this.hist[j];
      j = j === 0 ? n - 1 : j - 1;
    }
    this.histPos = (this.histPos + 1) % n;
    return y;
  }

  emit(v) {
    const s = v < -1 ? -1 : v > 1 ? 1 : v;
    this.frame[this.filled++] = s < 0 ? s * 32768 : s * 32767;
    this.sumSquares += s * s;
    if (this.filled === this.frame.length) {
      const level = Math.sqrt(this.sumSquares / this.filled);
      const pcm = this.frame.buffer.slice(0);
      this.port.postMessage({ pcm, level }, [pcm]);
      this.filled = 0;
      this.sumSquares = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channels = input.length;
    const length = input[0].length;
    for (let i = 0; i < length; i++) {
      let x = input[0][i];
      if (channels > 1) {
        for (let c = 1; c < channels; c++) x += input[c][i];
        x /= channels;
      }
      if (this.taps) x = this.filter(x);
      // Output samples between `prev` (position 0) and `x` (position 1).
      while (this.t <= 1) {
        this.emit(this.prev + (x - this.prev) * this.t);
        this.t += this.step;
      }
      this.t -= 1;
      this.prev = x;
    }
    return true;
  }
}

registerProcessor('kairos-pcm', KairosPcm);
