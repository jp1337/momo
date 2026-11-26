/**
 * The outbound-target guard: user-supplied URLs (ntfy server, webhooks) must
 * not reach the server's own network unless the operator allows it.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";

const { env, lookup } = vi.hoisted(() => ({
  env: { ALLOW_PRIVATE_NETWORK_TARGETS: false },
  lookup: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ serverEnv: env }));
vi.mock("node:dns/promises", () => ({ lookup: (...a: unknown[]) => lookup(...a) }));

import { assertPublicTarget, fetchPublicTarget, isNonPublicAddress, OutboundTargetError } from "@/lib/outbound-target";

describe("isNonPublicAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd12:3456::1",
    "::ffff:10.0.0.1", "::ffff:127.0.0.1", "not-an-ip",
  ])("refuses %s", (ip) => expect(isNonPublicAddress(ip)).toBe(true));

  it.each(["93.184.215.14", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
    "allows %s",
    (ip) => expect(isNonPublicAddress(ip)).toBe(false),
  );
});

describe("assertPublicTarget", () => {
  beforeEach(() => {
    env.ALLOW_PRIVATE_NETWORK_TARGETS = false;
    lookup.mockReset();
  });

  it("refuses an IP literal on loopback without a DNS lookup", async () => {
    await expect(assertPublicTarget("http://127.0.0.1:3000/x")).rejects.toThrow(OutboundTargetError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses a bracketed IPv6 literal", async () => {
    await expect(assertPublicTarget("https://[::1]/hook")).rejects.toThrow(OutboundTargetError);
  });

  it("refuses a hostname when any resolved address is private", async () => {
    lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    await expect(assertPublicTarget("https://mixed.example")).rejects.toThrow(/private or local/);
  });

  it("refuses a host that does not resolve", async () => {
    lookup.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(assertPublicTarget("https://nope.example")).rejects.toThrow(/could not be resolved/);
  });

  it("allows a host that resolves to public addresses only", async () => {
    lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
    await expect(assertPublicTarget("https://ntfy.sh")).resolves.toBeUndefined();
  });

  it("allows private targets when the operator opts in", async () => {
    env.ALLOW_PRIVATE_NETWORK_TARGETS = true;
    await expect(assertPublicTarget("http://192.168.1.20:8123/api/webhook/x")).resolves.toBeUndefined();
  });
});

describe("fetchPublicTarget", () => {
  beforeEach(() => {
    env.ALLOW_PRIVATE_NETWORK_TARGETS = false;
    lookup.mockReset().mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
  });

  it("does not follow a redirect, so a public host cannot bounce to a private one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 307, headers: { location: "http://127.0.0.1/" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPublicTarget("https://public.example/hook", { method: "POST" })).rejects.toThrow(/redirect/);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    vi.unstubAllGlobals();
  });

  it("refuses a private target before fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPublicTarget("http://10.0.0.1/", { method: "POST" })).rejects.toThrow(OutboundTargetError);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
