// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });

const LEVELS = ["intern", "apprentice", "teammate", "senior", "yolo"];
type Data = Record<string, unknown>;
let data: Data;
let refuse: string | null;
const call = vi.fn(async (cmd: string, args?: Data) => {
  if (cmd === refuse) throw { kind: "invalid", message: "No room." };
  if (cmd === "accounts_list") return [];
  if (cmd === "blog_connect") return { id: "b", name: "Mine", url: "u", can_undo: true };
  if (cmd === "blog_list" || cmd === "bot_poll") return [];
  if (cmd === "bot_send") return { chat: "cht_1", baseline: null, sent_uid: null, outcome_unknown: false };
  if (cmd === "instruction_updates") return data.updates ?? [];
  if (cmd === "instruction_update_accept") {
    data.instructions = "Be kind. Added.";
    return [];
  }
  if (cmd === "set_guidelines") data.guidelines = `${String(args!.text).trim()}\n`;
  if (cmd === "set_default_instructions") data.instructions = args!.text;
  if (cmd === "set_risk_levels") data.risk_levels = args!.definitions;
  if (cmd === "set_replacements") data.replacements = args!.rows;
  if (cmd === "set_autonomy_instructions") data.autonomy_instructions = (data.autonomy_instructions as Data[]).map((l) => (l.level === args!.level ? { ...l, text: args!.text, custom: true } : l));
  return cmd === "get_settings" ? structuredClone(data) : null;
});
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

/** Settings as a person opens it; `restart` starts Yoke again first, with only what it kept on disk. */
async function open(restart = false) {
  if (restart) vi.resetModules();
  const { settingsView } = await import("./settings");
  const el = settingsView(call as never);
  document.body.append(el);
  await settle();
  const box = (name: string) => el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"], [aria-label="${name}"]`)!;
  return {
    el, box,
    type: (name: string, words: string) => { const b = box(name); b.value = words; b.dispatchEvent(new Event("input", { bubbles: true })); },
    notes: () => [...el.querySelectorAll<HTMLElement>(".unsaved:not([hidden])")].map((n) => n.querySelector("span")!.textContent),
    press: async (label: string, near: Element = el) => {
      [...near.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
      await settle();
    },
  };
}
async function leave() {
  (await import("./settings")).closeSettings();
  document.body.replaceChildren();
}

beforeEach(() => {
  store.clear();
  vi.resetModules();
  call.mockClear();
  refuse = null;
  data = {
    bots: { aliases: { grok: "cht_1" }, plow_home: null }, tools: { bd: "/bin/bd" }, auto_update: true, guidelines: "Short.\n", instructions: "Be kind.\n",
    builder_index: false, builder_index_username: "ann", replacements: [{ heard: "Drodeo", write: "DROdio" }],
    risk_levels: { low: "Copy", medium: "Features", high: "Data", very_high: "Loss", ask_before_merging_at: "medium", autonomy: "teammate" },
    autonomy_instructions: LEVELS.map((level) => ({ level, text: `At ${level}`, default: `At ${level}`, custom: false })),
  };
});
afterEach(leave);

const BOXES = ["guidelines", "instructions", "risk-low", "risk-medium", "risk-high", "risk-very_high", "autonomy-instructions", "plow_home", "kitchen", "bd", "plow", "ssh", "builder_index_username", "Write, row 1"];

it.each([["leaving and coming back", false], ["a restart", true]])("every box that is saved keeps its unsaved words over %s, and says they aren't saved", async (_, restart) => {
  const first = await open();
  expect(first.notes()).toEqual([]);
  for (const name of BOXES) first.type(name, `new ${name}`);
  await leave();
  const back = await open(restart);
  for (const name of BOXES) expect(back.box(name).value, name).toBe(`new ${name}`);
  expect(back.notes().sort()).toEqual([...Array(BOXES.length - 1).fill("Not saved yet."), "Agent instructions not saved yet at Teammate."].sort());
  for (const name of BOXES) expect(back.box(name).closest("details")?.open ?? true, `${name} isn't folded away`).toBe(true);
  expect(call.mock.calls.filter(([cmd]) => /^set_/.test(cmd)), "nothing was saved").toEqual([]);
});

it("keeps what is typed in forms that add or send, until they do", async () => {
  const forms = ["Account name", "blog_name", "blog_url", "Message to the bot"];
  const first = await open();
  for (const name of forms) first.type(name, `new ${name}`);
  await leave();
  const back = await open(true);
  for (const name of forms) expect(back.box(name).value).toBe(`new ${name}`);
  await back.press("Connect", back.el.querySelector(".blogs")!);
  await back.press("Send", back.box("Message to the bot").closest("section")!);
  await back.press("Add account", back.el.querySelector(".accounts")!);
  await leave();
  const last = await open(true);
  for (const name of forms) expect(last.box(name).value, name).toBe("");
});

it("sends the bot a message on Return, not on the one that takes an input method's word", async () => {
  const s = await open();
  s.type("Message to the bot", "東京");
  const press = async (keyCode: number) => {
    s.box("Message to the bot").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, bubbles: true }));
    await settle();
    return call.mock.calls.filter(([cmd]) => cmd === "bot_send").length;
  };
  expect([await press(229), await press(13)]).toEqual([0, 1]);
});

it("never keeps a key", async () => {
  const first = await open();
  for (const name of ["builder_index_key", "blog_key"]) first.type(name, "s3cret");
  expect([...store.values()].join()).not.toContain("s3cret");
  await leave();
  const back = await open();
  for (const name of ["builder_index_key", "blog_key"]) expect(back.box(name).value).toBe("");
});

it("drops the kept words once they are saved, and not when the save is refused", async () => {
  const s = await open();
  const section = () => s.box("guidelines").closest("section")!;
  s.type("guidelines", "Lead with what needs me.");
  refuse = "set_guidelines";
  await s.press("Save", section());
  expect([s.box("guidelines").value, s.notes()]).toEqual(["Lead with what needs me.", ["Not saved yet."]]);
  refuse = null;
  await s.press("Save", section());
  expect(s.notes()).toEqual([]);
  expect(store.has("yoke.settings-drafts")).toBe(false);
});

it("words typed while a save is under way stay, unsaved, whether it goes through or not", async () => {
  for (const goes of [true, false]) {
    const s = await open();
    let done!: () => void;
    const gate = new Promise<void>((r) => (done = r));
    s.type("guidelines", `First ${goes}`);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, args) => { if (cmd === "set_guidelines") await gate; return base(cmd, args); });
    refuse = goes ? null : "set_guidelines";
    await s.press("Save", s.box("guidelines").closest("section")!);
    s.type("guidelines", `First ${goes}, then more`);
    done();
    await settle();
    call.mockImplementation(base);
    expect([s.box("guidelines").value, s.notes()]).toEqual([`First ${goes}, then more`, ["Not saved yet."]]);
    await leave();
    expect((await open()).box("guidelines").value).toBe(`First ${goes}, then more`);
    await leave();
    store.clear();
    vi.resetModules();
  }
});

/** Settings with a save of "Sent to save" over "Short." held until `done`. */
async function saving() {
  const s = await open();
  let done!: () => void;
  const gate = new Promise<void>((r) => (done = r));
  const base = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) => { if (cmd === "set_guidelines") await gate; return base(cmd, args); });
  s.type("guidelines", "Sent to save");
  await s.press("Save", s.box("guidelines").closest("section")!);
  return { s, done: async () => { done(); await settle(); call.mockImplementation(base); } };
}

it("words put back to the old ones while others are being saved stay, unsaved, once the save lands", async () => {
  const { s, done } = await saving();
  s.type("guidelines", "Short.");
  // Another section's save is read back first.
  await s.press("Save", s.box("plow_home").closest("section")!);
  expect(s.box("guidelines").value).toBe("Short.");
  await done();
  expect(data.guidelines).toBe("Sent to save\n");
  expect([s.box("guidelines").value, s.notes()]).toEqual(["Short.", ["Not saved yet."]]);
  await leave();
  const back = await open(true);
  expect([back.box("guidelines").value, back.notes()]).toEqual(["Short.", ["Not saved yet."]]);
});

it("words put back during a save stay when reading what was saved fails", async () => {
  const { s, done } = await saving();
  s.type("guidelines", "Short.");
  refuse = "get_settings";
  await done();
  refuse = null;
  await s.press("Save", s.box("plow_home").closest("section")!);
  expect([s.box("guidelines").value, s.notes()]).toEqual(["Short.", ["Not saved yet."]]);
});

it("Discard while a save is under way brings back the old words, which the save doesn't replace", async () => {
  const { s, done } = await saving();
  await s.press("Discard", s.el.querySelector(".unsaved:not([hidden])")!);
  await done();
  expect([s.box("guidelines").value.trim(), s.notes()]).toEqual(["Short.", ["Not saved yet."]]);
});

it("words put back during a save stay when Settings is left, or left and opened again, before it lands", async () => {
  for (const reopens of [false, true]) {
    data.guidelines = "Short.\n";
    const { s, done } = await saving();
    s.type("guidelines", "Short.");
    await leave();
    const again = reopens ? await open() : null;
    await done();
    if (again) expect([again.box("guidelines").value, again.notes()]).toEqual(["Short.", ["Not saved yet."]]);
    await leave();
    const back = await open();
    expect([back.box("guidelines").value, back.notes()]).toEqual(["Short.", ["Not saved yet."]]);
    await leave();
    store.clear();
    vi.resetModules();
  }
});

it("a save that lands after Settings was left leaves the words typed since alone", async () => {
  const { done } = await saving();
  await leave();
  const newer = { guidelines: "Newer.", "autonomy-instructions": "Mine", "Write, row 1": "Someone" };
  const again = await open();
  for (const [name, words] of Object.entries(newer)) again.type(name, words);
  await leave();
  await done();
  const back = await open(true);
  for (const [name, words] of Object.entries(newer)) expect(back.box(name).value, name).toBe(words);
});

it("an autonomy save or an account added after Settings was left leaves the words typed since alone", async () => {
  const s = await open();
  let done!: () => void;
  const gate = new Promise<void>((r) => (done = r));
  const base = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) => { if (cmd === "set_autonomy_instructions" || cmd === "account_add") await gate; return base(cmd, args); });
  s.type("autonomy-instructions", "First");
  s.type("Account name", "Work");
  await s.press("Save autonomy");
  await s.press("Add account", s.el.querySelector(".accounts")!);
  await leave();
  const again = await open();
  again.type("autonomy-instructions", "Second");
  again.type("Account name", "Home");
  await leave();
  done();
  await settle();
  call.mockImplementation(base);
  const back = await open(true);
  expect([back.box("autonomy-instructions").value, back.box("Account name").value]).toEqual(["Second", "Home"]);
});

it("an update accepted before Settings was left leaves the words typed since alone, and shows in one opened since", async () => {
  data.updates = [{ id: "s1#1", scan: "s1", target: "Instructions for new agents", replace: null, text: "Added.", why: "", source: "", state: "pending" }];
  for (const types of [true, false]) {
    data.instructions = "Be kind.\n";
    const s = await open();
    let done!: () => void;
    const gate = new Promise<void>((r) => (done = r));
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, args) => { if (cmd === "instruction_update_accept") await gate; return base(cmd, args); });
    // Words left in the old screen, so that it would say they are unsaved.
    s.type("instructions", "Older");
    s.el.querySelector<HTMLButtonElement>('button[aria-label="Accept update 1"]')!.click();
    if (!types) s.type("instructions", "Be kind.");
    await leave();
    const again = await open();
    if (types) for (const name of ["instructions", "Write, row 1"]) again.type(name, "Newer");
    if (types) await leave();
    done();
    await settle();
    call.mockImplementation(base);
    if (!types) expect(again.box("instructions").value).toBe("Be kind. Added.");
    await leave();
    const back = await open(true);
    if (types) expect([back.box("instructions").value, back.box("Write, row 1").value]).toEqual(["Newer", "Newer"]);
    await leave();
    store.clear();
    vi.resetModules();
  }
});

it("an accepted update read back after Settings was left leaves the words typed since alone", async () => {
  data.updates = [{ id: "s1#1", scan: "s1", target: "Instructions for new agents", replace: null, text: "Added.", why: "", source: "", state: "pending" }];
  const s = await open();
  let done!: () => void;
  const gate = new Promise<void>((r) => (done = r));
  const base = call.getMockImplementation()!;
  let held = false;
  call.mockImplementation(async (cmd, args) => {
    if (cmd === "get_settings" && !held) {
      held = true;
      await gate;
    }
    return base(cmd, args);
  });
  s.el.querySelector<HTMLButtonElement>('button[aria-label="Accept update 1"]')!.click();
  await settle();
  expect(held).toBe(true);
  await leave();
  (await open()).type("instructions", "Newer");
  await leave();
  done();
  await settle();
  call.mockImplementation(base);
  expect((await open(true)).box("instructions").value).toBe("Newer");
});

it("a box saved here follows what is saved elsewhere afterwards", async () => {
  const { s, done } = await saving();
  await done();
  data.guidelines = "From elsewhere.";
  await s.press("Save", s.box("plow_home").closest("section")!);
  expect([s.box("guidelines").value, s.notes()]).toEqual(["From elsewhere.", []]);
});

it("a read that comes back late doesn't bring back older words", async () => {
  const s = await open();
  const base = call.getMockImplementation()!;
  let late!: () => void;
  const gate = new Promise<void>((r) => (late = r));
  call.mockImplementationOnce(base).mockImplementationOnce(async (cmd, args) => { const read = await base(cmd, args); await gate; return read; });
  const plow = s.box("plow_home").closest("section")!;
  await s.press("Save", plow);
  data.guidelines = "Newer.";
  await s.press("Save", plow);
  late();
  await settle();
  expect([s.box("guidelines").value, s.notes()]).toEqual(["Newer.", []]);
});

it("saves the wording of a level the slider isn't on, which the note names", async () => {
  const s = await open();
  s.type("How autonomous should Yoke be?", "4");
  s.type("autonomy-instructions", "Go for it.");
  await leave();
  const back = await open();
  expect([back.box("autonomy-instructions").value, back.notes()]).toEqual(["At teammate", ["Agent instructions not saved yet at YOLO."]]);
  await back.press("Save autonomy");
  expect(call).toHaveBeenCalledWith("set_autonomy_instructions", { level: "yolo", text: "Go for it." });
  expect(call.mock.calls.find(([cmd]) => cmd === "set_risk_levels")![1]).toMatchObject({ definitions: { autonomy: "teammate" } });
  expect([back.notes(), store.has("yoke.settings-drafts")]).toEqual([[], false]);
});

it("Discard brings back what is saved, an emptied box included", async () => {
  const s = await open();
  s.type("guidelines", "");
  s.type("Write, row 1", "Someone");
  s.type("autonomy-instructions", "Mine");
  await leave();
  const back = await open();
  expect(back.box("guidelines").value).toBe("");
  for (const note of [...back.el.querySelectorAll<HTMLElement>(".unsaved:not([hidden])")]) await back.press("Discard", note);
  expect([back.box("guidelines").value, back.box("Write, row 1").value, back.box("autonomy-instructions").value]).toEqual(["Short.\n", "DROdio", "At teammate"]);
  expect([back.notes(), store.has("yoke.settings-drafts")]).toEqual([[], false]);
});

it("a level typed back to what is saved keeps nothing, so a later wording shows", async () => {
  const s = await open();
  s.type("autonomy-instructions", "Mine");
  s.type("autonomy-instructions", "At teammate");
  expect(store.has("yoke.settings-drafts")).toBe(false);
  await leave();
  (data.autonomy_instructions as Data[])[2].text = "Newer";
  const back = await open(true);
  expect([back.box("autonomy-instructions").value, back.notes()]).toEqual(["Newer", []]);
});

it("levels that can't be read keep their unsaved wording through a save", async () => {
  const s = await open();
  s.type("autonomy-instructions", "Mine");
  await leave();
  const levels = data.autonomy_instructions;
  data.autonomy_instructions = [];
  await (await open(true)).press("Save autonomy");
  expect(call).toHaveBeenCalledWith("set_risk_levels", expect.anything());
  await leave();
  data.autonomy_instructions = levels;
  expect((await open(true)).box("autonomy-instructions").value).toBe("Mine");
});

it("a replacement without its Heard words says what it needs, and isn't lost", async () => {
  const s = await open();
  await s.press("Add replacement");
  expect(s.notes(), "a blank row is nothing to save").toEqual([]);
  s.type("Write, row 2", "Yoke");
  await leave();
  const back = await open();
  expect([back.box("Write, row 2").value, back.notes()]).toEqual(["Yoke", ["Not saved yet: a row needs its Heard words."]]);
  back.type("Heard, row 2", "Yolk");
  expect(back.notes()).toEqual(["Not saved yet."]);
  await back.press("Save", back.box("Heard, row 2").closest("section")!);
  expect(data.replacements).toEqual([{ heard: "Drodeo", write: "DROdio" }, { heard: "Yolk", write: "Yoke" }]);
  expect(back.notes()).toEqual([]);
});

it("a box nobody changed follows what is saved elsewhere, and a changed one doesn't", async () => {
  const s = await open();
  s.type("instructions", "Mine");
  data.guidelines = "From elsewhere.";
  data.instructions = "From elsewhere.";
  await s.press("Save", s.box("plow_home").closest("section")!);
  expect([s.box("guidelines").value, s.box("instructions").value, s.notes()]).toEqual(["From elsewhere.", "Mine", ["Not saved yet."]]);
});

it("opens as usual when what was kept can't be read", async () => {
  for (const bad of ["not json", "[]", "null", '{"guidelines":3,"replacements":"[{}]"}']) {
    store.set("yoke.settings-drafts", bad);
    const s = await open(true);
    expect([s.box("guidelines").value, s.box("Write, row 1").value], bad).toEqual(["Short.\n", "DROdio"]);
    await leave();
  }
});
