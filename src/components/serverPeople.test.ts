// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const call = vi.fn();
const state = { joined: [{ room: "r", member: "u1" }] };
vi.mock("../app", () => ({ call: (...a: unknown[]) => call(...a), render: () => {}, state }));
const { serverPeople } = await import("./serverPeople");

const hana = { id: "u1", name: "Hana", photo: null, role: "owner", admitted: true, online: true } as const;
const vera = { id: "u2", name: "Vera", photo: null, role: "viewer", admitted: false, online: false } as const;
let invites: object[];
let refuse: string | null;
beforeEach(() => {
  invites = [{ id: "i1", email: "gus@example.com", role: "viewer" }];
  refuse = null;
  call.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === "server_invites") return invites;
    if (refuse) throw { message: refuse };
    return cmd === "server_invite" ? { emailed: false } : undefined;
  });
});
const settle = () => new Promise((r) => setTimeout(r));
let n = 0;
const draw = (room: string, mine = true, people: readonly (typeof hana | typeof vera)[] = [hana, vera]) => serverPeople(room, "u1", mine, people);

it("shows the creator who waits, and lets them in, withdraws, and reads the invites again when someone joins", async () => {
  const room = `r${n++}`;
  draw(room); await settle();
  const el = draw(room);
  expect(el.textContent).toContain("gus@example.com · Viewer · invited");
  el.querySelector<HTMLButtonElement>(".server-admit")!.click(); await settle();
  expect(call).toHaveBeenCalledWith("server_admit", { id: room, member: "u2" });
  el.querySelector<HTMLButtonElement>(".server-withdraw")!.click(); await settle();
  expect(call).toHaveBeenCalledWith("server_withdraw", { id: room, invite: "i1" });
  invites = [];
  draw(room, true, [hana]); await settle();
  expect(draw(room, true, [hana]).querySelector(".server-invites")).toBeNull();
});

it("says who waits after a removal, and nothing extra of someone new", () => {
  const row = (p: object) => [...draw(`r${n++}`, true, [hana, p as typeof vera]).querySelectorAll("li")].find((li) => li.textContent!.includes("Vera"))!.querySelector("span:not(.member-avatar)")!.textContent;
  expect(row(vera)).toBe("Vera · Viewer · waiting to be let in");
  expect(row({ ...vera, returning: true })).toBe("Vera · Viewer · waiting to be let in · They were removed before");
});

it("offers Team lead, invites at it, and names a Team lead's invite", async () => {
  const room = `r${n++}`;
  draw(room); await settle();
  const pick = draw(room).querySelector<HTMLSelectElement>("select.server-invite-role")!;
  expect([...pick.options].map((o) => o.textContent)).toEqual(["Admin", "Team lead", "Collaborator", "Viewer"]);
  pick.value = "lead"; pick.dispatchEvent(new Event("change"));
  const email = draw(room).querySelector<HTMLInputElement>("input")!;
  email.value = "lee@example.com"; email.dispatchEvent(new Event("input"));
  invites = [{ id: "i2", email: "lee@example.com", role: "lead" }];
  email.form!.dispatchEvent(new Event("submit", { cancelable: true })); await settle();
  expect(call).toHaveBeenCalledWith("server_invite", { id: room, email: "lee@example.com", role: "lead" });
  draw(room); await settle();
  expect(draw(room).textContent).toContain("lee@example.com · Team lead · invited");
});

it("keeps the address, and says why, when an invite is refused", async () => {
  const room = `r${n++}`;
  draw(room); await settle();
  refuse = "Too many invites.";
  const email = draw(room).querySelector<HTMLInputElement>("input")!;
  email.value = "ann@example.com"; email.dispatchEvent(new Event("input"));
  email.form!.dispatchEvent(new Event("submit", { cancelable: true })); await settle();
  const el = draw(room);
  expect(el.querySelector("[role=alert]")?.textContent).toBe("Too many invites.");
  expect(el.querySelector<HTMLInputElement>("input")!.value).toBe("ann@example.com");
});

it("gives anyone else the list alone, and the next account none of the last one's invites", async () => {
  const room = `r${n++}`;
  draw(room); await settle();
  const other = draw(room, false);
  expect(other.querySelector("form, button")).toBeNull();
  state.joined = [{ room, member: "u9" }];
  expect(draw(room).textContent).not.toContain("gus@example.com");
  state.joined = [{ room, member: "u1" }];
});

it("keeps the invite box focused, with what was typed, when the panel is drawn again", async () => {
  const room = `r${n++}`;
  document.body.replaceChildren(draw(room)); await settle();
  const email = document.querySelector<HTMLInputElement>("input[type=email]")!;
  email.focus();
  email.value = "ann@exam"; email.dispatchEvent(new Event("input"));
  // A chat message arriving redraws the whole panel.
  document.body.replaceChildren(draw(room)); await settle();
  const again = document.querySelector<HTMLInputElement>("input[type=email]")!;
  expect(document.activeElement).toBe(again);
  expect(again.value).toBe("ann@exam");
  // Drawn twice, and put on the page only after an await.
  const drawn = [draw(room), draw(room)];
  await Promise.resolve();
  document.body.replaceChildren(drawn[1]);
  await new Promise((r) => requestAnimationFrame(r));
  expect(document.activeElement).toBe(drawn[1].querySelector("input[type=email]"));
  // A box that wasn't focused isn't focused by a redraw.
  const again2 = document.querySelector<HTMLInputElement>("input[type=email]")!;
  again2.blur();
  document.body.replaceChildren(draw(room)); await settle();
  expect(document.activeElement).toBe(document.body);
  document.body.replaceChildren();
});

for (const works of [true, false]) it(`a Remove here that ${works ? "works means they are asked about if they wait again" : "fails leaves them put away"}`, async () => {
  const { askKey, forgetAnswered, putAway } = await import("../waitingAsks");
  const room = `r${n++}`, key = askKey(room, "u2");
  putAway.add(key);
  draw(room); await settle();
  refuse = works ? null : "Can't reach Yoke's server.";
  [...draw(room).querySelectorAll<HTMLButtonElement>(".server-remove")].find((b) => b.textContent === "Remove Vera")!.click();
  [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button, [role=alertdialog] button, dialog button")].find((b) => b.textContent === "Remove")!.click(); await settle();
  expect(call).toHaveBeenCalledWith("server_remove", { id: room, member: "u2" });
  forgetAnswered(room, [hana]);
  expect(putAway.has(key)).toBe(!works);
});
