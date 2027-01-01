// @vitest-environment happy-dom
// The roles Share's Domain row offers, and what adding a domain at one sends.
import { expect, it, vi } from "vitest";

const call = vi.hoisted(() => vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
  cmd === "room_domain_add" ? { domain: a!.domain, role: a!.role, joined: 0 }
    : cmd === "room_domains" ? { domains: [], not_set_up: false } : null));
vi.mock("../app", async (real) => ({ ...(await real<object>()), call, render: vi.fn() }));

it("offers every role the server takes, and adds the domain at the one picked", async () => {
  const { domainShare, forgetDomains } = await import("./domainShare");
  forgetDomains();
  const project = { id: "p", name: "Garden" } as never;
  const draw = () => document.body.replaceChildren(...(domainShare(project) ?? []).filter((x) => x !== null));
  draw();
  await vi.waitFor(() => { draw(); expect(document.querySelector(".domain-role")).not.toBeNull(); });
  const pick = document.querySelector<HTMLSelectElement>(".domain-role")!;
  expect([...pick.options].map((o) => [o.value, o.textContent])).toEqual([
    ["owner", "Admin"], ["lead", "Team lead"], ["collaborator", "Collaborator"], ["viewer", "Viewer"],
  ]);
  pick.value = "lead";
  pick.dispatchEvent(new Event("change"));
  const box = document.querySelector<HTMLInputElement>(".domain-input")!;
  box.value = "ibm.com";
  box.dispatchEvent(new Event("input"));
  document.querySelector<HTMLFormElement>(".domain-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => { draw(); expect(document.querySelector(".room-note")?.textContent).toBe("Shared with ibm.com as Team lead."); });
  expect(call).toHaveBeenCalledWith("room_domain_add", { id: "p", domain: "ibm.com", role: "lead" });
});
