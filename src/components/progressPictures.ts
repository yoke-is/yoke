// "Latest pictures": the newest picture each agent saved of what it is building, newest first, read
// again while the panel is on screen. Agents save them with the script their tickets name
// (src-tauri/src/progress_pictures.rs); an invited Owner's come from the host's app. A glance shows work going the wrong way; the button under a
// picture opens that agent's live view, where a line typed goes to it, on the host's Mac only.
import "./progressPictures.css";
import { Images } from "lucide";
import { call, render, state } from "../app";
import { agents } from "../agents";
import { agentName, hasWork, kindOf } from "../agentLogic";
import { ago } from "../agoLogic";
import { button, focusKeyed, h } from "../dom";
import type { AgentState, Project, UiError } from "../logic";
import { SOON } from "../renderSoon";
import { callOwner, isGuestIn } from "../role";
import { openAgentPanel } from "./agentPanel";
import { agentPill, pillWords } from "./agentReference";
import { agentWork, taskPill } from "./agentsPanel";
import { openViewer } from "./attachmentViewer";
import { openLive } from "./liveView";
import { startPoll, stopPoll } from "./previewPoll";
import { otherMacs } from "./remoteAgents";
import { sidePanel } from "./sidePanel";

export const PICTURES_MS = 15_000;

/** `size` holds the picture's place while a redraw loads it again, or the panel would lose its scroll. */
interface Picture { stamp: string; at: number; words: string; image: string; size: { width: string; height: string } | null }
interface Read { agent: string; stamp: string; at: number; new: { words: string; image: string } | null }

/** Project (this one, or another of the person's Macs) → agent → its newest picture. */
const pictures = new Map<string, Map<string, Picture>>();
/** Projects whose last read failed, with why where the host's app said. */
const failed = new Map<string, string | null>();
const reading = new Set<string>();
/** Each project's agents when they could last be listed. */
const rosters = new Map<string, AgentState[]>();
let drawn: { project: string; panel: HTMLElement; body: HTMLElement } | null = null;

/** Every project whose agents `p`'s agents panel lists: its own, then those on the person's other Macs. */
const listed = (p: Project): Project[] => [p, ...otherMacs(p)];

/** `id`'s agents, or those it last had while they can't be listed, so its pictures stay. `now` says
 *  whether what the agents are doing is known: a remembered one is never shown as working. */
function agentsOf(id: string): { roster: AgentState[]; now: boolean } {
  const st = state.status.get(id);
  const now = !!st && typeof st === "object" && "agents" in st;
  if (now) rosters.set(id, st.agents);
  return { roster: rosters.get(id) ?? [], now };
}

export function picturesPanel(p: Project, onClose: () => void): HTMLElement {
  const from = listed(p);
  const unasked = (r: Project) => !pictures.has(r.id) && !failed.has(r.id) && !reading.has(r.id);
  if (startPoll(poll, PICTURES_MS, "pictures") || from.some(unasked)) void readAll(p);
  const rows = from.flatMap((r) => {
    const { roster, now } = agentsOf(r.id);
    return roster.map((a) => ({ r, a, now, picture: pictures.get(r.id)?.get(a.name) }));
  });
  const shown = rows.flatMap(({ r, a, now, picture }) => (picture ? [{ r, a, now, picture }] : [])).sort((x, y) => y.picture.at - x.picture.at);
  const without = rows.filter(({ r, a, now, picture }) => now && !picture && pictures.has(r.id) && !failed.has(r.id) && a.role !== "sous" && hasWork(a));
  const unread = from.filter((r) => failed.has(r.id));
  const listing = (r: Project) => { const st = state.status.get(r.id); return !st || st === "loading"; };
  const unlisted = from.filter((r) => !failed.has(r.id) && !listing(r) && !agentsOf(r.id).now);
  const why = failed.get(p.id);
  const names = (all: Project[]) => all.map((r) => (r.id === p.id ? "this project" : r.name)).join(", ");
  const loading = from.some((r) => !failed.has(r.id) && (!pictures.has(r.id) || listing(r)));
  const note = (cls: string, words: string) => h("p", { class: cls }, words);
  const content = [
    why ? note("pictures-note", why) : unread.length ? note("pictures-note", `Couldn't read the pictures from ${names(unread)}. Trying again every few seconds.`) : null,
    unlisted.length ? note("pictures-note", `Can't tell what the agents in ${names(unlisted)} are doing right now.`) : null,
    shown.length ? h("ul", { class: "pictures" }, ...shown.map(({ r, a, now, picture }) => card(p, r, a, now, picture)))
      : loading ? note("muted", "Reading the latest pictures…")
      : unread.length || unlisted.length ? null
      : note("muted", "No pictures yet. An agent building something you can see adds one here as it works, and replaces it as the work changes."),
    without.length ? note("pictures-without muted", `Working, with no picture: ${without.map(({ r, a }) => agentName(r, a, agents.aliases[r.id])).join(", ")}`) : null,
  ].filter((x) => x !== null);
  // One panel lives across redraws, so a new picture arriving doesn't stop a scroll under way.
  if (drawn?.project !== p.id || !drawn.panel.isConnected) {
    const body = h("div", {});
    const panel = sidePanel({ name: "pictures", label: "the latest pictures", kicker: "Agents", icon: Images, title: "Latest pictures", onClose: () => { stopPoll("pictures"); onClose(); } }, body);
    panel.dataset.project = p.id;
    // Closing brings back the button that opened it.
    focusKeyed(panel.querySelector<HTMLElement>(".side-panel-close")!, "pictures-close", "panel-pictures");
    drawn = { project: p.id, panel, body };
  }
  const now = h("div", {}, ...content);
  if (!drawn.body.isEqualNode(now)) drawn.body.replaceChildren(...content);
  return drawn.panel;
}

function card(p: Project, r: Project, a: AgentState, now: boolean, picture: Picture): HTMLElement {
  const shown = agentName(r, a, agents.aliases[r.id]);
  const alt = picture.words || `${shown}'s latest picture`;
  const { bead, beadProject, first, named } = agentWork(r, a, r.id !== p.id, p.id);
  const who = now ? agentPill(r, a, shown, (_, cook) => openAgentPanel(r, cook)) : h("span", { class: "chip agent-pill" }, ...pillWords(kindOf(a.backend), shown));
  const key = `${r.id}:${a.name}`;
  // A redraw can replace the button while the picture is open large.
  const opener = () => document.querySelector<HTMLElement>(`.picture-open[data-picture="${CSS.escape(key)}"]`);
  const open = button(h("img", { src: picture.image, alt, draggable: "false", ...picture.size }), () => void openViewer({ name: `${shown}: ${alt}`, picture: picture.image }, opener), "picture-open");
  open.dataset.picture = key;
  focusKeyed(open, `picture:${key}`);
  open.title = "Show it large";
  const write = isGuestIn(r.id) ? null : button(`Write to ${shown}`, () => openLive(r, a.name), "link");
  if (write) {
    focusKeyed(write, `picture-write:${key}`);
    write.title = `Opens ${shown}'s live view, where a line you type goes to it`;
  }
  return h("li", { class: "picture" },
    h("div", { class: "picture-head" }, who, h("span", { class: "muted" }, ago(Date.now() - picture.at))),
    open,
    picture.words ? h("p", { class: "picture-words" }, picture.words) : null,
    (bead && now) || write ? h("div", { class: "picture-foot" }, bead && now ? taskPill(bead, beadProject, named ? first : undefined) : null, write) : null);
}

/** One round of the poll: stops once the panel is gone, and waits while the window is hidden. */
function poll() {
  const panel = document.querySelector<HTMLElement>('.side-panel[data-panel="pictures"]');
  if (!panel) return stopPoll("pictures");
  const p = state.projects.find((x) => x.id === panel.dataset.project);
  if (p && !document.hidden) void readAll(p);
}

/** Each project is drawn as its read ends, so a Mac slow to answer holds up only its own pictures.
 *  Even with nothing new, so each picture's age stays right. */
async function readAll(p: Project) {
  await Promise.all(listed(p).map((r) => read(r).then(() => render(SOON))));
}

async function sizeOf(image: string): Promise<Picture["size"]> {
  const img = new Image();
  img.src = image;
  try {
    await img.decode();
    return { width: String(img.naturalWidth), height: String(img.naturalHeight) };
  } catch {
    return null;
  }
}

async function read(r: Project) {
  // A Mac slow to answer is asked again only once it has.
  if (reading.has(r.id)) return;
  reading.add(r.id);
  const had = pictures.get(r.id) ?? new Map<string, Picture>();
  const guest = isGuestIn(r.id);
  try {
    const got = await call<Read[]>(guest ? "room_pictures" : "progress_pictures", { id: r.id, have: Object.fromEntries([...had].map(([agent, x]) => [agent, x.stamp])) });
    const now = new Map<string, Picture>();
    for (const { agent, stamp, at, new: fresh } of got) {
      const kept = fresh ? { ...fresh, size: await sizeOf(fresh.image) } : had.get(agent);
      if (kept) now.set(agent, { ...kept, stamp, at });
    }
    pictures.set(r.id, now);
    failed.delete(r.id);
  } catch (e) {
    const said = guest && (e as UiError).message;
    failed.set(r.id, said ? callOwner(said, r.id) : null);
  } finally {
    reading.delete(r.id);
  }
}
