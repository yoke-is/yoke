// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

type Session = { name: string; by: string; at: number };
let connected: Session[] = [];
let refuse: string | null = null;
let unreachable = false;
let stopped = false;
const call = vi.fn(async (cmd: string, args: { name?: string; project?: string } = {}) => {
  if (cmd === "session_launch") {
    if (unreachable) throw { kind: "failed", message: "checking the connection to studio: timed out" };
    if (stopped) throw { kind: "invalid", message: "Everything is stopped. Resume, then open the setup command again: it checks the connection to studio." };
    const launch = `'/Applications/Ada'\\''s Yoke.app/Contents/MacOS/yoke-session' --project '${args.project}' --name '${args.name}'`;
    return args.project === "p" ? launch : `ssh -T -o BatchMode=yes -- studio.local '${launch.replaceAll("'", "'\\''")}'`;
  }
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
  state: { role: "host", joined: null as { room: string } | null },
};
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/projects/yoke", kitchen: { host: "local", name: "yoke" } };
const settle = () => new Promise((r) => setTimeout(r));
const press = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

describe("connected sessions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    connected = [];
    refuse = null;
    unreachable = false;
    stopped = false;
    app.state.role = "host";
    app.state.joined = null;
    document.body.replaceChildren();
  });
  const load = () => import("./sessionMembers");
  /** The panel's group once the list has been read. */
  async function group() {
    const { sessionGroup } = await load();
    sessionGroup(p, vi.fn());
    await settle();
    return sessionGroup(p, vi.fn());
  }

  it("offers the command for either client after connecting, and removes it on Undo", async () => {
    const { connectSessionForm } = await load();
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const form = connectSessionForm(p);
    document.body.append(form);
    form.querySelector("input")!.value = " Dragon ";
    form.requestSubmit();
    await settle();
    expect(call).toHaveBeenCalledWith("session_connect", { id: "p", name: "Dragon" });
    expect(call).toHaveBeenCalledWith("session_launch", { project: "p", name: "Dragon" });
    // In the open project, whose panel is beside it, it doesn't say where to look.
    expect(form.querySelector(".hire-status")!.textContent).toBe("Connected Dragon. Agents in this project can address it as @Dragon. Undo");
    const lines = () => [...form.querySelectorAll("code")].map((el) => el.textContent);
    const helper = "/Applications/Ada'\\''s Yoke.app/Contents/MacOS/yoke-session";
    expect(lines()).toEqual([`claude mcp add --transport stdio 'yoke-p-dragon' -- '${helper}' --project 'p' --name 'Dragon'`]);
    const help = () => form.querySelector(".session-setup .help")!.textContent;
    expect(help()).toBe("Run this in the session’s working folder on this Mac. Then restart the client.");
    const client = form.querySelector("select")!;
    client.value = "codex";
    client.dispatchEvent(new Event("change"));
    const command = `codex mcp add 'yoke-p-dragon' -- '${helper}' --project 'p' --name 'Dragon'`;
    expect(lines()).toEqual([command]);
    expect(help()).toBe("Run this on this Mac, under your macOS account. Codex saves it for that account, so every Codex session there can use it as Dragon. Then restart Codex.");
    form.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click();
    await settle();
    expect(copy).toHaveBeenCalledWith(command);
    copy.mockRestore();
    press(form, "Undo");
    await settle();
    expect(call).toHaveBeenCalledWith("session_disconnect", { id: "p", name: "Dragon" });
    expect(form.querySelector(".hire-status")!.textContent).toBe("Disconnected Dragon.");
    expect(lines()).toEqual([]);
  });

  it.each([
    ["a Mac", { name: "Pool House iMac", remote_agent: true }, "Connected Dragon. Agents on Pool House iMac can address it as @Dragon. To find it again, choose Open its chat in the ⋯ menu beside Pool House iMac in the Agents panel. That chat’s Agents panel lists it under Sessions. Undo"],
    ["a project kept there", { name: "Shop", remote_agent: false }, "Connected Dragon. Agents in Shop can address it as @Dragon. To find it again, open Shop from the sidebar. Its Agents panel lists it under Sessions. Undo"],
  ])("says where a session on another Mac is listed: %s", async (_, project, said) => {
    const { connectSessionForm } = await load();
    const form = connectSessionForm({ ...p, id: "r", kitchen: { host: "studio", name: "yoke" }, ...project }, true);
    document.body.append(form);
    form.querySelector("input")!.value = "Dragon";
    form.requestSubmit();
    await settle();
    expect(form.querySelector(".hire-status")!.textContent).toBe(said);
  });

  it("shows the setup again from an existing session and names the remote Mac", async () => {
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    const { sessionGroup, sessionSetup } = await load();
    const remote = { ...p, id: "r", kitchen: { host: "studio", name: "yoke" } };
    const open = vi.fn();
    sessionGroup(remote, open);
    await settle();
    sessionGroup(remote, open)!.querySelector<HTMLButtonElement>(".more-btn")!.click();
    press(sessionGroup(remote, open)!, "Setup command");
    expect(open).toHaveBeenCalledWith("Dragon");
    const setup = sessionSetup(remote, "Dragon");
    await settle();
    // Run here, the helper on studio keeps the session's inbox where Yoke reads it.
    expect(call).toHaveBeenCalledWith("session_launch", { project: "r", name: "Dragon" });
    expect(setup.querySelector(".help")!.textContent).toBe("Run this in the session’s working folder on this Mac. The session reaches the project on studio through Yoke’s SSH connection. Then restart the client.");
    expect(setup.querySelector("code")!.textContent).toMatch(/^claude mcp add --transport stdio 'yoke-r-dragon' -- ssh -T -o BatchMode=yes -- studio\.local '/);
    expect(setup.textContent).toContain("studio needs Yoke in its Applications folder. If Yoke is installed elsewhere there, replace the app path");
  });

  it("gives the command to run on the project's own Mac, and switches between the two Macs", async () => {
    const { sessionSetup } = await load();
    const setup = sessionSetup({ ...p, id: "r", kitchen: { host: "studio", name: "yoke" } }, "Dragon", true);
    await settle();
    expect(call.mock.calls).toEqual([["session_launch", { project: "r", name: "Dragon", there: true }]]);
    const help = () => setup.querySelector(".help")!.textContent;
    expect(help()).toBe("Run this in the session’s working folder on studio, in the account Yoke connects to there. Then restart the client.");
    expect(setup.textContent).toContain("studio needs Yoke in its Applications folder.");
    const runsOn = setup.querySelector<HTMLSelectElement>(".session-runs-on")!;
    // A slow answer for the first choice doesn't replace the command of the second.
    let late!: (v: string) => void;
    call.mockImplementationOnce((() => new Promise((r) => (late = r as never))) as never);
    runsOn.dispatchEvent(new Event("change"));
    runsOn.value = "here";
    runsOn.dispatchEvent(new Event("change"));
    await settle();
    late("late-command");
    await settle();
    expect(call).toHaveBeenLastCalledWith("session_launch", { project: "r", name: "Dragon" });
    expect(help()).toContain("on this Mac. The session reaches the project on studio");
    expect(setup.querySelector("code")!.textContent).toContain("-- ssh -T");
  });

  it("says when the project's Mac can't be reached for the command", async () => {
    unreachable = true;
    const { sessionSetup } = await load();
    const setup = sessionSetup({ ...p, id: "r", kitchen: { host: "studio", name: "yoke" } }, "Dragon");
    await settle();
    expect(setup.querySelector("code")).toBeNull();
    expect(setup.textContent).toContain("Yoke couldn’t reach studio, so it can’t make the setup command yet.");
    expect(setup.textContent).not.toContain("timed out");
  });

  it("says why when the command is refused for another reason, such as Stop", async () => {
    stopped = true;
    const { sessionSetup } = await load();
    // Whatever a rejection holds, the panel leaves its waiting line.
    call.mockRejectedValueOnce("not an error object");
    const odd = sessionSetup({ ...p, id: "r", kitchen: { host: "studio", name: "yoke" } }, "Dragon");
    await settle();
    expect(odd.textContent).toContain("Yoke couldn’t reach studio");
    const setup = sessionSetup({ ...p, id: "r", kitchen: { host: "studio", name: "yoke" } }, "Dragon");
    await settle();
    expect(setup.querySelector("code")).toBeNull();
    expect(setup.textContent).toContain("Everything is stopped. Resume, then open the setup command again");
    expect(setup.textContent).not.toContain("couldn’t reach");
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
    press(sessionGroup(p, vi.fn())!, "Disconnect");
    await settle();
    const left = sessionGroup(p, vi.fn())!;
    expect(left.querySelector(".name")).toBeNull();
    expect(left.textContent).toContain("Disconnected Dragon.");
    press(left, "Undo");
    await settle();
    expect([...sessionGroup(p, vi.fn())!.querySelectorAll(".name")].map((n) => n.textContent)).toEqual(["Dragon"]);
    expect(sessionGroup(p, vi.fn())!.textContent).not.toContain("Disconnected");
  });

  it("says so when an Undo is refused, and still offers it", async () => {
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    const el = (await group())!;
    const { sessionGroup } = await load();
    el.querySelector<HTMLButtonElement>(".more-btn")!.click();
    press(sessionGroup(p, vi.fn())!, "Disconnect");
    await settle();
    refuse = "Everything is stopped.";
    press(sessionGroup(p, vi.fn())!, "Undo");
    await settle();
    expect(app.showNotice).toHaveBeenCalledWith("Couldn't connect Dragon: Everything is stopped.");
    expect(sessionGroup(p, vi.fn())!.textContent).toContain("Disconnected Dragon.");
  });

  it("keeps a session connected while the first read was still on its way", async () => {
    const { connectSessionForm, sessionGroup } = await load();
    let answer!: (list: Session[]) => void;
    call.mockImplementationOnce(() => new Promise<Session[]>((done) => (answer = done)));
    sessionGroup(p, vi.fn());
    const form = connectSessionForm(p);
    document.body.append(form);
    form.querySelector("input")!.value = "Dragon";
    form.requestSubmit();
    await settle();
    answer([]);
    await settle();
    expect(sessionGroup(p, vi.fn())!.querySelector(".name")!.textContent).toBe("Dragon");
  });

  it("never reads or shows them to a guest", async () => {
    app.state.role = "guest";
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    expect(await group()).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("offers setup only in the owned project when the Mac also joined a project", async () => {
    const { sessionGroup } = await load();
    app.state.joined = { room: "other" };
    const joined = { ...p, id: "other" };
    connected = [{ name: "Dragon", by: "Me", at: 1 }];
    expect(sessionGroup(joined, vi.fn())).toBeNull();
    expect(call).not.toHaveBeenCalled();
    sessionGroup(p, vi.fn());
    await settle();
    expect(sessionGroup(p, vi.fn())!.querySelector(".name")!.textContent).toBe("Dragon");
    expect(call).toHaveBeenCalledWith("session_members", { id: "p" });
  });
});
