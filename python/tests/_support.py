"""Shared fixtures: a recording mock transport and wire bodies shaped like the API's."""

from __future__ import annotations

import json
from typing import Any

import httpx

from mirelo import AsyncMireloClient, MireloClient

BASE_URL = "https://api.test"
UPLOAD_URL = "https://uploads.test/bucket"

Reply = Any  # an httpx.Response, an exception to raise, or a callable taking the request

class Recorder:
    """
    Answers each request with the next queued reply and remembers every request.

    A reply is a ``(status, body, headers)`` tuple, an exception to raise, or a callable that
    takes the request and returns either. Once the queue is empty, ``default`` answers.
    """

    def __init__(self, *replies: Reply, default: Reply | None = None) -> None:
        self.queue: list[Reply] = list(replies)
        self.default = default
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        reply = self.queue.pop(0) if self.queue else self.default
        if reply is None:
            raise AssertionError(f"unexpected request {request.method} {request.url}")
        if callable(reply):
            reply = reply(request)
        if isinstance(reply, BaseException):
            raise reply
        if isinstance(reply, httpx.Response):
            return reply
        status, body, *rest = reply
        headers = rest[0] if rest else {}
        if isinstance(body, (bytes, str)):
            return httpx.Response(status, content=body, headers=headers)
        return httpx.Response(status, json=body, headers=headers)

    def bodies(self) -> list[Any]:
        """Each request's JSON body, or None for one without (a GET, or a storage upload)."""
        return [
            json.loads(r.content) if r.headers.get("Content-Type") == "application/json" else None
            for r in self.requests
        ]

    def api_requests(self) -> list[httpx.Request]:
        return [r for r in self.requests if str(r.url).startswith(BASE_URL)]

def sync_client(recorder: Recorder, **options: Any) -> MireloClient:
    return MireloClient(
        "sk-test", base_url=BASE_URL, _http_transport=httpx.MockTransport(recorder), **options
    )

def async_client(handler: Any, **options: Any) -> AsyncMireloClient:
    """``handler`` is a Recorder, or an async function for tests that need to await inside."""
    return AsyncMireloClient(
        "sk-test", base_url=BASE_URL, _http_transport=httpx.MockTransport(handler), **options
    )

def audio_file_wire(**overrides: Any) -> dict[str, Any]:
    return {
        "url": "https://cdn.test/a.wav",
        "url_expires_at": "2026-01-01T01:00:00Z",
        "bytes": 1234,
        "format": "wav",
        "sample_rate": 48000,
        "channels": 2,
        "duration_ms": 4000,
        **overrides,
    }

def output_wire(**overrides: Any) -> dict[str, Any]:
    return {
        "index": 0,
        "type": "mix",
        "label": None,
        "start_ms": None,
        "end_ms": None,
        "category": None,
        "sound_start_ms": None,
        "sound_end_ms": None,
        "credits": 10,
        "variants_requested": 1,
        "status": "succeeded",
        "gain_db": None,
        "generation_id": "gen_1",
        "variants": [{"index": 0, "status": "succeeded", "files": {"audio": audio_file_wire()}}],
        **overrides,
    }

def job_wire(status: str = "queued", **overrides: Any) -> dict[str, Any]:
    final = status in {"succeeded", "partially_succeeded", "failed", "canceled", "expired"}
    body: dict[str, Any] = {
        "id": "job_1",
        "object": "text_to_sfx.generation",
        "status": status,
        "model": "sfx-1.6",
        "created_at": "2026-01-01T00:00:00Z",
        "completed_at": "2026-01-01T00:00:05Z" if final else None,
        "expires_at": "2026-01-02T00:00:00Z",
        "credits": 10 if final else None,
        "errors": [],
        "urls": {"self": f"{BASE_URL}/v3/text-to-sfx/generations/job_1"},
        "result": {"output": output_wire()} if status == "succeeded" else None,
    }
    if not final:
        body["progress"] = 0.25
        body["estimated_ms"] = 4000
    body.update(overrides)
    return body

def ticket_wire(**overrides: Any) -> dict[str, Any]:
    return {
        "id": "asset_1",
        "upload_url": UPLOAD_URL,
        "upload_expires_at": "2026-01-01T00:15:00Z",
        "max_bytes": 1_000_000,
        "fields": {"key": "uploads/asset_1", "Content-Type": "video/mp4", "policy": "p"},
        **overrides,
    }

def model_wire(**overrides: Any) -> dict[str, Any]:
    return {
        "id": "sfx-1.6",
        "release_date": "2026-01-01",
        "status": "general_availability",
        "audio": {"sample_rate": 48000, "channels": 2},
        "max_prompt_chars": 500,
        "max_negative_prompt_chars": 0,
        "stems": ["mix"],
        "controls": ["loop", "preserve_speech"],
        "formats": ["wav", "mp3_192"],
        "operations": {
            "text-to-sfx": {
                "duration_ms": {
                    "min": 1000,
                    "max": 10000,
                    "min_with_loop": 2000,
                    "max_with_loop": 100000,
                },
                "num_variants": {"min": 1, "max": 4},
                "controls": ["loop"],
            },
            "video-to-sfx": {
                "duration_ms": {"min": 1000, "max": 60000, "max_with_preserve_speech": 30000},
                "num_variants": {"min": 1, "max": 4},
                "controls": ["preserve_speech"],
                "media": ["audio", "video"],
            },
            "extend": {
                "append_duration_ms": {"min": 1000, "min_with_loop": 2000, "max": 30000},
                "num_variants": {"min": 1, "max": 4},
                "controls": ["loop"],
            },
            "inpaint": {
                "region_start_ms": {"min": 500},
                "region_width_ms": {"min": 1000, "max": 10000},
                "num_variants": {"min": 1, "max": 4},
            },
        },
        "credits_per_second": 2.5,
        **overrides,
    }

def account_wire(**overrides: Any) -> dict[str, Any]:
    return {
        "account_type": "user",
        "id": "acct_1",
        "email": "someone@example.com",
        "credits_available": 100,
        "spend_capacity": 90,
        "recovery_action": None,
        "recovery_url": None,
        "billing_mode": "metered",
        "provisioning_state": "ready",
        "provisioning_deadline": None,
        **overrides,
    }

def error_body(code: str, message: str = "nope", **fields: Any) -> dict[str, Any]:
    return {"error": {"code": code, "message": message, "retryable": False, **fields}}

def no_sleep(monkeypatch: Any) -> list[float]:
    """Record sleeps instead of serving them, in both the sync and async paths."""
    slept: list[float] = []

    def fake_sleep(seconds: float) -> None:
        slept.append(seconds)

    async def fake_async_sleep(seconds: float) -> None:
        slept.append(seconds)

    monkeypatch.setattr("mirelo._transport.sleep_s", fake_sleep)
    monkeypatch.setattr("mirelo._transport.async_sleep_s", fake_async_sleep)
    return slept
