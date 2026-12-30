// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverSection, type Choice } from "./serverSettings";
import { loadPerson } from "./signin";

vi.mock("./signin", () => ({ loadPerson: vi.fn(async () => {}) }));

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

afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(loadPerson).mockClear();
});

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
    expect(loadPerson, "the account menu shows who is signed in to that server").toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Using https://my.server, signing in at clerk.my.server.");
    press(el, "Undo");
    await flush();
    expect(call).toHaveBeenCalledWith("server_undo");
    expect(loadPerson).toHaveBeenCalledTimes(2);
  });

  it("confirms the chosen server again when it names a different sign-in, asking it only once pressed", async () => {
    const moved = { ...mine, issuer: "https://login.elsewhere.example" };
    const { el, call, saved } = server(mine, moved);
    await flush();
    expect(el.textContent).toContain("Using https://my.server, signing in at clerk.my.server.");
    expect(call.mock.calls.map(([c]) => c)).toEqual(["server_get"]);
    press(el, "Use this server");
    await flush();
    expect(call).toHaveBeenCalledWith("server_check", { address: "https://my.server" });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("sign in on a page at login.elsewhere.example");
    expect(dialog.textContent).not.toContain("stops working");
    expect(saved()).toHaveLength(0);
    press(dialog, "Use this server");
    await flush();
    expect(saved()).toEqual([["server_set", { choice: moved }]]);
  });

  it("reads no answer as yoke.is", async () => {
    const el = serverSection(vi.fn(async () => null) as never);
    await flush();
    expect(el.textContent).toContain("Using yoke.is.");
  });

  it("says a saved setting that can't be used isn't used", async () => {
    const problem = "Yoke's saved server setting can't be used (bad), so Yoke is using yoke.is. Choose your server again.";
    const el = serverSection(vi.fn(async (cmd: string) => (cmd === "server_get" ? { chosen: null, overridden_by: null, problem } : null)) as never);
    await flush();
    expect(el.textContent).toContain("Using yoke.is.");
    expect(el.textContent).toContain(problem);
    expect([...el.querySelectorAll("button")].find((b) => b.textContent === "Use yoke.is")!.hidden, "so it can be cleared").toBe(false);
  });

  it("warns before leaving a chosen server that what is shared there stops working, and deletes nothing", async () => {
    const other: Choice = { address: "https://other.server", issuer: "https://clerk.other.server", client_id: "mac" };
    let chosen: Choice | null = mine;
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "server_get") return { chosen, overridden_by: null };
      if (cmd === "server_check") return a!.address === mine.address ? mine : other;
      if (cmd === "server_set") chosen = a!.choice as Choice | null;
      return null;
    });
    const el = serverSection(call as never);
    document.body.append(el);
    await flush();
    el.querySelector<HTMLInputElement>('[aria-label="Server address"]')!.value = other.address;
    press(el, "Use this server");
    await flush();
    const warning = "Anything shared on https://my.server stops working until you choose it again and reopen Yoke. Nothing is deleted.";
    expect(document.querySelector("dialog")!.textContent).toContain(warning);
    press(document.querySelector("dialog")!, "Cancel");
    await flush();
    press(el, "Use yoke.is");
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "server_set")).toHaveLength(0);
    expect(document.querySelector("dialog")!.textContent).toContain(warning);
    press(document.querySelector("dialog")!, "Use yoke.is");
    await flush();
    expect(call).toHaveBeenCalledWith("server_set", { choice: null });
  });

  it("keeps Use yoke.is offered, with no warning, when the setting can't be read", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "server_get") throw new Error("disk");
      return null;
    });
    const el = serverSection(call as never);
    document.body.append(el);
    await flush();
    expect(el.textContent).toContain("Yoke couldn't read which server it uses");
    expect([...el.querySelectorAll("button")].find((b) => b.textContent === "Use yoke.is")!.hidden).toBe(false);
    press(el, "Use yoke.is");
    await flush();
    expect(document.querySelector("dialog")).toBeNull();
    expect(call).toHaveBeenCalledWith("server_set", { choice: null });
  });

  it("gives no leaving warning while YOKE_RELAY overrides the choice", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "server_get") return { chosen: mine, overridden_by: "https://relay.example" };
      if (cmd === "server_check") return mine;
      return null;
    });
    const el = serverSection(call as never);
    document.body.append(el);
    await flush();
    press(el, "Use yoke.is");
    await flush();
    expect(document.body.textContent).not.toContain("stops working");
    expect(call).toHaveBeenCalledWith("server_set", { choice: null });
  });

  it("drops a slow read of a choice the person has changed since", async () => {
    let answer: (v: unknown) => void = () => {};
    let reads = 0;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "server_check") return mine;
      if (cmd !== "server_get") return null;
      return reads++ ? { chosen: mine, overridden_by: null } : new Promise((r) => (answer = r));
    });
    const el = serverSection(call as never);
    document.body.append(el);
    press(el, "Use this server");
    await flush();
    press(document.querySelector("dialog")!, "Use this server");
    await flush();
    answer({ chosen: null, overridden_by: null });
    await flush();
    expect(el.textContent).toContain("Using https://my.server, signing in at clerk.my.server.");
    expect(el.textContent).not.toContain("Using yoke.is.");
  });
});
