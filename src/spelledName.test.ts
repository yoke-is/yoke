// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { defaultLabel } from "./accountableLogic";
import { arciLabeller } from "./arciPeople";
import { auditLog, createdEntry, epicStopQuestion } from "./boardLogic";
import { guestChannels } from "./channelsLogic";
import { directory } from "./directoryLogic";
import { withComments } from "./epicDiscussionLogic";
import { liveOwnerLine, ownerLine, ownerTitle, rowOwnerLine, workerLine } from "./ownerLogic";
import { ownerAgentLine, removeOwnerAgentQuestion, whoseAgent } from "./ownerAgentsLogic";
import { personFacts } from "./personLogic";
import { ownSpeaker, ownSpeakerKey } from "./components/messageFace";
import { memberAvatar } from "./photos";
import { invitationWords } from "./serverProjectLogic";
import { waitingTitle } from "./shareLogic";
import { recordedName, shownName } from "./signin";
import { spelled } from "./spelledName";
import { authorName } from "./thread";

it("spells a known name its owner's way, whatever case it was recorded in, and leaves every other name alone", () => {
  expect(["drodio", " Drodio ", "DROdio"].map(spelled)).toEqual(["DROdio", "DROdio", "DROdio"]);
  expect(["Ana", " drodio2 ", "drodio@example.com", " "].map(spelled)).toEqual(["Ana", "drodio2", "drodio@example.com", ""]);
});

it("shows it that way wherever a recorded name is drawn", () => {
  const owner = { name: "drodio", this_mac: false, user_id: "u" };
  const at = "2026-12-20T00:00:00Z";
  const bead = { id: "a-1", title: "T", status: "open", issue_type: "task", assignee: "drodio", created_by: "drodio", created_at: at } as never;
  const member = { id: "u", name: "drodio", role: "collaborator", admitted: false } as never;
  const agent = { name: "finch", runtime: "claude", owner: "drodio", member: "u" } as never;
  const said = {
    default: [defaultLabel({ name: "drodio", from: "creator" }), defaultLabel({ name: "drodio", from: "chosen" })],
    ownAgents: [ownerAgentLine(agent), whoseAgent(agent), removeOwnerAgentQuestion(agent, "Site").detail],
    channel: guestChannels({ member: "me", host: { name: "drodio" }, outbox: [], channels: { channels: [], placed: {}, names: { u: "drodio" } } as never })?.people.map((x) => x.label),
    invited: [invitationWords({ host: "drodio", name: "Site", role: "owner" } as never), invitationWords({ host: "drodio", name: "Site", role: "owner", domain: "example.com" } as never)],
    ownMessage: [ownSpeaker({ name: "drodio", role: "host" }).map((el) => (el as HTMLElement | null)?.outerHTML), ownSpeakerKey({ name: "drodio", role: "host" })],
    waiting: waitingTitle(member),
    avatar: memberAvatar("D", "drodio").outerHTML,
    signedIn: [shownName({ user_id: "u", name: "", email: "drodio@example.com", org: null, org_name: null }), shownName({ user_id: "u", name: "drodio", email: "", org: null, org_name: null })],
    chat: authorName({ name: "drodio", role: "guest" }),
    person: [personFacts({ name: "x", role: "guest", id: "u" }, [{ id: "u", name: "drodio", admitted: true }] as never, null).name, personFacts({ name: "", role: "host" }, null, { name: "drodio" }).name],
    owners: [ownerLine(owner), ownerTitle(owner), rowOwnerLine(owner, "Studio", null), liveOwnerLine(owner, "Studio"), workerLine([{ agent: "fern", owner }])],
    people: directory("drodio", null, []).map((p) => p.name),
    accountable: arciLabeller([], () => undefined)({ id: "u", name: "drodio" }),
    log: auditLog(
      [{ author: "drodio", text: "noted", created_at: at }],
      [{ at: 1, by: "drodio", before: "drodio", after: "drodio" }] as never,
      undefined,
      createdEntry(bead),
      [{ at, by: "drodio", field: "assignee", before: "drodio", after: "drodio" }, { at, by: "drodio", field: "assignee", before: "drodio", after: null }, { at, by: "drodio", field: "claim", before: null, after: "drodio" }] as never,
    ),
    comments: withComments([], [{ author: "drodio", text: "ok", created_at: at }]).map((l) => l.who),
    stop: epicStopQuestion({ id: "a", title: "E", status: "open", issue_type: "epic" } as never, [bead], "backlog"),
  };
  expect(JSON.stringify(said)).not.toMatch(/drodio/);
  expect(JSON.stringify(said)).toMatch(/DROdio/);
});

it("keeps the recorded spelling for what is saved and sent", () => {
  expect(recordedName({ user_id: "u", name: "drodio", email: "", org: null, org_name: null })).toBe("drodio");
});

it("is never written in lower case in the app's own words or the docs", () => {
  const root = process.cwd();
  const files = execFileSync("git", ["ls-files", "-z", "--", "src/*.ts", "relay/src/*", "src-tauri/src/*.rs", "*.html", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\0").filter((f) => f && !/\.test\.|^evidence\/|^test-fixtures\/|^src\/spelledName\.ts$/.test(f));
  expect(files.length).toBeGreaterThan(500);
  // A login or folder in a path, address, link or `code` keeps its spelling, as do Rust's own tests.
  const bare = /(?<![\w/.-])drodio(?![\w/@-]|\.\w)/;
  expect(bare.test("Ask @drodio.")).toBe(true);
  expect(["github.com/drodio", "drodio/sparkle", "me@drodio.com", "/Users/drodio/x"].filter((s) => bare.test(s))).toEqual([]);
  const found = files.flatMap((f) => {
    let text = readFileSync(join(root, f), "utf8");
    if (f.endsWith(".rs")) text = text.split(/^#\[cfg\(test\)\]\n(?:pub(?:\(crate\))? )?mod /m)[0];
    if (f.endsWith(".md")) text = text.replace(/`[^`\n]*`/g, "");
    return text.split("\n").flatMap((line, i) => (bare.test(line) ? [`${f}:${i + 1}`] : []));
  });
  expect(found).toEqual([]);
});
