#!/usr/bin/env node
/**
 * Rebuild the committed Arabic folding kernel:
 *   src/search-fold/kernel.rs -> src/search-fold/search-fold.wasm
 *
 * The .wasm is committed on purpose. Deploys, CI and instance updates must
 * not need a Rust toolchain to ship the Worker — the kernel changes only
 * when a fold in search-normalise.ts changes, and then this script, the
 * rebuilt .wasm and the parity suite land in the same commit. What this
 * script guarantees is that the committed bytes are reproducible from the
 * committed source with one rustc invocation (no cargo project, no crates:
 * the kernel is dependency-free by design).
 *
 * Needs: rustc with the wasm32-unknown-unknown target
 * (`rustup target add wasm32-unknown-unknown`).
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..", "src", "search-fold", "kernel.rs");
const output = join(here, "..", "src", "search-fold", "search-fold.wasm");

const result = spawnSync(
  "rustc",
  [
    "--edition", "2021",
    "--crate-type", "cdylib",
    "--target", "wasm32-unknown-unknown",
    "-O",
    "-C", "opt-level=3",
    "-C", "lto=fat",
    "-C", "panic=abort",
    "-C", "strip=symbols",
    "-o", output,
    source,
  ],
  { stdio: "inherit" },
);
if (result.error?.code === "ENOENT") {
  console.error("build-search-fold: rustc not found. Install Rust, then `rustup target add wasm32-unknown-unknown`.");
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`build-search-fold: ${output} (${statSync(output).size} bytes)`);
