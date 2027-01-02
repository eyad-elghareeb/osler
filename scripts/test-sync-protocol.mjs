#!/usr/bin/env node
/**
 * Sync wire format: `npm run test:sync-protocol`.
 *
 * `src/lib/osler/sync/sync-protocol.ts` is the framing every device-to-device
 * and file transfer rides on: the v3 envelope (length + CRC32 + LZ-base64), the
 * legacy v2 envelope older backups still carry, the raw-base64 fallback, and
 * the P2P chunking. A regression here either refuses a good transfer or,
 * worse, accepts a damaged one. The module had no test of its own (the p2p
 * loopback exercises it only through the transport).
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.sync-protocol.cjs";
runNpx(
  ["esbuild", "src/lib/osler/sync/sync-protocol.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const P = createRequire(import.meta.url)(`../${OUT}`);
const LZString = createRequire(import.meta.url)("lz-string");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};
const throws = (fn, label, match) => {
  try {
    fn();
  } catch (err) {
    if (match && !String(err && err.message).includes(match)) {
      failures.push(`${label}\n    threw "${err.message}", expected it to mention "${match}"`);
    }
    return;
  }
  failures.push(`${label}\n    expected a throw, got none`);
};

const payload = {
  timestamp: 1765000000000,
  senderName: "Eyad's iPhone",
  data: {
    osler_progress_cardio: { uid: "cardio", attempted: 12, correct: 9 },
    osler_progress_renal: { uid: "renal", attempted: 3, correct: 3 },
    osler_sessions_1: { id: "s1" },
    osler_notes: [{ id: "n1", title: "مرحبا", body: "نص عربي" }],
  },
};

/* ── CRC32 ─────────────────────────────────────────────────────────── */

eq(P.crc32(""), "00000000", "the CRC of an empty string is zero");
eq(P.crc32("123456789"), "CBF43926", "the CRC32 check value matches the standard");
eq(P.crc32("123456789").length, 8, "the CRC is always eight hex characters");
eq(P.crc32("a") === P.crc32("b"), false, "different input, different CRC");
eq(P.crc32("abc"), P.crc32("abc"), "the same input gives the same CRC");

/* ── v3 envelope ───────────────────────────────────────────────────── */

const wire = P.encode(payload);
ok(wire.startsWith("QTV3!"), "an encoded payload carries the v3 version tag");
eq(wire.split("!")[1].length, 10, "the length header is ten digits");
eq(wire.split("!")[2].length, 8, "the checksum header is eight hex characters");
eq(Number(wire.split("!")[1]), wire.split("!").slice(3).join("!").length, "the length header matches the payload");
eq(P.decode(wire), payload, "a payload survives the round trip");
eq(P.decode(P.encode({ timestamp: 1, senderName: "", data: {} })), { timestamp: 1, senderName: "", data: {} }, "an empty data object round trips");
eq(P.decode(P.encode({ timestamp: 1, senderName: "x", data: { s: "مرحبا بالعالم" } })).data.s, "مرحبا بالعالم", "Arabic text round trips intact");
eq(P.decode(`  \n${wire}\n\t `), payload, "surrounding whitespace is tolerated");
eq(P.decode("\uFEFF" + wire), payload, "a leading BOM is tolerated");
eq(P.decode(wire.slice(0, 20) + "\u0000" + wire.slice(20)), payload, "a NUL injected into the payload is dropped");
eq(P.decode(wire.slice(0, 20) + "\uFFFD" + wire.slice(20)), payload, "a replacement character is dropped");

/* ── v3 rejections ─────────────────────────────────────────────────── */

throws(() => P.decode(""), "an empty string is rejected", "Empty or non-string");
throws(() => P.decode(null), "a non-string is rejected", "Empty or non-string");
throws(() => P.decode("   \n  "), "blank data is rejected", "Blank sync data");
throws(() => P.decode("not a wire format"), "garbage is rejected", "Unrecognized sync data format");

const parts = wire.split("!");
const withLen = (len) => [parts[0], String(len).padStart(10, "0"), parts[2], parts.slice(3).join("!")].join("!");
throws(() => P.decode(withLen(parts[3].length - 1)), "a wrong length header is rejected", "Length mismatch");
throws(() => P.decode(["QTV3", "9", parts[2], parts.slice(3).join("!")].join("!")), "a length header that is not ten characters is rejected", "Invalid length header");
throws(() => P.decode(["QTV3", "abcdefghij", parts[2], parts.slice(3).join("!")].join("!")), "a non-numeric length header is rejected", "Invalid length header");
throws(() => P.decode([parts[0], "000000001x", parts[2], parts.slice(3).join("!")].join("!")), "a header with junk after the digits still fails the length check", "Length mismatch");

const flipped = parts[3].slice(0, 5) + (parts[3][5] === "A" ? "B" : "A") + parts[3].slice(6);
throws(() => P.decode([parts[0], parts[1], parts[2], flipped].join("!")), "a flipped payload character fails the CRC", "CRC mismatch");
throws(() => P.decode([parts[0], parts[1], "DEADBEEF", parts[3]].join("!")), "a wrong checksum is rejected", "CRC mismatch");
throws(() => P.decode([parts[0], parts[1], parts[2], parts[3].slice(0, 10) + "!!" + parts[3].slice(10)].join("!")), "a non-base64 payload is rejected");

const notJson = LZString.compressToBase64("just some text");
throws(
  () => P.decode(["QTV3", String(notJson.length).padStart(10, "0"), P.crc32(notJson), notJson].join("!")),
  "a payload that does not decompress to a JSON object is rejected",
  "not a JSON object",
);
const arrayJson = LZString.compressToBase64("[1,2,3]");
throws(
  () => P.decode(["QTV3", String(arrayJson.length).padStart(10, "0"), P.crc32(arrayJson), arrayJson].join("!")),
  "a JSON array is not a payload",
  "not a JSON object",
);
const noData = LZString.compressToBase64('{"timestamp":1,"senderName":"x"}');
throws(
  () => P.decode(["QTV3", String(noData.length).padStart(10, "0"), P.crc32(noData), noData].join("!")),
  "a payload without a data object is rejected",
  "Missing payload.data",
);

const huge = "A".repeat(25 * 1024 * 1024 + 1);
throws(() => P.decode(huge), "a payload over the wire cap is refused", "too large");

/* ── bounded decompression + payload shape ───────────────────────────── */

// The wire cap does not bound the expansion: repeated-phrase codes decode
// quadratically, so a kilobyte-scale wire can materialise hundreds of
// megabytes in the library decompressor before any length check runs.
// The capped decoder must refuse AT the ceiling, on every envelope.
const repetitive = LZString.compressToBase64("a".repeat(200_000));
ok(repetitive.length < 2_000, "the expansion fixture really is a small wire");
throws(
  () => P.decompressLzBase64Capped(repetitive, 10_000),
  "an expansion past the decoded cap is refused mid-decode",
  "expands past the decoded size limit",
);
eq(P.decompressLzBase64Capped(repetitive, 200_000), "a".repeat(200_000), "an expansion exactly at the cap still decodes");
for (const s of ["", "a", "abababab", "مرحبا بالعالم مرحبا", "word ".repeat(2_000)]) {
  eq(P.decompressLzBase64Capped(LZString.compressToBase64(s), 1_000_000), s, `capped decoder round-trips ${s.length} chars`);
}

// `typeof null` and arrays are "object": data:null / data:[] used to pass
// the v3 shape test and reach the merge; legacy/raw checked nothing.
for (const bad of ['{"timestamp":1,"senderName":"x","data":null}', '{"timestamp":1,"senderName":"x","data":[]}', "[1,2,3]", "null"]) {
  const body = LZString.compressToBase64(bad);
  throws(
    () => P.decode(["QTV3", String(body.length).padStart(10, "0"), P.crc32(body), body].join("!")),
    `v3 refuses a payload shaped ${bad.slice(0, 40)}`,
  );
  throws(() => P.decode(body), `raw fallback refuses a payload shaped ${bad.slice(0, 40)}`);
}

/* ── legacy v2 ─────────────────────────────────────────────────────── */

const legacyBody = LZString.compressToBase64(JSON.stringify(payload));
const legacySum = [...legacyBody].reduce((n, ch) => (n + ch.charCodeAt(0)) % 65536, 0);
const legacyWire = `${String(legacyBody.length).padStart(10, "0")}!${legacySum.toString(16).toUpperCase().padStart(4, "0")}!${legacyBody}`;
eq(P.decode(legacyWire), payload, "a legacy v2 backup still decodes");
throws(() => P.decode(legacyWire.replace(/^0/, "1")), "a legacy v2 wire with a bad length is rejected", "Legacy v2 data corrupted");

/* ── raw base64 fallback ───────────────────────────────────────────── */

const raw = LZString.compressToBase64(JSON.stringify(payload));
eq(P.decode(raw), payload, "a bare LZ-base64 blob still decodes");
const withTrailing = LZString.compressToBase64(JSON.stringify(payload) + " trailing noise");
eq(P.decode(withTrailing), payload, "trailing junk after the JSON object is trimmed at the last brace");
throws(() => P.decode("!!!!"), "a non-base64 blob is rejected", "Unrecognized sync data format");

/* ── preview ───────────────────────────────────────────────────────── */

const preview = P.preview(wire);
eq(preview.senderName, "Eyad's iPhone", "the preview carries the sender name");
eq(preview.packCount, 2, "the preview counts one pack per progress key");
eq(preview.progressCount, 1, "the preview counts saved sessions");
eq(preview.packs.map((p) => p.uid).sort(), ["cardio", "renal"], "the preview lists the packs by uid");
eq(preview.packs.find((p) => p.uid === "cardio").attempted, 12, "the preview carries each pack's attempts");
eq(P.preview(P.encode({ timestamp: 1, senderName: "", data: {} })).senderName, "Unknown", "a missing sender name falls back to Unknown");
eq(P.preview("garbage"), null, "an undecodable wire previews as null");
eq(P.preview(P.encode({ timestamp: 1, senderName: "x", data: { osler_progress_p: {} } })).packs[0].attempted, 0, "a progress record with no attempts reads 0");

/* ── P2P framing ───────────────────────────────────────────────────── */

const shortFrames = P.frameForP2P(wire);
eq(shortFrames.length, 2, "a short wire is one frame plus the end marker");
eq(shortFrames[1], P.P2P_END, "the last frame is the end marker");
eq(P.parseP2PFrame(shortFrames[0]), { seq: 1, total: 1, data: wire }, "the single frame parses back to the wire");
eq(P.parseP2PFrame(shortFrames[1]), "END", "the end marker parses as END");

const longWire = "QTV3!" + "x".repeat(P.P2P_CHUNK_SIZE * 2 + 500);
const longFrames = P.frameForP2P(longWire);
eq(longFrames.length, 4, "a long wire is ceil(len/chunk) frames plus the end marker");
eq(longFrames[3], P.P2P_END, "the end marker still closes a multi-frame transfer");
const parsed = longFrames.slice(0, 3).map((f) => P.parseP2PFrame(f));
eq(parsed.map((f) => f.seq), [1, 2, 3], "frames are numbered from 1");
eq(parsed.map((f) => f.total), [3, 3, 3], "every frame knows the total");
eq(parsed.map((f) => f.data).join(""), longWire, "joining the frames restores the wire exactly");
ok(parsed.every((f) => f.data.length <= P.P2P_CHUNK_SIZE), "no frame exceeds the chunk size");

eq(P.parseP2PFrame("nope"), null, "a non-frame parses as null");
eq(P.parseP2PFrame("QTF:0:1:x"), null, "a zero sequence is rejected");
eq(P.parseP2PFrame("QTF:1:0:x"), null, "a zero total is rejected");
eq(P.parseP2PFrame("QTF:3:2:x"), null, "a sequence past the total is rejected");
eq(P.parseP2PFrame("QTF:1:1"), null, "a frame with no data separator is rejected");
eq(P.parseP2PFrame("QTF:a:1:x"), null, "a non-numeric sequence is rejected");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nsync-protocol: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("sync-protocol: all assertions passed");
