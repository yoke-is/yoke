// Owners' own agents in a shared project, near the foot of the agents panel: each under its
// person. They run on their person's Mac, so none of the host's own
// controls (live view, ⋯ menu) apply, and their state isn't known yet. An Owner's own window
// lists their agents from this Mac's offers instead, each with where it stands and Withdraw.
import { call, render, showNotice, state } from "../app";
import { kindOf } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h, pressOnce } from "../dom";
import type { Project } from "../logic";
import { offerActions, offerLine, ownerAgentCounts, ownerAgentGroups, ownerAgentLine, removeOwnerAgentQuestion, sortedOffers, type OwnerOffer, type SharedOwnerAgent } from "../ownerAgentsLogic";
import { avatar } from "../photos";
import { countsBadge } from "./agentCounts";
import { callOwner, isGuestIn, joinedIn } from "../role";
import { hostOwnerAgents, removeOwnerAgent, stopOwnerAgent } from "../room";
import { confirmDialog } from "./confirmDialog";
import { spelled } from "../spelledName";
import { kindIcon } from "./kindIcon";
import { say } from "./listenButton";
import { ChevronRight } from "lucide";
import { icon } from "./icons";

/** The Owner's agent whose row is open, showing the host's Stop and Remove; one at a time. */
let opened: string | null = null;

/** The list: the host's own from the room, an invited person's from what the host shared. */
export function listedOwnerAgents(p: Project): SharedOwnerAgent[] {
  if (!isGuestIn(p.id)) return hostOwnerAgents(p);
  const st = state.status.get(p.id);
  return st && typeof st === "object" && st.owner_agents ? st.owner_agents : [];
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
  const listed = listedOwnerAgents(p);
  const groups = ownerAgentGroups(listed.filter((a) => a.member !== own?.member));
  if (!groups.length && !own) return null;
  // Their own agents, from the host's copy, where this window has no offers (the web app).
  const me = joinedIn(p.id)?.member;
  const host = !isGuestIn(p.id);
  return h(
    "section",
    { class: "owner-agents-group" },
    h(
      "ul",
      { class: "owner-agents" },
      ...(own
        ? [
            head(own.name, "Your agents", "Your own agents, on this Mac", listed.filter((a) => a.member === own.member), " own"),
            ...own.offers.map((o) => offerRow(p, o)),
          ]
        : []),
      ...groups.flatMap((g) => [
        g.member === me ? head(g.name, "Your agents", "Your own agents, on your Mac", g.agents, " own") : head(g.name, g.heading, `${g.heading}, on their Mac`, g.agents),
        ...g.agents.map((a) => row(p, a, host)),
      ]),
    ),
  );
}

function row(p: Project, a: SharedOwnerAgent, host: boolean): HTMLElement {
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
  const key = `owner-agent:${p.id}:${a.member}:${a.name}`;
  const open = opened === key;
  const mark = kind ? kindIcon(kind) : null;
  const name = h("span", { class: "name" }, a.name);
  // Only a row with something inside opens.
  const caret = actions && focusKeyed(button([mark, icon(ChevronRight, 14), name], () => {
    opened = open ? null : key;
    render();
  }, "caret"), key);
  caret?.setAttribute("aria-expanded", String(open));
  caret?.setAttribute("aria-label", `Details for ${a.name}`);
  return h(
    "li",
    { class: `owner-agent${a.waiting ? " waiting" : ""}` },
    h("span", { class: "owner-agent-who" }, ...(caret ? [caret] : [mark, name])),
    h("span", { class: "note" }, ownerAgentLine(a)),
    open && actions,
  );
}

type OfferAct = "add" | "withdraw" | "offer";
const PRESSED: Record<OfferAct, string> = { add: "Adding…", withdraw: "Withdrawing…", offer: "Offering…" };

/** Presses waiting for this Mac's answer, and what the last one came to while the agent still
 *  stands as it did then. Shown on the agent's own row: the chat's notice is above its thread, out
 *  of sight of someone reading the newest messages. */
const pressed = new Map<string, OfferAct>();
const cameTo = new Map<string, { text: string; failed: boolean; stood: string }>();
/** Withdraws that wait for the owner's Yoke, so its refusal is said once. */
const waits = new Set<string>();
/** Agents whose last press was by mouse (a click by keyboard has no `detail`). */
const byMouse = new Set<string>();
const offerKey = (p: Project, o: OwnerOffer) => `${p.id} ${o.name.toLowerCase()}`;
const stands = (o: OwnerOffer | undefined) => JSON.stringify([o?.state, o?.chosen, o?.error]);

async function press(p: Project, o: OwnerOffer, does: OfferAct, mouse: boolean) {
  const key = offerKey(p, o);
  if (pressed.has(key)) return;
  if (mouse) byMouse.add(key);
  else byMouse.delete(key);
  pressed.set(key, does);
  cameTo.delete(key);
  render();
  const now = () => joinedIn(p.id)?.offers?.find((x) => offerKey(p, x) === key);
  let text = "", failed = false;
  try {
    const offers = await call<OwnerOffer[]>(does === "withdraw" ? "guest_withdraw_agent" : "guest_offer_agent", { id: p.id, name: o.name });
    const joined = joinedIn(p.id);
    if (joined) joined.offers = offers;
    const at = now();
    if (does === "withdraw" && at) say(`${o.name}: ${callOwner(offerLine(at), p.id)}`);
    if (does === "withdraw" && at?.state === "withdrawing") waits.add(key);
    if (does === "add" && at?.state === "approved") text = "Added. It can take messages now.";
  } catch (e) {
    failed = true;
    text = `Couldn't ${does} ${o.name}: ${(e as { message?: string })?.message || "try again."}`;
  }
  pressed.delete(key);
  if (text) {
    cameTo.set(key, { text, failed, stood: stands(now()) });
    say(text);
  }
  render();
}

/** One of the person's own agents: where it stands with the project, with Withdraw or Offer again. */
function offerRow(p: Project, o: OwnerOffer): HTMLElement {
  const kind = kindOf(o.runtime);
  const acts = offerActions(o);
  const key = offerKey(p, o);
  const doing = pressed.get(key);
  const last = cameTo.get(key);
  const said = last?.stood === stands(o) ? last : undefined;
  if (last && !said) cameTo.delete(key);
  if (o.state !== "withdrawing" && waits.delete(key) && o.state === "refused") say(`${o.name}: ${callOwner(offerLine(o), p.id)}`);
  const act = (does: OfferAct, label: string, cls: string, context: string) => {
    const b = withContext(button(doing === does ? PRESSED[does] : label, (e) => void press(p, o, does, e.detail > 0), `btn ${cls}`), controlContext(context, p));
    b.disabled = doing !== undefined;
    // After a Withdraw by mouse no ring would show that Offer again has the focus, and Space would undo it.
    if (does === "withdraw" && doing === does && byMouse.has(key)) return focusKeyed(b, `offer:${does}:${key}`);
    // A press that takes its button away leaves the focus on the row's other one, or on the row.
    return focusKeyed(b, `offer:${does}:${key}`, ...["withdraw", "offer", "row"].filter((x) => x !== does).map((x) => `offer:${x}:${key}`));
  };
  const add = acts.add ? act("add", "Add", "owner-offer-add", `Add ${o.name}, your agent, to ${p.name} from this Mac`) : null;
  const withdraw = acts.withdraw ? act("withdraw", "Withdraw", "danger owner-offer-withdraw", `Withdraw ${o.name}, your agent, from ${p.name}`) : null;
  const again = acts.offerAgain ? act("offer", "Offer again", "owner-offer-again", `Offer ${o.name}, your agent, to ${p.name} again`) : null;
  const li = pressOnce(h(
    "li",
    { class: `owner-agent owner-offer ${o.state}` },
    h("span", { class: "owner-agent-who" }, kind ? kindIcon(kind) : null, h("span", { class: "name" }, o.name), h("span", { class: "owner-offer-actions" }, add, withdraw, again)),
    h("span", { class: "note" }, callOwner(offerLine(o), p.id)),
    said ? h("span", { class: `note owner-offer-said${said.failed ? " error" : ""}` }, said.text) : null,
  ));
  if (add || withdraw || again) return li;
  // With no button while a Withdraw waits, the row holds the focus, then hands it to Offer again, or
  // to Withdraw if that was refused.
  li.tabIndex = -1;
  // A mouse press doesn't give it the focus: no ring would show where that is, and Space would then
  // press Offer again.
  li.addEventListener("mousedown", () => {
    if (document.activeElement !== li) li.removeAttribute("tabindex");
  });
  li.setAttribute("aria-label", o.name);
  return focusKeyed(li, `offer:row:${key}`, `offer:offer:${key}`, `offer:withdraw:${key}`);
}

/** A person's heading over their agents, with the counts of `agents`. */
function head(person: string, heading: string, title: string, agents: readonly SharedOwnerAgent[], own = ""): HTMLElement {
  return h("li", { class: `owner-agents-head${own}`, title }, avatar(person, null), h("h2", { class: "owner-name" }, heading), countsBadge(ownerAgentCounts(agents)));
}
