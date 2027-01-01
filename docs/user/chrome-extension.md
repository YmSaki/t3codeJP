# Connect the Chrome extension

The development extension connects Chrome to a T3 Code server on this computer. Connecting alone leaves previews off.

1. With the unpacked extension installed, open **Settings → Browser → Google Chrome** on the local server. Use `localhost` or `127.0.0.1`.
2. Select **Create connection code**. Treat the code like a password. It grants the extension a session with preview access.
3. Open the extension, paste the code and select **Connect**. Check the browser and extension versions in Settings.

A new connection replaces the previous browser. If the versions are incompatible, update both the server and the extension before reconnecting.

Select **Disconnect** in the extension to forget the local session. To revoke its access on the server, remove **Chrome extension** under **Sharing & access**.

## Preview a URL in Chrome

Use the desktop app’s local connection on the same computer as Chrome. The web app can show the connection and versions, but cannot request or approve previews. SSH port forwarding does not count as a local desktop connection.

Turn on **Chrome previews for this connection** under **Settings → Browser → Google Chrome**. This applies only to this connection and environment. Turn it off there at any time. Disconnecting the app or extension turns it off automatically.

In one chat message, ask the agent to open a specific URL in Chrome and, if needed, check whether it has loaded. Check the action and full URL in that same chat, then select **Allow once** or **Deny**. Unanswered requests are denied after 60 seconds. Chrome opens a new background tab and leaves your current tab active. The agent can check the tab’s loading status only in the same chat during the same run. That check needs its own approval. Stopping the run or steering it with another message invalidates any pending approval. To request another preview, send a new message once the run ends.

Only interactive chats on this computer can request these actions. Remote sessions and automated tasks cannot use them. The agent cannot use the extension to interact with pages, read their contents, download files or control other tabs.
