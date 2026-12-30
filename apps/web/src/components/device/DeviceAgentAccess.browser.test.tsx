import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ConnectDeviceExchange } from "@t3tools/contracts/device";
import { it, vi, expect } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { DeviceAgentAccess } from "./DeviceAgentAccess";

const mocks = vi.hoisted(() => ({ enabled: vi.fn<(id: string) => boolean>(), exchange: vi.fn() }));
vi.mock("~/cloud/linkEnvironmentAtoms", () => ({ exchangeDeviceControl: {} }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mocks.exchange }));
vi.mock("~/state/device", () => ({
  useDeviceState: (id: string) => ({
    loaded: true,
    state: { agentAccessEnabled: mocks.enabled(id), hostStatus: "ready" },
  }),
}));

it("shares frames and gestures only for a visible grant with both environments enabled", async () => {
  mocks.enabled.mockReset().mockImplementation((id) => id !== "mac");
  mocks.exchange.mockReset();
  const thread = {
    environmentId: EnvironmentId.make("windows"),
    threadId: ThreadId.make("thread"),
  };
  const canvas = document.createElement("canvas");
  canvas.width = 20;
  canvas.height = 40;
  const stream = { sendText: vi.fn(), sendTouch: vi.fn() };
  const view = () => (
    <DeviceAgentAccess
      thread={thread}
      environmentId={EnvironmentId.make("mac")}
      session={{ canvas, stream }}
      rotation={90}
    />
  );
  await using screen = await render(view());
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  mocks.enabled.mockReturnValue(true);
  await screen.rerender(view());
  expect(mocks.exchange).not.toHaveBeenCalled();
  const operation =
    (cmd: object) =>
    ({ payload }: { payload: ConnectDeviceExchange }) =>
      Promise.resolve({
        _tag: "Success",
        value: {
          request: { requestId: "request", operation: { ...cmd, grantId: payload.grantId } },
        },
      });
  const waiting = Promise.withResolvers<unknown>();
  mocks.exchange
    .mockImplementationOnce(operation({ action: "tap", x: 0.25, y: 0.75 }))
    .mockImplementationOnce(operation({ action: "text", text: "hello" }))
    .mockImplementationOnce(operation({ action: "swipe", x: 0, y: 1, toX: 0.5, toY: 0 }))
    .mockReturnValueOnce(waiting.promise);
  await userEvent.click(screen.getByRole("button", { name: "Allow agents to control devices" }));
  await vi.waitFor(() => expect(mocks.exchange).toHaveBeenCalledTimes(4));
  expect(stream.sendTouch.mock.calls.slice(0, 2)).toEqual([
    ["begin", 0.25, 0.75],
    ["end", 0.25, 0.75],
  ]);
  expect(stream.sendTouch).toHaveBeenLastCalledWith("end", 0.5, 0);
  expect(stream.sendText).toHaveBeenCalledWith("hello");
  const [input, { signal }] = mocks.exchange.mock.calls[3]!;
  expect(input).toMatchObject({
    target: { environmentId: "windows" },
    payload: {
      threadId: thread.threadId,
      reply: { frame: { screenshot: { width: 40, height: 20, mimeType: "image/png" } } },
    },
  });
  await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
  expect(signal.aborted).toBe(true);
  waiting.resolve(await operation({ action: "text", text: "late" })(input));
  await waiting.promise;
  expect(stream.sendText).toHaveBeenCalledTimes(1);
  mocks.enabled.mockImplementation((id) => id !== "windows");
  await screen.rerender(view());
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
