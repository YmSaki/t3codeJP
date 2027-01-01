# Triage an issue

Triage lets your own coding agent investigate a T3 Code problem. The agent
reads the logs and state of the machine, checks the T3 Code source for that
version, finds known issues, and can help you draft a GitHub issue or comment.
It asks before applying a fix.

To post from the app, choose **Review triage report** in the command palette.
Paste the title and body for a new issue, or choose **Comment** and enter the
issue number and comment. Check the destination and the complete text, then
choose **Approve and post**. The connected server uses its GitHub credentials.
A review expires after ten minutes or when you replace it. If the connection
drops during submission, check GitHub before submitting again.

If the command is unavailable or you use the CLI, review the draft and submit
it yourself on [YmSaki/t3codeJP](https://github.com/YmSaki/t3codeJP/issues).
Confirming the text in chat does not authorize the agent to publish it.

In triage threads, T3CodeJP blocks agents from using its MCP issue tools to
create issues, post comments, or change issue status. An agent with separate
shell or network access may still be able to post through the GitHub CLI or
API without showing the approval dialog. Check your provider's permissions
before sharing sensitive information.

## In the app

Open the command palette and choose **Triage an issue**. A new thread with no
workspace opens, with the triage playbook linked in the message. Choose any
provider, describe what went wrong after the link, and send. T3 Code gets the
source for the server's version while you write.

Triage runs on the machine of the thread or draft that you have open. With
nothing open, it uses your primary machine if that supports triage, or else the
first connected machine that does. The new thread shows the machine name, and on
mobile the palette row shows it before you start. If you change the machine
before you send, triage moves to that machine. The agent runs inside that T3
Code server, so it gives you any restart steps and does not do them itself.

## In a terminal

If the app does not start, or triage does not work in the app, use the
`t3` CLI installed from the matching [T3CodeJP release](https://github.com/YmSaki/t3codeJP/releases).
If you have multiple copies of `t3`, use the full path to that executable.
Running `npx t3` can select a different build with different instructions.

```sh
t3 triage
```

It starts Claude Code, Codex, or Antigravity in your terminal with the same
instructions. If more than one is installed, it asks which to use. You can also
choose explicitly:

```sh
t3 triage --agent antigravity
t3 triage --agent codex
```

Antigravity needs Google's standalone `agy` CLI on your `PATH` and its own sign-in.
The ACP runtime installed through T3 Code does not include this terminal CLI.
Install it using [Google's CLI setup guide](https://antigravity.google/docs/cli-getting-started).
Pass `--model <model-id>` to choose a model, or leave it out to use the CLI's default.
