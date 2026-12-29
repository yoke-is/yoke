// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
const app = {
  call,
  showNotice: vi.fn(),
  loadProjects: vi.fn(async () => {}),
  state: { role: "host", status: new Map<string, unknown>(), projects: [] as object[], selected: null as string | null },
};
vi.mock("../app", () => app);
const tellConcierge = vi.fn(async (..._a: unknown[]) => true);
vi.mock("../chat", () => ({ tellConcierge }));

/** A person's click: flips the box, then fires its change event. */
const toggle = (b: HTMLInputElement) => {
  b.checked = !b.checked;
  b.dispatchEvent(new Event("change"));
};

const p = { id: "site", name: "Site", folder: "/s", kitchen: { host: "local", name: "site" } };

describe("Keep improving switch", () => {
  beforeEach(() => {
    call.mockReset();
    tellConcierge.mockClear();
    app.showNotice.mockClear();
    app.state.role = "host";
  });

  async function box(project: object) {
    const { keepImproving } = await import("./keepImproving");
    return keepImproving(project as never)?.querySelector("input") ?? null;
  }

  it("shows the stored choice", async () => {
    expect((await box(p))!.checked).toBe(false);
    expect((await box({ ...p, improving: true }))!.checked).toBe(true);
  });

  it("saves the choice, then asks the Concierge to set up the improver", async () => {
    let sent!: (ok: boolean) => void;
    tellConcierge.mockImplementationOnce(() => new Promise<boolean>((r) => (sent = r)));
    const b = (await box(p))!;
    toggle(b);
    await vi.waitFor(() => expect(tellConcierge).toHaveBeenCalled());
    expect(b.disabled).toBe(true);
    sent(true);
    await vi.waitFor(() => expect(b.disabled).toBe(false));
    expect(call).toHaveBeenCalledWith("set_improving", { id: "site", on: true });
    expect(tellConcierge.mock.calls[0][1]).toContain("Keep improving is now on for Site");
    // Sent unwatched: a paused Concierge takes it later without a note in Needs your answer.
    expect(tellConcierge.mock.calls[0][2]).toBe(true);
  });

  it("tells no Concierge in a project without agents, and gives no warning", async () => {
    app.state.status.set("yard", { kitchen_id: "", agents: [] });
    const b = (await box({ id: "yard", name: "Yard", folder: "/y", kitchen: { host: "local", name: "no-swarm:yard" } }))!;
    toggle(b);
    await vi.waitFor(() => expect(b.disabled).toBe(false));
    expect(call).toHaveBeenCalledWith("set_improving", { id: "yard", on: true });
    expect(tellConcierge).not.toHaveBeenCalled();
    expect(app.showNotice).not.toHaveBeenCalled();
  });

  it("after a save, its context names the next click, not the last", async () => {
    const { readContext } = await import("../context");
    const b = (await box(p))!;
    const label = b.parentElement!;
    expect((readContext(label) as { purpose: string }).purpose).toBe("Turn Keep improving on for Site");
    toggle(b);
    await vi.waitFor(() => expect(b.disabled).toBe(false));
    expect((readContext(label) as { purpose: string }).purpose).toBe("Turn Keep improving off for Site");
  });

  it("asks the Concierge to take it down when turned off", async () => {
    toggle((await box({ ...p, improving: true }))!);
    await vi.waitFor(() => expect(tellConcierge).toHaveBeenCalled());
    expect(call).toHaveBeenCalledWith("set_improving", { id: "site", on: false });
    expect(tellConcierge.mock.calls[0][1]).toContain("Keep improving is now off for Site");
    expect(tellConcierge.mock.calls[0][2]).toBe(true);
  });

  it("a failed save leaves the switch as it was and tells nobody", async () => {
    call.mockRejectedValueOnce({ message: "Everything is stopped" });
    const b = (await box(p))!;
    toggle(b);
    await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalled());
    expect(b.checked).toBe(false);
    expect(tellConcierge).not.toHaveBeenCalled();
  });

  it("says so when the Concierge didn't get the message", async () => {
    tellConcierge.mockResolvedValueOnce(false);
    const b = (await box(p))!;
    toggle(b);
    await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalled());
    expect(app.showNotice.mock.calls[0][0]).toContain("the Concierge didn't get the message");
    expect(b.disabled).toBe(false);
  });

  it("isn't offered in a guest's window", async () => {
    app.state.role = "guest";
    expect(await box(p)).toBeNull();
  });
});

describe("Keep improving in Settings", () => {
  beforeEach(() => {
    app.state.role = "host";
    app.state.projects = [p, { ...p, id: "mail", name: "Mail", improving: true }];
    app.state.selected = "mail";
  });

  async function section() {
    const { keepImprovingSection } = await import("./keepImproving");
    return keepImprovingSection();
  }

  it("is a section named Keep improving, for the project open behind Settings", async () => {
    const s = (await section())!;
    expect(s.querySelector("h2")?.textContent).toBe("Keep improving");
    expect(s.querySelector("label")?.textContent).toBe("Keep improving this project");
    expect(s.textContent).toContain("For Mail.");
    expect(s.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
    app.state.selected = "site";
    expect((await section())!.querySelector<HTMLInputElement>("input")!.checked).toBe(false);
  });

  it("is left out with no project open, or in someone else's", async () => {
    app.state.selected = null;
    expect(await section()).toBeNull();
    app.state.selected = "mail";
    app.state.role = "guest";
    expect(await section()).toBeNull();
  });
});
