import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { settleConversationTurnForRun, settleRecoveredConversationReply } from "../services/agent-conversations.js";
import { heartbeatService } from "../services/heartbeat.js";
import { renderNativeSessionHandoff } from "../services/native-runtime/native-session-handoff.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("conversation settlement transfer", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-conversation-settlement-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); }, 60_000);

  async function seed(reply: "response" | "interaction" | "reset" | "none" = "response") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), wakeId = randomUUID();
    const padding = "saved conversation ".repeat(32_768);
    await db.insert(companies).values({ id: companyId, name: "Settlement transfer", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Conversation agent", role: "engineer" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Conversation", description: padding,
      status: "in_progress", conversationState: "active", conversationUserId: "conversation-owner",
      conversationAgentId: agentId, assigneeAgentId: agentId, conversationSessionGeneration: 3 });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded",
      contextSnapshot: { issueId, conversationSessionGeneration: 3, wakeCommentId: wakeId,
        conversationReset: reply === "reset", savedInput: padding },
      runnerProfileJson: { savedProfile: padding }, resultJson: { savedResult: padding },
      stdoutExcerpt: padding, stderrExcerpt: padding });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const wakeTime = new Date(Date.now() - 10_000);
    await db.insert(issueComments).values({ id: wakeId, companyId, issueId, authorUserId: "conversation-owner",
      body: padding, createdAt: wakeTime });
    if (reply === "response") await db.insert(issueComments).values({ companyId, issueId,
      createdByRunId: runId, authorAgentId: agentId, origin: "comment", body: padding });
    if (reply === "interaction") await db.insert(issueThreadInteractions).values({ companyId, issueId,
      sourceRunId: runId, createdByAgentId: agentId, status: "pending", kind: "request_confirmation", payload: { version: 1, prompt: "Approve?" } });
    return { companyId, agentId, issueId, runId, wakeId, wakeTime };
  }

  async function sourceDigests(input: Awaited<ReturnType<typeof seed>>) {
    return db.execute(sql`select
      (select encode(sha256(convert_to(jsonb_build_array(context_snapshot,runner_profile_json,result_json,stdout_excerpt,stderr_excerpt)::text,'UTF8')),'hex')
        from heartbeat_runs where id=${input.runId}::uuid) as run_digest,
      (select encode(sha256(convert_to(description,'UTF8')),'hex') from issues where id=${input.issueId}::uuid) as description_digest,
      (select encode(sha256(convert_to(jsonb_agg(jsonb_build_array(id,body) order by id)::text,'UTF8')),'hex')
        from issue_comments where issue_id=${input.issueId}::uuid) as comments_digest`);
  }

  async function useRecoveryHandoff(input: Awaited<ReturnType<typeof seed>>, generation = 3) {
    await db.update(issues).set({ conversationSessionGeneration: generation }).where(eq(issues.id, input.issueId));
    await db.update(heartbeatRuns).set({ contextSnapshot: {
      issueId: input.issueId, conversationSessionGeneration: generation, wakeReason: "issue_recovery_action_restored",
      paperclipFreshSessionHandoffMarkdown: renderNativeSessionHandoff({ issueId: input.issueId, generation,
        omittedEntriesAtLeast: 1, entries: [{ kind: "original_request", id: input.wakeId,
          body: "Tell me about your setup", author: "user", origin: "comment" }] }),
    } }).where(eq(heartbeatRuns.id, input.runId));
  }

  it.each(["direct wake", "recovery handoff"])("recovers an answered idle chat from %s after a later failed wake without dispatching another run", async source => {
    const input = await seed();
    if (source === "recovery handoff") await useRecoveryHandoff(input, 0);
    await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, input.issueId));
    const failedId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: failedId, companyId: input.companyId, agentId: input.agentId,
      status: "failed", errorCode: "stale_retry", createdAt: new Date(Date.now() + 1000),
      contextSnapshot: { issueId: input.issueId, conversationSessionGeneration: 3 },
      resultJson: { providerWorkStarted: false } });
    const before = await sourceDigests(input);
    const heartbeat = heartbeatService(db);
    try {
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: input.companyId, issueId: input.issueId });
      const [issue] = await db.select({ status: issues.status, state: issues.conversationState }).from(issues).where(eq(issues.id, input.issueId));
      expect(issue).toEqual({ status: "in_review", state: "waiting" });
      const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.companyId, input.companyId));
      expect(runs.map(run => run.id).sort()).toEqual([input.runId, failedId].sort());
      expect(await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, input.companyId))).toEqual([]);
      const [failed] = await db.select({ status: heartbeatRuns.status, result: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, failedId));
      expect(failed).toEqual({ status: "failed", result: { providerWorkStarted: false } });
      expect(await sourceDigests(input)).toEqual(before);
    } finally { await heartbeat.drainActiveRunExecutions(); }
  });

  it.each(["response", "interaction", "reset"] as const)("bounds %s settlement reads and retains all saved text and run payloads", async reply => {
    const input = await seed(reply), before = await sourceDigests(input);
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns, issues, issueComments }, capture);
    try { expect(await settleConversationTurnForRun(db, input.companyId, input.runId)).toBe(true); }
    finally { capture.flush(); }
    const reads = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1"
      && ["heartbeat_runs", "issues", "issue_comments"].includes(String(event.table))
      && (event.operation === "select" || event.operation === "execute"));
    expect(reads.reduce((sum, event) => sum + Number(event.calls), 0)).toBeGreaterThanOrEqual(4);
    expect(reads.reduce((sum, event) => sum + Number(event.responseValueBytes), 0)).toBeLessThan(16_384);
    const [issue] = await db.select({ status: issues.status, state: issues.conversationState }).from(issues).where(eq(issues.id, input.issueId));
    expect(issue).toEqual({ status: "in_review", state: "waiting" });
    expect(await sourceDigests(input)).toEqual(before);
  });

  it.each(["generation", "assignee", "in-progress", "blocked", "waiting", "checkout", "execution",
    "queued", "running", "scheduled_retry", "wake-queued", "wake-claimed", "wake-deferred_issue_execution",
    "hold-active", "hold-escalated", "none", "interaction", "reset", "deleted-reply", "missing-boundary"] as const)(
    "does not recover an older answer with %s", async fault => {
      const input = await seed(fault === "none" || fault === "interaction" || fault === "reset" ? fault : "response");
      await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, input.issueId));
      if (fault === "generation") await db.update(issues).set({ conversationSessionGeneration: 4 }).where(eq(issues.id, input.issueId));
      if (fault === "assignee") {
        const otherId = randomUUID();
        await db.insert(agents).values({ id: otherId, companyId: input.companyId, name: "Other agent" });
        await db.update(issues).set({ assigneeAgentId: otherId, conversationAgentId: otherId }).where(eq(issues.id, input.issueId));
      }
      if (fault === "waiting") await db.update(issues).set({ conversationState: "waiting" }).where(eq(issues.id, input.issueId));
      if (fault === "in-progress" || fault === "blocked") await db.update(issues)
        .set({ status: fault === "in-progress" ? "in_progress" : fault }).where(eq(issues.id, input.issueId));
      if (fault === "checkout" || fault === "execution") await db.update(issues)
        .set(fault === "checkout" ? { checkoutRunId: input.runId } : { executionRunId: input.runId }).where(eq(issues.id, input.issueId));
      if (fault === "queued" || fault === "running" || fault === "scheduled_retry") await db.insert(heartbeatRuns)
        .values({ companyId: input.companyId, agentId: input.agentId, status: fault, nativeIssueId: input.issueId });
      if (fault.startsWith("wake-")) await db.insert(agentWakeupRequests).values({ companyId: input.companyId,
        agentId: input.agentId, source: "on_demand", status: fault.slice(5), payload: { taskId: input.issueId } });
      if (fault.startsWith("hold-")) await db.insert(issueRecoveryActions).values({ companyId: input.companyId,
        sourceIssueId: input.issueId, kind: "execution", status: fault.slice(5), cause: "unknown_execution",
        fingerprint: randomUUID(), nextAction: "Reconcile execution" });
      if (fault === "deleted-reply") await db.update(issueComments).set({ deletedAt: new Date() })
        .where(eq(issueComments.createdByRunId, input.runId));
      if (fault === "missing-boundary") await db.update(heartbeatRuns).set({ contextSnapshot: {
        issueId: input.issueId, conversationSessionGeneration: 3, wakeCommentId: randomUUID(),
      } }).where(eq(heartbeatRuns.id, input.runId));
      const before = await db.select({ status: issues.status, state: issues.conversationState, version: issues.statusVersion })
        .from(issues).where(eq(issues.id, input.issueId));
      expect(await settleRecoveredConversationReply(db, input.companyId, input.issueId)).toBe(false);
      expect(await db.select({ status: issues.status, state: issues.conversationState, version: issues.statusVersion })
        .from(issues).where(eq(issues.id, input.issueId))).toEqual(before);
    });

  it.each(["direct wake", "recovery handoff"])("keeps a new user instruction actionable when recovering an older answer from %s", async source => {
    const input = await seed();
    if (source === "recovery handoff") await useRecoveryHandoff(input);
    await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, input.issueId));
    await db.insert(issueComments).values({ companyId: input.companyId, issueId: input.issueId,
      authorUserId: "conversation-owner", body: "Continue with this new instruction" });
    expect(await settleRecoveredConversationReply(db, input.companyId, input.issueId)).toBe(true);
    const [issue] = await db.select({ status: issues.status, state: issues.conversationState }).from(issues).where(eq(issues.id, input.issueId));
    expect(issue).toEqual({ status: "in_progress", state: "active" });
  });

  it.each(["generation", "missing-source", "typed-anchor"])("rejects a recovery handoff with %s mismatch", async fault => {
    const input = await seed();
    await useRecoveryHandoff(input);
    await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, input.issueId));
    if (fault === "generation") await db.update(heartbeatRuns).set({ contextSnapshot: sql`jsonb_set(${heartbeatRuns.contextSnapshot},
      '{paperclipFreshSessionHandoffMarkdown}', ${JSON.stringify(renderNativeSessionHandoff({ issueId: input.issueId, generation: 2,
        omittedEntriesAtLeast: 0, entries: [{ kind: "message", id: input.wakeId, body: "Old request", author: "user", origin: "comment" }] }))}::jsonb)` })
      .where(eq(heartbeatRuns.id, input.runId));
    if (fault === "missing-source") await db.update(issueComments).set({ deletedAt: new Date() }).where(eq(issueComments.id, input.wakeId));
    if (fault === "typed-anchor") await db.update(heartbeatRuns).set({ contextSnapshot: sql`jsonb_set(${heartbeatRuns.contextSnapshot},
      '{wakeCommentId}', ${JSON.stringify(randomUUID())}::jsonb)` }).where(eq(heartbeatRuns.id, input.runId));
    expect(await settleRecoveredConversationReply(db, input.companyId, input.issueId)).toBe(false);
  });

  it("rechecks a recovery hold committed while settlement waits for the issue lock", async () => {
    const input = await seed();
    await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, input.issueId));
    const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, input.issueId)).for("update");
      locked.resolve();
      await release.promise;
      await tx.insert(issueRecoveryActions).values({ companyId: input.companyId, sourceIssueId: input.issueId,
        kind: "execution", cause: "unknown_execution", fingerprint: randomUUID(), nextAction: "Reconcile execution" });
    });
    await locked.promise;
    const settlement = settleRecoveredConversationReply(db, input.companyId, input.issueId);
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and query ilike '%for update%' limit 1`);
        if (waiting.length > 0) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
    } finally { release.resolve(); await holder; }
    expect(await settlement).toBe(false);
    const [issue] = await db.select({ status: issues.status, state: issues.conversationState }).from(issues).where(eq(issues.id, input.issueId));
    expect(issue).toEqual({ status: "in_review", state: "active" });
  });

  it.each(["conversationReplyBoundaryCommentId", "wakeCommentId", "commentId"] as const)("keeps later user messages active through %s", async key => {
    const input = await seed();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: input.issueId,
      conversationSessionGeneration: 3, [key]: input.wakeId } }).where(eq(heartbeatRuns.id, input.runId));
    await db.insert(issueComments).values({ companyId: input.companyId, issueId: input.issueId,
      authorUserId: "conversation-owner", body: "A new instruction", createdAt: new Date(input.wakeTime.getTime() + 1000) });
    expect(await settleConversationTurnForRun(db, input.companyId, input.runId)).toBe(true);
    const [issue] = await db.select({ status: issues.status, state: issues.conversationState }).from(issues).where(eq(issues.id, input.issueId));
    expect(issue).toEqual({ status: "in_progress", state: "active" });
  });

  it.each(["missing", "company", "issue-company", "generation", "owner", "failed", "no-reply"] as const)("refuses to settle a %s mismatch", async fault => {
    const input = await seed(fault === "no-reply" ? "none" : "response");
    if (fault === "generation") await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: input.issueId,
      conversationSessionGeneration: 2, wakeCommentId: input.wakeId } }).where(eq(heartbeatRuns.id, input.runId));
    if (fault === "owner") {
      const otherRun = randomUUID();
      await db.insert(heartbeatRuns).values({ id: otherRun, companyId: input.companyId, agentId: input.agentId });
      await db.update(issues).set({ executionRunId: otherRun }).where(eq(issues.id, input.issueId));
    }
    if (fault === "failed") await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, input.runId));
    if (fault === "issue-company") {
      const otherCompany = randomUUID(), otherIssue = randomUUID(), otherAgent = randomUUID();
      await db.insert(companies).values({ id: otherCompany, name: "Other company", issuePrefix: otherCompany.slice(0, 8) });
      await db.insert(agents).values({ id: otherAgent, companyId: otherCompany, name: "Other agent" });
      await db.insert(issues).values({ id: otherIssue, companyId: otherCompany, title: "Other conversation",
        conversationUserId: "other-owner", conversationAgentId: otherAgent, assigneeAgentId: otherAgent,
        conversationState: "active", conversationSessionGeneration: 3 });
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: otherIssue, conversationSessionGeneration: 3,
        conversationReset: true } }).where(eq(heartbeatRuns.id, input.runId));
    }
    expect(await settleConversationTurnForRun(db, fault === "company" ? randomUUID() : input.companyId,
      fault === "missing" ? randomUUID() : input.runId)).toBe(false);
    const [issue] = await db.select({ status: issues.status }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
    expect(issue.status).toBe("in_progress");
  });
});
