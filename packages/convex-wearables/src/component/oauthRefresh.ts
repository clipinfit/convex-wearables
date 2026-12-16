import { type Infer, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { setConnectionStatus } from "./connections";
import { providerName } from "./schema";

// The HTTP deadline is shorter than the lease. A crashed action cannot hold it forever.
export const TOKEN_REFRESH_LEASE_MS = 60_000;
export const TOKEN_REFRESH_HTTP_TIMEOUT_MS = 20_000;
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60_000;

export const refreshClaimResult = v.union(
  v.object({ kind: v.literal("ready"), accessToken: v.string() }),
  v.object({ kind: v.literal("wait") }),
  v.object({ kind: v.literal("refresh"), refreshToken: v.string(), expiresAt: v.number() }),
  v.object({ kind: v.literal("unavailable"), reason: v.string() }),
);

export const claim = internalMutation({
  args: {
    connectionId: v.id("connections"),
    provider: providerName,
    owner: v.string(),
    updateStatusOnFailure: v.boolean(),
    expectedGrant: v.optional(v.object({ oauthGrantId: v.optional(v.string()) })),
  },
  returns: refreshClaimResult,
  handler: async (ctx, args): Promise<Infer<typeof refreshClaimResult>> => {
    const connection = await ctx.db.get(args.connectionId);
    if (!connection || connection.provider !== args.provider) {
      return { kind: "unavailable", reason: "Connection not found" };
    }
    if (args.expectedGrant && connection.oauthGrantId !== args.expectedGrant.oauthGrantId) {
      return { kind: "unavailable", reason: "Connection grant changed" };
    }
    if (connection.status === "inactive" || connection.status === "revoked") {
      return { kind: "unavailable", reason: "Connection is disconnected or revoked" };
    }
    const now = Date.now();
    if (connection.tokenRefreshLease && connection.tokenRefreshLease.expiresAt > now) {
      return { kind: "wait" };
    }
    // Providers such as Polar issue tokens without an expiry or refresh token.
    if (
      connection.accessToken &&
      (connection.tokenExpiresAt === undefined ||
        connection.tokenExpiresAt - TOKEN_EXPIRY_BUFFER_MS > now)
    ) {
      return { kind: "ready", accessToken: connection.accessToken };
    }
    if (!connection.refreshToken) {
      if (args.updateStatusOnFailure) await setConnectionStatus(ctx, connection, "expired");
      return { kind: "unavailable", reason: "Token expired and no refresh token available" };
    }
    const expiresAt = now + TOKEN_REFRESH_LEASE_MS;
    await ctx.db.patch(connection._id, { tokenRefreshLease: { owner: args.owner, expiresAt } });
    return { kind: "refresh", refreshToken: connection.refreshToken, expiresAt };
  },
});

export const finish = internalMutation({
  args: {
    connectionId: v.id("connections"),
    owner: v.string(),
    result: v.union(
      v.object({
        kind: v.literal("success"),
        accessToken: v.string(),
        refreshToken: v.string(),
        tokenExpiresAt: v.optional(v.number()),
      }),
      v.object({ kind: v.literal("failure"), revoke: v.boolean() }),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const connection = await ctx.db.get(args.connectionId);
    if (!connection || connection.tokenRefreshLease?.owner !== args.owner) return false;
    if (connection.tokenRefreshLease.expiresAt <= Date.now()) {
      await ctx.db.patch(connection._id, { tokenRefreshLease: undefined });
      return false;
    }
    if (args.result.kind === "failure") {
      if (args.result.revoke) await setConnectionStatus(ctx, connection, "revoked");
      else await ctx.db.patch(connection._id, { tokenRefreshLease: undefined });
    } else {
      await ctx.db.patch(connection._id, {
        accessToken: args.result.accessToken,
        refreshToken: args.result.refreshToken,
        tokenExpiresAt: args.result.tokenExpiresAt,
        tokenRefreshLease: undefined,
      });
    }
    return true;
  },
});
