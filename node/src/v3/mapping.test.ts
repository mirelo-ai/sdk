import { describe, expect, test } from "vitest";

import {
  type JobWire,
  mapAccount,
  mapAssetTicket,
  mapJob,
  mapModel,
  mapPreflight,
} from "./mapping.js";

function jobWire(overrides: Partial<JobWire> = {}): JobWire {
  return {
    id: "job_1",
    object: "text_to_sfx.generation",
    status: "succeeded",
    model: "sfx-1.6",
    created_at: "2026-09-09T08:00:00.000Z",
    completed_at: "2026-09-09T08:00:10.000Z",
    expires_at: "2026-09-10T08:00:00.000Z",
    credits: 80,
    errors: [],
    urls: { self: "https://api.test/v3/text-to-sfx/generations/job_1" },
    result: null,
    ...overrides,
  };
}

const AUDIO_WIRE = {
  url: "https://s3.test/a.wav",
  url_expires_at: "2026-09-09T09:00:00.000Z",
  bytes: 354_382,
  format: "wav",
  sample_rate: 44_100,
  channels: 1,
  duration_ms: 4017,
};

describe("mapJob", () => {
  test("renames every envelope field", () => {
    expect(mapJob(jobWire({ seed: 42, progress: 0.5, estimated_ms: 14_420 }))).toMatchObject({
      id: "job_1",
      object: "text_to_sfx.generation",
      status: "succeeded",
      model: "sfx-1.6",
      seed: 42,
      createdAt: "2026-09-09T08:00:00.000Z",
      completedAt: "2026-09-09T08:00:10.000Z",
      expiresAt: "2026-09-10T08:00:00.000Z",
      progress: 0.5,
      estimatedMs: 14_420,
      credits: 80,
      errors: [],
      urls: { self: "https://api.test/v3/text-to-sfx/generations/job_1" },
      result: null,
    });
  });

  test("leaves a field the wire omitted absent rather than writing undefined", () => {
    const job = mapJob(jobWire());
    expect("seed" in job).toBe(false);
    expect("progress" in job).toBe(false);
    expect("estimatedMs" in job).toBe(false);
  });

  test("normalises a single-output result into a one-entry list", () => {
    const job = mapJob(
      jobWire({
        result: {
          output: {
            index: 0,
            type: "mix",
            label: null,
            start_ms: null,
            end_ms: null,
            credits: 80,
            variants_requested: 1,
            status: "succeeded",
            gain_db: null,
            generation_id: "gen_1",
            variants: [{ index: 0, status: "succeeded", files: { audio: AUDIO_WIRE } }],
          },
        },
      }),
    );
    expect(job.result?.outputs).toHaveLength(1);
    expect(job.result?.outputs[0]).toMatchObject({
      type: "mix",
      variantsRequested: 1,
      gainDb: null,
      generationId: "gen_1",
    });
  });

  test("keeps a multi-output result in order, with each output's own facts", () => {
    const job = mapJob(
      jobWire({
        object: "video_to_sfx.generation",
        result: {
          outputs: [
            {
              index: 0,
              type: "sfx",
              label: "ocean waves crashing",
              start_ms: 0,
              end_ms: 9000,
              credits: 90,
              variants_requested: 1,
              status: "succeeded",
              gain_db: -20,
              generation_id: null,
              variants: [{ index: 0, status: "succeeded", files: { audio: AUDIO_WIRE } }],
            },
            {
              index: 1,
              type: "sfx",
              label: "boat engine rumbles",
              start_ms: 0,
              end_ms: 9000,
              credits: 90,
              variants_requested: 1,
              status: "succeeded",
              gain_db: -2,
              generation_id: null,
              variants: [{ index: 0, status: "succeeded", files: { audio: AUDIO_WIRE } }],
            },
          ],
        },
      }),
    );
    expect(job.result?.outputs.map((o) => [o.label, o.gainDb, o.startMs, o.endMs])).toEqual([
      ["ocean waves crashing", -20, 0, 9000],
      ["boat engine rumbles", -2, 0, 9000],
    ]);
  });

  test("reads a file's own rate and channels rather than assuming the model's", () => {
    const job = mapJob(
      jobWire({
        result: {
          output: {
            index: 0,
            type: "speech",
            label: null,
            start_ms: null,
            end_ms: null,
            credits: 0,
            variants_requested: 1,
            status: "succeeded",
            gain_db: null,
            generation_id: null,
            variants: [
              {
                index: 0,
                status: "succeeded",
                // A separated speech stem comes back at the separation's rate, not the model's.
                files: { audio: { ...AUDIO_WIRE, sample_rate: 48_000, channels: 2 } },
              },
            ],
          },
        },
      }),
    );
    expect(job.result?.outputs[0]?.variants[0]?.files?.audio).toMatchObject({
      sampleRate: 48_000,
      channels: 2,
      urlExpiresAt: "2026-09-09T09:00:00.000Z",
      bytes: 354_382,
      durationMs: 4017,
    });
  });

  test("maps where a separated stem's file is audible, and null from a server that measured none", () => {
    const job = mapJob(
      jobWire({
        status: "succeeded",
        result: {
          output: {
            index: 0,
            type: "sfx",
            label: "Footsteps",
            start_ms: 0,
            end_ms: 10_000,
            credits: 80,
            variants_requested: 2,
            status: "succeeded",
            gain_db: null,
            generation_id: null,
            variants: [
              {
                index: 0,
                status: "succeeded",
                files: { audio: AUDIO_WIRE },
                audible_spans: [{ start_ms: 1_000, end_ms: 2_500 }],
              },
              { index: 1, status: "succeeded", files: { audio: AUDIO_WIRE } },
            ],
          },
        },
      }),
    );
    expect(job.result?.outputs[0]?.variants.map((variant) => variant.audibleSpans)).toEqual([
      [{ startMs: 1_000, endMs: 2_500 }],
      null,
    ]);
  });

  test("keeps a failed variant's null files, so a missing result stays one check", () => {
    const job = mapJob(
      jobWire({
        status: "partially_succeeded",
        result: {
          output: {
            index: 0,
            type: "mix",
            label: null,
            start_ms: null,
            end_ms: null,
            credits: 80,
            variants_requested: 2,
            status: "partially_succeeded",
            gain_db: null,
            generation_id: null,
            variants: [
              { index: 0, status: "succeeded", files: { audio: AUDIO_WIRE } },
              { index: 1, status: "failed", files: null },
            ],
          },
        },
        errors: [
          {
            output_index: 0,
            variant_index: 1,
            code: "result_unreadable",
            message: "could not read the file back",
            retryable: false,
          },
        ],
      }),
    );
    const output = job.result?.outputs[0];
    expect(output?.status).toBe("partially_succeeded");
    expect(output?.variants[1]).toEqual({
      index: 1,
      status: "failed",
      files: null,
      audibleSpans: null,
    });
    // The lengths match even though one variant is unusable, which is why status is the check.
    expect(output?.variants).toHaveLength(output?.variantsRequested ?? 0);
    expect(job.errors[0]).toEqual({
      outputIndex: 0,
      variantIndex: 1,
      code: "result_unreadable",
      message: "could not read the file back",
      retryable: false,
    });
  });
});

describe("mapPreflight", () => {
  test("maps a plain quote and its nested credit recovery", () => {
    expect(
      mapPreflight({
        credits: 80,
        estimated_ms: 14_420,
        credit_recovery: {
          credits_required: 80,
          credits_available: 20,
          credit_shortfall: 60,
          recovery_action: "view_plans",
          recovery_url: "https://mirelo.ai/studio/settings/billing",
          provisioning_state: "ready",
          provisioning_deadline: null,
        },
      }),
    ).toEqual({
      credits: 80,
      estimatedMs: 14_420,
      creditRecovery: {
        creditsRequired: 80,
        creditsAvailable: 20,
        creditShortfall: 60,
        recoveryAction: "view_plans",
        recoveryUrl: "https://mirelo.ai/studio/settings/billing",
        provisioningState: "ready",
        provisioningDeadline: null,
      },
    });
  });

  test("maps a stems plan into planned outputs", () => {
    expect(
      mapPreflight({
        credits: 180,
        estimated_ms: 74_000,
        plan_id: "plan_abc",
        plan_expires_at: "2026-09-10T08:07:38.850Z",
        outputs: [
          {
            index: 0,
            type: "sfx",
            label: "ocean waves crashing",
            start_ms: 0,
            end_ms: 9000,
            category: "background",
            sound_start_ms: 0,
            sound_end_ms: 8000,
            credits: 90,
            variants_requested: 1,
          },
        ],
      }),
    ).toEqual({
      credits: 180,
      estimatedMs: 74_000,
      planId: "plan_abc",
      planExpiresAt: "2026-09-10T08:07:38.850Z",
      outputs: [
        {
          index: 0,
          type: "sfx",
          label: "ocean waves crashing",
          startMs: 0,
          endMs: 9000,
          category: "background",
          soundStartMs: 0,
          soundEndMs: 8000,
          credits: 90,
          variantsRequested: 1,
        },
      ],
    });
  });

  test("reports a null category and sound span for an output from a server that omits them", () => {
    const planned = mapPreflight({
      credits: 90,
      estimated_ms: 1,
      outputs: [
        {
          index: 0,
          type: "sfx",
          label: "waves",
          start_ms: 0,
          end_ms: 9000,
          credits: 90,
          variants_requested: 1,
        },
      ],
    }).outputs?.[0];

    expect(planned?.category).toBeNull();
    expect(planned?.soundStartMs).toBeNull();
    expect(planned?.soundEndMs).toBeNull();
  });

  test("omits credit recovery on a key that is not metered", () => {
    expect(mapPreflight({ credits: 10, estimated_ms: 1 })).toEqual({ credits: 10, estimatedMs: 1 });
  });
});

describe("mapModel", () => {
  test("keeps every operation and every published limit", () => {
    const model = mapModel({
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
          duration_ms: {
            min: 1000,
            max: 600_000,
            max_with_preserve_speech: 60_000,
            max_with_stereo: 10_000,
          },
          controls: ["preserve_speech"],
          channel_layouts: ["mono", "stereo"],
          default_channel_layout: "stereo",
          credits_per_second_with_stereo: 20,
        },
        extend: { append_duration_ms: { min: 1000, min_with_loop: 1000, max: 57_000 } },
        inpaint: { region_start_ms: { min: 1000 }, region_width_ms: { min: 1000, max: 8000 } },
      },
      credits_per_second: 10,
    });

    expect(model.audio).toEqual({ sampleRate: 44_100, channels: 1 });
    expect(model.maxPromptChars).toBe(5000);
    expect(model.creditsPerSecond).toBe(10);
    expect(model.operations["text-to-sfx"]?.durationMs).toEqual({
      min: 100,
      max: 60_000,
      minWithLoop: 1000,
      maxWithLoop: 600_000,
    });
    expect(model.operations["video-to-sfx"]?.durationMs?.maxWithPreserveSpeech).toBe(60_000);
    expect(model.operations["video-to-sfx"]?.durationMs?.maxWithStereo).toBe(10_000);
    expect(model.operations["video-to-sfx"]?.channelLayouts).toEqual(["mono", "stereo"]);
    expect(model.operations["video-to-sfx"]?.defaultChannelLayout).toBe("stereo");
    expect(model.operations["video-to-sfx"]?.creditsPerSecondWithStereo).toBe(20);
    // A family that publishes no layouts reads as mono only, which the field's absence says.
    expect(model.operations["text-to-sfx"]).not.toHaveProperty("channelLayouts");
    expect(model.operations["text-to-sfx"]).not.toHaveProperty("defaultChannelLayout");
    expect(model.operations["text-to-sfx"]).not.toHaveProperty("creditsPerSecondWithStereo");
    expect(model.operations["extend"]?.appendDurationMs).toEqual({
      min: 1000,
      minWithLoop: 1000,
      max: 57_000,
    });
    expect(model.operations["inpaint"]?.regionWidthMs).toEqual({ min: 1000, max: 8000 });
  });

  test("carries through an operation family the SDK has no name for", () => {
    const model = mapModel({
      id: "m",
      status: "preview",
      audio: { sample_rate: 1, channels: 1 },
      max_prompt_chars: 1,
      max_negative_prompt_chars: 0,
      stems: [],
      controls: [],
      formats: [],
      operations: { "some-future-family": { num_variants: { max: 2 } } },
      credits_per_second: 1,
    });
    expect(model.operations["some-future-family"]?.numVariants).toEqual({ max: 2 });
  });
});

describe("mapAccount", () => {
  test("keeps a null email rather than coercing it to a string", () => {
    expect(
      mapAccount(
        {
          account_type: "organization",
          id: "org_1",
          email: null,
          credits_available: null,
          spend_capacity: null,
          recovery_action: null,
          recovery_url: null,
          billing_mode: "unmetered",
          provisioning_state: "ready",
          provisioning_deadline: null,
        },
        undefined,
      ),
    ).toEqual({
      accountType: "organization",
      id: "org_1",
      email: null,
      creditsAvailable: null,
      spendCapacity: null,
      recoveryAction: null,
      recoveryUrl: null,
      billingMode: "unmetered",
      provisioningState: "ready",
      provisioningDeadline: null,
    });
  });

  const metered = {
    account_type: "user",
    id: "u_1",
    email: "a@example.test",
    credits_available: 100,
    spend_capacity: 120,
    recovery_action: null,
    recovery_url: null,
    billing_mode: "metered",
    provisioning_state: "ready",
    provisioning_deadline: null,
  } as const;

  test("leaves the test-account flag absent when the server did not answer", () => {
    const account = mapAccount(metered, undefined);
    expect("isTestAccount" in account).toBe(false);
  });

  test.each(["pending", "stalled"] as const)(
    "preserves %s provisioning and its server deadline",
    (state) => {
      expect(
        mapAccount(
          { ...metered, provisioning_state: state, provisioning_deadline: 1_800_000_000_000 },
          undefined,
        ),
      ).toMatchObject({ provisioningState: state, provisioningDeadline: 1_800_000_000_000 });
    },
  );

  test("keeps false distinct from absent, so a persisted marker can be cleared", () => {
    expect(mapAccount(metered, false).isTestAccount).toBe(false);
    expect(mapAccount(metered, true).isTestAccount).toBe(true);
  });
});

describe("mapAssetTicket", () => {
  test("passes the signed fields through untouched", () => {
    const fields = { "Content-Type": "audio/wav", Policy: "abc", "X-Amz-Signature": "def" };
    expect(
      mapAssetTicket({
        id: "asset_1",
        upload_url: "https://s3.test/",
        upload_expires_at: "2026-09-09T09:52:44.000Z",
        max_bytes: 1_073_741_824,
        fields,
      }),
    ).toEqual({
      id: "asset_1",
      uploadUrl: "https://s3.test/",
      uploadExpiresAt: "2026-09-09T09:52:44.000Z",
      maxBytes: 1_073_741_824,
      fields,
    });
  });
});
