/**
 * Launch an npm-provided CLI (esbuild, wrangler) portably.
 *
 * On Windows npm installs its shims as `npx.cmd`, a batch file: a bare
 * `execFileSync("npx", ...)` fails there with ENOENT because a .cmd cannot be
 * executed without a shell. Every test script here bundles its module through
 * `npx esbuild` first, so the bare name broke the whole suite on Windows while
 * CI (Linux) stayed green. This module is the one place that decides how the
 * shim is launched; `npm run test:script-paths` fails any script that spawns
 * the bare name instead.
 */
import { execFileSync } from "node:child_process";

/** The npx shim's filename on this platform. */
export const NPX = process.platform === "win32" ? "npx.cmd" : "npx";

/** A .cmd shim needs a shell; on POSIX the shell would only add quoting. */
export const NPX_SHELL = process.platform === "win32";

/** Run `npx <args>` with stdio inherited, exactly like the bare spawn did. */
export function runNpx(args, options = {}) {
  return execFileSync(NPX, args, { stdio: "inherit", shell: NPX_SHELL, ...options });
}
