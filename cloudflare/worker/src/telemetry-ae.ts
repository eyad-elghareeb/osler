// ---------------------------------------------------------------------------
// Optional Analytics Engine writer for client telemetry.
//
// D1 remains the source of truth for every admin analytics panel — this module
// is ADDITIVE. Enabling it gives paid instances a high-cardinality, write-only
// event stream without changing any read path, so the admin UI cannot break.
// A later stage can add a query path (Cloudflare API / Basin SQL) and move
// reads over; until then this is purely a parallel telemetry sink.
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

/** One data point per event. blobs carry the high-cardinality dimensions,
 *  doubles the numeric measure, indexes the low-cardinality filters. */
export function writeAeEvents(env: TelemetryEnv, events: readonly AeEvent[]): void {
  const ds = env.TELEMETRY_AE;
  if (!ds || events.length === 0) return;
  try {
    for (const e of events) {
      ds.writeDataPoint({
        blobs: [e.eventType ?? "", e.path ?? "", e.metricName ?? "", e.browser ?? "", e.device ?? "", e.connection ?? "", e.sessionId],
        doubles: [e.value ?? 0, e.createdAt],
        indexes: [e.eventType ?? "unknown"],
      });
    }
  } catch {
    // Telemetry must never fail an ingest request. D1 is unaffected.
  }
}
