import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { addedDirectDependencies, classifyAudit } from "./audit.js";
import { runAgent, type AgentRun } from "./agents.js";
import { WorkflowError } from "./errors.js";
import {
  GitError,
  addWorktree,
  branchExists,
  changedSince,
  commitExists,
  commitAll,
  commitsSince,
  diffSince,
  diffWorktree,
  fileAtRev,
  fingerprint,
  ignoreAgentRuns,
  restorePaths,
  resetSoft,
  resolveRepo,
  restoreClean,
  snapshot,
  upstreamSha,
  ensureFeatureBranch,
} from "./git.js";
import { renderHandoff, renderReview, scopeForFix, type Handoff, type TaskReport } from "./handoff.js";
import { taskBranchName } from "./names.js";
import {
  isInstallManifest,
  parseReview,
  parseTaskList,
  partitionOutsideScope,
  pathsOutsideScope,
  withTypecheckScope,
  type Finding,
  type Review,
  type Task,
} from "./schemas.js";
import { runCommand } from "./shell.js";

export type OrchestrateOptions = {
  repo: string;
  base: string;
  feature: string;
  requirementsPath: string;
  testCommand?: string;
  lintCommand?: string;
  typecheckCommand?: string;
  auditCommand?: string;
  model: string;
  allowExtraPaths: boolean;
  runId: string;
};

const PROMPTS = path.resolve(fileURLToPath(new URL("..", import.meta.url)), "prompts");

export async function orchestrate(options: OrchestrateOptions): Promise<void> {
  const apiKey = process.env.CURSOR_API_KEY?.trim();
  if (!apiKey) {
    throw new WorkflowError("Set CURSOR_API_KEY to a Cursor user or service-account key.", 1);
  }
  const requirements = await readRequired(options.requirementsPath);
  const repo = await resolveRepoOrExit(options.repo);
  if (!(await gitStep(() => commitExists(repo, options.base)))) {
    throw new WorkflowError(`Base ${options.base} is not a commit in ${repo}.`, 1);
  }
  const featureState = await gitStep(() =>
    ensureFeatureBranch(repo, options.feature, options.base),
  );
  const taskBranch = taskBranchName(options.feature, options.runId);
  if (await gitStep(() => branchExists(repo, taskBranch))) {
    throw new WorkflowError(`Task branch ${taskBranch} already exists.`, 3);
  }

  const runDir = path.join(repo, ".agent-runs", options.runId);
  const worktree = path.join(runDir, "worktree");
  await mkdir(runDir, { recursive: true });
  const handoff: Handoff = {
    status: "failed",
    repo,
    base: options.base,
    feature: options.feature,
    featureCreated: featureState === "created",
    taskBranch,
    worktree,
    runDir,
    commits: "",
    tasks: [],
    testCommand: options.testCommand,
    lintCommand: options.lintCommand,
    typecheckCommand: options.typecheckCommand,
    auditCommand: options.auditCommand,
  };

  try {
    await gitStep(() => ignoreAgentRuns(repo));
    await copyFile(options.requirementsPath, path.join(runDir, "requirements.md"));
    await gitStep(() => addWorktree(repo, worktree, taskBranch, options.feature));
    log(`Feature branch ${options.feature} (${featureState})`);
    log(`Task branch ${taskBranch}`);
    log(`Worktree ${worktree}`);

    const tasks = await plan(options, apiKey, worktree, runDir, requirements);
    await writeText(path.join(runDir, "tasks.json"), `${JSON.stringify(tasks, null, 2)}\n`);

    for (const task of tasks) {
      handoff.tasks.push(await implementTask(options, apiKey, worktree, runDir, task, task.scope));
    }

    let review = await reviewOnce(options, apiKey, worktree, runDir, tasks, "review");
    const blockers = review.findings.filter((finding) => finding.severity === "blocker");
    if (blockers.length > 0) {
      log("Review found blockers. Running one fix pass.");
      const fix = fixTask(tasks, blockers);
      handoff.tasks.push(
        await implementTask(options, apiKey, worktree, runDir, fix, fix.scope),
      );
      review = await reviewOnce(options, apiKey, worktree, runDir, tasks, "review-final");
    }

    handoff.review = review;
    handoff.commits = await gitStep(() => commitsSince(worktree, options.feature));
    handoff.status = "finished";
    await writeText(path.join(runDir, "handoff.md"), renderHandoff(handoff));
    log(`Handoff ${path.join(runDir, "handoff.md")}`);
  } catch (error) {
    handoff.status = "failed";
    handoff.reason = error instanceof Error ? error.message : String(error);
    try {
      handoff.commits = await commitsSince(worktree, options.feature);
    } catch {
      handoff.commits = "";
    }
    await writeText(path.join(runDir, "handoff.md"), renderHandoff(handoff));
    throw error;
  }
}

async function plan(
  options: OrchestrateOptions,
  apiKey: string,
  worktree: string,
  runDir: string,
  requirements: string,
): Promise<Task[]> {
  const before = await gitStep(() => snapshot(worktree));
  const upstream = await gitStep(() => upstreamSha(worktree));
  const instructions = await readFile(path.join(PROMPTS, "planner.md"), "utf8");
  const prompt = [instructions, "", ...commandLines(options), "", "## Requirements", "", requirements, ""].join(
    "\n",
  );
  const result = await runAgent({
    role: "planner",
    runLabel: options.runId,
    cwd: worktree,
    model: options.model,
    apiKey,
    prompt,
    sandbox: true,
    autoReview: false,
    readOnly: true,
  });
  await writeRun(path.join(runDir, "planner.md"), prompt, result);
  await assertUntouched(worktree, before, upstream, "Planner");
  try {
    return withTypecheckScope(parseTaskList(result.text), options.typecheckCommand);
  } catch (error) {
    throw new WorkflowError(messageOf(error), 3);
  }
}

async function implementTask(
  options: OrchestrateOptions,
  apiKey: string,
  worktree: string,
  runDir: string,
  task: Task,
  scope: string[],
): Promise<TaskReport> {
  const report: TaskReport = { id: task.id, title: task.title, attempts: 0 };
  let feedback = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    report.attempts = attempt;
    const before = await gitStep(() => snapshot(worktree));
    const beforeFiles = await gitStep(() => fingerprint(worktree));
    const upstream = await gitStep(() => upstreamSha(worktree));
    const prompt = await implementPrompt(task, feedback, options);
    const result = await runAgent({
      role: "implementer",
      runLabel: `${options.runId} ${task.id}`,
      cwd: worktree,
      model: options.model,
      apiKey,
      prompt,
      sandbox: false,
      autoReview: true,
      readOnly: false,
    });
    await writeRun(taskFile(runDir, task.id, `attempt-${attempt}.md`), prompt, result);
    await assertAgentDidNotCommit(worktree, before.head, upstream, task.id);

    const changed = changedSince(beforeFiles, await gitStep(() => fingerprint(worktree)));
    if (changed.length === 0 && attempt === 1) {
      throw new WorkflowError(`Task ${task.id} did not change any files.`, 3);
    }
    if (changed.length > 0 && !options.allowExtraPaths) {
      const outside = pathsOutsideScope(changed, scope);
      const { manifests, blocked } = partitionOutsideScope(outside);
      if (manifests.length > 0) {
        log(
          `Task ${task.id} updated install manifests outside its scope: ${manifests.join(", ")}. Keeping them.`,
        );
      }
      if (blocked.length > 0) {
        await gitStep(() => restorePaths(worktree, blocked));
        feedback = scopeFeedback(blocked);
        if (attempt === 1) {
          log(`Task ${task.id} changed paths outside its scope. Reverted them and retrying once.`);
          continue;
        }
        throw new WorkflowError(
          `Task ${task.id} changed paths outside its scope: ${blocked.join(", ")}`,
          3,
        );
      }
    }

    if (options.testCommand) {
      const test = await runCommand(worktree, options.testCommand);
      report.testExit = test.code;
      await writeText(taskFile(runDir, task.id, `test-${attempt}.log`), formatCommandLog(test));
      if (test.code !== 0) {
        feedback = commandFeedback("test", test);
        if (attempt === 1) {
          log(`Task ${task.id} tests failed. Retrying once.`);
          continue;
        }
        throw new WorkflowError(`Task ${task.id} tests failed twice. See ${runDir}.`, 3);
      }
    }

    if (options.lintCommand) {
      const lint = await runCommand(worktree, options.lintCommand);
      report.lintExit = lint.code;
      await writeText(taskFile(runDir, task.id, `lint-${attempt}.log`), formatCommandLog(lint));
      if (lint.code !== 0) {
        feedback = commandFeedback("lint", lint);
        if (attempt === 1) {
          log(`Task ${task.id} lint failed. Retrying once.`);
          continue;
        }
        throw new WorkflowError(`Task ${task.id} lint failed twice. See ${runDir}.`, 3);
      }
    }

    if (options.typecheckCommand) {
      const typecheck = await runCommand(worktree, options.typecheckCommand);
      report.typecheckExit = typecheck.code;
      await writeText(
        taskFile(runDir, task.id, `typecheck-${attempt}.log`),
        formatCommandLog(typecheck),
      );
      if (typecheck.code !== 0) {
        feedback = commandFeedback("typecheck", typecheck);
        if (attempt === 1) {
          log(`Task ${task.id} typecheck failed. Retrying once.`);
          continue;
        }
        throw new WorkflowError(`Task ${task.id} typecheck failed twice. See ${runDir}.`, 3);
      }
    }

    if (options.auditCommand && changed.some((file) => isInstallManifest(file))) {
      const packageFiles = changed.filter(
        (file) => isInstallManifest(file) && file.endsWith("package.json"),
      );
      const beforePackages = new Map<string, string>();
      const afterPackages = new Map<string, string>();
      for (const file of packageFiles) {
        beforePackages.set(file, (await gitStep(() => fileAtRev(worktree, "HEAD", file))) ?? "");
        try {
          afterPackages.set(file, await readFile(path.join(worktree, file), "utf8"));
        } catch {
          afterPackages.set(file, "");
        }
      }
      const added = addedDirectDependencies(beforePackages, afterPackages);
      const audit = await runCommand(worktree, options.auditCommand);
      const classified = classifyAudit(audit.stdout, added);
      await writeText(
        taskFile(runDir, task.id, `audit-${attempt}.log`),
        formatAuditLog(audit, classified),
      );
      if (classified.blocking.length > 0) {
        feedback = [
          "A new direct dependency has a high or critical advisory:",
          ...classified.blocking.map((line) => `- ${line}`),
          "",
          "Remove that dependency or choose a version without the advisory.",
        ].join("\n");
        if (attempt === 1) {
          log(`Task ${task.id} dependency audit failed. Retrying once.`);
          continue;
        }
        throw new WorkflowError(
          `Task ${task.id} added a direct dependency with a high or critical advisory: ${classified.blocking.join(", ")}`,
          3,
        );
      }
    }

    if (!options.testCommand) {
      log(`Task ${task.id} was not committed because no test command was set.`);
      return report;
    }

    const subject = `${task.id}: ${task.title.replace(/\s+/g, " ").trim()}`;
    report.commit = await gitStep(() => commitAll(worktree, subject));
    log(`Committed ${report.commit.slice(0, 12)} ${subject}`);
    return report;
  }
  throw new WorkflowError(`Task ${task.id} did not finish.`, 3);
}

async function reviewOnce(
  options: OrchestrateOptions,
  apiKey: string,
  worktree: string,
  runDir: string,
  tasks: Task[],
  label: string,
): Promise<Review> {
  const before = await gitStep(() => snapshot(worktree));
  const upstream = await gitStep(() => upstreamSha(worktree));
  const instructions = await readFile(path.join(PROMPTS, "reviewer.md"), "utf8");
  const prompt = [
    instructions,
    "",
    "## Tasks",
    "",
    JSON.stringify(tasks, null, 2),
    "",
    "## Diff against the feature branch",
    "",
    clip(await gitStep(() => diffSince(worktree, options.feature))),
    "",
    "## Uncommitted diff",
    "",
    clip(await gitStep(() => diffWorktree(worktree))),
    "",
    "## Command logs",
    "",
    await commandLogs(runDir),
  ].join("\n");
  const result = await runAgent({
    role: "reviewer",
    runLabel: `${options.runId} ${label}`,
    cwd: worktree,
    model: options.model,
    apiKey,
    prompt,
    sandbox: true,
    autoReview: false,
    readOnly: true,
  });
  await writeRun(path.join(runDir, `${label}.transcript.md`), prompt, result);
  await assertUntouched(worktree, before, upstream, "Reviewer");
  try {
    const review = parseReview(result.text);
    const body = `${JSON.stringify(review, null, 2)}\n`;
    await writeText(path.join(runDir, `${label}.json`), body);
    await writeText(path.join(runDir, "review.json"), body);
    await writeText(path.join(runDir, "review.md"), renderReview(review));
    return review;
  } catch (error) {
    throw new WorkflowError(messageOf(error), 3);
  }
}

async function assertUntouched(
  worktree: string,
  before: { head: string; porcelain: string },
  upstream: string | null,
  role: string,
): Promise<void> {
  const after = await gitStep(() => snapshot(worktree));
  const currentUpstream = await gitStep(() => upstreamSha(worktree));
  if (currentUpstream !== upstream) {
    throw new WorkflowError(`${role} changed the upstream. The script stopped.`, 3);
  }
  if (after.head === before.head && after.porcelain === before.porcelain) return;
  await gitStep(() => restoreClean(worktree, before.head));
  throw new WorkflowError(
    `${role} changed the worktree. Those edits were discarded and the run stopped.`,
    3,
  );
}

async function assertAgentDidNotCommit(
  worktree: string,
  head: string,
  upstream: string | null,
  taskId: string,
): Promise<void> {
  const after = await gitStep(() => snapshot(worktree));
  const currentUpstream = await gitStep(() => upstreamSha(worktree));
  if (currentUpstream !== upstream) {
    throw new WorkflowError(
      `Implementer changed the upstream while working on ${taskId}. The script stopped.`,
      3,
    );
  }
  if (after.head === head) return;
  await gitStep(() => resetSoft(worktree, head));
  throw new WorkflowError(
    `Implementer committed on ${taskId}. The task branch was moved back to ${head} and the changes were left in the worktree.`,
    3,
  );
}

function fixTask(tasks: Task[], blockers: Finding[]): Task {
  return {
    id: "review-fix",
    title: "Address review blockers",
    dependsOn: [],
    scope: scopeForFix(tasks, blockers),
    acceptance: blockers.map((finding) => `${finding.path}: ${finding.summary}`),
    outOfScope: ["Do not make changes beyond these blockers."],
  };
}

function commandLines(options: OrchestrateOptions): string[] {
  const lines: string[] = [];
  if (options.testCommand) lines.push(`Test command: ${options.testCommand}`);
  if (options.lintCommand) lines.push(`Lint command: ${options.lintCommand}`);
  if (options.typecheckCommand) lines.push(`Typecheck command: ${options.typecheckCommand}`);
  return lines;
}

async function implementPrompt(task: Task, feedback: string, options: OrchestrateOptions): Promise<string> {
  const instructions = await readFile(path.join(PROMPTS, "implementer.md"), "utf8");
  const lines = [
    instructions,
    "",
    ...(options.testCommand
      ? commandLines(options)
      : ["No test command was configured. Do not commit.", ...commandLines(options)]),
  ];
  if (options.auditCommand) {
    lines.push(
      `Dependency audit: ${options.auditCommand}. A new direct dependency with a high or critical advisory fails the task.`,
    );
  }
  lines.push("", "## Task", "", JSON.stringify(task, null, 2));
  if (feedback) lines.push("", "## Previous attempt failed", "", feedback);
  return lines.join("\n");
}

async function commandLogs(runDir: string): Promise<string> {
  const root = path.join(runDir, "tasks");
  let entries: string[] = [];
  try {
    entries = await walkLogs(root);
  } catch {
    return "No command logs.";
  }
  if (entries.length === 0) return "No command logs.";
  const parts: string[] = [];
  for (const file of entries) {
    const body = await readFile(file, "utf8");
    parts.push(`### ${path.relative(runDir, file)}`, "", tail(body), "");
  }
  return parts.join("\n");
}

async function walkLogs(dir: string): Promise<string[]> {
  const found: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await walkLogs(full)));
    } else if (entry.name.endsWith(".log")) {
      found.push(full);
    }
  }
  return found.sort();
}

async function resolveRepoOrExit(input: string): Promise<string> {
  try {
    return await resolveRepo(input);
  } catch (error) {
    if (error instanceof GitError) throw new WorkflowError(error.message, 1);
    throw error;
  }
}

async function readRequired(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new WorkflowError(`Cannot read requirements: ${messageOf(error)}`, 1);
  }
}

async function gitStep<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    if (error instanceof GitError) throw new WorkflowError(error.message, 3);
    throw error;
  }
}

function scopeFeedback(blocked: string[]): string {
  return [
    "You changed paths outside this task's scope. Those edits were reverted:",
    ...blocked.map((file) => `- ${file}`),
    "",
    "Change only paths in scope. An install may still update a package manifest or lockfile, such as package.json or package-lock.json, when that file is outside scope. Leave every other outside path unchanged.",
  ].join("\n");
}

function commandFeedback(
  kind: string,
  result: { code: number; stdout: string; stderr: string },
): string {
  return `The ${kind} command failed with exit ${result.code}.\n\n${tail(result.stdout)}\n${tail(result.stderr)}`;
}

function formatCommandLog(result: { code: number; stdout: string; stderr: string }): string {
  return `exit ${result.code}\n\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;
}

function formatAuditLog(
  result: { code: number; stdout: string; stderr: string },
  classified: { blocking: string[]; residual: string[] },
): string {
  const blocking = classified.blocking.length
    ? classified.blocking.map((line) => `- ${line}`).join("\n")
    : "None.";
  const residual = classified.residual.length
    ? classified.residual.map((line) => `- ${line}`).join("\n")
    : "None.";
  return `${formatCommandLog(result)}\n\n## Blocking\n\n${blocking}\n\n## Residual\n\n${residual}\n`;
}

async function writeRun(file: string, prompt: string, result: AgentRun): Promise<void> {
  await writeText(
    file,
    `# ${result.agentId}\n\nRun: ${result.runId}\n\n## Prompt\n\n${prompt}\n\n## Result\n\n${result.text}\n`,
  );
}

async function writeText(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

function taskFile(runDir: string, taskId: string, name: string): string {
  return path.join(runDir, "tasks", taskId, name);
}

function clip(text: string, max = 80_000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...[truncated]\n`;
}

function tail(text: string, max = 8_000): string {
  if (text.length <= max) return text;
  return `...[truncated]\n${text.slice(-max)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}
