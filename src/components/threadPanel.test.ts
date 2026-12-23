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
    const on = app.state.projects.find((x) => x.id === app.state.selected)! as never;
    const main = chatView(on);
    const panel = threadPanel(on, beside);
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

  it("answers one message picked in the open thread, and says to whom", async () => {
    const { chat, draw, to } = await start();
    const context = encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." });
    chat.threads.set("p", [...events, sent("c", 6, "And you?", { cook: "vale", label: "vale", context }), answer("c", 7, "From another agent.")] as never);
    await to("a");
    expect(box().placeholder).toContain("Reply to vale…");
    document.querySelector<HTMLButtonElement>(".thread-panel [data-msg='a#0'] .message-reply")!.click();
    draw();
    await flush();
    expect(box().placeholder).toContain("Reply to AD…");
    write("Bigger");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "a", source: "reply|a|a.md" });
  });

  it("answers whichever message was picked last, and the newest again once that is taken back", async () => {
    const { draw, to } = await start();
    const pick = async (key: string) => {
      document.querySelector<HTMLButtonElement>(`.thread-panel [data-msg='${key}'] .message-reply`)!.click();
      draw();
      await flush();
    };
    await to("a");
    await pick("a#0");
    await pick("b");
    expect(document.querySelector(".thread-panel .composer-wrap")!.textContent).toContain("Nice");
    expect(box().placeholder).toMatch(/^Reply…/);
    document.querySelector<HTMLButtonElement>(".composer-wrap [aria-label='Cancel reply']")!.click();
    expect(box().placeholder).toMatch(/^Reply to AD…/);
  });

  it.each([[true, true], [false, true], [true, false], [false, false]])("finishes a thread's message where it was written, after another project was open (sent: %s, its box had settled: %s)", async (ok, settle) => {
    const { draw, to } = await start();
    const q = { ...p, id: "q", name: "Other" };
    app.state.projects.push(q);
    let done!: () => void;
    call.mockImplementation((cmd, a) => cmd !== "chat_send" ? Promise.resolve(null) : new Promise((resolve, reject) => {
      done = () => (ok ? resolve({ type: "sent", id: "n", at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" }) : reject(new Error("offline")));
    }));
    try {
      write("for the channel");
      await to("a");
      write("in the thread");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      const { dropThread } = await import("../threadOpen");
      dropThread();
      app.state.selected = "q";
      draw();
      if (settle) {
        await vi.waitFor(() => expect(box().placeholder).toContain("Message"));
        write("for the other project");
      }
      app.state.selected = "p";
      await to(null);
      // Long enough for the box to have moved, had it not waited.
      await new Promise((r) => setTimeout(r, 300));
      expect(box().value).not.toContain("other project");
      expect(document.querySelector(".composer-wrap")!.textContent).toContain("Sending your last message…");
      done();
      await flush();
      await vi.waitFor(() => expect(box().value).toBe("for the channel"));
      await to("a");
      expect(box().value).toBe(ok ? "" : "in the thread");
    } finally {
      app.state.selected = "p";
      app.state.projects.pop();
    }
  });

  it("gives a project opened, or the thread reopened, during that wait its box at once", async () => {
    const { draw, to } = await start();
    app.state.projects.push({ ...p, id: "q", name: "Other" });
    call.mockImplementation((cmd) => (cmd === "chat_send" ? new Promise(() => {}) : Promise.resolve(null)));
    const waits = () => vi.waitFor(() => expect(document.querySelector(".composer-wrap")!.textContent).toContain("Sending your last message…"));
    const free = () => vi.waitFor(() => expect(box().getAttribute("contenteditable")).not.toBe("false"));
    try {
      await to("a");
      write("in the thread");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      write("next reply");
      await to(null);
      await waits();
      await to("a");
      await free();
      expect(box().value).toBe("next reply");
      await to(null);
      await waits();
      app.state.selected = "q";
      draw();
      await free();
      expect(box().value).toBe("");
      expect(box().placeholder).toMatch(/^Message/);
    } finally {
      app.state.selected = "p";
      app.state.projects.pop();
    }
  });

  it("comes back from being lent out to the thread a message is still being sent from", async () => {
    const { draw, to } = await start();
    const { parkComposer, unparkComposer } = await import("./composer");
    let fail!: () => void;
    call.mockImplementation((cmd) => (cmd === "chat_send" ? new Promise((_, reject) => { fail = () => reject(new Error("offline")); }) : Promise.resolve(null)));
    write("for the channel");
    await to("a");
    write("in the thread");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const by = {};
    await parkComposer(by);
    await to(null);
    await unparkComposer(by, async () => {});
    draw();
    await flush();
    fail();
    await vi.waitFor(() => expect(box().value).toBe("for the channel"));
    await to("a");
    expect(box().value).toBe("in the thread");
  });

  it("writes a changed decision in the thread of the message it is about", async () => {
    const { to } = await start();
    const { writeDecisionChange } = await import("./composer");
    await to("a");
    write("for the logo");
    writeDecisionChange(p as never, "z#0", "Ship it");
    app.render();
    await flush();
    expect(box().value).toBe("Change the decision in msg-z#0: Ship it\nMy choice: ");
    await to("a");
    expect(box().value).toBe("for the logo");
  });

  it("attaches to the message box a file was asked for in, wherever the person is by then", async () => {
    const { to } = await start();
    const { attachPngFiles } = await import("./attachments");
    const chips = () => [...document.querySelectorAll(".attach-name")].map((c) => c.textContent);
    call.mockImplementation(async (cmd) => (cmd === "drawing_save" ? "/tmp/a.png" : cmd === "chat_attach" ? { path: "/tmp/a.png", name: "a.png" } : null));
    await to("a");
    const png = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "logo.png");
    const attaching = attachPngFiles(p as never, [png]);
    await to(null);
    await attaching;
    await flush();
    expect(chips()).toEqual([]);
    // Kept with the channel it was asked for in, for when the box is back there.
    const { channelsWritten } = await import("./channelsPanel");
    expect(channelsWritten("p\0a")).toEqual(["general"]);
    await to("a");
    expect(chips()).toEqual(["logo.png"]);
  });

  it("opens an attached sketch again in the message box it was in, wherever the person is by then", async () => {
    const { to } = await start();
    const { attachPngFiles, editSketch, messageFor, useCanvasAdapter } = await import("./attachments");
    (await import("../stopSignal")).observeStop(false);
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    useCanvasAdapter(async () => ({ mount: () => ({ destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    const [first, second] = ["01JF0000000000000000000001", "01JF0000000000000000000002"];
    const saves = [first, second];
    let opened: (scene: string) => void = () => {};
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "drawing_save") return `/store/sketches/Sketch-${saves.shift()}.png`;
      if (cmd === "sketch_scene") return new Promise((done) => (opened = done));
      if (cmd === "chat_attach") return { path: a!.path, name: String(a!.path).split("/").pop() };
      return null;
    });
    await to("a");
    await attachPngFiles(p as never, [new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "logo.png")]);
    const editing = editSketch(p as never, first, "Sketch feedback");
    await to(null);
    opened(scene);
    await editing;
    await flush();
    expect(document.querySelector(".inline-sketch")).toBeNull();
    await to("a");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await flush();
    expect(messageFor("p", "").sent.map((f) => f.path)).toEqual([`/store/sketches/Sketch-${second}.png`, `/store/sketches/Sketch-${second}.excalidraw`]);
  });

  it("brings the sketch under way to the message box it is asked for in", async () => {
    const { to } = await start();
    const { draw, useCanvasAdapter } = await import("./attachments");
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({ mount: (_h: unknown, _s: unknown, on: typeof change) => ((change = on), { destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    await draw(p as never);
    await flush();
    change({ text: scene, empty: false });
    await to("a");
    expect(document.querySelector(".inline-sketch")).toBeNull();
    await draw(p as never);
    app.render();
    await flush();
    expect(document.querySelector(".inline-sketch")).not.toBeNull();
    await to(null);
    expect(document.querySelector(".inline-sketch")).toBeNull();
  });

  it("leaves a sketch started elsewhere while an attached one was opening where it is", async () => {
    const { to } = await start();
    const { draw, editSketch, useCanvasAdapter } = await import("./attachments");
    const scene = (id: string) => JSON.stringify({ type: "excalidraw", elements: [{ id }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({ mount: (_h: unknown, _s: unknown, on: typeof change) => ((change = on), { destroy: vi.fn(), toScene: () => scene("new"), toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    let opened: (scene: string) => void = () => {};
    call.mockImplementation(async (cmd) => (cmd === "sketch_scene" ? new Promise((done) => (opened = done)) : null));
    await to("a");
    const editing = editSketch(p as never, "01JF0000000000000000000001", "Sketch feedback");
    await to(null);
    await draw(p as never);
    await flush();
    change({ text: scene("new"), empty: false });
    opened(scene("old"));
    await editing;
    app.render();
    await flush();
    expect(document.querySelector(".inline-sketch")).not.toBeNull();
    expect(document.querySelector(".attach-note")).toBeNull();
    await to("a");
    expect(document.querySelector(".inline-sketch")).toBeNull();
    expect(document.querySelector(".attach-note")!.textContent).toBe("Attach the sketch you started first, or clear it and its note, then edit this one.");
  });

  it("keeps in its thread why an attached sketch can't be opened", async () => {
    const { to } = await start();
    const { editSketch } = await import("./attachments");
    let fail: (why: unknown) => void = () => {};
    call.mockImplementation(async (cmd) => (cmd === "sketch_scene" ? new Promise((_, no) => (fail = no)) : null));
    await to("a");
    const editing = editSketch(p as never, "01JF0000000000000000000001", "Sketch feedback");
    await to(null);
    fail({ kind: "invalid", message: "its drawing isn't on this Mac." });
    await editing;
    await flush();
    expect(document.querySelector(".attach-note")).toBeNull();
    await to("a");
    expect(document.querySelector(".attach-note")!.textContent).toContain("Couldn't open that sketch: its drawing isn't on this Mac.");
  });

  it("keeps an attachment's error in its thread while the channel is drawn", async () => {
    const { draw, to } = await start();
    const { attachPngFiles } = await import("./attachments");
    const { dropComposers } = await import("./composer");
    await to("a");
    await attachPngFiles(p as never, [new File(["words"], "a.png")]);
    await to(null);
    expect(document.querySelector(".attach-note")).toBeNull();
    dropComposers(new Set(["p"]));
    draw();
    await to("a");
    expect(document.querySelector(".attach-note")!.textContent).toContain("isn't a readable PNG");
  });

  it("says on the closed thread's line that a reply is going, or got no answer", async () => {
    const { chat, to } = await start();
    const bar = () => document.querySelector<HTMLElement>(".thread .thread-bar[data-thread='a']")!.textContent;
    expect(bar()).not.toContain("No answer");
    const context = encodeReply({ id: "a", source: "message|a", from: "You", text: "Which logo?" });
    chat.sending.set("p", [{ id: "s", at: 9, text: "Hello?", context, channel: "general" }] as never);
    await to(null);
    await vi.waitFor(() => expect(bar()).toContain("Sending…"));
    chat.sending.clear();
    chat.threads.set("p", [...events, sent("c", 7, "Hello?", { context })] as never);
    await to(null);
    await vi.waitFor(() => expect(bar()).toContain("No answer yet"));
  });

  it("shows a joined person that their first reply in a thread didn't go", async () => {
    const context = encodeReply({ id: "z", source: "message|z", from: "Owner", text: "Something else" });
    Object.assign(app.state, { role: "guest", joined: { room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0,
      outbox: [{ id: "o", at: 9, text: "Hi", context, ack: { status: "refused", message: "No" } }] } });
    try {
      await start();
      const bar = document.querySelector<HTMLElement>(".thread .thread-bar[data-thread='z']")!;
      expect(bar.textContent).toContain("Not sent");
      expect(document.querySelector(".thread .msg.pending")).toBeNull();
      bar.click();
      await flush();
      expect(document.querySelector(".thread-panel .msg.pending")!.textContent).toContain("Hi");
    } finally {
      Object.assign(app.state, { role: "host", joined: undefined });
    }
  });
});
