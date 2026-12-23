import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";

it("a test's fetch can't leave this computer, and the error names the address", async () => {
  // .invalid never resolves, so this reaches no one even with the guard gone.
  const refused = (url: string) => `A test tried to fetch ${url}. Tests don't use the network: give the code a stand-in for fetch.`;
  await expect(fetch("https://yoke.invalid/api/projects?all=1")).rejects.toThrow(refused("https://yoke.invalid/api/projects?all=1"));
  await expect(fetch(new URL("http://localhost.yoke.invalid/a"))).rejects.toThrow(refused("http://localhost.yoke.invalid/a"));
  await expect(fetch(new Request("https://yoke.invalid/b", { method: "POST" }))).rejects.toThrow(refused("https://yoke.invalid/b"));
});

it("a test can still fetch from a server of its own, and data in the address", async () => {
  const server = createServer((_req, res) => res.end("here"));
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  try {
    const { port } = server.address() as AddressInfo;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("here");
    expect(await (await fetch("data:text/plain,inside")).text()).toBe("inside");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
