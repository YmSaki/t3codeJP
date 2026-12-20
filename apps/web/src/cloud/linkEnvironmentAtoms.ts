import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  checkCloudReachability,
  applyCloudLink,
  desktopDeviceAccess,
  desktopDeviceControl,
  readCloudLinkState,
  type CloudLinkTarget,
  unlinkEnvironmentFromCloud,
} from "./linkEnvironment";

export const exchangeDeviceControl = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:device-control",
  execute: desktopDeviceControl,
});
const cloudLinkScheduler = createAtomCommandScheduler();
const cloudLinkConcurrency = {
  mode: "serial" as const,
  key: (input: { readonly target: CloudLinkTarget }) => input.target.environmentId,
};

export const desktopDevice = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:desktop-device",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: desktopDeviceAccess,
});

export const applyEnvironmentLink = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:apply-environment-link",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: applyCloudLink,
});

export const unlinkEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:unlink-environment",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget; readonly clerkToken: string | null }) =>
    unlinkEnvironmentFromCloud(input),
});

export const checkReachability = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:check-reachability",
  execute: (input: { readonly target: CloudLinkTarget }) => checkCloudReachability(input),
});

export const readLinkState = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:read-link-state",
  execute: (input: { readonly target: CloudLinkTarget }) => readCloudLinkState(input),
});
