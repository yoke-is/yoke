// The host's post to the agents' thread: what to tell them when Yoke turns it down.

/** Yoke's words for why a post to the agents' thread didn't go, by the core's refusal. */
const REFUSALS: [string, string][] = [
  ["agent message must start with @agent", "Start with @ and the agent to post to, such as @AP."],
  ["say something after @agent", "Write something after the names."],
  ["unknown @agent", "Yoke doesn't know one of those names. Use an agent in this project or a project's Concierge."],
  ["ambiguous @agent", "Two projects' Concierges share that name. Use the project's name instead."],
  ["at most five participants", "A post can name at most five agents."],
  ["paused by Stop", "Everything is stopped. Resume to post."],
  ["Stop held the rest of this post", "Stop held part of this post. Some agents got it."],
  ["unanswered thread posts", "Too many posts are waiting for answers. Wait for one before posting again."],
  ["Only the host can post", "Only the host can post to the agents' thread."],
];

export function threadPostError(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === "string") for (const [core, said] of REFUSALS) if (message.includes(core)) return said;
  return "Yoke couldn't post that. Try again.";
}
