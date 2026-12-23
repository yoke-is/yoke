// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNameAsk } from "./nameAsk";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((r) => setTimeout(r));
const sheet = () => document.querySelector<HTMLDialogElement>("dialog.name-ask");
const input = () => sheet()!.querySelector("input")!;
const alert = () => sheet()!.querySelector<HTMLElement>('[role="alert"]')!;
const press = (label: string) => [...sheet()!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const submit = () => sheet()!.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

let needed: ReturnType<typeof vi.fn<() => Promise<string | null>>>;
let save: ReturnType<typeof vi.fn<(account: string, name: string) => Promise<string>>>;
let kept: ReturnType<typeof vi.fn<(account: string, name: string) => void>>;
let ask: ReturnType<typeof createNameAsk>;

beforeEach(() => {
  needed = vi.fn(async (): Promise<string | null> => "u1");
  save = vi.fn(async (_: string, name: string) => name);
  kept = vi.fn();
  ask = createNameAsk({ needed, save, kept });
});
afterEach(() => document.body.replaceChildren());

async function asked() {
  ask.see("u1");
  await settle();
  expect(sheet()!.open).toBe(true);
}

describe("when Projects opens", () => {
  it("asks someone the server says has no name, once per visit", async () => {
    await asked();
    expect(sheet()!.textContent).toContain("Add your name");
    press("Not now");
    expect(sheet()).toBeNull();
    ask.see("u1");
    ask.see(null);
    ask.see("u1");
    await settle();
    expect(sheet()).toBeNull();
    expect(needed).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });

  it("asks again on the next visit after Not now", async () => {
    await asked();
    press("Not now");
    ask.leave();
    await asked();
    expect(needed).toHaveBeenCalledTimes(2);
  });

  it("never asks someone with a name, after a failed lookup, or while no one's projects show", async () => {
    needed.mockResolvedValueOnce(null);
    ask.see("u1");
    await settle();
    expect(sheet()).toBeNull();
    ask.leave();
    needed.mockRejectedValueOnce("Yoke couldn't be reached.");
    ask.see("u1");
    await settle();
    expect(sheet()).toBeNull();
    ask.leave();
    ask.see(null);
    await settle();
    expect(needed).toHaveBeenCalledTimes(2);
  });

  it("drops an answer that comes after they left, signed out, or about another account", async () => {
    for (const end of [ask.leave, ask.forget]) {
      const late = deferred<string | null>();
      needed.mockReturnValueOnce(late.promise);
      ask.see("u1");
      end();
      late.resolve("u1");
      await settle();
      expect(sheet()).toBeNull();
    }
    needed.mockResolvedValueOnce("u2");
    ask.see("u1");
    await settle();
    expect(sheet()).toBeNull();
  });

  it("waits when their projects are gone by the time the answer comes, and asks once they are back", async () => {
    const late = deferred<string | null>();
    needed.mockReturnValueOnce(late.promise);
    ask.see("u1");
    ask.see(null);
    late.resolve("u1");
    await settle();
    expect(sheet()).toBeNull();
    await asked();
    expect(needed).toHaveBeenCalledTimes(2);
  });
});

describe("saving", () => {
  let held: ReturnType<typeof deferred<string>>;
  async function saving() {
    held = deferred<string>();
    save.mockReturnValueOnce(held.promise);
    await asked();
    input().value = "  Sam   Rivera ";
    submit();
    expect(save).toHaveBeenCalledWith("u1", "Sam Rivera");
  }

  it("keeps the name and closes; until then the name can't change or be sent twice", async () => {
    await saving();
    expect(input().readOnly).toBe(true);
    expect(sheet()!.querySelector<HTMLButtonElement>("[type=submit]")!.disabled).toBe(true);
    submit();
    expect(save).toHaveBeenCalledTimes(1);
    held.resolve("Sam Rivera");
    await settle();
    expect(kept).toHaveBeenCalledExactlyOnceWith("u1", "Sam Rivera");
    expect(sheet()).toBeNull();
  });

  it("says why a save failed, keeps what was typed, and lets them try again", async () => {
    await saving();
    held.reject("That name wasn't accepted. Try another.");
    await settle();
    expect(alert().textContent).toBe("That name wasn't accepted. Try another.");
    expect(alert().hidden).toBe(false);
    expect(input().value).toBe("  Sam   Rivera ");
    expect(input().readOnly).toBe(false);
    press("Save");
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
    expect(sheet()).toBeNull();
  });

  it("can be closed meanwhile: a save that works still counts", async () => {
    await saving();
    press("Close");
    expect(sheet()).toBeNull();
    held.resolve("Sam Rivera");
    await settle();
    expect(kept).toHaveBeenCalledExactlyOnceWith("u1", "Sam Rivera");
    expect(sheet()).toBeNull();
  });

  it("can be closed meanwhile: a save that fails changes nothing, and the next visit asks", async () => {
    await saving();
    press("Close");
    ask.leave();
    ask.see("u1");
    await settle();
    expect(needed, "not while the save may still land").toHaveBeenCalledTimes(1);
    held.reject("no");
    await settle();
    expect(kept).not.toHaveBeenCalled();
    await asked();
    expect(alert().hidden).toBe(true);
  });

  it("closes when they sign in or out meanwhile, whatever the save does", async () => {
    for (const end of ["resolve", "reject"] as const) {
      await saving();
      ask.forget();
      expect(sheet()).toBeNull();
      held[end]("Sam Rivera");
      await settle();
      expect(sheet()).toBeNull();
    }
  });

  it("asks for a name before it sends nothing or an email address", async () => {
    await asked();
    submit();
    expect(alert().textContent).toBe("Enter a name.");
    input().value = "sam@example.com";
    submit();
    expect(alert().textContent).toBe("Enter your name, not an email address: people see it.");
    expect(save).not.toHaveBeenCalled();
  });
});
