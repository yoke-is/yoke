// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { shellView, type ShellActions, type ShellState } from "./shell";

function state(over: Partial<ShellState> = {}): ShellState {
  return {
    tab: "settings",
    link: { kind: "unpaired" },
    version: null,
    scanning: false,
    pairError: null,
    account: null,
    pending: null,
    accountError: null,
    ...over,
  };
}

function actions(): ShellActions {
  return { go: vi.fn(), scan: vi.fn(), cancelScan: vi.fn(), unpair: vi.fn(), signIn: vi.fn(), signOut: vi.fn() };
}

function tap(el: HTMLElement, label: string) {
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!.click();
}

describe("the phone shell's frame", () => {
  it("marks the current tab, titles the page after it, and switches tabs on a tap", () => {
    const act = actions();
    const el = shellView(state({ tab: "waiting", link: { kind: "connected", mac: "imac" } }), act);
    expect(el.querySelector("h1")!.textContent).toBe("Waiting");
    expect(el.querySelector(".link")!.textContent).toBe("Connected to imac");
    const current = el.querySelectorAll('[aria-current="page"]');
    expect([...current].map((b) => b.textContent)).toEqual(["Waiting"]);
    tap(el, "Settings");
    expect(act.go).toHaveBeenCalledWith("settings");
  });

  it("shows the version in Settings once the app has read it", () => {
    const el = shellView(state({ version: "0.1.0" }), actions());
    expect(el.querySelector(".version")!.textContent).toBe("Yoke 0.1.0");
    expect(el.querySelector(".empty")).toBeNull();
  });
});

describe("signing in from Settings", () => {
  it("offers Sign in while signed out", () => {
    const act = actions();
    const el = shellView(state({ account: { kind: "signed_out" } }), act);
    expect(el.querySelector(".account")!.textContent).toBe("Sign in with the same Yoke account as your Mac.");
    tap(el, "Sign in");
    expect(act.signIn).toHaveBeenCalled();
  });

  it("can't be pressed twice while the sheet is up", () => {
    const el = shellView(state({ account: { kind: "signed_out" }, pending: "sign_in" }), actions());
    const b = [...el.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent === "Signing in…")!;
    expect(b.disabled).toBe(true);
  });

  it("names who is signed in, offers Sign out, and shows why the last try failed", () => {
    const act = actions();
    const el = shellView(
      state({
        account: { kind: "signed_in", person: { sub: "u1", name: "Jane Doe", email: "jane@example.com" } },
        accountError: "The Keychain couldn't be read (-25308).",
      }),
      act,
    );
    expect([...el.querySelectorAll(".account")].map((p) => p.textContent)).toEqual([
      "Signed in as Jane Doe",
      "jane@example.com",
    ]);
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("The Keychain couldn't be read (-25308).");
    tap(el, "Sign out");
    expect(act.signOut).toHaveBeenCalled();
  });
});

describe("pairing in Settings", () => {
  it("offers a scan while unpaired, with where to find the code", () => {
    const act = actions();
    const el = shellView(state(), act);
    expect(el.querySelector(".hint")!.textContent).toContain("Pair iPhone");
    tap(el, "Scan the code");
    expect(act.scan).toHaveBeenCalled();
    expect(el.textContent).not.toContain("Unpair");
  });

  it("says it is paired and offers Unpair", () => {
    const act = actions();
    const el = shellView(state({ link: { kind: "connected", mac: "imac" } }), act);
    expect(el.querySelector(".settings")!.textContent).toContain("Connected to imac");
    tap(el, "Unpair");
    expect(act.unpair).toHaveBeenCalled();
    expect(el.textContent).not.toContain("Scan the code");
  });

  it("shows why a pairing didn't happen", () => {
    const el = shellView(state({ pairError: "That isn't a Yoke pairing code." }), actions());
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("That isn't a Yoke pairing code.");
  });

  it("while scanning shows only a hint and Cancel over the camera", () => {
    const act = actions();
    const el = shellView(state({ scanning: true }), act);
    expect(el.querySelector(".tabs")).toBeNull();
    tap(el, "Cancel");
    expect(act.cancelScan).toHaveBeenCalled();
  });
});
