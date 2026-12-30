#!/usr/bin/env node
// Minimal Osler webhook receiver: verifies the HMAC signature over
// "<timestamp>.<rawBody>" with the secret shown once at webhook creation.
// Run: OSLER_WEBHOOK_SECRET=... node receiver.mjs   (listens on :8788)
// Expose it over public HTTPS (your own host / tunnel) and paste that URL
// into Settings -> Plugins -> your plugin -> Webhooks.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.OSLER_WEBHOOK_SECRET;
if (!secret) { console.error("set OSLER_WEBHOOK_SECRET"); process.exit(2); }

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const timestamp = req.headers["x-osler-timestamp"] ?? "";
    const given = String(req.headers["x-osler-signature"] ?? "").replace(/^sha256=/, "");
    const expected = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("base64url");
    const ok = given.length === expected.length
      && timingSafeEqual(Buffer.from(given), Buffer.from(expected))
      && Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
    if (!ok) { res.writeHead(401).end("bad signature"); return; }
    const body = JSON.parse(raw);
    console.log(req.headers["x-osler-event"], body.id, body.data);
    // TODO: your logic. Answer 2xx fast; Osler retries non-2xx up to 5 times.
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
}).listen(8788, () => console.log("listening on http://127.0.0.1:8788"));
