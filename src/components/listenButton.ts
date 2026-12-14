// The Listen button on replies, and the window's one read-aloud player behind it. Read-aloud is
// part of AI Enabled: without it on and credits active, no button shows and nothing is read.
import { listen } from "@tauri-apps/api/event";
import { Square, Volume2 } from "lucide";
import { call, render } from "../app";
import type { AiStatus } from "../aiSettings";
import { chargeMeter, macSpeaker } from "../speech/macSpeaker";
import { createPlayer, type Player, type PlayerState } from "../speech/player";
import { readAloudAvailable } from "../speech/speaker";
import { onStop } from "../stopSignal";
import { icon } from "./icons";

/** Undefined until first read; null when it couldn't be read (treated as off). */
let status: AiStatus | null | undefined;
let reading: Promise<boolean> | null = null;
let player: Player | null = null;
const bodies = new Map<string, () => Element | null>();

function shared(): Player {
  if (player) return player;
  const p = createPlayer({ speaker: macSpeaker(call, listen), meter: chargeMeter(call) });
  p.bindKeys(document);
  onStop(() => p.stop());
  p.subscribe(redraw);
  return (player = p);
}

/** Reads AI Enabled's status; turning it off stops any reading. */
function readStatus(): Promise<boolean> {
  return (reading ??= call<AiStatus>("ai_status")
    .then((s) => s, () => null)
    .then((s) => {
      const was = readAloudAvailable(status);
      status = s;
      reading = null;
      const now = readAloudAvailable(status);
      if (!now) player?.stop();
      if (was !== now) render();
      return now;
    }));
}

const playing = (s: PlayerState, key: string) => s.key === key && (s.status === "playing" || s.status === "charging");

function draw(wrap: HTMLElement, s: PlayerState) {
  const key = wrap.dataset.listen!;
  const button = wrap.querySelector("button")!;
  const on = playing(s, key);
  button.setAttribute("aria-label", on ? "Stop" : "Listen");
  button.dataset.tip = on ? "Stop" : "Listen";
  button.title = on ? "Stop reading aloud" : "Read this reply aloud (uses your Mac's voice)";
  button.classList.toggle("on", on);
  button.replaceChildren(icon(on ? Square : Volume2, 14));
  const notice = s.key === key && s.notice ? s.notice : "";
  wrap.querySelector(".listen-notice")!.textContent = notice;
}

function redraw(s: PlayerState) {
  for (const wrap of document.querySelectorAll<HTMLElement>(".listen[data-listen]")) draw(wrap, s);
}

/** A Listen button reading `body()` (the reply's own text, without its header), or null while
 *  read-aloud isn't available. `key` names the reply. */
export function listenButton(key: string, body: () => Element | null): HTMLElement | null {
  if (status === undefined) {
    void readStatus();
    return null;
  }
  if (!readAloudAvailable(status)) return null;
  bodies.set(key, body);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy listen-button";
  const wrap = document.createElement("span");
  wrap.className = "listen";
  wrap.dataset.listen = key;
  const notice = document.createElement("span");
  notice.className = "listen-notice";
  notice.setAttribute("role", "status");
  wrap.append(button, notice);
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const p = shared();
    if (playing(p.state, key)) {
      p.stop();
      return;
    }
    void readStatus().then((ok) => {
      const root = bodies.get(key)?.();
      if (ok && root) void p.play(key, root);
    });
  });
  draw(wrap, player?.state ?? { key: null, status: "idle", paragraphs: [], paragraph: 0, word: null, notice: null });
  return wrap;
}
