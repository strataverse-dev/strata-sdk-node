<p align="center"><img src="assets/banner.svg" alt="Strata for Node.js" width="100%"></p>

<p align="center">
  <b>@strataverse/sdk</b>: send what happens in your application to <a href="https://app.strataverse.dev">Strata</a>.<br>
  Product events and log lines, batched in the background. It never blocks your code and never throws.
</p>

<p align="center">
  <img alt="Node 18+" src="https://img.shields.io/badge/node-18%2B-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript types included" src="https://img.shields.io/badge/types-included-3178C6?logo=typescript&logoColor=white">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-6d28d9">
  <img alt="ESM and CommonJS" src="https://img.shields.io/badge/ESM%20%2B%20CJS-ready-444">
</p>

<p align="center">
  <a href="#what-you-can-do">What you can do</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#events">Events</a> ·
  <a href="#logs">Logs</a> ·
  <a href="#traces-and-metrics">Traces</a> ·
  <a href="#options">Options</a> ·
  <a href="https://github.com/strataverse-dev/strata-sdk-python">Python SDK</a>
</p>

> [!NOTE]
> The package is not on npm yet. The install commands below work once the first version is published.

## What you can do

| You want to… | With this SDK | In Strata you get |
| --- | --- | --- |
| Know what people do in your product | `strata.track("signup_completed", …, { actor })` | Counts, sums and averages over time, unique users, funnels |
| Follow business numbers | `strata.track("order_paid", { amount })` | Revenue by day, by country, by plan: any property you send |
| Read your logs in one place | `strata.log.error("payment failed", { order })` | Searchable lines, by level and by service |
| Keep the logger you already have | the pino transport or the winston stream | The same, without touching your `logger.info` calls |
| Connect a log or an event to its request | nothing: it reads the active OpenTelemetry span | Jump from the line to the trace |
| Pay for less noise | `sample` by level or by event name | A fair share of the volume, with counts corrected |

```mermaid
flowchart LR
    app["Your app"] -- "track() · log.*()" --> sdk["@strataverse/sdk<br/>queue · batches · retries"]
    sdk -- "/v1/events · /v1/logs" --> strata[("Strata")]
    otel["OpenTelemetry"] -- "/v1/traces · /v1/metrics" --> strata
    strata --> see["Charts · funnels<br/>log search · traces"]
```

## Quick start

**1. Get a key.** In Strata, open your project, go to **Observatories**, open one and, in its settings under **Sources**, create a source. Copy the key (shown once) and the ingestion address. Observatories are part of the paid plans.

**2. Install.**

```bash
npm install @strataverse/sdk
```

**3. Configure** on your server:

```bash
export STRATA_INGEST_KEY="smk_live_…"
export STRATA_INGEST_URL="<the address shown under Sources>"
```

**4. Send.**

```js
import { init } from "@strataverse/sdk";

const strata = init(); // reads the two variables above

strata.track("checkout_completed", { amount: 129.9, country: "BR", plan: "pro" }, { actor: "customer_8412" });
strata.log.info("order created", { order: 8412 });

await strata.shutdown(); // sends what is still queued
```

> [!IMPORTANT]
> The key is a server secret. Never ship it to a browser or a mobile app: whoever has it can send data to your project.

## Events

```js
strata.track(name, properties, options);
```

- `name`: up to 100 characters of `A-Z a-z 0-9 _ . : -`.
- `properties`: any JSON object. This is what you group and sum by later.
- `options.actor`: who did it, in your terms. It is what unique counts and funnels follow.
- `options.timestamp`, `options.id`, `options.traceId`, `options.spanId`: optional.

A funnel is only events that share an actor:

```js
strata.track("signup_started", { source: "landing" }, { actor: visitorId });
strata.track("email_confirmed", {}, { actor: visitorId });
strata.track("first_project_created", {}, { actor: visitorId });
```

## Logs

```js
const strata = init({ service: "api" });

strata.log.info("order created", { order: 8412 });
strata.log.error("payment failed", { http: { status: 502 } });
```

Levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. A message over 16 K characters is cut; a line over 32 KB is dropped. Lines travel as OpenTelemetry's OTLP/HTTP.

**pino**

```js
import pino from "pino";

const logger = pino({
  transport: { target: "@strataverse/sdk/pino", options: { service: "api" } },
});
```

**winston**

```js
import winston from "winston";
import { logStream } from "@strataverse/sdk/stream";

const logger = winston.createLogger({
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Stream({ stream: logStream({ service: "api" }) })],
});
```

## Recipes

**Serverless** (the runtime may freeze as soon as you return):

```js
const strata = init();

export const handler = async (event) => {
  strata.track("webhook_received", { type: event.type });
  await strata.flush();
  return { statusCode: 200 };
};
```

**Express**

```js
app.post("/orders", async (req, res) => {
  const order = await createOrder(req.body);
  strata.track("order_created", { total: order.total }, { actor: req.user.id }); // does not wait
  res.status(201).json(order);
});

process.on("SIGTERM", async () => {
  await strata.shutdown();
  process.exit(0);
});
```

**Tests and local development**

```js
const strata = init({ disabled: process.env.NODE_ENV === "test" });
```

## Sampling

Off by default: whatever you don't list is sent whole.

```js
const strata = init({
  logs: { sample: { debug: 0.01 } },        // by level
  events: { sample: { page_view: 0.1 } },   // by event name
});
```

- **Logs** inside a trace follow the trace id, so a request's lines are kept or left together. Log counts are not multiplied.
- **Events** are chosen by `actor`, so the same person is always in or out. Strata counts each one as `1 / rate`; unique actors become an estimate and funnels are marked as approximate.

## Traces and metrics

Those are OpenTelemetry's job, and this SDK stays out of the way. Point your exporter at Strata:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="$STRATA_INGEST_URL"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$STRATA_INGEST_KEY"
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE="delta"
```

While a span is active, `log.*` and `track` carry its `trace_id` and `span_id` automatically.

## What you can count on

- `track` and `log.*` only queue: they never wait and never throw.
- Batches leave every 5 s, when one fills, on `flush()`, on `shutdown()` and when the process ends by itself.
- `429`, `5xx` and network errors are retried with exponential backoff; retries keep the same ids.
- The queue is bounded (10 000): when full, the oldest is dropped and counted.
- Lost data is never silent: see `onError` and `strata.stats`.

These rules are executable: see [`conformance/`](conformance).

## Options

| Option | Default | |
| --- | --- | --- |
| `key` / `endpoint` | `STRATA_INGEST_KEY` / `STRATA_INGEST_URL` | Required, unless `disabled` |
| `service` | | This application's name in its log lines |
| `logs.sample` | | Rate (0 to 1) by level |
| `events.sample` | | Rate (0 to 1) by event name |
| `flushIntervalMs` | `5000` | |
| `maxBatchEvents` / `maxBatchBytes` | `100` / `65536` | |
| `maxQueue` | `10000` | |
| `maxRetries` | `5` | |
| `retryBaseMs` / `retryMaxMs` | `500` / `30000` | Backoff |
| `timeoutMs` | `10000` | |
| `gzip` | `true` | Bodies over 1 KB |
| `debug` | `false` | Logs what happens |
| `disabled` | `false` | Sends nothing |
| `onError` | | Receives a `StrataError` with how many were lost |
| `fetch` | global `fetch` | Bring your own |

`strata.stats` returns `{ queued, sent, dropped }`.

## Development

```bash
bun install
bun run typecheck
bun test src
bun run build
```
