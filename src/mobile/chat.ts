// One project's chat on the phone. Its element is kept across redraws, so typing, the keyboard and
// the scroll stay where they are while the Mac's messages come in.

import { button, h, mount } from "../dom";
import { afterCommand, chatLines, newPending, pendingLine, stillPending, type Line, type Pending } from "./chatLogic";
import { clipFacts, clipNoun, type Clip, type Clips } from "./clip";
import { createNote, noteClock, type Kept, type Recorder } from "./note";
import { phoneMarkdown } from "./phoneMarkdown";
import { prepareSpeech } from "../speech/prepare";
import { createTalk, type TalkView, type Voice } from "./talk";
import { linkLine, type Link } from "./shellLogic";
import { canStop, type CommandState } from "./stopLogic";

export interface ChatDeps {
  /** Hands the message to the app core, which returns its id for it. */
  send(project: string, text: string, clip?: Clip): Promise<string>;
  clips: Clips;
  /** Takes one back; false once it has left the phone. */
  withdraw(id: string): Promise<boolean>;
  read(id: string): Promise<CommandState | null>;
  back(): void;
  voice: Voice;
  recorder: Recorder;
}

export interface ChatState {
  project: { id: string; name: string };
  events: unknown[];
  link: Link;
  /** The header's Stop button and the bar its question shows in. */
  stop: { button: HTMLElement[]; bar: HTMLElement | null };
}

export interface Chat {
  el: HTMLElement;
  update(s: ChatState): void;
  /** Just put on the page: its sizes can be read now. */
  shown(): void;
  /** Off the page, or the app is: nothing listens or speaks. */
  left(): void;
  /** The app core reported on a command. */
  command(id: string, c: CommandState | null): void;
  /** The phone left its Mac: what was on its way there is gone. */
  forget(): void;
  /** Someone else is signed in, or no one: every video, voice note and word that hasn't left the phone is gone. */
  forgetVideos(): void;
  /** Ask the core about every message on its way: events can be missed while the page sleeps. */
  refresh(): void;
}

/** How close to the end the list still follows new messages, in pixels. */
const NEAR_END = 80;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function createChat(deps: ChatDeps): Chat {
  let s: ChatState | null = null;
  let pending: Pending[] = [];
  let count = 0;
  const drafts = new Map<string, string>();
  /** Projects whose text box holds words that were heard but cut off, which only a tap sends. */
  const unsure = new Set<string>();
  /** Each project's video or voice note, added and not sent yet. */
  const clips = new Map<string, Clip>();
  /** What stopped a voice note that waits there, when the person didn't. */
  const stopped = new WeakMap<Clip, string>();
  /** The projects whose video is being recorded, picked or made smaller, and which try it is. */
  const picking = new Map<string, number>();
  const clipProblems = new Map<string, string>();
  let picks = 0;
  const drawn = new Map<string, { sig: string; el: HTMLElement }>();

  const head = h("header", { class: "phone-head chat-head" });
  const list = h("ol", { class: "chat-lines", "aria-label": "Messages" });
  const page = h("main", { class: "phone-page chat-page" }, list);
  const box = h("textarea", { class: "chat-box", rows: "1", "aria-label": "Message", placeholder: "Message" });
  const sendButton = button("Send", send, "chat-send");
  // A tap on Send keeps the text box's focus, so the keyboard stays up. Not on pointerdown: WebKit then drops the tap.
  sendButton.addEventListener("mousedown", (e) => e.preventDefault());
  const holdButton = h("button", { type: "button", class: "chat-talk" }, "Push to Talk");
  const speakButton = button("Speak", () => talk.toggleSpeak(), "chat-talk");
  const clipButton = button("Video", () => void addClip(), "chat-clip-add");
  const clipView = h("div", { class: "chat-clip" });
  const heard = h("div", { class: "chat-heard", role: "status" });
  const recordButton = button("Record", () => { clipProblems.delete(s?.project.id ?? ""); drawClip(); note.start(); }, "chat-record");
  const noteTime = h("p", { class: "chat-note-time", role: "timer" });
  const noteWords = h("p", { class: "chat-note-words" });
  const noteStop = button("Stop and send", () => note.stop(), "chat-note-stop");
  noteStop.disabled = true;
  const noteHold = button("Stop, don't send yet", () => note.hold(), "chat-note-hold");
  const noteView = h("div", { class: "chat-note", role: "group", "aria-label": "Voice note" }, noteTime, noteWords, noteStop, noteHold);
  const composer = h("div", { class: "chat-composer" }, heard, clipView, box, h("div", { class: "chat-buttons" }, sendButton, holdButton, speakButton, clipButton), recordButton, noteView);
  const el = h("div", { class: "phone chat" }, head, page, composer);

  const talk = createTalk({ voice: deps.voice, place: () => s?.project.id ?? "", send: sendSpoken, keep: keepSpoken, changed: drawTalk });
  const note = createNote({ recorder: deps.recorder, place: () => s?.project.id ?? "", send: sendNote, keep: keepNote, remove: deps.clips.drop, problem: clipProblem, changed: drawNote });
  /** Agents' messages already here, or already read, while this chat is open. */
  let known = new Set<string>();

  // The finger owns the hold wherever it slides, so letting go is always heard.
  holdButton.addEventListener("pointerdown", (e) => {
    if (holdButton.disabled || e.button !== 0) return;
    holdButton.setPointerCapture(e.pointerId);
    talk.holdStart();
  });
  holdButton.addEventListener("pointerup", () => talk.holdEnd());
  holdButton.addEventListener("pointercancel", () => talk.holdCancel());
  // A long press would otherwise select the label or open a menu, which ends the hold.
  holdButton.addEventListener("contextmenu", (e) => e.preventDefault());
  for (const b of [holdButton, speakButton]) b.addEventListener("mousedown", (e) => e.preventDefault());

  /** What was typed in `project`'s text box, with `words` after it. */
  const withDraft = (project: string, words: string) => `${drafts.get(project)?.trim() ?? ""} ${words}`.trim();

  function setDraft(project: string, text: string) {
    drafts.set(project, text);
    if (s?.project.id !== project) return;
    box.value = text;
    fit();
  }

  /** What was said goes after what was typed, as one message; words cut off earlier stay behind. */
  function sendSpoken(project: string, words: string) {
    const text = unsure.has(project) ? words : withDraft(project, words);
    if (!unsure.has(project)) setDraft(project, "");
    // A voice note that waits has words of its own, and goes only when the person sends it.
    dispatch(project, text, clips.get(project)?.sound ? undefined : takeClip(project));
    if (s?.project.id === project) toEnd();
  }

  function keepSpoken(project: string, words: string) {
    setDraft(project, withDraft(project, words));
    unsure.add(project);
  }

  /** Its words go after what was typed, as spoken ones do. */
  function sendNote(project: string, { text, interrupted: _i, full: _f, ...clip }: Kept) {
    const said = text.trim() || "(This iPhone made no words of it: the recording has them.)";
    const words = unsure.has(project) ? said : withDraft(project, said);
    if (!unsure.has(project)) setDraft(project, "");
    dispatch(project, words, clip);
    if (s?.project.id === project) toEnd();
  }

  function keepNote(project: string, { text, interrupted: _i, full: _f, ...clip }: Kept, why?: string) {
    clips.set(project, clip);
    if (why) stopped.set(clip, why);
    if (text.trim()) keepSpoken(project, text.trim());
    drawClip();
  }

  function clipProblem(project: string, text: string) {
    clipProblems.set(project, text);
    drawClip();
  }

  function drawNote() {
    const v = note.view();
    const was = composer.classList.contains("noting");
    composer.classList.toggle("noting", v.phase !== "idle");
    if (v.phase === "idle") {
      if (was) recordButton.focus({ preventScroll: true });
      return fit();
    }
    const time = noteClock(v.ms);
    if (v.phase === "recording" && noteTime.textContent !== time) noteTime.textContent = time;
    if (v.phase === "starting") noteTime.textContent = "0:00";
    const words = v.phase === "starting" ? "Starting the microphone…" : v.phase === "finishing" ? "Getting it ready…" : v.words || "Recording. Say what you see or think.";
    if (noteWords.textContent !== words) {
      noteWords.textContent = words;
      noteWords.scrollTop = noteWords.scrollHeight;
    }
    const ready = noteStop.disabled && v.phase === "recording";
    noteStop.disabled = v.phase !== "recording";
    noteHold.disabled = v.phase === "finishing";
    if (ready && document.activeElement !== noteHold) noteStop.focus({ preventScroll: true });
  }

  async function addClip() {
    if (!s || clipButton.disabled) return;
    const project = s.project.id;
    const mine = ++picks;
    picking.set(project, mine);
    clipProblems.delete(project);
    drawClip();
    const over = () => picking.get(project) !== mine;
    try {
      const clip = await deps.clips.pick();
      if (clip && over()) deps.clips.drop(clip);
      else if (clip) clips.set(project, clip);
    } catch (e) {
      if (!over()) clipProblems.set(project, (typeof e === "string" && e) || "That video couldn't be added. Try again.");
    }
    if (!over()) picking.delete(project);
    drawClip();
  }

  /** The video goes with the message about to be sent. */
  function takeClip(project: string): Clip | undefined {
    const clip = clips.get(project);
    clips.delete(project);
    drawClip();
    return clip;
  }

  /** Every video and voice note on the phone goes, one being recorded too, with the messages `gone`
   *  picks and every unsent word: which of them came from a note isn't known. */
  function forgetClips(gone: (p: Pending) => boolean) {
    note.drop();
    // First: it puts what it was hearing in the text box.
    talk.off();
    drafts.clear();
    unsure.clear();
    box.value = "";
    for (const p of pending) if (gone(p) && p.clip && p.id && p.state !== "failed") void deps.withdraw(p.id).catch(() => {});
    pending = pending.filter((p) => !gone(p));
    clips.clear();
    // One still being made ready is dropped when it comes.
    picking.clear();
    clipProblems.clear();
    deps.clips.forget();
    drawClip();
    drawLines();
  }

  function drawClip() {
    const project = s?.project.id ?? "";
    const clip = clips.get(project);
    const problem = clipProblems.get(project);
    clipView.replaceChildren(
      ...(clip
        ? [
            ...(clip.poster ? [h("img", { src: clip.poster, alt: "" })] : []),
            h("p", {}, h("strong", {}, `${clipNoun(clip)} · ${clipFacts(clip)}`), h("span", {}, clipHint(clip))),
            button("Remove", () => { const gone = takeClip(project); if (gone) deps.clips.drop(gone); }),
          ]
        : picking.has(project) ? [h("p", { role: "status" }, "Getting the video ready…")]
        : problem ? [h("p", { role: "status", class: "problem" }, problem)]
        : []),
    );
    fit();
  }

  const clipHint = (clip: Clip) =>
    !clip.sound ? "Say what to do with it, then send. It's saved to the project's Library."
    : `${stopped.get(clip) ?? "Not sent yet."} Send it, or remove it.`;

  function drawTalk() {
    const v = talk.view();
    holdButton.classList.toggle("on", !v.speak && v.phase !== "idle");
    speakButton.classList.toggle("on", v.speak);
    speakButton.setAttribute("aria-pressed", String(v.speak));
    const line = talkLine(v);
    heard.classList.toggle("problem", !!v.problem);
    if (heard.textContent !== line) heard.textContent = line;
    fit();
  }

  /** Read an agent's messages that came since the last look. */
  function readNew(lines: Line[]) {
    for (const l of lines) {
      if (!l.agent || known.has(l.key)) continue;
      known.add(l.key);
      if (talk.view().speak) talk.reply(spoken(l.text));
    }
  }

  box.addEventListener("input", () => {
    if (s) {
      drafts.set(s.project.id, box.value);
      if (!box.value.trim()) unsure.delete(s.project.id);
    }
    fit();
  });

  function fit() {
    box.style.height = "auto";
    if (box.scrollHeight) box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
    const can = !!s && canStop(s.link);
    // What is typed goes with the spoken words on their way: it isn't added to, or sent apart from them.
    box.readOnly = !!s && talk.sending() === s.project.id;
    const project = s?.project.id ?? "";
    // Nothing goes while its video is still being made ready: it would go without it.
    const waits = picking.has(project);
    sendButton.disabled = !can || waits || box.readOnly || (!box.value.trim() && !clips.has(project));
    holdButton.disabled = speakButton.disabled = !can || waits;
    // The camera and Push to Talk both need the microphone.
    clipButton.disabled = recordButton.disabled = !can || waits || clips.has(project) || talk.view().speak || talk.view().phase !== "idle";
  }

  function send() {
    if (!s || sendButton.disabled) return;
    const text = box.value.trim();
    box.value = "";
    drafts.delete(s.project.id);
    unsure.delete(s.project.id);
    dispatch(s.project.id, text, takeClip(s.project.id));
    fit();
    toEnd();
  }

  function dispatch(project: string, words: string, clip?: Clip) {
    const p = newPending(++count, project, words, s?.project.id === project ? s.events : [], clip);
    dispatchPending(p);
  }

  function dispatchPending(p: Pending) {
    pending.push(p);
    drawLines();
    (p.clip ? deps.send(p.project, p.text, p.clip) : deps.send(p.project, p.text)).then(
      (id) => {
        // Forgotten while it was handed over.
        if (!pending.some((q) => q.n === p.n)) return void deps.withdraw(id).catch(() => {});
        change(p.n, (q) => ({ ...q, id, state: "queued" }));
        // The Mac may have answered before the id came back.
        refreshOne(id);
      },
      (e) => change(p.n, (q) => ({ ...q, state: "failed", error: `Not sent. ${typeof e === "string" ? e : "Try again."}` })),
    );
  }

  function change(n: number, f: (p: Pending) => Pending | null) {
    pending = pending.flatMap((p) => {
      if (p.n !== n) return p;
      const now = f(p);
      // The Mac has it, or the person took it back; a failed one keeps its video for Try again.
      if (p.clip && p.state !== "delivered" && (!now || now.state === "delivered")) deps.clips.drop(p.clip);
      return now ?? [];
    });
    drawLines();
  }

  function command(id: string, c: CommandState | null) {
    const p = pending.find((p) => p.id === id);
    if (p) change(p.n, (q) => afterCommand(q, c));
  }

  function refreshOne(id: string) {
    deps.read(id).then((c) => command(id, c), () => {});
  }

  async function takeBack(p: Pending) {
    const gone = await deps.withdraw(p.id!).catch(() => false);
    if (gone) change(p.n, () => null);
    else refreshOne(p.id!);
  }

  /** The newest message was in view when the list last moved. The keyboard, or a taller text box,
   *  shrinks the list without scrolling it: whoever was at the end stays there. */
  let following = true;
  let height = 0;
  page.addEventListener("scroll", () => {
    // Scrolled before the list changed size, told after: it says nothing about where the person is.
    if (page.clientHeight !== height) return;
    following = nearEnd();
  });
  new ResizeObserver(() => {
    height = page.clientHeight;
    if (following) toEnd();
    // A list that grew can have brought the newest message into view.
    else following = nearEnd();
  }).observe(page);
  function nearEnd() {
    return page.scrollHeight - page.scrollTop - page.clientHeight < NEAR_END;
  }
  function toEnd() {
    following = true;
    page.scrollTop = page.scrollHeight;
  }

  /** The element for `key`, made again only when what it shows changed. */
  function kept(key: string, sig: string, make: () => HTMLElement): HTMLElement {
    const had = drawn.get(key);
    if (had?.sig === sig) return had.el;
    const made = make();
    drawn.set(key, { sig, el: made });
    return made;
  }

  function drawLines() {
    if (!s) return;
    pending = stillPending(pending, s.project.id, s.events);
    const mac = "mac" in s.link ? s.link.mac : "your Mac";
    const there = s.link.kind === "connected";
    const lines = chatLines(s.events);
    const waiting = pending.filter((p) => p.project === s!.project.id);
    const rows = [
      ...lines.map((l) => kept(l.key, JSON.stringify(l), () => lineRow(l))),
      ...waiting.map((p) => kept(`pending|${p.n}`, `${p.state}|${p.percent}|${p.error}|${mac}|${there}`, () => pendingRow(p, mac, there))),
    ];
    const live = new Set(rows);
    for (const [k, v] of drawn) if (!live.has(v.el)) drawn.delete(k);
    mount(list, rows.length ? rows : [h("li", { class: "chat-none" }, `No messages yet. Write to ${s.project.name} below.`)]);
    if (following) toEnd();
    readNew(lines);
  }

  function retry(p: Pending) {
    pending = pending.filter((q) => q.n !== p.n);
    dispatchPending({ ...newPending(++count, p.project, p.text, s?.project.id === p.project ? s.events : []), clip: p.clip });
  }

  function pendingRow(p: Pending, mac: string, there: boolean): HTMLElement {
    const actions =
      p.state === "queued" || p.state === "uploading" ? [button("Don't send", () => void takeBack(p))]
      : p.state === "failed" ? [
          button("Try again", () => retry(p)),
          button("Remove", () => change(p.n, () => null)),
        ]
      : [];
    return h(
      "li",
      { class: p.state === "failed" ? "line mine failed" : "line mine pending" },
      h("div", { class: "bubble" }, phoneMarkdown(p.text)),
      h("div", { class: "line-state", role: "status" }, pendingLine(p, mac, there), ...actions),
    );
  }

  return {
    el,
    shown() {
      fit();
      toEnd();
    },
    left() {
      talk.off();
      note.off();
    },
    command,
    forget: () => forgetClips(() => true),
    forgetVideos: () => forgetClips((p) => !!p.clip && ["sending", "queued", "uploading", "failed"].includes(p.state)),
    refresh: () => pending.forEach((p) => p.id && refreshOne(p.id)),
    update(next) {
      const opened = s?.project.id !== next.project.id;
      if (opened) {
        talk.off();
        note.off();
      }
      s = next;
      head.replaceChildren(
        h("div", { class: "head-row" }, button("Projects", deps.back, "chat-back"), h("h1", {}, next.project.name), ...next.stop.button),
        h("p", { class: `link ${next.link.kind}` }, linkLine(next.link)),
        ...(next.stop.bar ? [next.stop.bar] : []),
      );
      if (opened) {
        drawn.clear();
        known = new Set(chatLines(next.events).map((l) => l.key));
        box.value = drafts.get(next.project.id) ?? "";
      }
      if (opened) drawClip();
      drawLines();
      fit();
      if (opened) toEnd();
    },
  };
}

/** What the bar over the text box says; empty while there is nothing to say. */
function talkLine(v: TalkView): string {
  if (v.problem) return v.problem;
  switch (v.phase) {
    case "idle":
      return "";
    case "starting":
      return "Starting the microphone…";
    case "listening":
      return v.words || (v.speak ? "Listening. Pause to send." : "Listening. Let go to send.");
    case "finishing":
      return v.words || "Listening…";
    case "reading":
      return "Reading the reply aloud…";
  }
}

/** A message in the pieces it is read aloud in, without its links' addresses. */
function spoken(text: string): string[] {
  const el = phoneMarkdown(text);
  el.querySelectorAll(".md-href").forEach((x) => x.remove());
  return prepareSpeech(el).map((p) => p.naturalText ?? p.text);
}

function lineRow(l: Line): HTMLElement {
  return h(
    "li",
    { class: `line${l.mine ? " mine" : ""}${l.agent ? " agent" : ""}` },
    h("div", { class: "line-who" }, h("span", { class: "who" }, l.who), h("time", {}, clock(l.at))),
    h("div", { class: "bubble" }, phoneMarkdown(l.text)),
    l.cancelled ? h("div", { class: "line-state" }, "Cancelled") : null,
  );
}
