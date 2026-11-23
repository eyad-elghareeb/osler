// ---------------------------------------------------------------------------
// Optional Analytics Engine writer for client telemetry.
//
// D1 remains the authoritative store for counters, study progress and the
// permanent rollups. This dataset powers event-derived admin analytics when
// `worker.analytics.readFrom` is set to "analytics-engine" (see ae-analytics.ts).
// Every read has a D1 fallback, so an AE outage cannot break the admin UI.
//
// Free plan: no binding and the default-off flag mean zero behaviour change.
// ---------------------------------------------------------------------------

import { readConfigForRequest } from "./caching";

export interface TelemetryEnv {
  TELEMETRY_AE?: AnalyticsEngineDataset;
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
}

export interface AeEvent {
  /** Sanitizers may return null when a field is absent/invalid; AE blobs
   *  accept null, so keep the raw shape and coerce only in writeAeEvents. */
  eventType: string | null;
  path: string | null;
  metricName: string | null;
  value: number | null;
  browser: string | null;
  device: string | null;
  connection: string | null;
  /** Scrubbed detail string (JSON for js_error/web_vital CLS) — blob7. */
  detail: string | null;
  createdAt: number;
  sessionId: string;
}

/** Read the opt-in flag from the admin config (`worker.telemetry.analyticsEngine`).
 *  Defaults to false so an unconfigured instance never emits AE points. */
export async function telemetryAnalyticsEnabled(env: TelemetryEnv): Promise<boolean> {
  if (!env.TELEMETRY_AE) return false;
  try {
    const cfg = await readConfigForRequest<{ worker?: { telemetry?: { analyticsEngine?: unknown } } }>(env);
    return cfg?.worker?.telemetry?.analyticsEngine === true;
  } catch {
    return false;
  }
}

/** One data point per event. blobs carry the grouped dimensions, doubles the
 *  numeric measures, and the single index carries the high-cardinality session
 *  id (also the sampling key). Column order must match ae-analytics.ts. */
export function writeAeEvents(env: TelemetryEnv, events: readonly AeEvent[]): void {
  const ds = env.TELEMETRY_AE;
  if (!ds || events.length === 0) return;
  try {
    for (const e of events) {
      ds.writeDataPoint({
        blobs: [e.eventType ?? "", e.path ?? "", e.metricName ?? "", e.browser ?? "", e.device ?? "", e.connection ?? "", e.detail ?? "", e.sessionId],
        doubles: [e.value ?? 0, e.createdAt],
        // Session id is high-cardinality → index (also the sampling key, so a
        // chatty tab cannot distort other tabs' counts).
        indexes: [e.sessionId],
      });
    }
  } catch {
    // Telemetry must never fail an ingest request. D1 is unaffected.
  }
}
