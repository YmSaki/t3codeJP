import { resolveMobileAppIdentity } from "../app-identity.core.mts";

const [, , variant, ...args] = process.argv;
const identity = resolveMobileAppIdentity(variant);
process.env.APP_VARIANT = identity.variant;
process.argv.splice(
  2,
  process.argv.length - 2,
  "start",
  "--dev-client",
  "--scheme",
  identity.scheme,
  ...args,
);
await import(import.meta.resolve("expo/bin/cli"));
