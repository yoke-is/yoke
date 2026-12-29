import { Server } from "node:net";
import { expect, it, vi } from "vitest";
import { freePorts } from "../relay/scripts/free-ports.mjs";

it("picks different ports from a system that gives the lowest free one each time", async () => {
  const open = new Set();
  vi.spyOn(Server.prototype, "listen").mockImplementation(function (_port, _host, up) {
    let port = 4000;
    while (open.has(port)) port++;
    open.add(port);
    this.address = () => ({ port });
    this.close = (down) => (open.delete(port), down());
    up();
  });
  expect(await freePorts(3)).toEqual([4000, 4001, 4002]);
  expect(open.size, "each is let go for its server").toBe(0);
});
