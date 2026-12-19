# mirelo

Official Python SDK for the [Mirelo](https://mirelo.dev) API.

One collection per feature. Every generation is a collection on the client (`client.text_to_sfx`, `client.extend`) with the same three methods, and which API version answers a feature is the SDK's business rather than yours.

Sync and async clients with the same surface, built on [`httpx`](https://www.python-httpx.org). Python 3.11 or later.

**API reference:** [mirelo.dev/api-docs](https://mirelo.dev/api-docs)

## Installation

```bash
pip install mirelo-sdk
```

## Quick start

```python
import uuid

from mirelo import Media, MireloClient, MireloError, VideoInput, VideoToSfxParams

with MireloClient("sk-your-key") as client:
    params = VideoToSfxParams(
        model="sfx-1.6",  # required; client.models() lists what is available
        duration_ms=4000,
        num_variants=2,
        input=VideoInput(video=Media.from_url("https://example.com/clip.mp4")),
    )

    try:
        # What it costs, whether the account can fund it, and how long it should take.
        quote = client.video_to_sfx.preflight(params)
        print(quote.credits, quote.estimated_ms)

        # Pass an idempotency key so a retried create cannot start, or charge for, a second job.
        handle = client.video_to_sfx.create(params, idempotency_key=str(uuid.uuid4()))

        job = handle.wait(on_poll=lambda j, meta: print(j.status, j.progress))

        for output in job.result.outputs if job.result else []:
            for variant in output.variants:
                if variant.status != "succeeded":
                    continue  # a failed variant has files=None
                audio = variant.files.audio if variant.files else None
                if audio:
                    print(audio.url, audio.format, audio.sample_rate, audio.duration_ms)
    except MireloError as e:
        print(f"{e.code} ({e.http_status}): {e.message}")
```

### Async

`AsyncMireloClient` has the same options and methods, awaited:

```python
from mirelo import AsyncMireloClient, TextInput, TextToSfxParams

async with AsyncMireloClient("sk-your-key") as client:
    params = TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="rain on a tin roof"))
    handle = await client.text_to_sfx.create(params)
    job = await handle.wait()
```

`wait(timeout_s=...)` is a hard limit here, even on a poll that has stalled. Cancelling the task stops the wait as usual; the job itself keeps running on the server.

## Client options

```python
client = MireloClient(
    "sk-your-key",
    host="api.mirelo.dev",  # default
    base_url=None,  # the whole base URL, ex: "https://api.mirelo.dev"; wins over host
    timeout_s=600,  # default: 10 minutes
    retries=3,  # default: 0 (off); only retries 5xx and requests that got no answer
    backoff_s=1.0,  # retry n waits backoff_s * 2 ** (n - 1): 1 s, 2 s, 4 s, ...
    extra_headers=None,  # sent on every API request
)
```

Versions up to 2.0.0 call `api.mirelo.ai` by default; on those, pass `host="api.mirelo.dev"`. It is the same API, with the same accounts, API keys and jobs. If your network or app only allows listed hosts, add `api.mirelo.dev`.

On `MireloClient`, `timeout_s` applies to each phase of a request (connecting, sending, and each read) rather than to the request as a whole. On `AsyncMireloClient` it is a hard limit on the whole request.

A retry waits the server's `Retry-After` when it names one. A create is retried only when it carries an `idempotency_key`: without one, a retry after a lost response would start a second job. Use the client as a context manager, or call `close()` (`aclose()` on the async client). Proxies are read from the usual `HTTPS_PROXY` / `NO_PROXY` environment variables.

## Features

| Collection            | What it does                                                   |
| --------------------- | -------------------------------------------------------------- |
| `client.text_to_sfx`  | SFX from a prompt                                              |
| `client.video_to_sfx` | SFX from a clip, preserved speech and separated stems included |
| `client.extend`       | More audio after your own, optionally following a clip         |
| `client.inpaint`      | A section of your audio replaced, the rest returned untouched  |

Everything that is not a generation hangs off the client directly: `me()`, `models()`, `model(model_id)` and `create_asset(content_type)`.

## Generating

Each collection has `preflight`, `create` and `get`, and `preflight` and `create` take the same params, so quoting a request means building it once. The nesting is the API's own: `input`, `controls`, `output`, because `controls` is the block `GET /v3/models` lists per operation.

```python
from mirelo import LoopControls, TextInput, TextOutput, TextToSfxParams

handle = client.text_to_sfx.create(
    TextToSfxParams(
        model="sfx-1.6",
        duration_ms=4000,
        num_variants=2,
        input=TextInput(prompt="a wooden door creaking open in a stone corridor"),
        controls=LoopControls(loop=True),
        output=TextOutput(format="wav"),
    )
)

handle.id  # the job id, which is what a later get() reads
handle.job.estimated_ms  # size your own progress display from this
handle.concurrency  # your in-flight jobs and the ceiling they count against
```

The params are frozen dataclasses: `TextToSfxParams`, `VideoToSfxParams`, `ExtendParams` and `InpaintParams`, with the blocks `TextInput`, `VideoInput`, `EditInput`, `LoopControls`, `VideoControls`, `TextOutput`, `VideoOutput`, `AudioOutput` and `Region`.

Only what you set is sent. A field left as `None` is left out of the request. Every optional field has a server-side default, and the idempotency fingerprint is taken over the body **as sent**, so filling in a default locally would make two identical calls hash differently the day that default changed.

### Multi-stem generation

Set `controls=VideoControls(multi_stem=True)` to detect sound events and generate an independent clip for each. Preflight runs the detection and returns the plan to create the job with:

```python
import dataclasses

from mirelo import Media, VideoControls, VideoInput, VideoToSfxParams

params = VideoToSfxParams(
    model="sfx-1.6",
    duration_ms=4000,
    input=VideoInput(video=Media.from_url("https://example.com/clip.mp4")),
    controls=VideoControls(multi_stem=True),
)
quote = client.video_to_sfx.preflight(params)
if quote.plan_id and quote.outputs:
    handle = client.video_to_sfx.create(dataclasses.replace(params, plan=quote.plan_id))
    job = handle.wait()
    # Read job.status and job.result.outputs before using the generated clips.
```

This mode requires WAV output and a zero start offset. Leave out `input.prompt` and `seed`: the planner supplies each sound's prompt and generation chooses the seeds. It cannot be combined with `preserve_speech`. `num_variants` applies to every detected sound.

An idempotent retry must resend the original params with the original key.

### Video back instead of audio

On a model whose `operations["video-to-sfx"].media` lists `video`, set `output=VideoOutput(media="video")` to get your clip's window back as an MP4 with the generated sound in place of its soundtrack. Leave `format` out, since it names an audio container. Each variant then has `files.video` instead of `files.audio`, but a variant can still come back as audio when the sound could not be put onto the clip, so read whichever is present.

### Stereo

On a model whose `operations[family].channel_layouts` lists `stereo`, set `channel_layout="stereo"` in `TextOutput` (text-to-sfx) or `VideoOutput` (video-to-sfx). On video-to-sfx, stereo places what is on screen left or right. A request that leaves the layout out runs in the operation's `default_channel_layout`, which is stereo on some models and billed at the stereo rate, so name the layout when the price matters. Stereo can have its own ceiling (`duration_ms.max_with_stereo`) and rate (`credits_per_second_with_stereo`); `resolve_operation_bounds(model, family, channel_layout=...)` returns both for the layout you pass, and for the operation's default when you pass none.

### Negative prompts

`negative_prompt` on `TextInput` and `VideoInput` lists sounds you would rather not hear. A model takes one only when its `max_negative_prompt_chars` is above 0; otherwise the request is refused with `capability_unsupported`. A model can list it in `operations[family].experimental`, which means it steers the result without guaranteeing it.

### Following a job

`wait()` returns the job for **every** final status, `failed` included, rather than raising. A job can finish `partially_succeeded` with some variants usable and some not, so read `job.status`, then each output's, then each variant's. `job.errors` names the `output_index` / `variant_index` behind each failure and whether a retry is worth making. Transport failures still raise.

What `wait()` does raise is this client running out of patience: a `MireloError` with code `timeout` once `timeout_s` passes (by default three times the job's `estimated_ms`, and at least five minutes). That does not mean the job stopped. It is probably still running and the handle still has its id, so poll again rather than creating a second one. `generation_timeout`, the code that does mean the generation died, only ever comes from the server.

`handle.poll()` reads the job once. `create`, `get` and `poll` accept `wait_seconds`, which holds the request open server-side while the job runs, so a short job comes back finished on the same round trip. The API publishes the range it accepts and rejects anything outside it rather than clamping.

### Media

One class for audio and video, since the API references both the same way.

```python
Media.from_url("https://example.com/clip.mp4")  # no upload; the API's size limit still applies
Media.from_bytes(data, "video/mp4")  # uploaded once, on first use
Media.from_asset_id("asset-id")  # an upload you handled yourself
```

`from_bytes` mints a ticket with `POST /v3/assets` and sends the file as a multipart POST, with every signed field ahead of the file part and no `Authorization` header. The asset id is cached on the instance per client, so passing one `Media` to a preflight and then to a create uploads it once, and concurrent requests share the one upload. `content_type` is required: it is signed into the upload policy, so a wrong guess is refused by storage.

### Models

`client.models()` is the runtime registry: duration bands, loop floors, region bounds, variant ceilings, prompt length and the controls each operation accepts. Read limits from here rather than hardcoding them; a hardcoded constant rejects requests the API would accept.

```python
model = client.models()[0]
model.operations["extend"].append_duration_ms  # LimitRange(min=..., min_with_loop=..., max=...)
model.formats  # the format tokens this deployment will actually deliver
model.credits_per_second  # price a request offline
```

`resolve_operation_bounds` does the reading for you. It picks the family's band (`duration_ms`, `append_duration_ms` or `region_width_ms`, which all mean the new audio the request is billed on) and applies the bounds for the controls you are about to send. A `*_with_<control>` bound replaces the plain one rather than tightening it, so loop raises the text-to-sfx ceiling tenfold while leaving extend's alone.

```python
from mirelo import resolve_operation_bounds

bounds = resolve_operation_bounds(model, "text-to-sfx", loop=True)
bounds.new_audio_ms  # MsRange(min_ms=..., max_ms=...) for a looping request
bounds.variants  # how many alternatives you may ask for
bounds.controls  # what THIS operation accepts, not what the model does
```

`None` means there is nothing to draw a form from: the model does not serve that operation, or it published no usable band. Show that rather than falling back to a hardcoded guess.

### Account

```python
me = client.me()
me.email  # None on an organization key
me.spend_capacity  # what the next request may spend; compare a preflight's credits against this
me.is_test_account  # True, False, or None when the server did not answer
```

`is_test_account` comes from the `Mirelo-Test-Account` response header. `None` is not `False`: do not overwrite a stored marker with it.

## Errors

Every failure the SDK raises is a `MireloError`.

```python
import time

from mirelo import MireloError, is_concurrency_limit

try:
    client.text_to_sfx.create(params)
except MireloError as e:
    e.code  # "capability_unsupported", "insufficient_credits", ...
    e.http_status  # 0 when the request got no answer
    e.param  # the field to blame, ex: "output.format"
    e.retryable  # as the server judged it; not inferable from the status
    e.request_id  # quote this if it persists
    e.recovery  # shortfall and the one step to fix it, on a 402
    e.rate_limit  # RateLimit(limit, remaining, reset_seconds, policy)
    e.concurrency  # Concurrency(limit, current)
    e.retry_after_seconds
    # Two different 429s: the request-rate limiter, and the in-flight job ceiling.
    if is_concurrency_limit(e):
        time.sleep(e.retry_after_seconds or 10)
```

Only so many of your jobs may run at once, and the ceiling comes back on every response as `concurrency.limit` rather than being something to hardcode. `handle.concurrency` and `handle.rate_limit` carry the same allowances from a successful response, so a client can stay under the ceiling rather than discover it.

Enum-like fields (`code`, `status`, `type`, ...) are typed as `Literal[...] | str`. The API can add a value before this SDK knows it, and an unknown value is kept as the string it arrived as rather than rejected.

## Usage telemetry

Every API request sends `x-client: mirelo-sdk-python/<version>`, so Mirelo can tell which SDK and which version made it. The header carries nothing else. You can send your own value instead in `extra_headers` (the name is matched case-insensitively); only yours is sent, and those requests count as your app rather than as SDK use:

```python
MireloClient("sk-your-key", extra_headers={"x-client": "my-app/1.4.0"})
```

Uploads go straight to storage and carry no `x-client`.

## Upgrading from 1.x

1.x calls the v2 API and 2.x calls v3. Your API key works with both, but every call changes shape:

- **One collection per feature.** `client.text_to_sfx("prompt", duration_ms=...)` and `client.video_to_sfx(video, ...)` become `client.text_to_sfx.create(params)` and `client.video_to_sfx.create(params)`, next to `preflight` and `get`. `extend_audio` and `extend_audio_with_video` are now `client.extend`, and `inpaint_audio` and `inpaint_audio_with_video` are `client.inpaint`, with the clip as `input.video`.
- **Parameters are dataclasses.** Each collection takes its own params class, ex: `TextToSfxParams(model="sfx-1.6", duration_ms=4000, input=TextInput(prompt="..."))`.
- **`model` replaces `version`.** Every request names a model. `client.models()` lists them with their limits.
- **Media.** `Video.from_url` and `Video.from_bytes` become `Media.from_url`, `Media.from_bytes` or `Media.from_asset_id`, passed inside `input`.
- **Jobs.** `req.submit_job()` then `job.wait()` becomes `create()` then `handle.wait()`. `wait()` returns the job whatever its final status instead of raising on failure, and a finished job lists its files per output and variant, with format, sample rate and duration, in place of `result_urls`.
