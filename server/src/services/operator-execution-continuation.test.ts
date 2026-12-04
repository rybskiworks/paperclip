import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { heartbeatService } from "./heartbeat.js";
import { buildOperatorExecutionContinuation } from "./execution-continuation.js";
import { deliverReconciledExecutions, markExecutionReconciliation } from "./execution-recovery-resolution.js";
import { taskInterruptionPresentation } from "./task-interruption-presentation.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const adapterType = "operator_continuation_test";
suite("operator execution continuation", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let workspace: string;
  let entered: (ctx: AdapterExecutionContext) => void;
  let release: () => void;
  let entry: Promise<AdapterExecutionContext>;
  let gate: Promise<void>;
  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "operator-continuation-test-secret");
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    workspace = await mkdtemp(path.join(tmpdir(), "operator-work-"));
    execFileSync("git", ["init", "--quiet", workspace]);
    temporary = await startEmbeddedPostgresTestDatabase("operator-continuation-");
    db = createDb(temporary.connectionString);
    registerServerAdapter({ type: adapterType,
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
      execute: async ctx => { entered(ctx); await gate; return { exitCode: 1, signal: null, timedOut: false,
        errorCode: "fixture_finished", executionRecovery: { kind: "reconciliation_required" } }; },
    });
  }, 60_000);
  afterEach(async () => {
    release?.();
    await heartbeatService(db).drainActiveRunExecutions();
    await db.execute(sql`truncate table companies cascade`);
  });
  afterAll(async () => {
    unregisterServerAdapter(adapterType);
    vi.unstubAllEnvs();
    await db?.$client.end();
    await temporary?.cleanup();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  async function fixture(chat = false) {
    entry = new Promise(resolve => { entered = resolve; });
    gate = new Promise(resolve => { release = resolve; });
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`, emailVerified: true,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Operator continuation", issuePrefix: "OPC",
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "External agent", adapterType, status: "idle",
      adapterConfig: { cwd: workspace }, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const finishedAt = new Date(Date.now() - 60_000);
    await db.insert(issues).values({ id: issueId, companyId, title: "Continue the existing request", status: "blocked",
      assigneeAgentId: agentId, responsibleUserId: userId, statusVersion: 4, blockedTransitionAt: finishedAt,
      ...(chat ? { originKind: "conversation", conversationState: "active", conversationUserId: userId,
        conversationAgentId: agentId, conversationSessionGeneration: 0 } : {}) });
    const [source] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
      runtimeMode: "legacy", invocationSource: "on_demand", triggerDetail: "manual", status: "failed",
      errorCode: "external_outcome_unknown", error: "External outcome unknown", responsibleUserId: userId,
      createdAt: new Date(finishedAt.getTime() - 120_000), startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
      contextSnapshot: { issueId }, resultJson: { executionRecovery: { kind: "reconciliation_required", sourceRunId: runId } } }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", status: "active", ownerType: "board", returnOwnerAgentId: agentId,
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${runId}`,
      nextAction: "Reconcile the previous execution", evidence: { runId, originalFailureCode: "external_outcome_unknown" } }).returning();
    const board = express().use(express.json()).use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId }; next();
    }).use("/api", issueRoutes(db, {} as never)).use(errorHandler);
    const api = express().use(express.json())
      .use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }))
      .use("/api", agentRoutes(db)).use(errorHandler);
    const decision = { runId, providerStopped: true as const, actionOutcome: "not_performed" as const, outcomeEvidence:
      "The retained provider operation and effects records prove the attempt stopped before performing any action." };
    return { companyId, agentId, userId, issueId, source: source!, action: action!, board, api, decision };
  }

  async function resolve(f: Awaited<ReturnType<typeof fixture>>, outcome = "not_performed") {
    const response = await request(f.board).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send({
      actionId: f.action.id, outcome: "restored", sourceIssueStatus: "todo",
      executionReconciliation: { ...f.decision, actionOutcome: outcome }, resolutionNote: "Continue after inspecting the exact source." });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  }
  async function running(f: Awaited<ReturnType<typeof fixture>>) {
    await resolve(f);
    // The production delivery queue and dispatcher own admission and identity initialization.
    const heartbeat = heartbeatService(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const ctx = await Promise.race([entry, new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Fixture adapter did not start")), 15_000); timer.unref();
    })]);
    const token = createLocalAgentJwt(f.agentId, f.companyId, adapterType, ctx.runId, f.userId);
    expect(token).not.toBeNull();
    return { ...f, ctx, token: token! };
  }
  async function read(f: Awaited<ReturnType<typeof running>>) {
    const response = await request(f.api).get(`/api/heartbeat-runs/${f.ctx.runId}`).set("Authorization", `Bearer ${f.token}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.operatorContinuation;
  }
  async function projected(f: Awaited<ReturnType<typeof running>>) {
    return buildOperatorExecutionContinuation(db, { companyId: f.companyId, agentId: f.agentId, runId: f.ctx.runId });
  }

  it.each([false, true])("projects the actual Board→queue→dispatch proof and fresh authenticated read (Chat=%s)", async chat => {
    const f = await running(await fixture(chat));
    expect(f.ctx.operatorContinuation).toMatchObject({ version: 1, kind: "operator_reconciled_not_performed",
      companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, runId: f.ctx.runId,
      responsibleUserId: f.userId, recoveryActionId: f.action.id, sourceRunId: f.source.id, verifiedRunIds: [f.source.id],
      decisions: [{ runId: f.source.id, operatorUserId: f.userId, actionOutcome: "not_performed" }] });
    expect(await read(f)).toEqual(f.ctx.operatorContinuation);
    const [currentIssue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(await taskInterruptionPresentation(db, currentIssue!)).toMatchObject({ state: "working", canRetry: false,
      observedRunId: f.ctx.runId });
    if (!chat) expect(await heartbeatService(db).checkAssignedWorkInvariant({ companyId: f.companyId, issueId: f.issueId }))
      .toMatchObject({ outcome: "ok", verdict: { clause: "live_run", runId: f.ctx.runId } });
    if (chat) expect(f.ctx.executionContinuation).toBeNull();
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(action?.evidence.executionReconciliation).toMatchObject({ operatorAuthorization: { kind: "board_execution_reconciliation", userId: f.userId } });
  }, 30_000);

  it("keeps lineage proof after owned done while fresh identity, cancellation and foreign ownership revoke it", async () => {
    const f = await running(await fixture());
    const before = await read(f);
    await db.update(issues).set({ status: "done", completedAt: new Date(), executionRunId: null, checkoutRunId: null })
      .where(eq(issues.id, f.issueId));
    expect(await read(f)).toEqual(before);
    await db.update(issues).set({ executionRunId: f.source.id }).where(eq(issues.id, f.issueId));
    expect(await read(f)).toBeNull();
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
    await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } }).where(eq(heartbeatRuns.id, f.ctx.runId));
    expect(await projected(f)).toBeNull();
    await db.update(heartbeatRuns).set({ resultJson: { freshContinuationSupersededAt: new Date().toISOString() } }).where(eq(heartbeatRuns.id, f.ctx.runId));
    expect(await projected(f)).toBeNull();
    await db.update(heartbeatRuns).set({ resultJson: null }).where(eq(heartbeatRuns.id, f.ctx.runId));
    await db.update(issues).set({ responsibleUserId: "different-user" }).where(eq(issues.id, f.issueId));
    expect(await projected(f)).toBeNull();
  }, 30_000);

  it.each(["completed", "mixed"])("does not turn a %s outcome into fresh replay permission", async outcome => {
    const f = await fixture();
    await resolve(f, outcome);
    await deliverReconciledExecutions(db, heartbeatService(db).wakeup);
    const ctx = await entry;
    expect(ctx.operatorContinuation).toBeNull();
  }, 30_000);

  it.each(["untyped", "automatic", "wrong-source", "wrong-user", "stale-action", "other-run", "wrong-wake", "identity", "outcome"])
    ("withholds the fresh projection for %s evidence", async fault => {
      const f = await running(await fixture());
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
      const evidence = structuredClone(action!.evidence);
      const decision = evidence.executionReconciliation as Record<string, unknown>;
      const authorization = decision.operatorAuthorization as Record<string, unknown>;
      if (fault === "untyped") delete decision.operatorAuthorization;
      if (fault === "automatic") { delete decision.operatorAuthorization; evidence.freshContinuation = { policy: "isolated" }; decision.providerStopProof = "isolated"; }
      if (fault === "wrong-source") authorization.runId = randomUUID();
      if (fault === "wrong-user") authorization.responsibleUserId = "other-user";
      if (fault === "stale-action") evidence.continuationDelivery = "invalidated";
      if (fault === "other-run") evidence.continuationRunId = randomUUID();
      await db.update(issueRecoveryActions).set({ evidence, ...(fault === "outcome" ? { outcome: "false_positive" } : {}) })
        .where(eq(issueRecoveryActions.id, f.action.id));
      if (fault === "wrong-wake") await db.update(agentWakeupRequests).set({ requestedByActorId: "other-system" }).where(eq(agentWakeupRequests.runId, f.ctx.runId));
      if (fault === "identity") await db.update(heartbeatRuns).set({ activeIdentityContextId: randomUUID() }).where(eq(heartbeatRuns.id, f.ctx.runId));
      expect(await projected(f)).toBeNull();
    }, 30_000);

  it("requires every unknown predecessor, not just an operator-resolved guard", async () => {
    const f = await running(await fixture());
    const oldId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: oldId, companyId: f.companyId, agentId: f.agentId,
      scopeKind: "issue", issueId: f.issueId, status: "failed", responsibleUserId: f.userId,
      contextSnapshot: { issueId: f.issueId }, finishedAt: new Date(Date.now() - 120_000),
      resultJson: { executionRecovery: { kind: "reconciliation_required", sourceRunId: oldId } } });
    await db.update(heartbeatRuns).set({ retryOfRunId: oldId, contextSnapshot: { issueId: f.issueId, retryOfRunId: oldId } })
      .where(eq(heartbeatRuns.id, f.source.id));
    expect(await projected(f)).toBeNull();
    const [oldAction] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", status: "resolved", outcome: "restored", resolvedAt: new Date(), ownerType: "board",
      returnOwnerAgentId: f.agentId, cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${oldId}`,
      nextAction: "Reconcile the source", evidence: { runId: oldId } }).returning();
    await markExecutionReconciliation(db, oldAction!, { ...f.decision, runId: oldId, actionOutcome: "not_performed" }, f.userId,
      undefined, { operator: { userId: f.userId } });
    expect(await projected(f)).toMatchObject({ verifiedRunIds: [f.source.id, oldId], decisions: [{ runId: f.source.id }, { runId: oldId }] });
    // The generic affirmative bootstrap contract needs no operator claim for an older no-work source.
    await db.update(heartbeatRuns).set({ resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } })
      .where(eq(heartbeatRuns.id, oldId));
    expect((await projected(f))?.decisions).toHaveLength(1);
    await db.update(heartbeatRuns).set({ retryOfRunId: f.source.id }).where(eq(heartbeatRuns.id, oldId));
    expect(await projected(f)).toBeNull();
  }, 30_000);

  it("does not trust caller context or grant a historical run retry permission", async () => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, operatorContinuation: { kind: "operator_reconciled_not_performed" } } })
      .where(eq(heartbeatRuns.id, f.source.id));
    expect(await buildOperatorExecutionContinuation(db, { companyId: f.companyId, agentId: f.agentId, runId: f.source.id })).toBeNull();
    const token = createLocalAgentJwt(f.agentId, f.companyId, adapterType, f.source.id, f.userId);
    const response = await request(f.api).get(`/api/heartbeat-runs/${f.source.id}`).set("Authorization", `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body.operatorContinuation).toBeNull();
  });

  it("retains historical fallback evidence without confusing it with the new explicit Board decision", async () => {
    const f = await running(await fixture());
    const before = await projected(f);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    await db.update(issueRecoveryActions).set({ evidence: { ...action!.evidence,
      freshContinuation: { recordedAt: new Date(0).toISOString(), sourceRunId: f.source.id } } })
      .where(eq(issueRecoveryActions.id, f.action.id));
    expect(await projected(f)).toEqual(before);
  }, 30_000);

  it("rejects missing, conflicting, foreign and uncovered provenance without a history-wide scan", async () => {
    const f = await running(await fixture());
    for (const patch of [
      { contextSnapshot: { issueId: f.issueId, retryReason: "continuation_recovery" } },
      { contextSnapshot: { issueId: f.issueId, retryOfRunId: randomUUID() } },
      { contextSnapshot: { issueId: f.issueId, retryOfRunId: randomUUID(), dispositionRepairSourceRunId: randomUUID() } },
      { contextSnapshot: { issueId: randomUUID() } },
      { responsibleUserId: "foreign-user" },
      { scopeKind: "company" as const, issueId: null, contextSnapshot: {} },
      { status: "running" },
      { resultJson: { executionRecovery: { kind: "reconciliation_required", sourceRunId: randomUUID() } } },
    ]) {
      await db.update(heartbeatRuns).set({ contextSnapshot: f.source.contextSnapshot, responsibleUserId: f.userId,
        scopeKind: "issue", issueId: f.issueId, status: "failed", resultJson: f.source.resultJson, ...patch }).where(eq(heartbeatRuns.id, f.source.id));
      expect(await projected(f), JSON.stringify(patch)).toBeNull();
    }
    await db.update(heartbeatRuns).set({ contextSnapshot: f.source.contextSnapshot, responsibleUserId: f.userId,
      scopeKind: "issue", issueId: f.issueId, status: "failed", resultJson: f.source.resultJson }).where(eq(heartbeatRuns.id, f.source.id));
    const [current] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.ctx.runId));
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...current!.contextSnapshot,
      source: "ordinary_message", operatorContinuation: f.ctx.operatorContinuation } }).where(eq(heartbeatRuns.id, f.ctx.runId));
    expect(await read(f)).toBeNull();
  }, 30_000);

  it("accepts the complete 32-run bound and rejects one more predecessor", async () => {
    const f = await running(await fixture());
    const ids = Array.from({ length: 32 }, () => randomUUID());
    // Insert roots first so the actual retry FK remains enforced.
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      await db.insert(heartbeatRuns).values({ id: ids[index]!, companyId: f.companyId, agentId: f.agentId,
        issueId: f.issueId, scopeKind: "issue", status: "failed", responsibleUserId: f.userId,
        finishedAt: new Date(Date.now() - 120_000), contextSnapshot: { issueId: f.issueId },
        retryOfRunId: ids[index + 1] ?? null, resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    }
    await db.update(heartbeatRuns).set({ retryOfRunId: ids[1] }).where(eq(heartbeatRuns.id, f.source.id));
    expect((await projected(f))?.verifiedRunIds).toHaveLength(32);
    await db.update(heartbeatRuns).set({ retryOfRunId: ids[0] }).where(eq(heartbeatRuns.id, f.source.id));
    expect(await projected(f)).toBeNull();
  }, 30_000);
});
