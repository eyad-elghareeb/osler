#!/usr/bin/env node
/**
 * Video playback helpers - `npm run test:video-playback`.
 *
 * These rules were pulled out of videos-studio.tsx unchanged, so this test is
 * what holds them still: the speed clamps, the stored-value parsing that must
 * never hand the player NaN, the "1x" formatting that trims float drift from
 * repeated ±0.1 steps, the resume rules (not into the intro, not into the
 * finish margin), and the mm:ss formatter.
 *
 * Runs the real module instead of grepping it.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.video-playback.cjs";
runNpx(
  ["esbuild", "src/lib/osler/videos/playback.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);
const m = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

// clampRate: bounds and two-decimal rounding
eq(m.clampRate(0.1), m.SPEED_MIN, "a rate below the floor clamps up");
eq(m.clampRate(9), m.SPEED_MAX, "a rate above the ceiling clamps down");
eq(m.clampRate(1.234), 1.23, "a rate rounds to two decimals");
eq(m.clampRate(1.1 + 0.2), 1.3, "float drift rounds to a clean step");

// parseStoredRate: never returns NaN or out-of-range
eq(m.parseStoredRate(null), m.DEFAULT_SPEED, "no stored value falls back to the default");
eq(m.parseStoredRate(undefined), m.DEFAULT_SPEED, "undefined falls back to the default");
eq(m.parseStoredRate("abc"), m.DEFAULT_SPEED, "garbage falls back to the default");
eq(m.parseStoredRate(""), m.DEFAULT_SPEED, "an empty string falls back to the default");
eq(m.parseStoredRate("2.5"), 2.5, "a stored rate is read back");
eq(m.parseStoredRate("9"), m.SPEED_MAX, "a stored rate above the ceiling clamps");
eq(m.parseStoredRate("0.1"), m.SPEED_MIN, "a stored rate below the floor clamps");

// fmtRate: no trailing zeros, no float dust
eq(m.fmtRate(1), "1x", "1 renders as 1x");
eq(m.fmtRate(1.5), "1.5x", "1.5 renders as 1.5x");
eq(m.fmtRate(1.5000000001), "1.5x", "float dust does not leak into the label");
eq(m.fmtRate(0.7000000001), "0.7x", "sub-1 rates render without trailing zeros");

// resumeFromEntry: intro, finish margin, floor
eq(m.resumeFromEntry(null), undefined, "no entry means no resume");
eq(m.resumeFromEntry({ t: 3 }), undefined, "a position inside the intro does not resume");
eq(m.resumeFromEntry({ t: m.RESUME_MIN_S }), m.RESUME_MIN_S, "the resume threshold itself resumes");
eq(m.resumeFromEntry({ t: 120.9 }), 120, "the resume position is floored to whole seconds");
eq(m.resumeFromEntry({ t: 590, d: 600 }), undefined, "a position inside the finish margin counts as done");
eq(m.resumeFromEntry({ t: 589, d: 600 }), 589, "a position just outside the finish margin resumes");
eq(m.resumeFromEntry({ t: 120, d: 0 }), 120, "a zero duration does not suppress the resume");

// fmtTime
eq(m.fmtTime(-5), "0:00", "a negative time renders as zero");
eq(m.fmtTime(Number.NaN), "0:00", "NaN renders as zero");
eq(m.fmtTime(9.9), "0:09", "seconds are padded");
eq(m.fmtTime(65), "1:05", "minutes and padded seconds");
eq(m.fmtTime(3600), "60:00", "past an hour the minutes keep counting");

// Authored source shapes: id alphabet only, stream URL parsed not prefixed.
eq(m.isYouTubeVideoId("dQw4w9WgXcQ"), true, "ordinary youtube id");
eq(m.isYouTubeVideoId("../../etc/pass"), false, "path-shaped id refused");
eq(m.isYouTubeVideoId("abc?autoplay=0"), false, "query-shaped id refused");
eq(m.isYouTubeVideoId("short"), false, "short id refused");
eq(m.safeVideoStreamUrl("https://cdn.example.com/a.mp4?sig=1"), "https://cdn.example.com/a.mp4?sig=1", "signed stream url survives verbatim");
eq(m.safeVideoStreamUrl("httpx://cdn.example.com/a.mp4"), null, "httpx prefix refused");
eq(m.safeVideoStreamUrl("http:evil"), null, "hostless http refused");
eq(m.safeVideoStreamUrl(" https://cdn.example.com/a.mp4"), null, "whitespace-smuggled url refused");
eq(m.safeVideoStreamUrl("javascript:alert(1)"), null, "javascript scheme refused");

if (failures.length) {
  console.error(`FAIL - ${failures.length} playback problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - playback: clamps, stored-value parsing, rate labels, resume rules, time format");
