# Agent profiles

An agent profile is a Markdown file that names a role, its instructions, and optionally the
provider and model to run it on. Agents can launch a new thread from a profile with
`t3_thread_launch` and its `agentProfile` field. A selector in the app comes later.

## Where profiles live

Profiles are read on the machine that runs the thread:

- **User profiles:** `agents/` in the T3 Code home directory (`~/.t3codejp/agents` by default).
- **Project profiles:** `.t3codejp/agents/` in the project folder. Uncommitted profiles there also
  apply to threads that run in a worktree.

The file name is the profile name: lowercase letters, digits, and hyphens, then `.md`. When both
folders have the same name, a launch must say which one with `scope: "user"` or `scope: "project"`.

## Writing a profile

```markdown
---
version: 1
description: Careful reviewer
providerInstanceId: codex
model: gpt-5.4
options:
  effort: high
---

Review the change for correctness first, then tests, then style.
```

`version` is required. `description` is optional. To choose a provider, give `model` with either
`providerInstanceId` or `driverKind`; `driverKind` works only when exactly one usable instance has
that driver. Without them, the thread uses the model it would otherwise get. Any other key makes
the profile invalid. The body holds the instructions, up to 16,000 characters.

Ask an agent to create or edit a profile like any other file. It can check its work with
`t3_agent_profile_list` and `t3_agent_profile_validate`.

## What a launch keeps

A launch refuses a profile that is missing, invalid, ambiguous, or names a provider or model that
cannot run on this machine. It never falls back to another profile. The thread keeps a copy of
the profile as it was at launch, so later edits to the file do not change existing threads. An
explicit model on the launch overrides the profile's, and the copy records the model that ran.

Profiles cannot raise a thread's permission or interaction mode. A launch for a linked environment
cannot use a profile yet. The stored instructions are not yet added to the agent's prompt.
