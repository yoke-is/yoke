import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { JOIN_HTML, joinPage } from "../src/join";

const ROOM = "0123456789abcdef0123456789abcdef";

function fakeWindow(url: string) {
  const u = new URL(url);
  const els: Record<string, { hidden: boolean; href: string; textContent: string }> = {};
  for (const id of ["invite", "missing", "open", "name", "mark", "invitation"]) els[id] = { hidden: true, href: "#", textContent: "" };
  const replaced: string[] = [];
  const w = {
    location: { hash: u.hash, pathname: u.pathname, origin: u.origin },
    history: { replaceState: (_: unknown, __: string, to: string) => replaced.push(to) },
    document: { getElementById: (id: string) => els[id] ?? null },
  };
  return { w, els, replaced };
}

describe("join page", () => {
  it("is served for a room id with no outside scripts, no analytics and no network access", async () => {
    const res = await SELF.fetch(`https://yoke.is/join/${ROOM}`);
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
    expect(html).toBe(JOIN_HTML);
  });

  it("404s anything that isn't a room id", async () => {
    expect((await SELF.fetch("https://yoke.is/join/nope")).status).toBe(404);
    expect((await SELF.fetch("https://yoke.is/join/")).status).toBe(404);
  });

  it("reads the fragment once, clears it, and hands it to the app", () => {
    const { w, els, replaced } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV`);
    joinPage(w);
    expect(replaced).toEqual([`/join/${ROOM}`]);
    expect(els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://yoke.is`);
    expect(els.invite.hidden).toBe(false);
    expect(els.missing.hidden).toBe(true);
    // A single-use invite carries a token in place of the room key.
    const single = fakeWindow(`https://yoke.is/join/${ROOM}#i=INV&w=TOKEN`);
    joinPage(single.w);
    expect(single.els.open.href).toBe(`yoke://join/${ROOM}#i=INV&w=TOKEN&relay=https://yoke.is`);
    expect(single.els.missing.hidden).toBe(true);
  });

  it("tells the app which relay the room is on: the link's own, else this page's", () => {
    const named = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is&n=S`);
    joinPage(named.w);
    expect(named.els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is&n=S`);
    const old = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV`);
    joinPage(old.w);
    expect(old.els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=https://relay-staging.yoke.is`);
    // A role (`r=`) is not a relay: the page still adds its own, and keeps the link's.
    const role = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV&r=viewer`);
    joinPage(role.w);
    expect(role.els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&r=viewer&relay=https://relay-staging.yoke.is`);
    const both = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&r=owner&relay=https://relay-staging.yoke.is`);
    joinPage(both.w);
    expect(both.els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&r=owner&relay=https://relay-staging.yoke.is`);
    const empty = fakeWindow(`https://relay-staging.yoke.is/join/${ROOM}#k=KEY&i=INV&relay=`);
    joinPage(empty.w);
    expect(empty.els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&relay=&relay=https://relay-staging.yoke.is`);
  });

  it("names the project from the link, as plain text, with its first letter as the icon", () => {
    const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=Site%20%3Cb%3Ehost%3C%2Fb%3E&b=yoke-1`);
    joinPage(w);
    expect(els.name.textContent).toBe("Site <b>host</b>");
    expect(els.mark.textContent).toBe("S");
    expect(els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV&n=Site%20%3Cb%3Ehost%3C%2Fb%3E&b=yoke-1&relay=https://yoke.is`);
  });

  it("falls back to 'a Yoke project' when the link has no name or a broken one", () => {
    for (const n of ["", "&n=", "&n=%E0%A4%A", "&n=%0A%20%09", "&n=%E2%80%8B%EF%BB%BF", "&n=%E2%80%AE", "&n=%F3%A0%81%81", "&n=%E1%9E%B4", "&n=%E2%80%8D%EF%B8%8F"]) {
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
    for (const [role, wording] of [["owner", "collaborate on"], ["collaborator", "collaborate on"], ["viewer", "view"], ["", "join"], ["unknown", "join"]]) {
      const { w, els } = fakeWindow(`https://yoke.is/join/${ROOM}#k=KEY&i=INV&n=Arcanist&r=${role}`);
      joinPage(w);
      expect(els.invitation.textContent).toBe(`You're invited to ${wording}`);
      expect(els.name.textContent).toBe("Arcanist");
      expect(`${els.invitation.textContent} ${els.name.textContent}`).toBe(`You're invited to ${wording} Arcanist`);
      expect(els.open.href).toContain(`&r=${role}`);
    }
  });

  it("offers only Open in Yoke and Download, with no paste-the-link instructions", () => {
    expect(JOIN_HTML).toContain("You're invited to join");
    expect(JOIN_HTML).toContain("Open in Yoke");
    expect(JOIN_HTML).toContain("Download Yoke for Mac");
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
    }
  });
});
