/**
 * A model's published limits, resolved into the numbers a generation form needs.
 *
 * `GET /v3/models` is the only place the ceilings exist — v3's request schemas deliberately do
 * not pin them, so raising one cannot make a generated client refuse a request the API accepts.
 * That leaves every client reading the registry, and the reading is not obvious:
 *
 * - a `*_with_<control>` bound REPLACES the plain one rather than tightening it, and loop
 *   raises the text-to-sfx ceiling by an order of magnitude while leaving extend's alone;
 * - the band a request is measured on is spelled once per family — `durationMs`,
 *   `appendDurationMs`, `regionWidthMs` — while meaning the same thing each time: the new
 *   audio, which is also what the request is billed on;
 * - a family absent from `operations` is not served at all, which is a different answer from
 *   a family that is served and published no band.
 *
 * Resolved once here so two clients cannot read one registry two ways. Pure over a {@link Model}
 * and answering plain data, so it works in a renderer that holds no client and survives the trip
 * across an IPC bridge.
 */

import type {
  ChannelLayout,
  Model,
  ModelOperationLimits,
  OpenEnum,
  OperationFamily,
} from "./types.js";

/** An inclusive range in milliseconds, the unit the registry publishes. */
export interface MsRange {
  minMs: number;
  maxMs: number;
}

/** An inclusive count. */
export interface CountRange {
  min: number;
  max: number;
}

/**
 * The controls, and the channel layout, the request being sized will carry.
 *
 * Each operation publishes a bound for at most one of these today, so in practice one flag at a
 * time moves a bound.
 */
export interface OperationBoundsOptions {
  /** `controls.loop` on. Raises the floor, and on text-to-sfx the ceiling too. */
  loop?: boolean;
  /** `controls.preserve_speech` on. Lowers the video-to-sfx ceiling. */
  preserveSpeech?: boolean;
  /**
   * The layout the request sends. `stereo` lowers the ceiling to `maxWithStereo` and bills at
   * `creditsPerSecondWithStereo` where the operation publishes them; `mono` leaves the plain
   * ceiling and the model's rate. Left out, the operation's `defaultChannelLayout`, which is what
   * a request that leaves out `output.channelLayout` runs in, or `mono` where none is published.
   */
  channelLayout?: OpenEnum<ChannelLayout>;
}

export interface OperationBounds {
  /**
   * How much NEW audio the request may ask for, which is also what it is billed on: the whole
   * result on text-to-sfx and video-to-sfx, the appended part on extend, the replaced section
   * on inpaint. Already resolved for the controls that were passed in.
   */
  newAudioMs: MsRange;
  /** Inpaint: the earliest the replaced section may start. Absent on the other families. */
  regionStartMinMs?: number;
  /** How many alternatives may be asked for. Absent when the model published no count. */
  variants?: CountRange;
  /** The longest prompt this model accepts. A model-level fact, not a per-operation one. */
  maxPromptChars: number;
  /** The controls THIS operation accepts. Empty when it accepts none. */
  controls: string[];
  /**
   * What the request is billed at, in credits per second of {@link newAudioMs}, for the channel
   * layout that was passed in: the operation's stereo rate on a stereo request, where one is
   * published, and the model's `creditsPerSecond` otherwise.
   */
  creditsPerSecond: number;
}

/**
 * One family's band, whatever the family calls it.
 *
 * The three spellings are structurally compatible — `appendDurationMs` and `regionWidthMs` are
 * subsets of `durationMs` — so they read through one shape rather than one branch per family.
 */
interface PublishedBand {
  min?: number;
  max?: number;
  minWithLoop?: number;
  maxWithLoop?: number;
  maxWithPreserveSpeech?: number;
  maxWithStereo?: number;
}

/**
 * At most one of the three is ever published for a family, so the first one found is the band.
 * Ordered by how the registry describes them rather than by likelihood: nothing depends on the
 * order while only one can be present.
 */
function publishedBand(limits: ModelOperationLimits): PublishedBand | undefined {
  return limits.durationMs ?? limits.appendDurationMs ?? limits.regionWidthMs;
}

/** The floor for the active controls, or the plain floor when none of them moved it. */
function resolveFloor(band: PublishedBand, options: OperationBoundsOptions): number | undefined {
  return options.loop === true && band.minWithLoop !== undefined ? band.minWithLoop : band.min;
}

/**
 * The ceiling for the active controls, or the plain one when none of them moved it.
 *
 * A `max_with_<control>` says what the ceiling is when that control is on, so with two of them
 * on the request has to satisfy both and the lower wins. No model publishes a family that takes
 * both today; the arithmetic is here so one that does cannot be read as permitting more than
 * either bound allows.
 */
function resolveCeiling(band: PublishedBand, options: OperationBoundsOptions): number | undefined {
  const withControl: number[] = [];
  if (options.loop === true && band.maxWithLoop !== undefined) withControl.push(band.maxWithLoop);
  if (options.preserveSpeech === true && band.maxWithPreserveSpeech !== undefined) {
    withControl.push(band.maxWithPreserveSpeech);
  }
  if (options.channelLayout === "stereo" && band.maxWithStereo !== undefined) {
    withControl.push(band.maxWithStereo);
  }
  return withControl.length > 0 ? Math.min(...withControl) : band.max;
}

/**
 * The rate for the layout the request sends. Read here, next to the stereo ceiling, so a caller
 * that sizes a stereo request cannot price it at the mono rate. A deployment that publishes no
 * stereo rate bills stereo at the model's.
 */
function resolveRate(
  model: Model,
  limits: ModelOperationLimits,
  options: OperationBoundsOptions,
): number {
  return options.channelLayout === "stereo" && limits.creditsPerSecondWithStereo !== undefined
    ? limits.creditsPerSecondWithStereo
    : model.creditsPerSecond;
}

function resolveVariants(limits: ModelOperationLimits): CountRange | undefined {
  const { min, max } = limits.numVariants ?? {};
  return min === undefined || max === undefined ? undefined : { min, max };
}

/**
 * What this model will accept for one operation, or `undefined` when there is nothing a form
 * could be drawn from.
 *
 * `undefined` covers both ways that happens — the model does not serve the family, or it serves
 * it and published no usable band — because a caller does the same thing with either: it has no
 * bounds, and the policy across the plugins is to say so rather than fall back to a compiled
 * guess that would refuse requests the API accepts.
 *
 * A partial band counts as no band. The registry publishes what the server enforces, so half a
 * range is not "unbounded on the other side", it is a registry this client cannot read.
 */
export function resolveOperationBounds(
  model: Model,
  family: OpenEnum<OperationFamily>,
  options: OperationBoundsOptions = {},
): OperationBounds | undefined {
  const limits = model.operations[family];
  if (limits === undefined) return undefined;

  const band = publishedBand(limits);
  if (band === undefined) return undefined;

  // A request that names no layout runs in the operation's default, and is billed at it.
  const resolved = {
    ...options,
    channelLayout: options.channelLayout ?? limits.defaultChannelLayout,
  };
  const minMs = resolveFloor(band, resolved);
  const maxMs = resolveCeiling(band, resolved);
  if (minMs === undefined || maxMs === undefined) return undefined;

  const variants = resolveVariants(limits);
  const regionStartMinMs = limits.regionStartMs?.min;

  return {
    newAudioMs: { minMs, maxMs },
    ...(regionStartMinMs === undefined ? {} : { regionStartMinMs }),
    ...(variants === undefined ? {} : { variants }),
    maxPromptChars: model.maxPromptChars,
    controls: limits.controls ?? [],
    creditsPerSecond: resolveRate(model, limits, resolved),
  };
}
