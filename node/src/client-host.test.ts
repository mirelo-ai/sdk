import { afterEach, expect, test, vi } from "vitest";

import { MireloClient, type MireloClientOptions } from "./client.js";

/** The URL `me()` is sent to by a client built with these options. */
async function urlCalled(options?: MireloClientOptions): Promise<string> {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL): Promise<Response> => {
      urls.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(
        new Response(JSON.stringify({ account_type: "user", id: "user_1", credits_available: 0 })),
      );
    }),
  );
  await new MireloClient("sk-test", options).me();
  expect(urls).toHaveLength(1);
  return urls[0] ?? "";
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("calls the default host when the caller names none", async () => {
  expect(await urlCalled()).toBe("https://api.mirelo.dev/v3/me");
});

test("calls the host the caller names, and a whole base URL over that", async () => {
  expect(await urlCalled({ host: "api.example.org" })).toBe("https://api.example.org/v3/me");
  expect(await urlCalled({ host: "ignored", baseUrl: "http://localhost:9" })).toBe(
    "http://localhost:9/v3/me",
  );
});
