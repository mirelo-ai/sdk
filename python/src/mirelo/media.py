"""
A piece of audio or video to hand a request.

One class for both, since the API references them the same way: ``{"type": "asset", "id"}``
or ``{"type": "url", "url"}``.

From bytes, the upload is lazy and cached: the first request that needs an id mints a ticket
with ``POST /v3/assets`` and sends the file, and every later request through the same client
(a preflight followed by a create, say) reuses that id rather than uploading again.
"""

from __future__ import annotations

import asyncio
import threading
import weakref
from typing import TYPE_CHECKING

from .types import AssetTicket

MediaRef = dict[str, str]
"""``{"type": "url", "url": ...}`` or ``{"type": "asset", "id": ...}``, as the API takes it."""

if TYPE_CHECKING:
    from ._transport import AsyncTransport, SyncTransport

    Transport = SyncTransport | AsyncTransport

class _ClientUpload:
    """What one client has done with this media: the id it holds, and the upload getting there."""

    def __init__(self) -> None:
        self.asset_id: str | None = None
        self.lock = threading.Lock()
        # The async upload in progress, so concurrent resolutions share it rather than each
        # sending the whole file for an id the caller was promised once.
        self.task: asyncio.Task[str] | None = None
        self.waiters = 0

class Media:
    """Audio or video for a request. Build one with a ``from_*`` class method."""

    def __init__(
        self,
        *,
        _url: str | None = None,
        _data: bytes | None = None,
        _content_type: str | None = None,
        _filename: str | None = None,
        _asset_id: str | None = None,
    ) -> None:
        self._url = _url
        self._data = _data
        self._content_type = _content_type
        self._filename = _filename
        self._fixed_asset_id = _asset_id
        # Keyed by client, because an asset id is not a property of the bytes: the ticket is
        # minted against one key, so reusing the id from a second client points it at an asset
        # it does not own. Weak, so holding a media object does not keep a closed client alive.
        self._per_client: weakref.WeakKeyDictionary[Transport, _ClientUpload] = (
            weakref.WeakKeyDictionary()
        )
        self._per_client_lock = threading.Lock()
        self._last_asset_id: str | None = None

    @classmethod
    def from_url(cls, url: str) -> Media:
        """
        A public HTTP or HTTPS URL the API can fetch with a plain GET. Presigned links work. The
        API's size limit applies as it does to an upload.
        """
        return cls(_url=url)

    @classmethod
    def from_bytes(cls, data: bytes, content_type: str, *, filename: str | None = None) -> Media:
        """
        Local bytes, uploaded once on first use.

        ``content_type`` is required rather than guessed: it is signed into the upload policy,
        so a wrong guess is refused by storage. Use a plain ``audio/*`` or ``video/*`` type with
        no parameters.
        """
        return cls(_data=bytes(data), _content_type=content_type, _filename=filename)

    @classmethod
    def from_asset_id(cls, asset_id: str) -> Media:
        """An id from an upload you handled yourself with ``client.create_asset``."""
        return cls(_asset_id=asset_id)

    @property
    def asset_id(self) -> str | None:
        """
        The asset id this media has, or None. For ``from_asset_id``, the id you gave; for bytes,
        the id of the most recent successful upload.
        """
        return self._fixed_asset_id if self._fixed_asset_id is not None else self._last_asset_id

    def __repr__(self) -> str:
        if self._url is not None:
            return f"Media.from_url({self._url!r})"
        if self._fixed_asset_id is not None:
            return f"Media.from_asset_id({self._fixed_asset_id!r})"
        return f"Media.from_bytes(<{len(self._data or b'')} bytes>, {self._content_type!r})"

    # -----------------------------------------------------------------------
    # Resolution, called by the collections
    # -----------------------------------------------------------------------

    def _fixed_ref(self) -> MediaRef | None:
        if self._url is not None:
            return {"type": "url", "url": self._url}
        if self._fixed_asset_id is not None:
            return {"type": "asset", "id": self._fixed_asset_id}
        return None

    def _entry(self, transport: Transport) -> _ClientUpload:
        with self._per_client_lock:
            entry = self._per_client.get(transport)
            if entry is None:
                entry = _ClientUpload()
                self._per_client[transport] = entry
            return entry

    def _resolve(self, transport: SyncTransport) -> MediaRef:
        fixed = self._fixed_ref()
        if fixed is not None:
            return fixed
        entry = self._entry(transport)
        # Held across the upload, so a second thread resolving the same media waits for the
        # first one's id instead of sending the file again.
        with entry.lock:
            if entry.asset_id is None:
                ticket = transport.create_asset(self._content_type or "")
                transport.upload(*self._upload_args(ticket))
                self._remember(entry, ticket)
            assert entry.asset_id is not None
            return {"type": "asset", "id": entry.asset_id}

    async def _aresolve(self, transport: AsyncTransport) -> MediaRef:
        fixed = self._fixed_ref()
        if fixed is not None:
            return fixed
        entry = self._entry(transport)
        if entry.asset_id is not None:
            return {"type": "asset", "id": entry.asset_id}

        task = entry.task
        if task is None:
            task = asyncio.ensure_future(self._aupload(entry, transport))
            entry.task = task
        entry.waiters += 1
        try:
            # Shielded, so one caller being cancelled does not cancel the upload the others are
            # still waiting on.
            asset_id = await asyncio.shield(task)
        finally:
            entry.waiters -= 1
            if entry.waiters == 0:
                # The last caller to leave takes the upload with them.
                if not task.done():
                    task.cancel()
                # Released either way: on success the cached id answers the next call, and on
                # failure a later request has to be able to try again.
                if entry.task is task:
                    entry.task = None
        return {"type": "asset", "id": asset_id}

    async def _aupload(self, entry: _ClientUpload, transport: AsyncTransport) -> str:
        ticket = await transport.create_asset(self._content_type or "")
        await transport.upload(*self._upload_args(ticket))
        self._remember(entry, ticket)
        return ticket.id

    def _upload_args(self, ticket: AssetTicket) -> tuple[AssetTicket, bytes, str, str]:
        return ticket, self._data or b"", self._content_type or "", self._filename or "file"

    def _remember(self, entry: _ClientUpload, ticket: AssetTicket) -> None:
        # Only after storage answered 2xx. Nothing else says the upload landed, and caching the
        # id earlier would hand out one that answers `asset_not_ready`.
        entry.asset_id = ticket.id
        self._last_asset_id = ticket.id
