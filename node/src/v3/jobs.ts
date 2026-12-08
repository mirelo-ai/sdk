/**
 * A running v3 job, and how to follow it.
 *
 * The handle carries the last body it saw and the allowances that came with it, because those
 * are what a caller acts on next: `concurrency.current` against the ceiling before starting
 * another job, `retryAfterSeconds` before polling again.
 *
 * {@link JobHandle.wait} deliberately does NOT throw when a job fails. v2's `Job.wait()` did,
 * and that shape cannot survive v3: a job can finish `partially_succeeded` with two usable
 * variants and one failure, so success and failure are no longer a binary an exception can
 * carry. A final job is returned whatever its status, its `errors` name what went wrong and
 * whether a retry is worth making, and the caller decides what to show. Transport failures
 * still throw — those are not outcomes.
 */

import type { HttpConfig } from "../http.js";
import { MireloResponseError } from "./errors.js";
import { abortedError, linkedController, sleepUnlessAborted, v3Request } from "./http.js";
import { type JobWire, mapJob } from "./mapping.js";
import { isJobFinal, type Concurrency, type Job, type RateLimit } from "./types.js";
import type { ResponseMeta } from "./types.js";

export interface PollOptions {
  /**
   * Hold the request open server-side while the job runs, so a short job comes back on the same
   * round trip instead of on the next poll. The API publishes the range it accepts and rejects
   * anything outside it rather than clamping.
   */
  waitSeconds?: number;
  signal?: AbortSignal;
}

export interface WaitOptions extends PollOptions {
  /** Gap between polls when the server sent no `Retry-After`. */
  pollIntervalMs?: number;
  /**
   * Cap on the server's own `Retry-After`.
   *
   * The server sizes that from the job's estimate, aiming the first poll at a typical finish
   * inside it, and caps it, which is right for load
   * and wrong for a progress bar — a long job would update a handful of times. Raise this to
   * honour the server exactly.
   */
  maxPollIntervalMs?: number;
  /** Defaults to three times the job's own `estimatedMs`, floored at {@link MIN_WAIT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Called with every response, including the first. Use it to drive progress. */
  onPoll?: (job: Job, meta: ResponseMeta) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_POLL_INTERVAL_MS = 5_000;
const MIN_WAIT_TIMEOUT_MS = 5 * 60 * 1_000;

/** The three numbers the poll loop reads, resolved once so the loop itself stays readable. */
interface WaitTiming {
  deadline: number;
  pollIntervalMs: number;
  maxPollIntervalMs: number;
}

export class JobHandle {
  readonly id: string;

  private readonly _config: HttpConfig;
  private readonly _path: string;
  private _job: Job;
  private _meta: ResponseMeta;

  constructor(config: HttpConfig, collectionPath: string, job: Job, meta: ResponseMeta) {
    this._config = config;
    this._path = `${collectionPath}/${encodeURIComponent(job.id)}`;
    this.id = job.id;
    this._job = job;
    this._meta = meta;
  }

  /** The most recent body — from the create, or from the last poll. */
  get job(): Job {
    return this._job;
  }

  /** What the most recent response said about itself, beyond its body. */
  get meta(): ResponseMeta {
    return this._meta;
  }

  get rateLimit(): RateLimit | undefined {
    return this._meta.rateLimit;
  }

  /** Your in-flight jobs as of the last response, and the ceiling they count against. */
  get concurrency(): Concurrency | undefined {
    return this._meta.concurrency;
  }

  /** True once the job is done, however it turned out. */
  get isFinal(): boolean {
    return isJobFinal(this._job.status);
  }

  /** Read the job once. */
  async poll(options: PollOptions = {}): Promise<Job> {
    const { data, meta } = await v3Request<JobWire>(this._config, {
      method: "GET",
      path: this._path,
      ...(options.waitSeconds === undefined ? {} : { waitSeconds: options.waitSeconds }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    this._job = mapJob(data);
    this._meta = meta;
    return this._job;
  }

  /**
   * Poll until the job reaches a final state.
   *
   * Returns the job for every final status — `succeeded`, `partially_succeeded`, `failed`,
   * `canceled` and `expired` — rather than throwing on the bad ones. Read `job.status`, then
   * each output's and each variant's before reading its files.
   *
   * What it DOES throw is this client running out of patience: `timeout` when the deadline
   * passes and `aborted` when the caller's signal fires. Neither says the job stopped — it is
   * probably still running, the handle still has its id, and the recovery is to wait again
   * rather than to create a second one.
   */
  async wait(options: WaitOptions = {}): Promise<Job> {
    const timeoutMs =
      options.timeoutMs ?? Math.max((this._job.estimatedMs ?? 0) * 3, MIN_WAIT_TIMEOUT_MS);
    const timing: WaitTiming = {
      deadline: Date.now() + timeoutMs,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      maxPollIntervalMs: options.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS,
    };

    options.onPoll?.(this._job, this._meta);
    if (this.isFinal) return this._job;

    // The deadline has to bound the polls too, not just the gaps between them. The client's own
    // request timeout is a separate and much longer figure, so a poll that stalls near the
    // deadline would otherwise leave this promise pending well past the limit the caller asked
    // for.
    const linked = linkedController(timeoutMs, options.signal);
    try {
      return await this._pollUntilFinal(options, timing, linked.signal);
    } finally {
      linked.release();
    }
  }

  private async _pollUntilFinal(
    options: WaitOptions,
    timing: WaitTiming,
    deadlineSignal: AbortSignal,
  ): Promise<Job> {
    while (Date.now() < timing.deadline) {
      if (options.signal?.aborted) throw this._aborted();

      // Slept before the read, not after it: the create's own response already carried a
      // `Retry-After`, so polling immediately would ask again inside the window the server
      // just said was pointless.
      await sleepUnlessAborted(this._nextGapMs(timing), options.signal);
      if (options.signal?.aborted) throw this._aborted();
      if (Date.now() >= timing.deadline) break;

      const job = await this._pollWithin(options, deadlineSignal, timing.deadline);
      options.onPoll?.(job, this._meta);
      if (this.isFinal) return job;
    }

    // Checked before the timeout is reported: a wait that ended because the caller stopped
    // caring did not run out of time, and telling them it did sends them to the wrong fix.
    if (options.signal?.aborted) throw this._aborted();
    throw this._timedOut();
  }

  private _nextGapMs(timing: WaitTiming): number {
    const suggestedMs = this._meta.retryAfterSeconds
      ? this._meta.retryAfterSeconds * 1_000
      : timing.pollIntervalMs;
    return Math.min(suggestedMs, timing.maxPollIntervalMs, timing.deadline - Date.now());
  }

  /** A poll whose failure is re-read as this wait's own outcome when the deadline caused it. */
  private async _pollWithin(
    options: WaitOptions,
    signal: AbortSignal,
    deadline: number,
  ): Promise<Job> {
    try {
      return await this.poll({
        ...(options.waitSeconds === undefined ? {} : { waitSeconds: options.waitSeconds }),
        signal,
      });
    } catch (e) {
      if (options.signal?.aborted) throw this._aborted();
      // A timer can fire before the wall clock reaches the same millisecond.
      if (signal.aborted || Date.now() >= deadline) throw this._timedOut();
      throw e;
    }
  }

  private _aborted(): MireloResponseError {
    return abortedError("Job wait aborted", this._path);
  }

  /**
   * This client stopped polling. The job is very likely still running.
   *
   * Deliberately NOT `generation_timeout`, which is the server's own code for a generation that
   * died (504, and in its retryable set, where the documented recovery is to send the create
   * again). Nothing died here, so that recovery would start and bill a second job for work
   * already reserved. `timeout` is the code v2's `Job.wait` used, and `retryable` is false
   * because the create is not what to repeat: the handle still has the id, so poll it again.
   */
  private _timedOut(): MireloResponseError {
    return new MireloResponseError({
      message:
        `Stopped waiting for job ${this.id} before it finished. It may still be running - ` +
        "poll it again rather than creating another.",
      code: "timeout",
      httpStatus: 408,
      path: this._path,
    });
  }
}
