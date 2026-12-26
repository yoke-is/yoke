// Apart from credits.ts, so a route module can open a person's account without importing what
// credits.ts imports (deploy.ts among them).
import { waitUntil } from "cloudflare:workers";
import { ClerkUnavailable, secretFor, verifiedAddresses, type ClerkEnv } from "./clerk";
import type { CreditAccount, CreditEnv } from "./credits";

/** Whether a new account gets the sign-up grant: only for a sign-in from the server's main instance. */
export function grantsSignup(env: ClerkEnv, issuer: string | undefined): boolean {
  const main = env.CLERK_ISSUER?.replace(/\/+$/, "");
  return !!main && issuer?.replace(/\/+$/, "") === main;
}

/** A domain in its ASCII form, which is one for every way to write an international one. */
function asciiDomain(domain: string): string {
  try {
    return new URL(`http://${domain}`).hostname.replace(/\.$/, "");
  } catch {
    return domain.toLowerCase();
  }
}

/** The mailbox an address delivers to: case, how an accent is encoded, a `+tag` and, at Gmail, dots
 * don't change it. */
export function mailbox(address: string): string {
  const s = address.trim().normalize("NFC");
  const at = s.lastIndexOf("@");
  let local = s.slice(0, at).toLowerCase().normalize("NFC").split("+")[0];
  let domain = asciiDomain(s.slice(at + 1));
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replaceAll(".", "");
  return `${local}@${domain}`;
}

/** The relay has no `SIGNUP_MAILBOX_KEY`, so it can't name a mailbox's record. */
export class SignupKeyMissing extends Error {}

/** The name of the object that records a mailbox's sign-up grant: the HMAC-SHA-256, in hex, of the
 * mailbox under `SIGNUP_MAILBOX_KEY`, so neither the name nor the object holds the address, and
 * without the key a guessed address can't be matched to one. Throws SignupKeyMissing without it. */
export async function signupMarker(env: CreditEnv, address: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signupKey(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(mailbox(address)));
  return `signup-mailbox:${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** `SIGNUP_MAILBOX_KEY`; without it, logs why the grant is refused and throws SignupKeyMissing. */
function signupKey(env: CreditEnv): string {
  if (env.SIGNUP_MAILBOX_KEY) return env.SIGNUP_MAILBOX_KEY;
  console.error("sign-up grant refused: SIGNUP_MAILBOX_KEY is not set");
  throw new SignupKeyMissing("SIGNUP_MAILBOX_KEY is not set");
}

async function markerOf(env: CreditEnv, address: string) {
  return env.CREDITS.get(env.CREDITS.idFromName(await signupMarker(env, address)));
}

/** Claims each of `addresses`' sign-up grant for `user`, where no other account has it, so a later
 * account at one of them gets none. */
export async function markSignupSpent(env: CreditEnv, user: string, addresses: string[]): Promise<void> {
  await Promise.all(addresses.map(async (a) => (await markerOf(env, a)).claimSignup(user)));
}

/** How long a request for an account already started waits for its mailboxes to be marked: the app
 * gives a whole credits request 5 s. */
const MARK_WAIT_MS = 2_000;

/** Marks the mailboxes of an account whose ledger had its grant before they were counted, once. The
 * account works whatever happens here: a slow try goes on after the answer, and one that fails is
 * made again later. */
async function markOlderAccount(env: CreditEnv, person: { user: string; issuer: string }, account: DurableObjectStub<CreditAccount>): Promise<void> {
  if (!env.SIGNUP_MAILBOX_KEY || !grantsSignup(env, person.issuer) || !secretFor(env, person.issuer)) return;
  const mark = async () => {
    if (!(await account.trySignupMark())) return;
    const addresses = await verifiedAddresses(env, person.user, person.issuer);
    if (!addresses.length) return;
    await markSignupSpent(env, person.user, addresses);
    await account.signupMarked();
  };
  const marking = mark().catch((e) => {
    console.warn("an older account's mailboxes weren't marked, trying again later:", e instanceof ClerkUnavailable ? e.message : "storage failed");
  });
  waitUntil(marking);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([marking, new Promise<void>((done) => { timer = setTimeout(done, MARK_WAIT_MS); })]);
  clearTimeout(timer ?? null);
}

/** Too many tries at an account that hasn't started, each of which asks Clerk. */
export class StartLimited extends Error {}

/** The credit account of a verified person, started with the sign-up grant only as `grantsSignup`
 * allows, and only when none of their verified addresses' mailboxes had one, so deleting an account
 * and signing up again with the same mailbox starts at zero. Every route that reads or spends a
 * person's credits gets their account here. Throws ClerkUnavailable when Clerk can't say whose it is,
 * and StartLimited when one that hasn't started is asked for too often.
 * A relay without the Clerk secret key can't delete an account, so there is no new account for an
 * old mailbox to tell apart: there `grantsSignup` alone decides. */
export async function creditAccount(env: CreditEnv, person: { user: string; issuer: string }) {
  const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
  const state = await account.signupState();
  if (state !== "undecided") {
    if (state === "unmarked") await markOlderAccount(env, person, account);
    return account;
  }
  if (!grantsSignup(env, person.issuer) || !secretFor(env, person.issuer)) {
    await account.open(grantsSignup(env, person.issuer));
    return account;
  }
  // Without the key no mailbox can be counted: refuse now, before asking Clerk, and decide later.
  signupKey(env);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `credits-start:${person.user}` })).success) throw new StartLimited("too many tries");
  const addresses = await verifiedAddresses(env, person.user, person.issuer, true);
  // No verified address names no mailbox to count against: decide later, once there is one.
  if (!addresses.length) throw new ClerkUnavailable("no verified address");
  // Each claim is atomic in its mailbox's object and owned by this person, so two accounts racing
  // for one mailbox can't both have it, and a retry finds its own earlier claims still its own.
  const markers = await Promise.all(addresses.map((a) => markerOf(env, a)));
  const claims = await Promise.all(markers.map((m) => m.claimSignup(person.user)));
  await account.open(claims.every(Boolean), true);
  // The ledger's first start decides, which may be another of this person's requests that read other
  // addresses: claims stay with an account that got the grant and go back from one that didn't.
  if (!(await account.hadSignupGrant())) {
    await Promise.all(markers.map((m, i) => claims[i] ? m.releaseSignup(person.user) : undefined));
  }
  return account;
}
