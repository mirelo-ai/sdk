"""The one failure type the SDK raises."""

from __future__ import annotations

from typing import Any, TypeGuard

from .types import AnyErrorCode, Concurrency, CreditRecovery, RateLimit

class MireloError(Exception):
    """
    A request the API refused or could not serve, or one this client gave up on.

    ``code`` is one of the API's codes or the SDK's own ``timeout``. It stays a plain string for
    a code this SDK does not know yet, because the API reserves codes before returning them.

    Two 429s are deliberately distinct: ``rate_limited`` is the request-rate limiter, and
    ``concurrency_limit_reached`` is the ceiling on your in-flight jobs. Only the second is fixed
    by waiting for your OWN work to finish.
    """

    code: AnyErrorCode | str
    http_status: int
    """0 when the request never got an answer."""
    path: str | None
    """The API path that failed. Kept out of the message so a UI showing it leaks no route."""
    param: str | None
    """The request field to blame, in dotted form (ex: ``input.prompt``), when one field is."""
    retryable: bool
    """
    Whether sending the same request again is worth trying, as the server judged it. Not
    inferable from the status: a 400 for an expired presigned URL is worth retrying and a 402
    never is. The SDK does not act on it, because only the caller knows whether an idempotency
    key makes a second create safe.
    """
    request_id: str | None
    """Quote this when reporting a failure that persists."""
    retry_after_seconds: float | None
    """Seconds the server asked you to wait, when it named one."""
    rate_limit: RateLimit | None
    concurrency: Concurrency | None
    """Present on ``concurrency_limit_reached``, where ``current`` is the count that refused you."""
    recovery: CreditRecovery | None
    """The shortfall and the one step to fix it, on a 402."""

    def __init__(
        self,
        message: str,
        code: AnyErrorCode | str,
        http_status: int,
        *,
        path: str | None = None,
        param: str | None = None,
        retryable: bool = False,
        request_id: str | None = None,
        retry_after_seconds: float | None = None,
        rate_limit: RateLimit | None = None,
        concurrency: Concurrency | None = None,
        recovery: CreditRecovery | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status
        self.path = path
        self.param = param
        self.retryable = retryable
        self.request_id = request_id
        self.retry_after_seconds = retry_after_seconds
        self.rate_limit = rate_limit
        self.concurrency = concurrency
        self.recovery = recovery

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}(code={self.code!r}, http_status={self.http_status}, "
            f"message={self.message!r})"
        )

def is_concurrency_limit(error: Any) -> TypeGuard[MireloError]:
    """True when this failure is the in-flight job ceiling rather than the request-rate limiter."""
    return isinstance(error, MireloError) and error.code == "concurrency_limit_reached"
