/**
 * GET /api/alexa/auth hands a read-write API key to redirect_uri, so the
 * allowlist must match the parsed origin exactly. A string prefix let
 * attacker hosts that merely start with an Amazon origin through.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/api-keys", () => ({ createApiKey: vi.fn() }));

import { auth } from "@/lib/auth";
import { createApiKey } from "@/lib/api-keys";
import { GET } from "@/app/api/alexa/auth/route";

function call(redirectUri: string) {
  const qs = new URLSearchParams({ response_type: "token", redirect_uri: redirectUri, state: "s1" });
  return GET(new NextRequest(`http://localhost/api/alexa/auth?${qs}`));
}

describe("GET /api/alexa/auth redirect_uri allowlist", () => {
  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1" } } as never);
    vi.mocked(createApiKey).mockReset().mockResolvedValue({ plaintext: "momo_live_secret" } as never);
  });

  it.each([
    "https://layla.amazon.com.evil.tld/api/skill/link/X",
    "https://layla.amazon.com@evil.tld/api/skill/link/X",
    "https://layla.amazon.com:8443/api/skill/link/X",
    "http://layla.amazon.com/api/skill/link/X",
    "not a url",
  ])("refuses %s without issuing a key", async (uri) => {
    const res = await call(uri);
    expect(res.status).toBe(400);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("redirects a real Alexa callback with the token in the fragment", async () => {
    const res = await call("https://layla.amazon.com/api/skill/link/M2XXXX");
    expect(res.status).toBe(307);
    const location = res.headers.get("location") ?? "";
    expect(new URL(location).host).toBe("layla.amazon.com");
    expect(location).toContain("#access_token=momo_live_secret");
  });
});
