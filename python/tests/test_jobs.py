"""Following a job: poll and wait."""

from __future__ import annotations

import httpx
import pytest
from _support import Recorder, error_body, job_wire, no_sleep, output_wire, sync_client

from mirelo import MireloError, TextInput, TextToSfxParams

PARAMS = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"))

def test_polls_until_final_and_reports_every_response(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder(
        (202, job_wire("queued")), (200, job_wire("running")), (200, job_wire("succeeded"))
    )
    seen: list[str] = []
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
        job = handle.wait(on_poll=lambda j, meta: seen.append(j.status))
    assert job.status == "succeeded"
    assert seen == ["queued", "running", "succeeded"]
    assert handle.job is job
    assert handle.is_final
    assert [r.url.path for r in recorder.requests[1:]] == ["/v3/text-to-sfx/generations/job_1"] * 2

def test_returns_a_failed_job_instead_of_raising_so_its_errors_stay_readable(monkeypatch):
    no_sleep(monkeypatch)
    failure = {
        "output_index": None,
        "variant_index": None,
        "code": "generation_failed",
        "message": "x",
        "retryable": True,
    }
    recorder = Recorder((202, job_wire("queued")), (200, job_wire("failed", errors=[failure])))
    with sync_client(recorder) as client:
        job = client.text_to_sfx.create(PARAMS).wait()
    assert job.status == "failed"
    assert job.errors[0].code == "generation_failed"

def test_returns_a_partly_succeeded_job_with_the_usable_variants_intact(monkeypatch):
    no_sleep(monkeypatch)
    output = output_wire(
        status="partially_succeeded",
        variants=[
            {
                "index": 0,
                "status": "succeeded",
                "files": {"audio": output_wire()["variants"][0]["files"]["audio"]},
            },
            {"index": 1, "status": "failed", "files": None},
        ],
    )
    recorder = Recorder(
        (202, job_wire("running")),
        (200, job_wire("partially_succeeded", result={"output": output})),
    )
    with sync_client(recorder) as client:
        job = client.text_to_sfx.create(PARAMS).wait()
    assert job.result is not None
    usable = [v for v in job.result.outputs[0].variants if v.status == "succeeded"]
    assert len(usable) == 1

def test_does_not_poll_a_job_that_is_already_final():
    recorder = Recorder((200, job_wire("succeeded")))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS, wait_seconds=30)
        assert handle.wait().status == "succeeded"
    assert len(recorder.requests) == 1

def test_caps_the_servers_suggested_gap_so_a_progress_display_keeps_moving(monkeypatch):
    slept = no_sleep(monkeypatch)
    recorder = Recorder(
        (202, job_wire("queued"), {"Retry-After": "30"}),
        (200, job_wire("running"), {"Retry-After": "2"}),
        (200, job_wire("succeeded")),
    )
    with sync_client(recorder) as client:
        client.text_to_sfx.create(PARAMS).wait(max_poll_interval_s=5)
    assert slept == [5, 2]

def test_uses_its_own_interval_when_the_server_suggested_none(monkeypatch):
    slept = no_sleep(monkeypatch)
    recorder = Recorder((202, job_wire("queued")), (200, job_wire("succeeded")))
    with sync_client(recorder) as client:
        client.text_to_sfx.create(PARAMS).wait(poll_interval_s=0.25)
    assert slept == [0.25]

def test_passes_the_hold_to_every_poll(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder((202, job_wire("queued")), (200, job_wire("succeeded")))
    with sync_client(recorder) as client:
        client.text_to_sfx.create(PARAMS).wait(wait_seconds=10)
    assert recorder.requests[1].url.params["wait"] == "10"

def test_gives_up_at_its_deadline_with_timeout_not_the_servers_generation_timeout():
    recorder = Recorder((202, job_wire("queued")), default=(200, job_wire("running")))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
        with pytest.raises(MireloError) as caught:
            handle.wait(timeout_s=0.05, poll_interval_s=0.01)
    assert caught.value.code == "timeout"
    assert caught.value.code != "generation_timeout"
    assert caught.value.retryable is False
    assert handle.id == "job_1"

def test_the_deadline_bounds_a_poll_that_hangs():
    timeouts: list[float] = []

    def hang(request: httpx.Request) -> httpx.Response:
        timeouts.append(request.extensions["timeout"]["read"])
        raise httpx.ReadTimeout("hung", request=request)

    recorder = Recorder((202, job_wire("queued")), default=hang)
    with sync_client(recorder, retries=5) as client:
        handle = client.text_to_sfx.create(PARAMS)
        with pytest.raises(MireloError) as caught:
            handle.wait(timeout_s=0.2, poll_interval_s=0.01)
    assert caught.value.code == "timeout"
    # Bounded by the wait's own deadline rather than the client's ten-minute timeout, and not
    # retried once that deadline is what cut it short.
    assert len(timeouts) == 1
    assert timeouts[0] <= 0.2

def test_a_failing_poll_before_the_deadline_still_raises_its_own_error(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder((202, job_wire("queued")), (404, error_body("not_found")))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
        with pytest.raises(MireloError) as caught:
            handle.wait()
    assert caught.value.code == "not_found"

def test_poll_reads_the_job_once_and_updates_the_handle():
    recorder = Recorder(
        (202, job_wire("queued")),
        (
            200,
            job_wire("running"),
            {"Mirelo-Concurrency-Limit": "4", "Mirelo-Concurrency-Current": "2"},
        ),
    )
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
        job = handle.poll(wait_seconds=5)
    assert job.status == "running"
    assert handle.job.status == "running"
    assert handle.concurrency is not None and handle.concurrency.current == 2
    assert recorder.requests[1].url.params["wait"] == "5"
