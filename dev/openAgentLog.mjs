/** Open the agent-to-agent chat log of the project or Mac named `name`, as a person does: with Search (⌘K). */
export async function openAgentLog(page, name = 'Yoke') {
  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox', { name: 'Search commands' }).fill('agent conversations');
  await page.getByRole('group', { name: 'Agent conversations' }).locator('.command-option', { has: page.getByText(name, { exact: true }) }).click();
}
