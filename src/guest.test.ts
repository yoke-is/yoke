// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "guest", joined: null as unknown, status: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const setup = vi.hoisted(() => ({ startSetup: vi.fn(), roleAtSetup: "", SETUP_PENDING: "yoke.setupPending" }));
vi.mock("./setup", () => setup);
setup.startSetup.mockImplementation(() => void (setup.roleAtSetup = app.state.role));
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { guestBanner, pendingTurns, welcome } = await import("./guest");
const { encodeReply } = await import("./replyLogic");

const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: false, admitted: false, removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });

describe("guest banner", () => {
  it("tells a guest whose host deleted the room that it is gone, not that they were removed", () => {
    app.state.joined = view({ removed: true, deleted: true });
    expect(guestBanner()?.textContent).toBe("The host stopped sharing this project. Leave it to join another.");
    app.state.joined = view({ removed: true });
    expect(guestBanner()?.textContent).toBe("The host removed you from this project. Leave it to join another.");
    app.state.joined = view({ removed: true, left_org: true });
    expect(guestBanner()?.textContent).toBe("This project no longer lets your Yoke account in. Ask the host for a new link, or leave it to join another.");
  });
  it("tells a guest waiting for Admit so, not that the host is offline", () => {
    // Before Admit the relay forwards nothing from the host, presence included.
    app.state.joined = view({ admitted: false, host_online: false });
    expect(guestBanner()?.textContent).toContain("Waiting for the host to let you in");
    app.state.joined = view({ admitted: true, host_online: false });
    expect(guestBanner()?.textContent).toContain("Host offline");
    app.state.joined = view({ admitted: true, host_online: true });
    expect(guestBanner()).toBeNull();
  });
});

describe("welcome", () => {
  it("keeps what was typed across renders", () => {
    const first = welcome(() => {});
    first.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = "https://yoke.is/join/r#k=x";
    const again = welcome(() => {});
    expect(again.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("https://yoke.is/join/r#k=x");
  });
});

describe("welcome without the relay", () => {
  it("offers only hosting on this Mac while the relay doesn't answer, and Join once it does", () => {
    app.state.relayUp = false;
    const down = welcome(() => {});
    expect(down.textContent).not.toMatch(/Join|invite|room/i);
    expect(down.querySelector("form")).toBeNull();
    expect([...down.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Host on this Mac"]);
    app.state.relayUp = true;
    const up = welcome(() => {});
    expect(up.textContent).toContain("Join with a link");
    expect(up.textContent).toContain("invite others");
  });
});

describe("keepingFocus", () => {
  it("gives focus and caret back to a field moved by a render", async () => {
    const { keepingFocus } = await import("./dom");
    const input = document.createElement("input");
    input.value = "Sam Smith";
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.append(a, b);
    a.append(input);
    input.focus();
    input.setSelectionRange(3, 3);
    keepingFocus(() => b.replaceChildren(input));
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
  });

  it("gives focus back to any moved element, a caretless field too, but not over focus taken on purpose", async () => {
    const { keepingFocus } = await import("./dom");
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.replaceChildren(a, b);
    try {
      const send = document.createElement("button");
      a.append(send);
      send.focus();
      keepingFocus(() => b.replaceChildren(send));
      expect(document.activeElement).toBe(send);

      const box = document.createElement("input");
      box.type = "checkbox";
      a.append(box);
      box.focus();
      keepingFocus(() => b.replaceChildren(box));
      expect(document.activeElement).toBe(box);

      const other = document.createElement("textarea");
      a.replaceChildren(other);
      keepingFocus(() => {
        b.replaceChildren(box);
        other.focus();
      });
      expect(document.activeElement).toBe(other);
    } finally {
      document.body.replaceChildren();
    }
  });
});

describe("choosing to host", () => {
  it("is pending before the slow switch; a failure clears that and shows why; a retry opens the checklist as host", async () => {
    const start = vi.fn();
    const hostButton = () => [...welcome(start).querySelectorAll("button")].find((b) => /Host on this Mac|Setting up/.test(b.textContent ?? ""))!;
    app.call.mockRejectedValueOnce({ kind: "failed", message: "disk full" });
    hostButton().click();
    await vi.waitFor(() => expect(welcome(start).textContent).toContain("disk full"));
    expect(stored.has("yoke.setupPending")).toBe(false);
    expect(hostButton().disabled).toBe(false);

    let done!: () => void;
    app.call.mockReturnValueOnce(new Promise<void>((r) => (done = r)));
    hostButton().click();
    // Quitting now still resumes setup at the next launch.
    expect(stored.get("yoke.setupPending")).toBe("1");
    expect(welcome(start).textContent).not.toContain("disk full");
    expect(hostButton().textContent).toBe("Setting up…");
    expect(hostButton().disabled).toBe(true);
    done();
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect(setup.roleAtSetup).toBe("host"); // its first render is the checklist, not the welcome screen
  });
});

describe("an invite link Yoke was opened with", () => {
  it("fills the Join form on a first launch and joins only on the person's click", async () => {
    const { takeJoinLink } = await import("./guest");
    app.state.role = "fresh";
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "log_ui"]);
    const form = welcome(() => {});
    expect(form.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("yoke://join/abc#k=key&i=secret");
  });

  it("shows the Join form before the relay answers, says so, and drops the note once it does", async () => {
    const { takeJoinLink } = await import("./guest");
    Object.assign(app.state, { role: "fresh", relayUp: false });
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    const waiting = welcome(() => {});
    expect(waiting.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("yoke://join/abc#k=key&i=secret");
    expect(waiting.querySelector("[role=status]")!.textContent).toContain("hasn't reached its relay yet");
    // The check's next try can be far off, so Join is open meanwhile: joining asks the relay itself.
    expect(waiting.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
    // Clearing the field to paste another link doesn't take the form away.
    waiting.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = "";
    expect(welcome(() => {}).querySelector("form")).not.toBeNull();
    app.state.relayUp = true;
    const up = welcome(() => {});
    expect(up.querySelector("form")).not.toBeNull();
    expect(up.querySelector("[role=status]")).toBeNull();
  });

  it("tells a guest why it can't join, and leaves the form alone", async () => {
    const { takeJoinLink } = await import("./guest");
    welcome(() => {}).querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = "typed";
    app.state.role = "guest";
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    expect(document.querySelector(".toast")?.textContent).toContain("Leave this project before joining another");
    expect(welcome(() => {}).querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("typed");
  });

  it("tells a host, until they close it, which project it can't join here and where they can", async () => {
    vi.useFakeTimers();
    const { hostInviteNotice, takeJoinLink } = await import("./guest");
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    app.state.role = "host";
    app.call.mockReset();
    const browser = "https://app.test/join/abc#k=key&i=secret&n=Site&relay=https://relay.test";
    let answer: (v: unknown) => void = () => {};
    // By command, so other calls along the way (a log line) don't take these answers.
    const answers = (link: string, named: () => Promise<unknown>, full: () => Promise<unknown>) =>
      app.call.mockImplementation((cmd: string, a?: { relay?: boolean }) =>
        cmd === "take_join_link" ? Promise.resolve(link) : cmd !== "host_invite" ? Promise.resolve(undefined) : a?.relay ? full() : named(),
      );
    answers("yoke://join/abc#k=key&i=secret&n=Site", () => Promise.resolve({ project: "Site", browser: null }), () => new Promise((r) => (answer = r)));
    const taking = takeJoinLink();
    // The name shows before the relay answers.
    await vi.waitFor(() => expect(hostInviteNotice()?.textContent).toContain("You're invited to the Site project."));
    expect([...hostInviteNotice()!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Open in browser");
    answer({ project: "Site", browser });
    await taking;
    expect(app.call.mock.calls.filter((c) => c[0] === "host_invite")).toEqual([
      ["host_invite", { link: "yoke://join/abc#k=key&i=secret&n=Site", relay: false }],
      ["host_invite", { link: "yoke://join/abc#k=key&i=secret&n=Site", relay: true }],
    ]);
    vi.advanceTimersByTime(60_000);
    const notice = hostInviteNotice()!;
    expect(notice.textContent).toContain("This Mac's Yoke hosts your projects, so it can't join someone else's here.");
    expect(document.querySelector(".toast")).toBeNull();
    [...notice.querySelectorAll("button")].find((b) => b.textContent === "Open in browser")!.click();
    expect(app.call).toHaveBeenLastCalledWith("open_url", { url: browser });
    notice.querySelector<HTMLButtonElement>("button[aria-label=Close]")!.click();
    expect(hostInviteNotice()).toBeNull();
    // A link the browser can't open, from a relay that can't be read: the other way to join.
    app.call.mockReset();
    answers("yoke://join/abc#i=secret&w=token", () => Promise.reject(new Error("down")), () => Promise.reject(new Error("down")));
    await takeJoinLink();
    const other = hostInviteNotice()!;
    expect(other.textContent).toContain("You're invited to a Yoke project");
    expect(other.textContent).toContain("Join from another Mac, or from another user account on this one.");
    expect([...other.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Open in browser");
    vi.useRealTimers();
  });

  it("logs the room and what it did with the link, never the key, secret or token", async () => {
    const { takeJoinLink } = await import("./guest");
    const room = "0123456789abcdef0123456789abcdef";
    const logged = [];
    for (const role of ["fresh", "host", "guest"]) {
      app.state.role = role;
      app.call.mockReset();
      app.call.mockResolvedValue(undefined);
      app.call.mockResolvedValueOnce(`yoke://join/${room}#i=secret&w=token&k=key`);
      await takeJoinLink();
      logged.push(...app.call.mock.calls.filter((c) => c[0] === "log_ui").map((c) => c[1].line));
    }
    expect(logged).toEqual([
      "invite link for room 01234567: put in the Join form",
      "invite link for room 01234567: refused, this Yoke hosts projects",
      "invite link for room 01234567: refused, this Yoke is already a guest",
    ]);
  });

  it("does nothing when Yoke wasn't opened with one", async () => {
    const { takeJoinLink } = await import("./guest");
    app.state.role = "fresh";
    app.render.mockReset();
    app.call.mockReset();
    app.call.mockResolvedValueOnce(null);
    await takeJoinLink();
    expect(app.render).not.toHaveBeenCalled();
  });
});

describe("watching for invite links", () => {
  it("takes the link Yoke was opened with only once it is listening for the next", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchJoinLinks } = await import("./guest");
    let listening!: () => void;
    let onLink!: (e: never) => void;
    vi.mocked(listen).mockImplementationOnce((_, handler) => {
      onLink = handler;
      return new Promise((ok) => {
        listening = () => ok(() => {});
      });
    });
    app.call.mockReset();
    app.call.mockResolvedValue(null);
    const watched = watchJoinLinks();
    await Promise.resolve();
    expect(app.call).not.toHaveBeenCalled();
    listening();
    await watched;
    expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link"]);
    onLink({ payload: "" } as never);
    await vi.waitFor(() => expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "take_join_link"]));
  });
});

describe("pending turns", () => {
  // A guest's reply waits in the room outbox until the host acknowledges it; while it waits it
  // still shows the message it quotes, not an empty selection line.
  it("shows a queued reply's quote", () => {
    const context = encodeReply({ id: "msg-1", source: "e1", from: "AD", text: "Can we ship Friday?" });
    app.state.joined = view({ admitted: true, host_online: false, outbox: [{ id: "o1", at: 1, text: "Yes, Friday works", context }] });
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const el = pendingTurns(project as never)[0];
    expect(el.textContent).toContain("Can we ship Friday?");
    expect(el.textContent).not.toContain("Selected:");
  });
});

describe("an invited person's facts", () => {
  it("name them by their role, never as a guest", async () => {
    const { guestFacts } = await import("./guest");
    app.state.joined = view({ access: "collaborator", admitted: true });
    expect(guestFacts().querySelector("dd")!.textContent).toBe("Sam · Collaborator");
    app.state.joined = view({});
    expect(guestFacts().querySelector("dd")!.textContent).toBe("Sam, invited to this project");
  });
});
