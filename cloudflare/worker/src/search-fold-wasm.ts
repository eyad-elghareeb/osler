/**
 * The Rust/WASM Arabic folding kernel, wired for batch indexing only.
 *
 * `search-normalise.ts` stays the behaviour: it folds every query, every
 * snippet and — unless the instance opts in — every indexed document. This
 * module is the same fold/index semantics compiled from
 * `search-fold/kernel.rs` (dependency-free Rust, 19,681 B raw / ~7.8 KB
 * gzip), and it exists for one measured reason: preparing a pack for the
 * index folds thousands of documents in one invocation, and that CPU is
 * ~4x cheaper through the kernel, boundary copying included (numbers in
 * docs/rust-wasm-candidates.md section 4.2). Per-query folding is already
 * microseconds against a D1 FTS query, so the query path never comes here.
 *
 * Three rules keep the kernel honest:
 *
 * 1. **Opt-in per instance.** Nothing calls this unless the Worker var
 *    `SEARCH_INDEX_WASM` is exactly `"true"` (see search-index.ts
 *    prepareDoc). Absent or anything else is the TypeScript path, which is
 *    also what instances whose wrangler.toml predates the var get — the
 *    rollback is deleting one var, no redeploy of code.
 * 2. **Every failure is a fallback, never an error.** A kernel that will
 *    not instantiate, traps, or is handed text it cannot carry faithfully
 *    (lone surrogates cannot cross UTF-8) returns null and the caller runs
 *    the TypeScript function for that document. Indexing must not break
 *    because an optimisation did.
 * 3. **Parity is pinned, not hoped for.** The suite in
 *    `__tests__/search-fold-wasm.test.ts` runs 20,000 deterministic fuzz
 *    strings plus hand cases through both implementations in both modes
 *    and requires byte-identical output. A fold change in
 *    search-normalise.ts that is not mirrored in kernel.rs (with a rebuilt
 *    .wasm, `npm run build:search-fold`) fails that suite.
 *
 * The boundary, deliberately: JavaScript keeps `normalize("NFKC")` (Rust
 * std has no Unicode normalisation) and the surrogate guard; the kernel
 * receives UTF-8 bytes of the NFKC string and returns UTF-8 bytes of the
 * folded/indexed string. Instantiation is lazy — the first batch document
 * pays it, an instance with the flag off never does; the module bytes are
 * the only cost of shipping it dark.
 */

// Wrangler compiles a `.wasm` import to a WebAssembly.Module
// (CompiledWasm rule); the declaration lives in wasm.d.ts.
import searchFoldModule from "./search-fold/search-fold.wasm";

interface SearchFoldExports {
  memory: WebAssembly.Memory;
  reserve_in: (cap: number) => number;
  process: (len: number, mode: number) => number;
  out_ptr: () => number;
}

let kernel: SearchFoldExports | null = null;
let kernelFailed = false;

function loadKernel(): SearchFoldExports | null {
  if (kernel || kernelFailed) return kernel;
  try {
    // Synchronous instantiation of an already-compiled module: no fetch, no
    // compile step, and the kernel has no imports to satisfy.
    const instance = new WebAssembly.Instance(searchFoldModule, {});
    kernel = instance.exports as unknown as SearchFoldExports;
  } catch {
    // A runtime that refuses the module must not take indexing with it.
    kernelFailed = true;
  }
  return kernel;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Lone surrogates have no UTF-8 encoding; TextEncoder would silently
 *  replace them with U+FFFD and the kernel would fold a different string
 *  than the TypeScript path does. Those inputs stay in TypeScript. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function runKernel(input: string, mode: 0 | 1): string | null {
  if (!input) return "";
  const source = input.normalize("NFKC");
  if (LONE_SURROGATE.test(source)) return null;
  const ex = loadKernel();
  if (!ex) return null;
  try {
    // UTF-8 needs at most 3 bytes per UTF-16 code unit (a surrogate pair is
    // 2 units for 4 bytes), so this capacity always holds the encoding.
    const cap = source.length * 3;
    const ptr = ex.reserve_in(cap);
    const view = new Uint8Array(ex.memory.buffer, ptr, cap);
    const { written } = encoder.encodeInto(source, view);
    const outLen = ex.process(written, mode);
    // memory.buffer is re-read after process(): growing the output buffer
    // can detach the ArrayBuffer the input view was made from.
    return decoder.decode(new Uint8Array(ex.memory.buffer, ex.out_ptr(), outLen));
  } catch {
    // A trap poisons the instance's buffers; never call it again. The
    // caller falls back to TypeScript for this and every later document.
    kernel = null;
    kernelFailed = true;
    return null;
  }
}

/** `foldText` through the kernel, or null when the caller must run the
 *  TypeScript original (flag handling lives with the caller). */
export function wasmFoldText(input: string): string | null {
  return runKernel(input, 0);
}

/** `indexText` through the kernel, or null for the TypeScript original. */
export function wasmIndexText(input: string): string | null {
  return runKernel(input, 1);
}
