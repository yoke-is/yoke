import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import links from "../../test-fixtures/emailed-links.json";
import { parseInvitePath } from "../../src/invitePath";
import { DAY_MS, HOUR_MS, inviteMail, isEmail, linkSecret, sendInviteEmail, underLimits } from "../src/inviteEmail";

const ROOM = "0123456789abcdef0123456789abcdef";
const TOKEN = "A-_9".repeat(11).slice(1);
afterEach(() => vi.restoreAllMocks());

describe("invite email", () => {
  it("without a Resend key says email is unavailable and calls nobody, so the app opens the mail app", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    expect(await sendInviteEmail({}, { to: "a@b.co", subject: "s", text: "t" })).toEqual({ ok: false, error: "email_unavailable", status: 503 });
    expect(f).not.toHaveBeenCalled();
  });

  it("logs only Resend's status, never the address or the link, and drops a bad reply-to", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let sent: any;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response("ada@example.com is bounced", { status: 422 });
    });
    const r = await sendInviteEmail({ RESEND_API_KEY: "re_x" }, { to: "ada@example.com", replyTo: "x\n@y", subject: "s", text: "https://yoke.is/join/x#i=I" });
    expect(r).toEqual({ ok: false, error: "email_failed", status: 502 });
    expect(sent.reply_to).toBeUndefined();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("422");
    expect(logged).not.toMatch(/ada@|i=I/);
  });

  it("never follows a redirect, which would take the address, the link and the key elsewhere", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let sent: Request | undefined;
    const f = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      // Built for real: the Workers runtime refuses some redirect modes only then.
      sent = new Request(url, init);
      return new Response(null, { status: 307, headers: { location: "https://elsewhere.test/" } });
    });
    const r = await sendInviteEmail({ RESEND_API_KEY: "re_x" }, { to: "ada@example.com", subject: "s", text: "t" });
    expect(f).toHaveBeenCalledTimes(1);
    expect(sent?.redirect).toBe("manual");
    expect(r).toEqual({ ok: false, error: "email_failed", status: 502 });
  });

  it("reads addresses strictly", () => {
    for (const ok of ["a@b.co", "first.last+tag@sub.example.org"]) expect(isEmail(ok), ok).toBe(true);
    for (const bad of ["", "a@b", "@b.co", "a@@b.co", "a@b..co", "a b@c.co", "a@b.co\nBcc:x", "<a@b.co>", "a,b@c.co", `${"a".repeat(250)}@b.co`])
      expect(isEmail(bad), bad).toBe(false);
  });

  it("takes each link the app writes", () => {
    for (const { relay, link } of links)
      expect(linkSecret(link.replace("{room}", ROOM).replace("{token}", TOKEN), ROOM, ["https://yoke.is", relay]), link).toBe("abc_-1");
  });

  it("reads the role in the path of each link the app writes with the project's name", () => {
    const named = links.filter((l) => l.project);
    expect(new Set(named.map((l) => l.role))).toEqual(new Set(["owner", "lead", "collaborator", "viewer"]));
    for (const { role, link } of named)
      expect(parseInvitePath(new URL(link.replace("{room}", ROOM)).pathname), link).toMatchObject({ room: ROOM, role });
  });

  it("takes a Team lead's readable link, with its role in the path or the fragment", () => {
    const origin = "https://yoke.is";
    expect(linkSecret(`${origin}/join/tools/lead/${ROOM}#i=abc_-1&w=${TOKEN}`, ROOM, [origin])).toBe("abc_-1");
    expect(linkSecret(`${origin}/join/${ROOM}#i=abc_-1&w=${TOKEN}&r=lead`, ROOM, [origin])).toBe("abc_-1");
  });

  it("takes a readable link only for this room on an allowed origin", () => {
    const origin = "https://yoke.is";
    const at = `${origin}/join/caf%C3%A9-tools/viewer/${ROOM}`;
    const frag = `i=abc_-1&w=${TOKEN}&r=viewer&n=Caf%C3%A9%20tools`;
    const good = `${at}#${frag}`;
    expect(linkSecret(good, ROOM, [origin])).toBe("abc_-1");
    for (const bad of [
      good.replace(origin, `${origin}.example`),
      good.replace(ROOM, "f".repeat(32)),
      good.replace("/viewer/", "/admin/"),
      good.replace("caf%C3%A9-tools", "caf%40example.com"),
      `${at}#k=KEY&${frag}`,
    ]) expect(linkSecret(bad, ROOM, [origin]), bad).toBeNull();
  });

  it("accepts a compact emailed link only with a readable path and a keyless fragment", () => {
    const origin = "https://yoke.is";
    const head = `${origin}/join/caf%C3%A9-tools/editor/${ROOM}`;
    expect(linkSecret(`${head}#i=S&w=${TOKEN}`, ROOM, [origin])).toBe("S");
    expect(linkSecret(`${head}#i=S&relay=https://relay-staging.yoke.is&w=${TOKEN}&b=task-1&c=canvas`, ROOM, [origin])).toBe("S");
    for (const bad of [
      `${origin}/join/${ROOM}#i=S&w=${TOKEN}`,
      `${head}#i=S&w=${TOKEN}&n=text`,
      `${head}#i=S&relay=https://elsewhere.example&w=${TOKEN}`,
      `${head}#k=KEY&i=S`,
    ]) expect(linkSecret(bad, ROOM, [origin]), bad).toBeNull();
  });

  it("takes only this room's single-use invite, and never a link with the room key", () => {
    const o = ["https://yoke.is"];
    const at = `https://yoke.is/join/${ROOM}`;
    const good = `${at}#i=S&w=${TOKEN}&r=viewer`;
    expect(linkSecret(good, ROOM, o)).toBe("S");
    for (const bad of [
      // The room key, wherever it stands and however it is spelled, or any field the relay doesn't know.
      `${at}#k=K&i=S&w=${TOKEN}&r=viewer`,
      `${at}#i=S&k=K&w=${TOKEN}&r=viewer`,
      `${at}#i=S&w=${TOKEN}&k=K&r=viewer`,
      `${good}&k=K`,
      `${good}&n=x&k=`,
      `${good}&%6b=K`,
      `${good}&n=x#k=K`,
      `${good}&key=K`,
      `${good}&K`,
      `${good}&`,
      // A reusable link, with the key or with it left out.
      `${at}#k=K&i=S&r=viewer`,
      `${at}#i=S&r=viewer`,
      // Not this room's link, or with no invite in it.
      `${at}#w=${TOKEN}&r=viewer`,
      `${at}#i=&w=${TOKEN}&r=viewer`,
      at,
      good.replace(ROOM, "f".repeat(32)),
      good.replace("yoke.is", "yoke.is.evil.example"),
      good.replace("https:", "http:"),
      "not a url",
      "",
      // Anywhere to put the sender's own words, or another relay, in an email from Yoke.
      good.replace("yoke.is", "your-account-is-locked@yoke.is"),
      good.replace("#", "?x=1#"),
      good.replace("viewer", "your-account-is-locked"),
      good.replace("&w=", "&relay=https://evil.example&w="),
      `${good}&r=owner`,
      `${good}\nmore words`,
      `${good}&n=a\tb`,
      `${good}&n=a b`,
      `${good}&n=sign-in-at:evil.example`,
      `${good}&n=caf\u00e9`,
      `${good}&n=${"x".repeat(481)}`,
      `${good.replace("&r=", `&b=${"x".repeat(81)}&r=`)}`,
      // A canvas with no task, or whose id isn't one the app makes.
      good.replace("&r=", "&c=c2&r="),
      good.replace("&r=", "&c=c2&b=card-2&r="),
      ...["", "x".repeat(41), "C2", "-c2", "your_account"].map((c) => good.replace("&r=", `&b=card-2&c=${c}&r=`)),
      // A field twice, or out of the app's order.
      `${at}#i=S&w=${TOKEN}&w=${TOKEN}&r=viewer`,
      `${at}#w=${TOKEN}&i=S&r=viewer`,
      good.replace(TOKEN, "your-account-is-locked"),
      good.replace(TOKEN, `${TOKEN}x`),
    ])
      expect(linkSecret(bad, ROOM, o), bad).toBeNull();
  });

  it("holds a room to its hourly and daily sends, forgetting what's older than a day", () => {
    const now = 10 * DAY_MS;
    expect(underLimits([now - DAY_MS - 1, now - 2 * HOUR_MS], now, 1, 2)).toEqual([now - 2 * HOUR_MS]);
    expect(underLimits([now - 1000], now, 1, 5)).toBeNull();
    expect(underLimits([now - 3 * HOUR_MS, now - 2 * HOUR_MS], now, 5, 2)).toBeNull();
  });

  it("caps one person's sends across their rooms per day", async () => {
    const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName("user_cap"));
    const now = 20 * DAY_MS;
    expect(await dir.countInviteEmail(now - DAY_MS, 2)).toBe(true);
    expect(await dir.countInviteEmail(now, 2)).toBe(true);
    expect(await dir.countInviteEmail(now + 1, 2)).toBe(true);
    expect(await dir.countInviteEmail(now + 2, 2)).toBe(false);
  });

  it("names the inviter, the project and the role, and how long the link works", () => {
    const mail = inviteMail({ inviter: "Hal", project: "Site", role: "owner", link: "L" });
    expect(mail.subject).toBe("Hal invited you to Site on Yoke");
    expect(mail.text).toBe(
      "Hal invited you to Site on Yoke as Owner.\n\nOpen this on your Mac (works once, within 7 days):\nL\n\nWhoever opens it first can join, so don't forward it.\nNot expecting this? You can ignore it.\n",
    );
    const unnamed = inviteMail({ inviter: "", project: "", role: "?", link: "L" });
    expect(unnamed.subject).toBe("Someone invited you to a Yoke project on Yoke");
    expect(unnamed.text).toContain("as Collaborator.");
    expect(inviteMail({ inviter: "Hal", project: "Site", role: "lead", link: "L" }).text).toContain("as Team lead.");
    expect(inviteMail({ inviter: "Hal", project: "Site", role: "viewer", link: "L", to: "ada@example.com" }).text).toBe(
      "Hal invited you to Site on Yoke as Viewer.\n\nOpen this on your Mac (works once, within 7 days):\nL\n\nSign in with ada@example.com, the address this went to: with any other account you wait to be let in. It works for whoever opens it first, so don't forward it.\nNot expecting this? You can ignore it.\n",
    );
  });
});
