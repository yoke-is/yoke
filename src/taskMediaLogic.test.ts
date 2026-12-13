import { describe, expect, it } from "vitest";
import { taskMedia } from "./taskMediaLogic";
import type { Turn } from "./thread";

const picture = (label: string, data: string) => `![${label}](data:image/png;base64,${data})`;
const turn = (id: string, text: string, reply: string): Turn => ({ id, at: 1, text, label: "AD", to: "p", answered: true, author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [{ at: 2, text: reply, is_final: true }] } as Turn);

describe("task media", () => {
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
});
