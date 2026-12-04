/**
 * Who is kept when something is sampled (see `conformance/`): the same 56-bit threshold for logs and events.
 * - A log line with a trace follows the server's rule for traces (`conformance/18-trace-sampling.json`): kept when the
 *   lower 56 bits of the trace's id are below `rate × 2^56`, so the lines of a request stay together.
 * - An event follows its actor: a hash of it below the same threshold, so a person is in or out of every event of a
 *   rate, and whoever stays at a smaller rate also stays at a bigger one (`conformance/21-event-sampling.json`).
 */
const SPACE = 1n << 56n;
const MASK_64 = (1n << 64n) - 1n;

/** `floor(rate × 2^52) × 16`: what a double holds exactly, in every language. */
const threshold = (rate: number): bigint => (rate >= 1 ? SPACE : rate <= 0 ? 0n : BigInt(Math.floor(rate * 2 ** 52)) << 4n);

const TRACE_ID = /^[0-9a-fA-F]{14,}$/;

/** Whether this trace is in the sample; null when the id can't tell. */
export const isSampled = (traceId: string, rate: number): boolean | null => {
  if (rate >= 1) return true;
  const hex = traceId.replace(/-/g, "");
  return TRACE_ID.test(hex) ? BigInt(`0x${hex.slice(-14)}`) < threshold(rate) : null;
};

/** FNV-1a (64 bits) of the actor's UTF-8, mixed by MurmurHash3's finalizer; the lower 56 bits. */
const hashOf = (actor: string): bigint => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(actor)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & MASK_64;
  hash ^= hash >> 33n;
  hash = (hash * 0xff51afd7ed558ccdn) & MASK_64;
  hash ^= hash >> 33n;
  hash = (hash * 0xc4ceb9fe1a85ec53n) & MASK_64;
  hash ^= hash >> 33n;
  return hash & (SPACE - 1n);
};

export const isActorSampled = (actor: string, rate: number): boolean => rate >= 1 || hashOf(actor) < threshold(rate);

/** A rate as given: from 0 to 1; anything else keeps everything. */
export const rateOf = (value: unknown): number => (typeof value === "number" && value >= 0 && value < 1 ? value : 1);
