import { REFRESH } from "./auth";

// Signing in on yoke.is gives this app no token of its own. Clerk's `__client_uat` cookie covers
// every yoke.is address and holds only a time, or 0 once signed out, so it says when to start this
// app's own sign-in without asking for a press. Clerk may also move the time on when a session there
// changes, so a later one means signed in there since, not always a new sign-in.

type Store = Pick<Storage, "getItem" | "setItem">;

/** sessionStorage: this tab started a sign-in on arrival, or signed out, so it waits to be asked. */
const ASKED = "yoke.web.arrived";
/** localStorage: the cookie's time when this browser signed out of here; only a later one counts. */
const LEFT = "yoke.web.signedOutAt";

/** The cookie's time, or 0 when nobody is signed in on yoke.is. Clerk keeps a plain and a suffixed copy. */
export function siteSignIn(cookie: string): number {
  return Math.max(0, ...[...cookie.matchAll(/(?:^|;\s*)__client_uat(?:_[\w-]+)?=(\d+)(?=;|$)/g)].map((m) => Number(m[1])));
}

/** Whether the cookie can be this app's issuer's: both sit on one site (clerk.yoke.is, app.yoke.is). */
function sameSite(issuer: string, host: string): boolean {
  const site = (name: string) => name.slice(name.indexOf(".") + 1);
  return site(new URL(issuer).hostname) === site(host);
}

/** Whether to start the sign-in now. Yes at most once per tab, so one that fails never goes round.
 *  Only at the app's own address: the callback, an invite and a shared item each have their own step. */
export function startsOnArrival(at: { path: string; sharedItem: boolean; cookie: string; issuer: string; host: string; session: Store; local: () => Store }): boolean {
  if (at.path !== "/" || at.sharedItem || at.session.getItem(REFRESH)) return false;
  if (at.session.getItem(ASKED) || !sameSite(at.issuer, at.host)) return false;
  const since = siteSignIn(at.cookie);
  let left = 0;
  try {
    left = Number(at.local().getItem(LEFT)) || 0;
  } catch { /* no local storage: nothing remembered */ }
  if (since <= left) return false;
  at.session.setItem(ASKED, "1");
  return true;
}

/** What opening an invite's address does. Signed in, or with a link that can't be used, the join
 *  goes ahead (a link that fails says why, with the form). Signed out, sign-in comes first and the
 *  join follows it. When the sign-in can't
 *  be asked about, the join is tried and says so. */
export async function opensInvite(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>, link: string): Promise<"join" | "sign-in"> {
  if (await invoke("auth_person").catch(() => undefined) !== null) return "join";
  return invoke("web_prepare_invite", { link }).then(() => "sign-in" as const, () => "join" as const);
}

/** This tab waits to be asked from now on, and so do new tabs when the person chose to sign out here. */
export function staySignedOut(at: { cookie: string; session: Store; local: () => Store }, chosen: boolean) {
  at.session.setItem(ASKED, "1");
  if (!chosen) return;
  try {
    at.local().setItem(LEFT, String(siteSignIn(at.cookie)));
  } catch { /* no local storage: a new tab may start a sign-in */ }
}
