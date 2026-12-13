import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { JOIN_HTML, joinPage } from "../src/join";

const ROOM = "0123456789abcdef0123456789abcdef";

function fakeWindow(url: string) {
  const u = new URL(url);
  const els: Record<string, { hidden: boolean; href: string; value: string }> = {};
  for (const id of ["invite", "missing", "open", "link"]) els[id] = { hidden: true, href: "#", value: "" };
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
    expect(els.open.href).toBe(`yoke://join/${ROOM}#k=KEY&i=INV`);
    expect(els.link.value).toBe(`https://yoke.is/join/${ROOM}#k=KEY&i=INV`);
    expect(els.invite.hidden).toBe(false);
    expect(els.missing.hidden).toBe(true);
  });

  it("says the link is incomplete when the fragment is missing or partial, and still clears it", () => {
    for (const hash of ["", "#k=KEY", "#i=INV"]) {
      const { w, els, replaced } = fakeWindow(`https://yoke.is/join/${ROOM}${hash}`);
      joinPage(w);
      expect(replaced).toEqual(hash ? [`/join/${ROOM}`] : []);
      expect(els.missing.hidden).toBe(false);
      expect(els.invite.hidden).toBe(true);
      expect(els.open.href).toBe("#");
    }
  });
});
