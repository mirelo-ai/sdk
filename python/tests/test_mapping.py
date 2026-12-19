"""Reading API bodies into the SDK's types, through the client methods that return them."""

from __future__ import annotations

from _support import (
    Recorder,
    account_wire,
    audio_file_wire,
    job_wire,
    model_wire,
    output_wire,
    sync_client,
)

from mirelo import (
    AudioFile,
    JobError,
    Span,
    TextInput,
    TextToSfxParams,
    VideoFile,
)

PARAMS = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"))

def read_job(body: dict):
    recorder = Recorder((200, body))
    with sync_client(recorder) as client:
        return client.text_to_sfx.get("job_1").job

def test_a_field_the_wire_omitted_reads_as_none():
    job = read_job(job_wire("succeeded"))
    assert job.progress is None
    assert job.estimated_ms is None
    assert job.seed is None

def test_a_single_output_result_reads_as_a_one_entry_list():
    job = read_job(job_wire("succeeded"))
    assert job.result is not None
    [output] = job.result.outputs
    assert output.type == "mix"
    assert output.variants[0].files is not None
    assert output.variants[0].files.audio == AudioFile(**audio_file_wire())

def test_a_multi_output_result_keeps_its_order_and_each_outputs_facts():
    outputs = [
        output_wire(index=0, type="mix"),
        output_wire(
            index=1,
            type="speech",
            generation_id=None,
            variants=[
                {
                    "index": 0,
                    "status": "succeeded",
                    "files": {"audio": audio_file_wire(sample_rate=16000, channels=1)},
                }
            ],
        ),
    ]
    job = read_job(
        job_wire("succeeded", object="video_to_sfx.generation", result={"outputs": outputs})
    )
    assert job.result is not None
    mix, speech = job.result.outputs
    assert (mix.index, speech.index) == (0, 1)
    assert speech.generation_id is None
    files = speech.variants[0].files
    assert files is not None and files.audio is not None
    assert (files.audio.sample_rate, files.audio.channels) == (16000, 1)

def test_a_separated_stems_files_say_where_they_are_audible():
    output = output_wire(
        variants_requested=2,
        variants=[
            {
                "index": 0,
                "status": "succeeded",
                "files": {"audio": audio_file_wire()},
                "audible_spans": [{"start_ms": 1000, "end_ms": 2500}],
            },
            # From a server that measured nothing.
            {"index": 1, "status": "succeeded", "files": {"audio": audio_file_wire()}},
        ],
    )
    job = read_job(job_wire("succeeded", result={"output": output}))
    assert job.result is not None
    spans = [variant.audible_spans for variant in job.result.outputs[0].variants]
    assert spans == [[Span(start_ms=1000, end_ms=2500)], None]

def test_a_failed_variant_keeps_its_none_files_and_the_job_its_errors():
    output = output_wire(
        status="partially_succeeded",
        variants_requested=2,
        variants=[
            {"index": 0, "status": "succeeded", "files": {"audio": audio_file_wire()}},
            {"index": 1, "status": "failed", "files": None},
        ],
    )
    errors = [
        {
            "output_index": 0,
            "variant_index": 1,
            "code": "result_unreadable",
            "message": "x",
            "retryable": True,
        }
    ]
    job = read_job(job_wire("partially_succeeded", result={"output": output}, errors=errors))
    assert job.result is not None
    assert job.result.outputs[0].variants[1].files is None
    assert job.errors == [
        JobError(
            output_index=0, variant_index=1, code="result_unreadable", message="x", retryable=True
        )
    ]

def test_a_video_file_is_read_beside_the_audio_one():
    video = {
        "url": "https://cdn.test/v.mp4",
        "url_expires_at": "2026-01-01T01:00:00Z",
        "bytes": 99,
        "format": "mp4",
        "duration_ms": 4000,
    }
    output = output_wire(variants=[{"index": 0, "status": "succeeded", "files": {"video": video}}])
    job = read_job(job_wire("succeeded", result={"output": output}))
    assert job.result is not None
    files = job.result.outputs[0].variants[0].files
    assert files is not None
    assert files.audio is None
    assert files.video == VideoFile(**video)

def test_unknown_enum_values_are_kept_rather_than_rejected():
    output = output_wire(type="foley", category="new_role", status="something_new")
    job = read_job(job_wire("paused", object="new.thing", result={"output": output}))
    assert job.status == "paused"
    assert job.object == "new.thing"
    assert job.result is not None
    assert job.result.outputs[0].type == "foley"
    assert job.result.outputs[0].category == "new_role"

def test_an_output_from_a_server_that_omits_the_sound_span_reads_as_none():
    output = output_wire()
    for key in ("category", "sound_start_ms", "sound_end_ms"):
        del output[key]
    job = read_job(job_wire("succeeded", result={"output": output}))
    assert job.result is not None
    [read] = job.result.outputs
    assert (read.category, read.sound_start_ms, read.sound_end_ms) == (None, None, None)

def test_a_plain_quote_on_an_unmetered_key_has_no_plan_and_no_recovery():
    recorder = Recorder((200, {"credits": 10, "estimated_ms": 4000}))
    with sync_client(recorder) as client:
        quote = client.text_to_sfx.preflight(PARAMS)
    assert (quote.plan_id, quote.outputs, quote.credit_recovery) == (None, None, None)

def test_models_unwraps_the_list_and_keeps_a_family_the_sdk_has_no_name_for():
    unknown = {"controls": ["loop"], "experimental": ["input.prompt"]}
    operations = {**model_wire()["operations"], "future-family": unknown}
    recorder = Recorder((200, {"data": [model_wire(operations=operations)]}))
    with sync_client(recorder) as client:
        [model] = client.models()
    assert model.operations["future-family"].experimental == ["input.prompt"]
    assert model.operations["future-family"].duration_ms is None

def test_me_keeps_a_null_email_and_reads_the_test_account_header_as_a_tri_state():
    recorder = Recorder(
        (200, account_wire(email=None), {"Mirelo-Test-Account": "true"}),
        (200, account_wire(), {"Mirelo-Test-Account": "false"}),
        (200, account_wire()),
    )
    with sync_client(recorder) as client:
        flagged, cleared, unknown = client.me(), client.me(), client.me()
    assert flagged.email is None
    assert flagged.is_test_account is True
    assert cleared.is_test_account is False
    assert unknown.is_test_account is None
