// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { agentContext, type Registry } from "../registryLogic";
import { openProjectDirectory } from "./projectDirectory";
import { projectApi, registryDefaults } from "./projectDirectoryLogic";

const registry: Registry = {
  project_id: "atlas-1", repositories: ["atlas/base", "atlas/mobile"], revision: 3,
  storage: { environment: "prod", tasks: "linear", memories: "markdown", chat: "jsonl" },
};
const copy = agentContext(registry, "a".repeat(32));
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("imports only the local ID, repos, environment and sync hint from the existing Mac copy", () => {
  expect(registryDefaults(copy)).toEqual({
    local_id: "atlas-1", environment: "prod", base_repo: "atlas/base", additional_repos: ["atlas/mobile"], sync: "linear",
  });
  expect(registryDefaults("some other clipboard text")).toBeNull();
  expect(registryDefaults(agentContext({ ...registry, repositories: [] }, null))?.base_repo).toBe("");
});

it("uses the configured server with an in-memory token and refuses redirects and path escapes", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ projects: [] }));
  vi.stubGlobal("fetch", fetch);
  const api = projectApi("https://relay.example.org", async () => "test bearer");
  await api("GET", "");
  expect(fetch).toHaveBeenCalledWith("https://relay.example.org/api/projects", expect.objectContaining({
    redirect: "error", credentials: "omit", cache: "no-store", headers: expect.objectContaining({ authorization: "Bearer test bearer" }),
  }));
  await expect(api("DELETE", "/../account")).rejects.toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

function click(text: string) {
  const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === text);
  expect(button, text).toBeDefined();
  button!.click();
}

it("shows an invitation before acceptance and sends only that membership to the server", async () => {
  const id = "a".repeat(32), membership = "b".repeat(32);
  const link = { id, membership, role: "member", name: "Atlas", environment: "local", owner_email: "alice@example.org" };
  const user = { name: "Sam", email: "sam@example.org" };
  const api = vi.fn().mockResolvedValueOnce({ user, projects: [{ ...link, status: "invited" }] })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ user, projects: [{ ...link, status: "accepted" }] });
  openProjectDirectory(api);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Invited"));
  expect(document.body.textContent).not.toContain("Open project");
  click("Accept");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Accepted"));
  expect(api).toHaveBeenCalledWith("POST", "/" + id + "/accept/" + membership);
});

it("keeps the full registry copy and discarded Linear URL out of a GitHub project submission", async () => {
  const api = vi.fn().mockResolvedValueOnce({ user: { email: "sam@example.org" }, projects: [] })
    .mockRejectedValueOnce(new Error("private failure"));
  openProjectDirectory(api);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Add project"));
  click("Add project");
  const field = (name: string) => document.querySelector<HTMLInputElement>('[name="' + name + '"]')!;
  field("registry").value = copy;
  click("Use details");
  field("name").value = "Atlas";
  field("linear").value = "https://linear.app/atlas/team/X";
  field("plow").value = "https://token@chat.example.org";
  click("Save project");
  expect(document.body.textContent).toContain("Leave out credentials");
  expect(api).toHaveBeenCalledTimes(1);
  field("plow").value = "";
  field("sync").value = "github";
  field("sync").dispatchEvent(new Event("change"));
  click("Save project");
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  expect(api.mock.calls[1]).toEqual(["POST", "", {
    local_id: "atlas-1", environment: "prod", name: "Atlas", base_repo: "atlas/base", additional_repos: ["atlas/mobile"],
    sync: "github", linear_url: null, beads_repo: null, plow_server: null,
  }]);
  expect(document.body.textContent).not.toContain("private failure");
  expect(field("name").value).toBe("Atlas");
});
