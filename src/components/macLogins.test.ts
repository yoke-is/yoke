// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signinPanel } from "./signinPanel";
import { macLogins, type MacLogins } from "./macLogins";

const LINK = "https://claude.com/cai/oauth/authorize?code=true";
beforeEach(() => vi.useFakeTimers());
afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

/** The section on the page, over a backend whose sign-in answers `state()`. */
async function page(macs: MacLogins[], state: () => unknown = () => ({ state: "open", provider: "claude", url: LINK, code: null })) {
  const call = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "remote_logins") return macs.map((m) => ({ ...m }));
    if (cmd === "remote_signin_start") return { state: "starting", provider: "claude" };
    if (cmd === "remote_signin_poll") return state();
    return null;
  });
  const el = macLogins(call as never);
  document.body.append(el);
  await vi.advanceTimersByTimeAsync(0);
  const row = (host: string) => el.querySelector(`[data-host="${host}"]`)!;
  const cmds = () => call.mock.calls.map((c) => c[0]);
  return { el, call, row, cmds };
}

it("lists each other Mac's logins, and offers a sign-in only where one can be used", async () => {
  const { el, row } = await page([{ host: "mini", logins: 1, added: [] }, { host: "imac", logins: 2, added: [], problem: "Its Kitchen is too old." }, { host: "air", logins: 0, added: [], problem: "Yoke can't reach air right now." }]);
  expect(el.hidden).toBe(false);
  expect(row("mini").querySelector(".muted")!.textContent).toBe("One Claude login.");
  expect(row("imac").querySelector(".muted")!.textContent).toBe("2 Claude logins. Its Kitchen is too old.");
  expect(row("air").querySelector(".muted")!.textContent).toBe("Yoke can't reach air right now.");
  expect([...el.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Sign in to another Claude login on mini"]);
});

it("shows nothing for a person with one Mac", async () => {
  expect((await page([])).el.hidden).toBe(true);
});

it("signs in on that Mac: its link, the code back to it, then its new number of logins", async () => {
  const macs = [{ host: "mini", logins: 1, added: [] }];
  let done = false;
  const { call, row } = await page(macs, () => (done ? { state: "saved_there", host: "mini", logins: 2 } : { state: "open", provider: "claude", url: LINK, code: null }));
  row("mini").querySelector<HTMLButtonElement>(".mac-sign-in")!.click();
  await vi.advanceTimersByTimeAsync(1100);
  expect(call).toHaveBeenCalledWith("remote_signin_start", { host: "mini" });
  expect(row("mini").querySelector(".signin")!.textContent).toContain("Claude keeps the login on mini; Yoke never has it.");
  expect(row("mini").querySelector(".mac-sign-in"), "one sign-in at a time").toBeNull();
  const code = row("mini").querySelector<HTMLInputElement>('input[name="signin-code"]')!;
  code.value = "abc#def";
  [...row("mini").querySelectorAll("button")].find((b) => b.textContent === "Send code")!.click();
  expect(call).toHaveBeenCalledWith("remote_signin_code", { code: "abc#def" });
  done = true;
  macs[0].logins = 2;
  await vi.advanceTimersByTimeAsync(1100);
  expect(row("mini").querySelector(".signin")!.textContent).toBe("Signed in on mini. It now has 2 Claude logins its agents can start on.");
  expect(row("mini").querySelector(".muted")!.textContent).toBe("2 Claude logins.");
  expect(row("mini").querySelector(".mac-sign-in")).not.toBeNull();
});

it("ends the sign-in on that Mac when Settings closes", async () => {
  const { el, row, cmds } = await page([{ host: "mini", logins: 1, added: [] }]);
  row("mini").querySelector<HTMLButtonElement>(".mac-sign-in")!.click();
  await vi.advanceTimersByTimeAsync(1100);
  expect(cmds()).not.toContain("remote_signin_cancel");
  el.remove();
  await vi.advanceTimersByTimeAsync(1100);
  expect(cmds()).toContain("remote_signin_cancel");
  expect(cmds()).not.toContain("account_signin_cancel");
});

it("a sign-in on another Mac leaves this Mac's own one its Cancel", async () => {
  const { call, row, cmds } = await page([{ host: "mini", logins: 1, added: [] }]);
  const mine = signinPanel({ call: call as never, backend: "claude" });
  document.body.append(mine.el);
  mine.begin();
  row("mini").querySelector<HTMLButtonElement>(".mac-sign-in")!.click();
  await vi.advanceTimersByTimeAsync(0);
  mine.cancel();
  expect(cmds()).toContain("account_signin_cancel");
  expect(cmds()).not.toContain("remote_signin_cancel");
});

it("removes a login Yoke added there once the person confirms, and says why when it can't", async () => {
  const macs: MacLogins[] = [{ host: "mini", logins: 2, added: [{ id: "01new", at: 1_800_000_000_000 }] }];
  const { el, call, row } = await page(macs);
  const press = async (confirm: string) => {
    row("mini").querySelector<HTMLButtonElement>(".mac-login-remove")!.click();
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === confirm)!.click();
    await vi.advanceTimersByTimeAsync(0);
  };
  await press("Cancel");
  expect(call).not.toHaveBeenCalledWith("remote_login_remove", expect.anything());
  call.mockImplementationOnce(async () => { throw "An agent on mini is using that login. Remove or move the agent first."; });
  await press("Remove login");
  expect(call).toHaveBeenCalledWith("remote_login_remove", { host: "mini", id: "01new" });
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("An agent on mini is using that login.");
  let finish = () => {};
  call.mockImplementationOnce(() => new Promise((done) => { finish = () => done(null); }));
  await press("Remove login");
  const button = row("mini").querySelector<HTMLButtonElement>(".mac-login-remove")!;
  expect([button.textContent, button.disabled]).toEqual(["Removing…", true]);
  macs[0] = { host: "mini", logins: 1, added: [] };
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(row("mini").querySelector(".mac-login-remove")).toBeNull();
  expect(el.querySelector('[role="alert"]')).toBeNull();
});
