// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LinkRow, LinkView } from "../linkDeviceLogic";
import { devicesSection, linkOffered, openLinkDevice, readLinkOffer } from "./linkDevice";

const view = (more: Partial<LinkView> = {}): LinkView => ({
  side: "new", code: null, confirmed: false, rows: [], copied: 0, no_list: true, met: false, list_failed: false, waiting: false, unreached: false, over: null, until: null, link_again: false, ...more,
});
const rows = (...states: LinkRow["state"][]): LinkRow[] => states.map((state, i) => ({ name: ["Orchard", "Harbor", null][i], state, chunks: null }));
const listed = (r: LinkRow[], more: Partial<LinkView> = {}) => view({ confirmed: true, no_list: false, met: true, rows: r, copied: r.filter((x) => x.state === "copied").length, ...more });

let now: LinkView | null;
let calls: [string, unknown][];
let answer: (cmd: string, args: unknown) => unknown;
const call = ((cmd: string, args?: Record<string, unknown>) => {
  calls.push([cmd, args]);
  return Promise.resolve().then(() => answer(cmd, args));
}) as never;
const settle = () => vi.advanceTimersByTimeAsync(0);
const poll = () => vi.advanceTimersByTimeAsync(1000);
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.link-device");
const text = () => dialog()!.textContent!;
const buttons = () => [...dialog()!.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
const press = (label: string) => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const said = () => calls.map(([c]) => c).filter((c) => c !== "device_link_view");
const escape = () => dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  now = view();
  answer = () => now;
});
afterEach(() => {
  dialog()?.remove();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const open = async (side: "new" | "old") => {
  openLinkDevice(call, side);
  await settle();
};

it("is offered only when this Yoke links devices", async () => {
  const drawn = vi.fn();
  answer = () => { throw new Error("no such command"); };
  await readLinkOffer(call, drawn);
  expect([linkOffered(), devicesSection(() => {}), drawn.mock.calls.length]).toEqual([false, null, 0]);
  answer = () => true;
  await readLinkOffer(call, drawn);
  expect([linkOffered(), drawn.mock.calls.length]).toEqual([true, 1]);
  const go = vi.fn();
  devicesSection(go)!.querySelector("button")!.click();
  expect(go).toHaveBeenCalledOnce();
});

it.each(["new", "old"] as const)("on the %s Mac waits, shows the code, and confirms that very code", async (side) => {
  await open(side);
  expect(calls[0]).toEqual(["device_link_open", { side }]);
  expect(text()).toContain("Waiting for your other Mac");
  expect(buttons()).toEqual(["Close", "Cancel"]);
  now = view({ side, code: "012345" });
  await poll();
  expect(dialog()!.querySelector("output")!.textContent).toBe("012 345");
  expect(buttons()).toEqual(["Close", "Cancel", "They don't match", "Confirm"]);
  now = view({ side, code: "012345", confirmed: true });
  if (side === "old") dialog()!.querySelector("input")!.value = " Ann's iMac ";
  press("Confirm");
  await settle();
  expect(calls.at(-1)).toEqual(["device_link_confirm", { code: "012345", name: side === "old" ? "Ann's iMac" : "" }]);
  expect(text()).toContain("Waiting for your other Mac");
  expect(dialog()!.querySelector("output")!.textContent).toBe("012 345");
  expect(text()).toContain("If it shows this same code, press Confirm there too. If it shows another, press Cancel.");
  expect(buttons()).toEqual(["Cancel"]);
});

it("says the code changed, and shows the next only after Link again", async () => {
  now = view({ side: "old", code: "012345" });
  await open("old");
  now = view({ side: "old", over: "replaced", link_again: true });
  await poll();
  expect(dialog()!.querySelector("h2")!.textContent).toBe("The code changed");
  expect(text()).toContain("compare the new code on both Macs");
  expect(dialog()!.querySelector("output")).toBeNull();
  expect(buttons()).toEqual(["Close", "Close", "Link again"]);
});

it("says when Yoke's server can't be reached", async () => {
  now = view({ unreached: true });
  await open("new");
  expect(text()).toContain("Can't reach Yoke's server");
});

it("asks the old Mac's person for a name, and keeps what they type while it redraws", async () => {
  now = view({ side: "old", code: "012345" });
  await open("old");
  const name = dialog()!.querySelector("input")!;
  name.focus();
  name.value = "";
  press("Confirm");
  await settle();
  expect(said()).toEqual(["device_link_open"]);
  expect(dialog()!.querySelector("[role=alert]")!.textContent).toBe("Give your new Mac a name.");
  name.value = "Stud";
  name.dispatchEvent(new Event("input"));
  expect(dialog()!.querySelector("[role=alert]")).toBeNull();
  now = view({ side: "old", code: "012345", waiting: true });
  await poll();
  expect([dialog()!.querySelector("input")!.value, document.activeElement === name]).toEqual(["Stud", true]);
});

it("the new Mac has no name to give", async () => {
  now = view({ code: "012345" });
  await open("new");
  expect(dialog()!.querySelector("input")).toBeNull();
});

it.each(["Cancel", "Close", "Escape"])("%s before Confirm ends it on this Mac's side", async (how) => {
  now = view({ code: "012345" });
  await open("new");
  if (how === "Escape") escape();
  else if (how === "Close") dialog()!.querySelector<HTMLButtonElement>(".dialog-x")!.click();
  else press("Cancel");
  await settle();
  expect(said()).toEqual(["device_link_open", "device_link_close"]);
  expect(dialog()).toBeNull();
  await poll();
  expect(calls.length).toBe(2);
});

it("once it copies, only Cancel ends it", async () => {
  now = listed(rows("copied", "waiting"));
  await open("new");
  escape();
  expect(dialog()).not.toBeNull();
  expect(buttons()).toEqual(["Cancel"]);
  press("Cancel");
  await settle();
  expect(said()).toEqual(["device_link_open", "device_link_close"]);
});

it("says the codes don't match", async () => {
  now = view({ code: "012345" });
  await open("new");
  now = view({ over: "mismatch", link_again: true });
  press("They don't match");
  await settle();
  expect(calls.at(-1)).toEqual(["device_link_mismatch", { code: "012345" }]);
  expect(text()).toContain("Someone may be in the way");
  now = view();
  press("Link again");
  await settle();
  expect(said().at(-1)).toBe("device_link_again");
  expect(text()).toContain("Waiting for your other Mac");
});

it("lists each project once, and tries again only one that didn't finish, on the new Mac", async () => {
  now = listed(rows("copied", "failed", "removed"));
  await open("new");
  const items = () => [...dialog()!.querySelectorAll("li")].map((li) => li.textContent);
  expect(items()).toEqual(["OrchardCopied", "HarborDidn't finishTry again", "Project 3 of 3Can't be copied. This Mac was removed from the project"]);
  expect(text()).toContain("1 of 3 projects copied");
  now = listed(rows("copied", "copied", "removed"), { over: "finished" });
  press("Try again");
  await settle();
  expect(calls.at(-1)).toEqual(["device_link_retry", { project: 1 }]);
  // Finished, though one can't be copied: nothing another link would change.
  expect(text()).toContain("Your Macs are linked");
  expect(buttons()).toEqual(["Close", "Close"]);
});

it("the old Mac shows the same rows with no Try again", async () => {
  now = listed(rows("copied", "failed"), { side: "old", list_failed: true });
  await open("old");
  expect(text()).toContain("Didn't finish");
  expect(buttons()).toEqual(["Cancel"]);
});

it("never shows a list it couldn't get whole as finished", async () => {
  now = listed(rows("copied", "unlisted"), { list_failed: true });
  await open("new");
  expect(dialog()!.querySelector("[role=alert]")!.textContent).toContain("Couldn't get the whole list");
  expect(text()).not.toContain("linked");
  press("Try again");
  await settle();
  expect(calls.at(-1)).toEqual(["device_link_retry", { project: null }]);
});

it("a link that ran out names what wasn't copied and offers another", async () => {
  now = listed(rows("copied", "waiting", "failed"), { over: "expired", link_again: true });
  await open("new");
  const left = [...dialog()!.querySelectorAll("li")].map((li) => li.textContent);
  expect(left).toEqual(["OrchardCopied", "HarborNot copied", "Project 3 of 3Didn't finish"]);
  expect(buttons()).toEqual(["Close", "Close", "Link again"]);
});

it("says when the other Mac is silent, and can be cancelled", async () => {
  now = listed(rows("copying"), { waiting: true });
  await open("new");
  expect(dialog()!.querySelector("[role=status]")!.textContent).toBe("Waiting for your other Mac");
  expect(buttons()).toEqual(["Cancel"]);
});

it("a sign-out elsewhere shows it as over, with nothing to press but Close", async () => {
  now = view({ code: "012345" });
  await open("new");
  now = null;
  await poll();
  expect(text()).toContain("It was cancelled");
  expect(buttons()).toEqual(["Close", "Close"]);
});

/** What can come while a press is out: another press, a read begun before it, and Cancel, each
 *  with the press going through and failing. */
it.each([true, false])("while Confirm is out (goes through: %s)", async (ok) => {
  now = view({ code: "012345" });
  await open("new");
  let read!: (v: LinkView) => void;
  let done!: () => void;
  answer = (cmd) => cmd === "device_link_view" ? new Promise((r) => (read = r))
    : new Promise((r, no) => (done = () => (ok ? r(view({ confirmed: true })) : no({ kind: "stopped", message: "Everything is stopped." }))));
  await poll();
  press("Confirm");
  await settle();
  const asked = calls.length;
  press("They don't match");
  await poll();
  expect(calls.length, "neither a second press nor a read").toBe(asked);
  read(view({ code: "999999" }));
  await settle();
  expect(text(), "an older read changes nothing").toContain("012 345");
  done();
  await settle();
  if (ok) expect(text()).toContain("press Confirm there too");
  else {
    expect(dialog()!.querySelector("[role=alert]")).not.toBeNull();
    expect(text()).toContain("012 345");
    expect(dialog()!.querySelector<HTMLButtonElement>(".btn.primary")!.disabled).toBe(false);
  }
});

it.each([true, false])("Cancel while Confirm is out closes at once (goes through: %s)", async (ok) => {
  now = view({ code: "012345" });
  await open("new");
  let done!: () => void;
  answer = () => new Promise((r, no) => (done = () => (ok ? r(view({ confirmed: true })) : no({ kind: "failed", message: "x" }))));
  press("Confirm");
  await settle();
  const confirmed = done;
  press("Cancel");
  await settle();
  expect(said().slice(-2)).toEqual(["device_link_confirm", "device_link_close"]);
  confirmed();
  await poll();
  expect(dialog()).toBeNull();
});

it("a window closed before it opened is closed on the Mac's side once it has", async () => {
  let done!: () => void;
  answer = (cmd) => (cmd === "device_link_open" ? new Promise((r) => (done = () => r(view()))) : null);
  await open("new");
  press("Cancel");
  await settle();
  done();
  await settle();
  expect(said()).toEqual(["device_link_open", "device_link_close", "device_link_close"]);
});

it("one that couldn't open says so and can try again", async () => {
  answer = () => { throw { kind: "refused", message: "Yoke couldn't open this Mac's own key. Try again." }; };
  await open("new");
  expect(dialog()!.querySelector("[role=alert]")!.textContent).toContain("couldn't open this Mac's own key");
  answer = () => view();
  press("Try again");
  await settle();
  expect(calls.at(-1)).toEqual(["device_link_open", { side: "new" }]);
  expect(text()).toContain("Waiting for your other Mac");
});

it("asks for the other Mac's Confirm until it has come, though the old Mac knows the list", async () => {
  now = listed(rows("waiting", "waiting"), { side: "old", met: false, waiting: true });
  await open("old");
  expect(text()).toContain("press Confirm there too");
  expect(text()).not.toContain("Copying");
  now = listed(rows("copying", "waiting"), { side: "old" });
  await poll();
  expect(text()).toContain("Copying your projects");
});
