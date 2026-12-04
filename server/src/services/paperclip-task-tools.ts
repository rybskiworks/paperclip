import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { agents, companyMemberships, issues, type Db } from "@paperclipai/db";
import { createPaperclipMcpServer } from "@paperclipai/mcp-server";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { agentRunWritesRevoked } from "../agent-run-cancellation.js";
import { forbidden, unprocessable } from "../errors.js";
import { captureRunIdentity } from "./run-identity.js";
import { boundRunIssueId } from "./run-task-binding.js";
import type { ToolGatewaySession } from "./tool-gateway.js";

export const PAPERCLIP_TASK_TOOLS_TEMPLATE_ID = "paperclip.task-tools";
const READ_TOOLS = new Set(["paperclipGetIssue", "paperclipListComments"]);
const TASK_TOOLS = new Set([
  ...READ_TOOLS,
  "paperclipAddComment",
  "paperclipUpdateIssue",
  "paperclipAskUserQuestions",
  "paperclipRequestConfirmation",
]);

// The package and executable are server dependencies, never connection input.
// Catalog schemas and handlers remain owned by the official MCP server.
export const PAPERCLIP_TASK_TOOLS_TEMPLATE = {
  name: "Paperclip task tools",
  command: process.execPath,
  args: [fileURLToPath(new URL("./stdio.js", import.meta.resolve("@paperclipai/mcp-server")))],
  envKeys: [] as string[],
  get tools() {
    const { tools } = createPaperclipMcpServer({
      apiUrl: "http://127.0.0.1/api", apiKey: "catalog-only",
      companyId: null, agentId: null, runId: null,
    });
    return tools.filter(tool => TASK_TOOLS.has(tool.name)).map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toJsonSchemaCompat(tool.schema, { target: "jsonSchema7", pipeStrategy: "input" }),
      annotations: { readOnlyHint: READ_TOOLS.has(tool.name) },
    }));
  },
};

export function assertPaperclipTaskToolCall(session: Pick<ToolGatewaySession, "issueId">, name: string, parameters: unknown) {
  if (!TASK_TOOLS.has(name)) {
    throw forbidden("This Paperclip tool is not available through the task connection", { code: "task_tool_not_allowed" });
  }
  const issueId = parameters && typeof parameters === "object" && !Array.isArray(parameters)
    ? (parameters as Record<string, unknown>).issueId : null;
  if (!session.issueId || issueId !== session.issueId) {
    throw forbidden("Task tools require the current run's exact issue ID", { code: "task_tool_issue_mismatch" });
  }
}

/** Revalidate the operation before dispatch and before disclosing its result. */
export async function assertPaperclipTaskToolAuthority(db: Db, session: ToolGatewaySession) {
  if (!session.agentId || !session.runId || !session.issueId) {
    throw forbidden("Paperclip task tools require an active issue-bound agent run", { code: "task_tool_run_required" });
  }
  const { run, context } = await captureRunIdentity(db, {
    companyId: session.companyId, agentId: session.agentId, runId: session.runId,
  });
  const responsibleUserId = context ? context.responsibleUserId : run.responsibleUserId;
  if (!context || agentRunWritesRevoked(run) || boundRunIssueId(run) !== session.issueId
    || !responsibleUserId || responsibleUserId !== session.responsibleUserId
    || (context?.id ?? null) !== (session.identityContextId ?? null)) {
    throw forbidden("The task tool's run identity is no longer current", { code: "task_tool_identity_changed" });
  }
  const [issue] = await db.select({
    assigneeAgentId: issues.assigneeAgentId, responsibleUserId: issues.responsibleUserId,
    checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
  }).from(issues).where(and(eq(issues.id, session.issueId), eq(issues.companyId, session.companyId)));
  if (!issue || issue.assigneeAgentId !== session.agentId || issue.responsibleUserId !== responsibleUserId
    || (issue.checkoutRunId && issue.checkoutRunId !== run.id)
    || (issue.executionRunId && issue.executionRunId !== run.id)) {
    throw forbidden("The run no longer owns this task", { code: "task_tool_assignment_changed" });
  }
  const [member] = await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, session.companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, responsibleUserId), eq(companyMemberships.status, "active"),
  ));
  const [agent] = await db.select({ adapterType: agents.adapterType }).from(agents).where(and(
    eq(agents.id, session.agentId), eq(agents.companyId, session.companyId),
  ));
  if (!member || !agent) throw forbidden("The run's responsible identity is no longer authorized", { code: "task_tool_identity_revoked" });
  return { run, context, agent, responsibleUserId };
}

export async function paperclipTaskToolEnvironment(db: Db, session: ToolGatewaySession): Promise<NodeJS.ProcessEnv> {
  const { run, context, agent, responsibleUserId } = await assertPaperclipTaskToolAuthority(db, session);
  const apiUrl = process.env.PAPERCLIP_API_URL?.trim();
  if (!apiUrl) throw unprocessable("Paperclip task tools require the server's API URL");
  const token = createLocalAgentJwt(run.agentId, session.companyId, agent.adapterType, run.id, responsibleUserId,
    undefined, undefined, context.id);
  if (!token) throw unprocessable("Paperclip run authentication is unavailable");
  return {
    PAPERCLIP_API_URL: apiUrl, PAPERCLIP_API_KEY: token,
    PAPERCLIP_COMPANY_ID: session.companyId, PAPERCLIP_AGENT_ID: run.agentId, PAPERCLIP_RUN_ID: run.id,
  };
}

