/**
 * Lightweight, non-blocking KV telemetry counters for keyless cap hits and per-server
 * tool usage (s1207).
 *
 * Follows the same batched waitUntil pattern as createKeylessCounter() in keyless.ts:
 *  - Zero latency on the request path (all KV reads/writes run inside ctx.waitUntil).
 *  - Probes (x-mcp-probe: 1) are excluded so synthetic health checks never skew counts.
 *  - Only bounded event labels, UTC dates (YYYY-MM-DD), and validated server slugs are
 *    persisted; never tokens, IP addresses, tool arguments, or user data.
 *  - KV failures are swallowed so telemetry never affects a tool response.
 */

export const TELEMETRY_PREFIX = "tel:v1:";
export const TELEMETRY_TTL_SECONDS = 31 * 86_400;
export const TELEMETRY_EVENTS = ["keyless_cap_hit", "keyless_call", "server_call"] as const;
export type TelemetryEvent = (typeof TELEMETRY_EVENTS)[number];

const TELEMETRY_MAP_MAX = 2000;
const SERVER_RE = /^[a-z][a-z0-9-]{0,63}$/;
const VALID_EVENTS = new Set<string>(TELEMETRY_EVENTS);

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

/** True when a request carries the synthetic probe marker. */
export function isProbeRequest(headers: Pick<Headers, "get"> | null | undefined): boolean {
  return headers?.get("x-mcp-probe") === "1";
}

/** Build a bounded daily KV key for aggregate or per-server telemetry. */
export function telemetryKey(event: TelemetryEvent, day: string, server?: string): string {
  return server ? `${TELEMETRY_PREFIX}${event}:${day}:${server}` : `${TELEMETRY_PREFIX}${event}:${day}`;
}

/**
 * Per-isolate non-blocking KV counter. Accumulates increments in memory and flushes
 * every `flushEvery` hits for a given key via waitUntil. Set flushEvery = 1 for
 * low-volume high-signal events (such as keyless_cap_hit) or a higher batch size for
 * high-volume keyless calls.
 */
export function createTelemetryCounter(flushEvery = 1) {
  const step = Math.max(1, Math.floor(flushEvery));
  const pending = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  function prune(day: string): void {
    if (pending.size < TELEMETRY_MAP_MAX) return;
    const token = `:${day}`;
    for (const key of pending.keys()) {
      if (!key.includes(token)) pending.delete(key);
    }
    if (pending.size >= TELEMETRY_MAP_MAX) pending.clear();
  }

  function bump(kv: KvLike, waitUntil: (p: Promise<unknown>) => void, key: string): void {
    const next = (pending.get(key) ?? 0) + 1;
    if (next >= step) {
      pending.delete(key);
      const prev = inFlight.get(key) ?? Promise.resolve();
      const task = prev.then(async () => {
        let cur = 0;
        try { cur = Number(await kv.get(key)) || 0; } catch { cur = 0; }
        await kv.put(key, String(cur + next), { expirationTtl: TELEMETRY_TTL_SECONDS });
      }).catch(() => {}).finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
      });
      inFlight.set(key, task);
      waitUntil(task);
    } else {
      pending.set(key, next);
    }
  }

  return {
    pending,
    record(
      kv: KvLike | null | undefined,
      waitUntil: (p: Promise<unknown>) => void,
      event: TelemetryEvent,
      server: string,
      headers?: Pick<Headers, "get"> | null,
      now = Date.now(),
    ): boolean {
      if (!kv || !VALID_EVENTS.has(event) || !SERVER_RE.test(server) || !Number.isFinite(now)) return false;
      if (isProbeRequest(headers)) return false;
      const day = new Date(now).toISOString().slice(0, 10);
      prune(day);
      bump(kv, waitUntil, telemetryKey(event, day, server));
      if (event === "keyless_cap_hit") {
        bump(kv, waitUntil, telemetryKey(event, day));
      }
      return true;
    },
  };
}
