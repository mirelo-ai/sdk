import { describe, expect, test } from "vitest";

import type { HttpConfig } from "../http.js";
import { Media } from "./media.js";
import {
  buildExtendBody,
  buildInpaintBody,
  buildTextToSfxBody,
  buildVideoToSfxBody,
} from "./requests.js";

/** No request in this file reaches the network — every media source is a URL or a known id. */
const config: HttpConfig = {
  apiKey: "k",
  baseUrl: "https://api.test",
  timeoutMs: 1_000,
  retries: 0,
  backoffMs: 1,
};

const AUDIO = Media.fromUrl("https://example.test/a.wav");
const VIDEO = Media.fromUrl("https://example.test/v.mp4");

describe("buildTextToSfxBody", () => {
  test("sends only the fields the caller set", () => {
    expect(
      buildTextToSfxBody({
        model: "sfx-1.6",
        durationMs: 4000,
        input: { prompt: "rain" },
      }),
    ).toEqual({
      model: "sfx-1.6",
      duration_ms: 4000,
      input: { prompt: "rain" },
    });
  });

  test("maps every optional field into its v3 block", () => {
    expect(
      buildTextToSfxBody({
        model: "sfx-1.6",
        durationMs: 4000,
        numVariants: 3,
        seed: 7,
        input: { prompt: "rain", negativePrompt: "thunder" },
        controls: { loop: true },
        output: { format: "mp3_320" },
      }),
    ).toEqual({
      model: "sfx-1.6",
      duration_ms: 4000,
      num_variants: 3,
      seed: 7,
      input: { prompt: "rain", negative_prompt: "thunder" },
      controls: { loop: true },
      output: { format: "mp3_320" },
    });
  });

  test("passes a null seed through rather than dropping it", () => {
    expect(
      buildTextToSfxBody({ model: "m", durationMs: 1, seed: null, input: { prompt: "p" } }),
    ).toEqual({ model: "m", duration_ms: 1, seed: null, input: { prompt: "p" } });
  });

  test("omits an untouched block instead of sending an empty one", () => {
    const body = buildTextToSfxBody({
      model: "m",
      durationMs: 1,
      input: { prompt: "p" },
      controls: {},
      output: {},
    });
    expect(body).not.toHaveProperty("controls");
    expect(body).not.toHaveProperty("output");
  });

  test("sends loop false as false, because the caller chose it", () => {
    expect(
      buildTextToSfxBody({
        model: "m",
        durationMs: 1,
        input: { prompt: "p" },
        controls: { loop: false },
      }),
    ).toMatchObject({ controls: { loop: false } });
  });

  test("sends a text-to-sfx channel layout under output, and nothing when it was not given", () => {
    const stereo = buildTextToSfxBody({
      model: "m",
      durationMs: 4000,
      input: { prompt: "rain" },
      output: { channelLayout: "stereo" },
    });
    expect(stereo).toMatchObject({ model: "m", output: { channel_layout: "stereo" } });
    const plain = buildTextToSfxBody({
      model: "m",
      durationMs: 4000,
      input: { prompt: "rain" },
      output: { format: "wav" },
    });
    expect(plain["output"]).toEqual({ format: "wav" });
  });
});

describe("buildVideoToSfxBody", () => {
  test("resolves media into refs and nests the rest", async () => {
    await expect(
      buildVideoToSfxBody(config, {
        model: "sfx-1.6",
        durationMs: 9000,
        startOffsetMs: 500,
        numVariants: 2,
        input: { video: VIDEO, audio: AUDIO, prompt: "waves" },
        controls: { preserveSpeech: true },
        output: { format: "wav" },
      }),
    ).resolves.toEqual({
      model: "sfx-1.6",
      duration_ms: 9000,
      start_offset_ms: 500,
      num_variants: 2,
      input: {
        video: { type: "url", url: "https://example.test/v.mp4" },
        audio: { type: "url", url: "https://example.test/a.wav" },
        prompt: "waves",
      },
      controls: { preserve_speech: true },
      output: { format: "wav" },
    });
  });

  test("sends the channel layout under output, and nothing when it was not given", async () => {
    const stereo = await buildVideoToSfxBody(config, {
      model: "sfx-2.0",
      durationMs: 5000,
      input: { video: VIDEO },
      output: { channelLayout: "stereo" },
    });
    expect(stereo["output"]).toEqual({ channel_layout: "stereo" });
    const plain = await buildVideoToSfxBody(config, {
      model: "sfx-2.0",
      durationMs: 5000,
      input: { video: VIDEO },
    });
    expect(plain).not.toHaveProperty("output");
  });

  test("omits the optional audio and prompt when they were not given", async () => {
    const body = await buildVideoToSfxBody(config, {
      model: "m",
      durationMs: 1000,
      input: { video: VIDEO },
    });
    expect(body["input"]).toEqual({ video: { type: "url", url: "https://example.test/v.mp4" } });
  });

  test("sends separateSpeech beside preserveSpeech", async () => {
    const body = await buildVideoToSfxBody(config, {
      model: "sfx-2.0",
      durationMs: 3000,
      input: { video: VIDEO },
      controls: { preserveSpeech: false, separateSpeech: true },
    });
    expect(body["controls"]).toEqual({ preserve_speech: false, separate_speech: true });
  });

  test("sends stemMode beside the prompt it keeps", async () => {
    const body = await buildVideoToSfxBody(config, {
      model: "sfx-2.0",
      durationMs: 3000,
      input: { video: VIDEO, prompt: "door slam" },
      controls: { stemMode: true },
    });
    expect(body["controls"]).toEqual({ stem_mode: true });
    expect(body["input"]).toMatchObject({ prompt: "door slam" });
  });

  test.each([true, false])(
    "maps multiStem=%s without injecting output selection",
    async (multiStem) => {
      const body = await buildVideoToSfxBody(config, {
        model: "sfx-2.0",
        durationMs: 3000,
        input: { video: VIDEO },
        controls: { multiStem },
        output: { format: "wav" },
      });
      expect(body["controls"]).toEqual({ multi_stem: multiStem });
      expect(body["output"]).toEqual({ format: "wav" });
    },
  );

  test("sends negativePrompt and output.media", async () => {
    const body = await buildVideoToSfxBody(config, {
      model: "sfx-2.0",
      input: { video: VIDEO, negativePrompt: "music, speech" },
      output: { media: "video" },
    });
    expect(body["input"]).toMatchObject({ negative_prompt: "music, speech" });
    expect(body["output"]).toEqual({ media: "video" });
  });

  test("leaves duration_ms out when the clip's length should decide it", async () => {
    const body = await buildVideoToSfxBody(config, { model: "sfx-2.0", input: { video: VIDEO } });
    expect(body).not.toHaveProperty("duration_ms");
  });

  test("forwards a plan id", async () => {
    const body = await buildVideoToSfxBody(config, {
      model: "m",
      durationMs: 1000,
      plan: "plan_abc",
      input: { video: VIDEO },
    });
    expect(body["plan"]).toBe("plan_abc");
  });
});

describe("buildExtendBody", () => {
  test("maps the append duration and the offset to their wire names", async () => {
    await expect(
      buildExtendBody(config, {
        model: "sfx-1.6",
        appendDurationMs: 3000,
        startOffsetMs: 1200,
        input: { audio: AUDIO, video: VIDEO },
        controls: { loop: true },
      }),
    ).resolves.toEqual({
      model: "sfx-1.6",
      append_duration_ms: 3000,
      start_offset_ms: 1200,
      input: {
        audio: { type: "url", url: "https://example.test/a.wav" },
        video: { type: "url", url: "https://example.test/v.mp4" },
      },
      controls: { loop: true },
    });
  });
});

describe("buildInpaintBody", () => {
  test("maps the region bounds to their wire names", async () => {
    await expect(
      buildInpaintBody(config, {
        model: "sfx-1.6",
        region: { startMs: 2000, endMs: 5000 },
        input: { audio: AUDIO },
        output: { format: "flac" },
      }),
    ).resolves.toEqual({
      model: "sfx-1.6",
      region: { start_ms: 2000, end_ms: 5000 },
      input: { audio: { type: "url", url: "https://example.test/a.wav" } },
      output: { format: "flac" },
    });
  });
});
