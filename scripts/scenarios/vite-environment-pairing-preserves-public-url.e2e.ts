import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "A Vite environment pairs and reopens its remote thread through the public URL",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("primary");
    const peer = startSecondServer(app.baseUrl ?? "", { viaVite: true });
    try {
      const { host, token } = await peer.ready;
      const remote = makeState(SECOND_HOME);
      const project = await remote.state.project("remote");
      const thread = await remote.state.thread({
        project,
        title: "Public Vite remote thread",
        messages: ["Remote pairing fixture"],
        model: "todo-list",
      });
      const id = await runPromise(environmentId(host));
      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      await screen.getByPlaceholder("backend.example.com").fill(host);
      await screen.getByPlaceholder("PAIRCODE").fill(token);
      await screen.getByRole("button", "Add environment").tap();
      await expect(screen.getByText("Backend added", { exact: true })).toBeVisible();
      const path = `/${id}/${encodeURIComponent(thread.threadId)}`;
      await app.open(path);
      try {
        await expect(screen.getByText("todo list fixture complete", { exact: true })).toBeVisible();
      } finally {
        await app.screenshot("remote-thread-through-vite");
      }
      await app.open(path);
      await expect(screen.getByText("todo list fixture complete", { exact: true })).toBeVisible();
    } finally {
      await peer.stop();
    }
  },
);
