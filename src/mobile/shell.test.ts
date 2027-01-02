// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { shellView, type ShellActions, type ShellState } from "./shell";

function state(over: Partial<ShellState> = {}): ShellState {
  return {
    tab: "settings",
    link: { kind: "unpaired" },
    version: null,
    scanning: false,
    pairError: null,
    account: null,
    pending: null,
    accountError: null,
    stop: { kind: "idle" },
    control: null,
    opening: null,
    ...over,
  };
}

function actions(): ShellActions {
  return {
    go: vi.fn(),
    open: vi.fn(),
    scan: vi.fn(),
    cancelScan: vi.fn(),
    unpair: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
    stop: vi.fn(),
    openItem: vi.fn(), closeItem: vi.fn(), draft: vi.fn(), inboxAction: vi.fn(), withdrawInbox: vi.fn(), rowAction: vi.fn(), filterInbox: vi.fn(), openChat: vi.fn(),
    demo: vi.fn(),
  };
}

function tap(el: HTMLElement, label: string) {
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!.click();
}

describe("the phone's Stop in the header", () => {
  const link = { kind: "connected", mac: "imac" } as const;

  it("is on every tab once paired, and asks before it sends", () => {
    for (const tab of ["projects", "waiting", "settings"] as const) {
      const act = actions();
      const el = shellView(state({ tab, link }), act);
      tap(el, "Stop");
      expect(act.stop).toHaveBeenCalledWith("ask");
      expect(act.stop).not.toHaveBeenCalledWith("send");
    }
    expect(shellView(state(), actions()).textContent).not.toContain("Stop");
  });

  it("sends or cancels from the question", () => {
    const act = actions();
    const el = shellView(state({ link, stop: { kind: "confirm" } }), act);
    expect(el.querySelector(".stop-bar")!.textContent).toContain("Only the Mac can start them again.");
    expect([...el.querySelectorAll(".head-row button")]).toEqual([]);
    tap(el, "Stop everything");
    tap(el, "Cancel");
    expect(vi.mocked(act.stop).mock.calls).toEqual([["send"], ["cancel"]]);
  });

  it("offers Don't send while the stop is still on the phone", () => {
    const act = actions();
    const el = shellView(state({ link, stop: { kind: "sent", id: "c1", phase: "queued" } }), act);
    tap(el, "Don't send");
    expect(act.stop).toHaveBeenCalledWith("withdraw");
  });

  it("shows what the Mac answered, and no Stop while one is on its way", () => {
    const el = shellView(state({ link, stop: { kind: "sent", id: "c1", phase: "sent" } }), actions());
    expect(el.querySelector(".stop-bar")!.textContent).toBe("Stop sent. imac stops as soon as it reads it.");
    expect(el.querySelectorAll("button.stop-button")).toHaveLength(0);
    const done = shellView(state({ link, stop: { kind: "received", id: "c1" } }), actions());
    expect(done.querySelector(".stop-bar")!.textContent).toBe("imac got the stop and is stopping every swarm…");
    const partly = shellView(state({ link, stop: { kind: "partly", swarms: [{ name: "b", host: "box" }] } }), actions());
    expect(partly.querySelector(".stop-bar.danger")!.textContent).toBe("imac couldn't stop b on box. Stop it on the Mac.");
  });
});

describe("the phone shell's frame", () => {
  it("marks the current tab, titles the page after it, and switches tabs on a tap", () => {
    const act = actions();
    const el = shellView(state({ tab: "waiting", link: { kind: "connected", mac: "imac" } }), act);
    expect(el.querySelector("h1")!.textContent).toBe("Inbox");
    expect(el.querySelector(".link")!.textContent).toBe("Connected to imac");
    const current = el.querySelectorAll('[aria-current="page"]');
    expect([...current].map((b) => b.textContent)).toEqual(["Inbox"]);
    tap(el, "Settings");
    expect(act.go).toHaveBeenCalledWith("settings");
  });

  it("shows the version in Settings once the app has read it", () => {
    const el = shellView(state({ version: "0.1.0" }), actions());
    expect(el.querySelector(".version")!.textContent).toBe("Yoke 0.1.0");
    expect(el.querySelector(".empty")).toBeNull();
  });
});

describe("signing in from Settings", () => {
  it("offers Sign up or log in while signed out", () => {
    const act = actions();
    const el = shellView(state({ account: { kind: "signed_out" } }), act);
    expect(el.querySelector(".account")!.textContent).toBe("Log in with the same Yoke account as your Mac, so this phone can connect to it.");
    tap(el, "Sign up or log in");
    expect(act.signIn).toHaveBeenCalled();
  });

  it("can't be pressed twice while the sheet is up", () => {
    const el = shellView(state({ account: { kind: "signed_out" }, pending: "sign_in" }), actions());
    const b = [...el.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent === "Signing in…")!;
    expect(b.disabled).toBe(true);
  });

  it("names who is signed in, offers Sign out, and shows why the last try failed", () => {
    const act = actions();
    const el = shellView(
      state({
        account: { kind: "signed_in", person: { sub: "u1", name: "Jane Doe", email: "jane@example.com" } },
        accountError: "The Keychain couldn't be read (-25308).",
      }),
      act,
    );
    expect([...el.querySelectorAll(".account")].map((p) => p.textContent)).toEqual([
      "Signed in as Jane Doe",
      "jane@example.com",
    ]);
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("The Keychain couldn't be read (-25308).");
    tap(el, "Sign out");
    expect(act.signOut).toHaveBeenCalled();
  });
});

describe("pairing in Settings", () => {
  it("offers a scan while unpaired, with where to find the code", () => {
    const act = actions();
    const el = shellView(state(), act);
    expect(el.querySelector(".hint")!.textContent).toMatch(/Pair iPhone.*not the Camera app/);
    tap(el, "Scan the code");
    expect(act.scan).toHaveBeenCalled();
    expect(el.textContent).not.toContain("Unpair");
  });

  it("says it is paired and offers Unpair", () => {
    const act = actions();
    const el = shellView(state({ link: { kind: "connected", mac: "imac" } }), act);
    expect(el.querySelector(".settings")!.textContent).toContain("Connected to imac");
    expect([...el.querySelectorAll("button")].find((b) => b.textContent === "Unpair")!.classList.contains("danger")).toBe(true);
    tap(el, "Unpair");
    expect(act.unpair).toHaveBeenCalled();
    expect(el.textContent).not.toContain("Scan the code");
  });

  it("shows why a pairing didn't happen", () => {
    const el = shellView(state({ pairError: "That isn't a Yoke pairing code." }), actions());
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("That isn't a Yoke pairing code.");
  });

  it("while scanning shows only a hint and Cancel over the camera", () => {
    const act = actions();
    const el = shellView(state({ scanning: true }), act);
    expect(el.querySelector(".tabs")).toBeNull();
    tap(el, "Cancel");
    expect(act.cancelScan).toHaveBeenCalled();
  });
});

describe("pairing from an unpaired Projects or Inbox tab", () => {
  const tabs = ["projects", "waiting"] as const;

  it("opens the scanner in one tap, and says to scan here rather than with the Camera app", () => {
    for (const tab of tabs) {
      const act = actions();
      const el = shellView(state({ tab }), act);
      expect(el.querySelector(".empty")!.textContent).toMatch(/Pair iPhone.*not the Camera app/);
      tap(el, "Scan the code");
      expect(act.scan).toHaveBeenCalledOnce();
    }
  });

  it("pairs from Inbox and then opens the signed-in owner's Inbox item", () => {
    const act = actions();
    let current = state({ tab: "waiting", account: { kind: "signed_in", person: { sub: "owner", name: "Sam", email: "sam@example.test" } } });
    let el = shellView(current, act);
    vi.mocked(act.scan).mockImplementation(() => {
      current = state({ ...current, link: { kind: "connected", mac: "imac" }, control: {
        version: 1, projects: [], boards: {}, threads: {}, asks: [], inbox_owner: "owner",
        inbox: [{ id: "a1", revision: "r1", project: "Garden plan", section: "Needs you", title: "Release the plan?", body: "The full question", actions: [] }],
      } });
      el = shellView(current, act);
    });
    expect(el.querySelector("h1")!.textContent).toBe("Inbox");
    tap(el, "Scan the code");
    expect(act.scan).toHaveBeenCalledOnce();
    expect(el.querySelector("h1")!.textContent).toBe("Inbox");
    expect(el.textContent).not.toContain("Scan the code");
    el.querySelector<HTMLButtonElement>('[data-inbox-item="a1"] button')!.click();
    expect(act.openItem).toHaveBeenCalledWith("a1");
  });

  it("shows why a pairing didn't happen, where it was started", () => {
    for (const tab of tabs) {
      const el = shellView(state({ tab, pairError: "That isn't a Yoke pairing code." }), actions());
      expect(el.querySelector('[role="alert"]')?.textContent).toBe("That isn't a Yoke pairing code.");
    }
  });

  it("offers no scan once paired, even while the Mac can't be reached", () => {
    for (const tab of tabs) {
      const el = shellView(state({ tab, link: { kind: "offline", mac: "imac" }, pairError: "An old error.", account: { kind: "signed_in", person: { sub: "owner", name: "Sam", email: "sam@example.test" } } }), actions());
      expect(el.textContent).toContain("Can't reach imac");
      expect(el.textContent).not.toMatch(/Scan the code|An old error/);
    }
  });
});

describe("the demo's way in", () => {
  it("is on the first screen while unpaired, and gone once paired", () => {
    const act = actions();
    tap(shellView(state({ tab: "projects" }), act), "Try a demo");
    expect(act.demo).toHaveBeenCalled();
    const paired = state({ tab: "projects", link: { kind: "connecting", mac: "imac" } });
    expect(shellView(paired, actions()).textContent).not.toContain("Try a demo");
  });
});

describe("what the Mac said", () => {
  const control = {
    version: 4,
    projects: [
      { id: "p1", name: "yoke", agents: [{}, {}] },
      { id: "p2", name: "site", agents: null, error: "kitchen is down" },
    ],
    boards: {},
    threads: {},
    asks: [{ id: "a1", project: "p1", agent: "eng1", question: "Do you want to run this?" }],
    inbox: [{ id: "a1", revision: "r1", project: "yoke", section: "Needs you", title: "Do you want to run this?", from: "eng1 asks", body: "The prompt", actions: [] }],
    inbox_owner: "owner",
  };
  const rows = (el: HTMLElement) => [...el.querySelectorAll(".rows li")].map((li) => li.textContent);

  it("lists the Mac's projects and what waits on the person", () => {
    const link = { kind: "connected", mac: "imac" } as const;
    expect(rows(shellView(state({ tab: "projects", link, control }), actions()))).toEqual([
      "yoke2 agents",
      "siteAgents couldn't be read",
    ]);
    expect(rows(shellView(state({ tab: "waiting", link, control, account: { kind: "signed_in", person: { sub: "owner", name: "Sam", email: "sam@example.test" } } }), actions()))).toEqual([
      "Yyoke · eng1 asksDo you want to run this?Open",
    ]);
  });

  it("opens a project's chat on a tap", () => {
    const act = actions();
    const el = shellView(state({ tab: "projects", link: { kind: "connected", mac: "imac" }, control }), act);
    el.querySelectorAll<HTMLButtonElement>(".rows button")[1].click();
    expect(act.open).toHaveBeenCalledWith("p2");
  });

  it("keeps the last word under a header that says the Mac isn't answering", () => {
    const el = shellView(state({ tab: "projects", link: { kind: "away", mac: "imac" }, control }), actions());
    expect(el.querySelector(".phone-head .link")!.textContent).toBe("imac isn't answering");
    expect(rows(el)).toHaveLength(2);
  });
});
