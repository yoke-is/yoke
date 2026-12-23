// @vitest-environment happy-dom
// Two people in a project can share a name: each is their own Accountable option, and picking
// one saves that person, by id, on the host's board and on a guest's.
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { choicesBehindX, pickBehindX, selectedPerson } from "./boardPeopleTestHelpers";

const app = vi.hoisted(() => ({ state: { relayUp: true, joined: [{ room: "p", access: "collaborator" }] } }));
vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => app);

const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const project = { id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "p" } };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function open(guest: boolean, answer: (cmd: string, args: Record<string, unknown>) => unknown) {
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...task }];
    if (cmd === "bead_show") return { bead: { ...task }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    return answer(cmd, args ?? {});
  });
  const el = boardView(project as never, call as never, guest);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLElement>(".drawer .arci-row-a");
  return { el, call, acc };
}

it("the host's board offers each of two people named alike, and saves the one picked by id", async () => {
  const members = [
    { id: "user_1111", name: "Sam", admitted: true, role: "owner" },
    { id: "user_2222", name: "Sam", admitted: true, role: "collaborator" },
  ];
  let chosen: Record<string, unknown> = {};
  const { el, call, acc } = await open(false, (cmd, args) => {
    if (cmd === "room_view") return { online: true, members, held: [] };
    if (cmd === "accountable_list") return { ...chosen };
    if (cmd === "accountable_set") {
      chosen = { "demo-1": { id: args.member, name: args.name } };
      return { changed: true, before: "", version: 1 };
    }
    return null;
  });
  await vi.waitFor(() => expect(choicesBehindX(acc)).toEqual(["DROdio", "Sam (Owner)", "Sam (Collaborator)"]));
  pickBehindX(acc, "Sam (Collaborator)", "Sam");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "Sam", member: "user_2222", expect: "" }));
  await vi.waitFor(() => expect(el.textContent).toContain("Sam is Accountable now."));
  expect(selectedPerson(acc())).toBe("Sam (Collaborator)");
});

it("a guest's board offers each of them too, and asks the host for the one picked by id", async () => {
  const sent = {
    host: "DROdio",
    people: ["DROdio", "Sam"],
    choices: ["DROdio", { id: "user_1111", name: "Sam" }, { id: "user_2222", name: "Sam" }],
    chosen: { "demo-1": "Sam" },
    chosen_ids: { "demo-1": "user_2222" },
  };
  const { call, acc } = await open(true, (cmd) => {
    if (cmd === "room_accountable") return sent;
    if (cmd === "accountable_set") return { changed: true, before: "Sam", before_id: "user_2222", version: 2 };
    return null;
  });
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Sam (…2222)"));
  expect(choicesBehindX(acc)).toEqual(["DROdio (project owner)", "DROdio", "Sam (…1111)", "Sam (…2222)"]);
  pickBehindX(acc, "Sam (…1111)", "Sam");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", {
    id: "p", bead: "demo-1", name: "Sam", member: "user_1111", expect: "Sam", expect_member: "user_2222",
  }));
});

it("names a Team lead's role in full where it tells two people apart", async () => {
  const members = [
    { id: "user_1111", name: "Sam", admitted: true, role: "lead" },
    { id: "user_2222", name: "Sam", admitted: true, role: "viewer" },
    { id: "user_3333", name: "Sam", admitted: true, role: "collaborator" },
  ];
  const { acc } = await open(false, (cmd) => (cmd === "room_view" ? { online: true, members, held: [] } : cmd === "accountable_list" ? {} : null));
  await vi.waitFor(() => expect(choicesBehindX(acc)).toEqual(["DROdio", "Sam (Team lead)", "Sam (Collaborator)"]));
});
