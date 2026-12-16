// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

type Session = { name: string; by: string; at: number };
let connected: Session[] = [];
let refuse: string | null = null;
const call = vi.fn(async (cmd: string, args: { name?: string } = {}) => {
  if (cmd === "session_connect") {
    if (refuse) throw { kind: "invalid", message: refuse };
    connected = [...connected, { name: args.name!, by: "Me", at: 1 }];
  }
  if (cmd === "session_disconnect") connected = connected.filter((s) => s.name !== args.name);
  return cmd.startsWith("session_") ? [...connected] : null;
});
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  state: { role: "host" },
};
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r));
const press = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

describe("connected sessions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    connected = [];
    refuse = null;
    app.state.role = "host";
    document.body.replaceChildren();
  });
  const load = () => import("./sessionMembers");
  /** The panel's group once the list has been read. */
  async function group() {
    const { sessionGroup } = await load();
    sessionGroup(p);
    await settle();
    return sessionGroup(p);
  }

  it("connects the typed name, says what that does, and Undo disconnects it", async () => {
    const { connectSessionForm } = await load();
    const form = connectSessionForm(p);
    document.body.append(form);
    form.querySelector("input")!.value = " Dragon ";
    form.requestSubmit();
    await settle();
    expect(call).toHaveBeenCalledWith("session_connect", { id: "p", name: "Dragon" });
    expect(form.querySelector(".hire-status")!.textContent).toBe("Connected Dragon. It can message agents here, and they can message it as @Dragon. Undo");
    press(form, "Undo");
    await settle();
    expect(call).toHaveBeenCalledWith("session_disconnect", { id: "p", name: "Dragon" });
    expect(form.querySelector(".hire-status")!.textContent).toBe("Disconnected Dragon.");
  });

  it("shows why a name was refused and keeps what was typed", async () => {
    refuse = "Atlas is already used or reserved here: choose another name.";
    const { connectSessionForm } = await load();
    const form = connectSessionForm(p);
    document.body.append(form);
    form.querySelector("input")!.value = "Atlas";
    form.requestSubmit();
    await settle();
    expect(form.querySelector(".hire-status")!.textContent).toBe(refuse);
    expect(form.querySelector("input")!.value).toBe("Atlas");
    expect(form.querySelector<HTMLButtonElement>("[type=submit]")!.disabled).toBe(false);
  });

  it("lists sessions only when there are some, and a disconnected one can be put back", async () => {
    expect(await group()).toBeNull();
    vi.resetModules();
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    const el = (await group())!;
    expect([...el.querySelectorAll(".name")].map((n) => n.textContent)).toEqual(["Dragon"]);
    // Its mark is beside its name, and the row claims no status Yoke hasn't seen.
    expect(el.querySelector(".who > .kind + .name")).not.toBeNull();
    expect(el.querySelector("li")!.className).toBe("agent");
    const { sessionGroup } = await load();
    el.querySelector<HTMLButtonElement>(".more-btn")!.click();
    press(sessionGroup(p)!, "Disconnect");
    await settle();
    const left = sessionGroup(p)!;
    expect(left.querySelector(".name")).toBeNull();
    expect(left.textContent).toContain("Disconnected Dragon.");
    press(left, "Undo");
    await settle();
    expect([...sessionGroup(p)!.querySelectorAll(".name")].map((n) => n.textContent)).toEqual(["Dragon"]);
    expect(sessionGroup(p)!.textContent).not.toContain("Disconnected");
  });

  it("says so when an Undo is refused, and still offers it", async () => {
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    const el = (await group())!;
    const { sessionGroup } = await load();
    el.querySelector<HTMLButtonElement>(".more-btn")!.click();
    press(sessionGroup(p)!, "Disconnect");
    await settle();
    refuse = "Everything is stopped.";
    press(sessionGroup(p)!, "Undo");
    await settle();
    expect(app.showNotice).toHaveBeenCalledWith("Couldn't connect Dragon: Everything is stopped.");
    expect(sessionGroup(p)!.textContent).toContain("Disconnected Dragon.");
  });

  it("keeps a session connected while the first read was still on its way", async () => {
    const { connectSessionForm, sessionGroup } = await load();
    let answer!: (list: Session[]) => void;
    call.mockImplementationOnce(() => new Promise<Session[]>((done) => (answer = done)));
    sessionGroup(p);
    const form = connectSessionForm(p);
    document.body.append(form);
    form.querySelector("input")!.value = "Dragon";
    form.requestSubmit();
    await settle();
    answer([]);
    await settle();
    expect(sessionGroup(p)!.querySelector(".name")!.textContent).toBe("Dragon");
  });

  it("never reads or shows them to a guest", async () => {
    app.state.role = "guest";
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    expect(await group()).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});
