// "Make a task" in a message's menu: the task goes to Backlog, and the chat stays where it is.
import { call, state } from "../app";
import { beadLabel } from "../boardLogic";
import { loadBeadIds } from "../chat";
import { plainWords } from "../logic";
import type { MessageTask } from "../messageTask";
import { toast } from "./toast";

/** The messages being made tasks now, so a second press doesn't add a second. */
const making = new Set<string>();

export async function makeMessageTask(project: string, task: MessageTask): Promise<void> {
  const key = `${project}\n${task.message}`;
  if (making.has(key)) return;
  making.add(key);
  try {
    const id = await call<string>("task_from_message", { id: project, ...task });
    toast(`Added ${beadLabel(id, false)} to Backlog.`);
    if (state.selected === project) void loadBeadIds(project);
  } catch (e) {
    toast(`Couldn't add the task: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`);
  } finally {
    making.delete(key);
  }
}
