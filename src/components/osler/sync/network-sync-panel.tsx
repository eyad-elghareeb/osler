"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import {
  Wifi,
  Smartphone,
  Loader2,
  Check,
  AlertTriangle,
  Radio,
  RefreshCw,
  ArrowRight,
  QrCode,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  NetworkTransport,
  QRSync,
  type ConnectionInfo,
  type ConnectionStatus,
  type DiscoveredDevice,
  type IncomingSyncRequest,
} from "@/lib/osler/sync";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { P2P_SYNC_ENABLED } from "@/lib/osler/sync/p2p-guard";
import { NetworkInfoBadge } from "./network-info-badge";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";

export function NetworkSyncPanel() {
  // Inert while P2P is off (see p2p-guard.ts): no transport is constructed and
  // nothing renders, so there is no entry point to half-work.
  if (!P2P_SYNC_ENABLED) return null;
  return <NetworkSyncPanelInner />;
}

function NetworkSyncPanelInner() {
  const { t } = useI18n();
  const [transport, setTransport] = React.useState<NetworkTransport | null>(null);
  const [devices, setDevices] = React.useState<DiscoveredDevice[]>([]);
  const [status, setStatus] = React.useState<ConnectionStatus>("idle");
  const [statusMsg, setStatusMsg] = React.useState("");
  const [pairingCode, setPairingCode] = React.useState<string | null>(null);
  const [qrUrl, setQrUrl] = React.useState("");
  const [connections, setConnections] = React.useState<ConnectionInfo[]>([]);
  const [peerId, setPeerId] = React.useState("");
  const [codeInput, setCodeInput] = React.useState("");
  const [incoming, setIncoming] = React.useState<IncomingSyncRequest[]>([]);

  React.useEffect(() => {
    const tr = new NetworkTransport({
      onStatusChanged: (s, m) => {
        setStatus(s);
        setStatusMsg(m);
      },
      onSyncComplete: () => {
        setStatusMsg(t("sync.network.complete"));
        setStatus("connected");
      },
      onTransferProgress: () => {},
      onPeerId: (id) => setPeerId(id),
      onConnectionsChanged: (c) => setConnections([...c]),
      onDevicesChanged: (d) => setDevices([...d]),
      onRoomId: () => {},
      onPairingChanged: (secret) => setPairingCode(secret),
      onIncomingRequest: (req) => {
        haptic("warning");
        setIncoming((prev) => {
          // Replace any previous offer from the same peer (a resent payload
          // supersedes the older one), then append so each peer gets a card.
          const filtered = prev.filter((p) => p.peerId !== req.peerId);
          return [...filtered, req];
        });
      },
    });
    setTransport(tr);
    return () => {
      tr.stop();
    };
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    if (!pairingCode) {
      setQrUrl("");
      return;
    }
    QRSync.generateQrDataUrl(`osler-pair:${pairingCode}`, { width: 220, margin: 1 })
      .then((url) => { if (!cancelled) setQrUrl(url); })
      .catch(() => { if (!cancelled) setQrUrl(""); });
    return () => { cancelled = true; };
  }, [pairingCode]);

  const handleCreatePairing = () => {
    if (transport) {
      haptic("medium");
      void transport.createPairing();
    }
  };

  const handleUnpair = () => {
    if (transport) {
      haptic("warning");
      transport.unpair();
    }
  };

  const handleSend = (peer: string) => {
    if (transport) {
      haptic("light");
      void transport.sendTo(peer);
    }
  };

  const handleStart = () => {
    if (transport) {
      haptic("medium");
      transport.start();
    }
  };

  const handleStop = () => {
    if (transport) {
      haptic("warning");
      transport.stop();
    }
  };

  const handleEnterCode = () => {
    const code = codeInput.trim();
    if (transport && code) {
      haptic("light");
      void transport.enterPairing(code);
      setCodeInput("");
    }
  };

  const handleConnect = (deviceId: string) => {
    if (transport) {
      haptic("light");
      transport.connectToDevice(deviceId);
    }
  };

  const statusColor = {
    idle: "text-muted-foreground",
    discovering: "text-primary",
    connecting: "text-warning",
    connected: "text-success",
    error: "text-destructive",
  }[status];

  const statusIcon = {
    idle: <Wifi className="size-4" />,
    discovering: <Loader2 className="size-4 animate-spin" />,
    connecting: <Radio className="size-4 animate-pulse" />,
    connected: <Check className="size-4" />,
    error: <AlertTriangle className="size-4" />,
  }[status];

  const transportReady = !!(transport && peerId && status !== "idle" && status !== "error");

  return (
    <div className="space-y-4">
      {/* Status card */}
      <Card className="p-5">
        <div className="flex items-start gap-4">
          <div
            className={cn(
              "size-10 rounded-lg flex items-center justify-center shrink-0",
              statusColor,
              "bg-card border border-border",
            )}
          >
            {statusIcon}
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-semibold mb-1">{t("sync.network.title")}</h3>
            <p className="text-xs text-muted-foreground mb-3">{t("sync.network.desc")}</p>

            <div className={cn("text-xs font-medium mb-2 flex items-center gap-2", statusColor)}>
              {statusIcon}
              <span>
                {statusMsg ||
                  (status === "idle" ? t("sync.network.idle") : t("sync.network.connected"))}
              </span>
            </div>

            {/* Live network info from the Network Information API.
                This replaces the bare "Room: X" line with a richer view
                showing Wi-Fi / cellular, effective type (2g/3g/4g),
                downlink speed, RTT, and Data Saver state. The peer ID
                and room ID are still shown below as a secondary line so
                the manual-connect flow keeps working. */}
            <div className="mb-3">
              <NetworkInfoBadge />
            </div>

            <div className="flex gap-2">
              {status === "idle" || status === "error" ? (
                <Button size="sm" variant="default" className="h-8 text-xs" onClick={handleStart}>
                  <Radio className="size-3 me-1.5" /> {t("sync.network.startDiscovery")}
                </Button>
              ) : (
                <Button size="sm" variant="outline" className="h-8 text-xs" onClick={handleStop}>
                  <RefreshCw className="size-3 me-1.5" /> {t("sync.network.stop")}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* Incoming sync offer(s) — one card per peer. Nothing is merged until
          the user accepts; multiple peers can push concurrently without
          clobbering each other. */}
      <AnimatePresence>
        {incoming.map((req) => (
          <Motion.div
            key={req.peerId}
            initial={{ opacity: 0, y: 8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6 }}
            transition={MOTION_TRANSITION.quick}
          >
            <Card className="p-5 border-warning/40 bg-warning/5">
              <div className="flex items-start gap-4">
                <div className="size-10 rounded-lg flex items-center justify-center shrink-0 bg-warning/15 text-warning">
                  <AlertTriangle className="size-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-semibold mb-1">{t("sync.network.incomingTitle")}</h3>
                  <p className="text-xs text-muted-foreground mb-1">
                    {t("sync.network.incomingFrom", { name: req.preview.senderName })}
                  </p>
                  <p className="text-xs text-muted-foreground mb-1">
                    {t("sync.network.incomingSummary", {
                      packs: req.preview.packCount,
                      progress: req.preview.progressCount,
                    })}
                  </p>
                  {(req.preview.noteCount + req.preview.annotationCount + req.preview.bookmarkCount + req.preview.settingsCount) > 0 && (
                    <p className="text-xs text-muted-foreground mb-1">
                      {t("sync.network.incomingAlso", {
                        notes: req.preview.noteCount,
                        annotations: req.preview.annotationCount,
                        bookmarks: req.preview.bookmarkCount,
                        settings: req.preview.settingsCount,
                      })}
                    </p>
                  )}
                  {req.preview.annotationsOmitted !== null && (
                    <p className="text-xs text-warning mb-1">
                      {t("sync.network.incomingAnnotationsOmitted", { n: req.preview.annotationsOmitted })}
                    </p>
                  )}
                  {(() => {
                    const ageSec = Math.max(0, Math.floor((Date.now() - req.receivedAt) / 1000));
                    const age = ageSec < 60
                      ? t("dash.timeAgo.justNow")
                      : ageSec < 3600
                        ? t("dash.timeAgo.minutes", { n: Math.floor(ageSec / 60) })
                        : ageSec < 86400
                          ? t("dash.timeAgo.hours", { n: Math.floor(ageSec / 3600) })
                          : t("dash.timeAgo.days", { n: Math.floor(ageSec / 86400) });
                    return <p className="text-2xs text-muted-foreground mb-3">{age}</p>;
                  })()}
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      className="h-8 text-xs"
                      onClick={() => {
                        haptic("success");
                        transport?.acceptIncoming(req.peerId);
                        setIncoming((prev) => prev.filter((p) => p.peerId !== req.peerId));
                      }}
                    >
                      <Check className="size-3 me-1.5" /> {t("sync.network.accept")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 text-xs"
                      onClick={() => {
                        haptic("light");
                        transport?.rejectIncoming(req.peerId);
                        setIncoming((prev) => prev.filter((p) => p.peerId !== req.peerId));
                      }}
                    >
                      {t("sync.network.decline")}
                    </Button>
                  </div>
                </div>
              </div>
            </Card>
          </Motion.div>
        ))}
      </AnimatePresence>

      {/* Pairing: a 160-bit secret generated on one device, entered on the other.
          The broker topic and the encryption key are derived from it. */}
      <Card className="p-4">
        <div className="flex items-center gap-2 mb-2">
          <Radio className="size-3.5 text-primary" />
          <span className="text-xs font-semibold">{t("sync.network.pair.title")}</span>
        </div>
        {pairingCode ? (
          <div className="space-y-3">
            <p className="text-2xs text-muted-foreground">{t("sync.network.pair.hint")}</p>
            <div className="flex items-center gap-4">
              {qrUrl && (
                // img-eager-ok: paints with the first frame, so it cannot wait for a scroll
                <img src={qrUrl} alt={t("sync.network.pair.qrAlt")} className="size-28 rounded bg-white p-1" decoding="async" />
              )}
              <span className="font-[var(--font-code)] text-sm font-bold tracking-widest text-primary select-all break-all">
                {pairingCode.match(/.{1,4}/g)?.join(" ")}
              </span>
            </div>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={handleUnpair}>
              {t("sync.network.pair.unpair")}
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">{t("sync.network.pair.startHint")}</p>
            <Button size="sm" variant="default" className="h-8 text-xs" onClick={handleCreatePairing}>
              {t("sync.network.pair.create")}
            </Button>
            <div className="flex gap-2">
              <Input
                placeholder={t("sync.network.pair.placeholder")}
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                className="h-9 text-xs font-[var(--font-code)] uppercase"
                maxLength={40}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleEnterCode();
                }}
              />
              <Button
                size="sm"
                variant="outline"
                className="h-9 text-xs shrink-0"
                onClick={handleEnterCode}
                disabled={!codeInput.trim() || status === "connecting"}
              >
                {t("sync.network.pair.enter")}
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Device list — discovered via MQTT */}
      {devices.length > 0 && (
        <Card className="p-4">
          <h4 className="text-xs font-semibold text-muted-foreground mb-3 flex items-center gap-2">
            <Smartphone className="size-3.5" />
            {t("sync.network.devices", { n: devices.length })}
          </h4>
          <div className="space-y-2">
            {devices.map((device) => {
              const connected = connections.some(
                (c) => c.peerId === device.peerJsId && c.status === "connected",
              );
              return (
                <div
                  key={device.id}
                  className="flex items-center justify-between p-3 rounded-lg border border-border bg-card hover:border-primary/40 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="size-8 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0 text-xs font-bold">
                      {device.name.charAt(0)}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium truncate">{device.name}</div>
                      <div className="text-2xs text-muted-foreground">
                        {Math.max(0, Math.round((Date.now() - device.lastSeen) / 1000))}s ago
                      </div>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={connected ? "secondary" : "outline"}
                    className="h-7 text-xs shrink-0"
                    onClick={() => handleConnect(device.id)}
                    disabled={status === "connecting" || connected}
                  >
                    {connected ? (
                      <>
                        <Check className="size-3 me-1.5" /> {t("sync.network.connected")}
                      </>
                    ) : (
                      t("sync.network.sync")
                    )}
                  </Button>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* Active connections */}
      {connections.length > 0 && (
        <Card className="p-4">
          <h4 className="text-xs font-semibold text-muted-foreground mb-3 flex items-center gap-2">
            <Check className="size-3.5 text-success" />
            {t("sync.network.activeConnections", { n: connections.length })}
          </h4>
          <div className="space-y-2">
            {connections.map((c) => (
              <div
                key={c.peerId}
                className="flex items-center justify-between p-2.5 rounded-lg border border-border bg-card"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div
                    className={cn(
                      "size-2 rounded-full shrink-0",
                      c.status === "connected"
                        ? "bg-success"
                        : c.status === "connecting"
                          ? "bg-warning"
                          : "bg-muted-foreground",
                    )}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate">{c.label}</div>
                    <div className="text-2xs text-muted-foreground">{c.status}</div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs shrink-0"
                  disabled={c.status !== "connected"}
                  onClick={() => handleSend(c.peerId)}
                >
                  {t("sync.network.pair.send")}
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Empty state — manual connect */}
      {transportReady && devices.length === 0 && connections.length === 0 && (
        <Card className="p-5 border-dashed">
          <div className="text-center text-sm text-muted-foreground">
            <QrCode className="size-7 mx-auto mb-2 opacity-40" />
            <p>{t("sync.network.noDevices")}</p>
            <p className="text-xs mt-1">{t("sync.network.scanning")}</p>
          </div>

        </Card>
      )}
    </div>
  );
}
