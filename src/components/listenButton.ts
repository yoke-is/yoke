// The Listen button on replies, and the window's one read-aloud player behind it. Read-aloud is
// part of AI Enabled: no button shows while it is known to be off, and nothing is read until
// the reply's charge succeeds.
import { listen } from "@tauri-apps/api/event";
import { Square, Volume2, type IconNode } from "lucide";
import { call, render } from "../app";
import { AI_STATUS_CHANGED, type AiStatus } from "../aiSettings";
import { chargeMeter, macSpeaker } from "../speech/macSpeaker";
import { ensureVoices } from "../voices";
import { createPlayer, IDLE, type Player, type PlayerState, type Voice } from "../speech/player";
import { readAloudOffered } from "../speech/speaker";
import { onStop } from "../stopSignal";

/** Undefined until first read; null when it couldn't be read. */
let status: AiStatus | null | undefined;
let reading: Promise<boolean> | null = null;
/** Counts reads, so only the newest one's answer is kept. */
let reads = 0;
let player: Player | null = null;
/** Each button's reply body, held only as long as the button is. */
const bodies = new WeakMap<HTMLElement, () => Element | null>();
/** Replies pressed whose reading hasn't started yet, so a double press charges once. */
const pending = new Set<string>();
/** One live region for read-aloud notices: a status element inserted already filled is often
 *  not announced, and each reply's notice is redrawn with the chat. */
let announcer: HTMLElement | null = null;
let announced: string | null = null;

/** Every status read's answer, for controls gated on it. */
const statusListeners = new Set<(s: AiStatus | null) => void>();
export function onAiStatus(fn: (s: AiStatus | null) => void): () => void {
  statusListeners.add(fn);
  return () => void statusListeners.delete(fn);
}
/** The last AI Enabled status read: undefined before the first answer, null when unreadable. */
export const aiStatusNow = (): AiStatus | null | undefined => status;

/** The window's one read-aloud player. */
export function shared(): Player {
  if (player) return player;
  const p = createPlayer({ speaker: macSpeaker(call, listen), meter: chargeMeter(call) });
  p.bindKeys(document);
  onStop(() => p.stop());
  p.subscribe(redraw);
  p.subscribe(announce);
  return (player = p);
}

export { AI_STATUS_CHANGED };
// A change in Settings needs a read made after it, not one already under way.
window.addEventListener(AI_STATUS_CHANGED, () => void readStatus(true));

/** Reads AI Enabled's status (joining a read under way unless `fresh`); turning it off stops any
 *  reading. */
export function readStatus(fresh = false): Promise<boolean> {
  if (reading && !fresh) return reading;
  const id = ++reads;
  const read: Promise<boolean> = call<AiStatus>("ai_status")
    .then((s) => s, () => null)
    .then((s) => {
      if (id !== reads) return reading ?? readAloudOffered(status);
      const was = readAloudOffered(status);
      status = s;
      reading = null;
      const now = readAloudOffered(status);
      // Before the stop, so a control turned off by this status can say why.
      for (const fn of [...statusListeners]) fn(s);
      if (!now) player?.stop();
      if (was !== now) render();
      return now;
    });
  return (reading = read);
}

function announce(s: PlayerState) {
  if (s.notice === announced) return;
  announced = s.notice;
  if (!s.notice) return;
  if (!announcer?.isConnected) {
    announcer = document.createElement("div");
    announcer.className = "visually-hidden";
    announcer.setAttribute("role", "status");
    document.body.append(announcer);
  }
  announcer.textContent = s.notice;
}

const VOICES_WAIT_MS = 2000;

const playing = (s: PlayerState, key: string) => s.key === key && (s.status === "playing" || s.status === "charging");

/** A Lucide icon as a CSS mask image: the button draws it with one pseudo-element instead of an
 *  SVG per reply, which keeps a long thread's element count down. */
function maskUrl(node: IconNode): string {
  const parts = node.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${parts}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
document.documentElement.style.setProperty("--listen-icon", maskUrl(Volume2));
document.documentElement.style.setProperty("--listen-stop-icon", maskUrl(Square));

function draw(button: HTMLElement, s: PlayerState) {
  const key = button.dataset.listen!;
  const on = playing(s, key);
  button.setAttribute("aria-label", on ? "Stop" : "Listen");
  button.dataset.tip = on ? "Stop" : "Listen";
  button.title = on ? "Stop reading aloud" : "Read this reply aloud (uses your Mac's voice)";
  button.classList.toggle("on", on);
  // The notice exists only while there is one to show.
  const text = s.key === key && s.notice ? s.notice : "";
  const next = button.nextElementSibling;
  const shown = next?.classList.contains("listen-notice") ? next : null;
  if (!text) shown?.remove();
  else if (shown) shown.textContent = text;
  else {
    const notice = document.createElement("span");
    notice.className = "listen-notice";
    notice.textContent = text;
    button.after(notice);
  }
}

function redraw(s: PlayerState) {
  for (const button of document.querySelectorAll<HTMLElement>(".listen-button[data-listen]")) draw(button, s);
}

/** A Listen button reading `body()` (the reply's own text, without its header), or null while
 *  AI Enabled is known to be off. `key` names the reply. */
export function listenButton(key: string, body: () => Element | null, voice?: () => Voice): HTMLElement | null {
  if (status === undefined) void readStatus();
  if (!readAloudOffered(status)) return null;
  const button = document.createElement("button");
  bodies.set(button, body);
  button.type = "button";
  button.className = "listen-button";
  button.dataset.listen = key;
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const p = shared();
    if (playing(p.state, key)) {
      p.stop();
      return;
    }
    if (pending.has(key)) return;
    pending.add(key);
    // The agent's saved voice is read before each paragraph, so it is loaded before the first;
    // a load that hangs costs only the voice, after VOICES_WAIT_MS.
    const voicesReady = Promise.race([ensureVoices(), new Promise((r) => setTimeout(r, VOICES_WAIT_MS))]);
    void Promise.all([readStatus(), voicesReady])
      .then(([ok]) => {
        const root = bodies.get(button)?.();
        if (ok && root) return p.play(key, root, { voice });
      })
      .finally(() => pending.delete(key));
  });
  const state = (): PlayerState => player?.state ?? IDLE;
  draw(button, state());
  // The notice sits beside the button, which a render puts on the page only after this returns:
  // draw again once it is there, so a redraw keeps a refusal's notice.
  if (state().key === key && state().notice) {
    queueMicrotask(() => {
      if (button.isConnected) draw(button, state());
      else requestAnimationFrame(() => button.isConnected && draw(button, state()));
    });
  }
  return button;
}
