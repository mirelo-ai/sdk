"""The bodies each collection puts on the wire."""

from __future__ import annotations

import json

from _support import Recorder, job_wire, sync_client

from mirelo import (
    AudioOutput,
    EditInput,
    ExtendParams,
    InpaintParams,
    LoopControls,
    Media,
    Region,
    TextInput,
    TextOutput,
    TextToSfxParams,
    VideoControls,
    VideoInput,
    VideoOutput,
    VideoToSfxParams,
)

PREFLIGHT = (200, {"credits": 10, "estimated_ms": 4000})

def sent_body(params, collection: str = "text_to_sfx") -> dict:
    recorder = Recorder(PREFLIGHT)
    with sync_client(recorder) as client:
        getattr(client, collection).preflight(params)
    return recorder.bodies()[-1]

def test_text_to_sfx_sends_only_the_fields_the_caller_set():
    params = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"))
    assert sent_body(params) == {
        "model": "sfx-1.6",
        "duration_ms": 4000,
        "input": {"prompt": "rain"},
    }

def test_text_to_sfx_maps_every_optional_field_into_its_block():
    params = TextToSfxParams(
        model="sfx-1.6",
        duration_ms=4000,
        input=TextInput(prompt="rain", negative_prompt="thunder"),
        num_variants=2,
        seed=7,
        controls=LoopControls(loop=True),
        output=TextOutput(format="mp3_192"),
    )
    assert sent_body(params) == {
        "model": "sfx-1.6",
        "num_variants": 2,
        "seed": 7,
        "duration_ms": 4000,
        "input": {"prompt": "rain", "negative_prompt": "thunder"},
        "controls": {"loop": True},
        "output": {"format": "mp3_192"},
    }

def test_an_untouched_block_is_omitted_rather_than_sent_empty():
    params = TextToSfxParams(
        model="sfx-1.6",
        duration_ms=4000,
        input=TextInput(prompt="rain"),
        controls=LoopControls(),
        output=TextOutput(),
    )
    body = sent_body(params)
    assert "controls" not in body
    assert "output" not in body

def test_loop_false_is_sent_because_the_caller_chose_it():
    params = TextToSfxParams(
        model="sfx-1.6",
        duration_ms=4000,
        input=TextInput(prompt="rain"),
        controls=LoopControls(loop=False),
    )
    assert sent_body(params)["controls"] == {"loop": False}

def test_a_seed_of_zero_is_sent():
    params = TextToSfxParams(
        model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"), seed=0
    )
    assert sent_body(params)["seed"] == 0

def test_the_body_is_compact_json_with_unescaped_text():
    recorder = Recorder(PREFLIGHT)
    params = TextToSfxParams(
        model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="Regen über Dächern")
    )
    with sync_client(recorder) as client:
        client.text_to_sfx.preflight(params)
    raw = recorder.requests[0].content
    assert b", " not in raw and b": " not in raw
    assert "über".encode() in raw

def test_video_to_sfx_resolves_media_into_refs_and_nests_the_rest():
    params = VideoToSfxParams(
        model="sfx-1.6",
        input=VideoInput(
            video=Media.from_url("https://example.com/clip.mp4"),
            audio=Media.from_asset_id("asset_9"),
            prompt="footsteps",
            negative_prompt="voices",
        ),
        duration_ms=4000,
        start_offset_ms=500,
        num_variants=2,
        seed=3,
        plan="plan_1",
        controls=VideoControls(preserve_speech=True, separate_speech=True, multi_stem=False),
        output=VideoOutput(format="wav", media="audio"),
    )
    assert sent_body(params, "video_to_sfx") == {
        "model": "sfx-1.6",
        "num_variants": 2,
        "seed": 3,
        "duration_ms": 4000,
        "start_offset_ms": 500,
        "plan": "plan_1",
        "input": {
            "video": {"type": "url", "url": "https://example.com/clip.mp4"},
            "audio": {"type": "asset", "id": "asset_9"},
            "prompt": "footsteps",
            "negative_prompt": "voices",
        },
        "controls": {"preserve_speech": True, "separate_speech": True, "multi_stem": False},
        "output": {"format": "wav", "media": "audio"},
    }

def test_video_to_sfx_leaves_the_duration_out_so_the_server_scores_the_rest_of_the_clip():
    params = VideoToSfxParams(
        model="sfx-1.6", input=VideoInput(video=Media.from_url("https://example.com/clip.mp4"))
    )
    assert sent_body(params, "video_to_sfx") == {
        "model": "sfx-1.6",
        "input": {"video": {"type": "url", "url": "https://example.com/clip.mp4"}},
    }

def test_extend_maps_the_append_duration_and_offset_to_their_wire_names():
    params = ExtendParams(
        model="sfx-1.6",
        input=EditInput(
            audio=Media.from_asset_id("asset_a"),
            video=Media.from_asset_id("asset_v"),
            prompt="more rain",
        ),
        append_duration_ms=3000,
        start_offset_ms=1000,
        controls=LoopControls(loop=False),
        output=AudioOutput(format="flac"),
    )
    assert sent_body(params, "extend") == {
        "model": "sfx-1.6",
        "append_duration_ms": 3000,
        "start_offset_ms": 1000,
        "input": {
            "audio": {"type": "asset", "id": "asset_a"},
            "video": {"type": "asset", "id": "asset_v"},
            "prompt": "more rain",
        },
        "controls": {"loop": False},
        "output": {"format": "flac"},
    }

def test_inpaint_maps_the_region_bounds_to_their_wire_names():
    params = InpaintParams(
        model="sfx-1.6",
        region=Region(start_ms=1000, end_ms=2500),
        input=EditInput(audio=Media.from_asset_id("asset_a")),
    )
    assert sent_body(params, "inpaint") == {
        "model": "sfx-1.6",
        "region": {"start_ms": 1000, "end_ms": 2500},
        "input": {"audio": {"type": "asset", "id": "asset_a"}},
    }

def test_each_collection_posts_to_its_own_paths():
    recorder = Recorder(default=lambda request: (200, job_wire("queued")))
    audio = Media.from_asset_id("asset_a")
    with sync_client(recorder) as client:
        client.text_to_sfx.create(
            TextToSfxParams(model="m", duration_ms=1000, input=TextInput(prompt="p"))
        )
        client.video_to_sfx.create(VideoToSfxParams(model="m", input=VideoInput(video=audio)))
        client.extend.create(ExtendParams(model="m", input=EditInput(audio=audio)))
        client.inpaint.create(
            InpaintParams(
                model="m", region=Region(start_ms=0, end_ms=1), input=EditInput(audio=audio)
            )
        )
        client.inpaint.get("job/1")
    assert [(r.method, r.url.raw_path.decode()) for r in recorder.requests] == [
        ("POST", "/v3/text-to-sfx/generations"),
        ("POST", "/v3/video-to-sfx/generations"),
        ("POST", "/v3/extend/edits"),
        ("POST", "/v3/inpaint/edits"),
        ("GET", "/v3/inpaint/edits/job%2F1"),
    ]

def test_preflight_and_create_take_the_same_body():
    recorder = Recorder(PREFLIGHT, (202, job_wire()))
    params = TextToSfxParams(model="m", duration_ms=1000, input=TextInput(prompt="p"))
    with sync_client(recorder) as client:
        client.text_to_sfx.preflight(params)
        client.text_to_sfx.create(params)
    preflight, create = recorder.requests
    assert preflight.url.path == "/v3/text-to-sfx/generations/preflight"
    assert json.loads(preflight.content) == json.loads(create.content)
