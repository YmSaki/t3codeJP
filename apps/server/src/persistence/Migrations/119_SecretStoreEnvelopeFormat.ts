import * as Effect from "effect/Effect";

// Changes no table. Recording it raises the migration head in the same release that encrypts the
// secret store, so the service preflight refuses older builds, which cannot read `.enc` secrets
// and would mint fresh signing keys in their place.
export default Effect.void;
