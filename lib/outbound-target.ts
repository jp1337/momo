/**
 * Guard for outbound requests to user-supplied URLs (ntfy server, webhook
 * channel, outbound task webhooks).
 *
 * Without it any signed-in user could make the server call hosts on its own
 * network (loopback, LAN, cloud metadata) and read the status and the first
 * 500 characters of the answer back from their notification or delivery
 * history. The guard resolves the host and refuses private, loopback,
 * link-local and other non-public addresses.
 *
 * Self-hosters who deliberately target their LAN (a local ntfy, Home
 * Assistant) set ALLOW_PRIVATE_NETWORK_TARGETS=true.
 *
 * SERVER-SIDE ONLY.
 */

import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { serverEnv } from "@/lib/env";

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

/**
 * Whether an IP address is outside the public internet.
 * IPv4-mapped IPv6 (::ffff:10.0.0.1) is checked as the IPv4 it carries.
 *
 * @param address - IPv4 or IPv6 literal
 * @returns true for private, loopback, link-local, multicast and reserved ranges
 */
export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return BLOCKED.check(mapped[1], "ipv4");
  const family = isIP(address);
  if (family === 4) return BLOCKED.check(address, "ipv4");
  if (family === 6) return BLOCKED.check(address, "ipv6");
  return true; // not an IP at all: refuse rather than guess
}

/** Thrown when a URL points at a non-public host; its message is safe to show. */
export class OutboundTargetError extends Error {}

/**
 * Throws unless every address the URL's host resolves to is public.
 * No-op when ALLOW_PRIVATE_NETWORK_TARGETS is "true".
 *
 * shortcut: checks the resolution at call time; fetch resolves again, so a
 * DNS-rebinding host could switch to a private address in between. Pin the
 * checked address with a custom undici dispatcher if that threat matters.
 *
 * @param url - the target URL
 * @throws OutboundTargetError for a non-public or unresolvable host
 */
export async function assertPublicTarget(url: string): Promise<void> {
  if (serverEnv.ALLOW_PRIVATE_NETWORK_TARGETS) return;

  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      throw new OutboundTargetError(`Host ${host} could not be resolved`);
    }
  }
  if (addresses.length === 0 || addresses.some(isNonPublicAddress)) {
    throw new OutboundTargetError(
      `Target ${host} is on a private or local network and is not allowed on this server`,
    );
  }
}

/**
 * fetch() for user-supplied URLs: checks the target, then sends with
 * redirects off. Following a redirect would let a public host bounce the
 * request to a private one after the check; a POST to a notification or
 * webhook endpoint has no business redirecting, so any 3xx is an error.
 *
 * @param url - the target URL
 * @param init - fetch options; `redirect` is always "manual"
 * @returns the response (never a 3xx)
 * @throws OutboundTargetError for a non-public target or a redirect
 */
export async function fetchPublicTarget(url: string, init: RequestInit): Promise<Response> {
  await assertPublicTarget(url);
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    throw new OutboundTargetError(`Target answered with a redirect (${response.status}), which is not followed`);
  }
  return response;
}
