import { describe, expect, test } from "vitest";

import { resolveOperationBounds } from "./bounds.js";
import { mapModel, type ModelWire } from "./mapping.js";
import type { Model } from "./types.js";

/**
 * `GET /v3/models` as the deployment answers it, mapped through the real mapper rather than
 * hand-written in SDK spelling — the wire is what a client actually gets, and half the value of
 * these assertions is that they fail if the registry stops publishing one of these keys.
 */
const SFX_16_WIRE: ModelWire = {
  id: "sfx-1.6",
  status: "general_availability",
  audio: { sample_rate: 44_100, channels: 1 },
  max_prompt_chars: 5000,
  max_negative_prompt_chars: 0,
  stems: ["mix", "speech", "sfx"],
  controls: ["loop", "preserve_speech"],
  formats: ["wav", "flac", "mp3_320"],
  operations: {
    "text-to-sfx": {
      duration_ms: { min: 100, max: 60_000, min_with_loop: 1000, max_with_loop: 600_000 },
      num_variants: { min: 1, max: 4 },
      controls: ["loop"],
    },
    "video-to-sfx": {
      duration_ms: { min: 1000, max: 600_000, max_with_preserve_speech: 60_000 },
      num_variants: { min: 1, max: 4 },
      controls: ["preserve_speech"],
    },
    extend: {
      append_duration_ms: { min: 1000, min_with_loop: 1000, max: 57_000 },
      num_variants: { min: 1, max: 4 },
      controls: ["loop"],
    },
    inpaint: {
      region_start_ms: { min: 1000 },
      region_width_ms: { min: 1000, max: 8000 },
      num_variants: { min: 1, max: 4 },
      controls: [],
    },
  },
  credits_per_second: 10,
};

const sfx16 = (): Model => mapModel(SFX_16_WIRE);

describe("the served families", () => {
  test("text-to-sfx reads the duration band", () => {
    expect(resolveOperationBounds(sfx16(), "text-to-sfx")).toEqual({
      newAudioMs: { minMs: 100, maxMs: 60_000 },
      variants: { min: 1, max: 4 },
      maxPromptChars: 5000,
      controls: ["loop"],
      creditsPerSecond: 10,
    });
  });

  test("extend reads the appended part, not the length of the result", () => {
    const bounds = resolveOperationBounds(sfx16(), "extend");
    expect(bounds?.newAudioMs).toEqual({ minMs: 1000, maxMs: 57_000 });
  });

  test("inpaint reads the region width, and carries the start floor with it", () => {
    const bounds = resolveOperationBounds(sfx16(), "inpaint");
    expect(bounds?.newAudioMs).toEqual({ minMs: 1000, maxMs: 8000 });
    expect(bounds?.regionStartMinMs).toBe(1000);
  });

  test("only inpaint carries a region start floor", () => {
    expect(resolveOperationBounds(sfx16(), "text-to-sfx")).not.toHaveProperty("regionStartMinMs");
    expect(resolveOperationBounds(sfx16(), "extend")).not.toHaveProperty("regionStartMinMs");
  });
});

describe("controls move the band", () => {
  test("loop replaces both ends on text-to-sfx", () => {
    // The floor rises because loop routes to another inference endpoint, and the ceiling rises
    // because long loops are served by tiling a shorter loopable chunk.
    expect(resolveOperationBounds(sfx16(), "text-to-sfx", { loop: true })?.newAudioMs).toEqual({
      minMs: 1000,
      maxMs: 600_000,
    });
  });

  test("loop moves only the floor on extend, which publishes no loop ceiling", () => {
    expect(resolveOperationBounds(sfx16(), "extend", { loop: true })?.newAudioMs).toEqual({
      minMs: 1000,
      maxMs: 57_000,
    });
  });

  test("preserve_speech lowers the video-to-sfx ceiling", () => {
    expect(
      resolveOperationBounds(sfx16(), "video-to-sfx", { preserveSpeech: true })?.newAudioMs,
    ).toEqual({ minMs: 1000, maxMs: 60_000 });
  });

  test("stereo lowers the video-to-sfx ceiling where the model publishes one", () => {
    const model = sfx16();
    model.operations["video-to-sfx"] = {
      durationMs: { min: 1000, max: 600_000, maxWithStereo: 10_000 },
      channelLayouts: ["mono", "stereo"],
    };
    expect(
      resolveOperationBounds(model, "video-to-sfx", { channelLayout: "stereo" })?.newAudioMs,
    ).toEqual({
      minMs: 1000,
      maxMs: 10_000,
    });
    // Without a published stereo ceiling the plain one stands.
    expect(
      resolveOperationBounds(sfx16(), "video-to-sfx", { channelLayout: "stereo" })?.newAudioMs,
    ).toEqual(resolveOperationBounds(sfx16(), "video-to-sfx")?.newAudioMs);
  });

  test("stereo bills at the operation's stereo rate, and mono at the model's", () => {
    const model = mapModel({
      ...SFX_16_WIRE,
      operations: {
        ...SFX_16_WIRE.operations,
        "video-to-sfx": {
          duration_ms: { min: 1000, max: 600_000 },
          channel_layouts: ["mono", "stereo"],
          credits_per_second_with_stereo: 25,
        },
      },
    });
    expect(
      resolveOperationBounds(model, "video-to-sfx", { channelLayout: "stereo" })?.creditsPerSecond,
    ).toBe(25);
    expect(
      resolveOperationBounds(model, "video-to-sfx", { channelLayout: "mono" })?.creditsPerSecond,
    ).toBe(10);
    expect(resolveOperationBounds(model, "video-to-sfx")?.creditsPerSecond).toBe(10);
    // Another family's stereo rate is not this one's.
    expect(
      resolveOperationBounds(model, "text-to-sfx", { channelLayout: "stereo" })?.creditsPerSecond,
    ).toBe(10);
  });

  test("a request naming no layout is sized and priced in the operation's default", () => {
    const model = mapModel({
      ...SFX_16_WIRE,
      operations: {
        ...SFX_16_WIRE.operations,
        "video-to-sfx": {
          duration_ms: { min: 1000, max: 600_000, max_with_stereo: 10_000 },
          channel_layouts: ["mono", "stereo"],
          default_channel_layout: "stereo",
          credits_per_second_with_stereo: 25,
        },
      },
    });
    const omitted = resolveOperationBounds(model, "video-to-sfx");
    expect(omitted?.newAudioMs).toEqual({ minMs: 1000, maxMs: 10_000 });
    expect(omitted?.creditsPerSecond).toBe(25);
    // Naming mono still gets mono.
    const mono = resolveOperationBounds(model, "video-to-sfx", { channelLayout: "mono" });
    expect(mono?.newAudioMs).toEqual({ minMs: 1000, maxMs: 600_000 });
    expect(mono?.creditsPerSecond).toBe(10);
  });

  test("a deployment that publishes no stereo rate bills stereo at the model's", () => {
    const model = sfx16();
    model.operations["video-to-sfx"] = {
      durationMs: { min: 1000, max: 600_000 },
      channelLayouts: ["mono", "stereo"],
    };
    expect(
      resolveOperationBounds(model, "video-to-sfx", { channelLayout: "stereo" })?.creditsPerSecond,
    ).toBe(10);
  });

  test("a control the operation published nothing for leaves the band alone", () => {
    const plain = resolveOperationBounds(sfx16(), "video-to-sfx")?.newAudioMs;
    expect(resolveOperationBounds(sfx16(), "video-to-sfx", { loop: true })?.newAudioMs).toEqual(
      plain,
    );
  });

  test("two active ceilings both apply, so the lower one wins", () => {
    const model = sfx16();
    model.operations["text-to-sfx"] = {
      durationMs: { min: 100, max: 60_000, maxWithLoop: 600_000, maxWithPreserveSpeech: 30_000 },
      controls: ["loop", "preserve_speech"],
    };
    expect(
      resolveOperationBounds(model, "text-to-sfx", { loop: true, preserveSpeech: true })
        ?.newAudioMs,
    ).toEqual({ minMs: 100, maxMs: 30_000 });
  });
});

describe("nothing to draw a form from", () => {
  test("a family the model does not serve", () => {
    const model = sfx16();
    delete model.operations["inpaint"];
    expect(resolveOperationBounds(model, "inpaint")).toBeUndefined();
  });

  test("a family the SDK has no name for still reads", () => {
    const model = sfx16();
    model.operations["text-to-something-new"] = {
      durationMs: { min: 3000, max: 600_000 },
      numVariants: { min: 1, max: 2 },
    };
    expect(resolveOperationBounds(model, "text-to-something-new")?.newAudioMs).toEqual({
      minMs: 3000,
      maxMs: 600_000,
    });
  });

  test("a served family that published no band", () => {
    const model = sfx16();
    model.operations["extend"] = { numVariants: { min: 1, max: 4 }, controls: ["loop"] };
    expect(resolveOperationBounds(model, "extend")).toBeUndefined();
  });

  test("half a band is no band", () => {
    const model = sfx16();
    model.operations["text-to-sfx"] = { durationMs: { min: 100 } };
    expect(resolveOperationBounds(model, "text-to-sfx")).toBeUndefined();
  });

  test("a loop floor with no plain floor still resolves under loop", () => {
    const model = sfx16();
    model.operations["text-to-sfx"] = { durationMs: { minWithLoop: 1000, max: 60_000 } };
    expect(resolveOperationBounds(model, "text-to-sfx", { loop: true })?.newAudioMs).toEqual({
      minMs: 1000,
      maxMs: 60_000,
    });
    expect(resolveOperationBounds(model, "text-to-sfx")).toBeUndefined();
  });
});

describe("what a form may offer", () => {
  test("a model publishing no variant count says so rather than implying one", () => {
    const model = sfx16();
    model.operations["text-to-sfx"] = { durationMs: { min: 100, max: 60_000 } };
    expect(resolveOperationBounds(model, "text-to-sfx")).not.toHaveProperty("variants");
  });

  test("the controls list is the operation's, not the model's", () => {
    const model = sfx16();
    expect(model.controls).toEqual(["loop", "preserve_speech"]);
    expect(resolveOperationBounds(model, "text-to-sfx")?.controls).toEqual(["loop"]);
    expect(resolveOperationBounds(model, "inpaint")?.controls).toEqual([]);
  });

  test("the result survives a structured round trip, for a client behind an IPC bridge", () => {
    const bounds = resolveOperationBounds(sfx16(), "inpaint");
    expect(JSON.parse(JSON.stringify(bounds))).toEqual(bounds);
  });
});
