import { Unplug } from "lucide";
import { h } from "../dom";
import type { Project } from "../logic";
import { lastSeenRemote } from "../remoteStatus";
import { icon } from "./icons";

export function remoteProblemNote(p: Project, problem: { label: string; action: string }): HTMLElement {
  const seen = lastSeenRemote(p);
  const time = seen === undefined ? h("span", {}, "Not seen yet") : h("time", { datetime: new Date(seen).toISOString(), title: new Date(seen).toLocaleString() }, `Last seen ${new Date(seen).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`);
  return h("div", { class: "remote-problem", role: "status" },
    h("span", { class: "remote-problem-label" }, icon(Unplug), problem.label),
    time,
    h("p", { class: "remote-action" }, problem.action),
  );
}
