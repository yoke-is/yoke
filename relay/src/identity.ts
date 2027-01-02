import { WorkerEntrypoint } from "cloudflare:workers";
import { ClerkUnavailable, profileWithGithub, verifyPreviewSession, verifyToken, type ClerkEnv } from "./clerk";

/** Who a sign-in belongs to. `user` is the Clerk user id and is unique only within `issuer`. */
export interface Signed {
  issuer: string;
  user: string;
  /** Only when asked for: the addresses Clerk verified as theirs by a mailbox proof, lowercased, as `profile` gives them (none from an instance that doesn't count, `countsForDomains`). */
  emails?: string[];
  /** Only when asked for: the primary address, when it is one of `emails`; otherwise "". */
  email?: string;
  /** Only when asked for: the name on the account ("" when they set none). */
  name?: string;
  /** Only when asked for, and only when they have one: GitHub's numeric id for the GitHub account linked
   *  to theirs (`linkedGithub`), never its login, which can pass to someone else. Like `emails`, none
   *  from an instance that doesn't count. */
  github?: string;
}

export type Answer = { ok: true; signed: Signed } | { ok: false; error: "signed_out" | "unavailable" };

export interface WhoamiOptions {
  /** The origin of the page a browser session token came from. Only then is one accepted, and only
   *  when Clerk pinned that token to this origin. An app's OAuth token needs no origin. */
  origin?: string;
  /** Also read the account's verified addresses, name and linked GitHub account from Clerk (one Backend API call). */
  profile?: boolean;
}

/**
 * The relay's sign-in check, for another Worker that shares this account (yoke.is's site) and has no
 * Clerk settings of its own: the same check every relay route runs, so there is one place it can be
 * wrong. The answer is always the verified token's own account. A banned or locked account, or one
 * Clerk no longer has, counts as signed out when its profile is read.
 */
export async function whoami(env: ClerkEnv, token: unknown, options: WhoamiOptions = {}): Promise<Answer> {
  if (typeof token !== "string" || !token) return { ok: false, error: "signed_out" };
  const origin = typeof options.origin === "string" && /^https:\/\/[a-z0-9.-]+$/.test(options.origin) ? options.origin : null;
  const verified = (await verifyToken(token, env)) ?? (origin ? await verifyPreviewSession(token, env, origin) : null);
  if (!verified) return { ok: false, error: "signed_out" };
  const signed: Signed = { issuer: verified.issuer, user: verified.user };
  if (!options.profile) return { ok: true, signed };
  let found;
  try {
    found = await profileWithGithub(env, verified.user, verified.issuer);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return { ok: false, error: "unavailable" };
    throw e;
  }
  if (!found) return { ok: false, error: "signed_out" };
  const { person, github } = found;
  const emails = person.verified ?? [];
  const primary = person.email.trim().toLowerCase();
  return { ok: true, signed: { ...signed, emails, email: emails.includes(primary) ? primary : "", name: person.name, ...(github && { github }) } };
}

/**
 * Reached only through a service binding (`entrypoint = "Identity"`) from a Worker on this
 * Cloudflare account. RPC has no URL, so nothing here is open to the internet.
 */
export class Identity extends WorkerEntrypoint<ClerkEnv> {
  whoami(token: unknown, options?: WhoamiOptions): Promise<Answer> {
    return whoami(this.env, token, options ?? {});
  }
}
