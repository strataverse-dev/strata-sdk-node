import { Writable } from "node:stream";

import { Strata, type LogLevel, type StrataOptions } from "./index";

/** pino writes numbers; winston and others, names. */
const BY_NUMBER: [number, LogLevel][] = [[60, "fatal"], [50, "error"], [40, "warn"], [30, "info"], [20, "debug"], [0, "trace"]];
const BY_NAME: Record<string, LogLevel> = { fatal: "fatal", crit: "fatal", critical: "fatal", emerg: "fatal", alert: "fatal", error: "error", warn: "warn", warning: "warn", notice: "info", info: "info", http: "info", verbose: "debug", debug: "debug", silly: "trace", trace: "trace" };
const levelOf = (value: unknown): LogLevel => (typeof value === "number" ? BY_NUMBER.find(([from]) => value >= from)![1] : (BY_NAME[String(value).toLowerCase()] ?? "info"));

/** One line of a logger (a JSON text or an object) sent as a log line. Anything that isn't JSON goes as the message. */
const send = (strata: Strata, entry: unknown) => {
  let fields: Record<string, unknown>;
  try {
    fields = typeof entry === "string" ? (JSON.parse(entry) as Record<string, unknown>) : (entry as Record<string, unknown>);
    if (!fields || typeof fields !== "object") throw new Error("not an object");
  } catch {
    return strata.log.info(String(entry).trimEnd());
  }
  const { level, msg, message, time, timestamp, service, trace_id, traceId, span_id, spanId, trace_flags, pid, hostname, ...attributes } = fields;
  const at = time ?? timestamp;
  strata.log[levelOf(level)](String(msg ?? message ?? ""), { ...attributes, ...(typeof hostname === "string" ? { host: { name: hostname } } : {}) }, {
    service: typeof service === "string" ? service : undefined,
    timestamp: typeof at === "string" || typeof at === "number" ? at : undefined,
    traceId: (trace_id ?? traceId) as string | undefined,
    spanId: (span_id ?? spanId) as string | undefined,
  });
};

/**
 * A stream a logger writes JSON lines into: pino's destination, or winston's `transports.Stream`. Ending it sends what
 * is still queued.
 */
export const logStream = (options: StrataOptions = {}): Writable & { strata: Strata } => {
  const strata = new Strata(options);
  let rest = "";
  const stream = new Writable({
    decodeStrings: false,
    objectMode: true,
    write(chunk: unknown, _encoding, done) {
      if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) send(strata, chunk);
      else {
        const lines = (rest + chunk.toString()).split("\n");
        rest = lines.pop()!;
        for (const line of lines) if (line.trim()) send(strata, line);
      }
      done();
    },
    final(done) {
      if (rest.trim()) send(strata, rest);
      rest = "";
      strata.shutdown().then(() => done(), done);
    },
  });
  return Object.assign(stream, { strata });
};
