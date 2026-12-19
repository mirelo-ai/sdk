# Mirelo SDK

Official SDKs for the [Mirelo](https://mirelo.dev) API — generate sound effects from text or video using AI.

Get an API key at [mirelo.dev](https://mirelo.dev).

## Packages

| Package | Install | Docs |
|---------|---------|------|
| Node.js / TypeScript | `npm install @mirelo/sdk` | [node/](node/) |
| Python | `pip install mirelo-sdk` | [python/](python/) |

## Quick start — Node.js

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

## Quick start — Python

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

## Features

- **Text to sound effects** — describe a sound, get audio
- **Video to sound effects** — generate sounds that match what's on screen
- Sync and async (job-based) generation modes
- Preflight check to estimate credits and time before generating
- Retry logic with exponential backoff
- Works in Node.js, browsers, Deno, Bun, and Adobe UXP (Node SDK)
- Sync and async Python clients via `httpx`

## Documentation

- Full Node.js SDK docs: [node/README.md](node/README.md)
- Full Python SDK docs: [python/README.md](python/README.md)
- API reference: [mirelo.dev/api-docs](https://mirelo.dev/api-docs)

## License

MIT — [Mirelo AI GmbH](https://mirelo.dev)
