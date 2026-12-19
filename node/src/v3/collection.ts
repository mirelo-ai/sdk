/**
 * One generation collection, and the three verbs every one of them has.
 *
 * That there is a single class rather than four is what the API is: preflight and create take
 * the same body, and the id in the create's response is what a poll reads. `TParams` is the
 * collection's own request; everything else about a job is identical across them, which is why
 * there is one handle type too.
 */

import type { HttpConfig } from "../http.js";
import { v3Request } from "./http.js";
import { JobHandle, type PollOptions } from "./jobs.js";
import { type JobWire, mapJob, mapPreflight, type PreflightWire } from "./mapping.js";
import type { Preflight } from "./types.js";

export interface CreateOptions extends PollOptions {
  /**
   * Makes a retried create safe: the same key returns the original job instead of starting —
   * and paying for — a second one. A key reused with a DIFFERENT body is a 409, and bodies are
   * compared as sent, so an extra or misspelled field counts as a difference.
   */
  idempotencyKey?: string;
}

export class Collection<TParams> {
  protected readonly _config: HttpConfig;
  protected readonly _path: string;
  private readonly _buildBody: (
    config: HttpConfig,
    params: TParams,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;

  constructor(
    config: HttpConfig,
    path: string,
    buildBody: (
      config: HttpConfig,
      params: TParams,
      signal?: AbortSignal,
    ) => Promise<Record<string, unknown>>,
  ) {
    this._config = config;
    this._path = path;
    this._buildBody = buildBody;
  }

  /**
   * What this request would cost, whether the account can fund it, and — when it asks for
   * separated stems — what it would produce plus the `planId` to send back.
   *
   * Takes the same body as {@link create}, so quoting a request means building it once. Media
   * given as bytes is uploaded here and reused by the create rather than uploaded twice.
   */
  async preflight(params: TParams, options: PollOptions = {}): Promise<Preflight> {
    const body = await this._buildBody(this._config, params, options.signal);
    const { data } = await v3Request<PreflightWire>(this._config, {
      method: "POST",
      path: `${this._path}/preflight`,
      body,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return mapPreflight(data);
  }

  /**
   * Start a job.
   *
   * Answers as soon as the work is accepted — pass `waitSeconds` to hold the request open
   * while it runs, and a short job then comes back finished on this same call.
   *
   * The client's `retries` option is honoured here only with an `idempotencyKey`. Without one
   * a create is not repeatable: a first attempt that started a job and then lost its response
   * would be generated, and charged, a second time by the retry.
   */
  async create(params: TParams, options: CreateOptions = {}): Promise<JobHandle> {
    const body = await this._buildBody(this._config, params, options.signal);
    const { data, meta } = await v3Request<JobWire>(this._config, {
      method: "POST",
      path: this._path,
      body,
      repeatable: options.idempotencyKey !== undefined,
      ...(options.waitSeconds === undefined ? {} : { waitSeconds: options.waitSeconds }),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return new JobHandle(this._config, this._path, mapJob(data), meta);
  }

  /**
   * Read a job this collection created.
   *
   * Scoped to the collection: a job created by another one answers 404 here, so the id and the
   * path have to agree.
   */
  async get(jobId: string, options: PollOptions = {}): Promise<JobHandle> {
    const { data, meta } = await v3Request<JobWire>(this._config, {
      method: "GET",
      path: `${this._path}/${encodeURIComponent(jobId)}`,
      ...(options.waitSeconds === undefined ? {} : { waitSeconds: options.waitSeconds }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return new JobHandle(this._config, this._path, mapJob(data), meta);
  }
}

/** A part of a take that played, in milliseconds from the start of the take. */
export interface HeardRange {
  startMs: number;
  endMs: number;
}

/** What a person did with a generation's takes, for {@link SfxCollection.reportOutcome}. */
export interface TakeOutcome {
  /**
   * The takes they listened to, by the variant's `index`, with the parts that played. A part
   * sent twice counts once, so send everything heard so far each time. A take left out counts as
   * not heard.
   */
  takes?: { index: number; heard: HeardRange[] }[];
  /** The variant they kept: placed on a timeline, inserted or downloaded. */
  keptIndex?: number;
  /** The job this one replaced, when they regenerated or changed the prompt. */
  previousJobId?: string;
}

/** An SFX collection, whose jobs can also report which takes a person heard and kept. */
export class SfxCollection<TParams> extends Collection<TParams> {
  /**
   * Report which of a job's takes your user heard and which one they kept. Mirelo uses it to
   * learn which takes people prefer. Send it again as they listen more or keep another take; the
   * latest kept take wins. `recorded` is false when the job's results are not stored yet (the
   * report is kept and lands once they are, so there is no need to send it again), or when the job
   * was made with an organization key.
   */
  async reportOutcome(
    jobId: string,
    outcome: TakeOutcome,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ recorded: boolean }> {
    const { data } = await v3Request<{ recorded: boolean }>(this._config, {
      method: "POST",
      path: `${this._path.replace(/\/generations$/, "/outcomes")}/${encodeURIComponent(jobId)}`,
      body: {
        takes: (outcome.takes ?? []).map((take) => ({
          index: take.index,
          heard: take.heard.map((range) => ({ start_ms: range.startMs, end_ms: range.endMs })),
        })),
        ...(outcome.keptIndex === undefined ? {} : { kept_index: outcome.keptIndex }),
        ...(outcome.previousJobId === undefined
          ? {}
          : { previous_generation_id: outcome.previousJobId }),
      },
      repeatable: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { recorded: data.recorded };
  }
}
