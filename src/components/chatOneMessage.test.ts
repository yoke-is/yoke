// @vitest-environment happy-dom
// What a new event changes: only the messages that show it are made again (../messageReads).
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { h } from "../dom";
import { observeStop } from "../stopSignal";

const answers: Record<string, (args: Record<string, unknown>) => unknown> = {};
const app = { call: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => answers[cmd]?.(args) ?? null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "chat", mode: { kind: "view" }, joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const heard = vi.hoisted(() => new Map<string, (e: { payload: string }) => void>());
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, f: (e: { payload: string }) => void) => (heard.set(name, f), () => {}) }));
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: () => {}, layout: () => {}, back: () => {} }) }));

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const asked = (id: string, at: number, text: string, more = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...more });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
const posted = (id: string, at: number, text: string) => ({ type: "posted", id, at, file: `${id}.md`, text });
const pixel = "data:image/png;base64,iVBORw0KGgo=";

type Loaded = [typeof import("../chat"), typeof import("./chatView"), typeof import("../chatImages")];
let loaded: Loaded;
// One after another: they import each other in a circle, and Vitest can wait forever when such modules load at once.
beforeAll(async () => { loaded = [await import("../chat"), await import("./chatView"), await import("../chatImages")]; }, 60_000);
beforeEach(() => {
  observeStop(false);
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
});
afterEach(() => {
  const [{ chat }, { chatView, keepTurns }, { forgetImages }] = loaded;
  chat.threads.set("p", []);
  chatView(project as never);
  keepTurns.check = true;
  for (const k of Object.keys(answers)) delete answers[k];
  forgetImages();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The chat over `events`, and what one more event does to it. `open`: the thread shown beside it. */
function chatOf(open: string | null, ...events: object[]) {
  const [{ chat }, { chatView, threadMessages, keepTurns }] = loaded;
  chat.threads.set("p", events as never);
  const draw = () => {
    const before = keepTurns.made;
    const el = chatView(project as never);
    const beside = open && threadMessages(project as never, open);
    if (beside) el.append(h("div", {}, ...beside.top, ...beside.replies));
    return { el, made: keepTurns.made - before };
  };
  draw();
  const msg = (key: string, el = draw().el) => el.querySelector<HTMLElement>(`[data-msg="${key}"]`)!;
  /** Adds an event, and says how many messages that made again. */
  const add = (...more: object[]) => {
    chat.threads.set("p", [...chat.threads.get("p")!, ...more] as never);
    return draw().made;
  };
  return { draw, msg, add };
}

it("makes one message again for a reaction, with 3,000 events drawn", () => {
  const [, { keepTurns }] = loaded;
  // The check draws every message again, which this counts.
  keepTurns.check = false;
  const turns = 1500;
  const c = chatOf(null, ...Array.from({ length: turns }, (_, i) => [asked(`t${i}`, i * 2, `Question ${i}`), answer(`t${i}`, i * 2 + 1, `Answer ${i} from @AD`)]).flat());
  // Each press shows 100 more. Drawn once after them all: a draw between presses costs as much as all it shows.
  const earlier = [...c.draw().el.querySelectorAll("button")].find((b) => /^Show \d+ earlier/.test(b.textContent!))!;
  for (let press = 0; press < turns / 100; press++) earlier.click();
  const { el } = c.draw();
  expect(el.querySelectorAll(".msg.me")).toHaveLength(turns);
  const other = c.msg("t9", el);
  expect(c.add({ type: "reaction", id: "r", at: 9999, target: "message|t700", emoji: "👍", on: true })).toBe(1);
  expect(c.msg("t700").querySelector(".reactions")?.textContent).toContain("👍");
  expect(c.msg("t9") === other).toBe(true);
  expect(c.draw().made).toBe(0);
}, 60_000);

it("makes one message again for an agent's progress line and for its answer, and one once the tasks are read", async () => {
  const [{ chat, loadThreads, watchThreads }, { chatView, keepTurns }] = loaded;
  // The check draws every message again, which this counts.
  keepTurns.check = false;
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const file: object[] = Array.from({ length: 26 }, (_, i) => [asked(`t${i}`, 990_000 + i * 2, `Please change part ${i} of the page`), ...(i < 25 ? [answer(`t${i}`, 990_001 + i * 2, `Changed part ${i}`)] : [])]).flat();
  answers.chat_history = ({ since }) => ({ events: file.slice((since as number) ?? 0), errors: [], cursor: file.length, full: since === undefined });
  // A read of the tasks is held until `tasksRead`; one that finds nothing new sends no list.
  const reads: (() => void)[] = [];
  answers.beads_list = ({ known }) => new Promise((done) => reads.push(() => done({ version: "1", beads: known === "1" ? null : [] })));
  const tasksRead = async () => {
    expect(reads).toHaveLength(1);
    reads.pop()!();
    await vi.advanceTimersByTimeAsync(0);
  };
  const draw = () => {
    const before = keepTurns.made;
    const el = chatView(project as never);
    return { made: keepTurns.made - before, notFiled: el.querySelectorAll(".not-filed").length };
  };
  chat.threads.delete("p");
  try {
    await loadThreads([project] as never);
    watchThreads();
    await vi.advanceTimersByTimeAsync(0);
    await tasksRead();
    draw();
    // The last message still waits for its answer and shows how long, so every redraw makes it again.
    expect(draw()).toEqual({ made: 1, notFiled: 25 });
    const drawn: Record<string, unknown> = {};
    for (const [what, is_final] of [["progress line", false], ["answer", true]] as const) {
      file.push({ ...answer("t25", Date.now(), `The ${what}`), file: `${what}.md`, is_final });
      heard.get("thread-changed")!({ payload: "p" });
      // The tasks are read at most once in 4 seconds.
      await vi.advanceTimersByTimeAsync(5_000);
      const arrived = draw();
      await tasksRead();
      drawn[what] = { arrived, tasksRead: draw(), after: draw() };
    }
    expect(drawn).toEqual({
      "progress line": { arrived: { made: 1, notFiled: 25 }, tasksRead: { made: 1, notFiled: 25 }, after: { made: 1, notFiled: 25 } },
      // Whether a task was filed for it isn't known until they are read.
      "answer": { arrived: { made: 1, notFiled: 25 }, tasksRead: { made: 1, notFiled: 26 }, after: { made: 0, notFiled: 26 } },
    });
  } finally {
    chat.beadIds.delete("p");
    chat.filedFor.delete("p");
  }
});

it("shows a reaction to a picture, and the option chosen, on that message alone", async () => {
  const c = chatOf("a", asked("a", 1, "Which logo?"), answer("a", 2, `![Option A](${pixel})`), posted("b", 4, "Sure"));
  const { encodeReply } = await import("../replyLogic");
  const { imageReference, REACTION_TEXT, choiceText } = await import("../imageFeedbackLogic");
  const { sourceAt } = await import("../replySources");
  const ref = imageReference(sourceAt(loaded[0].chat.threads.get("p")!, "a#0")!, 1, "Option A");
  const pressed = (name: string) => c.msg("a#0").querySelector(`[aria-label="${name}"]`)?.getAttribute("aria-pressed");
  expect([pressed("Thumbs up"), pressed("Choose option A")]).toEqual(["false", "false"]);
  const kept = c.msg("b#0");
  c.add(asked("up", 5, REACTION_TEXT.up, { context: encodeReply(ref) }), asked("pick", 6, choiceText("A"), { context: encodeReply(ref) }));
  expect([pressed("Thumbs up"), pressed("Choose option A")]).toEqual(["true", "true"]);
  expect(c.msg("b#0") === kept).toBe(true);
});

it("holds a picture's buttons in the chat and in its open thread until a reaction pressed in one is sent", async () => {
  const c = chatOf("b", posted("b", 1, `![Option A](${pixel})`), posted("c", 2, "Another message"));
  const thumbs = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>('[aria-label="Thumbs up"]')];
  const held = (el: HTMLElement) => thumbs(el).map((b) => b.getAttribute("aria-disabled"));
  let sent!: () => void;
  answers.chat_send = () => new Promise((_, no) => { sent = () => no({ kind: "kitchen", message: "It didn't go." }); });
  const before = c.draw().el;
  expect(held(before)).toEqual([null, null]);
  const [pressed] = thumbs(before);
  pressed.click();
  await vi.waitFor(() => expect(sent).toBeTypeOf("function"));
  const during = c.draw().el;
  expect(held(during)).toEqual(["true", "true"]);
  // The one pressed stays on the page, and with it the keyboard's place.
  expect(thumbs(during)[0]).toBe(pressed);
  sent();
  await vi.waitFor(() => expect(held(c.draw().el)).toEqual([null, null]));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(1);
});

it("says a question is settled once a later message settles it", () => {
  const c = chatOf("a", asked("a", 1, "Ship it?"), answer("a", 2, "<!-- yoke:needs-answer -->\nWhich day?"), asked("b", 3, "Friday"));
  expect(c.draw().el.textContent).not.toContain("Settled in");
  c.add(answer("b", 4, "<!-- yoke:resolved msg-a -->\nFriday it is."));
  expect(c.draw().el.textContent).toContain("Settled in");
});

it("shows a reviewer's edit, which is another event, in the message it rewords", () => {
  const c = chatOf(null, posted("a", 1, "_Shown before review._\n\nThe old words."), posted("b", 2, "Something else"));
  const other = c.msg("b#0");
  expect(c.msg("a#0").textContent).toContain("The old words.");
  c.add(posted("e", 3, "_Reviewer edit: wrong_\n\nThe new words.\n\nReply check for msg-a."));
  expect(c.msg("a#0").textContent).toContain("The new words.");
  expect(c.msg("b#0") === other).toBe(true);
});

it("shows a second answer to a message already answered", () => {
  const c = chatOf("a", asked("a", 1, "Ship it?"), answer("a", 2, "Yes"), posted("b", 3, "Something else"));
  const other = c.msg("b#0");
  c.add({ ...answer("a", 4, "Shipped."), file: "a-2.md" });
  expect(c.msg("a#1").textContent).toContain("Shipped.");
  expect(c.msg("b#0") === other).toBe(true);
});

it("keeps a reply without its quote until something comes between it and what it answers", async () => {
  // The check draws every message again, which this counts.
  loaded[1].keepTurns.check = false;
  const { encodeReply } = await import("../replyLogic");
  const context = encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "The blue one." });
  const c = chatOf(null, asked("a", 1, "Which logo?"), answer("a", 2, "The blue one."), asked("b", 4, "Agreed", { context }), answer("b", 5, "Done"));
  const { threadMessages } = loaded[1];
  const quote = () => threadMessages(project as never, "a")!.replies.map((n) => (n as Element).querySelector(".reply-quote")?.textContent ?? "").join("");
  expect(quote()).toBe("");
  expect(c.add(posted("n", 6, "Something else"))).toBe(1);
  c.add({ ...posted("f", 3, "It is live."), answers: "a" });
  expect(quote()).toContain("The blue one.");
});

it("lets a quote open its message once that message is loaded", async () => {
  const { encodeReply } = await import("../replyLogic");
  const context = encodeReply({ id: "old", source: "message|old", from: "Sam", text: "The first words" });
  const c = chatOf("a", asked("a", 2, "About this", { context }), answer("a", 3, "Yes"));
  expect(c.msg("a").textContent).toContain("Original unavailable");
  c.add(asked("old", 1, "The first words"), answer("old", 1, "Hi"));
  expect(c.msg("a")?.textContent ?? "").not.toContain("Original unavailable");
});

it("makes an agent's @name a pill once the thread shows the project had that agent", () => {
  const c = chatOf("a", asked("a", 1, "Ask @cx-h"), answer("a", 2, "Will do"), asked("b", 3, "And @sam"), answer("b", 4, "Yes"));
  const other = c.msg("b");
  expect(c.msg("a").querySelector(".agent-pill")).toBeNull();
  c.add(asked("s", 5, "Hello", { cook: "cx-h", label: "cx-h" }));
  expect(c.msg("a").querySelector(".agent-pill")?.textContent).toContain("cx-h");
  expect(c.msg("b") === other).toBe(true);
});

it("opens the published copy of a page once one is shared", () => {
  const local = "http://127.0.0.1:4173/";
  const fence = (page: object) => `\`\`\`preview\n${JSON.stringify(page)}\n\`\`\``;
  const page = { id: "home", url: local, title: "Home page", revision: "1" };
  const c = chatOf("a", asked("a", 1, "Show me"), answer("a", 2, `Here:\n\n${fence(page)}`));
  const origin = () => c.msg("a#0").querySelector(".page-origin")?.textContent;
  expect(origin()).toBe("http://127.0.0.1:4173");
  c.add({ type: "posted", id: "pub", at: 3, file: "yoke-preview/pub", text: fence({ ...page, url: "https://home.example.test/", publishedFrom: local }) });
  expect(origin()).toBe("https://home.example.test");
});

it("shows that a pull request merged, on a message kept since it was open", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let state = "open";
  answers.pull_request = ({ number }) => ({ repo: "team/app", url: `https://github.com/team/app/pull/${number}`, state });
  const c = chatOf("a", asked("a", 1, "Review PR #326"), answer("a", 2, "Done"));
  document.body.append(c.draw().el);
  await vi.advanceTimersByTimeAsync(10);
  const pill = c.msg("a").querySelector<HTMLElement>(".pr-pill")!;
  expect(pill.dataset.state).toBe("open");
  state = "merged";
  await vi.advanceTimersByTimeAsync(61_000);
  expect(c.add(posted("n", 3, "Something else"))).toBe(1);
  await vi.advanceTimersByTimeAsync(10);
  expect(c.msg("a").querySelector(".pr-pill") === pill).toBe(true);
  expect(pill.dataset.state).toBe("merged");
});

it("makes a number a pull request's pill once there is one, and keeps that pill up to date", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let state: string | null = null;
  answers.pull_request = ({ number }) => (state ? { repo: "team/app", url: `https://github.com/team/app/pull/${number}`, state } : null);
  const c = chatOf("a", asked("a", 1, "Is it up?"), answer("a", 2, "Opening #412 now"));
  document.body.append(c.draw().el);
  // Yoke's own two tries are over before the pull request is there.
  await vi.advanceTimersByTimeAsync(300_000);
  const pill = () => c.msg("a#0").querySelector<HTMLElement>(".pr-pill");
  expect(pill()).toBeNull();
  for (const [i, now] of ["open", "merged"].entries()) {
    state = now;
    c.add(posted(`n${i}`, 3 + i, "Something else"));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(pill()?.dataset.state).toBe(now);
  }
});

it("tries a picture that failed to load again on the next event", async () => {
  // Loaded at once, without waiting to come near the view.
  vi.stubGlobal("IntersectionObserver", undefined);
  let fails = true;
  answers.chat_image = () => { if (fails) throw new Error("busy"); return pixel; };
  const c = chatOf("a", asked("a", 1, "Show me"), answer("a", 2, "![Shot](yoke-image:p.1.0.34.90.20)"));
  await vi.waitFor(() => expect(c.msg("a#0").textContent).toContain("This image can't be shown."));
  fails = false;
  c.add(posted("n", 3, "Something else"));
  await vi.waitFor(() => expect(c.msg("a#0").querySelector("img")?.getAttribute("src")).toBe(pixel));
  expect(c.msg("a#0").textContent).not.toContain("This image can't be shown.");
});

it("names a Library item once the list is read", async () => {
  let list = (_: unknown) => {};
  answers.library_list = () => new Promise((r) => (list = r));
  const c = chatOf("a", asked("a", 1, "Which notes?"), answer("a", 2, "See lib-01ARZ3NDEKTSV4RRFFQ69G5FAV"));
  const pill = () => c.msg("a#0").querySelector(".lib-pill")?.textContent;
  expect(pill()).toBe("Library item");
  list([{ id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", kind: "text", title: "Harbour lamp notes", added_at: 1, added_by: "Sam", size: 4 }]);
  await vi.waitFor(() => expect(pill()).toBe("Harbour lamp notes"));
});

const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FA";
const shelf = [
  { id: `${ULID}1`, kind: "file", title: "Harbour.png", mime: "image/png", size: 9, file: "1.png", host_added: true },
  { id: `${ULID}2`, kind: "file", title: "Walkthrough.mp4", mime: "video/mp4", size: 9, file: "2.mp4" },
  { id: `${ULID}3`, kind: "audio", title: "Standup recording", mime: "audio/wav", size: 9, file: "3.wav" },
  { id: `${ULID}4`, kind: "text", title: "Lamp notes", mime: "text/plain", size: 9, file: "4.txt" },
  { id: `${ULID}5`, kind: "url", title: "example.com", mime: "", size: 0, url: "https://example.com" },
].map((i) => ({ excerpt: "", added_at: 1, added_by: "Sam", ...i }));
/** Has the project's Library read afresh, as `list` answers. */
async function libraryOf(list: () => unknown) {
  (await import("./libraryView")).forgetLibrary("p");
  answers.library_list = list;
}
const cardsIn = (el: Element) => [...el.querySelectorAll<HTMLElement>(".bubble .lib-tile")];

it.each(shelf)("shows a sent $title as a card that opens it, and leaves the words as sent", async ({ id, title }) => {
  await libraryOf(() => shelf);
  const text = `Look at lib-${id} and lib-${id}, not \`lib-${ULID}9\``;
  const c = chatOf(null, asked("a", 1, text), asked("b", 2, `lib-${id} `));
  await vi.waitFor(() => expect(cardsIn(c.msg("a")).map((x) => x.querySelector(".lib-tile-name")!.textContent)).toEqual([title]));
  expect(c.msg("a").querySelector(".bubble")!.textContent).toContain(`Look at ${title} and ${title}, not lib-${ULID}9`);
  // A message of the item alone is its card, with no pill saying it again.
  expect([cardsIn(c.msg("b")).length, c.msg("b").querySelectorAll(".lib-pill").length]).toEqual([1, 0]);
  const { writeText } = navigator.clipboard;
  const copied = vi.fn(async () => {});
  navigator.clipboard.writeText = copied;
  c.msg("a").querySelector<HTMLElement>('[aria-label="Copy message"]')!.click();
  await vi.waitFor(() => expect(copied).toHaveBeenCalledWith(text));
  navigator.clipboard.writeText = writeText;
  cardsIn(c.msg("b"))[0].click();
  expect(app.setView).toHaveBeenLastCalledWith("library");
  const { libraryView, leaveLibrary } = await import("./libraryView");
  expect(libraryView(project as never).querySelector<HTMLElement>(".lib-focus")?.dataset.item).toBe(id);
  leaveLibrary();
});

it.each([["removed", "Not in this Library", "SPAN"], ["refused", "Couldn't read the Library", "BUTTON"]])("says so on the card of an item that was %s, without its name", async (how, says, tag) => {
  await libraryOf(() => shelf);
  const c = chatOf(null, asked("a", 1, `lib-${shelf[0].id}`));
  await vi.waitFor(() => expect(cardsIn(c.msg("a"))[0].textContent).toContain("Harbour.png"));
  await libraryOf(() => { if (how === "refused") throw { kind: "failed", message: "Not let in" }; return []; });
  await vi.waitFor(() => expect(cardsIn(c.msg("a"))[0].textContent).toBe(`${says}Library item`));
  expect(cardsIn(c.msg("a"))[0].tagName).toBe(tag);
  expect(c.msg("a").outerHTML).not.toContain("Harbour");
});

it("keeps a card's picture when its message is made again, reading it once", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  await libraryOf(() => shelf);
  answers.library_preview = vi.fn(() => pixel);
  const c = chatOf(null, asked("a", 1, `lib-${shelf[0].id}`));
  const src = () => cardsIn(c.msg("a"))[0].querySelector("img")?.getAttribute("src");
  await vi.waitFor(() => expect(src()).toBe(pixel));
  const card = cardsIn(c.msg("a"))[0];
  app.state.projects = [{ ...project, name: "Renamed" }];
  // Made again with its picture from the start, it comes out the same, so the card on screen stays.
  const { el, made } = c.draw();
  expect(made).toBe(1);
  expect(cardsIn(el)[0] === card).toBe(true);
  expect(answers.library_preview).toHaveBeenCalledTimes(1);
});

it("gives a memory's pill its words once a later read of the list has it", async () => {
  // The check would ask for the memory in the kept message's place.
  loaded[1].keepTurns.check = false;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let list: object[] = [];
  answers.memories_list = () => [...list];
  const c = chatOf("a", asked("a", 1, "Noted?"), answer("a", 2, "Kept in mem:harbour-lamp"));
  await vi.advanceTimersByTimeAsync(10);
  const detail = () => c.msg("a#0").querySelector<HTMLElement>(".mem-pill")!.title;
  expect(detail()).not.toContain("The lamp is green");
  // Read again with nothing new: only what arrived is made.
  await vi.advanceTimersByTimeAsync(31_000);
  c.add(posted("m", 3, "Something else"));
  await vi.advanceTimersByTimeAsync(10);
  expect(c.draw().made).toBe(0);
  list = [{ key: "harbour-lamp", text: "The lamp is green" }];
  await vi.advanceTimersByTimeAsync(31_000);
  c.add(posted("n", 4, "Something else"));
  await vi.advanceTimersByTimeAsync(10);
  expect(detail()).toContain("The lamp is green");
});

it("marks another project's Concierge once that project's agents are read", () => {
  app.state.projects = [project, { ...project, id: "q", name: "Site", chief: "Nell" }];
  const c = chatOf("a", asked("a", 1, "Hello", { to: "q", label: "Nell" }), answer("a", 2, "Hi"));
  const mark = () => c.msg("a#0").querySelector(".msg-face")?.getAttribute("aria-label");
  const before = mark();
  app.state.status.set("q", { kitchen_id: "k2", agents: [{ name: "nell", role: "sous", backend: "codex", state: "idle", active: null }] });
  expect(mark()).not.toBe(before);
  app.state.status.delete("q");
});

it("puts Copy and Download on every picture of a reply, your message, an attachment and an agent's line, and Download all where there are two", async () => {
  const jpeg = "data:image/jpeg;base64,dGhlcmU=";
  const two = `Two looks\n\n![Dark](${pixel})\n\n![Light](${jpeg})`;
  const c = chatOf("t1",
    asked("t1", 1, two),
    answer("t1", 2, two),
    asked("t2", 3, `Compare\n\n![Mine](${pixel})\n\nAttached:\n- /a/shot.png\n- /a/deck.pdf\n\n![shot.png](${jpeg})\n\n![deck.pdf](${pixel})`),
    // Answered, so the chat keeps it from one draw to the next.
    answer("t2", 3, "The second."),
    asked("t3", 4, `One\n\n![Only](${pixel})`),
    { type: "agent_chat", id: "a1", at: 5, from: { project: "p", name: "atlas" }, to: { project: "p", name: "AD" }, text: `${two}\n\n<!-- yoke:needs-answer -->` });
  const labels = (el: Element, sel: string) => [...el.querySelectorAll(`${sel} button`)].map((b) => b.getAttribute("aria-label")).filter((l) => /picture/i.test(l ?? ""));
  const { el } = c.draw();
  const seen = (key: string) => {
    const msg = [...el.querySelectorAll<HTMLElement>(`[data-msg="${key}"]`)].at(-1)!;
    return [labels(msg, ".who"), labels(msg, ".message-media"), labels(msg, ".attach-sent")];
  };
  const each = ["Copy picture", "Download picture"];
  expect(seen("t1")).toEqual([["Download all 2 pictures"], [...each, ...each], []]);
  expect(seen("t1#0")).toEqual([["Download all 2 pictures"], [...each, ...each], []]);
  expect(seen("t2")).toEqual([["Download all 2 pictures"], each, each]);
  expect(seen("t3")).toEqual([[], each, []]);
  expect(seen("a1")).toEqual([["Download all 2 pictures"], [...each, ...each], []]);

  // Drawn again while a picture's button says Copied, the kept message still counts as up to date.
  vi.stubGlobal("ClipboardItem", class {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: async () => {} } });
  const copy = el.querySelector<HTMLButtonElement>('[data-msg="t2"] .message-media [aria-label="Copy picture"]')!;
  copy.click();
  await vi.waitFor(() => expect(copy.getAttribute("aria-label")).toBe("Copied"));
  const kept = c.msg("t2", el);
  expect(c.msg("t2") === kept).toBe(true);
  expect(copy.getAttribute("aria-label")).toBe("Copied");

  // Opened large, the attached one saves from its own file too.
  answers.picture_download = async () => ["shot.png"];
  document.body.replaceChildren(el);
  el.querySelector<HTMLButtonElement>('[data-msg="t2"] .attach-sent .attach-open')!.click();
  document.querySelector<HTMLButtonElement>('.image-dialog [aria-label="Download"]')!.click();
  await vi.waitFor(() => expect(document.querySelector(".viewer-note")?.textContent).toBe("Saved shot.png to Downloads."));
  expect(app.call).toHaveBeenLastCalledWith("picture_download", { id: "p", pictures: [{ name: "shot.png", data: jpeg, msg: "t2", path: "/a/shot.png" }] });
  document.querySelector<HTMLButtonElement>(".image-dialog .viewer-close")!.click();
  app.call.mockClear();

  // The attached one saves from its own file, which only the host's Mac holds.
  let done!: (names: string[]) => void;
  answers.picture_download = () => new Promise((resolve) => { done = resolve; });
  document.body.replaceChildren(el);
  el.querySelector<HTMLButtonElement>('[data-msg="t2"] .attach-sent [aria-label="Download picture"]')!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("picture_download", { id: "p", pictures: [{ name: "shot.png", data: jpeg, msg: "t2", path: "/a/shot.png" }] }));
  // Nor does a redraw while it is being saved.
  const save = el.querySelector<HTMLButtonElement>('[data-msg="t2"] .attach-sent [aria-label="Download picture"]')!;
  expect(save.getAttribute("aria-disabled")).toBe("true");
  expect(c.msg("t2") === kept).toBe(true);
  done(["shot.png"]);
  await vi.waitFor(() => expect(save.hasAttribute("aria-disabled")).toBe(false));
});
