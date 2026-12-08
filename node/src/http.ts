import { mapCreditRecovery, MireloError } from "./types.js";

export interface HttpConfig {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  retries: number;
  backoffMs: number;
  extraHeaders?: Record<string, string>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

export async function httpRequest<T>(
  config: HttpConfig,
  method: string,
  url: string,
  body?: unknown,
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
      await sleep(config.backoffMs * Math.pow(2, attempt - 1));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);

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
        // never retry 4xx — caller made a bad request
        if (response.status >= 400 && response.status < 500) throw err;
        lastError = err;
        continue;
      }

      return (await response.json()) as T;
    } catch (e) {
      clearTimeout(timeoutId);
      if (e instanceof MireloError) throw e;

      const classified = classifyCaughtError(e);
      if (classified !== null) {
        lastError = classified;
        continue;
      }

      throw e;
    }
  }

  throw lastError;
}
