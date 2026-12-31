import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthAdministrativeClientScopes,
  AuthRelayConfigureScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { CloudLinkWorkflowError, ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  RelayEnvironmentLinkLimitExceededError,
  type RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const testState = vi.hoisted(() => ({
  scopes: new Set<string>(),
  snapshot: null as EnvironmentCloudLinkStateResult | null,
  renderedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  relayProviderKind: null as RelayManagedEndpointProviderKind | null,
  getToken: vi.fn<() => Promise<string | null>>(),
  apply: vi.fn(),
  unlink: vi.fn(),
  refreshDiscovery: vi.fn(),
  refreshLink: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => ({
    environments: new Map(
      testState.relayProviderKind === null
        ? []
        : [
            [
              "service",
              { environment: { endpoint: { providerKind: testState.relayProviderKind } } },
            ],
          ],
    ),
  })) as never,
}));
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => ({
    getToken: testState.getToken,
    isSignedIn: true,
    userId: "account-1",
  })) as never,
}));
vi.mock(import("../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } as never };
});
vi.mock(import("../state/relay"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    relayEnvironmentDiscovery: {
      ...actual.relayEnvironmentDiscovery,
      refresh: testState.refreshDiscovery,
    } as never,
  };
});
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_environmentId, scope) => testState.scopes.has(scope),
  readEnvironmentCanConfigureRelay: () => testState.scopes.has(AuthRelayConfigureScope),
}));
vi.mock(import("../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("./linkEnvironmentAtoms"), async (original) => ({
  ...(await original()),
  applyEnvironmentLink: testState.apply as never,
  unlinkEnvironment: testState.unlink as never,
}));
vi.mock(import("./cloudLinkState"), async (original) => ({
  ...(await original()),
  readCachedCloudLinkState: () => testState.snapshot,
  useCloudLinkState: ((environmentId: EnvironmentId | null) => ({
    target: environmentId === null ? null : { environmentId },
    data: testState.renderedSnapshot,
    error: null,
    isPending: false,
    refresh: testState.refreshLink,
  })) as never,
}));
vi.mock(import("./publicConfig"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    resolveCloudPublicConfig: () => ({
      ...actual.resolveCloudPublicConfig(),
      relayUrl: "https://relay.example.com",
    }),
    resolveRelayClerkTokenOptions: () => ({}) as never,
  };
});

import { useCloudLinkController } from "./useCloudLinkController";
import type { CloudLinkDesiredState } from "@t3tools/client-runtime/cloud-link";

const target = { environmentId: EnvironmentId.make("service") };
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  scopedActivityPublishing: true,
  cloudUserId: "account-1",
  relayUrl: "https://relay.example.com",
  relayIssuer: "https://relay.example.com",
  managedTunnelActive: true,
  publishAgentActivity: false,
};

type Controller = ReturnType<typeof useCloudLinkController>;

function ControllerProbe({ onRender }: { onRender: (controller: Controller) => void }) {
  const value = useCloudLinkController(target.environmentId);
  useLayoutEffect(() => {
    onRender(value);
  });
  return null;
}

async function mountController() {
  let controller: Controller | null = null;
  const screen = await render(
    <ControllerProbe
      onRender={(value) => {
        controller = value;
      }}
    />,
  );
  return Object.assign(screen, {
    // Object.assign would copy a getter's value once, so read the latest render through a function.
    controller: () => controller,
    async reconcile(desired: CloudLinkDesiredState, expectedPublishRelayUrl?: string) {
      let succeeded = false;
      await act(async () => {
        if (controller === null) throw new Error("Controller is not mounted.");
        succeeded = await controller.reconcileCloudState(desired, expectedPublishRelayUrl);
      });
      return succeeded;
    },
  });
}

function expectNoMutations() {
  expect(testState.apply).not.toHaveBeenCalled();
  expect(testState.unlink).not.toHaveBeenCalled();
}

function setup() {
  testState.scopes = new Set(AuthAdministrativeClientScopes);
  testState.snapshot = linkedState;
  testState.renderedSnapshot = linkedState;
  testState.relayProviderKind = null;
  testState.getToken.mockReset().mockResolvedValue("clerk-token");
  for (const command of [testState.apply, testState.unlink, testState.refreshDiscovery]) {
    command.mockReset().mockResolvedValue(AsyncResult.success({}));
  }
  testState.refreshLink.mockReset();
  testState.toast.mockReset();
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

describe("useCloudLinkController", () => {
  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "does not mutate without %s, even with a cached link snapshot",
    async (scope) => {
      using _setup = setup();
      await using screen = await mountController();
      testState.scopes.delete(scope);

      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
      expect(testState.getToken).not.toHaveBeenCalled();
      expectNoMutations();
    },
  );

  it("does not interpret unavailable link state as an unlinked environment", async () => {
    using _setup = setup();
    testState.snapshot = null;
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(testState.getToken).not.toHaveBeenCalled();
    expectNoMutations();
  });

  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "rechecks %s after requesting the cloud token",
    async (scope) => {
      using _setup = setup();
      await using screen = await mountController();
      testState.getToken.mockImplementationOnce(async () => {
        testState.scopes.delete(scope);
        return "clerk-token";
      });

      expect(await screen.reconcile({ managedTunnel: false, publish: false })).toBe(false);
      expectNoMutations();
    },
  );

  it("stops if the link-state read fails while requesting the cloud token", async () => {
    using _setup = setup();
    await using screen = await mountController();
    testState.getToken.mockImplementationOnce(async () => {
      testState.snapshot = null;
      return "clerk-token";
    });

    expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
    expectNoMutations();
  });

  it("still lets an authorized user unlink when the cloud token is unavailable", async () => {
    using _setup = setup();
    await using screen = await mountController();
    testState.getToken.mockRejectedValueOnce(new Error("Cloud sign-in unavailable"));

    expect(await screen.reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null });
    expect(testState.apply).not.toHaveBeenCalled();
  });

  it("relinks a suspended tunnel when activity publishing is enabled for the reviewed relay", async () => {
    using _setup = setup();
    const suspended = {
      ...linkedState,
      relayUrl: "https://old-relay.example.com",
      relayIssuer: "https://old-relay.example.com",
      linkSuspended: "relay_changed" as const,
    };
    testState.snapshot = testState.renderedSnapshot = suspended;
    await using screen = await mountController();
    const controller = screen.controller()!;
    expect(controller.publishAgentActivity).toBe(false);
    const desired = { managedTunnel: controller.managedTunnelActive, publish: true };
    const destination = controller.resolvePublishPlan(desired);
    expect(destination?.relayUrl).toBe("https://relay.example.com");
    expect(await screen.reconcile(desired, destination?.relayUrl)).toBe(true);
    expect(testState.unlink).not.toHaveBeenCalled();
    expect(testState.apply).toHaveBeenCalledExactlyOnceWith({
      target,
      plan: {
        previous: suspended,
        link: {
          clerkToken: "clerk-token",
          cloudUserId: "account-1",
          relayUrl: "https://relay.example.com",
          mode: "managed",
          liveActivitiesEnabled: true,
        },
      },
      publishAgentActivity: true,
    });
  });

  it("stops when the activity destination changes after the user reviewed it", async () => {
    using _setup = setup();
    await using screen = await mountController();
    testState.getToken.mockImplementationOnce(async () => {
      testState.snapshot = { ...linkedState, relayUrl: "https://other-relay.example.com" };
      return "clerk-token";
    });

    expect(
      await screen.reconcile(
        { managedTunnel: true, publish: true },
        linkedState.relayUrl ?? undefined,
      ),
    ).toBe(false);
    expectNoMutations();
  });

  it("reports a relay tunnel cap refusal as tunnelLimit instead of an error", async () => {
    using _setup = setup();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.apply.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new CloudLinkWorkflowError({
            stage: "relay-registration",
            cause: new ManagedRelay.ManagedRelayRequestFailedError({
              action: "link relay environment",
              cause: null,
              relayError: new RelayEnvironmentLinkLimitExceededError({
                code: "environment_link_limit_exceeded",
                maxTunnels: 3,
                traceId: "trace-1",
              }),
            }),
          }),
        ),
      ),
    );
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: true, publish: false })).toBe(false);
    expect(screen.controller()?.tunnelLimit).toBe(3);
    expect(screen.controller()?.operationError).toBeNull();
    expect(testState.toast).not.toHaveBeenCalled();
  });
});
