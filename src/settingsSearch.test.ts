// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));

const results = (el: HTMLElement) => [...el.querySelectorAll(".settings-result .settings-result-label")].map((r) => r.textContent);

it("a query's results follow settings that arrive after it was typed", async () => {
  const { settingsView, closeSettings, focusSettingsSearch } = await import("./settings");
  closeSettings();
  let finish!: (data: unknown) => void;
  const call = vi.fn(async (cmd: string) => cmd === "get_settings" ? new Promise((r) => { finish = r; }) : cmd === "accounts_list" ? [] : null) as never;
  const el = settingsView(call);
  document.body.append(el);
  try {
    const search = el.querySelector<HTMLInputElement>("input.settings-search")!;
    expect(focusSettingsSearch()).toBe(true);
    expect(document.activeElement).toBe(search);
    search.value = "agent instructions";
    search.dispatchEvent(new Event("input"));
    expect(results(el)).not.toContain("Agent instructions at Teammate");
    finish({ bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", risk_levels: { low: "Low", medium: "Medium", high: "High", very_high: "Very high" } });
    await vi.waitFor(() => expect(results(el)).toContain("Agent instructions at Teammate"));

    // A row an integration adds inside a section that was already there shows up too.
    search.value = "zebra";
    search.dispatchEvent(new Event("input"));
    expect(results(el)).toEqual([]);
    const row = document.createElement("label");
    row.className = "check";
    row.textContent = "Zebra crossings";
    el.querySelector(".settings-content > section")!.append(row);
    await vi.waitFor(() => expect(results(el)).toEqual(["Zebra crossings"]));

    // A redraw that finds the same leaves the result buttons, and the keyboard on them, as they were.
    const button = el.querySelector<HTMLButtonElement>(".settings-result")!;
    button.focus();
    el.querySelector(".settings-content > section")!.append(document.createElement("p"));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await new Promise((r) => setTimeout(r, 20));
    expect(el.querySelector(".settings-result")).toBe(button);
    expect(document.activeElement).toBe(button);

    // Escape empties the box and brings the section list back.
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(search.value).toBe("");
    expect(el.querySelector(".settings-result")).toBeNull();
    expect(el.querySelectorAll(".settings-nav-list > button").length).toBeGreaterThan(1);
  } finally {
    closeSettings();
    el.remove();
  }
  expect(focusSettingsSearch()).toBe(false);
});
