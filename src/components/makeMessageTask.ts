// "Make a task" in a message's menu: the task goes to Backlog, and the chat stays where it is.
import { call, state } from "../app";
import { addMessageTask } from "../board";
import { loadBeadIds } from "../chat";
import type { Project } from "../logic";
import type { MessageTask } from "../messageTask";

export async function makeMessageTask(project: Project, task: MessageTask): Promise<void> {
  await addMessageTask(project, call, task);
  if (state.selected === project.id) void loadBeadIds(project.id);
}
