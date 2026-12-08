/**
 * POST /api/auth/link-request
 * Initiates the account linking flow for an additional OAuth provider.
 *
 * Creates a short-lived linking_request record (5 minute TTL) and returns the
 * linking token ID. The client then calls signIn(provider, { callbackUrl })
 * from next-auth/react which issues the correct CSRF-protected POST to Auth.js.
 *
 * Authentication: session cookie (required)
 * Body: { provider: "github" | "discord" | "google" | "keycloak" }
 * Returns: { token: string }
 */

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { accounts, linkingRequests } from "@/lib/db/schema";
import { serverEnv } from "@/lib/env";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";

const PROVIDER_ENV_MAP: Record<string, string> = {
  github: "GITHUB_CLIENT_ID",
  discord: "DISCORD_CLIENT_ID",
  google: "GOOGLE_CLIENT_ID",
  keycloak: "OIDC_ISSUER",
};

const LinkRequestSchema = z.object({
  provider: z.enum(["github", "discord", "google", "keycloak"]),
});

/**
 * POST /api/auth/link-request
 * Creates a linking token and returns the OAuth redirect URL.
 */
export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Tighter window than the usual per-minute buckets: every accepted request
  // writes a `linking_request` row, and linking a provider is a once-in-a-while
  // action. Five attempts per five minutes is generous for a human retrying a
  // failed OAuth round-trip and useless for filling the table.
  const rate = checkRateLimit(
    `auth-link-request:${session.user.id}`,
    5,
    5 * 60 * 1000
  );
  if (rate.limited) return rateLimitResponse(rate.resetAt);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = LinkRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid provider", details: parsed.error.flatten() },
      { status: 422 }
    );
  }

  const { provider } = parsed.data;

  // Verify the requested provider is actually configured
  const envKey = PROVIDER_ENV_MAP[provider];
  const isConfigured =
    provider === "keycloak"
      ? !!serverEnv.OIDC_ISSUER && !!serverEnv.OIDC_CLIENT_ID && !!serverEnv.OIDC_CLIENT_SECRET
      : !!process.env[envKey];

  if (!isConfigured) {
    return Response.json(
      { error: "Provider not configured" },
      { status: 400 }
    );
  }

  // Check if this provider is already linked to the current user
  const existingAccount = await db
    .select({ provider: accounts.provider })
    .from(accounts)
    .where(
      and(
        eq(accounts.userId, session.user.id),
        eq(accounts.provider, provider)
      )
    )
    .limit(1);

  if (existingAccount.length > 0) {
    return Response.json(
      { error: "Provider already linked to your account" },
      { status: 409 }
    );
  }

  // Create the linking_request record (expires in 5 minutes)
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

  const [linkRequest] = await db
    .insert(linkingRequests)
    .values({
      userId: session.user.id,
      provider,
      expiresAt,
    })
    .returning({ id: linkingRequests.id });

  // Binds the token to this browser; link-callback refuses it anywhere else.
  // SameSite=Lax still sends it on the provider's top-level redirect back.
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return Response.json(
    { token: linkRequest.id },
    {
      headers: {
        "Set-Cookie": `momo_link_token=${linkRequest.id}; Path=/api/auth/link-callback; Max-Age=300; HttpOnly; SameSite=Lax${secure}`,
      },
    },
  );
}
