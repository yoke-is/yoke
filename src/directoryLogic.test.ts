import { describe, expect, it } from "vitest";
import { CAN, directory, personKey } from "./directoryLogic";
import { roleName } from "./roleNames";


const v = (user_id: string, name = "") => ({ user_id, name });

describe("directory", () => {
  const projects = [
    {
      id: "p", name: "Yoke", remote: false, mac: "this Mac",
      members: [
        { id: "u-ana", name: "Ana", admitted: true, role: "owner" },
        { id: "u-ben", name: "Ben", admitted: true },
        { id: "u-cy", name: "Cy", admitted: false, role: "viewer" },
      ],
      agents: [
        // Named from this Mac's account (no sign-in recorded): the host's.
        { name: "AD", role: "sous", state: "idle", owner: { name: "DROdio", this_mac: true } },
        { name: "fern", role: "eng", state: "busy", active: "t-1", on: "Tidy the map", model: "opus", owner: { name: "Ana", user_id: "u-ana", this_mac: false } },
        { name: "cl-1", role: "reviewer", state: "idle" },
        { name: "wren", role: "eng", state: "idle", blocked: "permission prompt", owner: { name: "Zed", user_id: "u-zed", this_mac: false } },
      ],
    },
    { id: "q", name: "Site", remote: false, mac: "this Mac", members: [{ id: "u-ana", name: "Ana", admitted: true, role: "viewer" }], agents: [{ name: "lark", role: "eng", state: "idle", paused: "limit", owner: { name: "ana", user_id: "u-ana", this_mac: false } }] },
  ];

  it("lists the host once, with every agent added under their sign-ins and this Mac's account; anyone else stays apart", () => {
    const by = (name: string, owner: { name: string; user_id?: string; this_mac?: boolean; same_as?: string }) => ({ name, role: "eng", state: "idle", owner: { this_mac: false, ...owner } });
    const project = { id: "p", name: "Yoke", remote: false, mac: "this Mac", members: [{ id: "u-ana", name: "Ana", admitted: true, role: "viewer" }], agents: [
      by("now", { name: "drodio@example.com", user_id: "u-new" }),
      by("before", { name: "drodio@example.com", user_id: "u-old", same_as: "u-new" }),
      by("renamed", { name: "DROdio", user_id: "u-old", same_as: "u-new" }),
      by("mac", { name: "drodio-mac", this_mac: true }),
      by("same-name", { name: "DROdio", user_id: "u-x" }),
      by("same-email", { name: "drodio@example.com", user_id: "u-y" }),
      by("ana-1", { name: "Ana", user_id: "u-ana" }),
    ] };
    const viewer = { user_id: "u-new", name: "DROdio", email: "drodio@example.com" };
    expect(directory("DROdio", viewer, [project]).map((p) => [p.key, p.roles.map((r) => r.role), p.agents.map((a) => a.name)])).toEqual([
      ["you", ["host"], ["now", "before", "renamed", "mac"]],
      ["id:u-ana", ["viewer"], ["ana-1"]],
      // Neither has a role: being shown under someone, or not, never makes anyone a member.
      ["id:u-x", [], ["same-name"]],
      ["id:u-y", [], ["same-email"]],
    ]);
  });

  it("lists the host first, then everyone else by name; someone waiting to join isn't listed", () => {
    expect(directory("DROdio", null, projects).map((p) => [p.name, p.you])).toEqual([["DROdio", true], ["Ana", false], ["Ben", false], ["Zed", false]]);
  });

  it("gives each person the photo a room has for them, and a Mac's account none", () => {
    const at = (n: string) => `https://img.clerk.com/${n}`;
    const [p, q] = projects;
    const people = directory("DROdio", null, [
      { ...p, members: [{ id: "u-ana", name: "Ana", admitted: true, photo: null }, { id: "u-ben", name: "Ben", admitted: true }, { id: "u-cy", name: "Cy", admitted: false, photo: at("cy") }] },
      { ...q, members: [{ id: "u-ana", name: "Ana", admitted: true, photo: at("ana") }] },
    ]);
    expect(people.map((x) => [x.name, x.photo])).toEqual([["DROdio", null], ["Ana", at("ana")], ["Ben", null], ["Zed", null]]);
  });

  it("says what each person may do in each project", () => {
    const [me, ana, ben] = directory("DROdio", null, projects);
    expect(me.roles.map((r) => [r.projectName, r.role])).toEqual([["Yoke", "host"], ["Site", "host"]]);
    expect(ana.roles.map((r) => [r.projectName, r.role, r.can])).toEqual([["Yoke", "owner", CAN.owner], ["Site", "viewer", CAN.viewer]]);
    // A room saved before roles reads as Collaborator.
    expect(ben.roles[0].role).toBe("collaborator");
  });

  it("puts each agent under its owner, with what it does and whether it's free; an unowned one is the host's", () => {
    const people = directory("DROdio", null, projects);
    const of = (name: string) => people.find((p) => p.name === name)!.agents.map((a) => [a.name, a.does, a.status, a.on]);
    expect(of("DROdio")).toEqual([["AD", "Concierge", "free", null], ["cl-1", "reviewer", "free", null]]);
    expect(of("Ana")).toEqual([["fern", "eng", "working", "Tidy the map"], ["lark", "eng", "paused", null]]);
    expect(of("Zed")).toEqual([["wren", "eng", "blocked", null]]);
    expect(people.find((p) => p.name === "Zed")!.roles).toEqual([]);
  });

  it("keeps agents under a renamed room member", () => {
    const project = {
      id: "p", name: "Yoke", remote: false, mac: "this Mac",
      members: [{ id: "user_ana", name: "Ana Lee", admitted: true, photo: "https://img.clerk.com/ana" }],
      agents: [{ name: "fern", role: "eng", state: "idle", owner: { name: "Ana", user_id: "user_ana", this_mac: false } }],
    };
    expect(directory("Host", v("user_host"), [project]).slice(1).map((p) => [
      p.name, p.photo, p.roles.map((r) => r.project), p.agents.map((a) => a.key),
    ])).toEqual([["Ana Lee", "https://img.clerk.com/ana", ["p"], ["fern"]]]);
  });

  it("keeps people with the same name, their photos and their agents separate", () => {
    const first = { id: "user_first", name: "Sam", admitted: true, photo: "https://img.clerk.com/first", role: "owner" };
    const second = { id: "user_second", name: "Sam", admitted: true, photo: "https://img.clerk.com/second", role: "viewer" };
    const project = {
      id: "p", name: "Yoke", remote: false, mac: "this Mac",
      members: [first, second],
      agents: [
        { name: "fern", role: "eng", state: "idle", owner: { name: first.name, user_id: first.id, this_mac: false } },
        { name: "lark", role: "eng", state: "idle", owner: { name: second.name, user_id: second.id, this_mac: false } },
      ],
    };
    const legacy = { ...project, id: "q", members: [{ name: "Sam", admitted: true }], agents: [] };
    const people = directory("Host", v("user_host"), [legacy, project]).slice(1);
    expect(people).toHaveLength(3);
    expect(people.map((p) => [
      p.name, p.photo, p.roles.map((r) => [r.project, r.role]), p.agents.map((a) => a.key),
    ])).toEqual(expect.arrayContaining([
      ["Sam", "https://img.clerk.com/first", [["p", "owner"]], ["fern"]],
      ["Sam", "https://img.clerk.com/second", [["p", "viewer"]], ["lark"]],
      ["Sam", null, [["q", "collaborator"]], []],
    ]));
  });

  it("the host's own agents are theirs by sign-in or this Mac's account, on every Mac; another Mac's list gives no role", () => {
    const mac = { name: "drodio-mac", this_mac: true };
    const remote = { id: "r", name: "Pool House iMac", remote: true, mac: "imac", members: [], agents: [
      { name: "ap", role: "eng", state: "idle", owner: { name: "D", user_id: "u1", this_mac: false } },
      { name: "aq", role: "eng", state: "idle", owner: { ...mac } },
    ] };
    const local = { id: "l", name: "Yoke", remote: false, mac: "this Mac", members: [], agents: [{ name: "x", role: "eng", state: "idle", owner: mac }] };
    const [me, ...rest] = directory("DROdio", v("u1"), [local, remote]);
    expect(me.agents.map((a) => a.name)).toEqual(["x", "ap", "aq"]);
    expect(me.roles.map((r) => r.projectName)).toEqual(["Yoke"]);
    expect(rest).toEqual([]);
    expect(directory("DROdio", null, [local])[0].agents.map((a) => a.name)).toEqual(["x"]);
  });

  it("only an idle agent is Free; a stopped one says so; rows keep the runtime name to open by", () => {
    const p = { id: "s", name: "S", remote: false, mac: "this Mac", members: [], agents: [
      { name: "sous", shown: "AD", role: "sous", state: "idle" },
      { name: "a1", role: "eng", state: "stopped" },
      { name: "a2", role: "eng", state: "idle", blocked: "Claude stopped picking up tickets" },
      { name: "a3", role: "eng", state: "busy", blocked: "permission prompt", on: "Ship it" },
    ] };
    expect(directory("H", null, [p])[0].agents.map((a) => [a.key, a.name, a.status, a.on])).toEqual([
      ["sous", "AD", "free", null], ["a1", "a1", "stopped", null], ["a2", "a2", "not taking tickets", null],
      // Held mid-task: it says blocked, and doesn't read as still doing the task.
      ["a3", "a3", "blocked", null],
    ]);
  });

  it("an owner signed in as someone else isn't the host, even with the host's name", () => {
    const p = { id: "s", name: "S", remote: false, mac: "this Mac", members: [], agents: [{ name: "x", role: "eng", state: "idle", owner: { name: "DROdio", user_id: "u2", this_mac: false } }] };
    const people = directory("DROdio", v("u1", "DROdio"), [p]);
    expect(people[0].agents).toEqual([]);
    expect(people.map((p) => [p.name, p.you, p.agents.map((a) => a.name)])).toEqual([["DROdio", true, []], ["DROdio", false, ["x"]]]);
  });

  it("a guest with the host's name is someone else, with their roles and agents together", () => {
    const p = { id: "s", name: "S", remote: false, mac: "this Mac", members: [{ id: "u2", name: "DROdio", admitted: true, role: "owner" }],
      agents: [{ name: "x", role: "eng", state: "idle", owner: { name: "DROdio", user_id: "u2", this_mac: false } }] };
    const people = directory("DROdio", v("u1", "DROdio"), [p]);
    expect(people.map((q) => [q.you, q.roles.map((r) => r.role), q.agents.map((a) => a.name)])).toEqual([[true, ["host"], []], [false, ["owner"], ["x"]]]);
  });

  it("this Mac's account makes an agent the host's, signed in or not, as the agents panel says", () => {
    const p = { id: "s", name: "S", remote: false, mac: "this Mac", members: [], agents: [{ name: "x", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }] };
    expect(directory("DROdio", null, [p])[0].agents.map((a) => a.name)).toEqual(["x"]);
    expect(directory("DROdio", v("u1"), [p]).map((q) => [q.name, q.mac, q.agents.map((a) => a.name)])).toEqual([["DROdio", null, ["x"]]]);
  });

  it("this Mac's account is the host even when it is named like a guest, never that guest", () => {
    const agent = (name: string) => ({ name, role: "eng", state: "idle", owner: { name: "Ana", this_mac: true } });
    const host = { id: "s", name: "S", remote: false, mac: "this Mac", members: [{ name: "Ana", admitted: true, role: "owner" }], agents: [agent("x"), { ...agent("y"), owner: { name: "DROdio", this_mac: true } }] };
    expect(directory("DROdio", v("u1"), [host]).map((q) => [q.name, q.you, q.mac, q.roles.map((r) => r.role), q.agents.map((a) => a.name)])).toEqual([
      ["DROdio", true, null, ["host"], ["x", "y"]],
      ["Ana", false, null, ["owner"], []],
    ]);
  });

  it("an invited person sees a Mac's account keyed by its Mac, not its project: two projects on one Mac share it, same-named projects on two Macs don't", () => {
    const on = (id: string, name: string, mac: string) => ({ id, name, remote: false, mac, members: [], agents: [{ name: `${id}-a`, role: "eng", state: "idle", owner: { name: "drodio", this_mac: true } }] });
    const people = directory("H", v("u1"), [on("a", "Yoke", "imac"), on("b", "Site", "iMac"), on("c", "Yoke", "mini")], { member: "u1", hostId: "h", hostPhoto: null });
    expect(people.slice(1).map((p) => [p.mac, p.agents.map((a) => a.name)])).toEqual([["imac", ["a-a", "b-a"]], ["mini", ["c-a"]]]);
  });

  it("with no host name yet, the host is You", () => {
    expect(directory("", null, [])[0]).toEqual({ key: "you", name: "You", photo: null, you: true, mac: null, ownerOnly: null, roles: [], agents: [] });
  });

  it("keys each person apart, even two who share a name, as a mention of them is keyed", () => {
    const people = directory("Me", v("u1"), [{
      id: "p", name: "Yoke", remote: false, mac: "this Mac",
      members: [{ id: "a", name: "Ana Lee", admitted: true }, { id: "b", name: "Ana Lee", admitted: true }],
      agents: [{ name: "kit", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }],
    }], { member: "a", hostId: "h", hostPhoto: null });
    expect(people.map((p) => p.key)).toEqual(["id:h", "you", "id:b", `name:${JSON.stringify(["mac-user", "this mac"])}`]);
    expect(personKey({ id: "a", name: "Ana Lee" })).toBe("id:a");
    expect(personKey({ you: true, id: "a", name: "Me" })).toBe("you");
  });
});

it("names the person who runs the project its Owner, and the stored role 'owner' an Admin", () => {
  expect(["host", "owner", "collaborator", "viewer"].map((r) => `${roleName(r)} in Yoke: ${CAN[r]}`)).toEqual([
    "Owner in Yoke: manages the project and approves what ships",
    "Admin in Yoke: invites people, sets the project's jobs and edits the Library",
    "Collaborator in Yoke: messages the agents and adds to the Library",
    "Viewer in Yoke: can look, not act",
  ]);
});

describe("directory for an invited person", () => {
  const joinedProject = (agents: object[]) => [{
    id: "r", name: "Shared", remote: false, mac: "the owner's Mac",
    members: [
      { id: "sam", name: "Sam", admitted: true, role: "owner" },
      { id: "kim", name: "Kim", admitted: true, role: "collaborator" },
      { id: "pat", name: "Pat", admitted: false, role: "viewer" },
    ],
    agents: agents as never[],
  }];
  const agents = [
    { name: "AD", role: "sous", state: "idle" },
    { name: "app", role: "eng", state: "idle", owner: { name: "DROdio", user_id: "host-1", this_mac: false } },
    { name: "moss", role: "eng", state: "idle", owner: { name: "Kim", user_id: "kim", this_mac: false } },
    { name: "reviewer", role: "reviewer", state: "idle", owner: { name: "Bo", this_mac: true } },
    { name: "old", role: "eng", state: "idle", owner: { name: "DROdio", this_mac: false } },
  ];
  const shown = (people: ReturnType<typeof directory>) => people.map((p) => [p.name, p.you, p.key, p.agents.map((a) => a.key).join(",")]);

  it("puts the host first, not as you; the viewer is their own member; each agent under its owner", () => {
    const people = directory("DROdio", v("sam"), joinedProject(agents), { member: "sam", hostId: "host-1", hostPhoto: "https://img.clerk.com/host" });
    expect(shown(people)).toEqual([
      ["DROdio", false, "id:host-1", "AD,app"],
      // A Mac account's agents stay that account's, on the host's Mac.
      ["Bo", false, personKey({ name: "Bo", mac: "the owner's Mac" }), "reviewer"],
      // The host's name with nothing to say it is the host's account.
      ["DROdio", false, 'owner:["unknown","drodio"]', "old"],
      ["Kim", false, "id:kim", "moss"],
      ["Sam", true, "you", ""],
    ]);
    expect(people[0].photo).toBe("https://img.clerk.com/host");
    expect(people[0].roles).toEqual([{ project: "r", projectName: "Shared", role: "host", can: "manages the project and approves what ships" }]);
    expect(people[1].mac).toBe("the owner's Mac");
  });

  it("never gives the host an agent for its owner's name alone, whether or not the relay has named the host", () => {
    // The host's app leaves `whose` out when it can't tell, and an older one always does.
    const named = (name: string, whose?: string | null) => ({ name, role: "eng", state: "idle", owner: { name: "DROdio", this_mac: false, whose } });
    for (const hostId of [null, "host-1"]) {
      const project = joinedProject([named("proven", "host"), named("untold"), named("nulled", null)]);
      const people = directory("DROdio", v("sam"), project, { member: "sam", hostId, hostPhoto: null });
      const got = people.filter((p) => p.name === "DROdio").map((p) => [p.ownerOnly, p.agents.map((a) => a.key).join(",")]);
      expect(got, String(hostId)).toEqual([[null, "proven"], ["unknown", "untold,nulled"]]);
    }
    // Nor for an account id, before the relay has said which one is the host's.
    const early = directory("DROdio", v("sam"), joinedProject(agents), { member: "sam", hostId: null, hostPhoto: null });
    expect(early[0].agents.map((a) => a.key)).toEqual(["AD"]);
  });

  it("goes by whose the host's app says each agent is, never by a name it shares", () => {
    // As `shared_agents` in src-tauri/src/room.rs sends them: no account id.
    const by = (name: string, whose: string | undefined, owner: string, this_mac = false) => ({ name, role: "eng", state: "idle", owner: { name: owner, this_mac, whose } });
    const project = joinedProject([
      by("now", "host", "DROdio"), by("older", "host", "Dan"), by("mac", "host", "dro-mac", true),
      by("mine", "you", "Sammy"), by("kims", "tag-kim", "DROdio"),
      by("namesake", "other", "DROdio"), by("late", "tag-late", "Kim"), by("untold", undefined, "Kim"),
    ]);
    project[0].members = project[0].members.map((m) => ({ ...m, owner_tag: `tag-${m.id}` }));
    const people = directory("DROdio", v("sam"), project, { member: "sam", hostId: "host-1", hostPhoto: null });
    const got = people.map((p) => [p.name, p.key.split(":")[0], p.mac, p.ownerOnly, p.agents.map((a) => a.key).join(",")]);
    expect(got[0]).toEqual(["DROdio", "id", null, null, "now,older,mac"]);
    expect(got.slice(1)).toHaveLength(5);
    expect(got.slice(1)).toEqual(expect.arrayContaining([
      ["DROdio", "owner", null, "other", "namesake"],
      ["Kim", "id", null, null, "kims"],
      ["Kim", "owner", null, "member", "late"],
      ["Kim", "owner", null, "unknown", "untold"],
      ["Sam", "you", null, null, "mine"],
    ]));
    expect(new Set(people.map((p) => p.key)).size).toBe(people.length);
  });

  it("lists no one as you when the viewer isn't in the member list yet, and never lists the host as a member", () => {
    const project = joinedProject(agents);
    project[0].members = [{ id: "host-1", name: "DROdio", admitted: true, role: "owner" }, { id: "kim", name: "Kim", admitted: true, role: "collaborator" }];
    const people = directory("DROdio", v("sam"), project, { member: "sam", hostId: "host-1", hostPhoto: null });
    expect(people.some((p) => p.you)).toBe(false);
    expect(people[0].roles.map((r) => r.role)).toEqual(["host"]);
    expect(people.filter((p) => p.name === "DROdio" && !p.ownerOnly)).toHaveLength(1);
  });
});

it("names a Team lead as every other place does", () => {
  expect(roleName("lead")).toBe("Team lead");
});
