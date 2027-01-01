# Connect the Chrome extension

The development extension lets you check the connection between Chrome and a T3 Code server on this computer. Browser control is disabled. The extension cannot read or open tabs.

1. With the unpacked extension installed, open **Settings → Browser → Google Chrome** on the local server. Use `localhost` or `127.0.0.1`.
2. Select **Create connection code**. Treat the code like a password. It grants the extension a session with preview access.
3. Open the extension, paste the code and select **Connect**. Check the browser and extension versions in Settings.

A new connection replaces the previous browser. If the versions are incompatible, update both the server and the extension before reconnecting.

Select **Disconnect** in the extension to forget the local session. To revoke its access on the server, remove **Chrome extension** under **Sharing & access**.
