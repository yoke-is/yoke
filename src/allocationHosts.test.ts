import { expect, it } from "vitest";
import { nextCapacity } from "./allocationLogic";
it("replaces each host's saved capacity and removes departed hosts across reloads", () => {
  const saved = JSON.parse(JSON.stringify({ agents: 48, macs: 2, hosts: { local: 36, remote: 12 } }));
  expect(nextCapacity(saved, { capacity: 24, hosts: [{ host: "local", capacity: 24 }, { host: "remote", capacity: null }] })).toEqual({ agents: 36, macs: 2, hosts: { local: 24, remote: 12 } });
  expect(nextCapacity(saved, { capacity: 0, hosts: [{ host: "remote", capacity: null }] })).toEqual({ agents: 12, macs: 1, hosts: { remote: 12 } });
});
