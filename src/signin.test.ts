// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn(), showNotice: vi.fn(), state: { role: "fresh", joined: [] as unknown[], status: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ agentGroupsFrom: vi.fn(), ownerAgentsFrom: vi.fn(), replaceThread: vi.fn(), chat: {}, threadTurns: () => [] }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
vi.mock("./setup", () => ({ startSetup: vi.fn(), SETUP_PENDING: "yoke.setupPending" }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
const board = vi.hoisted(() => ({ landOn: vi.fn() }));
vi.mock("./board", () => board);

vi.mock("./components/versionLabel", () => ({ updateMenuItems: () => [], updateReady: () => false }));

const { awaitsSignIn, dropSignIn, loadPerson, resetSignIn, signedIn, signedInPerson, signInOverlay } = await import("./signin");
const { focusKeyed, keepingFocus } = await import("./dom");
const { accountMenu, resetAccountMenu } = await import("./components/accountMenu");
/** The sidebar's account row, or null while signed out. */
const personChip = () => (signedInPerson() ? accountMenu() : null);
/** Open the account menu from its row. */
const openMenu = () => accountMenu().querySelector<HTMLButtonElement>(".account-row")!.click();
const { prepareInvite, roomFacts } = await import("./room");
const { welcome } = await import("./guest");

const ANA: { user_id: string; name: string; email: string; org: string | null; org_name: string | null } = {
  user_id: "user_1",
  name: "Ana Lee",
  email: "ana@example.com",
  org: "org_9",
  org_name: "Hooli hackathon",
};
const SIGN_UP_THERE = "Sign up on the page Yoke opened in your browser. Yoke comes back here by itself when you're done.";
const LOG_IN_THERE = "Log in on the page Yoke opened in your browser. Yoke comes back here by itself when you're done.";
const DID_NOT_FINISH = "Sign-in didn't finish. Try again.";
const project = { id: "p1", name: "Site", folder: "/x", kitchen: { host: "local", name: "site" } };
const calls = () => app.call.mock.calls.map((c) => c[0]);
const click = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
const settle = () => new Promise((r) => setTimeout(r, 0));

it("tells a waiting video preview when sign-in is cancelled", async () => {
  backend(); await loadPerson();
  const next = vi.fn(), cancelled = vi.fn();
  signedIn("share this video", next, cancelled);
  signInOverlay()!.querySelector<HTMLButtonElement>("[aria-label=Close]")!.click();
  expect(cancelled).toHaveBeenCalledExactlyOnceWith();
  expect(next).not.toHaveBeenCalled();
  expect(signInOverlay()).toBeNull();
});

it("keeps the video cancellation callback while the saved session is read", async () => {
  resetSignIn();
  let finish!: (person: null) => void;
  app.call.mockImplementation((cmd: string) => cmd === "auth_person"
    ? new Promise((done) => { finish = done; }) : Promise.resolve(null));
  const loading = loadPerson();
  const next = vi.fn(), cancelled = vi.fn();
  signedIn("share this video", next, cancelled);
  expect(signInOverlay()).toBeNull();
  finish(null);
  await loading;
  await settle();
  signInOverlay()!.querySelector<HTMLButtonElement>("[aria-label=Close]")!.click();
  expect(cancelled).toHaveBeenCalledExactlyOnceWith();
  expect(next).not.toHaveBeenCalled();
});

/** The backend: signed out until `auth_sign_in`, with a room `p1` when `room` is set. */
function backend(room: unknown = null, as: typeof ANA = ANA) {
  let who: typeof ANA | null = null;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "auth_person") return who;
    if (cmd === "auth_sign_in") return (who = as);
    if (cmd === "auth_sign_out") return (who = null);
    if (cmd === "node_paired") return false;
    if (cmd === "room_view") return room;
    if (cmd === "room_create") return { online: true, members: [], held: [] };
    if (cmd === "room_link") return { id: "l1", role: "collaborator", url: "https://yoke.is/join/r#k=x&i=s", created: 1, joined: 0 };
    if (cmd === "guest_join") return { room: "r", member: "user_1", name: "Ana Lee", outbox: [] };
    return null;
  });
}

/** Sign in from the step on screen, as the person would. */
async function signInFromStep(heading: string) {
  const step = signInOverlay()!;
  expect(step.querySelector("h2")!.textContent).toBe(heading);
  click(step, "Sign up");
  await settle();
  expect(signInOverlay()).toBeNull();
}

beforeEach(async () => {
  app.call.mockReset();
  resetSignIn(); resetAccountMenu();
  backend();
  await loadPerson();
});

describe("sign-in", () => {
  it("never asks while hosting: Start a project and the sidebar work signed out", async () => {
    click(welcome(() => {}), "Start a project");
    await settle();
    expect(calls()).toContain("choose_host");
    expect(signInOverlay()).toBeNull();
    expect(personChip()).toBeNull();
    expect(calls()).not.toContain("auth_sign_in");
  });

  it("is modal: focus moves in and stays through redraws, Escape cancels only it, and focus goes back", async () => {
    const draw = () => {
      const o = signInOverlay();
      if (o && !o.isConnected) document.body.append(o);
      else if (!o) document.querySelector(".whats-new-scrim")?.remove();
    };
    app.render.mockImplementation(() => keepingFocus(draw));
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const then = vi.fn();
    signedIn("make a thing", then);
    await settle();
    expect(document.activeElement?.textContent).toBe("Sign up");
    app.render();
    expect(document.activeElement?.textContent).toBe("Sign up");
    const under = vi.fn();
    window.addEventListener("keydown", under);
    const key = (k: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i++) {
      key("Tab");
      expect(document.activeElement?.closest(".signin")).not.toBeNull();
    }
    under.mockClear();
    key("Escape");
    window.removeEventListener("keydown", under);
    expect(under).not.toHaveBeenCalled();
    expect(document.querySelector(".signin")).toBeNull();
    await settle();
    expect(document.activeElement).toBe(opener);
    expect(then).not.toHaveBeenCalled();

    // Waiting for the browser, the line that says what to do there has focus, and another press does nothing.
    signedIn("make a thing", then);
    await settle();
    let fail = (_: unknown) => {};
    app.call.mockImplementation((cmd: string) => (cmd === "auth_sign_in" ? new Promise((_, no) => (fail = no)) : Promise.resolve(null)));
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    (document.activeElement as HTMLElement).click();
    expect(document.activeElement?.textContent).toBe(SIGN_UP_THERE);
    (document.activeElement as HTMLElement).click();
    expect(calls().filter((c) => c === "auth_sign_in")).toHaveLength(1);
    fail({ kind: "auth", message: "It didn't work." });
    await settle();
    expect(document.activeElement?.textContent).toBe("Sign up");

    // Off the page through a key press and back, it is still modal.
    document.querySelector(".whats-new-scrim")!.remove();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    app.render();
    await settle();
    expect(document.activeElement?.textContent).toBe("Sign up");
    key("Escape");
    expect(document.querySelector(".signin")).toBeNull();
    opener.remove();
    app.render.mockReset();
  });

  it("after a failed Log in, focus is on Log in, and the reason is one alert that redraws leave in place", async () => {
    app.render.mockImplementation(() => keepingFocus(() => {
      const o = signInOverlay();
      if (o && !o.isConnected) document.body.append(o);
      else if (!o) document.querySelector(".whats-new-scrim")?.remove();
    }));
    const alerts = () => [...document.querySelectorAll('.signin [role="alert"]')];
    const focused = () => document.activeElement as HTMLElement;
    let fail = (_: unknown) => {};
    signedIn("make a thing", () => {});
    await settle();
    app.call.mockImplementation((cmd: string) => (cmd === "auth_sign_in" ? new Promise((_, no) => (fail = no)) : Promise.resolve(null)));
    for (const pressed of ["Log in", "Sign up"]) {
      const b = [...document.querySelectorAll<HTMLButtonElement>(".signin button")].find((x) => x.textContent === pressed)!;
      b.focus();
      b.click();
      expect(focused().textContent).toBe(pressed === "Log in" ? LOG_IN_THERE : SIGN_UP_THERE);
      expect(alerts()).toEqual([]);
      fail({ kind: "auth", message: "It didn't work." });
      await settle();
      expect(focused().textContent).toBe(pressed);
      expect(alerts().map((a) => a.textContent)).toEqual([DID_NOT_FINISH]);
      // Put in again, it would be read out again on every redraw.
      const said = alerts()[0];
      const moved = new MutationObserver(() => {});
      moved.observe(said.parentElement!, { childList: true });
      app.render();
      expect(alerts()[0]).toBe(said);
      expect(moved.takeRecords().flatMap((r) => [...r.addedNodes, ...r.removedNodes])).not.toContain(said);
      moved.disconnect();
    }
    dropSignIn("make a thing");
    app.render.mockReset();
  });

  it("closing the step gives focus back to the sidebar's Sign up or log in, redrawn meanwhile", async () => {
    const side = document.body.appendChild(document.createElement("div"));
    app.render.mockImplementation(() => keepingFocus(() => {
      side.replaceChildren(accountMenu());
      const o = signInOverlay();
      if (o && !o.isConnected) document.body.append(o);
      else if (!o) document.querySelector(".whats-new-scrim")?.remove();
    }));
    app.render();
    const row = side.querySelector<HTMLButtonElement>("button.sign-in")!;
    row.focus();
    row.click();
    await settle();
    expect(document.activeElement?.textContent).toBe("Sign up");
    dropSignIn("sign up or log in");
    await settle();
    expect(document.activeElement).toBe(side.querySelector("button.sign-in"));
    expect(document.activeElement).not.toBe(row);

    // Signed in, the person's own row has taken the button's place.
    (document.activeElement as HTMLElement).click();
    await settle();
    (document.activeElement as HTMLElement).click();
    await settle();
    expect(document.querySelector(".signin")).toBeNull();
    expect(document.activeElement?.className).toBe("account-row");
    expect(document.activeElement?.textContent).toContain("Ana Lee");
    side.remove();
    app.render.mockReset();
  });

  it("gives focus to what a redraw put in place of the control that had it", async () => {
    let bar = document.body.appendChild(document.createElement("button"));
    app.render.mockImplementation(() => keepingFocus(() => {
      const o = signInOverlay();
      const next = focusKeyed(document.createElement("button"), "bar");
      bar.replaceWith(next);
      bar = next;
      if (o && !o.isConnected) document.body.append(o);
      else if (!o) document.querySelector(".whats-new-scrim")?.remove();
    }));
    app.render();
    bar.focus();
    signedIn("make a thing", () => {});
    await settle();
    expect(document.activeElement?.closest(".signin")).not.toBeNull();
    dropSignIn("make a thing");
    await settle();
    expect(document.activeElement).toBe(bar);
    bar.remove();
    app.render.mockReset();
  });

  it("forgets what was dropped, whether it waits on the step or on a look at the saved session", async () => {
    const then = vi.fn();
    signedIn("make a thing", then);
    dropSignIn("something else");
    expect(signInOverlay()).not.toBeNull();
    dropSignIn("make a thing");
    expect(signInOverlay()).toBeNull();
    resetSignIn();
    void loadPerson();
    signedIn("make a thing", then);
    expect(awaitsSignIn("make a thing")).toBe(true);
    dropSignIn("make a thing");
    expect(awaitsSignIn("make a thing")).toBe(false);
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(then).not.toHaveBeenCalled();
  });

  it("puts Sign in before Create room, then creates it", async () => {
    await loadRoom(null);
    click(roomFacts(project), "Invite someone to this project");
    expect(calls()).not.toContain("room_create");
    await signInFromStep("Share the Site project");
    expect(calls()).toContain("room_create");
  });

  it("draws Share's cards behind Sign in, and the way to start again after Cancel", async () => {
    const p = { ...project, id: "behind-sign-in" };
    await loadRoom(null, p.id);
    const shown = () => [...roomFacts(p).querySelectorAll("h3, button.link")].map((x) => x.textContent);
    void prepareInvite(p);
    await settle();
    expect(signInOverlay()).not.toBeNull();
    expect(shown()).toEqual(["Invite people"]);
    signInOverlay()!.querySelector<HTMLButtonElement>(".dialog-x")!.click();
    expect(signInOverlay()).toBeNull();
    expect(shown()).toEqual(["Invite someone to this project"]);
  });

  it("puts Sign in before a secret link, then copies it", async () => {
    const copy = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    await loadRoom({ online: true, members: [], held: [] }, "p2");
    roomFacts({ ...project, id: "p2" });
    await settle();
    click(roomFacts({ ...project, id: "p2" }), "Copy secret link");
    expect(calls()).not.toContain("room_link");
    await signInFromStep("Share the Site project");
    await settle();
    expect(copy).toHaveBeenCalledWith("https://yoke.is/join/r#k=x&i=s");
  });

  it("Share from a card's canvas: outside a room it offers Create room first; in one, the link made opens on that card", async () => {
    await loadRoom(null, "p8");
    const outside = roomFacts({ ...project, id: "p8" }, "t-1");
    expect([...outside.querySelectorAll("button")].map((x) => x.textContent)).toEqual(["Invite someone to this project"]);
    const copy = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    await loadRoom({ online: true, members: [], held: [] }, "p9");
    roomFacts({ ...project, id: "p9" }, "t-1");
    await settle();
    click(roomFacts({ ...project, id: "p9" }, "t-1"), "Copy secret link");
    if (signInOverlay()) await signInFromStep("Share the Site project");
    await settle();
    expect(app.call).toHaveBeenCalledWith("room_link", { id: "p9", role: "collaborator", name: "Site", lasts: null });
    expect(copy).toHaveBeenCalledWith("https://yoke.is/join/r#k=x&i=s&b=t-1");
  });

  it("joins an invite naming a card and opens the board on it; a link without one stays in the chat", async () => {
    app.state.role = "fresh";
    const join = async (link: string) => {
      const form = welcome(() => {}).querySelector("form")!;
      form.querySelector("textarea")!.value = link;
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      if (signInOverlay()) await signInFromStep("Join this project");
      await vi.waitFor(() => expect(calls()).toContain("guest_join"));
      await settle();
    };
    await join("https://yoke.is/join/r#k=x&i=y&b=yoke-7k2.6");
    expect(board.landOn).toHaveBeenCalledWith("yoke-7k2.6", true, null);
    await join("https://yoke.is/join/r#k=x&i=y&b=yoke-7k2.6&c=mfx2-0a1b");
    expect(board.landOn).toHaveBeenCalledWith("yoke-7k2.6", true, "mfx2-0a1b");
    await join("https://yoke.is/join/r#k=x&i=y&b=yoke-7k2.6&c=../x");
    expect(board.landOn).toHaveBeenLastCalledWith("yoke-7k2.6", true, null);
    expect((app.state as { view?: string }).view).toBe("board");
    board.landOn.mockClear();
    (app.state as { view?: string }).view = "chat";
    app.call.mockClear();
    await join("https://yoke.is/join/r#k=x&i=y&b=../../etc");
    await join("https://yoke.is/join/r#k=x&i=y");
    expect(board.landOn).not.toHaveBeenCalled();
    expect((app.state as { view?: string }).view).toBe("chat");
  });

  it.each(["signs in", "cancels"])("opens the step when a support ticket's Send finds the saved session ended, and the person %s", async (does) => {
    const ticket = await import("./supportTicket");
    let ended = true;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "auth_sign_in") ended = false;
      if (cmd === "support_ticket_create" && ended) throw { kind: "auth", message: "Sign in to Yoke to make a ticket." };
      return cmd === "support_ticket_create" ? { number: 42, messages: [] } : cmd.startsWith("auth_") ? ANA : null;
    });
    await loadPerson();
    (await import("./stopSignal")).observeStop(false);
    ticket.startTicket(project as never, "");
    ticket.openTicket()!.draft = "help";
    void ticket.sendTicket("help");
    await settle();
    if (does === "signs in") await signInFromStep("Create a ticket");
    else signInOverlay()!.querySelector<HTMLButtonElement>("[aria-label=Close]")!.click();
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(calls().filter((c) => c === "support_ticket_create")).toHaveLength(does === "signs in" ? 2 : 1);
    expect(ticket.openTicket()).toMatchObject(does === "signs in" ? { draft: "", ticket: { number: 42 } } : { draft: "help", ticket: null, error: null });
    ticket.resetTicket();
  });

  it.each([
    ["room_create", "Share the Site project"],
    ["room_link", "Share the Site project"],
    ["guest_join", "Join this project"],
  ])("asks again when %s finds the saved session no longer works, then retries once", async (command, heading) => {
    const id = `expired-${command}`;
    await loadRoom(command === "room_link" ? { online: true, members: [], held: [] } : null, id);
    const original = app.call.getMockImplementation()!;
    let expired = true;
    app.call.mockImplementation(async (cmd: string, ...args: unknown[]) => {
      if (cmd === "auth_person") return ANA;
      if (cmd === command && expired) throw { kind: "auth", message: "signed out; sign in again" };
      if (cmd === "auth_sign_in") expired = false;
      return original(cmd, ...args);
    });
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn() } });
    await loadPerson();
    expect(personChip()).not.toBeNull();
    app.state.role = "fresh";
    if (command === "guest_join") {
      const form = welcome(() => {}).querySelector("form")!;
      form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
    } else {
      roomFacts({ ...project, id });
      await settle();
      click(roomFacts({ ...project, id }), command === "room_create" ? "Invite someone to this project" : "Copy secret link");
    }
    await vi.waitFor(() => expect(signInOverlay()?.querySelector("h2")?.textContent).toBe(heading));
    expect(personChip()).toBeNull();
    expect(calls().filter((c) => c === command)).toHaveLength(1);
    await signInFromStep(heading);
    await vi.waitFor(() => expect(calls().filter((c) => c === command)).toHaveLength(2));
    expect(personChip()).not.toBeNull();
  });

  it.each([
    ["room_create", "Share the Site project"],
    ["room_link", "Share the Site project"],
    ["guest_join", "Join this project"],
  ])("after signing in again, a second refusal from %s shows its error instead of asking again", async (command, heading) => {
    const id = `still-refused-${command}`;
    await loadRoom(command === "room_link" ? { online: true, members: [], held: [] } : null, id);
    const original = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, ...args: unknown[]) => {
      if (cmd === "auth_person") return ANA;
      if (cmd === command) throw { kind: "auth", message: "Yoke's server didn't accept your sign-in. Sign out and log in again." };
      return original(cmd, ...args);
    });
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn() } });
    await loadPerson();
    app.state.role = "fresh";
    let form: HTMLFormElement | null = null;
    if (command === "guest_join") {
      form = welcome(() => {}).querySelector("form")!;
      form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
    } else {
      roomFacts({ ...project, id });
      await settle();
      click(roomFacts({ ...project, id }), command === "room_create" ? "Invite someone to this project" : "Copy secret link");
    }
    await vi.waitFor(() => expect(signInOverlay()?.querySelector("h2")?.textContent).toBe(heading));
    await signInFromStep(heading);
    await vi.waitFor(() => expect(calls().filter((c) => c === command)).toHaveLength(2));
    await settle();
    expect(signInOverlay()).toBeNull();
    const shown = command === "guest_join" ? welcome(() => {}).textContent : roomFacts({ ...project, id }).textContent;
    expect(shown).toContain("didn't accept your sign-in");
  });

  it.each([
    ["is refused", { kind: "failed", message: "This link can't let your Yoke account in." }],
    ["finds the session ended, once the Sign in step is closed", { kind: "auth", message: "signed out; sign in again" }],
  ])("Join keeps focus while it joins, and has it when the join %s", async (_, failure) => {
    const page = document.body.appendChild(document.createElement("div"));
    let link: string | undefined;
    app.render.mockImplementation(() => keepingFocus(() => {
      page.replaceChildren(welcome(() => {}));
      if (link) page.querySelector("textarea")!.value = link;
      const o = signInOverlay();
      if (o && !o.isConnected) document.body.append(o);
      else if (!o) document.querySelector(".whats-new-scrim")?.remove();
    }));
    let fail = (_: unknown) => {};
    app.call.mockImplementation((cmd: string) =>
      cmd === "guest_join" ? new Promise((_, no) => (fail = no)) : Promise.resolve(cmd === "auth_person" ? ANA : null));
    app.state.role = "fresh";
    await loadPerson();
    link = "https://yoke.is/join/r#k=x&i=y";
    app.render();
    const join = [...page.querySelectorAll("button")].find((b) => b.textContent === "Join")!;
    join.focus();
    join.click();
    await vi.waitFor(() => expect(calls()).toContain("guest_join"));
    const joining = document.activeElement as HTMLButtonElement;
    expect(joining.textContent).toBe("Joining…");
    expect(joining.getAttribute("aria-disabled")).toBe("true");
    joining.click();
    fail(failure);
    await settle();
    if (failure.kind === "auth") {
      expect(document.querySelector(".signin")).not.toBeNull();
      dropSignIn("join this project");
      await settle();
    }
    expect(document.querySelector(".signin")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Join");
    expect(document.activeElement?.hasAttribute("aria-disabled")).toBe(false);
    expect(calls().filter((c) => c === "guest_join")).toHaveLength(1);
    page.remove();
    app.render.mockReset();
  });

  it("puts Sign in before Join, then joins under the Clerk name", async () => {
    const form = welcome(() => {}).querySelector("form")!;
    form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
    expect(form.querySelector("input[name=name]")).toBeNull();
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(calls()).not.toContain("guest_join");
    await signInFromStep("Join this project");
    expect(app.call).toHaveBeenCalledWith("guest_join", { link: "https://yoke.is/join/r#k=x&i=y", name: "Ana Lee" });
  });

  it("joins the invite the person clicked Join on, even if another invite opens Yoke during sign-in", async () => {
    const { takeJoinLink } = await import("./guest");
    app.state.role = "fresh";
    const form = welcome(() => {}).querySelector("form")!;
    form.querySelector("textarea")!.value = "https://yoke.is/join/a#k=x&i=y";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementationOnce(async () => "yoke://join/b#k=x&i=z").mockImplementation(answer);
    await takeJoinLink();
    expect(form.querySelector("textarea")!.value).toBe("yoke://join/b#k=x&i=z");
    await signInFromStep("Join this project");
    expect(app.call).toHaveBeenCalledWith("guest_join", { link: "https://yoke.is/join/a#k=x&i=y", name: "Ana Lee" });
    expect(calls().filter((c) => c === "guest_join")).toHaveLength(1);
  });

  it("asks for a name before joining when the Clerk profile has none, never joining under the email", async () => {
    for (const as of [{ ...ANA, name: " " }, { ...ANA, name: "", email: "" }, { ...ANA, name: ANA.email }]) {
      resetSignIn(); resetAccountMenu();
      backend(null, as);
      await loadPerson();
      const form = welcome(() => {}).querySelector("form")!;
      form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      await signInFromStep("Join this project");
      await settle();
      expect(document.querySelector("dialog.join-name")).not.toBeNull();
      expect(app.call.mock.calls.some(([cmd]) => cmd === "guest_join")).toBe(false);
      document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
    }
  });

  it("waits for the saved session before asking to sign in", async () => {
    resetSignIn(); resetAccountMenu();
    let give!: (p: unknown) => void;
    app.call.mockImplementation((cmd: string) => (cmd === "auth_person" ? new Promise((r) => (give = r)) : Promise.resolve(null)));
    const loading = loadPerson();
    const form = welcome(() => {}).querySelector("form")!;
    form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(signInOverlay()).toBeNull();
    give(ANA);
    await loading;
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(app.call).toHaveBeenCalledWith("guest_join", { link: "https://yoke.is/join/r#k=x&i=y", name: "Ana Lee" });
  });

  it("the X closes the step, stops the browser wait, and runs nothing", async () => {
    let finish!: (e: unknown) => void;
    await loadRoom(null, "p3");
    app.call.mockImplementation((cmd: string) => (cmd === "auth_sign_in" ? new Promise((_, no) => (finish = no)) : Promise.resolve(null)));
    click(roomFacts({ ...project, id: "p3" }), "Invite someone to this project");
    click(signInOverlay()!, "Sign up");
    expect(signInOverlay()!.textContent).toContain(SIGN_UP_THERE);
    signInOverlay()!.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(calls()).toContain("auth_cancel_sign_in");
    finish({ kind: "cancelled", message: "Sign-in was cancelled" });
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(calls()).not.toContain("room_create");
  });

  it("when this build can't sign in, says so plainly and offers only Close", async () => {
    await loadRoom(null, "p6");
    resetSignIn(); resetAccountMenu();
    app.call.mockClear();
    app.call.mockImplementation(async (cmd: string) => (cmd === "auth_available" ? false : null));
    await loadPerson();
    await settle();
    click(roomFacts({ ...project, id: "p6" }), "Invite someone to this project");
    const step = signInOverlay()!;
    expect(step.querySelector("h2")!.textContent).toBe("Share the Site project");
    expect(step.querySelector(".help")!.textContent).toBe("Sign-in isn't available yet. We'll turn it on soon.");
    expect([...step.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close"]);
    expect(step.textContent).not.toMatch(/YOKE_|clerk|\.json|\//i);
    step.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(signInOverlay()).toBeNull();
    expect(calls()).not.toContain("auth_sign_in");
    // Asked once, at launch, not again by the step.
    expect(calls().filter((c) => c === "auth_available")).toHaveLength(1);
  });

  it("a Sign in that finds sign-in isn't set up switches to the plain message", async () => {
    await loadRoom(null, "p7");
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "auth_sign_in") throw { kind: "not_configured", message: "Sign-in isn't available yet. We'll turn it on soon." };
      return null;
    });
    click(roomFacts({ ...project, id: "p7" }), "Invite someone to this project");
    click(signInOverlay()!, "Sign up");
    await settle();
    const step = signInOverlay()!;
    expect(step.querySelector(".help")!.textContent).toBe("Sign-in isn't available yet. We'll turn it on soon.");
    expect(step.querySelector(".error")).toBeNull();
    expect([...step.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close"]);
  });

  it("shows Clerk's name and org in the account menu; Sign out returns to signed-out", async () => {
    await signInFrom();
    app.state.role = "host";
    const chip = personChip()!;
    expect(chip.textContent).toBe("Welcome, AnaAAna Lee");
    openMenu();
    // Project access lives in the Invite dialog; the org page no longer controls project rooms.
    expect([...personChip()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["AAna LeeHooli hackathon", "Edit profile", "Settings", "Sign out", "AAna Lee"]);
    click(personChip()!, "Sign out");
    await settle();
    expect(calls()).toContain("auth_sign_out");
    expect(personChip()).toBeNull();
    // Signed out again: the next Create room asks first.
    await loadRoom(null, "p4");
    click(roomFacts({ ...project, id: "p4" }), "Invite someone to this project");
    expect(signInOverlay()).not.toBeNull();
  });

  it("a Sign out that fails keeps showing the session the Mac still has, and says why", async () => {
    const KEPT = "The Keychain kept your saved sign-in, so you're still signed in on this Mac. Try Sign out again.";
    await signInFrom(ANA, "p7");
    app.state.role = "host";
    app.showNotice.mockClear();
    // The Keychain refuses: the backend still holds Ana's session.
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === "auth_sign_out") throw { kind: "account", message: KEPT };
      return answer(cmd, ...rest);
    });
    openMenu();
    click(personChip()!, "Sign out");
    await settle();
    expect(signedInPerson()?.user_id).toBe("user_1");
    expect(personChip()).not.toBeNull();
    expect(app.showNotice).toHaveBeenCalledWith(KEPT);
    // Any other failure, with the session still there, gets plain words, never the raw error.
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === "auth_sign_out") throw { kind: "auth", message: "sign-in failed: errSecInteractionNotAllowed" };
      return answer(cmd, ...rest);
    });
    openMenu();
    click(personChip()!, "Sign out");
    await settle();
    expect(app.showNotice).toHaveBeenLastCalledWith("Couldn't sign out. Try again.");
    // The backend can't say who is signed in either: the row keeps what it showed, with the notice.
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === "auth_sign_out") throw { kind: "account", message: KEPT };
      if (cmd === "auth_person") throw { kind: "auth", message: "unreachable" };
      return answer(cmd, ...rest);
    });
    openMenu();
    click(personChip()!, "Sign out");
    await settle();
    expect(signedInPerson()?.user_id).toBe("user_1");
    expect(app.showNotice).toHaveBeenLastCalledWith(KEPT);
    // A failure after the session was already gone signs out quietly.
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === "auth_sign_out") throw { kind: "network", message: "offline" };
      if (cmd === "auth_person") return null;
      return answer(cmd, ...rest);
    });
    app.showNotice.mockClear();
    openMenu();
    click(personChip()!, "Sign out");
    await settle();
    expect(personChip()).toBeNull();
    expect(app.showNotice).not.toHaveBeenCalled();
  });

  it("never shows the org's id when Clerk gave no name", async () => {
    await signInFrom({ ...ANA, org_name: null }, "p6");
    expect(personChip()!.querySelector(".account-row")!.textContent).toBe("AAna Lee");
    openMenu();
    // With no org name, the menu names the email instead.
    expect(personChip()!.querySelector(".menu-head")!.textContent).toBe("AAna Leeana@example.com");
    expect(personChip()!.textContent).not.toContain("org_9");
    expect(personChip()!.textContent).not.toContain("Manage");
  });
});

/** Let the room controls read the project's room before they're clicked. */
async function loadRoom(room: unknown, id = "p1", as = ANA) {
  backend(room, as);
  roomFacts({ ...project, id });
  await settle();
}

async function signInFrom(as = ANA, id = "p5") {
  await loadRoom(null, id, as);
  click(roomFacts({ ...project, id }), "Invite someone to this project");
  await signInFromStep("Share the Site project");
}


it("Log in starts the same browser sign-in as Sign up, opened on Log in, and then shares", async () => {
  await loadRoom(null, "logs-in");
  click(roomFacts({ ...project, id: "logs-in" }), "Invite someone to this project");
  click(signInOverlay()!, "Log in");
  await settle();
  expect(signInOverlay()).toBeNull();
  expect(app.call).toHaveBeenCalledWith("auth_sign_in", { logIn: true });
  expect(calls()).toContain("room_create");
});

it("the account row's offer to sign in opens Sign up or log in, with Log in beside Sign up", async () => {
  backend();
  await loadPerson();
  const row = accountMenu().querySelector<HTMLButtonElement>("button.sign-in")!;
  expect(row.textContent).toBe("Sign up or log in");
  row.click();
  const step = signInOverlay()!;
  expect(step.querySelector("h2")!.textContent).toBe("Sign up or log in");
  expect(step.querySelector('[role="dialog"]')!.getAttribute("aria-label")).toBe("Sign up or log in");
  const labels = [...step.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  expect(labels).toEqual(["Close", "Log in", "Sign up"]);
  expect(step.querySelector(".btn.primary")!.textContent).toBe("Sign up");
  expect(step.querySelector("button.link")!.textContent).toBe("Log in");
});

it("offers only the project-specific sign-in action and welcomes the automatically provisioned project owner", async () => {
  await loadRoom(null, "first-person");
  backend(null, { ...ANA, name: "DROdio", org: "org_first", org_name: "Yoke project" });
  await loadPerson();
  click(roomFacts({ ...project, id: "first-person" }), "Invite someone to this project");
  const step = signInOverlay()!;
  expect(step.querySelector("h2")!.textContent).toBe("Share the Site project");
  expect(step.querySelector(".help")!.textContent).toBe("Sharing needs a free Yoke account: it's your own, and your agents don't need one.");
  expect(step.textContent).not.toMatch(/team|owner/i);
  // Sign up leads, Log in sits beside it, and only the X closes: there is no Cancel.
  const labels = [...step.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  expect(labels).toEqual(["Close", "Log in", "Sign up"]);
  expect(step.querySelector(".btn.primary")!.textContent).toBe("Sign up");
  click(step, "Sign up"); await settle();
  expect(calls()).toContain("room_create");
  const identity = personChip()!;
  expect(identity.textContent).toContain("Welcome, DROdio");
  expect(identity.querySelector(".account-row")!.textContent).toContain("DROdio");
  expect(identity.textContent).not.toMatch(/team|owner/i);
});

describe("waiting for the browser", () => {
  type Page = { logIn: boolean; finish: (p: typeof ANA) => void; fail: (e: unknown) => void };
  /** Each browser page opened, answered by the test. */
  let pages: Page[];
  const then = vi.fn();
  const step = () => signInOverlay()!;
  const labels = () => [...step().querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  const cancels = () => calls().filter((c) => c === "auth_cancel_sign_in").length;
  beforeEach(() => {
    pages = [];
    then.mockReset();
    app.call.mockImplementation((cmd: string, args: { logIn: boolean }) =>
      cmd === "auth_sign_in" ? new Promise((finish, fail) => pages.push({ logIn: args.logIn, finish, fail })) : Promise.resolve(null));
    signedIn("share the Site project", then);
  });

  it("says what each sign-in is for, before the browser opens", () => {
    const said = (what: string) => {
      dropSignIn("share the Site project");
      signedIn(what, then);
      const text = step().querySelector(".help")!.textContent;
      dropSignIn(what);
      return text;
    };
    expect(said("share this item")).toBe("Sharing needs a free Yoke account: it's your own, and your agents don't need one.");
    expect(said("join this project")).toBe("This needs a free Yoke account: it's your own, and your agents don't need one.");
    expect(said("sign up or log in")).toBe("A Yoke account is free: it's your own, and your agents don't need one.");
    expect(calls()).not.toContain("auth_sign_in");
  });

  it("says what to do there, and Open it again opens the same page while the step stays", async () => {
    click(step(), "Log in");
    expect(step().querySelector("h2")!.textContent).toBe("Share the Site project");
    expect(step().querySelector('[role="status"]')!.textContent).toBe(LOG_IN_THERE);
    expect(labels()).toEqual(["Close", "Cancel", "Open it again"]);
    click(step(), "Open it again");
    expect(pages.map((p) => p.logIn)).toEqual([true, true]);
    // The page it replaced ends as cancelled: the step still waits, with nothing to say.
    pages[0].fail({ kind: "cancelled", message: "sign-in cancelled" });
    await settle();
    expect(labels()).toEqual(["Close", "Cancel", "Open it again"]);
    expect(step().querySelector('[role="alert"]')).toBeNull();
    pages[1].finish(ANA);
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(then).toHaveBeenCalledTimes(1);
  });

  it("the first page finishing after Open it again signs in once and ends the other wait", async () => {
    click(step(), "Sign up");
    click(step(), "Open it again");
    pages[0].finish(ANA);
    await settle();
    expect(signedInPerson()).toEqual(ANA);
    expect(signInOverlay()).toBeNull();
    expect(cancels()).toBe(1);
    pages[1].fail({ kind: "cancelled", message: "sign-in cancelled" });
    await settle();
    expect(then).toHaveBeenCalledTimes(1);
    expect(signInOverlay()).toBeNull();
  });

  it("a page left until the wait runs out, or refused, says so in plain words and offers both buttons", async () => {
    for (const message of ["sign-in failed: timed out waiting for the browser", "sign-in refused: access_denied"]) {
      click(step(), "Sign up");
      pages.at(-1)!.fail({ kind: "auth", message });
      await settle();
      expect(step().querySelector('[role="alert"]')!.textContent).toBe(DID_NOT_FINISH);
      expect(labels()).toEqual(["Close", "Log in", "Sign up"]);
    }
    // Words the backend wrote for people are shown as they are.
    click(step(), "Sign up");
    pages.at(-1)!.fail({ kind: "account", message: "This Mac's sign-in isn't for that server." });
    await settle();
    expect(step().querySelector('[role="alert"]')!.textContent).toBe("This Mac's sign-in isn't for that server.");
    expect(then).not.toHaveBeenCalled();
  });

  it("Cancel closes the step at once, and asking again doesn't wait for the old page", async () => {
    click(step(), "Sign up");
    click(step(), "Cancel");
    expect(signInOverlay()).toBeNull();
    expect(cancels()).toBe(1);
    signedIn("share the Site project", then);
    expect(labels()).toEqual(["Close", "Log in", "Sign up"]);
    click(step(), "Sign up");
    expect(pages).toHaveLength(2);
    // The old page's end leaves the new wait alone.
    pages[0].fail({ kind: "cancelled", message: "sign-in cancelled" });
    await settle();
    expect(labels()).toEqual(["Close", "Cancel", "Open it again"]);
    expect(then).not.toHaveBeenCalled();
  });

  it("a cancelled page that ends later says nothing on the next step", async () => {
    click(step(), "Sign up");
    click(step(), "Cancel");
    signedIn("share the Site project", then);
    pages[0].fail({ kind: "auth", message: "sign-in failed: timed out waiting for the browser" });
    await settle();
    expect(step().querySelector('[role="alert"]')).toBeNull();
    expect(labels()).toEqual(["Close", "Log in", "Sign up"]);
  });

  it("the second click of a double click on Sign up neither cancels nor opens a second page", () => {
    click(step(), "Sign up");
    for (const label of ["Cancel", "Open it again"])
      [...step().querySelectorAll("button")].find((b) => b.textContent === label)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    expect(pages).toHaveLength(1);
    expect(labels()).toEqual(["Close", "Cancel", "Open it again"]);
  });
});

it("a signed-in person on no team goes straight to sharing, with no second sign-in", async () => {
  const p = { ...project, id: "old-personal-session" };
  await loadRoom(null, p.id);
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "auth_person") return { ...ANA, org: null, org_name: null };
    if (cmd === "room_view") return null;
    if (cmd === "room_create") return { online: true, members: [], held: [] };
    return true;
  });
  await loadPerson(); app.call.mockClear();
  click(roomFacts(p), "Invite someone to this project");
  await settle();
  expect(calls()).toContain("room_create");
  expect(calls()).not.toContain("auth_sign_in");
  expect(signInOverlay()).toBeNull();
});
it("shares after a sign-in that brought no organization, and never says to sign in again", async () => {
  const p = { ...project, id: "missing-org-grant" };
  await loadRoom(null, p.id, { ...ANA, org: null, org_name: null });
  click(roomFacts(p), "Invite someone to this project");
  click(signInOverlay()!, "Sign up"); await settle();
  expect(calls()).toContain("room_create");
  expect(signInOverlay()).toBeNull();
});
it("joining and sharing ask for the same sign-in, which always goes through the relay's page", async () => {
  // The backend has no way left to skip the page (auth.rs sign_in), so each caller sends only logIn.
  const signIns = () => app.call.mock.calls.filter((c) => c[0] === "auth_sign_in").map((c) => c[1]);
  app.state.role = "fresh";
  backend();
  const form = welcome(() => {}).querySelector("form")!;
  form.querySelector("textarea")!.value = "https://yoke.is/join/r#k=x&i=y";
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await signInFromStep("Join this project");
  expect(signIns()).toEqual([{ logIn: false }]);

  app.call.mockReset(); resetSignIn(); resetAccountMenu();
  const p = { ...project, id: "hosted-org-setup" };
  await loadRoom(null, p.id, ANA);
  click(roomFacts(p), "Invite someone to this project");
  click(signInOverlay()!, "Sign up"); await settle();
  expect(signIns()).toEqual([{ logIn: false }]);
});

describe("Remove this Mac and Delete account", () => {
  const BO = { ...ANA, user_id: "user_2", name: "Bo Chen", email: "bo@example.com" };
  let who: typeof ANA | null;
  let fail: unknown;
  let projects: () => unknown;
  /** What `node_paired` answers; a function to throw. */
  let paired: boolean | null | (() => never);
  /** What `node_unpair` throws, if anything. */
  let unpairFail: unknown;
  const garden = { project: "a".repeat(32), name: "Garden", people: 3 };
  const parts: Record<string, unknown> = { events: { events: [], seq: 0, more: false }, tasks: { tasks: [{ id: "t-1", title: "Plant" }] }, channels: { channels: [] }, members: { members: [] }, memories: { memories: [{ key: "water", seq: 3, text: "Water on Mondays" }], seq: 3 } };

  async function menu() {
    who = ANA;
    fail = null;
    projects ??= () => [];
    app.call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "auth_person") return who;
      if (cmd === "node_paired") return typeof paired === "function" ? paired() : paired;
      if (cmd === "node_unpair") {
        if (unpairFail) throw unpairFail;
        paired = false;
        return null;
      }
      if (cmd === "auth_sign_out") {
        if (fail) throw fail;
        if (args?.expectedUser && args.expectedUser !== who?.user_id) throw { kind: "account", message: "A different account is signed in now. Close this and try again." };
        return (who = null);
      }
      if (cmd === "auth_projects") return projects();
      if (cmd === "auth_project_read") return parts[String(args!.part)];
      if (cmd === "auth_save_export") return `${args!.name}.json`;
      if (cmd === "auth_remove_mac" || cmd === "auth_delete_account") {
        if (fail) throw fail;
        return (who = null);
      }
      return null;
    });
    await loadPerson();
    openMenu();
    // Remove this Mac and Delete account sit behind the menu's own name row.
    expect(personChip()!.textContent).not.toContain("Delete account");
    personChip()!.querySelector<HTMLButtonElement>(".menu-head")!.click();
    return personChip()!;
  }
  const dialog = () => signInOverlay()!;
  const buttons = () => [...dialog().querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  const confirmButton = (text: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent === text)!;
  function agree() {
    const box = dialog().querySelector<HTMLInputElement>("input[type=checkbox]")!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
  }

  beforeEach(() => {
    projects = () => [];
    paired = false;
    unpairFail = null;
  });

  it("names each project that goes and how many lose it, and deletes only those shown", async () => {
    projects = () => [garden, { project: "b".repeat(32), name: null, people: 0 }];
    click(await menu(), "Delete account");
    expect(dialog().textContent).toContain("Checking which of your projects");
    expect(dialog().textContent).toContain("what it was sent with your own Sparkle key, which stays in your Sparkle account");
    expect(dialog().querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled, "nothing to agree to before the list").toBe(true);
    await settle();
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
    agree();
    expect([...dialog().querySelectorAll(".lost-projects li .lost-name")].map((l) => l.textContent)).toEqual(["Garden3 other people lose it", "Unnamed projectOnly you are in it"]);
    expect(dialog().textContent).not.toContain("Your projects and chats stay on this Mac");
    expect(dialog().textContent).toContain("erases these 2 projects for everyone in them, and can't be undone");
    click(dialog(), "Delete account permanently");
    await settle();
    expect(app.call).toHaveBeenCalledWith("auth_delete_account", { expectedUser: "user_1", erases: [garden.project, "b".repeat(32)] });
  });

  it("deletes nothing while it can't tell what would go, and checks again when asked", async () => {
    projects = () => { throw { kind: "account", message: "down" }; };
    click(await menu(), "Delete account");
    await settle();
    expect(dialog().querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true);
    expect(dialog().querySelector("[role=alert]")!.textContent).toContain("can't be deleted yet");
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
    projects = () => [garden];
    click(dialog(), "Check again");
    await settle();
    expect(dialog().textContent).toContain("3 other people lose it");
    agree();
    expect(confirmButton("Delete account permanently").disabled).toBe(false);
  });

  it("reads the list again, and asks again, when the projects changed meanwhile", async () => {
    click(await menu(), "Delete account");
    await settle();
    agree();
    projects = () => [garden];
    fail = { kind: "account", message: "Your projects changed since this opened, so nothing was deleted." };
    click(dialog(), "Delete account permanently");
    await settle();
    await settle();
    expect(dialog().textContent).toContain("nothing was deleted");
    expect(dialog().textContent).toContain("Garden");
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
  });

  it("saves a copy of a project, and says where, without deleting anything", async () => {
    projects = () => [garden];
    click(await menu(), "Delete account");
    await settle();
    click(dialog(), "Save a copy");
    await settle();
    await settle();
    const saved = app.call.mock.calls.find(([c]) => c === "auth_save_export")![1] as { name: string; text: string };
    expect(saved.name).toMatch(/^Garden \d{4}-\d\d-\d\d$/);
    expect(JSON.parse(saved.text).tasks).toEqual([{ id: "t-1", title: "Plant", comments: [] }]);
    expect(JSON.parse(saved.text).memories).toEqual([{ key: "water", text: "Water on Mondays" }]);
    // Memories are read before the log, so the event that saved each one is in the log read.
    const reads = app.call.mock.calls.filter(([c]) => c === "auth_project_read").map(([, a]) => (a as { part: string }).part);
    expect(reads.indexOf("memories")).toBeLessThan(reads.indexOf("events"));
    expect(dialog().querySelector(".lost-projects [role=status]")!.textContent).toBe(`Saved ${saved.name}.json to Downloads.`);
    expect(calls()).not.toContain("auth_delete_account");
  });

  it("offers both in the signed-in person's menu, and opening one changes nothing", async () => {
    const m = await menu();
    expect([...m.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Sign out", "Remove this Mac", "Delete account"]));
    click(m, "Delete account");
    expect(dialog().querySelector("h2")!.textContent).toBe("Delete your Yoke account?");
    click(dialog(), "Cancel");
    expect(signInOverlay()).toBeNull();
    expect(calls()).not.toContain("auth_delete_account");
    expect(personChip()).not.toBeNull();
  });

  it("deletes the account only after an explicit confirmation, for the person shown", async () => {
    click(await menu(), "Delete account");
    await settle();
    expect(dialog().textContent).toContain("can't be undone");
    expect(dialog().textContent).toContain("takes down any preview sites you published");
    expect(dialog().textContent).toContain("turns off links you shared to messages and tasks, except ones shared through Yoke's test server.");
    expect(dialog().textContent).toContain("Your projects and chats stay on this Mac");
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
    click(dialog(), "Delete account permanently");
    await settle();
    expect(calls()).not.toContain("auth_delete_account");
    agree();
    expect(confirmButton("Delete account permanently").disabled).toBe(false);
    click(dialog(), "Delete account permanently");
    await settle();
    expect(app.call).toHaveBeenCalledWith("auth_delete_account", { expectedUser: "user_1", erases: [] });
    expect(personChip()).toBeNull();
    expect(signInOverlay()).toBeNull();
  });

  it("refuses when a different person is signed in than the one the dialog opened for", async () => {
    click(await menu(), "Delete account");
    await settle();
    agree();
    who = BO;
    await loadPerson();
    expect(dialog().textContent).toContain("A different account is signed in now");
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
    click(dialog(), "Delete account permanently");
    await settle();
    expect(calls()).not.toContain("auth_delete_account");
  });

  it("says so when the person is signed out some other way while it is open", async () => {
    click(await menu(), "Remove this Mac");
    await settle();
    expect(dialog().textContent).not.toContain("signed out");
    who = null;
    await loadPerson();
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("You're signed out now, so there's nothing here to do. Close this.");
    expect(confirmButton("Remove this Mac").disabled).toBe(true);
  });

  it("shows a plain error on failure, never the raw upstream text, and stays signed in to retry", async () => {
    click(await menu(), "Delete account");
    await settle();
    agree();
    fail = { kind: "auth", message: "sign-in failed: relay answered 502 sk_live_upstream_body" };
    click(dialog(), "Delete account permanently");
    await settle();
    await settle();
    expect(dialog().textContent).toContain("Couldn't finish. Check your connection, then try again.");
    expect(dialog().textContent).not.toContain("sk_live");
    expect(personChip()).not.toBeNull();
    // The backend's own account words are shown as they are.
    fail = { kind: "account", message: "Yoke couldn't delete your Memory, so your account was kept. Try again." };
    agree();
    click(dialog(), "Delete account permanently");
    await settle();
    await settle();
    expect(dialog().textContent).toContain("so your account was kept");
    fail = null;
    agree();
    click(dialog(), "Delete account permanently");
    await settle();
    expect(personChip()).toBeNull();
  });

  it("after a deletion that signed out but failed locally, says only that, and can't run again", async () => {
    click(await menu(), "Delete account");
    await settle();
    agree();
    fail = { kind: "account", message: "Your account was deleted. Yoke couldn't remove your Memory files on this Mac. Try again." };
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "auth_person") return who;
      if (cmd === "auth_delete_account") {
        who = null;
        throw fail;
      }
      return null;
    });
    click(dialog(), "Delete account permanently");
    await settle();
    await settle();
    expect(dialog().textContent).toContain("Your account was deleted.");
    expect(dialog().textContent).not.toContain("A different account");
    expect(confirmButton("Delete account permanently").disabled).toBe(true);
    expect(personChip()).toBeNull();
  });

  it("removes this Mac without touching the account, and says other Macs stay signed in", async () => {
    click(await menu(), "Remove this Mac");
    await settle();
    expect(dialog().querySelector("h2")!.textContent).toBe("Remove this Mac?");
    // Not paired: nothing about pairing, and no Unpair.
    expect(dialog().textContent).not.toContain("paired");
    expect(buttons()).toEqual(["Close", "Cancel", "Remove this Mac"]);
    expect(dialog().textContent).toContain("other Macs you're signed in on stay signed in");
    expect(dialog().textContent).not.toContain("key");
    click(dialog(), "Remove this Mac");
    await settle();
    expect(app.call).toHaveBeenCalledWith("auth_remove_mac", { expectedUser: "user_1" });
    expect(calls()).not.toContain("auth_delete_account");
    expect(personChip()).toBeNull();
  });

  it("Delete account says it disconnects the Macs paired with the server", async () => {
    click(await menu(), "Delete account");
    expect(dialog().textContent).toContain("disconnects every Mac you paired with Yoke's server");
  });

  it("signs out at once when this Mac isn't paired", async () => {
    click(await menu(), "Sign out");
    await settle();
    expect(signInOverlay()).toBeNull();
    expect(calls()).toContain("node_paired");
    expect(app.call).toHaveBeenCalledWith("auth_sign_out", { expectedUser: "user_1" });
    expect(personChip()).toBeNull();
  });

  it("on a paired Mac, Sign out says it stays paired and unpairs first when asked", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    expect(dialog().querySelector("h2")!.textContent).toBe("Sign out?");
    expect(dialog().querySelector(".pairing")!.textContent).toBe("This Mac stays paired with Yoke's server after you sign out: its node stays connected whenever it runs and keeps receiving the projects it follows. Unpairing it later needs you signed in, so unpair it now if you don't want that.");
    expect(buttons()).toEqual(["Close", "Cancel", "Sign out", "Unpair and sign out"]);
    expect(calls()).not.toContain("auth_sign_out");
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(calls().filter((c) => c === "node_unpair" || c === "auth_sign_out")).toEqual(["node_unpair", "auth_sign_out"]);
    expect(app.call).toHaveBeenCalledWith("auth_sign_out", { expectedUser: "user_1" });
    expect(signInOverlay()).toBeNull();
    expect(personChip()).toBeNull();
  });

  it("on a paired Mac, plain Sign out leaves it paired", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    click(dialog(), "Sign out");
    await settle();
    expect(calls()).toContain("auth_sign_out");
    expect(calls()).not.toContain("node_unpair");
    expect(personChip()).toBeNull();
  });

  it("Cancel does neither", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    click(dialog(), "Cancel");
    expect(signInOverlay()).toBeNull();
    expect(calls()).not.toContain("node_unpair");
    expect(calls()).not.toContain("auth_sign_out");
    expect(personChip()).not.toBeNull();
  });

  it("an unpair that fails leaves the person signed in and says why", async () => {
    paired = true;
    unpairFail = { kind: "refused", message: "This Mac's Yoke node isn't running." };
    click(await menu(), "Sign out");
    await settle();
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("Couldn't unpair this Mac, so Yoke didn't sign you out. This Mac's Yoke node isn't running.");
    // The server may have unpaired it before the node failed, so it no longer says it's connected.
    expect(dialog().querySelector(".pairing")!.textContent).toBe("Yoke couldn't tell whether this Mac is paired with Yoke's server. If it is, it stays paired and connected after you sign out, and unpairing it later needs you signed in.");
    expect(calls()).not.toContain("auth_sign_out");
    expect(personChip()).not.toBeNull();
    expect(buttons()).toEqual(["Close", "Cancel", "Sign out", "Unpair and sign out"]);
    // Words that weren't written to be shown aren't.
    unpairFail = { kind: "refused", message: "This Mac's Yoke node refused: couldn't forget the pairing: Permission denied (os error 13)" };
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("Couldn't unpair this Mac, so Yoke didn't sign you out. Try again, and use Report a problem if it keeps happening.");
  });

  it("an unpair that fails because the session ended says so, and offers nothing more", async () => {
    paired = true;
    unpairFail = { kind: "invalid", message: "Sign up or log in to Yoke first, then try again." };
    click(await menu(), "Sign out");
    await settle();
    who = null;
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(personChip()).toBeNull();
    expect(confirmButton("Sign out").disabled).toBe(true);
    expect(confirmButton("Unpair and sign out").disabled).toBe(true);
  });

  it("never signs out someone who signed in while it unpaired", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    who = BO;
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(calls()).toContain("node_unpair");
    expect(calls()).not.toContain("auth_sign_out");
    expect(signedInPerson()?.user_id).toBe("user_2");
    expect(dialog().textContent).toContain("A different account is signed in now. Close this and try again.");
    expect(dialog().querySelector(".pairing")!.textContent).toBe("This Mac is unpaired now.");
  });

  it("signs out only the person it opened for, even when who is signed in can't be read again", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    // Bo signs in while it unpairs, and the window can't read who is signed in.
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === "node_unpair") who = BO;
      if (cmd === "auth_person") throw { kind: "unchecked", message: "Couldn't reach sign-in." };
      return answer(cmd, ...rest);
    });
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(who?.user_id).toBe("user_2");
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("A different account is signed in now. Close this and try again.");
  });

  it("an unpair that went through but a sign-out that didn't says both", async () => {
    paired = true;
    click(await menu(), "Sign out");
    await settle();
    fail = { kind: "account", message: "The Keychain kept your saved sign-in, so you're still signed in on this Mac. Try Sign out again." };
    click(dialog(), "Unpair and sign out");
    await settle();
    await settle();
    expect(dialog().querySelector(".pairing")!.textContent).toBe("This Mac is unpaired now.");
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("The Keychain kept your saved sign-in, so you're still signed in on this Mac. Try Sign out again.");
    expect(buttons()).toEqual(["Close", "Cancel", "Sign out"]);
    expect(personChip()).not.toBeNull();
  });

  it("when pairing can't be read, says only that it might be paired", async () => {
    paired = () => { throw { kind: "failed", message: "boom" }; };
    click(await menu(), "Sign out");
    await settle();
    expect(dialog().querySelector(".pairing")!.textContent).toBe("Yoke couldn't tell whether this Mac is paired with Yoke's server. If it is, it stays paired and connected after you sign out, and unpairing it later needs you signed in.");
    expect(buttons()).toEqual(["Close", "Cancel", "Sign out", "Unpair and sign out"]);
    paired = null;
    click(await menu(), "Remove this Mac");
    await settle();
    expect(dialog().querySelector(".pairing")!.textContent).toBe("Yoke couldn't tell whether this Mac is paired with Yoke's server. If it is, it stays paired and connected after you remove it, and unpairing it later needs you signed in.");
  });

  it("on a paired Mac, Remove this Mac says it stays paired and can unpair first", async () => {
    paired = true;
    click(await menu(), "Remove this Mac");
    // Nothing goes until it knows what to say.
    expect(dialog().querySelector(".pairing")!.textContent).toBe("Checking whether this Mac is paired with Yoke's server…");
    expect(confirmButton("Remove this Mac").disabled).toBe(true);
    await settle();
    expect(dialog().querySelector(".pairing")!.textContent).toContain("stays paired with Yoke's server after you remove it");
    expect(buttons()).toEqual(["Close", "Cancel", "Remove this Mac", "Unpair and remove"]);
    click(dialog(), "Unpair and remove");
    await settle();
    await settle();
    expect(calls().filter((c) => c === "node_unpair" || c === "auth_remove_mac")).toEqual(["node_unpair", "auth_remove_mac"]);
    expect(personChip()).toBeNull();
  });

  it("an unpair that fails keeps this Mac signed in on Remove too", async () => {
    paired = true;
    unpairFail = { kind: "stopped", message: "Everything is stopped. Resume to unpair this Mac." };
    click(await menu(), "Remove this Mac");
    await settle();
    click(dialog(), "Unpair and remove");
    await settle();
    await settle();
    expect(dialog().querySelector("[role=alert]")!.textContent).toBe("Couldn't unpair this Mac, so Yoke didn't remove it. Everything is stopped. Resume to unpair this Mac.");
    expect(calls()).not.toContain("auth_remove_mac");
    expect(personChip()).not.toBeNull();
  });
});

const { observeStop } = await import("./stopSignal");

describe("a saved sign-in that couldn't be checked", () => {
  const rowText = () => accountMenu().querySelector(".account-row")!.textContent;
  let reachable = false;
  const offline = () =>
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "auth_person") {
        if (!reachable) throw { kind: "unchecked", message: "Couldn't reach sign-in." };
        return ANA;
      }
      return null;
    });
  const asked = () => calls().filter((c) => c === "auth_person").length;

  beforeEach(() => {
    reachable = false;
    observeStop(false);
    resetSignIn();
    offline();
    app.call.mockClear();
  });

  it("is not shown as signed out, and is read again when the network comes back", async () => {
    await loadPerson();
    expect(signedInPerson()).toBeNull();
    expect(rowText()).toBe("Couldn't reach sign-in");
    expect(rowText()).not.toContain("Sign up or log in");
    reachable = true;
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(signedInPerson()?.user_id).toBe("user_1");
    expect(rowText()).toBe("AAna Lee");
  });

  it("the network coming back asks nothing while everything is stopped", async () => {
    await loadPerson();
    observeStop(true);
    reachable = true;
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(asked()).toBe(1);
    expect(signedInPerson()).toBeNull();
  });

  it("asks again on a timer, but not while everything is stopped", async () => {
    vi.useFakeTimers();
    try {
      await loadPerson();
      expect(asked()).toBe(1);
      observeStop(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked()).toBe(1);
      observeStop(false);
      reachable = true;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(asked()).toBe(2);
      expect(signedInPerson()?.user_id).toBe("user_1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks within seconds of Resume, however long everything was stopped", async () => {
    vi.useFakeTimers();
    try {
      await loadPerson();
      observeStop(true);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(asked()).toBe(1);
      observeStop(false);
      reachable = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks again before an action that needs sign-in, instead of starting a second sign-in", async () => {
    await loadPerson();
    reachable = true;
    const then = vi.fn();
    signedIn("share the Site project", then);
    await settle();
    expect(then).toHaveBeenCalledOnce();
    expect(signInOverlay()).toBeNull();
    expect(calls()).not.toContain("auth_sign_in");
  });

  it("offers Sign in for an action when the check still fails", async () => {
    await loadPerson();
    signedIn("share the Site project", () => {});
    await settle();
    expect(signInOverlay()!.querySelector("h2")!.textContent).toBe("Share the Site project");
  });

  it("clicking the row asks again", async () => {
    await loadPerson();
    reachable = true;
    accountMenu().querySelector<HTMLButtonElement>(".sign-in-unchecked")!.click();
    await settle();
    expect(signedInPerson()?.user_id).toBe("user_1");
  });

  it("a signed-out answer still says Sign up or log in", async () => {
    app.call.mockImplementation(async () => null);
    await loadPerson();
    expect(rowText()).toBe("Sign up or log in");
  });
});
