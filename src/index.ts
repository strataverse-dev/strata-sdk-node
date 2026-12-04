/**
 * `@strataverse/sdk`: queues the application's events and log lines and sends them to Strata in batches. No dependencies:
 * `fetch`, `CompressionStream` and timers (Node 18+, Bun, Deno and edge runtimes). The behaviour is the one of `conformance/`.
 * Events go in Strata's format to `/v1/events`; log lines as OpenTelemetry's OTLP/HTTP to `/v1/logs`. With
 * OpenTelemetry running in the application, both carry the active trace. Traces and metrics are sent by OpenTelemetry.
 * 🔒 The key is a server's secret: never ship it to a browser.
 */
import { logRecordText, logsRequest, resourceHead, RESOURCE_TAIL, type LogLevel } from "./otlp";
import { isActorSampled, isSampled, rateOf } from "./sampling";
import { activeTrace, unobserved } from "./trace";

export type { LogLevel } from "./otlp";
export type { TraceContext } from "./trace";

export interface StrataOptions {
  /** The source's key (`smk_live_…`); without it, `STRATA_INGEST_KEY`. */
  key?: string;
  /** The ingestion's address, as an observatory's settings show it, under Sources; without it, `STRATA_INGEST_URL`. */
  endpoint?: string;
  /** The share of the log lines of each level that is sent (0 to 1); a level not listed is sent whole. */
  logs?: { sample?: Partial<Record<LogLevel, number>> };
  /** The share of each event (by name) that is sent, chosen by its `actor`; a name not listed is sent whole. */
  events?: { sample?: Record<string, number> };
  /** The name of this application in its log lines (a line may say another). */
  service?: string;
  flushIntervalMs?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  maxQueue?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  timeoutMs?: number;
  gzip?: boolean;
  /** Logs what happens. */
  debug?: boolean;
  /** Nothing is queued or sent (tests, local development). */
  disabled?: boolean;
  /** Events or log lines that were lost, and why. */
  onError?(error: StrataError): void;
  /** In place of the global `fetch`. */
  fetch?: typeof fetch;
}

export interface TrackOptions {
  /** Who did it, in your terms (a customer id): what distinct counts and funnels follow. */
  actor?: string | number;
  timestamp?: Date | string | number;
  /** Your own id of the event; one is made when there is none. */
  id?: string;
  /** The trace this happened in (32 hex characters). Without it, the active span of OpenTelemetry, if there is one. */
  traceId?: string;
  spanId?: string;
}

export interface LogOptions {
  service?: string;
  timestamp?: Date | string | number;
  traceId?: string;
  spanId?: string;
}

type LogCall = (message: string, attributes?: Record<string, unknown>, options?: LogOptions) => void;

/** `strata.log.error("payment failed", { order: 8412 })`: queues a log line. Never throws and never waits. */
export type StrataLogger = Record<LogLevel, LogCall>;

export interface StrataStats {
  queued: number;
  sent: number;
  dropped: number;
}

export class StrataError extends Error {
  constructor(
    message: string,
    /** How many events or log lines were lost. */
    readonly lost: number,
    readonly status?: number,
  ) {
    super(message);
    this.name = "StrataError";
  }
}

const EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_EVENT_BYTES = 32 * 1024;
const MAX_BATCH_EVENTS = 500;
const LOG_LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
/** A longer message is cut (the ingestion would cut it too). */
const MAX_MESSAGE_CHARS = 16 * 1024;
const GZIP_FROM_BYTES = 1024;

const encoder = new TextEncoder();

/** The trace of a call: the ids given, or else the active span's (never half of each). */
const traceIds = (given: { traceId?: string; spanId?: string }): { traceId?: string; spanId?: string } => (given.traceId || given.spanId ? given : (activeTrace() ?? {}));

/** UUID v7: ordered by the moment it was made. */
const uuid = () => {
  const bytes = new Uint8Array(16);
  const random = (globalThis as { crypto?: { getRandomValues?(array: Uint8Array): void } }).crypto;
  if (random?.getRandomValues) random.getRandomValues(bytes);
  else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  let time = Date.now();
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const compress = async (text: string): Promise<Uint8Array | null> => {
  if (typeof CompressionStream === "undefined") return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/** A timer that does not keep the process alive. */
const later = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms) as unknown as { unref?(): void };
  timer.unref?.();
  return timer as unknown as ReturnType<typeof setTimeout>;
};

type Process = { on(event: string, run: () => void): void; off(event: string, run: () => void): void };

type Optional = "onError" | "fetch" | "service" | "logs" | "events";
type Settings = Required<Omit<StrataOptions, Optional>> & Pick<StrataOptions, Optional>;

/** An item of a queue: already as JSON (so a batch is cut by its real size), and the log lines' service. */
interface Item {
  text: string;
  group: string;
}

/** How a queue's items become a request. */
interface Shape {
  path: string;
  noun: string;
  /** The bytes of a request with nothing in it, and what a group adds around its items. */
  empty: string;
  wrapper(group: string): string;
  request(items: Item[]): string;
}

const EVENTS: Shape = { path: "/v1/events", noun: "events", empty: '{"events":[]}', wrapper: () => "", request: (items) => `{"events":[${items.map((item) => item.text).join(",")}]}` };
const LOGS: Shape = { path: "/v1/logs", noun: "log lines", empty: '{"resourceLogs":[]}', wrapper: (service) => `${resourceHead(service)}${RESOURCE_TAIL},`, request: logsRequest };

const environment = (name: string): string | undefined => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

/** One queue and its sender: events go to `/v1/events`, log lines to `/v1/logs`. */
class Channel {
  private queue: Item[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<void> | null = null;
  private closed = false;
  sentCount = 0;
  droppedCount = 0;
  private readonly atExit = () => {
    if (this.queue.length && !this.sending) void this.flush();
  };

  constructor(
    private readonly options: Settings,
    private readonly shape: Shape,
  ) {
    // what is still queued leaves before the process ends by itself
    if (!options.disabled) (globalThis as { process?: Process }).process?.on?.("beforeExit", this.atExit);
  }

  get queued(): number {
    return this.queue.length;
  }

  /** Queues one item, written by `write` (which may fail). */
  add(label: string, limit: number, write: () => string, group = ""): void {
    if (this.options.disabled) return;
    if (this.closed) return this.lose(1, "tracked after shutdown()");
    let text: string;
    try {
      text = write();
    } catch (error) {
      return this.lose(1, `${label} could not be written: ${(error as Error).message}`);
    }
    if (encoder.encode(text).length > limit) return this.lose(1, `${label} is over 32 KB`);
    this.queue.push({ text, group });
    const over = this.queue.length - this.options.maxQueue;
    if (over > 0) {
      this.queue.splice(0, over);
      this.lose(over, `the queue is full: the oldest ${this.shape.noun} were dropped`);
    }
    if (this.queue.length >= this.options.maxBatchEvents) void this.flush();
    else this.schedule();
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.sending ??= this.drain().finally(() => {
      this.sending = null;
      if (this.queue.length) this.schedule();
    });
    return this.sending;
  }

  /** Flushes and stops: nothing more is accepted. */
  async shutdown(): Promise<void> {
    this.closed = true;
    while (this.queue.length || this.sending) await this.flush();
    if (this.timer) clearTimeout(this.timer);
    (globalThis as { process?: Process }).process?.off?.("beforeExit", this.atExit);
  }

  private schedule() {
    if (this.timer || this.sending || this.closed) return;
    this.timer = later(() => {
      this.timer = undefined;
      void this.flush();
    }, this.options.flushIntervalMs);
  }

  lose(count: number, reason: string, status?: number) {
    this.droppedCount += count;
    const error = new StrataError(`Strata: ${reason}`, count, status);
    if (this.options.debug) console.warn(error.message);
    try {
      this.options.onError?.(error);
    } catch {
      // the application's own handler failing is its business
    }
  }

  /** The next items that fit in one request. */
  private take(): Item[] {
    let bytes = encoder.encode(this.shape.empty).length;
    let count = 0;
    const groups = new Set<string>();
    while (count < this.queue.length && count < this.options.maxBatchEvents) {
      const { text, group } = this.queue[count]!;
      const around = groups.has(group) ? 0 : encoder.encode(this.shape.wrapper(group)).length;
      groups.add(group);
      const next = encoder.encode(text).length + 1 + around;
      if (count > 0 && bytes + next > this.options.maxBatchBytes) break;
      bytes += next;
      count += 1;
    }
    return this.queue.splice(0, count);
  }

  private async drain(): Promise<void> {
    // lets the calls made in this same turn join the batch
    await Promise.resolve();
    while (this.queue.length) await this.send(this.take());
  }

  private async post(path: string, text: string): Promise<Response> {
    const compressed = this.options.gzip && text.length > GZIP_FROM_BYTES ? await compress(text) : null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      return await unobserved(() =>
        (this.options.fetch ?? fetch)(`${this.options.endpoint.replace(/\/+$/, "")}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.options.key}`, ...(compressed ? { "content-encoding": "gzip" } : {}) },
          body: (compressed ?? text) as BodyInit,
          signal: controller.signal,
        }),
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private async send(items: Item[]): Promise<void> {
    const text = this.shape.request(items);
    for (let attempt = 0; ; attempt += 1) {
      let status: number | undefined;
      let retryAfter = 0;
      try {
        const response = await this.post(this.shape.path, text);
        status = response.status;
        retryAfter = Number(response.headers.get("retry-after")) || 0;
        await response.arrayBuffer().catch(() => undefined);
        if (response.ok) {
          this.sentCount += items.length;
          if (this.options.debug) console.info(`Strata: sent ${items.length} ${this.shape.noun}`);
          return;
        }
        if (status !== 429 && status < 500) return this.lose(items.length, `the batch was refused (${status})`, status);
      } catch (error) {
        if (this.options.debug) console.warn(`Strata: could not reach the ingestion: ${(error as Error).message}`);
      }
      if (attempt >= this.options.maxRetries) return this.lose(items.length, `gave up after ${attempt + 1} tries`, status);
      // exponential, with jitter so many processes don't come back together; never sooner than asked
      const wait = Math.min(this.options.retryBaseMs * 2 ** attempt, this.options.retryMaxMs) * (0.5 + Math.random() / 2);
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, Math.min(retryAfter * 1000, this.options.retryMaxMs))));
    }
  }
}

export class Strata {
  private readonly options: Settings;
  private readonly events: Channel;
  private lines: Channel | null = null;
  private closed = false;
  readonly log: StrataLogger;

  constructor(options: StrataOptions = {}) {
    options = { ...options, key: options.key || environment("STRATA_INGEST_KEY") || "", endpoint: options.endpoint || environment("STRATA_INGEST_URL") || "" };
    if (!options.disabled && (!options.key || !options.endpoint)) throw new Error("Strata: `key` and `endpoint` are required (or STRATA_INGEST_KEY and STRATA_INGEST_URL).");
    const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as StrataOptions;
    this.options = {
      flushIntervalMs: 5_000,
      maxBatchEvents: 100,
      maxBatchBytes: 64 * 1024,
      maxQueue: 10_000,
      maxRetries: 5,
      retryBaseMs: 500,
      retryMaxMs: 30_000,
      timeoutMs: 10_000,
      gzip: true,
      debug: false,
      disabled: false,
      ...given,
    } as Settings;
    this.options.maxBatchEvents = Math.min(Math.max(this.options.maxBatchEvents, 1), MAX_BATCH_EVENTS);
    this.events = new Channel(this.options, EVENTS);
    this.log = Object.fromEntries(LOG_LEVELS.map((level) => [level, (message: string, attributes?: Record<string, unknown>, extra?: LogOptions) => this.write(level, message, attributes, extra)])) as StrataLogger;
  }

  /** Events and log lines together. */
  get stats(): StrataStats {
    const channels = [this.events, ...(this.lines ? [this.lines] : [])];
    return {
      queued: channels.reduce((sum, channel) => sum + channel.queued, 0),
      sent: channels.reduce((sum, channel) => sum + channel.sentCount, 0),
      dropped: channels.reduce((sum, channel) => sum + channel.droppedCount, 0),
    };
  }

  /** Queues an event. Never throws and never waits. */
  track(name: string, properties?: Record<string, unknown>, options: TrackOptions = {}): void {
    if (this.options.disabled) return;
    if (typeof name !== "string" || !EVENT_NAME.test(name)) return this.events.lose(1, `invalid event name: ${String(name).slice(0, 100)}`);
    // the same actor is in or out of every event sampled at a rate; without one, by chance
    const actor = options.actor === undefined ? undefined : String(options.actor);
    const rate = rateOf(this.options.events?.sample?.[name]);
    if (rate < 1 && !(actor === undefined ? Math.random() < rate : isActorSampled(actor, rate))) return;
    // read now: by the time it is sent the span is over
    const { traceId, spanId } = traceIds(options);
    this.events.add(`event "${name}"`, MAX_EVENT_BYTES, () => {
      const at = options.timestamp === undefined ? new Date() : new Date(options.timestamp);
      return JSON.stringify({
        name,
        id: options.id ?? uuid(),
        timestamp: at.toISOString(),
        ...(actor === undefined ? {} : { actor }),
        ...(properties === undefined ? {} : { properties }),
        // how many each one that arrives stands for
        ...(rate < 1 ? { sample_rate: rate } : {}),
        ...(traceId ? { trace_id: traceId } : {}),
        ...(spanId ? { span_id: spanId } : {}),
      });
    });
  }

  private write(level: LogLevel, message: string, attributes?: Record<string, unknown>, options: LogOptions = {}): void {
    if (this.options.disabled) return;
    const { traceId, spanId } = traceIds(options);
    // with a trace, the lines of a request stay or go together
    const rate = rateOf(this.options.logs?.sample?.[level]);
    if (rate < 1 && !((traceId ? isSampled(traceId, rate) : null) ?? Math.random() < rate)) return;
    if (!this.lines) {
      this.lines = new Channel(this.options, LOGS);
      if (this.closed) void this.lines.shutdown();
    }
    this.lines.add(
      "a log line",
      MAX_EVENT_BYTES,
      () => {
        const at = options.timestamp === undefined ? new Date() : new Date(options.timestamp);
        return logRecordText({ id: uuid(), at, level, message: String(message).slice(0, MAX_MESSAGE_CHARS), attributes, traceId, spanId, sampleRate: rate < 1 ? rate : undefined });
      },
      options.service ?? this.options.service ?? "",
    );
  }

  /** Sends everything queued and waits for it. In a serverless function, `await` it before the handler returns. */
  async flush(): Promise<void> {
    await Promise.all([this.events.flush(), this.lines?.flush()]);
  }

  /** Flushes and stops: nothing more is accepted. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([this.events.shutdown(), this.lines?.shutdown()]);
  }
}

export const init = (options: StrataOptions = {}): Strata => new Strata(options);
