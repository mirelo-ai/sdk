/**
 * The v3 wire, and the one function per shape that renames it.
 *
 * Renaming only. Nothing here narrows, defaults or drops a field: a v3 response says more
 * than v2's did, and the point of the migration is that the caller gets all of it. The one
 * structural change is `result.output` becoming a one-entry `result.outputs`, so the four
 * collections render with one piece of code — see {@link Job}.
 *
 * The wire types are written out rather than inferred from a runtime schema because this
 * package ships no validator. They are the contract `/v3/openapi.json` publishes, and the
 * conformance test checks them against it.
 */

import { mapCreditRecovery } from "../types.js";
import type {
  Account,
  AssetTicket,
  AudioFile,
  Job,
  JobError,
  Model,
  ModelOperationLimits,
  ModelOperations,
  Output,
  PlannedOutput,
  Preflight,
  Variant,
  VideoFile,
} from "./types.js";

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

interface AudioFileWire {
  url: string;
  url_expires_at: string;
  bytes: number;
  format: string;
  sample_rate: number;
  channels: number;
  duration_ms: number;
}

interface VideoFileWire {
  url: string;
  url_expires_at: string;
  bytes: number;
  format: string;
  duration_ms: number;
}

interface SpanWire {
  start_ms: number;
  end_ms: number;
}

interface VariantWire {
  index: number;
  status: string;
  files: { audio?: AudioFileWire; video?: VideoFileWire } | null;
  audible_spans?: SpanWire[];
}

interface PlannedOutputWire {
  index: number;
  type: string;
  label: string | null;
  start_ms: number | null;
  end_ms: number | null;
  category?: string | null;
  sound_start_ms?: number | null;
  sound_end_ms?: number | null;
  credits: number;
  variants_requested: number;
}

interface OutputWire extends PlannedOutputWire {
  status: string;
  gain_db: number | null;
  generation_id: string | null;
  variants: VariantWire[];
}

interface JobErrorWire {
  output_index: number | null;
  variant_index: number | null;
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * The job as any of the four collections sends it.
 *
 * `result` is `{ output }` on text-to-sfx, extend and inpaint, and `{ outputs }` on
 * video-to-sfx. Both are declared here because one reader serves all four paths.
 */
export interface JobWire {
  id: string;
  object: string;
  status: string;
  model: string;
  seed?: number;
  created_at: string;
  completed_at: string | null;
  expires_at: string;
  progress?: number;
  estimated_ms?: number;
  credits: number | null;
  errors: JobErrorWire[];
  urls: { self: string };
  result: { output: OutputWire } | { outputs: OutputWire[] } | null;
}

export interface PreflightWire {
  credits: number;
  estimated_ms: number;
  plan_id?: string;
  plan_expires_at?: string;
  outputs?: PlannedOutputWire[];
  credit_recovery?: unknown;
}

interface ModelOperationLimitsWire {
  duration_ms?: {
    min?: number;
    max?: number;
    min_with_loop?: number;
    max_with_loop?: number;
    max_with_preserve_speech?: number;
    max_with_stereo?: number;
  };
  prepend_duration_ms?: { min?: number; max?: number };
  append_duration_ms?: { min?: number; min_with_loop?: number; max?: number };
  region_start_ms?: { min?: number };
  region_width_ms?: { min?: number; max?: number };
  num_variants?: { min?: number; max?: number };
  controls?: string[];
  channel_layouts?: string[];
  default_channel_layout?: string;
  credits_per_second_with_stereo?: number;
  media?: string[];
  experimental?: string[];
}

export interface ModelWire {
  id: string;
  release_date?: string;
  status: string;
  audio: { sample_rate: number; channels: number };
  max_prompt_chars: number;
  max_negative_prompt_chars: number;
  stems: string[];
  controls: string[];
  formats: string[];
  operations: Record<string, ModelOperationLimitsWire>;
  credits_per_second: number;
}

export interface ModelListWire {
  data: ModelWire[];
}

export interface AccountWire {
  account_type: string;
  id: string;
  email: string | null;
  credits_available: number | null;
  spend_capacity: number | null;
  recovery_action: Account["recoveryAction"];
  recovery_url: string | null;
  billing_mode: string;
  provisioning_state: Account["provisioningState"];
  provisioning_deadline: number | null;
}

export interface AssetTicketWire {
  id: string;
  upload_url: string;
  upload_expires_at: string;
  max_bytes: number;
  fields: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/**
 * Copy a key only when the wire carried it.
 *
 * `progress`, `estimated_ms` and `seed` are absent rather than null at defined moments —
 * a finished job carries no progress, and a job with no row yet has nothing to estimate from.
 * Writing `undefined` into the object instead would make `"progress" in job` true for a job
 * that never reported one.
 */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function mapAudioFile(raw: AudioFileWire): AudioFile {
  return {
    url: raw.url,
    urlExpiresAt: raw.url_expires_at,
    bytes: raw.bytes,
    format: raw.format,
    sampleRate: raw.sample_rate,
    channels: raw.channels,
    durationMs: raw.duration_ms,
  };
}

function mapVideoFile(raw: VideoFileWire): VideoFile {
  return {
    url: raw.url,
    urlExpiresAt: raw.url_expires_at,
    bytes: raw.bytes,
    format: raw.format,
    durationMs: raw.duration_ms,
  };
}

function mapVariant(raw: VariantWire): Variant {
  return {
    index: raw.index,
    status: raw.status,
    // Null and "present but without audio" are different answers, so the null is preserved
    // rather than turned into an empty object.
    files:
      raw.files === null
        ? null
        : {
            ...optional("audio", raw.files.audio && mapAudioFile(raw.files.audio)),
            ...optional("video", raw.files.video && mapVideoFile(raw.files.video)),
          },
    // Absent from a server that predates it, which measured nothing.
    audibleSpans:
      raw.audible_spans?.map((span) => ({ startMs: span.start_ms, endMs: span.end_ms })) ?? null,
  };
}

function mapPlannedOutput(raw: PlannedOutputWire): PlannedOutput {
  return {
    index: raw.index,
    type: raw.type,
    label: raw.label,
    startMs: raw.start_ms,
    endMs: raw.end_ms,
    // Absent on the wire from a server that predates them, so normalised to null here rather
    // than left undefined for the caller to tell apart.
    category: raw.category ?? null,
    soundStartMs: raw.sound_start_ms ?? null,
    soundEndMs: raw.sound_end_ms ?? null,
    credits: raw.credits,
    variantsRequested: raw.variants_requested,
  };
}

function mapOutput(raw: OutputWire): Output {
  return {
    ...mapPlannedOutput(raw),
    status: raw.status,
    gainDb: raw.gain_db,
    generationId: raw.generation_id,
    variants: raw.variants.map(mapVariant),
  };
}

function mapJobError(raw: JobErrorWire): JobError {
  return {
    outputIndex: raw.output_index,
    variantIndex: raw.variant_index,
    code: raw.code,
    message: raw.message,
    retryable: raw.retryable,
  };
}

/** The two `result` spellings as one list. A collection that produces one output gives one entry. */
function mapResult(raw: JobWire["result"]): Job["result"] {
  if (raw === null) return null;
  if ("outputs" in raw) return { outputs: raw.outputs.map(mapOutput) };
  return { outputs: [mapOutput(raw.output)] };
}

export function mapJob(raw: JobWire): Job {
  return {
    id: raw.id,
    object: raw.object,
    status: raw.status,
    model: raw.model,
    ...optional("seed", raw.seed),
    createdAt: raw.created_at,
    completedAt: raw.completed_at,
    expiresAt: raw.expires_at,
    ...optional("progress", raw.progress),
    ...optional("estimatedMs", raw.estimated_ms),
    credits: raw.credits,
    errors: raw.errors.map(mapJobError),
    urls: { self: raw.urls.self },
    result: mapResult(raw.result),
  };
}

export function mapPreflight(raw: PreflightWire): Preflight {
  return {
    credits: raw.credits,
    estimatedMs: raw.estimated_ms,
    ...optional("planId", raw.plan_id),
    ...optional("planExpiresAt", raw.plan_expires_at),
    ...optional("outputs", raw.outputs?.map(mapPlannedOutput)),
    ...optional("creditRecovery", mapCreditRecovery(raw.credit_recovery)),
  };
}

function mapModelOperationLimits(raw: ModelOperationLimitsWire): ModelOperationLimits {
  const duration = raw.duration_ms;
  const append = raw.append_duration_ms;
  return {
    ...optional(
      "durationMs",
      duration && {
        ...optional("min", duration.min),
        ...optional("max", duration.max),
        ...optional("minWithLoop", duration.min_with_loop),
        ...optional("maxWithLoop", duration.max_with_loop),
        ...optional("maxWithPreserveSpeech", duration.max_with_preserve_speech),
        ...optional("maxWithStereo", duration.max_with_stereo),
      },
    ),
    ...optional("prependDurationMs", raw.prepend_duration_ms),
    ...optional(
      "appendDurationMs",
      append && {
        ...optional("min", append.min),
        ...optional("minWithLoop", append.min_with_loop),
        ...optional("max", append.max),
      },
    ),
    ...optional("regionStartMs", raw.region_start_ms),
    ...optional("regionWidthMs", raw.region_width_ms),
    ...optional("numVariants", raw.num_variants),
    ...optional("controls", raw.controls),
    ...optional("channelLayouts", raw.channel_layouts),
    ...optional("defaultChannelLayout", raw.default_channel_layout),
    ...optional("creditsPerSecondWithStereo", raw.credits_per_second_with_stereo),
    ...optional("media", raw.media),
    ...optional("experimental", raw.experimental),
  };
}

export function mapModel(raw: ModelWire): Model {
  // Every family the deployment sends, not a known subset: a model gaining an operation is
  // exactly what `GET /v3/models` exists to make discoverable without an SDK release.
  const operations: ModelOperations = {};
  for (const [family, limits] of Object.entries(raw.operations)) {
    operations[family] = mapModelOperationLimits(limits);
  }
  return {
    id: raw.id,
    ...optional("releaseDate", raw.release_date),
    status: raw.status,
    audio: { sampleRate: raw.audio.sample_rate, channels: raw.audio.channels },
    maxPromptChars: raw.max_prompt_chars,
    maxNegativePromptChars: raw.max_negative_prompt_chars,
    stems: raw.stems,
    controls: raw.controls,
    formats: raw.formats,
    operations,
    creditsPerSecond: raw.credits_per_second,
  };
}

export function mapAccount(raw: AccountWire, isTestAccount: boolean | undefined): Account {
  return {
    accountType: raw.account_type,
    id: raw.id,
    email: raw.email,
    creditsAvailable: raw.credits_available,
    spendCapacity: raw.spend_capacity,
    recoveryAction: raw.recovery_action,
    recoveryUrl: raw.recovery_url,
    billingMode: raw.billing_mode,
    provisioningState: raw.provisioning_state,
    provisioningDeadline: raw.provisioning_deadline,
    // Absent stays absent. The header is a tri-state and the clients that read it persist the
    // answer, deliberately skipping the write when there is none.
    ...optional("isTestAccount", isTestAccount),
  };
}

export function mapAssetTicket(raw: AssetTicketWire): AssetTicket {
  return {
    id: raw.id,
    uploadUrl: raw.upload_url,
    uploadExpiresAt: raw.upload_expires_at,
    maxBytes: raw.max_bytes,
    fields: raw.fields,
  };
}
