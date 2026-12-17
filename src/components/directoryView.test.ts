// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: {
    role: "host",
    selected: "p" as string | null,
    joined: null as { room: string } | null,
    projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local", name: "p" } }, { id: "q", name: "Site", chief: "AS", kitchen: { host: "local", name: "q" } }],
    status: new Map<string, unknown>([["q", { agents: [{ name: "sous", role: "sous", state: "idle" }, { name: "moss", role: "eng", state: "idle", owner: { name: "Kim", user_id: "kim", this_mac: false } }] }], ["p", { agents: [{ name: "fern", role: "eng", state: "busy", active: "t-1", task: "yoke-9", owner: { name: "Ana", user_id: "ana", this_mac: false } }, { name: "sous", role: "sous", state: "idle" }, { name: "wren", role: "eng", state: "stopped" }, { name: "lark", role: "eng", state: "idle", blocked: "Claude stopped picking up tickets" }, { name: "kit", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }] }]]),
  },
  call: vi.fn(async (cmd: string, args?: { photo?: string; id?: string }) => {
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view" && args?.id === "q") return { members: [{ id: "kim", name: "Kim", admitted: true, role: "collaborator" }] };
    if (cmd === "room_view") return { members: [
      { id: "ana", name: "Ana Lee", admitted: true, role: "owner", photo: "https://img.clerk.com/ana" },
      { id: "another", name: "Ana Lee", admitted: true, role: "viewer", photo: "https://img.clerk.com/another" },
    ] };
    if (cmd === "person_photo") return args?.photo?.endsWith("/another") ? "data:another" : "data:ana";
    if (cmd === "auth_photo") return "data:me";
    return null;
  }),
  render: vi.fn(),
  selectedProject: () => app.state.projects.find((p) => p.id === app.state.selected),
}));
vi.mock("../app", () => app);
vi.mock("../availability", () => ({ availability: { value: { mode: "away" } } }));
vi.mock("../agents", () => ({ agents: { briefs: new Map(), aliases: {} } }));
vi.mock("../chat", () => ({ chat: { beadIds: new Map([["p", new Set(["yoke-9"])]]), beadClaims: new Map() }, beadTitle: (_p: string, id: string) => (id === "yoke-9" ? "Tidy the map" : undefined) }));
vi.mock("../signin", () => ({ signedInPerson: () => ({ user_id: "u1" }) }));
const openAgent = vi.hoisted(() => vi.fn());
vi.mock("./directoryOpen", () => ({ openAgent }));

it("reads the selected project's room once, then lists each person with their roles and agents; an agent row opens it", async () => {
  const { directoryView } = await import("./directoryView");
  directoryView();
  await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  const el = directoryView();
  const people = [...el.querySelectorAll("section.dir-person")];
  expect(people.map((s) => s.getAttribute("aria-label"))).toEqual(["DROdio", "Ana Lee", "Ana Lee", "mac-user"]);
  await vi.waitFor(() => expect([...directoryView().querySelectorAll("h2 .member-avatar")].map((a) => a.querySelector("img")?.getAttribute("src") ?? a.textContent)).toEqual(["data:me", "data:ana", "data:another", "M"]));
  // Signed in, an agent added under this Mac's account is that account's, said plainly.
  expect(people[3].querySelector("h2 .member-avatar")!.getAttribute("aria-hidden")).toBe("true");
  expect([...people[3].querySelector("h2")!.childNodes].slice(1).map((n) => n.textContent).join("")).toBe("mac-user (account on this Mac)");
  expect(people[3].textContent).toContain("Agents added on this Mac before anyone signed in to Yoke on it.");
  expect(people[3].textContent).not.toContain("Not in any of your projects' rooms");
  expect(people[0].textContent).toContain("Away");
  expect(people[0].querySelector(".dir-roles")!.textContent).toBe("Owner in Yoke: runs the project from this Mac and approves what ships");
  expect(people[1].textContent).toContain("Owner in Yoke: invites people, steers agents and edits the Library");
  expect(people[2].textContent).toContain("Viewer in Yoke: can look, not act");
  expect(people[2].querySelector(".dir-agent")).toBeNull();
  const fern = people[1].querySelector<HTMLButtonElement>(".dir-agent")!;
  expect(fern.textContent).toContain("Working");
  expect(fern.textContent).toContain("Yoke: Tidy the map");
  // The Concierge goes by its project's name for it, under the host.
  expect(people[0].querySelector(".dir-agent")!.textContent).toContain("AD");
  expect(people[0].querySelector(".dir-agent")!.textContent).toContain("Concierge");
  fern.click();
  expect(openAgent).toHaveBeenCalledWith("p", "fern");
  expect(app.call.mock.calls.filter(([c]) => c === "room_view")).toHaveLength(1);
  // The Concierge opens by its runtime name, which the agents panel keys its rows by.
  people[0].querySelector<HTMLButtonElement>(".dir-agent")!.click();
  expect(openAgent).toHaveBeenLastCalledWith("p", "sous");
  // Only idle reads as Free; a stopped agent says so, and one needing a person stands out.
  const rows = [...people[0].querySelectorAll(".dir-agent")].map((r) => [r.querySelector(".dir-agent-name")!.textContent, r.querySelector(".dir-status")!.textContent, r.querySelector(".dir-status")!.classList.contains("dir-needs")]);
  expect(rows).toEqual([["AD", "Free", false], ["wren", "Stopped", false], ["lark", "Not taking tickets", true]]);
});

it("lists only the selected project's people, their role there and their agents in it", async () => {
  const { directoryView } = await import("./directoryView");
  app.state.selected = "q";
  try {
    // Kim's card shows from her agent at once; her role there once Site's room is read.
    await vi.waitFor(() => expect(directoryView().querySelector('section[aria-label="Kim"] .dir-roles')).not.toBeNull());
    const el = directoryView();
    expect(el.getAttribute("aria-label")).toBe("People in Site");
    expect([...el.querySelectorAll("section.dir-person")].map((s) => s.getAttribute("aria-label"))).toEqual(["DROdio", "Kim"]);
    expect([...el.querySelectorAll(".dir-roles li")].map((r) => r.textContent)).toEqual([
      "Owner in Site: runs the project from this Mac and approves what ships",
      "Collaborator in Site: messages the agents and adds to the Library",
    ]);
    expect([...el.querySelectorAll(".dir-agent-name")].map((n) => n.textContent)).toEqual(["AS", "moss"]);
    expect(el.textContent).not.toContain("Yoke");
    expect(el.textContent).not.toContain("Ana Lee");
  } finally { app.state.selected = "p"; }
});

it("says a joined project's people are the owner's to list, and asks to add a project when there is none", async () => {
  const { directoryView } = await import("./directoryView");
  try {
    app.state.joined = { room: "q" };
    app.state.selected = "q";
    const joined = directoryView();
    expect(joined.getAttribute("aria-label")).toBe("People in Site");
    expect(joined.querySelector("section.dir-person")).toBeNull();
    expect(joined.textContent).toBe("People lists the projects you run. Site is run from the project owner's Mac.");
    app.state.joined = null;
    app.state.selected = null;
    const none = directoryView();
    expect(none.querySelector("section.dir-person")).toBeNull();
    expect(none.textContent).toBe("Add a project to see who's in it.");
  } finally {
    app.state.joined = null;
    app.state.selected = "p";
  }
});
