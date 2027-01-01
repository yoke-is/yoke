// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const state = { role: "host", projects: [{ id: "site", name: "Site" }] as object[], selected: "site" as string | null };
vi.mock("../app", () => ({ call: vi.fn(), state }));
const guest = vi.hoisted(() => ({ is: false }));
vi.mock("../role", () => ({ isGuestIn: () => guest.is }));

const offer = (over = {}) => ({
  picks: [
    { id: "default", unavailable: null },
    { id: "opus", unavailable: null },
    { id: "fable", unavailable: null },
    { id: "codex", unavailable: "needs a newer Kitchen, the swarm engine, on this Mac" },
  ],
  chosen: "opus",
  shared_with: [] as string[],
  ...over,
});
const call = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);

async function section() {
  const { conciergeModelSection } = await import("./conciergeModel");
  const el = conciergeModelSection(call as never);
  if (el) document.body.replaceChildren(el);
  return el;
}
async function loaded() {
  const el = (await section())!;
  const select = el.querySelector("select")!;
  await vi.waitFor(() => expect(select.disabled).toBe(false));
  return { el, select, status: el.querySelector("[role=status]")! };
}
const pick = (select: HTMLSelectElement, id: string) => {
  select.value = id;
  select.dispatchEvent(new Event("change"));
};

beforeEach(() => {
  call.mockReset();
  call.mockImplementation(async (cmd) => (cmd === "concierge_model" ? offer() : "done"));
  guest.is = false;
  state.selected = "site";
});

it("shows the project's pick, and greys out what its Mac can't run, saying why", async () => {
  const { select } = await loaded();
  expect(call).toHaveBeenCalledWith("concierge_model", { id: "site" });
  expect(select.value).toBe("opus");
  expect([...select.options].map((o) => [o.textContent, o.disabled])).toEqual([
    ["Claude Code's default model", false],
    ["Claude Opus", false],
    ["Claude Fable", false],
    ["Codex: needs a newer Kitchen, the swarm engine, on this Mac", true],
  ]);
});

it("restarts the open project's Concierge on a pick and keeps the keyboard's place", async () => {
  const { select, status } = await loaded();
  select.focus();
  pick(select, "fable");
  expect(status.textContent).toContain("Restarting the Concierge");
  expect(select.disabled).toBe(true);
  await vi.waitFor(() => expect(status.textContent).toBe("Site's Concierge now runs on Claude Fable."));
  expect(call).toHaveBeenLastCalledWith("set_concierge_model", { id: "site", pick: "fable" });
  expect(select.value).toBe("fable");
  expect(document.activeElement).toBe(select);
});

it("says a move to Codex takes longer, and that it starts a new conversation", async () => {
  call.mockImplementation(async (cmd) => (cmd === "concierge_model" ? offer({ picks: [{ id: "opus", unavailable: null }, { id: "codex", unavailable: null }] }) : "done"));
  const { el, select, status } = await loaded();
  expect(el.textContent).toContain("Between Claude and Codex it starts a new conversation instead");
  pick(select, "codex");
  expect(status.textContent).toBe("Moving the Concierge to Codex. This can take a few minutes…");
  await vi.waitFor(() => expect(status.textContent).toBe("Site's Concierge now runs on Codex."));
  expect(call).toHaveBeenLastCalledWith("set_concierge_model", { id: "site", pick: "codex" });
  pick(select, "opus");
  expect(status.textContent).toBe("Moving the Concierge to Claude Opus. This can take a few minutes…");
});

it("says when the Concierge is still restarting", async () => {
  const { select, status } = await loaded();
  call.mockResolvedValueOnce("pending");
  pick(select, "default");
  await vi.waitFor(() => expect(status.textContent).toBe("Site's Concierge is still restarting on Claude Code's default model."));
  expect(select.value).toBe("default");
});

it("keeps the pick of a Concierge set to it but down, without saying it runs", async () => {
  const { select, status } = await loaded();
  call.mockResolvedValueOnce("down");
  pick(select, "fable");
  await vi.waitFor(() => expect(status.textContent).toBe("Site's Concierge is set to Claude Fable, but it isn't running. It will use it once it's started."));
  expect(select.value).toBe("fable");
});

it("goes back to the pick in force when a change fails, saying why", async () => {
  const { select, status } = await loaded();
  const message = "Kitchen, the swarm engine on box, is too old to change the Concierge's model. Update it, then pick the model again.";
  call.mockRejectedValueOnce({ kind: "refused", message });
  pick(select, "fable");
  await vi.waitFor(() => expect(status.textContent).toBe(message));
  expect(select.value).toBe("opus");
  expect(select.disabled).toBe(false);
});

it("shows no pick as in force when nobody can say whether the change was made", async () => {
  const { select, status } = await loaded();
  call.mockRejectedValueOnce({ kind: "unconfirmed", message: "not confirmed: whether the Concierge changed its model" });
  pick(select, "fable");
  await vi.waitFor(() => expect(status.textContent).toContain("can't tell which model"));
  expect(select.selectedIndex).toBe(-1);
  call.mockRejectedValueOnce({ kind: "refused", message: "The Concierge is already restarting. Try again in a minute." });
  pick(select, "fable");
  await vi.waitFor(() => expect(status.textContent).toContain("already restarting"));
  expect(select.selectedIndex).toBe(-1);
});

it("names the projects a change also reaches", async () => {
  call.mockImplementation(async () => offer({ shared_with: ["Docs", "Mail"] }));
  const { el } = await loaded();
  expect(el.textContent).toContain("This also changes Docs, Mail: same Concierge.");
});

it("offers another try when the check fails, and nothing to pick until then", async () => {
  call.mockRejectedValueOnce({ kind: "failed", message: "ssh: x" });
  const el = (await section())!;
  const again = [...el.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
  await vi.waitFor(() => expect(again.hidden).toBe(false));
  expect(el.querySelector("select")!.disabled).toBe(true);
  again.click();
  await vi.waitFor(() => expect(el.querySelector("select")!.disabled).toBe(false));
  expect(again.hidden).toBe(true);
});

it("isn't shown with no project open, or in someone else's", async () => {
  state.selected = null;
  expect(await section()).toBeNull();
  state.selected = "site";
  guest.is = true;
  expect(await section()).toBeNull();
  expect(call).not.toHaveBeenCalled();
});
