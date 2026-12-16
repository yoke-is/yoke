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
    const r = await sendInviteEmail({ RESEND_API_KEY: "re_x" }, { to: "ada@example.com", replyTo: "x\n@y", subject: "s", text: "https://yoke.is/join/x#k=K&i=I" });
    expect(r).toEqual({ ok: false, error: "email_failed", status: 502 });
    expect(sent.reply_to).toBeUndefined();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("422");
    expect(logged).not.toMatch(/ada@|k=K|i=I/);
  });

  it("reads addresses strictly", () => {
    for (const ok of ["a@b.co", "first.last+tag@sub.example.org"]) expect(isEmail(ok), ok).toBe(true);
    for (const bad of ["", "a@b", "@b.co", "a@@b.co", "a@b..co", "a b@c.co", "a@b.co\nBcc:x", "<a@b.co>", "a,b@c.co", `${"a".repeat(250)}@b.co`])
      expect(isEmail(bad), bad).toBe(false);
  });

  it("takes only an https join link to this room with a key and a secret", () => {
    const o = ["https://yoke.is"];
    expect(linkSecret(`https://yoke.is/join/${ROOM}#k=K&i=S&n=x&relay=https://relay-staging.yoke.is`, ROOM, o)).toBe("S");
    for (const bad of [
      `https://yoke.is/join/${ROOM}?x=1#k=K&i=S`,
      `https://yoke.is/join/${"f".repeat(32)}#k=K&i=S`,
      `https://yoke.is.evil.example/join/${ROOM}#k=K&i=S`,
      `https://yoke.is/join/${ROOM}#i=S`,
      `https://yoke.is/join/${ROOM}#k=K`,
      "not a url",
      `https://yoke.is/join/${ROOM}#k=K&i=S\nmore words`,
      `https://yoke.is/join/${ROOM}#k=K&i=S&n=a\tb`,
      `https://yoke.is/join/${ROOM}#k=K&i=S&n=a b`,
      `https://yoke.is/join/${ROOM}#k=K&i=S&n=caf\u00e9`,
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
    const once = inviteMail({ inviter: "Hal", project: "Site", role: "owner", reusable: false, link: "L" });
    expect(once.subject).toBe("Hal invited you to Site on Yoke");
    expect(once.text).toBe(
      "Hal invited you to Site on Yoke as Owner.\n\nOpen this on your Mac (works once, within 7 days):\nL\n\nWhoever opens it first can join, so don't forward it.\nNot expecting this? You can ignore it.\n",
    );
    const reusable = inviteMail({ inviter: "", project: "", role: "?", reusable: true, link: "L" });
    expect(reusable.subject).toBe("Someone invited you to a Yoke project on Yoke");
    expect(reusable.text).toContain("as Collaborator.");
    expect(reusable.text).toContain("works until it's turned off");
  });
});
