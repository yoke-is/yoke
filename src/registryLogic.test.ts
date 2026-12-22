import { expect, it } from "vitest";
import { agentContext, compareRegistry, registryRows, type Registry } from "./registryLogic";

const registry: Registry = { project_id: "host-id", revision: 2, repositories: ["team/server", "team/app"],
  storage: { tasks: "linear", memories: "memorystack", chat: "webdav" } };

it("keeps the storage identity separate from the joined room and includes all repos", () => {
  const text = agentContext({ ...registry, ...{ credentials: "secret" } }, "room-id");
  for (const value of ["host-id", "room-id", ...registry.repositories, "Linear", "MemoryStack", "JSONL", "WebDAV"]) expect(text).toContain(value);
  expect(text).not.toContain("secret");
});

it("describes a local project without claiming a cloud connection or archive", () => {
  const rows = registryRows({ ...registry, repositories: [], storage: { tasks: "beads", memories: "markdown", chat: "jsonl" } }, null);
  expect(Object.fromEntries(rows)).toMatchObject({ "Room ID": "No active room", Tasks: "Beads", "Saved memories": "Markdown", Chat: "JSONL on the owner's Mac", GitHub: "No repositories listed" });
});

it("checks both IDs and flags outdated details without relying on repo names", () => {
  const text = agentContext(registry, "room");
  expect(compareRegistry(registry, "room", text)).toContain("details match");
  expect(compareRegistry(registry, "new", text)).toContain("different rooms");
  expect(compareRegistry({ ...registry, project_id: "other" }, "room", text)).toContain("Different project");
  expect(compareRegistry({ ...registry, revision: 3 }, "room", text)).toContain("details differ");
  expect(compareRegistry(registry, "room", "team/app")).toContain("Paste");
});
