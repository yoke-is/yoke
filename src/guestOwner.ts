// An Owner guest's sharing controls: invite with a role, and admit or remove people. Each one
// asks the host's app, which checks the role and does it with the host's own sign-in.

import { call, render } from "./app";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { ROLES, type Member, type RoomRole } from "./room";

const label = (r: RoomRole | undefined) => ROLES.find((x) => x.role === r)?.label ?? "Collaborator";

let role: RoomRole = "collaborator";
/** The room's people as the host's app last answered; null until asked. */
let people: Member[] | null = null;
let note: string | null = null;
let busy = false;
/** The person whose Remove was clicked once and awaits the second click. */
let removing: string | null = null;

async function ask(f: () => Promise<void>) {
  if (busy) return;
  busy = true;
  note = null;
  removing = null;
  render();
  try {
    await f();
  } catch (e) {
    note = (e as UiError).message ?? String(e);
  } finally {
    busy = false;
    render();
  }
}

const invite = (project: string) =>
  ask(async () => {
    await navigator.clipboard.writeText(await call<string>("guest_invite", { name: project, role }));
    note = `Invite link copied. They join as ${label(role)}. Works once, within 7 days; you or the host admit whoever opens it.`;
  });

const members = (act: "list" | "admit" | "remove", member?: string) =>
  ask(async () => {
    people = await call<Member[]>("guest_members", member ? { act, member } : { act });
  });

/** The Owner's row in a guest's facts: a role, Copy invite link, and the people the host lists. */
export function ownerPeople(project: string, me: string): HTMLElement {
  const pick = h("select", { class: "room-role", "aria-label": "Invite as" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
  pick.value = role;
  pick.addEventListener("change", () => (role = pick.value as RoomRole));
  const copy = button("Copy invite link", () => void invite(project), "link");
  const show = button(people ? "Check again" : "See who's here", () => void members("list"), "link");
  copy.disabled = show.disabled = busy;
  return h(
    "div",
    { class: "room" },
    h("div", {}, pick, " ", copy, " · ", show, busy ? " · Asking the host's Yoke…" : null),
    ...(people ?? [])
      .filter((m) => m.id !== me)
      .map((m) =>
        h(
          "div",
          {},
          `${m.name} · ${label(m.role)}${m.admitted ? "" : " · waiting"} · `,
          m.admitted ? null : button(`Admit ${m.name}`, () => void members("admit", m.id), "link"),
          m.admitted ? null : " · ",
          removing === m.id
            ? h(
                "span",
                {},
                `Remove ${m.name}? They'd need a new invite to come back. `,
                button(`Remove ${m.name}`, () => ((removing = null), void members("remove", m.id)), "link"),
                " · ",
                button("Keep", () => ((removing = null), render()), "link"),
              )
            : button("Remove…", () => ((removing = m.id), render()), "link"),
        ),
      ),
    note ? h("div", { class: "room-note" }, note) : null,
  );
}
