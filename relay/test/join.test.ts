import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { JOIN_HTML, joinPage } from "../src/join";

const ROOM = "0123456789abcdef0123456789abcdef";

function fakeWindow(url: string, navigator?: { userAgent: string; maxTouchPoints: number }) {
  const u = new URL(url);
  const els: Record<string, EventTarget & { hidden: boolean; href: string; className: string; textContent: string; moved?: unknown[]; after(node: unknown): void }> = {};
  for (const id of ["invite", "missing", "open", "mac", "download", "name", "mark", "invitation", "mac-status"])
    els[id] = Object.assign(new EventTarget(), { hidden: ["invite", "missing", "download", "mark"].includes(id), href: "#", className: { open: "button", mac: "mac", download: "mac" }[id] ?? "", textContent: "", after(node: unknown) { (this as { moved?: unknown[] }).moved = [...((this as { moved?: unknown[] }).moved ?? []), node]; } });
  const replaced: string[] = [];
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    focused: true,
    hasFocus() { return this.focused; },
    getElementById: (id: string) => els[id] ?? null,
  });
  const w = Object.assign(new EventTarget(), {
    location: { hash: u.hash, pathname: u.pathname, origin: u.origin },
    history: { replaceState: (_: unknown, __: string, to: string) => replaced.push(to) },
    document,
    setTimeout,
    clearTimeout,
    ...(navigator ? { navigator } : {}),
  });
  return { w, els, replaced };
}

describe("join page", () => {
  it("keeps Mac as the primary action until the invitation relay's web app is ready", () => {
    const staging = "https://relay-staging.yoke.is";
    for (const webRelay of ["", "https://yoke.is"]) {
      const { w, els } = fakeWindow(`${staging}/join/${ROOM}#k=KEY&i=INV&r=viewer`);
      joinPage(w, webRelay, "https://app.yoke.is");
      expect(els.open.hidden).toBe(true);
      expect(els.mac).toMatchObject({ className: "button", href: `yoke://join/${ROOM}#k=KEY&i=INV&r=viewer&relay=${staging}` });
      expect(els.download.hidden).toBe(false);
    }
  });

  it("hands the unchanged role-bearing fragment to the browser on the matching relay", () => {
    for (const [relay, app] of [["https://yoke.is", "https://app.yoke.is"], ["https://relay-staging.yoke.is", "https://app-staging.yoke.is"]]) {
      const fragment = "k=KEY&i=INV&n=Arcanist&r=viewer&b=task";
      const { w, els, replaced } = fakeWindow(`${relay}/join/${ROOM}#${fragment}`);
      joinPage(w, relay, app);
      expect(els.open.href).toBe(`${app}/join/${ROOM}#${fragment}&relay=${relay}`);
      expect(els.mac.href).toBe(`yoke://join/${ROOM}#${fragment}&relay=${relay}`);
      expect(els.download.hidden).toBe(true);
      expect(replaced).toEqual([`/join/${ROOM}`]);
    }
  });

  it.each([
    [undefined, "", ""],
    ['https://untrusted.example/"', "", ""],
    ["https://yoke.is", "https://yoke.is", "https://app.yoke.is"],
    ["https://relay-staging.yoke.is", "https://relay-staging.yoke.is", "https://app-staging.yoke.is"],
  ])("serves only a configured official browser destination (%s)", async (webRelay, relay, app) => {
    const res = await worker.fetch(new Request(`https://yoke.is/join/${ROOM}`), { ...env as Env, WEB_JOIN_RELAY: webRelay });
    expect(await res.text()).toContain(`data-web-join-relay="${relay}" data-web-join-app="${app}"`);
  });

  it("offers the existing staging shell for yoke.is invites when opted in", async () => {
    const production = "https://yoke.is";
    const staging = "https://relay-staging.yoke.is";
    const app = "https://app-staging.yoke.is";
    const url = `${production}/join/${ROOM}`;
    const configured = { ...env as Env, WEB_JOIN_RELAY: undefined, WEB_STAGING_INVITES: "true" };
    const page = await worker.fetch(new Request(url), configured);
    const html = await page.text();
    const [, webRelay, webApp] = html.match(/data-web-join-relay="([^"]*)" data-web-join-app="([^"]*)"/)!;
    expect([webRelay, webApp]).toEqual([staging, app]);
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'none'");

    const fragment = `k=KEY&i=INV&relay=${staging}&r=viewer`;
    const releasedLink = fakeWindow(`${url}#${fragment}`);
    joinPage(releasedLink.w, webRelay, webApp);
    expect(releasedLink.els.open).toMatchObject({ hidden: false, href: `${app}/join/${ROOM}#${fragment}` });
    expect(releasedLink.els.mac.href).toBe(`yoke://join/${ROOM}#${fragment}`);
    expect(releasedLink.replaced).toEqual([`/join/${ROOM}`]);
    const single = fakeWindow(`${url}#w=TOKEN&i=INV&relay=${staging}`);
    joinPage(single.w, webRelay, webApp);
    expect(single.els.open).toMatchObject({ hidden: false, href: `${app}/join/${ROOM}#w=TOKEN&i=INV&relay=${staging}` });
    for (const otherFragment of ["k=KEY&i=INV", `k=KEY&i=INV&relay=${staging}.example`, `w=TOKEN&i=INV&relay=${staging}.example`]) {
      const other = fakeWindow(`${url}#${otherFragment}`);
      joinPage(other.w, webRelay, webApp);
      expect(other.els.open.hidden).toBe(true);
    }
  });

  it("keeps the staged invite option scoped to yoke.is and respects the configured browser relay", async () => {
    const production = "https://yoke.is";
    const staging = "https://relay-staging.yoke.is";
    const configured = { ...env as Env, WEB_JOIN_RELAY: undefined, WEB_STAGING_INVITES: "true" };
    const offHost = await worker.fetch(new Request(`${staging}/join/${ROOM}`), configured);
    expect(await offHost.text()).toContain('data-web-join-app=""');
    const off = await worker.fetch(new Request(`${production}/join/${ROOM}`), { ...configured, WEB_STAGING_INVITES: undefined });
    expect(await off.text()).toContain('data-web-join-app=""');
    const explicitlyProduction = await worker.fetch(new Request(`${production}/join/${ROOM}`), { ...configured, WEB_JOIN_RELAY: production });
    expect(await explicitlyProduction.text()).toContain('data-web-join-app="https://app.yoke.is"');
  });

  it("serves the staging browser destination with no outside scripts, no analytics and no network access", async () => {
    const res = await SELF.fetch(`https://relay-staging.yoke.is/join/${ROOM}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toMatch(/<script[^>]+src/i);
    expect(html).not.toMatch(/posthog|\/ph\/|analytics|gtag/i);
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'$|script-src 'sha256-[A-Za-z0-9+/=]+';/);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    // The CSP hash is the hash of the one inline script, so that script (and only it) runs.
    const inline = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inline));
    expect(csp).toContain(`'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`);
    expect(inline).toContain(joinPage.toString());
    expect(html).toContain('data-web-join-relay="https://relay-staging.yoke.is" data-web-join-app="https://app-staging.yoke.is"');
  });

  it("404s anything that isn't a room id", async () => {
    expect((await SELF.fetch("https://yoke.is/join/nope")).status).toBe(404);
    expect((await SELF.fetch("https://yoke.is/join/")).status).toBe(404);
    for (const path of [
      ROOM.toUpperCase(),
      `${ROOM}//`,
      `arcanist/admin/${ROOM}`,
      `arcanist/viewer/nope`,
      `arcanist%2Fother/viewer/${ROOM}`,
      `arcanist%2Eother/viewer/${ROOM}`,
      `broken%FF/viewer/${ROOM}`,
      `${"a".repeat(481)}/viewer/${ROOM}`,
    ]) expect((await SELF.fetch(`https://yoke.is/join/${path}`)).status, path).toBe(404);
  });

  it("serves readable paths and gives both apps the compatible link", async () => {
    const relay = "https://relay-staging.yoke.is";
    const app = "https://app-staging.yoke.is";
    const path = `/join/%43af%C3%A9-Tools/viewer/${ROOM}`;
    const res = await SELF.fetch(`${relay}${path}`);
    expect(res.status).toBe(200);
    const frag = "k=KEY&i=INV&r=owner&n=Actual%20project";
    const { w, els, replaced } = fakeWindow(`${relay}${path}#${frag}`);
    joinPage(w, relay, app);
    expect(replaced).toEqual([path]);
    expect(els.mac.href).toBe(`yoke://join/${ROOM}#${frag}&relay=${relay}`);
    expect(els.open.href).toBe(`${app}/join/${ROOM}#${frag}&relay=${relay}`);
    expect(els.name.textContent).toBe("Actual project");
    expect(els.invitation.textContent).toBe("You're invited to collaborate on");
  });

  it.each(["", "&relay=https://relay-staging.yoke.is"])("hands compact links to older apps (override: %s)", async (override) => {
    const origin = "https://yoke.is";
    const relay = override ? "https://relay-staging.yoke.is" : origin;
    const app = "https://app.yoke.is";
    const path = `/join/caf%C3%A9-tools/editor/${ROOM}`;
    expect((await SELF.fetch(`${origin}${path}`)).status).toBe(200);
    const frag = `k=KEY&i=INV${override}`;
    const { w, els, replaced } = fakeWindow(`${origin}${path}#${frag}`);
    joinPage(w, relay, app);
    const handoff = `k=KEY&i=INV&relay=${relay}&r=collaborator&n=caf%C3%A9%20tools`;
    expect(replaced).toEqual([path]);
    expect(els.mac.href).toBe(`yoke://join/${ROOM}#${handoff}`);
    expect(els.open.href).toBe(`${app}/join/${ROOM}#${handoff}`);
    expect(els.name.textContent).toBe("café tools");
    expect(els.invitation.textContent).toBe("You're invited to collaborate on");
  });

  it("keeps Yoke for Mac the main button for a single-use invite opened on a Mac", () => {
    const mac = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15", maxTouchPoints: 0 };
    const iphone = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148", maxTouchPoints: 5 };
    // iPadOS Safari reports a Mac, but a Mac has no touch points.
    const ipad = { ...mac, maxTouchPoints: 5 };
    const page = (hash: string, nav?: typeof mac) => {
      const f = fakeWindow(`https://yoke.is/join/${ROOM}#${hash}`, nav);
      joinPage(f.w, "https://yoke.is", "https://app.yoke.is");
      return f.els;
    };
    // The browser would spend a single-use invite that the Mac app on this computer could use.
    const onMac = page("i=INV&w=TOKEN", mac);
    expect(onMac.mac.className).toBe("button");
    expect(onMac.open.className).toBe("mac");
    expect(onMac.open.hidden).toBe(false);
    expect(onMac.download.hidden).toBe(false);
    // Yoke for Mac may not be installed yet: the download is offered under it.
    expect(onMac.download.className).toBe("mac");
    // The smaller browser link goes under the main button.
    expect(onMac.mac.moved).toEqual([onMac.open]);
    for (const nav of [iphone, ipad, undefined]) {
      const phone = page("i=INV&w=TOKEN", nav);
      expect(phone.mac.className).toBe("mac");
      expect(phone.open.className).toBe("button");
      expect(phone.open.hidden).toBe(false);
      expect(phone.download.hidden).toBe(true);
      expect(phone.mac.moved).toBeUndefined();
    }
    // A reusable link isn't spent, so the browser stays first on a Mac too.
    const reusable = page("k=KEY&i=INV", mac);
    expect(reusable.mac.className).toBe("mac");
    expect(reusable.open.className).toBe("button");
    expect(reusable.mac.moved).toBeUndefined();
  });

  it("reads the fragment once, clears it, and hands it to the app", () => {
    const { w, els, replaced } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV`);
    joinPage(w);
    expect(replaced).toEqual([`/join/${ROOM}`]);
    expect(els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://yoke.is`);
    expect(els.invite.hidden).toBe(false);
    expect(els.missing.hidden).toBe(true);
    // A single-use invite carries a token in place of the room key, which the browser app asks
    // the host for, so on a phone, with no Mac app to open, it still has a way in.
    const single = fakeWindow(`https://yoke.is/join/${ROOM}#i=INV&w=TOKEN`);
    joinPage(single.w, "https://yoke.is", "https://app.yoke.is");
    expect(single.els.open).toMatchObject({ hidden: false, href: `https://app.yoke.is/join/${ROOM}#i=INV&w=TOKEN&relay=https://yoke.is` });
    expect(single.els.mac.href).toBe(`yoke://join/${ROOM}#i=INV&w=TOKEN&relay=https://yoke.is`);
    expect(single.els.mac.className).not.toBe("button");
    expect(single.els.download.hidden).toBe(true);
    expect(single.els.missing.hidden).toBe(true);
  });

  it("tells the app which relay the room is on: the link's own, else this page's", () => {
    const named = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is&n=S`);
    joinPage(named.w);
    expect(named.els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is&n=S`);
    const old = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV`);
    joinPage(old.w);
    expect(old.els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is`);
    // A role (`r=`) is not a relay: the page still adds its own, and keeps the link's.
    const role = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV&r=viewer`);
    joinPage(role.w);
    expect(role.els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&r=viewer&relay=https://relay-staging.yoke.is`);
    const both = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&r=owner&relay=https://relay-staging.yoke.is`);
    joinPage(both.w);
    expect(both.els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&r=owner&relay=https://relay-staging.yoke.is`);
    const empty = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV&relay=`);
    joinPage(empty.w);
    expect(empty.els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=&relay=https://relay-staging.yoke.is`);
  });

  it("keeps an explicit staging relay unchanged while choosing its matching web app", () => {
    const fragment = "k=KEY&i=INV&r=viewer&relay=HTTPS://RELAY-STAGING.YOKE.IS/";
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#${fragment}`);
    joinPage(w, "https://relay-staging.yoke.is", "https://app-staging.yoke.is");
    expect(els.open.href).toBe(`https://app-staging.yoke.is/join/${ROOM}#${fragment}`);
  });

  it.each(["https://custom.example", "https%3A%2F%2Frelay-staging.yoke.is", "https://relay-staging.yoke.is:443", "https://relay-staging.yoke.is/path"])("keeps an unsupported relay on the existing Mac path: %s", relay => {
    const fragment = `k=KEY&i=INV&r=viewer&relay=${relay}`;
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#${fragment}`);
    joinPage(w, "https://yoke.is", "https://app.yoke.is");
    expect(els.open.hidden).toBe(true);
    expect(els.open.href).toBe("#");
    expect(els.mac.hidden).toBe(false);
    expect(els.mac.href).toBe(`yoke://join/${ROOM}#${fragment}`);
  });

  it("names the project from the link, as plain text, with its first letter as the icon", () => {
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=Site%20%3Cb%3Ehost%3C%2Fb%3E&b=yoke-1`);
    joinPage(w);
    expect(els.name.textContent).toBe("Site <b>host</b>");
    expect(els.mark.textContent).toBe("S");
    expect(els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&n=Site%20%3Cb%3Ehost%3C%2Fb%3E&b=yoke-1&relay=https://yoke.is`);
  });

  it("falls back to 'a Yoke project' when the link has no name or a broken one", () => {
    for (const n of ["", "&n=", "&n=%E0%A4%A", "&n=A%+1B", "&n=%0A%20%09", "&n=%E2%80%8B%EF%BB%BF", "&n=%E2%80%AE", "&n=%F3%A0%81%81", "&n=%E1%9E%B4", "&n=%E2%80%8D%EF%B8%8F"]) {
      const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV${n}`);
      joinPage(w);
      expect(els.name.textContent).toBe("a Yoke project");
      expect(els.mark.hidden).toBe(true);
      expect(els.invite.hidden).toBe(false);
    }
  });

  it("drops bidi overrides and zero-width spaces inside a name, as the app does", () => {
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=S%E2%80%8Ba%E2%80%AEm`);
    joinPage(w);
    expect(els.name.textContent).toBe("Sam");
  });

  it("keeps joiners, so an emoji sequence stays whole in the name and the icon", () => {
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=${encodeURIComponent("👩‍💻 Sam")}`);
    joinPage(w);
    expect(els.name.textContent).toBe("👩‍💻 Sam");
    expect(els.mark.textContent).toBe("👩‍💻");
  });

  it("skips a leading joiner or selector for the icon, and caps by whole characters", () => {
    for (const lead of ["%E2%80%8D", "%EF%B8%8F"]) {
      const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=${lead}Sam`);
      joinPage(w);
      expect(els.mark.textContent).toBe("S");
      expect(els.name.textContent).toBe("Sam");
    }
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=${encodeURIComponent("x".repeat(39) + "👩‍💻👩‍💻")}`);
    joinPage(w);
    expect(els.name.textContent).toBe("x".repeat(39) + "👩‍💻");
  });

  it("caps a long name and keeps emoji whole in the icon", () => {
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=${encodeURIComponent("🚀" + "x".repeat(80))}`);
    joinPage(w);
    expect(Array.from(els.name.textContent)).toHaveLength(40);
    expect(els.mark.textContent).toBe("🚀");
    expect(els.mark.hidden).toBe(false);
  });

  it("names collaboration or viewing from the link's role hint", () => {
    for (const [role, wording] of [["owner", "collaborate on"], ["lead", "collaborate on"], ["collaborator", "collaborate on"], ["viewer", "view"], ["", "join"], ["unknown", "join"]]) {
      const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=Arcanist&r=${role}`);
      joinPage(w, "https://yoke.is", "https://app.yoke.is");
      expect(els.invitation.textContent).toBe(`You're invited to ${wording}`);
      expect(els.name.textContent).toBe("Arcanist");
      expect(`${els.invitation.textContent} ${els.name.textContent}`).toBe(`You're invited to ${wording} Arcanist`);
      expect(els.open.href).toContain(`&r=${role}`);
    }
  });

  it("offers an installer text link alongside the browser and Mac opening actions", () => {
    expect(JOIN_HTML).toContain("You're invited to join");
    expect(JOIN_HTML).toContain("Open in Yoke");
    expect(JOIN_HTML).toContain('class="mac" id="download" href="https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg" hidden>Download Yoke for Mac');
    expect(JOIN_HTML).toContain('class="button" id="open"');
    expect(JOIN_HTML).toContain('class="mac" id="mac"');
    expect(JOIN_HTML).toContain("Open in browser");
    expect(JOIN_HTML).not.toMatch(/does nothing|Join with a link|Paste this link|id="link"/);
    const shown = JOIN_HTML.replace(/<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>/g, "");
    expect(shown).not.toMatch(/\broom\b/i);
  });

  it("says the link is incomplete when the fragment is missing or partial, and still clears it", () => {
    for (const hash of ["", "#k=KEY", "#w=TOKEN", "#i=INV"]) {
      const { w, els, replaced } = fakeWindow(`https://yoke.is/join/${ROOM}${hash}`);
      joinPage(w);
      expect(replaced).toEqual(hash ? [`/join/${ROOM}`] : []);
      expect(els.missing.hidden).toBe(false);
      expect(els.invite.hidden).toBe(true);
      expect(els.open.href).toBe("#");
      expect(els.download.hidden).toBe(false);
    }
  });
});

describe("Mac launch fallback", () => {
  const relay = "https://relay-staging.yoke.is";
  const app = "https://app-staging.yoke.is";
  const invite = `${relay}/join/${ROOM}#k=KEY&i=INV`;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([true, false])("offers the available next step after two seconds (browser: %s)", (browser) => {
    const { w, els } = fakeWindow(invite);
    joinPage(w, browser ? relay : "", browser ? app : "");
    els.mac.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(1999);
    expect(els["mac-status"].textContent).toBe("");
    vi.advanceTimersByTime(1);
    expect(els["mac-status"].textContent).toBe(browser
      ? "Yoke for Mac didn’t open? Join in your browser."
      : "Yoke for Mac didn’t open? Download it, then open this invite again.");
    expect(els.open.hidden).toBe(!browser);
    expect(els.download.hidden).toBe(browser);
    if (!browser) expect(els.download.className).toBe("button");
  });

  it("on a Mac, a single-use invite offers the download and the browser without saying the app failed", () => {
    const mac = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 };
    const { w, els } = fakeWindow(`${relay}/join/${ROOM}#w=TOKEN&i=INV`, mac);
    joinPage(w, relay, app);
    expect(els.download.hidden).toBe(false);
    els.mac.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(2000);
    expect(els["mac-status"].textContent).toBe("If Yoke for Mac didn’t open, download it and open this invite again, or join in your browser.");
    expect(els.download.className).toBe("button");
    expect(els.mac.className).toBe("mac");
    expect(els.open.hidden).toBe(false);
    expect(els.open.className).toBe("mac");
    els.mac.dispatchEvent(new Event("click"));
    expect(els["mac-status"].textContent).toBe("");
    expect(els.mac.className).toBe("button");
  });

  it.each(["visibilitychange", "pagehide"])("cancels a launch attempt on %s", (event) => {
    const { w, els } = fakeWindow(invite);
    joinPage(w);
    els.mac.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(1000);
    if (event === "visibilitychange") {
      w.document.hidden = true;
      w.document.dispatchEvent(new Event(event));
      w.document.hidden = false;
    } else w.dispatchEvent(new Event(event));
    vi.advanceTimersByTime(1000);
    w.dispatchEvent(new Event("focus"));
    expect(els["mac-status"].textContent).toBe("");
  });

  it("gives a second click a fresh timeout and offers help when focus returns", () => {
    const { w, els } = fakeWindow(invite);
    joinPage(w);
    els.mac.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(1000);
    els.mac.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(1000);
    expect(els["mac-status"].textContent).toBe("");
    w.document.focused = false;
    vi.advanceTimersByTime(1000);
    expect(els["mac-status"].textContent).toBe("");
    w.document.focused = true;
    w.dispatchEvent(new Event("focus"));
    expect(els["mac-status"].textContent).toContain("Download it");
    els.mac.dispatchEvent(new Event("click"));
    expect(els["mac-status"].textContent).toBe("");
    expect(els.download.className).toBe("mac");
  });
});

it("keeps a preview-host invitation with no named relay on the Mac path", () => {
  const { w, els } = fakeWindow(`https://custom.example/join/${ROOM}#k=KEY&i=INV`);
  joinPage(w);
  expect(els.open.hidden).toBe(true);
  expect(els.mac.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://custom.example`);
});
