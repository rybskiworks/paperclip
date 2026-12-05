import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { heartbeatService } from "./heartbeat.js";
import { continuationCauseIsSystemOwned, continuationCauseIsSystemOwnedSql, continuesAutomatically, continuesAutomaticallySql } from "./continuation-cause.js";
import { continueHeldExecutions, ensureFreshContinuation, resetBacklogContinuationPacingForTests } from "./fresh-continuation-fallback.js";
import { deliverReconciledExecutions, markExecutionReconciliation, settleUnrecoverableExecutions, validateExecutionReconciliation } from "./execution-recovery-resolution.js";
import { legacyExecutionNeedsReconciliation, legacyExecutionNeedsReconciliationWithEvidence } from "./legacy-execution-recovery.js";
import { recoveryService } from "./recovery/service.js";
import { CONVERSATION_CONTINUATION_POLICY } from "./conversation-continuation.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const adapterType = "external_reconciliation_test";
const sourceRunId = randomUUID();
const marker = { kind: "reconciliation_required" as const, sourceRunId };

suite("external execution reconciliation", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let workspace: string;
  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "external-work-"));
    execFileSync("git", ["init", "--quiet", workspace]);
    temporary = await startEmbeddedPostgresTestDatabase("external-reconciliation-");
    db = createDb(temporary.connectionString);
    registerServerAdapter({ type: adapterType,
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
      execute: async () => ({
      exitCode: 1, signal: null, timedOut: false, errorCode: "external_outcome_unknown",
      errorMessage: "The external operation outcome could not be verified.",
      executionRecovery: marker,
    }) });
  }, 60_000);
  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    resetBacklogContinuationPacingForTests(db);
    await db.execute(sql`truncate table companies cascade`);
  });
  afterAll(async () => {
    unregisterServerAdapter(adapterType);
    await db?.$client.end();
    await temporary?.cleanup();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  async function fixture(marked = true, errorCode: string | null = "external_outcome_unknown") {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "External execution", issuePrefix: "EXT",
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId });
    await db.insert(agents).values({ id: agentId, companyId, name: "External agent", adapterType, status: "idle",
      adapterConfig: { cwd: workspace }, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const finishedAt = new Date(Date.now() - 60_000);
    await db.insert(issues).values({ id: issueId, companyId, title: "Finish the external task", status: "blocked",
      assigneeAgentId: agentId, responsibleUserId: userId, statusVersion: 4, blockedTransitionAt: finishedAt });
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
      runtimeMode: "legacy", invocationSource: "automation", triggerDetail: "system", status: "failed", errorCode,
      error: "External operation could not be verified", responsibleUserId: userId,
      createdAt: new Date(finishedAt.getTime() - 120_000), startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
      contextSnapshot: { issueId, wakeReason: "issue_recovery_action_restored", previousRunId: sourceRunId },
      resultJson: marked ? { executionRecovery: marker } : null }).returning();
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", status: "active", ownerType: "board", returnOwnerAgentId: agentId,
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${runId}`,
      nextAction: "Verify the previous execution and its effects.", createdAt: finishedAt,
      evidence: { runId, originalFailureCode: errorCode, nativeFailureBlock: { runId, statusVersion: 4 } } }).returning();
    return { companyId, agentId, issueId, userId, run: run!, hold: hold! };
  }

  it.each([true, false])("keeps TypeScript and SQL continuation decisions aligned (marked=%s)", async marked => {
    const f = await fixture(marked);
    const [row] = await db.select({ systemOwned: continuationCauseIsSystemOwnedSql("heartbeat_runs"),
      automatic: continuesAutomaticallySql("heartbeat_runs") }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(row).toEqual({ systemOwned: !marked, automatic: !marked });
    expect(continuationCauseIsSystemOwned(f.run)).toBe(!marked);
    expect(continuesAutomatically(f.run)).toBe(!marked);
  });

  it("keeps the unknown outcome held through repeated real recovery passes without successors or wakes", async () => {
    const f = await fixture();
    const heartbeat = heartbeatService(db);
    const wake = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup: wake, scheduleRecoveryRetry: async () => null });
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await heartbeat.scheduleBoundedRetry(f.run.id)).toMatchObject({ outcome: "not_scheduled" });
      await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId, skipRelatedRecovery: true });
      await recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: f.issueId });
      await continueHeldExecutions(db);
      await settleUnrecoverableExecutions(db);
      await deliverReconciledExecutions(db, wake);
    }
    expect(wake).not.toHaveBeenCalled();
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue?.status).toBe("blocked");
    const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(holds.length).toBeGreaterThan(0);
    for (const hold of holds) {
      expect(hold.evidence.freshContinuation).toBeUndefined();
      expect(hold.evidence.executionReconciliation).toBeUndefined();
    }
    expect((await heartbeat.getRun(f.run.id))?.resultJson?.executionRecovery).toEqual(marker);
  }, 60_000);

  it("does not bypass the marker through conversation policy or a missing failure code", async () => {
    const f = await fixture(true, null);
    const run = { ...f.run, resultJson: { ...f.run.resultJson, conversationContinuation: CONVERSATION_CONTINUATION_POLICY } };
    expect(legacyExecutionNeedsReconciliation(run)).toBe(true);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.run.id, trigger: "held_recovery" }))
      .toMatchObject({ kind: "person_owned", reason: "execution_reconciliation_required" });
  });

  it.each(["running", "succeeded"])("does not classify a %s run as failed recovery solely because it has a marker", async status => {
    const f = await fixture();
    const run = { ...f.run, status };
    expect(legacyExecutionNeedsReconciliation(run)).toBe(false);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
  });

  it("still continues an unmarked recoverable failure", async () => {
    const f = await fixture(false, "controller_lease_lost");
    await settleUnrecoverableExecutions(db);
    const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id));
    expect(hold).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(hold?.evidence).toMatchObject({ continuationDelivery: "pending", freshContinuation: { sourceRunId: f.run.id } });
  });

  it("preserves the existing operator proof and explicit continuation delivery", async () => {
    const f = await fixture();
    const decision = { runId: f.run.id, providerStopped: true as const, actionOutcome: "not_performed" as const,
      outcomeEvidence: "The provider's retained operation record confirms no action was performed and execution stopped." };
    await expect(validateExecutionReconciliation({ db, companyId: f.companyId, issueId: f.issueId,
      agentId: f.agentId, sourceRunId: f.run.id, decision })).resolves.toMatchObject({ id: f.run.id });
    await markExecutionReconciliation(db, f.hold, decision, f.userId);
    await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.id, f.hold.id));
    await db.update(issues).set({ status: "todo", blockedTransitionAt: null }).where(eq(issues.id, f.issueId));
    const wake = vi.fn(async (_agentId: string) => ({ id: randomUUID(), status: "queued" }) as never);
    await deliverReconciledExecutions(db, wake);
    await deliverReconciledExecutions(db, wake);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]?.[0]).toBe(f.agentId);
    const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id));
    expect(hold?.evidence).toMatchObject({ continuationDelivery: "delivered", executionReconciliation: { runId: f.run.id, actorId: f.userId } });
  });

  it("persists an adapter's terminal marker and retains it in bounded run projections", async () => {
    const f = await fixture();
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(f.agentId, "on_demand", {}, "manual");
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(stored).toMatchObject({ status: "failed", errorCode: "external_outcome_unknown", resultJson: { executionRecovery: marker } });
    await db.update(heartbeatRuns).set({ resultJson: { ...stored!.resultJson, payload: randomBytes(1_100_000).toString("hex") } })
      .where(eq(heartbeatRuns.id, run!.id));
    expect((await heartbeat.getRun(run!.id))?.resultJson).toMatchObject({ truncated: true, executionRecovery: marker });
    expect((await heartbeat.getRun(run!.id, { includeExecutionEvidence: true }))?.resultJson).toMatchObject({ executionRecovery: marker });
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.retryOfRunId, run!.id)))).toHaveLength(0);
  }, 60_000);
});
