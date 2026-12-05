---
name: Multi-agent SDK workflow, as built
overview: "A reusable local Cursor SDK orchestrator that turns a requirements file into a task branch: a planner emits a task list, an implementer writes code and tests, a reviewer writes a preliminary review, and a human merges into the feature branch."
---

# Multi-agent code workflow on the Cursor SDK

This is a small TypeScript orchestrator that lives **outside** any product repo. It drives three **separate** local agents against a git worktree. The package uses `@cursor/sdk` and defaults to `composer-2.5`.

Local runtime is the default. The script uses the checkout you already have, so it works for any host (GitHub, Bitbucket, or no remote). Cloud agents and `autoCreatePR` stay off: those open a PR from a fresh clone and skip the human merge step this workflow is built around.

## Roles

The orchestrator is the only thing that sequences work, runs git, runs tests, and commits. Agents do not push, merge, or decide they are done.

```mermaid
flowchart TD
  req[Requirements file] --> planner[Planner agent]
  planner --> tasks[tasks.json]
  tasks --> schemaGate{Schema valid and worktree clean}
  schemaGate -->|no| stopEarly[Stop and leave the run dir]
  schemaGate -->|yes| impl[Implementer agent one task at a time]
  impl --> testGate[Test, lint, typecheck, and audit]
  testGate -->|fail first time| impl
  testGate -->|fail again| stopTests[Stop for a human]
  testGate -->|pass| commit[Orchestrator commits on task branch]
  commit --> reviewer[Reviewer agent]
  reviewer --> report[review.json]
  report --> human[Human final review]
  human --> merge[Human merges into feature branch]
```

- **Planner.** Read-only. Reads the repo and the requirements file. Returns a task list and nothing else. One `Agent.create` with `mode: "agent"` (not `mode: "plan"`). Product plan mode is a conversation that continues into implementation; this planner must stop when the JSON is written. Shell, edit, delete, MCP, subagents, image generation, web search, and questions are disallowed. Sandbox is on. Bubblewrap (`bwrap`) must be installed.
- **Implementer.** One new agent per task, in dependency order, and a new agent for the single retry. Tasks run sequentially so two tasks cannot edit one worktree. The prompt contains that task and, on a retry, the failed test, lint, typecheck, audit, or scope message. It edits files and adds tests. It does not commit. Questions and subagents are disallowed. Sandbox is off. `local.autoReview` is on.
- **Reviewer.** A new agent with the task list, the diff against the feature branch, the uncommitted diff, and the command logs. Each diff is clipped at 80,000 characters. It does not edit the branch and does not run lint, typecheck, or audit. It returns a preliminary review: blockers, missing tests, scope creep, residual risk. The human still does the review that counts. The same read-only tool list and sandbox as the planner.

Pass `local: { cwd: worktree, settingSources: ["project"] }` on every agent so repo rules apply and user/team ambient settings stay out. Pass `apiKey` explicitly. Dispose each agent in a `finally` block so the process does not leak executors. Log `agent.agentId` and `run.id` after `send()` and before `wait()`.

Distinguish failures the way the SDK does: a thrown `CursorAgentError` means the run never started (exit 1); `result.status !== "finished"` means it started and failed (exit 2); a finished run that fails a gate (bad JSON, dirty planner tree, tests red, scope still wrong) is exit 3.

## Git model

You pass `--repo`, `--base` (the branch the feature comes from), and `--feature` (the branch a human will merge into).

1. If `--base` is not a commit, stop with exit 1. If `--feature` does not exist locally, create it from `--base` and say so in the run log.
2. The run id is `YYYYMMDD-HHMMSS-` plus four hex characters. The task branch is `agent/<feature-slug>/<run-id>`. The slug keeps letters, digits, `.`, `_`, and `-`, and turns every other character into `-`, so `feature/notes-v1` becomes `feature-notes-v1`. Create a worktree at `<repo>/.agent-runs/<run-id>/worktree` from the tip of `--feature`. The checkout you have open is not the cwd. If that task branch already exists, stop with exit 3.
3. Snapshot `HEAD` and `git status` before and after every agent. Also record the upstream.
4. Planner or reviewer leaves the worktree dirty, moves `HEAD`, or changes the upstream: restore that worktree to the snapshot and abort the phase.
5. Implementer commits or changes the upstream: soft-reset the task branch to the snapshot, leave the changes in the worktree, and stop. The orchestrator is the only committer.
6. After the gates below exit 0, the orchestrator makes one commit per task. The message is the task id and title. `git add -A` with nothing staged fails the task.
7. The script never runs `git push` or `git merge`. Its git wrapper allows only status, rev-parse, branch, worktree, diff, add, commit, reset, restore, clean, log, show, and show-ref.

Sandbox: `local.sandboxOptions.enabled` is true for the planner and reviewer. It is false for the implementer so the repo’s test runner and package manager can use the machine’s existing toolchain.

## Artifacts

Each run writes `<repo>/.agent-runs/<run-id>/`. The script appends `.agent-runs/` to that repo’s local git exclude (`info/exclude`). It does not commit the run directory.

- `requirements.md` — copy of the input, whatever the source file was named
- `tasks.json` — planner output, schema-validated before any edit
- `planner.md` — planner prompt and assistant text, plus agent and run ids
- `tasks/<id>/attempt-1.md` and `attempt-2.md` — implementer prompt and final assistant text, plus agent and run ids
- `tasks/<id>/test-<n>.log`, `lint-<n>.log`, `typecheck-<n>.log`, `audit-<n>.log` — stdout, stderr, and exit code of the orchestrator’s commands
- `review.json`, `review.md`, and `review.transcript.md`. A second review is `review-final.json` and `review-final.transcript.md`; `review.json` is overwritten with the latest
- `handoff.md` — branch names, commits, per-task exits, verdict, and the merge commands for you to run

A failed run still writes `handoff.md` when the run directory exists. The worktree is left in place.

Task schema the planner must match:

- `id`, `title`, `dependsOn`, `scope` (a file, a directory, or a glob with `*`, `?`, and `**`), `acceptance` (observable checks), `outOfScope`
- One behavior change per task. A task with no acceptance check is invalid. Duplicate ids, unknown dependencies, and cycles fail the phase.

Review schema:

- `verdict`: `ready_for_human` or `changes_requested`
- `findings[]`: `severity` (`blocker`, `major`, `minor`, `nit`), `path`, `summary`
- `residualRisk` — what the human should look at even if the verdict is ready

Parse JSON from the final assistant text with a zod schema. A fenced block is preferred. Invalid JSON fails the phase. The orchestrator writes these files under `.agent-runs/`. Agents are not asked to write them into the product tree.

When `--typecheck-command` runs `tsc` without `--project` or `-p`, the orchestrator adds `tsconfig.json` to the first task’s scope if the planner left it out, and adds an acceptance line that the command exits 0.

## Gates

- **After the planner.** Schema valid, acyclic `dependsOn`, worktree still clean, `HEAD` and upstream unchanged. Otherwise stop.
- **After each task.** Run `--test-command` in the worktree when it is set. The agent’s claim that tests passed does not count. First failure: a new implementer gets the log, once. Second failure: stop. No `--test-command`: do not commit, and continue with the next task. The handoff says the test command was not set.
- **Scope.** A task that changes no files fails on the first attempt. Paths outside `scope` are reverted, except a package manifest or lockfile (`package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`), which an install may update. Any other outside path is reverted and the implementer is retried once. A second outside edit stops the run. `--allow-extra-paths` skips this check.
- **After the reviewer.** At most one fix loop, and only when a finding is `blocker`. The fix is one task, `review-fix`, whose scope is every previous task scope plus the blocker paths. Then review again once. Stop after that even if blockers remain. The handoff always goes to a human. The reviewer does not run if an earlier gate already stopped the run.
- **Commit only when** a test command was set, tests exited 0, lint and typecheck exited 0 when they were set, and the audit did not block.

Optional `--lint-command` runs after tests and before typecheck. Optional `--typecheck-command` runs after lint and before the commit. Each non-zero exit is retried once, then the run stops. The logs are part of the reviewer prompt. The reviewer prompt says a failed lint or typecheck log is a blocker.

## Static analysis and dependencies

The orchestrator runs these checks. The reviewer reads the logs and does not run the tools. The planner and reviewer stay sandboxed, with no shell.

- **Lint and typecheck.** `--lint-command` and `--typecheck-command` run after tests and before the commit. A non-zero exit is retried once, then the run stops. The reviewer treats a failed lint or typecheck log as a blocker.
- **Layering.** The reviewer checks the diff. A forbidden import, such as business logic importing a web framework when the task forbids it, is a blocker. A new direct dependency the task does not need is a blocker. So is a failed acceptance check, a missing test for an acceptance check, a secret, or a change outside the requested behavior. `changes_requested` is used when any blocker or major finding exists.
- **Known vulnerabilities.** When a task changes a manifest or lockfile, the orchestrator runs `--audit-command` (default `npm audit --json`). It compares `package.json` dependency fields with `HEAD` and treats a package name that is new in `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies` as added. A new direct dependency with a high or critical advisory fails the task. An audit that does not return JSON after such an add also fails the task. That failure is retried once. Every other advisory, including a transitive one and a high advisory on a package the task did not add, is written to the audit log. The reviewer records those as residual risk and does not treat them as blockers.

## What you run, and what you do by hand

```bash
export CURSOR_API_KEY="cursor_..."
node dist/cli.js \
  --repo /path/to/any/repo \
  --base main \
  --feature feature/my-change \
  --requirements ./requirements.md \
  --test-command "npm test" \
  --lint-command "npm run lint" \
  --typecheck-command "npx tsc --noEmit" \
  --audit-command "npm audit --json"
```

`--model` overrides `composer-2.5`. When the process exits 0, read `.agent-runs/<run-id>/handoff.md`. You review the diff and the findings. You merge:

```bash
git diff feature/my-change...agent/feature-my-change/<run-id>
git checkout feature/my-change
git merge --ff-only agent/feature-my-change/<run-id>
```

You push that feature branch yourself when you want it on the remote. The script does not.

A second run with the same `--feature` starts from that feature tip. Merge the first task branch into the feature branch before starting the next run, or the next worktree will not contain it.

## Example: a new application

The script does not create a repository. For a new app, make an empty git repo, write a requirements file, and point the CLI at that repo. The implementer fills the empty tree. The first task must leave `--test-command` working, because the orchestrator runs that command after every task. The planner prompt says the same for a lint or typecheck command when one is passed.

A local notes CLI (`~/src/notes`), Node, tests with `node --test`:

1. Create the repo with one empty commit on `main` so `--base` exists.
2. Write `~/src/notes-requirements.md` outside the repo, or use `examples/notes-requirements.md`. It names the stack, the three behaviors (add, list, delete a note in a JSON file), and the rule that `npm test` must pass after the first task. It also says the app does not get a server, a database, or a UI.
3. Run the orchestrator with `--repo ~/src/notes`, `--base main`, `--feature feature/notes-v1`, `--requirements ~/src/notes-requirements.md`, and `--test-command "npm test"`.
4. The script creates `feature/notes-v1` from `main`, then a worktree on `agent/feature-notes-v1/<run-id>`. The planner returns tasks such as scaffold-and-test-runner, add-and-list, and delete. The implementer edits only the worktree. After each task the script runs `npm test` and, on exit 0, commits on the task branch.
5. The reviewer writes `~/src/notes/.agent-runs/<run-id>/review.json`. You read `handoff.md`, inspect the worktree, and merge the task branch into `feature/notes-v1` yourself.

Code for the app lands in the worktree, not in `~/.cursor/agent-workflow`.

## Package shape

The orchestrator lives in the home Cursor directory at `~/.cursor/agent-workflow`:

- `package.json`, `tsconfig.json` — `@cursor/sdk`, `zod`, TypeScript. Node 22 or newer. Tests are `tsc` then `node --test`.
- `prompts/planner.md`, `prompts/implementer.md`, `prompts/reviewer.md` — role, forbidden actions (no commit, no push, no merge), and the JSON shape
- `src/cli.ts` — flags above
- `src/orchestrate.ts` — the phase sequence and gates
- `src/git.ts` — worktree, status snapshot, scope restore, one commit per task, local exclude
- `src/agents.ts` — create, send, wait, dispose, error classification
- `src/schemas.ts` — zod for tasks and review, dependency order, scope globs, the root-`tsconfig` adjustment
- `src/audit.ts` — new direct dependencies and advisory classification
- `src/handoff.ts` — `handoff.md` and `review.md`
- `src/names.ts`, `src/shell.ts`, `src/errors.ts` — run ids, branch slugs, command execution, exit codes
- `README.md` — the command, the human merge step, and the exit codes

Prompts stay short. The TypeScript owns side effects. The model owns the task breakdown, the code, and the review wording.
