// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { askForNotifications, countedTitle, mayAskForNotifications, showBanner, showCount, type NotifyEnv } from "./attention";
import { BrowserStore } from "./store";
import { createGuestBridge } from "./tauri";

/** A browser's Notification at `permission`, keeping each one shown. */
function notifications(permission: string) {
  const shown: { title: string; options?: NotificationOptions; onclick: ((ev: Event) => unknown) | null; close: ReturnType<typeof vi.fn> }[] = [];
  class Fake {
    static permission = permission;
    static requestPermission = vi.fn(async () => (Fake.permission = "granted"));
    onclick: ((ev: Event) => unknown) | null = null;
    close = vi.fn();
    constructor(public title: string, public options?: NotificationOptions) {
      shown.push(this);
    }
  }
  const env: NotifyEnv = { Notification: Fake, focus: vi.fn() };
  return { env, shown, Fake };
}

const banner = { thread: "room-1", title: "Mock mentioned you · Arcanist", body: "@Kim can you check the build?", message: "m1#0" };

describe("a browser notification for the Mac's banner", () => {
  it("shows once allowed, and a click brings the tab forward and opens the message", () => {
    const { env, shown } = notifications("granted");
    const open = vi.fn();
    expect(showBanner(banner, open, env)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0].title).toBe(banner.title);
    expect(shown[0].options).toMatchObject({ body: banner.body, tag: "yoke-room-1" });
    shown[0].onclick!(new Event("click"));
    expect(env.focus).toHaveBeenCalled();
    expect(shown[0].close).toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith({ thread: "room-1", message: "m1#0" });
  });

  it("shows nothing before the person allowed them, or after they blocked them", () => {
    for (const permission of ["default", "denied"]) {
      const { env, shown } = notifications(permission);
      expect(showBanner(banner, vi.fn(), env)).toBe(false);
      expect(shown).toHaveLength(0);
    }
    expect(showBanner(banner, vi.fn(), { focus: vi.fn() })).toBe(false);
  });

  it("offers Turn on notifications only while the browser hasn't asked, and asking allows them", async () => {
    expect(mayAskForNotifications(notifications("denied").env)).toBe(false);
    expect(mayAskForNotifications(notifications("granted").env)).toBe(false);
    expect(mayAskForNotifications({ focus: vi.fn() })).toBe(false);
    const { env, Fake } = notifications("default");
    expect(mayAskForNotifications(env)).toBe(true);
    expect(await askForNotifications(env)).toBe("granted");
    expect(Fake.requestPermission).toHaveBeenCalledOnce();
    expect(mayAskForNotifications(env)).toBe(false);
  });
});

describe("the unread count in the browser", () => {
  it("puts the count in front of the tab's title and takes it off at none", () => {
    expect(countedTitle("Yoke", 3)).toBe("(3) Yoke");
    expect(countedTitle("(3) Yoke", 5)).toBe("(5) Yoke");
    expect(countedTitle("(5) Yoke", null)).toBe("Yoke");
    expect(countedTitle("(5) Yoke", 0)).toBe("Yoke");
  });

  it("badges an installed app's icon too", () => {
    const nav = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    const doc = { title: "Yoke" };
    showCount(2, { doc, nav });
    expect(doc.title).toBe("(2) Yoke");
    expect(nav.setAppBadge).toHaveBeenCalledWith(2);
    showCount(null, { doc, nav });
    expect(doc.title).toBe("Yoke");
    expect(nav.clearAppBadge).toHaveBeenCalled();
    showCount(1, { doc, nav: {} });
    expect(doc.title).toBe("(1) Yoke");
  });
});

describe("the web app's bridge", () => {
  async function bridge() {
    const store = await BrowserStore.open(new IDBFactory());
    await store.signIn({ sub: "kim", name: "Kim", signedIn: true });
    return createGuestBridge(store, { fetch, token: async () => "test", socket: () => ({}) as WebSocket,
      persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => "kim", "https://yoke.is", ["https://yoke.is"]);
  }

  it("shows the window's banner and opens its thread on a click, as the Mac app does", async () => {
    const { Fake, shown } = notifications("granted");
    vi.stubGlobal("Notification", Fake);
    try {
      const b = await bridge();
      const opened = vi.fn();
      await b.listen("attention://open", opened);
      await b.invoke("notify", banner);
      expect(shown.map((n) => n.title)).toEqual([banner.title]);
      shown[0].onclick!(new Event("click"));
      expect(opened).toHaveBeenCalledWith({ payload: { thread: "room-1", message: "m1#0" } });
      b.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts unread in the tab's title", async () => {
    document.title = "Yoke";
    const b = await bridge();
    await b.invoke("set_badge", { count: 4 });
    expect(document.title).toBe("(4) Yoke");
    await b.invoke("set_badge", { count: null });
    expect(document.title).toBe("Yoke");
    b.dispose();
  });
});
