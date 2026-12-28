// Owners' own agents in a shared project, near the foot of the agents panel: each under its
// person. They run on their person's Mac, so none of the host's own controls (live view, ⋯ menu)
// apply. Their person's Yoke says whether each runs or ended, and nothing more. An Owner's own window
// lists their agents from this Mac's offers instead, each with where it stands and Withdraw.
import { call, render, showNotice, state } from "../app";
import { kindOf } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { offerActions, offerLine, ownerAgentGroups, ownerAgentLine, removeOwnerAgentQuestion, sortedOffers, type OwnerHeard, type OwnerOffer, type SharedOwnerAgent } from "../ownerAgentsLogic";
import { avatar } from "../photos";
import { callOwner, isGuestIn, joinedIn } from "../role";
import { hostOwnerAgents, hostOwnerHeard, removeOwnerAgent, stopOwnerAgent } from "../room";
import { confirmDialog } from "./confirmDialog";
import { spelled } from "../spelledName";
import { kindIcon } from "./kindIcon";

/** The list: the host's own from the room, an invited person's from what the host shared. */
export function listedOwnerAgents(p: Project): SharedOwnerAgent[] {
  if (!isGuestIn(p.id)) return hostOwnerAgents(p);
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? (st.owner_agents ?? []) : [];
}

/** What each Owner's Yoke last said of their agents, as this Mac heard it. */
function heard(p: Project): OwnerHeard[] {
  if (!isGuestIn(p.id)) return hostOwnerHeard(p);
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? (st.owner_heard ?? []) : [];
}

/** This Mac's own agents offered to joined project `p`, and who this person is there; null
 *  anywhere else, and from a Yoke that doesn't offer them. */
function mine(p: Project): { member: string; name: string; offers: OwnerOffer[] } | null {
  const j = joinedIn(p.id);
  if (!j?.offers?.length) return null;
  return { member: j.member, name: j.name, offers: sortedOffers(j.offers) };
}

/** Null when no Owner has an agent here. */
export function ownerAgentsGroup(p: Project): HTMLElement | null {
  const own = mine(p);
  // The person's own group comes from their offers, which say more than the host's copy.
  const groups = ownerAgentGroups(listedOwnerAgents(p).filter((a) => a.member !== own?.member));
  if (!groups.length && !own) return null;
  const host = !isGuestIn(p.id);
  const said = heard(p);
  return h(
    "section",
    { class: "owner-agents-group" },
    h("h2", {}, "Admins' agents"),
    h(
      "ul",
      { class: "owner-agents" },
      ...(own
        ? [
            h("li", { class: "owner-agents-head own", title: "Your own agents, on this Mac" }, avatar(own.name, null), h("span", { class: "owner-name" }, `${spelled(own.name)} (you)`)),
            ...own.offers.map((o) => offerRow(p, o)),
          ]
        : []),
      ...groups.flatMap((g) => [
        h("li", { class: "owner-agents-head", title: `${spelled(g.name)}'s own agents, on their Mac` }, avatar(g.name, null), h("span", { class: "owner-name" }, spelled(g.name))),
        ...g.agents.map((a) => row(p, a, host, said)),
      ]),
    ),
  );
}

function row(p: Project, a: SharedOwnerAgent, host: boolean, said: readonly OwnerHeard[]): HTMLElement {
  const kind = kindOf(a.runtime);
  let actions: HTMLElement | null = null;
  if (host && !a.waiting) {
    const ask: HTMLButtonElement = button("Remove", () => confirmDialog({
      ...removeOwnerAgentQuestion(a, p.name),
      from: ask,
      act: () => void removeOwnerAgent(p, a).then((why) => why && showNotice(`Couldn't remove ${a.name}: ${why}`)),
    }), "btn danger owner-agent-remove");
    const halt = button("Stop", async () => {
      halt.disabled = true;
      const why = await stopOwnerAgent(p, a);
      halt.disabled = false;
      showNotice(why ? `Couldn't stop ${a.name}: ${why}` : `Messages from ${p.name} give ${a.name} nothing more to do for now. Anything under way ends once ${spelled(a.owner ?? "") || "its person"}'s Mac hears. ${a.name} stays in the project.`);
    }, "btn owner-agent-stop");
    halt.title = `End what messages from ${p.name} have ${a.name} doing. It stays in the project.`;
    actions = h(
      "span",
      { class: "owner-offer-actions" },
      withContext(halt, controlContext(`Stop ${a.name}, ${spelled(a.owner ?? "") || "an Admin"}'s agent, in ${p.name}`, p)),
      withContext(ask, controlContext(`Remove ${a.name}, ${spelled(a.owner ?? "") || "an Admin"}'s agent, from ${p.name}`, p)),
    );
  }
  return h(
    "li",
    { class: `owner-agent${a.waiting ? " waiting" : ""}` },
    h("span", { class: "owner-agent-who" }, kind ? kindIcon(kind) : null, h("span", { class: "name" }, a.name), actions),
    // The line ages to "No word" between redraws (`tickOwnerLines`).
    h("span", { class: "note", "data-owner-line": JSON.stringify({ a, said: said.filter((x) => x.member === a.member) }) }, ownerAgentLine(a, said)),
  );
}

/** Says each Owner's agent's line again as time passes, so word that has gone two minutes
 *  without news reads as none without waiting for a redraw. */
export function tickOwnerLines(now = Date.now()) {
  for (const el of document.querySelectorAll<HTMLElement>("[data-owner-line]")) {
    const { a, said } = JSON.parse(el.dataset.ownerLine!) as { a: SharedOwnerAgent; said: OwnerHeard[] };
    el.textContent = ownerAgentLine(a, said, now);
  }
}

/** One of the person's own agents: where it stands with the project, with Withdraw or Offer again. */
function offerRow(p: Project, o: OwnerOffer): HTMLElement {
  const kind = kindOf(o.runtime);
  const acts = offerActions(o);
  const act = (cmd: "guest_withdraw_agent" | "guest_offer_agent", verb: string) => async () => {
    try {
      const offers = await call<OwnerOffer[]>(cmd, { id: p.id, name: o.name });
      const joined = joinedIn(p.id);
      if (joined) joined.offers = offers;
      render();
    } catch (e) {
      showNotice(`Couldn't ${verb} ${o.name}: ${(e as { message?: string })?.message || "try again."}`);
    }
  };
  const add = acts.add
    ? withContext(button("Add", () => void act("guest_offer_agent", "add")(), "btn owner-offer-add"), controlContext(`Add ${o.name}, your agent, to ${p.name} from this Mac`, p))
    : null;
  const withdraw = acts.withdraw
    ? withContext(button("Withdraw", () => void act("guest_withdraw_agent", "withdraw")(), "btn danger owner-offer-withdraw"), controlContext(`Withdraw ${o.name}, your agent, from ${p.name}`, p))
    : null;
  const again = acts.offerAgain
    ? withContext(button("Offer again", () => void act("guest_offer_agent", "offer")(), "btn owner-offer-again"), controlContext(`Offer ${o.name}, your agent, to ${p.name} again`, p))
    : null;
  return h(
    "li",
    { class: `owner-agent owner-offer ${o.state}` },
    h("span", { class: "owner-agent-who" }, kind ? kindIcon(kind) : null, h("span", { class: "name" }, o.name), h("span", { class: "owner-offer-actions" }, add, withdraw, again)),
    h("span", { class: "note" }, callOwner(offerLine(o), p.id)),
  );
}
