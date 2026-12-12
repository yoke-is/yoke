import { describe, expect, it } from "vitest";
import { openInApp, type OpenDeps } from "./openInApp";

function deps(answer: { prefilled: boolean } | Error, copyFails = false) {
  const calls: [string, Record<string, unknown>][] = [];
  const copied: string[] = [];
  const toasts: string[] = [];
  const d: OpenDeps = {
    call: async <T,>(cmd: string, args: Record<string, unknown>) => {
      calls.push([cmd, args]);
      if (answer instanceof Error) throw { kind: "invalid", message: answer.message };
      return answer as T;
    },
    copy: async (t) => {
      if (copyFails) throw new Error("denied");
      copied.push(t);
    },
    toast: (t) => void toasts.push(t),
  };
  return { d, calls, copied, toasts };
}

describe("openInApp", () => {
  it("opens the app with the message in its composer, and says nothing more", async () => {
    const r = deps({ prefilled: true });
    await openInApp("codex", "  fix the build  ", r.d);
    expect(r.calls).toEqual([["open_in_app", { app: "codex", text: "fix the build" }]]);
    expect([r.copied, r.toasts]).toEqual([[], []]);
  });

  it("puts the text on the clipboard with a toast when the link couldn't carry it", async () => {
    const r = deps({ prefilled: false });
    await openInApp("grok", "a long message", r.d);
    expect(r.copied).toEqual(["a long message"]);
    expect(r.toasts).toEqual(["Opened Grok Bot. The message is on your clipboard: paste it there."]);
  });

  it("opens the app alone with no text, and copies nothing", async () => {
    const r = deps({ prefilled: false });
    await openInApp("grok", null, r.d);
    expect(r.calls).toEqual([["open_in_app", { app: "grok" }]]);
    expect([r.copied, r.toasts]).toEqual([[], []]);
  });

  it("says why when the app won't open or the copy fails", async () => {
    const missing = deps(new Error("Yoke couldn't open Codex. Is it installed on this Mac? Install it and sign in once, then try again"));
    await openInApp("codex", "hi", missing.d);
    expect(missing.toasts).toEqual(["Yoke couldn't open Codex. Is it installed on this Mac? Install it and sign in once, then try again"]);
    const noCopy = deps({ prefilled: false }, true);
    await openInApp("codex", "hi", noCopy.d);
    expect(noCopy.toasts).toEqual(["Opened Codex, but Yoke couldn't copy the message. Copy it from the chat."]);
  });
});
