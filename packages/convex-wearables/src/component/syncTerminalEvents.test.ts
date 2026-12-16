import workflowTest from "@convex-dev/workflow/test";
import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { modules } from "./test.setup";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
async function setup() {
  const t = convexTest(schema, modules);
  t.registerComponent("outgoingWebhookWorkflow", workflowTest.schema, workflowTest.modules);
  workpoolTest.register(t, "outgoingWebhookWorkflow/workpool");
  await t.mutation(api.outgoingWebhooks.configureOutgoingWebhooks, { captureEnabled: true });
  await t.mutation(api.outgoingWebhooks.setWebhookUserTenant, {
    userId: "user",
    tenantId: "tenant",
  });
  const connectionId = await t.run((ctx) =>
    ctx.db.insert("connections", { userId: "user", provider: "whoop", status: "active" }),
  );
  const jobId: Id<"syncJobs"> = await t.mutation(internal.syncJobs.create, {
    connectionId,
    userId: "user",
    provider: "whoop",
    idempotencyKey: "same-window",
  });
  await t.mutation(internal.syncJobs.updateStatus, {
    jobId,
    status: "running",
    workflowId: "workflow-1",
    recordsProcessed: 7,
  });
  return { t, connectionId, jobId };
}

describe("terminal sync events", () => {
  it.each([
    {
      result: { kind: "success", returnValue: { recordsProcessed: 12 } },
      status: "completed",
      event: "sync.completed",
      count: 12,
    },
    {
      result: { kind: "failed", error: "provider unavailable" },
      status: "failed",
      event: "sync.failed",
      count: 7,
    },
  ])("captures $event exactly once from the workflow callback", async ({
    result,
    status,
    event,
    count,
  }) => {
    const { t, jobId } = await setup();
    const args = { workflowId: "workflow-1", context: { syncJobId: jobId }, result };
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, args);
    const first = await t.run((ctx) => ctx.db.get(jobId));
    vi.setSystemTime(Date.now() + 1);
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, args);
    await t.mutation(internal.syncJobs.updateStatus, {
      jobId,
      status: "running",
      recordsProcessed: 0,
    });
    const stored = await t.run(async (ctx) => ({
      job: await ctx.db.get(jobId),
      events: await ctx.db.query("outgoingWebhookEvents").collect(),
    }));
    expect(stored.job?.status).toBe(status);
    expect(stored.job?.completedAt).toBe(first?.completedAt);
    expect(stored.events.map((row) => row.eventType)).toEqual(["sync.started", event]);
    const terminal = stored.events.find((row) => row.eventType === event);
    expect(JSON.parse(terminal?.payloadJson ?? "{}").data.recordsProcessed).toBe(count);
  });

  it("does not turn cancellation into failure or allow a late completion to overwrite it", async () => {
    const { t, jobId } = await setup();
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, {
      workflowId: "workflow-1",
      context: { syncJobId: jobId },
      result: { kind: "canceled" },
    });
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, {
      workflowId: "workflow-1",
      context: { syncJobId: jobId },
      result: { kind: "success", returnValue: { recordsProcessed: 99 } },
    });
    expect((await t.run((ctx) => ctx.db.get(jobId)))?.status).toBe("canceled");
    expect(
      (await t.run((ctx) => ctx.db.query("outgoingWebhookEvents").collect())).map(
        (row) => row.eventType,
      ),
    ).toEqual(["sync.started"]);
  });

  it("ignores callbacks from a different workflow or for a deleted job", async () => {
    const { t, jobId } = await setup();
    const args = {
      workflowId: "stale-workflow",
      context: { syncJobId: jobId },
      result: { kind: "failed", error: "stale" },
    };
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, args);
    expect((await t.run((ctx) => ctx.db.get(jobId)))?.status).toBe("running");
    await t.run((ctx) => ctx.db.delete(jobId));
    await t.mutation(internal.syncWorkflow.handleConnectionSyncComplete, args);
    expect(await t.run((ctx) => ctx.db.query("outgoingWebhookEvents").collect())).toHaveLength(1);
  });

  it("gives a new sync of the same window its own started and terminal events", async () => {
    const { t, connectionId, jobId } = await setup();
    await t.mutation(internal.syncJobs.updateStatus, { jobId, status: "completed" });
    const second = await t.mutation(internal.syncJobs.create, {
      connectionId,
      userId: "user",
      provider: "whoop",
      idempotencyKey: "same-window",
    });
    await t.mutation(internal.syncJobs.updateStatus, { jobId: second, status: "completed" });
    const events = await t.run((ctx) => ctx.db.query("outgoingWebhookEvents").collect());
    expect(events.filter((row) => row.eventType === "sync.started")).toHaveLength(2);
    expect(events.filter((row) => row.eventType === "sync.completed")).toHaveLength(2);
  });
});
