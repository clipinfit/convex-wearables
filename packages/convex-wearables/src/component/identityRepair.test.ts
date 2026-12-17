import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { modules } from "./test.setup";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function insertWhoopConnection(
  t: ReturnType<typeof convexTest>,
  fields: { userId?: string; providerUserId?: string; oauthGrantId?: string } = {},
): Promise<Id<"connections">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("connections", {
      userId: fields.userId ?? "user-1",
      provider: "whoop",
      providerUserId: fields.providerUserId,
      oauthGrantId: fields.oauthGrantId,
      accessToken: "token",
      refreshToken: "refresh",
      tokenExpiresAt: Date.now() + 3_600_000,
      status: "active",
    }),
  );
}

describe("repairProviderIdentity", () => {
  it("fills a missing provider user ID and username", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { oauthGrantId: "grant-1" });

    const repaired = await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      oauthGrantId: "grant-1",
      providerUserId: "42",
      providerUsername: "athlete@example.com",
    });

    expect(repaired).toBe(true);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBe("42");
    expect(connection?.providerUsername).toBe("athlete@example.com");
  });

  it("never overwrites a stored provider user ID", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { providerUserId: "7" });

    const repaired = await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      providerUserId: "42",
    });

    expect(repaired).toBe(false);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBe("7");
  });

  it("skips the repair when the OAuth grant changed", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { oauthGrantId: "grant-2" });

    const repaired = await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      oauthGrantId: "grant-1",
      providerUserId: "42",
    });

    expect(repaired).toBe(false);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBeUndefined();
  });

  it("skips the repair when another connection owns the provider user ID", async () => {
    const t = convexTest(schema, modules);
    await insertWhoopConnection(t, { userId: "user-2", providerUserId: "42" });
    const connectionId = await insertWhoopConnection(t);

    const repaired = await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      providerUserId: "42",
    });

    expect(repaired).toBe(false);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBeUndefined();
  });
});

describe("identity repair lifecycle", () => {
  it("skips the repair when the connection is no longer active", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { oauthGrantId: "grant-1" });
    await t.run((ctx) => ctx.db.patch(connectionId, { status: "inactive" }));

    const repaired = await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      oauthGrantId: "grant-1",
      providerUserId: "42",
    });

    expect(repaired).toBe(false);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBeUndefined();
  });

  it("clears a repaired identity when a reconnect resolves no profile", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { oauthGrantId: "grant-1" });
    await t.mutation(internal.connections.repairProviderIdentity, {
      connectionId,
      oauthGrantId: "grant-1",
      providerUserId: "42",
      providerUsername: "old@example.com",
    });

    await t.mutation(internal.connections.createConnection, {
      userId: "user-1",
      provider: "whoop",
      accessToken: "new-token",
      refreshToken: "new-refresh",
      tokenExpiresAt: Date.now() + 3_600_000,
    });

    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBeUndefined();
    expect(connection?.providerUsername).toBeUndefined();
    expect(connection?.oauthGrantId).not.toBe("grant-1");
  });
});

describe("pull sync identity repair", () => {
  async function setupSync(t: ReturnType<typeof convexTest>, connectionId: Id<"connections">) {
    await t.mutation(internal.providerSettings.upsertCredentials, {
      provider: "whoop",
      clientId: "client",
      clientSecret: "secret",
    });
    return await t.run(async (ctx) =>
      ctx.db.insert("syncJobs", {
        connectionId,
        userId: "user-1",
        provider: "whoop",
        idempotencyKey: "whoop-sync-1",
        status: "running",
        startedAt: Date.now(),
      }),
    );
  }

  function stubWhoop(profile: () => Response) {
    const profileCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/user/profile/basic")) {
          profileCalls.push(url);
          return profile();
        }
        return Response.json({ records: [], next_token: null });
      }),
    );
    return profileCalls;
  }

  it("stores the provider user ID on the first events batch", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t);
    const syncJobId = await setupSync(t, connectionId);
    const profileCalls = stubWhoop(() => Response.json({ user_id: 42, email: "a@example.com" }));

    await t.action(internal.syncWorkflow.fetchSyncPhaseBatch, { syncJobId, phase: "events" });
    await t.action(internal.syncWorkflow.fetchSyncPhaseBatch, { syncJobId, phase: "dataPoints" });

    expect(profileCalls).toHaveLength(1);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBe("42");
    expect(connection?.status).toBe("active");
  });

  it("does not request the profile when the provider user ID is stored", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t, { providerUserId: "42" });
    const syncJobId = await setupSync(t, connectionId);
    const profileCalls = stubWhoop(() => Response.json({ user_id: 42 }));

    await t.action(internal.syncWorkflow.fetchSyncPhaseBatch, { syncJobId, phase: "events" });

    expect(profileCalls).toHaveLength(0);
  });

  it("keeps the sync and the connection unchanged when the profile request fails", async () => {
    const t = convexTest(schema, modules);
    const connectionId = await insertWhoopConnection(t);
    const syncJobId = await setupSync(t, connectionId);
    stubWhoop(() => new Response("unavailable", { status: 503 }));

    const batch = await t.action(internal.syncWorkflow.fetchSyncPhaseBatch, {
      syncJobId,
      phase: "events",
    });

    expect(batch.events).toEqual([]);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.providerUserId).toBeUndefined();
    expect(connection?.status).toBe("active");
  });
});
