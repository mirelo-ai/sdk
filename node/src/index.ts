export { MireloClient } from "./client.js";
export type { MireloClientOptions } from "./client.js";

export { MireloError } from "./types.js";
export type {
  BillingMode,
  CreditProvisioningState,
  CreditRecovery,
  CreditRecoveryAction,
} from "./types.js";

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------
// The collections are reached on the client — `client.textToSfx`, `client.extend` — and the
// classes and types are exported so a caller can name what they hold.

export { resolveOperationBounds } from "./v3/bounds.js";
export type { CountRange, MsRange, OperationBounds, OperationBoundsOptions } from "./v3/bounds.js";
export { Collection, SfxCollection } from "./v3/collection.js";
export type { CreateOptions, HeardRange, TakeOutcome } from "./v3/collection.js";
export { isConcurrencyLimit, MireloResponseError } from "./v3/errors.js";
export { JobHandle } from "./v3/jobs.js";
export type { PollOptions, WaitOptions } from "./v3/jobs.js";
export { Media } from "./v3/media.js";
export type {
  ExtendParams,
  InpaintParams,
  TextToSfxParams,
  VideoToSfxParams,
} from "./v3/requests.js";
export { isJobFinal } from "./v3/types.js";
export type {
  Account,
  AnyErrorCode,
  AssetTicket,
  AudioFile,
  AudioFormat,
  ChannelLayout,
  ClientErrorCode,
  Concurrency,
  ErrorCode,
  Job,
  JobError,
  JobObject,
  JobStatus,
  MediaRef,
  Model,
  ModelOperationLimits,
  ModelOperations,
  OpenEnum,
  OperationFamily,
  Output,
  OutputMedia,
  OutputType,
  PlannedOutput,
  Preflight,
  RateLimit,
  ResponseMeta,
  Variant,
  VideoFile,
} from "./v3/types.js";
