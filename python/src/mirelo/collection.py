"""
One generation collection, and the three verbs every one of them has.

A single class rather than four, because that is what the API is: preflight and create take
the same body, and the id in the create's answer is what a get reads.
"""

from __future__ import annotations

from typing import Any, Generic, TypeVar

from ._mapping import map_job, map_preflight
from ._transport import AsyncTransport, SyncTransport
from .jobs import AsyncJobHandle, JobHandle, job_path
from .media import Media, MediaRef
from .params import Params, media_in, to_wire
from .types import Preflight

P = TypeVar("P", bound=Params)

class Collection(Generic[P]):
    """``client.text_to_sfx``, ``client.video_to_sfx``, ``client.extend`` and ``client.inpaint``."""

    def __init__(self, transport: SyncTransport, path: str) -> None:
        self._transport = transport
        self._path = path

    def _body(self, params: P) -> Any:
        # Media is resolved before the body is built, so bytes are uploaded here, once, and
        # `to_wire` stays a plain function shared with the async client.
        refs = {m: m._resolve(self._transport) for m in media_in(params)}
        return to_wire(params, refs)

    def preflight(self, params: P) -> Preflight:
        """
        What this request would cost, whether the account can fund it, and, when it asks for
        separated stems, what it would produce plus the ``plan_id`` to send back.

        Takes the same params as :meth:`create`. Media given as bytes is uploaded here and reused
        by the create rather than uploaded twice.
        """
        data, _ = self._transport.request(
            "POST", f"{self._path}/preflight", body=self._body(params)
        )
        return map_preflight(data)

    def create(
        self,
        params: P,
        *,
        idempotency_key: str | None = None,
        wait_seconds: int | None = None,
    ) -> JobHandle:
        """
        Start a job.

        Answers as soon as the work is accepted. ``wait_seconds`` holds the request open while
        it runs, so a short job comes back finished on this same call.

        ``idempotency_key`` makes a retried create safe: the same key returns the original job
        instead of starting, and paying for, a second one. A key reused with a DIFFERENT body is
        a 409, and bodies are compared as sent. The client's ``retries`` apply to a create only
        when it carries a key, because without one a retry after a lost response would start a
        second job.
        """
        data, meta = self._transport.request(
            "POST",
            self._path,
            body=self._body(params),
            wait_seconds=wait_seconds,
            idempotency_key=idempotency_key,
            repeatable=idempotency_key is not None,
        )
        return JobHandle(self._transport, self._path, map_job(data), meta)

    def get(self, job_id: str, *, wait_seconds: int | None = None) -> JobHandle:
        """
        Read a job this collection created. A job created by another collection answers 404
        here, so the id and the collection have to agree.
        """
        data, meta = self._transport.request(
            "GET", job_path(self._path, job_id), wait_seconds=wait_seconds
        )
        return JobHandle(self._transport, self._path, map_job(data), meta)

class AsyncCollection(Generic[P]):
    """The async twin of :class:`Collection`."""

    def __init__(self, transport: AsyncTransport, path: str) -> None:
        self._transport = transport
        self._path = path

    async def _body(self, params: P) -> Any:
        refs: dict[Media, MediaRef] = {}
        for media in media_in(params):
            refs[media] = await media._aresolve(self._transport)
        return to_wire(params, refs)

    async def preflight(self, params: P) -> Preflight:
        """See :meth:`Collection.preflight`."""
        body = await self._body(params)
        data, _ = await self._transport.request("POST", f"{self._path}/preflight", body=body)
        return map_preflight(data)

    async def create(
        self,
        params: P,
        *,
        idempotency_key: str | None = None,
        wait_seconds: int | None = None,
    ) -> AsyncJobHandle:
        """See :meth:`Collection.create`."""
        body = await self._body(params)
        data, meta = await self._transport.request(
            "POST",
            self._path,
            body=body,
            wait_seconds=wait_seconds,
            idempotency_key=idempotency_key,
            repeatable=idempotency_key is not None,
        )
        return AsyncJobHandle(self._transport, self._path, map_job(data), meta)

    async def get(self, job_id: str, *, wait_seconds: int | None = None) -> AsyncJobHandle:
        """See :meth:`Collection.get`."""
        data, meta = await self._transport.request(
            "GET", job_path(self._path, job_id), wait_seconds=wait_seconds
        )
        return AsyncJobHandle(self._transport, self._path, map_job(data), meta)
