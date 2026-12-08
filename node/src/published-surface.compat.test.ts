/**
 * The shape the published package promises.
 *
 * Replaces `published-1.0.4.compat.test.ts`, which pinned the v2 call surface — versionless
 * `client.textToSfx(params)` returning a `GenerationRequest`, and the rest of the v2 SFX
 * methods. That surface is deliberately gone: every feature is now one collection on the
 * client with the same three verbs, so 1.0.4's calls no longer type-check and the next
 * publish is a major.
 *
 * What this file is for is the same as what that one was for — catching a change to the
 * published shape that nobody meant to make. It asserts the surface, not the behaviour: each
 * collection's verbs and the path its create posts to, the client's own reads, and the absence
 * of the methods 1.0.4 had.
 */

import { afterEach, describe, expect, test, vi } from "vitest";

import { MireloClient } from "./client.js";
import { Media } from "./v3/media.js";

function installFetchMock(): { urls: string[]; methods: string[] } {
  const urls: string[] = [];
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      urls.push(typeof input === "string" ? input : input.toString());
      methods.push(init?.method ?? "GET");
      // Enough of a body for every mapper below; each call is made once and only its
      // request line is asserted.
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "job_1",
            job_id: "job_1",
            job_url: "/jobs/job_1",
            object: "text_to_sfx.generation",
            status: "queued",
            model: "m",
            created_at: "2026-01-01T00:00:00.000Z",
            completed_at: null,
            expires_at: "2026-01-02T00:00:00.000Z",
            credits: null,
            errors: [],
            urls: { self: "https://api.test/x" },
            result: null,
            credits_required: 0,
            estimated_ms: 1000,
            data: [],
            // The model mapper's own required fields, for `model(id)`.
            audio: { sample_rate: 44_100, channels: 1 },
            max_prompt_chars: 1,
            stems: [],
            controls: [],
            formats: [],
            operations: {},
            credits_per_second: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }),
  );
  return { urls, methods };
}

function client(): MireloClient {
  return new MireloClient("sk-test", { baseUrl: "https://api.test" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Every feature, and a request each one accepts. */
const FEATURES = [
  {
    name: "textToSfx" as const,
    path: "/v3/text-to-sfx/generations",
    params: { model: "sfx-1.6", durationMs: 4000, input: { prompt: "rain" } },
  },
  {
    name: "videoToSfx" as const,
    path: "/v3/video-to-sfx/generations",
    params: {
      model: "sfx-1.6",
      durationMs: 4000,
      input: { video: Media.fromUrl("https://cdn.test/clip.mp4") },
    },
  },
  {
    name: "extend" as const,
    path: "/v3/extend/edits",
    params: {
      model: "sfx-1.6",
      appendDurationMs: 4000,
      input: { audio: Media.fromUrl("https://cdn.test/a.wav") },
    },
  },
  {
    name: "inpaint" as const,
    path: "/v3/inpaint/edits",
    params: {
      model: "sfx-1.6",
      region: { startMs: 0, endMs: 1000 },
      input: { audio: Media.fromUrl("https://cdn.test/a.wav") },
    },
  },
];

describe("one collection per feature", () => {
  test.each(FEATURES)("$name is a collection with preflight, create and get", ({ name }) => {
    const collection = client()[name];
    expect(typeof collection).toBe("object");
    expect(typeof collection.preflight).toBe("function");
    expect(typeof collection.create).toBe("function");
    expect(typeof collection.get).toBe("function");
  });

  test.each(FEATURES)("$name.create posts to $path", async ({ name, path, params }) => {
    const recorded = installFetchMock();
    // The params are each collection's own; the union across six of them is not a type the
    // client accepts, so the call is made through the collection rather than narrowed here.
    const collection = client()[name] as { create: (p: unknown) => Promise<unknown> };
    await collection.create(params);
    expect(recorded.methods[0]).toBe("POST");
    expect(recorded.urls[0]).toBe(`https://api.test${path}`);
  });
});

describe("the client's own reads", () => {
  test.each([
    ["me", "https://api.test/v3/me"],
    ["models", "https://api.test/v3/models"],
  ] as const)("%s reads %s", async (method, url) => {
    const recorded = installFetchMock();
    await client()[method]();
    expect(recorded.methods[0]).toBe("GET");
    expect(recorded.urls[0]).toBe(url);
  });

  test("model reads one model by id", async () => {
    const recorded = installFetchMock();
    await client().model("sfx-1.6");
    expect(recorded.urls[0]).toBe("https://api.test/v3/models/sfx-1.6");
  });

  test("createAsset mints an upload ticket", async () => {
    const recorded = installFetchMock();
    await client().createAsset("video/mp4");
    expect(recorded.methods[0]).toBe("POST");
    expect(recorded.urls[0]).toBe("https://api.test/v3/assets");
  });
});

describe("what 1.0.4 had and this no longer does", () => {
  test("no v3 namespace: the collections are the client's own surface", () => {
    expect("v3" in client()).toBe(false);
  });

  test.each([
    "extendAudio",
    "extendAudioWithVideo",
    "inpaintAudio",
    "inpaintAudioWithVideo",
    "videoToSfxStems",
  ])("%s is gone", (removed) => {
    expect(removed in client()).toBe(false);
  });

  test("a feature name is no longer callable, which is what makes this a major", () => {
    // 1.0.4's `client.textToSfx({ prompt })` returned a `GenerationRequest`. The name now
    // holds a collection, so that call is a TypeError rather than a different result.
    const c = client() as unknown as { textToSfx: unknown };
    expect(typeof c.textToSfx).not.toBe("function");
  });
});
