/**
 * Unit test for the OSCE mic worklet (public/pcm-worklet.js).
 *
 * The worklet runs in AudioWorkletGlobalScope, which node does not have, so
 * the file is executed in a vm context with the three globals it needs
 * (`sampleRate`, `AudioWorkletProcessor`, `registerProcessor`). That exercises
 * the real file the browser loads — the CSP fix only works if this exact file
 * parses and runs as a worklet.
 *
 * Checks: resampling to 16 kHz, no sample loss across render-quantum
 * boundaries, silence for a missing input, a flushed tail frame, and PCM16
 * base64 that decodes back to the frame size.
 *
 * Run: npm run test:osce-worklet
 */
import fs from "node:fs";
import vm from "node:vm";

const fails = [];
const log = (ok, m) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${m}`);
  if (!ok) fails.push(m);
};

const SOURCE = fs.readFileSync("public/pcm-worklet.js", "utf8");

function loadWorklet(sampleRate) {
  const posts = [];
  const sandbox = {
    sampleRate,
    console,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (m) => posts.push(m), onmessage: null };
      }
    },
    registerProcessor: (name, cls) => {
      sandbox.registered = { name, cls };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  return { sandbox, posts };
}

const TARGET = 16000;
const FRAME = 2048;
const RATE = 48000;

const { sandbox, posts } = loadWorklet(RATE);
log(sandbox.registered?.name === "pcm-capture", `registers a processor named pcm-capture (${sandbox.registered?.name})`);

const Processor = sandbox.registered.cls;
const proc = new Processor({ processorOptions: { targetRate: TARGET, frameSamples: FRAME } });

// 1 kHz sine at the context rate, fed one 128-sample render quantum at a time.
const QUANTUM = 128;
const BLOCKS = 375; // 48000 samples = 1.0 s
let phase = 0;
const decoded = [];
const drain = () => {
  for (const post of posts.splice(0)) {
    const buf = Buffer.from(post.data, "base64");
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
    decoded.push({ pcm, level: post.level });
  }
};
for (let b = 0; b < BLOCKS; b++) {
  const block = new Float32Array(QUANTUM);
  for (let i = 0; i < QUANTUM; i++) {
    block[i] = Math.sin(phase);
    phase += (2 * Math.PI * 1000) / RATE;
  }
  proc.process([[block]]);
  drain();
}
proc.flush();
drain();

const total = decoded.reduce((n, f) => n + f.pcm.length, 0);
log(Math.abs(total - TARGET) <= 2, `1 s at ${RATE} Hz becomes ${TARGET} samples at 16 kHz (got ${total})`);
log(
  decoded.slice(0, -1).every((f) => f.pcm.length === FRAME),
  "every full frame is exactly the requested size",
);
log(decoded.length > 1 && decoded[decoded.length - 1].pcm.length <= FRAME, "the flushed tail frame is kept, not dropped");
log(
  decoded.every((f) => typeof f.level === "number" && f.level >= 0 && f.level <= 1),
  "every frame carries a 0..1 level for the voice orb",
);
log(
  decoded.some((f) => f.pcm.some((s) => s !== 0)),
  "the resampled stream carries signal, not silence",
);

// A missing input (muted mic, headset swap) must still advance the stream.
const silent = loadWorklet(RATE);
const proc2 = new silent.sandbox.registered.cls({ processorOptions: { targetRate: TARGET, frameSamples: FRAME } });
for (let b = 0; b < BLOCKS; b++) proc2.process([[]]);
proc2.flush();
const silentFrames = silent.posts.splice(0);
const silentTotal = silentFrames.reduce(
  (n, post) => n + Buffer.from(post.data, "base64").length / 2,
  0,
);
log(Math.abs(silentTotal - TARGET) <= 2, `a muted input still emits a continuous stream (${silentTotal} samples)`);
log(
  silentFrames.every((post) => Buffer.from(post.data, "base64").every((byte) => byte === 0)),
  "a muted input emits silence, not garbage",
);
log(
  silentFrames.every((post) => post.level === 0),
  "a muted input reports level 0 to the orb",
);

// No btoa in the worklet scope: the file must not depend on it.
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
log(!/\bbtoa\s*\(/.test(CODE), "the worklet does not rely on btoa (absent in AudioWorkletGlobalScope)");

console.log(`\n${fails.length === 0 ? "ALL CHECKS PASSED" : `${fails.length} FAILURE(S)`}`);
process.exit(fails.length === 0 ? 0 : 1);
