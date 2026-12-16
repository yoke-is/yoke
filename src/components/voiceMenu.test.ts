// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests read an open row's detail; closed rows have tests of their own in panels.test.ts.
const rows = vi.hoisted(() => ({ allOpen: true }));
vi.mock("../agentOpen", async () => {
  const real = await vi.importActual<typeof import("../agentOpen")>("../agentOpen");
  return { ...real, isOpen: (p: string, c: string) => rows.allOpen || real.isOpen(p, c) };
});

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
afterEach(async () => (await import("./agentPreview")).stopPreviews());

const tick = () => new Promise((r) => setTimeout(r, 0));
const mac = [
  { id: "sam", name: "Samantha", language: "en-US", quality: "default", gender: "female" },
  { id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" },
  { id: "com.apple.siri.natural.en-US.Aaron", name: "Aaron", language: "en-US", quality: "premium", gender: "male" },
];
let saved: { voices: Record<string, { default?: string; agents: Record<string, string> }>; speed: { default?: number; agents: Record<string, number> } };
let aiOn = true;

function answer() {
  call.mockImplementation(async (...a: unknown[]) => {
    const [cmd, args] = a as [string, { change?: Record<string, unknown> }];
    if (cmd === "tts_voices") return mac;
    if (cmd === "voices_get") return saved;
    if (cmd === "ai_status") return { enabled: aiOn, active: aiOn, balance_units: 0, units_per_credit: 1, problem: null };
    if (cmd === "voices_set") {
      const c = args.change!;
      if (c.kind === "voice") saved.voices.system = { ...(saved.voices.system ?? { agents: {} }), agents: { ...saved.voices.system?.agents, [c.agent as string]: c.voice as string } };
      else saved.speed.agents[c.agent as string] = c.speed as number;
      return saved;
    }
    return null;
  });
}

async function panel(player = true) {
  const m = await import("./agentsPanel");
  // The read-aloud player gives the menus a preview as soon as it loads.
  (await import("../voices")).setVoicePreview(player ? () => {} : null);
  m.agentsPanel(p as never); // starts the loads
  await tick();
  await tick();
  const el = m.agentsPanel(p as never);
  document.body.replaceChildren(el);
  return { el, again: () => document.body.replaceChildren(m.agentsPanel(p as never)) };
}
const rowOf = (name: string) => [...document.querySelectorAll("li.agent")].find((li) => li.querySelector(".name")?.textContent?.includes(name)) as HTMLElement;
const open = async (name: string, again: () => void) => {
  rowOf(name).querySelector<HTMLButtonElement>(".more-btn")!.click();
  again();
};
const texts = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent);

describe("read aloud in the agent ⋯ menu", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
    app.state.role = "host";
    aiOn = true;
    saved = { voices: { system: { default: "sam", agents: {} } }, speed: { agents: {} } };
    app.state.status = new Map([
      ["p", { kitchen_id: "k", agents: [
        { name: "sous", role: "sous", state: "idle", active: null },
        { name: "app", role: "eng", state: "idle", active: null, backend: "claude" },
      ] }],
    ]);
    answer();
    document.body.replaceChildren();
  });

  it("offers the voice, its submenu by accent and the speeds", async () => {
    const { again } = await panel();
    await open("app", again);
    expect(texts(".agent-menu .menu-note")).toContain("Read aloud");
    const toggle = document.querySelector<HTMLButtonElement>(".voice-toggle")!;
    expect(toggle.textContent).toContain("Samantha");
    toggle.click();
    again();
    const sub = document.querySelector(".voice-sub")!;
    expect([...sub.querySelectorAll("[role=menuitemradio]")].map((e) => e.textContent)).toEqual(["Default (Samantha)", "Samantha", "Daniel"]);
    expect(texts(".voice-accent")).toEqual(["American English", "British English"]);
    expect(sub.textContent).not.toContain("Aaron");
    expect(texts(".speed-chip")).toEqual(["Default", "0.75x", "1x", "1.25x", "1.5x", "1.75x", "2x"]);
    expect(document.querySelector(".speed-chip[aria-checked=true]")!.textContent).toBe("Default");
  });

  it("saves a voice and a speed for that agent and shows them on its row", async () => {
    const { again } = await panel();
    await open("app", again);
    document.querySelector<HTMLButtonElement>(".voice-toggle")!.click();
    again();
    [...document.querySelectorAll<HTMLButtonElement>(".voice-sub [role=menuitemradio]")].find((b) => b.textContent === "Daniel")!.click();
    await tick();
    expect(call).toHaveBeenCalledWith("voices_set", { change: { kind: "voice", source: "system", agent: "p/app", voice: "dan" } });
    again();
    await open("app", again);
    [...document.querySelectorAll<HTMLButtonElement>(".speed-chip")].find((b) => b.textContent === "1.25x")!.click();
    await tick();
    expect(call).toHaveBeenCalledWith("voices_set", { change: { kind: "speed", agent: "p/app", speed: 1.25 } });
    again();
    expect(rowOf("app").querySelector(".voice-line")!.textContent).toBe("Voice: Daniel · 1.25x");
    expect(rowOf("Concierge")?.querySelector(".voice-line") ?? null).toBeNull();
  });

  it("gives the Concierge a menu with only its voice", async () => {
    const { again } = await panel();
    const concierge = [...document.querySelectorAll("li.agent")].find((li) => !li.textContent?.includes("app")) as HTMLElement;
    concierge.querySelector<HTMLButtonElement>(".more-btn")!.click();
    again();
    const items = texts(".agent-menu [role=menuitem]");
    expect(items).toContain("VoiceSamantha▸");
    expect(items).not.toContain("Instructions");
  });

  it("closes the Voice submenu once a voice is picked", async () => {
    const { again } = await panel();
    await open("app", again);
    document.querySelector<HTMLButtonElement>(".voice-toggle")!.click();
    again();
    [...document.querySelectorAll<HTMLButtonElement>(".voice-sub [role=menuitemradio]")].find((b) => b.textContent === "Daniel")!.click();
    await tick();
    again();
    await open("app", again);
    expect(document.querySelector(".voice-sub")).toBeNull();
  });

  it("re-reads the Mac's voices when the Voice submenu opens", async () => {
    const { again } = await panel();
    await open("app", again);
    const before = call.mock.calls.filter((c) => c[0] === "tts_voices").length;
    document.querySelector<HTMLButtonElement>(".voice-toggle")!.click();
    await tick();
    expect(call.mock.calls.filter((c) => c[0] === "tts_voices").length).toBe(before + 1);
  });

  it("doesn't retry a failed load on every redraw", async () => {
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "voices_get") throw { kind: "failed", message: "disk" };
      return a[0] === "tts_voices" ? mac : null;
    });
    const { again } = await panel();
    again();
    again();
    await tick();
    expect(call.mock.calls.filter((c) => c[0] === "voices_get").length).toBe(1);
  });

  it("retries the Mac's voices after a failed read instead of hiding read-aloud for good", async () => {
    let fail = true;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "tts_voices") {
        if (fail) throw { kind: "failed", message: "busy" };
        return mac;
      }
      if (a[0] === "voices_get") return saved;
      if (a[0] === "ai_status") return { enabled: true };
      return null;
    });
    const m = await import("../voices");
    const { again } = await panel();
    await open("app", again);
    expect(document.querySelector(".voice-toggle")).toBeNull();
    fail = false;
    m.ensureVoices(Date.now() + 61_000);
    await tick();
    await tick();
    again();
    expect(document.querySelector(".voice-toggle")).not.toBeNull();
  });

  it("reads with the saved speed while the Mac's voices can't be read", async () => {
    saved.speed.agents["p/app"] = 1.5;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "tts_voices") throw { kind: "failed", message: "busy" };
      if (a[0] === "voices_get") return saved;
      return null;
    });
    const m = await import("../voices");
    m.ensureVoices();
    await vi.waitFor(() => expect(m.voices.loading).toBe(false));
    expect(m.agentVoice("p", "app").rate).toBe(1.5);
  });

  it("retries only the saved choices when only they failed", async () => {
    let fail = true;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "voices_get") {
        if (fail) throw { kind: "failed", message: "busy" };
        return saved;
      }
      if (a[0] === "tts_voices") return mac;
      return null;
    });
    const m = await import("../voices");
    m.ensureVoices();
    await vi.waitFor(() => expect(m.voices.loading).toBe(false));
    expect(m.voices.choices).toBeNull();
    expect(m.voices.list?.length).toBeGreaterThan(0);
    fail = false;
    m.ensureVoices(Date.now() + 61_000);
    await vi.waitFor(() => expect(m.voices.choices).not.toBeNull());
    expect(call.mock.calls.filter((c) => c[0] === "tts_voices").length).toBe(1);
  });

  it("keeps the voice list when a later read fails", async () => {
    const m = await import("../voices");
    await panel();
    const shown = m.voices.list;
    expect(shown?.length).toBeGreaterThan(0);
    call.mockImplementation(async () => {
      throw { kind: "failed", message: "busy" };
    });
    await m.refreshVoices();
    expect(m.voices.list).toBe(shown);
  });

  it("never lets an older read of the voices overwrite a newer one", async () => {
    let release!: (v: unknown) => void;
    let first = true;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "tts_voices") {
        if (first) {
          first = false;
          return new Promise((r) => (release = r));
        }
        return [mac[1]];
      }
      if (a[0] === "voices_get") return saved;
      return null;
    });
    const m = await import("../voices");
    m.ensureVoices();
    await m.refreshVoices();
    release(mac);
    await vi.waitFor(() => expect(m.voices.loading).toBe(false));
    expect(m.voices.list?.map((v) => v.id)).toEqual(["dan"]);
  });

  it("keeps saving after a save that failed", async () => {
    const m = await import("../voices");
    await panel();
    app.render.mockImplementationOnce(() => {
      throw new Error("draw");
    });
    await m.setAgentSpeed("p", "app", 1.5, "app").catch(() => {});
    await m.setAgentSpeed("p", "app", 2, "app");
    expect(m.voices.choices?.speed.agents["p/app"]).toBe(2);
  });

  it("says which setting failed to save, without the raw error", async () => {
    const m = await import("../voices");
    await panel();
    const base = call.getMockImplementation()!;
    call.mockImplementation((...a: unknown[]) => (a[0] === "voices_set" ? Promise.reject({ message: "EACCES: permission denied, open '/Users/x/voices.json'" }) : base(...a)));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await m.setAgentSpeed("p", "app", 1.5, "app");
    expect(app.showNotice).toHaveBeenLastCalledWith("Couldn't save app's voice or speed. Try again.");
  });

  it("does no voice loading while there's no player to read with", async () => {
    await panel(false);
    expect(call.mock.calls.map((c) => c[0])).not.toContain("voices_get");
    expect(call.mock.calls.map((c) => c[0])).not.toContain("tts_voices");
  });

  it("keeps the last change when saves finish out of order", async () => {
    const { again } = await panel();
    let first!: (v: unknown) => void;
    const base = call.getMockImplementation()!;
    let held = false;
    call.mockImplementation((...a: unknown[]) => {
      if (a[0] === "voices_set" && !held) {
        held = true;
        return new Promise((r) => (first = r));
      }
      return base(...a);
    });
    const m = await import("../voices");
    const a = m.setAgentSpeed("p", "app", 1.5, "app");
    const b = m.setAgentSpeed("p", "app", 2, "app");
    await tick();
    first({ voices: {}, speed: { agents: { "p/app": 1.5 } } });
    await Promise.all([a, b]);
    expect(m.voices.choices?.speed.agents["p/app"]).toBe(2);
    again();
  });

  it("is not offered with AI Enabled off, nor to a guest", async () => {
    aiOn = false;
    const { again } = await panel();
    await open("app", again);
    expect(document.querySelector(".voice-toggle")).toBeNull();
    expect(texts(".agent-menu [role=menuitem]")).toContain("Instructions");
    app.state.role = "guest";
    again();
    expect(document.querySelector(".more-btn")).toBeNull();
  });

  it("isn't offered, and the row says nothing, until there is a player to read with", async () => {
    saved.voices.system!.agents["p/app"] = "dan";
    const { again } = await panel(false);
    await open("app", again);
    expect(document.querySelector(".voice-toggle")).toBeNull();
    expect(rowOf("app").querySelector(".voice-line")).toBeNull();
  });

  it("previews a voice and tests the agent's own", async () => {
    const { again } = await panel();
    await open("app", again);
    document.querySelector<HTMLButtonElement>(".voice-toggle")!.click();
    again();
    const play = vi.fn();
    (await import("../voices")).setVoicePreview(play);
    again();
    document.querySelector<HTMLButtonElement>(".voice-preview[aria-label='Preview Daniel']")!.click();
    expect(play).toHaveBeenCalledWith("dan", 1);
    [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find((b) => b.textContent === "Test voice")!.click();
    expect(play).toHaveBeenLastCalledWith("sam", 1);
  });
});
