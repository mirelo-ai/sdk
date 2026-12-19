"""
The wire's JSON, read into this SDK's dataclasses.

The dataclasses use the wire's own field names, so one rule reads them all (:func:`_read`): a
field with no default is required and indexed, so a body missing it fails here rather than
handing the caller a half-filled object; a field with a default is optional and read with
``.get``, so an omitted one is None. Nested values are mapped by the caller and passed in.
Fields this SDK does not know are ignored, so the API can add one without breaking a client.
Enum values are kept as the strings they arrived as.

The one structural change is ``result.output`` becoming a one-entry ``result.outputs``
(see :class:`~mirelo.types.Job`).
"""

from __future__ import annotations

import math
from dataclasses import MISSING, fields
from typing import TYPE_CHECKING, Any, TypeGuard, TypeVar

from .types import (
    Account,
    AssetTicket,
    AudioFile,
    CreditRecovery,
    Job,
    JobError,
    JobResult,
    JobUrls,
    LimitRange,
    Model,
    ModelAudio,
    ModelOperationLimits,
    Output,
    PlannedOutput,
    Preflight,
    Span,
    Variant,
    VariantFiles,
    VideoFile,
)

if TYPE_CHECKING:
    from _typeshed import DataclassInstance

    T = TypeVar("T", bound=DataclassInstance)
else:
    T = TypeVar("T")

Wire = dict[str, Any]

_RANGES = (
    "duration_ms",
    "prepend_duration_ms",
    "append_duration_ms",
    "region_start_ms",
    "region_width_ms",
    "num_variants",
)
_RECOVERY_ACTIONS = frozenset(
    {"increase_overage_limit", "view_plans", "contact_support"}
)
_PROVISIONING_STATES = frozenset({"ready", "pending", "stalled"})

def _read(cls: type[T], raw: Wire, **nested: Any) -> T:
    values: dict[str, Any] = {}
    for f in fields(cls):
        if f.name in nested:
            values[f.name] = nested[f.name]
        elif f.default is MISSING and f.default_factory is MISSING:
            values[f.name] = raw[f.name]
        else:
            values[f.name] = raw.get(f.name)
    return cls(**values)

def _maybe(cls: type[T], raw: Wire | None) -> T | None:
    return None if raw is None else _read(cls, raw)

def _is_int(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool)

def _is_nullable_int(value: Any) -> bool:
    return value is None or _is_int(value)

def _is_amount(value: Any) -> TypeGuard[float]:
    # Credit amounts can be fractional: an overage limit need not be a whole number of credits.
    return _is_int(value) or (isinstance(value, float) and math.isfinite(value))

def map_credit_recovery(raw: Any) -> CreditRecovery | None:
    """
    The recovery block, or None when there is none or it is malformed.

    Validated rather than trusted because it rides on an error body, where a proxy's answer can
    stand in for ours. A caller acting on a half-read shortfall would show the wrong fix.
    """
    if not isinstance(raw, dict):
        return None
    required = raw.get("credits_required")
    available = raw.get("credits_available")
    shortfall = raw.get("credit_shortfall")
    action = raw.get("recovery_action")
    url = raw.get("recovery_url")
    state = raw.get("provisioning_state")
    deadline = raw.get("provisioning_deadline")
    if not _is_amount(required) or not _is_amount(shortfall):
        return None
    if available is not None and not _is_amount(available):
        return None
    if action is not None and action not in _RECOVERY_ACTIONS:
        return None
    if url is not None and not isinstance(url, str):
        return None
    if state is not None and state not in _PROVISIONING_STATES:
        return None
    if not _is_nullable_int(deadline):
        return None
    return CreditRecovery(
        credits_required=required,
        credits_available=available,
        credit_shortfall=shortfall,
        recovery_action=action,
        recovery_url=url,
        provisioning_state=state,
        provisioning_deadline=deadline,
    )

def _map_variant(raw: Wire) -> Variant:
    files = raw["files"]
    # None and "present but empty" are different answers, so None is kept rather than turned
    # into an empty VariantFiles.
    mapped = None
    if files is not None:
        mapped = VariantFiles(
            audio=_maybe(AudioFile, files.get("audio")),
            video=_maybe(VideoFile, files.get("video")),
        )
    spans = raw.get("audible_spans")
    audible = None if spans is None else [_read(Span, span) for span in spans]
    return _read(Variant, raw, files=mapped, audible_spans=audible)

def _map_output(raw: Wire) -> Output:
    return _read(Output, raw, variants=[_map_variant(v) for v in raw["variants"]])

def _map_result(raw: Wire | None) -> JobResult | None:
    if raw is None:
        return None
    outputs = raw["outputs"] if "outputs" in raw else [raw["output"]]
    return JobResult(outputs=[_map_output(o) for o in outputs])

def map_job(raw: Wire) -> Job:
    return _read(
        Job,
        raw,
        errors=[_read(JobError, e) for e in raw["errors"]],
        urls=_read(JobUrls, raw["urls"]),
        result=_map_result(raw["result"]),
    )

def map_preflight(raw: Wire) -> Preflight:
    outputs = raw.get("outputs")
    return _read(
        Preflight,
        raw,
        outputs=None if outputs is None else [_read(PlannedOutput, o) for o in outputs],
        credit_recovery=map_credit_recovery(raw.get("credit_recovery")),
    )

def _map_operation_limits(raw: Wire) -> ModelOperationLimits:
    ranges = {name: _maybe(LimitRange, raw.get(name)) for name in _RANGES}
    return _read(ModelOperationLimits, raw, **ranges)

def map_model(raw: Wire) -> Model:
    return _read(
        Model,
        raw,
        audio=_read(ModelAudio, raw["audio"]),
        # Every family the deployment sends, not a known subset.
        operations={
            family: _map_operation_limits(limits) for family, limits in raw["operations"].items()
        },
    )

def map_model_list(raw: Wire) -> list[Model]:
    return [map_model(m) for m in raw["data"]]

def map_account(raw: Wire, is_test_account: bool | None) -> Account:
    return _read(Account, raw, is_test_account=is_test_account)

def map_asset_ticket(raw: Wire) -> AssetTicket:
    return _read(AssetTicket, raw)
