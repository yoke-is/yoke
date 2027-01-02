// Invite email: the host's Yoke asks the relay to email one invite link to one address, and the
// relay sends it through Resend. The link never carries the room key: the host's app wraps that to
// the guest's own key once the host admits them (src-tauri/src/keywrap.rs). So a copy of the link
// lets nobody read the room unless the host admits whoever used it, or the host's app does so for
// the owner of the address it was sent to. The relay keeps neither the address nor the link; it
// stores when each send happened, for the rate limits, and, for an invite meant to let its address's
// owner in, a fingerprint of the address (`sentTo` in room.ts).
// (Resend keeps the emails it sends for 30 days.)

import { cleanName } from "./text";
import { parseInvitePath } from "../../src/invitePath";

export interface InviteEmailEnv {
  /** Resend API key (a Worker secret). Without it the route answers email_unavailable and the
   *  app offers the host a link to send instead. */
  RESEND_API_KEY?: string;
  /** Sender, e.g. `Yoke <invites@yoke.is>`; on a domain verified in Resend. */
  INVITE_FROM?: string;
}

export const INVITE_FROM = "Yoke <invites@yoke.is>";
/** Sends one room may make: per hour and per day. */
export const ROOM_SENDS_PER_HOUR = 10;
export const ROOM_SENDS_PER_DAY = 30;
/** Sends one person may make across all their rooms in a day. */
export const PERSON_SENDS_PER_DAY = 50;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** Origins an emailed link may point at: Yoke's own, or the relay serving this request. */
export const LINK_ORIGINS = ["https://yoke.is", "https://relay-staging.yoke.is"];

/** An address fit to send to: one `@`, a dot in the domain, nothing a mail header could read as another field. */
export function isEmail(s: string): boolean {
  if (s.length > 254 || /[\s<>,;:"()[\]\\]/.test(s) || /\p{C}/u.test(s)) return false;
  const at = s.indexOf("@");
  if (at < 1 || at !== s.lastIndexOf("@")) return false;
  const labels = s.slice(at + 1).split(".");
  return labels.length > 1 && labels.every((l) => l.length > 0);
}

/** What follows the `#` of an emailed link: the invite's secret, the staging relay for a room there,
 *  the invite's token, the task it opens on and that task's canvas, and legacy role and project hints.
 *  The field lengths match the app's limits, including the canvas id in src-tauri/src/canvas.rs.
 *  Nothing else fits: above all not the room key (`k=`), nor the sender's own words. */
const FRAGMENT =
  /^i=([\w-]+)(?:&relay=https:\/\/relay-staging\.yoke\.is)?&w=[\w-]{43}(?:&b=[\w.-]{1,80}(?:&c=[a-z0-9][a-z0-9-]{0,39})?)?(?:&r=(owner|lead|collaborator|viewer)(?:&n=[\w.~%-]{1,480})?)?$/;

/** The invite secret (`i=`) of a single-use link to `room` on one of `origins`, shaped as `FRAGMENT`
 *  says; else null. The link goes into the email exactly as given. */
export function linkSecret(link: string, room: string, origins: string[]): string | null {
  const at = link.indexOf("#");
  if (at < 0 || link.length > 2048) return null;
  const head = link.slice(0, at);
  const origin = origins.find((origin) => head.startsWith(origin + "/"));
  if (!origin || head.endsWith("/")) return null;
  const path = parseInvitePath(head.slice(origin.length));
  if (!path || path.room !== room) return null;
  const fragment = link.slice(at + 1);
  const match = FRAGMENT.exec(fragment);
  return match && match[0] === fragment && (path.role || match[2]) ? match[1] : null;
}

/** Each send in `sends` (ms timestamps) still inside the day, or null when `now` is over a limit. */
export function underLimits(sends: number[], now: number, perHour: number, perDay: number): number[] | null {
  const day = sends.filter((t) => t > now - DAY_MS);
  if (day.length >= perDay || day.filter((t) => t > now - HOUR_MS).length >= perHour) return null;
  return day;
}

const ROLE_LABELS: Record<string, string> = { owner: "Admin", lead: "Team lead", collaborator: "Collaborator", viewer: "Viewer" };

/** The email: plain text, naming who invited them, to what, as which role. `to`: the address to
 *  sign in with, where the relay can say who owns it. It promises no more than that: one of the
 *  server's sign-ins may not count. */
export function inviteMail(i: { inviter: string; project: string; role: string; link: string; to?: string }) {
  const inviter = cleanName(i.inviter) || "Someone";
  const project = cleanName(i.project) || "a Yoke project";
  const role = ROLE_LABELS[i.role] ?? "Collaborator";
  return {
    subject: `${inviter} invited you to ${project} on Yoke`,
    text:
      `${inviter} invited you to ${project} on Yoke as ${role}.\n\n` +
      `Open this on your Mac (works once, within 7 days):\n${i.link}\n\n` +
      (i.to
        ? `Sign in with ${i.to}, the address this went to: with any other account you wait to be let in. It works for whoever opens it first, so don't forward it.\n`
        : `Whoever opens it first can join, so don't forward it.\n`) +
      `Not expecting this? You can ignore it.\n`,
  };
}

/** The email for an invite to the address itself: it carries no link that lets anyone in. */
export function addressInviteMail(i: { inviter: string; project: string; role: string; to: string; app: string }) {
  const inviter = cleanName(i.inviter) || "Someone";
  const project = cleanName(i.project) || "a Yoke project";
  return {
    subject: `${inviter} invited you to ${project} on Yoke`,
    text:
      `${inviter} invited you to ${project} on Yoke as ${ROLE_LABELS[i.role] ?? "Collaborator"}.\n\n` +
      `Sign up or log in with ${i.to} to join, in any browser:\n${i.app}\n\n` +
      `Only someone signed in with this address can use the invite.\n` +
      `If you can't see the invite there, ask whoever invited you for a secret link.\n` +
      `Not expecting this? You can ignore it.\n`,
  };
}

export type SendResult = { ok: true } | { ok: false; error: "email_unavailable" | "email_failed"; status: number };

/** Hand one email to Resend. No key: email_unavailable. Resend refusing or unreachable: email_failed. */
export async function sendInviteEmail(
  env: InviteEmailEnv,
  mail: { to: string; replyTo?: string; subject: string; text: string },
): Promise<SendResult> {
  if (!env.RESEND_API_KEY) return { ok: false, error: "email_unavailable", status: 503 };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      // A redirect counts as a failure below: the address, the link and the key go nowhere else.
      redirect: "manual",
      // Before the app gives up on the relay (15 s), so it hears that this failed.
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.INVITE_FROM || INVITE_FROM,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        ...(mail.replyTo && isEmail(mail.replyTo) ? { reply_to: mail.replyTo } : {}),
      }),
    });
    // Only the status is logged: never the address, the link or Resend's body.
    if (!res.ok) console.warn(`invite email: Resend answered ${res.status}`);
    return res.ok ? { ok: true } : { ok: false, error: "email_failed", status: 502 };
  } catch {
    console.warn("invite email: Resend unreachable");
    return { ok: false, error: "email_failed", status: 502 };
  }
}
