/**
 * What a caller passes to each v3 collection, and the body that goes on the wire.
 *
 * The nesting is v3's — `input`, `controls`, `output` — rather than the flat bag v2 takes.
 * That is not ceremony: `controls` is the block `GET /v3/models` enumerates per operation, so
 * a plugin that reads `operations["extend"].controls === ["loop"]` and then sets
 * `controls.loop` is following one vocabulary. Flattening would break that correspondence and
 * leave the registry describing fields the SDK does not have.
 *
 * Only what the caller set is sent. Every optional field has a server-side default, and the
 * idempotency fingerprint is taken over the body AS SENT — so filling in a default here would
 * make two identical calls hash differently the day that default changed.
 *
 * `prepend_duration_ms` is deliberately absent. The schema declares it, the server answers
 * `capability_unsupported` for it, and `operations.extend` omits the key to say so. A typed
 * field that always fails is an invitation to build a control for it.
 */

import type { HttpConfig } from "../http.js";
import type { Media } from "./media.js";
import type { AudioFormat, ChannelLayout, OpenEnum, OutputMedia } from "./types.js";

/** Reproducibility. Omit and one is chosen for you and reported back on the job. */
interface SeedParam {
  seed?: number | null;
}

interface VariantsParam {
  /** How many alternatives to generate. The ceiling is per model, in `operations`. */
  numVariants?: number;
}

interface ModelParam {
  /** Public model release to use. Required on every request; there is no floating `latest` alias. */
  model: string;
}

interface AudioOutputParam {
  output?: { format?: AudioFormat };
}

export interface TextToSfxParams extends ModelParam, SeedParam, VariantsParam {
  /**
   * How much audio to generate. The ceiling is per model, in `operations["text-to-sfx"]`, and
   * with stereo it is `maxWithStereo` where that is published.
   */
  durationMs: number;
  input: {
    prompt: string;
    /**
     * Sounds you would rather not hear, as a short comma-separated list. Only on a model whose
     * `maxNegativePromptChars` is above 0.
     */
    negativePrompt?: string;
  };
  controls?: { loop?: boolean };
  output?: {
    format?: AudioFormat;
    /**
     * `mono` or `stereo`, where the model's text-to-sfx `channelLayouts` lists it for your
     * account. Left out, the operation's `defaultChannelLayout`, billed at that layout's rate.
     * Read that list before offering stereo: a deployment that does not list it on text-to-sfx
     * does not generate it there.
     */
    channelLayout?: OpenEnum<ChannelLayout>;
  };
}

export interface VideoToSfxParams extends ModelParam, SeedParam, VariantsParam {
  /**
   * How much of the video to score, from `startOffsetMs`. Left out, the rest of the clip is
   * scored, cut to the model's ceiling. When `preserveSpeech` is on the ceiling is the model's
   * `maxWithPreserveSpeech`, not its `max`, and with stereo it is `maxWithStereo`.
   */
  durationMs?: number;
  startOffsetMs?: number;
  /**
   * A `planId` from preflight. Required with controls.multiStem.
   *
   * The rest of the body has to be what the plan was quoted for — model, input, duration,
   * offset and the effective multi-stem mode. A mismatch is rejected rather than quietly re-detected,
   * so you cannot be billed for a set you were never shown.
   */
  plan?: string;
  input: {
    video: Media;
    /**
     * A soundtrack of its own, read only when `preserveSpeech` is on. Left out, the track inside
     * the video is used; send this when the audio to preserve is a separate file, and keep it
     * aligned with the video — `startOffsetMs` selects the same window from both.
     */
    audio?: Media;
    /** Unsupported with controls.multiStem. */
    prompt?: string;
    /** As on text-to-sfx: only on a model whose `maxNegativePromptChars` is above 0. */
    negativePrompt?: string;
  };
  controls?: {
    preserveSpeech?: boolean;
    /**
     * Also return the clip's dialogue as a `speech` output of its own, with one variant whatever
     * `numVariants` is. With `preserveSpeech` off the outputs are `mix` (sound effects only),
     * the same audio again as `sfx`, and `speech`. A clip with no speech comes back without a
     * `speech` output. Only on a model whose video-to-sfx `controls` list `separate_speech`.
     */
    separateSpeech?: boolean;
    /** Detect and generate each sound independently. Requires preflight, then create with plan. */
    multiStem?: boolean;
    /**
     * Generate only the sound `input.prompt` names, timed to the video, without the rest of the
     * scene: the mode `multiStem` generates each detected sound in. Use it to regenerate one clip
     * of a multi-stem result with that clip's label as the prompt. Requires `input.prompt`. Speech
     * is left out, so it cannot combine with `preserveSpeech`, `separateSpeech` or `multiStem`.
     * Only on a model whose video-to-sfx `controls` list `stem_mode`.
     */
    stemMode?: boolean;
  };
  output?: {
    /** Leave out with `media: "video"`, which returns an MP4 rather than an audio container. */
    format?: AudioFormat;
    /**
     * `mono` or `stereo`, where the model's video-to-sfx `channelLayouts` lists it for your
     * account. Left out, the operation's `defaultChannelLayout`, billed at that layout's rate.
     * Stereo places the sound of what is on screen left or right. Which controls a model takes
     * beside it is the API's to say, and it refuses a combination it cannot serve with
     * `capability_unsupported`. Each delivered file reports its own `channels`.
     */
    channelLayout?: OpenEnum<ChannelLayout>;
    /**
     * `video` returns your clip's window as an MP4 with the generated sound in place of its
     * soundtrack, on a model whose `operations["video-to-sfx"].media` lists it.
     */
    media?: OutputMedia;
  };
}

/** What an edit works from. Everything outside the generated part comes back untouched. */
interface EditInput {
  audio: Media;
  /** Optional. Lets the new audio follow what happens on screen. */
  video?: Media;
  prompt?: string;
}

export interface ExtendParams extends ModelParam, SeedParam, VariantsParam, AudioOutputParam {
  /**
   * How much NEW audio to add after your source. Not the length of the result, which is your
   * source plus this — and credits are charged on this alone.
   *
   * Optional in the type because the schema makes it so, but a request with nothing to add is
   * refused: the server enforces it, along with two rules the schema cannot express — `loop`
   * and `input.video` are mutually exclusive, and `startOffsetMs` needs `input.video`.
   */
  appendDurationMs?: number;
  /** Where in `input.video` your audio begins. Only meaningful with a clip. */
  startOffsetMs?: number;
  input: EditInput;
  controls?: { loop?: boolean };
}

export interface InpaintParams extends ModelParam, SeedParam, VariantsParam, AudioOutputParam {
  /**
   * The section to replace, in milliseconds from the start of the source. `endMs` minus
   * `startMs` is the width, which is what the request is billed on and what the model bounds.
   */
  region: { startMs: number; endMs: number };
  input: EditInput;
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

type Body = Record<string, unknown>;

function put(body: Body, key: string, value: unknown): void {
  if (value !== undefined) body[key] = value;
}

/**
 * A nested block holding only the fields the caller set, or `undefined` when they set none.
 *
 * Undefined rather than `{}`: an empty `controls` is a block the caller never touched, and
 * sending one would put it in the idempotency fingerprint, which is taken over the body as sent.
 */
function block(entries: Array<[string, unknown]>): Body | undefined {
  const out: Body = {};
  for (const [key, value] of entries) put(out, key, value);
  return Object.keys(out).length === 0 ? undefined : out;
}

function common(body: Body, params: SeedParam & VariantsParam & ModelParam): void {
  body["model"] = params.model;
  put(body, "num_variants", params.numVariants);
  // `null` is a value the schema accepts and means the same as omitting, so it is passed
  // through rather than filtered — a caller that stores `seed: null` should not have the SDK
  // decide that differs from what they sent.
  put(body, "seed", params.seed);
}

function audioOutput(params: AudioOutputParam): Body | undefined {
  return block([["format", params.output?.format]]);
}

export function buildTextToSfxBody(params: TextToSfxParams): Body {
  const body: Body = {};
  common(body, params);
  body["duration_ms"] = params.durationMs;
  const input: Body = { prompt: params.input.prompt };
  put(input, "negative_prompt", params.input.negativePrompt);
  body["input"] = input;
  put(body, "controls", block([["loop", params.controls?.loop]]));
  put(
    body,
    "output",
    block([
      ["format", params.output?.format],
      ["channel_layout", params.output?.channelLayout],
    ]),
  );
  return body;
}

export async function buildVideoToSfxBody(
  config: HttpConfig,
  params: VideoToSfxParams,
  signal?: AbortSignal,
): Promise<Body> {
  const body: Body = {};
  common(body, params);
  put(body, "duration_ms", params.durationMs);
  put(body, "start_offset_ms", params.startOffsetMs);
  put(body, "plan", params.plan);

  const input: Body = { video: await params.input.video.resolve(config, signal) };
  if (params.input.audio) input["audio"] = await params.input.audio.resolve(config, signal);
  put(input, "prompt", params.input.prompt);
  put(input, "negative_prompt", params.input.negativePrompt);
  body["input"] = input;

  put(
    body,
    "controls",
    block([
      ["preserve_speech", params.controls?.preserveSpeech],
      ["separate_speech", params.controls?.separateSpeech],
      ["multi_stem", params.controls?.multiStem],
      ["stem_mode", params.controls?.stemMode],
    ]),
  );
  put(
    body,
    "output",
    block([
      ["format", params.output?.format],
      ["channel_layout", params.output?.channelLayout],
      ["media", params.output?.media],
    ]),
  );
  return body;
}

async function editInput(
  config: HttpConfig,
  input: EditInput,
  signal: AbortSignal | undefined,
): Promise<Body> {
  const out: Body = { audio: await input.audio.resolve(config, signal) };
  if (input.video) out["video"] = await input.video.resolve(config, signal);
  put(out, "prompt", input.prompt);
  return out;
}

export async function buildExtendBody(
  config: HttpConfig,
  params: ExtendParams,
  signal?: AbortSignal,
): Promise<Body> {
  const body: Body = {};
  common(body, params);
  put(body, "append_duration_ms", params.appendDurationMs);
  put(body, "start_offset_ms", params.startOffsetMs);
  body["input"] = await editInput(config, params.input, signal);
  put(body, "controls", block([["loop", params.controls?.loop]]));
  put(body, "output", audioOutput(params));
  return body;
}

export async function buildInpaintBody(
  config: HttpConfig,
  params: InpaintParams,
  signal?: AbortSignal,
): Promise<Body> {
  const body: Body = {};
  common(body, params);
  body["region"] = { start_ms: params.region.startMs, end_ms: params.region.endMs };
  body["input"] = await editInput(config, params.input, signal);
  put(body, "output", audioOutput(params));
  return body;
}
