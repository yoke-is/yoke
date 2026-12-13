import { describe, expect, it } from "vitest";
import { opStep, type OpAccount, type OpStatus } from "./onePasswordLogic";

const a: OpAccount = { user_uuid: "AAA", email: "a@x.com", url: "x.1password.com" };
const b: OpAccount = { user_uuid: "BBB", email: "b@y.com", url: "y.1password.com" };
const none = { choice: null, chosen_account_missing: false };
const choice = { account: "AAA", vault: { id: "v1", name: "Backups" } };

describe("the 1Password setup step", () => {
  it("walks the chain one step at a time", () => {
    expect(opStep({ state: "cli_missing", ...none })).toEqual({ kind: "install" });
    expect(opStep({ state: "integration_off", ...none })).toEqual({ kind: "integration" });
    expect(opStep({ state: "account_ambiguous", accounts: [a, b], ...none })).toEqual({ kind: "account", accounts: [a, b] });
    expect(opStep({ state: "account_ambiguous", accounts: [a, b], ...none }, "BBB")).toEqual({ kind: "vault", account: b, accounts: [a, b] });
    expect(opStep({ state: "ready", account: a, ...none })).toEqual({ kind: "vault", account: a, accounts: [a] });
    expect(opStep({ state: "ready", account: a, choice, chosen_account_missing: false })).toEqual({ kind: "ready", choice, account: a });
  });

  it("goes back to the vault picker to change a saved vault", () => {
    expect(opStep({ state: "ready", account: a, choice, chosen_account_missing: false }, null, true).kind).toBe("vault");
  });

  it("never shows a slow, stopped or unreadable answer as a setup step, nor quotes 1Password's text", () => {
    const steps = (["timed_out", "stopped"] as const).map((state) => opStep({ state, ...none } as OpStatus));
    expect(steps.map((s) => s.kind)).toEqual(["retry", "retry"]);
    const odd = opStep({ state: "no_answer", message: "1Password: [ERROR] at /Users/me", ...none });
    expect(odd).toEqual({ kind: "retry", text: "1Password didn't answer." });
  });

  it("a picked account that isn't signed in any more doesn't skip the account picker", () => {
    expect(opStep({ state: "account_ambiguous", accounts: [a, b], ...none }, "ZZZ").kind).toBe("account");
  });
});
