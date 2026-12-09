/**
 * Two real NetworkTransport instances talking through a stubbed PeerJS and a
 * stubbed MQTT broker (in-memory). The transport, p2p-crypto, p2p-guard,
 * p2p-pairing and sync-protocol code is the real source, bundled with esbuild.
 * Only the network (peerjs, paho-mqtt) and storage (sync-helpers) are stubbed.
 * The P2P flag is flipped to true in the bundle only; the source stays false.
 *
 * Run: npm run test:p2p-loopback
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".p2p-loopback-build";
const ROOT = process.cwd();

// ---- in-memory network ------------------------------------------------
const net = { peers: new Map(), mqtt: new Set(), sentFrames: [], sendHook: null };
globalThis.__net = net;
globalThis.__helpers = { exportPayload: null, merged: [] };
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = globalThis;

const stubs = {
  peerjs: `
    class Emitter { constructor(){this.h={};} on(e,f){(this.h[e]??=[]).push(f);return this;} emit(e,...a){(this.h[e]||[]).slice().forEach(f=>f(...a));} }
    class Conn extends Emitter { constructor(peer,remote){super();this.peer=peer;this.remote=remote;this.open=false;}
      send(d){ globalThis.__net.sentFrames.push(d); setTimeout(()=>this.remote.emit("data",d),0); }
      close(){ this.emit("close"); } }
    class Peer extends Emitter {
      constructor(id){super();this.id=id;this.disconnected=false;this.open=false;globalThis.__net.peers.set(id,this);setTimeout(()=>{this.open=true;this.emit("open",id);},0);}
      connect(remoteId){ const r=globalThis.__net.peers.get(remoteId); const mine=new Conn(remoteId,null); const theirs=new Conn(this.id,mine); mine.remote=theirs;
        setTimeout(()=>{ if(!r) return; r.emit("connection",theirs); mine.emit("open"); theirs.emit("open"); },0); return mine; }
      destroy(){ globalThis.__net.peers.delete(this.id); this.disconnected=true; } }
    module.exports = { Peer };`,
  "paho-mqtt": `
    class Client { constructor(){this.topics=new Set();}
      connect(o){ globalThis.__net.mqtt.add(this); setTimeout(()=>o.onSuccess(),0); }
      subscribe(t){ this.topics.add(t); }
      send(t,p){ for (const c of globalThis.__net.mqtt) if (c.topics.has(t)) setTimeout(()=>c.onMessageArrived({destinationName:t,payloadString:p}),0); }
      disconnect(){ globalThis.__net.mqtt.delete(this); } }
    module.exports = { Client };`,
  helpers: `
    const { assertSaneTimestamps } = require("${ROOT}/src/lib/osler/sync/p2p-guard.ts");
    exports.buildExportPayload = async () => globalThis.__helpers.exportPayload();
    exports.mergePayloadIntoStorage = async (p) => { assertSaneTimestamps(p); globalThis.__helpers.merged.push(p); };`,
};
const plugin = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^(peerjs|paho-mqtt)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
    b.onResolve({ filter: /sync-helpers$/ }, () => ({ path: "helpers", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({ contents: stubs[a.path], loader: "js", resolveDir: ROOT }));
    b.onLoad({ filter: /p2p-guard\.ts$/ }, (a) => ({
      contents: fs.readFileSync(a.path, "utf8").replace("P2P_SYNC_ENABLED = false", "P2P_SYNC_ENABLED = true"), loader: "ts",
    }));
    b.onResolve({ filter: /^@\// }, (a) => ({ path: path.join(ROOT, "src", a.path.slice(2)) + ".ts" }));
  },
};
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/sync/network-transport.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent", plugins: [plugin] });
  mod = require(path.resolve(DIR, "network-transport.js"));
} catch (e) { console.log("  FAIL build:", String(e.message).split("\n")[0]); }
finally { fs.rmSync(DIR, { recursive: true, force: true }); }
if (!mod) process.exit(1);
const { NetworkTransport } = mod;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(20); } return false; }

function make(id) {
  const st = { offers: [], devices: [], status: [], pairing: null, conns: [] };
  const t = new NetworkTransport({
    onStatusChanged: (s, m) => st.status.push([s, m]), onSyncComplete() {}, onTransferProgress() {}, onPeerId() {},
    onConnectionsChanged: (c) => (st.conns = [...c]), onDevicesChanged: (d) => (st.devices = [...d]), onRoomId() {},
    onIncomingRequest: (r) => st.offers.push(r), onPairingChanged: (s) => (st.pairing = s),
  }, { deviceId: id });
  return { t, st };
}
const GOOD = () => ({ timestamp: Date.now(), senderName: "SpoofMe", data: { osler_notes: [{ id: "n1", updatedAt: Date.now() - 1000, text: "hello" }] } });
globalThis.__helpers.exportPayload = async () => GOOD();

// ---- pair, discover, send, accept ----
const A = make("devA"), B = make("devB");
const code = await A.t.createPairing();
check("pairing code is 32 base32 chars (160 bits)", /^[A-Z2-7]{32}$/.test(code));
check("secret was persisted for this device", store.get("osler_p2p_pairing") === code);
await B.t.enterPairing(code);
check("both devices started", await until(() => A.t.isConnected && B.t.isConnected));
const topics = [...net.mqtt].flatMap((c) => [...c.topics]);
check("broker topic is the derived room, not a 4-char code", topics.length > 0 && topics.every((x) => /^osler\/p2p\/[0-9a-f]{32}\/presence$/.test(x)), JSON.stringify(topics));
check("A discovers B through sealed presence", await until(() => A.st.devices.some((d) => d.peerJsId === "devB")));
check("discovered label comes from the pairing, not a self-chosen name", A.st.devices[0]?.name.startsWith("Paired device "));
await A.t.connectToDevice(A.st.devices[0].id);
check("A connects to B", await until(() => A.st.conns.some((c) => c.status === "connected")));
await A.t.sendTo("devB");
check("B receives an offer (sendExport is wired)", await until(() => B.st.offers.length === 1));
check("offer sender identity is the pairing label, not the payload's senderName", B.st.offers[0]?.preview.senderName.startsWith("Paired device ") && !JSON.stringify(B.st.offers[0]).includes("SpoofMe"));
check("nothing merged before accept", globalThis.__helpers.merged.length === 0);
await B.t.acceptIncoming("devA");
check("accept merges A's data", globalThis.__helpers.merged.length === 1 && globalThis.__helpers.merged[0].data.osler_notes[0].text === "hello");
const goodFrame = net.sentFrames.find((f) => { try { return JSON.parse(f).v === 1; } catch { return false; } });
check("the frame on the wire is ciphertext only", !!goodFrame && !goodFrame.includes("hello") && !goodFrame.includes("osler_notes"));

// ---- attacks ----
const bPeer = net.peers.get("devB");
// feed frames straight into B's incoming-connection handler
function injectFrame(frame) {
  const conn = { peer: "attacker", handlers: {}, on(e, f) { this.handlers[e] = f; return this; }, close() {}, send() {} };
  bPeer.emit("connection", conn);
  conn.handlers.data?.(frame);
}
const offersBefore = B.st.offers.length;
injectFrame(goodFrame);                       // replay of a frame B already consumed
injectFrame("QTV3!0000000010!00000000!AAAAAAAAAA"); // legacy unsealed wire
injectFrame(JSON.stringify({ v: 1, iv: "AAAAAAAAAAAAAAAA", ct: "AAAA" })); // garbage ciphertext
{ const o = JSON.parse(goodFrame); o.ct = o.ct.slice(0, -4) + (o.ct.slice(-4) === "AAAA" ? "BBBB" : "AAAA"); injectFrame(JSON.stringify(o)); } // tampered
await sleep(300);
check("replayed, unsealed, garbage and tampered frames create no offer", B.st.offers.length === offersBefore);

// wrong-key attacker: seal with a different pairing and inject
const crypto2 = await (async () => {
  const b = await esbuild.build({ entryPoints: ["src/lib/osler/sync/p2p-crypto.ts"], bundle: true, format: "cjs", platform: "node", write: false, logLevel: "silent",
    plugins: [{ name: "g", setup(bd) { bd.onLoad({ filter: /p2p-guard\.ts$/ }, (a) => ({ contents: fs.readFileSync(a.path, "utf8"), loader: "ts" })); } }] });
  const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports;
})();
const evil = await crypto2.derivePairingKeys(crypto2.generatePairingSecret());
injectFrame(await crypto2.sealPayload(evil.key, { kind: "export", wire: "QTV3!x" }));
await sleep(200);
// spoofed presence on the real topic: unsealed JSON and wrong-key sealed
const topic = topics[0];
const publish = (p) => { for (const c of net.mqtt) if (c.topics.has(topic)) c.onMessageArrived({ destinationName: topic, payloadString: p }); };
publish(JSON.stringify({ id: "evil", name: "My Laptop", peerJsId: "evil" }));
publish(await crypto2.sealPayload(evil.key, { kind: "presence", id: "evil2", peerJsId: "evil2" }));
await sleep(300);
check("spoofed device cards (unsealed and wrong key) are dropped", !A.st.devices.some((d) => d.id.startsWith("evil")) && !B.st.devices.some((d) => d.id.startsWith("evil")));

// ---- far-future timestamp refused at the receiver ----
globalThis.__helpers.exportPayload = async () => ({ timestamp: Date.now(), senderName: "x", data: { osler_notes: [{ id: "n9", updatedAt: Date.now() + 5 * 365 * 864e5 }] } });
const offers2 = B.st.offers.length;
await A.t.sendTo("devB");
await sleep(300);
check("a far-future timestamp is dropped before it becomes an offer", B.st.offers.length === offers2);

// ---- unpair removes the secret ----
B.t.unpair();
check("unpair deletes the stored secret", !store.has("osler_p2p_pairing"));
check("unpair clears pairing state and disconnects", !B.t.isPaired && !B.t.isConnected && B.st.pairing === null);
globalThis.__helpers.exportPayload = async () => GOOD();
const before = B.st.offers.length;
await A.t.sendTo("devB");
await sleep(200);
check("after unpair B no longer receives", B.st.offers.length === before);
await B.t.start();
check("after unpair B will not start without a new pairing", !B.t.isConnected && B.st.status.at(-1)?.[1] === "Pair a device first");
A.t.stop();

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
