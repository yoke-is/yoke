// What Settings says about signing in, from what the app's Rust reports.

export interface Person {
  sub: string;
  name: string;
  email: string;
}

export type Account =
  | { kind: "not_configured" }
  | { kind: "signed_out" }
  | { kind: "signed_in"; person: Person }
  /** Couldn't tell, say with Clerk unreachable: what went wrong, in words. */
  | { kind: "unknown"; error: string };

export interface AccountView {
  lines: string[];
  action: { label: string; does: "sign_in" | "sign_out"; busy: boolean } | null;
}

/** What is in flight: the sign-in sheet is up, or a sign-out is under way. */
export type Pending = "sign_in" | "sign_out" | null;

/** `account` is null until the app has read it. */
export function accountView(account: Account | null, pending: Pending): AccountView {
  const signIn = { label: "Sign up or log in", does: "sign_in" as const, busy: false };
  if (pending === "sign_in") {
    return {
      lines: ["Finish signing in on the page that opened."],
      action: { ...signIn, label: "Signing in…", busy: true },
    };
  }
  if (!account) return { lines: ["Checking your sign-in…"], action: null };
  switch (account.kind) {
    case "not_configured":
      return { lines: ["Sign-in isn't set up in this build of Yoke."], action: null };
    case "signed_out":
      return { lines: ["Log in with the same Yoke account as your Mac."], action: signIn };
    case "signed_in": {
      const { name, email } = account.person;
      const lines = [`Signed in as ${name || email || "you"}`];
      if (name && email) lines.push(email);
      const out = pending === "sign_out";
      return { lines, action: { label: out ? "Signing out…" : "Sign out", does: "sign_out", busy: out } };
    }
    case "unknown":
      return { lines: [account.error], action: signIn };
  }
}

/**
 * Where a failed sign-in or sign-out's reason goes: when Settings already shows why it
 * couldn't tell, the newer reason takes that line, so only one reason shows.
 */
export function afterFailure(
  account: Account | null,
  error: string,
): { account: Account | null; accountError: string | null } {
  return account?.kind === "unknown"
    ? { account: { kind: "unknown", error }, accountError: null }
    : { account, accountError: error };
}

/** Whether `now`, what `cmd` left, is no longer the account `before`. A sign-in when that wasn't known
 *  (null) may be the same person again: the paired Mac answers `mismatch` when it isn't. */
export function isSomeoneElse(before: string | null, cmd: "sign_in" | "sign_out", now: Account): boolean {
  if (now.kind === "signed_in") return before !== null && now.person.sub !== before;
  return cmd === "sign_out";
}

/** A command's rejection in words for the page: Rust's own message, else a plain retry line. */
export function failure(e: unknown, fallback: string): string {
  return typeof e === "string" && e ? e : fallback;
}
