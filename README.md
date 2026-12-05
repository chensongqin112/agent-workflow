# Agent Workflow Orchestrator

Local Cursor SDK orchestrator for a general repository. A planner turns a requirements file into tasks. An implementer carries out one task at a time. A reviewer writes a preliminary review. You do the final review and merge into the feature branch.

The script does not push or merge.

The original plan is [`here`](./documents/multi-agent_sdk_workflow_as_built.plan.md)

## Build

From this directory:

```bash
npm install
npm test
npm run build
```

## Run

```bash
export CURSOR_API_KEY="cursor_..."
node dist/cli.js \
  --repo ~/src/notes \
  --base main \
  --feature feature/notes-v1 \
  --requirements examples/notes-requirements.md \
  --test-command "npm test" \
  --lint-command "npm run lint" \
  --typecheck-command "npx tsc --noEmit" \
  --audit-command "npm audit --json"
```

`--repo` must already be a git repository. For a new application, create it with one commit on the base branch first:

```bash
mkdir -p ~/src/notes && cd ~/src/notes
git init -b main
git commit --allow-empty -m "Initial commit"
```

The requirements file can live outside the repository. `examples/notes-requirements.md` is a small notes CLI you can point at an empty repo.

What the script does:

1. Creates `--feature` from `--base` when that local branch does not exist.
2. Adds a worktree at `<repo>/.agent-runs/<run-id>/worktree` on `agent/<feature-slug>/<run-id>`.
3. Runs the planner. The planner has no edit, shell, or commit tools. A dirty worktree aborts the run.
4. Runs a new implementer for each task, in dependency order. After each task it runs `--test-command`. Exit 0 becomes one commit on the task branch. The first failure is retried once.
5. Runs the reviewer. A blocker gets one fix pass, then one more review. The run then stops.
6. Writes `<repo>/.agent-runs/<run-id>/handoff.md`.

`.agent-runs/` is added to that repository's local git exclude. The script does not commit the run directory.

## Your review

```bash
git diff feature/notes-v1...agent/feature-notes-v1/<run-id>
git checkout feature/notes-v1
git merge --ff-only agent/feature-notes-v1/<run-id>
```

Push the feature branch yourself when you want it on a remote.

## Exit codes

- 0: the handoff is ready for you.
- 1: the agent did not start. Auth, config, or network.
- 2: the agent run started and failed.
- 3: a gate failed. Bad task JSON, a dirty planner tree, tests still red, or an out-of-scope edit that remains after one retry.

A failed run still writes `handoff.md` when the run directory exists. The worktree is left in place so you can inspect it.

## Gates

- The planner and reviewer cannot use edit, shell, or delete tools. Sandbox is on for those two roles. Bubblewrap (`bwrap`) must be installed.
- The implementer is unsandboxed so your test command can use the local toolchain. Auto-review is on. The implementer is not allowed to ask questions or spawn subagents.
- If an implementer commits, the script moves the task branch back and stops. The orchestrator is the only committer.
- Without `--test-command`, tasks are not committed.
- `--lint-command` and `--typecheck-command` run after tests and before the commit. A non-zero exit is retried once. The reviewer treats a failed log as a blocker. When the typecheck command runs `tsc` without `--project` or `-p`, the first task's scope includes a root `tsconfig.json`.
- When a task changes a package manifest or lockfile, `--audit-command` runs. The default is `npm audit --json`. A new direct dependency with a high or critical advisory fails the task and is retried once. Other advisories, including transitive ones, stay in the audit log for the reviewer to record as residual risk.
- An install may update `package.json` and the lockfile even when those paths are outside the task scope. Any other out-of-scope edit is reverted and the implementer is retried once.
- `--allow-extra-paths` lets a task change files outside the planner's scope list.
