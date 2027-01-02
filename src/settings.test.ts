// @vitest-environment happy-dom
import { dragCaptureOn } from "./drag/capturePreference";
import { describe, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p1", name: "Search", kitchen: { host: "local" } }, { id: "p2", name: "Mail", kitchen: { host: "imac" } }], status: new Map() } }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Settings section navigation", () => {
  /** Settings with `get_settings` held until `answer`; `grow` is a section changing size. */
  const held = async () => {
    let grow = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { grow = run; } observe() {} disconnect() {} });
    let answer = () => {};
    const settings = new Promise((done) => { answer = () => done({ bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" }); });
    const call = vi.fn(async (cmd: string) => (cmd === "get_settings" ? settings : cmd === "accounts_list" ? [] : null)) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call);
    document.body.append(el);
    await flush();
    const section = (name: string) => [...el.querySelectorAll<HTMLElement>(".settings-content > section")].find((s) => s.querySelector("h2")?.textContent === name)!;
    const shown: Element[] = [];
    const scrolls = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { shown.push(this); });
    return {
      el, section, answer: async () => { answer(); await flush(); },
      /** What a change in size scrolls to. */
      grow: () => { shown.length = 0; grow(); return [...shown]; },
      done: () => { scrolls.mockRestore(); el.remove(); closeSettings(); vi.stubGlobal("ResizeObserver", undefined); },
    };
  };

  it("keeps a section picked before the settings load in place once they redraw it", async () => {
    const s = await held();
    try {
      const before = s.section("Risk levels");
      [...s.el.querySelectorAll<HTMLButtonElement>(".settings-nav button")].find((b) => b.textContent === "Risk levels")!.click();
      expect(s.grow()).toEqual([before]);
      await s.answer();
      const after = s.section("Risk levels");
      expect(after).not.toBe(before);
      expect(s.grow()).toEqual([after]);
    } finally { s.done(); }
  });

  it("keeps a section chosen in search in place, but not a single setting", async () => {
    const s = await held();
    try {
      await s.answer();
      const input = s.el.querySelector<HTMLInputElement>('input[type="search"]')!;
      const choose = (query: string, heading: boolean) => {
        input.value = query;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        [...s.el.querySelectorAll<HTMLButtonElement>(".settings-search-results button")].find((b) => !b.querySelector("small") === heading)!.click();
      };
      choose("Risk levels", true);
      expect(s.grow()).toEqual([s.section("Risk levels")]);
      choose("Yoke", false);
      expect(s.grow()).toEqual([]);
    } finally { s.done(); }
  });

  it("opens on Keep improving for the project behind it, above Autonomy", async () => {
    const { state } = (await import("./app")) as unknown as { state: { selected?: string | null } };
    state.selected = "p2";
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call);
    document.body.append(el);
    try {
      await flush();
      const headings = [...el.querySelectorAll(".settings-content > section h2")].map((h) => h.textContent);
      expect(headings.slice(0, 2)).toEqual(["Keep improving", "Autonomy"]);
      expect(el.querySelector(".keep-improving-settings")?.textContent).toContain("For Mail.");
      const nav = [...el.querySelectorAll<HTMLButtonElement>('nav[aria-label="Settings sections"] button')];
      expect(nav[0].textContent).toBe("Keep improving");
      expect(nav[0].getAttribute("aria-current")).toBe("location");
    } finally {
      el.remove();
      closeSettings();
      state.selected = null;
    }
  });

  it("keeps a sign-in on another Mac open through a save", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list") return [];
      if (cmd === "remote_logins") return [{ host: "mini", logins: 1, added: [] }];
      if (cmd === "remote_signin_start" || cmd === "remote_signin_poll") return { state: "open", provider: "claude", url: "https://claude.com/cai/oauth/authorize?code=true", code: null };
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    const reads = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).length;
    try {
      await flush();
      el.querySelector<HTMLButtonElement>(".mac-sign-in")!.click();
      await flush();
      const code = el.querySelector<HTMLInputElement>('.mac-logins input[name="signin-code"]')!;
      code.value = "half-typed";
      const before = reads("get_settings");
      const guidelines = el.querySelector<HTMLTextAreaElement>('textarea[name="guidelines"]')!;
      [...guidelines.closest("section")!.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
      await vi.waitFor(() => expect(reads("get_settings")).toBeGreaterThan(before));
      await flush();
      expect(code.isConnected).toBe(true);
      expect(code.value).toBe("half-typed");
      expect(reads("remote_logins"), "a redraw asks no Mac again").toBe(1);
    } finally {
      el.remove();
      closeSettings();
    }
  });

  it("lists each section, jumps to it, and follows scrolling after a save", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call);
    const main = document.createElement("main");
    main.append(el);
    document.body.append(main);
    try {
      await flush();
      expect(el.querySelector(".settings-head, h1")).toBeNull();
      expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Done")).toBe(false);
      const buttons = () => [...el.querySelectorAll<HTMLButtonElement>('nav[aria-label="Settings sections"] button')];
      const sections = () => [...el.querySelectorAll<HTMLElement>(".settings-content > section")].filter((s) => !s.hidden && s.querySelector("h2"));
      const loadingSection = document.createElement("section");
      const inner = document.createElement("div");
      loadingSection.append(inner);
      el.querySelector(".settings-content")!.append(loadingSection);
      await flush();
      const loadedHeading = document.createElement("h2");
      loadedHeading.textContent = "Integration ready";
      inner.append(loadedHeading);
      await flush();
      expect(buttons().some((b) => b.textContent === "Integration ready")).toBe(true);
      expect(loadedHeading.querySelector("button.help-ask")?.getAttribute("aria-label"), "a section drawn later gets its ? too").toBe("Ask about the Integration ready settings");
      loadingSection.remove();
      await flush();
      expect(buttons().map((b) => b.textContent)).toEqual(sections().map((s) => s.querySelector("h2")!.textContent));
      expect(buttons().length).toBeGreaterThan(10);
      expect(sections().map((s) => s.querySelectorAll(":scope h2 > button.help-ask").length), "one ? on each section heading").toEqual(sections().map(() => 1));
      expect(sections().every((s) => s.classList.contains("help-ask-host"))).toBe(true);
      expect(new Set(buttons().map((b) => b.textContent)).size, "no two sections share a name").toBe(buttons().length);
      expect(buttons()[0].getAttribute("aria-current")).toBe("location");
      const agents = sections().find((s) => s.querySelector("h2")!.textContent === "Agents")!;
      const jump = vi.fn();
      agents.scrollIntoView = jump;
      buttons().find((b) => b.textContent === "Agents")!.click();
      expect(jump).toHaveBeenCalledWith({ block: "start" });
      expect(el.querySelector('[aria-current="location"]')?.textContent).toBe("Agents");
      // Saving rebuilds the sections, but must preserve navigation state and handlers.
      agents.querySelector<HTMLButtonElement>("button:not(.help-ask)")!.click();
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

describe("Settings paired Macs", () => {
  it("stops reading them once Settings closes", async () => {
    vi.useFakeTimers();
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list" || cmd === "node_macs") return [];
      return null;
    });
    const reads = () => call.mock.calls.filter(([cmd]) => cmd === "node_macs").length;
    const { closeSettings, settingsView } = await import("./settings");
    try {
      closeSettings();
      settingsView(call as never);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads()).toBe(2);
      closeSettings();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads()).toBe(2);
    } finally {
      closeSettings();
      vi.useRealTimers();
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
    const el = settingsView(call);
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
    const el = settingsView(call);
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

    expect(el.querySelector('button[aria-label="Remove row 2"]')!.classList.contains("danger")).toBe(true);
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
    const el = settingsView(call);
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

describe("Settings: Integrations", () => {
  const settings = (saved: boolean | undefined | Error) => {
    let on = saved;
    return vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings" && on instanceof Error) throw on;
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", builder_index: on };
      if (cmd === "accounts_list") return [];
      if (cmd === "set_builder_index") { on = a?.on === true; return on; }
      return null;
    });
  };
  const open = async (call: ReturnType<typeof settings>) => {
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    await flush();
    return el;
  };

  it("shows the Builder Index switch off by default, says what it sends, and sends nothing until it is ticked", async () => {
    const call = settings(false);
    const el = await open(call);
    try {
      const section = [...el.querySelectorAll<HTMLElement>(".settings-content > section")].find((s) => s.querySelector("h2")?.textContent === "Integrations")!;
      expect(section.querySelector("h3")!.textContent).toBe("Builder Index");
      const box = section.querySelector<HTMLInputElement>('input[name="builder_index"]')!;
      expect(box.checked).toBe(false);
      expect(box.disabled).toBe(false);
      expect(box.closest("label")!.textContent).toBe("Report this Mac's token use to the Builder Index");
      // Shown beside the switch, not only in the closed More.
      const shown = [...section.querySelectorAll<HTMLElement>("p.help")].filter((p) => !p.closest("details")).map((p) => p.textContent);
      expect(shown).toContain("Share how much you use Claude Code and Codex with the Builder Index on aiworthusing.com. Its first report covers your last 180 days of token use, and each after it the last 7.");
      expect(section.textContent).toContain("About every two hours while this is on, Yoke sends the Builder Index your username, an id for this Mac made from its hardware id and your username, and for each of the last 7 days (180 days in its first report) the input, output and cached tokens of every Claude Code and Codex account it finds on this Mac, totalled per model and marked Claude Code or Codex.");
      expect(section.textContent).toContain("It never sends a prompt, a reply, a folder, a file name, a sign-in, a cost or anything else about this Mac, and nothing while this is off, while everything is stopped, or while AI Enabled is off. What it sent stays on the Builder Index: turning this off stops new reports but doesn't delete those. Each report is a line in builder-index.jsonl in Yoke's folder.");
      expect(call).not.toHaveBeenCalledWith("set_builder_index", expect.anything());

      box.checked = true;
      box.dispatchEvent(new Event("change"));
      await flush(); await flush();
      expect(call).toHaveBeenCalledWith("set_builder_index", { on: true });
      expect(el.querySelector<HTMLInputElement>('input[name="builder_index"]')!.checked).toBe(true);
      expect(el.textContent).toContain("Saved. Yoke reports this Mac's token use about every two hours while this is on.");

      const again = el.querySelector<HTMLInputElement>('input[name="builder_index"]')!;
      again.checked = false;
      again.dispatchEvent(new Event("change"));
      await flush(); await flush();
      expect(call).toHaveBeenCalledWith("set_builder_index", { on: false });
      expect(el.querySelector<HTMLInputElement>('input[name="builder_index"]')!.checked).toBe(false);
      expect(el.textContent).toContain("Saved. Yoke won't report this Mac's token use.");
    } finally {
      el.remove();
    }
  });

  it("turns drag to capture off and on, and shows the choice when opened again", async () => {
    const box = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input[name="drag_capture"]')!;
    const el = await open(settings(false));
    let again: HTMLElement | undefined;
    try {
      expect(box(el).checked).toBe(true);
      box(el).click();
      expect(dragCaptureOn()).toBe(false);
      again = await open(settings(false));
      expect(box(again).checked).toBe(false);
      box(again).click();
      expect(dragCaptureOn()).toBe(true);
    } finally {
      el.remove();
      again?.remove();
      store.delete("yoke.drag-capture");
    }
  });

  it("can't be switched when the settings don't include the saved choice, or can't be read", async () => {
    for (const saved of [undefined, new Error("Settings couldn't be read.")]) {
      const el = await open(settings(saved));
      try {
        const box = el.querySelector<HTMLInputElement>('input[name="builder_index"]')!;
        expect(box.checked).toBe(false);
        expect(box.disabled).toBe(true);
        if (saved) expect(el.textContent).toContain("Can't load settings: Settings couldn't be read.");
      } finally {
        el.remove();
      }
    }
  });
});

describe("Settings: Builder Index account", () => {
  type Saved = { on: boolean; username: string | null; hasKey: boolean; waiting: string | null };
  const settings = (saved: Saved) => {
    const s = { ...saved };
    return vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", builder_index: s.on, builder_index_username: s.username, builder_index_has_key: s.hasKey, builder_index_waiting: s.waiting };
      if (cmd === "accounts_list") return [];
      if (cmd === "set_builder_index_account") {
        if (!String(a?.username).trim()) throw { kind: "invalid", message: "Enter your Builder Index username." };
        s.username = String(a?.username).trim();
        if (String(a?.key).trim()) s.hasKey = true;
        s.waiting = null;
        return null;
      }
      if (cmd === "forget_builder_index") { Object.assign(s, { on: false, username: null, hasKey: false, waiting: null }); return null; }
      return null;
    });
  };
  const open = async (call: ReturnType<typeof settings>) => {
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    await flush();
    return el;
  };
  const q = <T extends Element>(el: Element, sel: string) => el.querySelector<T>(sel)!;

  it("starts empty, saves the username and key, and never shows the key again", async () => {
    const call = settings({ on: false, username: null, hasKey: false, waiting: null });
    const el = await open(call);
    try {
      const user = q<HTMLInputElement>(el, 'input[name="builder_index_username"]');
      const key = q<HTMLInputElement>(el, 'input[name="builder_index_key"]');
      expect(user.value).toBe("");
      expect(key.type).toBe("password");
      expect(key.placeholder).toBe("Paste your API key");
      expect(el.querySelector(".builder-index-forget")).toBeNull();
      expect(el.textContent).toContain("The key is kept in this Mac's Keychain, never in Yoke's files, and Yoke never shows it again.");

      user.value = "ada";
      key.value = "bi_fake_key_7";
      q<HTMLButtonElement>(el, ".builder-index-save").click();
      await flush(); await flush();
      expect(call).toHaveBeenCalledWith("set_builder_index_account", { username: "ada", key: "bi_fake_key_7" });
      expect(el.textContent).toContain("Saved your Builder Index account.");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_key"]').value).toBe("");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_key"]').placeholder).toBe("Saved in the Keychain");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_username"]').value).toBe("ada");
      expect(el.innerHTML).not.toContain("bi_fake_key_7");
      expect(el.querySelector(".builder-index-forget")).not.toBeNull();
    } finally {
      el.remove();
    }
  });

  it("keeps a typed key when the save is refused, and says why", async () => {
    const call = settings({ on: true, username: null, hasKey: false, waiting: "Add your Builder Index username to start reporting." });
    const el = await open(call);
    try {
      expect(q(el, ".builder-index-waiting").textContent).toBe("Add your Builder Index username to start reporting.");
      q<HTMLInputElement>(el, 'input[name="builder_index_key"]').value = "bi_fake_key_8";
      q<HTMLButtonElement>(el, ".builder-index-save").click();
      await flush(); await flush();
      expect(el.textContent).toContain("Enter your Builder Index username.");
      expect(el.textContent).not.toContain("Saved your Builder Index account.");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_key"]').value).toBe("bi_fake_key_8");
    } finally {
      el.remove();
    }
  });

  it("Turn off and forget clears the fields and the switch", async () => {
    const call = settings({ on: true, username: "ada", hasKey: true, waiting: null });
    const el = await open(call);
    try {
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_username"]').value).toBe("ada");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index"]').checked).toBe(true);
      expect(q(el, ".builder-index-forget").classList.contains("danger")).toBe(true);
      q<HTMLButtonElement>(el, ".builder-index-forget").click();
      await flush(); await flush();
      expect(call).toHaveBeenCalledWith("forget_builder_index");
      expect(el.textContent).toContain("Turned off. Your Builder Index username and API key are gone from this Mac. Reports already sent stay on the Builder Index.");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_username"]').value).toBe("");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index_key"]').placeholder).toBe("Paste your API key");
      expect(q<HTMLInputElement>(el, 'input[name="builder_index"]').checked).toBe(false);
      expect(el.querySelector(".builder-index-forget")).toBeNull();
    } finally {
      el.remove();
    }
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
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      const box = el.querySelector<HTMLInputElement>('input[name="sparkle_p1"]')!;
      expect(box.checked).toBe(false);
      expect(el.querySelector<HTMLInputElement>('input[name="sparkle_p2"]')!.checked).toBe(false);
      // The consent names everything that goes: agents' conversations are sent too, and only on opening Memory.
      expect(box.closest("label")!.textContent).toMatch(/chat \+ agents \+ sessions$/);
      expect(box.getAttribute("aria-label")).toBe("Search: chat + agents + sessions. Send Search's chat, agent conversations and their terminal sessions to Sparkle");
      expect(el.textContent).toContain("including your agents' conversations, tickets and reports, and their terminal sessions");
      expect(el.textContent).toContain("and their terminal sessions, only when someone opens Memory.");
      expect(el.textContent).toContain("Passwords, API keys and invite links are hidden before any of it is kept or sent, though Yoke can miss one.");
      box.checked = true;
      box.dispatchEvent(new Event("change"));
      await flush();
      expect(call).toHaveBeenCalledWith("set_sparkle", { id: "p1", on: true });
      expect(el.querySelector<HTMLInputElement>('input[name="sparkle_p1"]')!.checked).toBe(true);

      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
      expect(el.textContent).toContain("3 credits per minute");
      expect(call).not.toHaveBeenCalledWith("set_sparkle_key", expect.anything());
    } finally {
      el.remove();
    }
  });

  it("says a project ticked before agent conversations were sent still sends only its chat", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: ["p1", "p2"], agent_projects: ["p2"], transcript_projects: [], has_key: false } };
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      const label = (id: string) => el.querySelector<HTMLInputElement>(`input[name="sparkle_${id}"]`)!.closest("label")!.textContent;
      expect(label("p1")).toMatch(/chat \(approve agents in Memory\)$/);
      expect(label("p2")).toMatch(/chat \+ agents \(approve sessions in Memory\)$/);
      const aria = (id: string) => el.querySelector<HTMLInputElement>(`input[name="sparkle_${id}"]`)!.getAttribute("aria-label");
      expect(aria("p1")).toMatch(/agents' conversations and their terminal sessions wait for approval in Memory$/);
      expect(aria("p2")).toMatch(/their terminal sessions wait for approval in Memory$/);
      for (const id of ["p1", "p2"]) {
        const box = el.querySelector<HTMLInputElement>(`input[name="sparkle_${id}"]`)!;
        expect(box.getAttribute("aria-label")?.startsWith(label(id)!.trim())).toBe(true);
      }
    } finally {
      el.remove();
    }
  });

  it("lets a person remove a legacy key without offering an unmetered replacement", async () => {
    let hasKey = true;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "", sparkle: { projects: [], has_key: hasKey } };
      if (cmd === "accounts_list") return [];
      if (cmd === "set_sparkle_key") hasKey = false;
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      expect(el.textContent).toContain("used when credits aren't available");
      expect(el.querySelector('input[name="sparkle_key"]')).toBeNull();
      expect([...el.querySelectorAll("button")].find((b) => b.textContent === "Remove")!.classList.contains("danger")).toBe(true);
      [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Remove")!.click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_sparkle_key", { key: "" });
      expect(el.querySelector('[aria-label="Sparkle API key status"]')).toBeNull();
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
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Remove")!.click();
      await flush();
      expect(el.textContent).toContain("Keychain is unavailable.");
      expect(el.querySelector('[aria-label="Sparkle API key status"]')?.textContent).toBe("Saved in Keychain; used when credits aren't available");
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
    const el = settingsView(call);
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

describe("Settings > Agents: agents Yoke took as the person's", () => {
  it("keeps the list and its open part when a save redraws Settings", async () => {
    const agents = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((n) => ["p1", n]);
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" };
      if (cmd === "accounts_list") return [];
      if (cmd === "agent_owner_assumed") return [{ me: "me", was: "this-mac:5-6", yours: true, agents }];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      const list = el.querySelector<HTMLElement>(".assumed-owners")!;
      expect(list.querySelector(".row")!.textContent).toBe("Yours: a1 (Search), a2 (Search), a3 (Search), a4 (Search), a5 (Search), a6 (Search) and 1 moreUndo");
      list.querySelector("details")!.open = true;
      const section = list.closest("section")!;
      [...section.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      expect(section.isConnected, "Settings was drawn again").toBe(false);
      expect(el.querySelector(".assumed-owners")).toBe(list);
      expect(list.querySelector("details")!.open).toBe(true);
      expect(call.mock.calls.filter(([cmd]) => cmd === "agent_owner_assumed").length).toBe(1);
    } finally {
      el.remove();
      closeSettings();
    }
  });
});

describe("Settings switch threshold", () => {
  it("shows the saved threshold, and saves a new one or Off", async () => {
    let saved = 90;
    let finishSave: () => void;
    const onSwitchAtSaved = vi.fn();
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, switch_at: saved, guidelines: "", instructions: "" };
      if (cmd === "set_switch_at") return new Promise<number>((resolve) => { finishSave = () => resolve(saved = Number(a?.percent)); });
      if (cmd === "accounts_list") return [];
      return null;
    }) as never;
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call, onSwitchAtSaved);
    document.body.append(el);
    try {
      await flush();
      const pick = () => el.querySelector<HTMLSelectElement>('select[name="switch_at"]')!;
      expect(pick().closest("section")?.querySelector("h2")?.textContent).toBe("Usage limits");
      expect([pick().value, [...pick().options].map((o) => o.textContent)]).toEqual(["90", ["Off", "70%", "80%", "85%", "90%", "95%"]]);
      pick().value = "80";
      pick().dispatchEvent(new Event("change"));
      expect(pick().disabled).toBe(true);
      expect(onSwitchAtSaved).not.toHaveBeenCalled();
      finishSave!();
      await flush();
      expect([saved, pick().value]).toEqual([80, "80"]);
      expect(pick().disabled).toBe(false);
      expect(onSwitchAtSaved).toHaveBeenLastCalledWith(80);
      expect(el.textContent).toContain("Yoke will move running agents at 80% of an account's limit.");
      pick().value = "0";
      pick().dispatchEvent(new Event("change"));
      finishSave!();
      await flush();
      expect([saved, pick().value]).toEqual([0, "0"]);
      expect(onSwitchAtSaved).toHaveBeenLastCalledWith(0);
      expect(el.textContent).toContain("Yoke will move only agents already paused on a limit.");
    } finally {
      closeSettings();
      el.remove();
    }
  });
});

describe("Settings lead audit", () => {
  it("is off until saved on, in Autonomy, and keeps the saved choice if a change is refused", async () => {
    let saved = false;
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, backlog_sweep: false, lead_audit: saved, guidelines: "", instructions: "" };
      if (cmd === "set_lead_audit") {
        if (args?.on === false) throw { kind: "stopped", message: "Everything is stopped" };
        saved = args?.on === true;
      }
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    const box = () => el.querySelector<HTMLInputElement>('input[name="lead_audit"]')!;
    try {
      await flush();
      expect(box().closest("section")?.querySelector("h2")?.textContent).toBe("Autonomy");
      expect(box().closest("label")?.textContent).toBe("Audit the Concierge's answers to me every hour");
      expect(box().checked).toBe(false);
      box().click();
      expect(box().disabled).toBe(true);
      await flush();
      expect(call).toHaveBeenCalledWith("set_lead_audit", { on: true });
      expect(box().checked).toBe(true);
      expect(box().disabled).toBe(false);
      box().click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_lead_audit", { on: false });
      expect(box().checked).toBe(true);
      expect(el.textContent).toContain("Everything is stopped");
    } finally {
      closeSettings();
      el.remove();
    }
  });
});

describe("Settings commit matching", () => {
  it("is off until turned on, says when Kitchen is too old, and keeps the saved choice if a change is refused", async () => {
    let saved = false;
    let old = false;
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, commit_sessions: saved, commit_sessions_old_kitchen: old, guidelines: "", instructions: "" };
      if (cmd === "set_commit_sessions") {
        if (args?.on === false) throw { kind: "io", message: "The disk is full" };
        saved = args?.on === true;
      }
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    const open = async () => {
      closeSettings();
      const el = settingsView(call as never);
      document.body.append(el);
      await flush();
      return el;
    };
    let el = await open();
    const box = () => el.querySelector<HTMLInputElement>('input[name="commit_sessions"]')!;
    const section = () => box().closest("section")!;
    try {
      expect(section().querySelector("h2")?.textContent).toBe("Pull requests");
      expect(box().closest("label")?.textContent).toBe("Match commits to agent sessions on this Mac");
      expect(section().textContent).toContain("Once an hour, Yoke reads your pull requests from GitHub and looks through the Claude Code and Codex conversations on this Mac, yours and your agents', for their commits. It keeps which session and agent made each one, never the words, and only on this Mac. Turning this off deletes what it kept.");
      expect(box().checked).toBe(false);
      old = true;
      box().click();
      expect(box().disabled).toBe(true);
      await flush();
      expect(call).toHaveBeenCalledWith("set_commit_sessions", { on: true });
      expect(box().checked).toBe(true);
      expect(box().disabled).toBe(false);
      box().click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_commit_sessions", { on: false });
      expect(box().checked).toBe(true);
      expect(el.textContent).toContain("Yoke couldn't save that.");
      el.remove();
      el = await open();
      expect(section().querySelector('[role="status"]')?.textContent).toBe("The software that runs your swarm needs an update before Yoke can match commits. Yoke tries again every hour.");
      saved = false;
      el.remove();
      el = await open();
      expect(section().querySelector('[role="status"]')).toBeNull();
    } finally {
      closeSettings();
      el.remove();
    }
  });
});

describe("Settings commit matching on other Macs", () => {
  it("shows its box only under the switch, with another Mac, and keeps the saved choice if a change is refused", async () => {
    const saved = { on: true, others: false };
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, commit_sessions: saved.on, commit_sessions_others: saved.others, guidelines: "", instructions: "" };
      if (cmd === "set_commit_sessions_others") {
        if (args?.on === false) throw { kind: "io", message: "The disk is full" };
        saved.others = args?.on === true;
      }
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    const { state } = await import("./app");
    const had = state.projects;
    const on = (host: string) => ({ id: host, name: host, folder: "/w", kitchen: { host, name: "k" } }) as never;
    let el: HTMLElement = document.createElement("div");
    const open = async () => {
      closeSettings();
      el.remove();
      el = settingsView(call as never);
      document.body.append(el);
      await flush();
    };
    const box = () => el.querySelector<HTMLInputElement>('input[name="commit_sessions_others"]');
    try {
      state.projects = [on("local")];
      await open();
      expect(box()).toBeNull();
      state.projects = [on("local"), on("mini")];
      saved.on = false;
      await open();
      expect(box()).toBeNull();
      saved.on = true;
      await open();
      expect(box()!.checked).toBe(false);
      expect(box()!.closest("label")?.textContent).toBe("Also on my other Macs");
      expect(box()!.closest("section")?.textContent).toContain("Yoke looks the same way on each of your other Macs that run agents, over SSH. The commits' times, subjects and session links go there, and only which session and agent made each one comes back. Turning this off deletes what came from those Macs.");
      box()!.click();
      expect(box()!.disabled).toBe(true);
      expect(el.querySelector<HTMLInputElement>('input[name="commit_sessions"]')!.disabled).toBe(true);
      await flush();
      expect(call).toHaveBeenCalledWith("set_commit_sessions_others", { on: true });
      expect(box()!.checked).toBe(true);
      box()!.click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_commit_sessions_others", { on: false });
      expect(box()!.checked).toBe(true);
      expect(el.textContent).toContain("Yoke couldn't save that.");
      // It can still be unticked once the last other Mac is gone.
      state.projects = [on("local")];
      await open();
      expect(box()!.checked).toBe(true);
    } finally {
      state.projects = had;
      closeSettings();
      el.remove();
    }
  });
});

describe("Settings backlog sweep", () => {
  it("saves the opt-in and restores the saved choice if a change is refused", async () => {
    let saved = false;
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_settings") return { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, backlog_sweep: saved, guidelines: "", instructions: "" };
      if (cmd === "set_backlog_sweep") {
        if (args?.enabled === false) throw { kind: "stopped", message: "Everything is stopped" };
        saved = args?.enabled === true;
      }
      if (cmd === "accounts_list") return [];
      return null;
    });
    const { closeSettings, settingsView } = await import("./settings");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    const box = () => el.querySelector<HTMLInputElement>('input[name="backlog_sweep"]')!;
    try {
      expect(box().disabled).toBe(true);
      await flush();
      expect(box().closest("section")?.querySelector("h2")?.textContent).toBe("Idle agents");
      // The time left and Keep live in the agent's ⋯ menu; hovering the row shows no countdown.
      expect(box().closest("section")?.textContent).toContain("Its ⋯ menu says how long is left. Choose Keep there to pin it.");
      expect(box().closest("section")?.textContent).not.toContain("Hover an agent");
      expect(box().checked).toBe(false);
      box().click();
      expect(box().disabled).toBe(true);
      await flush();
      expect(call).toHaveBeenCalledWith("set_backlog_sweep", { enabled: true });
      expect(box().checked).toBe(true);
      expect(box().disabled).toBe(false);
      box().click();
      await flush();
      expect(call).toHaveBeenCalledWith("set_backlog_sweep", { enabled: false });
      expect(box().checked).toBe(true);
      expect(el.textContent).toContain("Everything is stopped");
    } finally {
      closeSettings();
      el.remove();
    }
  });
});

describe("Settings: Idle agents", () => {
  it("retires in this Mac's projects at first, and in another Mac's only once it is ticked", async () => {
    vi.resetModules();
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    const call = vi.fn(async (cmd: string) => (cmd === "get_settings" ? { bots: { aliases: {}, plow_home: null }, tools: {}, auto_update: true, guidelines: "", instructions: "" } : cmd === "accounts_list" ? [] : null));
    const { closeSettings, settingsView } = await import("./settings");
    const { loadAutoRetire } = await import("./autoRetire");
    closeSettings();
    const el = settingsView(call as never);
    document.body.append(el);
    try {
      await flush();
      const boxes = () => [...el.querySelectorAll<HTMLInputElement>(".retire-in input")];
      expect(boxes().map((b) => [b.closest("label")!.textContent, b.checked])).toEqual([["Search", true], ["Mail, on imac", false]]);
      boxes()[1].click();
      boxes()[0].click();
      expect([...loadAutoRetire().projects!]).toEqual(["p2"]);
    } finally {
      closeSettings();
      el.remove();
      vi.unstubAllGlobals();
    }
  });
});
