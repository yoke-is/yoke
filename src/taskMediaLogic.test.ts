import { describe, expect, it } from "vitest";
import { taskMedia } from "./taskMediaLogic";
import type { Turn } from "./thread";

const picture = (label: string, data: string) => `![${label}](data:image/png;base64,${data})`;
const turn = (id: string, text: string, reply: string): Turn => ({ id, at: 1, text, label: "AD", to: "p", answered: true, author: { id: "h", name: "Sam", role: "host" }, replies: [{ key: `reply|${id}|r.md`, at: 2, text: reply, isFinal: true }] });

describe("task media", () => {
  it("retains the actual conversation source of a page rather than trusting a claimed author", () => {
    const page = "```preview\n" + JSON.stringify({id:"landing",url:"https://example.test/work",author:"Forged"}) + "\n```";
    const found = taskMedia([turn("m1","Review demo-1",page)],"demo-1",[page]);
    expect(found).toHaveLength(1);
    expect(found[0].source).toEqual({task:"demo-1",message:"m1#0",author:"AD"});
  });

  it("collects every reply in related chats plus comment and evidence images, deduplicated", () => {
    const a = picture("A", "YQ=="), b = picture("B", "Yg=="), c = picture("C", "Yw==");
    const chats = [turn("m1", "Choose for demo-1", a), turn("m2", "Unrelated", b)];
    expect(taskMedia(chats, "demo-1", [b, `${a}\n\n${c}`]).map((x) => x.alt)).toEqual(["B", "A", "C"]);
  });
  it("includes cited chats even when their words never name the task, excluding unrelated chats", () => {
    const id = "01M9MAJBPEPKKS6V7RJBGMYF46";
    const chats = [turn(id, "A, B or C?", picture("A", "YQ==")), turn("other", "unrelated", picture("B", "Yg=="))];
    expect(taskMedia(chats, "demo-1", [`Evidence: Yoke msg ${id}`]).map((x) => x.alt)).toEqual(["A"]);
  });
  it.each(["s-01M9MAJBPEPKKS6V7RJBGMYF46", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"])("includes a cited chat read from the project's server, %s", (id) => {
    const chats = [turn(id, "A, B or C?", picture("A", "YQ=="))];
    expect(taskMedia(chats, "demo-1", [`From Andi, msg-${id}.`]).map((x) => x.alt)).toEqual(["A"]);
  });
});
