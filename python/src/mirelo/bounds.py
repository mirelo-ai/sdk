"""
A model's published limits, resolved into the numbers a generation form needs.

``GET /v3/models`` is the only place the ceilings exist; the request schemas deliberately do not
pin them. Reading the registry is not obvious:

- a ``*_with_<control>`` bound REPLACES the plain one rather than tightening it, and loop raises
  the text-to-sfx ceiling by an order of magnitude while leaving extend's alone;
- the band a request is measured on is spelled once per family (``duration_ms``,
  ``append_duration_ms``, ``region_width_ms``) while meaning the same thing each time: the new
  audio, which is also what the request is billed on;
- a family absent from ``operations`` is not served at all, which differs from a family that is
  served and published no band.

Resolved once here so two clients cannot read one registry two ways.
"""

from __future__ import annotations

from dataclasses import dataclass

from .types import ChannelLayout, LimitRange, Model, ModelOperationLimits, OperationFamily

@dataclass(frozen=True)
class MsRange:
    """An inclusive range in milliseconds."""

    min_ms: int
    max_ms: int

@dataclass(frozen=True)
class CountRange:
    """An inclusive count."""

    min: int
    max: int

@dataclass(frozen=True)
class OperationBounds:
    new_audio_ms: MsRange
    """
    How much NEW audio the request may ask for, which is what it is billed on: the whole result
    on text-to-sfx and video-to-sfx, the appended part on extend, the replaced section on
    inpaint. Already resolved for the controls passed in.
    """
    max_prompt_chars: int
    """The longest prompt this model accepts. A model-level fact."""
    controls: list[str]
    """The controls THIS operation accepts. Empty when it accepts none."""
    credits_per_second: float
    """
    What the request is billed at, in credits per second of ``new_audio_ms``, for the channel
    layout passed in: the operation's stereo rate on a stereo request, where one is published,
    and the model's ``credits_per_second`` otherwise.
    """
    region_start_min_ms: int | None = None
    """Inpaint: the earliest the replaced section may start. None on the other families."""
    variants: CountRange | None = None
    """How many alternatives may be asked for. None when the model published no count."""

def _published_band(limits: ModelOperationLimits) -> LimitRange | None:
    # At most one of the three is published for a family, so the first one found is the band.
    return limits.duration_ms or limits.append_duration_ms or limits.region_width_ms

def _resolve_floor(band: LimitRange, loop: bool) -> int | None:
    if loop and band.min_with_loop is not None:
        return band.min_with_loop
    return band.min

def _resolve_ceiling(
    band: LimitRange, loop: bool, preserve_speech: bool, stereo: bool
) -> int | None:
    # With two controls on, the request has to satisfy both ceilings, so the lower one wins.
    with_control: list[int] = []
    if loop and band.max_with_loop is not None:
        with_control.append(band.max_with_loop)
    if preserve_speech and band.max_with_preserve_speech is not None:
        with_control.append(band.max_with_preserve_speech)
    if stereo and band.max_with_stereo is not None:
        with_control.append(band.max_with_stereo)
    return min(with_control) if with_control else band.max

def _resolve_rate(model: Model, limits: ModelOperationLimits, stereo: bool) -> float:
    # Read next to the stereo ceiling, so a stereo request cannot be priced at the mono rate.
    if stereo and limits.credits_per_second_with_stereo is not None:
        return limits.credits_per_second_with_stereo
    return model.credits_per_second

def _resolve_variants(limits: ModelOperationLimits) -> CountRange | None:
    count = limits.num_variants
    if count is None or count.min is None or count.max is None:
        return None
    return CountRange(min=count.min, max=count.max)

def resolve_operation_bounds(
    model: Model,
    family: OperationFamily | str,
    *,
    loop: bool = False,
    preserve_speech: bool = False,
    channel_layout: ChannelLayout | str | None = None,
) -> OperationBounds | None:
    """
    What this model accepts for one operation, or None when there is nothing to draw a form from.

    None covers both ways that happens (the model does not serve the family, or serves it with
    no usable band), because a caller does the same with either: say so, rather than fall back
    to a hardcoded guess that would refuse requests the API accepts. Half a band counts as no
    band: the registry publishes what the server enforces, so a missing end is not "unbounded".

    ``loop`` and ``preserve_speech`` are the controls the request being sized will carry, and
    ``channel_layout`` its layout: ``stereo`` lowers the ceiling to ``max_with_stereo`` and bills
    at ``credits_per_second_with_stereo`` where the operation publishes them; ``mono`` leaves the
    plain ceiling and the model's rate. Left out, the operation's ``default_channel_layout``, which
    is what a request that leaves out ``output.channel_layout`` runs in, or ``mono`` where none is
    published.
    """
    limits = model.operations.get(family)
    if limits is None:
        return None
    band = _published_band(limits)
    if band is None:
        return None
    min_ms = _resolve_floor(band, loop)
    # A request that names no layout runs in the operation's default, and is billed at it.
    if channel_layout is None:
        channel_layout = limits.default_channel_layout
    stereo = channel_layout == "stereo"
    max_ms = _resolve_ceiling(band, loop, preserve_speech, stereo)
    if min_ms is None or max_ms is None:
        return None
    return OperationBounds(
        new_audio_ms=MsRange(min_ms=min_ms, max_ms=max_ms),
        max_prompt_chars=model.max_prompt_chars,
        controls=list(limits.controls or []),
        region_start_min_ms=None if limits.region_start_ms is None else limits.region_start_ms.min,
        variants=_resolve_variants(limits),
        credits_per_second=_resolve_rate(model, limits, stereo),
    )
