"""Headers, errors, retries and response metadata."""

from __future__ import annotations

import httpx
import pytest
from _support import (
    BASE_URL,
    Recorder,
    account_wire,
    error_body,
    job_wire,
    no_sleep,
    sync_client,
)

import mirelo
from mirelo import (
    MireloError,
    TextInput,
    TextToSfxParams,
    is_concurrency_limit,
)

PARAMS = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"))
CLIENT_ID = f"mirelo-sdk-python/{mirelo.__version__}"

# ---------------------------------------------------------------------------
# Version and headers
# ---------------------------------------------------------------------------

def test_every_api_request_names_the_sdk_and_its_version():
    recorder = Recorder((200, account_wire()), (200, {"data": []}))
    with sync_client(recorder) as client:
        client.me()
        client.models()
    assert [r.headers.get_list("x-client") for r in recorder.requests] == [[CLIENT_ID]] * 2

@pytest.mark.parametrize("name", ["x-client", "X-Client", "X-CLIENT"])
def test_a_callers_own_x_client_replaces_the_sdks(name: str):
    recorder = Recorder((200, account_wire()))
    with sync_client(recorder, extra_headers={name: "my-plugin/1.2.3"}) as client:
        client.me()
    assert recorder.requests[0].headers.get_list("x-client") == ["my-plugin/1.2.3"]

def test_authorises_with_the_key_and_carries_extra_headers():
    recorder = Recorder((200, account_wire()))
    with sync_client(recorder, extra_headers={"X-Trace": "abc"}) as client:
        client.me()
    request = recorder.requests[0]
    assert request.headers["Authorization"] == "Bearer sk-test"
    assert request.headers["X-Trace"] == "abc"
    assert "Content-Type" not in request.headers

def test_a_body_is_sent_as_json():
    recorder = Recorder((200, {"credits": 1, "estimated_ms": 1}))
    with sync_client(recorder) as client:
        client.text_to_sfx.preflight(PARAMS)
    assert recorder.requests[0].headers["Content-Type"] == "application/json"

def test_the_hold_goes_on_the_query_string_and_the_key_in_a_header():
    recorder = Recorder((202, job_wire()))
    with sync_client(recorder) as client:
        client.text_to_sfx.create(PARAMS, idempotency_key="key-1", wait_seconds=20)
    request = recorder.requests[0]
    assert request.url.params["wait"] == "20"
    assert request.headers["Idempotency-Key"] == "key-1"

def test_no_idempotency_header_without_a_key():
    recorder = Recorder((202, job_wire()))
    with sync_client(recorder) as client:
        client.text_to_sfx.create(PARAMS)
    assert "Idempotency-Key" not in recorder.requests[0].headers
    assert "wait" not in recorder.requests[0].url.params

def test_host_and_base_url_choose_where_requests_go():
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, json=account_wire())

    mock = httpx.MockTransport(handler)
    mirelo.MireloClient("sk", host="api.example.org", _http_transport=mock).me()
    mirelo.MireloClient(
        "sk", host="ignored", base_url="http://localhost:9/", _http_transport=mock
    ).me()
    mirelo.MireloClient("sk", _http_transport=mock).me()
    assert seen == [
        "https://api.example.org/v3/me",
        "http://localhost:9/v3/me",
        "https://api.mirelo.dev/v3/me",
    ]

# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------

def test_the_error_envelope_becomes_a_typed_failure_with_the_field_to_blame():
    recorder = Recorder(
        (
            400,
            error_body(
                "capability_unsupported",
                "That format is not served.",
                param="output.format",
                request_id="req_1",
            ),
            {"x-trace-id": "t1"},
        )
    )
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.text_to_sfx.preflight(PARAMS)
    error = caught.value
    assert error.code == "capability_unsupported"
    assert error.http_status == 400
    assert error.message == "That format is not served."
    assert str(error) == "That format is not served."
    assert error.param == "output.format"
    assert error.request_id == "req_1"
    assert error.retryable is False
    assert error.path == "/v3/text-to-sfx/generations/preflight"

@pytest.mark.parametrize(("available", "shortfall"), [(10, 30), (10.5, 29.5)])
def test_a_402_carries_its_credit_recovery(available: float, shortfall: float):
    recovery = {
        "credits_required": 40,
        "credits_available": available,
        "credit_shortfall": shortfall,
        "recovery_action": "view_plans",
        "recovery_url": "https://mirelo.ai/billing",
        "provisioning_state": "ready",
        "provisioning_deadline": None,
    }
    recorder = Recorder((402, error_body("insufficient_credits", credit_recovery=recovery)))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.text_to_sfx.create(PARAMS)
    assert caught.value.recovery == mirelo.CreditRecovery(**recovery)

def test_a_malformed_credit_recovery_is_dropped_rather_than_half_read():
    bad = {"credits_required": "forty", "credit_shortfall": 30}
    recorder = Recorder((402, error_body("insufficient_credits", credit_recovery=bad)))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.text_to_sfx.create(PARAMS)
    assert caught.value.recovery is None

def test_keeps_the_in_flight_ceiling_distinct_from_the_request_rate_limiter():
    concurrency = Recorder(
        (
            429,
            error_body("concurrency_limit_reached"),
            {
                "Mirelo-Concurrency-Limit": "4",
                "Mirelo-Concurrency-Current": "4",
                "Retry-After": "7",
            },
        )
    )
    rate = Recorder(
        (
            429,
            error_body("rate_limited"),
            {
                "RateLimit-Limit": "60",
                "RateLimit-Remaining": "0",
                "RateLimit-Reset": "12",
                "RateLimit-Policy": '"v3";q=60;w=60',
            },
        )
    )
    with sync_client(concurrency) as client, pytest.raises(MireloError) as first:
        client.text_to_sfx.create(PARAMS)
    with sync_client(rate) as client, pytest.raises(MireloError) as second:
        client.text_to_sfx.create(PARAMS)

    assert is_concurrency_limit(first.value)
    assert first.value.concurrency == mirelo.Concurrency(limit=4, current=4)
    assert first.value.retry_after_seconds == 7
    assert not is_concurrency_limit(second.value)
    assert second.value.rate_limit == mirelo.RateLimit(
        limit=60, remaining=0, reset_seconds=12, policy='"v3";q=60;w=60'
    )
    assert not is_concurrency_limit(ValueError("x"))

def test_still_reports_the_status_when_a_gateway_answers_with_something_else():
    recorder = Recorder((503, "<html>Service Unavailable</html>", {"Content-Type": "text/html"}))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.me()
    assert caught.value.http_status == 503
    assert caught.value.code == "server_error"

def test_an_unknown_error_code_is_kept_rather_than_rejected():
    recorder = Recorder((400, error_body("brand_new_code")))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.me()
    assert caught.value.code == "brand_new_code"

# ---------------------------------------------------------------------------
# Retries
# ---------------------------------------------------------------------------

def test_never_retries_a_rejected_request_whatever_the_server_says(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder((409, error_body("asset_not_ready", retryable=True)))
    with sync_client(recorder, retries=3) as client, pytest.raises(MireloError):
        client.me()
    assert len(recorder.requests) == 1

def test_retries_a_server_failure_up_to_the_configured_count(monkeypatch):
    slept = no_sleep(monkeypatch)
    recorder = Recorder(default=(500, error_body("server_error")))
    with (
        sync_client(recorder, retries=2, backoff_s=0.5) as client,
        pytest.raises(MireloError) as caught,
    ):
        client.me()
    assert len(recorder.requests) == 3
    assert caught.value.http_status == 500
    assert slept == [0.5, 1.0]

def test_a_retry_that_succeeds_returns_the_answer(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder((502, error_body("server_error")), (200, account_wire()))
    with sync_client(recorder, retries=1) as client:
        assert client.me().id == "acct_1"

def test_waits_the_seconds_the_server_named_rather_than_its_own_backoff(monkeypatch):
    slept = no_sleep(monkeypatch)
    recorder = Recorder(
        (503, error_body("temporarily_unavailable"), {"Retry-After": "3"}),
        (200, account_wire()),
    )
    with sync_client(recorder, retries=1, backoff_s=10) as client:
        client.me()
    assert slept == [3]

def test_retries_a_request_that_never_got_an_answer(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder(httpx.ConnectError("refused"), (200, account_wire()))
    with sync_client(recorder, retries=1) as client:
        assert client.me().id == "acct_1"

def test_a_transport_timeout_is_a_retryable_service_timeout(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder(default=httpx.ReadTimeout("slow"))
    with sync_client(recorder, retries=1) as client, pytest.raises(MireloError) as caught:
        client.me()
    assert caught.value.code == "temporarily_unavailable"
    assert caught.value.http_status == 408
    assert caught.value.retryable is True
    assert len(recorder.requests) == 2

def test_does_not_repeat_an_unkeyed_create_which_would_start_and_charge_a_second_job(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder(default=(500, error_body("server_error")))
    with sync_client(recorder, retries=3) as client, pytest.raises(MireloError):
        client.text_to_sfx.create(PARAMS)
    assert len(recorder.requests) == 1

def test_repeats_a_keyed_create_because_the_key_returns_the_first_job(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder((500, error_body("server_error")), (202, job_wire()))
    with sync_client(recorder, retries=3) as client:
        handle = client.text_to_sfx.create(PARAMS, idempotency_key="k")
    assert handle.id == "job_1"
    assert [r.headers["Idempotency-Key"] for r in recorder.requests] == ["k", "k"]

def test_a_success_that_is_not_json_is_reported_not_crashed_on():
    recorder = Recorder((200, "oops", {"Content-Type": "text/plain"}))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.me()
    assert caught.value.code == "server_error"

# ---------------------------------------------------------------------------
# Response metadata
# ---------------------------------------------------------------------------

def test_reads_every_allowance_a_response_publishes():
    recorder = Recorder(
        (
            202,
            job_wire(),
            {
                "Mirelo-Version": "2026-01-01",
                "RateLimit-Limit": "60",
                "RateLimit-Remaining": "59",
                "RateLimit-Reset": "1",
                "RateLimit-Policy": '"v3";q=60;w=60',
                "Mirelo-Concurrency-Limit": "4",
                "Mirelo-Concurrency-Current": "1",
                "Retry-After": "2",
                "Idempotent-Replayed": "true",
                "x-trace-id": "trace-1",
            },
        )
    )
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS, idempotency_key="k")
    meta = handle.meta
    assert meta.status == 202
    assert meta.version == "2026-01-01"
    assert handle.rate_limit == mirelo.RateLimit(
        limit=60, remaining=59, reset_seconds=1, policy='"v3";q=60;w=60'
    )
    assert handle.concurrency == mirelo.Concurrency(limit=4, current=1)
    assert meta.retry_after_seconds == 2
    assert meta.idempotent_replayed is True
    assert meta.trace_id == "trace-1"

def test_reports_no_rate_limit_when_the_set_is_incomplete():
    recorder = Recorder((202, job_wire(), {"RateLimit-Limit": "60", "RateLimit-Remaining": "1"}))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
    assert handle.rate_limit is None
    assert handle.meta.idempotent_replayed is False

def test_omits_the_in_flight_count_on_a_route_that_publishes_none():
    recorder = Recorder((202, job_wire(), {"Mirelo-Concurrency-Limit": "4"}))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.create(PARAMS)
    assert handle.concurrency == mirelo.Concurrency(limit=4, current=None)

def test_keeps_the_signed_query_string_out_of_the_recorded_path():
    recorder = Recorder((200, job_wire()))
    with sync_client(recorder) as client:
        handle = client.text_to_sfx.get("job_1", wait_seconds=5)
    assert handle.meta.path == "/v3/text-to-sfx/generations/job_1"
    assert str(recorder.requests[0].url) == f"{BASE_URL}/v3/text-to-sfx/generations/job_1?wait=5"
