# Voice dictation (tinyASR) — `osler.voice-dictation`

Official plugin, **off by default**: install it from Settings → Plugins
only if you want it. It adds a microphone button to written-answer
fields; speech is recognised **on your device** with
[tinyASR](https://github.com/dkaraush/tinyasr) (Apache-2.0, see
`LICENSE-tinyasr.txt`), so audio never leaves the device and dictation
keeps working offline after the first download.

## Lazy by design (zero cost while off)

- Not installed / disabled: no code, no WASM, no model, no microphone
  button is loaded or rendered — devices that keep it off pay nothing.
- Installed but unused: still nothing heavy. The button appears in
  written fields; the engine chunk, the ~0.9 MB WASM core
  (`/assets/voice-dictation/`) and the speech model load only on the
  first microphone tap.
- First tap downloads the language model once (Arabic `ar.tzf` or
  English `en-ru-uk.tzf`, about 31 MB gzipped, plus the ~2 MB Silero
  VAD) from the tinyASR project's site (`dkaraush.github.io`, the one
  declared network domain) and caches it in the browser (Cache
  Storage). Later dictation is instant and offline.
- Recognition runs in a Web Worker, so typing/scrolling never jank.

## Languages

Arabic (Egyptian `ar-EG` default, standard `ar`) and English, chosen
in the plugin settings. The Arabic pack covers standard Arabic plus
11 dialects.

## Limits

- Needs a microphone and a browser with WebAssembly SIMD (current
  Chrome/Edge/Safari/Firefox). The mic is requested only on tap.
- Not offered inside timed exams (same gate as the photo helper).
- Model download needs network once; on a slow connection the first
  tap shows download progress.
