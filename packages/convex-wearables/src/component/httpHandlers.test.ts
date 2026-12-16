import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./_generated/api";
import {
  confirmStravaActivityDeletion,
  confirmStravaDeauthorization,
  extractWebhookSecretFromRequest,
  isValidStravaVerifyToken,
  isValidWebhookSecret,
} from "./httpHandlers";
import schema from "./schema";
import { modules } from "./test.setup";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Strava webhook verification", () => {
  it("accepts only the configured verification token", () => {
    expect(isValidStravaVerifyToken("expected-token", "expected-token")).toBe(true);
    expect(isValidStravaVerifyToken("wrong-token", "expected-token")).toBe(false);
  });

  it("fails closed when either token is missing", () => {
    expect(isValidStravaVerifyToken(null, "expected-token")).toBe(false);
    expect(isValidStravaVerifyToken("provided-token", undefined)).toBe(false);
  });

  it("validates webhook secret from header or query token", () => {
    const fromHeader = new Request("https://example.com/webhooks/strava", {
      headers: { "x-webhook-secret": "top-secret" },
    });
    const fromQuery = new Request("https://example.com/webhooks/strava?token=top-secret");
    expect(isValidWebhookSecret(extractWebhookSecretFromRequest(fromHeader), "top-secret")).toBe(
      true,
    );
    expect(isValidWebhookSecret(extractWebhookSecretFromRequest(fromQuery), "top-secret")).toBe(
      true,
    );
    expect(isValidWebhookSecret(extractWebhookSecretFromRequest(fromQuery), "wrong")).toBe(false);
  });

  it("confirms Strava deletions and deauthorizations against the Strava API before mutating state", async () => {
    const t = convexTest(schema, modules);

    const { connectionId, eventId } = await t.run(async (ctx) => {
      const connId = await ctx.db.insert("connections", {
        userId: "user-strava",
        provider: "strava",
        providerUserId: "999",
        accessToken: "strava-access-token",
        status: "active",
      });
      const sourceId = await ctx.db.insert("dataSources", {
        userId: "user-strava",
        provider: "strava",
        connectionId: connId,
        source: "strava",
      });
      const evtId = await ctx.db.insert("events", {
        dataSourceId: sourceId,
        userId: "user-strava",
        category: "workout",
        type: "running",
        startDatetime: Date.parse("2026-03-16T08:00:00Z"),
        externalId: "strava-12345",
      });
      return { connectionId: connId, eventId: evtId };
    });

    // Spoofed delete: Strava API says activity still exists (200) -> event preserved
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ id: 12345 }), { status: 200 })),
    );
    const spoofed = await t.action(api.httpHandlers.processStravaWebhookEvent, {
      payloadJson: JSON.stringify({
        object_type: "activity",
        object_id: 12345,
        aspect_type: "delete",
        owner_id: 999,
      }),
    });
    expect(spoofed.status).toBe(200);
    expect(await t.run((ctx) => ctx.db.get(eventId))).not.toBeNull();

    // Real delete: Strava API returns 404 -> event deleted
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response("Not found", { status: 404 })),
    );
    const confirmed = await t.action(api.httpHandlers.processStravaWebhookEvent, {
      payloadJson: JSON.stringify({
        object_type: "activity",
        object_id: 12345,
        aspect_type: "delete",
        owner_id: 999,
      }),
    });
    expect(confirmed.status).toBe(200);
    expect(await t.run((ctx) => ctx.db.get(eventId))).toBeNull();

    // Athlete deauthorization confirmed by 401 -> connection revoked
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response("Unauthorized", { status: 401 })),
    );
    const deauth = await t.action(api.httpHandlers.processStravaWebhookEvent, {
      payloadJson: JSON.stringify({
        object_type: "athlete",
        object_id: 999,
        aspect_type: "update",
        owner_id: 999,
        updates: { authorized: "false" },
      }),
    });
    expect(deauth.status).toBe(200);
    expect((await t.run((ctx) => ctx.db.get(connectionId)))?.status).toBe("revoked");

    // Direct helper retry checks on 500
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("Error", { status: 500 })));
    expect(await confirmStravaActivityDeletion("tok", 1)).toBe("retry");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("Error", { status: 500 })));
    expect(await confirmStravaDeauthorization("tok")).toBe("retry");
  });
});
