import { GpuError, message } from "./errors";

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Attempts for transient failures. Use 1 when repeating is unsafe. */
  attempts?: number;
}

const TRANSIENT = new Set([429, 500, 502, 503, 504]);

/**
 * fetch with a timeout and backoff on transient failures. Returns any final HTTP
 * response, good or bad; throws GpuError only when no response could be had.
 */
export async function request(url: string, o: RequestOptions = {}): Promise<Response> {
  const attempts = o.attempts ?? 4;
  for (let i = 1; ; i++) {
    o.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 30_000);
    try {
      const res = await fetch(url, {
        method: o.method ?? "GET",
        headers: { ...(o.json !== undefined && { "content-type": "application/json" }), ...o.headers },
        body: o.json !== undefined ? JSON.stringify(o.json) : undefined,
        signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
      });
      if (!TRANSIENT.has(res.status) || i >= attempts) return res;
      await res.body?.cancel();
      const after = Number(res.headers.get("retry-after"));
      await sleep(after > 0 ? Math.min(after, 60) * 1000 : backoff(i), o.signal);
    } catch (e) {
      o.signal?.throwIfAborted();
      if (i >= attempts) {
        const timedOut = timeout.aborted;
        throw new GpuError(timedOut ? "TIMEOUT" : "PROVIDER", `${new URL(url).host}: ${timedOut ? "request timed out" : message(e)}`);
      }
      await sleep(backoff(i), o.signal);
    }
  }
}

export const backoff = (attempt: number, baseMs = 500, maxMs = 15_000) => Math.min(baseMs * 2 ** (attempt - 1), maxMs) * (0.75 + Math.random() / 2);

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", abort, { once: true });
  });
}
