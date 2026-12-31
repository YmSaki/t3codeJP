import { assert, it } from "@effect/vitest";
import type { ManagedPolicyOrigin } from "@t3tools/contracts/managedPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";

it.effect("does not update from a feed set only in the inherited shared policy", () =>
  Effect.gen(function* () {
    const document = {
      schemaVersion: 1 as const,
      organization: "Example Corp",
      limits: { updates: { mode: "auto" as const, feedUrl: "https://mirror.example/t3" } },
    };
    const resolve = (origin: ManagedPolicyOrigin) =>
      Effect.service(DesktopUpdatePolicy.DesktopUpdatePolicy).pipe(
        Effect.provide(
          DesktopUpdatePolicy.layer.pipe(
            Layer.provide(DesktopManagedPolicy.layerTest(document, origin)),
          ),
        ),
      );

    const inherited = yield* resolve("shared");
    assert.equal(inherited.mode, "off");
    assert.isUndefined(inherited.feedUrl);
    assert.include(inherited.message, "set the feed in this app's own policy");

    const product = yield* resolve("product");
    assert.equal(product.mode, "auto");
    assert.equal(product.feedUrl, "https://mirror.example/t3");
  }),
);
