import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { modules } from "./test.setup";

function createTest() {
  return convexTest(schema, modules);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAuth connection lifecycle", () => {
  it("revokes a connection when the provider definitively rejects its refresh token", async () => {
    const t = createTest();
    const connectionId = await t.run(async (ctx) =>
      ctx.db.insert("connections", {
        userId: "user-1",
        provider: "strava",
        accessToken: "expired-access-token",
        refreshToken: "dead-refresh-token",
        tokenExpiresAt: 1,
        status: "active",
      }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 401 })),
    );

    await expect(
      t.action(internal.oauthActions.ensureValidToken, {
        connectionId,
        provider: "strava",
        accessToken: "expired-access-token",
        refreshToken: "dead-refresh-token",
        tokenExpiresAt: 1,
        clientId: "client-id",
        clientSecret: "client-secret",
      }),
    ).rejects.toThrow("Token refresh failed (401)");

    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("revoked");
  });

  it("keeps a connection active after a transient refresh failure", async () => {
    const t = createTest();
    const connectionId = await t.run(async (ctx) =>
      ctx.db.insert("connections", {
        userId: "user-1",
        provider: "strava",
        accessToken: "expired-access-token",
        refreshToken: "refresh-token",
        tokenExpiresAt: 1,
        status: "active",
      }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("provider unavailable", { status: 503 })),
    );

    await expect(
      t.action(internal.oauthActions.ensureValidToken, {
        connectionId,
        provider: "strava",
        accessToken: "expired-access-token",
        refreshToken: "refresh-token",
        tokenExpiresAt: 1,
        clientId: "client-id",
        clientSecret: "client-secret",
      }),
    ).rejects.toThrow("Token refresh failed (503)");

    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("active");
  });

  it("marks an expired connection without a refresh token as expired", async () => {
    const t = createTest();
    const connectionId = await t.run(async (ctx) =>
      ctx.db.insert("connections", {
        userId: "user-1",
        provider: "strava",
        accessToken: "expired-access-token",
        tokenExpiresAt: 1,
        status: "active",
      }),
    );

    await expect(
      t.action(internal.oauthActions.ensureValidToken, {
        connectionId,
        provider: "strava",
        accessToken: "expired-access-token",
        tokenExpiresAt: 1,
        clientId: "client-id",
        clientSecret: "client-secret",
      }),
    ).rejects.toThrow("no refresh token available");

    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("expired");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const credentials = { provider: "whoop" as const, clientId: "client", clientSecret: "secret" };
async function expiredConnection(t: ReturnType<typeof createTest>) {
  return t.run((ctx) =>
    ctx.db.insert("connections", {
      userId: "refresh-user",
      provider: "whoop",
      status: "active",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      tokenExpiresAt: 1,
    }),
  );
}
function refreshedResponse() {
  return Response.json({
    access_token: "new-access",
    refresh_token: "new-refresh",
    expires_in: 3600,
  });
}

describe("coordinated token refresh", () => {
  afterEach(() => vi.useRealTimers());

  it("shares one refresh between concurrent callers and ignores their stale snapshots", async () => {
    vi.useFakeTimers();
    const t = createTest();
    const connectionId = await expiredConnection(t);
    const response = deferred<Response>();
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => response.promise);
    vi.stubGlobal("fetch", fetchMock);
    const args = {
      ...credentials,
      connectionId,
      accessToken: "stale",
      refreshToken: "stale",
      tokenExpiresAt: 1,
    };
    const first = t.action(internal.oauthActions.ensureValidToken, args);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // A late API 401 using the old token must not cancel the active refresh.
    await t.mutation(internal.connections.updateStatus, {
      connectionId,
      status: "expired",
      expectedAuth: { accessToken: "old-access" },
    });
    const second = t.action(internal.oauthActions.ensureValidToken, args);
    const both = Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body)).get("refresh_token"),
    ).toBe("old-refresh");
    response.resolve(refreshedResponse());
    await vi.advanceTimersByTimeAsync(500);
    expect(await both).toEqual(["new-access", "new-access"]);
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection).toMatchObject({
      status: "active",
      accessToken: "new-access",
      refreshToken: "new-refresh",
    });
    expect(connection?.tokenRefreshLease).toBeUndefined();
    expect(await t.action(internal.oauthActions.ensureValidToken, args)).toBe("new-access");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    200, 400,
  ])("does not overwrite or revoke a reconnected grant after HTTP %s", async (status) => {
    const t = createTest();
    const connectionId = await expiredConnection(t);
    const response = deferred<Response>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return response.promise;
      }),
    );
    const action = t.action(internal.oauthActions.ensureValidToken, {
      ...credentials,
      connectionId,
    });
    await started.promise;
    await t.mutation(internal.connections.createConnection, {
      userId: "refresh-user",
      provider: "whoop",
      accessToken: "reconnected-access",
      refreshToken: "reconnected-refresh",
      tokenExpiresAt: Date.now() + 3_600_000,
    });
    response.resolve(
      status === 200 ? refreshedResponse() : new Response("invalid_grant", { status }),
    );
    expect(await action).toBe("reconnected-access");
    expect(await t.run((ctx) => ctx.db.get(connectionId))).toMatchObject({
      status: "active",
      accessToken: "reconnected-access",
      refreshToken: "reconnected-refresh",
    });
  });

  it("does not restore credentials after disconnect during refresh", async () => {
    const t = createTest();
    const connectionId = await expiredConnection(t);
    const response = deferred<Response>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return response.promise;
      }),
    );
    const action = t.action(internal.oauthActions.ensureValidToken, {
      ...credentials,
      connectionId,
    });
    const rejected = expect(action).rejects.toThrow("disconnected");
    await started.promise;
    await t.mutation(api.connections.disconnect, { userId: "refresh-user", provider: "whoop" });
    response.resolve(refreshedResponse());
    await rejected;
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("inactive");
    expect(connection?.accessToken).toBeUndefined();
    expect(connection?.refreshToken).toBeUndefined();
  });

  it("recovers an abandoned lease and fences the former owner", async () => {
    const t = createTest();
    const connectionId = await expiredConnection(t);
    await t.run((ctx) =>
      ctx.db.patch(connectionId, {
        tokenRefreshLease: { owner: "crashed", expiresAt: Date.now() - 1 },
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => refreshedResponse()),
    );
    expect(
      await t.action(internal.oauthActions.ensureValidToken, { ...credentials, connectionId }),
    ).toBe("new-access");
    expect(
      await t.mutation(internal.oauthRefresh.finish, {
        connectionId,
        owner: "crashed",
        result: { kind: "failure", revoke: true },
      }),
    ).toBe(false);
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("active");
  });

  it("uses a non-expiring token without a refresh request", async () => {
    const t = createTest();
    const connectionId = await t.run((ctx) =>
      ctx.db.insert("connections", {
        userId: "polar-user",
        provider: "polar",
        accessToken: "polar-token",
        status: "active",
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await t.action(internal.oauthActions.ensureValidToken, { connectionId, provider: "polar" }),
    ).toBe("polar-token");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("releases the lease without revocation after a malformed token response", async () => {
    const t = createTest();
    const connectionId = await expiredConnection(t);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ refresh_token: "secret" })),
    );
    await expect(
      t.action(internal.oauthActions.ensureValidToken, { ...credentials, connectionId }),
    ).rejects.toThrow("missing access_token");
    const connection = await t.run((ctx) => ctx.db.get(connectionId));
    expect(connection?.status).toBe("active");
    expect(connection?.tokenRefreshLease).toBeUndefined();
    expect(connection?.refreshToken).toBe("old-refresh");
  });

  it("aborts a stuck refresh before the lease expires and permits a retry", async () => {
    vi.useFakeTimers();
    const t = createTest();
    const connectionId = await expiredConnection(t);
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("request aborted")));
            started.resolve();
          }),
      ),
    );
    const action = t.action(internal.oauthActions.ensureValidToken, {
      ...credentials,
      connectionId,
    });
    const rejected = expect(action).rejects.toThrow("request aborted");
    await started.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.tokenRefreshLease).toBeUndefined();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => refreshedResponse()),
    );
    expect(
      await t.action(internal.oauthActions.ensureValidToken, { ...credentials, connectionId }),
    ).toBe("new-access");
  });
});
