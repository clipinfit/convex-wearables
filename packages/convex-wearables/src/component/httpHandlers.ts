/**
 * HTTP action handlers for OAuth callbacks and provider webhooks.
 *
 * These are Convex httpAction endpoints that handle:
 * 1. OAuth callback redirects (GET /oauth/callback)
 * 2. Provider webhook pushes (POST /webhooks/:provider)
 */

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { type ActionCtx, action, httpAction } from "./_generated/server";

function constantTimeStringEquals(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.max(leftBytes.length, rightBytes.length);
  let difference = leftBytes.length ^ rightBytes.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

export function isValidStravaVerifyToken(
  providedToken: string | null,
  expectedToken: string | undefined,
): boolean {
  return Boolean(
    providedToken && expectedToken && constantTimeStringEquals(providedToken, expectedToken),
  );
}

export function extractWebhookSecretFromRequest(request: Request): string | null {
  const headerToken = request.headers.get("x-webhook-secret");
  if (headerToken) return headerToken;
  try {
    const url = new URL(request.url);
    return url.searchParams.get("token");
  } catch {
    return null;
  }
}

export function isValidWebhookSecret(
  providedToken: string | null,
  expectedSecret: string | undefined,
): boolean {
  return Boolean(
    providedToken && expectedSecret && constantTimeStringEquals(providedToken, expectedSecret),
  );
}

export async function confirmStravaActivityDeletion(
  accessToken: string,
  objectId: string | number,
): Promise<"confirmed" | "still_exists" | "retry"> {
  try {
    const response = await fetch(
      `https://www.strava.com/api/v3/activities/${encodeURIComponent(String(objectId))}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
    );
    if (response.status === 404 || response.status === 401) {
      return "confirmed";
    }
    if (response.ok) {
      return "still_exists";
    }
    return "retry";
  } catch {
    return "retry";
  }
}

export async function confirmStravaDeauthorization(
  accessToken: string,
): Promise<"confirmed" | "still_active" | "retry"> {
  try {
    const response = await fetch("https://www.strava.com/api/v3/athlete", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
    if (response.status === 401) {
      return "confirmed";
    }
    if (response.ok) {
      return "still_active";
    }
    return "retry";
  } catch {
    return "retry";
  }
}

// ---------------------------------------------------------------------------
// OAuth callback handler
// ---------------------------------------------------------------------------

/**
 * Handles the OAuth redirect callback from a provider.
 *
 * Expected query params:
 *   - state: The OAuth state token
 *   - code: The authorization code
 *
 * The host app must mount this at a route and pass client credentials
 * via the component configuration.
 */
export const oauthCallback = httpAction(async (ctx, request) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    return new Response(JSON.stringify({ error: `OAuth error: ${error}` }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!state || !code) {
    return new Response(JSON.stringify({ error: "Missing state or code parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Look up the state to find which provider and user this is for
  const oauthState = await ctx.runQuery(internal.oauthStates.getByState, {
    state,
  });

  if (!oauthState) {
    return new Response(JSON.stringify({ error: "Invalid or expired OAuth state" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Return the state and code to be processed by the client-side handler.
  // The host app will call handleCallback action with credentials.
  return new Response(
    JSON.stringify({
      state,
      code,
      provider: oauthState.provider,
      userId: oauthState.userId,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});

// ---------------------------------------------------------------------------
// Strava webhook verification (GET)
// ---------------------------------------------------------------------------

/**
 * Strava webhook subscription verification.
 * Strava sends a GET request with hub.challenge to verify the endpoint.
 */
export const stravaWebhookVerify = httpAction(async (_ctx, request) => {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const challenge = url.searchParams.get("hub.challenge");
  const verifyToken = url.searchParams.get("hub.verify_token");

  if (mode !== "subscribe" || !challenge) {
    return new Response("Invalid request", { status: 400 });
  }

  if (!isValidStravaVerifyToken(verifyToken, process.env.STRAVA_WEBHOOK_VERIFY_TOKEN)) {
    return new Response("Forbidden", { status: 403 });
  }

  return new Response(JSON.stringify({ "hub.challenge": challenge }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// ---------------------------------------------------------------------------
// Strava webhook events (POST)
// ---------------------------------------------------------------------------

/**
 * Handles incoming Strava webhook events.
 *
 * Strava pushes activity create/update/delete events here.
 * We process activity creates/updates by fetching the full activity
 * and storing it. Deletes are handled by removing the corresponding event.
 */
async function handleStravaWebhookPayload(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  body: Record<string, unknown>,
): Promise<{ status: number; message: string }> {
  const { object_type, object_id, aspect_type, owner_id, updates } = body as {
    object_type?: unknown;
    object_id?: unknown;
    aspect_type?: unknown;
    owner_id?: unknown;
    updates?: { authorized?: unknown };
  };

  if (object_type === "athlete") {
    if (updates?.authorized !== "false" && updates?.authorized !== false) {
      return { status: 200, message: "OK" };
    }
    const ownerId = String(owner_id);
    const connection = await ctx.runQuery(internal.connections.getByProviderUser, {
      provider: "strava",
      providerUserId: ownerId,
    });
    if (!connection) {
      return { status: 200, message: "OK" };
    }
    if (connection.accessToken) {
      const confirmation = await confirmStravaDeauthorization(connection.accessToken);
      if (confirmation === "still_active") {
        return { status: 200, message: "OK" };
      }
      if (confirmation === "retry") {
        return { status: 503, message: "Temporary verification failure" };
      }
    }
    await ctx.runMutation(internal.connections.updateStatus, {
      connectionId: connection._id,
      status: "revoked",
    });
    return { status: 200, message: "OK" };
  }

  if (object_type !== "activity") {
    return { status: 200, message: "OK" };
  }

  const ownerId = String(owner_id);
  const connection = await ctx.runQuery(internal.connections.getByProviderUser, {
    provider: "strava",
    providerUserId: ownerId,
  });

  if (!connection) {
    return { status: 200, message: "OK" };
  }

  if (aspect_type === "delete") {
    if (connection.accessToken) {
      const confirmation = await confirmStravaActivityDeletion(
        connection.accessToken,
        String(object_id ?? ""),
      );
      if (confirmation === "still_exists") {
        return { status: 200, message: "OK" };
      }
      if (confirmation === "retry") {
        return { status: 503, message: "Temporary verification failure" };
      }
    }
    await ctx.runMutation(internal.events.deleteByExternalId, {
      externalId: `strava-${object_id}`,
      userId: connection.userId,
      provider: "strava",
    });
    return { status: 200, message: "OK" };
  }

  const now = Date.now();
  await ctx.runMutation(internal.syncWorkflow.requestConnectionSync, {
    connectionId: connection._id,
    mode: "webhook",
    triggerSource: `strava:${aspect_type}:${object_id}`,
    windowStart: now - 30 * 24 * 60 * 60 * 1000,
    windowEnd: now + 5 * 60 * 1000,
  });

  return { status: 200, message: "OK" };
}

export const processStravaWebhookEvent = action({
  args: {
    payloadJson: v.string(),
  },
  returns: v.object({
    status: v.number(),
    message: v.string(),
  }),
  handler: async (ctx, args) => {
    const body = JSON.parse(args.payloadJson) as Record<string, unknown>;
    return await handleStravaWebhookPayload(ctx, body);
  },
});

export const stravaWebhookEvent = httpAction(async (_ctx, request) => {
  try {
    const expectedSecret = process.env.STRAVA_WEBHOOK_SECRET;
    if (expectedSecret) {
      const providedSecret = extractWebhookSecretFromRequest(request);
      if (!isValidWebhookSecret(providedSecret, expectedSecret)) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    const body = (await request.json()) as Record<string, unknown>;

    const expectedSubscriptionId = process.env.STRAVA_WEBHOOK_SUBSCRIPTION_ID;
    if (expectedSubscriptionId && String(body?.subscription_id ?? "") !== expectedSubscriptionId) {
      return new Response("Unauthorized", { status: 401 });
    }

    const result = await handleStravaWebhookPayload(_ctx, body);
    return new Response(result.message, { status: result.status });
  } catch {
    return new Response("Internal error", { status: 500 });
  }
});
