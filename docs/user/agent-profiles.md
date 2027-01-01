# Agent profiles

An agent profile is a Markdown file that names a role, its instructions, and optionally the
provider and model to run it on. Agents can list and check profiles today. Starting a thread from
one comes later.

## Where profiles live

Profiles are read on the machine that runs T3 Code:

- **User profiles:** `agents/` in the T3 Code home directory (`~/.t3codejp/agents` by default).
- **Workspace profiles:** `.t3codejp/agents/` in the workspace folder.

The file name is the profile name: lowercase letters, digits, and hyphens, then `.md`. When both
folders have the same name, name the folder with `scope: "user"` or `scope: "project"`.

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
that driver. Any other key makes the profile invalid. The body holds the instructions, up to
16,000 characters.

Ask an agent to create or edit a profile like any other file. It can check its work with
`t3_agent_profile_list` and `t3_agent_profile_validate`. Validation fails for a profile that is
missing, invalid, or ambiguous, and for a provider that could not run a delegated task in the
workspace: not installed, unhealthy, signed out, unsupported, or turned off for the workspace.
