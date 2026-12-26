import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { admittedOwner, guestShutOut, isGuestIn } from "../role";
import { canJump, intro, jumping, jumpLine, meta, type MergeQueue, type Queued } from "./mergeQueueLogic";

/** How often the open tab asks, and how often while a move is on its way. */
const EVERY = 5_000, EVERY_MOVING = 1_500;

type State = { value?: MergeQueue; got: number; asked: number; asking: boolean; acting?: number; turn: number; error?: string; actError?: string; timer?: ReturnType<typeof setInterval> };
const projects = new Map<string, State>();

const why = (e: unknown) => (e as { message?: string } | null)?.message || "Couldn't read the merge queue. Try again.";

function take(state: State, value: MergeQueue) {
  state.value = value;
  state.got = Date.now();
  state.error = undefined;
}

async function look(id: string, state: State) {
  if (state.asking || state.acting !== undefined) return;
  state.asking = true;
  state.asked = Date.now();
  const { turn } = state;
  const before = JSON.stringify([state.value, state.error]);
  try {
    const value = await call<MergeQueue>("merge_queue", { id });
    // Asked before a press: its answer doesn't know of it.
    if (turn === state.turn) take(state, value);
  } catch (e) {
    if (turn === state.turn) state.error = why(e);
  } finally { state.asking = false; }
  if (JSON.stringify([state.value, state.error]) !== before) render();
}

async function act(id: string, state: State, cmd: "merge_queue_jump" | "merge_queue_undo", pr: number) {
  if (state.acting !== undefined) return;
  state.acting = pr;
  state.turn++;
  state.actError = undefined;
  render();
  try { take(state, await call<MergeQueue>(cmd, { id, pr })); }
  catch (e) { state.actError = why(e); }
  finally { state.acting = undefined; render(); }
}

const left = (state: State) => Math.max(0, (state.value?.jump?.left_ms ?? 0) - (Date.now() - state.got));

function watch(id: string, state: State) {
  if (state.timer) return;
  state.timer = setInterval(() => {
    if (!document.querySelector(`[data-merge-queue="${CSS.escape(id)}"]`)) {
      clearInterval(state.timer);
      state.timer = undefined;
      return;
    }
    const moving = jumping(state.value?.jump ?? null);
    // A second Yoke hasn't answered for is still a second less to undo in.
    if (state.value?.jump?.step === "waiting") render();
    if (Date.now() - state.asked >= (moving ? EVERY_MOVING : EVERY)) void look(id, state);
  }, 1000);
}

function stateOf(id: string): State {
  let state = projects.get(id);
  if (!state) projects.set(id, state = { got: 0, asked: 0, asking: false, turn: 0 });
  // The tab was opened, or opened again.
  if (!state.timer) {
    const current = state;
    watch(id, current);
    queueMicrotask(() => void look(id, current));
  }
  return state;
}

/** The numbers in project `id`'s queue as last read, which the open pull requests leave out. */
export const queuedNumbers = (id: string) => new Set((projects.get(id)?.value?.queue ?? []).map(q => q.number));

function row(id: string, state: State, queue: Queued[], i: number, mayJump: boolean) {
  const pull = queue[i], jump = state.value!.jump;
  const repo = state.value!.repository;
  const words = `#${pull.number} ${pull.title}`;
  let title: HTMLElement = h("span", { class: "deploy-queue-name" }, words);
  if (repo) {
    const url = `https://github.com/${repo}/pull/${pull.number}`;
    title = h("a", { href: url }, words);
    title.addEventListener("click", e => {
      e.preventDefault();
      void call("open_url", { url }).catch(() => {});
    });
  }
  const said = jump?.number === pull.number ? jumpLine(jump, queue, Date.now(), left(state)) : null;
  let press: HTMLButtonElement | null = null;
  if (mayJump && said?.undo) {
    press = focusKeyed(button("Undo", () => void act(id, state, "merge_queue_undo", pull.number), "btn"), `queue-${pull.number}`);
    press.setAttribute("aria-label", `Undo moving #${pull.number} to the front`);
  } else if (mayJump && canJump(queue, i) && !(jumping(jump) && jump!.number === pull.number)) {
    press = focusKeyed(button("Jump queue", () => void act(id, state, "merge_queue_jump", pull.number), "btn"), `queue-${pull.number}`);
    press.setAttribute("aria-label", `Jump queue: move #${pull.number} to the front`);
    // The one just pressed stays enabled, so the keyboard isn't sent off it; `act` takes one press at a time.
    press.disabled = jumping(jump) || (state.acting !== undefined && state.acting !== pull.number);
    if (jumping(jump)) press.title = `#${jump!.number} is moving to the front first`;
  }
  return h("li", { "data-queued": String(pull.number) },
    h("span", { class: "deploy-queue-place" }, String(pull.place)),
    h("div", { class: "deploy-queue-what" }, title,
      h("span", { class: "deploy-pull-meta" }, ...meta(queue, i).map(m => h("span", {}, m))),
      // Not read out each second while it counts down.
      said ? h("p", said.undo ? { class: "deploy-queue-said" } : { class: "deploy-queue-said", role: "status" }, said.text) : null),
    press);
}

/** The project's merge queue; on the Mac that has the project, nothing when its repository has none. */
export function mergeQueueSection(id: string): HTMLElement {
  const guest = isGuestIn(id);
  const section = (...body: (Node | null)[]) => h("section", { class: "deploy-pulls deploy-queue", "aria-label": "Merge queue", "data-merge-queue": id }, ...body);
  if (guestShutOut(id)) return section();
  const state = stateOf(id), value = state.value;
  const heading = h("h3", {}, "Merge queue");
  const alert = (text: string) => h("p", { role: "alert" }, text);
  if (!value) return state.error ? section(heading, alert(state.error)) : guest ? section(heading, h("p", { role: "status" }, "Reading the merge queue…")) : section();
  if (value.absent) return guest ? section(heading, h("p", {}, "This project has no merge queue.")) : section();
  const queue = value.queue;
  if (!queue) return section(heading, value.failed ? alert("Couldn't read the merge queue. Yoke keeps trying while this is open.")
    : h("p", { role: "status" }, "Reading the merge queue…"));
  const mayJump = !guest || !!admittedOwner(id);
  const jump = value.jump;
  const gone = jump && !queue.some(q => q.number === jump.number) ? jumpLine(jump, queue, Date.now(), left(state)) : null;
  return section(heading,
    h("p", { class: "deploy-queue-intro" }, intro(queue.length)),
    state.error || value.failed ? alert(`${state.error ?? "Couldn't read the merge queue just now."} This is how it was when last read.`) : null,
    state.actError ? alert(state.actError) : null,
    gone ? h("p", { class: "deploy-queue-said", role: "status" }, gone.text) : null,
    queue.length ? h("ul", {}, ...queue.map((_, i) => row(id, state, queue, i, mayJump))) : null);
}
