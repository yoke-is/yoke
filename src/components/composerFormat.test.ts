// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

Object.defineProperty(navigator, "userAgent", { value: "Macintosh; Intel Mac OS X", configurable: true });
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
  cmd === "chat_send" ? { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" } : null);
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const box = () => document.querySelector<TextBox>(".vc-text")!;
const button = (name: string) => document.querySelector<HTMLButtonElement>(`.vc-format [aria-label="${name}"]`)!;
const write = (words: string, start = words.length, end = start) => {
  box().focus();
  box().value = words;
  box().dispatchEvent(new Event("input"));
  box().setSelectionRange(start, end);
};
const key = (init: KeyboardEventInit) => {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  box().dispatchEvent(e);
  return e.defaultPrevented;
};
/** Select words with the event that says so still to come, as when a key follows at once. */
const selectUnheard = (start: number, end: number) => {
  const hold = (e: Event) => e.stopPropagation();
  window.addEventListener("selectionchange", hold, true);
  box().setSelectionRange(start, end);
  window.removeEventListener("selectionchange", hold, true);
};
/** The words drawn in `look`, in the box. */
const drawn = (look: string) => [...box().querySelectorAll(`.vc-is-${look}`)].map((e) => e.textContent);

beforeEach(async () => {
  vi.resetModules();
  call.mockClear();
  document.body.replaceChildren();
  const { composer } = await import("./composer");
  (await import("../stopSignal")).observeStop(false);
  const draw = () => document.body.replaceChildren(composer(p as never));
  app.render.mockImplementation(draw);
  draw();
});

it("draws the draft's formats over its own words, markers apart, and sends it as written", async () => {
  const words = "## Plan\n- **Owner:** *Sam* ~~Lee~~ `npm **x**`";
  write(words);
  expect(box().value).toBe(words);
  expect(drawn("heading").join("")).toBe("## Plan");
  expect(drawn("bullet")).toEqual(["-"]);
  expect(drawn("strong")).toEqual(["**", "Owner:", "**"]);
  expect(drawn("em")).toEqual(["*", "Sam", "*"]);
  expect(drawn("del")).toEqual(["~~", "Lee", "~~"]);
  expect(drawn("mark")).toEqual(["## ", "**", "**", "*", "*", "~~", "~~"]);
  document.querySelector<HTMLButtonElement>(".vc-send")!.click();
  await flush();
  expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: words }));
});

it("keeps an agent's name a whole pill inside bold words", () => {
  write("**ask @AD now**");
  expect([...box().querySelectorAll(".vc-mark")].map((e) => e.textContent)).toEqual(["@AD"]);
  expect(drawn("strong")).toEqual(["**", "ask ", " now", "**"]);
});

it("sends on Return after formatting words picked from inside a name, rather than picking another name", async () => {
  write("@AD ship it", 1, 11);
  button("Bold").click();
  expect(box().value).toBe("@AD **ship it**");
  expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
  key({ key: "Enter" });
  await flush();
  expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "@AD **ship it**" }));
});

it("sends on Return when words are selected while names are offered", async () => {
  write("hi @a");
  box().dispatchEvent(new Event("input"));
  expect(document.querySelectorAll(".mentions [role=option]").length).toBeGreaterThan(0);
  selectUnheard(4, 5);
  key({ key: "Enter" });
  await flush();
  expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "hi @a" }));
});

it("closes the list of names once words are selected, and Escape before then closes only the list", () => {
  const list = () => document.querySelector<HTMLElement>(".mentions")!;
  const outer = vi.fn();
  document.body.addEventListener("keydown", outer);
  write("hi @a");
  box().dispatchEvent(new Event("input"));
  selectUnheard(4, 5);
  expect(list().hidden).toBe(false);
  expect(key({ key: "Escape" })).toBe(true);
  expect(outer).not.toHaveBeenCalled();
  expect(list().hidden).toBe(true);
  box().setSelectionRange(5, 5);
  box().dispatchEvent(new Event("input"));
  expect(list().hidden).toBe(false);
  box().setSelectionRange(4, 5);
  document.dispatchEvent(new Event("selectionchange"));
  expect(list().hidden).toBe(true);
  document.body.removeEventListener("keydown", outer);
});

it("never cuts a pill where a format starts or ends inside its name", async () => {
  const { formatted } = await import("./composer");
  const runs = formatted([{ text: "hi " }, { text: "@Al _Bo_", mark: "pill" }], [{ kind: "em", start: 7, end: 11, open: 1, close: 1 }]);
  expect(runs).toEqual([{ text: "hi " }, { text: "@Al _Bo_", mark: "pill" }]);
});

it("formats the selection from a button, says it is on, and takes it off again", () => {
  write("say hello now", 4, 9);
  button("Bold").click();
  expect(box().value).toBe("say **hello** now");
  expect([box().selectionStart, box().selectionEnd]).toEqual([6, 11]);
  expect(button("Bold").getAttribute("aria-pressed")).toBe("true");
  expect(button("Italic").getAttribute("aria-pressed")).toBe("false");
  button("Bold").click();
  expect(box().value).toBe("say hello now");
  expect(button("Bold").getAttribute("aria-pressed")).toBe("false");
});

it.each([
  ["Bold", { code: "KeyB", key: "b" }, "**hello**"],
  ["Italic", { code: "KeyI", key: "i" }, "*hello*"],
  ["Strikethrough", { code: "KeyX", key: "x", shiftKey: true }, "~~hello~~"],
  ["Numbered list", { code: "Digit7", key: "7", shiftKey: true }, "1. hello"],
  ["Bulleted list", { code: "Digit8", key: "8", shiftKey: true }, "- hello"],
  ["Code", { code: "KeyE", key: "e" }, "`hello`"],
])("%s has a key, which one Undo takes back", (name, init, now) => {
  write("hello", 0, 5);
  expect(key({ ...init, metaKey: true })).toBe(true);
  expect(box().value).toBe(now);
  expect(button(name).title).toContain("⌘");
  const picked = [box().selectionStart, box().selectionEnd];
  key({ key: "z", metaKey: true });
  expect([box().value, box().selectionStart, box().selectionEnd]).toEqual(["hello", 0, 5]);
  key({ key: "z", metaKey: true, shiftKey: true });
  expect([box().value, box().selectionStart, box().selectionEnd]).toEqual([now, ...picked]);
});

it("leaves cut and other keys to the box", () => {
  write("hello", 0, 5);
  expect(key({ code: "KeyX", key: "x", metaKey: true })).toBe(false);
  expect(key({ code: "KeyB", key: "b", metaKey: true, shiftKey: true })).toBe(false);
  expect(key({ code: "KeyE", key: "e", ctrlKey: true, altKey: true, metaKey: true })).toBe(false);
  // Control's keys move the caret on a Mac.
  for (const [code, k] of [["KeyE", "e"], ["KeyB", "b"], ["KeyI", "i"]]) expect(key({ code, key: k, ctrlKey: true })).toBe(false);
  // Copy and Cut on Dvorak sit where I and B do on a US keyboard.
  expect(key({ code: "KeyI", key: "c", metaKey: true })).toBe(false);
  expect(key({ code: "KeyB", key: "x", metaKey: true })).toBe(false);
  expect(box().value).toBe("hello");
  // And Bold is the key labelled B there.
  expect(key({ code: "KeyN", key: "b", metaKey: true })).toBe(true);
  expect(box().value).toBe("**hello**");
});

it("is one Tab stop, with the arrow keys going along the row", () => {
  const stops = () => [...document.querySelectorAll<HTMLButtonElement>(".vc-format button")].filter((b) => b.tabIndex === 0).map((b) => b.getAttribute("aria-label"));
  const go = (k: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  expect(stops()).toEqual(["Bold"]);
  button("Bold").focus();
  go("ArrowRight");
  expect(document.activeElement).toBe(button("Italic"));
  expect(stops()).toEqual(["Italic"]);
  go("End");
  go("ArrowRight");
  expect(document.activeElement).toBe(button("Bold"));
});

it("works out a long formatted draft in time that grows with its length", async () => {
  const { draftMarks } = await import("./composer");
  const time = (lines: number) => {
    const words = "- **Owner:** *Sam* and ~~Lee~~ `x`\n".repeat(lines);
    const start = process.cpuUsage().user;
    expect(draftMarks(words, []).map((r) => r.text).join("")).toBe(words);
    return process.cpuUsage().user - start;
  };
  time(200);
  // Eight times the lines: about 8 times as long, where every piece checking every format took 64.
  expect(time(4000)).toBeLessThan(24 * Math.max(time(500), 5_000));
});

it("starts a list's next item on Shift+Return, and still sends on Return", async () => {
  write("- one");
  expect(key({ key: "Enter", shiftKey: true })).toBe(true);
  expect(box().value).toBe("- one\n- ");
  expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
  write("- one\n- two");
  key({ key: "Enter" });
  await flush();
  expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "- one\n- two" }));
});

it("pastes rich text as Markdown over the selection, in one step of Undo", () => {
  write("see this please", 4, 8);
  const e = new Event("paste", { bubbles: true, cancelable: true });
  const data: Record<string, string> = { "text/plain": "Owner: Sam", "text/html": "<p><b>Owner:</b> Sam</p>" };
  Object.defineProperty(e, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  box().dispatchEvent(e);
  expect(e.defaultPrevented).toBe(true);
  expect(box().value).toBe("see **Owner:** Sam please");
  expect(drawn("strong")).toEqual(["**", "Owner:", "**"]);
  // After a code block's closing fence, where the chat draws no words, it starts the next line.
  write("```\nnpm ci\n```", 14, 14);
  const again = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(again, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  box().dispatchEvent(again);
  expect(box().value).toBe("```\nnpm ci\n```\n**Owner:** Sam");
});

it("pastes words at the top of a code block above it, and a language or code where the caret is", () => {
  const paste = (draft: string, plain: string, html = "") => {
    const [at, to] = [draft.indexOf("¦"), draft.lastIndexOf("¦")];
    write(draft.replaceAll("¦", ""), at, Math.max(at, to - 1));
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? plain : type === "text/html" ? html : "") } });
    box().dispatchEvent(e);
    return e.defaultPrevented ? `${box().value.slice(0, box().selectionStart)}¦${box().value.slice(box().selectionEnd)}` : null;
  };
  expect(paste("```¦\nnpm ci\n```", "Please run:\nthen tell me")).toBe("Please run:\nthen tell me¦\n```\nnpm ci\n```");
  expect(paste("Hi\n> ¦```js\n> a\n> ```", "Run this\nnow")).toBe("Hi\n> Run this\n> now¦\n> ```js\n> a\n> ```");
  expect(paste("¦> ```js\n> a\n> ```", "Run this")).toBe("> Run this¦\n> ```js\n> a\n> ```");
  expect(paste('> ¦```js title="a"\n> a\n> ```', "Run this")).toBe('> Run this¦\n> ```js title="a"\n> a\n> ```');
  expect(paste("```¦\nnpm ci\n```", "Owner: Sam", "<p><b>Owner:</b> Sam</p>")).toBe("**Owner:** Sam¦\n```\nnpm ci\n```");
  expect(paste("¦```\nnpm ci\n```", "Please", "<p><b>Please</b></p>")).toBe("**Please**¦\n```\nnpm ci\n```");
  expect(paste("```\nls\n``¦`", "Owner: Sam", "<p><b>Owner:</b> Sam</p>")).toBe("```\nls\n```\n**Owner:** Sam¦");
  expect(paste("```\na\n```¦", "a b")).toBe("```\na\n```\na b¦");
  expect(paste("```js¦\nnpm ci\n```", "Please run this")).toBe("Please run this¦\n```js\nnpm ci\n```");
  expect(paste("```¦js\nnpm ci\n```", "Please run this")).toBe("Please run this¦\n```js\nnpm ci\n```");
  expect(paste("¦```\nnpm ci\n```", "> he said this")).toBe("> he said this¦\n```\nnpm ci\n```");
  expect(paste("> ¦```js\n> a\n> ```", "Run this now\n")).toBe("> Run this now¦\n> ```js\n> a\n> ```");
  expect(paste("```js¦\nnpm ci\n```", "https://a.is/x")).toBe("https://a.is/x¦\n```js\nnpm ci\n```");
  expect(paste("```js¦\nnpm ci\n```", "これを実行")).toBe("これを実行¦\n```js\nnpm ci\n```");
  expect(paste("```\n¦npm ci\n¦```", "npm i")).toBe("```\nnpm i¦\n```");
  expect(paste("> ```\n¦> npm ci\n¦> ```", "npm i")).toBe("> ```\n> npm i¦\n> ```");
  expect(paste("> ```\n> ¦npm ci\n> ¦```", "npm i")).toBe("> ```\n> npm i¦\n> ```");
  expect(paste("> ```\n¦> npm ci\n¦> ```", "> npm i\n")).toBe("> ```\n> npm i¦\n> ```");
  expect(paste("```\n¦  return a\n¦```", "  return b")).toBe("```\n  return b¦\n```");
  expect(paste("```\n¦npm ci\n¦```", "npm i", "<p><code>npm i</code></p>")).toBe("```\nnpm i¦\n```");
  for (const draft of ["> ```\n¦> npm ci\n¦> ```", "> ```\n> ¦npm ci\n> ¦```"]) expect(paste(draft, "npm i\nnpm test")).toBe("> ```\n> npm i\n> npm test¦\n> ```");
  expect(paste("- Run:\n  ```\n¦  npm ci\n¦  ```", "  npm i")).toBe("- Run:\n  ```\n  npm i¦\n  ```");
  expect(paste("> ```\n¦> npm ci\n¦> ```", ">>> a = 1\n>>> a")).toBe("> ```\n> >>> a = 1\n> >>> a¦\n> ```");
  expect(paste("> > ```\n¦> > a\n¦> > ```", "> b")).toBe("> > ```\n> > > b¦\n> > ```");
  expect(paste("> ```\n> ¦npm ci\n> ¦```", "> npm i\n> npm test\n> ")).toBe("> ```\n> npm i\n> npm test¦\n> ```");
  // So does a first line picked with the line break before it.
  expect(paste("```js¦\nnpm ci¦\n```", "yarn add x")).toBe("```js\nyarn add x¦\n```");
  expect(paste("```js¦\nnpm ci¦\n```", "\nyarn add x")).toBe("```js\nyarn add x¦\n```");
  expect(paste("> ```¦\n> npm ci¦\n> ```", "\n> yarn")).toBe("> ```\n> yarn¦\n> ```");
  expect(paste("> ```¦\n> npm ci¦\n> ```", "yarn add x\nyarn")).toBe("> ```\n> yarn add x\n> yarn¦\n> ```");
  // Over a selection, as with its words gone.
  expect(paste("```¦js¦\nnpm ci\n```", "Please run:\nthen tell me")).toBe("Please run:\nthen tell me¦\n```\nnpm ci\n```");
  expect(paste("```\nls\n```¦\nfoo¦", "Owner: Sam", "<p><b>Owner:</b> Sam</p>")).toBe("```\nls\n```\n**Owner:** Sam¦");
  // The box puts these in itself.
  for (const [draft, words] of [["```¦\nnpm ci\n```", "js"], ["```\n¦npm ci\n```", "npm i &&"], ["¦> ```js\n> a\n> ```", "> Run this\n"], ["> ```\n> a\n¦> ```", "> npm i\n"], ['```js title="¦"\na\n```', "a b"], ["```¦\nnpm ci", "sh\nnpm i"], ["¦", "a b"]]) {
    expect(paste(draft, words)).toBeNull();
  }
});

it("adds no list item for the Return that takes an input method's word, only for the next one", async () => {
  const { setCmdReturnSends } = await import("../sendKey");
  setCmdReturnSends(true);
  try {
    write("- 会議");
    // As WebKit on a Mac sends it: the word is in, and only the key code tells it apart.
    expect(key({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(box().value).toBe("- 会議");
    expect(key({ key: "Enter", keyCode: 13 })).toBe(true);
    expect(box().value).toBe("- 会議\n- ");
  } finally {
    setCmdReturnSends(false);
  }
});
