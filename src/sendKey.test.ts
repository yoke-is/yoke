// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const press = (o: KeyboardEventInit) => new KeyboardEvent("keydown", { key: "Enter", ...o });

describe("the key that sends", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
  });
  const load = () => import("./sendKey");

  it("is Return until the person picks another, with Shift+Return for a new line", async () => {
    const s = await load();
    expect(s.sendsNow(press({}))).toBe(true);
    expect(s.sendsNow(press({ metaKey: true }))).toBe(true);
    expect(s.sendsNow(press({ shiftKey: true }))).toBe(false);
    expect(s.sendsNow(press({ isComposing: true }))).toBe(false);
    expect(s.sendsNow(new KeyboardEvent("keydown", { key: "a", metaKey: true }))).toBe(false);
  });

  it("is not the Return that takes an input method's word, which WebKit sends once the word is in", async () => {
    const s = await load();
    const takesWord = { isComposing: false, keyCode: 229 };
    expect(s.sendsNow(press(takesWord))).toBe(false);
    s.setCmdReturnSends(true);
    expect(s.sendsNow(press({ ...takesWord, metaKey: true }))).toBe(false);
    expect(s.composing(press(takesWord))).toBe(true);
    expect(s.composing(press({ keyCode: 13 }))).toBe(false);
  });

  it("is ⌘Return or Ctrl+Return once picked, and stays so at the next launch", async () => {
    (await load()).setCmdReturnSends(true);
    vi.resetModules();
    const s = await load();
    expect(s.cmdReturnSends()).toBe(true);
    expect(s.sendsNow(press({}))).toBe(false);
    expect(s.sendsNow(press({ altKey: true }))).toBe(false);
    expect(s.sendsNow(press({ metaKey: true }))).toBe(true);
    expect(s.sendsNow(press({ ctrlKey: true }))).toBe(true);
    expect(s.sendsNow(press({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(s.sendsNow(press({ metaKey: true, isComposing: true }))).toBe(false);
    s.setCmdReturnSends(false);
    vi.resetModules();
    expect((await load()).sendsNow(press({}))).toBe(true);
  });

  it("is picked in Settings, which shows the one in use", async () => {
    const s = await load();
    const section = s.sendKeySection();
    document.body.replaceChildren(section);
    const [plain, cmd] = section.querySelectorAll<HTMLInputElement>("input[type=radio]");
    expect([plain.checked, cmd.checked]).toEqual([true, false]);
    cmd.click();
    expect(s.sendsNow(press({}))).toBe(false);
    const again = [...s.sendKeySection().querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(again.map((r) => r.checked)).toEqual([false, true]);
  });
});
