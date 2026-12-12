// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const preview = { version: "0.1.3", os: "macos 15.1 aarch64", diagnostics: "Yoke 0.1.3\nmacos 15.1 aarch64\n\nRecent log (1 lines, secrets removed):\nyoke: token «redacted»" };
let sendResult: () => Promise<unknown>;
const call = vi.fn(async (cmd: string, _a?: unknown) => {
  if (cmd === "report_preview") return preview;
  if (cmd === "report_send") return sendResult();
  return null;
});
vi.mock("../app", () => ({ call, render: vi.fn() }));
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
    sendResult = async () => "https://yoke.is/support/t/#abc";
  });

  it("sends exactly the previewed diagnostics, then links to the ticket", async () => {
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(mod.reportModal()!.querySelector(".status")!.textContent).toContain("Sent."));
    expect(sent()).toEqual({ email: "pat@example.com", subject: "Crash", message: "It crashed.", diagnostics: preview.diagnostics });
    expect(localStorage.getItem("yoke.report.email")).toBe("pat@example.com");
    el.querySelector<HTMLButtonElement>(".status .link")!.click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://yoke.is/support/t/#abc" });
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

  it("a send that finishes after closing and reopening leaves the new dialog alone", async () => {
    let finish!: (url: string) => void;
    sendResult = () => new Promise((r) => (finish = r));
    const { mod, el } = await open();
    submit(el);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("report_send", expect.anything()));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    mod.openReport();
    finish("https://yoke.is/support/t/#old");
    await new Promise((r) => setTimeout(r, 0));
    const fresh = mod.reportModal()!;
    expect(fresh).not.toBe(el);
    expect(fresh.querySelector(".status")!.textContent).toBe("");
    expect(fresh.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  });

  it("Escape closes it", async () => {
    const { mod } = await open();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mod.reportModal()).toBeNull();
  });
});
