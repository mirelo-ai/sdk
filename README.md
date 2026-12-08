# Mirelo SDK

Official SDKs for the [Mirelo](https://mirelo.ai) API — generate sound effects from text or video using AI.

Get an API key at [mirelo.ai](https://mirelo.ai).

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
from mirelo import MireloClient, Video, MireloError

with MireloClient("sk-your-key") as client:
    video = Video.from_url("https://example.com/clip.mp4")
    req = client.video_to_sfx(video, duration_ms=5000)

    try:
        job = req.submit_job()
        result = job.wait()
        print(result.result_urls)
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
- API reference: [api.mirelo.ai/docs](https://api.mirelo.ai/docs)

## License

MIT — [Mirelo AI GmbH](https://mirelo.ai)
