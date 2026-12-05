import {
  Agent,
  CursorAgentError,
  type SDKAgent,
  type ToolName,
} from "@cursor/sdk";

import { WorkflowError } from "./errors.js";

const READ_ONLY_DENIED: ToolName[] = [
  "shell",
  "edit",
  "delete",
  "mcp",
  "task",
  "applyAgentDiff",
  "generateImage",
  "webSearch",
  "webFetch",
  "askQuestion",
];

const IMPLEMENTER_DENIED: ToolName[] = ["askQuestion", "task"];

export type AgentRole = "planner" | "implementer" | "reviewer";

export type AgentRun = {
  text: string;
  agentId: string;
  runId: string;
};

export async function runAgent(options: {
  role: AgentRole;
  runLabel: string;
  cwd: string;
  model: string;
  apiKey: string;
  prompt: string;
  sandbox: boolean;
  autoReview: boolean;
  readOnly: boolean;
}): Promise<AgentRun> {
  let agent: SDKAgent | undefined;
  try {
    agent = await Agent.create({
      apiKey: options.apiKey,
      name: `${options.role} ${options.runLabel}`,
      model: { id: options.model },
      mode: "agent",
      disallowedTools: options.readOnly ? READ_ONLY_DENIED : IMPLEMENTER_DENIED,
      local: {
        cwd: options.cwd,
        settingSources: ["project"],
        sandboxOptions: { enabled: options.sandbox },
        autoReview: options.autoReview,
      },
    });
    const run = await agent.send(options.prompt);
    process.stderr.write(`${options.role} agent ${agent.agentId} run ${run.id}\n`);
    const result = await run.wait();
    if (result.status !== "finished") {
      const detail = result.error?.message ?? "no error message";
      throw new WorkflowError(
        `${options.role} run ${run.id} ended with status ${result.status}: ${detail}`,
        2,
      );
    }
    return {
      text: result.result ?? "",
      agentId: agent.agentId,
      runId: run.id,
    };
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    if (error instanceof CursorAgentError) {
      throw new WorkflowError(
        `${options.role} did not start: ${error.message} (retryable=${error.isRetryable})`,
        1,
      );
    }
    throw error;
  } finally {
    if (agent) await agent[Symbol.asyncDispose]();
  }
}
