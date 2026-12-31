import { expect, it, vi } from "vite-plus/test";

import { isLocalIpLiteral, resolvePublicLookup } from "./publicAddresses.ts";

const networkInterfaces = () => ({
  test: [
    {
      address: "198.51.100.7",
      family: "IPv4" as const,
      netmask: "255.255.255.0",
      cidr: "198.51.100.7/24",
      mac: "00:00:00:00:00:00",
      internal: false,
    },
  ],
});
it("rejects mapped local IPv4 literals and DNS answers in dotted and hexadecimal forms", async () => {
  for (const address of [
    "::ffff:0.0.0.0",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "0:0:0:0:0:ffff:0a00:0001",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:100.64.0.1",
    "::ffff:169.254.169.254",
    "::ffff:172.16.0.1",
    "::ffff:192.168.0.1",
    "::ffff:198.18.0.1",
    "::ffff:224.0.0.1",
    "::ffff:198.51.100.7",
    "::ffff:c633:6407",
  ]) {
    expect(isLocalIpLiteral(address, networkInterfaces), address).toBe(true);
    expect(
      isLocalIpLiteral(
        new URL(`https://[${address}]/sub`).hostname.slice(1, -1),
        networkInterfaces,
      ),
    ).toBe(true);
    expect(
      await resolvePublicLookup(address, undefined, networkInterfaces),
      address,
    ).toBeUndefined();

    expect(
      await resolvePublicLookup("push.example.com", undefined, networkInterfaces, async () => [
        { address, family: 6 },
      ]),
      address,
    ).toBeUndefined();
  }
});

it("rejects mixed DNS answers containing a mapped private address in either order", async () => {
  const answers = [
    { address: "93.184.215.14", family: 4 },
    { address: "::ffff:a00:1", family: 6 },
  ];
  for (const addresses of [answers, answers.toReversed()]) {
    const blocked = vi.fn();
    expect(
      await resolvePublicLookup(
        "push.example.com",
        blocked,
        networkInterfaces,
        async () => addresses,
      ),
    ).toBeUndefined();
    expect(blocked).toHaveBeenCalledExactlyOnceWith(addresses);
  }
});

it("allows mapped public IPv4 and pins both lookup modes to the checked address", async () => {
  for (const address of ["::ffff:93.184.215.14", "::ffff:5db8:d70e"]) {
    expect(isLocalIpLiteral(address, networkInterfaces), address).toBe(false);
    const answers = [{ address, family: 6 }];

    const pinned = await resolvePublicLookup(
      "push.example.com",
      undefined,
      networkInterfaces,
      async () => answers,
    );
    expect(pinned).toBeDefined();
    const callback = vi.fn();
    pinned!("push.example.com", { all: true }, callback);
    pinned!("push.example.com", {}, callback);
    expect(callback.mock.calls).toEqual([
      [null, answers],
      [null, address, 6],
    ]);
  }
});
