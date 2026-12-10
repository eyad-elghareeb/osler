#!/usr/bin/env node
/**
 * Mic and camera permission checks: `npm run test:media-permissions`.
 *
 * `native/permissions.ts` decides whether the recorder and the OSCE camera can
 * even ask for access. Every wrong answer is silent in a different way: a
 * plain-HTTP LAN origin reported as promptable throws on the tap, a Firefox
 * query reported as denied hides the button forever, a missing device reported
 * as denied makes the UI loop on re-request, and a stream whose tracks are not
 * stopped leaves the camera light on.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/native/permissions.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.media-permissions.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { isMediaCaptureSupported, queryMediaPermission, requestMediaPermission } = requireBundle("../out/.media-permissions.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
const setWindow = (value) => Object.defineProperty(globalThis, "window", { value, configurable: true, writable: true });

const track = () => ({ stopped: false, stop() { this.stopped = true; } });
const stream = (count = 2) => {
  const tracks = Array.from({ length: count }, track);
  return { tracks, getTracks: () => tracks };
};

let queried = [];
let asked = [];
const grantAll = (media) => { asked.push(media); return Promise.resolve(stream()); };

// --- support detection -----------------------------------------------------
setWindow({ isSecureContext: true });
setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve(stream()) } });
eq(isMediaCaptureSupported(), true, "a secure context with mediaDevices is supported");

setWindow({ isSecureContext: false });
eq(isMediaCaptureSupported(), false, "a plain-HTTP origin is not supported");
setWindow({ isSecureContext: true });

setNavigator({ mediaDevices: {} });
eq(isMediaCaptureSupported(), false, "mediaDevices without getUserMedia is not supported");
setNavigator({});
eq(isMediaCaptureSupported(), false, "and neither is no mediaDevices at all");

// --- query ----------------------------------------------------------------
setNavigator({});
eq(await queryMediaPermission("microphone"), "unsupported", "querying without support reports unsupported");

setWindow({ isSecureContext: true });
queried = [];
setNavigator({
  mediaDevices: { getUserMedia: grantAll },
  permissions: { query: (descriptor) => { queried.push(descriptor); return Promise.resolve({ state: "granted" }); } },
});
eq(await queryMediaPermission("camera"), "granted", "a granted state is passed through");
eq(queried, [{ name: "camera" }], "the descriptor is the permission name");
setNavigator({
  mediaDevices: { getUserMedia: grantAll },
  permissions: { query: () => Promise.resolve({ state: "denied" }) },
});
eq(await queryMediaPermission("microphone"), "denied", "a denied state is passed through");
setNavigator({
  mediaDevices: { getUserMedia: grantAll },
  permissions: { query: () => Promise.resolve({ state: "prompt" }) },
});
eq(await queryMediaPermission("microphone"), "prompt", "a prompt state is passed through");

// Firefox and iOS Safari throw TypeError for the mic/camera descriptors: that
// means "ask when the user taps", never "denied".
setNavigator({
  mediaDevices: { getUserMedia: grantAll },
  permissions: { query: () => { throw new TypeError("not supported"); } },
});
eq(await queryMediaPermission("microphone"), "prompt", "an unsupported descriptor reads as prompt");

// --- request --------------------------------------------------------------
setNavigator({});
eq(await requestMediaPermission("microphone"), "unsupported", "requesting without support reports unsupported");

setWindow({ isSecureContext: true });
asked = [];
setNavigator({ mediaDevices: { getUserMedia: (media) => { asked.push(media); return Promise.resolve(stream(2)); } } });
eq(await requestMediaPermission("microphone"), "granted", "a granted stream reports granted");
eq(asked, [{ audio: true }], "the microphone asks for audio only");

asked = [];
const cameraStream = stream(1);
setNavigator({ mediaDevices: { getUserMedia: (media) => { asked.push(media); return Promise.resolve(cameraStream); } } });
eq(await requestMediaPermission("camera"), "granted", "the camera reports granted");
eq(asked, [{ video: { facingMode: "user" } }], "and asks for the front-facing camera");

// The probe must stop every track, or the camera light stays on after the tap.
setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve(cameraStream) } });
await requestMediaPermission("camera");
ok(cameraStream.tracks.every((t) => t.stopped), "every track of the probe stream is stopped");

// A missing or busy device is not a permission answer: report granted so the
// UI stops re-asking for a device that will never appear.
for (const name of ["NotFoundError", "OverconstrainedError", "NotReadableError"]) {
  setNavigator({ mediaDevices: { getUserMedia: () => Promise.reject(new DOMException("nope", name)) } });
  eq(await requestMediaPermission("microphone"), "granted", `a ${name} reads as granted`);
}

// An actual refusal is denied.
setNavigator({ mediaDevices: { getUserMedia: () => Promise.reject(new DOMException("blocked", "NotAllowedError")) } });
eq(await requestMediaPermission("microphone"), "denied", "a NotAllowedError reads as denied");
setNavigator({ mediaDevices: { getUserMedia: () => Promise.reject(new DOMException("dismissed", "PermissionDeniedError")) } });
eq(await requestMediaPermission("camera"), "denied", "and so does any other DOMException");

// A non-DOMException failure (an implementation bug, a polyfill) must still
// settle to denied rather than reject into the caller's gesture handler.
setNavigator({ mediaDevices: { getUserMedia: () => Promise.reject(new Error("boom")) } });
eq(await requestMediaPermission("camera"), "denied", "a plain error reads as denied");

if (failures.length) {
  console.error(`test:media-permissions - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:media-permissions - ok");
