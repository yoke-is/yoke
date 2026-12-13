// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { capacitySection } from "./capacity";

it("shows partial headroom without presenting an unreachable host as zero", async () => {
  const call = vi.fn().mockResolvedValue({ agents: 8, complete: false, hosts: [{ host: "local", agents: 8 }, { host: "offline", agents: null }] });
  const section = capacitySection(call);
  expect(call).not.toHaveBeenCalled();
  section.querySelector("button")!.click();
  await vi.waitFor(() => expect(section.textContent).toContain("Known Macs: about 8 agents"));
  expect(section.textContent).toContain("offline: unavailable");
  expect(section.textContent).not.toContain("offline: about 0");
});

it("does not retain a stale successful total after a failed refresh", async () => {
  const call = vi.fn().mockResolvedValueOnce({ agents: 8, complete: true, hosts: [] }).mockRejectedValueOnce(Error());
  const section = capacitySection(call);
  const button = section.querySelector("button")!;
  button.click();
  await vi.waitFor(() => expect(section.textContent).toContain("About 8 agents"));
  button.click();
  await vi.waitFor(() => expect(section.textContent).toContain("Couldn't estimate"));
  expect(section.textContent).not.toContain("About 8 agents");
});

it.each([0, null])("distinguishes measured zero from unavailable: %s", async agents => {
  const call = vi.fn().mockResolvedValue({ agents: 0, complete: agents !== null, hosts: [{ host: "local", agents }] });
  const section = capacitySection(call);
  section.querySelector("button")!.click();
  await vi.waitFor(() => expect(section.textContent).toContain(agents === null ? "This Mac: unavailable" : "This Mac: about 0 agents"));
  expect(section.querySelector("button")!.disabled).toBe(false);
});

it("does not turn an entirely unavailable fleet into a zero estimate", async () => {
  const call = vi.fn().mockResolvedValue({ agents: 0, complete: false, hosts: [{ host: "offline", agents: null }] });
  const section = capacitySection(call);
  section.querySelector("button")!.click();
  await vi.waitFor(() => expect(section.textContent).toContain("Capacity unavailable"));
  expect(section.textContent).not.toContain("about 0 agents");
  expect(section.textContent).toContain("offline: unavailable");
});
