import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthCreatePairingCredentialInput,
  type AuthEnvironmentScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { type DesktopConnectState } from "@t3tools/contracts/environmentHttp";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  desktopDevice: vi.fn<() => Promise<AtomCommandResult<DesktopConnectState, Error>>>(),
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  createPairingCredential:
    vi.fn<
      (command: {
        environmentId: EnvironmentId;
        input: AuthCreatePairingCredentialInput;
      }) => Promise<AtomCommandResult<AuthPairingCredentialResult, Error>>
    >(),
  connectPairing:
    vi.fn<
      (input: {
        host: string;
        pairingCode: string;
      }) => Promise<AtomCommandResult<EnvironmentId, Error>>
    >(),
  readEnvironmentScope:
    vi.fn<(environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean>(),
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/auth"), async (original) => ({
  authEnvironment: {
    ...(await original()).authEnvironment,
    createPairingCredential: mocks.createPairingCredential as never,
  },
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: mocks.readEnvironmentScope,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => ({
    environmentId: "local",
    connection: { phase: "connected" },
  })) as never,
  useEnvironments: (() => ({ environments: [] })) as never,
}));
vi.mock(import("~/cloud/linkEnvironmentAtoms"), async (original) => ({
  ...(await original()),
  desktopDevice: mocks.desktopDevice as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { TailscalePairingLinkAction } from "./AuthorizedClientsSettings";

const hostId = EnvironmentId.make("studio");
const endpoint: AdvertisedEndpoint = {
  id: "studio-tailscale",
  label: "Tailscale HTTPS",
  provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
  httpBaseUrl: "https://studio.example.ts.net:8443/",
  wsBaseUrl: "wss://studio.example.ts.net:8443/",
  reachability: "private-network",
  source: "desktop-addon",
  status: "available",
  compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
};
const threadScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;

import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
function Owner({
  share = false,
  prefill = null,
}: {
  readonly share?: boolean;
  readonly prefill?: AddEnvironmentPrefill | null;
}) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      {share ? (
        <TailscalePairingLinkAction
          environmentId={hostId}
          endpoint={endpoint}
          delegatableScopes={threadScopes}
          onPairingLinkCreated={() => {}}
        />
      ) : null}
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.desktopDevice.mockReset();
  mocks.connectSshEnvironment.mockClear();
  mocks.createPairingCredential.mockReset();
  mocks.connectPairing.mockReset().mockResolvedValue(AsyncResult.success(hostId));
  mocks.readEnvironmentScope.mockReset();
  return stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getClientSettings: async () => null,
    getOfficialConnectEnabled: () => true,
  });
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("retries desktop discovery and pairs the selected Connect machine by its environment ID", async () => {
    await page.viewport(1280, 900);
    using _bridge = setup();
    const machine = { environmentId: hostId, label: "Studio", host: "https://studio.example" };
    mocks.desktopDevice
      .mockResolvedValueOnce(AsyncResult.success({ status: "unavailable" }))
      .mockResolvedValue(AsyncResult.success({ status: "discovered", environments: [machine] }));
    mocks.connectPairing.mockResolvedValue(AsyncResult.success(hostId));
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings view="environments" />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await userEvent.click(screen.getByRole("button", { name: "Connect to Studio" }));
    await expect.element(page.getByRole("textbox", { name: "Host" })).toHaveValue(machine.host);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /Studio, on your T3 Connect account/ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Connect", exact: true }));
    await expect.element(page.getByRole("textbox", { name: "Host" })).toHaveValue(machine.host);
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "ABC123");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.connectPairing).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedEnvironmentId: hostId,
        host: machine.host,
        pairingCode: "ABC123",
      }),
    );
    await userEvent.click(screen.getByText("List", { exact: true }));
    await expect.element(screen.getByText(machine.label, { exact: true })).toBeVisible();
    mocks.desktopDevice.mockResolvedValue(AsyncResult.success({ status: "idle" }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
    await expect.element(screen.getByText("No saved remote environments")).toBeVisible();
    await expect.element(screen.getByText(machine.label, { exact: true })).not.toBeInTheDocument();
  });

  it("registers a Tailscale environment from an issued one-time link with thread scopes", async () => {
    using _bridge = setup();
    const grantedScopes = new Set<AuthEnvironmentScope>([AuthAccessWriteScope, ...threadScopes]);
    mocks.readEnvironmentScope.mockImplementation(
      (environmentId, scope) => environmentId === hostId && grantedScopes.has(scope),
    );
    const invitations = new Map<string, AuthCreatePairingCredentialInput["scopes"]>();
    const saved = new Map<EnvironmentId, AuthCreatePairingCredentialInput["scopes"]>();
    mocks.createPairingCredential.mockImplementation(async ({ environmentId, input }) => {
      if (environmentId !== hostId) {
        return AsyncResult.failure(Cause.fail(new Error("Unknown sharing environment")));
      }
      const credential = "studio-one-time-invitation";
      invitations.set(credential, input.scopes);
      return AsyncResult.success({
        id: "studio-invitation",
        credential,
        expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
      });
    });
    mocks.connectPairing.mockImplementation(async ({ host, pairingCode }) => {
      const scopes = invitations.get(pairingCode);
      if (host !== new URL(endpoint.httpBaseUrl).origin || scopes === undefined) {
        return AsyncResult.failure(Cause.fail(new Error("Invalid pairing address or code")));
      }
      invitations.delete(pairingCode);
      saved.set(hostId, scopes);
      return AsyncResult.success(hostId);
    });
    await using screen = await render(<Owner share />);

    await userEvent.click(screen.getByRole("button", { name: "Create pairing link" }));
    const sharedLink = page.getByRole("textbox", { name: "Pairing link", exact: true });
    await expect.element(sharedLink).toBeVisible();
    const invitation = (sharedLink.element() as HTMLInputElement).value;
    await userEvent.click(page.getByRole("button", { name: "Done" }));

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    const invite = page.getByRole("textbox", { name: "Pairing link or host" });
    await expect.element(page.getByPlaceholder("PAIRCODE")).not.toBeInTheDocument();
    await userEvent.fill(invite, "pc.tail.ts.net");
    await expect.element(page.getByPlaceholder("PAIRCODE")).toBeInTheDocument();
    await userEvent.fill(invite, invitation);
    await expect.element(page.getByPlaceholder("PAIRCODE")).not.toBeInTheDocument();
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.get(hostId)).toEqual([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    expect(invitations.size).toBe(0);
  });

  it("blocks Tailscale invitation issuance after access-write permission is lost", async () => {
    using _bridge = setup();
    mocks.readEnvironmentScope.mockImplementation(
      (environmentId, scope) => environmentId === hostId && scope !== AuthAccessWriteScope,
    );
    await using screen = await render(<Owner share />);

    await userEvent.click(screen.getByRole("button", { name: "Create pairing link" }));

    expect(mocks.createPairingCredential).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("textbox", { name: "Pairing link", exact: true }))
      .not.toBeInTheDocument();
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });

  it("drops an SSH error when switching to Remote link", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    mocks.connectSshEnvironment.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("ssh: connection refused"))),
    );
    await openDialogOnSsh();
    await userEvent.type(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await expect.element(page.getByText(/connection refused/)).toBeInTheDocument();

    await userEvent.click(remoteCard());
    await expect.element(page.getByText(/connection refused/)).not.toBeInTheDocument();
  });

  it("clears the form after dismissing it on SSH", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.click(remoteCard());
    await userEvent.fill(page.getByPlaceholder("backend.example.com"), "devbox.example.com");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.fill(page.getByPlaceholder("root"), "maria");
    await userEvent.fill(page.getByPlaceholder("22"), "2222");
    await userEvent.keyboard("{Escape}");

    await expectDefaultModeAfterReopen();
    await expect.element(page.getByPlaceholder("backend.example.com")).toHaveValue("");
    await userEvent.fill(page.getByPlaceholder("backend.example.com"), "devbox.example.com");
    await expect.element(page.getByPlaceholder("PAIRCODE")).toHaveValue("");
    await userEvent.click(sshCard());
    await expect.element(page.getByPlaceholder("Search hosts or type devbox")).toHaveValue("");
    await expect.element(page.getByPlaceholder("root")).toHaveValue("");
    await expect.element(page.getByPlaceholder("22")).toHaveValue("");

    let finishConnection!: (result: AtomCommandResult<void, Error>) => void;
    const pending = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      finishConnection = resolve;
    });
    mocks.connectSshEnvironment.mockImplementationOnce(() => pending);
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();
    finishConnection(AsyncResult.failure(Cause.fail(new Error("dismissed SSH attempt"))));
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Add environment" }))
      .toBeEnabled();
    await expect.element(page.getByText(/dismissed SSH attempt/)).not.toBeInTheDocument();
  });
});
