"""
The async client. It shares every decision with the sync one, so these cover the driver once
and what only async has: shared uploads, cancellation, and hard time limits.
"""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest
from _support import (
    UPLOAD_URL,
    Recorder,
    account_wire,
    async_client,
    job_wire,
    no_sleep,
    ticket_wire,
)

import mirelo
from mirelo import (
    AsyncJobHandle,
    Media,
    MireloError,
    TextInput,
    TextToSfxParams,
    VideoInput,
    VideoToSfxParams,
)

PARAMS = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain"))
QUOTE = {"credits": 1, "estimated_ms": 1}

def video_params(media: Media) -> VideoToSfxParams:
    return VideoToSfxParams(model="sfx-1.6", duration_ms=4000, input=VideoInput(video=media))

def test_creates_and_waits_for_a_job(monkeypatch):
    no_sleep(monkeypatch)
    recorder = Recorder(
        (202, job_wire("queued")), (200, job_wire("running")), (200, job_wire("succeeded"))
    )
    seen: list[str] = []

    async def go():
        async with async_client(recorder) as client:
            handle = await client.text_to_sfx.create(PARAMS, idempotency_key="k")
            assert isinstance(handle, AsyncJobHandle)
            return await handle.wait(on_poll=lambda job, meta: seen.append(job.status))

    job = asyncio.run(go())
    assert job.status == "succeeded"
    assert seen == ["queued", "running", "succeeded"]
    assert recorder.requests[0].headers["Idempotency-Key"] == "k"
    assert recorder.requests[0].headers["x-client"] == f"mirelo-sdk-python/{mirelo.__version__}"

def test_calls_the_default_host_when_the_caller_names_none():
    recorder = Recorder((200, account_wire()))

    async def go():
        mock = httpx.MockTransport(recorder)
        async with mirelo.AsyncMireloClient("sk", _http_transport=mock) as client:
            await client.me()

    asyncio.run(go())
    assert str(recorder.requests[0].url) == "https://api.mirelo.dev/v3/me"

def test_concurrent_requests_share_one_upload():
    tickets = 0

    async def answer(request: httpx.Request) -> httpx.Response:
        nonlocal tickets
        if request.url.path == "/v3/assets":
            tickets += 1
            await asyncio.sleep(0.01)
            return httpx.Response(201, json=ticket_wire())
        if str(request.url) == UPLOAD_URL:
            await asyncio.sleep(0.01)
            return httpx.Response(204)
        return httpx.Response(200, json=QUOTE)

    media = Media.from_bytes(b"video", "video/mp4")

    async def go():
        async with async_client(answer) as client:
            await asyncio.gather(
                *(client.video_to_sfx.preflight(video_params(media)) for _ in range(3))
            )

    asyncio.run(go())
    assert tickets == 1
    assert media.asset_id == "asset_1"

def test_one_cancelled_caller_does_not_cancel_an_upload_others_are_waiting_on():
    uploads_started = 0

    async def go():
        nonlocal uploads_started
        gate = asyncio.Event()

        async def answer(request: httpx.Request) -> httpx.Response:
            nonlocal uploads_started
            if request.url.path == "/v3/assets":
                return httpx.Response(201, json=ticket_wire())
            if str(request.url) == UPLOAD_URL:
                uploads_started += 1
                await gate.wait()
                return httpx.Response(204)
            return httpx.Response(200, json=QUOTE)

        media = Media.from_bytes(b"video", "video/mp4")
        async with async_client(answer) as client:
            first = asyncio.ensure_future(client.video_to_sfx.preflight(video_params(media)))
            second = asyncio.ensure_future(client.video_to_sfx.preflight(video_params(media)))
            await asyncio.sleep(0.02)
            first.cancel()
            await asyncio.sleep(0)
            gate.set()
            quote = await second
            with pytest.raises(asyncio.CancelledError):
                await first
        return quote, media.asset_id

    quote, asset_id = asyncio.run(go())
    assert quote.credits == 1
    assert asset_id == "asset_1"
    assert uploads_started == 1

async def hang(request: httpx.Request) -> httpx.Response:
    """A server that accepted the connection and then went quiet."""
    await asyncio.sleep(60)
    return httpx.Response(500)

def test_timeout_is_a_hard_limit_on_a_request_that_stalls():
    async def go():
        async with async_client(hang, timeout_s=0.05) as client:
            await client.me()

    started = time.monotonic()
    with pytest.raises(MireloError) as caught:
        asyncio.run(go())
    assert time.monotonic() - started < 5
    assert caught.value.code == "temporarily_unavailable"
    assert caught.value.retryable is True

def test_a_wait_stops_at_its_deadline_even_while_a_poll_stalls():
    async def answer(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(202, json=job_wire("queued"))
        return await hang(request)

    async def go():
        async with async_client(answer) as client:
            handle = await client.text_to_sfx.create(PARAMS)
            await handle.wait(timeout_s=0.1, poll_interval_s=0.01)

    started = time.monotonic()
    with pytest.raises(MireloError) as caught:
        asyncio.run(go())
    assert time.monotonic() - started < 5
    assert caught.value.code == "timeout"
