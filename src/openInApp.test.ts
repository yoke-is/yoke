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
      copied.push(await t);
    },
    toast: (t) => void toasts.push(t),
  };
  return { d, calls, copied, toasts };
}

describe("openInApp", () => {
  it("starts the write before a plain-text launch completes", async () => {
    const r = deps({ prefilled: false });
    let writing = false;
    const copy = r.d.copy;
    r.d.copy = (text) => { writing = true; return copy(text); };
    const opening = openInApp("grok", "a long message", r.d);
    const startedInClick = writing;
    await opening;
    expect(startedInClick).toBe(true);
  });

  it("starts the clipboard write in the click while the draft and launch are pending", async () => {
    let ready!: (text: string) => void;
    const draft = new Promise<string>((resolve) => { ready = resolve; });
    let launched!: (answer: { prefilled: boolean }) => void;
    const launch = new Promise<{ prefilled: boolean }>((resolve) => { launched = resolve; });
    const r = deps({ prefilled: false });
    r.d.call = async <T,>() => await launch as T;
    let writing = false;
    const copy = r.d.copy;
    r.d.copy = (text) => { writing = true; return copy(text); };

    const opening = openInApp("grok", draft, r.d);
    const startedInClick = writing;
    ready("the prepared draft");
    await Promise.resolve();
    expect(r.copied).toEqual([]);
    launched({ prefilled: false });
    await opening;

    expect(startedInClick).toBe(true);
    expect(r.copied).toEqual(["the prepared draft"]);
  });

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

  it("keeps the clipboard when the draft fails or is empty", async () => {
    const failed = deps({ prefilled: false });
    await openInApp("grok", Promise.reject(new Error("missing image")), failed.d);
    expect([failed.calls, failed.copied]).toEqual([[], []]);
    expect(failed.toasts).toEqual(["Couldn't load this message's images, so it wasn't drafted. Try again."]);

    const empty = deps({ prefilled: false });
    await openInApp("grok", Promise.resolve("  "), empty.d);
    expect(empty.calls).toEqual([["open_in_app", { app: "grok" }]]);
    expect([empty.copied, empty.toasts]).toEqual([[], []]);
  });

  it("says why when the app won't open or the copy fails", async () => {
    const missing = deps(new Error("Yoke couldn't open Codex. Is it installed on this Mac? Install it and sign in once, then try again"));
    await openInApp("codex", "hi", missing.d);
    expect(missing.copied).toEqual([]);
    expect(missing.toasts).toEqual(["Yoke couldn't open Codex. Is it installed on this Mac? Install it and sign in once, then try again"]);
    const raw = deps(new Error());
    raw.d.call = async () => { throw { kind: "failed", message: "command failed: open: timed out" }; };
    await openInApp("codex", "hi", raw.d);
    expect(raw.toasts).toEqual(["Couldn't open Codex. Try again, and use Report a problem if it keeps happening."]);
    const noCopy = deps({ prefilled: false }, true);
    await openInApp("codex", "hi", noCopy.d);
    expect(noCopy.toasts).toEqual(["Opened Codex, but Yoke couldn't copy the message. Copy it from the chat."]);
  });
});
