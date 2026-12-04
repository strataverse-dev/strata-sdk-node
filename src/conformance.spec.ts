import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { init, type StrataOptions } from "./index";
import { isActorSampled, isSampled } from "./sampling";
import { logStream } from "./stream";

/** The cases every SDK passes (`conformance//conformance`), against a fake ingestion. */
type Context = { traceId: string; spanId: string };

interface Case {
  name: string;
  options?: Partial<StrataOptions>;
  responses?: { status: number; headers?: Record<string, string> }[];
  log?: { level: "info" | "error" | "warn"; message: string; service?: string; attributes?: Record<string, unknown>; context?: Context; timestamp?: string; repeat?: number; padBytes?: number; padFields?: number }[];
  track?: { event: string; actor?: string; properties?: Record<string, unknown>; id?: string; timestamp?: string; context?: Context; traceId?: string; repeat?: number; padBytes?: number; padFields?: number }[];
  /** Lines a logger writes (pino's JSON), in place of `track` and `log`. */
  loggerLines?: Record<string, unknown>[];
  sampling?: { traceId: string; rate: number; sampled: boolean; traceState?: string }[];
  eventSampling?: { actor: string; rate: number; sampled: boolean }[];
  expect: { requests: number; batchSizes: number[]; sent: number; dropped: number; messages?: string[]; names?: string[]; sameIdsAcrossRequests?: boolean; first?: Record<string, unknown>; items?: Record<string, unknown>[]; resource?: unknown; record?: Record<string, unknown> };
}

const folder = join(import.meta.dir, "../conformance");
let received: { path: string; authorization: string | null; events: any[]; body: any }[] = [];
let answers: Case["responses"] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const raw = new Uint8Array(await request.arrayBuffer());
      const text = new TextDecoder().decode(request.headers.get("content-encoding") === "gzip" ? gunzipSync(raw) : raw);
      const sent = JSON.parse(text);
      received.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), events: sent.events ?? linesOf(sent), body: sent });
      const answer = answers!.shift() ?? { status: 202 };
      return new Response("{}", { status: answer.status, headers: answer.headers });
    },
  });
});
afterAll(() => server.stop(true));

/** OpenTelemetry's `AnyValue` back to a plain value. */
const plain = (value: any): unknown => {
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("boolValue" in value) return value.boolValue;
  if (value.arrayValue) return value.arrayValue.values.map(plain);
  if (value.kvlistValue) return pairs(value.kvlistValue.values);
  return null;
};
const pairs = (list: { key: string; value: unknown }[] = []) => Object.fromEntries(list.map((item) => [item.key, plain(item.value)]));

/** The records of an `ExportLogsServiceRequest`, as the cases name a line's fields. */
const linesOf = (request: any) =>
  request.resourceLogs.flatMap((group: any) =>
    group.scopeLogs.flatMap((scope: any) =>
      scope.logRecords.map((record: any) => {
        const { "log.record.uid": id, ...attributes } = pairs(record.attributes);
        return {
          id,
          timestamp: new Date(Number(BigInt(record.timeUnixNano) / 1_000_000n)).toISOString(),
          level: record.severityText.toLowerCase(),
          message: record.body.stringValue,
          service: pairs(group.resource.attributes)["service.name"],
          attributes,
          trace_id: record.traceId,
          span_id: record.spanId,
        };
      }),
    ),
  );

/** What `@opentelemetry/api` would have registered, with this span active. */
const withSpan = (context: Context | undefined, run: () => void) => {
  const key = Symbol.for("opentelemetry.js.api.1");
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const before = globals[key];
  if (context) globals[key] = { context: { active: () => ({ getValue: (name: symbol) => (name === Symbol.for("OpenTelemetry Context Key SPAN") ? { spanContext: () => context } : undefined) }) } };
  try {
    run();
  } finally {
    globals[key] = before;
  }
};

describe("conformance with conformance/", () => {
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
    const current = JSON.parse(readFileSync(join(folder, file), "utf8")) as Case;
    test(current.name, async () => {
      // `traceState` is what the server reads: its own tests check it
      if (current.sampling) {
        for (const item of current.sampling) expect([item.traceId, item.rate, isSampled(item.traceId, item.rate)]).toEqual([item.traceId, item.rate, item.sampled]);
        return;
      }
      if (current.eventSampling) {
        for (const item of current.eventSampling) expect([item.actor, item.rate, isActorSampled(item.actor, item.rate)]).toEqual([item.actor, item.rate, item.sampled]);
        return;
      }
      received = [];
      answers = [...(current.responses ?? [])];
      const options = { key: "smk_live_test", endpoint: `http://localhost:${server.port}/`, flushIntervalMs: 60_000, retryBaseMs: 1, ...current.options };
      const stream = current.loggerLines ? logStream(options) : null;
      const strata = stream?.strata ?? init(options);
      const padded = (item: { padBytes?: number; padFields?: number }) => (item.padBytes ? Object.fromEntries(Array.from({ length: item.padFields ?? 1 }, (_, field) => [`pad${field}`, "x".repeat(item.padBytes!)])) : undefined);
      for (const item of current.log ?? []) {
        withSpan(item.context, () => {
          for (let index = 0; index < (item.repeat ?? 1); index += 1) strata.log[item.level](item.message, padded(item) ?? item.attributes, { service: item.service, timestamp: item.timestamp });
        });
      }
      for (const item of current.track ?? []) {
        withSpan(item.context, () => {
          for (let index = 0; index < (item.repeat ?? 1); index += 1) {
            strata.track(item.event, padded(item) ?? item.properties, { actor: item.actor, id: item.id, timestamp: item.timestamp, traceId: item.traceId });
          }
        });
      }
      if (stream) await new Promise<void>((resolve) => stream.end(current.loggerLines!.map((line) => JSON.stringify(line)).join("\n"), () => resolve()));
      await strata.shutdown();

      expect(received.length).toBe(current.expect.requests);
      expect(received.map((request) => request.events.length)).toEqual(current.expect.batchSizes);
      expect(strata.stats).toEqual({ queued: 0, sent: current.expect.sent, dropped: current.expect.dropped });
      for (const request of received) {
        expect(request.path).toBe(current.log || current.loggerLines ? "/v1/logs" : "/v1/events");
        expect(request.authorization).toBe("Bearer smk_live_test");
        for (const event of request.events) {
          expect(event.id).toBeString();
          expect(Number.isNaN(Date.parse(event.timestamp))).toBe(false);
        }
      }
      if (current.expect.messages) expect(received.flatMap((request) => request.events.map((line) => line.message))).toEqual(current.expect.messages);
      if (current.expect.names) expect(received.flatMap((request) => request.events.map((event) => event.name))).toEqual(current.expect.names);
      if (current.expect.first) expect(received[0]!.events[0]).toMatchObject(current.expect.first);
      if (current.expect.items) {
        const items = received.flatMap((request) => request.events);
        expect(items.length).toBe(current.expect.items.length);
        // null: the field is not there
        current.expect.items.forEach((fields, index) => {
          for (const [name, value] of Object.entries(fields)) expect([index, name, items[index][name]]).toEqual([index, name, value === null ? undefined : value]);
        });
      }
      if (current.expect.resource) expect(received[0]!.body.resourceLogs[0].resource).toEqual(current.expect.resource);
      if (current.expect.record) {
        // the line's id comes last, and is the only thing the case can't know
        const record = received[0]!.body.resourceLogs[0].scopeLogs[0].logRecords[0];
        expect(record.attributes.at(-1).key).toBe("log.record.uid");
        expect({ ...record, attributes: record.attributes.slice(0, -1) }).toEqual(current.expect.record);
      }
      if (current.expect.sameIdsAcrossRequests) expect(new Set(received.map((request) => request.events.map((event) => event.id).join())).size).toBe(1);
    });
  }
});

describe("the client", () => {
  test("sends by itself after the interval and when a batch fills", async () => {
    received = [];
    answers = [];
    const strata = init({ key: "k", endpoint: `http://localhost:${server.port}`, flushIntervalMs: 10 });
    strata.track("a", { plan: "pro" }, { actor: 7 });
    await Bun.sleep(80);
    expect(received[0]!.events[0]).toMatchObject({ name: "a", actor: "7", properties: { plan: "pro" } });
    await strata.shutdown();
  });

  test("never throws, and tells what was lost", async () => {
    const lost: number[] = [];
    const strata = init({ key: "k", endpoint: "http://127.0.0.1:1", maxRetries: 0, onError: (error) => lost.push(error.lost) });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => strata.track("a", circular)).not.toThrow();
    strata.track("b");
    await strata.shutdown();
    strata.track("c");
    expect(lost).toEqual([1, 1, 1]);
  });

  test("asks for a key and an address, unless disabled", () => {
    expect(() => init({ key: "", endpoint: "" })).toThrow();
    expect(() => init({ key: "", endpoint: "", disabled: true })).not.toThrow();
  });
});

describe("the loggers", () => {
  test("the stream sends pino's and winston's lines with their level and attributes", async () => {
    received = [];
    answers = [];
    const stream = logStream({ key: "k", endpoint: `http://localhost:${server.port}`, service: "api", flushIntervalMs: 60_000 });
    stream.write(`{"level":50,"time":${Date.now()},"pid":1,"hostname":"a1","msg":"payment failed","order":8412}\n{"level":"warning","mess`);
    stream.write(`age":"slow"}\n`);
    stream.write("not json\n");
    await new Promise<void>((resolve) => stream.end(() => resolve()));
    expect(received.map((request) => request.path)).toEqual(["/v1/logs"]);
    expect(received[0]!.events).toMatchObject([
      { level: "error", message: "payment failed", service: "api", attributes: { order: 8412, host: { name: "a1" } } },
      { level: "warn", message: "slow" },
      { level: "info", message: "not json" },
    ]);
    expect(stream.strata.stats).toEqual({ queued: 0, sent: 3, dropped: 0 });
  });
});
