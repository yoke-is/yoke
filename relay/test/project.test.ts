import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_CHARS, PAGE_EVENTS, days } from "../src/projectLog";
import { BASE, call, clerk, gone, joinTeam, mockClerk, person, project, requestId, socket, type Msg } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

describe("tasks on the server", () => {
  it("keeps one task whose every change is a numbered event", async () => {
    const p = await project();
    const ada = await p.member("ada");
    const made = await p.api(ada, "POST", "/tasks", { agent: "moss", title: "Ship it", priority: 1 });
    expect(made.status).toBe(201);
    const task = `/tasks/${made.body.id}`;
    expect((await p.api(p.host, "PATCH", task, { status: "closed" })).status).toBe(200);
    expect((await p.api(ada, "POST", `${task}/comments`, { text: "Done." })).status).toBe(201);
    const read = (await p.api(ada, "GET", task)).body;
    expect(read.task).toMatchObject({ title: "Ship it", priority: 1, status: "closed", created_by: "moss", closed_at: expect.any(String), seq: made.body.seq + 1 });
    expect(read.comments).toMatchObject([{ by: ada.user, data: { text: "Done." } }]);
    expect((await p.api(ada, "GET", "/tasks")).body).toMatchObject({ tasks: [read.task], comments: { [made.body.id]: 1 } });
    expect(read.changes.map((e: any) => [e.seq, e.data.status])).toEqual([[2, "open"], [3, "closed"]]);
    const { events } = (await p.api(ada, "GET", "/events?since=0")).body;
    expect(events.map((e: any) => [e.seq, e.kind, e.by, e.agent])).toEqual([[1, "member", "server", undefined], [2, "task", ada.user, "moss"], [3, "task", p.host.user, undefined], [4, "comment", ada.user, undefined]]);
    // The event says what changed, not the whole task again.
    expect(Object.keys(events[2].data).sort()).toEqual(["closed_at", "status", "updated_at"]);
  });

  it("runs an id once, and gives its sender the first answer again", async () => {
    const p = await project();
    const ada = await p.member("ada");
    const id = requestId();
    const first = await p.api(ada, "POST", "/tasks", { id, title: "Once" });
    expect(await p.api(ada, "POST", "/tasks", { id, title: "Once" })).toEqual(first);
    expect((await p.api(p.host, "POST", "/tasks", { id, title: "Mine" })).body).toEqual({ error: "id_used" });
    expect((await p.api(ada, "GET", "/tasks")).body.tasks).toHaveLength(1);
    // A refused request leaves its id free: nothing ran.
    const retry = requestId();
    expect((await p.api(ada, "POST", "/tasks", { id: retry })).body).toEqual({ error: "bad_title" });
    expect((await p.api(ada, "POST", "/tasks", { id: retry, title: "Now" })).status).toBe(201);
  });

  it("lets only the first of two agents claim a task", async () => {
    const p = await project();
    const ada = await p.member("ada");
    const { id, seq } = (await p.api(ada, "POST", "/tasks", { title: "Claim me" })).body;
    const claims = await Promise.all(["moss", "fern"].map((assignee) => p.api(ada, "PATCH", `/tasks/${id}`, { if_seq: seq, assignee })));
    expect(claims.map((c) => c.status).sort()).toEqual([200, 409]);
  });

  it("refuses malformed fields, unknown tasks and unknown routes", async () => {
    const p = await project();
    const { id } = (await p.api(p.host, "POST", "/tasks", { title: "T" })).body;
    for (const [body, code] of [[{ title: "" }, "bad_title"], [{ priority: 9 }, "bad_priority"], [{ labels: "x" }, "bad_labels"], [{ due_at: "2027-01-05" }, "bad_due_at"], [{ dependencies: [{ depends_on_id: "a", type: "parent-child" }] }, "bad_dependencies"], [{ created_by: "someone" }, "bad_field"], [{ constructor: 1 }, "bad_field"], [{}, "no_change"], [{ id: "short", title: "x" }, "bad_id"], [{ agent: "", title: "x" }, "bad_agent"]] as const) {
      expect((await p.api(p.host, "PATCH", `/tasks/${id}`, body)).body).toEqual({ error: code });
    }
    expect((await p.api(p.host, "PATCH", "/tasks/none", { title: "x" })).status).toBe(404);
    expect((await p.api(p.host, "GET", "/tasks/none")).status).toBe(404);
    expect((await p.api(p.host, "DELETE", `/tasks/${id}`, {})).status).toBe(404);
    expect((await p.api(p.host, "GET", "/nothing")).status).toBe(404);
  });

  it("moves a project's tasks here: the relay's sealed copy goes only once the import is compared, and no other is taken", async () => {
    const p = await project({ moved: false });
    const ada = await p.member("ada");
    expect((await p.api(ada, "POST", "/tasks", { title: "Early" })).body).toEqual({ error: "tasks_not_here" });
    const old = await socket(p.room, p.host, 0, false);
    await old.until((m) => m.type === "hello");
    old.send({ type: "beads", body: "sealed board" });
    old.send({ type: "event", body: "sealed chat" });
    const kinds = () => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec<{ t: string }>("SELECT json_extract(frame, '$.type') AS t FROM frames WHERE t IN ('beads', 'event')").toArray().map((r) => r.t));
    await vi.waitFor(async () => expect(await kinds()).toEqual(["beads", "event"]));

    const tasks = [{ id: "yoke-1.2", title: "Old task", status: "in_progress", issue_type: "bug", priority: 0, assignee: "moss", labels: ["a"], parent: "yoke-1", dependencies: [{ depends_on_id: "yoke-2", type: "blocks" }], notes: "n", metadata: { rank: 1 }, created_at: "2026-12-01T00:00:00Z", created_by: "sous", updated_at: "2026-12-02T00:00:00Z", started_at: "2026-12-01T00:30:00Z", comments: [{ author: "moss", text: "Log: began", created_at: "2026-12-01T01:00:00Z" }] }, { id: "yoke-1", title: "Epic" }];
    const held = { tasks: 2, comments: 1, memories: 1 };
    const coOwner = await p.member("olive", "owner");
    for (const who of [ada, coOwner]) {
      expect((await p.api(who, "POST", "/import", { tasks })).body).toEqual({ error: "host_only" });
      expect((await p.api(who, "POST", "/import/finish", held)).body).toEqual({ error: "host_only" });
      expect((await p.api(who, "GET", "/import")).body).toEqual({ error: "host_only" });
    }
    // An earlier try that stopped half way leaves nothing behind.
    await p.api(p.host, "POST", "/import", { tasks: [{ id: "stale", title: "Stale" }], memories: [{ key: "stale", text: "x" }], first: true });
    const started = (await p.api(p.host, "POST", "/import", { tasks: tasks.slice(0, 1), first: true })).body;
    expect(started).toEqual({ tasks: 1, comments: 1, memories: 0, import: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect((await p.api(p.host, "POST", "/import", { tasks: tasks.slice(1), memories: [{ key: "fact", text: "a fact" }] })).body).toEqual({ ...held, import: started.import });
    expect((await p.api(p.host, "GET", "/import")).body).toEqual({ tasks: [tasks[0], { ...tasks[1], comments: [] }], memories: [{ key: "fact", text: "a fact" }], next: null });

    // Until it is finished with the counts that were compared, nothing has moved and the old copy stays.
    for (const other of [{ tasks: 1 }, { comments: 2 }, { memories: 0 }, { memories: undefined }]) {
      expect((await p.api(p.host, "POST", "/import/finish", { import: started.import, ...held, ...other })).body).toEqual({ error: "import_differs" });
    }
    expect((await p.api(p.host, "POST", "/tasks", { title: "Early" })).body).toEqual({ error: "tasks_not_here" });
    expect((await p.api(ada, "GET", "/tasks")).body.tasks).toEqual([]);
    expect((await p.api(ada, "GET", "/memories")).body.memories).toEqual([]);
    expect(await kinds()).toEqual(["beads", "event"]);

    // Five for what was imported and who came in since, and one for ada, let in before the log was made.
    const id = requestId();
    expect((await p.api(p.host, "POST", "/import/finish", { id, import: started.import, ...held })).body).toEqual({ ...held, seq: 6 });
    expect((await p.api(p.host, "POST", "/import/finish", { id, import: started.import, ...held })).body).toEqual({ ...held, seq: 6 });
    expect(await kinds()).toEqual(["event"]);
    old.send({ type: "beads", body: "sealed board" });
    expect(await old.until((m) => m.type === "error")).toMatchObject({ error: "tasks_on_server" });
    expect(await kinds()).toEqual(["event"]);
    const { comments, ...fields } = tasks[0];
    const read = (await p.api(ada, "GET", "/tasks/yoke-1.2")).body;
    expect(read.task).toMatchObject(fields);
    expect(read.comments).toMatchObject([{ by: p.host.user, data: { ...comments![0], imported: true } }]);
    // It happens once.
    for (const path of ["/import", "/import/finish"]) expect((await p.api(p.host, "POST", path, { tasks: [] })).body).toEqual({ error: "tasks_on_server" });
    expect((await p.api(p.host, "GET", "/tasks")).body.tasks).toHaveLength(2);
  });

  it("says in its creator's list of rooms that a project is kept on the server, until it is erased", async () => {
    const p = await project({ moved: false });
    const mine = async () => ((await call(p.host, "GET", "/api/rooms")).body.rooms as Record<string, unknown>[]).find((r) => r.room === p.room);
    expect(await mine()).not.toHaveProperty("on_server");
    await p.move([{ id: "a", title: "Only copy" }]);
    await runInDurableObject(p.stub, (_, ctx) => { ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('name', 'Launch plan')"); });
    expect(await mine()).toMatchObject({ kind: "project", on_server: true, name: "Launch plan" });
    expect((await p.rooms("DELETE", "?erase=project")).status).toBe(204);
    expect(await mine()).toBeUndefined();
  });

  it("won't delete a room that holds a moved project unless the request says it means to", async () => {
    const p = await project({ moved: false });
    await p.move([{ id: "a", title: "Only copy" }]);
    const ada = await p.member("ada");
    for (const path of ["", "?erase=", "?erase=1"]) {
      expect(await p.rooms("DELETE", path)).toMatchObject({ status: 409, body: { error: "tasks_on_server" } });
    }
    expect((await call(ada, "DELETE", `/api/rooms/${p.room}?erase=project`)).body).toEqual({ error: "host_only" });
    expect((await p.api(ada, "GET", "/tasks")).body.tasks).toMatchObject([{ id: "a", title: "Only copy" }]);
    expect((await p.rooms("DELETE", "?erase=project")).status).toBe(204);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(404);
  });

  it("deletes a room whose project hasn't moved, a started import included, with no more asked", async () => {
    const p = await project({ moved: false });
    await p.api(p.host, "POST", "/import", { tasks: [{ id: "a", title: "A" }], first: true });
    expect((await p.rooms("DELETE", "")).status).toBe(204);
  });

  /** Has `release` answer for the directory when `p`'s room frees its owner's slot; `real` is the directory's own.
   *  `noted` holds back the directory's answer once it has listed the room. */
  const releasing = (p: Awaited<ReturnType<typeof project>>, release: (real: () => Promise<void>) => Promise<void>, noted = async () => {}) => runInDurableObject(p.stub, (room) => {
    const it = room as unknown as { env: { DIRECTORY: DurableObjectNamespace } };
    const all = it.env.DIRECTORY;
    const get = (id: DurableObjectId) => {
      const real = all.get(id) as unknown as Record<"accountDeleted" | "releaseRoom" | "noteRoom", (...a: unknown[]) => Promise<never>>;
      return { accountDeleted: () => real.accountDeleted(), noteRoom: async (...a: unknown[]) => { await real.noteRoom(...a); await noted(); }, releaseRoom: (id: string) => release(() => real.releaseRoom(id)) };
    };
    it.env = { ...it.env, DIRECTORY: { idFromName: (n: string) => all.idFromName(n), get } as unknown as DurableObjectNamespace };
  });
  const staged = async () => {
    const p = await project({ moved: false });
    const held = (await p.api(p.host, "POST", "/import", { tasks: [{ id: "a", title: "A" }], first: true })).body;
    return { p, finish: () => p.api(p.host, "POST", "/import/finish", held) };
  };

  it("takes no move that would finish while its room is being deleted", async () => {
    const { p, finish } = await staged();
    let said: unknown;
    await releasing(p, async (real) => { said = await finish(); await real(); });
    expect((await p.rooms("DELETE", "")).status).toBe(204);
    expect(said).toMatchObject({ status: 409, body: { error: "room_deleting" } });
  });

  it("never erases a move that finished between two deletions, the first of which failed", async () => {
    const { p, finish } = await staged();
    let asked = 0;
    let finished!: () => void;
    let bothIn!: () => void;
    const after = new Promise<void>((r) => (finished = r));
    const both = new Promise<void>((r) => (bothIn = r));
    await runInDurableObject(p.stub, (room) => {
      const it = room as unknown as { destroy(): Promise<Response> };
      const destroy = it.destroy.bind(room);
      let deletes = 0;
      it.destroy = () => { if (++deletes === 2) bothIn(); return destroy(); };
    });
    await releasing(p, async (real) => {
      if (++asked === 1) {
        await both;
        throw new Error("directory down");
      }
      // Only a second deletion that runs on its own gets here.
      await after;
      await real();
    });
    const first = p.rooms("DELETE", "");
    await vi.waitFor(() => expect(asked).toBe(1));
    const second = p.rooms("DELETE", "");
    expect((await first).status).toBe(503);
    const said = await finish();
    finished();
    expect((await second).status).toBe(503);
    expect(said.status).toBe(200);
    expect((await p.api(p.host, "GET", "/tasks")).body.tasks).toHaveLength(1);
  });

  it("takes the move once a deletion that failed is over, and lists the room for its creator again", async () => {
    const { p, finish } = await staged();
    let down = true;
    await releasing(p, async (real) => {
      await real();
      if (down) throw new Error("the answer was lost");
    });
    expect((await p.rooms("DELETE", "")).status).toBe(503);
    down = false;
    expect((await finish()).status).toBe(200);
    expect((await p.api(p.host, "GET", "/tasks")).body.tasks).toHaveLength(1);
    const listed = (await call(p.host, "GET", "/api/rooms")).body.rooms as { room: string }[];
    expect(listed.map((r) => r.room)).toContain(p.room);
  });

  it("doesn't list a room again when it is read while being deleted", async () => {
    const { p } = await staged();
    await releasing(p, async (real) => { await real(); await p.api(p.host, "GET", "/tasks"); });
    expect((await p.rooms("DELETE", "")).status).toBe(204);
    const listed = (await call(p.host, "GET", "/api/rooms")).body.rooms as { room: string }[];
    expect(listed.map((r) => r.room)).not.toContain(p.room);
  });

  it("lists a room again when a deletion failed while it was being listed", async () => {
    const { p } = await staged();
    await runInDurableObject(p.stub, (_, ctx) => { ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'listed'"); });
    let noting!: () => void;
    let answer!: () => void;
    const noted = new Promise<void>((r) => (noting = r));
    const answered = new Promise<void>((r) => (answer = r));
    await releasing(p, async (real) => { await real(); throw new Error("the answer was lost"); }, () => { noting(); return answered; });
    const read = p.api(p.host, "GET", "/tasks");
    await noted;
    expect((await p.rooms("DELETE", "")).status).toBe(503);
    answer();
    await read;
    await p.api(p.host, "GET", "/tasks");
    const listed = (await call(p.host, "GET", "/api/rooms")).body.rooms as { room: string }[];
    expect(listed.map((r) => r.room)).toContain(p.room);
  });

  it("refuses a finish that names no import, an older one, or counts it didn't receive, and keeps the sealed copy", async () => {
    const p = await project({ moved: false });
    const old = await socket(p.room, p.host, 0, false);
    await old.until((m) => m.type === "hello");
    old.send({ type: "beads", body: "sealed board" });
    const sealed = () => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT 1 FROM frames WHERE json_extract(frame, '$.type') = 'beads'").toArray().length);
    await vi.waitFor(async () => expect(await sealed()).toBe(1));
    const finish = async (body: Record<string, unknown>) => (await p.api(p.host, "POST", "/import/finish", body)).body;

    // Nothing sent: zero counts name no import.
    expect(await finish({ tasks: 0, comments: 0 })).toEqual({ error: "import_unknown" });
    const before = (await p.api(p.host, "POST", "/import", { tasks: [{ id: "a", title: "A" }], first: true })).body;
    const now = (await p.api(p.host, "POST", "/import", { tasks: [{ id: "b", title: "B" }], first: true })).body;
    expect(now.import).not.toEqual(before.import);
    // An older import's id, a made-up one, none, and zero counts for what this one holds.
    expect(await finish({ import: before.import, tasks: 1, comments: 0 })).toEqual({ error: "import_unknown" });
    expect(await finish({ import: "not-an-import", tasks: 1, comments: 0 })).toEqual({ error: "import_unknown" });
    expect(await finish({ tasks: 1, comments: 0 })).toEqual({ error: "import_unknown" });
    expect(await finish({ import: now.import, tasks: 0, comments: 0 })).toEqual({ error: "import_differs" });
    expect(await sealed()).toBe(1);
    expect((await p.api(p.host, "POST", "/tasks", { title: "Early" })).body).toEqual({ error: "tasks_not_here" });

    expect(await finish({ import: now.import, tasks: 1, comments: 0, memories: 0 })).toEqual({ tasks: 1, comments: 0, memories: 0, seq: 1 });
    expect(await sealed()).toBe(0);
    // The finished import's id is spent.
    expect(await finish({ import: now.import, tasks: 1, comments: 0, memories: 0 })).toEqual({ error: "tasks_on_server" });
  });

  it("takes a batch whole or not at all, and names the task it refuses", async () => {
    const p = await project({ moved: false });
    const send = async (...tasks: Record<string, unknown>[]) => (await p.api(p.host, "POST", "/import", { tasks })).body;
    const fine = { id: "a", title: "Fine" };
    expect(await send(fine, { id: "b" })).toEqual({ error: "bad_title", task: "b" });
    expect(await send(fine, { id: "b", title: "B", comments: [{ author: "x", text: "y" }] })).toEqual({ error: "bad_comments", task: "b" });
    expect(await send(fine, { id: "b", title: "B", owner: "x" })).toEqual({ error: "bad_field", task: "b" });
    expect(await send(fine, fine)).toEqual({ error: "task_twice", task: "a" });
    const remember = async (...memories: Record<string, unknown>[]) => (await p.api(p.host, "POST", "/import", { memories })).body;
    const fact = { key: "fact", text: "a fact" };
    expect(await remember(fact, fact)).toEqual({ error: "memory_twice", task: "fact" });
    expect(await remember(fact, { key: "long", text: "é".repeat(32 * 1024) })).toEqual({ error: "bad_text", task: "long" });
    expect(await remember(fact, { key: "" })).toEqual({ error: "bad_memories" });
    expect(await remember(fact, { key: "bell\u0007", text: "x" })).toEqual({ error: "bad_memories" });
    expect((await p.api(p.host, "GET", "/import")).body).toEqual({ tasks: [], memories: [], next: null });
  });

  it("moves every memory of a tracker the size of Yoke's own, and keeps what agents remember from then on", async () => {
    const p = await project({ moved: false });
    const ada = await p.member("ada"), vic = await p.member("vic", "viewer");
    const save = (who: typeof ada, body: Msg) => p.api(who, "POST", "/memories", { agent: "fern", ...body });
    expect((await save(ada, { key: "early", text: "x" })).body).toEqual({ error: "tasks_not_here" });

    // Yoke's tracker holds 361 memories, the longest 4,868 characters.
    const memories = Array.from({ length: 361 }, (_, i) => ({ key: `memory-${String(i).padStart(3, "0")}`, text: `${i}: "é"\n`.padEnd(i === 7 ? 4868 : 650, "x") }));
    expect((await p.api(p.host, "POST", "/import", { memories: memories.slice(0, 201), first: true })).body).toEqual({ error: "bad_memories" });
    await p.api(p.host, "POST", "/import", { memories: memories.slice(0, 200), first: true });
    const held = (await p.api(p.host, "POST", "/import", { memories: memories.slice(200) })).body;
    expect(held).toEqual({ tasks: 0, comments: 0, memories: 361, import: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect((await p.api(p.host, "GET", "/import")).body.memories).toEqual(memories);
    expect((await p.api(p.host, "POST", "/import/finish", held)).status).toBe(200);
    const read = async () => (await p.api(vic, "GET", "/memories")).body.memories as Msg[];
    expect((await read()).map(({ key, text }) => ({ key, text }))).toEqual(memories);

    const live = await socket(p.room, vic, 361);
    await live.until((m) => m.type === "live");
    expect((await save(ada, { key: "memory-000", text: "changed" })).body).toEqual({ key: "memory-000", seq: expect.any(Number) });
    expect((await save(ada, { key: "new one", text: "kept" })).status).toBe(200);
    expect((await save(ada, { key: "memory-001", text: null })).status).toBe(200);
    expect(await live.until((m) => m.ref === "memory-001")).toMatchObject({ kind: "memory", by: ada.user, agent: "fern", data: { text: null } });
    const now = await read();
    expect(now).toHaveLength(361);
    expect(now.find((m) => m.key === "memory-000")?.text).toBe("changed");
    expect(now.find((m) => m.key === "new one")?.text).toBe("kept");
    expect(now.some((m) => m.key === "memory-001")).toBe(false);

    expect((await save(vic, { key: "a", text: "x" })).body).toEqual({ error: "viewer" });
    for (const [body, code] of [[{ key: "memory-001", text: null }, "no_memory"], [{ key: "a" }, "bad_text"], [{ text: "x" }, "bad_key"], [{ key: "a", text: " " }, "bad_text"], [{ key: "a".repeat(201), text: "x" }, "bad_key"], [{ key: "a\u0000b", text: "x" }, "bad_key"], [{ key: "line\nbreak", text: "x" }, "bad_key"], [{ key: "a", text: "x", more: 1 }, "bad_field"]] as const) {
      expect((await save(ada, body)).body).toEqual({ error: code });
    }
  });

  it("takes an old comment far longer than a new one may be, pictures and all, up to 1 MiB", async () => {
    const p = await project({ moved: false });
    const task = (length: number) => ({ id: "a", title: "A", comments: [{ author: "moss", text: "x".repeat(length), created_at: "2026-12-01T00:00:00Z" }] });
    expect((await p.api(p.host, "POST", "/import", { tasks: [task(1024 * 1024 + 1)] })).body).toEqual({ error: "bad_text", task: "a" });
    await p.move([task(1024 * 1024)]);
    expect((await p.api(p.host, "GET", "/tasks/a")).body.comments[0].data.text).toHaveLength(1024 * 1024);
    expect((await p.api(p.host, "POST", "/tasks/a/comments", { text: "x".repeat(64 * 1024 + 1) })).body).toEqual({ error: "bad_text" });
  });

  it("reads a big import back in pages", async () => {
    const p = await project({ moved: false });
    const big = (id: string) => ({ id, title: id, notes: "x".repeat(60_000), comments: Array.from({ length: 9 }, () => ({ author: "moss", text: "y".repeat(60_000), created_at: "2026-12-01T00:00:00Z" })) });
    for (const id of ["a", "b", "c"]) expect((await p.api(p.host, "POST", "/import", { tasks: [big(id)] })).status).toBe(200);
    const first = (await p.api(p.host, "GET", "/import")).body;
    expect(first.tasks.map((t: any) => t.id)).toEqual(["a", "b"]);
    const rest = (await p.api(p.host, "GET", `/import?after=${first.next}`)).body;
    expect([rest.tasks.map((t: any) => t.id), rest.next]).toEqual([["c"], null]);
  });

  it("reads memories back in pages of the same size as tasks, after the tasks", async () => {
    const p = await project({ moved: false });
    const task = { id: "a", title: "A", notes: "x".repeat(60_000), comments: [] };
    // 40 memories of 30,000 characters: about 1.2 MB, more than one page holds.
    const memories = Array.from({ length: 40 }, (_, i) => ({ key: `m-${String(i).padStart(2, "0")}`, text: `${i}`.padEnd(30_000, "y") }));
    await p.api(p.host, "POST", "/import", { tasks: [task], memories: memories.slice(0, 20), first: true });
    await p.api(p.host, "POST", "/import", { memories: memories.slice(20) });
    type Page = { tasks: Msg[]; memories?: Msg[]; next: number | null };
    const pages: Page[] = [];
    for (let after = 0; ; ) {
      const page = (await p.api(p.host, "GET", `/import?after=${after}`)).body as unknown as Page;
      pages.push(page);
      if (page.next === null) break;
      expect(page.next).toBeGreaterThan(after);
      after = page.next;
    }
    expect(pages.length).toBeGreaterThan(1);
    const size = (page: Page) => JSON.stringify(page.tasks).length + (page.memories ?? []).reduce((n, m) => n + String(m.key).length + String(m.text).length, 0);
    // A page stops once it holds PAGE_CHARS, so none passes it by more than its last item.
    for (const page of pages) expect(size(page)).toBeLessThan(PAGE_CHARS + 31_000);
    expect(pages.flatMap((page) => page.tasks)).toEqual([task]);
    expect(pages.flatMap((page) => page.memories ?? [])).toEqual(memories);
  });

  it("refuses a memory key with a control character, and takes every other key bd can forget", async () => {
    const p = await project({ moved: false });
    const remember = async (key: string) => (await p.api(p.host, "POST", "/import", { memories: [{ key, text: "x" }] })).body;
    // DEL and a C1 control are \p{Cc} too.
    for (const key of ["a\u007fb", "a\u0085b", "a\nb"]) expect(await remember(key), JSON.stringify(key)).toEqual({ error: "bad_memories" });
    // bd 1.2.2 imports, lists and forgets each of these exactly (checked with bd import, bd memories --json, bd forget --).
    for (const key of ["café-日本", "a\u2028b", "a\u2029b", "a\u200bb", "a\u202eb", "a\ufeffb"]) expect(await remember(key), JSON.stringify(key)).toMatchObject({ memories: expect.any(Number) });
    const kept = (await p.api(p.host, "GET", "/import")).body.memories.map((m: Msg) => m.key);
    expect(kept.sort()).toEqual(["café-日本", "a\u2028b", "a\u2029b", "a\u200bb", "a\u202eb", "a\ufeffb"].sort());
  });

  it("sends a client that is already live the tasks an import brought", async () => {
    const p = await project({ moved: false });
    const c = await socket(p.room, p.host);
    await c.until((m) => m.type === "live");
    await p.move(Array.from({ length: PAGE_EVENTS + 1 }, (_, i) => ({ id: `t${i}`, title: "x" })));
    expect(await c.until((m) => m.type === "more")).toEqual({ type: "more", seq: PAGE_EVENTS });
    c.send({ type: "attach" });
    await c.until((m) => m.type === "live" && m.seq === PAGE_EVENTS + 1);
    expect(c.events().map((e) => e.seq)).toEqual(Array.from({ length: PAGE_EVENTS + 1 }, (_, i) => i + 1));
  });
});

describe("attach since N", () => {
  it("replays exactly what a client missed, then sends each event as it happens", async () => {
    const p = await project();
    const ada = await p.member("ada");
    const first = await socket(p.room, ada);
    expect(await first.until((m) => m.type === "hello")).toEqual({ type: "hello", member: ada.user, host: p.host.user, role: "collaborator", admitted: true });
    expect(await first.until((m) => m.type === "live")).toEqual({ type: "live", seq: 1 });
    await p.api(p.host, "POST", "/tasks", { title: "Seen" });
    await first.until((m) => m.type === "event" && m.seq === 2);
    first.ws.close();
    await first.closed;
    for (const title of ["Missed 1", "Missed 2"]) await p.api(p.host, "POST", "/tasks", { title });
    const back = await socket(p.room, ada, 2);
    expect(await back.until((m) => m.type === "live")).toEqual({ type: "live", seq: 4 });
    expect(back.events().map((e) => e.data.title)).toEqual(["Missed 1", "Missed 2"]);
    await p.api(ada, "POST", "/tasks", { title: "New" });
    await back.until((m) => m.seq === 5 && m.type === "event");
    expect(back.events().map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it("pages a long history, with no gap or repeat for what happens meanwhile", async () => {
    const p = await project({ moved: false });
    await p.move(Array.from({ length: 600 }, (_, i) => ({ id: `t${i}`, title: "x" })));
    const c = await socket(p.room, p.host);
    expect(await c.until((m) => m.type === "more")).toEqual({ type: "more", seq: PAGE_EVENTS });
    await p.api(p.host, "POST", "/tasks", { title: "Meanwhile" });
    c.send({ type: "attach" });
    expect(await c.until((m) => m.type === "live")).toEqual({ type: "live", seq: 601 });
    expect(c.events().map((e) => e.seq)).toEqual(Array.from({ length: 601 }, (_, i) => i + 1));
    const page = (await p.api(p.host, "GET", "/events?since=590")).body;
    expect([page.events.length, page.seq, page.more]).toEqual([11, 601, false]);
    expect((await p.api(p.host, "GET", "/events?since=-1")).body).toEqual({ error: "bad_since" });
  });

  it("keeps the log's clients and the room's apart", async () => {
    const p = await project();
    const log = await socket(p.room, p.host);
    const old = await socket(p.room, p.host, 0, false);
    const ada = await p.member("ada");
    const guest = await socket(p.room, ada, 0, false);
    await Promise.all([log.until((m) => m.type === "live"), old.until((m) => m.type === "hello"), guest.until((m) => m.type === "hello")]);
    guest.send({ type: "send", body: "sealed" });
    await old.until((m) => m.type === "send");
    log.send({ type: "event", body: "not here" });
    await log.until((m) => m.type === "error");
    await p.api(p.host, "POST", "/tasks", { title: "T" });
    await log.until((m) => m.kind === "task");
    expect(log.got.map((m) => m.kind ?? m.type)).toEqual(["hello", "live", "people", "member", "error", "task"]);
    expect(old.got.some((m) => m.kind === "task")).toBe(false);
  });
});

describe("who may read and write", () => {
  it("shuts out anyone not let in, and lets a Viewer only read", async () => {
    const p = await project();
    await p.api(p.host, "POST", "/tasks", { title: "Private" });
    const stranger = await person("eve");
    const waiting = await p.member("wim", "collaborator", false);
    const viewer = await p.member("vic", "viewer");
    const routes = [["GET", "/tasks"], ["GET", "/events"], ["POST", "/tasks"], ["POST", "/import"], ["GET", "/nothing"]] as const;
    for (const [method, path] of routes) {
      const body = method === "POST" ? { title: "x" } : undefined;
      expect((await p.api(null, method, path, body)).status, path).toBe(401);
      for (const who of [stranger, waiting]) expect((await p.api(who, method, path, body)).body, path).toEqual({ error: "not_member" });
    }
    expect((await p.api(viewer, "GET", "/tasks")).body.tasks).toHaveLength(1);
    expect((await p.api(viewer, "POST", "/tasks", { title: "x" })).body).toEqual({ error: "viewer" });
    const eve = await socket(p.room, stranger);
    expect(await eve.closed).toBe(4001);
    expect(eve.got).toEqual([]);
    // Someone waiting is told so and nothing more, until the host lets them in.
    const wim = await socket(p.room, waiting);
    expect(await wim.until((m) => m.type === "hello")).toMatchObject({ admitted: false });
    wim.send({ type: "attach" });
    await wim.until((m) => m.error === "not_admitted");
    await p.api(p.host, "POST", "/tasks", { title: "Second" });
    expect(wim.events()).toEqual([]);
    await p.rooms("POST", `/members/${waiting.user}/admit`);
    await wim.until((m) => m.type === "live");
    expect(wim.events()).toHaveLength(2);
  });

  it("cuts off someone removed: their socket, their reads, and a write already under way", async () => {
    const p = await project();
    const ada = await p.member("ada");
    const c = await socket(p.room, ada);
    await c.until((m) => m.type === "live");
    // Their write waits on Clerk while the host removes them.
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
    let open!: () => void;
    clerk.gate = new Promise((r) => (open = r));
    const asked = clerk.asked;
    const write = p.api(ada, "POST", "/tasks", { title: "Too late" });
    await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
    expect((await p.rooms("DELETE", `/members/${ada.user}`)).status).toBe(204);
    open();
    expect((await write).body).toEqual({ error: "not_member" });
    expect(await c.closed).toBe(4003);
    await p.api(p.host, "POST", "/tasks", { title: "After" });
    expect(c.events()).toEqual([]);
    expect((await p.api(ada, "GET", "/events")).status).toBe(403);
  });

  it("stops a live client raised to a role the host hasn't confirmed, then catches it up", async () => {
    const p = await project();
    const vic = await p.member("vic", "viewer");
    const c = await socket(p.room, vic);
    await c.until((m) => m.type === "live");
    await p.api(p.host, "POST", "/tasks", { title: "One" });
    await c.until((m) => m.data?.title === "One");
    await p.join(vic, "collaborator", false);
    await p.api(p.host, "POST", "/tasks", { title: "Two" });
    expect((await p.api(vic, "GET", "/tasks")).status).toBe(403);
    expect(c.events().map((e) => e.data.title)).toEqual(["One"]);
    await p.rooms("POST", `/members/${vic.user}/admit`);
    await c.until((m) => m.data?.title === "Two");
    expect(c.events().map((e) => e.data.title)).toEqual(["One", "Two"]);
  });

  it("refuses someone Clerk no longer knows", async () => {
    const p = await project();
    const ada = await p.member("ada");
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0"));
    gone.add(ada.user);
    expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
  });

  it("has no log for a phone's control room, or a project that is gone", async () => {
    const host = await person("host");
    joinTeam("org_t", host);
    const { status, body: { room } } = await call(host, "POST", "/api/rooms", { org: "org_t", kind: "control" });
    expect(status).toBe(201);
    expect((await call(host, "GET", `/api/projects/${room}/tasks`)).status).toBe(404);
    const p = await project();
    await p.api(p.host, "POST", "/tasks", { title: "T" });
    expect((await p.rooms("DELETE", "?erase=project")).status).toBe(204);
    expect((await p.api(p.host, "GET", "/tasks")).body).toEqual({ error: "no_room" });
    expect(await (await socket(p.room, p.host)).closed).toBe(4005);
  });

  it("lets only someone on the team make a room in it", async () => {
    const eve = await person("eve");
    const make = () => call(eve, "POST", "/api/rooms", { org: "org_t", guest_scope: "project" });
    expect(await make()).toMatchObject({ status: 403, body: { error: "not_member" } });
    joinTeam("org_t", eve);
    expect((await make()).status).toBe(201);
  });
});

it("remembers ids for PROJECT_ID_DAYS, 14 unless set", async () => {
  expect(days(undefined, 14)).toBe(14 * 86_400_000);
  expect(days("0.5", 14)).toBe(43_200_000);
  for (const bad of ["", "0", "-1", "soon"]) expect(days(bad, 14)).toBe(14 * 86_400_000);
  const p = await project();
  const id = requestId();
  await p.api(p.host, "POST", "/tasks", { id, title: "T" });
  const age = (d: number) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE request_ids SET at = ?", Date.now() - d * 86_400_000));
  await age(13.9);
  await p.api(p.host, "POST", "/tasks", { id, title: "T" });
  expect((await p.api(p.host, "GET", "/tasks")).body.tasks).toHaveLength(1);
  await age(14.1);
  await p.api(p.host, "POST", "/tasks", { id, title: "T" });
  expect((await p.api(p.host, "GET", "/tasks")).body.tasks).toHaveLength(2);
});

it("lets only Yoke's web app call the project API from a browser", async () => {
  const path = `${BASE}/api/projects/${"0".repeat(32)}/tasks/a`;
  const ask = (origin: string, method = "OPTIONS") => SELF.fetch(path, { method, headers: { origin } });
  expect((await ask("https://app.yoke.is")).headers.get("access-control-allow-methods")).toBe("GET, POST, PATCH, DELETE");
  expect((await ask("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  expect((await SELF.fetch(`${BASE}/api/projects/${"0".repeat(32)}/ws`, { headers: { upgrade: "websocket", origin: "https://evil.example" } })).status).toBe(403);
});
