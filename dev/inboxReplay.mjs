// Runs the Inbox rule (`waitingAsks` in src/thread.ts) over saved threads and lists the questions
// it leaves waiting on the host, so two versions of the rule can be compared on the same threads:
//
//   node dev/inboxReplay.mjs FOLDER                          this checkout's rule
//   node dev/inboxReplay.mjs FOLDER --rule OTHER/thread.ts   another checkout's rule
//     --agents NAME,NAME   the project's current agents. A question from any other agent closes with
//                          the host's next message to no agent. Without this, every agent counts as
//                          current, so questions from retired ones may be listed too.
//     --preview            adds each question's first 60 characters
//
// PRIVATE: the output can come from someone's own conversations, and --preview shows their words.
// Never put it in a PR, an issue or the task tracker.
// It reads only FOLDER's *.jsonl files, writes no file and sends nothing anywhere.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

async function loadRule(path) {
  const { outputFiles } = await build({ entryPoints: [path], bundle: true, write: false, format: "esm", logLevel: "silent" });
  const rule = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
  if (!rule.waitingAsks) throw new Error("The --rule file has no waitingAsks.");
  return rule;
}

/** A thread's events as the app loads them: whole lines only, without the ones it can't read. */
function eventsIn(file) {
  return readFileSync(file, "utf8").split("\n").slice(0, -1).flatMap((line) => {
    try {
      const e = JSON.parse(line);
      return typeof e?.type === "string" ? [e] : [];
    } catch {
      return [];
    }
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { rule: { type: "string" }, agents: { type: "string" }, preview: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("Usage: node dev/inboxReplay.mjs FOLDER [--rule THREAD_TS] [--agents NAME,NAME] [--preview]");
  const [folder] = positionals;
  const files = readdirSync(folder).filter((f) => f.endsWith(".jsonl")).sort();
  if (!files.length) throw new Error("That folder has no .jsonl threads.");
  const { waitingAsks, stripMarkers, HOST } = await loadRule(values.rule ?? fileURLToPath(new URL("../src/thread.ts", import.meta.url)));
  console.log(values.agents === undefined ? "Every agent counts as current (no --agents)." : "Only the agents in --agents count as current.");
  let total = 0;
  for (const file of files) {
    const events = eventsIn(join(folder, file));
    const agents = values.agents?.split(",") ?? events.flatMap((e) => (e.type === "agent_chat" ? [e.from.name] : []));
    const asks = waitingAsks(events, HOST, new Set(agents));
    total += asks.length;
    console.log(`${file.slice(0, -".jsonl".length)}: ${asks.length} waiting of ${events.length} events`);
    for (const e of asks) console.log(`  ${e.type} ${e.id}${values.preview ? ` ${stripMarkers(e.text).replace(/\s+/g, " ").slice(0, 60)}` : ""}`);
  }
  console.log(`Total: ${total} waiting in ${files.length} threads`);
}

// The message alone: a stack would print the whole bundled rule.
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
