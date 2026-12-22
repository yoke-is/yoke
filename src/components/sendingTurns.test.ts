// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { chat } from "../chat";
import { sendingTurns } from "./sendingTurns";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
vi.mock("../app", () => ({ call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), state: { role: "host", projects: [], status: new Map(), beads: new Map(), mode: { kind: "view" }, view: "chat" } }));
const at = vi.hoisted(() => ({ channel: "general" }));
vi.mock("./channelsPanel", async (original) => ({ ...(await original<object>()), currentChannel: () => at.channel }));

beforeEach(() => {
  at.channel = "general";
});

it("shows a message on its way in the channel it was said in, and in no other", () => {
  chat.sending.set("p", [
    { id: "01A", at: 1, text: "Water the garden", channel: "general" },
    { id: "01B", at: 2, text: "Try the blue one", channel: "01DESIGN" },
  ]);
  const bubbles = () => sendingTurns(p as never).flatMap((el) => [...el.querySelectorAll(".bubble")].map((b) => b.textContent));
  expect(bubbles()).toEqual(["Water the garden"]);
  expect(sendingTurns(p as never).at(-1)?.textContent).toBe("Sending…");
  at.channel = "01DESIGN";
  expect(bubbles()).toEqual(["Try the blue one"]);
});
