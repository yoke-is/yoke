// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { auditLog, createdEntry, splitComments, type FieldChange } from "./boardLogic";
import { choicesBehindX, pickBehindX } from "./boardPeopleTestHelpers";
import { hostTask } from "./boardTestFixtures";

vi.mock("./app", () => ({ state: { relayUp: false } }));

const c = (author: string, text: string, at = "2026-12-16T05:00:00Z") => ({ author, text, created_at: at });

describe("a task's comments and audit log", () => {
  it.each([
    "Tests pass.\n\nUnblock: approve the staging deployment.",
    "Unblock : approve the staging deployment.",
    "Please choose blue or green.",
    "PR #966 queued at 78a7916a.",
    "The log: it's empty.",
    "Log: Tests pass.\n\nUnblock: approve the staging deployment.",
    "Log: checked it again. Unblock: approve the staging deployment.",
    "Log: Tests pass. Should the chip read High risk?",
  ])("keeps %j in Comments: it isn't marked as a log note, or it still asks something", (text) => {
    expect(splitComments([c("finch", text)])).toEqual({ comments: [c("finch", text)], notes: [] });
  });

  it("files a comment marked Log: in the audit log, without the mark", () => {
    const { comments, notes } = splitComments([c("finch", "Log: Tests pass at 78a7916a."), c("DROdio", "log : Handoff to iris.\n\nBranch pushed.")]);
    expect(comments).toEqual([]);
    expect(notes.map((n) => `${n.author}: ${n.text}`)).toEqual(["finch: Tests pass at 78a7916a.", "DROdio: Handoff to iris.\n\nBranch pushed."]);
  });

  it("lists notes and Accountable changes together, oldest first, saying what it was before", () => {
    const log = auditLog([c("finch", "Tests pass.", "2026-12-16T05:00:00Z")], [
      { at: Date.parse("2026-12-16T04:00:00Z"), by: "DROdio", before: null, after: "Ana" },
      { at: Date.parse("2026-12-16T06:00:00Z"), by: "Ben", before: "Ana", after: null },
    ]);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual([
      "DROdio: Made Ana Accountable",
      "finch: Tests pass.",
      "Ben: Put Accountable back to the default (was Ana)",
    ]);
  });

  it("starts with how the epic or task was made, from the message it cites", () => {
    const msg = "01MA2CSVRDAWBZXA3Z73HBXX4N";
    const epic = { issue_type: "epic", created_at: "2026-12-17T16:20:47Z", created_by: "sous", description: `msg-${msg}. DROdio's feedback; also msg-01MA2B1W7XKQMK27T5J2BZ54S2.` };
    const created = createdEntry(epic);
    expect(created).toEqual({ at: Date.parse(epic.created_at), who: "sous", text: `Epic created from msg-${msg}`, created: true });
    const log = auditLog([c("finch", "Tests pass.", "2026-12-17T16:30:00Z")], [{ at: Date.parse("2026-12-17T16:25:00Z"), by: "DROdio", before: null, after: "Ana" }], undefined, created);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual([`sous: Epic created from msg-${msg}`, "DROdio: Made Ana Accountable", "finch: Tests pass."]);
    expect(createdEntry({ ...epic, issue_type: "bug", description: "No message." })!.text).toBe("Task created");
    expect(createdEntry({ ...epic, issue_type: "task", description: `Ana (Yoke msg ${msg}): stop recording.` })!.text).toBe(`Task created from msg-${msg}`);
    // One read from the project's server, sent from a Mac and from the web app.
    expect(createdEntry({ ...epic, description: `From Andi, msg-s-${msg}.` })!.text).toBe(`Epic created from msg-s-${msg}`);
    expect(createdEntry({ ...epic, description: "From Andi, msg-s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f." })!.text).toBe("Epic created from msg-s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f");
    expect(createdEntry({ issue_type: "task", created_at: null, created_by: null, description: `msg-${msg}` })).toBeNull();
  });

  it("keeps a note whose time is unknown at the end, not before the dated ones", () => {
    const log = auditLog([{ author: "finch", text: "Undated.", created_at: null }, c("iris", "Dated."), { author: "finch", text: "Also undated.", created_at: "" }], [{ at: Date.parse("2026-12-16T04:00:00Z"), by: "DROdio", before: null, after: "Ana" }]);
    expect(log.map((e) => e.text)).toEqual(["Made Ana Accountable", "Dated.", "Undated.", "Also undated."]);
  });

  it("lists the changes bd recorded to status, priority and assignee among the rest, with who made each", () => {
    const f = (at: string, by: string, field: string, before: string | null, after: string | null, reason?: string): FieldChange => ({ at, by, field, before, after, ...(reason ? { reason } : {}) });
    const log = auditLog([c("finch", "Tests pass.", "2026-12-16T05:00:00Z")], [{ at: Date.parse("2026-12-16T04:00:00Z"), by: "DROdio", before: null, after: "Ana" }], undefined, null, [
      f("2026-12-16T04:30:00Z", "otter", "status", "open", "in_progress"),
      f("2026-12-16T04:40:00Z", "DROdio", "priority", "2", "1"),
      f("2026-12-16T04:45:00Z", "otter", "assignee", null, "otter"),
      f("2026-12-16T06:00:00Z", "sous", "assignee", "otter", null),
      // A field the log doesn't show, and a status with no value, are left out.
      f("2026-12-16T06:10:00Z", "sous", "notes", null, "x"),
      f("2026-12-16T06:15:00Z", "sous", "status", "open", null),
      f("2026-12-16T07:00:00Z", "sous", "status", "in_progress", "closed", "Merged in #1438.\nMore detail."),
      f("2026-12-16T08:00:00Z", "sous", "status", "closed", "deferred"),
    ]);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual([
      "DROdio: Made Ana Accountable",
      "otter: Status set to In progress (was Backlog)",
      "DROdio: Priority set to P1 (was P2)",
      "otter: Assigned to otter",
      "finch: Tests pass.",
      "sous: Unassigned (was otter)",
      "sous: Status set to Done (was In progress): Merged in #1438.",
      "sous: Status set to Deferred (was Done)",
    ]);
    expect(log[1]).toEqual({ at: Date.parse("2026-12-16T04:30:00Z"), who: "otter", text: "Status set to In progress (was Backlog)", change: true });
  });

  it("lists label changes and claims with who made each, in time order", () => {
    const f = (at: string, by: string, field: string, before: string | null, after: string | null): FieldChange => ({ at, by, field, before, after });
    const log = auditLog([], [], undefined, null, [
      f("2026-12-17T22:31:00Z", "otter", "claim", null, "otter"),
      f("2026-12-17T14:23:26-08:00", "jasper", "label", null, "size:S"),
      f("2026-12-17T23:00:00Z", "robin", "label", "size:S", null),
      f("2026-12-17T23:05:00Z", "robin", "label", "size:S", "size:M"),
      f("2026-12-17T23:10:00Z", "DROdio", "label", null, "needs-you"),
      // Neither a label nor who claimed it: nothing to say.
      f("2026-12-17T23:20:00Z", "x", "label", null, null),
      f("2026-12-17T23:21:00Z", "x", "claim", null, null),
    ]);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual([
      "jasper: Label size:S added",
      "otter: Claimed by otter: In progress",
      "robin: Label size:S removed",
      "robin: Label size:S renamed to size:M",
      "DROdio: Label needs-you added",
    ]);
    expect(log.every((e) => e.change)).toBe(true);
  });

  it("says when the Accountable person only changed their name, not that another took over", () => {
    const at = Date.parse("2026-12-16T04:00:00Z");
    const log = auditLog([], [
      { at, by: "DROdio", before: null, after: "Sam" },
      { at: at + 1, by: "Samantha", before: "Sam", after: "Samantha", renamed: true },
    ]);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual(["DROdio: Made Sam Accountable", "Samantha: Changed their name from Sam"]);
  });

  it("tells apart two people who share a name when Accountable moves from one to the other", () => {
    const at = Date.parse("2026-12-16T04:00:00Z");
    const changes = [
      { at, by: "DROdio", before: "Sam", after: "Sam", before_id: "user_2a1111", after_id: "user_2b2222" },
      { at: at + 1, by: "DROdio", before: "Sam", after: null, before_id: "user_2b2222" },
    ];
    expect(auditLog([], changes).map((e) => e.text)).toEqual([
      "Made Sam (…2222) Accountable (was Sam (…1111))",
      "Put Accountable back to the default (was Sam)",
    ]);
    const role = (id: string) => (id === "user_2a1111" ? "Admin" : "Collaborator");
    expect(auditLog([], changes, role)[0].text).toBe("Made Sam (Collaborator) Accountable (was Sam (Admin))");
  });
});

describe("the task page's audit log", () => {
  afterEach(() => { stopBoard(); vi.useRealTimers(); document.body.replaceChildren(); });

  const made = (after: string) => ({ at: Date.parse("2026-12-16T06:00:00Z"), by: "DROdio", before: null, after });
  const audit = () => document.querySelector<HTMLDetailsElement>(".drawer .task-audit")!;
  const title = () => audit().querySelector("summary")!.textContent;
  async function openTask(comments: ReturnType<typeof c>[], history: () => Promise<unknown[]>, show = vi.fn(), room = false, bead: object = {}, fields: () => Promise<unknown[]> = async () => [], members: object[] = []) {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [{ ...hostTask, ...bead }];
      if (cmd === "bead_show") return { bead: { ...hostTask, ...bead }, comments };
      if (cmd === "host_name" || cmd === "accountable_set") return "DROdio";
      if (cmd === "accountable_history") return history();
      if (cmd === "bead_field_changes") return fields();
      if (cmd === "room_view" && members.length) return { online: true, members, held: [] };
      return null;
    });
    document.body.append(boardView({ id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } }, call as never, room, undefined, undefined, { mentions: () => [], show }));
    await openBead(hostTask.id);
    return call;
  }

  it("sits closed above the chat, holding log notes and each Accountable change", async () => {
    const changes: unknown[] = [];
    await openTask([c("DROdio", "Make it blue."), c("finch", "Log: Tests pass at 78a7916a."), c("finch", "Unblock: approve the colour?")], async () => changes.slice());
    await vi.waitFor(() => expect(title()).toBe("Audit log (1)"));
    const drawer = document.querySelector<HTMLElement>(".drawer")!;
    expect([...drawer.querySelectorAll("[data-task-section]")].map((n) => n.getAttribute("data-task-section")).slice(-2)).toEqual(["audit log", "discussion"]);
    expect(audit().open).toBe(false);
    expect([...drawer.querySelectorAll(".card-comment .text")].map((n) => n.textContent)).toEqual(["Make it blue.", "Unblock: approve the colour?"]);
    expect(audit().querySelector(".audit-list .text")!.textContent).toBe("Tests pass at 78a7916a.");
    const pick = () => document.querySelector<HTMLElement>(".drawer .arci-row-a");
    await vi.waitFor(() => expect(choicesBehindX(pick)).toContain("DROdio"));
    changes.push(made("DROdio"));
    pickBehindX(pick, "DROdio");
    await vi.waitFor(() => expect(title()).toBe("Audit log (2)"));
    expect(audit().querySelector(".audit-list li:last-child")!.textContent).toContain("Made DROdio Accountable");
  });

  it("names a Team lead's role in full where it tells two people apart", async () => {
    const change = { at: Date.parse("2026-12-16T06:00:00Z"), by: "DROdio", before: "Sam", after: "Sam", before_id: "user_2x2222", after_id: "user_2x1111" };
    await openTask([], async () => [change], undefined, false, {}, undefined, [
      { id: "user_2x1111", name: "Sam", admitted: true, role: "lead" }, { id: "user_2x2222", name: "Sam", admitted: true, role: "viewer" },
    ]);
    await vi.waitFor(() => expect(audit().querySelector(".audit-list .text")!.textContent).toBe("Made Sam (Team lead) Accountable (was Sam (Viewer))"));
  });

  it("never looks a person's name up on GitHub, and keeps a note's message reference clickable", async () => {
    const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
    const show = vi.fn();
    const call = await openTask([c("finch", `Log: handoff in Yoke msg ${id}.`)], async () => [made("Ana#1234")], show);
    await vi.waitFor(() => expect(title()).toBe("Audit log (2)"));
    expect(audit().querySelector(".audit-list li:last-child .text")!.innerHTML).toBe("Made Ana#1234 Accountable");
    expect(call.mock.calls.map(([cmd]) => cmd)).not.toContain("pull_request");
    audit().querySelector<HTMLButtonElement>(".msg-pill")!.click();
    expect(show).toHaveBeenCalledWith(id);
  });

  it("opens with 'Epic created' and its message pill, then the later changes", async () => {
    const msg = "01MA2CSVRDAWBZXA3Z73HBXX4N";
    const show = vi.fn();
    await openTask([], async () => [made("Ana")], show, false, { issue_type: "epic", created_at: "2026-12-16T05:00:00Z", created_by: "sous", description: `msg-${msg}. Feedback on the epic panel.` });
    await vi.waitFor(() => expect(title()).toBe("Audit log (2)"));
    const rows = [...audit().querySelectorAll(".audit-list li")];
    expect(rows.map((r) => r.querySelector(".text")!.textContent)).toEqual([`Epic created from msg-${msg.slice(-7)}`, "Made Ana Accountable"]);
    expect(rows[0].querySelector(".who b")!.textContent).toBe("sous");
    rows[0].querySelector<HTMLButtonElement>(".msg-pill")!.click();
    expect(show).toHaveBeenCalledWith(msg);
  });

  it("shows a status change and a priority change with who made each and when", async () => {
    const fields = [
      { at: "2026-12-16T05:00:00Z", by: "otter", field: "status", before: "open", after: "in_progress" },
      { at: "2026-12-16T05:30:00Z", by: "DROdio", field: "priority", before: "2", after: "0" },
    ];
    const call = await openTask([], async () => [], undefined, false, {}, async () => fields);
    await vi.waitFor(() => expect(title()).toBe("Audit log (2)"));
    const rows = [...audit().querySelectorAll(".audit-list li")];
    expect(rows.map((r) => [r.querySelector(".who b")!.textContent, r.querySelector(".text")!.textContent])).toEqual([
      ["otter", "Status set to In progress (was Backlog)"],
      ["DROdio", "Priority set to P0 (was P2)"],
    ]);
    // When, beside who.
    for (const r of rows) expect(r.querySelector(".who")!.textContent!.length).toBeGreaterThan(r.querySelector(".who b")!.textContent!.length);
    expect((call.mock.calls as unknown[][]).find(([cmd]) => cmd === "bead_field_changes")?.[1]).toEqual({ id: "p1", bead: hostTask.id });
  });

  it("says so when bd's record of changes can't be read, and still shows the rest", async () => {
    await openTask([], async () => [made("Ana")], undefined, false, {}, async () => { throw { kind: "failed", message: "unreadable" }; });
    await vi.waitFor(() => expect(audit().textContent).toContain("Couldn't load changes to its status, priority, assignee and labels."));
    expect(audit().querySelector(".audit-list .text")!.textContent).toBe("Made Ana Accountable");
  });

  it("isn't on a guest's page, which never asks for the changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const call = await openTask([c("finch", "Log: Tests pass.")], async () => [made("Ana")], undefined, true);
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    expect(document.querySelector(".drawer")!.textContent).toContain("Comments stay on the project owner's Mac.");
    expect(audit()).toBeNull();
    expect(call.mock.calls.map(([cmd]) => cmd)).not.toContain("accountable_history");
    expect(call.mock.calls.map(([cmd]) => cmd)).not.toContain("bead_field_changes");
  });

  it("shows each label change and claim bd recorded among the rest, from the same read", async () => {
    const fields = [
      { at: "2026-12-16T04:59:00Z", by: "otter", field: "claim", before: null, after: "otter" },
      { at: "2026-12-16T05:00:00Z", by: "otter", field: "status", before: "open", after: "in_progress" },
      { at: "2026-12-16T05:10:00Z", by: "robin", field: "label", before: null, after: "needs-you" },
    ];
    await openTask([], async () => [], undefined, false, {}, async () => fields);
    await vi.waitFor(() => expect(title()).toBe("Audit log (3)"));
    const rows = () => [...audit().querySelectorAll(".audit-list li")].map((r) => [r.querySelector(".who b")!.textContent, r.querySelector(".text")!.textContent]);
    expect(rows()).toEqual([
      ["otter", "Claimed by otter: In progress"],
      ["otter", "Status set to In progress (was Backlog)"],
      ["robin", "Label needs-you added"],
    ]);
  });

  it("is left alone by a poll that finds nothing new", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const call = await openTask([], async () => [made("Ana")]);
    await vi.waitFor(() => expect(title()).toBe("Audit log (1)"));
    const [shown, reads] = [audit(), call.mock.calls.length];
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    expect(call.mock.calls.slice(reads).map(([cmd]) => cmd)).toContain("accountable_history");
    expect(audit()).toBe(shown);
  });

  it("says so when the changes can't be read, even after they were once, and gives no count", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let broken = false;
    await openTask([], async () => { if (broken) throw { kind: "failed", message: "unreadable" }; return [made("Ana")]; });
    await vi.waitFor(() => expect(title()).toBe("Audit log (1)"));
    broken = true;
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(audit().textContent).toBe("Audit logCouldn't load changes to who's Accountable."));
  });
});
