// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";
import { encodeReply, decodeReply } from "../replyLogic";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
let next = 0;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
  cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null);
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(), selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const png = "data:image/png;base64,iVBORw0KGgo=";
const sent = (id: string, at: number, text: string, over: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
const events = [
  sent("a", 1, "Which logo?"), answer("a", 2, `This one.\n\n![Logo](${png})`),
  sent("b", 3, "Nice", { context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." }) }), answer("b", 4, "Thanks."),
  sent("z", 5, "Something else"),
];

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
const box = () => document.querySelector<TextBox>(".vc-text")!;
const write = (words: string) => {
  box().value = words;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const sends = () => call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => a as { text: string; context?: string });

async function start() {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { threadPanel } = await import("./threadPanel");
  const { setThread, dropThread, openThread } = await import("../threadOpen");
  chat.threads.set("p", events as never);
  let beside = "";
  const draw = () => {
    const main = chatView(p as never);
    const panel = threadPanel(p as never, beside);
    document.body.replaceChildren(...[main, panel].filter((x) => x !== null));
  };
  app.render.mockImplementation(draw);
  draw();
  const to = async (root: string | null) => {
    if (root) setThread("p", root);
    else dropThread();
    draw();
    await flush();
  };
  return { chat, draw, to, openThread, setBeside: (name: string) => { beside = name; } };
}
const inPanel = () => [...document.querySelectorAll<HTMLElement>(".thread-panel [data-msg]")].map((m) => m.dataset.msg);

describe("the thread panel", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    document.body.replaceChildren();
  });

  it("opens from the line under a message, with the whole thread in it and none of it in the channel", async () => {
    await start();
    const line = document.querySelector<HTMLButtonElement>(".thread .thread-bar")!;
    expect(line.textContent).toContain("3 replies");
    line.click();
    await flush();
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0"]);
    expect(document.querySelector(".thread-panel .thread-count")!.textContent).toBe("3 replies");
    expect([...document.querySelectorAll<HTMLElement>(".thread [data-msg]")].map((m) => m.dataset.msg)).toEqual(["a", "z"]);
  });

  it("keeps the messages it shows when a new one comes, so a picture isn't loaded again", async () => {
    const { chat, draw, to } = await start();
    await to("a");
    const picture = document.querySelector(".thread-panel [data-msg='a#0']");
    chat.threads.set("p", [...events, { ...answer("b", 6, "One more thing."), file: "b2.md" }] as never);
    draw();
    expect(inPanel()).toHaveLength(5);
    expect(document.querySelector(".thread-panel [data-msg='a#0']")).toBe(picture);
  });

  it("holds its own words, apart from the channel's and another thread's", async () => {
    const { to } = await start();
    write("for the channel");
    await to("a");
    expect(document.querySelectorAll(".vc-text")).toHaveLength(1);
    expect(box().closest(".thread-panel")).not.toBeNull();
    expect(box().value).toBe("");
    write("for the logo");
    await to("z");
    expect(box().value).toBe("");
    await to(null);
    expect(box().value).toBe("for the channel");
    expect(box().closest(".thread-panel")).toBeNull();
    await to("a");
    expect(box().value).toBe("for the logo");
  });

  it("sends to whoever answered last, and leaves the channel's words alone", async () => {
    const { to } = await start();
    write("for the channel");
    await to("a");
    write("Make it blue");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends().map((s) => s.text)).toEqual(["Make it blue"]);
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "b", source: "reply|b|b.md" });
    expect(box().value).toBe("");
    await to(null);
    expect(box().value).toBe("for the channel");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends()[1].text).toBe("for the channel");
    expect(sends()[1].context ?? null).toBeNull();
  });

  it("takes words quoted from a message into its thread, after what was drafted there", async () => {
    const { to } = await start();
    const { replyQuoting } = await import("./composer");
    write("for the channel");
    await to("a");
    write("Before");
    await to(null);
    replyQuoting(p as never, "This one.", "b");
    app.render();
    await flush();
    expect(box().closest(".thread-panel")).not.toBeNull();
    expect(box().value).toBe("Before\n\n> This one.\n\n");
    replyQuoting(p as never, "Nice", "a");
    expect(box().value).toBe("Before\n\n> This one.\n\n> Nice\n\n");
    await to(null);
    expect(box().value).toBe("for the channel");
  });

  it("answers the first message where nothing has answered it", async () => {
    const { to } = await start();
    await to("z");
    write("Never mind");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "z", source: "message|z" });
  });

  it("gives its place to a side panel opened after it, and closes when its message goes", async () => {
    const { chat, draw, to, openThread, setBeside } = await start();
    await to("a");
    setBeside("memory|Memory");
    draw();
    expect(document.querySelector(".thread-panel")).toBeNull();
    expect(openThread("p")).toBeNull();
    await to("a");
    expect(document.querySelector(".thread-panel")).not.toBeNull();
    chat.threads.set("p", [events[4]] as never);
    draw();
    expect(document.querySelector(".thread-panel")).toBeNull();
    expect(openThread("p")).toBeNull();
  });
});
