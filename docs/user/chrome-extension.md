# Let agents use your Chrome

Agents normally browse in T3 Code's own browser. With the T3 Code Chrome extension, they can also
open tabs in your everyday Chrome, Edge or Brave, where you are already signed in to your sites.
Agents open their tabs in the background, grouped under **T3 Code**, so they do not take over the
tab you are using. Keep a Chrome window open and on screen while they work: when it is minimized
or off screen, pages respond slowly and agents cannot take screenshots.

## Install and connect

1. In T3 Code, open **Settings → Browser → Google Chrome** (or **Settings → About → Chrome extension**)
   and choose **Download extension** to download the matching `T3CodeJP-chrome-extension-*.zip`
   archive from GitHub Releases, then unzip it to a folder you keep.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`), turn on
   **Developer mode**, choose **Load unpacked**, and select the unzipped folder.
3. Back in **Settings → Browser → Google Chrome**, choose **Create connection code**.
4. Open the extension's popup, paste the code, and choose **Connect**.

The setting shows **Connected** once the extension reaches the server. Agents then see your Chrome
as a browser profile they can open tabs in. If the extension and T3 Code no longer match, the
setting shows **Update needed**; download the latest extension archive from the same setting,
replace the unpacked folder contents, and reload the extension.

The extension reconnects by itself after a restart or a dropped connection. A connection code
works once, and the connection it creates lasts 30 days. To disconnect, choose **Disconnect** in
the popup.

## Building from source

If you are running a development build, build the extension locally with
`vp run --filter @t3tools/chrome-extension build` and load `apps/chrome-extension/dist` with
**Load unpacked**.
