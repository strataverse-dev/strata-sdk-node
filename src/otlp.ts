/**
 * The log lines as OpenTelemetry's `ExportLogsServiceRequest` in JSON, written here: no package of OpenTelemetry is
 * needed. One `resourceLogs` for each `service.name` of the batch.
 */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

const SEVERITY: Record<LogLevel, number> = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 };

type AnyValue = Record<string, unknown>;

/** A value already plain (what `JSON.parse` gives) as OpenTelemetry's `AnyValue`. */
const anyValue = (value: unknown): AnyValue => {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (value === null || typeof value !== "object") return {};
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyValue) } };
  return { kvlistValue: { values: keyValues(value as Record<string, unknown>) } };
};

const keyValues = (object: Record<string, unknown>) => Object.entries(object).map(([key, value]) => ({ key, value: anyValue(value) }));

export interface LogLine {
  id: string;
  at: Date;
  level: LogLevel;
  message: string;
  attributes?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  /** The part of its level that is sent, when it is only a part. */
  sampleRate?: number;
}

/** One `LogRecord`, as JSON. Throws on attributes that can't be written (a cycle, a `bigint`). */
export const logRecordText = ({ id, at, level, message, attributes, traceId, spanId, sampleRate }: LogLine): string => {
  const plain = attributes === undefined ? {} : (JSON.parse(JSON.stringify(attributes)) as Record<string, unknown>);
  return JSON.stringify({
    timeUnixNano: `${at.getTime()}000000`,
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: { stringValue: message },
    // the line's id (OpenTelemetry's convention): a request tried again brings the same one
    attributes: [...keyValues(plain), ...(sampleRate === undefined ? [] : keyValues({ "sampling.rate": sampleRate })), { key: "log.record.uid", value: { stringValue: id } }],
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
  });
};

/** What surrounds the records of one service. */
export const resourceHead = (service: string): string =>
  `{"resource":{"attributes":${JSON.stringify(service ? keyValues({ "service.name": service }) : [])}},"scopeLogs":[{"scope":{"name":"strata-sdk"},"logRecords":[`;
export const RESOURCE_TAIL = "]}]}";

/** The request of these records, grouped by service in the order each appeared. */
export const logsRequest = (items: { text: string; group: string }[]): string => {
  const groups = new Map<string, string[]>();
  for (const item of items) (groups.get(item.group) ?? groups.set(item.group, []).get(item.group)!).push(item.text);
  return `{"resourceLogs":[${[...groups].map(([service, records]) => `${resourceHead(service)}${records.join(",")}${RESOURCE_TAIL}`).join(",")}]}`;
};
