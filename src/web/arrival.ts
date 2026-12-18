// Signing in on yoke.is gives this app no token of its own. Clerk's `__client_uat` cookie covers
// every yoke.is address and holds only the time of the last sign-in there, or 0 once signed out, so
// it says when to start this app's own sign-in without asking for a press.

type Store = Pick<Storage, "getItem" | "setItem">;

/** sessionStorage: this tab started a sign-in on arrival, or signed out, so it waits to be asked. */
const ASKED = "yoke.web.arrived";
/** localStorage: the yoke.is sign-in this browser signed out of here; only a newer one counts. */
const LEFT = "yoke.web.signedOutAt";

/** When someone last signed in on yoke.is, or 0. Clerk keeps a plain and a suffixed copy. */
export function siteSignIn(cookie: string): number {
  return Math.max(0, ...[...cookie.matchAll(/(?:^|;\s*)__client_uat(?:_[\w-]+)?=(\d+)(?=;|$)/g)].map((m) => Number(m[1])));
}

/** Whether the cookie can be this app's issuer's: both sit on one site (clerk.yoke.is, app.yoke.is). */
function sameSite(issuer: string, host: string): boolean {
  const site = (name: string) => name.slice(name.indexOf(".") + 1);
  return site(new URL(issuer).hostname) === site(host);
}

/** Whether to start the sign-in now. Yes at most once per tab, so one that fails never goes round. */
export function startsOnArrival(at: { cookie: string; issuer: string; host: string; session: Store; local: () => Store }): boolean {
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

/** Signed out in this tab. `chosen` is false when another tab ended it, which says nothing about new tabs. */
export function staySignedOut(at: { cookie: string; session: Store; local: () => Store }, chosen: boolean) {
  at.session.setItem(ASKED, "1");
  if (!chosen) return;
  try {
    at.local().setItem(LEFT, String(siteSignIn(at.cookie)));
  } catch { /* no local storage: a new tab may start a sign-in */ }
}
