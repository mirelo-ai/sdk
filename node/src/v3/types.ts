/**
 * The v3 API's types, in this SDK's spelling.
 *
 * These are v3 shapes rather than v2's: a finished job carries per-variant status and the
 * per-file facts, not a flat list of URLs. Callers see `result.outputs[].variants[].files.audio`
 * and decide for themselves what a partly-failed job means, which is the whole reason the
 * plugins are moving.
 *
 * Field NAMES are camelCased the way the rest of this SDK spells them — `durationMs`,
 * `isTestAccount`, `sampleRate`. Enum VALUES are the wire's own — `partially_succeeded`,
 * `view_plans` — because a value is data a caller compares against, not an identifier.
 */

import type {
  BillingMode,
  CreditRecovery,
  CreditRecoveryAction,
  CreditProvisioningState,
} from "../types.js";

export type { BillingMode, CreditRecovery, CreditRecoveryAction };

/**
 * An enum the API declares open.
 *
 * v3 reserves values before it returns them and asks clients to tolerate one they do not
 * recognise rather than fail. Spelled this way so a known value still autocompletes while an
 * unknown one type-checks instead of forcing every caller into a cast.
 */
export type OpenEnum<T extends string> = T | (string & Record<never, never>);

/** Containers, and for the lossy ones the encoding rate in kbps. */
export type AudioFormat =
  | "wav"
  | "flac"
  | "mp3_128"
  | "mp3_192"
  | "mp3_256"
  | "mp3_320"
  | "m4a_128"
  | "m4a_192"
  | "m4a_256";

/**
 * How many channels a generated result has. Treat the list as open: a layout can be added without a
 * new API version. Which ones a model takes for you is on each operation as `channelLayouts`.
 */
export type ChannelLayout = "mono" | "stereo";

/**
 * What kind of audio an output is. `mix` is the finished result; the rest are the separated
 * parts that went into it. Which of them a model can produce is on the model as `stems`.
 */
export type OutputType = "mix" | "speech" | "music" | "sfx" | "ambience";

/** What a video-to-sfx request returns: the sound alone, or your clip with the sound on it. */
export type OutputMedia = "audio" | "video";

export type JobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "partially_succeeded"
  | "failed"
  | "canceled"
  | "expired";

/** The four collections' `object` discriminators, kept so a job still names its collection. */
export type JobObject =
  | "text_to_sfx.generation"
  | "video_to_sfx.generation"
  | "extend.edit"
  | "inpaint.edit";

/** Which endpoints a model serves. A family absent from `operations` is not served. */
export type OperationFamily = "text-to-sfx" | "video-to-sfx" | "extend" | "inpaint";

export type ErrorCode =
  | "invalid_request"
  | "invalid_region"
  | "capability_unsupported"
  | "model_not_found"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "no_active_subscription"
  | "insufficient_credits"
  | "idempotency_conflict"
  | "payload_too_large"
  | "invalid_video"
  | "video_url_unreachable"
  | "video_format_unsupported"
  | "video_too_short"
  | "invalid_audio"
  | "audio_url_unreachable"
  | "audio_format_unsupported"
  | "invalid_asset"
  | "asset_not_ready"
  | "audio_too_short"
  | "audio_too_long"
  | "moderation_blocked"
  | "rate_limited"
  | "concurrency_limit_reached"
  | "upstream_rate_limited"
  | "generation_failed"
  | "generation_timeout"
  | "result_unreadable"
  | "temporarily_unavailable"
  | "server_error";

/**
 * Codes the SDK raises on its own, which the API never sends.
 *
 * Kept out of {@link ErrorCode} rather than folded into it: that union is the server's published
 * taxonomy, and adding a value the API cannot return would make it describe an answer no request
 * can produce. Both mean this client stopped waiting, not that anything failed:
 *
 * - `aborted` - your signal fired.
 * - `timeout` - a local deadline passed. NOT the server's `generation_timeout`, which means the
 *   generation itself died and is retried by sending the create again. Here the job is probably
 *   still running, so poll it rather than starting a second one.
 */
export type ClientErrorCode = "aborted" | "timeout";

/** Every code a {@link OpenEnum} error can carry: the API's taxonomy plus the SDK's own. */
export type AnyErrorCode = ErrorCode | ClientErrorCode;

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

/** A piece of media on the wire: an asset you uploaded, or a URL we can fetch. */
export type MediaRef = { type: "asset"; id: string } | { type: "url"; url: string };

export interface AssetTicket {
  /** Pass this as `{ type: "asset", id }` wherever a request takes media. */
  id: string;
  /** POST a multipart body here. No `Authorization` header — `fields` is the authorization. */
  uploadUrl: string;
  /** When the grant stops working. Bounds when the upload may START, not how long the asset lasts. */
  uploadExpiresAt: string;
  /**
   * The largest body storage will accept. A condition of the upload policy, so S3 refuses an
   * oversized file itself and nothing is stored. Per-request — read it rather than assuming.
   */
  maxBytes: number;
  /**
   * The form fields to send, each exactly as given and all of them BEFORE the file part —
   * S3 ignores anything after the file. Treat the set as opaque: what has to be signed is a
   * storage decision and can change.
   */
  fields: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export interface AudioFile {
  /** Download link, valid until `urlExpiresAt`. Poll the job again for a fresh one. */
  url: string;
  urlExpiresAt: string;
  bytes: number;
  format: OpenEnum<AudioFormat>;
  /**
   * THIS FILE's rate, which is not always the model's. A `speech` stem under
   * `preserveSpeech` is separated out of your own audio rather than generated, so it comes
   * back at the separation's rate. Read it from here, never from the model.
   */
  sampleRate: number;
  /** This file's channel count, the same way `sampleRate` is its rate. */
  channels: number;
  durationMs: number;
}

/** Your video window as an MP4 with the generated sound in place of its soundtrack. */
export interface VideoFile {
  /** Download link, valid until `urlExpiresAt`. Poll the job again for a fresh one. */
  url: string;
  urlExpiresAt: string;
  bytes: number;
  format: OpenEnum<"mp4">;
  durationMs: number;
}

export interface Variant {
  index: number;
  /**
   * Check this before reading `files`. A variant the model produced but whose file could not
   * be described is present here as `failed`, so an entry existing is not an entry you can use.
   */
  status: OpenEnum<"succeeded" | "failed">;
  /**
   * Null when `status` is `failed`. Otherwise exactly one of the two is set: `video` only for
   * `output.media: "video"`, and even then a variant can come back as `audio` when the sound
   * could not be put onto the clip, so read whichever is present.
   */
  files: { audio?: AudioFile; video?: VideoFile } | null;
  /**
   * Where this variant's file is audible on the source video, in order. A sound separated from a
   * mix comes back as long as the clip and silent wherever it does not play: place it as one clip
   * per span, each cut from this same file. Empty when the file is silent throughout. Null when
   * the output is not a separated sound.
   */
  audibleSpans: { startMs: number; endMs: number }[] | null;
}

/** Everything about an output that is knowable before any audio exists. */
export interface PlannedOutput {
  index: number;
  type: OpenEnum<OutputType>;
  /** A specific name when this output is one detected sound rather than a whole category. */
  label: string | null;
  /** Where this belongs on the timeline, when the model placed it. */
  startMs: number | null;
  endMs: number | null;
  /**
   * The role a separated sound plays. Treat the list as open. Null for anything that is not a
   * separated sound, and for a plan saved before the field existed.
   */
  category: OpenEnum<"foreground" | "background" | "swoosh"> | null;
  /**
   * Where the sound itself begins and ends on the source video. `startMs` and `endMs` are the
   * generated window, which reaches past the sound to give each end some lead-in and tail audio,
   * so trim the clip to this span. Null in the same cases as `category`.
   */
  soundStartMs: number | null;
  soundEndMs: number | null;
  /** This output's share of the debit, on the same requested-count basis as the job's `credits`. */
  credits: number;
  /**
   * How many alternatives were attempted.
   *
   * Do NOT compare it with `variants.length` to detect a partial failure: a variant that was
   * never produced is absent, but one whose file could not be described is present as
   * `failed`, which leaves the lengths equal. Read `status` here and on each variant.
   */
  variantsRequested: number;
}

export interface Output extends PlannedOutput {
  /** The partial-failure check: it covers both shapes a shortfall takes. */
  status: OpenEnum<"succeeded" | "partially_succeeded" | "failed">;
  gainDb: number | null;
  /** The stored generation behind this output, to attach feedback to later. Null when none was kept. */
  generationId: string | null;
  variants: Variant[];
}

export interface JobError {
  outputIndex: number | null;
  variantIndex: number | null;
  code: OpenEnum<ErrorCode>;
  message: string;
  /**
   * Whether sending the same request again is worth trying. Published rather than inferred
   * from a status code, which this error does not have — it arrives inside a `200` poll.
   */
  retryable: boolean;
}

/**
 * A job, identical across all four collections except `object`.
 *
 * One difference from the wire, and only one: the single-output collections return
 * `result.output` while video-to-sfx returns `result.outputs`, so a caller would otherwise
 * write the same rendering twice. Normalised here to `result.outputs`, which is a list of one
 * for text-to-sfx, extend and inpaint. Nothing is dropped, and `object` still names the
 * collection. `result` stays nullable because that is a real state: there is no result until
 * the job finishes.
 */
export interface Job {
  id: string;
  object: OpenEnum<JobObject>;
  /** Keep polling until it is final: succeeded, partially_succeeded, failed, canceled or expired. */
  status: OpenEnum<JobStatus>;
  /** Public model release used for this job. */
  model: string;
  /** The seed actually used, whether you sent one or we chose it. */
  seed?: number;
  createdAt: string;
  /** Null while the job is still queued or running, and on an `expired` job that never finished. */
  completedAt: string | null;
  expiresAt: string;
  /**
   * Roughly how far along, as a fraction. Derived from elapsed time against `estimatedMs`, so
   * it climbs towards 1 without reaching it. Absent once the job is final.
   */
  progress?: number;
  /** How long this job is expected to take, from `createdAt`. Size your own timeout from this. */
  estimatedMs?: number;
  /**
   * What was actually debited, which is not always what the outputs suggest: billing is
   * all-or-nothing on the variant count you REQUESTED, so a `partially_succeeded` job reports
   * the full charge. Null while unfinished, and on an organization key.
   */
  credits: number | null;
  errors: JobError[];
  urls: { self: string };
  /** Null until the job reaches a final state. */
  result: { outputs: Output[] } | null;
}

/** Whether this status means the job is done, however it turned out. */
export function isJobFinal(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "partially_succeeded" ||
    status === "failed" ||
    status === "canceled" ||
    status === "expired"
  );
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export interface Preflight {
  /** What this request costs if it succeeds. On an organization key this is the list price. */
  credits: number;
  estimatedMs: number;
  /**
   * Present only alongside `outputs`. Pass it back as `plan` on the real request and the
   * detection is not repeated: the same parts are generated and you are billed from this quote.
   */
  planId?: string;
  /** When `planId` stops being accepted. Preflight again after that. */
  planExpiresAt?: string;
  /**
   * What the real request would produce, in the order it would come back. Present only when
   * the request asks for separated stems.
   */
  outputs?: PlannedOutput[];
  /**
   * Whether this request can be funded, and the one step to take if not — the same object a
   * 402 carries. Affordable means all three at once: `provisioningState` is `ready`,
   * `recoveryAction` is null, and `creditShortfall` is 0. Absent on a key that is not metered.
   */
  creditRecovery?: CreditRecovery;
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export interface ModelOperationLimits {
  durationMs?: {
    min?: number;
    max?: number;
    minWithLoop?: number;
    maxWithLoop?: number;
    maxWithPreserveSpeech?: number;
    /** The stereo ceiling, only where `channelLayouts` lists `stereo`. */
    maxWithStereo?: number;
  };
  /** Extend only. Absent on a model that cannot generate before your source. */
  prependDurationMs?: { min?: number; max?: number };
  /**
   * Extend only. How much NEW audio may be added after your source, which is also what the
   * request is billed on — never the length of the result. `minWithLoop` replaces `min` when
   * `controls.loop` is on; the ceiling does not move with it.
   */
  appendDurationMs?: { min?: number; minWithLoop?: number; max?: number };
  /** Inpaint only. The earliest the replaced section may start. */
  regionStartMs?: { min?: number };
  /** Inpaint only. `endMs` minus `startMs`, which is also what the request is billed on. */
  regionWidthMs?: { min?: number; max?: number };
  numVariants?: { min?: number; max?: number };
  controls?: string[];
  /**
   * The channel layouts this family returns for you: what `output.channelLayout` takes on it. A
   * layout your account cannot ask for is left off. Absent means `mono` only.
   */
  channelLayouts?: OpenEnum<ChannelLayout>[];
  /**
   * The layout a request on this family runs in, and is billed at, when it leaves out
   * `output.channelLayout`. Published where `channelLayouts` is; absent means `mono`.
   * `resolveOperationBounds` sizes and prices a request without a layout for this one.
   */
  defaultChannelLayout?: OpenEnum<ChannelLayout>;
  /**
   * What a stereo request on this family is billed at, in credits per second. Published where
   * `channelLayouts` lists `stereo`; where it is absent, as on a deployment that predates it, a
   * stereo request is billed at the model's `creditsPerSecond`. `resolveOperationBounds` picks
   * the rate for the layout a request sends.
   */
  creditsPerSecondWithStereo?: number;
  /** What video-to-sfx's `output.media` accepts on this model. Absent means `audio` only. */
  media?: OpenEnum<OutputMedia>[];
  /**
   * Request inputs this model accepts but does not always follow, as dotted request paths such
   * as `input.negative_prompt`. Check what comes back rather than relying on them.
   */
  experimental?: string[];
}

/**
 * Keyed by family. Known families autocomplete; an unknown one still reads, because a model
 * gaining an operation should not need an SDK release to be discoverable.
 */
export type ModelOperations = Partial<Record<OperationFamily, ModelOperationLimits>> &
  Record<string, ModelOperationLimits | undefined>;

export interface Model {
  id: string;
  releaseDate?: string;
  status: OpenEnum<"preview" | "general_availability" | "deprecated">;
  /** The model's NATIVE rate. A delivered file reports its own — read that one. */
  audio: { sampleRate: number; channels: number };
  maxPromptChars: number;
  /**
   * The longest `input.negativePrompt` text-to-sfx and video-to-sfx take on this model. 0 means
   * none, and a request that sends one is refused with `capability_unsupported`.
   */
  maxNegativePromptChars: number;
  /** Output types this model can produce. Select multi-stem generation with controls.multiStem. */
  stems: string[];
  controls: string[];
  /**
   * The `output.format` tokens this deployment will actually deliver. Narrower than
   * {@link AudioFormat}, which is every token the API reserves. Separated stems are the one
   * narrowing this does not describe: `controls.multiStem` accepts `wav` alone whatever this says.
   */
  formats: string[];
  operations: ModelOperations;
  /**
   * The base generation rate, to price a request without a round trip:
   * `credits = ceil(billedMs / 1000 * numVariants * creditsPerSecond)`.
   *
   * `billedMs` is the NEW audio: `durationMs` where the whole result is generated,
   * `appendDurationMs` on extend, and the region width on inpaint. `preserveSpeech` adds a
   * separation surcharge this does not cover — use preflight to budget one of those.
   *
   * A mono request's rate. A stereo one is billed at its operation's `creditsPerSecondWithStereo`
   * where that is published: read `resolveOperationBounds(...).creditsPerSecond`, which picks
   * the rate for the layout the request sends.
   */
  creditsPerSecond: number;
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export interface Account {
  accountType: OpenEnum<"user" | "organization">;
  id: string;
  /**
   * The address on the account, so a client holding a key can show whose account it is.
   * Null whenever there is no user behind the key to name — an organization key is billed to
   * the organization and has no payer user. Nullable, not absent: do not coerce it to "".
   */
  email: string | null;
  /**
   * The ledger balance: what has been granted and not yet debited. NOT what the next request
   * may spend — use {@link spendCapacity} for that. Null on unmetered plans.
   */
  creditsAvailable: number | null;
  /**
   * What a request may actually spend right now, which is the number to compare a preflight
   * `credits` against. Lower than `creditsAvailable` while your own jobs hold reservations,
   * higher when the account's agreement allows extra spending. Null on unmetered plans.
   */
  spendCapacity: number | null;
  recoveryAction: CreditRecoveryAction | null;
  recoveryUrl: string | null;
  billingMode: OpenEnum<BillingMode>;
  /** Account readiness when the response was produced. */
  provisioningState: CreditProvisioningState;
  /** Unix epoch milliseconds when pending becomes stalled; null once fulfilled or inapplicable. */
  provisioningDeadline: number | null;
  /**
   * True when this account is flagged internal, read from the `Mirelo-Test-Account` response
   * header rather than the body.
   *
   * **Undefined when the server did not answer** — an organization key gets no value, because
   * the flag lives on a payer user it does not have. Treat that as "unknown", not as a
   * definitive no: overwriting a previously persisted `true` with it would make a stale
   * marker impossible to correct in the other direction.
   */
  isTestAccount?: boolean;
}

// ---------------------------------------------------------------------------
// Response metadata
// ---------------------------------------------------------------------------

export interface RateLimit {
  /** The burst allowance. Larger than the sustained rate in `policy`. */
  limit: number;
  remaining: number;
  /** Seconds from now — NOT a unix timestamp. */
  resetSeconds: number;
  /** The sustained refill, ex: `"v3-read";q=600;w=60`. */
  policy: string;
}

export interface Concurrency {
  /** How many of your jobs may run at once. Published on every v3 response. */
  limit: number;
  /**
   * How many are running now. Absent on routes that start no generation — counting is a query
   * and an account body has no reason to pay for one.
   */
  current?: number;
}

/** What a v3 response said about itself, beyond its body. */
export interface ResponseMeta {
  status: number;
  /** The API behaviour this response was served under. */
  version: string | undefined;
  rateLimit: RateLimit | undefined;
  concurrency: Concurrency | undefined;
  /**
   * Seconds to wait before the next poll. The server caps it, so it answers when to ask again
   * rather than how long the job has left — size a timeout off `estimatedMs` instead.
   */
  retryAfterSeconds: number | undefined;
  /** True only when this response replayed earlier work under an `Idempotency-Key`. */
  idempotentReplayed: boolean;
  /** Tri-state, on `GET /v3/me` alone. Undefined means the server did not answer. */
  testAccount: boolean | undefined;
  traceId: string | undefined;
  /** The request path, never the full URL — a signed query string must not reach a log. */
  path: string;
}
