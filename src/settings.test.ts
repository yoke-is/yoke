// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn() }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Settings guidelines", () => {
  it("shows the saved guidelines and saves an edit", async () => {
    let saved = "Lead with what needs me.";
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: saved, instructions: "" };
      if (cmd === "set_guidelines") saved = String(a?.text);
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, () => {});
    document.body.append(el);
    await flush();
    const box = el.querySelector<HTMLTextAreaElement>('textarea[name="guidelines"]')!;
    expect(box.value).toBe("Lead with what needs me.");
    box.value = "Keep replies short.";
    const save = [...box.parentElement!.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
    save.click();
    await flush();
    expect(saved).toBe("Keep replies short.");
    expect(el.textContent).toContain("Saved guidelines.");
    expect(el.querySelector<HTMLTextAreaElement>('textarea[name="guidelines"]')!.value).toBe("Keep replies short.");
  });
});
