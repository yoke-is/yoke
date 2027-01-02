// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installControlKeys } from "./controlKeys";

// The arrow keys are the app's shared handling of every menu.
installControlKeys();

const app = vi.hoisted(() => ({ render: vi.fn(), setMode: vi.fn(), state: { role: "host", selected: null as string | null } }));
vi.mock("../app", () => app);
const signin = vi.hoisted(() => ({
  person: null as null | { user_id: string; name: string; email: string; org: string | null; org_name: string | null },
  startSignIn: vi.fn(),
  askSignOut: vi.fn(),
  openAccount: vi.fn(),
}));
vi.mock("../signin", () => ({
  signedInPerson: () => signin.person,
  shownName: (p: { name: string }) => p.name,
  welcomeLine: () => null,
  clearWelcome: () => {},
  startSignIn: signin.startSignIn,
  askSignOut: signin.askSignOut,
  openAccount: signin.openAccount,
  signInUnchecked: () => false,
  recheckSignIn: () => {},
}));
const profile = vi.hoisted(() => ({ openProfile: vi.fn(), photo: null as string | null }));
vi.mock("../profile", () => ({ openProfile: profile.openProfile, ownPhoto: () => profile.photo }));
const updates = vi.hoisted(() => ({ ready: false }));
vi.mock("./versionLabel", () => ({
  updateMenuItems: () => [Object.assign(document.createElement("div"), { className: "menu-version", textContent: "Yoke v0.2.0" })],
  updateReady: () => updates.ready,
}));

const dialogs = vi.hoisted(() => ({ openMyMacs: vi.fn() }));
vi.mock("./dialogs", () => dialogs);
const usage = vi.hoisted(() => ({ view: null as null | { available: boolean }, openUsage: vi.fn() }));
vi.mock("../usage", () => ({ usageView: () => usage.view, openUsage: usage.openUsage }));
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("../platform", () => ({ get browserGuest() { return platform.browserGuest; } }));

const { accountMenu, escapeAccountMenu, resetAccountMenu } = await import("./accountMenu");
const { keepingFocus } = await import("../dom");

/** Draw the sidebar's account block into the page, as each render does: inside keepingFocus. */
const draw = () => {
  let el!: HTMLElement;
  keepingFocus(() => { el = accountMenu(); document.body.replaceChildren(el); });
  return el;
};
const labels = (el: ParentNode) => [...el.querySelectorAll(".account-menu > button, .account-menu > div > button")].map((b) => b.textContent);
const press = (el: ParentNode, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

describe("account menu", () => {
  beforeEach(() => {
    resetAccountMenu();
    vi.clearAllMocks();
    app.state.role = "host";
    app.state.selected = null;
    signin.person = null;
    profile.photo = null;
    updates.ready = false;
    platform.browserGuest = false;
    vi.unstubAllGlobals();
  });

  it("signed out, the row is Sign up or log in, and its caret still opens Settings and the version", () => {
    const el = draw();
    expect(el.querySelector(".account-menu")).toBeNull();
    press(el, "Sign up or log in");
    expect(signin.startSignIn).toHaveBeenCalled();
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    const open = draw();
    expect(open.querySelector(".account-more")!.getAttribute("aria-expanded")).toBe("true");
    expect(labels(open)).toEqual(["Settings"]);
    expect(open.querySelector(".menu-version")!.textContent).toBe("Yoke v0.2.0");
    expect(open.textContent).not.toContain("Sign out");
  });

  it("signed in, the row is the avatar and name; the menu leads with name and team, and hides account removal one click deeper", () => {
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: "org_1", org_name: "Yoke" };
    const row = draw().querySelector<HTMLButtonElement>(".account-row")!;
    expect(row.textContent).toBe("DDROdio");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    row.click();
    const open = draw();
    expect(labels(open)).toEqual(["DDROdioYoke", "Edit profile", "Settings", "Sign out"]);
    open.querySelector<HTMLButtonElement>(".menu-head")!.click();
    expect(labels(draw())).toEqual(["DDROdioYoke", "Remove this Mac", "Delete account", "Edit profile", "Settings", "Sign out"]);
    press(document.body, "Remove this Mac");
    expect(signin.openAccount).toHaveBeenCalledWith("remove", "u1");
    expect(draw().querySelector(".account-menu")).toBeNull();
  });

  it("Settings closes the menu and opens its page", () => {
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    press(draw(), "Settings");
    expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
    expect(draw().querySelector(".account-menu")).toBeNull();
  });

  it("a guest, who has no Settings, gets Anonymous usage in a copy of Yoke that shares it", () => {
    app.state.role = "guest";
    try {
      draw().querySelector<HTMLButtonElement>(".account-more")!.click();
      usage.view = { available: false };
      expect(labels(draw())).toEqual(["Send messages with ⌘Return", "Drag to capture"]);
      usage.view = { available: true };
      expect(labels(draw())).toEqual(["Send messages with ⌘Return", "Drag to capture", "Anonymous usage"]);
      press(draw(), "Anonymous usage");
      expect(usage.openUsage).toHaveBeenCalledOnce();
      expect(draw().querySelector(".account-menu")).toBeNull();
      app.state.role = "host";
      draw().querySelector<HTMLButtonElement>(".account-more")!.click();
      expect(labels(draw())).toEqual(["Settings"]);
    } finally {
      usage.view = null;
    }
  });

  it("Edit profile closes the menu and opens the dialog, for a guest too; the photo takes the letter's place in the row and the menu", () => {
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
    for (const role of ["host", "guest"]) {
      app.state.role = role;
      draw().querySelector<HTMLButtonElement>(".account-row")!.click();
      press(draw(), "Edit profile");
      expect(draw().querySelector(".account-menu")).toBeNull();
    }
    expect(profile.openProfile).toHaveBeenCalledTimes(2);
    profile.photo = "data:me";
    draw().querySelector<HTMLButtonElement>(".account-row")!.click();
    const open = draw();
    expect([...open.querySelectorAll(".avatar")].map((a) => [a.textContent, a.querySelector("img")!.getAttribute("src")])).toEqual([["", "data:me"], ["", "data:me"]]);
    expect(open.querySelector(".account-row")!.textContent).toBe("DROdio");
  });

  it("gives someone who only joined projects their Macs, which the host has in Settings and a browser has none of", () => {
    app.state.role = "guest";
    app.state.selected = "p";
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    press(draw(), "Your Macs");
    expect(dialogs.openMyMacs).toHaveBeenCalledOnce();
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    platform.browserGuest = true;
    expect(labels(draw())).not.toContain("Your Macs");
    platform.browserGuest = false;
    app.state.role = "host";
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    expect(labels(draw())).toEqual(["Settings"]);
  });

  it("the web app offers Turn on notifications until the browser has asked; the Mac app never does", async () => {
    app.state.role = "guest";
    const browser = { permission: "default", requestPermission: vi.fn(async () => (browser.permission = "granted")) };
    vi.stubGlobal("Notification", browser);
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    expect(labels(draw())).toEqual(["Send messages with ⌘Return", "Drag to capture"]);
    platform.browserGuest = true;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    expect(labels(draw())).toEqual(["Send messages with Ctrl+Return", "Turn on notifications"]);
    // Before a project is open the web app is no one's guest yet, and has no Settings either.
    app.state.role = "host";
    expect(labels(draw())).toEqual(["Send messages with Ctrl+Return", "Turn on notifications"]);
    app.state.role = "guest";
    expect(draw().querySelector(".account-more")!.getAttribute("aria-label")).toBe("More");
    press(draw(), "Turn on notifications");
    expect(browser.requestPermission).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
    // Signed out there, the key that sends is no reason for a menu: there is no box to send from.
    expect(draw().querySelector(".account-more")).toBeNull();
    browser.permission = "denied";
    expect(draw().querySelector(".account-more")).toBeNull();
  });

  it("a menu left with nothing in it closes, and doesn't come back by itself", () => {
    app.state.role = "guest";
    platform.browserGuest = true;
    vi.stubGlobal("Notification", { permission: "granted" });
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
    draw().querySelector<HTMLButtonElement>(".account-row")!.click();
    // Signed in, the caret and Sign out stay when there are no notifications left to offer.
    expect(labels(draw())).toContain("Sign out");
    const person = signin.person;
    signin.person = null;
    expect(draw().querySelector(".account-menu, .account-more")).toBeNull();
    expect(escapeAccountMenu()).toBe(false);
    signin.person = person;
    expect(draw().querySelector(".account-menu")).toBeNull();
  });

  it("when the menu empties, focus goes to the sign-in button, from the caret or from inside the open menu", () => {
    app.state.role = "guest";
    platform.browserGuest = true;
    const browser = { permission: "default" };
    vi.stubGlobal("Notification", browser);
    for (const from of [".account-more", ".account-menu .item"]) {
      browser.permission = "default";
      if (!draw().querySelector(".account-menu")) document.querySelector<HTMLButtonElement>(".account-more")!.click();
      draw();
      document.querySelector<HTMLElement>(from)!.focus();
      expect(document.activeElement!.matches(from)).toBe(true);
      browser.permission = "granted";
      draw();
      expect(document.querySelector(".account-menu, .account-more")).toBeNull();
      expect(document.activeElement).toBe(document.querySelector(".account button.sign-in"));
    }
  });

  it("a guest gets no Settings, and picks the key that sends here", () => {
    app.state.role = "guest";
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    expect(labels(draw())).toEqual(["Send messages with ⌘Return", "Drag to capture"]);
    const tick = () => draw().querySelector<HTMLElement>("[role=menuitemcheckbox]")!;
    expect(tick().getAttribute("aria-checked")).toBe("false");
    tick().click();
    expect(tick().getAttribute("aria-checked")).toBe("true");
    tick().click();
    expect(tick().getAttribute("aria-checked")).toBe("false");
    expect(draw().querySelector(".menu-version")).not.toBeNull();
  });

  it("closes on Escape and once a click outside is done, not on a press inside", async () => {
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    const inside = draw().querySelector(".menu-version")!;
    inside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    inside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await new Promise((done) => setTimeout(done));
    expect(draw().querySelector(".account-menu")).not.toBeNull();
    const outside = document.createElement("main");
    document.body.append(outside);
    app.render.mockClear();
    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    // Still open until the click lands: closing on the press redraws the page under it.
    expect(document.querySelector(".account-menu")).not.toBeNull();
    expect(app.render).not.toHaveBeenCalled();
    outside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await new Promise((done) => setTimeout(done));
    expect(draw().querySelector(".account-menu")).toBeNull();
    expect(escapeAccountMenu()).toBe(false);
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    expect(escapeAccountMenu()).toBe(true);
    expect(draw().querySelector(".account-menu")).toBeNull();
  });

  it("moves focus into the menu on open, steps with the arrow keys, and returns focus to the row on Escape", () => {
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
    // The app redraws on render(); here each render puts the new block in the page.
    app.render.mockImplementation(() => void draw());
    try {
      draw().querySelector<HTMLButtonElement>(".account-row")!.click();
      const focused = () => document.activeElement?.textContent;
      expect(focused()).toBe("DDROdiod@example.com");
      const key = (k: string) => document.querySelector(".account-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      key("ArrowDown");
      expect(focused()).toBe("Edit profile");
      key("ArrowUp");
      key("ArrowUp");
      expect(focused()).toBe("Sign out");
      key("ArrowDown");
      expect(focused()).toBe("DDROdiod@example.com");
      expect(escapeAccountMenu()).toBe(true);
      expect(document.activeElement?.className).toBe("account-row");
    } finally { app.render.mockReset(); }
  });

  it("keeps focus on the item that had it when a render rebuilds the menu, and arrows still step", async () => {
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
    app.render.mockImplementation(() => void draw());
    try {
      draw().querySelector<HTMLButtonElement>(".account-row")!.click();
      // The name row unfolds its own actions with a render; focus stays on it.
      (document.activeElement as HTMLElement).click();
      await Promise.resolve();
      expect(document.activeElement?.classList.contains("menu-head")).toBe(true);
      document.querySelector(".account-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.activeElement?.textContent).toBe("Remove this Mac");
    } finally { app.render.mockReset(); }
  });

  it("keeps focus on Settings when sign-in finishes while the menu is open and adds the name row above it", async () => {
    signin.person = null;
    app.render.mockImplementation(() => void draw());
    try {
      draw().querySelector<HTMLButtonElement>(".account-more")!.click();
      const settings = [...document.querySelectorAll<HTMLElement>(".account-menu .item")].find((b) => b.textContent === "Settings")!;
      settings.focus();
      let finish!: () => void;
      const signedIn = new Promise<void>((r) => (finish = r)).then(() => {
        signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
        app.render();
      });
      finish();
      await signedIn;
      await Promise.resolve();
      expect(document.querySelector(".account-menu .menu-head")).not.toBeNull();
      expect(document.activeElement).not.toBe(settings);
      expect(document.activeElement?.textContent).toBe("Settings");
    } finally { app.render.mockReset(); }
  });

  it("moves focus to the menu itself when the item that had it is gone after a redraw", async () => {
    signin.person = { user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null };
    app.render.mockImplementation(() => void draw());
    try {
      draw().querySelector<HTMLButtonElement>(".account-row")!.click();
      [...document.querySelectorAll<HTMLElement>(".account-menu .item")].find((b) => b.textContent === "Sign out")!.focus();
      signin.person = null;
      app.render();
      await Promise.resolve();
      expect(labels(document)).not.toContain("Sign out");
      const menu = document.querySelector(".account-menu")!;
      expect(document.activeElement).toBe(menu);
      menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.activeElement?.textContent).toBe("Settings");
    } finally { app.render.mockReset(); }
  });

  it("a press outside that ends without a click, or a key's click after it, leaves the menu open; a right-click or Ctrl-click outside closes it", async () => {
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    const outside = document.createElement("main");
    document.body.append(outside);
    const tick = () => new Promise((done) => setTimeout(done));
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    outside.dispatchEvent(new Event("pointercancel", { bubbles: true }));
    outside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await tick();
    expect(draw().querySelector(".account-menu")).not.toBeNull();
    document.body.append(outside);
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    outside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await tick();
    expect(draw().querySelector(".account-menu")).not.toBeNull();
    document.body.append(outside);
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
    outside.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    await tick();
    expect(draw().querySelector(".account-menu")).toBeNull();
    // Ctrl-click is a context menu on the Mac and a plain click elsewhere: either way it closes
    // once the press has ended, never on the press itself.
    for (const end of ["contextmenu", "click"]) {
      draw().querySelector<HTMLButtonElement>(".account-more")!.click();
      document.body.append(outside);
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: true }));
      expect(draw().querySelector(".account-menu")).not.toBeNull();
      document.body.append(outside);
      outside.dispatchEvent(new MouseEvent(end, { bubbles: true, ctrlKey: true, detail: 1 }));
      await tick();
      expect(draw().querySelector(".account-menu"), end).toBeNull();
    }
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    document.body.append(outside);
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 1 }));
    outside.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1, detail: 1 }));
    await tick();
    expect(draw().querySelector(".account-menu"), "middle click").toBeNull();
  });
  it("a click outside that closed the menu doesn't close it again once it is reopened", async () => {
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    const outside = document.createElement("main");
    document.body.append(outside);
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    outside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(escapeAccountMenu()).toBe(true);
    draw().querySelector<HTMLButtonElement>(".account-more")!.click();
    await new Promise((done) => setTimeout(done));
    expect(draw().querySelector(".account-menu")).not.toBeNull();
  });
  it("signed out, Escape returns focus to the caret; a click outside leaves focus where it landed", async () => {
    app.render.mockImplementation(() => void draw());
    try {
      draw().querySelector<HTMLButtonElement>(".account-more")!.click();
      expect(document.activeElement?.textContent).toBe("Settings");
      expect(escapeAccountMenu()).toBe(true);
      expect(document.activeElement?.classList.contains("account-more")).toBe(true);
      document.querySelector<HTMLButtonElement>(".account-more")!.click();
      const outside = document.createElement("main");
      document.body.append(outside);
      outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      outside.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      await new Promise((done) => setTimeout(done));
      expect(document.querySelector(".account-menu")).toBeNull();
      expect(document.activeElement?.closest(".account")).toBeNull();
    } finally { app.render.mockReset(); }
  });

  it("takes a whole character for the avatar, so an emoji name isn't cut in half", () => {
    signin.person = { user_id: "u1", name: "🦊 Fox", email: "f@example.com", org: null, org_name: null };
    expect(draw().querySelector(".avatar")!.textContent).toBe("🦊");
    signin.person = { ...signin.person, name: "👨‍👩‍👧 Family" };
    expect(draw().querySelector(".avatar")!.textContent).toBe("👨‍👩‍👧");
  });

  it("marks the row while an update is ready", () => {
    expect(draw().querySelector(".update-dot")).toBeNull();
    updates.ready = true;
    expect(draw().querySelector(".update-dot")!.getAttribute("aria-label")).toBe("Update ready");
  });

  it("a guest's window can turn drag to capture off and on, since it has no Settings; a host's and the web app's don't offer it", async () => {
    const { dragCaptureOn } = await import("../drag/capturePreference");
    const open = () => { resetAccountMenu(); draw().querySelector<HTMLElement>(".account-more, .account-row[aria-haspopup]")!.click(); return draw(); };
    const drags = (el: ParentNode) => [...el.querySelectorAll(".account-menu .item")].filter((b) => /drag to capture/i.test(b.textContent!));
    const shown = () => drags(document).map((b) => [b.textContent, b.getAttribute("role"), b.getAttribute("aria-checked"), !!b.querySelector(".tick svg")]);
    signin.person = { user_id: "u", name: "Ana", email: "a@example.com", org: null, org_name: null };
    expect(drags(open())).toEqual([]);
    app.state.role = "guest";
    open();
    // Each press leaves the menu open.
    for (const on of [true, false, true]) {
      expect(shown()).toEqual([["Drag to capture", "menuitemcheckbox", String(on), on]]);
      expect(dragCaptureOn()).toBe(on);
      press(document, "Drag to capture");
      draw();
    }
    platform.browserGuest = true;
    expect(drags(open())).toEqual([]);
  });
});
