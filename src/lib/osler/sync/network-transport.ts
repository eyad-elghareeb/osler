// Type-only: PeerJS and the MQTT client are loaded at their point of use below.
// Both libraries are only needed once a student opens the network sync panel,
// but the sync barrel re-exports this transport, so a static value import here
// pulled both into the module graph of every consumer of `@/lib/osler/sync` —
// including the app shell, which sits on the landing route's critical path.
import type { Peer } from "peerjs";
import type * as Paho from "paho-mqtt";
import * as SyncProtocol from "./sync-protocol";
import { buildExportPayload, mergePayloadIntoStorage } from "./sync-helpers";
import { P2P_SYNC_ENABLED, assertSaneTimestamps } from "./p2p-guard";
import { derivePairingKeys, generatePairingSecret, normalizePairingSecret, openPayload, sealPayload, type PairingKeys } from "./p2p-crypto";
import { clearPairingSecret, loadPairingSecret, savePairingSecret } from "./p2p-pairing";

/* ── Types ──────────────────────────────────────────────────────────── */

export interface ConnectionInfo {
  peerId: string;
  label: string;
  status: "connecting" | "connected" | "disconnected";
}

export interface DiscoveredDevice {
  id: string;
  name: string;
  peerJsId: string;
  lastSeen: number;
}

export type ConnectionStatus =
  | "idle"
  | "discovering"
  | "connecting"
  | "connected"
  | "error";

export interface SyncPreviewSummary {
  senderName: string;
  packCount: number;
  progressCount: number;
  /** Notes, ink, bookmarks and settings also merge on accept; the dialog names
   *  them so the user is not told a merge is packs and sessions only. */
  noteCount: number;
  annotationCount: number;
  bookmarkCount: number;
  settingsCount: number;
  annotationsOmitted: number | null;
}

export interface IncomingSyncRequest {
  peerId: string;
  label: string;
  preview: SyncPreviewSummary;
  receivedAt: number;
}

export interface TransportCallbacks {
  onStatusChanged: (status: ConnectionStatus, message: string) => void;
  onSyncComplete: (method: "p2p") => void;
  onTransferProgress: (bytesTransferred: number, totalBytes: number) => void;
  onPeerId: (peerId: string) => void;
  onConnectionsChanged: (connections: ConnectionInfo[]) => void;
  onDevicesChanged: (devices: DiscoveredDevice[]) => void;
  onRoomId: (roomId: string) => void;
  /** Fired when the pairing secret is created, entered or removed (null). */
  onPairingChanged?: (secret: string | null) => void;
  /** Fired when a peer pushes sync data over the channel. Nothing is
   *  merged until the user calls {@link NetworkTransport.acceptIncoming}. */
  onIncomingRequest: (request: IncomingSyncRequest) => void;
}

/* ── Device identity ─────────────────────────────────────────────────── */

function randomPeerId(): string {
  if (typeof crypto === "undefined") return `osler-${Math.random().toString(36).slice(2)}`;
  return "osler-" + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ── Transport ───────────────────────────────────────────────────────── */

export class NetworkTransport {
  localPeerId: string;
  readonly deviceName: string;
  callbacks: TransportCallbacks;

  private peer: Peer | null = null;
  private connections: Map<string, { conn: import("peerjs").DataConnection; info: ConnectionInfo }> = new Map();
  private started = false;
  private discovering = false;

  /** Data received but not yet accepted/rejected by the user. Held as a queue
   *  keyed by peer so a second push from another peer doesn't clobber the
   *  first — the UI gets one card per peer. The summary is captured at
   *  decode time so the UI never has to re-encode the payload to display
   *  its size. */
  private pending: Map<string, { peerId: string; label: string; payload: SyncProtocol.SyncPayload; summary: SyncPreviewSummary; receivedAt: number }> = new Map();

  /** Bound on unavailable-id retries so a PeerJS ID that collides twice in a
   *  row can't infinite-loop the start() recursion. */
  private unavailableRetries = 0;
  private static readonly MAX_UNAVAILABLE_RETRIES = 3;

  /* MQTT discovery */
  private mqttClient: unknown = null;
  private roomHash: string | null = null;
  private devices: Record<string, DiscoveredDevice> = {};
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private pairing: PairingKeys | null = null;
  private pairingSecret: string | null = null;
  /** Nonces of payloads already opened; a captured payload replayed is refused. */
  private seen = new Set<string>();
  private static readonly SEEN_CAP = 5000;

  constructor(callbacks: TransportCallbacks, opts?: { deviceId?: string }) {
    this.callbacks = callbacks;
    // A fresh unguessable id per session. PeerJS ids are public; the pairing,
    // not the id, decides who may send us anything.
    this.localPeerId = opts?.deviceId ?? randomPeerId();
    this.deviceName = this.localPeerId;
  }

  /** Label shown for any paired device. It comes from the pairing, not a name the peer chose. */
  get pairedLabel(): string {
    return this.pairing ? `Paired device ${this.pairing.roomId.slice(-4).toUpperCase()}` : "Unpaired";
  }

  get isPaired(): boolean {
    return this.pairing !== null;
  }

  /** Generate a new 160-bit pairing secret on this device and use it. Returns the code to show. */
  async createPairing(): Promise<string> {
    if (!P2P_SYNC_ENABLED) throw new Error("P2P sync is off");
    const secret = generatePairingSecret();
    await this.applyPairing(secret);
    return secret;
  }

  /** Use the code shown on the other device. */
  async enterPairing(code: string): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    let secret: string;
    try {
      secret = normalizePairingSecret(code);
    } catch {
      this.callbacks.onStatusChanged("error", "Invalid pairing code");
      return;
    }
    await this.applyPairing(secret);
  }

  private async applyPairing(secret: string): Promise<void> {
    if (this.started) this.stop();
    this.pairing = await derivePairingKeys(secret);
    this.pairingSecret = secret;
    this.seen.clear();
    savePairingSecret(secret);
    this.callbacks.onPairingChanged?.(secret);
    this.callbacks.onRoomId(this.pairing.roomId);
    await this.start();
  }

  /** Remove the pairing secret and disconnect. Nothing is sent or accepted afterwards. */
  unpair(): void {
    this.stop();
    this.pairing = null;
    this.pairingSecret = null;
    this.seen.clear();
    clearPairingSecret();
    this.callbacks.onPairingChanged?.(null);
    this.callbacks.onRoomId("");
  }

  /** Authenticate-and-open; null when the message is not from a holder of the secret. */
  private async openSealed(raw: string): Promise<unknown | null> {
    if (!this.pairing) return null;
    try {
      const out = await openPayload(this.pairing.key, raw, { seen: this.seen });
      if (this.seen.size > NetworkTransport.SEEN_CAP) {
        const first = this.seen.values().next().value;
        if (first !== undefined) this.seen.delete(first);
      }
      return out;
    } catch {
      return null;
    }
  }

  get isConnected(): boolean {
    return this.started && this.peer !== null && !this.peer.disconnected;
  }

  get discoveredDevices(): DiscoveredDevice[] {
    return Object.values(this.devices);
  }

  get activeConnections(): ConnectionInfo[] {
    return Array.from(this.connections.values()).map((c) => c.info);
  }

  /* ── PeerJS + MQTT discovery ──────────────────────────────────────── */

  async start(): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    if (this.started) return;
    if (!this.pairing) {
      const saved = loadPairingSecret();
      if (saved) {
        try {
          this.pairing = await derivePairingKeys(saved);
          this.pairingSecret = saved;
          this.callbacks.onPairingChanged?.(saved);
          this.callbacks.onRoomId(this.pairing.roomId);
        } catch {
          clearPairingSecret();
        }
      }
    }
    if (!this.pairing) {
      this.callbacks.onStatusChanged("error", "Pair a device first");
      return;
    }
    this.started = true;

    this.callbacks.onStatusChanged("connecting", "Initializing...");

    try {
      await this.startPeerJS();
      await this.startDiscovery();
    } catch (err) {
      this.started = false;
      this.callbacks.onStatusChanged("error", `Start failed: ${(err as Error).message}`);
    }
  }

  private async startPeerJS(): Promise<void> {
    const { Peer } = await import("peerjs");
    return new Promise<void>((resolve, reject) => {
      this.callbacks.onStatusChanged("connecting", "Connecting to PeerJS...");

      this.peer = new Peer(this.localPeerId, {
        host: "0.peerjs.com",
        port: 443,
        secure: true,
      });

      const peer = this.peer;

      // The retry-on-unavailable-id path calls `this.start()` again, which
      // resolves a NEW promise with a NEW timeout. Without clearing the
      // old timeout, both fire and the first promise's late reject becomes
      // an unhandled rejection.
      let settled = false;
      const settleOnce = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        fn();
      };
      const timeoutId = setTimeout(() => {
        if (!peer.open) settleOnce(() => reject(new Error("PeerJS connection timed out")));
      }, 10000);

      peer.on("open", () => {
        this.unavailableRetries = 0;
        this.callbacks.onPeerId(this.localPeerId);
        settleOnce(resolve);
      });

      peer.on("connection", (conn) => {
        this.setupIncomingConnection(conn);
      });

      peer.on("error", (err) => {
        if ((err as { type: string }).type === "unavailable-id") {
          this.unavailableRetries += 1;
          if (this.unavailableRetries > NetworkTransport.MAX_UNAVAILABLE_RETRIES) {
            settleOnce(() => reject(new Error("PeerJS ID unavailable after multiple retries — please try again")));
            return;
          }
          this.localPeerId = randomPeerId();
          this.callbacks.onStatusChanged("error", "ID taken, re-registering...");
          this.peer?.destroy();
          this.started = false;
          // Settle this attempt (so the new start's promise is independent),
          // then kick the retry.
          settleOnce(resolve);
          void this.start();
          return;
        }
        settleOnce(() => reject(err));
      });
    });
  }

  private async startDiscovery(): Promise<void> {
    if (this.discovering) return;
    this.discovering = true;

    this.callbacks.onStatusChanged("discovering", "Discovering devices...");

    try {
      // The broker topic is derived from the pairing secret (128 bits of
      // HKDF output), so it cannot be guessed or enumerated. Presence cards
      // are sealed with the pairing key; unsealed or forged ones are dropped.
      this.roomHash = this.pairing!.roomId;

      await this.connectMQTT();
      this.broadcastPresence();

      this.heartbeatTimer = setInterval(() => {
        this.broadcastPresence();
        this.pruneStaleDevices();
      }, 5000);

      this.callbacks.onStatusChanged("connected", "Ready - waiting for your paired device");
    } catch (e) {
      console.error("Network discovery failed:", e);
      this.discovering = false;
      this.callbacks.onStatusChanged("connected", `Your ID: ${this.localPeerId} (share with other device)`);
    }
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const { conn } of this.connections.values()) {
      try { conn.close(); } catch { }
    }
    this.connections.clear();
    this.pending.clear();
    this.unavailableRetries = 0;
    this.peer?.destroy();
    this.peer = null;
    if (this.mqttClient) {
      try { (this.mqttClient as { disconnect: () => void }).disconnect(); } catch { }
      this.mqttClient = null;
    }
    this.started = false;
    this.discovering = false;
    this.devices = {};
    this.callbacks.onDevicesChanged([]);
    this.callbacks.onConnectionsChanged([]);
    this.callbacks.onStatusChanged("idle", "Disconnected");
  }

  /* ── Connect to peer (by ID or discovered device) ──────────────────── */

  async connectTo(peerJsId: string, label?: string): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    if (!this.peer) {
      this.callbacks.onStatusChanged("error", "PeerJS not started");
      return;
    }
    await this.initiateConnection(peerJsId, label ?? peerJsId);
  }

  async connectToDevice(deviceId: string): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    const device = this.devices[deviceId];
    if (!device) {
      this.callbacks.onStatusChanged("error", "Device not found");
      return;
    }
    await this.initiateConnection(device.peerJsId, device.name);
  }

  private async initiateConnection(remotePeerId: string, label: string): Promise<void> {
    if (this.connections.has(remotePeerId)) {
      const entry = this.connections.get(remotePeerId)!;
      if (entry.info.status === "connected") {
        this.callbacks.onStatusChanged("connected", `Connected to ${label} - waiting for their approval`);
      }
      return;
    }

    this.callbacks.onStatusChanged("connecting", `Connecting to ${label}...`);

    const conn = this.peer!.connect(remotePeerId, { reliable: true });
    this.trackConnection(conn, remotePeerId);

    conn.on("data", (raw: unknown) => {
      if (typeof raw !== "string" || !raw) return;
      void this.handleIncomingData(conn, raw);
    });

    conn.on("open", () => {
      // Opening the channel no longer pushes data. Both sides now land in
      // "connected" and the receiver explicitly accepts before anything is
      // merged; the initiator sends its export only after the receiver asks.
      this.callbacks.onStatusChanged("connected", `Connected to ${label}`);
    });

    setTimeout(() => {
      const entry = this.connections.get(remotePeerId);
      if (entry && entry.info.status === "connecting") {
        entry.info.status = "disconnected";
        this.callbacks.onConnectionsChanged(this.activeConnections);
        this.callbacks.onStatusChanged("error", "Connection timed out");
      }
    }, 15000);
  }

  /* ── Connection tracking ──────────────────────────────────────────── */

  private trackConnection(conn: import("peerjs").DataConnection, peerId: string): void {
    const info: ConnectionInfo = { peerId, label: peerId, status: "connecting" };
    this.connections.set(peerId, { conn, info });
    this.callbacks.onConnectionsChanged(this.activeConnections);

    conn.on("open", () => {
      info.status = "connected";
      this.callbacks.onConnectionsChanged(this.activeConnections);
    });

    conn.on("close", () => {
      info.status = "disconnected";
      this.callbacks.onConnectionsChanged(this.activeConnections);
      this.connections.delete(peerId);
    });

    conn.on("error", () => {
      info.status = "disconnected";
      this.callbacks.onConnectionsChanged(this.activeConnections);
      this.connections.delete(peerId);
    });
  }

  private setupIncomingConnection(conn: import("peerjs").DataConnection): void {
    const peerId = conn.peer;
    this.trackConnection(conn, peerId);

    conn.on("data", (raw: unknown) => {
      if (typeof raw !== "string" || !raw) return;
      void this.handleIncomingData(conn, raw);
    });
  }

  /* ── Data transfer ─────────────────────────────────────────────────── */

  /** Send this device's export, sealed with the pairing key, to a connected peer. */
  async sendTo(peerId: string): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    const entry = this.connections.get(peerId);
    if (!this.pairing || !entry || entry.info.status !== "connected") {
      this.callbacks.onStatusChanged("error", "Not connected to that device");
      return;
    }
    try {
      const payload = await buildExportPayload();
      const sealed = await sealPayload(this.pairing.key, { kind: "export", wire: SyncProtocol.encode(payload) });
      entry.conn.send(sealed);
      this.callbacks.onTransferProgress(sealed.length, sealed.length);
      this.callbacks.onStatusChanged("connected", "Data sent - the other device must accept it");
    } catch (err) {
      this.callbacks.onStatusChanged("error", `Send failed: ${(err as Error).message}`);
    }
  }

  private async handleIncomingData(conn: import("peerjs").DataConnection, raw: string): Promise<void> {
    if (!P2P_SYNC_ENABLED) return;
    // Authenticate first. Wrong key, tampering, replay, stale, oversize or a far-future
    // timestamp all return null here, before any payload parsing, and are dropped silently.
    const opened = await this.openSealed(raw);
    if (!opened || typeof opened !== "object" || (opened as { kind?: unknown }).kind !== "export") return;
    const wire = (opened as { wire?: unknown }).wire;
    if (typeof wire !== "string") return;
    try {
      const payload = SyncProtocol.decode(wire);
      // The export rides inside the sealed envelope as a wire string, so the
      // envelope's own ceiling check cannot see its timestamps. Check here,
      // before any offer exists.
      assertSaneTimestamps(payload);
      const summary = SyncProtocol.preview(wire);
      const previewSummary: SyncPreviewSummary = {
        senderName: this.pairedLabel,
        packCount: summary?.packCount ?? 0,
        progressCount: summary?.progressCount ?? 0,
        noteCount: summary?.noteCount ?? 0,
        annotationCount: summary?.annotationCount ?? 0,
        bookmarkCount: summary?.bookmarkCount ?? 0,
        settingsCount: summary?.settingsCount ?? 0,
        annotationsOmitted: summary?.annotationsOmitted ?? null,
      };
      const receivedAt = Date.now();
      this.callbacks.onIncomingRequest({
        peerId: conn.peer,
        label: this.pairedLabel,
        preview: previewSummary,
        receivedAt,
      });
      this.pending.set(conn.peer, { peerId: conn.peer, label: this.pairedLabel, payload, summary: previewSummary, receivedAt });
      this.callbacks.onStatusChanged("connected", `Sync offer from ${this.pairedLabel} - review to accept`);
    } catch (err) {
      this.callbacks.onStatusChanged("error", `Import failed: ${(err as Error).message}`);
    }
  }

  /** Merge the pending incoming payload from the given peer into local storage. */
  async acceptIncoming(peerId?: string): Promise<void> {
    // Default: accept the oldest pending offer.
    const targetPeer = peerId ?? this.pending.keys().next().value;
    if (!targetPeer) return;
    const pending = this.pending.get(targetPeer);
    if (!pending) return;
    this.pending.delete(targetPeer);
    this.callbacks.onStatusChanged("connected", "Received data - importing...");
    try {
      await mergePayloadIntoStorage(pending.payload);
      this.callbacks.onSyncComplete("p2p");
    } catch (err) {
      this.callbacks.onStatusChanged("error", `Import failed: ${(err as Error).message}`);
    }
  }

  /** Discard the pending incoming payload without importing. */
  rejectIncoming(peerId?: string): void {
    const targetPeer = peerId ?? this.pending.keys().next().value;
    if (!targetPeer) return;
    this.pending.delete(targetPeer);
    this.callbacks.onStatusChanged("connected", "Sync offer declined");
  }

  get hasPendingIncoming(): boolean {
    return this.pending.size > 0;
  }

  /** Snapshot of every pending offer — lets the UI render one card per peer. */
  get pendingIncomingList(): IncomingSyncRequest[] {
    const out: IncomingSyncRequest[] = [];
    for (const entry of this.pending.values()) {
      out.push({
        peerId: entry.peerId,
        label: this.connections.get(entry.peerId)?.info.label ?? entry.label,
        preview: entry.summary,
        receivedAt: entry.receivedAt,
      });
    }
    return out;
  }

  /* ── MQTT discovery ────────────────────────────────────────────────── */

  private async connectMQTT(): Promise<void> {
    const paho = await import("paho-mqtt");
    const client = new paho.Client("broker.emqx.io", 8084, "/mqtt", `osler-${this.localPeerId}-${Date.now()}`) as unknown as Record<string, unknown>;

    return new Promise<void>((resolve, reject) => {
      client.onConnectionLost = () => { this.discovering = false; };

      client.onMessageArrived = (msg: { destinationName: string; payloadString: string }) => {
        if (msg.destinationName !== `${this.roomHash}/presence`) return;
        void (async () => {
          const data = await this.openSealed(msg.payloadString) as { kind?: string; id?: string; peerJsId?: string } | null;
          if (!data || data.kind !== "presence") return;
          const { id, peerJsId } = data;
          if (typeof id !== "string" || typeof peerJsId !== "string") return;
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(peerJsId)) return;
          if (id === this.localPeerId) return;
          this.devices[id] = { id, name: this.pairedLabel, peerJsId, lastSeen: Date.now() };
          this.callbacks.onDevicesChanged(this.discoveredDevices);
        })();
      };

      (client as { connect: (opts: Record<string, unknown>) => void }).connect({
        useSSL: true,
        onSuccess: () => {
          this.mqttClient = client;
          (client as { subscribe: (topic: string) => void }).subscribe(`${this.roomHash}/presence`);
          resolve();
        },
        onFailure: (err: unknown) => reject(new Error(`MQTT: ${(err as { errorMessage: string }).errorMessage}`)),
        timeout: 5,
        keepAliveInterval: 20,
      });
    });
  }

  private broadcastPresence(): void {
    if (!this.mqttClient || !this.roomHash || !this.pairing) return;
    const key = this.pairing.key;
    const topic = `${this.roomHash}/presence`;
    void sealPayload(key, { kind: "presence", id: this.localPeerId, peerJsId: this.localPeerId })
      .then((sealed) => {
        try {
          (this.mqttClient as { send: (topic: string, payload: string) => void } | null)?.send(topic, sealed);
        } catch { }
      })
      .catch(() => { });
  }

  private pruneStaleDevices(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, device] of Object.entries(this.devices)) {
      if (now - device.lastSeen > 15000) {
        delete this.devices[id];
        changed = true;
      }
    }
    if (changed) {
      this.callbacks.onDevicesChanged(this.discoveredDevices);
    }
  }
}
