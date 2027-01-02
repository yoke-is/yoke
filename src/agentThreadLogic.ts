// The host's post to the agents' thread: what to tell them when Yoke turns it down.

/** Yoke's words for why a post to the agents' thread didn't go, by the core's refusal. */
const REFUSALS: [string, string][] = [
  ["agent message must start with @agent", "Start with @ and the agent to post to, such as @AP."],
  ["say something after @agent", "Write something after the names."],
  ["is a person's whole name", "That starts with a person's name, and only agents get these posts. If you meant an agent, put a comma after its @name, such as \"@AP, your words\"."],
  ["unknown @agent", "Yoke doesn't know one of those names. Use an agent in this project or a project's Concierge."],
  ["ambiguous @agent", "Two projects' Concierges share that name. Use the project's name instead."],
  ["two agents here were given that name", "Two agents share that name. Use the agent's own name instead."],
  ["at most five participants", "A post can name at most five agents."],
  ["paused by Stop", "Everything is stopped. Resume to post."],
  ["unanswered thread posts", "Too many posts are waiting for answers. Wait for one before posting again."],
  ["Only the owner can post", "Only the owner can post to the agents' thread."],
];

/** How the core starts its refusal of a post that reached only some of the agents it names. */
const PARTIAL = "this post went only to ";

/** Why a post didn't go, and whether some agents got it anyway: then posting it again would reach
 *  them twice, so the box empties. */
export function threadPostError(error: unknown): { why: string; went: boolean } {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === "string") {
    const at = message.indexOf(PARTIAL);
    if (at >= 0) return { why: `It went only to ${message.slice(at + PARTIAL.length)}. Post to the others by name.`, went: true };
    for (const [core, said] of REFUSALS) if (message.includes(core)) return { why: said, went: false };
  }
  return { why: "Yoke couldn't post that. Try again.", went: false };
}
