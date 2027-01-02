// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const preview = { version: "0.1.3", os: "macos 15.1 aarch64", diagnostics: "Yoke 0.1.3\nmacos 15.1 aarch64\n\nRecent log (1 lines, secrets removed):\nyoke: token «redacted»" };
let sendResult: () => Promise<unknown>;
const call = vi.fn(async (cmd: string, _a?: unknown) => {
  if (cmd === "report_preview") return preview;
  if (cmd === "report_send") return sendResult();
  return null;
});
const render = vi.hoisted(() => vi.fn());
vi.mock("../app", () => ({ call, render }));
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("../platform", () => ({ get browserGuest() { return platform.browserGuest; } }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), clear: () => store.clear() });

async function open() {
  const mod = await import("./reportProblem");
  mod.openReport();
  await vi.waitFor(() => expect(mod.reportModal()!.querySelector("pre")!.textContent).toBe(preview.diagnostics));
  const el = mod.reportModal()!;
  const set = (name: string, v: string) => ((el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name=${name}]`)!.value = v));
  set("email", "pat@example.com");
  set("subject", "Crash");
  set("message", "It crashed.");
  return { mod, el };
}

const submit = (el: HTMLElement) => el.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
const sent = () => (call.mock.calls.find(([c]) => c === "report_send")![1] as { report: Record<string, unknown> }).report;

describe("report a problem", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    localStorage.clear();
    sendResult = async () => ({ url: "https://yoke.is/support/t/#abc", diagnostics_dropped: false });
  });

  it("puts focus in the first empty field as it opens, and gives it back as it closes", async () => {
    const mod = await import("./reportProblem");
    // A redraw makes the control that opened it anew, as the sidebar's is.
    const draw = () => {
      const help = Object.assign(document.createElement("button"), { textContent: "Help" });
      help.dataset.focusKey = "help";
      document.body.replaceChildren(help, ...[mod.reportModal()].filter((x) => x !== null));
    };
    render.mockImplementation(draw);
    try {
      for (const [email, field] of [["", "email"], ["pat@example.com", "subject"]]) {
        store.set("yoke.report.email", email);
        draw();
        document.querySelector("button")!.focus();
        mod.openReport();
        expect(document.activeElement!.getAttribute("name")).toBe(field);
        mod.escapeReport();
        expect(document.activeElement!.textContent).toBe("Help");
      }
    } finally {
      render.mockReset();
    }
  });

  it("sends exactly the previewed diagnostics, then links to the ticket", async () => {
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(mod.reportModal()!.querySelector(".status")!.textContent).toBe("Sent. We'll reply by email and on your ticket's page."));
    expect(sent()).toEqual({ email: "pat@example.com", subject: "Crash", message: "It crashed.", diagnostics: preview.diagnostics });
    expect(localStorage.getItem("yoke.report.email")).toBe("pat@example.com");
    el.querySelector<HTMLButtonElement>(".status .link")!.click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://yoke.is/support/t/#abc" });
  });

  it("once sent, is only the confirmation and its X, and a click outside closes it", async () => {
    const { mod, el } = await open();
    document.body.replaceChildren(el);
    el.querySelector<HTMLButtonElement>("button[type=submit]")!.focus();
    const status = el.querySelector(".status")!;
    submit(el);
    await vi.waitFor(() => expect(status.textContent).toContain("Sent."));
    const form = mod.reportModal()!.querySelector("form")!;
    expect(form.textContent).toBe("Sent. We'll reply by email and on your ticket's page.");
    expect([...form.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close", "your ticket's page"]);
    // The live line itself stayed, and a held Enter lands on it, not on the X.
    expect([form.querySelector(".status"), document.activeElement]).toEqual([status, status]);
    el.dispatchEvent(new MouseEvent("click"));
    expect(mod.reportModal()).toBeNull();
  });

  it("unticking diagnostics shows only the version and sends no diagnostics", async () => {
    const { mod, el } = await open();
    const box = el.querySelector<HTMLInputElement>("input[name=include]")!;
    box.checked = false;
    box.dispatchEvent(new Event("change"));
    expect(mod.reportModal()!.querySelector("pre")!.textContent).toBe("Yoke 0.1.3 (no diagnostics)");
    submit(el);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("report_send", expect.anything()));
    expect(sent().diagnostics).toBeNull();
  });

  it("shows a plain reason when yoke.is refuses, and keeps the form", async () => {
    sendResult = async () => Promise.reject({ kind: "rate_limited", message: "yoke.is answered 429" });
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(mod.reportModal()!.querySelector(".status")!.textContent).toBe("Too many reports just now. Wait a minute and try again."));
    expect(el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  });

  it("gives the email address when yoke.is has no room for tickets", async () => {
    sendResult = async () => Promise.reject({ kind: "tickets_full", message: "yoke.is answered 503" });
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(mod.reportModal()!.querySelector(".status")!.textContent).toBe("yoke.is can't take reports right now. Email hello@yoke.is instead."));
  });

  it("says when the message went but its diagnostics weren't kept", async () => {
    sendResult = async () => ({ url: "https://yoke.is/support/t/#abc", diagnostics_dropped: true });
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() =>
      expect(mod.reportModal()!.querySelector(".status")!.textContent).toBe("Sent. We'll reply by email and on your ticket's page. There was no room for the diagnostics, so only your message was kept."),
    );
  });

  it("can't be closed while sending, so the result still shows", async () => {
    let finish!: (sent: unknown) => void;
    sendResult = () => new Promise((r) => (finish = r));
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("report_send", expect.anything()));
    expect(mod.escapeReport()).toBe(true);
    el.dispatchEvent(new MouseEvent("click"));
    expect(mod.reportModal()).toBe(el);
    finish({ url: "https://yoke.is/support/t/#abc", diagnostics_dropped: false });
    await vi.waitFor(() => expect(mod.reportModal()!.querySelector(".status")!.textContent).toContain("Sent."));
  });

  it("a click outside keeps a form with something typed, and closes an empty one", async () => {
    const { mod, el } = await open();
    el.dispatchEvent(new MouseEvent("click"));
    expect(mod.reportModal()).toBe(el);
    el.querySelector<HTMLInputElement>("[name=subject]")!.value = "";
    el.querySelector<HTMLTextAreaElement>("[name=message]")!.value = " ";
    el.dispatchEvent(new MouseEvent("click"));
    expect(mod.reportModal()).toBeNull();
  });

  it("won't send until diagnostics are collected", async () => {
    let ready!: (p: unknown) => void;
    call.mockImplementationOnce(() => new Promise((r) => (ready = r)));
    const mod = await import("./reportProblem");
    mod.openReport();
    const el = mod.reportModal()!;
    expect(el.querySelector("pre")!.textContent).toBe("Collecting…");
    expect(el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    ready(preview);
    await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false));
  });

  it.each(["ordinary", "repair"])("unticked, an %s report goes at once with only the version, however collecting ends", async (kind) => {
    let fail!: (e: unknown) => void;
    call.mockImplementationOnce(() => new Promise((_, r) => (fail = r)));
    let refuse!: (e: unknown) => void;
    sendResult = () => new Promise((_, r) => (refuse = r));
    const mod = await import("./reportProblem");
    if (kind === "repair") mod.openRepairReport("p");
    else mod.openReport();
    const el = mod.reportModal()!;
    document.body.replaceChildren(el);
    const [include, send] = [el.querySelector<HTMLInputElement>("[name=include]")!, el.querySelector<HTMLButtonElement>("button[type=submit]")!];
    submit(el); // Still ticked: nothing goes.
    include.click();
    expect([send.disabled, el.querySelector("pre")!.textContent]).toEqual([false, "Yoke's version (no diagnostics)"]);
    include.click();
    expect(send.disabled).toBe(true);
    include.click();
    submit(el);
    expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["report_preview", "report_send"]);
    expect(sent().diagnostics).toBeNull();
    const status = el.querySelector(".status")!;
    fail(new Error("no"));
    await vi.waitFor(() => expect(include.disabled).toBe(true));
    expect(status.textContent).toBe("Sending…");
    refuse({ kind: "network" });
    await vi.waitFor(() => expect(status.textContent).toBe("Couldn't reach yoke.is. Check your connection and try again."));
  });

  it("when diagnostics can't be collected, unticks the box and says none will be sent", async () => {
    call.mockImplementationOnce(async () => Promise.reject(new Error("no")));
    const mod = await import("./reportProblem");
    mod.openReport();
    const el = mod.reportModal()!;
    await vi.waitFor(() => expect(el.querySelector("pre")!.textContent).toBe("Yoke's version (no diagnostics)"));
    const box = el.querySelector<HTMLInputElement>("input[name=include]")!;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    expect(el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  });

  it("Escape closes it, and takes the key only while it's open", async () => {
    const { mod } = await open();
    expect(mod.escapeReport()).toBe(true);
    expect(mod.reportModal()).toBeNull();
    expect(mod.escapeReport()).toBe(false);
  });

  describe("after Yoke couldn't start a project's agents", () => {
    const repairing = async () => {
      const mod = await import("./reportProblem");
      mod.openRepairReport("p");
      const el = mod.reportModal()!;
      document.body.replaceChildren(el);
      const box = el.querySelector<HTMLTextAreaElement>("textarea.diagnostics")!;
      expect([box.value, box.readOnly]).toEqual(["Collecting…", true]);
      await vi.waitFor(() => expect(box.value).toBe(preview.diagnostics));
      return { mod, el, box };
    };

    it("shows that project's facts, and sends what the box holds after a change", async () => {
      const { mod, el, box } = await repairing();
      expect(call.mock.calls).toEqual([["report_preview", { repair: "p" }]]);
      expect([box.readOnly, box.hidden, el.querySelector("pre")!.hidden]).toEqual([false, false, true]);
      const changed = `  ${box.value.replace("0.1.3", "x")}\n\tmy “own” words \n\n`;
      box.value = changed;
      mod.reportModal();
      expect(box.value).toBe(changed);
      sendResult = () => new Promise(() => {});
      submit(el);
      expect(sent().diagnostics).toBe(changed);
      expect([box.value, box.readOnly]).toEqual([changed, true]);
    });

    it("sends unchanged what it showed", async () => {
      submit((await repairing()).el);
      expect(sent().diagnostics).toBe(preview.diagnostics);
    });

    it("unticked, shows and sends only the version", async () => {
      const { el, box } = await repairing();
      el.querySelector<HTMLInputElement>("input[name=include]")!.click();
      const pre = el.querySelector("pre")!;
      expect([box.hidden, pre.hidden, pre.textContent]).toEqual([true, false, "Yoke 0.1.3 (no diagnostics)"]);
      submit(el);
      expect(sent().diagnostics).toBeNull();
    });

    it("sends nothing on Enter in a field, on Escape or on a click outside, which keeps a changed text", async () => {
      const { mod, el, box } = await repairing();
      const enter = (name: string) => el.querySelector(`[name=${name}]`)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      expect([enter("email"), enter("subject"), enter("message")]).toEqual([false, false, true]);
      box.value += "mine";
      el.click();
      expect(mod.reportModal()).toBe(el);
      mod.escapeReport();
      expect(mod.reportModal()).toBeNull();
      expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["report_preview"]);
      // The next report is about nothing in particular again.
      mod.openReport();
      expect(mod.reportModal()!.querySelector("textarea.diagnostics")).toBeNull();
      expect(call.mock.lastCall).toEqual(["report_preview", {}]);
    });
  });

  it("in the web app, opens yoke.is/support in a new tab instead of a form it couldn't send", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    platform.browserGuest = true;
    try {
      const mod = await import("./reportProblem");
      mod.openReport();
      expect(opened.mock.calls).toEqual([["https://yoke.is/support/", "_blank", "noopener,noreferrer"]]);
      expect(mod.reportModal()).toBeNull();
      expect(call).not.toHaveBeenCalled();
    } finally {
      platform.browserGuest = false;
      opened.mockRestore();
    }
  });
});
