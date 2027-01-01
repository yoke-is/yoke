import { createRemoteJWKSet, decodeJwt, errors, importSPKI, jwtVerify, type JWTVerifyGetKey } from "jose";
import { addressDomain } from "./emailDomain";
import { isEmail } from "./inviteEmail";
import { personName } from "./text";
import { needsCode, provesMailbox } from "./mailboxProof";
import type { Held } from "./addressProof";
import type { Directory } from "./mail";

/** Clerk's public config (vars) and secret key (a Worker secret). Unset means every Clerk check fails closed. */
export interface ClerkEnv {
  CLERK_ISSUER?: string;
  CLERK_AUDIENCE?: string;
  /** The Mac app's own OAuth client, accepted alongside CLERK_AUDIENCE (the client the iPhone and
   *  web app share). A separate client lets the Mac skip Clerk's consent screen without the others. */
  CLERK_MAC_AUDIENCE?: string;
  /** The web app's own OAuth client, accepted the same way, so the web app can skip the consent
   *  screen too. Its sign-ins return only to the web app's callbacks (sign-in-client.js). */
  CLERK_WEB_AUDIENCE?: string;
  CLERK_JWT_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_API_URL?: string;
  /**
   * A second Clerk instance this relay also accepts, with its own app id and secret key: while
   * apps move from one instance to another, a relay takes both sign-ins. Its users and orgs are
   * its own, so each lookup goes to the instance the person's token came from.
   */
  CLERK_ALT_ISSUER?: string;
  CLERK_ALT_AUDIENCE?: string;
  CLERK_ALT_MAC_AUDIENCE?: string;
  CLERK_ALT_WEB_AUDIENCE?: string;
  CLERK_ALT_JWT_KEY?: string;
  CLERK_ALT_SECRET_KEY?: string;
  /** The issuers, separated by spaces or commas, whose verified addresses count for an email domain
   *  a project is open to. Unset, or naming neither instance, none do. */
  CLERK_DOMAIN_ISSUERS?: string;
}

/** One Clerk instance's settings, in the shape every check and lookup below reads. */
type Instance = Pick<ClerkEnv, "CLERK_ISSUER" | "CLERK_AUDIENCE" | "CLERK_MAC_AUDIENCE" | "CLERK_WEB_AUDIENCE" | "CLERK_JWT_KEY" | "CLERK_SECRET_KEY" | "CLERK_API_URL">;

function instances(env: ClerkEnv): Instance[] {
  const main: Instance = env;
  if (!env.CLERK_ALT_ISSUER || !env.CLERK_ALT_AUDIENCE) return [main];
  return [main, { CLERK_ISSUER: env.CLERK_ALT_ISSUER, CLERK_AUDIENCE: env.CLERK_ALT_AUDIENCE, CLERK_MAC_AUDIENCE: env.CLERK_ALT_MAC_AUDIENCE, CLERK_WEB_AUDIENCE: env.CLERK_ALT_WEB_AUDIENCE, CLERK_JWT_KEY: env.CLERK_ALT_JWT_KEY, CLERK_SECRET_KEY: env.CLERK_ALT_SECRET_KEY, CLERK_API_URL: env.CLERK_API_URL }];
}

const trimmed = (issuer: string | undefined) => issuer?.replace(/\/+$/, "");

/** The instance a verified token named (its issuer), else the first. User and org ids are each
 *  instance's own, so a lookup goes to the instance the person signed in with. */
function instanceFor(env: ClerkEnv, issuer?: string): Instance {
  const all = instances(env);
  return all.find((i) => trimmed(i.CLERK_ISSUER) === trimmed(issuer)) ?? all[0];
}

/** The issuer of the instance a lookup for `issuer` asks, as its answer names it. */
export function askedOf(env: ClerkEnv, issuer: string | undefined): string | undefined {
  return trimmed(instanceFor(env, issuer).CLERK_ISSUER);
}

/** Whether the addresses of someone signed in with `issuer` count for email domains: only when the
 *  server's settings name that issuer, whichever instance it is, and never for an unknown one. */
export function countsForDomains(env: ClerkEnv, issuer: string | undefined): boolean {
  if (!issuer || askedOf(env, issuer) !== trimmed(issuer)) return false;
  return (env.CLERK_DOMAIN_ISSUERS ?? "").split(/[\s,]+/).some((i) => i !== "" && trimmed(i) === trimmed(issuer));
}

/** Whether anyone can join through an email domain here: the settings name an instance this server uses. */
export function domainsSetUp(env: ClerkEnv): boolean {
  return instances(env).some((i) => countsForDomains(env, i.CLERK_ISSUER));
}

/** The secret key of the instance `issuer` names, for a caller that talks to Clerk itself. */
export function secretFor(env: ClerkEnv, issuer: string): string | undefined {
  return instanceFor(env, issuer).CLERK_SECRET_KEY;
}

export interface Person {
  role: string;
  name: string;
  email: string;
  /** Where the person's photo is, when they have one. */
  photo?: string | null;
  /** The issuer of the instance that said so. */
  issuer?: string;
  /** The org's own name, when Clerk gave it. */
  org_name?: string;
  /** The addresses that let them take an invite, as `inviteAddress` writes them. Only `profile` gives these. */
  verified?: string[];
  /** Every address Clerk calls verified, however it was: never enough to let them in, but what ends
   *  the invites waiting for them when they come in, leave or are removed. A false primary address
   *  can end someone else's invite this way. Only `profile` gives these. */
  addresses?: string[];
  /** Each domain at which they hold an address Clerk verified by a mailbox proof (`verifiedDomains`).
   *  Only `profile` gives these, and only from an instance that counts (`countsForDomains`). */
  domains?: string[];
}

type ClerkAddress = { id: string; email_address: string; verification?: { status?: string; strategy?: string } | null };

/** The domains, in the form `emailDomain.ts` stores, of a user's addresses verified by a mailbox proof. */
export function verifiedDomains(addresses: ClerkAddress[] | undefined): string[] {
  const out = new Set<string>();
  for (const a of addresses ?? []) {
    if (!provesMailbox(a)) continue;
    const d = addressDomain(inviteAddress(a.email_address) ?? "");
    if (d) out.add(d);
  }
  return [...out];
}

/** An address as invites keep and compare it, or null when it can't be invited. Plain ASCII only:
 *  lowercasing some other letters gives ASCII ones, which would let a lookalike pass for the address. */
export function inviteAddress(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const s = email.trim();
  return /^[\x21-\x7e]+$/.test(s) && isEmail(s) ? s.toLowerCase() : null;
}

/** Where the person's own photo is: one they uploaded, or one that came with the account they signed
 *  in with. Null when they have none, though Clerk then still gives the address of a picture it drew.
 *  Only Clerk's image host counts, because apps load this address. */
export function photoOf(user: { has_image?: unknown; image_url?: unknown }): string | null {
  const url = user.image_url;
  return user.has_image === true && typeof url === "string" && url.startsWith("https://img.clerk.com/") ? url : null;
}

/** Clerk could not be asked. Callers refuse new joins rather than guess. */
export class ClerkUnavailable extends Error {}

/** The instance asked answered, but its word doesn't settle this: it doesn't count for domains, or it
 *  isn't the one that knew the member here. Nobody is taken out for it, and nobody keeps access by it:
 *  whoever carries on through an outage must stop here. */
export class NotItsWord extends ClerkUnavailable {}

/** Preview grants and shared-item reads can use a primary Clerk browser session with its
 * authorized party pinned to the relay. So can what the shared item page sends for its reader: a
 * reply, a request to join, and a name for an account that has none. Other mutations use OAuth credentials. */
export async function verifyPreviewSession(token: unknown, env: ClerkEnv, origin: string): Promise<Verified | null> {
  if (typeof token !== "string" || !env.CLERK_ISSUER) return null;
  try {
    const { payload } = await jwtVerify(token, await key(env) as CryptoKey, { issuer: env.CLERK_ISSUER, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "sid", "azp"] });
    if (payload.azp !== origin || typeof payload.sid !== "string" || !payload.sid.startsWith("sess_") || !/^user_\w+$/.test(payload.sub!)) return null;
    return { user: payload.sub!, exp: payload.exp! * 1000, issuer: trimmed(env.CLERK_ISSUER)! };
  } catch { return null; }
}

const keys = new Map<string, Promise<CryptoKey | JWTVerifyGetKey>>();

function key(env: Instance): Promise<CryptoKey | JWTVerifyGetKey> {
  const id = env.CLERK_JWT_KEY ?? env.CLERK_ISSUER!;
  if (!keys.has(id)) {
    keys.set(
      id,
      env.CLERK_JWT_KEY
        ? importSPKI(env.CLERK_JWT_KEY, "RS256")
        : Promise.resolve(createRemoteJWKSet(new URL("/.well-known/jwks.json", env.CLERK_ISSUER))),
    );
  }
  return keys.get(id)!;
}

/** A valid token's user id, expiry (ms) and the issuer of the instance it came from. */
export interface Verified { user: string; exp: number; issuer: string }

/** The user id, expiry and issuer of a valid Clerk OAuth access token, or null. */
export async function verifyToken(token: unknown, settings: ClerkEnv): Promise<Verified | null> {
  if (typeof token !== "string" || !token || !settings.CLERK_ISSUER || !settings.CLERK_AUDIENCE) return null;
  // The token names its instance; it is then checked against that one's key and app id only. An
  // issuer neither instance has goes to the first, which refuses it as before.
  let named: unknown;
  try {
    named = decodeJwt(token).iss;
  } catch {
    // Not a JWT: jwtVerify below says so.
  }
  const all = instances(settings);
  const picked = all.find((i) => typeof named === "string" && trimmed(i.CLERK_ISSUER) === trimmed(named)) ?? all[0];
  const env = { ...picked, CLERK_ISSUER: picked.CLERK_ISSUER!, CLERK_AUDIENCE: picked.CLERK_AUDIENCE! };
  try {
    const k = await key(env);
    // The OAuth app is named in client_id (RFC 9068) or azp; each one present must be this app.
    // aud appears only when the client asks for a resource. The app asks for none, so Clerk may
    // fill in its own issuer; with iss and the app pinned above, that is still a token for this app.
    const { payload } = await jwtVerify(token, k as CryptoKey, {
      issuer: env.CLERK_ISSUER,
      typ: "at+jwt",
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp"],
    });
    if (payload.client_id === undefined && payload.azp === undefined) return refused(token, "no client_id or azp");
    // The client is the one named in client_id, else azp; it must be one of this instance's apps,
    // and every other place that names a client must name that same one.
    const apps = [env.CLERK_AUDIENCE, env.CLERK_MAC_AUDIENCE, env.CLERK_WEB_AUDIENCE].filter((a): a is string => !!a);
    const app = (payload.client_id ?? payload.azp) as unknown;
    if (typeof app !== "string" || !apps.includes(app)) return refused(token, `${payload.client_id !== undefined ? "client_id" : "azp"} isn't this app`);
    if (payload.azp !== undefined && payload.azp !== app) return refused(token, "azp isn't this app");
    if (payload.aud !== undefined) {
      const auds = [payload.aud].flat();
      const issuer = env.CLERK_ISSUER.replace(/\/+$/, "");
      const matched = auds.includes(app)
        ? "this app"
        : auds.some((a) => typeof a === "string" && a.replace(/\/+$/, "") === issuer)
          ? "the issuer"
          : null;
      if (!matched) return refused(token, "aud doesn't name this app");
      console.info(`relay: sign-in token accepted; aud matched ${matched}`);
    }
    if (!/^user_\w+$/.test(payload.sub!)) return refused(token, "sub isn't a user");
    return { user: payload.sub!, exp: payload.exp! * 1000, issuer: trimmed(picked.CLERK_ISSUER)! };
  } catch (e) {
    return refused(token, reason(e));
  }
}

/** Why jose refused a token, in words with no claim values. */
function reason(e: unknown): string {
  if (e instanceof errors.JWTExpired) return "expired";
  if (e instanceof errors.JWTClaimValidationFailed) {
    return `"${e.claim}" ${e.reason}`;
  }
  if (e instanceof errors.JWSSignatureVerificationFailed) return "bad signature";
  if (e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid) return "couldn't read Clerk's keys, not the token's fault";
  // Anything else may be the key fetch, the relay's settings or the token: name it, don't guess.
  return e instanceof errors.JOSEError ? e.code : e instanceof Error ? e.name : "unexpected error";
}

/**
 * Logs why a token was refused and which claims it carried: names only, since a value could identify
 * someone. The token may be forged, so only plain names are shown, at most 20 of them.
 */
function refused(token: string, why: string): null {
  let names = "unreadable";
  try {
    const all = Object.keys(decodeJwt(token)).sort();
    const plain = all.filter((n) => /^[A-Za-z0-9_.:-]{1,40}$/.test(n)).slice(0, 20);
    names = plain.join(",") + (all.length > plain.length ? ` (+${all.length - plain.length} others)` : "");
  } catch {
    // Not a JWT at all.
  }
  console.warn(`relay: sign-in token refused (${why}); its claims: ${names}`);
  return null;
}

/** The user's role, name, email and photo in the org, from Clerk's Backend API; null if not a member.
 *  `issuer` is their token's: the instance that holds both the user and the org. */
export async function membership(settings: ClerkEnv, org: string, user: string, issuer: string | undefined): Promise<Person | null> {
  const env = instanceFor(settings, issuer);
  if (!env.CLERK_SECRET_KEY) throw new ClerkUnavailable("no secret key");
  const url = new URL(`/v1/organizations/${org}/memberships`, env.CLERK_API_URL ?? "https://api.clerk.com");
  url.searchParams.set("user_id", user);
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` }, signal: AbortSignal.timeout(5_000) });
  } catch {
    throw new ClerkUnavailable("unreachable");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ClerkUnavailable(`status ${res.status}`);
  const body = await res
    .json<{ data?: { role: string; organization?: { name?: unknown }; public_user_data?: { user_id?: string; first_name?: string | null; last_name?: string | null; identifier?: string | null; has_image?: boolean; image_url?: string } }[] }>()
    .catch(() => {
      throw new ClerkUnavailable("unreadable answer");
    });
  const m = body.data?.find((d) => d.public_user_data?.user_id === user);
  if (!m) return null;
  const u = m.public_user_data!;
  const email = u.identifier ?? "";
  const person: Person = { role: m.role, name: personName([u.first_name, u.last_name].filter(Boolean).join(" ")), email, photo: photoOf(u), issuer: trimmed(env.CLERK_ISSUER) };
  const org_name = typeof m.organization?.name === "string" ? m.organization.name.trim() : "";
  if (org_name) person.org_name = org_name;
  return person;
}

/** Verified Clerk profile for a project-scoped room; project admission is kept by the room. Its
 *  `verified` addresses are those that prove who the person is to an invite: verified by a mailbox
 *  proof, in an instance that counts (`countsForDomains`). `uncounted` is filled with the person's
 *  other verified ones. */
export async function profile(settings: ClerkEnv, user: string, issuer: string | undefined, uncounted?: string[]): Promise<Person | null> {
  return personFrom(settings, await clerkUser(settings, user, issuer), issuer, uncounted);
}

/** What checks an invite to an address needs: Clerk, and the codes people typed (`addressProof.ts`). */
export type InviteEnv = ClerkEnv & { DIRECTORY: DurableObjectNamespace<Directory> };

/** `profile`, with the addresses the person proved by a code emailed here among those that take an
 *  invite (`verified`), and so not in `uncounted`. Only for invites sent to an address: nothing else
 *  counts these. `provable` is filled with those of `uncounted` that a code would make count. */
export async function inviteProfile(settings: InviteEnv, user: string, issuer: string | undefined, uncounted: string[] = [], provable: string[] = []): Promise<Person | null> {
  const data = await clerkUser(settings, user, issuer);
  // Before `personFrom`, which keeps only the addresses that count.
  const { proved, waiting } = await byCode(settings, user, issuer, data);
  const person = personFrom(settings, data, issuer, uncounted);
  if (!person) return null;
  person.verified = [...new Set([...person.verified ?? [], ...proved])];
  uncounted.splice(0, uncounted.length, ...uncounted.filter((a) => !person.verified!.includes(a)));
  provable.push(...waiting.map((h) => h.address).filter((a) => !person.verified!.includes(a)));
  return person;
}

/** `address` as Clerk holds it for `user`, when a code emailed to it would let it take invites.
 *  "proved" when it can already, null when it isn't theirs or no code can help. */
export async function provableAddress(settings: InviteEnv, user: string, issuer: string, address: unknown): Promise<Held | "proved" | null> {
  const wanted = inviteAddress(address);
  const data = wanted && await clerkUser(settings, user, issuer);
  if (!data || data.banned || data.locked) return null;
  const { proved, waiting } = await byCode(settings, user, issuer, data);
  if (proved.includes(wanted) || personFrom(settings, data, issuer)?.verified?.includes(wanted)) return "proved";
  return waiting.find((h) => h.address === wanted) ?? null;
}

/** The person's addresses verified only on another provider's word, in an instance that counts: those
 *  they typed an emailed code for, and those still waiting for one. A proof counts for the very
 *  address, by Clerk's id, that it was made for. */
async function byCode(settings: InviteEnv, user: string, issuer: string | undefined, data: ClerkUser | null): Promise<{ proved: string[]; waiting: Held[] }> {
  const from = trimmed(issuer) ?? "";
  const open = !data || !countsForDomains(settings, issuer) ? [] : (data.email_addresses ?? []).filter(needsCode).flatMap((e): Held[] => {
    const address = inviteAddress(e.email_address);
    return address ? [{ issuer: from, id: e.id, address }] : [];
  });
  if (!open.length) return { proved: [], waiting: [] };
  let kept: { id: string; address: string }[];
  try {
    kept = await settings.DIRECTORY.get(settings.DIRECTORY.idFromName(user)).addressProofs(from);
  } catch { throw new ClerkUnavailable("the proofs can't be read"); }
  const has = (h: Held) => kept.some((k) => k.id === h.id && k.address === h.address);
  return { proved: open.filter(has).map((h) => h.address), waiting: open.filter((h) => !has(h)) };
}

/** `profile`, with the GitHub account linked to it (`linkedGithub`), in one read. Apart from `profile`,
 *  so that no room can keep it. */
export async function profileWithGithub(settings: ClerkEnv, user: string, issuer: string | undefined): Promise<{ person: Person; github: string } | null> {
  const data = await clerkUser(settings, user, issuer);
  const github = data && countsForDomains(settings, issuer) ? linkedGithub(data.external_accounts) : "";
  const person = personFrom(settings, data, issuer);
  return person && { person, github };
}

/** GitHub's own id for the account linked to a person, or "" when they linked none, or more than one,
 *  since nothing then says which is meant. Only a link made by signing in at GitHub from Clerk's own
 *  page counts (`oauth_github`), and only while Clerk calls it verified. */
export function linkedGithub(accounts: ClerkUser["external_accounts"]): string {
  const ids = new Set((accounts ?? []).flatMap((a) =>
    a.provider === "oauth_github" && a.verification?.status === "verified" && a.verification.strategy === "oauth_github" ? [a.provider_user_id] : []));
  const [id] = ids;
  return ids.size === 1 && typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) ? id : "";
}

function personFrom(settings: ClerkEnv, data: ClerkUser | null, issuer: string | undefined, uncounted?: string[]): Person | null {
  if (!data || data.banned || data.locked) return null;
  const email = data.email_addresses?.find((e) => e.id === data.primary_email_address_id)?.email_address ?? "";
  const claimed = data.email_addresses ?? [];
  data.email_addresses = countsForDomains(settings, issuer) ? claimed.filter(provesMailbox) : [];
  for (const e of claimed) {
    const address = e.verification?.status === "verified" && inviteAddress(e.email_address);
    if (address && !data.email_addresses.includes(e)) uncounted?.push(address);
  }
  const name = nameOf(data);
  const listed = (list: typeof claimed) => list.flatMap((e) => (e.verification?.status === "verified" && inviteAddress(e.email_address)) || []);
  return { role: "project:member", name, email, photo: photoOf(data), issuer: trimmed(instanceFor(settings, issuer).CLERK_ISSUER), verified: listed(data.email_addresses), addresses: listed(claimed), domains: verifiedDomains(data.email_addresses) };
}

/** Every address Clerk verified for `user`, as Clerk writes it, so also one that can't be invited.
 * None for a user Clerk doesn't know. Throws ClerkUnavailable as `profile` does and, when `active`,
 * for a user Clerk doesn't know, banned or locked, so then none means they have no verified address. */
export async function verifiedAddresses(settings: ClerkEnv, user: string, issuer: string | undefined, active = false): Promise<string[]> {
  const data = await clerkUser(settings, user, issuer);
  if (active && (!data || data.banned || data.locked)) throw new ClerkUnavailable("not an active user");
  if (!data) return [];
  return (data.email_addresses ?? []).flatMap((e) => (e.verification?.status === "verified" && e.email_address) || []);
}

/** The addresses Clerk verified for `user`, banned or locked ones' too, written as invites write them, or
 *  null when Clerk doesn't know them. Throws ClerkUnavailable as `profile` does. */
export async function knownAddresses(settings: ClerkEnv, user: string, issuer: string | undefined): Promise<string[] | null> {
  const data = await clerkUser(settings, user, issuer);
  return data && (data.email_addresses ?? []).flatMap((e) => (e.verification?.status === "verified" && inviteAddress(e.email_address)) || []);
}

type ClerkUser = {
  id?: string; first_name?: string | null; last_name?: string | null; username?: string | null;
  banned?: boolean; locked?: boolean; primary_email_address_id?: string | null;
  email_addresses?: ClerkAddress[]; has_image?: boolean; image_url?: string;
  external_accounts?: { provider?: string; provider_user_id?: string; verification?: { status?: string; strategy?: string } | null }[];
};

/** Clerk's record of `user`, or null when Clerk doesn't know them. */
async function clerkUser(settings: ClerkEnv, user: string, issuer: string | undefined): Promise<ClerkUser | null> {
  const env = instanceFor(settings, issuer);
  if (!env.CLERK_SECRET_KEY) throw new ClerkUnavailable("no secret key");
  let res: Response;
  try {
    res = await fetch(new URL(`/v1/users/${user}`, env.CLERK_API_URL ?? "https://api.clerk.com"), {
      headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` }, signal: AbortSignal.timeout(5_000),
    });
  } catch { throw new ClerkUnavailable("unreachable"); }
  if (res.status === 404) return null;
  if (!res.ok) throw new ClerkUnavailable(`status ${res.status}`);
  const data = await res.json<ClerkUser>().catch(() => { throw new ClerkUnavailable("unreadable answer"); });
  if (!data || data.id !== user) throw new ClerkUnavailable("wrong profile");
  return data;
}

const nameOf = (data: ClerkUser) => personName([data.first_name, data.last_name].filter(Boolean).join(" ").trim()) || personName(data.username ?? "");

/** The names of `users`, by id, for a list the owner of a page reads: on one line, and without the marks
 *  that turn the text beside a name around. Each instance is asked for all of them, 100 at a time, as an id is
 *  one instance's own. Someone with no name there has an empty one; someone Clerk doesn't know, or can't be
 *  asked about now, is left out. */
export async function userNames(settings: ClerkEnv, users: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>(), ids = [...new Set(users)];
  const asks = instances(settings).flatMap((env) => Array.from({ length: Math.ceil(ids.length / 100) }, async (_, n) => {
    const url = new URL("/v1/users", env.CLERK_API_URL ?? "https://api.clerk.com");
    url.searchParams.set("limit", "100");
    for (const id of ids.slice(n * 100, n * 100 + 100)) url.searchParams.append("user_id", id);
    const res = await fetch(url, { headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new ClerkUnavailable(`status ${res.status}`);
    for (const user of await res.json<ClerkUser[]>()) if (user.id) names.set(user.id, nameOf(user).replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").trim());
  }));
  for (const ask of await Promise.allSettled(asks)) if (ask.status === "rejected") console.error("names not read:", ask.reason instanceof ClerkUnavailable ? ask.reason.message : "unreachable");
  return names;
}

/** Whether `user` can sign in with an address at exactly `domain` that Clerk verified by a mailbox
 *  proof. A banned or locked user, or one Clerk doesn't know, never is. Throws ClerkUnavailable. */
export async function verifiedAt(settings: ClerkEnv, user: string, issuer: string | undefined, domain: string): Promise<boolean> {
  return (await profile(settings, user, issuer))?.domains?.includes(domain) ?? false;
}

/** What a new team is called; the hosted sign-in page names the one it makes the same way. */
export const OWN_ORG_NAME = "Yoke project";

/** Clerk refused to make an org (organizations off, a per-person limit): asking again won't help. */
export class OrgRefused extends Error {}

type Org = { id: string; name: string | null; created: number };

/**
 * The org Yoke made for `user` (they are its admin), making one now when there is none, so a
 * signed-in person can always share a project without being added to anyone's team first. Only an
 * org made for them counts: one they administer for others (a company's) is never picked.
 */
export async function ownOrg(settings: ClerkEnv, user: string, issuer: string): Promise<{ id: string; name: string | null }> {
  const env = instanceFor(settings, issuer);
  if (!env.CLERK_SECRET_KEY) throw new ClerkUnavailable("no secret key");
  const api = env.CLERK_API_URL ?? "https://api.clerk.com";
  const headers = { authorization: `Bearer ${env.CLERK_SECRET_KEY}`, "content-type": "application/json" };
  const ask = async (url: URL, init: RequestInit = {}) => {
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(5_000) });
    } catch {
      throw new ClerkUnavailable("unreachable");
    }
    // Only a refusal asking again won't fix; a rate limit, timeout or bad relay key is an outage.
    if (init.method === "POST" && [400, 402, 403, 422].includes(res.status)) throw new OrgRefused(`status ${res.status}`);
    if (!res.ok) throw new ClerkUnavailable(`status ${res.status}`);
    return res.json<any>().catch(() => {
      throw new ClerkUnavailable("unreadable answer");
    });
  };
  // Oldest first, so every caller settles on the same one.
  const owned = async (): Promise<Org[]> => {
    const list = new URL(`/v1/users/${user}/organization_memberships`, api);
    list.searchParams.set("limit", "500");
    const rows: { role?: string; organization?: Record<string, unknown> }[] = (await ask(list)).data ?? [];
    return rows
      .flatMap((m) => {
        const o = m.organization;
        if (m.role !== "org:admin" || typeof o?.id !== "string" || !/^org_\w+$/.test(o.id)) return [];
        const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : null;
        const meta = o.public_metadata as { yoke_owner?: unknown } | undefined;
        // The sign-in page's first team carries no mark, only its name.
        return meta?.yoke_owner === user || name === OWN_ORG_NAME ? [{ id: o.id, name, created: Number(o.created_at) || 0 }] : [];
      })
      // Ties on id by plain code-point order, which no runtime's locale changes, so every
      // caller, the sign-in page included, agrees on which is first.
      .sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };
  const found = (await owned())[0];
  if (found) return { id: found.id, name: found.name };
  const made = await ask(new URL("/v1/organizations", api), {
    method: "POST",
    body: JSON.stringify({ name: OWN_ORG_NAME, created_by: user, public_metadata: { yoke_owner: user } }),
  });
  if (typeof made?.id !== "string" || !/^org_\w+$/.test(made.id)) throw new ClerkUnavailable("unreadable new org");
  // Two requests at once can each make one: keep the oldest and take back ours if it isn't.
  const first = (await owned())[0];
  if (first && first.id !== made.id) {
    const gone = await fetch(new URL(`/v1/organizations/${made.id}`, api), { method: "DELETE", headers, signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (!gone?.ok) console.warn(`relay: couldn't delete a duplicate own org (${gone ? `status ${gone.status}` : "unreachable"})`);
    return { id: first.id, name: first.name };
  }
  return { id: made.id, name: OWN_ORG_NAME };
}
