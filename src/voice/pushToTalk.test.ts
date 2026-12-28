// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindPushToTalk } from "./pushToTalk";

// These hold left ⌘, chosen in Settings; talkKey.test.ts covers the Fn default.
const CODES: Record<string, string> = { Meta: "MetaLeft", v: "KeyV", a: "KeyA" };

function key(type: "keydown" | "keyup", k: string, repeat = false): Event {
  return Object.assign(new Event(type), { key: k, code: CODES[k], repeat });
}

beforeEach(() => localStorage.setItem("yoke.voice.talkKey", "MetaLeft"));
afterEach(() => localStorage.clear());

function harness() {
  const target = new EventTarget();
  const log: string[] = [];
  const unbind = bindPushToTalk(target, {
    onHoldStart: () => log.push("start"),
    onHoldEnd: () => log.push("end"),
    onAbandon: () => log.push("abandon"),
  });
  return { target, log, unbind };
}

describe("bindPushToTalk", () => {
  it("hold and release ⌘ starts then ends", () => {
    const { target, log } = harness();
    target.dispatchEvent(key("keydown", "Meta"));
    target.dispatchEvent(key("keydown", "Meta", true));
    target.dispatchEvent(key("keyup", "Meta"));
    expect(log).toEqual(["start", "end"]);
  });

  it("a ⌘ chord (⌘V) abandons instead of sending", () => {
    const { target, log } = harness();
    target.dispatchEvent(key("keydown", "Meta"));
    target.dispatchEvent(key("keydown", "v"));
    target.dispatchEvent(key("keyup", "Meta"));
    expect(log).toEqual(["start", "abandon"]);
  });

  it("losing focus or a ⌘-click abandons", () => {
    const { target, log } = harness();
    target.dispatchEvent(key("keydown", "Meta"));
    target.dispatchEvent(new Event("blur"));
    target.dispatchEvent(key("keydown", "Meta"));
    target.dispatchEvent(new Event("mousedown"));
    expect(log).toEqual(["start", "abandon", "start", "abandon"]);
  });

  it("other keys alone do nothing", () => {
    const { target, log } = harness();
    target.dispatchEvent(key("keydown", "a"));
    target.dispatchEvent(key("keyup", "a"));
    target.dispatchEvent(new Event("mousedown"));
    expect(log).toEqual([]);
  });

  it("unbinding mid-hold abandons and stops listening", () => {
    const { target, log, unbind } = harness();
    target.dispatchEvent(key("keydown", "Meta"));
    unbind();
    target.dispatchEvent(key("keyup", "Meta"));
    target.dispatchEvent(key("keydown", "Meta"));
    expect(log).toEqual(["start", "abandon"]);
  });
});
