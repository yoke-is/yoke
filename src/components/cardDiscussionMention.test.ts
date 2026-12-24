// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const roster = { agents: [{ name: "sous", role: "sous", state: "idle" }, { name: "Dragon", role: "eng", state: "idle", backend: "claude" }, { name: "otter", role: "eng", state: "idle", backend: "codex" }] };
const app = { call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "board", projects: [p], selected: "p", status: new Map<string, unknown>([["p", roster]]), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
beforeAll(async () => {
  await import("./boardView");
}, 30_000);

it("offers @Dragon in a card, keeps the pill once sent, asks Dragon alone, and shows who has it and the answer", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { chat } = await import("../chat");
  const { beads, cardBox } = await import("../boardTestFixtures");
  const held = { ...beads[0], assignee: "otter" };
  const sends: Record<string, unknown>[] = [];
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "beads_list") return [held];
    if (cmd === "bead_show") return { bead: held, comments: [] };
    if (cmd !== "chat_send") return null;
    sends.push(args);
    return { type: "sent", id: args.message, at: Date.now(), text: args.text, to: "p", label: "Dragon", cook: args.cook, group_id: args.groupId };
  });
  const el = document.createElement("div");
  document.body.append(el);
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  const line = () => el.querySelector(".drawer .discussion-line.mine");
  const status = () => line()?.querySelector(".discussion-status")?.textContent;
  const hears = (extra: object) => {
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "reply", id: sends[0].message, at: Date.now(), seq: null, ...extra } as never]);
    app.render();
  };
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
    const box = cardBox(el)!;
    const press = (key: string) => box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const type = (words: string) => {
      box.value = words;
      box.selectionStart = box.selectionEnd = words.length;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("Could @dra");
    expect([...el.querySelectorAll(".drawer .mentions li b")].map((b) => b.textContent)).toEqual(["@Dragon"]);
    press("Enter");
    expect(box.value).toBe("Could @Dragon ");
    expect(sends).toEqual([]);
    type("Could @Dragon look?");
    expect(el.querySelector(".drawer .vc-ghost-draft .agent-mention")?.textContent).toBe("@Dragon");

    press("Enter");
    await vi.waitFor(() => expect(status()).toBe("Sent to Dragon"));
    expect(sends.map((s) => [s.cook, s.text])).toEqual([["Dragon", "re: task-1 Could @Dragon look?"]]);
    expect(line()!.querySelector(".text .agent-pill")?.textContent).toBe("@Dragon");
    expect(line()!.querySelector(".working")?.textContent).toContain("Waiting for Dragon to pick it up");

    hears({ file: "a.1.md", is_final: false, text: "Looking." });
    expect(status()).toBe("Picked up by Dragon");
    hears({ file: "a.md", is_final: true, text: "Looks right." });
    expect(status()).toBe("Answered by Dragon");
    expect(line()!.querySelector(".working")).toBeNull();
    expect(line()!.querySelector(".text .agent-pill")).not.toBeNull();
    const answer = line()!.nextElementSibling!;
    expect([answer.querySelector(".who b")?.textContent, answer.querySelector(".text")?.textContent]).toEqual(["Dragon", "Looks right."]);
  } finally {
    stopBoard();
    chat.threads.delete("p");
    el.remove();
  }
});
