// The mock page's Live talk (`?talk`): a recorded conversation, played as a call would be. Each line
// is spoken for as long as it lasts, and what the agents make of it follows while the talk goes on.
import type { LiveEvent, LiveSource } from "../src/liveTalk";

const svg = (body: string) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" font-family="system-ui, sans-serif" font-size="17" stroke-linecap="round" stroke-linejoin="round"><rect width="640" height="400" fill="#fffdf6"/>${body}</svg>`)}`;

const bed = (x: number, y: number) => `<g fill="#dff0d2" stroke="#4d7a3a" stroke-width="2.5"><rect x="${x}" y="${y}" width="120" height="52" rx="8"/><path d="M${x + 22} ${y + 36}v-18m0 6l-8-7m8 7l8-7M${x + 60} ${y + 36}v-18m0 6l-8-7m8 7l8-7M${x + 98} ${y + 36}v-18m0 6l-8-7m8 7l8-7" fill="none"/></g>`;
const GARDEN = `<rect x="24" y="24" width="592" height="352" rx="14" fill="none" stroke="#8a6d3b" stroke-width="3" stroke-dasharray="14 7"/><text x="44" y="56" fill="#5d4a28" font-weight="600">Community garden</text>${bed(60, 90)}${bed(60, 170)}${bed(60, 250)}${bed(460, 90)}${bed(460, 170)}`;
const PATH = `<path d="M320 376C320 300 250 290 260 220S400 150 320 60" fill="none" stroke="#e2c58f" stroke-width="30"/><path d="M320 376C320 300 250 290 260 220S400 150 320 60" fill="none" stroke="#b98f45" stroke-width="2" stroke-dasharray="3 9"/><text x="346" y="364" fill="#5d4a28">Gate</text>`;
const STAND = `<g stroke="#a86a00" stroke-width="2.5"><rect x="352" y="232" width="86" height="46" fill="#ffe08a"/><path d="M344 232l12-30h78l12 30z" fill="#ffb200"/></g><text x="348" y="302" fill="#5d4a28">Lemonade</text>`;
const KIDS = `<g fill="#cfe5fb" stroke="#2f6fa8" stroke-width="2.5"><circle cx="500" cy="296" r="30"/><circle cx="552" cy="312" r="20"/><path d="M486 292h2m22 0h2m-22 13q9 8 18 0" fill="none"/></g><text x="466" y="354" fill="#23557f">Kids plant a seed</text>`;
const map = (...parts: string[]) => svg(GARDEN + parts.join(""));

const POSTER = svg(`<rect x="170" y="20" width="300" height="360" rx="10" fill="#ffb200"/><circle cx="320" cy="150" r="62" fill="#fff3c9"/><path d="M320 226v-70m0 26c-34 0-44-22-44-40 28 0 44 14 44 40zm0-14c0-26 16-40 44-40 0 24-14 40-44 40z" fill="#4d7a3a" stroke="#2f5222" stroke-width="3"/><text x="320" y="282" text-anchor="middle" font-size="32" font-weight="700" fill="#15140f">Dig in</text><text x="320" y="314" text-anchor="middle" fill="#15140f">Open day, Saturday at 10</text><text x="320" y="342" text-anchor="middle" fill="#15140f">Bring a seed, take a lemonade</text>`);

const page = (...lines: string[]) => lines.join("\n");
const PLAN = "**Saturday, 10 to 1**, at the community garden.";

type Step = { after: number } & (
  | { type: "making"; id: string; agent: string; title: string }
  | { type: "drew"; id: string; agent: string; title: string; src: string; alt: string }
  | { type: "wrote"; id: string; agent: string; title: string; text: string });

/** Who says what, for how long, and what the agents do about it, in ms after the line ends. The agents
 *  work past the start of the next line, as they would. The window is never told the words. */
const RECORDING: { who: "you" | "priya"; says: string; lasts: number; then: Step[] }[] = [
  { who: "you", says: "Okay, the garden's open day. I picture people coming in at the gate and wandering up through the beds.", lasts: 3000, then: [
    { after: 100, type: "making", id: "map", agent: "Wren", title: "Garden map" },
    { after: 1500, type: "drew", id: "map", agent: "Wren", title: "Garden map", src: map(PATH), alt: "A garden with five beds and a path winding up from the gate" }] },
  { who: "priya", says: "Yes, Saturday morning, ten till one. And a lemonade stand halfway, so there's a reason to stop.", lasts: 3500, then: [
    { after: 100, type: "making", id: "plan", agent: "Maple", title: "Open day plan" },
    { after: 600, type: "making", id: "map", agent: "Wren", title: "Garden map" },
    { after: 1500, type: "wrote", id: "plan", agent: "Maple", title: "Open day plan", text: page(PLAN, "", "- 10:00 The gate opens", "- All morning: walk the beds, lemonade halfway") },
    { after: 2200, type: "drew", id: "map", agent: "Wren", title: "Garden map", src: map(PATH, STAND), alt: "The garden map, now with a lemonade stand beside the path" }] },
  { who: "you", says: "Kids should plant something they can take home.", lasts: 3000, then: [
    { after: 300, type: "making", id: "map", agent: "Wren", title: "Garden map" },
    { after: 1400, type: "wrote", id: "plan", agent: "Maple", title: "Open day plan", text: page(PLAN, "", "- 10:00 The gate opens", "- 10:30 Kids plant a seed to take home", "- All morning: walk the beds, lemonade halfway", "", "### To bring", "- Pots, soil and sunflower seeds", "- Lemons, sugar, cups") },
    { after: 2000, type: "drew", id: "map", agent: "Wren", title: "Garden map", src: map(PATH, STAND, KIDS), alt: "The garden map, now with a corner where kids plant a seed" }] },
  { who: "priya", says: "Love it. We need a poster. Something like, dig in. Bring a seed, take a lemonade.", lasts: 3500, then: [
    { after: 100, type: "making", id: "poster", agent: "Wren", title: "Poster" },
    { after: 2600, type: "drew", id: "poster", agent: "Wren", title: "Poster", src: POSTER, alt: "A yellow poster with a seedling that says Dig in" }] },
  { who: "you", says: "That's it. I'll print it tonight, and you ask the neighbours for pots?", lasts: 3000, then: [
    { after: 1200, type: "wrote", id: "plan", agent: "Maple", title: "Open day plan", text: page(PLAN, "", "- 10:00 The gate opens", "- 10:30 Kids plant a seed to take home", "- All morning: walk the beds, lemonade halfway", "", "### To bring", "- Pots, soil and sunflower seeds", "- Lemons, sugar, cups", "", "### Who does what", "- You print the poster tonight", "- Priya asks the neighbours for pots") }] },
];
/** Quiet between one line and the next, and after the last before the talk ends. */
const GAP = 500;
const TAIL = 2500;

function told(step: Step): LiveEvent {
  const { id, agent, title } = step;
  if (step.type === "making") return { type: "making", id, agent, title };
  return { type: "made", id, agent, title, content: step.type === "drew" ? { kind: "picture", src: step.src, alt: step.alt } : { kind: "page", text: step.text } };
}

export function recordedTalk(): LiveSource {
  return {
    offered: () => true,
    async join(_project, tell) {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const at = (ms: number, event: LiveEvent) => void timers.push(setTimeout(() => tell(event), ms));
      let now = GAP;
      at(0, { type: "people", people: [{ id: "you", name: "You" }, { id: "priya", name: "Priya" }] });
      for (const line of RECORDING) {
        at(now, { type: "speaking", who: line.who });
        now += line.lasts;
        at(now, { type: "speaking", who: null });
        for (const step of line.then) at(now + step.after, told(step));
        now += GAP;
      }
      at(now + TAIL, { type: "ended" });
      return { leave: () => timers.forEach(clearTimeout) };
    },
  };
}
