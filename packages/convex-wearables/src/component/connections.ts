import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { assertIngestionAllowed } from "./lifecycle";
import { captureOutgoingEvent } from "./outgoingWebhooks";
import { connectionStatus, providerName } from "./schema";

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Get all connections for a user.
 */
export const getConnections = query({
  args: { userId: v.string() },
  returns: v.array(v.any()),
  handler: async (ctx, args) => {
    const connections = await ctx.db
      .query("connections")
      .withIndex("by_user", (idx) => idx.eq("userId", args.userId))
      .collect();

    // Strip sensitive token fields before returning
    return connections.map((conn) => ({
      _id: conn._id,
      _creationTime: conn._creationTime,
      userId: conn.userId,
      provider: conn.provider,
      providerUserId: conn.providerUserId,
      providerUsername: conn.providerUsername,
      status: conn.status,
      lastSyncedAt: conn.lastSyncedAt,
    }));
  },
});

/**
 * Get a specific connection by user + provider.
 */
export const getByUserProvider = query({
  args: {
    userId: v.string(),
    provider: providerName,
  },
  returns: v.union(v.any(), v.null()),
  handler: async (ctx, args) => {
    const conn = await ctx.db
      .query("connections")
      .withIndex("by_user_provider", (idx) =>
        idx.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (!conn) {
      return null;
    }

    return {
      _id: conn._id,
      _creationTime: conn._creationTime,
      userId: conn.userId,
      provider: conn.provider,
      providerUserId: conn.providerUserId,
      providerUsername: conn.providerUsername,
      status: conn.status,
      lastSyncedAt: conn.lastSyncedAt,
    };
  },
});

/**
 * Get all active connections (for periodic sync).
 */
export const getAllActive = internalQuery({
  args: {},
  returns: v.array(v.any()),
  handler: async (ctx) => {
    return await ctx.db
      .query("connections")
      .withIndex("by_status", (idx) => idx.eq("status", "active"))
      .collect();
  },
});

export const getById = internalQuery({
  args: {
    connectionId: v.id("connections"),
  },
  returns: v.union(v.any(), v.null()),
  handler: async (ctx, args) => {
    return await ctx.db.get(args.connectionId);
  },
});

export const getByProviderUser = internalQuery({
  args: {
    provider: providerName,
    providerUserId: v.string(),
  },
  returns: v.union(v.any(), v.null()),
  handler: async (ctx, args) => {
    return await ctx.db
      .query("connections")
      .withIndex("by_provider_user", (idx) =>
        idx.eq("provider", args.provider).eq("providerUserId", args.providerUserId),
      )
      .first();
  },
});

export const getByProviderUsername = internalQuery({
  args: {
    provider: providerName,
    providerUsername: v.string(),
  },
  returns: v.union(v.any(), v.null()),
  handler: async (ctx, args) => {
    return await ctx.db
      .query("connections")
      .withIndex("by_provider_username", (idx) =>
        idx.eq("provider", args.provider).eq("providerUsername", args.providerUsername),
      )
      .first();
  },
});

/**
 * Get sync status for a user across all their connections.
 */
export const getSyncStatus = query({
  args: { userId: v.string() },
  returns: v.array(v.any()),
  handler: async (ctx, args) => {
    const connections = await ctx.db
      .query("connections")
      .withIndex("by_user", (idx) => idx.eq("userId", args.userId))
      .collect();

    const statuses = [];
    for (const conn of connections) {
      const latestJob = await ctx.db
        .query("syncJobs")
        .withIndex("by_connection", (idx) => idx.eq("connectionId", conn._id))
        .order("desc")
        .first();

      statuses.push({
        provider: conn.provider,
        connectionStatus: conn.status,
        lastSyncedAt: conn.lastSyncedAt,
        syncJobStatus: latestJob?.status ?? null,
        syncJobError: latestJob?.error ?? null,
      });
    }

    return statuses;
  },
});

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * Create a new connection (after successful OAuth token exchange).
 */
export const createConnection = internalMutation({
  args: {
    userId: v.string(),
    provider: providerName,
    providerUserId: v.optional(v.string()),
    providerUsername: v.optional(v.string()),
    accessToken: v.string(),
    refreshToken: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
    scope: v.optional(v.string()),
  },
  returns: v.id("connections"),
  handler: async (ctx, args) => {
    await assertIngestionAllowed(ctx, args);
    // Check if connection already exists
    const existing = await ctx.db
      .query("connections")
      .withIndex("by_user_provider", (idx) =>
        idx.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (existing) {
      // Re-activate and update tokens
      await ctx.db.patch(existing._id, {
        ...args,
        // A new grant can belong to another provider account. Replace the stored
        // identity, so an unresolved profile leaves it empty for sync repair.
        providerUserId: args.providerUserId,
        providerUsername: args.providerUsername,
        refreshToken: args.refreshToken,
        tokenExpiresAt: args.tokenExpiresAt,
        oauthGrantId: crypto.randomUUID(),
        tokenRefreshLease: undefined,
        status: "active",
      });
      await captureOutgoingEvent(ctx, {
        userId: args.userId,
        provider: args.provider,
        eventType: "connection.status_changed",
        subjectKind: "connection",
        subjectId: String(existing._id),
        idempotencyKey: `connection:${existing._id}:active:${Date.now()}`,
        data: { connectionId: String(existing._id), provider: args.provider, status: "active" },
      });
      return existing._id;
    }
    const id = await ctx.db.insert("connections", {
      ...args,
      oauthGrantId: crypto.randomUUID(),
      status: "active",
    });
    await captureOutgoingEvent(ctx, {
      userId: args.userId,
      provider: args.provider,
      eventType: "connection.created",
      subjectKind: "connection",
      subjectId: String(id),
      idempotencyKey: `connection:${id}:created`,
      data: { connectionId: String(id), provider: args.provider, status: "active" },
    });
    return id;
  },
});

/**
 * Ensure a push-based provider connection exists for SDK-ingested providers
 * like Apple Health or Google Health Connect.
 */
export const ensurePushConnection = internalMutation({
  args: {
    userId: v.string(),
    provider: providerName,
    providerUserId: v.optional(v.string()),
    providerUsername: v.optional(v.string()),
  },
  returns: v.id("connections"),
  handler: async (ctx, args) => {
    await assertIngestionAllowed(ctx, args);
    const existing = await ctx.db
      .query("connections")
      .withIndex("by_user_provider", (idx) =>
        idx.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        providerUserId: args.providerUserId ?? existing.providerUserId,
        providerUsername: args.providerUsername ?? existing.providerUsername,
        status: "active",
      });
      if (existing.status !== "active")
        await captureOutgoingEvent(ctx, {
          userId: args.userId,
          provider: args.provider,
          eventType: "connection.status_changed",
          subjectKind: "connection",
          subjectId: String(existing._id),
          idempotencyKey: `connection:${existing._id}:active:${Date.now()}`,
          data: { connectionId: String(existing._id), provider: args.provider, status: "active" },
        });
      return existing._id;
    }
    const id = await ctx.db.insert("connections", {
      userId: args.userId,
      provider: args.provider,
      providerUserId: args.providerUserId,
      providerUsername: args.providerUsername,
      status: "active",
    });
    await captureOutgoingEvent(ctx, {
      userId: args.userId,
      provider: args.provider,
      eventType: "connection.created",
      subjectKind: "connection",
      subjectId: String(id),
      idempotencyKey: `connection:${id}:created`,
      data: { connectionId: String(id), provider: args.provider, status: "active" },
    });
    return id;
  },
});

/**
 * Update OAuth tokens (e.g., after refresh).
 */
export const updateTokens = internalMutation({
  args: {
    connectionId: v.id("connections"),
    accessToken: v.string(),
    refreshToken: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { connectionId, ...updates } = args;
    await ctx.db.patch(connectionId, { ...updates, tokenRefreshLease: undefined });
  },
});

/**
 * Mark a connection as synced (update lastSyncedAt).
 */
export const markSynced = internalMutation({
  args: { connectionId: v.id("connections") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.connectionId, {
      lastSyncedAt: Date.now(),
    });
  },
});

/**
 * Update connection status.
 */
export const updateStatus = internalMutation({
  args: {
    connectionId: v.id("connections"),
    status: connectionStatus,
    expectedAuth: v.optional(
      v.object({
        accessToken: v.optional(v.string()),
        oauthGrantId: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const connection = await ctx.db.get(args.connectionId);
    if (!connection) return;
    if (
      args.expectedAuth &&
      (connection.accessToken !== args.expectedAuth.accessToken ||
        connection.oauthGrantId !== args.expectedAuth.oauthGrantId ||
        (connection.tokenRefreshLease !== undefined &&
          connection.tokenRefreshLease.expiresAt > Date.now()))
    )
      return;
    await setConnectionStatus(ctx, connection, args.status);
  },
});

/**
 * Fill a provider identity that was not stored when the connection was made.
 * Only empty fields of an active connection are written. The repair is skipped
 * when the OAuth grant has changed, or when another connection of the same
 * provider already uses the provider user ID.
 */
export const repairProviderIdentity = internalMutation({
  args: {
    connectionId: v.id("connections"),
    oauthGrantId: v.optional(v.string()),
    providerUserId: v.string(),
    providerUsername: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const connection = await ctx.db.get(args.connectionId);
    if (!connection || connection.status !== "active" || connection.providerUserId) return false;
    if (connection.oauthGrantId !== args.oauthGrantId) return false;

    const owner = await ctx.db
      .query("connections")
      .withIndex("by_provider_user", (idx) =>
        idx.eq("provider", connection.provider).eq("providerUserId", args.providerUserId),
      )
      .first();
    if (owner && owner._id !== connection._id) return false;

    const patch: Partial<Doc<"connections">> = { providerUserId: args.providerUserId };
    const providerUsername = args.providerUsername;
    if (providerUsername && !connection.providerUsername) {
      const usernameOwner = await ctx.db
        .query("connections")
        .withIndex("by_provider_username", (idx) =>
          idx.eq("provider", connection.provider).eq("providerUsername", providerUsername),
        )
        .first();
      if (!usernameOwner || usernameOwner._id === connection._id) {
        patch.providerUsername = providerUsername;
      }
    }
    await ctx.db.patch(connection._id, patch);
    return true;
  },
});

export async function setConnectionStatus(
  ctx: MutationCtx,
  connection: Doc<"connections">,
  status: Doc<"connections">["status"],
): Promise<void> {
  await ctx.db.patch(connection._id, { status, tokenRefreshLease: undefined });
  if (connection.status !== status)
    await captureOutgoingEvent(ctx, {
      userId: connection.userId,
      provider: connection.provider,
      eventType: "connection.status_changed",
      subjectKind: "connection",
      subjectId: String(connection._id),
      idempotencyKey: `connection:${connection._id}:${status}:${Date.now()}`,
      data: {
        connectionId: String(connection._id),
        provider: connection.provider,
        previousStatus: connection.status,
        status,
      },
    });
}

/**
 * Update the stored OAuth scope / permissions for a connection.
 */
export const updateScope = internalMutation({
  args: {
    connectionId: v.id("connections"),
    scope: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.connectionId, {
      scope: args.scope,
    });
  },
});

/**
 * Disconnect a provider — sets status to inactive.
 */
export const disconnect = mutation({
  args: {
    userId: v.string(),
    provider: providerName,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const conn = await ctx.db
      .query("connections")
      .withIndex("by_user_provider", (idx) =>
        idx.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (conn) await disconnectConnection(ctx, conn);
    return null;
  },
});

export const disconnectGrant = internalMutation({
  args: { connectionId: v.id("connections"), oauthGrantId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const connection = await ctx.db.get(args.connectionId);
    if (connection && connection.oauthGrantId === args.oauthGrantId) {
      await disconnectConnection(ctx, connection);
    }
  },
});

async function disconnectConnection(
  ctx: MutationCtx,
  connection: Doc<"connections">,
): Promise<void> {
  await ctx.db.patch(connection._id, {
    accessToken: undefined,
    refreshToken: undefined,
    tokenExpiresAt: undefined,
    tokenRefreshLease: undefined,
  });
  await setConnectionStatus(ctx, connection, "inactive");
}

/**
 * Delete a connection and all associated data sources.
 */
export const deleteConnection = internalMutation({
  args: { connectionId: v.id("connections") },
  handler: async (ctx, args) => {
    // Delete associated data sources
    const sources = await ctx.db
      .query("dataSources")
      .withIndex("by_connection", (idx) => idx.eq("connectionId", args.connectionId))
      .collect();

    for (const source of sources) {
      await ctx.db.delete(source._id);
    }

    await ctx.db.delete(args.connectionId);
  },
});
