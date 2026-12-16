// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: {
    role: "host",
    projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local", name: "p" } }],
    status: new Map([["p", { agents: [{ name: "fern", role: "eng", state: "busy", active: "t-1", task: "yoke-9", owner: { name: "Ana", user_id: "ana", this_mac: false } }, { name: "sous", role: "sous", state: "idle" }, { name: "wren", role: "eng", state: "stopped" }, { name: "lark", role: "eng", state: "idle", blocked: "Claude stopped picking up tickets" }, { name: "kit", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }] }]]),
  },
  call: vi.fn(async (cmd: string, args?: { photo?: string }) => {
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { members: [
      { id: "ana", name: "Ana Lee", admitted: true, role: "owner", photo: "https://img.clerk.com/ana" },
      { id: "another", name: "Ana Lee", admitted: true, role: "viewer", photo: "https://img.clerk.com/another" },
    ] };
    if (cmd === "person_photo") return args?.photo?.endsWith("/another") ? "data:another" : "data:ana";
    if (cmd === "auth_photo") return "data:me";
    return null;
  }),
  render: vi.fn(),
}));
vi.mock("../app", () => app);
vi.mock("../availability", () => ({ availability: { value: { mode: "away" } } }));
vi.mock("../agents", () => ({ agents: { briefs: new Map(), aliases: {} } }));
vi.mock("../chat", () => ({ chat: { beadIds: new Map([["p", new Set(["yoke-9"])]]), beadClaims: new Map() }, beadTitle: (_p: string, id: string) => (id === "yoke-9" ? "Tidy the map" : undefined) }));
vi.mock("../signin", () => ({ signedInPerson: () => ({ user_id: "u1" }) }));
const openAgent = vi.hoisted(() => vi.fn());
vi.mock("./directoryOpen", () => ({ openAgent }));

it("reads the rooms once, then lists each person with their roles and agents; an agent row opens it", async () => {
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
