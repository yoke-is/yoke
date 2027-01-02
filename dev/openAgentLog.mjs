/** Open the agent-to-agent chat log of the project or Mac named `name`, as a person does: with Search (⌘K). */
export async function openAgentLog(page, name = 'Yoke') {
  // Search lists the log only if that chat had been read when it opened.
  const modules = await page.evaluateHandle(() => Promise.all([import('/src/app.ts'), import('/src/components/inboxView.ts')]));
  await page.waitForFunction(([[{ state }, { hasAgentTalk }], name]) => state.projects.some((p) => p.name === name && hasAgentTalk(p.id)), [modules, name]);
  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox', { name: 'Search commands' }).fill('agent conversations');
  await page.getByRole('group', { name: 'Agent conversations' }).locator('.command-option', { has: page.getByText(name, { exact: true }) }).click();
}
