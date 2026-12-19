# mirelo

Official JavaScript/TypeScript SDK for the [Mirelo](https://mirelo.dev) API.

One function per feature. Every generation is a collection on the client — `client.textToSfx`, `client.extend` — with the same three verbs, and which API version answers a feature is the SDK's business rather than yours.

Works in any environment that supports `fetch` and `Uint8Array`: Node.js, browsers, Adobe UXP, Deno, Bun, and more — no Node.js-specific APIs are used.

**API reference:** [mirelo.dev/api-docs](https://mirelo.dev/api-docs)

## Installation

```bash
npm install @mirelo/sdk
# or
bun add @mirelo/sdk
```

## Quick start

```typescript
import { MireloClient, Media, MireloError } from "@mirelo/sdk";

const client = new MireloClient("sk-your-key");

const params = {
  model: "sfx-1.6", // required; GET /v3/models lists what is available
  durationMs: 4000,
  numVariants: 2,
  input: { video: Media.fromUrl("https://example.com/clip.mp4") },
};

try {
  // What it costs, whether the account can fund it, and how long it should take.
  const quote = await client.videoToSfx.preflight(params);
  console.log(quote.credits, quote.estimatedMs);

  // Pass an idempotency key so a retried create cannot start — or charge for — a second job.
  const handle = await client.videoToSfx.create(params, {
    idempotencyKey: crypto.randomUUID(),
  });

  const job = await handle.wait({ onPoll: (j) => console.log(j.status, j.progress) });

  for (const output of job.result?.outputs ?? []) {
    for (const variant of output.variants) {
      if (variant.status !== "succeeded") continue; // a failed variant has files: null
      const audio = variant.files?.audio;
      if (audio) console.log(audio.url, audio.format, audio.sampleRate, audio.durationMs);
    }
  }
} catch (e) {
  if (e instanceof MireloError) {
    console.error(`${e.code} (${e.httpStatus}): ${e.message}`);
  }
}
```

## Client options

```typescript
const client = new MireloClient("sk-your-key", {
  host: "api.mirelo.dev", // default
  timeoutMs: 600_000, // default: 10 minutes, applied to every request
  retries: 3, // default: 0 (disabled); only retries non-4xx API errors (media uploads: see Media)
  backoffMs: 1_000, // base for exponential backoff: backoffMs * 2^attempt
});
```

Versions up to 2.0.0 call `api.mirelo.ai` by default; on those, pass `host: "api.mirelo.dev"`. It is the same API, with the same accounts, API keys and jobs. If your network or app only allows listed hosts, add `api.mirelo.dev`.

### Usage telemetry

Every request carries `x-client: mirelo-sdk-node/<version>`, so we can see how many integrations use the SDK and which versions they run. It identifies the SDK and its version and nothing else. You can send your own value instead as an extra header; requests sent that way count as your app rather than as SDK use:

```typescript
new MireloClient("sk-your-key", { extraHeaders: { "x-client": "my-app/1.2.0" } });
```

## Features

| Collection          | What it does                                                   |
| ------------------- | -------------------------------------------------------------- |
| `client.textToSfx`  | SFX from a prompt                                              |
| `client.videoToSfx` | SFX from a clip, `preserveSpeech` and separated stems included |
| `client.extend`     | More audio after your own, optionally following a clip         |
| `client.inpaint`    | A section of your audio replaced, the rest returned untouched  |

Everything that is not a generation hangs off the client directly: `me()`, `models()`, `model(id)` and `createAsset(contentType)`.

## Generating

Each collection has `preflight`, `create` and `get`, and they take the same body — so quoting a request means building it once. The nesting is the API's own: `input`, `controls`, `output`, because `controls` is the block `GET /v3/models` enumerates per operation.

```typescript
const handle = await client.textToSfx.create({
  model: "sfx-1.6",
  durationMs: 4000,
  numVariants: 2,
  input: { prompt: "a wooden door creaking open in a stone corridor" },
  controls: { loop: true },
  output: { format: "wav" },
});

handle.id; // the job id, which is what a later `get` reads
handle.job.estimatedMs; // size your own progress display from this
handle.concurrency; // your in-flight jobs and the ceiling they count against
```

Only what you set is sent. Every optional field has a server-side default, and the idempotency fingerprint is taken over the body **as sent**, so filling in a default locally would make two identical calls hash differently the day that default changed.

### Multi-stem generation

Set `controls.multiStem` to detect sound events and generate an independent clip for each.
The SDK sends this as `controls.multi_stem`. Preflight performs analysis and returns the
plan to use when creating the job:

```typescript
const params = {
  model: "sfx-1.6",
  durationMs: 4000,
  input: { video: Media.fromUrl("https://example.com/clip.mp4") },
  controls: { multiStem: true },
};
const quote = await client.videoToSfx.preflight(params);
if (quote.planId && quote.outputs?.length) {
  const handle = await client.videoToSfx.create({ ...params, plan: quote.planId });
  const job = await handle.wait();
  // Read job.status and result.outputs before using the generated clips.
}
```

This mode requires WAV output and zero start offset. Omit `input.prompt` and `seed`;
the planner supplies each sound's prompt and generation chooses the seeds. It cannot
be combined with `preserveSpeech`. `numVariants` applies to every detected sound.

Idempotent retries must resend the original body with the original key.

### Video back instead of audio

On a model whose `operations["video-to-sfx"].media` lists `video`, set `output.media: "video"` to get your clip's window back as an MP4 with the generated sound in place of its soundtrack. Leave `output.format` out, since it names an audio container. Each variant then has `files.video` instead of `files.audio`, but a variant can still come back as audio when the sound could not be put onto the clip, so read whichever is present.

### Stereo

On a model whose `operations[family].channelLayouts` lists `stereo`, set `output.channelLayout: "stereo"` on text-to-sfx or video-to-sfx. On video-to-sfx, stereo places what is on screen left or right. A request that leaves the layout out runs in the operation's `defaultChannelLayout`, which is stereo on some models and billed at the stereo rate, so name the layout when the price matters. Stereo can have its own ceiling (`durationMs.maxWithStereo`) and rate (`creditsPerSecondWithStereo`); `resolveOperationBounds(model, family, { channelLayout })` returns both for the layout you pass, and for the operation's default when you pass none.

### Negative prompts

`input.negativePrompt` on text-to-sfx and video-to-sfx lists sounds you would rather not hear. A model takes one only when its `maxNegativePromptChars` is above 0; otherwise the request is refused with `capability_unsupported`. A model can list it in `operations[family].experimental`, which means it steers the result without guaranteeing it.

### Following a job

`wait()` returns the job for **every** final status, `failed` included, rather than throwing — a job can finish `partially_succeeded` with some variants usable and some not, so read `job.status`, then each output's, then each variant's. `job.errors` names the `outputIndex` / `variantIndex` behind each failure and whether a retry is worth making. Transport failures still throw.

What `wait()` does throw is this client running out of patience: `timeout` when its deadline passes, `aborted` when your signal fires. Neither means the job stopped. It is probably still running and the handle still has its id, so poll again rather than creating a second one — `generation_timeout`, the code that does mean the generation died, only ever comes from the server.

Both `create` and `get` accept `waitSeconds`, which holds the request open server-side while the job runs, so a short job comes back finished on the same round trip. The API publishes the range it accepts and rejects anything outside it rather than clamping.

### Reporting which take was kept

When your app shows the takes to a person, tell Mirelo which ones they heard and which one they kept. It is how Mirelo learns which takes people prefer.

```typescript
await client.videoToSfx.reportOutcome(job.id, {
  takes: [{ index: 0, heard: [{ startMs: 0, endMs: 2400 }] }],
  keptIndex: 0, // placed, inserted or downloaded
  previousJobId, // the job this one replaced, if they regenerated
});
```

Send everything heard so far each time; a part sent twice counts once. `textToSfx` takes the same report.

### Media

One class for audio and video, since the API references both the same way.

```typescript
Media.fromUrl("https://example.com/clip.mp4"); // no upload; the API's size limit still applies
Media.fromBytes(bytes, "video/mp4"); // uploaded once, on first use
Media.fromAssetId("asset-id"); // an upload you handled yourself
```

`fromBytes` mints a ticket with `POST /v3/assets` and sends the file as a multipart POST, with every signed field ahead of the file part. The asset id is cached on the instance, so passing one `Media` to a preflight and then to a create uploads it once. `contentType` is required: it is signed into the upload policy, so a wrong guess is refused by storage.

An empty file is refused before anything is sent. When storage refuses the upload, the error message carries its error code (`Upload failed: 400 RequestTimeout`).

Some failures are resent with the same signed form, up to twice, whatever the client's `retries` option says (so also with `retries: 0`):

- `RequestTimeout` and `IncompleteBody`: the bytes did not all arrive.
- A storage 5xx: a temporary failure, and whether anything was written is unknown.
- A connection that failed before storage answered (`temporarily_unavailable`, `httpStatus` 0). The error keeps the runtime's own failure as its `cause`.

Replaying the same form is what makes this safe: it names one key, so a resend can only overwrite what a refused attempt may have left, and nothing reads the asset before the upload succeeds. All attempts share the client's `timeoutMs`, counted from the first, so a refusal that arrives late ends the upload rather than starting another full transfer. Every other refusal is not resent. On an upload failure, `retryable: true` means a fresh upload may help: trying again yourself mints a new ticket and sends the whole file. It does not mean the resends ran, since a refusal that arrives too close to the deadline, or the SDK's own timeout, sets it before any resend.

### Models

`GET /v3/models` is the runtime registry — duration bands, loop floors, region bounds, variant ceilings, prompt length and the controls each operation accepts. Read limits from here rather than hardcoding them; a compiled constant rejects requests the API would accept.

```typescript
const [model] = await client.models();
model.operations["extend"]?.appendDurationMs; // { min, minWithLoop, max }
model.formats; // the format tokens this deployment will actually deliver
model.creditsPerSecond; // price a request offline
```

`resolveOperationBounds` does the reading for you: it picks the family's band — `durationMs`, `appendDurationMs` or `regionWidthMs`, which all mean the new audio the request is billed on — and applies the bounds for the controls you are about to send. A `*_with_<control>` bound replaces the plain one rather than tightening it, so loop raises the text-to-sfx ceiling tenfold while leaving extend's alone.

```typescript
const bounds = resolveOperationBounds(model, "text-to-sfx", { loop: true });
bounds?.newAudioMs; // { minMs, maxMs } for a looping request
bounds?.variants; // how many alternatives you may ask for
bounds?.controls; // what THIS operation accepts, not what the model does
```

`undefined` means there is nothing to draw a form from — the model does not serve that operation, or it published no usable band. Show that rather than falling back to a compiled guess.

### Account

```typescript
const me = await client.me();
me.email; // null on an organization key — nullable, not absent
me.spendCapacity; // what the next request may spend; compare a preflight `credits` against this
me.isTestAccount; // tri-state: undefined means the server did not answer
```

`isTestAccount` comes from the `Mirelo-Test-Account` response header. Undefined is not `false` — do not overwrite a persisted marker with it.

## Errors

`MireloResponseError` extends `MireloError`, so one `catch` covers every failure the SDK raises.

```typescript
import { MireloError, MireloResponseError, isConcurrencyLimit } from "@mirelo/sdk";

try {
  await client.textToSfx.create(params);
} catch (e) {
  if (e instanceof MireloResponseError) {
    e.code; // "capability_unsupported", "insufficient_credits", …
    e.param; // the field to blame, ex: "output.format"
    e.retryable; // as the server judged it — not inferable from the status; on a media upload, true means a fresh upload (new ticket, whole file) may help
    e.requestId; // quote this if it persists
    e.recovery; // shortfall and the one step to fix it, on a 402
    e.rateLimit; // { limit, remaining, resetSeconds, policy }
    e.concurrency; // { limit, current }
    e.retryAfterSeconds;
  } else if (e instanceof MireloError) {
    e.code; // e.g. "insufficient_credits", "timeout", "network_error"
    e.httpStatus;
    e.recovery;
  }
  // Two different 429s: the request-rate limiter, and the in-flight job ceiling.
  if (isConcurrencyLimit(e)) await sleep((e.retryAfterSeconds ?? 10) * 1000);
}
```

Only so many of your jobs may run at once, and the ceiling comes back on every response as `concurrency.limit` rather than being something to hardcode. `handle.concurrency` and `handle.rateLimit` carry the same allowances from a successful response, so a client can stay under the ceiling rather than discover it.

## Upgrading from 1.x

1.x calls the v2 API and 2.x calls v3. Your API key works with both, but every call changes shape:

- **One collection per feature.** `client.textToSfx(params)` and `client.videoToSfx(video, params)` become `client.textToSfx.create(params)` and `client.videoToSfx.create(params)`, next to `preflight` and `get`. `extendAudio` and `extendAudioWithVideo` are now `client.extend`, and `inpaintAudio` and `inpaintAudioWithVideo` are `client.inpaint`, with the clip as `input.video`.
- **`model` replaces the version.** Every request names a model, ex: `"sfx-1.6"`. `client.models()` lists them with their limits.
- **Prompts and media go in `input`.** `Video.fromUrl` and `Audio.fromUrl` become `Media.fromUrl`, `Media.fromBytes` or `Media.fromAssetId`, passed as `input.video` or `input.audio`, and the prompt is `input.prompt`.
- **Jobs.** `req.submitJob()` then `job.wait()` becomes `create()` then `handle.wait()`. `wait()` returns the job whatever its final status instead of throwing on failure, and a finished job lists its files per output and variant, with format, sample rate and duration, in place of `resultUrls`.
