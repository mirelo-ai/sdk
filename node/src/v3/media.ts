/**
 * A piece of media to hand a v3 request.
 *
 * One class for audio and video, where v2 has two. v2 needed the split because its wire shape
 * put the URL in a differently named field per kind (`audio_url` / `video_url`); v3's `MediaRef`
 * is `{ type: "asset", id }` or `{ type: "url", url }` whatever the media is, so a second class
 * would differ only in its name.
 *
 * From bytes, the upload is lazy and cached: the first request that needs an id mints a ticket
 * and POSTs the file, and every later request in the same job — a preflight followed by a
 * create, say — reuses it rather than uploading twice.
 */

import type { HttpConfig } from "../http.js";
import { MireloResponseError } from "./errors.js";
import { abortedError, uploadToAssetTicket, v3Request } from "./http.js";
import { type AssetTicketWire, mapAssetTicket } from "./mapping.js";
import type { AssetTicket, MediaRef } from "./types.js";

type MediaInternal =
  | { kind: "url"; url: string }
  | { kind: "bytes"; bytes: Uint8Array; contentType: string; filename?: string }
  | { kind: "asset"; assetId: string };

/**
 * One upload, however many requests are waiting on it.
 *
 * The count is what makes cancellation behave: the upload belongs to everyone waiting rather
 * than to whoever happened to start it, so one caller giving up cannot fail the others, and
 * the bytes still stop going up once the last of them has.
 */
interface SharedUpload {
  promise: Promise<string>;
  controller: AbortController;
  state: { waiters: number; settled: boolean };
}

/**
 * The shared result, but no later than this caller's own abort.
 *
 * The handler on `promise` is attached unconditionally, including when the signal has already
 * fired. An early return that skipped it left the shared upload with nobody observing it, and
 * the cleanup then aborts that upload — an unhandled rejection, which in Node is a crash rather
 * than a warning.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortedError("Media upload aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** What one client has done with this media: the id it holds, and the upload getting it there. */
interface ClientUpload {
  assetId: string | null;
  /**
   * The upload in progress, so concurrent resolutions share it.
   *
   * Without this, quoting and creating in parallel each read a null id and each send the whole
   * file — which for a video is the expensive half of the request, twice, for two ids where
   * the caller was promised one.
   */
  inFlight: SharedUpload | null;
}

export class Media {
  private readonly _internal: MediaInternal;
  /**
   * Keyed by client, because an asset id is not a property of the bytes.
   *
   * The ticket is minted against one key on one deployment and the stored object is stamped with
   * that key's owner, so handing the same media to a second client and reusing the first client's
   * id points it at an asset it does not own. Weak, so holding a media object does not keep a
   * client's config alive; keyed by identity because a `MireloClient` builds its config once.
   */
  private readonly _perClient = new WeakMap<HttpConfig, ClientUpload>();
  /** For the `assetId` getter alone, which has no client to ask about. */
  private _lastAssetId: string | null = null;

  private constructor(internal: MediaInternal) {
    this._internal = internal;
  }

  /**
   * A public HTTP or HTTPS URL we can fetch with a plain GET. Presigned links work. The API
   * refuses a source over its size limit, as it does for an upload.
   */
  static fromUrl(url: string): Media {
    return new Media({ kind: "url", url });
  }

  /**
   * Local bytes, uploaded on first use.
   *
   * `contentType` is required rather than defaulted: v3 signs it into the upload policy, so a
   * guess that is wrong is a 403 from storage rather than a format complaint later. A plain
   * `audio/*` or `video/*` type with no parameters — a `charset` or `codecs` clause cannot be
   * signed.
   */
  static fromBytes(
    bytes: Uint8Array,
    contentType: string,
    options: { filename?: string } = {},
  ): Media {
    return new Media({
      kind: "bytes",
      bytes,
      contentType,
      ...(options.filename === undefined ? {} : { filename: options.filename }),
    });
  }

  /** An id from an upload you handled yourself, ex: to report progress or to stream. */
  static fromAssetId(assetId: string): Media {
    return new Media({ kind: "asset", assetId });
  }

  /**
   * The asset id this media has, or null.
   *
   * For `fromAssetId`, the id you supplied. For bytes, the id of the most recent successful
   * upload — with one client, which is the normal case, simply its id.
   */
  get assetId(): string | null {
    if (this._internal.kind === "asset") return this._internal.assetId;
    return this._lastAssetId;
  }

  async resolve(config: HttpConfig, signal?: AbortSignal): Promise<MediaRef> {
    const internal = this._internal;
    if (internal.kind === "url") return { type: "url", url: internal.url };
    if (internal.kind === "asset") return { type: "asset", id: internal.assetId };

    const entry = this._entryFor(config);
    if (entry.assetId !== null) return { type: "asset", id: entry.assetId };

    return { type: "asset", id: await this._sharedUpload(entry, config, internal, signal) };
  }

  private _entryFor(config: HttpConfig): ClientUpload {
    const existing = this._perClient.get(config);
    if (existing) return existing;
    const entry: ClientUpload = { assetId: null, inFlight: null };
    this._perClient.set(config, entry);
    return entry;
  }

  private async _sharedUpload(
    entry: ClientUpload,
    config: HttpConfig,
    internal: Extract<MediaInternal, { kind: "bytes" }>,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    // Before anything is started. A caller who has already given up should not mint a ticket
    // and begin an upload only for the cleanup below to cancel it a moment later.
    if (signal?.aborted) throw abortedError("Media upload aborted");

    const shared = (entry.inFlight ??= this._beginUpload(entry, config, internal));
    shared.state.waiters += 1;
    try {
      return await (signal === undefined ? shared.promise : untilAborted(shared.promise, signal));
    } finally {
      shared.state.waiters -= 1;
      if (shared.state.waiters === 0) {
        // The last caller to walk away takes the upload with them. Until then one caller's
        // cancellation must not reject the others, which is the whole point of counting.
        if (!shared.state.settled) shared.controller.abort();
        // Released either way: on success the cached id short-circuits the next call, and on
        // failure a later request has to be able to try again rather than inherit the rejection.
        if (entry.inFlight === shared) entry.inFlight = null;
      }
    }
  }

  private _beginUpload(
    entry: ClientUpload,
    config: HttpConfig,
    internal: Extract<MediaInternal, { kind: "bytes" }>,
  ): SharedUpload {
    const controller = new AbortController();
    const state = { waiters: 0, settled: false };
    const promise = this._upload(entry, config, internal, controller.signal).finally(() => {
      state.settled = true;
    });
    return { promise, controller, state };
  }

  private async _upload(
    entry: ClientUpload,
    config: HttpConfig,
    internal: Extract<MediaInternal, { kind: "bytes" }>,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    // Before the ticket: storage refuses an empty file with a bare 400, and a ticket minted for
    // one is never used.
    if (internal.bytes.length === 0) {
      throw new MireloResponseError({
        message: "Upload is 0 bytes. Check that the file was written completely before sending it.",
        code: "invalid_request",
        httpStatus: 400,
      });
    }
    const ticket = await createAssetTicket(config, internal.contentType, signal);
    await uploadToAssetTicket(ticket, internal.bytes, {
      timeoutMs: config.timeoutMs,
      ...(internal.filename === undefined ? {} : { filename: internal.filename }),
      ...(signal === undefined ? {} : { signal }),
    });

    // Only after the POST returned 2xx. Storage never tells us the upload landed, so the
    // caller's own success is the completion signal, and caching before it would hand out an
    // id that answers `asset_not_ready`.
    entry.assetId = ticket.id;
    this._lastAssetId = ticket.id;
    return ticket.id;
  }
}

/** `POST /v3/assets` — mint an upload ticket. */
export async function createAssetTicket(
  config: HttpConfig,
  contentType: string,
  signal?: AbortSignal,
): Promise<AssetTicket> {
  const { data } = await v3Request<AssetTicketWire>(config, {
    method: "POST",
    path: "/v3/assets",
    body: { content_type: contentType },
    ...(signal === undefined ? {} : { signal }),
  });
  return mapAssetTicket(data);
}
