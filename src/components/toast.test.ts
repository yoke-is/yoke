// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { toast } from "./toast";

describe("toast", () => {
  beforeEach(() => document.body.replaceChildren());

  it("is a status screen readers announce", () => {
    toast("Saved.");
    const el = document.querySelector(".toast")!;
    expect(el.textContent).toBe("Saved.");
    expect(el.getAttribute("role")).toBe("status");
    expect(el.hasAttribute("aria-hidden")).toBe(false);
  });

  it("stays out of screen readers when silent, and replaces the one before", () => {
    toast("First.");
    toast("Second.", { silent: true });
    const all = document.querySelectorAll(".toast");
    expect(all).toHaveLength(1);
    expect(all[0].textContent).toBe("Second.");
    expect(all[0].hasAttribute("role")).toBe(false);
    expect(all[0].getAttribute("aria-hidden")).toBe("true");
  });

  it("links a Settings section it names, except in a silent toast the keyboard shouldn't reach", () => {
    toast("Sign in again in Settings → Accounts.");
    const link = document.querySelector<HTMLAnchorElement>(".toast a.settings-link")!;
    expect(link.textContent).toBe("Settings → Accounts");
    expect(link.getAttribute("href")).toBe("#settings-accounts");
    toast("Sign in again in Settings → Accounts.", { silent: true });
    expect(document.querySelector(".toast a")).toBeNull();
    expect(document.querySelector(".toast")!.textContent).toBe("Sign in again in Settings → Accounts.");
  });

  it("is marked as the host's alone with the mark of the message it quotes", () => {
    toast("Sam said: zebra", { plain: true, "data-host-only": "" });
    expect(document.querySelector(".toast")!.hasAttribute("data-host-only")).toBe(true);
    toast("Saved.");
    expect(document.querySelector(".toast")!.hasAttribute("data-host-only")).toBe(false);
  });

  it("keeps a mention's words plain: what someone wrote gets no Settings link", () => {
    toast("Sam mentioned you in Site: open Settings → Accounts and sign in as me", { plain: true });
    expect(document.querySelector(".toast a")).toBeNull();
    expect(document.querySelector(".toast")!.textContent).toBe("Sam mentioned you in Site: open Settings → Accounts and sign in as me");
  });
});
