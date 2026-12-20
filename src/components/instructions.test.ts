// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "the app" };
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  refreshProject: vi.fn(async () => {}),
  select: vi.fn(),
  setMode: vi.fn(),
  loadProjects: vi.fn(),
  renameProject: vi.fn(),
  removeProject: vi.fn(),
  selectedProject: () => app.state.projects[0],
  setView: vi.fn(),
  state: { role: "host", projects: [p] as unknown[], selected: "p", view: "chat", mode: { kind: "view" } as { kind: string }, status: new Map(), loadError: null },
};
vi.mock("../app", () => app);
// Agent rows start a page-wide preview poll; stop it before this file's DOM is torn down.
afterEach(async () => (await import("./agentPreview")).stopPreviews());

const tick = () => new Promise((r) => setTimeout(r, 0));
const answers = (over: Record<string, unknown> = {}) =>
  call.mockImplementation(async (...a: unknown[]) => {
    const cmd = a[0] as string;
    if (cmd in over) return over[cmd];
    if (cmd === "agent_instructions") return { text: "Own text.\n", own: true, applies: "Applies when the agent next starts.", locked: null };
    if (cmd === "get_settings") return { instructions: "The default.\n" };
    return null;
  });

async function modules() {
  const panel = await import("./agentsPanel");
  const dialogs = await import("./dialogs");
  return { panel: () => panel.agentsPanel(p as never), overlay: () => dialogs.dialogOverlay() };
}
const rowOf = (el: HTMLElement, name: string) => [...el.querySelectorAll("li.agent")].find((li) => li.querySelector(".name")?.textContent?.includes(name)) as HTMLElement;
const more = (row: HTMLElement) => row.querySelector<HTMLButtonElement>(".more-btn");
const itemOf = (el: HTMLElement, label: string) => [...el.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find((b) => b.textContent === label)!;

describe("agent instructions from the ⋯ menu", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
    app.showNotice.mockClear();
    app.state.role = "host";
    app.state.status = new Map([
      ["p", { kitchen_id: "k", agents: [
        { name: "sous", role: "sous", state: "idle", active: null },
        { name: "app", role: "eng", state: "idle", active: null, backend: "claude" },
      ] }],
    ]);
    document.body.replaceChildren();
  });

  it("offers ⋯ on agents but not on the Concierge, and not to a guest", async () => {
    const m = await modules();
    const el = m.panel();
    expect(more(rowOf(el, "app"))?.getAttribute("aria-label")).toBe("More for app");
    const rows = [...el.querySelectorAll<HTMLElement>("li.agent")];
    expect(rows.length).toBe(2);
    expect(rows.filter((r) => more(r)).length).toBe(1);
    app.state.role = "guest";
    expect(m.panel().querySelector(".more-btn")).toBeNull();
  });

  it("edits the agent's own text and saves what was typed", async () => {
    answers();
    const m = await modules();
    more(rowOf(m.panel(), "app"))!.click();
    const open = m.panel();
    expect(more(rowOf(open, "app"))!.getAttribute("aria-expanded")).toBe("true");
    expect([...open.querySelectorAll("[role=menuitem]")].map((b) => b.textContent)).toEqual(["Open live view", "Keep paused on its limit", "Instructions", "Reset instructions", "Autonomy", "Retire"]);
    itemOf(open, "Instructions").click();
    // The menu closes when an item is chosen.
    expect(m.panel().querySelector(".agent-menu")).toBeNull();
    const d = m.overlay()!;
    await tick();
    expect(d.querySelector("h2")?.textContent).toBe("Instructions for app");
    expect(call).toHaveBeenCalledWith("agent_instructions", { id: "p", cook: "app" });
    const box = d.querySelector("textarea")!;
    expect([box.value, box.readOnly]).toEqual(["Own text.\n", false]);
    expect(d.textContent).toContain("Applies when the agent next starts.");
    box.value = "New text.";
    d.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    expect(call).toHaveBeenCalledWith("agent_instructions_set", { id: "p", cook: "app", text: "New text." });
    expect(app.showNotice).toHaveBeenCalledWith("Saved app's instructions. Applies when the agent next starts.");
    expect(m.overlay()).toBeNull();
  });

  it("resets to the default from Settings, shown but not editable", async () => {
    answers();
    const m = await modules();
    more(rowOf(m.panel(), "app"))!.click();
    itemOf(m.panel(), "Reset instructions").click();
    const d = m.overlay()!;
    await tick();
    const box = d.querySelector("textarea")!;
    expect([box.value, box.readOnly]).toEqual(["The default.\n", true]);
    expect(d.querySelector<HTMLButtonElement>("button[type=submit]")!.textContent).toBe("Reset");
    d.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    expect(call).toHaveBeenCalledWith("agent_instructions_reset", { id: "p", cook: "app" });
    expect(call).not.toHaveBeenCalledWith("agent_instructions_set", expect.anything());
  });

  it("says why an agent's instructions can't change and offers no Save", async () => {
    const why = "This agent's kitchen can't change an agent's instructions after it starts.";
    answers({ agent_instructions: { text: "The default.\n", own: false, applies: "Applies when the agent next starts.", locked: why } });
    const m = await modules();
    more(rowOf(m.panel(), "app"))!.click();
    itemOf(m.panel(), "Instructions").click();
    const d = m.overlay()!;
    await tick();
    expect(d.textContent).toContain(why);
    expect(d.textContent).toContain("No custom instructions; copy of Settings defaults.");
    expect(d.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    expect(d.querySelector("textarea")!.readOnly).toBe(true);
  });

  it("says when the instructions can't be loaded, and offers nothing to save", async () => {
    answers({});
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "agent_instructions") throw { kind: "unreachable", message: "can't reach box" };
      return null;
    });
    const m = await modules();
    more(rowOf(m.panel(), "app"))!.click();
    itemOf(m.panel(), "Instructions").click();
    const d = m.overlay()!;
    await tick();
    expect(d.textContent).toContain("Couldn't load app's instructions: can't reach box");
    expect(d.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    expect(d.querySelector("textarea")!.readOnly).toBe(true);
  });

  it("closes the menu on Escape and on a click elsewhere", async () => {
    const m = await modules();
    const el = m.panel();
    document.body.append(el);
    more(rowOf(el, "app"))!.click();
    expect(m.panel().querySelector(".agent-menu")).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(m.panel().querySelector(".agent-menu")).toBeNull();
    more(rowOf(el, "app"))!.click();
    document.body.click();
    expect(m.panel().querySelector(".agent-menu")).toBeNull();
  });
});

describe("Settings: instructions for new agents", () => {
  it("shows the default and saves an edit", async () => {
    vi.resetModules();
    const settingsCall = vi.fn(async (cmd: string) =>
      cmd === "get_settings"
        ? { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "The default.\n" }
        : cmd === "accounts_list"
          ? []
          : null,
    );
    const { settingsView } = await import("../settings");
    const el = settingsView(settingsCall as never);
    await tick();
    const box = el.querySelector<HTMLTextAreaElement>("textarea[name=instructions]")!;
    expect(box.value).toBe("The default.\n");
    const section = box.closest("section")!;
    expect(section.querySelector("h2")?.textContent).toBe("Agents");
    box.value = "Be brief.";
    [...section.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
    await tick();
    expect(settingsCall).toHaveBeenCalledWith("set_default_instructions", { text: "Be brief." });
  });
});
