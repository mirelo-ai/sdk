"""
Official Python SDK for the Mirelo API.

::

    from mirelo import MireloClient, Media, VideoInput, VideoToSfxParams

    with MireloClient("sk-...") as client:
        params = VideoToSfxParams(
            model="sfx-1.6",
            duration_ms=4000,
            input=VideoInput(video=Media.from_url("https://example.com/clip.mp4")),
        )
        job = client.video_to_sfx.create(params).wait()
"""

from ._version import __version__
from .bounds import CountRange, MsRange, OperationBounds, resolve_operation_bounds
from .client import AsyncMireloClient, MireloClient
from .collection import AsyncCollection, Collection
from .errors import MireloError, is_concurrency_limit
from .jobs import AsyncJobHandle, JobHandle
from .media import Media
from .params import (
    AudioOutput,
    TextOutput,
    EditInput,
    ExtendParams,
    InpaintParams,
    LoopControls,
    Region,
    TextInput,
    TextToSfxParams,
    VideoControls,
    VideoInput,
    VideoOutput,
    VideoToSfxParams,
)
from .types import (
    Account,
    AnyErrorCode,
    AssetTicket,
    AudioFile,
    AudioFormat,
    BillingMode,
    ClientErrorCode,
    Concurrency,
    CreditProvisioningState,
    CreditRecovery,
    CreditRecoveryAction,
    ErrorCode,
    Job,
    JobError,
    JobObject,
    JobResult,
    JobStatus,
    JobUrls,
    LimitRange,
    Model,
    ModelAudio,
    ModelOperationLimits,
    OperationFamily,
    Output,
    OutputMedia,
    ChannelLayout,
    OutputType,
    PlannedOutput,
    Preflight,
    RateLimit,
    ResponseMeta,
    Span,
    Variant,
    VariantFiles,
    VideoFile,
    is_job_final,
)

__all__ = [
    "__version__",
    # Client
    "MireloClient",
    "AsyncMireloClient",
    "Collection",
    "AsyncCollection",
    "JobHandle",
    "AsyncJobHandle",
    "Media",
    "resolve_operation_bounds",
    "is_job_final",
    # Errors
    "MireloError",
    "is_concurrency_limit",
    # Requests
    "TextToSfxParams",
    "VideoToSfxParams",
    "ExtendParams",
    "InpaintParams",
    "TextInput",
    "VideoInput",
    "EditInput",
    "LoopControls",
    "VideoControls",
    "AudioOutput",
    "TextOutput",
    "VideoOutput",
    "Region",
    # Results
    "Job",
    "JobResult",
    "JobUrls",
    "JobError",
    "Output",
    "PlannedOutput",
    "Variant",
    "Span",
    "VariantFiles",
    "AudioFile",
    "VideoFile",
    "Preflight",
    "CreditRecovery",
    "Model",
    "ModelAudio",
    "ModelOperationLimits",
    "LimitRange",
    "Account",
    "AssetTicket",
    "RateLimit",
    "Concurrency",
    "ResponseMeta",
    "OperationBounds",
    "MsRange",
    "CountRange",
    # Enumerations
    "AudioFormat",
    "OutputType",
    "OutputMedia",
    "ChannelLayout",
    "JobStatus",
    "JobObject",
    "OperationFamily",
    "ErrorCode",
    "ClientErrorCode",
    "AnyErrorCode",
    "CreditRecoveryAction",
    "CreditProvisioningState",
    "BillingMode",
]
