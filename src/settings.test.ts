// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p1", name: "Search" }, { id: "p2", name: "Mail" }] } }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Settings section navigation", () => {
  it("lists each section, jumps to it, and follows scrolling after a save", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, () => {});
    const main = document.createElement("main");
    main.append(el);
    document.body.append(main);
    try {
      await flush();
      const buttons = () => [...el.querySelectorAll<HTMLButtonElement>('nav[aria-label="Settings sections"] button')];
      const sections = () => [...el.querySelectorAll<HTMLElement>(".settings-content > section")].filter((s) => !s.hidden && s.querySelector("h2"));
      expect(buttons().map((b) => b.textContent)).toEqual(sections().map((s) => s.querySelector("h2")!.textContent));
      expect(buttons().length).toBeGreaterThan(10);
      expect(buttons()[0].getAttribute("aria-current")).toBe("location");
      const agents = sections().find((s) => s.querySelector("h2")!.textContent === "Agents")!;
      const jump = vi.fn();
      agents.scrollIntoView = jump;
      buttons().find((b) => b.textContent === "Agents")!.click();
      expect(jump).toHaveBeenCalledWith({ block: "start" });
      expect(el.querySelector('[aria-current="location"]')?.textContent).toBe("Agents");
      // Saving rebuilds the sections, but must preserve navigation state and handlers.
      agents.querySelector<HTMLButtonElement>("button")!.click();
      await flush();
      expect(el.querySelector('[aria-current="location"]')?.textContent).toBe("Agents");
      for (const s of sections()) vi.spyOn(s, "getBoundingClientRect").mockReturnValue({ top: s.querySelector("h2")!.textContent === "Memory" ? 10 : 100 } as DOMRect);
      main.dispatchEvent(new Event("scroll"));
      expect(el.querySelector('[aria-current="location"]')?.textContent).toBe("Memory");
      expect(el.querySelectorAll('[aria-current="location"]')).toHaveLength(1);
      for (const s of sections()) expect(s.id).toBeTruthy();
      expect(buttons().every((b) => document.getElementById(b.getAttribute("aria-controls")!))).toBe(true);
    } finally {
      closeSettings();
      main.remove();
    }
  });
});

describe("Settings guidelines", () => {
  it("shows the saved guidelines and saves an edit", async () => {
    let saved = "Lead with what needs me.";
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: saved, instructions: "", sparkle: { projects: [], has_key: false } };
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

describe("Settings text replacements", () => {
  it("shows the table, saves an edit, an added row and a removal", async () => {
    let saved = [
      { heard: "Drodeo", write: "DROdio" },
      { heard: "Judeo", write: "DROdio" },
    ];
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", replacements: saved };
      if (cmd === "set_replacements") saved = (a?.rows as typeof saved).map((r) => ({ ...r }));
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, () => {});
    document.body.append(el);
    await flush();
    const inputs = () => [...el.querySelectorAll<HTMLInputElement>("table.replacements input")];
    expect(inputs().map((i) => i.value)).toEqual(["Drodeo", "DROdio", "Judeo", "DROdio"]);

    const edit = (input: HTMLInputElement, value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new Event("change"));
    };
    edit(inputs()[1], "DROdio Ross");
    await flush();
    expect(saved[0]).toEqual({ heard: "Drodeo", write: "DROdio Ross" });
    expect(el.textContent).toContain("Saved text replacements.");

    [...el.querySelectorAll("button")].find((b) => b.textContent === "Add replacement")!.click();
    expect(inputs()).toHaveLength(6);
    // A row with nothing heard yet isn't saved.
    edit(inputs()[5], "Yoke");
    await flush();
    expect(saved).toHaveLength(2);
    edit(inputs()[4], "yolk");
    await flush();
    expect(saved[2]).toEqual({ heard: "yolk", write: "Yoke" });

    el.querySelector<HTMLButtonElement>('button[aria-label="Remove row 2"]')!.click();
    await flush();
    expect(saved.map((r) => r.heard)).toEqual(["Drodeo", "yolk"]);
    expect(inputs().map((i) => i.value)).toEqual(["Drodeo", "DROdio Ross", "yolk", "Yoke"]);
    el.remove();
  });
});

describe("Settings text replacements, edge cases", () => {
  async function open(call: never) {
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, () => {});
    document.body.append(el);
    await flush();
    return el;
  }

  it("says where an unreadable replacements file was set aside", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings")
        return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", replacements: [], replacements_moved: "/x/replacements.json.1.bad" };
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const el = await open(call);
    expect(el.textContent).toContain("set the file aside: /x/replacements.json.1.bad");
    // Nothing to show yet: no empty column headings, just the Add button.
    expect(el.querySelector<HTMLTableElement>("table.replacements")!.hidden).toBe(true);
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Add replacement")!.click();
    expect(el.querySelector<HTMLTableElement>("table.replacements")!.hidden).toBe(false);
    el.remove();
  });

  it("saves one at a time, in the order the edits were made", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", replacements: [{ heard: "a", write: "b" }] };
      if (cmd === "set_replacements") {
        const rows = a?.rows as { heard: string }[];
        order.push(`start ${rows.length}`);
        if (rows.length === 1) await new Promise<void>((r) => (release = r));
        order.push(`end ${rows.length}`);
      }
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const el = await open(call);
    const input = el.querySelector<HTMLInputElement>("table.replacements input")!;
    input.value = "aa";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new Event("change"));
    await flush();
    el.querySelector<HTMLButtonElement>('button[aria-label="Remove row 1"]')!.click();
    await flush();
    expect(order).toEqual(["start 1"]);
    release();
    for (let i = 0; i < 5; i++) await flush();
    expect(order).toEqual(["start 1", "end 1", "start 0", "end 0"]);
    el.remove();
  });
});

describe("Settings: Memory", () => {
  it("sends no project's chat until its box is ticked, and keeps the key out of the page", async () => {
    const sparkle = { projects: [] as string[], has_key: false };
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { ...sparkle } };
      if (cmd === "set_sparkle") sparkle.projects = a?.on ? [String(a.id)] : [];
      if (cmd === "set_sparkle_key") sparkle.has_key = !!a?.key;
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never, () => {});
    document.body.append(el);
    try {
      await flush();
      const box = el.querySelector<HTMLInputElement>('input[name="sparkle_p1"]')!;
      expect(box.checked).toBe(false);
      expect(el.querySelector<HTMLInputElement>('input[name="sparkle_p2"]')!.checked).toBe(false);
      box.checked = true;
      box.dispatchEvent(new Event("change"));
      await flush();
      expect(call).toHaveBeenCalledWith("set_sparkle", { id: "p1", on: true });
      expect(el.querySelector<HTMLInputElement>('input[name="sparkle_p1"]')!.checked).toBe(true);

      const key = el.querySelector<HTMLInputElement>('input[name="sparkle_key"]')!;
      expect(key.type).toBe("password");
      key.value = "spk_test_abc";
      key.dispatchEvent(new Event("input"));
      [...key.parentElement!.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_sparkle_key", { key: "spk_test_abc" });
      expect(key.value).toBe("");
      expect(el.textContent).not.toContain("spk_test_abc");
      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
      expect(el.querySelector('[role="status"][aria-label="Sparkle API key status"]')?.textContent).toBe("Saved in Keychain");
    } finally {
      el.remove();
    }
  });

  it("shows a saved key, replaces only on Save, and removes it explicitly", async () => {
    let hasKey = true;
    const writes: string[] = [];
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: [], has_key: hasKey } };
      if (cmd === "accounts_list") return [];
      if (cmd === "set_sparkle_key") { writes.push(String(a?.key)); hasKey = !!a?.key; }
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never, () => {});
    document.body.append(el);
    const status = () => el.querySelector('[aria-label="Sparkle API key status"]');
    const press = (text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click();
    try {
      await flush();
      expect(status()?.textContent).toBe("Saved in Keychain");
      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
      press("Replace");
      const key = el.querySelector<HTMLInputElement>('input[name="sparkle_key"]')!;
      expect(key.type).toBe("password");
      expect(key.value).toBe("");
      expect([...key.parentElement!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")!.disabled).toBe(true);
      key.value = "   ";
      key.dispatchEvent(new Event("input"));
      expect([...key.parentElement!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")!.disabled).toBe(true);
      key.value = "discarded-placeholder-key";
      key.focus();
      press("Cancel");
      expect(document.activeElement?.textContent).toBe("Replace");
      expect(writes).toEqual([]);
      expect(status()?.textContent).toBe("Saved in Keychain");
      press("Replace");
      expect(key.value).toBe("");
      key.value = "  replacement-placeholder-key  ";
      key.focus();
      key.dispatchEvent(new Event("input"));
      key.blur(); // WebKit can blur to the body before a button click lands.
      [...key.parentElement!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      expect(writes).toEqual(["replacement-placeholder-key"]);
      expect(document.activeElement?.textContent).toBe("Replace");
      expect(status()?.textContent).toBe("Saved in Keychain");
      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
      expect(key.value).toBe("");
      [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Remove")!.focus();
      press("Remove");
      await flush();
      expect(document.activeElement).toBe(el.querySelector('input[name="sparkle_key"]'));
      expect(writes).toEqual(["replacement-placeholder-key", ""]);
      expect(status()).toBeNull();
      expect(el.querySelector<HTMLInputElement>('input[name="sparkle_key"]')!.value).toBe("");
    } finally { el.remove(); closeSettings(); }
  });

  it("keeps the saved key state after a failed removal", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: [], has_key: true } };
      if (cmd === "accounts_list") return [];
      if (cmd === "set_sparkle_key") throw { message: "Keychain is unavailable." };
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never, () => {});
    document.body.append(el);
    try {
      await flush();
      [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Remove")!.click();
      await flush();
      expect(el.textContent).toContain("Keychain is unavailable.");
      expect(el.querySelector('[aria-label="Sparkle API key status"]')?.textContent).toBe("Saved in Keychain");
      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
    } finally { el.remove(); closeSettings(); }
  });

});

describe("Settings > Agents: an accepted update", () => {
  const setup = async () => {
    let saved = "Start.\n";
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: saved, sparkle: { projects: [], has_key: false } };
      if (cmd === "accounts_list") return [];
      const u = { id: "s1#1", scan: "s1", target: "Instructions for new agents", replace: null, text: "Added.", why: "", source: "", state: "pending" };
      if (cmd === "instruction_updates") return [u];
      if (cmd === "instruction_update_accept") {
        saved = "Start.\n\nAdded.\n";
        return [{ ...u, state: "accepted" }];
      }
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, () => {});
    document.body.append(el);
    await flush();
    return el;
  };
  const box = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')!;

  it("shows in the editor for the default", async () => {
    const el = await setup();
    expect(box(el).value).toBe("Start.\n");
    el.querySelector<HTMLButtonElement>('button[aria-label="Accept update 1"]')!.click();
    await flush();
    await flush();
    expect(box(el).value).toBe("Start.\n\nAdded.\n");
  });

  it("doesn't overwrite unsaved edits, and says Save would write over the update", async () => {
    const el = await setup();
    box(el).value = "My edit.";
    el.querySelector<HTMLButtonElement>('button[aria-label="Accept update 1"]')!.click();
    await flush();
    await flush();
    expect(box(el).value).toBe("My edit.");
    expect(el.textContent).toContain("unsaved edits");
  });
});

it("shows a person-scoped managed key without manual replacement controls", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: ["p1"], has_key: true, managed: true } };
    if (cmd === "accounts_list") return [];
    return null;
  });
  const { closeSettings, settingsView } = await import("./settings");
  closeSettings(); const el = settingsView(call as never, () => {}); document.body.append(el);
  try { await flush(); expect(el.textContent).toContain("Saved in Keychain for your account on this device"); expect(el.querySelector('input[name="sparkle_key"]')).toBeNull(); expect(el.querySelector('button.replace-sparkle-key')).toBeNull(); }
  finally { el.remove(); }
});

it("keeps manual Memory key entry working without provisioning UI when the relay is unconfigured", async () => {
  let hasKey = false;
  const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: ["p1"], has_key: hasKey, managed: false } };
    if (cmd === "accounts_list") return [];
    if (cmd === "set_sparkle_key") hasKey = !!a?.key;
    return null;
  });
  const { closeSettings, settingsView } = await import("./settings");
  closeSettings(); const el = settingsView(call as never, () => {}); document.body.append(el);
  try {
    await flush();
    const key = el.querySelector<HTMLInputElement>('input[name="sparkle_key"]')!;
    expect(key).not.toBeNull();
    expect(el.textContent).not.toContain("Memory setup is pending");
    expect(el.textContent).not.toContain("Set up Memory");
    key.value = "spk_test_manual_fixture"; key.dispatchEvent(new Event("input"));
    [...key.parentElement!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")!.click();
    await flush();
    expect(call).toHaveBeenCalledWith("set_sparkle_key", { key: "spk_test_manual_fixture" });
    expect(el.textContent).toContain("Saved in Keychain");
    expect(el.querySelector(".error")).toBeNull();
    for (let i=0; i<5; i++) { settingsView(call as never, () => {}); await flush(); }
    expect(call.mock.calls.some(([cmd]) => cmd === "memory_setup")).toBe(false);
  } finally { el.remove(); }
});
