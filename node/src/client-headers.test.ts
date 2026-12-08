import { readFileSync } from "node:fs";

import { afterEach, describe, expect, test, vi } from "vitest";

import { MireloClient, type MireloClientOptions } from "./client.js";
import { SDK_VERSION } from "./version.js";

const ACCOUNT_BODY = {
  account_type: "user",
  id: "user_1",
  email: "someone@example.com",
  credits_available: 100,
};

/** Calls `me()` once and returns the headers that request went out with. */
async function headersSent(options: MireloClientOptions = {}): Promise<Headers> {
  let sent: Headers | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent = new Headers(init?.headers);
      return Promise.resolve(
        new Response(JSON.stringify(ACCOUNT_BODY), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }),
  );
  await new MireloClient("sk-test", options).me();
  if (sent === undefined) throw new Error("me() sent no request");
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("x-client", () => {
  test("names the SDK and its version when the caller names no client", async () => {
    const headers = await headersSent();
    expect(headers.get("x-client")).toBe(`mirelo-sdk-node/${SDK_VERSION}`);
  });

  test("keeps the default alongside other extra headers", async () => {
    const headers = await headersSent({ extraHeaders: { "x-request-id": "req_1" } });
    expect(headers.get("x-client")).toBe(`mirelo-sdk-node/${SDK_VERSION}`);
    expect(headers.get("x-request-id")).toBe("req_1");
  });

  test("sends only the caller's own value when they name a client", async () => {
    const headers = await headersSent({ extraHeaders: { "x-client": "Test Plugin v1.0" } });
    expect(headers.get("x-client")).toBe("Test Plugin v1.0");
  });

  test("treats the header name case-insensitively", async () => {
    // A second spelling would not replace the default; fetch would join the two into one value.
    const headers = await headersSent({ extraHeaders: { "X-Client": "Test Plugin v1.0" } });
    expect(headers.get("x-client")).toBe("Test Plugin v1.0");
  });
});

test("SDK_VERSION matches package.json", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  expect(SDK_VERSION).toBe(manifest.version);
});
