// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  handler: null as null | ((e: { payload: { down: boolean } }) => void),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, h: (e: { payload: { down: boolean } }) => void) => {
    tauri.handler = h;
    return () => {};
  }),
}));

import { bindPushToTalk } from "./pushToTalk";
import { bridgeFnKey, holdFnFor, setTalkKey, talkKey, talkKeyShort, TALK_KEY_PREF } from "./talkKey";
import { talkKeySection } from "../talkKeySettings";

function hold(log: string[]) {
  return bindPushToTalk(window, {
    onHoldStart: () => log.push("start"),
    onHoldEnd: () => log.push("end"),
    onAbandon: () => log.push("abandon"),
  });
}

const press = (code: string, key: string) => {
  window.dispatchEvent(new KeyboardEvent("keydown", { code, key }));
  window.dispatchEvent(new KeyboardEvent("keyup", { code, key }));
};

beforeEach(() => localStorage.clear());
afterEach(() => vi.clearAllMocks());

describe("the talk key", () => {
  it("is Fn for anyone who never chose one, as before for an old or unknown value", () => {
    expect(talkKey()).toBe("Fn");
    localStorage.setItem(TALK_KEY_PREF, "Meta");
    expect(talkKey()).toBe("Fn");
  });

  it("by default, holding Fn talks and left ⌘ does nothing", () => {
    const log: string[] = [];
    const unbind = hold(log);
    press("MetaLeft", "Meta");
    expect(log).toEqual([]);
    press("Fn", "Fn");
    expect(log).toEqual(["start", "end"]);
    unbind();
  });

  it("Fn pressed on the Mac reaches the page as a key the hold hears", async () => {
    const log: string[] = [];
    const unbind = hold(log);
    bridgeFnKey();
    await vi.waitFor(() => expect(tauri.handler).not.toBeNull());
    tauri.handler!({ payload: { down: true } });
    tauri.handler!({ payload: { down: false } });
    expect(log).toEqual(["start", "end"]);
    unbind();
  });

  it("Fn is kept from the emoji picker and dictation only while a composer is in Push to talk", () => {
    const composer = {};
    holdFnFor(composer, true);
    expect(tauri.invoke).toHaveBeenLastCalledWith("voice_talk_key", { fnKey: true });
    // Send or Speak, or the composer gone: Fn works as macOS set it.
    holdFnFor(composer, false);
    expect(tauri.invoke).toHaveBeenLastCalledWith("voice_talk_key", { fnKey: false });
  });

  it("a build without voice is asked once per change, not at every redraw", async () => {
    tauri.invoke.mockRejectedValue(new Error("command voice_talk_key not found"));
    const composer = {};
    for (let i = 0; i < 5; i++) {
      holdFnFor(composer, true);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(tauri.invoke.mock.calls.filter(([cmd]) => cmd === "voice_talk_key")).toHaveLength(1);
    holdFnFor(composer, false);
    tauri.invoke.mockResolvedValue(null);
  });

  it("Fn in the terminal drawer is never Push to talk", async () => {
    const log: string[] = [];
    const unbind = hold(log);
    bridgeFnKey();
    await vi.waitFor(() => expect(tauri.handler).not.toBeNull());
    // The drawer's own guard, as terminalDrawer.ts binds it.
    const drawer = document.body.appendChild(document.createElement("section"));
    const shell = drawer.appendChild(document.createElement("textarea"));
    drawer.addEventListener("keydown", (e) => e.stopPropagation());
    shell.focus();
    tauri.handler!({ payload: { down: true } });
    tauri.handler!({ payload: { down: false } });
    expect(log).toEqual([]);
    drawer.remove();
    unbind();
  });

  it("a key chosen in Settings is used instead of Fn, and Fn goes back to macOS", async () => {
    const call = vi.fn(async () => ({})) as unknown as Parameters<typeof talkKeySection>[0];
    const composer = {};
    holdFnFor(composer, true);
    const section = talkKeySection(call);
    // A change before Settings puts the section on the page still shows once it is there.
    setTalkKey("MetaRight");
    setTalkKey("Fn");
    document.body.append(section);
    await vi.waitFor(() => expect(section.hidden).toBe(false));
    const select = section.querySelector("select")!;
    expect(select.value).toBe("Fn");
    select.value = "MetaLeft";
    select.dispatchEvent(new Event("change"));

    expect(localStorage.getItem(TALK_KEY_PREF)).toBe("MetaLeft");
    expect(tauri.invoke).toHaveBeenCalledWith("voice_talk_key", { fnKey: false });
    const log: string[] = [];
    const unbind = hold(log);
    press("Fn", "Fn");
    press("MetaRight", "Meta");
    expect(log).toEqual([]);
    press("MetaLeft", "Meta");
    expect(log).toEqual(["start", "end"]);
    expect(talkKeyShort()).toBe("left ⌘");
    // A choice made elsewhere shows in the section.
    setTalkKey("AltRight");
    expect(select.value).toBe("AltRight");
    holdFnFor(composer, false);
    section.remove();
    unbind();
  });

  it("Settings stays hidden in a build without voice", async () => {
    const call = vi.fn(async () => {
      throw new Error("command voice_status not found");
    }) as unknown as Parameters<typeof talkKeySection>[0];
    const section = talkKeySection(call);
    await Promise.resolve();
    await Promise.resolve();
    expect(section.hidden).toBe(true);
  });

  it("setTalkKey keeps the choice", () => {
    setTalkKey("AltRight");
    expect(talkKey()).toBe("AltRight");
  });
});
