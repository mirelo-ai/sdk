/**
 * The v3 transport.
 *
 * Separate from `http.ts` rather than a flag on it, because v3 answers differently in the two
 * places a transport cares about: the error body is `{ error: { code, param, retryable,
 * request_id, credit_recovery } }` where v2 spreads recovery flat, and EVERY response — success
 * or failure — carries allowances (`RateLimit-*`, `Mirelo-Concurrency-*`) that v2 never sent
 * and that a caller has to see to back off correctly.
 *
 * Retry policy is v2's on purpose: 4xx is never retried, 5xx and transport failures are retried
 * `config.retries` times (0 by default), and a create is only safe to retry at all because
 * `Idempotency-Key` exists. What is new is honouring `Retry-After` for the backoff when the
 * server named one, rather than sleeping on a schedule it already told us was wrong.
 */

import type { HttpConfig } from "../http.js";
import { MireloError } from "../types.js";
import { MireloResponseError } from "./errors.js";
import type { Concurrency, RateLimit, ResponseMeta } from "./types.js";

/**
 * Wait, or stop early when the caller gives up.
 *
 * Resolves rather than rejects on an abort, so whoever is waiting decides what a cancellation
 * answers with. Without the signal, an abort during a backoff — or during the gap between two
 * polls — sat unnoticed for the whole delay, which for a server-supplied `Retry-After` can be
 * half a minute.
 */
export function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The path alone. A signed query string must never reach an error message or a log. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function intHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * The allowance, when the limiter read one.
 *
 * All four or none: the limiter publishes them together, and a partial set means something
 * upstream stripped headers. Reporting three of them as a rate limit would have a caller size
 * a backoff off a number that is not there.
 */
function readRateLimit(headers: Headers): RateLimit | undefined {
  const limit = intHeader(headers, "RateLimit-Limit");
  const remaining = intHeader(headers, "RateLimit-Remaining");
  const resetSeconds = intHeader(headers, "RateLimit-Reset");
  const policy = headers.get("RateLimit-Policy");
  if (limit === undefined || remaining === undefined || resetSeconds === undefined || !policy) {
    return undefined;
  }
  return { limit, remaining, resetSeconds, policy };
}

function readConcurrency(headers: Headers): Concurrency | undefined {
  const limit = intHeader(headers, "Mirelo-Concurrency-Limit");
  if (limit === undefined) return undefined;
  const current = intHeader(headers, "Mirelo-Concurrency-Current");
  return current === undefined ? { limit } : { limit, current };
}

/** `true` / `false` as sent, and undefined when the header is absent — the tri-state is the point. */
function readTestAccount(headers: Headers): boolean | undefined {
  const raw = headers.get("Mirelo-Test-Account");
  if (raw === null) return undefined;
  return raw.trim().toLowerCase() === "true";
}

export function readV3Meta(response: Response, url: string): ResponseMeta {
  const headers = response.headers;
  return {
    status: response.status,
    version: headers.get("Mirelo-Version") ?? undefined,
    rateLimit: readRateLimit(headers),
    concurrency: readConcurrency(headers),
    retryAfterSeconds: intHeader(headers, "Retry-After"),
    // The schema sends this only when true, so presence alone is the signal.
    idempotentReplayed: headers.get("Idempotent-Replayed") !== null,
    testAccount: readTestAccount(headers),
    traceId: headers.get("x-trace-id") ?? undefined,
    path: pathOf(url),
  };
}

interface V3ErrorBodyWire {
  error?: {
    code?: string;
    message?: string;
    param?: string;
    retryable?: boolean;
    request_id?: string;
    credit_recovery?: unknown;
  };
}

async function parseV3Error(response: Response, url: string): Promise<MireloResponseError> {
  const meta = readV3Meta(response, url);
  let wire: V3ErrorBodyWire["error"];
  try {
    wire = ((await response.json()) as V3ErrorBodyWire).error;
  } catch {
    // A gateway between us and the API can answer with HTML. Falling back keeps the allowances
    // and the status, which are the two things a caller acts on.
  }
  return new MireloResponseError({
    message: wire?.message ?? response.statusText ?? "Request failed",
    code: wire?.code ?? "server_error",
    httpStatus: response.status,
    path: meta.path,
    param: wire?.param,
    retryable: wire?.retryable ?? false,
    requestId: wire?.request_id,
    retryAfterSeconds: meta.retryAfterSeconds,
    rateLimit: meta.rateLimit,
    concurrency: meta.concurrency,
    creditRecoveryRaw: wire?.credit_recovery,
  });
}

export interface LinkedController {
  signal: AbortSignal;
  release(): void;
}

/**
 * Abort on our own timeout OR on the caller's signal, without `AbortSignal.any` — which is
 * newer than the oldest runtime a plugin bundles.
 */
export function linkedController(
  timeoutMs: number,
  signal: AbortSignal | undefined,
): LinkedController {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  return {
    signal: controller.signal,
    release(): void {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * The caller stopped waiting.
 *
 * `aborted` is deliberately not one of the server's codes and is not dressed up as one: nothing
 * rejected this request. It is the spelling v2's `Job.wait` already used, so a caller handling
 * both surfaces branches on one value.
 */
export function abortedError(message: string, url?: string): MireloResponseError {
  return new MireloResponseError({
    message,
    code: "aborted",
    httpStatus: 0,
    ...(url === undefined ? {} : { path: pathOf(url) }),
  });
}

/** Our own timeout ran out: worth trying again, unlike a cancellation. */
function timedOutError(url: string): MireloResponseError {
  return new MireloResponseError({
    message: "Request timed out",
    code: "temporarily_unavailable",
    httpStatus: 408,
    path: pathOf(url),
    retryable: true,
  });
}

function classifyTransportError(e: unknown, url: string): MireloResponseError | null {
  if (e instanceof DOMException && e.name === "AbortError") return timedOutError(url);
  if (e instanceof TypeError) {
    return new MireloResponseError({
      message: e.message,
      code: "temporarily_unavailable",
      httpStatus: 0,
      path: pathOf(url),
      retryable: true,
      // The runtime hangs why on it (a DNS failure, a refused connection, a certificate), which
      // the message alone ("fetch failed") does not say.
      cause: e,
    });
  }
  return null;
}

export interface V3Result<T> {
  data: T;
  meta: ResponseMeta;
}

export interface V3RequestInit {
  method: "GET" | "POST";
  /** Path from the API root, ex: `/v3/text-to-sfx/generations`. */
  path: string;
  body?: unknown;
  /**
   * Seconds to hold the request open server-side while the job runs. The API publishes the
   * range it accepts and rejects anything outside it rather than clamping, so the bound is not
   * restated here where it could drift.
   */
  waitSeconds?: number;
  idempotencyKey?: string;
  signal?: AbortSignal;
  /**
   * Whether an attempt whose outcome is unknown may simply be sent again.
   *
   * Defaults to true, which is right for every read and for preflight: none of them starts
   * work, so a repeat costs a round trip and nothing else.
   *
   * A create must set it from whether it carries an `Idempotency-Key`. Without one the server
   * treats a repeat as new work, so a first attempt that started a job and then lost its
   * response would be generated — and charged — twice by the retry. With one, the second
   * attempt returns the original job, which is the whole reason the header exists.
   */
  repeatable?: boolean;
}

function requestUrl(config: HttpConfig, init: V3RequestInit): string {
  const url = new URL(`${config.baseUrl}${init.path}`);
  if (init.waitSeconds !== undefined) url.searchParams.set("wait", String(init.waitSeconds));
  return url.toString();
}

function requestHeaders(config: HttpConfig, init: V3RequestInit): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    ...config.extraHeaders,
  };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.idempotencyKey !== undefined) headers["Idempotency-Key"] = init.idempotencyKey;
  return headers;
}

/**
 * How long to wait before the next attempt.
 *
 * The server's own figure when it gave one — it knows what the limiter or the queue is doing,
 * and an exponential guess layered on top of it is just a longer wrong answer.
 */
function backoffMsFor(config: HttpConfig, lastError: MireloResponseError, attempt: number): number {
  if (lastError.retryAfterSeconds !== undefined) return lastError.retryAfterSeconds * 1000;
  return config.backoffMs * Math.pow(2, attempt - 1);
}

/** A response read to the end: the payload, or the failure this attempt should carry forward. */
type Attempt<T> = { ok: true; result: V3Result<T> } | { ok: false; error: MireloResponseError };

async function readAttempt<T>(
  response: Response,
  target: string,
  init: V3RequestInit,
): Promise<Attempt<T>> {
  if (response.ok) {
    return {
      ok: true,
      result: { data: (await response.json()) as T, meta: readV3Meta(response, target) },
    };
  }

  const error = await parseV3Error(response, target);
  // Reading that body is what an abort is most likely to have interrupted, and `parseV3Error`
  // swallows the failure to keep the status the headers already gave us. Checked here so a
  // cancelled request answers `aborted` rather than whatever the server had started to say.
  if (init.signal?.aborted) throw abortedError("Request aborted", target);
  // Never retried whatever `retryable` says: the caller decides, because only they know whether
  // an idempotency key makes a second create safe.
  if (response.status >= 400 && response.status < 500) throw error;
  return { ok: false, error };
}

export async function v3Request<T>(config: HttpConfig, init: V3RequestInit): Promise<V3Result<T>> {
  const target = requestUrl(config, init);
  const headers = requestHeaders(config, init);

  let lastError: MireloResponseError = new MireloResponseError({
    message: "Request failed",
    code: "server_error",
    httpStatus: 500,
    path: pathOf(target),
    retryable: true,
  });

  // A request that is not repeatable gets exactly one attempt, whatever `retries` says. The
  // option cannot distinguish a lost response from a request that never arrived, and only one
  // of those is safe to send again.
  const attempts = init.repeatable === false ? 0 : config.retries;

  for (let attempt = 0; attempt <= attempts; attempt++) {
    if (attempt > 0) {
      await sleepUnlessAborted(backoffMsFor(config, lastError, attempt), init.signal);
      // Gave up during the wait. Sending the retry anyway would spend a request nobody is
      // listening for, and on a create that is a job nobody will collect.
      if (init.signal?.aborted) throw abortedError("Request aborted", target);
    }

    const linked = linkedController(config.timeoutMs, init.signal);
    try {
      const response = await fetch(target, {
        method: init.method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: linked.signal,
      });

      const outcome = await readAttempt<T>(response, target, init);
      if (outcome.ok) return outcome.result;
      lastError = outcome.error;
    } catch (e) {
      if (e instanceof MireloError) throw e;
      const classified = classifyTransportError(e, target);
      if (classified === null) throw e;
      // An abort reaches here as our own timeout would, because that is all `AbortError` says.
      // Only the signal can tell the two apart, and they are different answers: a decision the
      // caller made, against a service that did not respond in time.
      if (init.signal?.aborted) throw abortedError("Request aborted", target);
      lastError = classified;
    } finally {
      // Released only once the body has been read, not when the headers arrived. A response
      // that stalls mid-body is the case a timeout released early cannot cover, and it leaves
      // the request pending with nothing to end it.
      linked.release();
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// Asset upload
// ---------------------------------------------------------------------------

const HEX = "0123456789abcdef";

function randomBoundary(): string {
  const bytes = new Uint8Array(16);
  const webCrypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } })
    .crypto;
  if (typeof webCrypto?.getRandomValues === "function") {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (const byte of bytes) out += (HEX[byte >> 4] ?? "0") + (HEX[byte & 0xf] ?? "0");
  return `----MireloSdkBoundary${out}`;
}

/** Quote-escape a form-data parameter, so a field name can never end the header early. */
function quoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * UTF-8 bytes for a string.
 *
 * `TextEncoder` where the runtime has one, and a hand-rolled encoder where it does not — which
 * is UXP, the runtime the Adobe plugin embeds this SDK in. It is not a browser and implements a
 * curated subset of the web platform; `TextEncoder` is outside it, so the multipart builder
 * below threw `ReferenceError: TextEncoder is not defined` before a single byte reached storage.
 * The same class of problem as the `Blob` this file already avoids, and the reason to check a
 * global rather than assume it.
 */
function utf8Bytes(value: string): Uint8Array {
  const Encoder = (globalThis as { TextEncoder?: new () => { encode(input: string): Uint8Array } })
    .TextEncoder;
  return Encoder === undefined ? encodeUtf8(value) : new Encoder().encode(value);
}

/**
 * UTF-8 from UTF-16 code units, byte for byte what `TextEncoder` produces.
 *
 * Exported for the parity test against the real one, not for callers.
 */
export function encodeUtf8(value: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let point = value.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff) {
      const low = value.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        // A surrogate PAIR is one code point. Encoding the halves separately would emit six
        // bytes of nothing for every emoji in a filename.
        point = 0x10000 + ((point - 0xd800) << 10) + (low - 0xdc00);
        i++;
      } else {
        // A lone surrogate is not a code point. `TextEncoder` substitutes U+FFFD rather than
        // emitting invalid UTF-8, and a body S3 cannot decode is a failed upload.
        point = 0xfffd;
      }
    } else if (point >= 0xdc00 && point <= 0xdfff) {
      point = 0xfffd;
    }

    if (point < 0x80) {
      out.push(point);
    } else if (point < 0x800) {
      out.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    } else if (point < 0x10000) {
      out.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    } else {
      out.push(
        0xf0 | (point >> 18),
        0x80 | ((point >> 12) & 0x3f),
        0x80 | ((point >> 6) & 0x3f),
        0x80 | (point & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

/**
 * The multipart body for a presigned POST, built by hand.
 *
 * Not `FormData`, for two reasons. Order: S3 ignores every field that follows the `file` part,
 * and the policy fails if one it signed never arrived — so the fields have to go first, in the
 * order given, and a hand-built body is where that is visible rather than inherited from an
 * implementation detail. And bytes: `FormData` needs a `Blob`, and UXP's `Blob` corrupts S3
 * uploads in the Adobe plugin — the same reason `putBytes` sends a raw `Uint8Array` on v2.
 */
export function buildMultipartBody(
  fields: Record<string, string>,
  file: { bytes: Uint8Array; filename: string },
): { body: Uint8Array; contentType: string } {
  const boundary = randomBoundary();
  const chunks: Uint8Array[] = [];

  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      utf8Bytes(
        `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"\r\n\r\n${value}\r\n`,
      ),
    );
  }

  // Last, and named `file`. No part-level Content-Type: the stored object's type comes from the
  // signed `Content-Type` FIELD, which is already in `fields`, and a second spelling here could
  // only ever disagree with it.
  chunks.push(
    utf8Bytes(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoted(file.filename)}"\r\n\r\n`,
    ),
  );
  chunks.push(file.bytes);
  chunks.push(utf8Bytes(`\r\n--${boundary}--\r\n`));

  return {
    body: concatBytes(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Storage's answers that mean the bytes did not all arrive, so the same form can be sent again.
 *
 * `RequestTimeout` is S3 closing a connection that went quiet mid-body, which is what a weak
 * uplink produces; `IncompleteBody` is a body that ended before the form did. Every other 4xx
 * is about the form itself (a policy it fails, an empty file), and sending it again gets the
 * same answer.
 */
const RESENDABLE_STORAGE_CODES = new Set(["RequestTimeout", "IncompleteBody"]);

/**
 * How many times one upload is sent again after a resendable failure.
 *
 * Fixed rather than the client's `retries`, which defaults to 0 because a create without an
 * `Idempotency-Key` is not safe to repeat. This POST always is: the signed form names one key,
 * so a resend overwrites whatever a refused attempt may have written, and nothing reads the
 * object before the caller's own 2xx. A resend after the policy has expired is refused with a
 * 403, which ends it.
 */
const UPLOAD_RETRIES = 2;

/** First pause before a resend, doubled for each one after. */
const UPLOAD_BACKOFF_MS = 1_000;

/** The `<Code>` of an S3 error document, ex: `<Error><Code>RequestTimeout</Code>…</Error>`. */
const STORAGE_ERROR_CODE = /<Code>([A-Za-z0-9]{1,64})<\/Code>/;

/** The error document's code, undefined when it names none, or null when it could not be read. */
async function storageErrorCode(response: Response): Promise<string | undefined | null> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return null;
  }
  return STORAGE_ERROR_CODE.exec(text)?.[1];
}

function storageRefusal(
  response: Response,
  storageCode: string | undefined,
  url: string,
): MireloResponseError {
  // A 5xx is a temporary storage failure whose write outcome is unknown; the two codes mean
  // the bytes did not all arrive. Either way the same signed form can simply go again.
  const retryable =
    response.status >= 500 ||
    (storageCode !== undefined && RESENDABLE_STORAGE_CODES.has(storageCode));
  return new MireloResponseError({
    message: `Upload failed: ${response.status} ${storageCode ?? response.statusText}`.trim(),
    code: response.status === 403 ? "invalid_asset" : "server_error",
    httpStatus: response.status,
    path: pathOf(url),
    retryable,
  });
}

/**
 * One POST of the form. Resolves to nothing once storage has it, or to the failure a resend may
 * fix: a refusal storage answered with (`retryable` when a resend can help), or a connection
 * that failed before any answer, which is `retryable`. The deadline running out or the caller's
 * cancellation rejects instead, since a resend can fix neither.
 */
async function postUploadForm(
  url: string,
  form: { body: Uint8Array; contentType: string },
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<MireloResponseError | undefined> {
  const linked = linkedController(options.timeoutMs, options.signal);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": form.contentType },
      body: form.body as unknown as BodyInit,
      signal: linked.signal,
    });
    if (response.ok) return undefined;

    // S3 answers XML rather than our envelope. Its code is the one thing that says why, and a
    // status line alone left every refusal looking the same.
    const read = await storageErrorCode(response);
    if (options.signal?.aborted) throw abortedError("Media upload aborted", url);
    // Our own deadline cut the body short. That is this upload timing out, the same answer as
    // had it fired a moment earlier, not a refusal storage never explained. Any other unreadable
    // body falls back to the status line.
    if (read === null && linked.signal.aborted) throw timedOutError(url);
    return storageRefusal(response, read ?? undefined, url);
  } catch (e) {
    if (e instanceof MireloError) throw e;
    // Before classification, for the same reason the JSON path checks it: an `AbortError` cannot
    // say whether our timeout fired or the caller stopped, and a cancelled upload reported as a
    // retryable timeout invites a client to send the whole file again.
    if (options.signal?.aborted) throw abortedError("Media upload aborted", url);
    const classified = classifyTransportError(e, url);
    if (classified === null) throw e;
    // A connection that dropped or never opened: the same signed form can simply go again. Our
    // own deadline firing is a timeout instead, and leaves no time for a resend.
    if (e instanceof TypeError) return classified;
    throw classified;
  } finally {
    linked.release();
  }
}

/**
 * Send the bytes to storage.
 *
 * No `Authorization` header — the upload is authorized by the signed fields, and sending one
 * makes S3 reject the request. `Content-Length` is left to `fetch`: setting it by hand truncates
 * the body and the connection resets a few megabytes in.
 *
 * A refusal that can be resent goes again with the same ticket, up to {@link UPLOAD_RETRIES}
 * times. `timeoutMs` is one deadline for all of them, counted from the first attempt: the first
 * keeps the whole allowance, a resend gets what is left, and none starts when its pause would
 * reach the deadline. So a refusal that arrives late ends the upload instead of starting another
 * full transfer. A connection that fails before storage answers is resent the same way: a reset
 * or a dropped network is often gone a second later.
 */
export async function uploadToAssetTicket(
  ticket: { uploadUrl: string; fields: Record<string, string>; maxBytes: number },
  bytes: Uint8Array,
  options: { timeoutMs: number; filename?: string; signal?: AbortSignal },
): Promise<void> {
  if (bytes.length > ticket.maxBytes) {
    // Refused locally rather than by S3, which answers a bare 400 with an XML body.
    throw new MireloResponseError({
      message: `Upload is ${bytes.length} bytes and this ticket allows ${ticket.maxBytes}. Send a smaller or compressed file.`,
      code: "payload_too_large",
      httpStatus: 413,
      path: pathOf(ticket.uploadUrl),
    });
  }

  const form = buildMultipartBody(ticket.fields, {
    bytes,
    filename: options.filename ?? "file",
  });

  const deadline = Date.now() + options.timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const refusal = await postUploadForm(ticket.uploadUrl, form, {
      timeoutMs: deadline - Date.now(),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (refusal === undefined) return;

    const pauseMs = UPLOAD_BACKOFF_MS * Math.pow(2, attempt);
    if (!refusal.retryable || attempt >= UPLOAD_RETRIES || Date.now() + pauseMs >= deadline) {
      throw refusal;
    }
    await sleepUnlessAborted(pauseMs, options.signal);
    // Gave up during the pause: the resend would be a whole file nobody is waiting for.
    if (options.signal?.aborted) throw abortedError("Media upload aborted", ticket.uploadUrl);
    // A pause can end late (a host that slept through it), and a resend past the deadline would
    // start a transfer only to be cut off at once. The refusal is the honest answer.
    if (Date.now() >= deadline) throw refusal;
  }
}
