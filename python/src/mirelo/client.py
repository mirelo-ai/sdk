"""
The client, and every feature the API serves, one collection each.

Every feature reads the same way on purpose: a caller should not have to know which API version
answers one, so no version appears in a name here.
"""

from __future__ import annotations

from types import TracebackType
from urllib.parse import quote

import httpx

from ._mapping import map_account, map_model, map_model_list
from ._transport import AsyncTransport, Config, SyncTransport, base_headers
from .collection import AsyncCollection, Collection
from .params import ExtendParams, InpaintParams, TextToSfxParams, VideoToSfxParams
from .types import Account, AssetTicket, Model

# An installed version keeps calling this host until its user upgrades, so the host has to go on
# serving the API for as long as any version that names it is in use.
DEFAULT_HOST = "api.mirelo.dev"
DEFAULT_TIMEOUT_S = 600.0

TEXT_TO_SFX_PATH = "/v3/text-to-sfx/generations"
VIDEO_TO_SFX_PATH = "/v3/video-to-sfx/generations"
EXTEND_PATH = "/v3/extend/edits"
INPAINT_PATH = "/v3/inpaint/edits"

def _config(
    api_key: str,
    host: str,
    base_url: str | None,
    timeout_s: float,
    retries: int,
    backoff_s: float,
    extra_headers: dict[str, str] | None,
) -> Config:
    return Config(
        base_url=(base_url or f"https://{host}").rstrip("/"),
        timeout_s=timeout_s,
        retries=retries,
        backoff_s=backoff_s,
        headers=base_headers(api_key, extra_headers),
    )

def _model_path(model_id: str) -> str:
    return f"/v3/models/{quote(model_id, safe='')}"

class MireloClient:
    """
    A client for the Mirelo API.

    ``host`` sets the hostname and ``base_url`` the whole base URL, which wins when both are
    given. ``timeout_s`` applies to each phase of a request (connecting, sending, and each read),
    not to the request as a whole. ``retries`` (off by default) repeats a request that failed
    with a 5xx or never got an answer, never a 4xx, waiting the server's ``Retry-After`` when it
    named one and ``backoff_s * 2 ** (attempt - 1)`` otherwise, so the first retry waits
    ``backoff_s``. ``extra_headers`` go on every API request; an ``x-client`` among them
    replaces the SDK's own. Proxies come from the usual ``HTTPS_PROXY`` environment variables.

    Use it as a context manager, or call :meth:`close` when done.
    """

    text_to_sfx: Collection[TextToSfxParams]
    """SFX from a prompt."""
    video_to_sfx: Collection[VideoToSfxParams]
    """SFX from a clip, preserved speech and separated stems included."""
    extend: Collection[ExtendParams]
    """More audio after your own, optionally following a clip."""
    inpaint: Collection[InpaintParams]
    """A section of your audio replaced, the rest returned untouched."""

    def __init__(
        self,
        api_key: str,
        *,
        host: str = DEFAULT_HOST,
        base_url: str | None = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        retries: int = 0,
        backoff_s: float = 1.0,
        extra_headers: dict[str, str] | None = None,
        _http_transport: httpx.BaseTransport | None = None,
    ) -> None:
        config = _config(api_key, host, base_url, timeout_s, retries, backoff_s, extra_headers)
        # Always a client of our own with no default headers, so nothing meant for the API can
        # reach storage on an upload. `_http_transport` is for tests.
        self._http = httpx.Client(transport=_http_transport)
        self._transport = SyncTransport(config, self._http)

        self.text_to_sfx = Collection(self._transport, TEXT_TO_SFX_PATH)
        self.video_to_sfx = Collection(self._transport, VIDEO_TO_SFX_PATH)
        self.extend = Collection(self._transport, EXTEND_PATH)
        self.inpaint = Collection(self._transport, INPAINT_PATH)

    def me(self) -> Account:
        """
        Which account this key belongs to, and whether the next request will be funded.

        ``is_test_account`` comes from a response header and is None when the server did not
        answer, which is what an organization key gets. Do not read None as False.
        """
        data, meta = self._transport.request("GET", "/v3/me")
        return map_account(data, meta.test_account)

    def models(self) -> list[Model]:
        """
        Every model this deployment serves, with the limits for each operation.

        The runtime registry: read limits from here rather than hardcoding them, since a
        hardcoded constant rejects requests the API would accept.
        """
        data, _ = self._transport.request("GET", "/v3/models")
        return map_model_list(data)

    def model(self, model_id: str) -> Model:
        """One model. Answers ``not_found`` with ``param="model_id"`` for an unknown id."""
        data, _ = self._transport.request("GET", _model_path(model_id))
        return map_model(data)

    def create_asset(self, content_type: str) -> AssetTicket:
        """
        Mint an upload ticket, to drive an upload yourself (to report progress, or to stream).

        Otherwise pass ``Media.from_bytes(...)`` to a request and the upload happens once, on
        first use.
        """
        return self._transport.create_asset(content_type)

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> MireloClient:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

class AsyncMireloClient:
    """
    The async twin of :class:`MireloClient`, with the same options and methods.

    One difference: each request runs under ``asyncio.timeout(timeout_s)``, so ``timeout_s`` is
    a hard limit on the whole request rather than on each phase of it. Use it as an async
    context manager, or await :meth:`aclose` when done.
    """

    text_to_sfx: AsyncCollection[TextToSfxParams]
    video_to_sfx: AsyncCollection[VideoToSfxParams]
    extend: AsyncCollection[ExtendParams]
    inpaint: AsyncCollection[InpaintParams]

    def __init__(
        self,
        api_key: str,
        *,
        host: str = DEFAULT_HOST,
        base_url: str | None = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        retries: int = 0,
        backoff_s: float = 1.0,
        extra_headers: dict[str, str] | None = None,
        _http_transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        config = _config(api_key, host, base_url, timeout_s, retries, backoff_s, extra_headers)
        self._http = httpx.AsyncClient(transport=_http_transport)
        self._transport = AsyncTransport(config, self._http)

        self.text_to_sfx = AsyncCollection(self._transport, TEXT_TO_SFX_PATH)
        self.video_to_sfx = AsyncCollection(self._transport, VIDEO_TO_SFX_PATH)
        self.extend = AsyncCollection(self._transport, EXTEND_PATH)
        self.inpaint = AsyncCollection(self._transport, INPAINT_PATH)

    async def me(self) -> Account:
        """See :meth:`MireloClient.me`."""
        data, meta = await self._transport.request("GET", "/v3/me")
        return map_account(data, meta.test_account)

    async def models(self) -> list[Model]:
        """See :meth:`MireloClient.models`."""
        data, _ = await self._transport.request("GET", "/v3/models")
        return map_model_list(data)

    async def model(self, model_id: str) -> Model:
        """See :meth:`MireloClient.model`."""
        data, _ = await self._transport.request("GET", _model_path(model_id))
        return map_model(data)

    async def create_asset(self, content_type: str) -> AssetTicket:
        """See :meth:`MireloClient.create_asset`."""
        return await self._transport.create_asset(content_type)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> AsyncMireloClient:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.aclose()
