"""
A running job, and how to follow it.

The handle carries the last body it saw and the allowances that came with it, because those are
what a caller acts on next: ``concurrency.current`` against the ceiling before starting another
job, ``retry_after_seconds`` before polling again.

``wait()`` deliberately does NOT raise when a job fails. A job can finish
``partially_succeeded`` with two usable variants and one failure, so success and failure are not
a binary an exception can carry. A final job is returned whatever its status, its ``errors``
name what went wrong and whether a retry is worth making, and the caller decides what to show.
Transport failures still raise.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from urllib.parse import quote

from . import _transport
from ._mapping import map_job
from ._transport import AsyncTransport, DeadlineExceeded, SyncTransport
from .errors import MireloError
from .types import Concurrency, Job, RateLimit, ResponseMeta, is_job_final

OnPoll = Callable[[Job, ResponseMeta], None]

DEFAULT_POLL_INTERVAL_S = 1.0
DEFAULT_MAX_POLL_INTERVAL_S = 5.0
MIN_WAIT_TIMEOUT_S = 5 * 60

def job_path(collection_path: str, job_id: str) -> str:
    return f"{collection_path}/{quote(job_id, safe='')}"

# ---------------------------------------------------------------------------
# Decisions, shared by both handles
# ---------------------------------------------------------------------------

def wait_deadline(timeout_s: float | None, estimated_ms: int | None) -> float:
    """When a wait gives up: the caller's limit, or three times the estimate with a floor."""
    if timeout_s is None:
        timeout_s = max((estimated_ms or 0) * 3 / 1000, MIN_WAIT_TIMEOUT_S)
    return time.monotonic() + timeout_s

def next_gap_s(
    retry_after_s: float | None,
    poll_interval_s: float,
    max_poll_interval_s: float,
    deadline: float,
) -> float:
    """
    How long to sleep before the next poll. Slept before the read, not after: the previous
    response already carried a ``Retry-After``, and asking inside that window is pointless.
    Zero or absent both mean "no advice", so the caller's own interval applies.
    """
    suggested = retry_after_s or poll_interval_s
    return max(0.0, min(suggested, max_poll_interval_s, deadline - time.monotonic()))

def ran_out(error: MireloError, deadline: float) -> bool:
    """Whether a failed poll is the wait's own deadline rather than the service's answer."""
    return isinstance(error, DeadlineExceeded) or time.monotonic() >= deadline

class _HandleBase:
    def __init__(self, collection_path: str, job: Job, meta: ResponseMeta) -> None:
        self.id: str = job.id
        self._path = job_path(collection_path, job.id)
        self._job = job
        self._meta = meta

    @property
    def job(self) -> Job:
        """The most recent body, from the create or from the last poll."""
        return self._job

    @property
    def meta(self) -> ResponseMeta:
        """What the most recent response said about itself, beyond its body."""
        return self._meta

    @property
    def rate_limit(self) -> RateLimit | None:
        return self._meta.rate_limit

    @property
    def concurrency(self) -> Concurrency | None:
        """Your in-flight jobs as of the last response, and the ceiling they count against."""
        return self._meta.concurrency

    @property
    def is_final(self) -> bool:
        """True once the job is done, however it turned out."""
        return is_job_final(self._job.status)

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r}, status={self._job.status!r})"

    def _report(self, on_poll: OnPoll | None) -> None:
        if on_poll is not None:
            on_poll(self._job, self._meta)

    def _gap_s(self, poll_interval_s: float, max_poll_interval_s: float, deadline: float) -> float:
        if time.monotonic() >= deadline:
            raise self._timed_out()
        return next_gap_s(
            self._meta.retry_after_seconds, poll_interval_s, max_poll_interval_s, deadline
        )

    def _timed_out(self) -> MireloError:
        # Not `generation_timeout`, the server's code for a generation that died, whose
        # documented recovery is to send the create again. Nothing died here, and repeating the
        # create would start and bill a second job. `retryable` is False for the same reason:
        # poll the handle again instead.
        return MireloError(
            f"Stopped waiting for job {self.id} before it finished. It may still be running; "
            "poll it again rather than creating another.",
            "timeout",
            408,
            path=self._path,
        )

class JobHandle(_HandleBase):
    """A job started or read through a collection."""

    def __init__(
        self, transport: SyncTransport, collection_path: str, job: Job, meta: ResponseMeta
    ) -> None:
        super().__init__(collection_path, job, meta)
        self._transport = transport

    def poll(self, *, wait_seconds: int | None = None) -> Job:
        """
        Read the job once.

        ``wait_seconds`` holds the request open server-side while the job runs. The API
        publishes the range it accepts and rejects anything outside it rather than clamping.
        """
        return self._poll(wait_seconds, None)

    def _poll(self, wait_seconds: int | None, deadline: float | None) -> Job:
        data, self._meta = self._transport.request(
            "GET", self._path, wait_seconds=wait_seconds, deadline=deadline
        )
        self._job = map_job(data)
        return self._job

    def wait(
        self,
        *,
        poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
        max_poll_interval_s: float = DEFAULT_MAX_POLL_INTERVAL_S,
        timeout_s: float | None = None,
        wait_seconds: int | None = None,
        on_poll: OnPoll | None = None,
    ) -> Job:
        """
        Poll until the job reaches a final state, and return it whatever that state is.

        Read ``job.status``, then each output's and each variant's, before reading files.

        Raises :class:`MireloError` with code ``timeout`` when ``timeout_s`` passes (default:
        three times the job's ``estimated_ms``, and at least five minutes). That does not mean
        the job stopped: it is probably still running and this handle still has its id.

        ``poll_interval_s`` is the gap when the server sent no ``Retry-After``.
        ``max_poll_interval_s`` caps the server's own figure, which is sized for load rather
        than for a progress display; raise it to follow the server exactly. ``on_poll`` is
        called with every response, the first included.
        """
        deadline = wait_deadline(timeout_s, self._job.estimated_ms)
        self._report(on_poll)
        while not self.is_final:
            _transport.sleep_s(self._gap_s(poll_interval_s, max_poll_interval_s, deadline))
            try:
                self._poll(wait_seconds, deadline)
            except MireloError as error:
                if ran_out(error, deadline):
                    raise self._timed_out() from None
                raise
            self._report(on_poll)
        return self._job

class AsyncJobHandle(_HandleBase):
    """The async twin of :class:`JobHandle`."""

    def __init__(
        self, transport: AsyncTransport, collection_path: str, job: Job, meta: ResponseMeta
    ) -> None:
        super().__init__(collection_path, job, meta)
        self._transport = transport

    async def poll(self, *, wait_seconds: int | None = None) -> Job:
        """Read the job once. See :meth:`JobHandle.poll`."""
        return await self._poll(wait_seconds, None)

    async def _poll(self, wait_seconds: int | None, deadline: float | None) -> Job:
        data, self._meta = await self._transport.request(
            "GET", self._path, wait_seconds=wait_seconds, deadline=deadline
        )
        self._job = map_job(data)
        return self._job

    async def wait(
        self,
        *,
        poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
        max_poll_interval_s: float = DEFAULT_MAX_POLL_INTERVAL_S,
        timeout_s: float | None = None,
        wait_seconds: int | None = None,
        on_poll: OnPoll | None = None,
    ) -> Job:
        """
        Poll until the job reaches a final state. See :meth:`JobHandle.wait`.

        The whole wait runs under ``asyncio.timeout``, so ``timeout_s`` is a hard limit even on
        a poll that has stalled. Cancelling the task stops the wait and raises
        ``asyncio.CancelledError`` as usual; the job itself keeps running.
        """
        deadline = wait_deadline(timeout_s, self._job.estimated_ms)
        self._report(on_poll)
        try:
            async with asyncio.timeout(deadline - time.monotonic()):
                while not self.is_final:
                    gap = self._gap_s(poll_interval_s, max_poll_interval_s, deadline)
                    await _transport.async_sleep_s(gap)
                    try:
                        await self._poll(wait_seconds, deadline)
                    except MireloError as error:
                        if ran_out(error, deadline):
                            raise self._timed_out() from None
                        raise
                    self._report(on_poll)
        except TimeoutError:
            raise self._timed_out() from None
        return self._job
