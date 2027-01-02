// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { onUsed } from "../called";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: {} }));
vi.mock("../app", () => app);
vi.mock("../context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
import type { Project } from "../logic";
import { domainShare, domainsTitle } from "./domainShare";

it("counts a project's first domain as sharing it, and not one that was refused", async () => {
  const count = vi.fn();
  onUsed(count);
  const p = { id: "p-first-domain", name: "Site" } as Project;
  let refuse = true;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd !== "room_domain_add") return { domains: [], not_set_up: false };
    if (refuse) throw { message: "Not now." };
    return { domain: "ibm.com", role: "viewer", joined: 0 };
  });
  const drawn = () => {
    const at = document.createElement("div");
    at.append(...(domainShare(p) ?? []).filter((x) => x !== null));
    return at;
  };
  const add = () => {
    const at = drawn();
    at.querySelector<HTMLInputElement>(".domain-input")!.value = "ibm.com";
    at.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  };
  await vi.waitFor(() => expect(drawn().querySelector(".domain-form")).not.toBeNull());
  add();
  await vi.waitFor(() => expect(drawn().textContent).toContain("Not now."));
  expect(count).not.toHaveBeenCalled();
  refuse = false;
  add();
  await vi.waitFor(() => expect(drawn().textContent).toContain("Shared with ibm.com"));
  expect(count.mock.calls).toEqual([["project_shared"]]);
  onUsed(null);
  app.call.mockReset();
});

it("offers the form again once the server's operator has set domains up, without a restart", async () => {
  const p = { id: "p1", name: "Site" } as Project;
  const drawn = () => {
    const at = document.createElement("div");
    at.append(...(domainShare(p) ?? []).filter((x) => x !== null));
    return at;
  };
  const ibm = { domain: "ibm.com", role: "viewer", joined: 4 };
  app.call.mockResolvedValue({ domains: [ibm], not_set_up: true });
  await vi.waitFor(() => expect(drawn().textContent).toContain("Sharing with a domain isn't set up on this server."));
  expect(drawn().querySelector(".domain-form")).toBeNull();
  expect(drawn().querySelector(".domain-row .domain-remove")).not.toBeNull();
  // Drawing it again asks the server nothing; Check again does.
  expect(app.call).toHaveBeenCalledTimes(1);
  app.call.mockResolvedValue({ domains: [ibm], not_set_up: false });
  drawn().querySelector<HTMLButtonElement>(".domains-check")!.click();
  await vi.waitFor(() => expect(drawn().querySelector(".domain-form")).not.toBeNull());
  expect(drawn().querySelector(".domains-not-set-up")).toBeNull();
});

it("titles its folded row with how many domains are let in, and says when they couldn't be read", async () => {
  const read = async (id: string, answer: () => Promise<unknown>) => {
    const p = { id, name: "Site" } as Project;
    app.call.mockImplementation(answer);
    domainShare(p);
    await vi.waitFor(() => expect(domainShare(p)).not.toBeNull());
    return domainsTitle(p);
  };
  expect(await read("t0", async () => ({ domains: [] }))).toBe("Share with a domain");
  expect(await read("t2", async () => ({ domains: [{ domain: "a.com", role: "viewer", joined: 0 }, { domain: "b.com", role: "viewer", joined: 1 }] }))).toBe("Share with a domain (2)");
  expect(await read("failed", async () => { throw { message: "Offline." }; })).toBe("Share with a domain: couldn't check");
});
