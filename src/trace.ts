/**
 * The trace of what is running, read from OpenTelemetry's own global (nothing is imported: without OpenTelemetry there
 * is simply no trace).
 */
export interface TraceContext {
  traceId: string;
  spanId?: string;
}

/** What `@opentelemetry/api` registers, and the keys it keeps the active span and the "don't trace this" mark under. */
const API = Symbol.for("opentelemetry.js.api.1");
const SPAN_KEY = Symbol.for("OpenTelemetry Context Key SPAN");
const SUPPRESS_KEY = Symbol.for("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

type ActiveSpan = { spanContext?(): { traceId?: string; spanId?: string } };
type Context = { getValue(key: symbol): unknown; setValue?(key: symbol, value: unknown): Context };
type Globals = {
  [API]?: { context?: { active(): Context; with?<T>(context: Context, run: () => T): T } };
};

export const activeTrace = (): TraceContext | undefined => {
  try {
    const span = (globalThis as Globals)[API]?.context?.active().getValue(SPAN_KEY) as ActiveSpan | undefined;
    const { traceId, spanId } = span?.spanContext?.() ?? {};
    // an id of zeros is OpenTelemetry's "there is none"
    return traceId && spanId && /[1-9a-f]/.test(traceId) && /[1-9a-f]/.test(spanId) ? { traceId, spanId } : undefined;
  } catch {
    return undefined;
  }
};

/** The SDK's own requests are not the application's: an HTTP instrumentation must not trace them. */
export const unobserved = <T>(run: () => T): T => {
  const context = (globalThis as Globals)[API]?.context;
  const active = context?.active();
  return context?.with && active?.setValue ? context.with(active.setValue(SUPPRESS_KEY, true), run) : run();
};
