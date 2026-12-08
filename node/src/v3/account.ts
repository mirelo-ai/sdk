/**
 * The reads that are about the key rather than about a generation: whose account it is, and
 * what this deployment will serve it.
 *
 * Free functions rather than a class, because they hold nothing between calls — the client
 * exposes them as `me()`, `models()` and `model(id)`.
 */

import type { HttpConfig } from "../http.js";
import { v3Request } from "./http.js";
import {
  type AccountWire,
  mapAccount,
  mapModel,
  type ModelListWire,
  type ModelWire,
} from "./mapping.js";
import type { Account, Model } from "./types.js";

/**
 * Which account this key belongs to, and whether the next request will be funded.
 *
 * `isTestAccount` comes off the `Mirelo-Test-Account` response header rather than the body,
 * and stays a tri-state: undefined means the server did not answer, which is what an
 * organization key gets. Do not read that as `false`.
 */
export async function getAccount(config: HttpConfig, signal?: AbortSignal): Promise<Account> {
  const { data, meta } = await v3Request<AccountWire>(config, {
    method: "GET",
    path: "/v3/me",
    ...(signal === undefined ? {} : { signal }),
  });
  return mapAccount(data, meta.testAccount);
}

/**
 * Every model this deployment serves, with the limits for each operation.
 *
 * The runtime registry, not a compiled constant: duration bands, loop floors, region bounds,
 * variant ceilings, prompt length and the controls each operation accepts all live here, and
 * a client that hardcodes them rejects requests the API would accept.
 */
export async function listModels(config: HttpConfig, signal?: AbortSignal): Promise<Model[]> {
  const { data } = await v3Request<ModelListWire>(config, {
    method: "GET",
    path: "/v3/models",
    ...(signal === undefined ? {} : { signal }),
  });
  return data.data.map(mapModel);
}

/** One model. Answers `not_found` with `param: "model_id"` for an id this deployment has no model for. */
export async function getModel(
  config: HttpConfig,
  modelId: string,
  signal?: AbortSignal,
): Promise<Model> {
  const { data } = await v3Request<ModelWire>(config, {
    method: "GET",
    path: `/v3/models/${encodeURIComponent(modelId)}`,
    ...(signal === undefined ? {} : { signal }),
  });
  return mapModel(data);
}
