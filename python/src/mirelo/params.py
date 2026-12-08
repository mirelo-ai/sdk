"""
What a caller passes to each collection, and the JSON body that goes on the wire.

The nesting is the API's own: ``input``, ``controls``, ``output``. ``controls`` is the block
``GET /v3/models`` lists per operation, so a client that reads
``model.operations["extend"].controls == ["loop"]`` and then sets ``controls.loop`` is following
one vocabulary.

Only what the caller set is sent. Every optional field has a server-side default, and the
idempotency fingerprint is taken over the body AS SENT, so filling in a default here would make
two identical calls hash differently the day that default changed. None means "not set".

``prepend_duration_ms`` on extend is deliberately absent: the server refuses it with
``capability_unsupported`` and ``operations.extend`` omits the key to say so. A field that
always fails invites building a control for it.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, fields, is_dataclass
from typing import Any

from .media import Media, MediaRef
from .types import AudioFormat, ChannelLayout, OutputMedia

# ---------------------------------------------------------------------------
# Blocks
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class TextInput:
    prompt: str
    """What you want to hear. The ceiling is the model's ``max_prompt_chars``."""
    negative_prompt: str | None = None
    """
    Sounds you would rather not hear, as a short comma-separated list. Refused on a model whose
    ``max_negative_prompt_chars`` is 0.
    """

@dataclass(frozen=True)
class VideoInput:
    video: Media
    audio: Media | None = None
    """
    The clip's soundtrack as a separate file, read only when speech is preserved or separated.
    Left out, the track inside the video is used. Keep it aligned with the video:
    ``start_offset_ms`` selects the same window from both.
    """
    prompt: str | None = None
    """An optional steer. Unsupported with ``controls.multi_stem``."""
    negative_prompt: str | None = None

@dataclass(frozen=True)
class EditInput:
    """What an edit works from. Everything outside the generated part comes back untouched."""

    audio: Media
    video: Media | None = None
    """Lets the new audio follow what happens on screen."""
    prompt: str | None = None

@dataclass(frozen=True)
class LoopControls:
    loop: bool | None = None

@dataclass(frozen=True)
class VideoControls:
    preserve_speech: bool | None = None
    """
    Keep dialogue already in the clip. Left out, the model's default applies; send False if you
    never want it.
    """
    separate_speech: bool | None = None
    """
    Also return the clip's dialogue as a ``speech`` output of its own. Only on a model whose
    video-to-sfx ``controls`` list ``separate_speech``.
    """
    multi_stem: bool | None = None
    """
    Detect sound events and generate one clip for each. Preflight first, then create with the
    returned ``plan_id`` as ``plan``.
    """
    stem_mode: bool | None = None
    """
    Generate only the sound ``input.prompt`` names, timed to the video, without the rest of the
    scene: the mode ``multi_stem`` generates each detected sound in. Use it to regenerate one clip
    of a multi-stem result with that clip's label as the prompt. Requires ``input.prompt``. Speech
    is left out, so it cannot combine with ``preserve_speech``, ``separate_speech`` or
    ``multi_stem``. Only on a model whose video-to-sfx ``controls`` list ``stem_mode``.
    """

@dataclass(frozen=True)
class AudioOutput:
    format: AudioFormat | None = None

@dataclass(frozen=True)
class TextOutput:
    format: AudioFormat | None = None
    channel_layout: ChannelLayout | None = None
    """
    ``mono`` or ``stereo``, where the model's text-to-sfx ``channel_layouts`` lists it for your
    account. Left out, the operation's ``default_channel_layout``, billed at that layout's rate.
    Read that list before offering stereo: a deployment that does not list it on text-to-sfx does
    not generate it there.
    """

@dataclass(frozen=True)
class VideoOutput:
    format: AudioFormat | None = None
    """Leave out with ``media="video"``, which returns an MP4 rather than an audio container."""
    channel_layout: ChannelLayout | None = None
    """
    ``mono`` or ``stereo``, where the model's video-to-sfx ``channel_layouts`` lists it for your
    account. Left out, the operation's ``default_channel_layout``, billed at that layout's rate.
    Stereo places the sound of what is on screen left or right. Which controls a model takes
    beside it is the API's to say, and it refuses a combination it cannot serve with
    ``capability_unsupported``. Each delivered file reports its own ``channels``.
    """
    media: OutputMedia | None = None
    """
    ``video`` returns your clip's window as an MP4 with the generated sound on it, for a model
    whose ``operations["video-to-sfx"].media`` lists it. Leave ``format`` out when you set it.
    """

@dataclass(frozen=True)
class Region:
    """The section to replace, in milliseconds from the start of your source."""

    start_ms: int
    end_ms: int

# ---------------------------------------------------------------------------
# Requests
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class TextToSfxParams:
    model: str
    """Public model release. Required; there is no floating ``latest`` alias."""
    duration_ms: int
    """How much audio to generate. The ceiling is per model, in ``operations["text-to-sfx"]``."""
    input: TextInput
    num_variants: int | None = None
    """How many alternatives to generate. The ceiling is per model, in ``operations``."""
    seed: int | None = None
    """Left out, the API chooses one and reports it on the job."""
    controls: LoopControls | None = None
    output: TextOutput | None = None

@dataclass(frozen=True)
class VideoToSfxParams:
    model: str
    input: VideoInput
    duration_ms: int | None = None
    """
    How much of the video to score from ``start_offset_ms``. Left out, the server measures the
    clip and scores the rest of it, cut to the model's ceiling. Required with
    ``controls.multi_stem``.
    """
    start_offset_ms: int | None = None
    num_variants: int | None = None
    seed: int | None = None
    plan: str | None = None
    """
    A ``plan_id`` from preflight, required with ``controls.multi_stem``. The rest of the body has
    to be what the plan was quoted for, or the create is refused.
    """
    controls: VideoControls | None = None
    output: VideoOutput | None = None

@dataclass(frozen=True)
class ExtendParams:
    model: str
    input: EditInput
    append_duration_ms: int | None = None
    """
    How much NEW audio to add after your source, which is what the request is billed on. Optional
    in the schema, but a request with nothing to add is refused.
    """
    start_offset_ms: int | None = None
    """Where in ``input.video`` your audio begins. Refused without a clip."""
    num_variants: int | None = None
    seed: int | None = None
    controls: LoopControls | None = None
    """``loop`` and ``input.video`` are mutually exclusive."""
    output: AudioOutput | None = None

@dataclass(frozen=True)
class InpaintParams:
    model: str
    region: Region
    """``end_ms - start_ms`` is the width the request is billed on and the model bounds."""
    input: EditInput
    num_variants: int | None = None
    seed: int | None = None
    output: AudioOutput | None = None

Params = TextToSfxParams | VideoToSfxParams | ExtendParams | InpaintParams

# ---------------------------------------------------------------------------
# Bodies
# ---------------------------------------------------------------------------

def to_wire(value: Any, refs: Mapping[Media, MediaRef]) -> Any:
    """
    The JSON for a params object: each dataclass as a dict of the fields that are set, each
    media as its resolved ref. A block left with nothing set is left out rather than sent as
    ``{}``, which would change the idempotency fingerprint.

    This relies on every params field being named as its wire field, which is the rule for
    adding one.
    """
    if isinstance(value, Media):
        return refs[value]
    if is_dataclass(value):
        out = {}
        for f in fields(value):
            item = to_wire(getattr(value, f.name), refs)
            if item is not None:
                out[f.name] = item
        return out or None
    return value

def media_in(value: Any) -> list[Media]:
    """Every media a request references, in field order, so each can be resolved first."""
    if isinstance(value, Media):
        return [value]
    if is_dataclass(value):
        return [m for f in fields(value) for m in media_in(getattr(value, f.name))]
    return []
