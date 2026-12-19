import { afterEach, describe, expect, test, vi } from "vitest";

import { MireloClient } from "../client.js";
import type { MireloResponseError } from "./errors.js";
import { Media } from "./media.js";
import type { ClientErrorCode } from "./types.js";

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
      if (!responder) throw new Error(`Unexpected fetch call #${i} to ${recorded[i - 1]?.url}`);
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

function client(): MireloClient {
  return new MireloClient("k", { baseUrl: "https://api.test" });
}

/**
 * Node's unhandled-rejection hook, typed here rather than imported.
 *
 * The SDK ships no `@types/node` on purpose — it uses no Node-specific API — so the global is
 * described locally instead of pulling those types into the package's own typecheck.
 */
type RejectionHook = {
  on: (event: "unhandledRejection", listener: (reason: unknown) => void) => void;
  off: (event: "unhandledRejection", listener: (reason: unknown) => void) => void;
};

function rejectionHook(): RejectionHook {
  const hook = (globalThis as { process?: RejectionHook }).process;
  if (!hook) throw new Error("no unhandledRejection hook: this test needs the node environment");
  return hook;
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

const AUDIO_FILE = {
  url: "https://s3.test/a.wav",
  url_expires_at: "2026-09-09T09:00:00.000Z",
  bytes: 10,
  format: "wav",
  sample_rate: 44_100,
  channels: 1,
  duration_ms: 4000,
};

function jobBody(status: string, extra: Record<string, unknown> = {}): unknown {
  return {
    id: "job_1",
    object: "text_to_sfx.generation",
    status,
    model: "sfx-1.6",
    created_at: "2026-09-09T08:00:00.000Z",
    completed_at: null,
    expires_at: "2026-09-10T08:00:00.000Z",
    credits: null,
    errors: [],
    urls: { self: "https://api.test/v3/text-to-sfx/generations/job_1" },
    result: null,
    ...extra,
  };
}

const SUCCEEDED = jobBody("succeeded", {
  completed_at: "2026-09-09T08:00:10.000Z",
  credits: 80,
  result: {
    output: {
      index: 0,
      type: "mix",
      label: null,
      start_ms: null,
      end_ms: null,
      credits: 80,
      variants_requested: 1,
      status: "succeeded",
      gain_db: null,
      generation_id: "gen_1",
      variants: [{ index: 0, status: "succeeded", files: { audio: AUDIO_FILE } }],
    },
  },
});

const TEXT_PARAMS = { model: "sfx-1.6", durationMs: 4000, input: { prompt: "rain" } };

function ticketFor(id: string): Record<string, unknown> {
  return {
    id,
    upload_url: "https://s3.test/",
    upload_expires_at: "2026-09-09T09:00:00.000Z",
    max_bytes: 1_000,
    fields: { key: "k" },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("me", () => {
  const account = {
    account_type: "user",
    id: "u_1",
    email: "a@example.test",
    credits_available: 100,
    spend_capacity: 120,
    recovery_action: null,
    recovery_url: null,
    billing_mode: "metered",
  };

  test("reads the test-account flag off the response header", async () => {
    installFetchMock([() => json(200, account, { "Mirelo-Test-Account": "true" })]);
    await expect(client().me()).resolves.toMatchObject({
      email: "a@example.test",
      isTestAccount: true,
    });
  });

  test("reports no flag at all when the header is absent", async () => {
    installFetchMock([() => json(200, account)]);
    const me = await client().me();
    expect("isTestAccount" in me).toBe(false);
  });
});

describe("models", () => {
  test("unwraps the list envelope", async () => {
    installFetchMock([
      () =>
        json(200, {
          data: [
            {
              id: "sfx-1.6",
              status: "general_availability",
              audio: { sample_rate: 44_100, channels: 1 },
              max_prompt_chars: 5000,
              stems: ["mix"],
              controls: ["loop"],
              formats: ["wav"],
              operations: { "text-to-sfx": { num_variants: { max: 4 } } },
              credits_per_second: 10,
            },
          ],
        }),
    ]);
    const models = await client().models();
    expect(models).toHaveLength(1);
    expect(models[0]?.operations["text-to-sfx"]?.numVariants).toEqual({ max: 4 });
  });
});

describe("reportOutcome", () => {
  test("posts the heard parts, the kept take and the replaced job to the collection's outcomes", async () => {
    const recorded = installFetchMock([
      () => json(200, { object: "generation_outcome", recorded: true }),
    ]);
    const result = await client().videoToSfx.reportOutcome("job_1", {
      takes: [{ index: 1, heard: [{ startMs: 0, endMs: 1500 }] }],
      keptIndex: 1,
      previousJobId: "job_0",
    });
    expect(result).toEqual({ recorded: true });
    expect(recorded[0]?.method).toBe("POST");
    expect(recorded[0]?.url).toBe("https://api.test/v3/video-to-sfx/outcomes/job_1");
    expect(JSON.parse(String(recorded[0]?.body))).toEqual({
      takes: [{ index: 1, heard: [{ start_ms: 0, end_ms: 1500 }] }],
      kept_index: 1,
      previous_generation_id: "job_0",
    });
  });
});

describe("create", () => {
  test("posts to the collection path and returns a handle over the job", async () => {
    const recorded = installFetchMock([
      () =>
        json(202, jobBody("queued", { estimated_ms: 14_420, progress: 0 }), {
          "Mirelo-Concurrency-Limit": "5",
          "Mirelo-Concurrency-Current": "1",
          "Retry-After": "15",
        }),
    ]);
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    expect(recorded[0]?.method).toBe("POST");
    expect(recorded[0]?.url).toBe("https://api.test/v3/text-to-sfx/generations");
    expect(handle.id).toBe("job_1");
    expect(handle.isFinal).toBe(false);
    expect(handle.concurrency).toEqual({ limit: 5, current: 1 });
    expect(handle.meta.retryAfterSeconds).toBe(15);
  });

  test("surfaces a replay as such rather than as a new job", async () => {
    installFetchMock([() => json(200, SUCCEEDED, { "Idempotent-Replayed": "true" })]);
    const handle = await client().textToSfx.create(TEXT_PARAMS, { idempotencyKey: "k1" });
    expect(handle.meta.idempotentReplayed).toBe(true);
    expect(handle.isFinal).toBe(true);
  });

  test("does not repeat an unkeyed create, which would start and charge a second job", async () => {
    const recorded = installFetchMock([
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
    ]);
    const retrying = new MireloClient("k", {
      baseUrl: "https://api.test",
      retries: 3,
      backoffMs: 0,
    });
    await expect(retrying.textToSfx.create(TEXT_PARAMS)).rejects.toBeInstanceOf(Error);
    expect(recorded).toHaveLength(1);
  });

  test("repeats a keyed create, because the key makes the second attempt return the first job", async () => {
    const recorded = installFetchMock([
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
      () => json(200, SUCCEEDED, { "Idempotent-Replayed": "true" }),
    ]);
    const retrying = new MireloClient("k", {
      baseUrl: "https://api.test",
      retries: 3,
      backoffMs: 0,
    });
    const handle = await retrying.textToSfx.create(TEXT_PARAMS, { idempotencyKey: "k1" });
    expect(recorded).toHaveLength(2);
    expect(handle.job.status).toBe("succeeded");
  });

  test("retries a read, which starts no work", async () => {
    const recorded = installFetchMock([
      () => json(500, { error: { code: "server_error", message: "boom", retryable: true } }),
      () => json(200, SUCCEEDED),
    ]);
    const retrying = new MireloClient("k", {
      baseUrl: "https://api.test",
      retries: 3,
      backoffMs: 0,
    });
    await retrying.textToSfx.get("job_1");
    expect(recorded).toHaveLength(2);
  });

  test("routes each collection to its own path", async () => {
    const recorded = installFetchMock([
      () => json(202, jobBody("queued")),
      () => json(202, jobBody("queued")),
      () => json(202, jobBody("queued")),
      () => json(202, jobBody("queued")),
    ]);
    const c = client();
    const audio = Media.fromUrl("https://example.test/a.wav");
    const video = Media.fromUrl("https://example.test/v.mp4");
    await c.textToSfx.create(TEXT_PARAMS);
    await c.videoToSfx.create({ model: "m", durationMs: 1000, input: { video } });
    await c.extend.create({ model: "m", appendDurationMs: 1000, input: { audio } });
    await c.inpaint.create({ model: "m", region: { startMs: 1, endMs: 2 }, input: { audio } });
    expect(recorded.map((r) => new URL(r.url).pathname)).toEqual([
      "/v3/text-to-sfx/generations",
      "/v3/video-to-sfx/generations",
      "/v3/extend/edits",
      "/v3/inpaint/edits",
    ]);
  });
});

describe("preflight", () => {
  test("posts the same body to the collection's preflight path", async () => {
    const recorded = installFetchMock([() => json(200, { credits: 80, estimated_ms: 14_420 })]);
    await client().textToSfx.preflight(TEXT_PARAMS);
    expect(recorded[0]?.url).toBe("https://api.test/v3/text-to-sfx/generations/preflight");
    expect(recorded[0]?.body).toBe(
      JSON.stringify({ model: "sfx-1.6", duration_ms: 4000, input: { prompt: "rain" } }),
    );
  });
});

describe("get", () => {
  test("reads a job by id on the collection's own path", async () => {
    const recorded = installFetchMock([() => json(200, SUCCEEDED)]);
    const handle = await client().extend.get("job with spaces");
    expect(recorded[0]?.url).toBe("https://api.test/v3/extend/edits/job%20with%20spaces");
    expect(handle.job.status).toBe("succeeded");
  });
});

describe("wait", () => {
  test("polls until the job is final and reports every response on the way", async () => {
    installFetchMock([
      () => json(202, jobBody("queued", { estimated_ms: 1000, progress: 0.1 })),
      () => json(200, jobBody("running", { estimated_ms: 1000, progress: 0.5 })),
      () => json(200, SUCCEEDED),
    ]);
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const seen: string[] = [];
    const job = await handle.wait({ pollIntervalMs: 0, onPoll: (j) => seen.push(j.status) });
    expect(seen).toEqual(["queued", "running", "succeeded"]);
    expect(job.status).toBe("succeeded");
    expect(job.result?.outputs[0]?.variants[0]?.files?.audio?.sampleRate).toBe(44_100);
  });

  test("returns a failed job instead of throwing, so its errors stay readable", async () => {
    const failed = jobBody("failed", {
      completed_at: "2026-09-09T08:00:10.000Z",
      credits: 0,
      errors: [
        {
          output_index: null,
          variant_index: null,
          code: "generation_failed",
          message: "inference failed",
          retryable: true,
        },
      ],
    });
    installFetchMock([() => json(202, jobBody("queued")), () => json(200, failed)]);
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const job = await handle.wait({ pollIntervalMs: 0 });
    expect(job.status).toBe("failed");
    expect(job.errors[0]?.retryable).toBe(true);
  });

  test("returns a partly succeeded job with the usable variants intact", async () => {
    const partial = jobBody("partially_succeeded", {
      completed_at: "2026-09-09T08:00:10.000Z",
      credits: 160,
      result: {
        output: {
          index: 0,
          type: "mix",
          label: null,
          start_ms: null,
          end_ms: null,
          credits: 160,
          variants_requested: 2,
          status: "partially_succeeded",
          gain_db: null,
          generation_id: null,
          variants: [
            { index: 0, status: "succeeded", files: { audio: AUDIO_FILE } },
            { index: 1, status: "failed", files: null },
          ],
        },
      },
    });
    installFetchMock([() => json(202, jobBody("queued")), () => json(200, partial)]);
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const job = await handle.wait({ pollIntervalMs: 0 });
    const usable = (job.result?.outputs[0]?.variants ?? []).filter((v) => v.status === "succeeded");
    expect(usable).toHaveLength(1);
    // The full requested count was still charged.
    expect(job.credits).toBe(160);
  });

  test("does not poll a job that is already final", async () => {
    const recorded = installFetchMock([() => json(200, SUCCEEDED)]);
    const handle = await client().textToSfx.create(TEXT_PARAMS, { waitSeconds: 25 });
    await handle.wait();
    expect(recorded).toHaveLength(1);
  });

  test("caps the server's suggested gap so a progress display keeps moving", async () => {
    vi.useFakeTimers();
    try {
      installFetchMock([
        () => json(202, jobBody("queued", { estimated_ms: 600_000 }), { "Retry-After": "30" }),
        () => json(200, SUCCEEDED),
      ]);
      const handle = await client().textToSfx.create(TEXT_PARAMS);
      const pending = handle.wait({ maxPollIntervalMs: 2_000 });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toMatchObject({ status: "succeeded" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("stops at the deadline even when a poll itself hangs", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls += 1;
        if (calls === 1) return Promise.resolve(json(202, jobBody("queued")));
        // A poll that answers only when it is aborted. Without the wait's own deadline on the
        // request, this would hang for the client's much longer HTTP timeout instead.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      }),
    );
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const startedAt = Date.now();
    const error = await rejection(handle.wait({ pollIntervalMs: 0, timeoutMs: 120 }));
    expect(error.code).toBe("timeout");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("classifies the deadline timer as timeout before the wall clock catches up", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (...args) => {
        if (++calls === 1) return json(202, jobBody("queued"));
        const signal = args[1]?.signal;
        if (signal?.aborted) throw new DOMException("aborted", "AbortError");
        throw await new Promise<unknown>((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve(new DOMException("aborted", "AbortError")),
          );
        });
      }),
    );
    try {
      const handle = await client().textToSfx.create(TEXT_PARAMS);
      const error = await rejection(handle.wait({ pollIntervalMs: 0, timeoutMs: 20 }));
      expect(error.code).toBe("timeout");
    } finally {
      clock.mockRestore();
    }
  });

  test("reports the caller's abort as an abort rather than a timeout", async () => {
    installFetchMock([() => json(202, jobBody("queued")), () => json(200, jobBody("running"))]);
    const controller = new AbortController();
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    controller.abort();
    const error = await rejection(handle.wait({ pollIntervalMs: 0, signal: controller.signal }));
    const expected: ClientErrorCode = "aborted";
    expect(error.code).toBe(expected);
  });

  test("stops sleeping as soon as the caller aborts, without serving out the interval", async () => {
    installFetchMock([() => json(202, jobBody("queued"))]);
    const controller = new AbortController();
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const startedAt = Date.now();
    // An interval far longer than the abort, so finishing quickly can only mean the sleep
    // observed the signal rather than running to completion.
    const pending = handle.wait({
      pollIntervalMs: 30_000,
      maxPollIntervalMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("calls an abort at the deadline an abort, not a timeout", async () => {
    installFetchMock([() => json(202, jobBody("queued"))]);
    const controller = new AbortController();
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const pending = handle.wait({ pollIntervalMs: 50, timeoutMs: 50, signal: controller.signal });
    controller.abort();
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
  });

  test("gives up once the caller's own deadline passes", async () => {
    // A job that never finishes, so the deadline is the only thing that can end the wait.
    let first = true;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => {
        const body = first ? json(202, jobBody("queued")) : json(200, jobBody("running"));
        first = false;
        return Promise.resolve(body);
      }),
    );
    const handle = await client().textToSfx.create(TEXT_PARAMS);
    const error = await rejection(handle.wait({ pollIntervalMs: 10, timeoutMs: 40 }));
    // Not the server's `generation_timeout`: nothing died, so the recovery is another poll
    // rather than another create, and calling it retryable would say the opposite.
    const expected: ClientErrorCode = "timeout";
    expect(error.code).toBe(expected);
    expect(error.code).not.toBe("generation_timeout");
    expect(error.retryable).toBe(false);
  });
});

describe("Media", () => {
  test("uploads bytes once and reuses the id for every later request", async () => {
    const recorded = installFetchMock([
      () =>
        json(201, {
          id: "asset_1",
          upload_url: "https://s3.test/",
          upload_expires_at: "2026-09-09T09:00:00.000Z",
          max_bytes: 1_000,
          fields: { key: "k" },
        }),
      () => new Response(null, { status: 204 }),
      () => json(202, jobBody("queued")),
      () => json(202, jobBody("queued")),
    ]);
    const c = client();
    const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
    expect(audio.assetId).toBeNull();

    await c.extend.create({ model: "m", appendDurationMs: 1000, input: { audio } });
    expect(audio.assetId).toBe("asset_1");
    await c.inpaint.create({ model: "m", region: { startMs: 1, endMs: 2 }, input: { audio } });

    expect(recorded.map((r) => new URL(r.url).pathname)).toEqual([
      "/v3/assets",
      "/",
      "/v3/extend/edits",
      "/v3/inpaint/edits",
    ]);
    expect(JSON.parse(String(recorded[3]?.body))).toMatchObject({
      input: { audio: { type: "asset", id: "asset_1" } },
    });
  });

  test("uploads once when two requests resolve the same media at the same time", async () => {
    const recorded = installFetchMock([
      () =>
        json(201, {
          id: "asset_1",
          upload_url: "https://s3.test/",
          upload_expires_at: "2026-09-09T09:00:00.000Z",
          max_bytes: 1_000,
          fields: { key: "k" },
        }),
      () => new Response(null, { status: 204 }),
      () => json(200, { credits: 10, estimated_ms: 1 }),
      () => json(202, jobBody("queued")),
    ]);
    const c = client();
    const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
    const params = { model: "m", appendDurationMs: 1000, input: { audio } };

    await Promise.all([c.extend.preflight(params), c.extend.create(params)]);

    const uploads = recorded.filter((r) => new URL(r.url).pathname === "/");
    expect(uploads).toHaveLength(1);
    expect(recorded.filter((r) => new URL(r.url).pathname === "/v3/assets")).toHaveLength(1);
    expect(audio.assetId).toBe("asset_1");
  });

  test("keeps a shared upload alive when only one of its two callers aborts", async () => {
    let releaseUpload: (() => void) | undefined;
    let uploads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
        if (path === "/v3/assets") {
          return Promise.resolve(
            json(201, {
              id: "asset_1",
              upload_url: "https://s3.test/",
              upload_expires_at: "2026-09-09T09:00:00.000Z",
              max_bytes: 1_000,
              fields: { key: "k" },
            }),
          );
        }
        if (path === "/") {
          uploads += 1;
          return new Promise<Response>((resolve, reject) => {
            releaseUpload = () => resolve(new Response(null, { status: 204 }));
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          });
        }
        return Promise.resolve(json(202, jobBody("queued")));
      }),
    );

    const c = client();
    const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
    const params = { model: "m", appendDurationMs: 1000, input: { audio } };
    const giveUp = new AbortController();

    const abandoned = c.extend.preflight(params, { signal: giveUp.signal });
    const kept = c.extend.create(params);
    // Let both reach the shared upload before either walks away.
    await new Promise((r) => setTimeout(r, 10));
    giveUp.abort();

    await expect(abandoned).rejects.toMatchObject({ code: "aborted" });
    releaseUpload?.();
    await expect(kept).resolves.toBeDefined();
    expect(uploads).toBe(1);
    expect(audio.assetId).toBe("asset_1");
  });

  test("starts nothing, and leaves nothing unobserved, for a caller that already gave up", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const hook = rejectionHook();
    hook.on("unhandledRejection", onUnhandled);
    try {
      const recorded = installFetchMock([]);
      const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
      const controller = new AbortController();
      controller.abort();

      await expect(
        client().extend.create(
          { model: "m", appendDurationMs: 1000, input: { audio } },
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ code: "aborted" });

      // No ticket minted and no bytes sent for work nobody wanted.
      expect(recorded).toHaveLength(0);
      // And nothing left rejecting into the void, which in Node ends the process.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      hook.off("unhandledRejection", onUnhandled);
    }
  });

  test("mints its own ticket for a second client rather than reusing the first client's id", async () => {
    const recorded = installFetchMock([
      () => json(201, ticketFor("asset_alpha")),
      () => new Response(null, { status: 204 }),
      () => json(202, jobBody("queued")),
      () => json(201, ticketFor("asset_bravo")),
      () => new Response(null, { status: 204 }),
      () => json(202, jobBody("queued")),
    ]);
    const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
    const params = { model: "m", appendDurationMs: 1000, input: { audio } };

    const alpha = new MireloClient("key-alpha", { baseUrl: "https://api.test" });
    const bravo = new MireloClient("key-bravo", { baseUrl: "https://other.test" });
    await alpha.extend.create(params);
    await bravo.extend.create(params);

    // An asset id belongs to the key and deployment that minted it, so the second client cannot
    // borrow the first one's.
    expect(recorded.filter((r) => new URL(r.url).pathname === "/v3/assets")).toHaveLength(2);
    const bodies = recorded
      .filter((r) => new URL(r.url).pathname === "/v3/extend/edits")
      .map(
        (r) => (JSON.parse(String(r.body)) as { input: { audio: { id: string } } }).input.audio.id,
      );
    expect(bodies).toEqual(["asset_alpha", "asset_bravo"]);
  });

  test("aborting an upload in flight reports an abort, not a service timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
        if (path === "/v3/assets") return Promise.resolve(json(201, ticketFor("asset_1")));
        // The upload itself hangs until the caller's abort reaches it.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      }),
    );
    const audio = Media.fromBytes(new Uint8Array([1, 2, 3]), "audio/wav");
    const controller = new AbortController();
    const pending = client().extend.create(
      { model: "m", appendDurationMs: 1000, input: { audio } },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    const error = await rejection(pending);
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
  });

  test("lets a later request retry after a shared upload failed", async () => {
    const ticket = (): Response =>
      json(201, {
        id: "asset_1",
        upload_url: "https://s3.test/",
        upload_expires_at: "2026-09-09T09:00:00.000Z",
        max_bytes: 1_000,
        fields: { key: "k" },
      });
    installFetchMock([
      ticket,
      // A refusal the upload does not resend on its own, so the first create fails with it.
      () => new Response("<Error><Code>InvalidArgument</Code></Error>", { status: 400 }),
      ticket,
      () => new Response(null, { status: 204 }),
      () => json(202, jobBody("queued")),
    ]);
    const c = client();
    const audio = Media.fromBytes(new Uint8Array([1]), "audio/wav");
    const params = { model: "m", appendDurationMs: 1000, input: { audio } };

    await expect(c.extend.create(params)).rejects.toMatchObject({
      code: "server_error",
      httpStatus: 400,
    });
    await expect(c.extend.create(params)).resolves.toBeDefined();
    expect(audio.assetId).toBe("asset_1");
  });

  test("refuses an empty file without minting a ticket", async () => {
    const recorded = installFetchMock([]);
    const audio = Media.fromBytes(new Uint8Array(0), "audio/wav");
    await expect(
      client().extend.create({ model: "m", appendDurationMs: 1000, input: { audio } }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("0 bytes"),
    });
    expect(recorded).toHaveLength(0);
  });

  test("sends a url straight through without minting a ticket", async () => {
    const recorded = installFetchMock([() => json(202, jobBody("queued"))]);
    const audio = Media.fromUrl("https://example.test/a.wav");
    await client().extend.create({ model: "m", appendDurationMs: 1000, input: { audio } });
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(String(recorded[0]?.body))).toMatchObject({
      input: { audio: { type: "url", url: "https://example.test/a.wav" } },
    });
  });

  test("sends an already-uploaded id without re-uploading", async () => {
    const recorded = installFetchMock([() => json(202, jobBody("queued"))]);
    const audio = Media.fromAssetId("asset_9");
    expect(audio.assetId).toBe("asset_9");
    await client().extend.create({ model: "m", appendDurationMs: 1000, input: { audio } });
    expect(recorded).toHaveLength(1);
  });

  test("does not cache the asset id when the upload itself failed", async () => {
    installFetchMock([
      () =>
        json(201, {
          id: "asset_1",
          upload_url: "https://s3.test/",
          upload_expires_at: "2026-09-09T09:00:00.000Z",
          max_bytes: 1_000,
          fields: {},
        }),
      () => new Response("<Error/>", { status: 403 }),
    ]);
    const audio = Media.fromBytes(new Uint8Array([1]), "audio/wav");
    await expect(
      client().extend.create({ model: "m", appendDurationMs: 1000, input: { audio } }),
    ).rejects.toMatchObject({ code: "invalid_asset", httpStatus: 403 });
    expect(audio.assetId).toBeNull();
  });
});
