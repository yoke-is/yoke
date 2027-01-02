// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

type Held = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
// Each command but the list waits on its own deferred answer, so a test can act while one is on its way.
const pending: Record<string, Held[]> = {};
let saved: { url: string; expires_at: string; pending?: boolean }[] = [];
const call = vi.fn((cmd: string, _args?: unknown) => {
  if (cmd === "log_links") return Promise.resolve(saved);
  return new Promise((resolve, reject) => (pending[cmd] ??= []).push({ resolve, reject }));
});
const render = vi.fn();
vi.mock("../app", () => ({ call, render }));
// The Sign in step: signed in, the action runs at once; otherwise it waits in `asked` until a test signs in.
let person: boolean;
let asked: { what: string; then: () => void } | null;
const signIn = () => {
  const next = asked!;
  person = true;
  asked = null;
  next.then();
};
vi.mock("../signin", () => {
  const signedIn = (what: string, then: () => void) => (person ? then() : void (asked = { what, then }));
  return {
    signedIn,
    awaitsSignIn: (what: string) => asked?.what === what,
    dropSignIn: (what: string) => void (asked?.what === what && (asked = null)),
    signInAgain: (e: { kind?: string }, what: string, then: () => void) => {
      if (e?.kind !== "auth") return false;
      person = false;
      signedIn(what, then);
      return true;
    },
  };
});

let written: string | null;
let refuse: boolean;
// Whether the write was asked for inside the click, before any await.
let wroteInClick: boolean;
let inClick = false;
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: vi.fn(async (t: string) => {
      wroteInClick = inClick;
      if (refuse) throw new Error("NotAllowedError");
      written = t;
    }),
  },
});

const LOG = "Yoke 1.0\nmacos\n\nyoke: kitchen [hidden] on [hidden] is not open";
type Mod = typeof import("./copyLogs");

/** The dialog as the app draws it: mounted, and redrawn on each render(). */
function draw(mod: Mod) {
  const el = mod.copyLogsModal();
  if (el && !el.isConnected) document.body.append(el);
  return el;
}
async function opened() {
  vi.resetModules();
  document.body.replaceChildren();
  const mod = await import("./copyLogs");
  render.mockImplementation(() => draw(mod));
  mod.openCopyLogs();
  draw(mod);
  return mod;
}
const find = (mod: Mod, sel: string) => draw(mod)!.querySelector<HTMLButtonElement>(sel);
const text = (mod: Mod) => draw(mod)!.textContent;
const click = (b: HTMLElement | null) => {
  inClick = true;
  b!.click();
  inClick = false;
};
/** Escape as the page hears it; true when something took it. */
const escape = () => !document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
const press = (mod: Mod) => click(find(mod, "button.copy-logs-copy"));
async function ready(mod: Mod) {
  pending.log_copy_text.at(-1)!.resolve(LOG);
  await vi.waitFor(() => expect(find(mod, "button.copy-logs-copy")!.disabled).toBe(false));
}
async function copied() {
  const mod = await opened();
  await ready(mod);
  press(mod);
  await vi.waitFor(() => expect(text(mod)).toContain("Your Yoke logs have been copied to your clipboard."));
  return mod;
}
const LINK = { url: `https://yoke.is/logs/${"ab".repeat(24)}`, expires_at: "2026-12-28T10:00:00.000Z" };

describe("copy logs", () => {
  beforeEach(() => {
    person = true;
    asked = null;
    written = null;
    refuse = false;
    wroteInClick = false;
    saved = [];
    for (const k of Object.keys(pending)) delete pending[k];
    call.mockClear();
  });

  it("cleans as it opens, says so, and takes no copy until the text is here", async () => {
    const mod = await opened();
    expect(pending.log_copy_text).toHaveLength(1);
    expect(text(mod)).toContain("Cleaning the log on this Mac…");
    expect(find(mod, "button.copy-logs-copy")!.disabled).toBe(true);
    mod.copyLogs();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(draw(mod)!.querySelector("pre")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("log_link_make");
  });

  it("shows the cleaned text, then writes exactly it inside the click", async () => {
    const mod = await opened();
    await ready(mod);
    expect(draw(mod)!.querySelector("pre")!.textContent).toBe(LOG);
    expect(text(mod)).toContain("This is what Copy logs puts on your clipboard.");
    expect(written).toBeNull();
    press(mod);
    expect(wroteInClick).toBe(true);
    await vi.waitFor(() => expect(written).toBe(LOG));
    expect(text(mod)).toContain("Your Yoke logs have been copied to your clipboard.");
    expect(find(mod, "button.copy-logs-copy")!.textContent).toBe("Copy again");
    expect(pending.log_copy_text).toHaveLength(1);
  });

  it("when the Mac can't clean the logs, says why, copies nothing, and can try again", async () => {
    const mod = await opened();
    pending.log_copy_text[0].reject("Couldn't read this Mac's chat to clean the logs, so nothing was copied.");
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't read this Mac's chat to clean the logs, so nothing was copied."));
    expect(draw(mod)!.querySelector(".status.error")).not.toBeNull();
    expect(draw(mod)!.querySelector("pre")).toBeNull();
    expect(find(mod, "button.copy-logs-copy")).toBeNull();
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
    find(mod, "button.copy-logs-clean")!.click();
    expect(pending.log_copy_text).toHaveLength(2);
    await ready(mod);
    expect(written).toBeNull();
  });

  it("when the clipboard refuses, says so and offers no link", async () => {
    refuse = true;
    const mod = await opened();
    await ready(mod);
    press(mod);
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't put the logs on the clipboard. Try again."));
    expect(text(mod)).not.toContain("have been copied");
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
  });

  it("a second copy the clipboard refuses says only that", async () => {
    const mod = await copied();
    refuse = true;
    press(mod);
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't put the logs on the clipboard. Try again."));
    expect(text(mod)).not.toContain("have been copied");
  });

  it("closed while cleaning, stays closed when the text arrives, and writes nothing", async () => {
    const mod = await opened();
    expect(escape()).toBe(true);
    pending.log_copy_text[0].resolve(LOG);
    await Promise.resolve();
    expect(mod.copyLogsModal()).toBeNull();
    expect(written).toBeNull();
    expect(escape()).toBe(false);
  });

  it("offers a link only once the text was copied, and says what it uploads before the press", async () => {
    const mod = await opened();
    await ready(mod);
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
    mod.makeLink();
    expect(call).not.toHaveBeenCalledWith("log_link_make");
    press(mod);
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-make-link")).not.toBeNull());
    expect(text(mod)).toContain(
      "Uploads exactly the text above to yoke.is, where anyone with the link can read it. You need to be signed in: yoke.is keeps which Yoke account made the link, and doesn't show it to people who open it. The link expires in 7 days, and you can delete it sooner.",
    );
    expect(text(mod)).toContain("Copying sends nothing anywhere.");
    expect(call).not.toHaveBeenCalledWith("log_link_make");
  });

  it("while the link is made, takes no second press; then shows it with Copy link and Delete link", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    expect(text(mod)).toContain("Making the link…");
    expect(find(mod, "button.copy-logs-make-link")!.getAttribute("aria-disabled")).toBe("true");
    find(mod, "button.copy-logs-make-link")!.click();
    // A second call from anywhere else (a key, a stale handler) is refused as well.
    mod.makeLink();
    mod.clean();
    expect(pending.log_link_make).toHaveLength(1);
    expect(pending.log_copy_text).toHaveLength(1);
    pending.log_link_make[0].resolve(LINK);
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    click(find(mod, "button.copy-logs-link-copy"));
    await vi.waitFor(() => expect(written).toBe(LINK.url));
    expect(text(mod)).toContain("The link is on your clipboard.");
  });

  it("when yoke.is refuses, says why and lists no link", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    pending.log_link_make[0].reject({ kind: "failed", message: "yoke.is has no room for more log links right now. Try again later." });
    await vi.waitFor(() => expect(text(mod)).toContain("yoke.is has no room for more log links right now. Try again later."));
    expect(asked).toBeNull();
    expect(find(mod, "button.copy-logs-link-delete")).toBeNull();
    expect(find(mod, "button.copy-logs-make-link")!.getAttribute("aria-disabled")).toBeNull();
  });

  it("keeps focus on Make a secret link while it works and after a refusal, and a held Enter presses nothing", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.focus();
    const on = () => document.activeElement?.className ?? "";
    (document.activeElement as HTMLElement).click();
    expect(on()).toContain("copy-logs-make-link");
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    const pressed = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(false);
    pending.log_link_make[0].reject({ kind: "failed", message: "yoke.is isn't making log links right now." });
    await vi.waitFor(() => expect(text(mod)).toContain("yoke.is isn't making log links right now."));
    expect(on()).toContain("copy-logs-make-link");
  });

  it("keeps focus on Delete link until the link is gone, then puts it on the heading, where Enter does nothing", async () => {
    saved = [LINK];
    const mod = await copied();
    const on = () => document.activeElement?.className ?? "";
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-link-delete")).not.toBeNull());
    for (const answer of ["reject", "resolve"] as const) {
      find(mod, "button.copy-logs-link-delete")!.focus();
      (document.activeElement as HTMLElement).click();
      expect(on()).toContain("copy-logs-link-delete");
      pending.log_link_delete.at(-1)![answer](answer === "reject" ? "Couldn't reach yoke.is" : "deleted");
      if (answer === "reject") {
        await vi.waitFor(() => expect(text(mod)).toContain("Couldn't reach yoke.is"));
        expect(on()).toContain("copy-logs-link-delete");
      }
    }
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-link-delete")).toBeNull());
    expect(document.activeElement?.tagName).toBe("H2");
  });

  it("with no log to copy, a deleted link and Try again put focus on the heading, not the X", async () => {
    saved = [LINK];
    const mod = await opened();
    pending.log_copy_text.at(-1)!.reject("Couldn't clean the logs. Try again.");
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-clean")).not.toBeNull());
    find(mod, "button.copy-logs-link-delete")!.focus();
    (document.activeElement as HTMLElement).click();
    pending.log_link_delete.at(-1)!.resolve("deleted");
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-link-delete")).toBeNull());
    expect(document.activeElement?.tagName).toBe("H2");
    find(mod, "button.copy-logs-clean")!.focus();
    (document.activeElement as HTMLElement).click();
    expect(document.activeElement?.tagName).toBe("H2");
    pending.log_copy_text.at(-1)!.reject("Couldn't clean the logs. Try again.");
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-clean")).not.toBeNull());
    expect(document.activeElement?.tagName).toBe("H2");
  });

  it("Help's Copy Logs opens the dialog, and copies nothing by itself", async () => {
    vi.resetModules();
    document.body.replaceChildren();
    const mod = await import("./copyLogs");
    const help = await import("../help");
    render.mockImplementation(() => draw(mod));
    expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("logs");
    mod.offerCopyLogs();
    const offer = help.readyHelpOffers().find((o) => o.key === "logs")!;
    expect(mod.copyLogsModal()).toBeNull();
    offer.open({ id: "p" } as never, offer.prefill);
    await ready(mod);
    expect(text(mod)).toContain(LOG);
    expect(written).toBeNull();
    press(mod);
    await vi.waitFor(() => expect(written).toBe(LOG));
  });

  it("signed out, asks to sign in and uploads nothing until then, once", async () => {
    person = false;
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    expect(asked?.what).toBe("make a secret link");
    expect(find(mod, "button.copy-logs-make-link")!.getAttribute("aria-disabled")).toBe("true");
    mod.makeLink();
    expect(call).not.toHaveBeenCalledWith("log_link_make");
    signIn();
    expect(pending.log_link_make).toHaveLength(1);
    pending.log_link_make[0].resolve(LINK);
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
  });

  it("closed before the sign-in is done, uploads nothing, even once reopened", async () => {
    person = false;
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    const waited = asked!.then;
    escape();
    expect(asked).toBeNull();
    mod.openCopyLogs();
    waited();
    expect(call).not.toHaveBeenCalledWith("log_link_make");
  });

  it("when the saved sign-in no longer works, asks again and then makes the link", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    pending.log_link_make[0].reject({ kind: "auth", message: "signed out; sign in again" });
    await vi.waitFor(() => expect(asked?.what).toBe("make a secret link"));
    expect(text(mod)).not.toContain("signed out; sign in again");
    signIn();
    expect(pending.log_link_make).toHaveLength(2);
    // Refused again right after signing in: said once, not asked about for ever.
    pending.log_link_make[1].reject({ kind: "auth", message: "signed out; sign in again" });
    await vi.waitFor(() => expect(text(mod)).toContain("Your sign-in wasn't accepted, so no link was made."));
    expect(asked).toBeNull();
    expect(find(mod, "button.copy-logs-make-link")!.getAttribute("aria-disabled")).toBeNull();
  });

  it("closed while a refused sign-in is on its way back, asks for nothing", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    escape();
    pending.log_link_make[0].reject({ kind: "auth", message: "signed out; sign in again" });
    await new Promise((r) => setTimeout(r));
    expect(asked).toBeNull();
  });

  it("closed while the link is made, stays closed; reopened, lists the link from this Mac", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    escape();
    saved = [LINK];
    pending.log_link_make[0].resolve(LINK);
    await Promise.resolve();
    expect(mod.copyLogsModal()).toBeNull();
    mod.openCopyLogs();
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
  });

  it("an upload whose answer was lost offers Delete, never a link to copy, also after reopening", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    const upload = { url: "https://yoke.is/api/log-uploads?pending=receipt", expires_at: "", pending: true };
    saved = [upload];
    pending.log_link_make[0].reject("Couldn't confirm whether yoke.is made the link.");
    await vi.waitFor(() => expect(text(mod)).toContain("Upload not confirmed. Delete any stored copy."));
    expect(find(mod, "button.copy-logs-link-copy")).toBeNull();
    expect(text(mod)).not.toContain(upload.url);
    escape();
    mod.openCopyLogs();
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-link-delete")).not.toBeNull());
    find(mod, "button.copy-logs-link-delete")!.click();
    expect(call).toHaveBeenCalledWith("log_link_delete", { url: upload.url });
    pending.log_link_delete[0].resolve("deleted");
    await vi.waitFor(() => expect(text(mod)).not.toContain("Upload not confirmed."));
  });

  it("a delete on its way takes no second press; done, the link goes; refused, it stays and says why", async () => {
    saved = [LINK];
    const mod = await opened();
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    find(mod, "button.copy-logs-link-delete")!.click();
    expect(text(mod)).toContain("Deleting…");
    expect(find(mod, "button.copy-logs-link-delete")!.getAttribute("aria-disabled")).toBe("true");
    mod.deleteLink(LINK.url);
    expect(pending.log_link_delete).toHaveLength(1);
    expect(call).toHaveBeenCalledWith("log_link_delete", { url: LINK.url });
    pending.log_link_delete[0].reject("Couldn't reach yoke.is, so the link still works. Try again.");
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't reach yoke.is, so the link still works. Try again."));
    expect(text(mod)).toContain(LINK.url);
    find(mod, "button.copy-logs-link-delete")!.click();
    pending.log_link_delete[1].resolve("deleted");
    await vi.waitFor(() => expect(text(mod)).not.toContain(LINK.url));
  });

  it('a link list this Mac can\'t read says so, never "no links", through a copy', async () => {
    call.mockImplementationOnce(() => Promise.reject("Couldn't read this Mac's list of log links."));
    const mod = await opened();
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't read this Mac's list of log links."));
    await ready(mod);
    press(mod);
    await vi.waitFor(() => expect(written).toBe(LOG));
    expect(text(mod)).toContain("Couldn't read this Mac's list of log links.");
  });
});

describe("copy logs is modal", () => {
  beforeEach(() => {
    for (const k of Object.keys(pending)) delete pending[k];
    saved = [LINK];
  });

  it("is one dialog across redraws, keeps Tab inside, and keeps focus where it was", async () => {
    const mod = await opened();
    const first = draw(mod)!;
    const box = first.querySelector<HTMLElement>(".copy-logs")!;
    expect(box.getAttribute("role")).toBe("dialog");
    expect(box.getAttribute("aria-modal")).toBe("true");
    await ready(mod);
    expect(draw(mod)).toBe(first);
    // Once the text is here, focus is on Copy logs.
    await vi.waitFor(() => expect(document.activeElement?.className).toContain("copy-logs-copy"));
    const stops = () => [...box.querySelectorAll<HTMLElement>("button:not(:disabled), pre[tabindex]")];
    stops().at(-1)!.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(stops()[0]);
    const linkCopy = box.querySelector<HTMLElement>("button.copy-logs-link-copy")!;
    linkCopy.focus();
    render();
    expect(document.activeElement?.className).toContain("copy-logs-link-copy");
    expect(box.contains(document.activeElement)).toBe(true);
  });

  it("Escape closes it and lets go of the page", async () => {
    const mod = await opened();
    const box = draw(mod)!.querySelector<HTMLElement>(".copy-logs")!;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(mod.copyLogsModal()).toBeNull();
    expect(box.getAttribute("aria-modal")).toBeNull();
  });
});
