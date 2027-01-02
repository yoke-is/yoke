// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { DeviceAskRow, DeviceView } from "./deviceAsk";

let deviceAskRows: typeof import("./deviceAsk").deviceAskRows, deviceNotice: typeof import("./deviceAsk").deviceNotice;
beforeEach(async () => {
  vi.resetModules();
  document.body.replaceChildren();
  ({ deviceAskRows, deviceNotice } = await import("./deviceAsk"));
});

const NAMES: Record<string, string> = { m1: "Jane Doe", m2: "Bo Li" };
const row = (id: string, member: string): DeviceAskRow => ({ id, member, device: `${member}'s Mac`, at: 0, matched: false });

/** The host's list, drawn again by each redraw as the dialog does. */
function host(rows: DeviceAskRow[]) {
  const calls = { check: vi.fn(async (_id: string, _code: string) => {}), admit: vi.fn(async (_id: string) => {}) };
  const box = document.body.appendChild(document.createElement("div"));
  const draw = () => box.replaceChildren(...deviceAskRows(rows, (m) => NAMES[m], calls, draw));
  draw();
  const code = (i = 0) => box.querySelectorAll<HTMLInputElement>(".device-ask-code")[i];
  const admit = (i = 0) => box.querySelectorAll<HTMLButtonElement>(".device-ask-admit")[i];
  const type = (text: string, i = 0) => {
    code(i).focus();
    code(i).value = text;
    code(i).dispatchEvent(new Event("input"));
  };
  return { box, calls, draw, code, admit, type, rows };
}
/** A call held open until the test answers it. */
function held() {
  let ok!: () => void, fail!: (e: unknown) => void;
  const p = new Promise<void>((a, b) => { ok = a; fail = b; });
  return { p, ok, fail };
}

it("keeps Admit off until that row's own code matches", async () => {
  const h = host([row("a", "m1"), row("b", "m2")]);
  expect(h.box.textContent).toContain("Jane Doe wants this project on a new device");
  expect([h.admit(0).disabled, h.admit(1).disabled]).toEqual([true, true]);
  h.calls.check.mockImplementation(async () => { h.rows[1].matched = true; });
  h.type("65432", 1);
  expect(h.calls.check).not.toHaveBeenCalled();
  h.type("654 321", 1);
  expect(h.calls.check).toHaveBeenCalledWith("b", "654321");
  await vi.waitFor(() => expect(h.admit(1).disabled).toBe(false));
  expect(h.admit(0).disabled).toBe(true);
  h.admit(1).click();
  expect(h.calls.admit.mock.calls).toEqual([["b"]]);
});

it("says a wrong code doesn't match, never that it does, and keeps Admit off", async () => {
  const h = host([row("a", "m1")]);
  h.calls.check.mockRejectedValue({ kind: "failed", message: "The codes don't match. Someone may be in the way." });
  h.type("111111");
  await vi.waitFor(() => expect(h.box.querySelector('[role="alert"]')?.textContent).toBe("The codes don't match. Someone may be in the way."));
  expect(h.box.textContent).not.toContain("Code matches");
  expect(h.admit().disabled).toBe(true);
  // A space after it is the same try; typed over again, it is another.
  h.type("111111 ");
  expect(h.calls.check).toHaveBeenCalledTimes(1);
  h.type("11111");
  h.type("111111");
  expect(h.calls.check).toHaveBeenCalledTimes(2);
});

it("keeps what is typed, and the focus, when the list is drawn again", async () => {
  const h = host([row("a", "m1"), row("b", "m2")]);
  h.type("123");
  h.draw();
  await Promise.resolve();
  expect(h.code().value).toBe("123");
  expect(document.activeElement).toBe(h.code());
  expect(h.code(1).value).toBe("");
});

it("takes no second press or code for a row while one is being answered, and leaves other rows live", async () => {
  const h = host([row("a", "m1"), row("b", "m2")]);
  const first = held();
  h.calls.check.mockReturnValueOnce(first.p);
  h.type("123456");
  expect(h.code().readOnly).toBe(true);
  h.type("999999");
  h.type("654321", 1);
  expect(h.calls.check.mock.calls).toEqual([["a", "123456"], ["b", "654321"]]);
  // The device goes while its check is out: its row and its answer go with it.
  h.rows.splice(0, 1);
  first.fail({ kind: "failed", message: "gone" });
  await vi.waitFor(() => expect(h.box.querySelectorAll(".device-ask")).toHaveLength(1));
  expect(h.box.textContent).not.toContain("gone");
});

it("admits once however often it is pressed, and can be pressed again after a failure", async () => {
  const h = host([{ ...row("a", "m1"), matched: true }]);
  const first = held();
  h.calls.admit.mockReturnValueOnce(first.p);
  h.admit().click();
  h.admit().click();
  expect(h.calls.admit).toHaveBeenCalledTimes(1);
  first.fail({ kind: "failed", message: "Try again." });
  await vi.waitFor(() => expect(h.box.textContent).toContain("Try again."));
  h.admit().click();
  expect(h.calls.admit).toHaveBeenCalledTimes(2);
});

it("shows the member the code only to read out, and confirms only on their press", async () => {
  const calls = { ask: vi.fn(async () => {}), confirm: vi.fn(async () => {}) };
  const at = (v: DeviceView) => deviceNotice("r1", v, calls, () => {});
  const labels = (el: HTMLElement) => [...el.querySelectorAll("button")].map((b) => b.textContent);
  expect(labels(at({ step: "needed", code: null }))).toEqual(["Ask the owner"]);
  expect(labels(at({ step: "asked", code: null }))).toEqual(["Start over"]);
  const code = at({ step: "code", code: "012345" });
  expect(code.querySelector(".device-code")?.textContent).toBe("012 345");
  expect(labels(code)).toEqual(["The owner sees this code", "Start over"]);
  expect(calls.confirm).not.toHaveBeenCalled();
  code.querySelector("button")!.click();
  expect(calls.confirm).toHaveBeenCalledTimes(1);
  expect(labels(at({ step: "confirmed", code: "012345" }))).toEqual(["Start over"]);
  expect(labels(at({ step: "failed", code: null }))).toEqual(["Start over"]);
});

it("keeps one joined project's pending ask and its failure out of another's notice", async () => {
  const first = held();
  const calls = { ask: vi.fn(() => first.p), confirm: vi.fn(async () => {}) };
  const at = (room: string) => deviceNotice(room, { step: "needed", code: null }, calls, () => {});
  at("a").querySelector("button")!.click();
  expect(at("a").querySelector("button")!.disabled).toBe(true);
  expect(at("b").querySelector("button")!.disabled).toBe(false);
  first.fail({ kind: "failed", message: "No answer." });
  await vi.waitFor(() => expect(at("a").textContent).toContain("No answer."));
  expect(at("b").textContent).not.toContain("No answer.");
  // The host's own list, drawn meanwhile, leaves it there.
  host([row("x", "m1")]);
  expect(at("a").textContent).toContain("No answer.");
});
