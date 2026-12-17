// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { auditLog, createdEntry, splitComments } from "./boardLogic";
import { optionTexts, selectPerson } from "./boardPeopleTestHelpers";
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
    expect(createdEntry({ issue_type: "task", created_at: null, created_by: null, description: `msg-${msg}` })).toBeNull();
  });

  it("keeps a note whose time is unknown at the end, not before the dated ones", () => {
    const log = auditLog([{ author: "finch", text: "Undated.", created_at: null }, c("iris", "Dated."), { author: "finch", text: "Also undated.", created_at: "" }], [{ at: Date.parse("2026-12-16T04:00:00Z"), by: "DROdio", before: null, after: "Ana" }]);
    expect(log.map((e) => e.text)).toEqual(["Made Ana Accountable", "Dated.", "Undated.", "Also undated."]);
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
    const role = (id: string) => (id === "user_2a1111" ? "Owner" : "Collaborator");
    expect(auditLog([], changes, role)[0].text).toBe("Made Sam (Collaborator) Accountable (was Sam (Owner))");
  });
});

describe("the task page's audit log", () => {
  afterEach(() => { stopBoard(); vi.useRealTimers(); document.body.replaceChildren(); });

  const made = (after: string) => ({ at: Date.parse("2026-12-16T06:00:00Z"), by: "DROdio", before: null, after });
  const audit = () => document.querySelector<HTMLDetailsElement>(".drawer .task-audit")!;
  const title = () => audit().querySelector("summary")!.textContent;
  async function openTask(comments: ReturnType<typeof c>[], history: () => Promise<unknown[]>, show = vi.fn(), room = false, bead: object = {}) {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [{ ...hostTask, ...bead }];
      if (cmd === "bead_show") return { bead: { ...hostTask, ...bead }, comments };
      if (cmd === "host_name" || cmd === "accountable_set") return "DROdio";
      if (cmd === "accountable_history") return history();
      return null;
    });
    document.body.append(boardView({ id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } }, call as never, room, undefined, undefined, { mentions: () => [], show }));
    await openBead(hostTask.id);
    return call;
  }

  it("sits closed under Comments, holding log notes and each Accountable change", async () => {
    const changes: unknown[] = [];
    await openTask([c("DROdio", "Make it blue."), c("finch", "Log: Tests pass at 78a7916a."), c("finch", "Unblock: approve the colour?")], async () => changes.slice());
    await vi.waitFor(() => expect(title()).toBe("Audit log (1)"));
    const drawer = document.querySelector<HTMLElement>(".drawer")!;
    expect([...drawer.querySelectorAll("[data-task-section]")].map((n) => n.getAttribute("data-task-section")).slice(-2)).toEqual(["comments", "audit log"]);
    expect(audit().open).toBe(false);
    expect([...drawer.querySelectorAll(".comment .text")].map((n) => n.textContent)).toEqual(["Unblock: approve the colour?", "Make it blue."]);
    expect(audit().querySelector(".audit-list .text")!.textContent).toBe("Tests pass at 78a7916a.");
    const pick = () => document.querySelector<HTMLInputElement>(".drawer input.accountable-pick");
    await vi.waitFor(() => expect(optionTexts(pick())).toContain("DROdio"));
    changes.push(made("DROdio"));
    selectPerson(pick(), "DROdio");
    await vi.waitFor(() => expect(title()).toBe("Audit log (2)"));
    expect(audit().querySelector(".audit-list li:last-child")!.textContent).toContain("Made DROdio Accountable");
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

  it("isn't on a guest's page, which never asks for the changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const call = await openTask([c("finch", "Log: Tests pass.")], async () => [made("Ana")], undefined, true);
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    expect(document.querySelector(".drawer")!.textContent).toContain("Comments stay on the project owner's Mac.");
    expect(audit()).toBeNull();
    expect(call.mock.calls.map(([cmd]) => cmd)).not.toContain("accountable_history");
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
