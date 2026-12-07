# MCP servers

MCP servers added in T3 Code work with every provider. T3 Code connects to each server on the
environment's machine and offers its tools to Claude, Codex, Cursor, OpenCode and the others, so you
set a server up once instead of once per provider.

## Add a server

Open **Settings → Agents → MCP servers** and choose **Add server**. Pick **Command** for a server
T3 Code starts itself, or **HTTP** for one it reaches by address. Values such as API keys go under
**Variables**; mark them sensitive to keep them in the environment's secret store. In an HTTP
header, `${NAME}` reads the variable `NAME`. The switch on each row turns a server off without
removing it.

## Bring over Claude Code or Codex servers

Choose **Import from** and a Claude or Codex provider to copy the MCP servers it already uses.
While an imported server is on, that provider's own copy is off in the threads T3 Code starts, so
the server doesn't run twice. Claude can only drop its MCP setup all at once, so while any Claude
server is imported, its other servers, including ones set up for a single project, are off in T3
Code too. Turn the imported server off or remove it to give the provider its own copy back. T3 Code
never edits the providers' own configuration files.

Some servers stay with the provider, and the import says why: servers that sign in with OAuth or
read placeholders only that provider expands. Cursor and OpenCode keep their own servers.

Adding, editing and removing servers needs web or desktop. On mobile, open **Settings → MCP
servers** to turn servers on or off and to import from a provider. Changing servers needs
permission to manage providers.
