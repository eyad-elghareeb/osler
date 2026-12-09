/**
 * Microphone capture worklet for OSCE voice mode.
 *
 * This is a real same-origin file on purpose. The page CSP is
 * `script-src 'self'`, so `audioWorklet.addModule()` on a blob: URL is blocked
 * by the browser: the promise rejects with a CORS/access-check error, the mic
 * never starts, and voice mode fails without saying why. Loading
 * /pcm-worklet.js from 'self' needs no CSP change and no unsafe-* relaxation.
 *
 * The worklet owns the whole capture path so the main thread only forwards
 * strings:
 *   - resamples the device rate (iOS Safari can hand back 48 kHz even when
 *     16 kHz is requested) down to 16 kHz mono with linear interpolation,
 *     carrying the fractional read position across render quanta so no sample
 *     is dropped or duplicated at a block boundary;
 *   - accumulates 2048-sample frames (~128 ms at 16 kHz) and posts each one as
 *     base64 PCM16, which is the shape Live wants in
 *     `realtimeInput.audio.data`;
 *   - substitutes silence when the input is missing (muted mic, headset swap,
 *     iOS backgrounding), so the VAD keeps seeing a continuous stream instead
 *     of a gap that looks like the student stopped talking;
 *   - on "flush", sends the partial tail frame rather than dropping it when a
 *     session ends mid-frame.
 *
 * No btoa(): AudioWorkletGlobalScope does not guarantee it.
 */

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** PCM16 → base64 without btoa or a dependency. */
function toBase64(samples) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out +=
      B64[b0 >> 2] +
      B64[((b0 & 3) << 4) | (b1 >> 4)] +
      (i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : "=") +
      (i + 2 < bytes.length ? B64[b2 & 63] : "=");
  }
  return out;
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.frameSamples = opts.frameSamples || 2048;
    // `sampleRate` is the context's real rate, a global in this scope.
    this.ratio = sampleRate / this.targetRate;
    this.pos = 0;
    this.prev = 0;
    this.fill = 0;
    this.frame = new Int16Array(this.frameSamples);
    // One render quantum of silence, reused: a missing input still advances
    // the stream at the normal cadence instead of stalling it.
    this.silence = new Float32Array(128);
    this.port.onmessage = (event) => {
      if (event && event.data === "flush") this.flush();
    };
  }

  /** Append one float sample, flushing whenever a frame is full. */
  push(sample) {
    const v = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    this.frame[this.fill++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    if (this.fill === this.frameSamples) this.flush();
  }

  /** Post whatever is buffered, with the frame's level for the voice orb. */
  flush() {
    if (this.fill === 0) return;
    let sum = 0;
    for (let i = 0; i < this.fill; i++) {
      const s = this.frame[i] / 32768;
      sum += s * s;
    }
    // Same 4.5 perceptual boost the main thread used for the orb, so the
    // listening animation keeps the feel it had before the worklet moved.
    const level = Math.max(0, Math.min(1, Math.sqrt(sum / this.fill) * 4.5));
    this.port.postMessage({ data: toBase64(this.frame.subarray(0, this.fill)), level });
    this.fill = 0;
  }

  process(inputs) {
    const channel = (inputs[0] && inputs[0][0]) || this.silence;
    const n = channel.length;
    let pos = this.pos;
    while (pos < n) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const a = i < 0 ? this.prev : channel[i];
      const b = i + 1 < n ? channel[i + 1] : a;
      this.push(a + (b - a) * frac);
      pos += this.ratio;
    }
    // Carry the overshoot as a negative offset into the next block.
    this.pos = pos - n;
    this.prev = n ? channel[n - 1] : 0;
    return true;
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);
