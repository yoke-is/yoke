// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverSection, type Choice } from "./serverSettings";

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const press = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
const mine: Choice = { address: "https://my.server", issuer: "https://clerk.my.server", client_id: "mac" };

function server(chosen: Choice | null, announced: Choice) {
  const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    if (cmd === "server_get") return { chosen, overridden_by: null };
    if (cmd === "server_check") return announced;
    if (cmd === "server_set") chosen = a!.choice as Choice | null;
    if (cmd === "server_undo") return null;
    return null;
  });
  const el = serverSection(call as never);
  document.body.append(el);
  return { el, call, saved: () => call.mock.calls.filter(([c]) => c === "server_set") };
}

afterEach(() => document.body.replaceChildren());

describe("Settings → Server", () => {
  it("keeps a server only once the person confirms its address and its sign-in page's domain", async () => {
    const { el, call, saved } = server(null, mine);
    await flush();
    expect(el.textContent).toContain("Using yoke.is.");
    el.querySelector<HTMLInputElement>('[aria-label="Server address"]')!.value = "https://my.server";
    press(el, "Use this server");
    await flush();
    expect(call).toHaveBeenCalledWith("server_check", { address: "https://my.server" });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Use https://my.server?");
    expect(dialog.textContent).toContain("sign in on a page at clerk.my.server");
    expect(saved()).toHaveLength(0);

    press(dialog, "Cancel");
    await flush();
    expect(saved()).toHaveLength(0);

    press(el, "Use this server");
    await flush();
    press(document.querySelector("dialog")!, "Use this server");
    await flush();
    expect(saved()).toEqual([["server_set", { choice: mine }]]);
    expect(el.textContent).toContain("Using https://my.server, signing in at clerk.my.server.");
    press(el, "Undo");
    await flush();
    expect(call).toHaveBeenCalledWith("server_undo");
  });

  it("asks again when the chosen server names a different sign-in", async () => {
    const moved = { ...mine, issuer: "https://login.elsewhere.example" };
    const { el, saved } = server(mine, moved);
    await flush();
    expect(el.textContent).toContain("https://my.server now asks you to sign in at login.elsewhere.example.");
    expect(saved()).toHaveLength(0);
    press(el, "Review");
    await flush();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("sign in on a page at login.elsewhere.example");
    press(dialog, "Use this server");
    await flush();
    expect(saved()).toEqual([["server_set", { choice: moved }]]);
  });

  it("says nothing changed when the chosen server still names the confirmed sign-in", async () => {
    const { el } = server(mine, mine);
    await flush();
    expect(el.textContent).toContain("Using https://my.server, signing in at clerk.my.server.");
    expect(el.textContent).not.toContain("now asks you");
  });

  it("reads no answer as yoke.is, and says when the chosen server can't be checked", async () => {
    const el = serverSection(vi.fn(async () => null) as never);
    await flush();
    expect(el.textContent).toContain("Using yoke.is.");
    const down = serverSection(vi.fn(async (cmd: string) => {
      if (cmd === "server_get") return { chosen: mine, overridden_by: null };
      throw { message: "Yoke couldn't reach https://my.server." };
    }) as never);
    await flush();
    expect(down.textContent).toContain("Couldn't check https://my.server's sign-in just now");
  });

  it("keeps Undo for a change just made when the check after it fails", async () => {
    let chosen: Choice | null = null;
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "server_get") return { chosen, overridden_by: null };
      if (cmd === "server_check" && chosen) throw { message: "offline" };
      if (cmd === "server_check") return mine;
      if (cmd === "server_set") chosen = a!.choice as Choice | null;
      return null;
    });
    const el = serverSection(call as never);
    document.body.append(el);
    await flush();
    press(el, "Use this server");
    await flush();
    press(document.querySelector("dialog")!, "Use this server");
    await flush();
    expect(el.textContent).toContain("Couldn't check https://my.server's sign-in just now");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Undo")).toBe(true);
  });

  it("drops a slow check of a server the person has already left", async () => {
    let chosen: Choice | null = mine;
    let answer: (c: Choice) => void = () => {};
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "server_get") return { chosen, overridden_by: null };
      if (cmd === "server_check") return new Promise<Choice>((r) => (answer = r));
      if (cmd === "server_set") chosen = a!.choice as Choice | null;
      return null;
    });
    const el = serverSection(call as never);
    await flush();
    const slow = answer;
    press(el, "Use yoke.is");
    await flush();
    slow({ ...mine, issuer: "https://login.elsewhere.example" });
    await flush();
    expect(el.textContent).toContain("Now using yoke.is.");
    expect(el.textContent).not.toContain("now asks you");
  });
});
