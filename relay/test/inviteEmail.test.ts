import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS, inviteMail, isEmail, linkSecret, sendInviteEmail, underLimits } from "../src/inviteEmail";

const ROOM = "0123456789abcdef0123456789abcdef";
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

  it("reads addresses strictly", () => {
    for (const ok of ["a@b.co", "first.last+tag@sub.example.org"]) expect(isEmail(ok), ok).toBe(true);
    for (const bad of ["", "a@b", "@b.co", "a@@b.co", "a@b..co", "a b@c.co", "a@b.co\nBcc:x", "<a@b.co>", "a,b@c.co", `${"a".repeat(250)}@b.co`])
      expect(isEmail(bad), bad).toBe(false);
  });

  it("takes only a join link to this room with an invite secret, and never one with the room key", () => {
    const o = ["https://yoke.is"];
    const at = `https://yoke.is/join/${ROOM}`;
    expect(linkSecret(`${at}#i=S`, ROOM, o)).toBe("S");
    expect(linkSecret(`${at}#i=S-_9&relay=https://relay-staging.yoke.is&b=yoke-7k2.6&r=viewer&n=caf%C3%A9~1`, ROOM, o)).toBe("S-_9");
    for (const bad of [
      // The room key, wherever it stands and however it is spelled, or any field the relay doesn't know.
      `${at}#k=K&i=S`,
      `${at}#i=S&k=K`,
      `${at}#i=S&n=x&k=`,
      `${at}#i=S&%6b=K`,
      `${at}#i=S&n=x#k=K`,
      `${at}#i=S&key=K`,
      `${at}#i=S&K`,
      `${at}#i=S&`,
      // Not this room's link, or with no invite in it.
      `${at}#r=viewer`,
      `${at}#i=&r=viewer`,
      at,
      `https://yoke.is/join/${"f".repeat(32)}#i=S`,
      `https://yoke.is.evil.example/join/${ROOM}#i=S`,
      `http://yoke.is/join/${ROOM}#i=S`,
      "not a url",
      "",
      // Anywhere to put the sender's own words in an email from Yoke.
      `https://your-account-is-locked@yoke.is/join/${ROOM}#i=S`,
      `${at}?x=1#i=S`,
      `${at}#i=S\nmore words`,
      `${at}#i=S&n=a\tb`,
      `${at}#i=S&n=a b`,
      `${at}#i=S&n=caf\u00e9`,
      `${at}#i=S&n=${"x".repeat(2048)}`,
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
  });
});
