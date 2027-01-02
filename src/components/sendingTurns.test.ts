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

it("marks one on its way that names a line only the host sees", () => {
  const sent = (id: string, text: string) => ({ type: "sent", id, at: 1, text, to: "p", label: "AD" });
  chat.threads.set("p", [sent("01PRIVATE", "<!-- yoke:imessage {} -->\nCall mum"), sent("01OPEN", "Hello")] as never);
  const marked = (text: string, context?: string) => {
    chat.sending.set("p", [{ id: "01E", at: 2, text, context, channel: "general" }]);
    return sendingTurns(p as never)[0].hasAttribute("data-host-only");
  };
  expect(marked("Done", '{"id":"01PRIVATE"}')).toBe(true);
  expect(marked("Change msg-01PRIVATE")).toBe(true);
  expect(marked("Done", '{"id":"01OPEN"}')).toBe(false);
  chat.threads.delete("p");
});

it("draws what is attached as the thread does, never as raw paths or picture data", () => {
  const picture = "![shot.png](data:image/png;base64,iVBORw0KGgo=)";
  chat.sending.set("p", [{ id: "01C", at: 1, text: `Look at **this**\n\nAttached:\n- /tmp/yoke/shot.png\n\n${picture}`, channel: "general" }]);
  const [message] = sendingTurns(p as never);
  expect(message.querySelector("strong")?.textContent).toBe("this");
  expect(message.textContent).not.toContain("base64");
  expect(message.textContent).not.toContain("**");
  expect(message.textContent).not.toContain("Attached:");
  const drawn = (el: HTMLElement) => el.querySelector<HTMLImageElement>(".attach-strip.sent img")?.getAttribute("src");
  expect(drawn(message)).toBe("data:image/png;base64,iVBORw0KGgo=");
  // With no words typed, the picture is the whole message.
  chat.sending.set("p", [{ id: "01D", at: 1, text: `Attached:\n- /tmp/yoke/shot.png\n\n${picture}`, channel: "general" }]);
  const [alone] = sendingTurns(p as never);
  expect(drawn(alone)).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(alone.querySelector(".bubble")?.textContent).not.toMatch(/base64|Attached:/);
});

it("offers Copy and Download on a picture on its way, and only Copy on an attached file, whose original waits for the thread's copy", () => {
  const picture = (name: string) => `![${name}](data:image/png;base64,iVBORw0KGgo=)`;
  chat.sending.set("p", [{ id: "01F", at: 1, text: `Look\n\n${picture("Pasted")}\n\nAttached:\n- /tmp/yoke/shot.png\n\n${picture("shot.png")}`, channel: "general" }]);
  const [message] = sendingTurns(p as never);
  const labels = (sel: string) => [...message.querySelectorAll(`${sel} button`)].map((b) => b.getAttribute("aria-label")).filter((l) => /picture/.test(l ?? ""));
  expect([labels(".message-media"), labels(".attach-sent")]).toEqual([["Copy picture", "Download picture"], ["Copy picture"]]);
});

it("gives a message on its way from the open thread that thread's own page card", () => {
  const card = "```preview\n" + JSON.stringify({ id: "landing", url: "https://example.test/work", title: "Landing page" }) + "\n```";
  chat.sending.set("p", [{ id: "01E", at: 1, text: card, channel: "general" }]);
  const scope = (place?: string) => JSON.parse(sendingTurns(p as never, undefined, place)[0].querySelector<HTMLElement>(".page-surface")!.dataset.pageKey!)[0];
  expect([scope(), scope("thread:")]).toEqual(["p:01E:0", "p:thread:01E:0"]);
});
