import { AudioLines } from "lucide";
import { render, state } from "../app";
import { button, h } from "../dom";
import { joinLive, leaveLive, liveIn, onLive, talkOf, type LiveContent, type LiveWork } from "../liveTalk";
import type { Project } from "../logic";
import { SOON } from "../renderSoon";
import { spelled } from "../spelledName";
import { icon } from "./icons";
import { markdown } from "./markdownView";
import "./liveTalk.css";

/** Only a picture held in the event itself is shown. */
const PICTURE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i;

function contentEl(content: LiveContent, project: string): HTMLElement {
  if (content.kind === "page") return h("div", { class: "live-page md" }, ...markdown(content.text, undefined, undefined, "", undefined, project, undefined, true));
  if (!PICTURE.test(content.src)) return h("p", { class: "live-blank" }, "This picture can't be shown.");
  return h("img", { class: "live-picture", src: content.src, alt: content.alt });
}

/** One thing an agent is making: its box stays in place while versions come and go in it. */
class Card {
  readonly el = h("article", { class: "live-work" });
  private readonly title = h("h3", {});
  private readonly by = h("span", { class: "live-by" });
  private readonly now = h("span", { class: "live-now" });
  private readonly body = h("div", { class: "live-body" });
  private drawn: LiveContent | null | undefined;

  constructor(private readonly project: string) {
    this.el.append(h("header", {}, this.title, this.by, this.now), this.body);
  }

  paint(work: LiveWork, latest: boolean) {
    this.el.setAttribute("aria-label", `${work.title}, by ${work.agent}`);
    this.el.classList.toggle("latest", latest);
    this.el.classList.toggle("making", work.making);
    this.title.textContent = work.title;
    this.by.textContent = work.agent;
    this.now.textContent = work.making ? "Working on it" : work.version > 1 ? `Version ${work.version}` : "";
    if (this.drawn === work.content) return;
    this.drawn = work.content;
    this.body.replaceChildren(work.content ? contentEl(work.content, this.project) : h("div", { class: "live-blank" }));
  }
}

class TalkView {
  readonly main = h("main", { class: "live" });
  private readonly people = h("ul", { class: "live-people", "aria-label": "In the talk" });
  private readonly line = h("p", { class: "live-line" });
  private readonly problem = h("p", { class: "live-problem", role: "alert" });
  /** One button throughout, so it keeps the keyboard as its words change. */
  private readonly go = button("", () => this.press(), "btn primary");
  private readonly works = h("section", { class: "live-works", "aria-label": "What the agents are making" });
  private readonly said = h("p", { class: "visually-hidden", role: "status" });
  private readonly body: HTMLElement;
  private readonly cards = new Map<string, Card>();

  constructor(readonly project: string) {
    this.body = h("div", { class: "live-talk" }, h("header", { class: "live-head" }, this.people, this.line, this.go), this.problem, this.works, this.said);
    this.main.append(this.body);
    this.paint();
  }

  /** The view, with nothing on it that the last draw put above its body. */
  drawn(): HTMLElement {
    for (const child of [...this.main.children]) if (child !== this.body) child.remove();
    this.paint();
    return this.main;
  }

  private press() {
    if (liveIn() === this.project) leaveLive();
    else void joinLive(this.project);
  }

  paint() {
    const talk = talkOf(this.project);
    const at = liveIn();
    const elsewhere = at !== null && at !== this.project ? state.projects.find((p) => p.id === at) : undefined;
    this.main.dataset.talk = talk.state;
    this.people.replaceChildren(...talk.people.map((p) => h("li", { class: p.id === talk.speaking ? "speaking" : "" },
      icon(AudioLines, 14), spelled(p.name), p.id === talk.speaking ? h("span", { class: "visually-hidden" }, " is speaking") : null)));
    this.people.hidden = talk.people.length === 0;
    this.line.textContent = elsewhere ? `You're live in ${elsewhere.name}. Leave there first.`
      : talk.state === "joining" ? "Joining…"
      : talk.state === "on" ? "Agents are listening."
      : talk.works.length ? "What the agents made stays here until Yoke restarts."
      : "Talk together. Agents listen, and show what they make here while you talk.";
    this.go.textContent = talk.state === "off" ? "Start talking" : "Leave";
    this.go.classList.toggle("primary", talk.state === "off");
    this.go.disabled = !!elsewhere;
    this.problem.textContent = talk.problem ?? "";
    this.problem.hidden = !talk.problem;
    this.paintWorks(talk.works, talk.latest);
  }

  private paintWorks(works: LiveWork[], latest: string | null) {
    const ids = new Set(works.map((w) => w.id));
    for (const [id, card] of this.cards) if (!ids.has(id)) { card.el.remove(); this.cards.delete(id); }
    for (const work of works) {
      let card = this.cards.get(work.id);
      if (!card) {
        this.cards.set(work.id, card = new Card(this.project));
        this.works.append(card.el);
      }
      card.paint(work, work.id === latest);
    }
    this.works.hidden = works.length === 0;
    const last = works.find((w) => w.id === latest);
    const said = !last ? "" : last.version > 1 ? `${last.agent} updated ${last.title}, version ${last.version}` : `${last.agent} made ${last.title}`;
    if (this.said.textContent !== said) this.said.textContent = said;
  }
}

let shown: TalkView | null = null;
let wasIn: string | null = null;

/** A project's Live: who is talking, and what the agents make of it. */
export function liveTalkView(p: Project): HTMLElement {
  if (shown?.project !== p.id) shown = new TalkView(p.id);
  return shown.drawn();
}

onLive((project) => {
  if (shown?.project === project) shown.paint();
  // The dot on the Live and Discuss tabs says whether this person is in a talk.
  if (liveIn() !== wasIn) {
    wasIn = liveIn();
    render(SOON);
  }
});
