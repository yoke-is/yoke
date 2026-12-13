import { describe, expect, it } from "vitest";
import { opStep, type OpAccount, type OpStatus } from "./onePasswordLogic";

const a: OpAccount = { user_uuid: "AAA", email: "a@x.com", url: "x.1password.com" };
const b: OpAccount = { user_uuid: "BBB", email: "b@y.com", url: "y.1password.com" };
const none = { choice: null, accounts: [] as OpAccount[], chosen_account_missing: false };
const choice = { account: "AAA", vault: { id: "v1", name: "Backups" } };

describe("the 1Password setup step", () => {
  it("walks the chain one step at a time", () => {
    expect(opStep({ state: "cli_missing", ...none })).toEqual({ kind: "install" });
    expect(opStep({ state: "integration_off", ...none })).toEqual({ kind: "integration" });
    expect(opStep({ ...none, state: "account_ambiguous", accounts: [a, b] })).toEqual({ kind: "account", accounts: [a, b] });
    expect(opStep({ ...none, state: "account_ambiguous", accounts: [a, b] }, "BBB")).toEqual({ kind: "vault", account: b, accounts: [a, b] });
    expect(opStep({ state: "ready", account: a, ...none })).toEqual({ kind: "vault", account: a, accounts: [a] });
    expect(opStep({ state: "ready", account: a, choice, accounts: [a], chosen_account_missing: false })).toEqual({ kind: "ready", choice, account: a });
  });

  it("goes back to the vault picker to change a saved vault, or the account picker when there are two", () => {
    expect(opStep({ state: "ready", account: a, choice, accounts: [a], chosen_account_missing: false }, null, true).kind).toBe("vault");
    const two = { state: "ready" as const, account: a, choice, accounts: [a, b], chosen_account_missing: false };
    expect(opStep(two, null, true)).toEqual({ kind: "account", accounts: [a, b] });
    expect(opStep(two, "BBB", true)).toEqual({ kind: "vault", account: b, accounts: [a, b] });
  });

  it("never shows a slow, stopped or unreadable answer as a setup step, nor quotes 1Password's text", () => {
    const steps = (["timed_out", "stopped"] as const).map((state) => opStep({ state, ...none } as OpStatus));
    expect(steps.map((s) => s.kind)).toEqual(["retry", "retry"]);
    const odd = opStep({ state: "no_answer", message: "1Password: [ERROR] at /Users/me", ...none });
    expect(odd).toEqual({ kind: "retry", text: "1Password didn't answer." });
  });

  it("a picked account that isn't signed in any more doesn't skip the account picker", () => {
    expect(opStep({ ...none, state: "account_ambiguous", accounts: [a, b] }, "ZZZ").kind).toBe("account");
  });
});
