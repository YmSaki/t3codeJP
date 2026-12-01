import { EnvironmentId, type EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, act } from "../../../test/render";

const { state, authListeners, setAuth, getToken, link, preferences, unlink } = vi.hoisted(() => {
  const authListeners = new Set<() => void>();
  const state = {
    authSnapshot: {
      isLoaded: true,
      isSignedIn: false,
      userId: null as string | null,
    },
    linkStateData: null as EnvironmentCloudLinkStateResult | null,
    cachedLinkState: null as EnvironmentCloudLinkStateResult | null,
  };
  return {
    state,
    authListeners,
    setAuth: (next: {
      readonly isLoaded: boolean;
      readonly isSignedIn: boolean;
      readonly userId: string | null;
    }) => {
      state.authSnapshot = next;
      for (const listener of authListeners) listener();
    },
    getToken: vi.fn<() => Promise<string | null>>(),
    link: vi.fn(),
    preferences: vi.fn(),
    unlink: vi.fn(),
  };
});

vi.mock(import("@clerk/react"), async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useAuth: (() => ({
      ...useSyncExternalStore(
        (listener) => {
          authListeners.add(listener);
          return () => authListeners.delete(listener);
        },
        () => state.authSnapshot,
      ),
      getToken,
    })) as never,
  };
});

vi.mock(import("../../hooks/useSettings"), () => ({
  useUpdatePrimarySettings: () => vi.fn(),
}));

vi.mock(import("../../hostedPairing"), () => ({
  isHostedStaticApp: () => false,
}));

vi.mock(import("../../state/environments"), () => {
  const environmentId = EnvironmentId.make("env-1");
  return {
    useEnvironments: (() => ({ environments: [], isReady: true })) as never,
    usePrimaryEnvironmentId: () => environmentId,
    usePrimaryEnvironment: (() => ({
      environmentId,
      serverConfig: { settings: { requireConnectDeviceApproval: false } },
    })) as never,
  };
});

vi.mock(import("../../state/managedPolicy"), () => ({
  usePrimaryManagedPolicy: () => undefined,
}));

vi.mock(import("../../state/session"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const sessionAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      authMethod: "bearer",
      role: "owner",
      scopes: ["relay:read", "relay:write"],
      clientId: "client-1",
    }),
  );
  return {
    environmentSession: { sessionStateAtom: () => sessionAtom } as never,
    readEnvironmentCanConfigureRelay: () => true,
    readEnvironmentScope: () => true,
    useEnvironmentCanConfigureRelay: () => true,
    useEnvironmentScope: () => true,
  };
});

vi.mock(import("../clerk/T3ConnectAccountPages"), () => ({
  useT3ConnectAccountPage: () => ({ open: null, portals: null }),
}));

vi.mock(import("./CloudEnvironmentConnectList"), () => ({
  CloudEnvironmentConnectRows: () => <div data-testid="devices-list" />,
}));

vi.mock(import("./TunnelUsage"), () => ({
  TunnelLimitAlert: (() => null) as never,
}));

vi.mock(import("../../cloud/managedRelayState"), () => ({
  useManagedTunnelUsage: (() => ({ upgrade: null })) as never,
  refreshManagedTunnelUsage: () => undefined,
}));

vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
  resolveCloudPublicConfig: () => ({
    clerkPublishableKey: "pk_test",
    clerkJwtTemplate: "t3-relay",
    relayUrl: "https://relay.example.test",
    relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  }),
  resolveRelayClerkTokenOptions: () => ({ template: "t3-relay", skipCache: true }),
}));

vi.mock(import("../../cloud/cloudLinkState"), () => ({
  readCachedCloudLinkState: () => state.cachedLinkState,
  useCloudLinkState: (environmentId) => ({
    target: environmentId === null ? null : { environmentId },
    data: state.linkStateData,
    error: null,
    isPending: false,
    refresh: () => undefined,
  }),
}));

vi.mock(import("../../state/relay"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    relayEnvironmentDiscovery: {
      stateValueAtom: Atom.make({ environments: new Map() }),
      refresh: async () => AsyncResult.success(undefined),
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => command) as never,
}));

vi.mock(import("../../cloud/linkEnvironmentAtoms"), () => ({
  linkEnvironment: link as never,
  unlinkEnvironment: unlink as never,
  updateEnvironmentPreferences: preferences as never,
}));

vi.mock(import("../ui/toast"), () => ({
  toastManager: { add: vi.fn() } as never,
}));

import { ConnectOnboardingDialog } from "./ConnectOnboardingDialog";

const target = { environmentId: EnvironmentId.make("env-1") };
const configuredRelay = "https://relay.example.test";
const unlinkedState: EnvironmentCloudLinkStateResult = {
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: false,
};
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "user-1",
  relayUrl: "https://custom-relay.example.test",
  relayIssuer: "https://custom-relay.example.test",
  managedTunnelActive: true,
  publishAgentActivity: false,
};

function setup(linkStateData: EnvironmentCloudLinkStateResult) {
  window.localStorage.clear();
  setAuth({ isLoaded: true, isSignedIn: false, userId: null });
  state.linkStateData = linkStateData;
  state.cachedLinkState = linkStateData;
  getToken.mockReset().mockResolvedValue("clerk-token");
  for (const command of [link, preferences, unlink]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
}

async function signIn() {
  await act(() => {
    setAuth({ isLoaded: true, isSignedIn: true, userId: "user-1" });
  });
}

describe("ConnectOnboardingDialog", () => {
  it("defaults tunnel exposure and activity sharing off and discloses the relay host and shared fields", async () => {
    setup(unlinkedState);
    await using _screen = await render(<ConnectOnboardingDialog />);
    await signIn();

    const publishSwitch = page.getByRole("switch", { name: "Publish this environment" });
    const activitySwitch = page.getByRole("switch", { name: "Publish agent activity" });
    await expect.element(publishSwitch).not.toBeChecked();
    await expect.element(activitySwitch).not.toBeChecked();
    await expect
      .element(
        page.getByText(
          /Expose this environment to your other devices through relay\.example\.test\./,
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          /Send project and thread titles, model names, activity status, and environment and thread IDs to relay\.example\.test/,
        ),
      )
      .toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect.element(page.getByTestId("devices-list")).toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();
    expect(preferences).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
  });

  it.each([
    { name: "Publish this environment", mode: "managed", publishAgentActivity: false },
    { name: "Publish agent activity", mode: "publish_only", publishAgentActivity: true },
  ])("applies only the selected option ($name)", async ({ name, mode, publishAgentActivity }) => {
    setup(unlinkedState);
    await using _screen = await render(<ConnectOnboardingDialog />);
    await signIn();

    const option = page.getByRole("switch", { name });
    await expect.element(option).not.toBeChecked();
    (option.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(option).toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect.element(page.getByTestId("devices-list")).toBeInTheDocument();
    expect(link).toHaveBeenCalledExactlyOnceWith({
      target,
      clerkToken: "clerk-token",
      mode,
      relayUrl: configuredRelay,
    });
    expect(preferences).toHaveBeenCalledExactlyOnceWith({ target, publishAgentActivity });
  });

  it.each([
    { account: "user-1", keepsLink: true },
    { account: "user-2", keepsLink: false },
  ])(
    "publishes through the signed-in account when the saved link belongs to $account",
    async ({ account, keepsLink }) => {
      setup({ ...linkedState, cloudUserId: account });
      await using _screen = await render(<ConnectOnboardingDialog />);
      await signIn();

      const publishSwitch = page.getByRole("switch", { name: "Publish this environment" });
      if (keepsLink) {
        await expect.element(publishSwitch).toBeChecked();
      } else {
        await expect.element(publishSwitch).not.toBeChecked();
        (publishSwitch.element() as HTMLElement).focus();
        await userEvent.keyboard(" ");
      }
      const activitySwitch = page.getByRole("switch", { name: "Publish agent activity" });
      await expect.element(activitySwitch).not.toBeChecked();
      await expect
        .element(
          page.getByText(
            keepsLink
              ? /Expose this environment to your other devices through custom-relay\.example\.test\./
              : /Expose this environment to your other devices through relay\.example\.test\./,
          ),
        )
        .toBeInTheDocument();
      await expect
        .element(
          page.getByText(
            keepsLink
              ? /environment and thread IDs to custom-relay\.example\.test/
              : /environment and thread IDs to relay\.example\.test/,
          ),
        )
        .toBeInTheDocument();

      (activitySwitch.element() as HTMLElement).focus();
      await userEvent.keyboard(" ");
      await userEvent.click(page.getByRole("button", { name: "Continue" }));
      await expect.element(page.getByTestId("devices-list")).toBeInTheDocument();
      if (keepsLink) {
        expect(link).not.toHaveBeenCalled();
      } else {
        expect(link).toHaveBeenCalledExactlyOnceWith({
          target,
          clerkToken: "clerk-token",
          mode: "managed",
          relayUrl: configuredRelay,
        });
      }
      expect(preferences).toHaveBeenCalledExactlyOnceWith({
        target,
        publishAgentActivity: true,
      });
    },
  );

  it("discloses the configured relay when switching an existing tunnel to activity only", async () => {
    setup({ ...linkedState, publishAgentActivity: true });
    await using _screen = await render(<ConnectOnboardingDialog />);
    await signIn();

    const publishSwitch = page.getByRole("switch", { name: "Publish this environment" });
    await expect.element(publishSwitch).toBeChecked();
    (publishSwitch.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect
      .element(page.getByText(/environment and thread IDs to relay\.example\.test/))
      .toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect.element(page.getByTestId("devices-list")).toBeInTheDocument();
    expect(link).toHaveBeenCalledExactlyOnceWith({
      target,
      clerkToken: "clerk-token",
      mode: "publish_only",
      relayUrl: configuredRelay,
    });
    expect(preferences).toHaveBeenCalledExactlyOnceWith({
      target,
      publishAgentActivity: true,
    });
  });

  it("blocks publishing when the selected relay destination is invalid", async () => {
    setup({ ...linkedState, relayUrl: "http://custom-relay.example.test" });
    await using _screen = await render(<ConnectOnboardingDialog />);
    await signIn();

    await expect.element(page.getByRole("button", { name: "Continue" })).toBeDisabled();
    await expect
      .element(page.getByText("The T3 Connect relay destination is unavailable.").first())
      .toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Not now" }));
    await expect.element(page.getByTestId("devices-list")).toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();
    expect(preferences).not.toHaveBeenCalled();
  });

  it("blocks publishing when the relay changes during sign-in token retrieval", async () => {
    setup(linkedState);
    await using _screen = await render(<ConnectOnboardingDialog />);
    await signIn();
    getToken.mockImplementationOnce(async () => {
      state.cachedLinkState = { ...linkedState, relayUrl: configuredRelay };
      return "clerk-token";
    });

    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect
      .element(page.getByText("The T3 Connect relay destination changed. Review it and try again."))
      .toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();
    expect(preferences).not.toHaveBeenCalled();
  });
});
