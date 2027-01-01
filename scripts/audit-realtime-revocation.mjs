#!/usr/bin/env node
/**
 * A revoked session must not keep its live socket.
 *
 * The upgrade route checks the session row once, at connect time. Every path
 * that revokes a session therefore has to tell the realtime hub to close that
 * device's sockets, or the device stays connected — signed out and still
 * receiving the account's pokes until the client closes it.
 *
 * This audit fails when a revocation statement in cloudflare/worker/src/index.ts
 * has no closeRealtimeSockets() call after it:
 *
 *   - `UPDATE sessions SET revoked_at` (logout, admin revoke, password reset,
 *     sign out other devices, delete one session) within 40 lines;
 *   - `completePersistedAccountDeletion(` (account deletion, where the sessions
 *     rows are DELETEd inside a batch that has no request context) within 10
 *     lines.
 *
 * Blind spots, stated so a green is not read as more than it is: this is line
 * proximity, not dataflow. It does not check that the ids passed are the right
 * ones, and it cannot see a revocation written some other way — a new
 * `DELETE FROM sessions` outside the deletion flow, or a sweep that expires
 * sessions without revoking them, would pass this audit and still leave a
 * socket open. It is a reminder for the paths that exist, not a proof about
 * the paths that do not.
 */
import { readFileSync } from "node:fs";

const FILES = ["cloudflare/worker/src/index.ts", "cloudflare/worker/src/admin.ts"];
const RULES = [
  // `revoked_at = ?` revokes; `revoked_at = NULL` is the compensation that
  // un-revokes a spent session when issuance fails, and must not match.
  { pattern: /UPDATE sessions SET revoked_at = \?(?!\s*NULL)/, window: 40, why: "session revocation" },
  // Call sites only: the function definition takes (env: Env, intent: …).
  { pattern: /completePersistedAccountDeletion\(env,/, window: 10, why: "account deletion" },
];

/** A statement marked `socket-kept: <reason>` deliberately leaves the socket
 *  alone, and is printed on every run so the exemptions stay visible. */
const KEPT = /socket-kept:/;

const failures = [];
const kept = [];
let checked = 0;

for (const FILE of FILES) {
const lines = readFileSync(FILE, "utf8").split("\n");
for (let i = 0; i < lines.length; i += 1) {
  for (const rule of RULES) {
    if (!rule.pattern.test(lines[i])) continue;
    checked += 1;
    const near = lines.slice(Math.max(0, i - 2), i + 3).join("\n");
    if (KEPT.test(near)) {
      kept.push({ file: FILE, line: i + 1, why: (near.match(/socket-kept:[^*\n]*/) ?? ["socket-kept"])[0].trim() });
      continue;
    }
    const window = lines.slice(i, i + rule.window + 1).join("\n");
    // Rotation answers with a reassign instead of a close: the socket moves
    // to the replacement session, where the next revocation can name it.
    if (!window.includes("closeRealtimeSockets") && !window.includes("reassignRealtimeSockets")) {
      failures.push({ file: FILE, line: i + 1, why: rule.why, text: lines[i].trim().slice(0, 120) });
    }
  }
}

}
if (checked === 0) {
  console.error(`audit-realtime-revocation: found no revocation statements in ${FILES.join(", ")} — the patterns are stale, which is not the same as clean.`);
  process.exit(1);
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`MISSING  ${failure.file}:${failure.line} (${failure.why})`);
    console.error(`         ${failure.text}`);
  }
  console.error(
    `\naudit-realtime-revocation: ${failures.length} of ${checked} revocation site(s) never close the device's live socket. Call closeRealtimeSockets(env, ctx, userId, …) after the revoke (or reassignRealtimeSocketsNow when a replacement session is issued).`,
  );
  process.exit(1);
}

for (const entry of kept) console.log(`kept     ${entry.file}:${entry.line} (${entry.why})`);
console.log(
  `audit-realtime-revocation: ok (${checked - kept.length} revocation site(s) close their sockets, ${kept.length} marked socket-kept)`,
);
