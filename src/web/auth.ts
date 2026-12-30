// Sign-in for the web app: Clerk OAuth (authorization code + PKCE S256) by full-page redirect,
// the browser half of src-tauri/src/auth.rs. The access token lives only in memory. The refresh
// token lives only in this tab's sessionStorage, so it survives a reload and goes with the tab.
// Tabs share no token: a sign-out reaches the others as one BroadcastChannel message.

import type { Person } from "../signin";
import type { UiError } from "../logic";
import { usableName } from "../joinNameLogic";

/** Must match SCOPES in src-tauri/src/auth.rs. */
export const SCOPES = "openid profile email offline_access user:org:read";
const SIGNED_OUT = "signed out; sign in again";
const PROJECTS_CHANGED = "Your projects changed since this opened, so nothing was deleted. Look at the list again, then confirm.";
/** The relay's refusals that left the account as it was; any other server error may have come part-way. */
const NOT_BEGUN: unknown[] = ["account_deletion_unavailable", "projects_unavailable", "memory_purge_failed"];
const UNFINISHED = "Yoke started deleting your account but couldn't finish, and some of it may already be gone. Try again to finish.";
const ACCOUNT_CHANGED = "A different account is signed in now. Close this and try again.";
/** sessionStorage keys: the sign-in in flight, and the refresh token. */
const PENDING = "yoke.pkce";
export const REFRESH = "yoke.refresh";
const SUB = "yoke.sub";

export interface WebAuthConfig {
  issuer: string;
  clientId: string;
  /** Its hosted page is the sign-in UI, and its /api/account deletes the account. */
  relay: string;
  /** This app's own callback, registered with Clerk. */
  redirect: string;
}

type Channel = Pick<BroadcastChannel, "postMessage"> & { onmessage: ((e: { data: unknown }) => void) | null };
type ConfirmedPurge = (sub: string | null, clear: () => void) => Promise<boolean>;

export interface WebAuthEnv {
  fetch: typeof fetch;
  session: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  navigate: (url: string) => void;
  now: () => number;
  channel: Channel | null;
}

/** The real browser: `fetch` wrapped, since calling `window.fetch` as another object's method throws. */
export function browserEnv(): WebAuthEnv {
  return {
    fetch: (input, init) => fetch(input, init),
    session: sessionStorage,
    navigate: (url) => location.assign(url),
    now: () => Date.now(),
    channel: typeof BroadcastChannel === "function" ? (new BroadcastChannel("yoke-auth") as unknown as Channel) : null,
  };
}

const fail = (kind: string, message: string): UiError => ({ kind, message });
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function challenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** A JWT's claims, or null for an opaque or unreadable token. */
function claims(jwt: string): Record<string, unknown> | null {
  try {
    return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
}

/** The org picked at consent, and its name when the token lists the granted orgs. */
function org(token: string): { org: string | null; org_name: string | null } {
  const c = claims(token);
  const id = typeof c?.org_id === "string" ? c.org_id : null;
  const granted = Array.isArray(c?.granted_orgs) ? (c.granted_orgs as { id?: unknown; name?: unknown }[]) : [];
  const name = granted.find((o) => o.id === id)?.name;
  return { org: id, org_name: typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : null };
}

export function createWebAuth(cfg: WebAuthConfig, env: WebAuthEnv) {
  let access: { token: string; renewAt: number } | null = null;
  let person: Person | null = null;
  let refreshing: Promise<string> | null = null;
  /** Bumped by every sign-out, so a token call that started before one can't sign the tab back in. */
  let epoch = 0;
  let beforeEnd: ((sub: string) => Promise<void>) | undefined;
  let acceptsBroadcast: ((sub: string) => Promise<boolean>) | undefined;
  const listeners: ((sub: string, here: boolean) => void)[] = [];

  /** An OAuth endpoint's answer, or its `error` code alone: the body may echo a token. An answer
   *  with no OAuth error (a 5xx, a proxy page) is a failure, never a reason to sign out. */
  async function oauth(path: string, form: Record<string, string>) {
    let r: Response;
    try {
      r = await env.fetch(`${cfg.issuer}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    } catch {
      throw fail("unreachable", "can't reach the sign-in service");
    }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (typeof body?.error !== "string") throw fail("failed", `the sign-in service answered ${r.status}`);
      throw fail("auth", body.error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40));
    }
    return body as { access_token: string; expires_in?: number; refresh_token?: string };
  }

  function adopt(t: { access_token: string; expires_in?: number; refresh_token?: string }) {
    if (t.refresh_token) env.session.setItem(REFRESH, t.refresh_token);
    const sub = claims(t.access_token)?.sub;
    if (typeof sub === "string") env.session.setItem(SUB, sub);
    else env.session.removeItem(SUB);
    const life = t.expires_in ?? 3600;
    access = { token: t.access_token, renewAt: env.now() + (life - Math.min(300, life / 2)) * 1000 };
    return t.access_token;
  }

  function forget() {
    epoch += 1;
    access = null;
    person = null;
    env.session.removeItem(REFRESH);
    env.session.removeItem(SUB);
  }

  /** Best effort: a revoke that fails or finds the token already revoked still counts as done. */
  async function revoke(token: string | null) {
    if (token) await oauth("/oauth/token/revoke", { token, token_type_hint: "refresh_token", client_id: cfg.clientId }).catch(() => {});
  }

  /** A current access token, refreshed within 5 minutes of expiry, one refresh at a time. */
  async function getAccessToken(force = false): Promise<string> {
    if (force) access = null;
    if (access && env.now() < access.renewAt) return access.token;
    return (refreshing ??= (async () => {
      const rt = env.session.getItem(REFRESH);
      if (!rt) throw fail("auth", SIGNED_OUT);
      const started = epoch;
      try {
        const t = await oauth("/oauth/token", { grant_type: "refresh_token", refresh_token: rt, client_id: cfg.clientId });
        if (epoch !== started) {
          void revoke(t.refresh_token ?? rt);
          throw fail("auth", SIGNED_OUT);
        }
        return adopt(t);
      } catch (e) {
        // A refusal of a token signed out meanwhile says nothing about the session now in storage.
        if ((e as UiError).message === "invalid_grant" && epoch === started) {
          forget();
          throw fail("auth", SIGNED_OUT);
        }
        throw e;
      }
    })().finally(() => (refreshing = null)));
  }

  /** Who is signed in, read once from /oauth/userinfo; null when signed out. */
  async function whoIs(): Promise<Person | null> {
    if (person) return person;
    const started = epoch;
    let token: string;
    try {
      token = await getAccessToken();
    } catch (e) {
      if ((e as UiError).message === SIGNED_OUT) return null;
      throw e;
    }
    type Info = { name?: string; preferred_username?: string; given_name?: string; family_name?: string; email?: string };
    let i: Info = {};
    try {
      const r = await reach(`${cfg.issuer}/oauth/userinfo`, { headers: { authorization: `Bearer ${token}` } });
      if (r.ok) {
        const value = await r.json();
        if (value && typeof value === "object") for (const field of ["name", "preferred_username", "given_name", "family_name", "email"] as const) {
          if (typeof value[field] === "string") i[field] = value[field];
        }
      }
    } catch { /* The token identifies the person even if the display name is unavailable. */ }
    const names = [i.name, [i.given_name, i.family_name].filter(Boolean).join(" "), i.preferred_username].map((n) => n?.trim() ?? "");
    // The first that others are shown; with none, the first there is.
    const name = names.find(usableName) || names.find(Boolean) || i.email || "another person";
    if (epoch !== started) return null;
    const sub = claims(token)?.sub;
    if (typeof sub !== "string") throw fail("auth", "unreadable sign-in");
    return (person = { user_id: sub, name, email: i.email ?? "", ...org(token) });
  }

  /** Start a sign-in: the tab leaves for the relay's hosted page and comes back to the callback.
   *  The page opens on Sign up unless its address ends in #log-in. */
  async function beginSignIn(logIn = false): Promise<void> {
    const verifier = random(32), state = random(16);
    env.session.setItem(PENDING, JSON.stringify({ verifier, state }));
    const q = new URLSearchParams({ response_type: "code", client_id: cfg.clientId, redirect_uri: cfg.redirect, scope: SCOPES, code_challenge: await challenge(verifier), code_challenge_method: "S256", state });
    const authorize = `${cfg.issuer}/oauth/authorize?${q}`;
    env.navigate(`${cfg.relay.replace(/\/$/, "")}/sign-in?resume=${encodeURIComponent(authorize)}${logIn ? "#log-in" : ""}`);
  }

  /** The callback: the `state` must be the one this tab sent, then the code is exchanged. */
  async function finishSignIn(url: URL): Promise<Person> {
    const saved = env.session.getItem(PENDING);
    env.session.removeItem(PENDING);
    let pending: { verifier: string; state: string } | null = null;
    try {
      pending = saved ? JSON.parse(saved) : null;
    } catch {
      /* unreadable: no sign-in started here */
    }
    const p = url.searchParams;
    if (!pending || p.get("state") !== pending.state) throw { ...fail("auth", "This sign-in didn't start in this tab. Log in again."), stray: true };
    const code = p.get("code");
    if (!code) throw fail("auth", "Sign-in didn't finish. Log in again.");
    forget();
    adopt(await oauth("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: cfg.redirect, client_id: cfg.clientId, code_verifier: pending.verifier }));
    const who = await whoIs();
    if (!who) throw fail("auth", SIGNED_OUT);
    return who;
  }

  /** Sign out here: the token leaves storage first, the purge and the broadcast never wait on the
   *  network, and the revoke comes last. */
  async function signOut(purge?: ConfirmedPurge) {
    const rt = env.session.getItem(REFRESH);
    if (!await ended(purge)) return false;
    await revoke(rt);
    return true;
  }

  /** Forget the session here, then purge this person's local state and tell their other tabs. */
  async function ended(purge?: ConfirmedPurge) {
    const sub = env.session.getItem(SUB);
    if (purge) {
      if (!await purge(sub, forget)) return false;
    } else {
      forget();
      if (sub) await beforeEnd?.(sub);
    }
    if (sub) {
      for (const l of listeners) l(sub, true);
      env.channel?.postMessage({ type: "signed-out", sub });
    }
    return true;
  }

  /** `fetch`, with a network failure as an `unreachable` error. */
  async function reach(url: string, init: RequestInit) {
    try {
      return await env.fetch(url, init);
    } catch {
      throw fail("unreachable", "can't reach the sign-in service");
    }
  }

  if (env.channel) {
    env.channel.onmessage = async (e) => {
      const m = e.data as { type?: unknown; sub?: unknown };
      if (m?.type !== "signed-out" || typeof m.sub !== "string" || m.sub !== env.session.getItem(SUB)) return;
      if (acceptsBroadcast && !await acceptsBroadcast(m.sub)) return;
      if (m.sub !== env.session.getItem(SUB)) return;
      const rt = env.session.getItem(REFRESH);
      forget();
      for (const l of listeners) l(m.sub, false);
      void revoke(rt);
    };
  }

  async function mustBe(expected: string) {
    const who = await whoIs();
    if (!who) throw fail("auth", SIGNED_OUT);
    if (who.user_id !== expected) throw fail("account", ACCOUNT_CHANGED);
  }

  /** Reads the relay as `expected`, for Delete account's warning and the copies it offers. `absent`: the
   *  answer when the relay has no such part (404). */
  async function read(expected: string, path: string, absent?: unknown): Promise<unknown> {
    await mustBe(expected);
    const r = await reach(`${cfg.relay.replace(/\/$/, "")}${path}`, { method: "GET", headers: { authorization: `Bearer ${await getAccessToken()}` } });
    if (r.status === 404 && absent !== undefined) return absent;
    if (!r.ok) throw fail("account", "Yoke couldn't read that project. Try again.");
    return r.json();
  }

  async function deleteAccount(expected: string, erases: unknown) {
    await mustBe(expected);
    const r = await reach(`${cfg.relay.replace(/\/$/, "")}/api/account`, { method: "DELETE", headers: { authorization: `Bearer ${await getAccessToken()}`, "content-type": "application/json" }, body: JSON.stringify({ erases }) });
    if (r.status === 409) throw fail("account", PROJECTS_CHANGED);
    if (!r.ok) {
      const refused = (await r.json().catch(() => null)) as { error?: unknown } | null;
      throw fail("account", r.status >= 500 && !NOT_BEGUN.includes(refused?.error) ? UNFINISHED : "Your account couldn't be deleted. Try again.");
    }
    // Clerk deleted the user and its grants with it, so there is nothing left to revoke.
    await ended();
  }

  /** Keep `name` on the account through the relay, which has Clerk change it, as the desktop app's
   *  Edit profile does; the person this tab shows then carries it. */
  async function setName(expected: string, name: unknown) {
    await mustBe(expected);
    const r = await reach(`${cfg.relay.replace(/\/$/, "")}/api/account`, { method: "PATCH", headers: { authorization: `Bearer ${await getAccessToken()}`, "content-type": "application/json" }, body: JSON.stringify({ name }) });
    if (!r.ok) throw fail("account", r.status === 429 ? "Too many changes just now. Try again in a minute." : "Your name couldn't be changed. Try another.");
    const kept = (await r.json().catch(() => null)) as { name?: unknown } | null;
    const who = await whoIs();
    if (!who || who.user_id !== expected) throw fail("account", ACCOUNT_CHANGED);
    if (typeof kept?.name === "string" && kept.name.trim()) person = { ...who, name: kept.name };
    return person ?? who;
  }

  /** Keep `ring` as the person's colour, as `setName` keeps a name. */
  async function setRing(expected: string, ring: unknown) {
    await mustBe(expected);
    const r = await reach(`${cfg.relay.replace(/\/$/, "")}/api/account`, { method: "PATCH", headers: { authorization: `Bearer ${await getAccessToken()}`, "content-type": "application/json" }, body: JSON.stringify({ ring }) });
    if (!r.ok) throw fail("account", r.status === 429 ? "Too many changes just now. Try again in a minute." : "Your color couldn't be changed. Try another.");
    return withRing(expected, await r.json().catch(() => null));
  }

  /** The tab's person with the colour the relay says they chose. */
  async function withRing(expected: string, kept: unknown) {
    const who = await whoIs();
    if (!who || who.user_id !== expected) throw fail("account", ACCOUNT_CHANGED);
    const ring = (kept as { ring?: unknown } | null)?.ring;
    return (person = { ...who, ring: typeof ring === "string" ? ring : null });
  }

  /** The `auth_*` commands, as the desktop app answers them. */
  async function answer(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (cmd) {
      case "auth_available": return true;
      case "auth_person": return whoIs();
      // The tab navigates away, so this never answers; the callback finishes the sign-in.
      case "auth_sign_in": await beginSignIn(args.logIn === true); return new Promise(() => {});
      case "auth_cancel_sign_in": return;
      case "auth_sign_out": await signOut(); return;
      case "auth_delete_account": return deleteAccount(String(args.expectedUser), args.erases);
      case "auth_set_ring": return setRing(String(args.expectedUser), args.ring);
      case "auth_set_name": return setName(String(args.expectedUser), args.name);
      case "auth_projects": return ((await read(String(args.expectedUser), "/api/account/projects")) as { projects: unknown }).projects;
      case "auth_project_read": {
        const { project, part } = args as { project: string; part: string };
        if (!/^[0-9a-f]{32}$/.test(project) || !["tasks", "channels", "members", "memories", "events"].includes(part)) throw fail("invalid", "That isn't a project.");
        // A relay from before the project server kept memories has none, and answers 404.
        return read(String(args.expectedUser), `/api/projects/${project}/${part}${part === "events" ? `?since=${Number(args.since)}` : ""}`, part === "memories" ? { memories: [] } : undefined);
      }
      // Their colour comes with the profile, as in the desktop app, read once for each sign-in: the
      // browser doesn't show their own photo, and this is asked for again whenever that isn't given.
      case "auth_photo": if ((await whoIs())?.ring === undefined) await withRing(String(args.expectedUser), await read(String(args.expectedUser), "/api/account"));
      // falls through
      default: throw fail("not_in_browser", "This isn't available in the browser. Use Yoke for Mac.");
    }
  }

  return { answer, beginSignIn, finishSignIn, getAccessToken, signOut,
    storageHooks: (purge: (sub: string) => Promise<void>, accept: (sub: string) => Promise<boolean>) => { beforeEnd = purge; acceptsBroadcast = accept; }, onSignedOut: (l: (sub: string, here: boolean) => void) => void listeners.push(l) };
}
