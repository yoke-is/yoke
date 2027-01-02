import { describe, expect, it } from "vitest";
import { accountView, afterFailure, failure, type Account } from "./accountLogic";

const jane: Account = { kind: "signed_in", person: { sub: "user_1", name: "Jane Doe", email: "jane@example.com" } };

describe("what Settings says about signing in", () => {
  it("offers nothing until the app has read the sign-in", () => {
    expect(accountView(null, null)).toEqual({ lines: ["Checking your sign-in…"], action: null });
  });

  it("offers Sign up or log in while signed out, and says what is happening while the sheet is up", () => {
    expect(accountView({ kind: "signed_out" }, null).action).toEqual({ label: "Sign up or log in", does: "sign_in", busy: false });
    expect(accountView({ kind: "signed_out" }, null).lines).toEqual([
      "Log in with the same Yoke account as your Mac, so this phone can connect to it.",
      "Your Mac shows that account's email address in its Settings, under Your phone.",
    ]);
    const busy = accountView({ kind: "signed_out" }, "sign_in");
    expect(busy.lines).toEqual(["Finish signing in on the page that opened."]);
    expect(busy.action).toEqual({ label: "Signing in…", does: "sign_in", busy: true });
  });

  it("names who is signed in and offers Sign out", () => {
    expect(accountView(jane, "sign_out").action).toEqual({ label: "Signing out…", does: "sign_out", busy: true });
    expect(accountView(jane, null)).toEqual({
      lines: ["Signed in as Jane Doe", "jane@example.com"],
      action: { label: "Sign out", does: "sign_out", busy: false },
    });
    const noName: Account = { kind: "signed_in", person: { sub: "u", name: "", email: "j@example.com" } };
    expect(accountView(noName, null).lines).toEqual(["Signed in as j@example.com"]);
  });

  it("never offers a sign-in that this build can't do", () => {
    expect(accountView({ kind: "not_configured" }, null)).toEqual({
      lines: ["Sign-in isn't set up in this build of Yoke."],
      action: null,
    });
  });

  it("shows why it couldn't tell, and lets the person sign in again", () => {
    const v = accountView({ kind: "unknown", error: "Sign-in didn't finish: couldn't reach Clerk" }, null);
    expect(v.lines).toEqual(["Sign-in didn't finish: couldn't reach Clerk"]);
    expect(v.action?.does).toBe("sign_in");
  });

  it("shows one reason at a time when a sign-in fails", () => {
    const unknown: Account = { kind: "unknown", error: "Couldn't reach Clerk" };
    expect(afterFailure(unknown, "Sign-in didn't finish. Try again.")).toEqual({
      account: { kind: "unknown", error: "Sign-in didn't finish. Try again." },
      accountError: null,
    });
    expect(afterFailure(jane, "Sign-out didn't finish. Try again.")).toEqual({
      account: jane,
      accountError: "Sign-out didn't finish. Try again.",
    });
  });

  it("turns a rejection into words, never an object dump", () => {
    expect(failure("Sign-in was refused: invalid_client", "x")).toBe("Sign-in was refused: invalid_client");
    expect(failure(new Error("boom"), "Sign-in didn't finish. Try again.")).toBe("Sign-in didn't finish. Try again.");
    expect(failure("", "Try again.")).toBe("Try again.");
  });
});
