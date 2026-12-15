// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
it("reveals and focuses a requested section after the initial settings load rebuilds its controls", async () => {
  const { settingsView, closeSettings, focusSettingsSection } = await import("./settings");
  closeSettings();
  let finish!: (data: unknown) => void;
  const call = vi.fn(async (cmd: string) => cmd === "get_settings" ? new Promise(r => { finish = r; }) : cmd === "accounts_list" ? [] : null) as never;
  const el = settingsView(call); document.body.append(el);
  focusSettingsSection("Updates"); await new Promise(r => setTimeout(r, 0));
  finish({ bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" });
  await new Promise(r => setTimeout(r, 0));
  await vi.waitFor(() => expect(el.querySelector('#settings-updates')?.contains(document.activeElement)).toBe(true));
  expect(el.querySelector('.settings-nav [aria-current="location"]')?.textContent).toBe("Updates");
  closeSettings(); el.remove();
});

it("opens the editor disclosure when focusing a section from the palette", async () => {
  const { settingsView, closeSettings, focusSettingsSection } = await import("./settings");
  closeSettings();
  const call = vi.fn(async (cmd: string) => cmd === "get_settings"
    ? { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "Keep it brief." }
    : cmd === "accounts_list" ? [] : null) as never;
  const el = settingsView(call); document.body.append(el);
  try {
    await new Promise(r => setTimeout(r, 0));
    const editor = el.querySelector<HTMLTextAreaElement>('[name="instructions"]')!;
    expect(editor.closest("details")?.open).toBe(false);
    focusSettingsSection("Agents");
    await vi.waitFor(() => expect(editor.closest("details")?.open).toBe(true));
    expect(document.activeElement).toBe(editor);
  } finally { closeSettings(); el.remove(); }
});

it("keeps the real Settings editors open after a save redraw", async () => {
  const { settingsView, closeSettings } = await import("./settings");
  closeSettings();
  const call = vi.fn(async (cmd: string) => cmd === "get_settings"
    ? { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "Keep it brief.", risk_levels: {low:"Low",medium:"Medium",high:"High",very_high:"Very high"} }
    : cmd === "accounts_list" ? [] : null) as never;
  const el = settingsView(call); document.body.append(el);
  try {
    await new Promise(r => setTimeout(r, 0));
    for (const name of ["Definitions", "Instructions", "Paths"]) {
      const detail = [...el.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent === name)!;
      detail.open = true;
    }
    el.querySelector<HTMLButtonElement>(".save-risk-levels")!.click();
    await vi.waitFor(() => expect(el.textContent).toContain("Saved risk levels."));
    for (const name of ["Definitions", "Instructions", "Paths"])
      expect([...el.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent === name)?.open).toBe(true);
  } finally { closeSettings(); el.remove(); }
});
