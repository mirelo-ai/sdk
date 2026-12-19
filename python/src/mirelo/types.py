"""
What the API answers with, as dataclasses.

Field names are the wire's own snake_case names, so a field in the API reference is the
attribute of the same name here. Two deliberate differences: a single-output job's
``result.output`` is read as a one-entry ``result.outputs`` (see :class:`Job`), and the model
list's ``data`` envelope is unwrapped into a plain list.

Enum-like fields are typed ``Literal[...] | str``. The API reserves values before it returns
them and asks clients to tolerate one they do not recognise, so an unknown value is kept as the
string it arrived as rather than rejected.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

# ---------------------------------------------------------------------------
# Enumerations
# ---------------------------------------------------------------------------

AudioFormat = Literal[
    "wav",
    "flac",
    "mp3_128",
    "mp3_192",
    "mp3_256",
    "mp3_320",
    "m4a_128",
    "m4a_192",
    "m4a_256",
]
"""Containers, and for the lossy ones the encoding rate in kbps."""

OutputType = Literal["mix", "speech", "music", "sfx", "ambience"]
"""
``mix`` is the finished result; the rest are separated parts. See ``Model.stems``. The API can
return a type not listed here, which is kept as its string.
"""

OutputMedia = Literal["audio", "video"]

ChannelLayout = Literal["mono", "stereo"]
"""What video-to-sfx hands back: the generated sound, or your clip with that sound on it."""

JobStatus = Literal[
    "queued",
    "running",
    "succeeded",
    "partially_succeeded",
    "failed",
    "canceled",
    "expired",
]

JobObject = Literal[
    "text_to_sfx.generation",
    "video_to_sfx.generation",
    "extend.edit",
    "inpaint.edit",
]
"""Each collection's ``object`` value, so a job still names the collection that made it."""

OperationFamily = Literal["text-to-sfx", "video-to-sfx", "extend", "inpaint"]
"""The keys of ``Model.operations``. A family absent from it is not served by that model."""

ErrorCode = Literal[
    "invalid_request",
    "invalid_region",
    "capability_unsupported",
    "model_not_found",
    "unauthorized",
    "forbidden",
    "not_found",
    "method_not_allowed",
    "no_active_subscription",
    "insufficient_credits",
    "idempotency_conflict",
    "payload_too_large",
    "invalid_video",
    "video_url_unreachable",
    "video_format_unsupported",
    "video_too_short",
    "invalid_audio",
    "audio_url_unreachable",
    "audio_format_unsupported",
    "invalid_asset",
    "asset_not_ready",
    "audio_too_short",
    "audio_too_long",
    "moderation_blocked",
    "rate_limited",
    "concurrency_limit_reached",
    "upstream_rate_limited",
    "generation_failed",
    "generation_timeout",
    "result_unreadable",
    "temporarily_unavailable",
    "server_error",
]
"""The API's published error taxonomy."""

ClientErrorCode = Literal["timeout"]
"""
The code the SDK raises on its own, which the API never sends.

``timeout`` means :meth:`JobHandle.wait` stopped waiting, not that the job failed. It is not the
server's ``generation_timeout``, which means the generation itself died and is fixed by sending
the create again. After ``timeout`` the job is probably still running, so poll it again rather
than starting a second one.
"""

AnyErrorCode = ErrorCode | ClientErrorCode

CreditRecoveryAction = Literal[
    "increase_overage_limit",
    "view_plans",
    "contact_support",
]
CreditProvisioningState = Literal["ready", "pending", "stalled"]
BillingMode = Literal["metered", "unmetered"]

FINAL_JOB_STATUSES = frozenset(
    {"succeeded", "partially_succeeded", "failed", "canceled", "expired"}
)

def is_job_final(status: str) -> bool:
    """Whether this status means the job is done, however it turned out."""
    return status in FINAL_JOB_STATUSES

# ---------------------------------------------------------------------------
# Credits
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class CreditRecovery:
    """
    Whether a request can be funded, and the one step to take if not.

    Affordable means all three at once: ``provisioning_state`` is ``ready``, ``recovery_action``
    is None, and ``credit_shortfall`` is 0.
    """

    credits_required: float
    credits_available: float | None
    credit_shortfall: float
    recovery_action: CreditRecoveryAction | str | None
    recovery_url: str | None
    provisioning_state: CreditProvisioningState | str | None
    provisioning_deadline: int | None
    """Unix epoch milliseconds when ``pending`` becomes ``stalled``."""

# ---------------------------------------------------------------------------
# Assets
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class AssetTicket:
    """An upload grant from ``POST /v3/assets``."""

    id: str
    """Pass this as ``Media.from_asset_id(id)`` once the upload has landed."""
    upload_url: str
    """POST a multipart body here, with no ``Authorization`` header: ``fields`` authorize it."""
    upload_expires_at: str
    """When the upload may no longer START. Not how long the asset lasts."""
    max_bytes: int
    """The largest body storage accepts for this ticket. Per request, so read it."""
    fields: dict[str, str]
    """
    Form fields to send exactly as given, all of them BEFORE the file part: storage ignores
    anything after the file. Treat the set as opaque.
    """

# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class AudioFile:
    url: str
    """Download link, valid until ``url_expires_at``. Poll the job again for a fresh one."""
    url_expires_at: str
    bytes: int
    format: AudioFormat | str
    sample_rate: int
    """
    THIS file's rate, which is not always the model's: a ``speech`` stem is separated out of your
    own audio rather than generated. Read it from here, never from the model.
    """
    channels: int
    duration_ms: int

@dataclass(frozen=True)
class VideoFile:
    """Your clip's window with the generated sound on it, from ``output.media="video"``."""

    url: str
    url_expires_at: str
    bytes: int
    format: Literal["mp4"] | str
    duration_ms: int

@dataclass(frozen=True)
class VariantFiles:
    """
    Exactly one of the two is set. ``video`` appears only for ``output.media="video"``, and even
    then a variant can come back as ``audio``, so read whichever is present.
    """

    audio: AudioFile | None = None
    video: VideoFile | None = None

@dataclass(frozen=True)
class Span:
    """A stretch of the source video, in milliseconds from its start."""

    start_ms: int
    end_ms: int

@dataclass(frozen=True)
class Variant:
    index: int
    status: Literal["succeeded", "failed"] | str
    """
    Check this before reading ``files``. A variant the model produced but whose file could not be
    described is present as ``failed``, so an entry existing is not an entry you can use.
    """
    files: VariantFiles | None
    """None when ``status`` is ``failed``: a failed variant has no files rather than empty ones."""
    audible_spans: list[Span] | None = None
    """
    Where this variant's file is audible on the source video, in order. A sound separated from a
    mix comes back as long as the clip and silent wherever it does not play: place it as one clip
    per span, each cut from this same file. Empty when the file is silent throughout. None when the
    output is not a separated sound.
    """

@dataclass(frozen=True, kw_only=True)
class PlannedOutput:
    """
    Everything about an output that is knowable before any audio exists.

    ``category`` and the sound span default to None because a server that predates them omits
    them, and the caller should have one case to handle rather than two.
    """

    index: int
    type: OutputType | str
    label: str | None
    """A specific name when this output is one detected sound rather than a whole category."""
    start_ms: int | None
    """Where this belongs on the timeline, when the model placed it."""
    end_ms: int | None
    category: Literal["foreground", "background", "swoosh"] | str | None = None
    """The role a separated sound plays. None for anything that is not a separated sound."""
    sound_start_ms: int | None = None
    """
    Where the sound itself begins on the source video. ``start_ms`` and ``end_ms`` are the
    generated window, which reaches past the sound for lead-in and tail, so trim to this span.
    """
    sound_end_ms: int | None = None
    credits: int
    """This output's share of the debit, on the same requested-count basis as the job's."""
    variants_requested: int
    """
    How many alternatives were attempted. Do not compare it with ``len(variants)`` to detect a
    partial failure: a variant whose file could not be described is present as ``failed``.
    Read ``status`` instead.
    """

@dataclass(frozen=True, kw_only=True)
class Output(PlannedOutput):
    status: Literal["succeeded", "partially_succeeded", "failed"] | str
    gain_db: float | None
    generation_id: str | None
    """The stored generation behind this output. None when none was kept."""
    variants: list[Variant]

@dataclass(frozen=True)
class JobError:
    output_index: int | None
    variant_index: int | None
    code: ErrorCode | str
    message: str
    retryable: bool
    """
    Whether sending the same request again is worth trying. Published rather than inferred from
    a status code, which this error does not have: it arrives inside a successful poll.
    """

@dataclass(frozen=True)
class JobUrls:
    self: str

@dataclass(frozen=True)
class JobResult:
    outputs: list[Output]

@dataclass(frozen=True)
class Job:
    """
    A job, identical across all four collections except ``object``.

    One difference from the wire: text-to-sfx, extend and inpaint answer ``result.output`` while
    video-to-sfx answers ``result.outputs``. Both are read as ``result.outputs`` here, a list of
    one for the single-output collections, so one piece of code renders all four.
    """

    id: str
    object: JobObject | str
    status: JobStatus | str
    """Keep polling until :func:`is_job_final` says it is done."""
    model: str
    created_at: str
    completed_at: str | None
    """None while the job is queued or running, and on an ``expired`` job that never finished."""
    expires_at: str
    credits: int | None
    """
    What was actually debited. Billing is all-or-nothing on the variant count you REQUESTED, so a
    ``partially_succeeded`` job reports the full charge. None while unfinished, and on an
    organization key.
    """
    errors: list[JobError]
    urls: JobUrls
    result: JobResult | None
    """None until the job reaches a final state."""
    seed: int | None = None
    """The seed actually used, whether you sent one or the API chose it."""
    progress: float | None = None
    """
    Roughly how far along, as a fraction derived from elapsed time against ``estimated_ms``.
    None once the job is final.
    """
    estimated_ms: int | None = None
    """How long this job is expected to take from ``created_at``. Size your own timeout from it."""

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Preflight:
    credits: int
    """What this request costs if it succeeds. On an organization key this is the list price."""
    estimated_ms: int
    plan_id: str | None = None
    """
    Present only with ``outputs``. Send it back as ``plan`` on the create and detection is not
    repeated: the same parts are generated and billed from this quote.
    """
    plan_expires_at: str | None = None
    outputs: list[PlannedOutput] | None = None
    """What the create would produce. Present only when the request asks for separated stems."""
    credit_recovery: CreditRecovery | None = None
    """The same object a 402 carries. None on a key that is not metered."""

# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class LimitRange:
    """
    One published band. Every band uses the same names, and each publishes only the bounds that
    apply to it, so the rest stay None. A ``*_with_<control>`` bound REPLACES the plain one when
    that control is on rather than tightening it.
    """

    min: int | None = None
    max: int | None = None
    min_with_loop: int | None = None
    max_with_loop: int | None = None
    max_with_preserve_speech: int | None = None
    max_with_stereo: int | None = None
    """The stereo ceiling, only where the operation's ``channel_layouts`` lists ``stereo``."""

@dataclass(frozen=True)
class ModelOperationLimits:
    duration_ms: LimitRange | None = None
    prepend_duration_ms: LimitRange | None = None
    """Extend only. Absent on a model that cannot generate before your source."""
    append_duration_ms: LimitRange | None = None
    """Extend only. How much NEW audio may be added, which is also what the request is billed on."""
    region_start_ms: LimitRange | None = None
    """Inpaint only. The earliest the replaced section may start."""
    region_width_ms: LimitRange | None = None
    """Inpaint only. ``end_ms`` minus ``start_ms``, which is also what the request is billed on."""
    num_variants: LimitRange | None = None
    controls: list[str] | None = None
    """The controls this operation accepts."""
    channel_layouts: list[ChannelLayout | str] | None = None
    """
    The channel layouts this family returns for you: what ``output.channel_layout`` takes on it.
    A layout your account cannot ask for is left off. Absent means ``mono`` only.
    """
    default_channel_layout: ChannelLayout | str | None = None
    """
    The layout a request on this family runs in, and is billed at, when it leaves out
    ``output.channel_layout``. Published where ``channel_layouts`` is; absent means ``mono``.
    :func:`~mirelo.resolve_operation_bounds` sizes and prices a request without a layout for this
    one.
    """
    credits_per_second_with_stereo: float | None = None
    """
    What a stereo request on this family is billed at, in credits per second. Published where
    ``channel_layouts`` lists ``stereo``; where it is absent, as on a deployment that predates it,
    a stereo request is billed at the model's ``credits_per_second``.
    :func:`~mirelo.resolve_operation_bounds` picks the rate for the layout a request sends.
    """
    media: list[OutputMedia | str] | None = None
    """The ``output.media`` values this operation can deliver."""
    experimental: list[str] | None = None
    """Request fields this model treats as experimental on this operation, ex: ``input.prompt``."""

@dataclass(frozen=True)
class ModelAudio:
    sample_rate: int
    channels: int

@dataclass(frozen=True)
class Model:
    id: str
    status: Literal["preview", "general_availability", "deprecated"] | str
    audio: ModelAudio
    """The model's NATIVE format. A delivered file reports its own, so read that one."""
    max_prompt_chars: int
    max_negative_prompt_chars: int
    """0 means the model takes no negative prompt and refuses a request that sends one."""
    stems: list[str]
    controls: list[str]
    formats: list[str]
    """
    The ``output.format`` tokens this deployment will actually deliver, which is narrower than
    :data:`AudioFormat`. ``controls.multi_stem`` accepts ``wav`` alone whatever this says.
    """
    operations: dict[str, ModelOperationLimits]
    """
    Keyed by family. Every family the deployment sends is kept, including ones this SDK has no
    name for, so a model gaining an operation needs no SDK release to be discoverable.
    """
    credits_per_second: float
    """
    The base rate, to price a request offline:
    ``credits = ceil(billed_ms / 1000 * num_variants * credits_per_second)``, where ``billed_ms``
    is the NEW audio. ``preserve_speech`` can add a surcharge this does not cover; use preflight
    to budget one of those.

    A mono request's rate. A stereo one is billed at its operation's
    ``credits_per_second_with_stereo`` where that is published: read
    ``resolve_operation_bounds(...).credits_per_second``, which picks the rate for the layout the
    request sends.
    """
    release_date: str | None = None

# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Account:
    account_type: Literal["user", "organization"] | str
    id: str
    email: str | None
    """None when no user stands behind the key, as on an organization key. Not an empty string."""
    credits_available: int | None
    """
    The ledger balance. NOT what the next request may spend: compare a preflight's ``credits``
    against ``spend_capacity`` instead. None on unmetered plans.
    """
    spend_capacity: int | None
    """What a request may spend right now. None on unmetered plans."""
    recovery_action: CreditRecoveryAction | str | None
    recovery_url: str | None
    billing_mode: BillingMode | str
    provisioning_state: CreditProvisioningState | str
    provisioning_deadline: int | None
    """Unix epoch milliseconds when ``pending`` becomes ``stalled``; None once settled."""
    is_test_account: bool | None = None
    """
    Read from the ``Mirelo-Test-Account`` response header, not the body. None means the server
    did not answer, which is what an organization key gets. Treat None as unknown, not as False:
    overwriting a stored True with it would make a stale marker impossible to correct.
    """

# ---------------------------------------------------------------------------
# Response metadata
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class RateLimit:
    limit: int
    """The burst allowance. Larger than the sustained rate in ``policy``."""
    remaining: int
    reset_seconds: float
    """Seconds from now, not a Unix timestamp."""
    policy: str

@dataclass(frozen=True)
class Concurrency:
    limit: int
    """How many of your jobs may run at once."""
    current: int | None = None
    """How many are running now. None on routes that start no generation."""

@dataclass(frozen=True)
class ResponseMeta:
    """What a response said about itself, beyond its body."""

    status: int
    path: str
    """The request path, never the full URL: a signed query string must not reach a log."""
    version: str | None = None
    """The API behaviour this response was served under."""
    rate_limit: RateLimit | None = None
    concurrency: Concurrency | None = None
    retry_after_seconds: float | None = None
    """
    When to ask again. The server caps it, so it is not how long the job has left; size a
    timeout off ``estimated_ms`` instead.
    """
    idempotent_replayed: bool = False
    """True only when this response replayed earlier work under an idempotency key."""
    test_account: bool | None = None
    trace_id: str | None = None
