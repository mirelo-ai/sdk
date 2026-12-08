"""
Requests to the API, and uploads to storage.

Retry policy: a 4xx is never retried, whatever ``retryable`` says, because only the caller
knows whether an idempotency key makes a second create safe. A 5xx or a request that got no
answer is retried ``retries`` times (0 by default). Between attempts the SDK waits the server's
``Retry-After`` when it named one, and an exponential backoff otherwise.

Every response, success or failure, carries allowances (``RateLimit-*``,
``Mirelo-Concurrency-*``) that a caller has to see to back off correctly, so they are read into
a :class:`~mirelo.types.ResponseMeta` beside the body.

Every decision lives in a plain function here; :class:`SyncTransport` and
:class:`AsyncTransport` only drive them, so the two cannot drift apart.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx

from ._mapping import map_asset_ticket, map_credit_recovery
from ._version import __version__
from .errors import MireloError
from .types import AssetTicket, Concurrency, RateLimit, ResponseMeta

CLIENT_HEADER = "x-client"
CLIENT_ID = f"mirelo-sdk-python/{__version__}"
ASSETS_PATH = "/v3/assets"

def sleep_s(seconds: float) -> None:
    """Every wait the SDK makes goes through here, so a test can observe it without serving it."""
    time.sleep(seconds)

async def async_sleep_s(seconds: float) -> None:
    await asyncio.sleep(seconds)

@dataclass(frozen=True, eq=False)
class Config:
    base_url: str
    timeout_s: float
    retries: int
    backoff_s: float
    headers: dict[str, str]
    """Authorization, the caller's extra headers and ``x-client``, merged once."""

def base_headers(api_key: str, extra_headers: dict[str, str] | None) -> dict[str, str]:
    """
    The headers every API request carries.

    The caller's extra headers replace ours case-insensitively, as HTTP compares names. An
    ``x-client`` of their own replaces the SDK's rather than joining it, so a plugin built on
    this SDK can name itself without the request also claiming to be the bare SDK.
    """
    headers: dict[str, str] = {"Authorization": f"Bearer {api_key}"}
    for name, value in (extra_headers or {}).items():
        for existing in [h for h in headers if h.lower() == name.lower()]:
            del headers[existing]
        headers[name] = value
    if not any(h.lower() == CLIENT_HEADER for h in headers):
        headers[CLIENT_HEADER] = CLIENT_ID
    return headers

def path_of(url: str) -> str:
    """The path alone. A signed query string must never reach an error message or a log."""
    return urlsplit(url).path or url

# ---------------------------------------------------------------------------
# Reading responses
# ---------------------------------------------------------------------------

def _number_header(headers: httpx.Headers, name: str) -> float | None:
    raw = headers.get(name)
    if raw is None:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    if not math.isfinite(value):
        return None
    return int(value) if value.is_integer() else value

def _read_rate_limit(headers: httpx.Headers) -> RateLimit | None:
    """
    All four or none. The limiter publishes them together, and a partial set means something
    upstream stripped headers; sizing a backoff off three of them would use a number that is
    not there.
    """
    limit = _number_header(headers, "RateLimit-Limit")
    remaining = _number_header(headers, "RateLimit-Remaining")
    reset = _number_header(headers, "RateLimit-Reset")
    policy = headers.get("RateLimit-Policy")
    if limit is None or remaining is None or reset is None or not policy:
        return None
    return RateLimit(limit=int(limit), remaining=int(remaining), reset_seconds=reset, policy=policy)

def _read_concurrency(headers: httpx.Headers) -> Concurrency | None:
    limit = _number_header(headers, "Mirelo-Concurrency-Limit")
    if limit is None:
        return None
    current = _number_header(headers, "Mirelo-Concurrency-Current")
    return Concurrency(limit=int(limit), current=None if current is None else int(current))

def _read_test_account(headers: httpx.Headers) -> bool | None:
    """True or False as sent, and None when the header is absent. The tri-state is the point."""
    raw = headers.get("Mirelo-Test-Account")
    if raw is None:
        return None
    return bool(raw.strip().lower() == "true")

def read_meta(response: httpx.Response, url: str) -> ResponseMeta:
    headers = response.headers
    return ResponseMeta(
        status=response.status_code,
        path=path_of(url),
        version=headers.get("Mirelo-Version"),
        rate_limit=_read_rate_limit(headers),
        concurrency=_read_concurrency(headers),
        retry_after_seconds=_number_header(headers, "Retry-After"),
        # Sent only when true, so presence alone is the signal.
        idempotent_replayed="Idempotent-Replayed" in headers,
        test_account=_read_test_account(headers),
        trace_id=headers.get("x-trace-id"),
    )

def parse_error(response: httpx.Response, url: str) -> MireloError:
    meta = read_meta(response, url)
    wire: dict[str, Any] = {}
    try:
        body = response.json()
        if isinstance(body, dict) and isinstance(body.get("error"), dict):
            wire = body["error"]
    except ValueError:
        # A gateway in front of the API can answer with HTML. The status and the allowances
        # still arrived, and they are what a caller acts on.
        pass
    return MireloError(
        wire.get("message") or response.reason_phrase or "Request failed",
        wire.get("code") or "server_error",
        response.status_code,
        path=meta.path,
        param=wire.get("param"),
        retryable=bool(wire.get("retryable", False)),
        request_id=wire.get("request_id"),
        retry_after_seconds=meta.retry_after_seconds,
        rate_limit=meta.rate_limit,
        concurrency=meta.concurrency,
        recovery=map_credit_recovery(wire.get("credit_recovery")),
    )

# ---------------------------------------------------------------------------
# Decisions, shared by both drivers
# ---------------------------------------------------------------------------

class DeadlineExceeded(MireloError):
    """
    A caller-supplied deadline ran out before the API answered.

    Kept apart from the transport timeout so the caller that set the deadline can report its own
    outcome: a job wait that ran out of time says so, rather than blaming the service.
    """

    def __init__(self, url: str) -> None:
        super().__init__(
            "Request timed out", "temporarily_unavailable", 408, path=path_of(url), retryable=True
        )

@dataclass(frozen=True)
class Prepared:
    url: str
    headers: dict[str, str]
    content: bytes | None
    attempts: int
    first_error: MireloError
    """What to raise if no attempt is made, and the value the first attempt replaces."""

def prepare(
    config: Config,
    path: str,
    body: Any,
    wait_seconds: int | None,
    idempotency_key: str | None,
    repeatable: bool,
) -> Prepared:
    url = f"{config.base_url}{path}"
    if wait_seconds is not None:
        url = f"{url}?wait={wait_seconds}"
    headers = dict(config.headers)
    content = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        content = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if idempotency_key is not None:
        headers["Idempotency-Key"] = idempotency_key
    return Prepared(
        url=url,
        headers=headers,
        content=content,
        # A request that cannot be repeated gets one attempt whatever `retries` says: a lost
        # response and a request that never arrived look the same, and only one is safe to resend.
        attempts=config.retries if repeatable else 0,
        first_error=MireloError(
            "Request failed", "server_error", 500, path=path_of(url), retryable=True
        ),
    )

def retry_delay_s(
    config: Config, last_error: MireloError, attempt: int, deadline: float | None
) -> float:
    """
    How long to wait before attempt number ``attempt`` (1 for the first retry).

    The server's own figure when it gave one. It knows what the limiter or the queue is doing,
    and an exponential guess on top of it is just a longer wrong answer.
    """
    if last_error.retry_after_seconds is not None:
        delay = float(last_error.retry_after_seconds)
    else:
        delay = config.backoff_s * 2.0 ** (attempt - 1)
    if deadline is not None:
        delay = min(delay, max(0.0, deadline - time.monotonic()))
    return delay

def attempt_timeout(config: Config, deadline: float | None, url: str) -> tuple[float, bool]:
    """
    This attempt's timeout, and whether the caller's deadline is what set it. Raises
    :class:`DeadlineExceeded` when the deadline has already passed.
    """
    if deadline is None:
        return config.timeout_s, False
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DeadlineExceeded(url)
    if remaining < config.timeout_s:
        return remaining, True
    return config.timeout_s, False

def transport_failure(exc: Exception, url: str, capped: bool) -> MireloError:
    """
    A request that never got an answer: worth retrying, since nothing refused it. Raises
    :class:`DeadlineExceeded` instead when the caller's deadline is what cut it short.
    """
    timed_out = isinstance(exc, (httpx.TimeoutException, TimeoutError))
    if timed_out and capped:
        raise DeadlineExceeded(url) from exc
    if timed_out:
        return MireloError(
            "Request timed out", "temporarily_unavailable", 408, path=path_of(url), retryable=True
        )
    return MireloError(
        str(exc) or type(exc).__name__,
        "temporarily_unavailable",
        0,
        path=path_of(url),
        retryable=True,
    )

def outcome(response: httpx.Response, url: str) -> tuple[Any, ResponseMeta] | MireloError:
    """The payload, or the failure a retry should carry forward. A 4xx raises at once."""
    if response.is_success:
        try:
            data = response.json()
        except ValueError:
            raise MireloError(
                "The API answered with a body that is not JSON",
                "server_error",
                response.status_code,
                path=path_of(url),
            ) from None
        return data, read_meta(response, url)
    error = parse_error(response, url)
    if 400 <= response.status_code < 500:
        raise error
    return error

def upload_form(
    ticket: AssetTicket, data: bytes, content_type: str, filename: str
) -> dict[str, Any]:
    """
    The presigned POST, as httpx arguments.

    httpx sends every ``data`` field before the ``files`` part, in the order given, which is the
    order storage needs: it ignores fields after the file, and the policy fails when a field it
    signed never arrived. httpx also percent-encodes quotes and control characters in the
    filename, so no name can end the part's header early. The part's own Content-Type is the
    one that was signed into the ticket, so the two cannot disagree.
    """
    if len(data) > ticket.max_bytes:
        # Refused here rather than by storage, which answers a bare 400 with an XML body.
        raise MireloError(
            f"Upload is {len(data)} bytes and this ticket allows {ticket.max_bytes}. "
            "Send a smaller or compressed file.",
            "payload_too_large",
            413,
            path=path_of(ticket.upload_url),
        )
    return {"data": ticket.fields, "files": {"file": (filename, data, content_type)}}

def check_upload(response: httpx.Response, url: str) -> None:
    if response.is_success:
        return
    # Storage answers XML, not the API's envelope, so the status is all there is to read. A 403
    # is the signed policy refusing the upload.
    raise MireloError(
        f"Upload failed: {response.status_code} {response.reason_phrase}",
        "invalid_asset" if response.status_code == 403 else "server_error",
        response.status_code,
        path=path_of(url),
        retryable=response.status_code >= 500,
    )

# ---------------------------------------------------------------------------
# Drivers
# ---------------------------------------------------------------------------

class SyncTransport:
    """
    The client's own ``httpx.Client`` carries no default headers, so an upload to storage
    sends only what :func:`upload_form` builds: no Authorization, no ``x-client``.
    """

    def __init__(self, config: Config, client: httpx.Client) -> None:
        self.config = config
        self.client = client

    def request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        wait_seconds: int | None = None,
        idempotency_key: str | None = None,
        repeatable: bool = True,
        deadline: float | None = None,
    ) -> tuple[Any, ResponseMeta]:
        """
        Send one API request, retrying as configured.

        ``repeatable`` must be False for a create without an idempotency key: the server treats
        a repeat as new work, so a first attempt that started a job and lost its response would
        be generated, and charged, twice. ``deadline`` (a ``time.monotonic()`` value) bounds
        every attempt and every backoff, for a caller with a limit of its own.
        """
        prepared = prepare(self.config, path, body, wait_seconds, idempotency_key, repeatable)
        last_error = prepared.first_error
        for attempt in range(prepared.attempts + 1):
            if attempt > 0:
                sleep_s(retry_delay_s(self.config, last_error, attempt, deadline))
            timeout, capped = attempt_timeout(self.config, deadline, prepared.url)
            try:
                response = self.client.request(
                    method,
                    prepared.url,
                    headers=prepared.headers,
                    content=prepared.content,
                    timeout=timeout,
                )
            except httpx.TransportError as exc:
                last_error = transport_failure(exc, prepared.url, capped)
                continue
            result = outcome(response, prepared.url)
            if not isinstance(result, MireloError):
                return result
            last_error = result
        raise last_error

    def create_asset(self, content_type: str) -> AssetTicket:
        data, _ = self.request("POST", ASSETS_PATH, body={"content_type": content_type})
        return map_asset_ticket(data)

    def upload(self, ticket: AssetTicket, data: bytes, content_type: str, filename: str) -> None:
        form = upload_form(ticket, data, content_type, filename)
        try:
            response = self.client.post(ticket.upload_url, timeout=self.config.timeout_s, **form)
        except httpx.TransportError as exc:
            raise transport_failure(exc, ticket.upload_url, False) from exc
        check_upload(response, ticket.upload_url)

class AsyncTransport:
    """
    The async twin of :class:`SyncTransport`. Each attempt also runs under
    ``asyncio.timeout``, so its timeout is a hard limit on the whole exchange rather than on
    each phase of it.
    """

    def __init__(self, config: Config, client: httpx.AsyncClient) -> None:
        self.config = config
        self.client = client

    async def request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        wait_seconds: int | None = None,
        idempotency_key: str | None = None,
        repeatable: bool = True,
        deadline: float | None = None,
    ) -> tuple[Any, ResponseMeta]:
        """See :meth:`SyncTransport.request`."""
        prepared = prepare(self.config, path, body, wait_seconds, idempotency_key, repeatable)
        last_error = prepared.first_error
        for attempt in range(prepared.attempts + 1):
            if attempt > 0:
                await async_sleep_s(retry_delay_s(self.config, last_error, attempt, deadline))
            timeout, capped = attempt_timeout(self.config, deadline, prepared.url)
            try:
                async with asyncio.timeout(timeout):
                    response = await self.client.request(
                        method,
                        prepared.url,
                        headers=prepared.headers,
                        content=prepared.content,
                        timeout=timeout,
                    )
            except (httpx.TransportError, TimeoutError) as exc:
                last_error = transport_failure(exc, prepared.url, capped)
                continue
            result = outcome(response, prepared.url)
            if not isinstance(result, MireloError):
                return result
            last_error = result
        raise last_error

    async def create_asset(self, content_type: str) -> AssetTicket:
        data, _ = await self.request("POST", ASSETS_PATH, body={"content_type": content_type})
        return map_asset_ticket(data)

    async def upload(
        self, ticket: AssetTicket, data: bytes, content_type: str, filename: str
    ) -> None:
        form = upload_form(ticket, data, content_type, filename)
        timeout = self.config.timeout_s
        try:
            async with asyncio.timeout(timeout):
                response = await self.client.post(ticket.upload_url, timeout=timeout, **form)
        except (httpx.TransportError, TimeoutError) as exc:
            raise transport_failure(exc, ticket.upload_url, False) from exc
        check_upload(response, ticket.upload_url)
