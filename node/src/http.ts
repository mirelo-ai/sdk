import { mapCreditRecovery, MireloError } from "./types.js";
import { sleepUnlessAborted } from "./v3/http.js";

export interface HttpConfig {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  retries: number;
  backoffMs: number;
  extraHeaders?: Record<string, string>;
}

/** The caller stopped the request. The same code a job wait uses when it stops. */
function abortedError(): MireloError {
  return new MireloError("Request aborted", "aborted", 0);
}

async function parseErrorResponse(response: Response, url: string): Promise<MireloError> {
  let code = "server_error";
  let message = response.statusText || "Request failed";
  let recovery;
  try {
    const data = (await response.json()) as Record<string, unknown>;
    const err = data["error"] as Record<string, unknown> | undefined;
    code = (err?.["code"] as string | undefined) ?? code;
    message = (err?.["message"] as string | undefined) ?? message;
    recovery = mapCreditRecovery(err);
  } catch {
    // ignore JSON parse failure
  }
  // Capture the request path as a structured field so callers can attach
  // diagnostics without having to instrument every call site. Kept off the
  // `message` so user-facing toasts that propagate `error.message` don't
  // leak internal paths. Only the path is recorded — never the full URL —
  // so signed S3 query params can't leak.
  const path = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return url;
    }
  })();
  return new MireloError(message, code, response.status, path, recovery);
}

function classifyCaughtError(e: unknown): MireloError | null {
  if (e instanceof DOMException && e.name === "AbortError") {
    return new MireloError("Request timed out", "timeout", 408);
  }
  if (e instanceof TypeError) {
    return new MireloError(e instanceof Error ? e.message : "Network error", "network_error", 0);
  }
  return null;
}

/** What one attempt came to: the body, or a failure worth another attempt. */
type Attempt<T> = { ok: true; data: T } | { ok: false; error: MireloError };

/**
 * One attempt at a request. Throws what is never retried: a 4xx, the caller's abort, and an
 * error that is not a transport failure.
 */
async function attemptRequest<T>(
  config: HttpConfig,
  request: { method: string; url: string; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal | undefined,
): Promise<Attempt<T>> {
  const { method, url, headers, body } = request;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const err = await parseErrorResponse(response, url);
      // `parseErrorResponse` swallows a body read the abort cut short.
      if (signal?.aborted) throw abortedError();
      // never retry 4xx — caller made a bad request
      if (response.status >= 400 && response.status < 500) throw err;
      return { ok: false, error: err };
    }

    return { ok: true, data: (await response.json()) as T };
  } catch (e) {
    clearTimeout(timeoutId);
    if (e instanceof MireloError) throw e;
    // The caller's abort and our own timeout both arrive as an `AbortError`; only the signal
    // tells them apart.
    if (signal?.aborted) throw abortedError();

    const classified = classifyCaughtError(e);
    if (classified === null) throw e;
    return { ok: false, error: classified };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * One request, retried on a 5xx or a transport failure. `signal` stops it at once, in flight or
 * between attempts, with an `aborted` error; without one, only `config.timeoutMs` ends an attempt.
 */
export async function httpRequest<T>(
  config: HttpConfig,
  method: string,
  url: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    ...config.extraHeaders,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let lastError: MireloError = new MireloError("Request failed", "server_error", 500);

  for (let attempt = 0; attempt <= config.retries; attempt++) {
    if (attempt > 0) {
      await sleepUnlessAborted(config.backoffMs * Math.pow(2, attempt - 1), signal);
    }
    if (signal?.aborted) throw abortedError();

    const outcome = await attemptRequest<T>(config, { method, url, headers, body }, signal);
    if (outcome.ok) return outcome.data;
    lastError = outcome.error;
  }

  throw lastError;
}
