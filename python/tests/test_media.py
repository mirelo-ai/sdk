"""Media: URLs, asset ids, and uploads through asset tickets."""

from __future__ import annotations

import re
import threading

import httpx
import pytest
from _support import (
    UPLOAD_URL,
    Recorder,
    job_wire,
    sync_client,
    ticket_wire,
)

from mirelo import Media, MireloError, VideoInput, VideoToSfxParams

PREFLIGHT = (200, {"credits": 10, "estimated_ms": 4000})

def video_params(media: Media) -> VideoToSfxParams:
    return VideoToSfxParams(model="sfx-1.6", duration_ms=4000, input=VideoInput(video=media))

def multipart_parts(request: httpx.Request) -> list[tuple[str, bytes]]:
    boundary = request.headers["Content-Type"].split("boundary=")[1].encode()
    parts = request.content.split(b"--" + boundary)
    out = []
    for part in parts[1:-1]:
        head, _, body = part.partition(b"\r\n\r\n")
        out.append((head.decode().strip(), body[: -len(b"\r\n")]))
    return out

def test_bytes_upload_once_and_the_id_is_reused_by_every_later_request():
    recorder = Recorder((201, ticket_wire()), (204, b""), PREFLIGHT, (202, job_wire()))
    media = Media.from_bytes(b"\x00\x01video", "video/mp4", filename="clip.mp4")
    with sync_client(recorder) as client:
        client.video_to_sfx.preflight(video_params(media))
        client.video_to_sfx.create(video_params(media))
    paths = [(r.method, str(r.url)) for r in recorder.requests]
    assert paths == [
        ("POST", "https://api.test/v3/assets"),
        ("POST", UPLOAD_URL),
        ("POST", "https://api.test/v3/video-to-sfx/generations/preflight"),
        ("POST", "https://api.test/v3/video-to-sfx/generations"),
    ]
    assert recorder.bodies()[0] == {"content_type": "video/mp4"}
    for body in (recorder.bodies()[2], recorder.bodies()[3]):
        assert body["input"]["video"] == {"type": "asset", "id": "asset_1"}
    assert media.asset_id == "asset_1"

def upload_request(filename: str, **client_options) -> httpx.Request:
    recorder = Recorder((201, ticket_wire()), (204, b""), PREFLIGHT)
    with sync_client(recorder, **client_options) as client:
        media = Media.from_bytes(b"\x00raw\xff", "video/mp4", filename=filename)
        client.video_to_sfx.preflight(video_params(media))
    return recorder.requests[1]

def test_the_upload_sends_every_signed_field_before_the_file():
    parts = multipart_parts(upload_request("clip.mp4"))
    names = [re.search(r'name="([^"]*)"', head).group(1) for head, _ in parts]
    assert names == ["key", "Content-Type", "policy", "file"]
    assert [body for _, body in parts[:3]] == [b"uploads/asset_1", b"video/mp4", b"p"]
    file_head, file_body = parts[3]
    assert 'filename="clip.mp4"' in file_head
    # The part's own type is the one signed into the ticket, so the two cannot disagree.
    assert "Content-Type: video/mp4" in file_head
    assert file_body == b"\x00raw\xff"

def test_the_upload_carries_nothing_meant_for_the_api():
    upload = upload_request("clip.mp4", extra_headers={"X-Api-Only": "secret"})
    assert "Authorization" not in upload.headers
    assert "x-client" not in upload.headers
    assert "X-Api-Only" not in upload.headers
    assert "Cookie" not in upload.headers

def test_a_filename_cannot_break_out_of_its_part_header():
    file_head, _ = multipart_parts(upload_request('a"b\r\nX-Injected: 1.mp4'))[3]
    assert 'filename="a%22b%0D%0AX-Injected: 1.mp4"' in file_head
    assert "\r\nX-Injected" not in file_head

def test_refuses_an_oversized_file_before_spending_a_round_trip_on_it():
    recorder = Recorder((201, ticket_wire(max_bytes=3)))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.video_to_sfx.preflight(video_params(Media.from_bytes(b"four", "video/mp4")))
    assert caught.value.code == "payload_too_large"
    assert len(recorder.requests) == 1

def test_a_refused_policy_is_reported_as_an_invalid_asset_and_not_cached():
    recorder = Recorder(
        (201, ticket_wire()),
        (403, b"<Error/>"),
        (201, ticket_wire(id="asset_2")),
        (204, b""),
        PREFLIGHT,
    )
    media = Media.from_bytes(b"data", "video/mp4")
    with sync_client(recorder) as client:
        with pytest.raises(MireloError) as caught:
            client.video_to_sfx.preflight(video_params(media))
        assert caught.value.code == "invalid_asset"
        assert media.asset_id is None
        # A later request tries again rather than inheriting the failure.
        client.video_to_sfx.preflight(video_params(media))
    assert recorder.bodies()[-1]["input"]["video"] == {"type": "asset", "id": "asset_2"}

def test_a_storage_outage_is_worth_retrying():
    recorder = Recorder((201, ticket_wire()), (503, b""))
    with sync_client(recorder) as client, pytest.raises(MireloError) as caught:
        client.video_to_sfx.preflight(video_params(Media.from_bytes(b"x", "video/mp4")))
    assert caught.value.code == "server_error"
    assert caught.value.retryable is True

def test_a_url_goes_straight_through_without_a_ticket():
    recorder = Recorder(PREFLIGHT)
    with sync_client(recorder) as client:
        client.video_to_sfx.preflight(video_params(Media.from_url("https://example.com/c.mp4")))
    assert len(recorder.requests) == 1
    assert recorder.bodies()[0]["input"]["video"] == {
        "type": "url",
        "url": "https://example.com/c.mp4",
    }

def test_an_existing_asset_id_is_sent_without_uploading():
    recorder = Recorder(PREFLIGHT)
    media = Media.from_asset_id("asset_9")
    with sync_client(recorder) as client:
        client.video_to_sfx.preflight(video_params(media))
    assert len(recorder.requests) == 1
    assert media.asset_id == "asset_9"

def test_a_second_client_mints_its_own_ticket_rather_than_reusing_the_first_clients_id():
    first = Recorder((201, ticket_wire(id="asset_a")), (204, b""), PREFLIGHT)
    second = Recorder((201, ticket_wire(id="asset_b")), (204, b""), PREFLIGHT)
    media = Media.from_bytes(b"data", "video/mp4")
    with sync_client(first) as one, sync_client(second) as two:
        one.video_to_sfx.preflight(video_params(media))
        two.video_to_sfx.preflight(video_params(media))
    assert first.bodies()[-1]["input"]["video"]["id"] == "asset_a"
    assert second.bodies()[-1]["input"]["video"]["id"] == "asset_b"

def test_threads_resolving_the_same_media_share_one_upload():
    tickets = 0
    lock = threading.Lock()

    def answer(request: httpx.Request) -> httpx.Response:
        nonlocal tickets
        if request.url.path == "/v3/assets":
            with lock:
                tickets += 1
            return httpx.Response(201, json=ticket_wire())
        if str(request.url) == UPLOAD_URL:
            return httpx.Response(204)
        return httpx.Response(200, json={"credits": 1, "estimated_ms": 1})

    recorder = Recorder(default=answer)
    media = Media.from_bytes(b"data", "video/mp4")
    with sync_client(recorder) as client:
        threads = [
            threading.Thread(target=client.video_to_sfx.preflight, args=(video_params(media),))
            for _ in range(4)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    assert tickets == 1

def test_the_same_media_used_twice_in_one_request_is_resolved_once():
    recorder = Recorder((201, ticket_wire()), (204, b""), PREFLIGHT)
    media = Media.from_bytes(b"data", "video/mp4")
    params = VideoToSfxParams(
        model="sfx-1.6", duration_ms=4000, input=VideoInput(video=media, audio=media)
    )
    with sync_client(recorder) as client:
        client.video_to_sfx.preflight(params)
    body = recorder.bodies()[-1]
    assert body["input"]["video"] == body["input"]["audio"] == {"type": "asset", "id": "asset_1"}
