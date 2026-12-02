/**
 * Lightweight, non-blocking telemetry counters for keyless cap hits and per-server
 * tool usage (remote/src/telemetry.ts, s1207).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TELEMETRY_PREFIX, TELEMETRY_TTL_SECONDS, createTelemetryCounter, isProbeRequest, telemetryKey,
} from "../src/telemetry.ts";

const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const T0 = Date.parse("2026-12-02T14:00:00.000Z");

function fakeKv() {
  const store = new Map();
  const puts = [];
  const kv = {
    store, puts, reads: 0, writes: 0, fail: false,
    async get(k) {
      kv.reads++;
      if (kv.fail) throw new Error("kv down");
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v, opts) {
      kv.writes++;
      if (kv.fail) throw new Error("kv down");
      store.set(k, v);
      puts.push({ k, v, opts });
    },
  };
  return kv;
}

function waiter() {
  const pending = [];
  return { pending, waitUntil: (p) => { pending.push(p); }, drain: () => Promise.all(pending.splice(0)) };
}

test("keyless_cap_hit writes both daily aggregate and per-server KV counters with 31-day TTL", async () => {
  const kv = fakeKv();
  const w = waiter();
  const c = createTelemetryCounter(1);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "price-tracker", new Headers(), T0), true);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "price-tracker", new Headers(), T0 + 1000), true);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "invoice", new Headers(), T0 + 2000), true);
  await w.drain();
  assert.equal(kv.store.get(`${TELEMETRY_PREFIX}keyless_cap_hit:2026-12-02`), "3");
  assert.equal(kv.store.get(`${TELEMETRY_PREFIX}keyless_cap_hit:2026-12-02:price-tracker`), "2");
  assert.equal(kv.store.get(`${TELEMETRY_PREFIX}keyless_cap_hit:2026-12-02:invoice`), "1");
  for (const p of kv.puts) {
    assert.equal(p.opts?.expirationTtl, TELEMETRY_TTL_SECONDS);
  }
});

test("per-server server_call and batched keyless_call counters flush on configured cadence", async () => {
  const kv = fakeKv();
  const w = waiter();
  const serverCounter = createTelemetryCounter(1);
  const keylessCounter = createTelemetryCounter(5);

  assert.equal(serverCounter.record(kv, w.waitUntil, "server_call", "invoice", new Headers(), T0), true);
  await w.drain();
  assert.equal(kv.store.get("tel:v1:server_call:2026-12-02:invoice"), "1");
  assert.equal(kv.store.has("tel:v1:server_call:2026-12-02"), false, "server_call writes per-server key only");

  for (let i = 0; i < 4; i++) {
    assert.equal(keylessCounter.record(kv, w.waitUntil, "keyless_call", "price-tracker", new Headers(), T0 + i), true);
  }
  await w.drain();
  assert.equal(kv.store.has("tel:v1:keyless_call:2026-12-02:price-tracker"), false, "below batch threshold writes nothing");

  assert.equal(keylessCounter.record(kv, w.waitUntil, "keyless_call", "price-tracker", new Headers(), T0 + 5), true);
  await w.drain();
  assert.equal(kv.store.get("tel:v1:keyless_call:2026-12-02:price-tracker"), "5");
});

test("probes carrying x-mcp-probe: 1 are excluded and perform zero KV operations", async () => {
  const kv = fakeKv();
  const w = waiter();
  const c = createTelemetryCounter(1);
  const probeHeaders = new Headers({ "x-mcp-probe": "1" });
  assert.equal(isProbeRequest(probeHeaders), true);
  assert.equal(isProbeRequest(new Headers()), false);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "invoice", probeHeaders, T0), false);
  assert.equal(c.record(kv, w.waitUntil, "server_call", "invoice", probeHeaders, T0), false);
  await w.drain();
  assert.equal(kv.reads, 0);
  assert.equal(kv.writes, 0);
});

test("invalid server slugs, unknown events, missing KV, or non-finite timestamps are ignored safely", async () => {
  const kv = fakeKv();
  const w = waiter();
  const c = createTelemetryCounter(1);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "BAD/SERVER", new Headers(), T0), false);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "*", new Headers(), T0), false);
  assert.equal(c.record(kv, w.waitUntil, "unknown_event", "invoice", new Headers(), T0), false);
  assert.equal(c.record(null, w.waitUntil, "keyless_cap_hit", "invoice", new Headers(), T0), false);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "invoice", new Headers(), Number.NaN), false);
  await w.drain();
  assert.equal(kv.writes, 0);
});

test("KV failures are swallowed inside waitUntil and never throw on the request path", async () => {
  const kv = fakeKv();
  kv.fail = true;
  const w = waiter();
  const c = createTelemetryCounter(1);
  assert.equal(c.record(kv, w.waitUntil, "keyless_cap_hit", "price-tracker", new Headers(), T0), true);
  await w.drain();
  assert.equal(kv.store.size, 0);
});

test("telemetryKey builds predictable daily aggregate and per-server keys", () => {
  assert.equal(telemetryKey("keyless_cap_hit", "2026-12-02"), "tel:v1:keyless_cap_hit:2026-12-02");
  assert.equal(telemetryKey("keyless_cap_hit", "2026-12-02", "invoice"), "tel:v1:keyless_cap_hit:2026-12-02:invoice");
  assert.equal(telemetryKey("server_call", "2026-12-02", "quotes"), "tel:v1:server_call:2026-12-02:quotes");
});

test("handler wiring: remote/src/index.ts wires keyless_cap_hit, keyless_call, and server_call non-blockingly", () => {
  assert.ok(src.includes('import { createTelemetryCounter } from "./telemetry.js";'));
  assert.ok(src.includes('TELEMETRY_CAP.record(env.REMOTE_DATA, (p) => ctx.waitUntil(p), "keyless_cap_hit", product, req.headers);'));
  assert.ok(src.includes('TELEMETRY_KEYLESS_CALLS.record(env.REMOTE_DATA, (p) => ctx.waitUntil(p), "keyless_call", product, req.headers);'));
  assert.ok(src.includes('TELEMETRY_SERVER_CALLS.record(env.REMOTE_DATA, (p) => ctx.waitUntil(p), "server_call", product, req.headers, observedAt);'));
});
