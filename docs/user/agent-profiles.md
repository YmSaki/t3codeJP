# Agent profiles

An agent profile is a Markdown file with instructions for a role and an optional provider and
model. You can ask an agent to write, list, and validate profiles. Checking a profile does not
apply its instructions to a thread.

## Starting a thread

1. Open a new thread draft in the project and select a Codex model. If the profile specifies
   a model, the server checks that model instead.
2. Choose **New thread from profile**. Pick the user or project copy by name.
3. Check the environment, folder, provider, model, permissions and instructions. Project files
   can come from other people. Only choose **Confirm and create thread** if you trust the contents.
4. Send your first message in the new thread. Its creation sends no message and leaves the
   original draft in place.

The new thread keeps the confirmed instructions and model when you return. Edits to the file
affect future threads only. Project and PM rules and permissions still apply. To change the model
or use a different project, start a new thread. If the profile changes before you confirm, open
it again and review the new version.

This requires a server with profile launch support, permission to read files and operate threads,
and a supported Codex instance. Other providers, [subagents](./subagents.md), teams and direct
launches from MCP are not supported.

## Where profiles live

Choose where to save `reviewer.md` on the machine running the T3 Code server.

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
`driverKind`. If you specify a driver without an instance ID, exactly one usable instance
must match that driver. If you supply both identifiers, they must agree. Options require a
model. Unknown front matter keys make the profile invalid.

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
