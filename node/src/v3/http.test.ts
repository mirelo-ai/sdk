import { afterEach, describe, expect, test, vi } from "vitest";

import type { HttpConfig } from "../http.js";
import { MireloResponseError, isConcurrencyLimit } from "./errors.js";
import {
  buildMultipartBody,
  encodeUtf8,
  readV3Meta,
  uploadToAssetTicket,
  v3Request,
} from "./http.js";

const config: HttpConfig = {
  apiKey: "secret-key",
  baseUrl: "https://api.test",
  timeoutMs: 5_000,
  retries: 0,
  backoffMs: 1,
};

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function installFetchMock(responses: Array<() => Response>): Recorded[] {
  const recorded: Recorded[] = [];
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      recorded.push({
        url: typeof input === "string" ? input : input.toString(),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body,
      });
      const responder = responses[i++];
      if (!responder) throw new Error(`Unexpected fetch call #${i}`);
      return Promise.resolve(responder());
    }),
  );
  return recorded;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** The failure a call rejected with. Fails the test when it resolved instead. */
async function rejection(promise: Promise<unknown>): Promise<MireloResponseError> {
  try {
    await promise;
  } catch (e) {
    return e as MireloResponseError;
  }
  throw new Error("expected the call to reject");
}

const FULL_HEADERS = {
  "Mirelo-Version": "2026-08-28",
  "Mirelo-Concurrency-Limit": "5",
  "Mirelo-Concurrency-Current": "2",
  "RateLimit-Limit": "400",
  "RateLimit-Remaining": "399",
  "RateLimit-Reset": "1",
  "RateLimit-Policy": '"v3-generate";q=250;w=60',
  "Retry-After": "15",
  "x-trace-id": "trace_1",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readV3Meta", () => {
  test("reads every allowance a response publishes", () => {
    const meta = readV3Meta(
      new Response(null, {
        status: 202,
        headers: { ...FULL_HEADERS, "Idempotent-Replayed": "true" },
      }),
      "https://api.test/v3/text-to-sfx/generations?wait=5",
    );
    expect(meta).toEqual({
      status: 202,
      version: "2026-08-28",
      rateLimit: {
        limit: 400,
        remaining: 399,
        resetSeconds: 1,
        policy: '"v3-generate";q=250;w=60',
      },
      concurrency: { limit: 5, current: 2 },
      retryAfterSeconds: 15,
      idempotentReplayed: true,
      testAccount: undefined,
      traceId: "trace_1",
      path: "/v3/text-to-sfx/generations",
    });
  });

  test("keeps the signed query string out of the recorded path", () => {
    const meta = readV3Meta(new Response(null), "https://s3.test/key?X-Amz-Signature=abc");
    expect(meta.path).toBe("/key");
  });

  test("reports no rate limit at all when the set is incomplete", () => {
    const meta = readV3Meta(
      new Response(null, { headers: { "RateLimit-Limit": "400", "RateLimit-Remaining": "399" } }),
      "https://api.test/v3/me",
    );
    expect(meta.rateLimit).toBeUndefined();
  });

  test("omits the in-flight count on a route that does not publish one", () => {
    const meta = readV3Meta(
      new Response(null, { headers: { "Mirelo-Concurrency-Limit": "5" } }),
      "https://api.test/v3/me",
    );
    expect(meta.concurrency).toEqual({ limit: 5 });
  });

  test("keeps the test-account header a tri-state", () => {
    const read = (headers: Record<string, string>): boolean | undefined =>
      readV3Meta(new Response(null, { headers }), "https://api.test/v3/me").testAccount;
    expect(read({ "Mirelo-Test-Account": "true" })).toBe(true);
    expect(read({ "Mirelo-Test-Account": "false" })).toBe(false);
    expect(read({})).toBeUndefined();
  });

  test("treats a replay header's presence as the signal", () => {
    const read = (headers: Record<string, string>): boolean =>
      readV3Meta(new Response(null, { headers }), "https://api.test/v3/me").idempotentReplayed;
    expect(read({ "Idempotent-Replayed": "true" })).toBe(true);
    expect(read({})).toBe(false);
  });
});

describe("v3Request", () => {
  test("authorises with the key and sends a JSON body", async () => {
    const recorded = installFetchMock([() => json(200, { ok: true })]);
    await v3Request(config, {
      method: "POST",
      path: "/v3/text-to-sfx/generations",
      body: { a: 1 },
    });
    expect(recorded[0]?.url).toBe("https://api.test/v3/text-to-sfx/generations");
    expect(recorded[0]?.headers["Authorization"]).toBe("Bearer secret-key");
    expect(recorded[0]?.headers["Content-Type"]).toBe("application/json");
    expect(recorded[0]?.body).toBe('{"a":1}');
  });

  test("puts the hold on the query string and the idempotency key in a header", async () => {
    const recorded = installFetchMock([() => json(202, {})]);
    await v3Request(config, {
      method: "POST",
      path: "/v3/extend/edits",
      body: {},
      waitSeconds: 25,
      idempotencyKey: "key-1",
    });
    expect(recorded[0]?.url).toBe("https://api.test/v3/extend/edits?wait=25");
    expect(recorded[0]?.headers["Idempotency-Key"]).toBe("key-1");
  });

  test("sends no idempotency header when the caller passed none", async () => {
    const recorded = installFetchMock([() => json(202, {})]);
    await v3Request(config, { method: "POST", path: "/v3/extend/edits", body: {} });
    expect(recorded[0]?.headers).not.toHaveProperty("Idempotency-Key");
  });

  test("carries the extra headers the client was configured with", async () => {
    const recorded = installFetchMock([() => json(200, {})]);
    await v3Request(
      { ...config, extraHeaders: { "x-client": "adobe" } },
      {
        method: "GET",
        path: "/v3/me",
      },
    );
    expect(recorded[0]?.headers["x-client"]).toBe("adobe");
  });

  test("turns the error envelope into a typed failure with the field to blame", async () => {
    installFetchMock([
      () =>
        json(
          400,
          {
            error: {
              code: "capability_unsupported",
              message: "output.format m4a_128 is not available yet.",
              param: "output.format",
              retryable: false,
              request_id: "req_1",
            },
          },
          FULL_HEADERS,
        ),
    ]);
    const error = await rejection(v3Request(config, { method: "POST", path: "/p", body: {} }));
    expect(error).toBeInstanceOf(MireloResponseError);
    expect(error.code).toBe("capability_unsupported");
    expect(error.param).toBe("output.format");
    expect(error.retryable).toBe(false);
    expect(error.requestId).toBe("req_1");
    expect(error.httpStatus).toBe(400);
    expect(error.rateLimit?.remaining).toBe(399);
    expect(error.concurrency).toEqual({ limit: 5, current: 2 });
  });

  test("reads the nested credit recovery a 402 carries", async () => {
    installFetchMock([
      () =>
        json(402, {
          error: {
            code: "insufficient_credits",
            message: "not enough credits",
            retryable: false,
            request_id: "req_2",
            credit_recovery: {
              credits_required: 80,
              credits_available: 20,
              credit_shortfall: 60,
              recovery_action: "view_plans",
              recovery_url: "https://mirelo.ai/pricing",
              provisioning_state: "ready",
              provisioning_deadline: null,
            },
          },
        }),
    ]);
    const error = await rejection(v3Request(config, { method: "POST", path: "/p", body: {} }));
    expect(error.recovery).toEqual({
      creditsRequired: 80,
      creditsAvailable: 20,
      creditShortfall: 60,
      recoveryAction: "view_plans",
      recoveryUrl: "https://mirelo.ai/pricing",
      provisioningState: "ready",
      provisioningDeadline: null,
    });
  });

  test("keeps the in-flight ceiling distinct from the request-rate limiter", async () => {
    installFetchMock([
      () =>
        json(
          429,
          {
            error: {
              code: "concurrency_limit_reached",
              message: "You already have 5 jobs running.",
              retryable: true,
              request_id: "req_3",
            },
          },
          {
            "Mirelo-Concurrency-Limit": "5",
            "Mirelo-Concurrency-Current": "5",
            "Retry-After": "10",
          },
        ),
    ]);
    const error = await rejection(v3Request(config, { method: "POST", path: "/p", body: {} }));
    expect(isConcurrencyLimit(error)).toBe(true);
    expect(error.code).not.toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(10);
    expect(error.concurrency).toEqual({ limit: 5, current: 5 });
  });

  test("still reports the status when a gateway answers with something that is not our envelope", async () => {
    installFetchMock([() => new Response("<html>502</html>", { status: 502 })]);
    const error = await rejection(v3Request(config, { method: "GET", path: "/p" }));
    expect(error.httpStatus).toBe(502);
    expect(error.code).toBe("server_error");
  });

  test("does not retry a rejected request, whatever the server says about retrying it", async () => {
    const recorded = installFetchMock([
      () => json(400, { error: { code: "invalid_request", message: "no", retryable: true } }),
    ]);
    await expect(
      v3Request({ ...config, retries: 3 }, { method: "POST", path: "/p", body: {} }),
    ).rejects.toBeInstanceOf(MireloResponseError);
    expect(recorded).toHaveLength(1);
  });

  test("sends a request that cannot be repeated exactly once", async () => {
    const recorded = installFetchMock([
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
    ]);
    await expect(
      v3Request(
        { ...config, retries: 3 },
        {
          method: "POST",
          path: "/v3/text-to-sfx/generations",
          body: {},
          repeatable: false,
        },
      ),
    ).rejects.toBeInstanceOf(MireloResponseError);
    expect(recorded).toHaveLength(1);
  });

  test("retries a server failure up to the configured count", async () => {
    const recorded = installFetchMock([
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
      () => json(200, { ok: true }),
    ]);
    await expect(
      v3Request<{ ok: boolean }>({ ...config, retries: 2 }, { method: "GET", path: "/p" }),
    ).resolves.toMatchObject({ data: { ok: true } });
    expect(recorded).toHaveLength(3);
  });

  test("stops a retry backoff as soon as the caller aborts", async () => {
    installFetchMock([
      () =>
        json(
          503,
          { error: { code: "temporarily_unavailable", message: "later", retryable: true } },
          { "Retry-After": "30" },
        ),
    ]);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = v3Request(
      { ...config, retries: 1 },
      {
        method: "GET",
        path: "/p",
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 20);
    // The server asked for 30 seconds. Finishing quickly can only mean the backoff observed
    // the signal rather than serving out the full delay.
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("calls an abort mid-request an abort, not a service timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const controller = new AbortController();
    const pending = v3Request(config, { method: "GET", path: "/v3/me", signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
    // The distinction matters because the timeout answer is retryable and this one is not.
    expect(error.retryable).toBe(false);
  });

  test("still calls its own timeout a timeout, which is worth retrying", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const error = await rejection(
      v3Request({ ...config, timeoutMs: 20 }, { method: "GET", path: "/v3/me" }),
    );
    expect(error.code).toBe("temporarily_unavailable");
    expect(error.retryable).toBe(true);
  });

  test("calls an abort during an error body an abort, not the server's failure", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls += 1;
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 503, headers: { "Content-Type": "application/json" } }),
        );
      }),
    );
    const controller = new AbortController();
    // Retries off, so nothing downstream can turn this into an abort on the caller's behalf:
    // the only thing that can report one is the check on the error path itself.
    const pending = v3Request(config, { method: "GET", path: "/p", signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
    expect(error.httpStatus).not.toBe(503);
    expect(calls).toBe(1);
  });

  test("still refuses to retry a 4xx whose body never finished arriving", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls += 1;
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 400, headers: { "Content-Type": "application/json" } }),
        );
      }),
    );
    const error = await rejection(
      v3Request(
        { ...config, timeoutMs: 50, retries: 3, backoffMs: 0 },
        { method: "POST", path: "/p", body: {} },
      ),
    );
    // The status is known from the headers, so an unreadable body must not downgrade a
    // rejected request into a retryable transport failure.
    expect(error.httpStatus).toBe(400);
    expect(calls).toBe(1);
  });

  test("does not send a retry the caller has already given up on", async () => {
    const recorded = installFetchMock([
      () =>
        json(503, {
          error: { code: "temporarily_unavailable", message: "later", retryable: true },
        }),
    ]);
    const controller = new AbortController();
    const pending = v3Request(
      { ...config, retries: 1, backoffMs: 50 },
      { method: "GET", path: "/p", signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toBeInstanceOf(MireloResponseError);
    expect(recorded).toHaveLength(1);
  });

  test("keeps the timeout armed until the body has been read", async () => {
    // Headers arrive, then the body stalls. Only a timeout still running can end this.
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } }),
        );
      }),
    );
    const startedAt = Date.now();
    const error = await rejection(
      v3Request({ ...config, timeoutMs: 100 }, { method: "GET", path: "/p" }),
    );
    expect(error).toBeInstanceOf(MireloResponseError);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("waits the number of seconds the server named rather than its own backoff", async () => {
    vi.useFakeTimers();
    try {
      installFetchMock([
        () =>
          json(
            503,
            { error: { code: "temporarily_unavailable", message: "later", retryable: true } },
            { "Retry-After": "7" },
          ),
        () => json(200, { ok: true }),
      ]);
      const pending = v3Request(
        { ...config, retries: 1, backoffMs: 60_000 },
        {
          method: "GET",
          path: "/p",
        },
      );
      // The 60s backoff would still be pending here; the server's 7s is what elapsed.
      await vi.advanceTimersByTimeAsync(7_000);
      await expect(pending).resolves.toMatchObject({ data: { ok: true } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buildMultipartBody", () => {
  const decode = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);

  test("sends every signed field before the file, in the order given", () => {
    const { body, contentType } = buildMultipartBody(
      { "Content-Type": "audio/wav", key: "abc", Policy: "p", "X-Amz-Signature": "sig" },
      { bytes: new Uint8Array([1, 2, 3]), filename: "clip.wav" },
    );
    const text = decode(body);
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
    expect(boundary).toBeTruthy();
    expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);

    const order = ["Content-Type", "key", "Policy", "X-Amz-Signature", "file"].map((name) =>
      text.indexOf(`name="${name}"`),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("names the file part and closes the body with the terminating boundary", () => {
    const { body, contentType } = buildMultipartBody(
      { key: "abc" },
      { bytes: new Uint8Array([9]), filename: "clip.wav" },
    );
    const text = decode(body);
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? "";
    expect(text).toContain('Content-Disposition: form-data; name="file"; filename="clip.wav"');
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  });

  test("gives the file part no content type of its own, so only the signed field says one", () => {
    const { body } = buildMultipartBody(
      { "Content-Type": "audio/wav" },
      { bytes: new Uint8Array([1]), filename: "clip.wav" },
    );
    const text = decode(body);
    // The token appears as a signed FIELD NAME and never as a part header.
    expect(text).not.toContain("Content-Type:");
    expect(text).toContain('name="Content-Type"');
  });

  test("puts the bytes on the wire unchanged", () => {
    const bytes = new Uint8Array([0, 255, 13, 10, 45, 45]);
    const { body } = buildMultipartBody({}, { bytes, filename: "f" });
    const marker = decode(body).indexOf("\r\n\r\n") + 4;
    expect(body.slice(marker, marker + bytes.length)).toEqual(bytes);
  });

  test("escapes a quote in a field name instead of ending the header early", () => {
    const { body } = buildMultipartBody(
      { 'we"ird': "v" },
      { bytes: new Uint8Array(), filename: "f" },
    );
    expect(decode(body)).toContain('name="we\\"ird"');
  });
});

describe("uploadToAssetTicket", () => {
  const ticket = { uploadUrl: "https://s3.test/", fields: { key: "k" }, maxBytes: 10 };

  test("posts the form without an authorization header", async () => {
    const recorded = installFetchMock([() => new Response(null, { status: 204 })]);
    await uploadToAssetTicket(ticket, new Uint8Array([1, 2]), { timeoutMs: 1_000 });
    expect(recorded[0]?.method).toBe("POST");
    expect(recorded[0]?.headers).not.toHaveProperty("Authorization");
    expect(recorded[0]?.headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
  });

  test("sets no content length, which would truncate the body", async () => {
    const recorded = installFetchMock([() => new Response(null, { status: 204 })]);
    await uploadToAssetTicket(ticket, new Uint8Array([1, 2]), { timeoutMs: 1_000 });
    expect(Object.keys(recorded[0]?.headers ?? {}).map((k) => k.toLowerCase())).not.toContain(
      "content-length",
    );
  });

  test("refuses an oversized body before spending a round trip on it", async () => {
    const recorded = installFetchMock([]);
    const error = await rejection(
      uploadToAssetTicket(ticket, new Uint8Array(11), { timeoutMs: 1_000 }),
    );
    expect(error.code).toBe("payload_too_large");
    // A URL source over the service's limit is refused too, so the message offers no way round.
    expect(error.message).toContain("smaller or compressed file");
    expect(error.message).not.toMatch(/url/i);
    expect(recorded).toHaveLength(0);
  });

  test("calls an aborted upload an abort, not a retryable service timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const controller = new AbortController();
    const pending = uploadToAssetTicket(ticket, new Uint8Array([1, 2, 3]), {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    const error = await rejection(pending);
    // A cancelled upload reported as retryable invites a client to send the whole file again.
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
  });

  test("still calls its own upload timeout a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const error = await rejection(
      uploadToAssetTicket(ticket, new Uint8Array([1, 2, 3]), { timeoutMs: 20 }),
    );
    expect(error.code).toBe("temporarily_unavailable");
    expect(error.retryable).toBe(true);
  });

  test("reports a rejected policy rather than a generic failure", async () => {
    installFetchMock([() => new Response("<Error/>", { status: 403 })]);
    const error = await rejection(
      uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs: 1_000 }),
    );
    expect(error.code).toBe("invalid_asset");
    expect(error.httpStatus).toBe(403);
  });
});

describe("uploadToAssetTicket when storage refuses", () => {
  const ticket = { uploadUrl: "https://s3.test/", fields: { key: "k" }, maxBytes: 10 };

  /** S3's error document, as it answers a presigned POST it refuses. */
  function storageError(status: number, code: string): () => Response {
    return () =>
      new Response(
        `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>m</Message><RequestId>r</RequestId></Error>`,
        { status, statusText: status === 403 ? "Forbidden" : "Bad Request" },
      );
  }
  const stored = (): Response => new Response(null, { status: 204 });

  /** The upload, with every backoff elapsed on fake time. */
  async function uploadOnFakeTime(bytes: Uint8Array): Promise<MireloResponseError | null> {
    vi.useFakeTimers();
    try {
      const pending = uploadToAssetTicket(ticket, bytes, { timeoutMs: 600_000 }).then(
        () => null,
        (e: unknown) => {
          if (e instanceof MireloResponseError) return e;
          throw e;
        },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  test("names storage's error code in the message", async () => {
    installFetchMock([storageError(400, "EntityTooLarge")]);
    const error = await uploadOnFakeTime(new Uint8Array([1]));
    expect(error?.message).toBe("Upload failed: 400 EntityTooLarge");
    expect(error?.httpStatus).toBe(400);
  });

  test("keeps the status line when storage sends no error code", async () => {
    installFetchMock([() => new Response("", { status: 400, statusText: "Bad Request" })]);
    const error = await uploadOnFakeTime(new Uint8Array([1]));
    expect(error?.message).toBe("Upload failed: 400 Bad Request");
  });

  test.each(["RequestTimeout", "IncompleteBody"])(
    "sends the same form again after a %s and succeeds",
    async (code) => {
      const recorded = installFetchMock([storageError(400, code), stored]);
      expect(await uploadOnFakeTime(new Uint8Array([1, 2, 3]))).toBeNull();
      expect(recorded).toHaveLength(2);
      // The ticket signs one key, so the resend is the same form, not a new upload.
      expect(recorded[1]?.body).toEqual(recorded[0]?.body);
      expect(recorded[1]?.headers).toEqual(recorded[0]?.headers);
    },
  );

  test("sends the form again after a storage 5xx", async () => {
    const recorded = installFetchMock([storageError(503, "SlowDown"), stored]);
    expect(await uploadOnFakeTime(new Uint8Array([1]))).toBeNull();
    expect(recorded).toHaveLength(2);
  });

  test("stops resending once its retries are spent and reports the last refusal", async () => {
    const recorded = installFetchMock([
      storageError(400, "RequestTimeout"),
      storageError(400, "RequestTimeout"),
      storageError(400, "RequestTimeout"),
    ]);
    const error = await uploadOnFakeTime(new Uint8Array([1]));
    expect(recorded).toHaveLength(3);
    expect(error?.message).toBe("Upload failed: 400 RequestTimeout");
    expect(error?.retryable).toBe(true);
  });

  test.each([
    [403, "AccessDenied"],
    [400, "EntityTooSmall"],
    [400, "InvalidArgument"],
  ])("does not resend a %i %s, which would be refused again", async (status, code) => {
    const recorded = installFetchMock([storageError(status, code), stored]);
    const error = await uploadOnFakeTime(new Uint8Array([1]));
    expect(recorded).toHaveLength(1);
    expect(error?.message).toBe(`Upload failed: ${status} ${code}`);
    expect(error?.retryable).toBe(false);
  });

  test("sends the same form again after the connection fails and succeeds", async () => {
    const recorded = installFetchMock([
      () => {
        throw new TypeError("fetch failed");
      },
      stored,
    ]);
    expect(await uploadOnFakeTime(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(recorded).toHaveLength(2);
    expect(recorded[1]?.body).toEqual(recorded[0]?.body);
  });

  test("stops resending a connection that keeps failing and keeps why", async () => {
    const reason = Object.assign(new Error("getaddrinfo ENOTFOUND s3.test"), {
      code: "ENOTFOUND",
    });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => {
        calls++;
        return Promise.reject(new TypeError("fetch failed", { cause: reason }));
      }),
    );
    const error = await uploadOnFakeTime(new Uint8Array([1]));
    expect(calls).toBe(3);
    expect(error?.code).toBe("temporarily_unavailable");
    expect(error?.httpStatus).toBe(0);
    const transport = error?.cause;
    expect(transport).toBeInstanceOf(TypeError);
    expect(transport instanceof TypeError ? transport.cause : undefined).toBe(reason);
  });

  /**
   * A fetch whose nth call answers with `answers[n]` after `afterMs` of fake time, or never
   * when the entry is null, and rejects as a real one does once its signal aborts. Records each
   * call's signal and whether it was listening for the abort yet.
   */
  function installTimedFetch(answers: Array<{ afterMs: number; respond: () => Response } | null>): {
    calls: Array<{ signal: AbortSignal; listening: boolean }>;
  } {
    const calls: Array<{ signal: AbortSignal; listening: boolean }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const signal = init?.signal ?? new AbortController().signal;
        const call = { signal, listening: false };
        calls.push(call);
        const answer = answers[calls.length - 1];
        if (answer === undefined) throw new Error(`Unexpected fetch call #${calls.length}`);
        return new Promise<Response>((resolve, reject) => {
          const timer =
            answer === null
              ? undefined
              : setTimeout(() => resolve(answer.respond()), answer.afterMs);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
          call.listening = true;
        });
      }),
    );
    return { calls };
  }

  /** The upload's outcome, read without awaiting, so fake time can run first. */
  function settle(promise: Promise<void>): () => unknown {
    let result: unknown = "pending";
    void promise.then(
      () => {
        result = null;
      },
      (e: unknown) => {
        result = e;
      },
    );
    return () => result;
  }

  test("stops during the pause before a resend when the caller aborts", async () => {
    vi.useFakeTimers();
    try {
      const { calls } = installTimedFetch([
        { afterMs: 0, respond: storageError(400, "RequestTimeout") },
        { afterMs: 0, respond: stored },
      ]);
      const controller = new AbortController();
      const outcome = settle(
        uploadToAssetTicket(ticket, new Uint8Array([1]), {
          timeoutMs: 600_000,
          signal: controller.signal,
        }),
      );
      // Inside the first pause: refused once, resend not started.
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(1);

      controller.abort();
      // Far past where the resend would have gone.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outcome()).toMatchObject({ code: "aborted" });
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("stops the resend in flight when the caller aborts", async () => {
    vi.useFakeTimers();
    try {
      const { calls } = installTimedFetch([
        { afterMs: 0, respond: storageError(400, "RequestTimeout") },
        null,
      ]);
      const controller = new AbortController();
      const outcome = settle(
        uploadToAssetTicket(ticket, new Uint8Array([1]), {
          timeoutMs: 600_000,
          signal: controller.signal,
        }),
      );
      // Past the first pause: the resend is in flight and listening for an abort.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.listening).toBe(true);
      expect(outcome()).toBe("pending");

      controller.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outcome()).toMatchObject({ code: "aborted" });
      // The resend itself was told to stop, and nothing went out after it.
      expect(calls[1]?.signal.aborted).toBe(true);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not start a resend once its pause would reach the overall deadline", async () => {
    vi.useFakeTimers();
    try {
      const timeoutMs = 10_000;
      // Refused just before the deadline: a resend now would be a whole new transfer.
      const { calls } = installTimedFetch([
        { afterMs: timeoutMs - 100, respond: storageError(400, "RequestTimeout") },
        { afterMs: 0, respond: stored },
      ]);
      const outcome = settle(uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs }));
      await vi.advanceTimersByTimeAsync(timeoutMs);
      expect(calls).toHaveLength(1);
      expect(outcome()).toMatchObject({ message: "Upload failed: 400 RequestTimeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("gives a resend only what is left of the first attempt's allowance", async () => {
    vi.useFakeTimers();
    try {
      const timeoutMs = 10_000;
      // Refused at 40%, so the resend starts with the pause gone and about half the time left.
      const { calls } = installTimedFetch([
        { afterMs: timeoutMs * 0.4, respond: storageError(400, "RequestTimeout") },
        null,
      ]);
      const outcome = settle(uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs }));
      await vi.advanceTimersByTimeAsync(timeoutMs - 100);
      expect(calls).toHaveLength(2);
      expect(outcome()).toBe("pending");

      // At the deadline the resend is stopped, though it ran for well under a full allowance.
      await vi.advanceTimersByTimeAsync(200);
      expect(calls[1]?.signal.aborted).toBe(true);
      expect(outcome()).toMatchObject({ code: "temporarily_unavailable", httpStatus: 408 });
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not start a resend when the host wakes from the pause past the deadline", async () => {
    vi.useFakeTimers();
    try {
      const timeoutMs = 10_000;
      const { calls } = installTimedFetch([
        { afterMs: 0, respond: storageError(400, "RequestTimeout") },
        { afterMs: 0, respond: stored },
      ]);
      const outcome = settle(uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs }));
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(1);

      // The machine sleeps through the pause: the clock jumps past the deadline, then the
      // pause's timer fires late.
      vi.setSystemTime(Date.now() + timeoutMs * 2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(1);
      expect(outcome()).toMatchObject({ message: "Upload failed: 400 RequestTimeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("uploadToAssetTicket when storage's error body does not arrive", () => {
  const ticket = { uploadUrl: "https://s3.test/", fields: { key: "k" }, maxBytes: 10 };

  /**
   * A 400 whose headers arrive at once and whose XML never does: the body errors when the
   * request's signal aborts, or straight away with `failNow`, as an unreadable body would.
   */
  function installHeldBody(options: { failNow?: boolean } = {}): { calls: number } {
    const counter = { calls: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        counter.calls++;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (options.failNow) controller.error(new TypeError("body stream broke"));
            else
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
          },
        });
        return Promise.resolve(new Response(body, { status: 400, statusText: "Bad Request" }));
      }),
    );
    return counter;
  }

  test("keeps a retryable timeout when its own timer cuts the body short", async () => {
    vi.useFakeTimers();
    try {
      const fetchCalls = installHeldBody();
      let result: unknown = "pending";
      void uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs: 5_000 }).then(
        () => (result = null),
        (e: unknown) => (result = e),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(result).toMatchObject({
        code: "temporarily_unavailable",
        httpStatus: 408,
        retryable: true,
      });
      expect(fetchCalls.calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("calls a cancel while the body is held an abort", async () => {
    vi.useFakeTimers();
    try {
      const fetchCalls = installHeldBody();
      const controller = new AbortController();
      let result: unknown = "pending";
      void uploadToAssetTicket(ticket, new Uint8Array([1]), {
        timeoutMs: 5_000,
        signal: controller.signal,
      }).then(
        () => (result = null),
        (e: unknown) => (result = e),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(result).toMatchObject({ code: "aborted" });
      expect(fetchCalls.calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("falls back to the status line when the body cannot be read", async () => {
    const fetchCalls = installHeldBody({ failNow: true });
    const error = await rejection(
      uploadToAssetTicket(ticket, new Uint8Array([1]), { timeoutMs: 5_000 }),
    );
    expect(error.message).toBe("Upload failed: 400 Bad Request");
    expect(error.retryable).toBe(false);
    expect(fetchCalls.calls).toBe(1);
  });
});

/**
 * UXP is not a browser and has no `TextEncoder`, so the multipart builder threw
 * `ReferenceError: TextEncoder is not defined` in the Adobe plugin before a single byte
 * reached storage. The builder now encodes through a guarded helper; these pin both halves of
 * the fix - the fallback matching the real encoder, and the builder working without one.
 */
describe("UTF-8 encoding without TextEncoder", () => {
  const SAMPLES = [
    "",
    "clip.wav",
    "Content-Disposition: form-data",
    "caf\u00e9-r\u00e9sum\u00e9.wav",
    "\u0448\u0443\u043c-\u043e\u043a\u0435\u0430\u043d\u0430.wav",
    "\u6f22\u5b57.wav",
    "splash \u{1f30a}\u{1f3b5}.wav",
    // A lone surrogate is not a code point: TextEncoder substitutes U+FFFD rather than
    // emitting invalid UTF-8, and a body S3 cannot decode is a failed upload.
    "broken\ud800.wav",
    "broken\udc00.wav",
    "pair\u{1f600}then\ud800end",
  ];

  test("the fallback is byte-for-byte what TextEncoder produces", () => {
    const real = new TextEncoder();
    for (const sample of SAMPLES) {
      expect([...encodeUtf8(sample)]).toEqual([...real.encode(sample)]);
    }
  });

  test("the multipart body is the same length with and without the global", () => {
    const fields = { "Content-Type": "audio/wav", key: "caf\u00e9-\u{1f30a}" };
    const file = { bytes: new Uint8Array([1, 2, 3]), filename: "splash \u{1f30a}.wav" };

    const withGlobal = buildMultipartBody(fields, file);
    // The builder reads the global per call, so removing it exercises the fallback.
    vi.stubGlobal("TextEncoder", undefined);
    try {
      const withoutGlobal = buildMultipartBody(fields, file);
      // Boundaries are random per call, so the bodies are not identical - but every other byte
      // is, and a mismatched length is exactly what a broken encoder produces.
      expect(withoutGlobal.body.length).toBe(withGlobal.body.length);
      expect(withoutGlobal.contentType.length).toBe(withGlobal.contentType.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a non-ASCII filename encodes to the same bytes either way", () => {
    const fields = { key: "abc" };
    const file = { bytes: new Uint8Array([7]), filename: "caf\u00e9 \u{1f30a}.wav" };
    const boundaryOf = (contentType: string): string =>
      /boundary=(.+)$/.exec(contentType)?.[1] ?? "";

    const real = buildMultipartBody(fields, file);
    vi.stubGlobal("TextEncoder", undefined);
    try {
      const fallback = buildMultipartBody(fields, file);
      // Normalise the random boundary out of both bodies, then compare byte for byte.
      const strip = (r: { body: Uint8Array; contentType: string }): string =>
        new TextDecoder().decode(r.body).split(boundaryOf(r.contentType)).join("<B>");
      expect(strip(fallback)).toBe(strip(real));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("uploading works with no TextEncoder in the runtime", async () => {
    // The response is a plain object rather than a `Response`, and the mock never calls the
    // real `fetch`: Node's own implementation uses `TextEncoder` internally, so stubbing the
    // global away breaks undici rather than this code. UXP's fetch is native and needs no
    // such thing, which is the runtime this test stands in for.
    const sent: Array<{ url: string; length: number }> = [];
    vi.stubGlobal("TextEncoder", undefined);
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      sent.push({
        url: String(input),
        length: body instanceof Uint8Array ? body.length : -1,
      });
      return Promise.resolve({ ok: true, status: 204, statusText: "No Content" });
    });
    try {
      await uploadToAssetTicket(
        { uploadUrl: "https://storage.test/put", fields: { key: "abc" }, maxBytes: 1_000 },
        new Uint8Array([1, 2, 3]),
        { timeoutMs: 1_000, filename: "clip.wav" },
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://storage.test/put");
      // The three file bytes plus the encoded headers, so the fallback ran and produced them.
      expect(sent[0]?.length).toBeGreaterThan(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
