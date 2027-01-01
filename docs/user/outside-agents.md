# Outside agents

Agents that T3 Code did not start can work with an environment through its MCP
server. They can read workspaces and threads, start and message threads, and
check which providers and models are available. This covers Claude Code or
Codex in your own terminal, ChatGPT, and bots that support MCP. Each agent signs
in once, and you choose what it may do.

## Add T3 Code to an assistant app

Open the command palette (`Cmd/Ctrl+K`) and choose **Use T3 Code in another
app (MCP)**, or use the button in **Settings → Sharing & access**. Pick the
app and follow the step for that app. Assistants like
Poke and Claude run in the cloud, so the wizard first asks you to sign in to T3
Connect and turn it on for the environment. To reach your other machines through
the same connection, turn on **Linked environments** in Labs and
[link them](./remote-access.md#link-another-environment).

When the app opens the sign-in page, choose what it may do and approve with your
T3 Connect account. On an older environment, the wizard asks for the level and
gives you a code to paste instead. A code works once, for 5 minutes, and
approves only that level.

For an app that is not listed, choose **Something else…**, add a remote MCP
server with OAuth in that app, and paste the URL. Apps that require their own
client ID cannot connect.

## Get the MCP URL

In **Settings → Environments**, open a saved environment's menu and choose
**Copy MCP URL**. The URL is the environment's address followed by `/mcp`, for
example:

```text
https://<environment-address>/mcp
```

When T3 Connect serves the environment, the copied URL is its T3 Connect
address, which agents can reach from anywhere. Otherwise it uses the route this
device is connected over, so an agent on the same device can reach it.

- **An agent on your own computers** can use `localhost` on the host, T3
  Connect, or any `https` address, such as
  [Tailscale HTTPS](./remote-access.md#tailscale-https). Signing in sends the
  agent's credentials to the environment, and agents only do that over `https`
  or to `localhost`. A plain-`http` LAN or Tailscale address, like
  `http://100.x.y.z:3773`, lets an agent find the environment but not finish
  signing in.
- **A hosted agent**, such as ChatGPT or a bot running in the cloud, must reach
  the environment from the internet. Use the T3 Connect address. A Tailscale
  address only works from your own tailnet.

## Approve a sign-in

The first time an agent connects, it opens a sign-in page. When the agent
reaches the environment through T3 Connect, the page opens on the T3 Code web
app: sign in with the T3 Connect account the environment is linked to and
approve there, without a code. Otherwise the page opens on the environment.
Either page names the agent and where its access goes:

- For an agent on your computer, approval returns to a `localhost` address on
  the computer that opened the page.
- For a hosted agent, approval goes to that service, such as `chatgpt.com`.
  Anyone who runs that service gets the access.

Only approve a sign-in you just started. On the environment's own page, enter a
code from **Use T3 Code in another app (MCP)**, **Settings → Sharing & access**,
or `t3 auth pairing create` on the host. A browser already signed in to the
environment with permission to manage access can approve without a code. On the
web app, **Use a sign-in code instead** opens the environment's own page.

A code from **Use T3 Code in another app (MCP)** already carries the level you
picked there. With another code, choose what the agent may do here: **Auto** is
selected by default, or the closest lower mode allowed by your organization’s
policy. Approving without a code starts at **Read only**:

- **Read only** lets the agent read workspaces and threads and see
  the available providers and models. It cannot change anything.
- **Supervised** through **Full access** also let it start, message and stop
  threads in every workspace. A thread it starts or steers cannot run with more
  permissions than the mode you chose. [Workflow runs](workflows.md) choose
  their own modes, so only **Full access** (or the highest mode your
  organization's policy allows) can start, answer, resume or cancel them,
  change what workflows store, or read webhook paths. Lower modes can still
  read runs.

## What outside agents can call

Some tools only work for an agent running inside a T3 thread, because they act
as that thread: subagents, secret requests, rendered HTML, the browser preview,
devices, and worktree handoff. They still appear in an outside agent's tool
list, but calling one returns an error saying it needs an agent running inside
T3 Code.

- To hand off work, start a thread with `t3_thread_launch`, then follow it with
  `t3_thread_wait` or `t3_thread_read`, instead of `create_threads` or
  `delegate_task`.
- To list a completed run's changed files in a single Git repository, call
  `t3_thread_changed_files` with its `threadId` and `runId`. It returns
  repository-relative paths and change types. Like the turn diff, it skips
  changes brought in only by a pull, merge, or rebase. Retry if the run is
  still `pending`. Pass `nextCursor` as `cursor` for the next page.
- Tools that default to the caller's own workspace or thread need an explicit
  `projectId` or `threadId`.
- To list threads across workspaces, call `t3_thread_list` with
  `allProjects: true`, or use `t3_thread_search`.

## Share a Windows desktop window

Connect the external MCP client to the Windows desktop app's native Windows
environment. Window sharing requires Windows Graphics Capture with controls for
excluding the cursor and secondary windows. A WSL-only environment does not
offer these tools.

Use `t3_window_screenshot` for one image at a time or `t3_window_elements` for
the names, roles, and states of visible controls, including in-window menus and
dialogs. Element references apply to the observation that returned them.
Restore a minimized window to view it.

Compare the connection code returned to the client with the code on the
request card. Check the connection name and window, then select **Share this
window** and retry. The same approval covers both tools.

**Stop sharing** revokes the approval. Closing the window or ending the MCP
session also revokes it. Otherwise the approval expires five minutes after you
grant it. Approval is for viewing that window on that connection.

For input, call `t3_window_draft` or `t3_window_control` and choose
**Allow window input** on the same connection's card. Bring another window
to the front and get a fresh observation. Use `openDraft`, then observe
again and use `fillDraft` to add text to the empty draft. Send the message
in T3 Code when it is ready.

With `t3_window_control`, use `Ctrl+K` or `Escape` to open or close the
command palette, or scroll the thread sidebar. You can also close the
palette with its Close button's element reference or a point in the latest
screenshot. Screenshot coordinates start at the image's top-left corner.
Get a fresh observation or screenshot when the tool reports a stale
reference. Input is available until the window share ends.

## Claude Code

```sh
claude mcp add --transport http t3 https://<environment-address>/mcp
claude mcp login t3
```

`claude mcp login` opens the sign-in page in your browser. On a machine
without a browser, add `--no-browser`, open the printed URL elsewhere, and
paste the final URL back when asked. `claude mcp list` shows `t3` as connected
once you approve.

## Codex

### Use the T3CodeJP plugin

[Copy the environment's MCP URL](#get-the-mcp-url) from T3CodeJP. Use its loopback
URL on the host or a reachable HTTPS hostname, such as its T3 Connect address,
from another computer. Some Codex versions reject OAuth discovery for private
IP addresses even over HTTPS. With the T3CodeJP CLI installed, replace the
example URL with the copied URL to generate the plugin in a new directory.

```sh
t3 mcp codex-plugin --url 'https://<environment-address>/mcp' --output t3codejp-codex
```

On the computer running Codex, add that directory by its absolute path. If you
generated it on another computer, copy the entire directory, including `.agents`
and the hidden files under `t3codejp`.

```sh
codex plugin marketplace add "<absolute-path-to-t3codejp-codex>"
codex plugin add t3codejp@t3codejp-local
codex mcp login t3codejp
```

Approve the connection and choose its access level. Start a new Codex session and
select **T3CodeJP** from the plugin mentions. Keep the generated directory while
the marketplace is registered.

The plugin points at one environment. To switch, run `codex mcp logout t3codejp`,
`codex plugin remove t3codejp@t3codejp-local`, and
`codex plugin marketplace remove t3codejp-local`. Generate a new directory with
the new URL, then install and approve it. To revoke access on the old
environment, remove the connection in **Settings → Sharing & access**.

### Register the MCP server directly

```sh
codex mcp add t3 --url https://<environment-address>/mcp
codex mcp login t3
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it.
`codex mcp list` shows `t3` with OAuth once you approve.

## ChatGPT

Add the environment as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<environment-address>/mcp`, using the T3
   Connect address.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not
   need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give
it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself.
Agents without OAuth support cannot connect.

A bot that supports MCP Events (`io.modelcontextprotocol/events`) can learn
when something happens without reading threads over and over: a turn ended, an
agent waits on a person, a guest asked something, a watched pull request woke
its thread. A bot can poll, stream, or receive events by webhook, narrowed to workspaces or threads. The environment keeps its latest 1,000 milestones in memory, so a bot that was
away longer, or reconnects after a restart, is told some may be missing and
should reread what it cares about. Webhooks go only to public `https` addresses,
a subscription lasts at most an hour before the bot must renew it, and signing
the bot out ends its subscriptions.

## Scripts on the host

On the machine that runs the environment, `t3 thread` uses the same tools
without a sign-in:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread show "$id"
t3 thread list
```

`.` means the workspace that contains the current folder, or a git worktree of
its repository; a workspace id also works. A new thread uses the workspace's
default model and permission mode, and runs in the workspace folder unless you
pass `--worktree <base-branch>`. Its title is the message's first line, or
`--title`; add `--generate-title` to have it named from the message, as threads
started in the app are. `send` never interrupts: a busy thread gets the message
as its next turn. Pass `-` as the message to read it from stdin.

To choose the model, pass `--provider <instance-id> --model <slug>`. Add
`--option id=value` for each model option, such as `--option effort=high`.
Option ids and values depend on the model; `true` and `false` set on/off
options.

`--wait` prints the agent's reply. It exits 1 when the run fails or stops, and
2 when the agent waits for an answer you give in the app. Add `--json` for a
result that always includes the thread id.

## Remove an agent

Approved agents appear under **Settings → Sharing & access** like other clients.
Revoke one there to cut off its access immediately. A sign-in lasts 30 days;
after that the agent asks you to approve it again.
