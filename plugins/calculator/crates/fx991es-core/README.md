# fx991es-core — scientific calculator emulator core

Rust nX-U8/100 emulator core for the official `osler.calculator` plugin,
compiled to WebAssembly with a dependency-free raw C ABI (`src/lib.rs`).
The shipped artifact is `../../assets/fx991es-core-01f6b4adda1c.wasm`
(served at `/assets/calculator/fx991es-core-01f6b4adda1c.wasm`);
this directory is its corresponding source.

Rebuild it with:

```bash
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/fx991es_core.wasm \
  ../../assets/fx991es-core-01f6b4adda1c.wasm
cargo test   # native unit tests; no ROM fixture is committed
```

The shipped filename carries the first 12 hex chars of the artifact's
SHA-256 (same for the clean-room core): `/assets/*` is cached a day
fresh plus a week stale-while-revalidate, and the service worker
serves it stale-while-revalidate too, so a same-URL rebuild would
never reach devices holding the old core. After a rebuild, rename
the artifact to its new hash and update `CALCULATOR_ROM_WASM_URL`
(and this file) to match — `npm run test:calculator` recomputes the
hash and fails until they agree.

## Provenance and licences

- `src/{cpu,table,machine,model,keys,bcd}.rs` and `src/*.inc` are adapted
  from **devilAPI/casio-emu-rs** (commit f6b260d, "Release 1.0.0"),
  licensed **GPL-3.0-or-later** (full text in `LICENSE`). Upstream in
  turn ports **Fraserbc/u8_emu** (GPL-3.0) for CPU semantics/decode table
  and cross-checks **user202729/CasioEmu** / CasioEmuX model data.
  Changes here: the fx-991ES PLUS C 2nd edition model (`CY-847A`), raw
  VRAM/RAM accessors, and the C ABI in `src/lib.rs`. Osler is AGPL-3.0;
  GPL-3.0 code combined into an AGPL-3.0 work is governed by AGPL-3.0 —
  keep this notice either way.
- **Firmware is not included** and is not covered by any licence here.
  The emulator only runs a ROM image the student supplies; it is stored
  in the student's browser only and never reaches the Osler server.
- The calculator body artwork (`../../assets/body-v4.svg`) is
  vector artwork redrawn from the owner's original body artwork; the underlying
  industrial design is CASIO's. CASIO and fx-991ES are trademarks of
  CASIO COMPUTER CO., LTD. Osler is not affiliated with or endorsed by
  CASIO.
