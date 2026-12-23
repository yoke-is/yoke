// How long people waited for an answer in the last 24 hours, at the foot of the Agents panel.
import { ChevronRight } from "lucide";
import { isOpen, setOpen } from "../agentOpen";
import { call, render } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { stageRows, type ReplyTimes } from "../replyTimesLogic";
import { isGuestIn } from "../role";
import { icon } from "./icons";

const READ_MS = 60_000;
const read = new Map<string, { at: number; times: ReplyTimes | null; failed: boolean }>();

/** Reads the project's times when the last read is a minute old, and redraws once they are in. */
function refresh(id: string) {
  const last = read.get(id);
  if (last && Date.now() - last.at < READ_MS) return;
  const next = { at: Date.now(), times: last?.times ?? null, failed: last?.failed ?? false };
  read.set(id, next);
  call<ReplyTimes | null>("message_timing_read", { id }).then(
    (times) => Object.assign(next, { times, failed: false }),
    () => Object.assign(next, { failed: true }),
  ).then(render);
}

/** Null for a guest (the times are on the host's Mac) and while no message was sent in the last day. */
export function replyTimes(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  refresh(p.id);
  const { times, failed } = read.get(p.id)!;
  if (failed) return h("section", { class: "reply-times" }, h("h2", {}, "Reply times"), h("p", { class: "note" }, "Couldn't read the reply times."));
  if (!times?.messages) return null;
  const shown = isOpen(p.id, "section:reply-times");
  const toggle = button([icon(ChevronRight, 14), "Reply times, last 24 hours"], () => {
    setOpen(p.id, "section:reply-times", !shown);
    render();
  }, "reply-times-toggle");
  toggle.setAttribute("aria-expanded", String(shown));
  return h("section", { class: "reply-times" }, h("h2", {}, toggle), shown ? table(times) : null);
}

function table(times: ReplyTimes): HTMLElement {
  const cell = (text: string) => h("td", {}, text);
  return h("div", {},
    h("table", {},
      h("thead", {}, h("tr", {}, h("td", {}), ...["Median", "95%", `of ${times.messages}`].map((name) => h("th", { scope: "col" }, name)))),
      h("tbody", {}, ...stageRows(times).map((r) => h("tr", {}, h("th", { scope: "row" }, r.name), cell(r.median), cell(r.p95), cell(String(r.count)))))),
    times.stand_in ? h("p", { class: "note" }, `Yoke's own “I'm reading this” line: ${times.stand_in} of ${times.messages}. It isn't counted as a first reply.`) : null);
}
