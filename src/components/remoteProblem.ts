import { remoteAccessHelp } from "./remoteAccessHelp";
import { CircleAlert, Unplug } from "lucide";
import { h } from "../dom";
import type { Project } from "../logic";
import { lastSeenRemote, type RemoteProblem } from "../remoteStatus";
import { codeRuns } from "./codeSnippet";
import { icon } from "./icons";

export function remoteProblemNote(p: Project, problem: RemoteProblem): HTMLElement {
  const seen = lastSeenRemote(p);
  const time = seen === undefined ? h("span", {}, "Not seen yet") : h("time", { datetime: new Date(seen).toISOString(), title: new Date(seen).toLocaleString() }, `Last seen ${new Date(seen).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(new Date(seen).getFullYear() !== new Date().getFullYear() ? { year: "numeric" as const } : {}) })}`);
  return h("div", { class: `remote-problem${problem.connected ? " connected" : ""}` },
    h("span", { class: "remote-problem-label" }, icon(problem.connected ? CircleAlert : Unplug), problem.label),
    time,
    h("p", { class: "remote-action" }, problem.action),
    problem.detail ? h("p", { class: "remote-detail" }, ...codeRuns(problem.detail)) : null,
    problem.help ? remoteAccessHelp(p, problem.help) : null,
  );
}
