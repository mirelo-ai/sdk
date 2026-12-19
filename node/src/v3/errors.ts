/**
 * The v3 failure a caller sees.
 *
 * Extends {@link MireloError} rather than replacing it, so a plugin mid-migration keeps one
 * `catch (e) { if (e instanceof MireloError) … }` across both surfaces. What v3 adds is what
 * v2 had no answer for: the field to blame, whether a retry is worth making, the request id to
 * quote, and the two allowances — rate limit and in-flight jobs — that say WHY a 429 happened.
 */

import { mapCreditRecovery, MireloError } from "../types.js";
import type { AnyErrorCode, Concurrency, OpenEnum, RateLimit } from "./types.js";

export interface ResponseErrorInit {
  message: string;
  code: string;
  httpStatus: number;
  path?: string;
  param?: string;
  retryable?: boolean;
  requestId?: string;
  retryAfterSeconds?: number;
  rateLimit?: RateLimit;
  concurrency?: Concurrency;
  creditRecoveryRaw?: unknown;
  /** The failure underneath: for a request that never got a response, the runtime's own error. */
  cause?: unknown;
}

export class MireloResponseError extends MireloError {
  /**
   * The error code: one of the API's, or one of the SDK's own two.
   *
   * Typed open, because v3 reserves codes before returning them and a client that throws on one
   * it does not know is the failure mode the taxonomy exists to avoid. {@link ClientErrorCode}
   * covers the values that never come from the server.
   *
   * Two 429s are deliberately distinct rather than one generic "too many requests":
   * `rate_limited` is the request-rate limiter, `concurrency_limit_reached` is the in-flight
   * job ceiling. Only the second is fixed by waiting for your OWN work to finish.
   */
  declare readonly code: OpenEnum<AnyErrorCode>;

  /** The request field to blame, in dotted form (ex: `input.prompt`), when one field is. */
  readonly param: string | undefined;

  /**
   * Whether sending the same request again is worth trying, as the server judged it. Not
   * inferable from the status: a 400 for an expired presigned URL is worth retrying and a 402
   * never is. The SDK does not act on this itself for API calls: automatic retries stay opt-in
   * (`retries`, 0 by default) and never cover 4xx, so a caller that wants the recovery has to
   * read it.
   *
   * A media upload is the exception. When storage refuses it with a 5xx (a temporary failure
   * that may or may not have written anything) or a 400 `RequestTimeout` / `IncompleteBody`
   * (the bytes did not all arrive), or the connection fails before storage answers, the SDK
   * sends the same signed form again a couple of times
   * before giving up, whatever `retries` says, because replaying it can only overwrite the one
   * key the ticket names. On an upload failure, `true` means a fresh upload may help: trying
   * again mints a new ticket and sends the whole file. It does not mean the resends ran: a
   * refusal that arrives too close to the deadline, or the SDK's own timeout, sets it before
   * any resend.
   */
  readonly retryable: boolean;

  /** Quote this when reporting a failure that persists. */
  readonly requestId: string | undefined;

  /** Seconds the server asked you to wait, when it named one. */
  readonly retryAfterSeconds: number | undefined;

  readonly rateLimit: RateLimit | undefined;

  /** Present on `concurrency_limit_reached`, where `current` is the count that refused you. */
  readonly concurrency: Concurrency | undefined;

  /**
   * For a request that never got a response, the runtime's own failure: undici's
   * `TypeError: fetch failed` with the reason (`ENOTFOUND`, a certificate code…) on its own
   * `cause`. Declared here too for runtimes whose `Error` type has no `cause`.
   */
  declare readonly cause?: unknown;

  constructor(init: ResponseErrorInit) {
    super(
      init.message,
      init.code,
      init.httpStatus,
      init.path,
      mapCreditRecovery(init.creditRecoveryRaw),
    );
    this.name = "MireloResponseError";
    this.param = init.param;
    this.retryable = init.retryable ?? false;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.rateLimit = init.rateLimit;
    this.concurrency = init.concurrency;
    if (init.cause !== undefined) this.cause = init.cause;
  }
}

/** True when this failure is the in-flight ceiling rather than the request-rate limiter. */
export function isConcurrencyLimit(error: unknown): error is MireloResponseError {
  return error instanceof MireloResponseError && error.code === "concurrency_limit_reached";
}
