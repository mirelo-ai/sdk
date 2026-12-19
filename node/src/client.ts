/**
 * The client, and every feature the API serves — one collection each.
 *
 * Every feature reads the same way on purpose: a caller should not have to know which API
 * version answers one. What version a feature runs on is a fact about the deployment, not
 * about the call, so no version appears in a name here.
 *
 * It does show through in the answers, which are not flattened into a common shape. A
 * collection replies in the shape its own endpoint answers in, and where two differ the
 * difference is documented rather than papered over.
 */
// Deliberately no example naming a specific collection: this file ships in the public package,
// and the undocumented ones are stripped out from under a comment that would still name them.

import type { HttpConfig } from "./http.js";
import { getAccount, getModel, listModels } from "./v3/account.js";
import { Collection, SfxCollection } from "./v3/collection.js";
import { createAssetTicket } from "./v3/media.js";
import {
  buildExtendBody,
  buildInpaintBody,
  buildTextToSfxBody,
  buildVideoToSfxBody,
  type ExtendParams,
  type InpaintParams,
  type TextToSfxParams,
  type VideoToSfxParams,
} from "./v3/requests.js";
import type { Account, AssetTicket, Model } from "./v3/types.js";
import { SDK_VERSION } from "./version.js";

/**
 * Where requests go when the caller names no host.
 *
 * An installed version keeps calling this host until its user upgrades, so the host has to go on
 * serving the API for as long as any version that names it is in use.
 */
const DEFAULT_HOST = "api.mirelo.dev";

/**
 * What the SDK calls itself in `x-client` when the caller names no client of its own.
 *
 * The API records `x-client` on every request, which is the only way to tell SDK traffic from
 * hand-written HTTP. A caller's own value wins, so a plugin built on the SDK is still counted
 * as that plugin.
 */
const DEFAULT_CLIENT = `mirelo-sdk-node/${SDK_VERSION}`;

function withDefaultClient(headers: Record<string, string> = {}): Record<string, string> {
  // Header names are case-insensitive, and fetch would join two spellings into one value.
  const named = Object.keys(headers).some((name) => name.toLowerCase() === "x-client");
  return named ? headers : { "x-client": DEFAULT_CLIENT, ...headers };
}

export interface MireloClientOptions {
  /** Override the full base URL (e.g. "https://api.mirelo.dev"). Takes precedence over `host`. */
  baseUrl?: string;
  /** Override just the hostname (e.g. "api.mirelo.dev"). Ignored when `baseUrl` is set. */
  host?: string;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  /**
   * Extra HTTP headers to include on every request. An `x-client` here replaces the SDK's own
   * `mirelo-sdk-node/<version>`.
   */
  extraHeaders?: Record<string, string>;
}

export class MireloClient {
  private readonly _config: HttpConfig;

  /** SFX from a prompt. */
  readonly textToSfx: SfxCollection<TextToSfxParams>;
  /** SFX from a clip, `preserveSpeech` and separated stems included. */
  readonly videoToSfx: SfxCollection<VideoToSfxParams>;
  /** More audio after your own, optionally following a clip. */
  readonly extend: Collection<ExtendParams>;
  /** A section of your audio replaced, the rest returned untouched. */
  readonly inpaint: Collection<InpaintParams>;

  constructor(apiKey: string, options: MireloClientOptions = {}) {
    const baseUrl = options.baseUrl ?? `https://${options.host ?? DEFAULT_HOST}`;
    this._config = {
      apiKey,
      baseUrl,
      timeoutMs: options.timeoutMs ?? 600_000,
      retries: options.retries ?? 0,
      backoffMs: options.backoffMs ?? 1_000,
      extraHeaders: withDefaultClient(options.extraHeaders),
    };

    this.textToSfx = new SfxCollection(this._config, "/v3/text-to-sfx/generations", (_c, params) =>
      Promise.resolve(buildTextToSfxBody(params)),
    );
    this.videoToSfx = new SfxCollection(
      this._config,
      "/v3/video-to-sfx/generations",
      buildVideoToSfxBody,
    );
    this.extend = new Collection(this._config, "/v3/extend/edits", buildExtendBody);
    this.inpaint = new Collection(this._config, "/v3/inpaint/edits", buildInpaintBody);
  }

  /**
   * Which account this key belongs to, and whether the next request will be funded.
   *
   * `isTestAccount` comes off the `Mirelo-Test-Account` response header rather than the body,
   * and stays a tri-state: undefined means the server did not answer, which is what an
   * organization key gets. Do not read that as `false`.
   */
  me(options: { signal?: AbortSignal } = {}): Promise<Account> {
    return getAccount(this._config, options.signal);
  }

  /**
   * Every model this deployment serves, with the limits for each operation.
   *
   * The runtime registry, not a compiled constant: duration bands, loop floors, region bounds,
   * variant ceilings, prompt length and the controls each operation accepts all live here, and
   * a client that hardcodes them rejects requests the API would accept.
   */
  models(options: { signal?: AbortSignal } = {}): Promise<Model[]> {
    return listModels(this._config, options.signal);
  }

  /** One model. Answers `not_found` with `param: "model_id"` for an id this deployment has no model for. */
  model(modelId: string, options: { signal?: AbortSignal } = {}): Promise<Model> {
    return getModel(this._config, modelId, options.signal);
  }

  /**
   * Mint an upload ticket.
   *
   * Only needed to drive the upload yourself — to report progress, or to stream. Otherwise
   * pass `Media.fromBytes(...)` to a request and the upload happens once, on first use.
   */
  createAsset(contentType: string, options: { signal?: AbortSignal } = {}): Promise<AssetTicket> {
    return createAssetTicket(this._config, contentType, options.signal);
  }
}
