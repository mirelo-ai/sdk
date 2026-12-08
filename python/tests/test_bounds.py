"""resolve_operation_bounds: reading a model's registry the one way it should be read."""

from __future__ import annotations

import dataclasses

from _support import Recorder, model_wire, sync_client

from mirelo import (
    CountRange,
    LimitRange,
    Model,
    ModelOperationLimits,
    MsRange,
    resolve_operation_bounds,
)

def load_model(**overrides) -> Model:
    recorder = Recorder((200, model_wire(**overrides)))
    with sync_client(recorder) as client:
        return client.model("sfx-1.6")

def with_operations(model: Model, **operations: ModelOperationLimits) -> Model:
    return dataclasses.replace(model, operations={**model.operations, **operations})

MODEL = load_model()

def test_text_to_sfx_reads_the_duration_band():
    bounds = resolve_operation_bounds(MODEL, "text-to-sfx")
    assert bounds is not None
    assert bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=10000)
    assert bounds.variants == CountRange(min=1, max=4)
    assert bounds.max_prompt_chars == 500
    assert bounds.controls == ["loop"]

def test_extend_reads_the_appended_part_not_the_length_of_the_result():
    bounds = resolve_operation_bounds(MODEL, "extend")
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=30000)

def test_inpaint_reads_the_region_width_and_carries_the_start_floor():
    bounds = resolve_operation_bounds(MODEL, "inpaint")
    assert bounds is not None
    assert bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=10000)
    assert bounds.region_start_min_ms == 500
    assert bounds.controls == []

def test_only_inpaint_carries_a_region_start_floor():
    bounds = resolve_operation_bounds(MODEL, "text-to-sfx")
    assert bounds is not None and bounds.region_start_min_ms is None

def test_loop_replaces_both_ends_on_text_to_sfx():
    bounds = resolve_operation_bounds(MODEL, "text-to-sfx", loop=True)
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=2000, max_ms=100000)

def test_loop_moves_only_the_floor_on_extend_which_publishes_no_loop_ceiling():
    bounds = resolve_operation_bounds(MODEL, "extend", loop=True)
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=2000, max_ms=30000)

def test_preserve_speech_lowers_the_video_to_sfx_ceiling():
    bounds = resolve_operation_bounds(MODEL, "video-to-sfx", preserve_speech=True)
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=30000)

def test_a_control_the_operation_published_nothing_for_leaves_the_band_alone():
    bounds = resolve_operation_bounds(MODEL, "inpaint", loop=True, preserve_speech=True)
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=10000)

def test_two_active_ceilings_both_apply_so_the_lower_one_wins():
    band = LimitRange(min=1000, max=60000, max_with_loop=40000, max_with_preserve_speech=20000)
    model = with_operations(MODEL, **{"video-to-sfx": ModelOperationLimits(duration_ms=band)})
    bounds = resolve_operation_bounds(model, "video-to-sfx", loop=True, preserve_speech=True)
    assert bounds is not None and bounds.new_audio_ms.max_ms == 20000

def test_a_family_the_model_does_not_serve_has_no_bounds():
    model = dataclasses.replace(MODEL, operations={})
    assert resolve_operation_bounds(model, "text-to-sfx") is None

def test_a_family_the_sdk_has_no_name_for_still_reads():
    band = LimitRange(min=5000, max=30000)
    model = with_operations(MODEL, **{"future-family": ModelOperationLimits(duration_ms=band)})
    bounds = resolve_operation_bounds(model, "future-family")
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=5000, max_ms=30000)

def test_a_served_family_that_published_no_band_has_no_bounds():
    model = with_operations(MODEL, extend=ModelOperationLimits(controls=["loop"]))
    assert resolve_operation_bounds(model, "extend") is None

def test_half_a_band_is_no_band():
    model = with_operations(
        MODEL, **{"text-to-sfx": ModelOperationLimits(duration_ms=LimitRange(min=1000))}
    )
    assert resolve_operation_bounds(model, "text-to-sfx") is None

def test_a_loop_floor_with_no_plain_floor_still_resolves_under_loop():
    band = LimitRange(min_with_loop=2000, max=10000)
    model = with_operations(MODEL, **{"text-to-sfx": ModelOperationLimits(duration_ms=band)})
    assert resolve_operation_bounds(model, "text-to-sfx") is None
    bounds = resolve_operation_bounds(model, "text-to-sfx", loop=True)
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=2000, max_ms=10000)

def test_a_model_publishing_no_variant_count_says_so_rather_than_implying_one():
    band = LimitRange(min=1000, max=10000)
    model = with_operations(MODEL, **{"text-to-sfx": ModelOperationLimits(duration_ms=band)})
    bounds = resolve_operation_bounds(model, "text-to-sfx")
    assert bounds is not None and bounds.variants is None

def test_the_controls_list_is_the_operations_not_the_models():
    bounds = resolve_operation_bounds(MODEL, "video-to-sfx")
    assert bounds is not None
    assert bounds.controls == ["preserve_speech"]
    assert MODEL.controls == ["loop", "preserve_speech"]

def test_stereo_lowers_the_video_to_sfx_ceiling_where_the_model_publishes_one():
    model = with_operations(
        MODEL,
        **{
            "video-to-sfx": ModelOperationLimits(
                duration_ms=LimitRange(min=1000, max=600_000, max_with_stereo=10_000),
                channel_layouts=["mono", "stereo"],
            )
        },
    )
    bounds = resolve_operation_bounds(model, "video-to-sfx", channel_layout="stereo")
    assert bounds is not None and bounds.new_audio_ms == MsRange(min_ms=1000, max_ms=10_000)
    # Without a published stereo ceiling the plain one stands.
    plain = resolve_operation_bounds(MODEL, "video-to-sfx")
    stereo = resolve_operation_bounds(MODEL, "video-to-sfx", channel_layout="stereo")
    assert plain is not None and stereo is not None
    assert stereo.new_audio_ms == plain.new_audio_ms

def test_stereo_bills_at_the_operations_stereo_rate_and_mono_at_the_models():
    stereo_rate = MODEL.credits_per_second * 2
    model = load_model(
        operations={
            **model_wire()["operations"],
            "video-to-sfx": {
                "duration_ms": {"min": 1000, "max": 600_000},
                "channel_layouts": ["mono", "stereo"],
                "credits_per_second_with_stereo": stereo_rate,
            },
        }
    )

    def rate(family: str, layout: str | None = None) -> float:
        bounds = resolve_operation_bounds(model, family, channel_layout=layout)
        assert bounds is not None
        return bounds.credits_per_second

    assert rate("video-to-sfx", "stereo") == stereo_rate
    assert rate("video-to-sfx", "mono") == MODEL.credits_per_second
    assert rate("video-to-sfx") == MODEL.credits_per_second
    # Another family's stereo rate is not this one's.
    assert rate("text-to-sfx", "stereo") == MODEL.credits_per_second

def test_a_deployment_that_publishes_no_stereo_rate_bills_stereo_at_the_models():
    model = with_operations(
        MODEL,
        **{
            "video-to-sfx": ModelOperationLimits(
                duration_ms=LimitRange(min=1000, max=600_000),
                channel_layouts=["mono", "stereo"],
            )
        },
    )
    bounds = resolve_operation_bounds(model, "video-to-sfx", channel_layout="stereo")
    assert bounds is not None and bounds.credits_per_second == MODEL.credits_per_second

def test_a_request_with_no_layout_is_sized_and_billed_in_the_operations_default():
    stereo_rate = MODEL.credits_per_second * 2
    model = load_model(
        operations={
            **model_wire()["operations"],
            "video-to-sfx": {
                "duration_ms": {"min": 1000, "max": 600_000, "max_with_stereo": 10_000},
                "channel_layouts": ["mono", "stereo"],
                "default_channel_layout": "stereo",
                "credits_per_second_with_stereo": stereo_rate,
            },
        }
    )
    assert model.operations["video-to-sfx"].default_channel_layout == "stereo"

    left_out = resolve_operation_bounds(model, "video-to-sfx")
    assert left_out is not None
    assert left_out.new_audio_ms == MsRange(min_ms=1000, max_ms=10_000)
    assert left_out.credits_per_second == stereo_rate
    # Naming mono still gets mono's ceiling and rate.
    mono = resolve_operation_bounds(model, "video-to-sfx", channel_layout="mono")
    assert mono is not None
    assert mono.new_audio_ms == MsRange(min_ms=1000, max_ms=600_000)
    assert mono.credits_per_second == MODEL.credits_per_second
