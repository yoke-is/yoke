// Settings > 1Password: which setup step to show, from the core's `op_status`. The chain goes one
// step at a time (install the CLI, turn on the app's CLI integration, pick an account when more
// than one is signed in, pick a vault), and an answer Yoke can't read is never guessed into a step.

export interface OpAccount {
  user_uuid: string;
  email: string;
  url: string;
}

export interface OpVault {
  id: string;
  name: string;
}

export interface OpChoice {
  account: string;
  vault: OpVault;
}

export type OpStatus = (
  | { state: "cli_missing" | "integration_off" | "timed_out" | "stopped" }
  | { state: "account_ambiguous"; accounts: OpAccount[] }
  | { state: "ready"; account: OpAccount }
  | { state: "no_answer"; message: string }
) & { choice: OpChoice | null; chosen_account_missing: boolean };

export type OpStep =
  | { kind: "install" }
  | { kind: "integration" }
  | { kind: "account"; accounts: OpAccount[] }
  | { kind: "vault"; account: OpAccount; accounts: OpAccount[] }
  | { kind: "ready"; choice: OpChoice; account: OpAccount }
  | { kind: "retry"; text: string };

/** The page to install the CLI from: Yoke doesn't install it. */
export const CLI_URL = "https://developer.1password.com/docs/cli/get-started/";

/**
 * The step to show. `picked` is an account the person chose here and hasn't saved a vault for
 * yet; `changing` is true after they asked to change a saved vault.
 */
export function opStep(s: OpStatus, picked: string | null = null, changing = false): OpStep {
  switch (s.state) {
    case "cli_missing":
      return { kind: "install" };
    case "integration_off":
      return { kind: "integration" };
    case "timed_out":
      return { kind: "retry", text: "1Password didn't answer in time." };
    case "stopped":
      return { kind: "retry", text: "Everything is stopped. Resume, then check again." };
    // Its text is 1Password's own; Settings says only that it didn't answer.
    case "no_answer":
      return { kind: "retry", text: "1Password didn't answer." };
    case "account_ambiguous": {
      const account = s.accounts.find((a) => a.user_uuid === picked);
      return account ? { kind: "vault", account, accounts: s.accounts } : { kind: "account", accounts: s.accounts };
    }
    case "ready":
      if (s.choice && !changing) return { kind: "ready", choice: s.choice, account: s.account };
      return { kind: "vault", account: s.account, accounts: [s.account] };
  }
}

/** Who an account is, for a picker or a sentence. */
export function accountLabel(a: OpAccount): string {
  return a.url ? `${a.email} (${a.url})` : a.email;
}
