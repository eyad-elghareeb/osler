/**
 * tinyASR dictation engine (official `osler.voice-dictation`).
 *
 * Lazy by construction: this module is only imported (dynamic chunk)
 * after the student installed the plugin AND tapped the microphone.
 * The WASM core is same-origin (`/assets/voice-dictation/`, Apache-2.0
 * tinyasr — see LICENSE-tinyasr.txt); the speech model + Silero VAD
 * download once from the tinyASR project site (the plugin's one
 * declared network domain) and are cached in Cache Storage, so later
 * dictation is instant and offline. Recognition runs in a Web Worker;
 * audio never leaves the device.
 */

export const VOICE_DICTATION_PLUGIN_ID = "osler.voice-dictation";

const MODEL_BASE = "https://dkaraush.github.io/tinyasr/models/";
const CACHE_NAME = "osler-voice-dictation-v1";

export interface DictationModel {
  file: string;
  lang: string;
  mb: number;
}

export function dictationModelFor(language: string): DictationModel {
  if (language === "en") return { file: "en-ru-uk.tzf", lang: "en", mb: 33 };
  if (language === "ar") return { file: "ar.tzf", lang: "ar", mb: 31 };
  return { file: "ar.tzf", lang: "ar-EG", mb: 31 };
}

export type DictationStatus =
  | { kind: "downloading"; pct: number; mb: number }
  | { kind: "loading" }
  | { kind: "listening" };

export interface DictationSession {
  stop: () => void;
}

async function gunzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buf;
  return new Response(
    new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
}

/** Fetch a model file once, then serve it from Cache Storage forever. */
async function fetchCached(
  url: string,
  onProgress?: (pct: number) => void,
): Promise<ArrayBuffer> {
  const cache = "caches" in window ? await caches.open(CACHE_NAME).catch(() => null) : null;
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) return gunzip(await hit.arrayBuffer());
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok || !response.body) throw new Error(`${url}: ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total && onProgress) onProgress(Math.min(100, Math.round((got / total) * 100)));
  }
  const blob = new Blob(parts as BlobPart[]);
  if (cache) {
    await cache.put(url, new Response(blob)).catch(() => undefined);
  }
  return gunzip(await blob.arrayBuffer());
}

async function fetchWasm(): Promise<ArrayBuffer> {
  // Relaxed-SIMD build where the browser validates it, else plain SIMD128.
  for (const name of ["tinyasr-relaxed.wasm", "tinyasr.wasm"]) {
    try {
      const response = await fetch(`/assets/voice-dictation/${name}`);
      if (!response.ok) continue;
      const buf = await response.arrayBuffer();
      if (WebAssembly.validate(buf)) return buf;
    } catch { /* try the next build */ }
  }
  throw new Error("tinyasr wasm unavailable");
}

/** Recognition worker (single-threaded tinyasr WASM). Adapted from the
 *  tinyasr web demo's worker (Apache-2.0): streaming session, events
 *  are {type:"commit"|"replace",words} / {type:"partial",open,tail}. */
const WORKER_SOURCE = `
let x = null, MEM = null, S = 0, M = 0;
const mem = () => new Uint8Array(MEM.buffer);
function str(p) { if (!p) return null; const m = mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); }
function put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }
function free(pair) { x.tinyasr_dealloc(pair[0], pair[1]); }
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}
onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      const ex = new WebAssembly.Instance(
        new WebAssembly.Module(m.wasm),
        { env: { now: () => performance.now() / 1000 } },
      ).exports;
      x = ex; MEM = ex.memory;
      const a = put(new Uint8Array(m.model)), v = put(new Uint8Array(m.vad));
      const err = x.tinyasr_alloc(256);
      M = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
      free(a); free(v);
      const e = str(err); x.tinyasr_dealloc(err, 256);
      if (!M) throw new Error(e || "could not load model");
      const l = put(new TextEncoder().encode(m.lang + "\\0"));
      const err2 = x.tinyasr_alloc(512); mem()[err2] = 0;
      S = x.tinyasr_session_new(M, l[0], x.tinyasr_clock(), 1, 0, err2, 512);
      const e2 = str(err2); free(l); x.tinyasr_dealloc(err2, 512);
      if (!S) throw new Error(e2 || "could not start recognition");
      postMessage({ type: "ready" });
    } else if (m.type === "audio") {
      if (S) postMessage({ type: "events", ev: JSON.parse(str(withPcm(m.x, (p) => x.tinyasr_session_push(S, p, m.x.length)))) });
    } else if (m.type === "stop") {
      if (S) {
        postMessage({ type: "events", ev: JSON.parse(str(x.tinyasr_session_finish(S))) });
        x.tinyasr_session_free(S); S = 0;
      }
      postMessage({ type: "stopped" });
    }
  } catch (err) {
    postMessage({ type: "error", text: String((err && err.message) || err) });
  }
};
`;

interface Word { text: string; join?: boolean }

function wordsToText(words: Word[]): string {
  return words
    .map((w, i) => (i && !w.join ? " " : "") + w.text)
    .join("")
    .replace(/\n+/g, " ")
    .trim();
}

/**
 * Start dictating. `onText` receives the full transcript so far
 * (committed + live partial) on every update; `onStatus` reports the
 * one-time download / loading / listening phases.
 */
export async function startDictation(options: {
  language: string;
  onText: (text: string) => void;
  onStatus: (status: DictationStatus) => void;
  onError: (error: Error) => void;
  /** Fired once after stop(), with the final transcript. */
  onDone?: (text: string) => void;
}): Promise<DictationSession> {
  const model = dictationModelFor(options.language);
  options.onStatus({ kind: "downloading", pct: 0, mb: model.mb });
  const [wasm, modelBuf, vadBuf] = await Promise.all([
    fetchWasm(),
    fetchCached(`${MODEL_BASE}${model.file}.gz`, (pct) =>
      options.onStatus({ kind: "downloading", pct, mb: model.mb })),
    fetchCached(`${MODEL_BASE}silero_vad.onnx.gz`),
  ]);
  options.onStatus({ kind: "loading" });

  const worker = new Worker(
    URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" })),
  );
  let committed: Word[] = [];
  let lastText = "";
  let stopped = false;
  let mic: { stream: MediaStream; ctx: AudioContext } | null = null;

  const cleanup = () => {
    mic?.stream.getTracks().forEach((track) => track.stop());
    void mic?.ctx.close().catch(() => undefined);
    mic = null;
    worker.terminate();
  };

  const ready = new Promise<void>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { type: string; ev?: Array<Record<string, unknown>>; text?: string };
      if (m.type === "ready") resolve();
      else if (m.type === "error") {
        const error = new Error(m.text || "dictation failed");
        reject(error);
        if (!stopped) options.onError(error);
        cleanup();
      } else if (m.type === "events" && Array.isArray(m.ev)) {
        let open: Word[] = [];
        let tail: Word[] = [];
        for (const e of m.ev) {
          if (e.type === "commit" && Array.isArray(e.words)) {
            committed = [...committed, ...(e.words as Word[])];
          } else if (e.type === "replace" && Array.isArray(e.words)) {
            committed = e.words as Word[];
          } else if (e.type === "partial") {
            open = Array.isArray(e.open) ? (e.open as Word[]) : [];
            tail = Array.isArray(e.tail) ? (e.tail as Word[]) : [];
          }
        }
        lastText = wordsToText([...committed, ...open, ...tail]);
        options.onText(lastText);
      } else if (m.type === "stopped") {
        cleanup();
        options.onDone?.(lastText);
      }
    };
    worker.onerror = () => reject(new Error("dictation worker failed"));
  });
  worker.postMessage(
    { type: "init", wasm, model: modelBuf, vad: vadBuf, lang: model.lang },
    [wasm, modelBuf, vadBuf],
  );
  await ready;

  // Microphone at the device rate, resampled to 16 kHz in the worklet.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule("/assets/voice-dictation/mic-worklet.js");
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "osler-mic");
  node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
    if (!stopped) worker.postMessage({ type: "audio", x: ev.data }, [ev.data.buffer]);
  };
  source.connect(node);
  if (ctx.state === "suspended") await ctx.resume();
  mic = { stream, ctx };
  options.onStatus({ kind: "listening" });

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      mic?.stream.getTracks().forEach((track) => track.stop());
      void mic?.ctx.close().catch(() => undefined);
      mic = null;
      worker.postMessage({ type: "stop" });
      // The worker answers "stopped" after the final events; give the
      // final pass a bounded window, then terminate regardless.
      window.setTimeout(cleanup, 4000);
    },
  };
}
