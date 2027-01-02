# Agent profiles

An agent profile is a Markdown file with instructions for a role and an optional provider and
model. You can ask an agent to write, list, and validate profiles. Checking a profile does not
apply its instructions to a thread. Starting threads, [subagents](./subagents.md), or teams
from profiles is not supported yet.

## Where profiles live

Save the file on the machine running the T3 Code server. For a profile named `reviewer`, choose
one of these locations:

- **User** — `agents/reviewer.md` in the T3 Code home directory (`~/.t3codejp` by default).
- **Project** — `.t3codejp/agents/reviewer.md` in the registered project folder. A thread in a
  separate Git worktree still reads profiles from the registered folder.

Use 1–64 lowercase English letters, digits, or hyphens before `.md`. Start with a letter or digit.

## Writing a profile

Start with this `reviewer.md` if you want to leave the provider and model open.

```markdown
---
version: 1
---

Review the change for correctness first, then tests, then style.
```

To check a specific model, use the instance ID, model, and options available on your server.
For example, a server with a Codex instance named `codex` might accept this file.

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

Keep `version: 1` between the two `---` lines. The body must contain instructions of up to
16,000 characters. The description is optional. Pair `model` with `providerInstanceId` or
`driverKind`. If you omit the instance ID, exactly one usable instance must match the driver.
If you supply both identifiers, they must agree. Options require a model. Unknown
front matter keys make the profile invalid.

## Checking a profile

Ask the agent in the project thread to list profiles, then validate the project copy of
`reviewer`. Both MCP tools are read-only.

1. Call `t3_agent_profile_list` with `{}`. Check `directories` for the folders the server searched
   and `problems` for files to fix. A listing alone does not check provider availability.
2. Call `t3_agent_profile_validate` with `{"name":"reviewer","scope":"project"}`. Omit the
   `.md` extension. If both folders contain the name, specify `"user"` or `"project"` even if
   one file is invalid.

Outside a thread, pass `projectId` to both tools to include that project. Omitting it there
checks only user profiles.

A successful check returns the name, scope, and `modelSelection`. A value of `null` means
the profile leaves the model open. If a named provider fails validation, check that it is
installed, healthy, signed in, supported for delegation, and enabled for the project. Check
the model and options against that instance, then save the file and validate again.
