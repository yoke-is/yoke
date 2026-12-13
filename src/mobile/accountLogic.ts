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

/** `account` is null until the app has read it; `signingIn` while the sign-in sheet is up. */
export function accountView(account: Account | null, signingIn: boolean): AccountView {
  const signIn = { label: signingIn ? "Signing in…" : "Sign in", does: "sign_in" as const, busy: signingIn };
  if (signingIn) return { lines: ["Finish signing in on the page that opened."], action: signIn };
  if (!account) return { lines: ["Checking your sign-in…"], action: null };
  switch (account.kind) {
    case "not_configured":
      return { lines: ["Sign-in isn't set up in this build of Yoke."], action: null };
    case "signed_out":
      return { lines: ["Sign in with the same Yoke account as your Mac."], action: signIn };
    case "signed_in": {
      const { name, email } = account.person;
      const lines = [`Signed in as ${name || email || "you"}`];
      if (name && email) lines.push(email);
      return { lines, action: { label: "Sign out", does: "sign_out", busy: false } };
    }
    case "unknown":
      return { lines: [account.error], action: signIn };
  }
}

/** A command's rejection in words for the page: Rust's own message, else a plain retry line. */
export function failure(e: unknown, fallback: string): string {
  return typeof e === "string" && e ? e : fallback;
}
