/**
 * OAuth flow Convex actions.
 *
 * Actions (not mutations) because they make external HTTP calls to
 * provider token endpoints and APIs.
 */

import { type Infer, v } from "convex/values";
import { api, internal } from "./_generated/api";
import { action, internalAction } from "./_generated/server";
import {
  type refreshClaimResult,
  TOKEN_REFRESH_HTTP_TIMEOUT_MS,
  TOKEN_REFRESH_LEASE_MS,
} from "./oauthRefresh";
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  generateCodeChallenge,
  generateRandomString,
  isProviderApiError,
  refreshAccessToken,
} from "./providers/oauth";
import { getProvider } from "./providers/registry";
import type { ProviderCredentials } from "./providers/types";
import { providerName } from "./schema";

// ---------------------------------------------------------------------------
// Generate authorization URL
// ---------------------------------------------------------------------------

/**
 * Generate an OAuth authorization URL for a provider.
 *
 * Stores the state token in the oauthStates table and returns the URL
 * the client should redirect the user to.
 */
export const generateAuthUrl = action({
  args: {
    userId: v.string(),
    provider: providerName,
    clientId: v.string(),
    clientSecret: v.string(),
    subscriptionKey: v.optional(v.string()),
    redirectUri: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.providerSettings.upsertCredentials, {
      provider: args.provider,
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      subscriptionKey: args.subscriptionKey,
    });

    const providerDef = getProvider(args.provider);
    if (!providerDef) {
      throw new Error(`Provider "${args.provider}" is not implemented`);
    }

    const credentials: ProviderCredentials = {
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      subscriptionKey: args.subscriptionKey,
    };
    const config = providerDef.oauthConfig(credentials);

    // Generate state token
    const state = generateRandomString(32);

    // PKCE if the provider requires it
    let codeVerifier: string | undefined;
    let codeChallenge: string | undefined;
    if (config.usePkce) {
      codeVerifier = generateRandomString(64);
      codeChallenge = await generateCodeChallenge(codeVerifier);
    }

    // Store state in the database for validation during callback
    await ctx.runMutation(internal.oauthStates.store, {
      state,
      userId: args.userId,
      provider: args.provider,
      codeVerifier,
      redirectUri: args.redirectUri,
    });

    // Build the authorization URL
    const url = buildAuthorizationUrl({
      config,
      redirectUri: args.redirectUri,
      state,
      codeChallenge,
    });

    return url;
  },
});

// ---------------------------------------------------------------------------
// Handle OAuth callback (exchange code for tokens)
// ---------------------------------------------------------------------------

/**
 * Handle the OAuth callback. Consumes the state token, exchanges the
 * authorization code for access/refresh tokens, fetches the user's
 * provider profile, and creates/updates the connection.
 */
export const handleCallback = action({
  args: {
    state: v.string(),
    code: v.string(),
    clientId: v.string(),
    clientSecret: v.string(),
    subscriptionKey: v.optional(v.string()),
  },
  returns: v.object({
    provider: v.string(),
    userId: v.string(),
    connectionId: v.string(),
  }),
  handler: async (ctx, args) => {
    // Consume the state token
    const oauthState = await ctx.runMutation(internal.oauthStates.consume, {
      state: args.state,
    });

    if (!oauthState) {
      throw new Error("Invalid or expired OAuth state");
    }

    const providerDef = getProvider(oauthState.provider);
    if (!providerDef) {
      throw new Error(`Provider "${oauthState.provider}" is not implemented`);
    }

    await ctx.runMutation(internal.providerSettings.upsertCredentials, {
      provider: oauthState.provider,
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      subscriptionKey: args.subscriptionKey,
    });

    const credentials: ProviderCredentials = {
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      subscriptionKey: args.subscriptionKey,
    };
    const config = providerDef.oauthConfig(credentials);

    // Exchange code for tokens
    const tokenResponse = await exchangeCodeForTokens(
      config,
      args.code,
      oauthState.redirectUri ?? "",
      oauthState.codeVerifier,
    );

    // Fetch user info from the provider
    if (providerDef.postConnect) {
      await providerDef.postConnect(
        tokenResponse.access_token,
        tokenResponse,
        oauthState.userId,
        credentials,
      );
    }

    const userInfo = await providerDef.getUserInfo(
      tokenResponse.access_token,
      tokenResponse,
      oauthState.userId,
      credentials,
    );

    // Calculate token expiry
    const tokenExpiresAt = tokenResponse.expires_in
      ? Date.now() + tokenResponse.expires_in * 1000
      : undefined;

    // Create or update the connection
    const connectionId = await ctx.runMutation(internal.connections.createConnection, {
      userId: oauthState.userId,
      provider: oauthState.provider,
      providerUserId: userInfo.providerUserId ?? undefined,
      providerUsername: userInfo.username ?? undefined,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      tokenExpiresAt,
      scope: tokenResponse.scope,
    });

    // Create a data source for this connection
    await ctx.runMutation(api.dataSources.getOrCreate, {
      userId: oauthState.userId,
      provider: oauthState.provider,
      connectionId,
      source: oauthState.provider,
    });

    if (oauthState.provider === "garmin") {
      await ctx.runAction(internal.garminWebhooks.replayPendingForConnection, {
        connectionId,
      });
    }

    return {
      provider: oauthState.provider,
      userId: oauthState.userId,
      connectionId: String(connectionId),
    };
  },
});

/**
 * Ensure a connection has a valid (non-expired) access token.
 * If expired, refreshes the token and updates the connection.
 * Returns the valid access token.
 */
export const ensureValidToken = internalAction({
  args: {
    connectionId: v.id("connections"),
    provider: providerName,
    // Accepted for queued calls from earlier versions. The database is authoritative.
    accessToken: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
    clientId: v.optional(v.string()),
    clientSecret: v.optional(v.string()),
    subscriptionKey: v.optional(v.string()),
    updateStatusOnFailure: v.optional(v.boolean()),
    expectedGrant: v.optional(v.object({ oauthGrantId: v.optional(v.string()) })),
  },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const deadline = Date.now() + TOKEN_REFRESH_LEASE_MS + 5_000;
    const updateStatusOnFailure = args.updateStatusOnFailure ?? true;
    while (Date.now() < deadline) {
      const owner = crypto.randomUUID();
      const claim: Infer<typeof refreshClaimResult> = await ctx.runMutation(
        internal.oauthRefresh.claim,
        {
          connectionId: args.connectionId,
          provider: args.provider,
          owner,
          updateStatusOnFailure,
          expectedGrant: args.expectedGrant,
        },
      );
      if (claim.kind === "ready") return claim.accessToken;
      if (claim.kind === "unavailable") throw new Error(claim.reason);
      if (claim.kind === "wait") {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TOKEN_REFRESH_HTTP_TIMEOUT_MS);
      try {
        if (claim.expiresAt <= Date.now()) continue;
        const providerDef = getProvider(args.provider);
        if (!providerDef) throw new Error(`Provider "${args.provider}" is not implemented`);
        if (!args.clientId || !args.clientSecret) {
          throw new Error("Provider credentials are required to refresh the token");
        }
        const config = providerDef.oauthConfig({
          clientId: args.clientId,
          clientSecret: args.clientSecret,
          subscriptionKey: args.subscriptionKey,
        });
        const tokenResponse = await refreshAccessToken(
          config,
          claim.refreshToken,
          controller.signal,
        );
        const saved = await ctx.runMutation(internal.oauthRefresh.finish, {
          connectionId: args.connectionId,
          owner,
          result: {
            kind: "success",
            accessToken: tokenResponse.access_token,
            refreshToken: tokenResponse.refresh_token ?? claim.refreshToken,
            tokenExpiresAt:
              tokenResponse.expires_in === undefined
                ? undefined
                : Date.now() + tokenResponse.expires_in * 1000,
          },
        });
        if (saved) return tokenResponse.access_token;
        // Reconnect, disconnect, or a replacement lease won the race. Read again.
      } catch (error) {
        const applied = await ctx.runMutation(internal.oauthRefresh.finish, {
          connectionId: args.connectionId,
          owner,
          result: {
            kind: "failure",
            revoke:
              updateStatusOnFailure &&
              isProviderApiError(error) &&
              error.operation === "token_refresh" &&
              (error.status === 400 || error.status === 401),
          },
        });
        if (applied) throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error("Timed out waiting for token refresh; retry the operation");
  },
});
