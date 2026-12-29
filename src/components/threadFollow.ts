// Follow, under the name at the top of a thread's panel, so it never narrows the name: a thread the person takes no part in joins their Threads.
import "./threadFollow.css";
import { render } from "../app";
import { button } from "../dom";
import type { Project } from "../logic";
import { viewerIn } from "../role";
import { takesPart } from "../threadLogic";
import { followedThreads, followThread } from "../threadOpen";
import { ownHandles, turnsUnder } from "./chatView";

/** Whose choice it is: a joined project's member. A project on this Mac has one host whoever is signed
 *  in, as for which messages there are theirs (`isMine` in thread.ts). */
const follower = (p: Project): string => viewerIn(p.id).id ?? "host";

export const followedIn = (p: Project) => followedThreads(p.id, follower(p));

/** Follow, for a thread the person takes no part in, or Following, which stops it. A thread they do take
 *  part in is in their Threads already, so it only has Following, when they chose that before. */
export function drawFollow(panel: HTMLElement, list: HTMLElement, p: Project, root: string) {
  let b = panel.querySelector<HTMLButtonElement>(".thread-follow");
  if (!b) panel.querySelector(".side-panel-titles")!.append(b = button("", () => {}, "thread-follow"));
  const on = followedIn(p).has(root);
  const theirs = takesPart(turnsUnder(p, root), viewerIn(p.id), ownHandles(p));
  b.textContent = on ? "Following" : "Follow";
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? "Stop following this thread" : "Show this thread and its new replies in your Threads";
  b.onclick = () => { followThread(p.id, follower(p), root, !on); render(); };
  if (!on && theirs && document.activeElement === b) list.focus({ preventScroll: true });
  b.hidden = !on && theirs;
}
